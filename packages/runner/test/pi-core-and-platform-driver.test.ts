import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatAgyInboxPromptItem, resolveActorRuntimeMode } from '../src/harness-turn-helpers.ts';
import { detectStderrAccountFatalNarrow } from '../src/harness-usage-and-fatal.ts';
import { formatInboxBody } from '../src/inbox-attachments.ts';
import {
  ApiHarnessDriver,
  BoundaryClient,
  createModelProvider,
  detectAccountFatal,
  loadPiAi,
  probePiAiAvailable,
  resetPiAiLoaderCacheForTest,
  resolveApiProviderConfigFromEnv,
  resolvePiAiEntrypoint,
  resolveShellCommand,
} from '../src/index.ts';
import {
  sanitizeMessagesForAnthropic,
  validateAnthropicToolHistory,
  type AnthropicMessage,
} from '../src/pi-core/anthropic-history.ts';
import {
  classifyError,
  computeBackoffMs,
  ConcurrencyGate,
  extractBodyRetryAfterMs,
  extractRetryAfterMs,
  isFatalActorRequestError,
  parseRetryAfterMs,
  ProviderHttpError,
  StreamTruncatedError,
  withRetry,
} from '../src/pi-core/classify.ts';
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_CREDIT_LADDER_MS,
  enforceContextWindow,
  ProviderKeyPool,
  redactApiKey,
  sanitizeSecretText,
} from '../src/pi-core/key-pool.ts';
import { withTmpDir, withTmpDirSync } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('Pi-Core Classification, Anthropic History & Key Pool Contracts', () => {
  it('classify.ts preserves HTTP status matrix, Retry-After / reset-delay parsing, backoff, and ConcurrencyGate', async () => {
    for (const status of [400, 404, 410, 422]) {
      const err = new ProviderHttpError({ provider: 'openai', status, body: `bad request ${status}` });
      const c = classifyError(err, 'openai');
      assert.equal(c.kind, 'request');
      assert.equal(c.retryable, false);
      assert.equal(c.rule, 'never');
      assert.equal(isFatalActorRequestError(err, 'openai'), true);
    }

    assert.equal(classifyError(new ProviderHttpError({ provider: 'custom', status: 501, body: 'not impl' })).kind, 'unknown');
    for (const status of [408, 500, 502, 503, 504, 522]) {
      const c = classifyError(new ProviderHttpError({ provider: 'custom', status, body: 'transient' }));
      assert.equal(c.kind, 'transport');
      assert.equal(c.retryable, true);
      assert.equal(c.rule, 'backoff');
    }

    const trunc = classifyError(new StreamTruncatedError('anthropic', 'eof'));
    assert.equal(trunc.kind, 'transport');
    assert.equal(trunc.rule, 'backoff');
    const abortErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    assert.equal(classifyError(abortErr).kind, 'aborted');
    assert.equal(classifyError(abortErr).rule, 'never');

    assert.equal(extractRetryAfterMs({ 'Retry-After-Ms': '1250' }), 1250);
    assert.equal(extractRetryAfterMs({ 'x-ratelimit-reset-after': '2.5' }), 2500);
    assert.equal(parseRetryAfterMs('3', 1000), 3000);
    assert.equal(extractBodyRetryAfterMs('Rate limit resets in 2m 5s'), 125_000);

    assert.equal(computeBackoffMs(0, { kind: 'throttle', retryable: true, rule: 'wait', retryAfterMs: 1200, message: '' }), 1200);
    assert.equal(computeBackoffMs(2, { kind: 'transport', retryable: true, rule: 'backoff', message: '' }, { baseDelayMs: 100, jitterRatio: 0 }), 400);

    let calls = 0;
    await assert.rejects(() =>
      withRetry(
        async () => {
          calls += 1;
          throw new ProviderHttpError({ provider: 'anthropic', status: 400, body: 'invalid_request_error' });
        },
        { maxRetries: 4, baseDelayMs: 1 },
      ),
    );
    assert.equal(calls, 1);

    const gate = new ConcurrencyGate({ maxConcurrent: 1 });
    const release = await gate.acquire();
    assert.equal(gate.stats().active, 1);
    const ac = new AbortController();
    const queued = gate.acquire(ac.signal);
    assert.equal(gate.stats().queued, 1);
    ac.abort('stop');
    await assert.rejects(() => queued, (err: unknown) => err instanceof Error && err.name === 'AbortError');
    assert.equal(gate.stats().queued, 0);
    release();
    assert.equal(gate.stats().active, 0);
  });

  it('classifies statusless SSE/SDK rate_limit/overloaded errors and prioritizes structured retryDelay', () => {
    for (const msg of ['overloaded_error', 'rate_limit_error', 'rate_limit_exceeded', 'RateLimitError: slow down']) {
      const c = classifyError(new Error(msg), 'anthropic');
      assert.equal(c.kind, 'throttle');
      assert.equal(c.retryable, true);
      assert.equal(c.rule, 'wait');
    }

    const geminiBody = JSON.stringify({
      error: {
        code: 429,
        message: 'Quota exceeded. Please retry in 38.4s.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '42s' }],
      },
    });
    assert.equal(extractBodyRetryAfterMs(geminiBody), 42_000);
    assert.equal(extractBodyRetryAfterMs('Please retry in 38.4s before trying again'), 38_400);
  });

  it('anthropic-history.ts validates all invariant violation categories and handles imageUrls + url blocks', () => {
    const emptyVal = validateAnthropicToolHistory([]);
    assert.equal(emptyVal.ok, false);
    assert.match(emptyVal.violations[0]!, /empty/);

    const badHistory: AnthropicMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'bad' }] },
      { role: 'assistant', content: [{ type: 'text', text: '' }, { type: 'tool_use', id: 'u1', name: 'bash', input: {} }, { type: 'tool_use', id: 'u1', name: 'bash', input: {} }] },
      { role: 'user', content: [{ type: 'text', text: 'before' }, { type: 'tool_result', tool_use_id: 'orphan', content: 'y' }, { type: 'tool_use', id: 'f', name: 'bash', input: {} }] },
    ];
    const v = validateAnthropicToolHistory(badHistory);
    assert.equal(v.ok, false);
    for (const expected of [
      'must have role "user"',
      'repeats role "assistant"',
      'forbidden tool_result',
      'duplicate tool_use id "u1"',
      'after non-tool_result block',
      'forbidden tool_use',
      'orphan tool_result "orphan"',
      'dangling tool_use "u1"',
    ]) {
      assert.ok(v.violations.some((m) => m.includes(expected)), `missing violation: ${expected}`);
    }

    const sanitized = sanitizeMessagesForAnthropic([
      { role: 'user', content: 'see url', imageUrls: ['https://example.com/a.png'] } as unknown as Parameters<typeof sanitizeMessagesForAnthropic>[0][number],
    ]);
    assert.equal(validateAnthropicToolHistory(sanitized).ok, true);
    const blocks = sanitized[0]!.content as Array<{ type: string; source?: { type: string; url?: string } }>;
    assert.ok(blocks.some((b) => b.type === 'image' && b.source?.type === 'url' && b.source.url === 'https://example.com/a.png'));
  });

  it('key-pool.ts scrubs secrets, guards timing/contextWindow edge cases, and ignores malformed slot configs on hot reload', () => {
    assert.equal(redactApiKey('short'), '****');
    assert.equal(redactApiKey('sk-abcdef1234567890'), '****7890');
    const scrubbed = sanitizeSecretText(
      'Failed with key my-pool-key-9999 and Bearer tok_secret_1234567890 and sk-' + 'unpooledSecretKey12345678',
      ['my-pool-key-9999'],
    );
    assert.ok(scrubbed.includes('****9999'));
    assert.ok(!scrubbed.includes('my-pool-key-9999'));
    assert.ok(!scrubbed.includes('tok_secret_1234567890'));
    assert.ok(!scrubbed.includes('sk-' + 'unpooledSecretKey12345678'));

    withTmpDirSync('leaf-kp-alias-', (tmpDir) => {
      const cfgPath = path.join(tmpDir, 'keys.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          providers: {
            'openai-compatible': {
              contextWindow: 128_000,
              slots: [{ id: 'gw-1', apiKey: 'gw-secret-key-1111', baseUrl: 'http://127.0.0.1:4100/v1' }],
            },
            openai: {
              slots: [
                { id: 'bad-key', apiKey: 12345 },
                { id: 'bad-env', apiKeyEnv: { nested: true } },
                { id: 'good-1', apiKey: 'sk-valid-sibling-9999' },
              ],
            },
          },
        }),
      );
      const customPool = new ProviderKeyPool({ provider: 'custom', configPath: cfgPath });
      assert.equal(customPool.getContextWindow(), 128_000);
      const slot = customPool.selectSlot();
      assert.equal(slot.id, 'gw-1');
      assert.equal(slot.baseUrl, 'http://127.0.0.1:4100/v1');
      customPool.markFailure('gw-1', classifyError(new ProviderHttpError({ provider: 'custom', status: 401, body: 'unauthorized' })));
      assert.equal(customPool.snapshot().slots[0]!.state, 'disabled_auth');
      assert.equal(customPool.resetSlot('gw-1'), true);
      assert.equal(customPool.snapshot().slots[0]!.state, 'active');

      const openaiPool = new ProviderKeyPool({ provider: 'openai', configPath: cfgPath });
      const snap = openaiPool.snapshot();
      assert.equal(snap.lastReloadError, undefined);
      assert.equal(snap.totalSlots, 1);
      assert.equal(openaiPool.selectSlot().id, 'good-1');
    });

    const now = 1_000_000;
    const optOutPool = new ProviderKeyPool({
      provider: 'aistudio', contextWindow: 0, defaultCooldownMs: 0.5, creditLadderMs: [0, -1],
      slots: [{ id: 'ai-1', apiKey: 'AI' + 'za-test-key-0001' }], now: () => now,
    });
    assert.equal(optOutPool.getContextWindow(), 0);
    assert.equal(optOutPool.snapshot().contextWindow, 0);
    assert.doesNotThrow(() =>
      enforceContextWindow(
        { system: '', tools: [], model: 'gemini-2.5-pro', messages: [{ role: 'user', content: 'x'.repeat(2_000_000) }] },
        optOutPool.getContextWindow(),
        'aistudio',
      ),
    );
    optOutPool.markFailure('ai-1', classifyError(new ProviderHttpError({ provider: 'aistudio', status: 429, body: 'rate limited' })));
    assert.equal(optOutPool.snapshot().slots[0]!.cooldownUntil, now + DEFAULT_COOLDOWN_MS);

    optOutPool.resetSlot('ai-1');
    optOutPool.markFailure('ai-1', classifyError(new ProviderHttpError({ provider: 'aistudio', status: 402, body: 'insufficient credit' })));
    const creditSnap = optOutPool.snapshot().slots[0]!;
    assert.ok(Number.isFinite(creditSnap.cooldownUntil));
    assert.equal(creditSnap.cooldownUntil, now + DEFAULT_CREDIT_LADDER_MS[0]!);
  });
});

describe('Cross-Platform Driver, Attachments, Portable pi-ai & Fatal Convergence', () => {
  it('decodes attachment URLs once, deduplicates with payload.attachments, and blocks traversal/symlinks/hardlinks', () => {
    withTmpDirSync('leaf-attachments-', (tmp) => {
      const attachmentsDir = path.join(tmp, 'attachments');
      fs.mkdirSync(attachmentsDir, { recursive: true });
      const format = (name: string) => formatInboxBody({}, `![图](/api/attachments/${name})`, { attachmentsDir });

      for (const name of ['shot.png', 'om_1_设计图.png', 'résumé (2).pdf', '📷.webp']) {
        const file = path.join(attachmentsDir, name);
        fs.writeFileSync(file, '');
        const expected = `[${name.endsWith('.pdf') ? 'file' : 'image'}: ${name}] (${fs.realpathSync(file)})`;
        assert.ok(format(encodeURIComponent(name)).endsWith(expected));
        if (!name.includes(' ')) assert.ok(format(name).endsWith(expected));
      }
      assert.ok(formatInboxBody({}, '请看 /api/attachments/om_1_设计图.png！', { attachmentsDir }).includes('[image: om_1_设计图.png]'));
      for (const bad of ['%2e%2e%2fshot.png', 'shot.png/../shot.png', 'shot.png\\x', 'shot.png%2Fx', 'shot.png%5Cx', 'shot.png%00', 'shot.png%0A', 'shot.png%ZZ', '%E8.png', '%2573hot.png']) {
        assert.equal(format(bad), `![图](/api/attachments/${bad})`);
      }

      const imgFile = path.join(attachmentsDir, 'om_xxx.webp');
      fs.writeFileSync(imgFile, 'RIFF\x00\x00\x00\x00WEBPVP8 ');
      const realImgFile = fs.realpathSync(imgFile);

      const formattedMarkdownOnly = formatAgyInboxPromptItem(
        { seq: 101, targetActorId: 'root', senderId: 'user', kind: 'user', refId: null, payload: {} },
        '请看截图 ![shot](/api/attachments/om_xxx.webp)',
        { env: { LEAF_ATTACHMENTS_DIR: attachmentsDir } },
      );
      assert.ok(formattedMarkdownOnly.includes(`[image: om_xxx.webp] (${realImgFile})`));

      const formattedWithPayload = formatAgyInboxPromptItem(
        { seq: 102, targetActorId: 'root', senderId: 'user', kind: 'user', refId: null, payload: { attachments: [{ kind: 'image', name: 'shot.webp', localPath: imgFile }] } },
        '请看截图 ![shot](/api/attachments/om_xxx.webp)',
        { env: { LEAF_ATTACHMENTS_DIR: attachmentsDir } },
      );
      assert.equal(formattedWithPayload.split(realImgFile).length - 1, 1);

      const outsideSecret = path.join(tmp, 'outside.webp');
      fs.writeFileSync(outsideSecret, 'RIFF\x00\x00\x00\x00WEBPVP8 ');
      fs.symlinkSync(outsideSecret, path.join(attachmentsDir, 'evil_link.webp'));
      const formattedTraversal = formatAgyInboxPromptItem(
        { seq: 103, targetActorId: 'root', senderId: 'user', kind: 'user', refId: null, payload: {} },
        '![a](/api/attachments/..%2Foutside.webp) ![b](/api/attachments/../outside.webp) ![c](/api/attachments/evil_link.webp)',
        { env: { LEAF_ATTACHMENTS_DIR: attachmentsDir } },
      );
      assert.ok(!formattedTraversal.includes(outsideSecret));
      assert.ok(!formattedTraversal.includes('evil_link.webp] ('));

      const hardlinkSrc = path.join(tmp, 'outside_hardlink_src.webp');
      fs.writeFileSync(hardlinkSrc, 'RIFF\x00\x00\x00\x00WEBPVP8 ');
      const hardlinkInDir = path.join(attachmentsDir, 'hardlinked.webp');
      fs.linkSync(hardlinkSrc, hardlinkInDir);
      const formattedHardlink = formatAgyInboxPromptItem(
        { seq: 104, targetActorId: 'root', senderId: 'user', kind: 'user', refId: null, payload: { attachments: [{ kind: 'image', name: 'hardlinked.webp', localPath: hardlinkInDir }] } },
        '![hl](/api/attachments/hardlinked.webp)',
        { env: { LEAF_ATTACHMENTS_DIR: attachmentsDir } },
      );
      assert.ok(!formattedHardlink.includes(hardlinkInDir));
    });
  });

  it('re-exports cross-platform resolveShellCommand and normalizes Windows Named Pipes in BoundaryClient', () => {
    const winCmd = resolveShellCommand('echo ok', {
      platform: 'win32',
      env: { PATH: '', PATHEXT: '.EXE', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    });
    assert.equal(winCmd.bin, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(winCmd.args, ['/d', '/s', '/c', '"echo ok"']);
    assert.equal(winCmd.windowsVerbatimArguments, true);

    const client = new BoundaryClient('//./pipe/leaf-kernel-runner-test');
    assert.equal(client.socketPath, '\\\\.\\pipe\\leaf-kernel-runner-test');
  });

  it('declares @earendil-works/pi-ai in root package.json optionalDependencies and resolves LEAF_PI_AI_PATH portably without env leakage', async () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      optionalDependencies?: Record<string, string>;
    };
    assert.ok(rootPkg.optionalDependencies?.['@earendil-works/pi-ai']);

    const driver = new ApiHarnessDriver({ defaultEnv: { OPENAI_API_KEY: 'sk-test-portable' } });
    assert.equal((await driver.probe({ OPENAI_API_KEY: 'sk-test-portable' })).available, true);

    await withTmpDir('leaf-piai-pkg-', async (tmp) => {
      try {
        resetPiAiLoaderCacheForTest();
        const distDir = path.join(tmp, 'dist');
        fs.mkdirSync(distDir, { recursive: true });
        fs.writeFileSync(
          path.join(tmp, 'package.json'),
          JSON.stringify({ name: '@earendil-works/pi-ai', version: '1.4.0', type: 'module', exports: { '.': { import: './dist/index.js' } } }),
        );
        const entryFile = path.join(distDir, 'index.js');
        fs.writeFileSync(
          entryFile,
          `export function normalizeContext(ctx) { return ctx; }
export async function loadApi(_api) {
  return {
    stream(_model, _ctx) {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start' };
          yield { type: 'text_delta', delta: 'portable-ok' };
        },
        async result() {
          return {
            content: [{ type: 'text', text: 'portable-ok' }],
            usage: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 },
            stopReason: 'stop',
          };
        },
      };
    },
  };
}
`,
        );

        assert.equal(resolvePiAiEntrypoint({ LEAF_PI_AI_PATH: tmp }, tmp), entryFile);
        assert.equal(probePiAiAvailable({ LEAF_PI_AI_PATH: tmp }, tmp), true);

        const prevPiAiPath = process.env.LEAF_PI_AI_PATH;
        try {
          process.env.LEAF_PI_AI_PATH = tmp;
          assert.notEqual(resolvePiAiEntrypoint({}, tmp), entryFile);
        } finally {
          if (prevPiAiPath === undefined) delete process.env.LEAF_PI_AI_PATH;
          else process.env.LEAF_PI_AI_PATH = prevPiAiPath;
        }

        const rt = await loadPiAi({ LEAF_PI_AI_PATH: tmp }, tmp);
        assert.equal(typeof rt.normalizeContext, 'function');

        const provider = createModelProvider({
          kind: 'openai', apiKey: 'sk-local', baseUrl: 'http://127.0.0.1:9/v1', env: { LEAF_PI_AI_PATH: tmp }, retry: false,
        });
        const resp = await provider.generate({ model: 'gpt-5-mini', system: 'test', messages: [{ role: 'user', content: 'ping' }], tools: [] });
        assert.equal(resp.text, 'portable-ok');
      } finally {
        resetPiAiLoaderCacheForTest();
      }
    });
  });

  it('converges runner detectAccountFatal and detectStderrAccountFatalNarrow onto @leaf/harness', () => {
    assert.equal(detectStderrAccountFatalNarrow('curl: (22) The requested URL returned error: 403'), null);
    assert.equal(detectStderrAccountFatalNarrow('npm ERR! code E403'), null);

    const narrowFatal = detectStderrAccountFatalNarrow('HTTP 403 Forbidden: account has been suspended');
    assert.equal(narrowFatal?.httpStatus, 403);

    const eventFatal = detectAccountFatal({
      exitCode: 1, text: '', events: [{ type: 'error', status: 403, message: 'Your account is disabled' }],
    });
    assert.equal(eventFatal?.httpStatus, 403);
  });

  it('resolves agy-cli/* runtime mode and fails closed in ApiHarnessDriver.open() when credentials are missing', async () => {
    for (const agyModel of ['agy-cli/gemini-4-neon', 'agy-cli/gemini-4-carbon-high', 'agy/gemini-4-neon']) {
      assert.equal(resolveActorRuntimeMode({ id: 'root', kind: 'root', model: agyModel }, { env: {}, settings: {} }), 'agy-cli');
    }

    const unknownVendor = resolveApiProviderConfigFromEnv({ model: 'enterprise-gateway/llama-4-maverick', env: {} });
    assert.equal(unknownVendor.kind, 'custom');
    assert.equal(unknownVendor.hasCredentials, false);

    const bareClaude = resolveApiProviderConfigFromEnv({ model: 'claude-opus-4-6', env: {} });
    assert.equal(bareClaude.kind, 'anthropic');
    assert.equal(bareClaude.hasCredentials, false);

    const bareGemini = resolveApiProviderConfigFromEnv({ model: 'gemini-2.5-pro', env: {} });
    assert.equal(bareGemini.kind, 'gemini');
    assert.equal(bareGemini.hasCredentials, false);

    const bareDefault = resolveApiProviderConfigFromEnv({ env: {} });
    assert.equal(bareDefault.kind, 'openai');
    assert.equal(bareDefault.hasCredentials, false);

    const driver = new ApiHarnessDriver();
    await assert.rejects(
      () => driver.open({ model: 'enterprise-gateway/llama-4-maverick', cwd: process.cwd(), env: {} }),
      /No API provider credentials configured/i,
    );

    const explicitMock = resolveApiProviderConfigFromEnv({ model: 'mock/test-slot', env: {} });
    assert.equal(explicitMock.kind, 'mock');
    assert.equal(explicitMock.hasCredentials, true);
    const mockSpi = await driver.open({ model: 'api:mock/test-slot', cwd: process.cwd(), env: {} });
    await mockSpi.close();
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AGY_TOOL_INPUT_MAX_BYTES,
  AGY_TOOL_OUTPUT_MAX_BYTES,
  AgyStreamJsonDriver,
  classifyFailure,
  createFoldCheckpointStore,
  createHarnessSession,
  extractOarTempFilePaths,
  isDeterministicConfigRefusal,
  isNetworkOrProxyAuthFailure,
  isStrictlyInsideRoot,
  parseAgyStreamLine,
  parseCodexStreamLine,
  redactSecrets,
  redactValue,
} from '../src/index.ts';
import { createOarEventMapper } from '../src/oar/oar-event-mapper.ts';
import {
  createScriptedSpawner,
  createTempDirTracker,
  waitForTurnEnded,
} from './_test-helpers.ts';

describe('Secret redaction parity', () => {
  it('redacts hyphenated CLI flags, URL fragments, short-payload JWTs, 5-segment JWEs, and numeric passwords/PINs', () => {
    const shortJwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJpZCI6MX0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const jwe =
      'eyJ' + 'hbGciOiJBMjU2S1ciLCJlbmMiOiJBMjU2R0NNIn0.6KB707dM9YTIgHtLvtgWQ8mklboJW3o_.AxY8DCtDaGlsbGljb3RoZQ.KDlTtXchhZTGufMYmOYGS4HffxPSUrfmqCHXaI9wOGY.U0m_YmjN04DJvceFICbcvQ';

    const raw =
      `tool --api-key=sk_flag_1 --auth-token tok_space_2 --client-secret cs_space_3 ` +
      `private-key=pk_4 access-key=ak_5 secret-key=sk_6 signing-key=sg_7 refresh-token=rt_8 session-key=ss_9 ` +
      `password=1234567 passwd=000000 pin=123456 secret=999999 ` +
      `https://example.test/x?api-key=url_tok#frag1 jwt=${shortJwt} jwe=${jwe} ` +
      `max_tokens=4096 input_tokens=500 output_tokens=200 cached_input_tokens=100 total_tokens=700 token_budget=1000 port=8080`;

    const redacted = redactSecrets(raw);
    for (const leaked of [
      'sk_flag_1', 'tok_space_2', 'cs_space_3', 'pk_4', 'ak_5', 'sk_6', 'sg_7', 'rt_8', 'ss_9',
      '1234567', '000000', '123456', '999999', 'url_tok', 'eyJpZCI6MX0', 'KDlTtXchhZTGufMYmOYGS4HffxPSUrfmqCHXaI9wOGY',
    ]) {
      assert.equal(redacted.includes(leaked), false, `Expected "${leaked}" to be redacted in: ${redacted}`);
    }
    assert.ok(redacted.includes('#frag1'), `Expected URL fragment #frag1 preserved in: ${redacted}`);
    for (const benign of [
      'max_tokens=4096', 'input_tokens=500', 'output_tokens=200', 'cached_input_tokens=100',
      'total_tokens=700', 'token_budget=1000', 'port=8080',
    ]) {
      assert.ok(redacted.includes(benign), `Expected benign metric "${benign}" preserved in: ${redacted}`);
    }
  });

  it('redactValue redacts camelCase and hyphenated secret object keys while preserving safe operational keys', () => {
    const out = redactValue({
      mySessionKey: 'secret-1',
      userRefreshKey: 'secret-2',
      cacheToken: 'secret-3',
      'client-secret': 'secret-4',
      session_id: 'sess-123',
      refresh_interval_ms: 5000,
    }) as Record<string, unknown>;

    assert.equal(out.mySessionKey, '[REDACTED]');
    assert.equal(out.userRefreshKey, '[REDACTED]');
    assert.equal(out.cacheToken, '[REDACTED]');
    assert.equal(out['client-secret'], '[REDACTED]');
    assert.equal(out.session_id, 'sess-123');
    assert.equal(out.refresh_interval_ms, 5000);
  });
});

describe('Hard auth vs ambiguous auth-or-timeout classification', () => {
  it('classifies the 17:10 CST production Agy AppArmor + "authentication failed or timed out" failure as retryable transient provider (never hard auth)', () => {
    const prodMessage =
      'authentication failed or timed out | stderr: warning: --mode auto is not available: ' +
      'AppArmor restricts unprivileged user namespaces; falling back to --mode basic';

    for (const res of [classifyFailure({ message: prodMessage }), classifyFailure({ message: prodMessage, exitCode: 1 })]) {
      assert.equal(res.kind, 'provider');
      assert.equal(res.retryable, true);
      assert.equal(res.authAmbiguous, true);
      assert.equal(res.credential, undefined);
    }
  });

  it('classifies ambiguous auth/handshake timeout variants without hard auth signals as retryable transient provider', () => {
    const ambiguousInputs: Array<Parameters<typeof classifyFailure>[0]> = [
      { message: 'Error: authentication failed or timed out', exitCode: 1 },
      { message: 'Error: auth failed or timed out', exitCode: 1 },
      { message: 'Error: login failed or timed out', exitCode: 1 },
      { message: 'Error: sign-in failed or timed out', exitCode: 1 },
      { message: 'Error: authentication failed or timeout', exitCode: 1 },
      { message: 'Error: authentication timed out', exitCode: 1 },
      { message: 'Error: authentication handshake timed out', exitCode: 1 },
      { message: 'Error: authentication timeout', exitCode: 1 },
      { message: 'Error: auth handshake timeout', exitCode: 1 },
      { message: 'Error: timed out waiting for authentication', exitCode: 1 },
      { message: 'Error: timeout while waiting for login', exitCode: 1 },
      { message: 'Error: authentication failed: timed out waiting for daemon', exitCode: 1 },
      { message: 'Error: authentication failed (timeout)', exitCode: 1 },
      { message: 'Error: authentication failed; connection timed out', exitCode: 1 },
      { message: 'Error: authentication failed | context deadline exceeded', exitCode: 1 },
      { message: 'Error: authentication failed', code: 'ETIMEDOUT', exitCode: 1 },
      { message: 'Error: authentication failed', code: 'DEADLINE_EXCEEDED', exitCode: 1 },
      { message: 'Error: authentication failed', httpStatus: 408, exitCode: 1 },
    ];

    for (const input of ambiguousInputs) {
      const res = classifyFailure(input);
      assert.equal(res.kind, 'provider', `expected provider for ${JSON.stringify(input)}, got ${res.kind}`);
      assert.equal(res.retryable, true, `expected retryable=true for ${JSON.stringify(input)}`);
      assert.equal(res.authAmbiguous, true, `expected authAmbiguous=true for ${JSON.stringify(input)}`);
      assert.equal(res.credential, undefined, `expected no credential tag for ${JSON.stringify(input)}`);
    }
  });

  it('still classifies as hard auth when ambiguous timeout prose is accompanied by an explicit hard auth signal', () => {
    const cases: Array<{ name: string; input: Parameters<typeof classifyFailure>[0]; expectedCredential: 'missing' | 'rejected' }> = [
      { name: 'structured httpStatus 401', input: { httpStatus: 401, message: 'authentication failed or timed out', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'text HTTP 401', input: { message: 'authentication failed or timed out (HTTP 401)', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'invalid_grant', input: { message: 'authentication failed or timed out: invalid_grant', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'token_expired', input: { message: 'authentication failed or timed out: token_expired', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'Encountered invalidated oauth token', input: { message: 'authentication failed or timed out: Encountered invalidated oauth token for user', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'not logged in', input: { message: 'authentication failed or timed out: not logged in', exitCode: 1 }, expectedCredential: 'missing' },
      { name: "run 'agy' to log in", input: { message: "authentication failed or timed out. Run 'agy' to log in, then retry.", exitCode: 1 }, expectedCredential: 'missing' },
      { name: 'JSON-RPC -32000', input: { rpcCode: -32000, message: 'authentication failed or timed out', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'structured UNAUTHENTICATED code', input: { code: 'UNAUTHENTICATED', message: 'authentication failed or timed out', exitCode: 1 }, expectedCredential: 'rejected' },
    ];

    for (const c of cases) {
      const res = classifyFailure(c.input);
      assert.equal(res.kind, 'auth', `${c.name}: expected hard auth, got ${res.kind}`);
      assert.equal(res.retryable, false, `${c.name}: hard auth must not be retryable`);
      assert.equal(res.authAmbiguous, undefined, `${c.name}: hard auth must not set authAmbiguous`);
      assert.equal(res.credential, c.expectedCredential, `${c.name}: unexpected credential classification`);
    }
  });

  it('preserves accurate hard auth detection for all genuine credential/login failure signals', () => {
    const cases: Array<{ name: string; input: Parameters<typeof classifyFailure>[0]; expectedCredential: 'missing' | 'rejected' }> = [
      { name: 'HTTP 401 Unauthorized', input: { httpStatus: 401, message: 'HTTP 401 Unauthorized' }, expectedCredential: 'rejected' },
      { name: 'invalid_grant', input: { message: 'oauth error: invalid_grant (Token has been expired or revoked)', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'token_expired (snake_case)', input: { message: 'Error: token_expired', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'access_token_expired', input: { message: 'Error: access_token_expired', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'refresh_token_reused', input: { message: 'Error: refresh_token_reused', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'not logged in', input: { message: 'Error: not logged in', exitCode: 1 }, expectedCredential: 'missing' },
      { name: 'run codex login', input: { message: 'Please run `codex login` to continue.', exitCode: 1 }, expectedCredential: 'missing' },
      { name: 'run codex login --device-auth', input: { message: 'Please run `codex login --device-auth` to re-authenticate.', exitCode: 1 }, expectedCredential: 'missing' },
      { name: "run 'agy' to log in", input: { message: "Error: authentication required. Run 'agy' to log in, then retry.", exitCode: 1 }, expectedCredential: 'missing' },
      { name: 'Codex 401 Encountered invalidated oauth token', input: { message: '401 Unauthorized: Encountered invalidated oauth token for user, failing request', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'Encountered invalidated oauth token without 401 prefix', input: { message: 'Encountered invalidated oauth token for user, failing request', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'bare authentication failed without timeout semantics', input: { message: 'Error: authentication failed', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'bare authentication failed with unrelated --timeout CLI flag', input: { message: 'Error: authentication failed (args: --timeout 30s)', exitCode: 1 }, expectedCredential: 'rejected' },
      { name: 'structured TOKEN_EXPIRED code', input: { code: 'TOKEN_EXPIRED', message: 'Upstream rejected request' }, expectedCredential: 'rejected' },
      { name: 'structured INVALID_GRANT code', input: { code: 'INVALID_GRANT', message: 'Upstream rejected request' }, expectedCredential: 'rejected' },
    ];

    for (const c of cases) {
      const res = classifyFailure(c.input);
      assert.equal(res.kind, 'auth', `${c.name}: expected auth, got ${res.kind}`);
      assert.equal(res.retryable, false, `${c.name}: expected retryable=false`);
      assert.equal(res.authAmbiguous, undefined, `${c.name}: must not set authAmbiguous`);
      assert.equal(res.credential, c.expectedCredential, `${c.name}: unexpected credential classification`);
    }
  });

  it('preserves higher-priority rules (account_fatal, proxy_error, rate_limited, abort, declarative rules) over ambiguous auth timeout', () => {
    assert.equal(classifyFailure({ httpStatus: 403, message: 'authentication failed or timed out: account suspended' }).kind, 'account_fatal');

    const proxy = classifyFailure({ message: 'HTTP 407 Proxy authentication required (authentication failed or timed out)' });
    assert.equal(proxy.kind, 'provider');
    assert.equal(proxy.proxyError, true);
    assert.equal(proxy.authAmbiguous, undefined);

    assert.equal(classifyFailure({ httpStatus: 429, message: 'HTTP 429 Too Many Requests: authentication failed or timed out' }).kind, 'rate_limited');
    assert.equal(classifyFailure({ aborted: true, message: 'authentication failed or timed out' }).kind, 'cancelled');

    const ruleOverride = classifyFailure({
      message: 'authentication failed or timed out',
      rules: [{ outcome: 'auth_expired', messagePatterns: ['authentication failed or timed out'] }],
    });
    assert.equal(ruleOverride.kind, 'auth');
    assert.equal(ruleOverride.ruleOutcome, 'auth_expired');
  });

  it('routes Agy stream-json "authentication failed or timed out" + AppArmor stderr through driver session as retryable provider', async () => {
    const errorFrame = JSON.stringify({ type: 'error', message: 'authentication failed or timed out' });
    const parsedLine = parseAgyStreamLine(errorFrame);
    assert.equal(parsedLine.failure?.kind, 'provider');
    assert.equal(parsedLine.failure?.retryable, true);
    assert.equal(parsedLine.failure?.authAmbiguous, true);

    const runScenario = async (stdoutLines: readonly string[], stderrLines: readonly string[], inputId: string) => {
      const spawner = createScriptedSpawner((_req, ctrl) => {
        setImmediate(() => {
          for (const line of stderrLines) ctrl.stderr.write(`${line}\n`);
          for (const line of stdoutLines) ctrl.stdout.write(`${line}\n`);
          setImmediate(() => ctrl.close(1, null));
        });
      });
      const sess = createHarnessSession(await new AgyStreamJsonDriver({ bin: 'agy-fake', spawner }).open({ cwd: process.cwd() }), { cwd: process.cwd() });
      try {
        const done = waitForTurnEnded(sess);
        await sess.deliver({ inputId, text: 'hello' });
        const ended = await done;
        assert.equal(ended.outcome, 'failed');
        assert.equal(ended.failure?.kind, 'provider');
        assert.equal(ended.failure?.retryable, true);
        assert.equal(ended.failure?.authAmbiguous, true);
        assert.match(ended.failure?.message ?? '', /authentication failed or timed out/);
        assert.match(ended.failure?.message ?? '', /AppArmor/);
      } finally {
        await sess.dispose();
      }
    };

    const appArmorWarn = 'warning: --mode auto is not available: AppArmor restricts unprivileged user namespaces; falling back to --mode basic';
    await runScenario([errorFrame], [appArmorWarn], 'in-auth-ambig');
    await runScenario([], [appArmorWarn, 'Error: authentication failed or timed out'], 'in-auth-ambig-stderr');
  });
});

describe('Path containment & ..-prefixed segment escape checks', () => {
  const tracker = createTempDirTracker();
  afterEach(() => tracker.cleanup());

  it('isStrictlyInsideRoot accepts legitimate ..-prefixed child segments with and without expectedDepth', () => {
    const root = path.resolve('/tmp/example-workspace/homes/root');
    for (const candidate of [
      path.join(root, '..foo'),
      path.join(root, '..hidden'),
      path.join(root, '...'),
      path.join(root, '..hidden', 'actor-1'),
      path.join(root, 'slot-1', '..hidden'),
      path.join(root, 'slot-1', '..', '..foo'),
    ]) {
      assert.equal(isStrictlyInsideRoot(candidate, root), true, `Expected true for ${candidate}`);
    }
    if (process.platform !== 'win32') {
      assert.equal(isStrictlyInsideRoot(path.join(root, '..\\foo'), root), true);
    }
    assert.equal(isStrictlyInsideRoot(path.join(root, '..foo'), root, 1), true);
    assert.equal(isStrictlyInsideRoot(path.join(root, '..foo'), root, 2), false);
    assert.equal(isStrictlyInsideRoot(path.join(root, '..hidden', 'actor-1'), root, 2), true);
    assert.equal(isStrictlyInsideRoot(path.join(root, '..hidden', 'actor-1'), root, 1), false);
  });

  it('isStrictlyInsideRoot strictly rejects root itself, parent directory escapes, and sibling prefix paths', () => {
    const root = path.resolve('/tmp/example-workspace/homes/root');
    for (const candidate of [
      root,
      path.resolve(root, '.'),
      path.resolve(root, '..'),
      path.resolve(root, '..', 'other'),
      path.resolve(root, '..', '..foo'),
      path.resolve(root, '..', 'root2', 'actor'),
      path.resolve(root, '..', 'root2', '..foo'),
      path.resolve(root, 'slot', '..', '..'),
      path.resolve(root, 'slot', '..', '..', 'escape'),
    ]) {
      assert.equal(isStrictlyInsideRoot(candidate, root), false, `Expected false for ${candidate}`);
    }
  });

  it('isStrictlyInsideRoot enforces realpath containment on disk for ..-prefixed directories and escaping symlinks', () => {
    const tmpDir = tracker.mkTmp('leaf-path-contain-harness-');
    const rootDir = path.join(tmpDir, 'homes-root');
    const hiddenSlot = path.join(rootDir, '..hidden');
    const hiddenActor = path.join(hiddenSlot, '..actor');
    const outsideDir = path.join(tmpDir, '..outside-escape');
    fs.mkdirSync(hiddenActor, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const escapingLink = path.join(rootDir, 'escape-link');
    fs.symlinkSync(outsideDir, escapingLink);

    const realRoot = fs.realpathSync(rootDir);
    assert.equal(isStrictlyInsideRoot(fs.realpathSync(hiddenSlot), realRoot, 1), true);
    assert.equal(isStrictlyInsideRoot(fs.realpathSync(hiddenActor), realRoot, 2), true);
    assert.equal(isStrictlyInsideRoot(fs.realpathSync(escapingLink), realRoot), false);
    assert.equal(isStrictlyInsideRoot(fs.realpathSync(outsideDir), realRoot), false);
  });

  it('extractOarTempFilePaths accepts OAR-managed temp files with ..-prefixed segments and rejects parent escapes or non-oar paths', () => {
    const tmpDir = tracker.mkTmp('leaf-path-contain-oar-');
    const primaryTmpRoot = path.join(tmpDir, '..hidden-tmp');
    const siblingPrefixTmpRoot = path.join(tmpDir, '..hidden-tmp2');
    const validOarDir = path.join(primaryTmpRoot, 'oar-mcp-123');
    const validOarSubdir = path.join(primaryTmpRoot, 'oar-opencode-prompt-456', '..nested');
    const nonOarHiddenDir = path.join(primaryTmpRoot, '..hidden');
    const nonOarDoubleDotOarDir = path.join(primaryTmpRoot, '..oar-fake');
    const parentEvilOarDir = path.join(tmpDir, 'oar-evil-parent');
    const siblingPrefixOarDir = path.join(siblingPrefixTmpRoot, 'oar-evil-sibling');

    for (const dir of [validOarDir, validOarSubdir, nonOarHiddenDir, nonOarDoubleDotOarDir, parentEvilOarDir, siblingPrefixOarDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const validHiddenFile = path.join(validOarDir, '..mcp.json');
    const validNestedPrompt = path.join(validOarSubdir, '..prompt.md');
    const nonOarHiddenFile = path.join(nonOarHiddenDir, 'secret.txt');
    const nonOarDoubleDotOarFile = path.join(nonOarDoubleDotOarDir, 'fake.json');
    const parentEvilFile = path.join(parentEvilOarDir, 'evil.json');
    const siblingPrefixEvilFile = path.join(siblingPrefixOarDir, 'sibling.json');
    for (const f of [validHiddenFile, validNestedPrompt, nonOarHiddenFile, nonOarDoubleDotOarFile, parentEvilFile, siblingPrefixEvilFile]) {
      fs.writeFileSync(f, '{}');
    }

    const escapingSymlink = path.join(validOarDir, 'escape-link.json');
    fs.symlinkSync(parentEvilFile, escapingSymlink);
    const lexicalEscape = path.join(primaryTmpRoot, '..', 'oar-evil-parent', 'evil.json');

    const extracted = extractOarTempFilePaths(
      [
        '--mcp-config', validHiddenFile,
        '--system-prompt-file', lexicalEscape,
        `--append-system-prompt-file=${escapingSymlink}`,
        '--mcp-config', path.join(primaryTmpRoot, '..'),
        '--mcp-config', primaryTmpRoot,
        '--mcp-config', nonOarHiddenFile,
        '--mcp-config', nonOarDoubleDotOarFile,
        '--mcp-config', siblingPrefixEvilFile,
      ],
      {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          instructions: [validNestedPrompt, lexicalEscape, escapingSymlink, nonOarHiddenFile, nonOarDoubleDotOarFile, siblingPrefixEvilFile],
        }),
      },
      primaryTmpRoot,
    );

    assert.deepEqual(extracted.sort(), [fs.realpathSync(validHiddenFile), fs.realpathSync(validNestedPrompt)].sort());
  });

  it('classifies agy "model ... is not recognized as a known model" as non-retryable model_unavailable', () => {
    const failure = classifyFailure({
      exitCode: 1,
      message: 'error: invalid model selection (gemini-2.5-pro): model gemini-2.5-pro is not recognized as a known model',
    });
    assert.equal(failure.kind, 'model_unavailable');
    assert.equal(failure.retryable, false);
    assert.equal(failure.configRefused, true);
    assert.equal(isDeterministicConfigRefusal(failure), true);
  });
});

describe('Multi-driver 403/400 failure classification parity & OAR bounded tool_call_input_delta accumulation', () => {
  const rootCtx = {
    agentPath: [] as const,
    isRoot: true,
    receivedAt: 1_700_000_000_000,
    frameHasTurnEnded: true,
  };

  it('D2a: structured HTTP 403 quota/billing/overloaded in OAR and Codex never false-trigger account_fatal, while explicit 403 ban/cancelled subscription still does', () => {
    const mapper = createOarEventMapper({
      fromOarInputId: (id) => id,
    });

    for (const [oarKind, msg] of [
      ['quota', 'You exceeded your current quota, please check your plan.'],
      ['quota', 'Tier limit enforced by upstream gateway'],
      ['billing', 'Organization spend limit exceeded'],
      ['overloaded', 'Upstream capacity temporarily unavailable'],
      ['rate_limited', 'Request throttled for workspace'],
    ] as const) {
      const endEv = mapper.mapEvent(
        {
          kind: 'turn_ended',
          outcome: {
            kind: 'failed',
            failure: oarKind,
            status: 403,
            reason: msg,
          },
        },
        rootCtx,
      );
      assert.ok(endEv);
      assert.equal(endEv.type, 'turn_ended');
      if (endEv.type === 'turn_ended') {
        assert.equal(endEv.failure?.kind, oarKind, `expected ${oarKind} for 403 "${msg}", got ${endEv.failure?.kind}`);
        assert.equal(endEv.failure?.httpStatus, 403);
        assert.notEqual(endEv.failure?.explicitAccountFatal, true);
      }
    }

    // Explicit 403 account ban or cancelled subscription MUST remain account_fatal
    for (const fatalMsg of ['Account suspended for ToS violation', 'Your subscription has been cancelled']) {
      const endEv = mapper.mapEvent(
        {
          kind: 'turn_ended',
          outcome: {
            kind: 'failed',
            failure: 'billing',
            status: 403,
            reason: fatalMsg,
          },
        },
        rootCtx,
      );
      assert.ok(endEv);
      assert.equal(endEv.type, 'turn_ended');
      if (endEv.type === 'turn_ended') {
        assert.equal(endEv.failure?.kind, 'account_fatal');
      }
    }

    // Codex structured codexErrorInfo with HTTP 403 & HTTP 400
    for (const [codexErrorInfo, expectedKind] of [
      [{ usageLimitExceeded: { httpStatusCode: 403 } }, 'quota'],
      [{ apiKeySpendLimitExceeded: { httpStatusCode: 403 } }, 'billing'],
      [{ organizationSpendLimitExceeded: { httpStatusCode: 403 } }, 'billing'],
      [{ policyCapacityUnavailable: { httpStatusCode: 403 } }, 'overloaded'],
      [{ contextWindowExceeded: { httpStatusCode: 400 } }, 'context_length'],
    ] as const) {
      const parsed = parseCodexStreamLine(
        JSON.stringify({
          type: 'turn.failed',
          error: {
            message: 'Request rejected by upstream',
            codexErrorInfo,
          },
        }),
      );
      assert.equal(parsed.failure?.kind, expectedKind);
      assert.equal(parsed.failure?.invalidRequest, undefined);
      assert.notEqual(parsed.failure?.kind, 'account_fatal');
    }
  });

  it('D2b: classifies HTTP 400 Anthropic/OpenAI/Kimi billing, quota, and context_length texts without invalidRequest config-refusal pollution', () => {
    const cases: ReadonlyArray<{ input: Parameters<typeof classifyFailure>[0]; expected: string }> = [
      {
        input: {
          httpStatus: 400,
          code: 'invalid_request_error',
          message: 'invalid_request_error: Your credit balance is too low to access the Anthropic API.',
        },
        expected: 'billing',
      },
      {
        input: {
          httpStatus: 400,
          code: 'invalid_request_error',
          message: 'invalid_request_error: You have reached your specified API usage limits.',
        },
        expected: 'quota',
      },
      {
        input: { httpStatus: 400, message: 'Prompt too long' },
        expected: 'context_length',
      },
      {
        input: { httpStatus: 400, message: 'Your input exceeds the context window of this model.' },
        expected: 'context_length',
      },
      {
        input: { httpStatus: 400, code: 'context.overflow', message: 'Request failed with context.overflow' },
        expected: 'context_length',
      },
      {
        input: { message: 'You exceeded your current quota, please check your plan and billing details.' },
        expected: 'quota',
      },
      {
        input: { message: 'Error: insufficient_quota' },
        expected: 'quota',
      },
      {
        input: { message: "You've hit your limit · resets 4pm (UTC)" },
        expected: 'quota',
      },
    ];

    for (const c of cases) {
      const res = classifyFailure(c.input);
      assert.equal(res.kind, c.expected, `expected ${c.expected} for ${JSON.stringify(c.input)}, got ${res.kind}`);
      assert.equal(res.invalidRequest, undefined);
      assert.equal(isDeterministicConfigRefusal(res), false);
    }
  });

  it('D6: accumulates tool_call_input_delta per (agentPath, callId) up to 32 KiB, redacts cross-chunk split secrets, and caps oversized tool outputs before redaction', () => {
    let scrubbedByteTotal = 0;
    const mapper = createOarEventMapper({
      fromOarInputId: (id) => id,
      scrubber: {
        redact: <T>(val: T) => redactValue(val) as T,
        redactText: (txt: string) => {
          scrubbedByteTotal += Buffer.byteLength(txt, 'utf8');
          return redactSecrets(txt);
        },
      },
    });

    const startEv = mapper.mapEvent(
      {
        kind: 'tool_call_started',
        callId: 'call-k1',
        toolName: 'Bash',
        input: '',
      },
      rootCtx,
    );
    // Split an API key across two delta chunks + trailing closing brace chunk
    const d1Ev = mapper.mapEvent(
      {
        kind: 'tool_call_input_delta',
        callId: 'call-k1',
        delta: '{"command":"curl -H \\"Authorization: Bearer sk-' + 'ant-api03-',
      },
      rootCtx,
    );
    const d2Ev = mapper.mapEvent(
      {
        kind: 'tool_call_input_delta',
        callId: 'call-k1',
        delta: 'SECRET1234567890ABCDEF\\" https://example.test","toolSummary":"Fetch endpoint',
      },
      rootCtx,
    );
    const lastUpd = mapper.mapEvent(
      {
        kind: 'tool_call_input_delta',
        callId: 'call-k1',
        delta: '"}',
      },
      rootCtx,
    );

    assert.ok(startEv && d1Ev && d2Ev && lastUpd);
    assert.equal(lastUpd.type, 'tool_updated');
    if (lastUpd.type === 'tool_updated') {
      assert.equal(lastUpd.input?.summary, 'Fetch endpoint');
      assert.ok(lastUpd.input?.command?.includes('https://example.test'));
      assert.equal(JSON.stringify(lastUpd.input).includes('SECRET1234567890ABCDEF'), false, 'split secret across chunks must be redacted after assembly');
    }

    // Folding events must retain the full accumulated input instead of the final 2-byte `"}` fragment
    const allEvents = [startEv, d1Ev, d2Ev, lastUpd].map((body, i) => ({
      ...body,
      seq: i + 1,
      receivedAt: 1_000 + i,
      sessionId: 'root-s2',
      agentPath: [] as const,
    }));
    const foldStore = createFoldCheckpointStore('root-s2');
    for (const ev of allEvents) foldStore.applyEvent(ev);
    const folded = foldStore.snapshot().state;
    const activeTool = Object.values(folded.activeTools)[0];
    assert.ok(activeTool);
    assert.equal(activeTool.input?.summary, 'Fetch endpoint');
    assert.ok(activeTool.input?.command?.includes('https://example.test'));

    // Oversized 512 KiB tool output must be capped to <= 16 KiB BEFORE scrubber runs
    scrubbedByteTotal = 0;
    const hugeOutput = `${'A'.repeat(512 * 1024)}\napi-key=super_secret_tail_999`;
    const endEv = mapper.mapEvent(
      {
        kind: 'tool_call_ended',
        callId: 'call-k1',
        toolName: 'Bash',
        content: hugeOutput,
        exitCode: 0,
      },
      rootCtx,
    );
    assert.ok(endEv);
    assert.equal(endEv.type, 'tool_ended');
    if (endEv.type === 'tool_ended') {
      assert.ok(Buffer.byteLength(endEv.output.stdout ?? '', 'utf8') <= AGY_TOOL_OUTPUT_MAX_BYTES + 128);
      // Scrubber saw bounded <=16KiB text (twice: raw + stdout), never 512 KiB!
      assert.ok(scrubbedByteTotal <= AGY_TOOL_OUTPUT_MAX_BYTES * 3, `expected bounded scrub bytes, got ${scrubbedByteTotal}`);
    }

    // Oversized > 32 KiB input delta stream is bounded at AGY_TOOL_INPUT_MAX_BYTES
    mapper.mapEvent({ kind: 'tool_call_started', callId: 'call-big', toolName: 'Write' }, rootCtx);
    for (let i = 0; i < 8; i += 1) {
      mapper.mapEvent({ kind: 'tool_call_input_delta', callId: 'call-big', delta: 'Z'.repeat(8 * 1024) }, rootCtx);
    }
    const bigLast = mapper.mapEvent({ kind: 'tool_call_input_delta', callId: 'call-big', delta: 'END' }, rootCtx);
    assert.ok(bigLast);
    assert.equal(bigLast.type, 'tool_updated');
    if (bigLast.type === 'tool_updated') {
      assert.ok(Buffer.byteLength(String(bigLast.input?.raw ?? ''), 'utf8') <= AGY_TOOL_INPUT_MAX_BYTES);
    }
  });
});

describe('Transient network/proxy/502 auth failures stay retryable provider across SSOT', () => {
  it('classifies auth-phase fetch failed, socket hang up, ECONNRESET, HTTP 502, and kind:auth ambiguous timeout as retryable provider', () => {
    const cases: Array<{ label: string; input: Parameters<typeof classifyFailure>[0]; expectAmbiguous?: boolean }> = [
      {
        label: 'fetch failed + socket hang up',
        input: { message: 'Authentication failed: fetch failed (socket hang up)', exitCode: 1 },
      },
      {
        label: 'ECONNRESET while refreshing token',
        input: { message: 'Authentication failed: ECONNRESET while refreshing token', exitCode: 1 },
      },
      {
        label: 'upstream HTTP 502 Bad Gateway',
        input: { httpStatus: 502, message: 'Authentication failed: upstream HTTP 502 Bad Gateway', exitCode: 1 },
      },
      {
        label: 'driver-tagged kind:auth with ambiguous timeout prose',
        input: { kind: 'auth', message: 'authentication failed or timed out', exitCode: 1 } as Parameters<typeof classifyFailure>[0],
        expectAmbiguous: true,
      },
      {
        label: 'driver-tagged kind:auth with fetch failed + socket hang up',
        input: { kind: 'auth', message: 'Authentication failed: fetch failed (socket hang up)', exitCode: 1 } as Parameters<typeof classifyFailure>[0],
      },
      {
        label: 'driver-tagged kind:auth with HTTP 502',
        input: { kind: 'auth', httpStatus: 502, message: 'Authentication failed: upstream HTTP 502 Bad Gateway', exitCode: 1 } as Parameters<typeof classifyFailure>[0],
      },
    ];

    for (const tc of cases) {
      const res = classifyFailure(tc.input);
      assert.equal(res.kind, 'provider', `${tc.label}: expected provider, got ${res.kind}`);
      assert.equal(res.retryable, true, `${tc.label}: expected retryable=true`);
      if (tc.expectAmbiguous) {
        assert.equal(res.authAmbiguous, true, `${tc.label}: expected authAmbiguous=true`);
      }
      assert.equal(
        isNetworkOrProxyAuthFailure({
          text: typeof tc.input === 'object' && tc.input && 'message' in tc.input ? tc.input.message : undefined,
          httpStatus: typeof tc.input === 'object' && tc.input && 'httpStatus' in tc.input ? tc.input.httpStatus : undefined,
        }),
        true,
        `${tc.label}: isNetworkOrProxyAuthFailure must be true`,
      );
    }

    // Explicit HTTP 401 or hard credential revocation MUST remain non-retryable auth even with network prose
    const hard401 = classifyFailure({
      httpStatus: 401,
      message: 'Authentication failed: HTTP 401 Unauthorized (fetch failed)',
      exitCode: 1,
    });
    assert.equal(hard401.kind, 'auth');
    assert.equal(hard401.retryable, false);
    assert.equal(
      isNetworkOrProxyAuthFailure({ httpStatus: 401, text: 'Authentication failed: fetch failed' }),
      false,
    );
  });
});

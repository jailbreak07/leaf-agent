import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  HARNESS_EFFORT_LEVELS,
  ModelConfirmationError,
  OAR_AGY_ACP_CAPABILITIES,
  OAR_CLAUDE_CAPABILITIES,
  OAR_CODEX_CAPABILITIES,
  OAR_DEVIN_ACP_CAPABILITIES,
  OAR_OPENCODE_ACP_CAPABILITIES,
  OarClaudeDriver,
  UnsupportedOptionError,
  buildAgyCliArgs,
  buildClaudeCliArgs,
  buildCliProviderArgs,
  buildCodexCliArgs,
  classifyFailure,
  createHarnessSession,
  isClaudeNoEffortModel,
  isDeterministicConfigRefusal,
  isEffortRefusalMessage,
  isHarnessEffort,
  normalizeAgyCliEffort,
  normalizeClaudeCliEffort,
  normalizeCodexCliEffort,
  normalizeOarEffort,
  openExternalOarSession,
  type CliProviderSpec,
  type ExternalOarModule,
  type ExternalOarSession,
  type HarnessEffort,
  type HarnessEvent,
} from '../src/index.ts';
import { buildClassifiedFailureFromOar } from '../src/oar/oar-event-mapper.ts';

import { waitForEvent as waitForEventBase } from './_test-helpers.ts';

const waitForEvent = (session: ReturnType<typeof createHarnessSession>, predicate: (ev: HarnessEvent) => boolean, timeoutMs = 15_000) => waitForEventBase(session, predicate, timeoutMs);

function createStubOarSession(id = 'stub-oar-session'): ExternalOarSession {
  return {
    id,
    async prompt() {
      return { request: { id: 'req-p' }, response: { body: { kind: 'accepted' } } };
    },
    async queue() {
      return { request: { id: 'req-q' }, response: { body: { kind: 'accepted' } } };
    },
    async abort() {
      return { request: { id: 'req-a' }, response: { body: { kind: 'accepted' } } };
    },
    rawEvents() {
      return () => {};
    },
    async dispose() {},
  };
}

function createFakeOarLoader(
  runtimeId: string,
  onSession: (options: Record<string, unknown>) => Promise<ExternalOarSession> | ExternalOarSession,
): () => Promise<ExternalOarModule> {
  return async () => ({
    defaultRuntimes: {
      get(id: string) {
        if (id !== runtimeId) return undefined;
        return {
          id,
          async installation() {
            return { kind: 'available', via: 'bundled' };
          },
          async session(_installation, sessionOptions) {
            return await onSession(sessionOptions);
          },
        };
      },
    },
  });
}


function writeFakeClaudeCliScript(scriptPath: string): Promise<void> {
  const source = `
import readline from 'node:readline';

const args = process.argv.slice(2);
function argVal(flag) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(flag + '=')) return args[i].slice(flag.length + 1);
  }
  return null;
}

const sessionId = argVal('--session-id') || argVal('--resume') || 'fake-claude-sess';
const requestedModel = argVal('--model') || 'claude-opus-4-6';
const requestedEffort = argVal('--effort') || null;
const clampMaxTo = process.env.FAKE_CLAUDE_CLAMP_MAX_TO || null;
const forceNoEffort = process.env.FAKE_CLAUDE_NO_EFFORT === '1';

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.type === 'control_request') {
    const subtype = msg.request?.subtype;
    if (subtype === 'get_settings') {
      let appliedEffort = requestedEffort ?? 'medium';
      if (forceNoEffort || /haiku/i.test(requestedModel)) {
        appliedEffort = null;
      } else if (clampMaxTo && requestedEffort === 'max') {
        appliedEffort = clampMaxTo;
      }
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: { applied: { model: requestedModel, effort: appliedEffort } },
        },
      });
      return;
    }
    send({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: {} },
    });
    return;
  }

  if (msg.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: sessionId, model: requestedModel });
    const out = JSON.stringify({ model: requestedModel, effort: requestedEffort, argv: args });
    send({
      type: 'assistant',
      session_id: sessionId,
      message: { id: 'msg-1', model: requestedModel, content: [{ type: 'text', text: out }] },
    });
    send({
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      result: out,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  }
});
`;
  return fs.writeFile(scriptPath, source, 'utf8');
}

describe('HarnessEffort union & OAR bridge effort normalization', () => {
  it('defines the full 8-level HarnessEffort scale aligned with upstream @botiverse/oar', () => {
    assert.deepEqual(HARNESS_EFFORT_LEVELS, [
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'persistent',
    ]);
    for (const level of HARNESS_EFFORT_LEVELS) {
      assert.equal(isHarnessEffort(level), true, `expected ${level} to be valid HarnessEffort`);
    }
    assert.equal(isHarnessEffort('ultra'), false);
    assert.equal(isHarnessEffort(''), false);
    assert.equal(isHarnessEffort(null), false);
    assert.equal(isHarnessEffort(undefined), false);

    const optErr = new UnsupportedOptionError('oar-agy', 'reasoningEffort', 'refused');
    assert.equal(optErr.code, 'unsupported_option');
    assert.equal(optErr.option, 'reasoningEffort');

    const modelErr = new ModelConfirmationError('oar-agy', 'model refused', {
      requested: 'gemini-neon',
      reported: 'gemini-flash',
    });
    assert.equal(modelErr.code, 'model_confirmation_failed');
  });

  it('preserves Claude xhigh verbatim (never rewrites xhigh -> max) and omits unsupported levels & Haiku models', () => {
    assert.equal(normalizeOarEffort('claude', 'low'), 'low');
    assert.equal(normalizeOarEffort('claude', 'medium'), 'medium');
    assert.equal(normalizeOarEffort('claude', 'high'), 'high');
    assert.equal(normalizeOarEffort('claude', 'xhigh'), 'xhigh');
    assert.equal(normalizeOarEffort('claude', 'max'), 'max');

    // Unsupported on Claude scale -> omitted rather than crashing open or silently rewriting
    assert.equal(normalizeOarEffort('claude', 'none'), undefined);
    assert.equal(normalizeOarEffort('claude', 'minimal'), undefined);
    assert.equal(normalizeOarEffort('claude', 'persistent'), undefined);
    assert.equal(normalizeOarEffort('claude', 'bogus' as HarnessEffort), undefined);

    // Non-effort Claude Haiku models omit effort so OAR does not crash on applied.effort === null
    assert.equal(isClaudeNoEffortModel('claude-haiku-4-5'), true);
    assert.equal(isClaudeNoEffortModel('claude/claude-3-5-haiku-20241022'), true);
    assert.equal(isClaudeNoEffortModel('haiku'), true);
    assert.equal(isClaudeNoEffortModel('claude-opus-4-6'), false);
    assert.equal(isClaudeNoEffortModel('claude-sonnet-4-6'), false);
    assert.equal(normalizeOarEffort('claude', 'high', 'claude-haiku-4-5'), undefined);
    assert.equal(normalizeOarEffort('claude', 'xhigh', 'claude/haiku'), undefined);
    assert.equal(normalizeOarEffort('claude', 'xhigh', 'claude/claude-opus-4-6'), 'xhigh');
  });

  it('prevents ACP/OAR open crashes on none/persistent/pinned models while preserving valid levels verbatim', () => {
    // Codex supports minimal..persistent; omits none at bridge layer to avoid model-specific open/turn crashes
    assert.equal(normalizeOarEffort('codex', 'none'), undefined);
    for (const lvl of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'] as const) {
      assert.equal(normalizeOarEffort('codex', lvl), lvl);
    }

    // Antigravity / OpenCode / Devin / generic ACP runtimes omit 'none' & 'persistent', preserve minimal..max
    for (const rt of ['antigravity', 'opencode', 'devin', 'kimi'] as const) {
      assert.equal(normalizeOarEffort(rt, 'none'), undefined, `${rt} must omit none`);
      assert.equal(normalizeOarEffort(rt, 'persistent'), undefined, `${rt} must omit persistent`);
      assert.equal(normalizeOarEffort(rt, 'bogus' as HarnessEffort), undefined, `${rt} must omit invalid`);
      for (const lvl of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
        assert.equal(normalizeOarEffort(rt, lvl), lvl, `${rt} must preserve ${lvl}`);
      }
    }

    // Antigravity models with pinned effort suffixes omit separate effort to prevent model-selection conflict;
    // base gemini-4-neon forwards low|medium|high|xhigh cleanly.
    assert.equal(normalizeOarEffort('antigravity', 'medium', 'gemini-4-carbon-high'), undefined);
    assert.equal(normalizeOarEffort('antigravity', 'high', 'agy/claude-opus-5-5-high'), undefined);
    assert.equal(normalizeOarEffort('antigravity', 'low', 'gemini-3.8-flash-minimal'), undefined);
    assert.equal(normalizeOarEffort('antigravity', 'low', 'agy/gemini-4-neon-xhigh'), undefined);
    for (const lvl of ['low', 'medium', 'high', 'xhigh'] as const) {
      assert.equal(normalizeOarEffort('antigravity', lvl, 'agy/gemini-4-neon'), lvl);
    }
    assert.equal(normalizeOarEffort('antigravity', 'xhigh', 'agy/gemini-neon'), 'xhigh');
  });

  it('wires normalized effort and Claude effortFallback cleanly into openExternalOarSession', async () => {
    const seen: Array<{ runtimeId: string; options: Record<string, unknown> }> = [];

    // 1. Claude xhigh -> forwarded verbatim with default effortFallback: 'lower'
    const claudeSess = await openExternalOarSession({
      runtimeId: 'claude',
      driverId: 'oar-claude',
      capabilities: OAR_CLAUDE_CAPABILITIES,
      options: { cwd: process.cwd(), model: 'claude/claude-opus-4-6', effort: 'xhigh' },
      loader: createFakeOarLoader('claude', (opts) => {
        seen.push({ runtimeId: 'claude', options: opts });
        return createStubOarSession('c1');
      }),
    });
    await claudeSess.dispose();
    assert.equal(seen[0]?.options.effort, 'xhigh');
    assert.equal(seen[0]?.options.effortFallback, 'lower');

    // 2. Claude Haiku + effort: 'high' -> omits both effort and effortFallback
    const haikuSess = await openExternalOarSession({
      runtimeId: 'claude',
      driverId: 'oar-claude',
      capabilities: OAR_CLAUDE_CAPABILITIES,
      options: { cwd: process.cwd(), model: 'claude/claude-haiku-4-5', effort: 'high' },
      loader: createFakeOarLoader('claude', (opts) => {
        seen.push({ runtimeId: 'claude', options: opts });
        return createStubOarSession('c2');
      }),
    });
    await haikuSess.dispose();
    assert.equal('effort' in (seen[1]?.options ?? {}), false);
    assert.equal('effortFallback' in (seen[1]?.options ?? {}), false);

    // 3. Antigravity / OpenCode / Devin with effort: 'none' -> omits effort & effortFallback (never crashes ACP)
    for (const [rt, driverId, caps] of [
      ['antigravity', 'oar-agy', OAR_AGY_ACP_CAPABILITIES],
      ['opencode', 'oar-opencode', OAR_OPENCODE_ACP_CAPABILITIES],
      ['devin', 'oar-devin', OAR_DEVIN_ACP_CAPABILITIES],
    ] as const) {
      let captured: Record<string, unknown> | null = null;
      const sess = await openExternalOarSession({
        runtimeId: rt,
        driverId,
        capabilities: caps,
        options: { cwd: process.cwd(), effort: 'none' },
        loader: createFakeOarLoader(rt, (opts) => {
          captured = opts;
          return createStubOarSession(`${rt}-none`);
        }),
      });
      await sess.dispose();
      assert.ok(captured !== null);
      assert.equal('effort' in captured, false, `${rt} must not forward effort='none'`);
      assert.equal('effortFallback' in captured, false, `${rt} must not forward effortFallback`);
    }

    // 4. Codex with effort: 'minimal' -> forwarded verbatim, no effortFallback
    let codexCaptured: Record<string, unknown> | null = null;
    const codexSess = await openExternalOarSession({
      runtimeId: 'codex',
      driverId: 'oar-codex',
      capabilities: OAR_CODEX_CAPABILITIES,
      options: { cwd: process.cwd(), model: 'codex/gpt-5', effort: 'minimal' },
      loader: createFakeOarLoader('codex', (opts) => {
        codexCaptured = opts;
        return createStubOarSession('codex-min');
      }),
    });
    await codexSess.dispose();
    assert.equal((codexCaptured as Record<string, unknown> | null)?.effort, 'minimal');
    assert.equal('effortFallback' in (codexCaptured ?? {}), false);
  });

  it('end-to-end real @botiverse/oar Claude runtime: preserves xhigh, clamps max->high via effortFallback, and opens Haiku without crash', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'leaf-effort-claude-'));
    const fakeCli = path.join(tmpDir, 'fake-claude.mjs');
    await writeFakeClaudeCliScript(fakeCli);

    try {
      const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeCli] });

      // 1. xhigh preserved verbatim through real @botiverse/oar claudeRuntime
      const s1 = createHarnessSession(
        await driver.open({ cwd: tmpDir, model: 'claude/claude-opus-4-6', effort: 'xhigh' }),
        { cwd: tmpDir },
      );
      try {
        assert.equal(s1.effort().value, 'xhigh');
        const done1 = waitForEvent(s1, (e) => e.type === 'turn_ended');
        await s1.prompt({ inputId: 'p1', text: 'check' });
        const ev1 = await done1;
        assert.equal(ev1.type, 'turn_ended');
        const parsed1 = JSON.parse(ev1.finalText ?? '{}') as { effort: string; argv: string[] };
        assert.equal(parsed1.effort, 'xhigh');
        assert.ok(parsed1.argv.includes('--effort'));
        assert.equal(parsed1.argv[parsed1.argv.indexOf('--effort') + 1], 'xhigh');
      } finally {
        await s1.dispose();
      }

      // 2. Model clamping max -> high succeeds cleanly via OAR effortFallback: 'lower'
      const s2 = createHarnessSession(
        await driver.open({
          cwd: tmpDir,
          model: 'claude/claude-sonnet-4-6',
          effort: 'max',
          env: { FAKE_CLAUDE_CLAMP_MAX_TO: 'high' },
        }),
        { cwd: tmpDir },
      );
      try {
        assert.equal(s2.effort().value, 'high');
      } finally {
        await s2.dispose();
      }

      // 3. Haiku omits effort and opens cleanly without triggering applied.effort === null refusal
      const s3 = createHarnessSession(
        await driver.open({
          cwd: tmpDir,
          model: 'claude/claude-haiku-4-5',
          effort: 'high',
        }),
        { cwd: tmpDir },
      );
      try {
        const done3 = waitForEvent(s3, (e) => e.type === 'turn_ended');
        await s3.prompt({ inputId: 'p3', text: 'check-haiku' });
        const ev3 = await done3;
        assert.equal(ev3.type, 'turn_ended');
        const parsed3 = JSON.parse(ev3.finalText ?? '{}') as { effort: string | null; argv: string[] };
        assert.equal(parsed3.effort, null);
        assert.equal(parsed3.argv.includes('--effort'), false);
      } finally {
        await s3.dispose();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Direct CLI driver effort boundaries (claude / codex / agy / cli-template)', () => {
  it('Claude CLI helper passes xhigh verbatim, omits none/minimal/persistent/invalid and Haiku models', () => {
    for (const lvl of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const args = buildClaudeCliArgs({ model: 'claude/claude-opus-4-6', effort: lvl });
      assert.equal(args[args.indexOf('--effort') + 1], lvl, `claude must forward ${lvl}`);
    }
    for (const lvl of ['none', 'minimal', 'persistent'] as const) {
      const args = buildClaudeCliArgs({ model: 'claude/claude-opus-4-6', effort: lvl });
      assert.equal(args.includes('--effort'), false, `claude must omit unsupported ${lvl}`);
    }
    assert.equal(normalizeClaudeCliEffort('bogus' as HarnessEffort), undefined);
    const haikuArgs = buildClaudeCliArgs({ model: 'claude/claude-haiku-4-5', effort: 'high' });
    assert.equal(haikuArgs.includes('--effort'), false, 'claude must omit --effort for Haiku');
  });

  it('Codex CLI helper forwards all 8 native effort levels including none and minimal, and rejects invalid values', () => {
    for (const lvl of HARNESS_EFFORT_LEVELS) {
      const args = buildCodexCliArgs({ model: 'codex/gpt-5.2', effort: lvl });
      assert.ok(
        args.includes(`model_reasoning_effort="${lvl}"`),
        `Codex CLI helper must forward model_reasoning_effort="${lvl}"`,
      );
      assert.equal(
        args.includes('features.goals=true'),
        false,
        `Codex CLI helper must not conflate effort="${lvl}" with features.goals=true`,
      );
    }
    assert.equal(normalizeCodexCliEffort('bogus' as HarnessEffort), undefined);
    const invalidArgs = buildCodexCliArgs({ effort: 'bogus' as HarnessEffort });
    assert.equal(invalidArgs.some((a) => a.includes('model_reasoning_effort')), false);
  });

  it('agy-stream-json forwards low..max, omits none/minimal/persistent/invalid, and respects pinned-effort models', () => {
    for (const lvl of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      const args = buildAgyCliArgs({ model: 'agy/gemini-neon', effort: lvl });
      assert.equal(args[args.indexOf('--effort') + 1], lvl, `agy must forward ${lvl}`);
    }
    for (const lvl of ['none', 'minimal', 'persistent'] as const) {
      const args = buildAgyCliArgs({ model: 'agy/gemini-neon', effort: lvl });
      assert.equal(args.includes('--effort'), false, `agy must omit ${lvl}`);
    }
    assert.equal(normalizeAgyCliEffort('bogus' as HarnessEffort), undefined);
    assert.equal(
      buildAgyCliArgs({ model: 'agy/gemini-3.8-flash-minimal', effort: 'high' }).includes('--effort'),
      false,
    );
    assert.equal(
      buildAgyCliArgs({ model: 'agy/gemini-4-carbon-high', effort: 'low' }).includes('--effort'),
      false,
    );
  });

  it('agy-stream-json forwards low..xhigh for base gemini-4-neon and omits --effort when unset or pinned', () => {
    for (const lvl of ['low', 'medium', 'high', 'xhigh'] as const) {
      assert.equal(normalizeAgyCliEffort(lvl, 'agy/gemini-4-neon'), lvl, `neon must forward ${lvl}`);
      const args = buildAgyCliArgs({ model: 'agy/gemini-4-neon', effort: lvl });
      assert.equal(args[args.indexOf('--effort') + 1], lvl, `neon must pass --effort ${lvl}`);
    }
    assert.equal(buildAgyCliArgs({ model: 'agy/gemini-4-neon' }).includes('--effort'), false);
    assert.equal(
      buildAgyCliArgs({ model: 'agy/gemini-4-neon-xhigh', effort: 'low' }).includes('--effort'),
      false,
    );
  });

  it('cli-template validates effort instead of blindly injecting none/persistent/invalid values', () => {
    const claudeSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'claude')!;
    const claudeArgs = buildCliProviderArgs(claudeSpec, {
      prompt: 'hi',
      cwd: '/tmp',
      model: 'claude/claude-opus-4-6',
      effort: 'xhigh',
    });
    assert.equal(claudeArgs[claudeArgs.indexOf('--effort') + 1], 'xhigh');

    const codexSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'codex')!;
    const codexMinimal = buildCliProviderArgs(codexSpec, {
      prompt: 'hi',
      cwd: '/tmp',
      model: 'codex/gpt-5',
      effort: 'minimal',
    });
    assert.ok(codexMinimal.includes('model_reasoning_effort="minimal"'));

    const customSpec: CliProviderSpec = {
      provider: 'custom-agent',
      bin: 'custom-agent',
      argsTemplate: ['run', '{{prompt}}'],
      outputFormat: 'jsonl',
      promptMode: 'arg',
      effortFlag: '--effort',
    };
    assert.equal(
      buildCliProviderArgs(customSpec, { prompt: 'hi', cwd: '/tmp', effort: 'none' }).includes('--effort'),
      false,
    );
    assert.equal(
      buildCliProviderArgs(customSpec, { prompt: 'hi', cwd: '/tmp', effort: 'persistent' }).includes('--effort'),
      false,
    );
    assert.equal(
      buildCliProviderArgs(customSpec, { prompt: 'hi', cwd: '/tmp', effort: 'bogus' as HarnessEffort }).includes('--effort'),
      false,
    );
    const customHigh = buildCliProviderArgs(customSpec, { prompt: 'hi', cwd: '/tmp', effort: 'xhigh' });
    assert.equal(customHigh[customHigh.indexOf('--effort') + 1], 'xhigh');

    const restrictedSpec: CliProviderSpec = {
      ...customSpec,
      supportedEfforts: ['low', 'high'],
    };
    assert.equal(
      buildCliProviderArgs(restrictedSpec, { prompt: 'hi', cwd: '/tmp', effort: 'max' }).includes('--effort'),
      false,
    );
    const restrictedHigh = buildCliProviderArgs(restrictedSpec, { prompt: 'hi', cwd: '/tmp', effort: 'high' });
    assert.equal(restrictedHigh[restrictedHigh.indexOf('--effort') + 1], 'high');
  });
});

describe('Deterministic config/model/effort refusal classification', () => {
  it('classifies UnsupportedOptionError, ModelConfirmationError, and model_unavailable as non-retryable deterministic failures', () => {
    const optErr = new UnsupportedOptionError(
      'oar-agy',
      'reasoningEffort',
      'session/new advertises no thought_level config option, so effort high cannot be applied',
    );
    const optClassified = classifyFailure(optErr);
    assert.equal(optClassified.kind, 'unknown');
    assert.equal(optClassified.retryable, false);
    assert.equal(optClassified.invalidRequest, true);
    assert.equal(optClassified.configRefused, true);
    assert.equal(optClassified.code, 'unsupported_option');
    assert.equal(optClassified.refusedOption, 'reasoningEffort');
    assert.equal(isDeterministicConfigRefusal(optClassified), true);

    const modelErr = new ModelConfirmationError(
      'oar-agy',
      'Antigravity could not confirm model gemini-neon-max; native model=gemini-neon, thought_level=xhigh',
      { requested: 'gemini-neon-max', reported: 'gemini-neon' },
    );
    const modelClassified = classifyFailure(modelErr);
    assert.equal(modelClassified.kind, 'model_unavailable');
    assert.equal(modelClassified.retryable, false);
    assert.equal(modelClassified.configRefused, true);
    assert.equal(modelClassified.code, 'model_confirmation_failed');
    assert.equal(isDeterministicConfigRefusal(modelClassified), true);

    const oarRuntimeFailure = Object.assign(new Error('Invalid params: unknown model foo-99'), {
      name: 'RuntimeFailureError',
      failure: 'model_unavailable',
    });
    const rtClassified = classifyFailure(oarRuntimeFailure);
    assert.equal(rtClassified.kind, 'model_unavailable');
    assert.equal(rtClassified.retryable, false);
    assert.equal(rtClassified.configRefused, true);
    assert.equal(isDeterministicConfigRefusal(rtClassified), true);
  });

  it('classifies flattened OAR/CLI effort and model refusal messages as non-retryable even with exitCode=1', () => {
    const effortMessages = [
      'session/set_config_option thinking_level=none was refused: Invalid params (unknown reasoning_effort value)',
      'session/set_config_option left thinking_level at high although effort max was requested',
      'session/new advertises no thought_level config option, so effort high cannot be applied',
      'effort medium conflicts with high in model gemini-4-carbon-high',
      'claude sends no effort for claude-haiku-4-5 (the model takes none), so effort high would be dropped',
      'claude applies effort high for claude-sonnet-4-6 although max was requested',
      "claude's get_settings answer names no applied effort, so effort xhigh cannot be confirmed",
      'codex thread/start kept effort medium although effort max was requested',
      'codex thread/settings/update effort=max failed: invalid params',
      "Unknown --effort value 'bogus' -- ignoring it and using the default effort",
    ];

    for (const msg of effortMessages) {
      assert.equal(isEffortRefusalMessage(msg), true, `expected effort refusal match: ${msg}`);
      const classified = classifyFailure({ message: msg, exitCode: 1 });
      assert.equal(classified.retryable, false, `must be non-retryable: ${msg}`);
      assert.equal(classified.invalidRequest, true, `must set invalidRequest: ${msg}`);
      assert.equal(classified.configRefused, true, `must set configRefused: ${msg}`);
      assert.equal(classified.code, 'unsupported_option', `must set code unsupported_option: ${msg}`);
      assert.equal(classified.refusedOption, 'reasoningEffort', `must set refusedOption: ${msg}`);
      assert.equal(isDeterministicConfigRefusal(classified), true);
    }

    const modelMessages = [
      'Antigravity could not confirm model gemini-neon-max; native model=gemini-neon, thought_level=xhigh',
      'codex thread/start kept model gpt-5-old although gpt-6.3-astra was requested',
    ];
    for (const msg of modelMessages) {
      const classified = classifyFailure({ message: msg, exitCode: 1 });
      assert.equal(classified.kind, 'model_unavailable');
      assert.equal(classified.retryable, false);
      assert.equal(classified.configRefused, true);
      assert.equal(isDeterministicConfigRefusal(classified), true);
    }
  });

  it('maps upstream OAR effort refusals, UnsupportedOptionError, ModelConfirmationError, and RuntimeFailureError cleanly in external-bridge', async () => {
    // 1. Upstream UnsupportedOptionError('effort', ...) -> Leaf UnsupportedOptionError('reasoningEffort')
    await assert.rejects(
      () =>
        openExternalOarSession({
          runtimeId: 'antigravity',
          driverId: 'oar-agy',
          capabilities: OAR_AGY_ACP_CAPABILITIES,
          options: { cwd: process.cwd(), effort: 'high' },
          loader: createFakeOarLoader('antigravity', () => {
            throw Object.assign(
              new Error('session/new advertises no thought_level config option, so effort high cannot be applied'),
              { name: 'UnsupportedOptionError', option: 'effort' },
            );
          }),
        }),
      (err: unknown) =>
        err instanceof UnsupportedOptionError &&
        err.option === 'reasoningEffort' &&
        err.code === 'unsupported_option' &&
        classifyFailure(err).retryable === false &&
        classifyFailure(err).configRefused === true,
    );

    // 2. Upstream plain Error from applyAcpEffort -> upgraded to Leaf UnsupportedOptionError('reasoningEffort')
    await assert.rejects(
      () =>
        openExternalOarSession({
          runtimeId: 'antigravity',
          driverId: 'oar-agy',
          capabilities: OAR_AGY_ACP_CAPABILITIES,
          options: { cwd: process.cwd(), effort: 'max' },
          loader: createFakeOarLoader('antigravity', () => {
            throw new Error('session/set_config_option thinking_level=max was refused: Invalid params');
          }),
        }),
      (err: unknown) =>
        err instanceof UnsupportedOptionError &&
        err.option === 'reasoningEffort' &&
        err.code === 'unsupported_option' &&
        isDeterministicConfigRefusal(classifyFailure(err)),
    );

    // 3. Upstream plain Error from claudeEffortRefusal -> upgraded to Leaf UnsupportedOptionError('reasoningEffort')
    await assert.rejects(
      () =>
        openExternalOarSession({
          runtimeId: 'claude',
          driverId: 'oar-claude',
          capabilities: OAR_CLAUDE_CAPABILITIES,
          options: { cwd: process.cwd(), effort: 'high' },
          loader: createFakeOarLoader('claude', () => {
            throw new Error('claude applies effort xhigh for claude-opus-4-6 although high was requested');
          }),
        }),
      (err: unknown) =>
        err instanceof UnsupportedOptionError &&
        err.option === 'reasoningEffort' &&
        err.code === 'unsupported_option' &&
        isDeterministicConfigRefusal(classifyFailure(err)),
    );

    // 5. Upstream OAR ResumeCwdError (UnsupportedOptionError on `cwd` with resume reason)
    //    -> mapped to SessionUnavailableError (`session_not_found` for `not_listed`,
    //    `session_resume_unavailable` for `other_cwd`/`cwd_unreported`/`listing_unavailable`)
    //    so Runner/execd invalidate the stale session instead of wedging on deterministic config refusal.
    await assert.rejects(
      () =>
        openExternalOarSession({
          runtimeId: 'antigravity',
          driverId: 'oar-agy',
          capabilities: OAR_AGY_ACP_CAPABILITIES,
          options: { cwd: process.cwd(), sessionId: 'stale-acp-1' },
          loader: createFakeOarLoader('antigravity', () => {
            throw Object.assign(
              new Error('cannot confirm the saved directory of session stale-acp-1; this runtime resumes in its saved directory, so open a new session instead'),
              { name: 'UnsupportedOptionError', option: 'cwd', reason: 'not_listed', sessionId: 'stale-acp-1' },
            );
          }),
        }),
      (err: unknown) => {
        const rec = err as { name?: string; code?: string; reason?: string; sessionId?: string };
        return (
          !(err instanceof UnsupportedOptionError) &&
          rec.name === 'SessionUnavailableError' &&
          rec.code === 'session_not_found' &&
          rec.reason === 'not_listed' &&
          rec.sessionId === 'stale-acp-1'
        );
      },
    );

    await assert.rejects(
      () =>
        openExternalOarSession({
          runtimeId: 'kimi',
          driverId: 'oar-kimi',
          capabilities: OAR_AGY_ACP_CAPABILITIES,
          options: { cwd: process.cwd(), sessionId: 'moved-acp-1' },
          loader: createFakeOarLoader('kimi', () => {
            throw Object.assign(
              new Error('session moved-acp-1 lives in /tmp/other and this runtime resumes it only there'),
              { name: 'UnsupportedOptionError', option: 'cwd', reason: 'other_cwd', sessionId: 'moved-acp-1' },
            );
          }),
        }),
      (err: unknown) => {
        const rec = err as { name?: string; code?: string; reason?: string; sessionId?: string };
        return (
          !(err instanceof UnsupportedOptionError) &&
          rec.name === 'SessionUnavailableError' &&
          rec.code === 'session_resume_unavailable' &&
          rec.reason === 'other_cwd' &&
          rec.sessionId === 'moved-acp-1'
        );
      },
    );

    // 4. Upstream RuntimeFailureError('model_unavailable') -> preserves kind/code for classifyFailure
    await assert.rejects(
      () =>
        openExternalOarSession({
          runtimeId: 'antigravity',
          driverId: 'oar-agy',
          capabilities: OAR_AGY_ACP_CAPABILITIES,
          options: { cwd: process.cwd(), model: 'agy/nonexistent-model' },
          loader: createFakeOarLoader('antigravity', () => {
            throw Object.assign(new Error('Invalid params: model does not exist'), {
              name: 'RuntimeFailureError',
              failure: 'model_unavailable',
            });
          }),
        }),
      (err: unknown) => {
        const classified = classifyFailure(err);
        return (
          err instanceof Error &&
          (err as Error & { code?: string }).code === 'model_unavailable' &&
          classified.kind === 'model_unavailable' &&
          classified.retryable === false &&
          classified.configRefused === true
        );
      },
    );
  });

  it('prevents oar-event-mapper from clobbering deterministic effort refusal into retryable provider failure', () => {
    const mapped = buildClassifiedFailureFromOar(
      {
        failure: 'provider',
        reason: 'Unsupported reasoning_effort value "max" for this model',
        status: 400,
      },
      1_700_000_000_000,
    );
    assert.equal(mapped.kind, 'unknown');
    assert.equal(mapped.retryable, false);
    assert.equal(mapped.invalidRequest, true);
    assert.equal(mapped.configRefused, true);
    assert.equal(mapped.refusedOption, 'reasoningEffort');
    assert.equal(isDeterministicConfigRefusal(mapped), true);
  });
});

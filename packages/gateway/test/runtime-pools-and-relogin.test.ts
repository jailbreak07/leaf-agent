import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { PersistentDelegateSessionPool, buildPersistentDelegateKey } from '../../execd/src/delegate/persistent-pool.ts';
import { DelegateAdapter } from '../../execd/src/delegate/rpc-runner.ts';
import { dispatchDaemonRpcMethod } from '../../execd/src/tools/daemon-tool-handler.ts';
import { readRuntimeStateSnapshotSync } from '../../platform/src/index.ts';
import { resolveSlotReauthEpoch } from '../../runner/src/harness-turn-executors.ts';
import { PersistentWorkerLifecycleManager } from '../../runner/src/worker-lifecycle.ts';
import type { PersistentCliSessionHandle } from '../../runner/src/worker-lifecycle-helpers.ts';
import {
  clearCliOnboardingActionsForTests,
  detectClientLocality,
  extractSafeAuthUrl,
  extractSafeDeviceCode,
  getCliOnboardingActionJobAsync,
  getCliOnboardingFallbackCommand,
  isLoopbackRedirectAuthUrl,
  resolveCliOnboardingActionSpec,
  sanitizeActionOutputLines,
  sanitizeRuntimePoolText,
  shouldUseCodexDeviceAuth,
  startCliOnboardingActionJob,
  submitCliOnboardingActionInput,
  validateRuntimePoolNodeId,
  validateRuntimePoolSlotId,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionJob,
  type GatewayCliOnboardingActionRunner,
  type RuntimePoolSlotView,
} from '../src/index.ts';
import { postJson } from './helpers/http.ts';
import { createIsolatedRouteContext } from './helpers/route-context.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { createTmpDirTracker, writeJson } from './helpers/tmp.ts';

const stacks: GatewayStackHandle[] = [];
const { makeTmpDir, cleanup: cleanupTmpDirs } = createTmpDirTracker('leaf-gw-runtime-pools-');

afterEach(async () => {
  while (stacks.length > 0) {
    await stacks.pop()!.cleanup().catch(() => undefined);
  }
  cleanupTmpDirs();
  clearCliOnboardingActionsForTests();
});

function makeFakeBins(tmp: string, bins: string[]): string {
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const bin of bins) {
    fs.writeFileSync(path.join(binDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  return binDir;
}

function quarantinedSlot(now: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cooldownUntil: null,
    consecutive429s: 0,
    lastUsedAt: now - 5_000,
    last429At: null,
    authQuarantinedAt: now - 2_000,
    authQuarantinedUntil: now + 3_600_000,
    authQuarantineReason: '401 Unauthorized',
    authQuarantineErrorCode: 'AUTH_REQUIRED',
    ...extra,
  };
}

function makeFakeReq(opts: {
  host?: string;
  xForwardedProto?: string;
  xForwardedHost?: string;
  remoteAddress?: string;
  encrypted?: boolean;
}): IncomingMessage {
  const headers: Record<string, string> = {};
  if (opts.host) headers.host = opts.host;
  if (opts.xForwardedProto) headers['x-forwarded-proto'] = opts.xForwardedProto;
  if (opts.xForwardedHost) headers['x-forwarded-host'] = opts.xForwardedHost;
  return {
    headers,
    socket: {
      remoteAddress: opts.remoteAddress ?? '127.0.0.1',
      ...(opts.encrypted ? { encrypted: true } : {}),
    },
  } as unknown as IncomingMessage;
}

describe('Gateway runtime pools status, clear-auth, and device-auth reauth routes', () => {
  it('validates nodeId/slotId strictly, sanitizes sensitive text, and extracts deviceCode + headless --device-auth specs', () => {
    assert.equal(validateRuntimePoolNodeId('node-east-1'), 'node-east-1');
    assert.equal(validateRuntimePoolNodeId('local'), 'local');
    for (const bad of ['../etc', 'a..b', '__proto__', 'node/sub', 'a'.repeat(65)]) {
      assert.equal(validateRuntimePoolNodeId(bad), null);
    }

    assert.equal(validateRuntimePoolSlotId('codex:default'), 'codex:default');
    assert.equal(validateRuntimePoolSlotId('slot-alpha_1'), 'slot-alpha_1');
    for (const bad of ['../secret', 'slot$cmd', 'constructor', 'user@example.com']) {
      assert.equal(validateRuntimePoolSlotId(bad), null);
    }

    const redacted = sanitizeRuntimePoolText(
      'Auth failed for owner@example.com with Bearer sk-proj-' + 'supersecret1234567890abcdef at /home/testuser/.codex/auth.json refresh_token=rt_secret_val',
    );
    assert.ok(redacted);
    assert.ok(!redacted.includes('owner@example.com'));
    assert.ok(!redacted.includes('sk-proj-' + 'supersecret1234567890abcdef'));
    assert.ok(!redacted.includes('/home/testuser'));
    assert.ok(!redacted.includes('rt_secret_val'));
    assert.ok(redacted.includes('[REDACTED_EMAIL]'));

    assert.equal(shouldUseCodexDeviceAuth({ platform: 'linux', env: {} }), true);
    assert.equal(shouldUseCodexDeviceAuth({ platform: 'linux', env: { DISPLAY: ':0' } }), false);
    assert.equal(shouldUseCodexDeviceAuth({ platform: 'darwin', env: {} }), false);
    assert.equal(shouldUseCodexDeviceAuth({ deviceAuth: true, platform: 'darwin', env: {} }), true);
    assert.equal(getCliOnboardingFallbackCommand('cli-codex', 'login', 'linux', { deviceAuth: true }), 'codex login --device-auth');
    assert.equal(getCliOnboardingFallbackCommand('cli-codex', 'login', 'linux', { deviceAuth: false }), 'codex login');

    const tmp = makeTmpDir('leaf-rp-spec-');
    const binDir = makeFakeBins(tmp, ['codex']);
    const specRes = resolveCliOnboardingActionSpec('cli-codex', 'login', {
      env: { HOME: tmp, PATH: binDir },
      platform: 'linux',
      includeSystemDirs: false,
      deviceAuth: true,
      envAdditions: { HOME: path.join(tmp, 'slot-home'), CODEX_HOME: path.join(tmp, 'slot-home', '.codex') },
    });
    assert.equal(specRes.ok, true);
    if (specRes.ok) {
      assert.deepEqual(specRes.spec.args, ['login', '--device-auth']);
      assert.equal(specRes.spec.fallbackCommand, 'codex login --device-auth');
      assert.equal(specRes.spec.envAdditions?.CODEX_HOME, path.join(tmp, 'slot-home', '.codex'));
    }

    const lines1 = sanitizeActionOutputLines(
      '\x1b[32mOpen https://auth.openai.com/codex/device?token=secret123\x1b[0m\nEnter this one-time code (expires in 15m):\nABCD-12345\nuser=alice@example.com\n',
    );
    assert.equal(extractSafeAuthUrl(lines1), 'https://auth.openai.com/codex/device');
    assert.equal(extractSafeDeviceCode(lines1), 'ABCD-12345');
    assert.ok(!lines1.join('\n').includes('alice@example.com'));

    assert.equal(extractSafeDeviceCode(['Visit https://auth.example.com/device', 'One-time code: K9M2-P4Q7']), 'K9M2-P4Q7');
    assert.equal(extractSafeDeviceCode(['Standalone line:', 'Q7R8-T9V2']), 'Q7R8-T9V2');
    assert.equal(extractSafeDeviceCode(['AUTH-ERROR', 'HTTP-401', 'token=[REDACTED]']), null);
  });

  it('GET /api/runtime-pools returns sanitized local & remote pool statuses without leaking credentials, emails, or host paths', async () => {
    const tmp = makeTmpDir('leaf-rp-list-');
    const now = Date.now();
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      pools: {
        codex: {
          slots: [
            {
              id: 'slot-codex-1',
              seedHomeDir: path.join(tmp, 'private-seed-homes', 'slot-codex-1'),
              upstreamProxyUrl: 'http://proxy-user:proxy-pass@127.0.0.1:8888',
              enabled: true,
            },
            {
              id: 'slot-codex-healthy',
              seedHomeDir: path.join(tmp, 'private-seed-homes', 'slot-codex-healthy'),
              enabled: true,
            },
          ],
        },
      },
    });

    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 7,
      updatedAt: now - 1_000,
      pools: { codex: ['slot-codex-1', 'slot-codex-probation'], agy: ['acct-rate-limited', 'acct-halted'] },
      runtimes: {
        'slot-codex-1': quarantinedSlot(now, {
          authQuarantineReason:
            '401 Unauthorized for operator@example.com bearer sk-proj-' + 'topsecret999999999999999 at /var/lib/leaf/codex-homes/slot-codex-1/.codex/auth.json',
          authQuarantineSeedHash: 'deadbeef1234567890',
          authId: '100-secretauthid',
          authRev: 7,
        }),
        'slot-codex-probation': {
          cooldownUntil: now + 45_000,
          consecutive429s: 0,
          lastUsedAt: now - 3_000,
          last429At: null,
          authProbationUntil: now + 45_000,
          authProbationReason: 'ambiguous startup auth timeout',
        },
        'acct-rate-limited': { cooldownUntil: now + 120_000, consecutive429s: 2, lastUsedAt: now - 10_000, last429At: now - 1_000 },
        'acct-halted': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 60_000, last429At: null },
      },
    });

    writeJson(path.join(tmp, 'locks', 'runtime-halted-acct-halted.json'), {
      runtimeId: 'acct-halted',
      agentType: 'agy',
      haltedAt: now - 50_000,
      reason: '403 account suspended for suspended@example.com',
      errorCode: 'ACCOUNT_FATAL_403',
    });

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        env: { HOME: tmp, LEAF_NODE_ID: 'worker-local-1', LEAF_SLOT_POOLS_FILE: poolsFile },
      },
    });
    stacks.push(stack);
    stack.kernel.nodeRegistry.registerNode({
      nodeId: 'remote-node-1',
      os: 'linux',
      arch: 'x64',
      status: 'online',
      runtimes: [{ agentType: 'claude', maxConcurrency: 2, availableConcurrency: 1, health: 'degraded' }],
    });
    const base = stack.baseUrl;

    const res = await fetch(`${base}/api/runtime-pools`);
    assert.equal(res.status, 200);
    const rawText = await res.text();
    const body = JSON.parse(rawText) as {
      ok: boolean;
      localNodeId: string;
      stateRevision: number;
      slots: RuntimePoolSlotView[];
    };

    assert.equal(body.ok, true);
    assert.equal(body.localNodeId, 'worker-local-1');
    assert.equal(body.stateRevision, 7);

    for (const secret of [
      'operator@example.com',
      'suspended@example.com',
      'sk-proj-' + 'topsecret999999999999999',
      'proxy-pass',
      'private-seed-homes',
      '/var/lib/leaf',
      'deadbeef1234567890',
      '100-secretauthid',
    ]) {
      assert.ok(!rawText.includes(secret), `must not leak ${secret}`);
    }

    const byKey = new Map(body.slots.map((s) => [`${s.nodeId}:${s.slotId}`, s]));
    const codexQuarantined = byKey.get('worker-local-1:slot-codex-1');
    assert.ok(codexQuarantined);
    assert.equal(codexQuarantined.cli, 'codex');
    assert.equal(codexQuarantined.status, 'auth_required');
    assert.ok(codexQuarantined.quarantinedUntil && codexQuarantined.quarantinedUntil > now);
    assert.ok(codexQuarantined.quarantineReason?.includes('[REDACTED_EMAIL]'));
    assert.equal(codexQuarantined.reauthCommandHint, 'codex login --device-auth');
    assert.equal(codexQuarantined.reauthMode, 'device_auth');
    assert.equal(codexQuarantined.reauthSupported, true);
    assert.equal(codexQuarantined.clearAuthSupported, true);

    assert.equal(byKey.get('worker-local-1:slot-codex-healthy')?.status, 'healthy');
    assert.equal(byKey.get('worker-local-1:slot-codex-probation')?.status, 'probation');
    assert.equal(byKey.get('worker-local-1:acct-rate-limited')?.status, 'rate_limited');

    const haltedSlot = byKey.get('worker-local-1:acct-halted');
    assert.equal(haltedSlot?.status, 'halted_fatal');
    assert.equal(haltedSlot?.clearAuthSupported, false);
    assert.equal(haltedSlot?.reauthSupported, false);

    const remoteSlot = byKey.get('remote-node-1:claude:pool');
    assert.equal(remoteSlot?.status, 'degraded');
    assert.equal(remoteSlot?.scope, 'node_aggregate');
    assert.equal(remoteSlot?.reauthCommandHint, 'claude auth login');

    assert.equal((await fetch(`${base}/api/runtime-pools`, { method: 'POST' })).status, 405);
  });

  it('enforces owner auth, CSRF, parameter validation, traversal blocking, and manual clear-auth with halted-fatal protection', async () => {
    const tmp = makeTmpDir('leaf-rp-clear-');
    const now = Date.now();

    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 3,
      updatedAt: now - 1_000,
      pools: { codex: ['slot-codex-1'], agy: ['acct-halted'] },
      runtimes: {
        'slot-codex-1': quarantinedSlot(now, { authId: '100-abc', authRev: 3 }),
        'acct-halted': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 10_000, last429At: null },
      },
    });
    const haltSentinelPath = path.join(tmp, 'locks', 'runtime-halted-acct-halted.json');
    writeJson(haltSentinelPath, {
      runtimeId: 'acct-halted',
      agentType: 'agy',
      haltedAt: now - 10_000,
      reason: '403 suspended',
      errorCode: 'ACCOUNT_FATAL_403',
    });

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: 'owner-passphrase-i4029',
        editorToken: 'editor-token-i4029',
        env: { HOME: tmp, LEAF_NODE_ID: 'node-main' },
      },
    });
    stacks.push(stack);
    stack.kernel.nodeRegistry.registerNode({
      nodeId: 'remote-node-2',
      os: 'linux',
      arch: 'x64',
      status: 'online',
      runtimes: [],
    });
    const base = stack.baseUrl;

    const ownerHeaders = { authorization: 'Bearer owner-passphrase-i4029' };
    const editorHeaders = { authorization: 'Bearer editor-token-i4029' };

    assert.equal((await fetch(`${base}/api/runtime-pools`)).status, 401);
    assert.equal((await fetch(`${base}/api/runtime-pools`, { headers: editorHeaders })).status, 200);
    assert.equal((await postJson(`${base}/api/runtime-pools/node-main/slot-codex-1/clear-auth`, {}, editorHeaders)).status, 403);
    assert.equal(
      (await postJson(`${base}/api/runtime-pools/node-main/slot-codex-1/clear-auth`, {}, { ...ownerHeaders, origin: 'https://evil.example' })).status,
      403,
    );

    for (const badPath of [
      '/api/runtime-pools/node-main/..%2fetc/clear-auth',
      '/api/runtime-pools/..%2e/slot-codex-1/clear-auth',
      '/api/runtime-pools/__proto__/slot-codex-1/clear-auth',
      '/api/runtime-pools/node-main/constructor/clear-auth',
      '/api/runtime-pools/node-main/slot$bad/reauth',
    ]) {
      const badRes = await postJson(`${base}${badPath}`, {}, ownerHeaders);
      assert.equal(badRes.status, 400, `Expected 400 for ${badPath}, got ${badRes.status}`);
    }

    assert.equal((await postJson(`${base}/api/runtime-pools/unknown-node/slot-codex-1/clear-auth`, {}, ownerHeaders)).status, 404);
    assert.equal((await postJson(`${base}/api/runtime-pools/node-main/nonexistent-slot/clear-auth`, {}, ownerHeaders)).status, 404);
    assert.equal((await postJson(`${base}/api/runtime-pools/remote-node-2/slot-codex-1/clear-auth`, {}, ownerHeaders)).status, 501);
    assert.equal((await postJson(`${base}/api/runtime-pools/node-main/acct-halted/clear-auth`, {}, ownerHeaders)).status, 409);
    assert.equal(fs.existsSync(haltSentinelPath), true, '403 halt sentinel must never be deleted');

    const clearRes = await postJson<{
      ok: boolean;
      cleared: boolean;
      alreadyHealthy: boolean;
      stateRevision: number;
      slot: RuntimePoolSlotView;
    }>(`${base}/api/runtime-pools/node-main/slot-codex-1/clear-auth`, {}, ownerHeaders);
    assert.equal(clearRes.status, 200);
    assert.equal(clearRes.body.ok, true);
    assert.equal(clearRes.body.cleared, true);
    assert.equal(clearRes.body.alreadyHealthy, false);
    assert.equal(clearRes.body.stateRevision, 4);
    assert.equal(clearRes.body.slot.status, 'healthy');
    assert.equal(clearRes.body.slot.quarantinedUntil, null);
    assert.equal(clearRes.body.slot.quarantineReason, null);

    const diskState = JSON.parse(fs.readFileSync(path.join(tmp, 'runtime-state.json'), 'utf8')) as {
      stateRevision: number;
      runtimes: Record<string, Record<string, unknown>>;
    };
    assert.equal(diskState.stateRevision, 4);
    assert.equal(diskState.runtimes['slot-codex-1']?.authQuarantinedUntil, undefined);
    assert.equal(diskState.runtimes['slot-codex-1']?.authId, undefined);

    const repeatRes = await postJson<{ cleared: boolean; alreadyHealthy: boolean }>(
      `${base}/api/runtime-pools/node-main/slot-codex-1/clear-auth`,
      {},
      ownerHeaders,
    );
    assert.equal(repeatRes.status, 200);
    assert.equal(repeatRes.body.cleared, false);
    assert.equal(repeatRes.body.alreadyHealthy, true);
  });

  it('POST /api/runtime-pools/:nodeId/:slotId/reauth runs codex --device-auth with server-side seedHomeDir, extracts deviceCode/authUrl, and auto-clears quarantine on success', async () => {
    const tmp = makeTmpDir('leaf-rp-reauth-');
    const binDir = makeFakeBins(tmp, ['codex']);
    const trustedSeedHome = path.join(tmp, 'trusted-homes', 'slot-codex-1');
    fs.mkdirSync(trustedSeedHome, { recursive: true });
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      pools: {
        codex: {
          slots: [
            { id: 'slot-codex-1', seedHomeDir: trustedSeedHome, enabled: true },
            { id: 'slot-codex-fail', seedHomeDir: path.join(tmp, 'trusted-homes', 'slot-codex-fail'), enabled: true },
          ],
        },
      },
    });

    const now = Date.now();
    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 2,
      updatedAt: now - 1_000,
      pools: { codex: ['slot-codex-1', 'slot-codex-fail'] },
      runtimes: {
        'slot-codex-1': quarantinedSlot(now, { authId: '200-xyz', authRev: 2 }),
        'slot-codex-fail': quarantinedSlot(now, { authId: '201-xyz', authRev: 2 }),
      },
    });

    const capturedSpecs: CliOnboardingActionCommandSpec[] = [];
    const controls: Array<{
      onOutput: (chunk: string) => void;
      onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
      cancelled: boolean;
    }> = [];

    const runner: GatewayCliOnboardingActionRunner = (spec, _opts, callbacks) => {
      capturedSpecs.push(spec);
      const ctrl = { onOutput: callbacks.onOutput, onFinish: callbacks.onFinish, cancelled: false };
      controls.push(ctrl);
      return { cancel: () => { ctrl.cancelled = true; } };
    };

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        runCliOnboardingAction: runner,
        env: { HOME: tmp, PATH: binDir, LEAF_NODE_ID: 'node-reauth', LEAF_SLOT_POOLS_FILE: poolsFile },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const startRes = await postJson<{
      ok: boolean;
      nodeId: string;
      slotId: string;
      cli: string;
      pollUrl: string;
      cancelUrl: string;
      job: CliOnboardingActionJob;
    }>(`${base}/api/runtime-pools/node-reauth/slot-codex-1/reauth`, {
      seedHomeDir: '/etc/evil-home',
      command: 'rm -rf /',
    });
    assert.equal(startRes.status, 200);
    const startBody = startRes.body;
    assert.equal(startBody.ok, true);
    assert.equal(startBody.nodeId, 'node-reauth');
    assert.equal(startBody.slotId, 'slot-codex-1');
    assert.equal(startBody.cli, 'codex');
    assert.equal(startBody.job.status, 'running');
    assert.equal(startBody.job.reauthMode, 'device_auth');
    assert.equal(startBody.job.fallbackCommand, 'codex login --device-auth');
    assert.equal(capturedSpecs.length, 1);
    assert.deepEqual(capturedSpecs[0]!.args, ['login', '--device-auth']);
    assert.equal(capturedSpecs[0]!.envAdditions?.HOME, trustedSeedHome);
    assert.equal(capturedSpecs[0]!.envAdditions?.CODEX_HOME, path.join(trustedSeedHome, '.codex'));

    const dupBody = (await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-reauth/slot-codex-1/reauth`, {})).body;
    assert.equal(dupBody.job.jobId, startBody.job.jobId);
    assert.equal(capturedSpecs.length, 1);

    controls[0]!.onOutput('\x1b[1mTo continue, open https://auth.openai.com/codex/device\x1b[0m\nEnter this one-time code:\n');
    controls[0]!.onOutput('WXYZ-48291\nsecret=sk-proj-' + 'leaked0987654321abcdef user=test@example.com\n');

    const pollOnboarding = (await (await fetch(`${base}${startBody.pollUrl}`)).json()) as { ok: boolean; job: CliOnboardingActionJob };
    const pollAlias = (await (await fetch(`${base}/api/runtime-pools/reauth/${startBody.job.jobId}`)).json()) as { ok: boolean; job: CliOnboardingActionJob };
    for (const polled of [pollOnboarding, pollAlias]) {
      assert.equal(polled.ok, true);
      assert.equal(polled.job.status, 'running');
      assert.equal(polled.job.authUrl, 'https://auth.openai.com/codex/device');
      assert.equal(polled.job.deviceCode, 'WXYZ-48291');
      assert.ok(!polled.job.outputTail.join('\n').includes('sk-proj-' + 'leaked0987654321abcdef'));
      assert.ok(!polled.job.outputTail.join('\n').includes('test@example.com'));
    }

    controls[0]!.onFinish({ ok: true, exitCode: 0, message: 'Codex CLI 登录完成' });
    const donePoll = (await (await fetch(`${base}${startBody.pollUrl}`)).json()) as { ok: boolean; job: CliOnboardingActionJob };
    assert.equal(donePoll.job.status, 'succeeded');
    assert.equal(donePoll.job.exitCode, 0);
    assert.equal(donePoll.job.authCleared, true);
    assert.equal(donePoll.job.slotStatus, 'healthy');

    const poolsAfterSuccess = (await (await fetch(`${base}/api/runtime-pools`)).json()) as { slots: RuntimePoolSlotView[] };
    const refreshedSlot = poolsAfterSuccess.slots.find((s) => s.slotId === 'slot-codex-1');
    assert.equal(refreshedSlot?.status, 'healthy');
    assert.equal(refreshedSlot?.quarantinedUntil, null);

    const failStart = (await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-reauth/slot-codex-fail/reauth`, {})).body;
    controls[1]!.onFinish({ ok: false, exitCode: 1, message: 'Device code expired' });
    const failPoll = (await (await fetch(`${base}/api/runtime-pools/reauth/${failStart.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(failPoll.job.status, 'failed');
    assert.equal(failPoll.job.authCleared, undefined);

    const poolsAfterFail = (await (await fetch(`${base}/api/runtime-pools`)).json()) as { slots: RuntimePoolSlotView[] };
    assert.equal(poolsAfterFail.slots.find((s) => s.slotId === 'slot-codex-fail')?.status, 'auth_required');

    const cancelStart = (await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-reauth/slot-codex-fail/reauth`, {})).body;
    const cancelRes = await fetch(`${base}/api/runtime-pools/reauth/${cancelStart.job.jobId}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    assert.equal(((await cancelRes.json()) as { job: CliOnboardingActionJob }).job.status, 'cancelled');
    assert.equal(controls[2]!.cancelled, true);
  });
});

describe('Unified Console re-login locality detection, multi-engine primitives, and post-login closure', () => {
  it('auto-detects local loopback vs remote server browser sessions using Host, trustProxy/isSecureRequest, and peer address', () => {
    const localCfg = { config: { trustProxy: false } } as Parameters<typeof detectClientLocality>[1];
    const loopbackProxyCfg = { config: { trustProxy: 'loopback' } } as Parameters<typeof detectClientLocality>[1];
    const proxyCfg = { config: { trustProxy: true } } as Parameters<typeof detectClientLocality>[1];

    assert.deepEqual(detectClientLocality(makeFakeReq({ host: '127.0.0.1:4321', remoteAddress: '127.0.0.1' }), localCfg), { clientLocality: 'local', publicOrigin: null });
    assert.deepEqual(detectClientLocality(makeFakeReq({ host: 'localhost:4321', remoteAddress: '::1' }), localCfg), { clientLocality: 'local', publicOrigin: null });
    assert.deepEqual(detectClientLocality(makeFakeReq({ host: 'localhost:4321', remoteAddress: '127.0.0.1' }), loopbackProxyCfg), { clientLocality: 'local', publicOrigin: null });
    assert.deepEqual(detectClientLocality(makeFakeReq({ host: 'localhost:4321', remoteAddress: '127.0.0.1' }), proxyCfg), { clientLocality: 'local', publicOrigin: null });

    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({ host: '127.0.0.1:4321', xForwardedProto: 'https', xForwardedHost: 'console.leaf.example.com', remoteAddress: '127.0.0.1' }),
        proxyCfg,
      ),
      { clientLocality: 'remote', publicOrigin: 'https://console.leaf.example.com' },
    );
    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({ host: '127.0.0.1:4321', xForwardedProto: 'https', xForwardedHost: 'console.leaf.example.com', remoteAddress: '127.0.0.1' }),
        loopbackProxyCfg,
      ),
      { clientLocality: 'remote', publicOrigin: 'https://console.leaf.example.com' },
    );
    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({ host: '127.0.0.1:4321', xForwardedProto: 'https', xForwardedHost: 'console.leaf.example.com', remoteAddress: '::ffff:127.0.0.1' }),
        loopbackProxyCfg,
      ),
      { clientLocality: 'remote', publicOrigin: 'https://console.leaf.example.com' },
    );
    assert.deepEqual(detectClientLocality(makeFakeReq({ host: '10.0.0.5:4321', remoteAddress: '10.0.0.99' }), localCfg), {
      clientLocality: 'remote',
      publicOrigin: 'http://10.0.0.5:4321',
    });

    // Non-loopback direct peer must NEVER have X-Forwarded-* honored under trustProxy: 'loopback' or false
    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({ host: '127.0.0.1:43123', xForwardedProto: 'https', xForwardedHost: 'evil.example.com', remoteAddress: '203.0.113.5' }),
        loopbackProxyCfg,
      ),
      { clientLocality: 'remote', publicOrigin: null },
    );
    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({ host: '127.0.0.1:43123', xForwardedHost: 'evil.example.com', remoteAddress: '203.0.113.5' }),
        localCfg,
      ),
      { clientLocality: 'remote', publicOrigin: null },
    );
    assert.deepEqual(
      detectClientLocality(
        makeFakeReq({ host: 'console.example.com', xForwardedProto: 'https', xForwardedHost: 'evil.example.com', remoteAddress: '203.0.113.5' }),
        loopbackProxyCfg,
      ),
      { clientLocality: 'remote', publicOrigin: 'http://console.example.com' },
    );

    // Non-loopback direct peer sending Host: localhost:... without forwarded headers must NEVER be classified as local
    for (const cfg of [localCfg, loopbackProxyCfg, proxyCfg]) {
      assert.deepEqual(
        detectClientLocality(
          makeFakeReq({ host: 'localhost:43123', remoteAddress: '203.0.113.5' }),
          cfg,
        ),
        { clientLocality: 'remote', publicOrigin: null },
      );
    }
  });

  it('selects right re-login primitive per engine (Codex/Claude/Agy/Kimi/Devin) in local vs remote mode, handles code submission, and observes recycle errors', async () => {
    const tmp = makeTmpDir('leaf-rp-multi-');
    const binDir = makeFakeBins(tmp, ['codex', 'claude', 'agy', 'kimi', 'devin']);
    const mkSeed = (name: string) => {
      const dir = path.join(tmp, 'seeds', name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      pools: {
        codex: { slots: [{ id: 'codex-1', seedHomeDir: mkSeed('codex-1'), enabled: true }] },
        claude: { slots: [{ id: 'claude-1', seedHomeDir: mkSeed('claude-1'), enabled: true }] },
        agy: { slots: [{ id: 'agy-1', seedHomeDir: mkSeed('agy-1'), enabled: true }] },
        kimi: { slots: [{ id: 'kimi-1', seedHomeDir: mkSeed('kimi-1'), enabled: true }] },
        devin: { slots: [{ id: 'devin-1', seedHomeDir: mkSeed('devin-1'), enabled: true }] },
      },
    });

    const now = Date.now();
    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 10,
      updatedAt: now - 1_000,
      pools: { codex: ['codex-1'], claude: ['claude-1'], agy: ['agy-1'], kimi: ['kimi-1'], devin: ['devin-1'] },
      runtimes: {
        'codex-1': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
        'claude-1': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
        'agy-1': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
        'kimi-1': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
        'devin-1': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 500, last429At: null },
      },
    });

    const runs: Array<{
      spec: CliOnboardingActionCommandSpec;
      inputs: string[];
      onOutput: (chunk: string) => void;
      onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    }> = [];
    const runner: GatewayCliOnboardingActionRunner = (spec, _opts, callbacks) => {
      const rec = { spec, inputs: [] as string[], onOutput: callbacks.onOutput, onFinish: callbacks.onFinish };
      runs.push(rec);
      return {
        cancel: () => undefined,
        ...(spec.acceptsStdinInput ? { submitInput: (val: string) => { rec.inputs.push(val); return true; } } : {}),
      };
    };

    let failRecycleNext = false;
    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        trustProxy: true,
        runCliOnboardingAction: runner,
        onSlotReauthenticated: async () => {
          if (failRecycleNext) throw new Error('execd socket unavailable');
          return { recycledCount: 2 };
        },
        env: { HOME: tmp, PATH: binDir, LEAF_NODE_ID: 'node-1', LEAF_SLOT_POOLS_FILE: poolsFile },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const localRes = (await (await fetch(`${base}/api/runtime-pools`)).json()) as { clientLocality: string; slots: RuntimePoolSlotView[] };
    assert.equal(localRes.clientLocality, 'local');
    const byIdLocal = new Map(localRes.slots.map((s) => [s.slotId, s]));
    assert.equal(byIdLocal.get('codex-1')?.reauthMode, 'device_auth');
    assert.equal(byIdLocal.get('kimi-1')?.reauthMode, 'device_auth');
    assert.equal(byIdLocal.get('claude-1')?.reauthMode, 'browser_url');
    assert.equal(byIdLocal.get('agy-1')?.reauthMode, 'manual_code');
    assert.equal(byIdLocal.get('devin-1')?.reauthMode, 'terminal_command');
    assert.equal(byIdLocal.get('devin-1')?.reauthSupported, false);

    const remoteHeaders = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'console.example.com' };
    const remoteRes = (await (await fetch(`${base}/api/runtime-pools`, { headers: remoteHeaders })).json()) as {
      clientLocality: string;
      publicOrigin: string;
      slots: RuntimePoolSlotView[];
    };
    assert.equal(remoteRes.clientLocality, 'remote');
    assert.equal(remoteRes.publicOrigin, 'https://console.example.com');
    assert.equal(remoteRes.slots.find((s) => s.slotId === 'claude-1')?.reauthMode, 'manual_code');

    assert.equal((await postJson(`${base}/api/runtime-pools/node-1/devin-1/reauth`, {})).status, 409);

    const claudeStart = (await postJson<{ clientLocality: string; job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-1/claude-1/reauth`, {}, remoteHeaders)).body;
    assert.equal(claudeStart.clientLocality, 'remote');
    assert.equal(claudeStart.job.reauthMode, 'manual_code');
    assert.equal(runs[0]!.spec.envAdditions?.BROWSER, 'true');
    runs[0]!.onOutput('Open https://claude.ai/oauth/authorize?client_id=abc\nPaste code here if prompted (code#state):\n');
    assert.equal((await postJson(`${base}/api/runtime-pools/reauth/${claudeStart.job.jobId}/input`, { input: 'authcode123#state456' })).status, 200);
    assert.deepEqual(runs[0]!.inputs, ['authcode123#state456']);
    runs[0]!.onFinish({ ok: true, exitCode: 0 });
    const claudeDone = (await (await fetch(`${base}/api/runtime-pools/reauth/${claudeStart.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(claudeDone.job.status, 'succeeded');
    assert.equal(claudeDone.job.authCleared, true);
    assert.equal(claudeDone.job.processesRecycled, 2);

    failRecycleNext = true;
    const agyStart = (await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-1/agy-1/reauth`, {})).body;
    runs[1]!.onOutput('Visit https://accounts.google.com/o/oauth2/v2/auth?client_id=agy\n');
    assert.equal(
      (await postJson(`${base}/api/runtime-pools/reauth/${agyStart.job.jobId}/input`, { input: 'http://localhost:51121/oauth-callback?code=4/0A-sample&state=ok' })).status,
      200,
    );
    runs[1]!.onFinish({ ok: true, exitCode: 0 });
    const agyDone = (await (await fetch(`${base}/api/runtime-pools/reauth/${agyStart.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(agyDone.job.status, 'succeeded');
    assert.equal(agyDone.job.authCleared, true);
    assert.ok(agyDone.job.message.includes('常驻进程主动回收失败'), `expected observable recycle failure in message, got: ${agyDone.job.message}`);

    failRecycleNext = false;
    const kimiStart = (await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-1/kimi-1/reauth`, {}, remoteHeaders)).body;
    assert.equal(kimiStart.job.reauthMode, 'device_auth');
    assert.equal(runs[2]!.spec.envAdditions?.BROWSER, 'true');
    runs[2]!.onOutput('Open https://code.kimi.com/device\nOne-time code: KIMI-9876\n');
    const kimiPoll = (await (await fetch(`${base}/api/runtime-pools/reauth/${kimiStart.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(kimiPoll.job.deviceCode, 'KIMI-9876');
    runs[2]!.onFinish({ ok: true, exitCode: 0 });
    const kimiDone = (await (await fetch(`${base}/api/runtime-pools/reauth/${kimiStart.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(kimiDone.job.status, 'succeeded');
  });

  it('end-to-end without fake hooks or manual epochs: warm handle -> real Gateway reauth updates runtime-state.json -> real worker-lifecycle beginTurn recycles & rebuilds', async () => {
    const tmp = makeTmpDir('leaf-rp-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const binDir = makeFakeBins(tmp, ['codex']);
    const seedDir = path.join(tmp, 'seeds', 'slot-e2e-1');
    fs.mkdirSync(seedDir, { recursive: true });
    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, { pools: { codex: { slots: [{ id: 'slot-e2e-1', seedHomeDir: seedDir, enabled: true }] } } });

    const now = Date.now();
    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 1,
      updatedAt: now - 1_000,
      pools: { codex: ['slot-e2e-1'] },
      runtimes: { 'slot-e2e-1': quarantinedSlot(now, { authQuarantineReason: '401 expired' }) },
    });

    const env: NodeJS.ProcessEnv = { HOME: tmp, PATH: binDir, LEAF_NODE_ID: 'node-e2e', LEAF_SLOT_POOLS_FILE: poolsFile };
    const lifecycle = new PersistentWorkerLifecycleManager({ env });
    const epochBefore = resolveSlotReauthEpoch(dbPath, env, 'slot-e2e-1');
    assert.equal(epochBefore, null);

    let oldHandleClosed = false;
    const warmHandle1: PersistentCliSessionHandle = {
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'slot-e2e-1',
      worktreeRoot: tmp,
      reauthEpoch: epochBefore,
      externalSessionId: 'sess-e2e-1',
      isExited: () => false,
      abortTurn: () => undefined,
      closeProcess: () => { oldHandleClosed = true; },
    };
    lifecycle.beginTurn('actor-1', { turnId: 't1', driverId: 'codex', continuationKey: 'codex', runtimeId: 'slot-e2e-1', worktreeRoot: tmp, reauthEpoch: epochBefore });
    lifecycle.attachSessionHandle('actor-1', warmHandle1, { turnId: 't1' });
    await lifecycle.onTurnEnd('actor-1', { turnId: 't1', sessionId: 'sess-e2e-1', sessionHandle: warmHandle1 });

    const reusedTurn = lifecycle.beginTurn('actor-1', {
      turnId: 't2',
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'slot-e2e-1',
      worktreeRoot: tmp,
      resumeSessionId: 'sess-e2e-1',
      reauthEpoch: resolveSlotReauthEpoch(dbPath, env, 'slot-e2e-1'),
    });
    assert.equal(reusedTurn.reusedWarmSession, true);
    await lifecycle.onTurnEnd('actor-1', { turnId: 't2', sessionId: 'sess-e2e-1', sessionHandle: warmHandle1 });

    let finishReauth!: (outcome: { ok: boolean; exitCode: number | null }) => void;
    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        runCliOnboardingAction: (_spec, _opts, cb) => {
          finishReauth = cb.onFinish;
          return { cancel: () => undefined };
        },
        env,
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const startRes = (await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/node-e2e/slot-e2e-1/reauth`, {})).body;
    finishReauth({ ok: true, exitCode: 0 });
    const doneRes = (await (await fetch(`${base}/api/runtime-pools/reauth/${startRes.job.jobId}`)).json()) as { job: CliOnboardingActionJob };
    assert.equal(doneRes.job.status, 'succeeded');

    const epochAfter = resolveSlotReauthEpoch(dbPath, env, 'slot-e2e-1');
    assert.ok(typeof epochAfter === 'number' && epochAfter > 0);
    assert.equal(readRuntimeStateSnapshotSync({ dataDir: tmp }).pools.get('codex')?.[0]?.reauthEpoch, epochAfter);

    const recycledTurn = lifecycle.beginTurn('actor-1', {
      turnId: 't3',
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'slot-e2e-1',
      worktreeRoot: tmp,
      resumeSessionId: 'sess-e2e-1',
      reauthEpoch: epochAfter,
    });
    assert.equal(recycledTurn.reusedWarmSession, false, 'stale warm handle must NOT be reused after reauth');
    assert.equal(recycledTurn.recycledReason, 'rescope_preserve_session');
    assert.equal(recycledTurn.resumeSessionId, 'sess-e2e-1', 'session continuity preserved across recycle');
    if (recycledTurn.detachedClosePromise) await recycledTurn.detachedClosePromise;
    assert.equal(oldHandleClosed, true, 'old warm process holding expired token must be closed');

    const freshHandle: PersistentCliSessionHandle = { ...warmHandle1, reauthEpoch: epochAfter, closeProcess: () => undefined };
    lifecycle.attachSessionHandle('actor-1', freshHandle, { turnId: 't3' });
    await lifecycle.onTurnEnd('actor-1', { turnId: 't3', sessionId: 'sess-e2e-1', sessionHandle: freshHandle });
    const postRebuildTurn = lifecycle.beginTurn('actor-1', {
      turnId: 't4',
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'slot-e2e-1',
      worktreeRoot: tmp,
      resumeSessionId: 'sess-e2e-1',
      reauthEpoch: resolveSlotReauthEpoch(dbPath, env, 'slot-e2e-1'),
    });
    assert.equal(postRebuildTurn.reusedWarmSession, true, 'fresh post-reauth handle is reused normally');
  });

  it('evictForRuntime atomically detaches idle sessions before awaiting dispose (never deleting concurrent replacement) and works via execd delegate.evict_runtime RPC', async () => {
    const pool = new PersistentDelegateSessionPool();
    let releaseSeal!: () => void;
    const sealGate = new Promise<void>((resolve) => { releaseSeal = resolve; });
    let sealedOld = 0;
    let sealedNew = 0;
    let sealedInUse = 0;

    const kIdle = buildPersistentDelegateKey({ actorId: 'a1', provider: 'codex', runtimeId: 'codex-1', worktreeRoot: '/tmp/wt1', sandboxMode: 'none', interactionMode: 'headless', bin: 'codex' });
    const kInUse = buildPersistentDelegateKey({ actorId: 'a2', provider: 'codex', runtimeId: 'codex-1', worktreeRoot: '/tmp/wt2', sandboxMode: 'none', interactionMode: 'headless', bin: 'codex' });
    const kOther = buildPersistentDelegateKey({ actorId: 'a3', provider: 'codex', runtimeId: 'codex-2', worktreeRoot: '/tmp/wt3', sandboxMode: 'none', interactionMode: 'headless', bin: 'codex' });
    const makeEntry = (key: string, actorId: string, seal: () => Promise<void>) => ({
      key,
      actorId,
      provider: 'codex' as const,
      session: { isSealed: false, status: () => ({ value: { state: 'idle' } }), seal } as never,
      seededHome: null,
      persistedSessionWatermark: `wm-${actorId}`,
      lastUsedAt: Date.now(),
    });

    await pool.retain(makeEntry(kIdle, 'a1', async () => { sealedOld += 1; await sealGate; }));
    const inUseEntry = makeEntry(kInUse, 'a2', async () => { sealedInUse += 1; });
    await pool.retain(inUseEntry);
    assert.equal(pool.checkoutReusable(kInUse, {
      persistedSessionWatermark: inUseEntry.persistedSessionWatermark,
    }), inUseEntry);
    await pool.retain(makeEntry(kOther, 'a3', async () => undefined));

    const evictPromise = pool.evictForRuntime('codex-1', 'codex');
    const replacementEntry = makeEntry(kIdle, 'a1', async () => { sealedNew += 1; });
    await pool.retain(replacementEntry);

    releaseSeal();
    const counts = await evictPromise;
    assert.deepEqual(counts, { evictedImmediate: 1, markedInUse: 1, total: 2 });
    assert.equal(sealedOld, 1);
    assert.equal(sealedNew, 0, 'concurrently retained replacement session must NOT be sealed or deleted');
    assert.equal((inUseEntry as { evictOnRelease?: boolean }).evictOnRelease, true);
    assert.equal(sealedInUse, 0, 'in-use session stays open until checkin');
    pool.checkin(inUseEntry);
    assert.equal(sealedInUse, 1, 'checkin seals the session marked for eviction');
    assert.equal(pool.checkoutReusable(kIdle, {
      persistedSessionWatermark: replacementEntry.persistedSessionWatermark,
    }), replacementEntry, 'replacement session remains intact in pool');
    await pool.disposeAll();

    const adapter = new DelegateAdapter();
    await adapter.persistentPool.retain(makeEntry(kIdle, 'a1', async () => undefined));
    const logs: Record<string, unknown>[] = [];
    let rpcResp: unknown = null;
    await dispatchDaemonRpcMethod(
      {
        delegateAdapter: adapter,
        activeDelegates: new Map(),
        inFlightControllers: new Map(),
        backgroundTasks: {} as never,
        env: {},
        log: (entry) => logs.push(entry),
      } as never,
      'req-1',
      'delegate.evict_runtime',
      { runtimeId: 'codex-1', provider: 'codex' },
      (resp) => { rpcResp = resp; },
    );
    assert.deepEqual(rpcResp, {
      id: 'req-1',
      ok: true,
      result: { runtimeId: 'codex-1', evictedImmediate: 1, markedInUse: 0, total: 1 },
    });
    assert.equal(logs.some((l) => l.event === 'execd.delegate.runtime_evicted' && l.evictedImmediate === 1), true);
  });
});

describe('Pure loopback interception, callback paste fallback & token redaction', () => {
  it('detects loopback redirect_uri / callback URLs while allowing normal non-loopback OAuth URLs', () => {
    assert.equal(isLoopbackRedirectAuthUrl('https://provider.example/oauth?redirect_uri=http%3A%2F%2F127.0.0.1%3A4821%2Fcb'), true);
    assert.equal(isLoopbackRedirectAuthUrl('https://accounts.google.com/o/oauth2/auth?redirect_uri=http://localhost:53124/callback'), true);
    assert.equal(isLoopbackRedirectAuthUrl('https://provider.example/oauth?callback_url=http://[::1]:8080/cb'), true);
    assert.equal(isLoopbackRedirectAuthUrl('https://provider.example/oauth?redirect_uri=http://app.localhost:3000/cb'), true);
    assert.equal(isLoopbackRedirectAuthUrl('https://auth.openai.com/codex/device'), false);
    assert.equal(isLoopbackRedirectAuthUrl('https://claude.ai/oauth/authorize?redirect_uri=https%3A%2F%2Fconsole.anthropic.com%2Fcb'), false);
    assert.equal(isLoopbackRedirectAuthUrl(null), false);
  });

  it('redacts OAuth callback codes and tokens in sanitized action output lines', () => {
    const lines = sanitizeActionOutputLines(
      'Callback received: http://127.0.0.1:53124/cb?code=4/0AQlSecretCode&state=ok&access_token=tok_live_abc&refresh_token=rt_xyz#id_token=jwt_secret\n',
    );
    const joined = lines.join('\n');
    assert.ok(!joined.includes('0AQlSecretCode'), 'must redact OAuth authorization code');
    assert.ok(!joined.includes('tok_live_abc'), 'must redact access_token');
    assert.ok(!joined.includes('rt_xyz'), 'must redact refresh_token');
    assert.ok(!joined.includes('jwt_secret'), 'must redact id_token');
    assert.ok(joined.includes('code=[REDACTED]'));
  });

  it('hard-intercepts pure loopback dead link in remote mode when CLI does not accept stdin paste', async () => {
    const tmp = makeTmpDir('leaf-rp-loopback-');
    const binDir = makeFakeBins(tmp, ['codex']);

    let aborted = false;
    let settled = false;
    const runner: GatewayCliOnboardingActionRunner = (_spec, opts, callbacks) => {
      opts.signal.addEventListener('abort', () => {
        aborted = true;
        callbacks.onFinish({ ok: false, exitCode: null, message: 'aborted' });
      }, { once: true });
      callbacks.onOutput('Open https://provider.example/oauth?redirect_uri=http%3A%2F%2F127.0.0.1%3A4821%2Fcb to sign in\n');
      return { cancel: () => undefined };
    };

    const isolated = createIsolatedRouteContext({
      dir: tmp,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      runCliOnboardingAction: runner,
    });
    const { ctx } = isolated;
    try {
      const job = await startCliOnboardingActionJob({
        ctx,
        cliId: 'cli-codex',
        action: 'login',
        deviceAuth: false,
        clientLocality: 'remote',
        onSettled: () => { settled = true; },
      });

      const finalJob = await getCliOnboardingActionJobAsync(ctx, job.jobId);
      assert.ok(finalJob);
      assert.equal(aborted, true, 'must abort dead loopback subprocess immediately');
      assert.equal(settled, true, 'must release onSettled lock after interception');
      assert.equal(finalJob.status, 'failed');
      assert.equal(finalJob.authUrl, null, 'must never expose dead loopback authUrl in remote mode');
      assert.equal(finalJob.loopbackRedirect, true);
      assert.equal(finalJob.loopbackBlocked, true);
      assert.equal(finalJob.reauthMode, 'terminal_command');
      assert.match(finalJob.message, /回环回调|拦截死链/);
      assert.equal(finalJob.fallbackCommand, 'codex login');
    } finally {
      isolated.cleanup();
    }
  });

  it('switches to manual callback paste in remote mode when CLI accepts stdin and redacts echoed callback tokens', async () => {
    const tmp = makeTmpDir('leaf-rp-paste-');
    const binDir = makeFakeBins(tmp, ['claude']);

    const receivedInputs: string[] = [];
    let emitOutput!: (chunk: string) => void;
    let finishJob!: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;

    const runner: GatewayCliOnboardingActionRunner = (_spec, _opts, callbacks) => {
      emitOutput = callbacks.onOutput;
      finishJob = callbacks.onFinish;
      callbacks.onOutput('Visit https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback\n');
      return {
        cancel: () => undefined,
        submitInput: (input: string) => {
          receivedInputs.push(input);
          emitOutput(`Received callback ${input}\n`);
          finishJob({ ok: true, exitCode: 0, message: `Logged in via ${input}` });
          return true;
        },
      };
    };

    const isolated = createIsolatedRouteContext({
      dir: tmp,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      runCliOnboardingAction: runner,
    });
    const { ctx } = isolated;
    try {
      const job = await startCliOnboardingActionJob({
        ctx,
        cliId: 'cli-claude-code',
        action: 'login',
        clientLocality: 'remote',
        reauthMode: 'browser_url',
      });

      assert.equal(job.status, 'running');
      assert.equal(job.loopbackRedirect, true);
      assert.equal(job.loopbackBlocked, undefined);
      assert.equal(job.awaitingInput, true);
      assert.equal(job.reauthMode, 'manual_code');
      assert.match(job.message, /localhost\/127\.0\.0\.1/);

      const pastedCallback = 'http://localhost:54321/callback?code=SUPER_SECRET_CODE&access_token=SECRET_ACCESS_TOK';
      assert.equal(submitCliOnboardingActionInput(ctx, job.jobId, pastedCallback).ok, true);
      assert.deepEqual(receivedInputs, [pastedCallback]);

      const doneJob = await getCliOnboardingActionJobAsync(ctx, job.jobId);
      assert.ok(doneJob);
      assert.equal(doneJob.status, 'succeeded');
      const serialized = JSON.stringify(doneJob);
      assert.ok(!serialized.includes('SUPER_SECRET_CODE'), 'pasted OAuth code must never leak into job JSON');
      assert.ok(!serialized.includes('SECRET_ACCESS_TOK'), 'pasted access_token must never leak into job JSON');
    } finally {
      isolated.cleanup();
    }
  });
});

describe('Local single-account host CLI reauth (empty pools & unconfigured:default slot)', () => {
  it('supports POST /api/runtime-pools/:nodeId/:cli:default/reauth with zero persisted slots, recycles warm handles, and keeps unknown slots 404', async () => {
    const tmp = makeTmpDir('leaf-i5069-empty-');
    const binDir = makeFakeBins(tmp, ['codex', 'claude', 'agy', 'devin']);
    const hostHome = path.join(tmp, 'host-home');
    fs.mkdirSync(hostHome, { recursive: true });

    const runs: Array<{
      spec: CliOnboardingActionCommandSpec;
      env: NodeJS.ProcessEnv;
      onOutput: (chunk: string) => void;
      onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    }> = [];
    const recycled: Array<{ nodeId: string; slotId: string; cli: string }> = [];

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        runCliOnboardingAction: (spec, opts, callbacks) => {
          runs.push({ spec, env: opts.env, onOutput: callbacks.onOutput, onFinish: callbacks.onFinish });
          return { cancel: () => undefined, ...(spec.acceptsStdinInput ? { submitInput: () => true } : {}) };
        },
        onSlotReauthenticated: async (ev) => {
          recycled.push({ nodeId: ev.nodeId, slotId: ev.slotId, cli: ev.cli });
          return { recycledCount: 1 };
        },
        env: { HOME: hostHome, PATH: binDir, LEAF_NODE_ID: 'local' },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const poolsRes = (await (await fetch(`${base}/api/runtime-pools`)).json()) as {
      localNodeId: string;
      slots: RuntimePoolSlotView[];
    };
    assert.equal(poolsRes.localNodeId, 'local');
    assert.deepEqual(poolsRes.slots, []);

    const codexStart = await postJson<{ ok: boolean; slotId: string; cli: string; job: CliOnboardingActionJob }>(
      `${base}/api/runtime-pools/local/codex:default/reauth`,
      {},
    );
    assert.equal(codexStart.status, 200);
    assert.equal(codexStart.body.slotId, 'codex:default');
    assert.equal(codexStart.body.cli, 'codex');
    assert.equal(codexStart.body.job.reauthMode, 'device_auth');
    assert.equal(runs[0]!.env.HOME, hostHome);
    assert.equal(runs[0]!.spec.envAdditions?.HOME, undefined);
    runs[0]!.onOutput('Open https://auth.openai.com/codex/device\nOne-time code: SOLO-1234\n');
    runs[0]!.onFinish({ ok: true, exitCode: 0, message: 'Codex CLI 登录完成' });

    const codexDone = (await (await fetch(`${base}/api/runtime-pools/reauth/${codexStart.body.job.jobId}`)).json()) as {
      job: CliOnboardingActionJob;
    };
    assert.equal(codexDone.job.status, 'succeeded');
    assert.equal(codexDone.job.authCleared, true);
    assert.equal(codexDone.job.processesRecycled, 1);
    assert.deepEqual(recycled, [{ nodeId: 'local', slotId: 'codex:default', cli: 'codex' }]);

    const claudeStart = await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/local/claude:default/reauth`, {});
    assert.equal(claudeStart.status, 200);
    assert.equal(claudeStart.body.job.reauthMode, 'browser_url');
    runs[1]!.onFinish({ ok: true, exitCode: 0 });

    const agyStart = await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/local/agy:default/reauth`, {});
    assert.equal(agyStart.status, 200);
    assert.equal(agyStart.body.job.reauthMode, 'manual_code');
    runs[2]!.onFinish({ ok: true, exitCode: 0 });

    assert.equal((await postJson(`${base}/api/runtime-pools/local/devin:default/reauth`, {})).status, 409);
    assert.equal((await postJson(`${base}/api/runtime-pools/local/nonexistent-slot/reauth`, {})).status, 404);
    assert.equal((await postJson(`${base}/api/runtime-pools/local/unknowncli:default/reauth`, {})).status, 404);
  });

  it('enables in-app host reauth for persisted single-account :default slot without seedHomeDir while failing closed when multi-slot pool exists', async () => {
    const tmp = makeTmpDir('leaf-i5069-default-');
    const binDir = makeFakeBins(tmp, ['codex', 'claude']);
    const hostHome = path.join(tmp, 'host-home');
    fs.mkdirSync(hostHome, { recursive: true });
    const now = Date.now();

    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 5,
      updatedAt: now - 1_000,
      pools: {
        codex: ['codex:default'],
        claude: ['claude:default', 'claude-2'],
      },
      runtimes: {
        'codex:default': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
        'claude:default': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
        'claude-2': quarantinedSlot(now, { authQuarantineReason: '401 expired' }),
      },
    });

    const runs: Array<{
      spec: CliOnboardingActionCommandSpec;
      env: NodeJS.ProcessEnv;
      onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    }> = [];
    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        runCliOnboardingAction: (spec, opts, callbacks) => {
          runs.push({ spec, env: opts.env, onFinish: callbacks.onFinish });
          return { cancel: () => undefined };
        },
        env: {
          HOME: hostHome,
          PATH: binDir,
          LEAF_NODE_ID: 'local',
          LEAF_DELEGATE_CODEX_UPSTREAM_PROXY_URL: 'http://127.0.0.1:18080',
        },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const pools = (await (await fetch(`${base}/api/runtime-pools`)).json()) as { slots: RuntimePoolSlotView[] };
    const codexView = pools.slots.find((s) => s.slotId === 'codex:default');
    const claudeDefaultView = pools.slots.find((s) => s.slotId === 'claude:default');
    assert.equal(codexView?.reauthSupported, true);
    assert.equal(claudeDefaultView?.reauthSupported, false, 'multi-slot pool without seedHomeDir must fail closed');

    const claudeRes = await postJson<{ code: string }>(`${base}/api/runtime-pools/local/claude:default/reauth`, {});
    assert.equal(claudeRes.status, 409);
    assert.equal(claudeRes.body.code, 'SLOT_SEED_HOME_UNCONFIGURED');

    const codexRes = await postJson<{ job: CliOnboardingActionJob }>(`${base}/api/runtime-pools/local/codex:default/reauth`, {});
    assert.equal(codexRes.status, 200);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.env.HOME, hostHome);
    assert.equal(runs[0]!.spec.envAdditions?.HTTPS_PROXY, 'http://127.0.0.1:18080');
    runs[0]!.onFinish({ ok: true, exitCode: 0 });

    const done = (await (await fetch(`${base}/api/runtime-pools/reauth/${codexRes.body.job.jobId}`)).json()) as {
      job: CliOnboardingActionJob;
    };
    assert.equal(done.job.status, 'succeeded');
    assert.equal(done.job.authCleared, true);
    assert.equal(done.job.slotStatus, 'healthy');
    assert.ok(typeof done.job.reauthEpoch === 'number' && done.job.reauthEpoch > 0);
  });
});

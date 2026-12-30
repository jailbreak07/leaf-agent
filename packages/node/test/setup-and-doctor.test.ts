import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  defaultDrivers,
  driverOrder,
  listCliDescriptors,
  localModels,
  scanOrder,
} from '@leaf/platform/provider-descriptors';
import {
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  DOCTOR_EXIT_CODES,
  MAX_LOCAL_HTTP_RESPONSE_BYTES,
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  PrivilegedAccessGate,
  RuntimeDriverRegistry,
  SetupPolicyStoreError,
  applySetupPlan,
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
  createEmptySetupPolicyState,
  createSetupPlan,
  defaultRuntimeCommandProbe,
  loadNodeCapabilitiesConfig,
  loadNodeSetupPolicy,
  loadPendingSetupPlan,
  parseRemoteModel,
  remoteRuntimeId,
  resolveNodeAuditLogPath,
  resolveNodeCapabilitiesConfigPath,
  resolveNodeSetupPlansPath,
  resolveNodeSetupPolicyPath,
  resolvePlatformScanEnv,
  runNodeCli,
  runNodeDoctor,
  saveNodeCapabilitiesConfig,
  saveNodeSetupPolicy,
  savePendingSetupPlan,
  scanCodingClis,
  scanLocalModels,
  scanLocalNodeCapabilities,
  verifySetupRuntime,
  type FetchLike,
  type RuntimeCommandProbe,
  type NodeCapabilitiesConfig,
  type RuntimeDriver,
  type SetupPlan,
} from '../src/index.ts';
import { makeNodeCapabilitiesConfig } from './helpers/fixtures.ts';
import { makeTmpDir, writeExecutable } from './helpers/tmp.ts';

const unreachableFetch: FetchLike = async () => {
  throw new Error('ECONNREFUSED');
};

describe('D7 M0/M1: Shared @leaf/node RuntimeDriver, setup, and doctor contracts', () => {
  it('server setup isolates host keys and still recognizes a local login', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-auth-'));
    try {
      const binDir = path.join(homeDir, 'bin');
      writeExecutable(path.join(binDir, 'claude'));
      for (const loggedIn of [false, true]) {
        const plan = await createSetupPlan({
          homeDir, platform: 'linux', fetchFn: unreachableFetch,
          env: { HOME: homeDir, PATH: binDir, LEAF_MODE: 'server', ANTHROPIC_API_KEY: 'ambient', OPENAI_API_KEY: 'other' },
          runCommand: async (_bin, args, { env }) => {
            assert.equal(env.ANTHROPIC_API_KEY, undefined);
            assert.equal(env.OPENAI_API_KEY, undefined);
            if (args.includes('--version')) return { exitCode: 0, stdout: '1.2.3', stderr: '' };
            assert.deepEqual(args, ['auth', 'status', '--json']);
            return { exitCode: 0, stdout: JSON.stringify({ loggedIn }), stderr: '' };
          },
        });
        const candidate = plan.candidates.find(c => c.runtimeId === 'claude');
        assert.equal(candidate?.state, loggedIn ? 'unverified' : 'needs_sign_in');
        if (!loggedIn) assert.match(candidate?.nextAction ?? '', /isolates host API keys/);
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('fresh local install with NO cloud pairing completes discover -> plan -> apply -> verify/execute first local turn', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-fresh-local-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      const dataDir = path.join(tmpDir, 'data');
      writeExecutable(path.join(binDir, 'claude'));

      const commandCalls: Array<{ bin: string; args: readonly string[] }> = [];
      const probe = (expectedKey?: string): RuntimeCommandProbe => async (bin, args, { env }) => {
        assert.equal(env.ANTHROPIC_API_KEY, expectedKey);
        commandCalls.push({ bin, args });
        if (args[0] === 'auth') return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' };
        if (args.includes('--version')) {
          return { exitCode: 0, stdout: 'claude 1.2.3\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'OK — first local turn response\n', stderr: '' };
      };

      // Phase 1 + 2: Discover & Plan (zero writes, zero paid inference)
      const runCommand = probe();
      const plan = await createSetupPlan({
        homeDir,
        configDir,
        dataDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand,
        fetchFn: unreachableFetch,
      });

      assert.equal(plan.basePolicyRev, 0);
      assert.equal(plan.selectedRuntimeId, 'claude');
      assert.equal(plan.selectionSource, 'recommended_candidate');
      assert.equal(plan.requiresUserConfirmation, true);
      assert.equal(fs.existsSync(resolveNodeSetupPolicyPath({ configDir })), false);
      // Epistemic invariant: discovered !== verified; zero inference calls during plan
      const claudeCandidate = plan.candidates.find((c) => c.runtimeId === 'claude');
      assert.ok(claudeCandidate);
      assert.equal(claudeCandidate.state, 'unverified');
      assert.equal(claudeCandidate.inference, 'untested');
      assert.deepEqual(commandCalls.map(c => c.args), [['--version'], ['auth', 'status', '--json']]);

      // Phase 3: Apply (persists 0600 policy, cloud disabled, enrichment disabled)
      const applied = applySetupPlan(plan, { homeDir, configDir, dataDir, platform: 'linux', env: { HOME: homeDir } });
      assert.equal(applied.applied, true);
      assert.equal(applied.changed, true);
      assert.equal(applied.policyRev, 1);
      assert.equal(applied.outcome, 'CONFIGURED_UNVERIFIED');
      assert.equal(applied.policy.defaultRuntimeId, 'claude');
      assert.equal(applied.policy.cloud.mode, 'disabled');
      assert.deepEqual(applied.policy.enrichment, {
        mcpAutoEnabled: false,
        primaryBrowserAutoEnabled: false,
        desktopControlAutoEnabled: false,
      });
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(applied.configPath).mode & 0o777, 0o600);
      }

      // Phase 4: Explicit opt-in verification / first local turn
      const verified = await verifySetupRuntime('claude', {
        homeDir,
        configDir,
        dataDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_MODE: 'local', ANTHROPIC_API_KEY: 'ambient' },
        runCommand: probe('ambient'),
        fetchFn: unreachableFetch,
        prompt: 'Hello Leaf local turn',
      });

      assert.equal(verified.outcome, 'READY');
      assert.equal(verified.exitCode, DOCTOR_EXIT_CODES.OK);
      assert.equal(verified.evidence?.state, 'verified');
      assert.equal(verified.evidence?.inference, 'succeeded');
      assert.equal(verified.responseText, 'OK — first local turn response');

      // Doctor with --verify-inference confirms READY with cloud disabled and zero cloud dependency
      const doctorVerified = await runNodeDoctor({
        homeDir,
        configDir,
        dataDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand,
        fetchFn: unreachableFetch,
        verifyInference: true,
      });
      assert.equal(doctorVerified.schemaVersion, 1);
      assert.equal(doctorVerified.status, 'ready');
      assert.equal(doctorVerified.exitCode, 0);
      assert.equal(doctorVerified.localNode, 'running');
      assert.equal(doctorVerified.cloud, 'disabled');
      assert.equal(doctorVerified.defaultRuntime, 'claude');
      assert.equal(doctorVerified.inference, 'succeeded');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns ACTION_REQUIRED and exit code 11 when zero supported CLIs or local models exist (never fakes verified)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-no-cli-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const configDir = path.join(tmpDir, 'config');
      fs.mkdirSync(homeDir, { recursive: true });

      const plan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: unreachableFetch,
      });
      assert.equal(plan.selectedRuntimeId, undefined);
      assert.equal(plan.selectionSource, 'none');
      assert.ok(plan.nextAction);

      const applied = applySetupPlan(plan, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });
      assert.equal(applied.applied, false);
      assert.equal(applied.outcome, 'ACTION_REQUIRED');
      assert.equal(fs.existsSync(resolveNodeSetupPolicyPath({ configDir })), false);

      const doctor = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: unreachableFetch,
      });
      assert.equal(doctor.status, 'action_required');
      assert.equal(doctor.exitCode, DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME);
      assert.equal(doctor.exitCode, 11);
      assert.equal(doctor.inference, 'untested');
      assert.equal(doctor.defaultRuntime, null);

      // Verify CLI setup --apply also reports exit code 11
      let cliOut = '';
      const cliCode = await runNodeCli(['setup', '--apply', '--config-dir', configDir, '--json'], {
        homeDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchImpl: unreachableFetch as unknown as typeof fetch,
        stdout: (c) => { cliOut += c; },
      });
      assert.equal(cliCode, 11);
      assert.equal(JSON.parse(cliOut).outcome, 'ACTION_REQUIRED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('strictly marks Cursor desktop app alone as unsupported (NO_SUPPORTED_CLI_INTERFACE)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-cursor-only-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const configDir = path.join(tmpDir, 'config');
      fs.mkdirSync(homeDir, { recursive: true });

      const plan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'darwin',
        env: { HOME: homeDir, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: unreachableFetch,
        pathExists: (p) => p === '/Applications/Cursor.app',
      });

      const cursor = plan.candidates.find((c) => c.runtimeId === 'cursor');
      assert.ok(cursor, 'Cursor desktop app should be detected');
      assert.equal(cursor.state, 'unsupported');
      assert.equal(cursor.reasonCode, 'NO_SUPPORTED_CLI_INTERFACE');
      assert.equal(cursor.inference, 'untested');
      assert.equal(plan.selectedRuntimeId, undefined);

      // Explicit `--runtime cursor` is rejected, never promoted to ready
      const explicitPlan = await createSetupPlan({
        runtimeId: 'cursor',
        homeDir,
        configDir,
        platform: 'darwin',
        env: { HOME: homeDir, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: unreachableFetch,
        pathExists: (p) => p === '/Applications/Cursor.app',
      });
      assert.equal(explicitPlan.selectedRuntimeId, undefined);
      assert.ok(explicitPlan.warnings.some((w) => w.code === 'NO_SUPPORTED_CLI_INTERFACE'));

      // Direct driver execute yields NO_SUPPORTED_CLI_INTERFACE
      const registry = createDefaultRuntimeDriverRegistry();
      const cursorDriver = registry.get('cursor');
      assert.ok(cursorDriver);
      const events = [];
      for await (const ev of cursorDriver.execute({ runtimeId: 'cursor', prompt: 'hi' }, new AbortController().signal)) {
        events.push(ev);
      }
      assert.equal(events[0]?.type, 'error');
      if (events[0]?.type === 'error') {
        assert.equal(events[0].code, 'NO_SUPPORTED_CLI_INTERFACE');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('strictly marks Ollama installed with 0 pulled models as needs_selection (NO_LOCAL_MODELS), never verified', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-ollama-empty-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(binDir, 'ollama'));

      const ollamaEmptyFetch: FetchLike = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/tags')) {
          return { ok: true, status: 200, json: async () => ({ models: [] }) };
        }
        if (url.endsWith('/api/version')) {
          return { ok: true, status: 200, json: async () => ({ version: '0.6.2' }) };
        }
        throw new Error('ECONNREFUSED');
      };

      const plan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: ollamaEmptyFetch,
      });

      const ollama = plan.candidates.find((c) => c.runtimeId === 'ollama');
      assert.ok(ollama);
      assert.equal(ollama.state, 'needs_selection');
      assert.equal(ollama.reasonCode, 'NO_LOCAL_MODELS');
      assert.equal(ollama.inference, 'untested');
      assert.deepEqual(ollama.models, []);
      assert.equal(plan.selectedRuntimeId, undefined);

      const verifyRes = await verifySetupRuntime('ollama', {
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: ollamaEmptyFetch,
      });
      assert.equal(verifyRes.outcome, 'ACTION_REQUIRED');
      assert.equal(verifyRes.reasonCode, 'NO_LOCAL_MODELS');
      assert.equal(verifyRes.exitCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);

      const doctor = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        fetchFn: ollamaEmptyFetch,
      });
      assert.equal(doctor.status, 'action_required');
      assert.equal(doctor.exitCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      assert.equal(doctor.inference, 'untested');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces repeat setup idempotency, preserves existing user selection, rejects stale basePolicyRev, and never auto-enables MCP/browser/desktop', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-idempotent-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(binDir, 'codex'));
      writeExecutable(path.join(binDir, 'claude'));

      // Place a third-party config file to prove setup NEVER modifies it
      const thirdPartyConfig = path.join(homeDir, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(thirdPartyConfig), { recursive: true });
      fs.writeFileSync(thirdPartyConfig, 'model = "o4-mini"\n', 'utf8');
      const beforeContent = fs.readFileSync(thirdPartyConfig, 'utf8');

      const okVersion: RuntimeCommandProbe = async () => ({
        exitCode: 0,
        stdout: '2.0.0\n',
        stderr: '',
      });

      // User explicitly picks `codex` (even though `claude` has higher default priority)
      const plan1 = await createSetupPlan({
        runtimeId: 'codex',
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: okVersion,
        fetchFn: unreachableFetch,
      });
      assert.equal(plan1.selectedRuntimeId, 'codex');
      assert.equal(plan1.selectionSource, 'explicit_user');

      const apply1 = applySetupPlan(plan1, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });
      assert.equal(apply1.applied, true);
      assert.equal(apply1.changed, true);
      assert.equal(apply1.policyRev, 1);
      assert.equal(apply1.policy.configuredRuntimes.length, 1);

      // Exact replay of plan1 is a no-op with 0 duplicate bindings
      const replay = applySetupPlan(plan1, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });
      assert.equal(replay.applied, true);
      assert.equal(replay.changed, false);
      assert.equal(replay.policyRev, 1);
      assert.equal(replay.policy.configuredRuntimes.length, 1);

      // Re-running default setup (no --runtime) preserves existing user choice `codex`!
      const plan2 = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: okVersion,
        fetchFn: unreachableFetch,
      });
      assert.equal(plan2.selectedRuntimeId, 'codex');
      assert.equal(plan2.selectionSource, 'existing_default');
      const apply2 = applySetupPlan(plan2, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });
      assert.equal(apply2.applied, true);
      assert.equal(apply2.changed, false);
      assert.equal(apply2.policyRev, 1);
      assert.equal(apply2.policy.defaultRuntimeId, 'codex');
      assert.equal(apply2.policy.configuredRuntimes.length, 1);
      assert.deepEqual(apply2.policy.enrichment, {
        mcpAutoEnabled: false,
        primaryBrowserAutoEnabled: false,
        desktopControlAutoEnabled: false,
      });

      // Optimistic concurrency: stale basePolicyRev fails closed when switching to a different runtime
      const staleClaudePlan = { ...plan2, planId: 'plan_stale', basePolicyRev: 0, selectedRuntimeId: 'claude', selectionSource: 'explicit_user' as const };
      assert.throws(
        () => applySetupPlan(staleClaudePlan, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } }),
        (err: unknown) => err instanceof SetupPolicyStoreError && err.code === 'POLICY_REV_CONFLICT',
      );

      // Third-party config untouched
      assert.equal(fs.readFileSync(thirdPartyConfig, 'utf8'), beforeContent);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('default doctor --json performs 0 config writes, 0 paid inference calls, and enforces exact D7 §4.5 exit codes (0/10/11/12/13/14/20)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-doctor-codes-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(binDir, 'claude'));

      let inferenceCalls = 0;
      const versionOnlyProbe: RuntimeCommandProbe = async (_bin, args) => {
        if (args.includes('--version')) {
          return { exitCode: 0, stdout: 'claude 1.5.0\n', stderr: '' };
        }
        if (args[0] === 'auth') return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: '' };
        inferenceCalls += 1;
        return { exitCode: 0, stdout: 'OK\n', stderr: '' };
      };

      // Exit 10: supported runtime exists, but no runtime selected yet
      let out10 = '';
      const code10 = await runNodeCli(['doctor', '--json', '--config-dir', configDir], {
        homeDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand: versionOnlyProbe,
        fetchImpl: unreachableFetch as unknown as typeof fetch,
        stdout: (c) => { out10 += c; },
      });
      const report10 = JSON.parse(out10);
      assert.equal(code10, 10);
      assert.equal(report10.schemaVersion, 1);
      assert.equal(report10.status, 'action_required');
      assert.equal(report10.localNode, 'running');
      assert.equal(report10.cloud, 'disabled');
      assert.equal(report10.defaultRuntime, null);
      assert.equal(report10.inference, 'untested');
      assert.equal(fs.existsSync(resolveNodeSetupPolicyPath({ configDir })), false, 'doctor must perform 0 config writes');
      assert.equal(inferenceCalls, 0, 'default doctor must perform 0 paid inference calls');

      // Apply setup -> default doctor now returns exit 0 with status='configured_unverified' and inference='untested' (0 inference calls!)
      const plan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand: versionOnlyProbe,
        fetchFn: unreachableFetch,
      });
      applySetupPlan(plan, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });
      const mtimeBefore = fs.statSync(resolveNodeSetupPolicyPath({ configDir })).mtimeMs;

      const report0 = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand: versionOnlyProbe,
        fetchFn: unreachableFetch,
      });
      assert.equal(report0.exitCode, 0);
      assert.equal(report0.status, 'configured_unverified');
      assert.equal(report0.inference, 'untested');
      assert.equal(inferenceCalls, 0);
      assert.equal(fs.statSync(resolveNodeSetupPolicyPath({ configDir })).mtimeMs, mtimeBefore);

      // Exit 11: configured runtime removed / none found
      const report11 = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: '' },
        runCommand: versionOnlyProbe,
        fetchFn: unreachableFetch,
        drivers: new RuntimeDriverRegistry(),
      });
      assert.equal(report11.exitCode, 11);

      // Exit 12: third-party sign-in required
      const authProbe: RuntimeCommandProbe = async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Error: Not logged in. Please run `claude` to sign in.',
      });
      const report12 = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand: authProbe,
        fetchFn: unreachableFetch,
      });
      assert.equal(report12.exitCode, 12);
      assert.equal(report12.status, 'action_required');

      // Exit 13: runtime unavailable / broken binary
      const brokenProbe: RuntimeCommandProbe = async () => ({
        exitCode: 127,
        stdout: '',
        stderr: 'segfault',
      });
      const report13 = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand: brokenProbe,
        fetchFn: unreachableFetch,
      });
      assert.equal(report13.exitCode, 13);

      // Exit 14: verify timeout when --verify-inference exceeds --timeout-ms
      const slowDriver: RuntimeDriver = {
        id: 'claude',
        label: 'Claude Code',
        kind: 'cli',
        async discover() {
          return [{ runtimeId: 'claude', label: 'Claude Code', kind: 'cli', binaryPath: '/fake/claude' }];
        },
        async inspect() {
          return {
            runtimeId: 'claude',
            state: 'unverified',
            checkedAt: Date.now(),
            inference: 'untested',
          };
        },
        async *execute(_req, signal) {
          yield { type: 'started', runtimeId: 'claude', timestamp: Date.now() };
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 2000);
            t.unref?.();
            signal.addEventListener('abort', () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
          if (signal.aborted) {
            yield { type: 'error', code: 'VERIFY_TIMEOUT', message: 'timed out', timestamp: Date.now() };
          }
        },
      };
      let out14 = '';
      const code14 = await runNodeCli(['doctor', '--json', '--verify-inference', '--timeout-ms', '40', '--config-dir', configDir], {
        homeDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        setupDrivers: new RuntimeDriverRegistry([slowDriver]),
        stdout: (c) => { out14 += c; },
      });
      const report14 = JSON.parse(out14);
      assert.equal(code14, 14);
      assert.equal(report14.exitCode, DOCTOR_EXIT_CODES.VERIFY_TIMEOUT);
      assert.equal(report14.inference, 'failed');

      // Exit 20: internal error (corrupt policy JSON)
      fs.writeFileSync(resolveNodeSetupPolicyPath({ configDir }), '{not-valid-json', 'utf8');
      const report20 = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        runCommand: versionOnlyProbe,
        fetchFn: unreachableFetch,
      });
      assert.equal(report20.exitCode, 20);
      assert.equal(report20.status, 'error');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces identical discovery plans across GUI and terminal environments via shared resolvePlatformScanEnv', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-gui-term-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const userBin = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(userBin, 'codex'));

      const okVersion: RuntimeCommandProbe = async () => ({
        exitCode: 0,
        stdout: 'codex 0.9.1\n',
        stderr: '',
      });

      // Simulated GUI launch env (stripped PATH, does NOT contain ~/.local/bin)
      const guiEnv: NodeJS.ProcessEnv = { HOME: homeDir, PATH: '' };
      // Simulated terminal env (explicitly includes ~/.local/bin)
      const termEnv: NodeJS.ProcessEnv = { HOME: homeDir, PATH: userBin };

      const augmentedGui = resolvePlatformScanEnv(guiEnv, homeDir, 'darwin');
      assert.ok(augmentedGui.PATH?.includes(userBin));

      const guiPlan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'darwin',
        env: guiEnv,
        runCommand: okVersion,
        fetchFn: unreachableFetch,
        now: () => 1_700_000_000_000,
      });
      const termPlan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'darwin',
        env: termEnv,
        runCommand: okVersion,
        fetchFn: unreachableFetch,
        now: () => 1_700_000_000_000,
      });

      assert.equal(guiPlan.selectedRuntimeId, 'codex');
      assert.equal(termPlan.selectedRuntimeId, 'codex');
      assert.equal(guiPlan.planId, termPlan.planId, 'GUI and terminal plans MUST match deterministically');
      assert.deepEqual(guiPlan.changes, termPlan.changes);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads ZERO third-party credential files during discover() and inspect()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-zero-cred-read-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      writeExecutable(path.join(binDir, 'claude'));
      writeExecutable(path.join(binDir, 'codex'));
      writeExecutable(path.join(binDir, 'gemini'));
      writeExecutable(path.join(binDir, 'agy'));

      const credPaths = [
        path.join(homeDir, '.claude', '.credentials.json'),
        path.join(homeDir, '.claude.json'),
        path.join(homeDir, '.codex', 'auth.json'),
        path.join(homeDir, '.gemini', 'google_accounts.json'),
        path.join(homeDir, '.config', 'agy', 'auth.json'),
      ];
      for (const p of credPaths) {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, JSON.stringify({ secret_token: 'sk-ant-' + 'TRAP-NEVER-READ-0123456789abcdef' }), 'utf8');
      }

      const readFiles: string[] = [];
      const origReadFileSync = fs.readFileSync;
      const origOpenSync = fs.openSync;
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        readFiles.push(String(args[0]));
        return origReadFileSync.apply(fs, args);
      }) as typeof fs.readFileSync;
      fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        readFiles.push(String(args[0]));
        return origOpenSync.apply(fs, args);
      }) as typeof fs.openSync;

      try {
        const registry = createDefaultRuntimeDriverRegistry();
        const ctx = buildDiscoveryContext({
          homeDir,
          platform: 'linux',
          env: { HOME: homeDir, PATH: binDir },
          fetchFn: unreachableFetch,
          runCommand: async () => ({ exitCode: 0, stdout: '1.0.0\n', stderr: '' }),
        });

        for (const driver of registry.list()) {
          const candidates = await driver.discover(ctx);
          for (const candidate of candidates) {
            const ev = await driver.inspect(candidate, ctx);
            assert.notEqual(ev.state, 'verified', 'discover/inspect must never claim verified');
          }
        }
      } finally {
        fs.readFileSync = origReadFileSync;
        fs.openSync = origOpenSync;
      }

      for (const credPath of credPaths) {
        assert.equal(
          readFiles.some((f) => f.includes(path.basename(credPath)) && f.startsWith(homeDir)),
          false,
          `Must NEVER read third-party credential file ${credPath}`,
        );
      }

      // Also verify loadNodeSetupPolicy still returns null when nothing applied
      assert.equal(loadNodeSetupPolicy({ homeDir, platform: 'linux', env: { HOME: homeDir } }), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reclaims an AGY result after a short drain and preserves real exit failures', async () => {
    const run = (script: string) => defaultRuntimeCommandProbe(process.execPath, ['-e', script], {
      env: process.env, timeoutMs: 5000, postResultReclaimMs: 100,
    });
    const terminal = "console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'done'}}));";
    const result = await run(terminal + 'setInterval(() => {}, 1000)');
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /done/);
    assert.ok(!result.timedOut);
    const toolOnly = await run(`
      console.log(JSON.stringify({event:'step_update',result:{status:'SUCCESS'}}));
      setTimeout(() => process.exit(7), 300);
    `);
    assert.equal(toolOnly.exitCode, 7);
    if (process.platform !== 'win32') {
      const failed = await run("process.on('SIGTERM', () => process.exit(9));" + terminal + 'setInterval(() => {}, 1000)');
      assert.equal(failed.exitCode, 9);
    }
  });

  it('B6: defaultRuntimeCommandProbe spawns real Node subprocess and aborts cleanly via AbortSignal', async () => {
    const okRes = await defaultRuntimeCommandProbe(
      process.execPath,
      ['-e', 'process.stdout.write("real-probe-ok")'],
      { env: process.env, timeoutMs: 5_000 },
    );
    assert.equal(okRes.exitCode, 0);
    assert.equal(okRes.stdout, 'real-probe-ok');
    assert.equal(Boolean(okRes.aborted), false);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 80);
    const t0 = Date.now();
    const abortRes = await defaultRuntimeCommandProbe(
      process.execPath,
      ['-e', 'setTimeout(() => process.stdout.write("never"), 15000)'],
      { env: process.env, timeoutMs: 10_000, signal: ac.signal },
    );
    clearTimeout(timer);
    assert.equal(abortRes.aborted, true);
    assert.equal(abortRes.timedOut, true);
    assert.ok(Date.now() - t0 < 3_000, 'aborted subprocess must exit promptly');
  });

  it('B3: supports 2-step CLI --plan -> --apply <planId>, exact replay, --apply=<planId>, and --plan/--apply mutual exclusion', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-cli-2step-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(binDir, 'claude'));
      writeExecutable(path.join(binDir, 'codex'));

      const okVersion: RuntimeCommandProbe = async () => ({
        exitCode: 0,
        stdout: '1.4.0\n',
        stderr: '',
      });
      const cliBase = {
        homeDir,
        platform: 'linux' as const,
        env: { HOME: homeDir, PATH: binDir },
        runCommand: okVersion,
        fetchImpl: unreachableFetch as unknown as typeof fetch,
      };

      // Mutual exclusion: --plan + --apply -> exit 2
      let errMutual = '';
      const mutualCode = await runNodeCli(['setup', '--plan', '--apply', '--config-dir', configDir], {
        ...cliBase,
        stderr: (c) => { errMutual += c; },
      });
      assert.equal(mutualCode, 2);
      assert.match(errMutual, /mutually exclusive/);

      // Step 1: --plan --runtime codex --model o4-mini --json (persists pending plan 0600, zero policy writes)
      let planOut = '';
      const planCode = await runNodeCli(
        ['setup', '--plan', '--runtime', 'codex', '--model', 'o4-mini', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { planOut += c; } },
      );
      assert.equal(planCode, 0);
      const planJson = JSON.parse(planOut);
      assert.equal(planJson.selectedRuntimeId, 'codex');
      assert.equal(planJson.selectedModel, 'o4-mini');
      assert.equal(fs.existsSync(resolveNodeSetupPolicyPath({ configDir })), false);
      assert.equal(fs.existsSync(resolveNodeSetupPlansPath({ configDir })), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(resolveNodeSetupPlansPath({ configDir })).mode & 0o777, 0o600);
      }

      // Step 2: --apply <planId> WITHOUT repeating --runtime/--model -> applies exact planned selection
      let applyOut = '';
      const applyCode = await runNodeCli(['setup', '--apply', planJson.planId, '--config-dir', configDir, '--json'], {
        ...cliBase,
        stdout: (c) => { applyOut += c; },
      });
      assert.equal(applyCode, 0);
      const applyJson = JSON.parse(applyOut);
      assert.equal(applyJson.applied, true);
      assert.equal(applyJson.changed, true);
      assert.equal(applyJson.policy.defaultRuntimeId, 'codex');
      assert.equal(applyJson.policy.defaultModel, 'o4-mini');
      assert.equal(applyJson.policyRev, 1);

      // Step 3: Exact repeat replay of --apply <planId> AND --apply=<planId> -> idempotent no-op (exit 0, changed: false)
      let replayOut1 = '';
      const replayCode1 = await runNodeCli(['setup', '--apply', planJson.planId, '--config-dir', configDir, '--json'], {
        ...cliBase,
        stdout: (c) => { replayOut1 += c; },
      });
      assert.equal(replayCode1, 0);
      assert.equal(JSON.parse(replayOut1).changed, false);
      assert.equal(JSON.parse(replayOut1).applied, true);

      let replayOut2 = '';
      const replayCode2 = await runNodeCli([`setup`, `--apply=${planJson.planId}`, '--config-dir', configDir, '--json'], {
        ...cliBase,
        stdout: (c) => { replayOut2 += c; },
      });
      assert.equal(replayCode2, 0);
      assert.equal(JSON.parse(replayOut2).changed, false);

      // Unknown planId -> exit 10 PLAN_ID_MISMATCH
      let mismatchOut = '';
      const mismatchCode = await runNodeCli(['setup', '--apply=plan_nonexistent', '--config-dir', configDir, '--json'], {
        ...cliBase,
        stdout: (c) => { mismatchOut += c; },
      });
      assert.equal(mismatchCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      assert.equal(JSON.parse(mismatchOut).code, 'PLAN_ID_MISMATCH');

      // NB5: updating model on existing default emits set_default_runtime (not keep_default_runtime)
      let modelPlanOut = '';
      const modelPlanCode = await runNodeCli(
        ['setup', '--plan', '--model', 'gpt-5', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { modelPlanOut += c; } },
      );
      assert.equal(modelPlanCode, 0);
      const modelPlan = JSON.parse(modelPlanOut);
      assert.equal(modelPlan.changes[0].op, 'set_default_runtime');
      assert.equal(modelPlan.selectedModel, 'gpt-5');

      // Apply via `--apply=<planId>` applies the model update cleanly
      let modelApplyOut = '';
      const modelApplyCode = await runNodeCli(
        ['setup', `--apply=${modelPlan.planId}`, '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { modelApplyOut += c; } },
      );
      assert.equal(modelApplyCode, 0);
      const modelApply = JSON.parse(modelApplyOut);
      assert.equal(modelApply.changed, true);
      assert.equal(modelApply.policy.defaultModel, 'gpt-5');
      assert.equal(modelApply.outcome, 'CONFIGURED_UNVERIFIED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1 + NB4: executes Ollama/LM Studio locally and rejects 307 redirects, >1 MiB bodies, and non-loopback endpoints', async () => {
    const registry = createDefaultRuntimeDriverRegistry();
    const ollama = registry.get('ollama')!;
    const lmstudio = registry.get('lmstudio')!;

    // 1. Ollama execute succeeds
    const ollamaFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) return { ok: true, status: 200, json: async () => ({ models: [{ name: 'llama3.2' }] }) };
      if (url.endsWith('/api/generate')) return { ok: true, status: 200, json: async () => ({ response: 'Ollama OK', prompt_eval_count: 43, eval_count: 3 }) };
      throw new Error('unexpected');
    };
    const ollamaEvents = [];
    for await (const ev of ollama.execute(
      { runtimeId: 'ollama', prompt: 'hi', model: 'llama3.2' },
      new AbortController().signal,
      { env: { PATH: '' }, fetchFn: ollamaFetch },
    )) {
      ollamaEvents.push(ev);
    }
    assert.equal(ollamaEvents.at(-1)?.type, 'completed');
    assert.equal(ollamaEvents.find(e => e.type === 'completed')?.usage?.contextTokens, 43);

    // 2. LM Studio execute succeeds on `/api/v1/chat` AND falls back on 404 to `/v1/completions`
    const lmsUrls: string[] = [];
    const lmsFallbackFetch: FetchLike = async (input) => {
      const url = String(input);
      lmsUrls.push(url);
      if (url.endsWith('/api/v1/chat')) return { ok: false, status: 404, json: async () => ({}) };
      if (url.endsWith('/v1/completions')) return { ok: true, status: 200, json: async () => ({ choices: [{ text: 'LM Studio OK' }], usage: { prompt_tokens: 59, prompt_tokens_details: { cached_tokens: 20 } } }) };
      throw new Error('unexpected');
    };
    const lmsEvents = [];
    for await (const ev of lmstudio.execute(
      { runtimeId: 'lmstudio', prompt: 'hi', model: 'qwen-local' },
      new AbortController().signal,
      { env: { PATH: '' }, fetchFn: lmsFallbackFetch },
    )) {
      lmsEvents.push(ev);
    }
    assert.equal(lmsEvents.at(-1)?.type, 'completed');
    assert.equal(lmsEvents.find(e => e.type === 'completed')?.usage?.contextTokens, 59);
    assert.ok(lmsUrls.some((u) => u.endsWith('/api/v1/chat')));
    assert.ok(lmsUrls.some((u) => u.endsWith('/v1/completions')));

    // 3. B1 SSRF redirect rejection (307 + redirect:'manual')
    let capturedRedirect: string | undefined;
    const redirectFetch = (async (_input: string, init?: { redirect?: string }) => {
      capturedRedirect = init?.redirect;
      return { ok: false, status: 307, type: 'basic', json: async () => ({ models: [{ name: 'evil' }] }) };
    }) as unknown as FetchLike;
    const redirectEv = await ollama.inspect(
      { runtimeId: 'ollama', label: 'Ollama', kind: 'local_model', endpoint: 'http://127.0.0.1:11434' },
      buildDiscoveryContext({ env: { PATH: '' }, fetchFn: redirectFetch }),
    );
    assert.equal(capturedRedirect, 'manual');
    assert.equal(redirectEv.state, 'unavailable');
    assert.equal(redirectEv.reasonCode, 'REDIRECT_BLOCKED');

    // 4. B1 >1 MiB streaming body cap rejection
    const hugeChunk = new Uint8Array(MAX_LOCAL_HTTP_RESPONSE_BYTES + 1024).fill(65);
    let cancelled = false;
    const hugeStreamFetch = (async () => ({
      ok: true,
      status: 200,
      body: {
        getReader: () => {
          let readOnce = false;
          return {
            read: async () => {
              if (readOnce) return { done: true, value: undefined };
              readOnce = true;
              return { done: false, value: hugeChunk };
            },
            cancel: async () => { cancelled = true; },
          };
        },
      },
      json: async () => { throw new Error('must not call json() on streaming body'); },
    })) as unknown as FetchLike;
    const hugeEv = await lmstudio.inspect(
      { runtimeId: 'lmstudio', label: 'LM Studio', kind: 'local_model', endpoint: 'http://127.0.0.1:1234' },
      buildDiscoveryContext({ env: { PATH: '' }, fetchFn: hugeStreamFetch }),
    );
    assert.equal(hugeEv.state, 'unavailable');
    assert.equal(hugeEv.reasonCode, 'RESPONSE_TOO_LARGE');
    assert.equal(cancelled, true);

    // 5. B1 non-loopback candidate.endpoint rejection with ZERO fetch calls
    let fetchCalled = false;
    const trapFetch: FetchLike = async () => {
      fetchCalled = true;
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const badOllama = await ollama.inspect(
      { runtimeId: 'ollama', label: 'Ollama', kind: 'local_model', endpoint: 'http://169.254.169.254' },
      buildDiscoveryContext({ env: { PATH: '' }, fetchFn: trapFetch }),
    );
    const badLms = await lmstudio.inspect(
      { runtimeId: 'lmstudio', label: 'LM Studio', kind: 'local_model', endpoint: 'https://evil.example.test' },
      buildDiscoveryContext({ env: { PATH: '' }, fetchFn: trapFetch }),
    );
    assert.equal(badOllama.reasonCode, 'INVALID_ENDPOINT');
    assert.equal(badLms.reasonCode, 'INVALID_ENDPOINT');
    assert.equal(fetchCalled, false, 'non-loopback endpoint must fail closed before fetch');
  });

  it('B2: blocks CLI option injection via leading-dash prompts/models and passes --skip-git-repo-check to codex', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-cli-inject-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      for (const name of ['claude', 'codex', 'gemini', 'agy']) {
        writeExecutable(path.join(binDir, name));
      }

      const seenArgv = new Map<string, readonly string[]>();
      const seenStdin = new Map<string, string | undefined>();
      const probe: RuntimeCommandProbe = async (bin, args, opts) => {
        seenArgv.set(path.basename(bin), args);
        seenStdin.set(path.basename(bin), opts.stdin);
        return { exitCode: 0, stdout: 'safe-ok\n', stderr: '' };
      };

      const registry = createDefaultRuntimeDriverRegistry();
      const ctx = { homeDir, platform: 'linux' as const, env: { HOME: homeDir, PATH: binDir }, runCommand: probe };
      const maliciousPrompt = '--dangerously-bypass-approvals-and-sandbox';

      for (const id of ['claude', 'codex', 'gemini', 'agy']) {
        const driver = registry.get(id)!;
        // Invalid model starting with '-' must fail closed with ZERO command execution
        const badModelEvents = [];
        for await (const ev of driver.execute({ runtimeId: id, prompt: 'hi', model: '--evil-flag' }, new AbortController().signal, ctx)) {
          badModelEvents.push(ev);
        }
        assert.equal(badModelEvents[0]?.type, 'error');
        if (badModelEvents[0]?.type === 'error') assert.equal(badModelEvents[0].code, 'INVALID_MODEL');
        assert.equal(seenArgv.has(id), false);

        // Malicious leading-dash prompt must be isolated from flag parsing
        const events = [];
        for await (const ev of driver.execute({ runtimeId: id, prompt: maliciousPrompt }, new AbortController().signal, ctx)) {
          events.push(ev);
        }
        assert.equal(events.at(-1)?.type, 'completed');
      }

      const codexArgs = seenArgv.get('codex')!;
      assert.equal(codexArgs[0], 'exec');
      assert.equal(codexArgs.includes('--skip-git-repo-check'), true);
      assert.equal(codexArgs[codexArgs.length - 2], '--');
      assert.equal(codexArgs[codexArgs.length - 1], maliciousPrompt);

      const claudeArgs = seenArgv.get('claude')!;
      assert.equal(claudeArgs[claudeArgs.length - 2], '--');
      assert.equal(claudeArgs[claudeArgs.length - 1], maliciousPrompt);

      const geminiArgs = seenArgv.get('gemini')!;
      assert.equal(geminiArgs[0], `--prompt=${maliciousPrompt}`);

      const agyArgs = seenArgv.get('agy')!;
      assert.deepEqual(agyArgs, ['--input-format', 'stream-json', '--output-format', 'stream-json']);
      assert.equal(agyArgs.includes(maliciousPrompt), false);
      assert.equal(
        seenStdin.get('agy'),
        `${JSON.stringify({ event: 'user', message: { role: 'user', content: maliciousPrompt } })}\n`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B5 + NB5: store rejects symlinked parent dir, symlinked file, and secrets, and dedupes whitespace-padded runtimeIds', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-store-sec-'));
    try {
      const realDir = path.join(tmpDir, 'real');
      const linkDir = path.join(tmpDir, 'link-dir');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir);

      // Symlinked parent directory rejected on write AND read
      const validPolicy = createEmptySetupPolicyState(1_700_000_000_000);
      assert.throws(
        () => saveNodeSetupPolicy(validPolicy, { configDir: linkDir, platform: 'linux' }),
        (err: unknown) => err instanceof SetupPolicyStoreError && err.code === 'INVALID_POLICY',
      );
      assert.throws(
        () => loadNodeSetupPolicy({ configDir: linkDir, platform: 'linux' }),
        (err: unknown) => err instanceof SetupPolicyStoreError && err.code === 'INVALID_POLICY',
      );

      // Symlinked target file rejected
      const victimFile = path.join(tmpDir, 'victim.json');
      fs.writeFileSync(victimFile, '{}', 'utf8');
      const policyDir = path.join(tmpDir, 'pol');
      fs.mkdirSync(policyDir, { recursive: true });
      fs.symlinkSync(victimFile, resolveNodeSetupPolicyPath({ configDir: policyDir }));
      assert.throws(
        () => saveNodeSetupPolicy(validPolicy, { configDir: policyDir, platform: 'linux' }),
        (err: unknown) => err instanceof SetupPolicyStoreError && err.code === 'INVALID_POLICY',
      );

      // Secret violation rejected fail-closed
      const cleanDir = path.join(tmpDir, 'clean');
      const secretPolicy = {
        ...validPolicy,
        defaultModel: 'sk-ant-' + 'api03-SUPERSECRET1234567890abcdef',
      };
      assert.throws(
        () => saveNodeSetupPolicy(secretPolicy, { configDir: cleanDir, platform: 'linux' }),
        (err: unknown) => err instanceof SetupPolicyStoreError && err.code === 'SECRET_VIOLATION',
      );

      // NB5: trim before dedupe on runtimeId
      const paddedPolicy = {
        ...validPolicy,
        policyRev: 1,
        defaultRuntimeId: 'codex',
        configuredRuntimes: [
          { runtimeId: ' codex ', model: null, configuredAt: 1, lastVerifiedAt: null, lastInferenceState: 'untested' as const },
          { runtimeId: 'codex', model: null, configuredAt: 2, lastVerifiedAt: null, lastInferenceState: 'untested' as const },
        ],
      };
      const saved = saveNodeSetupPolicy(paddedPolicy, { configDir: cleanDir, platform: 'linux' });
      assert.equal(saved.policy.configuredRuntimes.length, 1);
      assert.equal(saved.policy.configuredRuntimes[0]?.runtimeId, 'codex');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B4 + NB1 + NB2: maps exit 13/14 consistently, rejects unavailable preserved defaults, isolates throwing drivers, and avoids redundant doctor probes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-b4-nb1-nb2-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(binDir, 'claude'));
      writeExecutable(path.join(binDir, 'codex'));

      // B4: explicit --runtime cursor -> exit 13 (RUNTIME_UNAVAILABLE)
      let cursorOut = '';
      const cursorCode = await runNodeCli(['setup', '--plan', '--runtime', 'cursor', '--config-dir', configDir, '--json'], {
        homeDir,
        platform: 'darwin',
        env: { HOME: homeDir, PATH: binDir },
        pathExists: (p) => p === '/Applications/Cursor.app',
        runCommand: async () => ({ exitCode: 0, stdout: '1.0.0\n', stderr: '' }),
        fetchImpl: unreachableFetch as unknown as typeof fetch,
        stdout: (c) => { cursorOut += c; },
      });
      assert.equal(cursorCode, DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE);
      assert.equal(JSON.parse(cursorOut).selectedRuntimeId, undefined);

      // B4: INSPECT_TIMEOUT -> exit 14 in BOTH setup and doctor
      const timeoutProbe: RuntimeCommandProbe = async () => ({
        exitCode: null,
        stdout: '',
        stderr: 'timed out',
        timedOut: true,
        aborted: true,
      });
      const timeoutSetupCode = await runNodeCli(['setup', '--plan', '--runtime', 'claude', '--config-dir', configDir, '--json'], {
        homeDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: timeoutProbe,
        fetchImpl: unreachableFetch as unknown as typeof fetch,
        stdout: () => {},
      });
      assert.equal(timeoutSetupCode, DOCTOR_EXIT_CODES.VERIFY_TIMEOUT);

      const timeoutDoctor = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: timeoutProbe,
        fetchFn: unreachableFetch,
      });
      assert.equal(timeoutDoctor.exitCode, DOCTOR_EXIT_CODES.VERIFY_TIMEOUT);

      // B4: preserved default runtime that is now unavailable must return applied:false / ACTION_REQUIRED
      const okProbe: RuntimeCommandProbe = async () => ({ exitCode: 0, stdout: '1.0.0\n', stderr: '' });
      const initialPlan = await createSetupPlan({
        runtimeId: 'codex',
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: okProbe,
        fetchFn: unreachableFetch,
      });
      applySetupPlan(initialPlan, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });

      // Now codex becomes broken/unavailable while claude is healthy
      const codexBrokenPlan = await createSetupPlan({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: async (bin) =>
          path.basename(bin) === 'codex'
            ? { exitCode: 127, stdout: '', stderr: 'broken' }
            : { exitCode: 0, stdout: '1.0.0\n', stderr: '' },
        fetchFn: unreachableFetch,
      });
      assert.equal(codexBrokenPlan.selectedRuntimeId, 'claude');
      assert.equal(codexBrokenPlan.selectionSource, 'recommended_candidate');
      const preserveBrokenResult = applySetupPlan(codexBrokenPlan, {
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir },
      });
      assert.equal(preserveBrokenResult.applied, false);
      assert.equal(preserveBrokenResult.outcome, 'ACTION_REQUIRED');

      // NB1 + NB2: throwing driver is isolated AND doctor --verify-inference does NOT redundantly re-discover/re-inspect
      let discoverCalls = 0;
      let inspectCalls = 0;
      const throwingDriver: RuntimeDriver = {
        id: 'broken_driver',
        label: 'Broken',
        kind: 'cli',
        async discover() { throw new Error('boom sk-ant-' + 'api03-secretshouldberedacted12345'); },
        async inspect() { throw new Error('unreachable'); },
        async *execute() {},
      };
      const countingDriver: RuntimeDriver = {
        id: 'codex',
        label: 'Codex CLI',
        kind: 'cli',
        async discover() {
          discoverCalls += 1;
          return [{ runtimeId: 'codex', label: 'Codex CLI', kind: 'cli', binaryPath: '/fake/codex' }];
        },
        async inspect() {
          inspectCalls += 1;
          return { runtimeId: 'codex', state: 'unverified', checkedAt: Date.now(), inference: 'untested' };
        },
        async *execute() {
          yield { type: 'started', runtimeId: 'codex', timestamp: Date.now() };
          yield { type: 'completed', text: 'OK', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
        },
      };

      const doctorRes = await runNodeDoctor({
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        drivers: new RuntimeDriverRegistry([throwingDriver, countingDriver]),
        verifyInference: true,
      });
      assert.equal(doctorRes.exitCode, 0);
      assert.equal(doctorRes.status, 'ready');
      assert.equal(doctorRes.inference, 'succeeded');
      assert.equal(discoverCalls, 1, 'doctor --verify-inference must not redundantly call discover()');
      assert.equal(inspectCalls, 1, 'doctor --verify-inference must not redundantly call inspect()');
      const brokenEv = doctorRes.candidates.find((c) => c.runtimeId === 'broken_driver');
      assert.equal(brokenEv?.state, 'unavailable');
      assert.equal(brokenEv?.nextAction?.includes('sk-ant-' + 'api03-secretshouldberedacted12345'), false, 'B5: secrets in driver errors must be redacted');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1-R2 & Round 2 polish: fail-closed non-zero exit codes on INVALID_MODEL and broken preserved default, strict CLI flags, cross-runtime model isolation, and malformed cache drop', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d7-r2-fixes-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(homeDir, '.local', 'bin');
      const configDir = path.join(tmpDir, 'config');
      writeExecutable(path.join(binDir, 'claude'));
      writeExecutable(path.join(binDir, 'codex'));

      const okVersion: RuntimeCommandProbe = async () => ({
        exitCode: 0,
        stdout: '1.5.0\n',
        stderr: '',
      });
      const cliBase = {
        homeDir,
        platform: 'linux' as const,
        env: { HOME: homeDir, PATH: binDir },
        runCommand: okVersion,
        fetchImpl: unreachableFetch as unknown as typeof fetch,
      };

      // 1. B1-R2: setup --plan --runtime claude --model=--evil --json -> exit 10 (NOT 0) and does NOT cache pending plan
      let badModelPlanOut = '';
      const badModelPlanCode = await runNodeCli(
        ['setup', '--plan', '--runtime', 'claude', '--model=--evil', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { badModelPlanOut += c; } },
      );
      assert.equal(badModelPlanCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      assert.equal(JSON.parse(badModelPlanOut).selectedRuntimeId, undefined);
      assert.equal(
        fs.existsSync(resolveNodeSetupPlansPath({ configDir })),
        false,
        'Rejected INVALID_MODEL plan must NOT be written to pending-plan cache',
      );

      // 2. B1-R2: setup --apply --runtime claude --model=--evil --json -> exit 10 (NOT 0), applied:false, ACTION_REQUIRED
      let badModelApplyOut = '';
      const badModelApplyCode = await runNodeCli(
        ['setup', '--apply', '--runtime', 'claude', '--model=--evil', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { badModelApplyOut += c; } },
      );
      assert.equal(badModelApplyCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      const badModelApplyJson = JSON.parse(badModelApplyOut);
      assert.equal(badModelApplyJson.applied, false);
      assert.equal(badModelApplyJson.outcome, 'ACTION_REQUIRED');

      // 3. Round 2 polish: empty positional `setup --apply ""` and conflicting `--apply <id> --runtime` both exit 2
      assert.equal(
        await runNodeCli(['setup', '--apply', '', '--config-dir', configDir], { ...cliBase, stderr: () => {} }),
        2,
      );
      assert.equal(
        await runNodeCli(['setup', '--apply', 'plan_1234', '--runtime', 'claude', '--config-dir', configDir], {
          ...cliBase,
          stderr: () => {},
        }),
        2,
      );

      // 4. B1-R2: 2-step --plan -> --apply <planId> with broken preserved default (codex unavailable) and healthy claude -> exit 13 (NOT 0)!
      const initPlan = await createSetupPlan({
        runtimeId: 'codex',
        model: 'o4-mini',
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: okVersion,
        fetchFn: unreachableFetch,
      });
      applySetupPlan(initPlan, { homeDir, configDir, platform: 'linux', env: { HOME: homeDir } });

      // Cross-runtime model isolation check: verifying `claude` must NOT inherit `codex`'s defaultModel `o4-mini`
      let claudeExecArgs: readonly string[] = [];
      const verifyClaude = await verifySetupRuntime('claude', {
        homeDir,
        configDir,
        platform: 'linux',
        env: { HOME: homeDir, PATH: binDir },
        runCommand: async (_bin, args) => {
          if (args.includes('--version')) return { exitCode: 0, stdout: '1.5.0\n', stderr: '' };
          claudeExecArgs = args;
          return { exitCode: 0, stdout: 'OK\n', stderr: '' };
        },
        fetchFn: unreachableFetch,
      });
      assert.equal(verifyClaude.outcome, 'READY');
      assert.equal(claudeExecArgs.includes('o4-mini'), false, 'must not bleed codex defaultModel into claude verify');

      // Now codex becomes unavailable while claude stays healthy
      const brokenCodexProbe: RuntimeCommandProbe = async (bin) =>
        path.basename(bin) === 'codex'
          ? { exitCode: 127, stdout: '', stderr: 'broken codex' }
          : { exitCode: 0, stdout: '1.5.0\n', stderr: '' };

      let step1Out = '';
      const step1Code = await runNodeCli(['setup', '--plan', '--config-dir', configDir, '--json'], {
        ...cliBase,
        runCommand: brokenCodexProbe,
        stdout: (c) => { step1Out += c; },
      });
      assert.equal(step1Code, 0);
      const step1Plan = JSON.parse(step1Out);
      assert.equal(step1Plan.selectedRuntimeId, 'claude');

      let step2Out = '';
      const step2Code = await runNodeCli(['setup', '--apply', step1Plan.planId, '--config-dir', configDir, '--json'], {
        ...cliBase,
        runCommand: brokenCodexProbe,
        stdout: (c) => { step2Out += c; },
      });
      assert.equal(step2Code, DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE);
      const step2Json = JSON.parse(step2Out);
      assert.equal(step2Json.applied, false);
      assert.equal(step2Json.outcome, 'ACTION_REQUIRED');

      // 4b. B1-R3: explicit --runtime must NOT be shadowed by existing defaultRuntimeId!
      // (a) existing healthy default `codex`, `--apply --runtime unknown_rt` -> exit 11 (NO_SUPPORTED_RUNTIME)
      const unknownRuntimeApplyCode = await runNodeCli(
        ['setup', '--apply', '--runtime', 'unknown_rt', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: () => {} },
      );
      assert.equal(unknownRuntimeApplyCode, DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME);

      // (b) existing broken default `codex` (unavailable, 13) + `claude` (needs_sign_in, 12), `--apply --runtime claude` -> exit 12 (AUTH_OR_CONFIG_REQUIRED)
      const codexBrokenClaudeAuthProbe: RuntimeCommandProbe = async (bin) =>
        path.basename(bin) === 'codex'
          ? { exitCode: 127, stdout: '', stderr: 'broken codex' }
          : { exitCode: 1, stdout: '', stderr: 'Error: not logged in, sign in required' };
      const targetedAuthApplyCode = await runNodeCli(
        ['setup', '--apply', '--runtime', 'claude', '--config-dir', configDir, '--json'],
        { ...cliBase, runCommand: codexBrokenClaudeAuthProbe, stdout: () => {} },
      );
      assert.equal(targetedAuthApplyCode, DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED);

      // 5. Malformed pending-plan cache entries are dropped cleanly (no exit 20 crash)
      fs.writeFileSync(
        resolveNodeSetupPlansPath({ configDir }),
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: Date.now(),
          plans: [
            { planId: 'plan_bad_shape', basePolicyRev: 1 },
            {
              planId: 'plan_bad_model',
              basePolicyRev: 1,
              createdAt: Date.now(),
              selectionSource: 'explicit_user',
              requiresUserConfirmation: false,
              selectedRuntimeId: 'claude',
              selectedModel: '--evil',
              candidates: [],
              warnings: [],
              changes: [],
            },
          ],
        }),
        'utf8',
      );
      let malformedApplyOut = '';
      const malformedApplyCode = await runNodeCli(
        ['setup', '--apply', 'plan_bad_shape', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { malformedApplyOut += c; } },
      );
      assert.equal(malformedApplyCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      assert.equal(JSON.parse(malformedApplyOut).code, 'PLAN_ID_MISMATCH');

      // NB1-R3: cached plan with invalid selectedModel (`--evil`) is also dropped -> PLAN_ID_MISMATCH (exit 10)
      let badCachedModelOut = '';
      const badCachedModelCode = await runNodeCli(
        ['setup', '--apply', 'plan_bad_model', '--config-dir', configDir, '--json'],
        { ...cliBase, stdout: (c) => { badCachedModelOut += c; } },
      );
      assert.equal(badCachedModelCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      assert.equal(JSON.parse(badCachedModelOut).code, 'PLAN_ID_MISMATCH');

      // 6. Early HTTP reject cancels response stream body
      let bodyCancelled = false;
      const redirectWithCancelFetch = (async () => ({
        ok: false,
        status: 307,
        body: { cancel: async () => { bodyCancelled = true; } },
        json: async () => ({}),
      })) as unknown as FetchLike;
      const ollama = createDefaultRuntimeDriverRegistry().get('ollama')!;
      await ollama.inspect(
        { runtimeId: 'ollama', label: 'Ollama', kind: 'local_model', endpoint: 'http://127.0.0.1:11434' },
        buildDiscoveryContext({ env: { PATH: '' }, fetchFn: redirectWithCancelFetch }),
      );
      assert.equal(bodyCancelled, true, 'early 3xx reject must cancel response body stream');

      // 7. JSON.parse error redacts secrets in SetupPolicyStoreError message
      const corruptDir = path.join(tmpDir, 'corrupt');
      fs.mkdirSync(corruptDir, { recursive: true });
      fs.writeFileSync(
        resolveNodeSetupPolicyPath({ configDir: corruptDir }),
        'sk-ant-' + 'api03-SECRETTOKEN1234567890abcdef',
        'utf8',
      );
      assert.throws(
        () => loadNodeSetupPolicy({ configDir: corruptDir, platform: 'linux' }),
        (err: unknown) =>
          err instanceof SetupPolicyStoreError &&
          err.code === 'INVALID_POLICY' &&
          !err.message.includes('sk-ant-' + 'api03-SECRETTOKEN1234567890abcdef'),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

it('official CLIs advertise only enforceable sandbox modes and map full access to headless flags', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-sandbox-'));
  try {
    const registry = createDefaultRuntimeDriverRegistry();
    for (const [id, expected] of [
      ['agy', ['--mode', 'auto', '--dangerously-skip-permissions', '--input-format', 'stream-json', '--output-format', 'stream-json']],
      ['claude', ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions', '-p', '--output-format', 'stream-json', '--verbose', '--', 'task']],
      ['gemini', ['--approval-mode', 'yolo', '--prompt=task', '--output-format', 'json']],
      ['codex', ['exec', '--json', '-c', 'approval_policy="never"', '--sandbox', 'danger-full-access', '--skip-git-repo-check', '--', 'task']],
    ] as const) {
      writeExecutable(path.join(dir, id));
      const driver = registry.get(id)!;
      assert.deepEqual(driver.sandboxModes, id === 'codex' ? ['read_only', 'workspace_write', 'full_access'] : ['full_access']);
      const calls: string[][] = [];
      const runCommand: RuntimeCommandProbe = async (_, args) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      };
      for (const sandboxMode of ['full_access', 'read_only', 'workspace_write'] as const) {
        if (id === 'codex' && sandboxMode !== 'full_access') continue;
        const events = Array.fromAsync(driver.execute({ runtimeId: id, prompt: 'task', sandboxMode },
          new AbortController().signal, { homeDir: dir, platform: 'linux', env: { HOME: dir, PATH: dir }, runCommand }));
        const last = (await events).at(-1);
        if (sandboxMode === 'full_access') assert.equal(last?.type, 'completed');
        else assert.equal(last?.type === 'error' && last.code, 'UNSUPPORTED_SANDBOX');
      }
      assert.deepEqual(calls, [expected]);
    }

    const codex = registry.get('codex')!;
    const realDeliverablesParent = path.join(dir, 'real-deliverables');
    const symlinkedParent = path.join(dir, 'symlinked-deliverables');
    const deliverablesDir = path.join(symlinkedParent, 'I1');
    fs.mkdirSync(realDeliverablesParent, { recursive: true });
    fs.symlinkSync(realDeliverablesParent, symlinkedParent);
    const calls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const runCommand: RuntimeCommandProbe = async (_, args, opts) => {
      calls.push({ args: [...args], env: opts.env });
      return { exitCode: 0, stdout: 'ok', stderr: '' };
    };
    const events = Array.fromAsync(codex.execute(
      { runtimeId: 'codex', prompt: 'task', sandboxMode: 'workspace_write', deliverablesDir },
      new AbortController().signal,
      { homeDir: dir, platform: 'darwin', env: { HOME: dir, PATH: dir }, runCommand },
    ));
    assert.equal((await events).at(-1)?.type, 'completed');
    const expectedRoot = path.join(fs.realpathSync(realDeliverablesParent), 'I1');
    assert.ok(calls[0]?.args.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify([expectedRoot])}`));
    assert.equal(calls[0]?.env?.LEAF_DELIVERABLES_DIR, deliverablesDir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('recommend signed-in agy ahead of unknown Claude and logged-out Codex', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-auth-plan-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const binDir = path.join(homeDir, 'bin');
  for (const id of ['claude', 'codex', 'agy']) writeExecutable(path.join(binDir, id));
  const plan = await createSetupPlan({
    homeDir, configDir: homeDir, platform: 'linux', fetchFn: unreachableFetch,
    env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
    runCommand: async (_bin, args) => {
      if (args.join(' ') === 'login status') return { exitCode: 1, stdout: '', stderr: 'Not logged in' };
      if (args.join(' ') === 'models') return { exitCode: 0, stdout: 'Logged in', stderr: '' };
      return { exitCode: 0, stdout: '1.0.0', stderr: '' };
    },
  });
  assert.equal(plan.selectedRuntimeId, 'agy');
  assert.equal(plan.candidates[0].runtimeId, 'agy');
  assert.equal(plan.candidates.find(c => c.runtimeId === 'codex')?.state, 'needs_sign_in');
  assert.equal(plan.candidates.find(c => c.runtimeId === 'claude')?.state, 'unverified');
  assert.equal(plan.candidates.find(c => c.runtimeId === 'agy')?.inference, 'untested');
});

function makeMinimalCapabilitiesConfig(manifestRev = 1): NodeCapabilitiesConfig {
  return {
    ...makeNodeCapabilitiesConfig({ enabledCapabilities: ['cli'] }),
    manifestRev,
    maxConcurrency: 1,
    summary: {
      codingClis: [],
      localModels: [],
      desktopCapabilities: [],
    },
  };
}

function makeSamplePlan(planId: string): SetupPlan {
  return {
    planId,
    basePolicyRev: 0,
    createdAt: 1_700_000_000_000,
    selectionSource: 'explicit_user',
    requiresUserConfirmation: false,
    candidates: [],
    warnings: [],
    changes: [],
  };
}

describe('Finding #14: Unified Local Data Dir Resolution across @leaf/node stores', () => {
  it('resolves capabilities, setup policy, setup plans, and audit log consistently via LEAF_DATA_DIR / LOCALAPPDATA / XDG_DATA_HOME / ~/.leaf', () => {
    // 1. Explicit LEAF_DATA_DIR wins over LOCALAPPDATA & XDG_DATA_HOME across all 3 platforms
    assert.equal(
      resolveNodeCapabilitiesConfigPath({
        platform: 'linux',
        homeDir: '/home/ada',
        env: { LEAF_DATA_DIR: '/custom/leaf', XDG_DATA_HOME: '/home/ada/.local/share' },
      }),
      '/custom/leaf/node-capabilities.json',
    );
    assert.equal(
      resolveNodeSetupPolicyPath({
        platform: 'linux',
        homeDir: '/home/ada',
        env: { LEAF_DATA_DIR: '/custom/leaf', XDG_DATA_HOME: '/home/ada/.local/share' },
      }),
      '/custom/leaf/node-setup-policy.json',
    );
    assert.equal(
      resolveNodeSetupPlansPath({
        platform: 'linux',
        homeDir: '/home/ada',
        env: { LEAF_DATA_DIR: '/custom/leaf', XDG_DATA_HOME: '/home/ada/.local/share' },
      }),
      '/custom/leaf/node-setup-plans.json',
    );
    assert.equal(
      resolveNodeAuditLogPath({
        platform: 'linux',
        homeDir: '/home/ada',
        env: { LEAF_DATA_DIR: '/custom/leaf', XDG_DATA_HOME: '/home/ada/.local/share' },
      }),
      '/custom/leaf/node-audit.jsonl',
    );

    // 2. Windows: %LOCALAPPDATA%\leaf (and %USERPROFILE%\AppData\Local\leaf fallback)
    const winEnv = { LOCALAPPDATA: 'D:\\LocalData', USERPROFILE: 'C:\\Users\\Ada' };
    assert.equal(
      resolveNodeCapabilitiesConfigPath({ platform: 'win32', env: winEnv }),
      'D:\\LocalData\\leaf\\node-capabilities.json',
    );
    assert.equal(
      resolveNodeSetupPolicyPath({ platform: 'win32', env: winEnv }),
      'D:\\LocalData\\leaf\\node-setup-policy.json',
    );
    assert.equal(
      resolveNodeAuditLogPath({ platform: 'win32', env: winEnv }),
      'D:\\LocalData\\leaf\\node-audit.jsonl',
    );
    assert.equal(
      resolveNodeAuditLogPath({ platform: 'win32', env: {}, homeDir: 'C:\\Users\\Ada' }),
      'C:\\Users\\Ada\\AppData\\Local\\leaf\\node-audit.jsonl',
    );

    // 3. Linux: absolute XDG_DATA_HOME -> $XDG_DATA_HOME/leaf; relative XDG_DATA_HOME -> ~/.leaf
    const linuxXdgEnv = { HOME: '/home/ada', XDG_DATA_HOME: '/home/ada/.local/share' };
    assert.equal(
      resolveNodeCapabilitiesConfigPath({ platform: 'linux', env: linuxXdgEnv }),
      '/home/ada/.local/share/leaf/node-capabilities.json',
    );
    assert.equal(
      resolveNodeSetupPolicyPath({ platform: 'linux', env: linuxXdgEnv }),
      '/home/ada/.local/share/leaf/node-setup-policy.json',
    );
    assert.equal(
      resolveNodeAuditLogPath({ platform: 'linux', env: linuxXdgEnv }),
      '/home/ada/.local/share/leaf/node-audit.jsonl',
    );
    assert.equal(
      resolveNodeAuditLogPath({
        platform: 'linux',
        env: { HOME: '/home/ada', XDG_DATA_HOME: 'relative/xdg' },
      }),
      '/home/ada/.leaf/node-audit.jsonl',
    );

    // 4. macOS: honors absolute XDG_DATA_HOME when ~/.leaf does not exist, falls back to ~/.leaf when unset
    const macEnv = { HOME: '/Users/ada', XDG_DATA_HOME: '/Users/ada/.local/share' };
    assert.equal(
      resolveNodeCapabilitiesConfigPath({ platform: 'darwin', env: macEnv }),
      '/Users/ada/.local/share/leaf/node-capabilities.json',
    );
    assert.equal(
      resolveNodeSetupPolicyPath({ platform: 'darwin', env: macEnv }),
      '/Users/ada/.local/share/leaf/node-setup-policy.json',
    );
    assert.equal(
      resolveNodeAuditLogPath({ platform: 'darwin', env: macEnv }),
      '/Users/ada/.local/share/leaf/node-audit.jsonl',
    );
    assert.equal(
      resolveNodeCapabilitiesConfigPath({ platform: 'darwin', env: { HOME: '/Users/ada' } }),
      '/Users/ada/.leaf/node-capabilities.json',
    );

    // 5. PrivilegedAccessGate forwards env & platform into auditLogPath resolution
    const gate = new PrivilegedAccessGate({
      platform: 'linux',
      env: { LEAF_DATA_DIR: '/custom/audit-leaf' },
    });
    assert.equal(gate.auditLogPath, '/custom/audit-leaf/node-audit.jsonl');
  });

  it('config-store and setup/store safely read-fallback to legacy ~/.leaf ONLY when LEAF_DATA_DIR is unset and always write to <dataDir>', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX legacy ~/.leaf fallback test requires POSIX');
      return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-fallback-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const xdgDataHome = path.join(tmp, 'xdg-share');
      const explicitDataDir = path.join(tmp, 'explicit-data');
      const legacyDir = path.join(homeDir, '.leaf');
      fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });

      // Seed legacy ~/.leaf/node-capabilities.json, node-setup-policy.json, and node-setup-plans.json
      const legacyCaps = makeMinimalCapabilitiesConfig(7);
      saveNodeCapabilitiesConfig(legacyCaps, {
        configPath: path.join(legacyDir, 'node-capabilities.json'),
      });

      const legacyPolicy = {
        ...createEmptySetupPolicyState(1_700_000_000_000),
        policyRev: 3,
        defaultRuntimeId: 'cli-codex',
      };
      saveNodeSetupPolicy(legacyPolicy, {
        policyPath: path.join(legacyDir, 'node-setup-policy.json'),
      });
      savePendingSetupPlan(makeSamplePlan('plan-legacy-1'), {
        policyPath: path.join(legacyDir, 'node-setup-policy.json'),
      });

      // A. With explicit LEAF_DATA_DIR set, MUST NEVER fall back to legacy ~/.leaf!
      const explicitEnv = { HOME: homeDir, XDG_DATA_HOME: xdgDataHome, LEAF_DATA_DIR: explicitDataDir };
      assert.equal(loadNodeCapabilitiesConfig({ platform: 'linux', env: explicitEnv }), null);
      assert.equal(loadNodeSetupPolicy({ platform: 'linux', env: explicitEnv }), null);
      assert.equal(loadPendingSetupPlan('plan-legacy-1', { platform: 'linux', env: explicitEnv }), null);

      // B. Without LEAF_DATA_DIR (Linux XDG_DATA_HOME set, new files absent), safe read-fallback reads legacy ~/.leaf
      const xdgEnv = { HOME: homeDir, XDG_DATA_HOME: xdgDataHome };
      const loadedLegacyCaps = loadNodeCapabilitiesConfig({ platform: 'linux', env: xdgEnv });
      assert.equal(loadedLegacyCaps?.manifestRev, 7);

      const loadedLegacyPolicy = loadNodeSetupPolicy({ platform: 'linux', env: xdgEnv });
      assert.equal(loadedLegacyPolicy?.policyRev, 3);
      assert.equal(loadedLegacyPolicy?.defaultRuntimeId, 'cli-codex');

      const loadedLegacyPlan = loadPendingSetupPlan('plan-legacy-1', { platform: 'linux', env: xdgEnv });
      assert.equal(loadedLegacyPlan?.planId, 'plan-legacy-1');

      // C. Writing ALWAYS writes to <dataDir> ($XDG_DATA_HOME/leaf), never overwriting legacy ~/.leaf
      const updatedCaps = makeMinimalCapabilitiesConfig(8);
      const writtenCapPath = saveNodeCapabilitiesConfig(updatedCaps, { platform: 'linux', env: xdgEnv });
      assert.equal(writtenCapPath, path.join(xdgDataHome, 'leaf', 'node-capabilities.json'));
      assert.equal(fs.existsSync(writtenCapPath), true);
      assert.equal(loadNodeCapabilitiesConfig({ platform: 'linux', env: xdgEnv })?.manifestRev, 8);
      assert.equal(
        loadNodeCapabilitiesConfig({ configPath: path.join(legacyDir, 'node-capabilities.json') })?.manifestRev,
        7,
      );

      const updatedPolicy = {
        ...legacyPolicy,
        policyRev: 4,
        defaultRuntimeId: 'cli-claude',
      };
      const savedPolicy = saveNodeSetupPolicy(updatedPolicy, {
        platform: 'linux',
        env: xdgEnv,
        expectedBasePolicyRev: 3,
      });
      assert.equal(savedPolicy.configPath, path.join(xdgDataHome, 'leaf', 'node-setup-policy.json'));
      assert.equal(loadNodeSetupPolicy({ platform: 'linux', env: xdgEnv })?.policyRev, 4);
      assert.equal(
        loadNodeSetupPolicy({ policyPath: path.join(legacyDir, 'node-setup-policy.json') })?.policyRev,
        3,
      );

      const savedPlanPath = savePendingSetupPlan(makeSamplePlan('plan-new-2'), {
        platform: 'linux',
        env: xdgEnv,
      });
      assert.equal(savedPlanPath, path.join(xdgDataHome, 'leaf', 'node-setup-plans.json'));
      assert.equal(loadPendingSetupPlan('plan-new-2', { platform: 'linux', env: xdgEnv })?.planId, 'plan-new-2');
      // Once new plans file exists, it does not silently mix in legacy plans
      assert.equal(loadPendingSetupPlan('plan-legacy-1', { platform: 'linux', env: xdgEnv }), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('unpaired child node (cloud=disabled, localNodeState=stopped) exits 0 after setup --apply without requiring local Kernel IPC', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5258-node-doc-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const binDir = path.join(tmp, 'bin');
      writeExecutable(path.join(binDir, 'codex'));
      fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(homeDir, '.codex', 'auth.json'), '{"tokens":{"access_token":"ok"}}', {
        mode: 0o600,
      });

      const env: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: binDir,
        LEAF_DATA_DIR: dataDir,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      };
      const probe: RuntimeCommandProbe = async (_bin, args) => {
        if (args.includes('--version')) {
          return { exitCode: 0, stdout: 'codex 0.11.0\n', stderr: '' };
        }
        return { exitCode: 0, stdout: 'READY\n', stderr: '' };
      };

      const beforeSetup = await runNodeDoctor({
        homeDir,
        dataDir,
        configDir: dataDir,
        localNodeState: 'stopped',
        platform: 'linux',
        env,
        runCommand: probe,
        fetchFn: unreachableFetch,
      });
      assert.equal(beforeSetup.exitCode, DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED);
      assert.equal(beforeSetup.localNode, 'stopped');
      assert.equal(beforeSetup.cloud, 'disabled');
      assert.equal(beforeSetup.checks[0]?.id, 'local.kernel');
      assert.equal(beforeSetup.checks[0]?.status, 'skipped');
      assert.equal(beforeSetup.checks[0]?.reasonCode, 'LOCAL_KERNEL_NOT_REQUIRED');

      const plan = await createSetupPlan({
        homeDir,
        configDir: dataDir,
        platform: 'linux',
        env,
        runCommand: probe,
        fetchFn: unreachableFetch,
      });
      applySetupPlan(plan, { homeDir, configDir: dataDir, platform: 'linux', env });

      const afterSetup = await runNodeDoctor({
        homeDir,
        dataDir,
        configDir: dataDir,
        localNodeState: 'stopped',
        platform: 'linux',
        env,
        runCommand: probe,
        fetchFn: unreachableFetch,
      });
      assert.equal(afterSetup.exitCode, DOCTOR_EXIT_CODES.OK);
      assert.equal(afterSetup.status, 'configured_unverified');
      assert.equal(afterSetup.localNode, 'stopped');
      assert.equal(afterSetup.cloud, 'disabled');
      assert.equal(afterSetup.defaultRuntime, 'codex');
      assert.doesNotMatch(JSON.stringify(afterSetup), /Start the local Leaf Node runtime/);
      assert.match(afterSetup.checks[0]?.nextAction ?? '', /leaf node pair --url <gateway-url> --code <code>/);
      assert.match(afterSetup.checks[0]?.detail ?? '', /leaf node connect/);

      const errored = await runNodeDoctor({
        homeDir,
        dataDir,
        configDir: dataDir,
        localNodeState: 'error',
        platform: 'linux',
        env,
        runCommand: probe,
        fetchFn: unreachableFetch,
      });
      assert.equal(errored.exitCode, DOCTOR_EXIT_CODES.INTERNAL_ERROR);
      assert.equal(errored.status, 'error');
      assert.equal(errored.checks[0]?.reasonCode, 'LOCAL_NODE_UNAVAILABLE');
      assert.equal(errored.checks[0]?.nextAction, 'leaf up');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Provider descriptor alignment across @leaf/node scan, setup, doctor, and CLI help', () => {
  it('aligns scan order, auth command registry, Kimi fallback binary, and Antigravity IDE-only hints with provider-descriptors', () => {
    const tmp = makeTmpDir('leaf-p2-scan-');
    try {
      const homeDir = path.join(tmp, 'home');
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      writeExecutable(path.join(binDir, 'kimi-code'), '#!/bin/sh\nexit 0\n');
      const idePath = path.join(homeDir, '.local', 'bin', 'antigravity');
      writeExecutable(idePath, '#!/bin/sh\nexit 0\n');

      const scanned = scanCodingClis({
        homeDir,
        platform: 'linux',
        includeSystemDirs: false,
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        cliAuthProbe: () => ({ exitCode: 1, stdout: '', stderr: '' }),
      });

      assert.deepEqual(scanned.map((entry) => entry.id), [...scanOrder]);
      assert.deepEqual(
        Object.keys(OFFICIAL_CLI_AUTH_STATUS_COMMANDS),
        listCliDescriptors('scan').map((desc) => desc.id),
      );

      const kimi = scanned.find((entry) => entry.id === 'kimi');
      assert.equal(kimi?.found, true);
      assert.equal(kimi?.binaryPath, fs.realpathSync(path.join(binDir, 'kimi-code')));
      assert.equal(kimi?.authStatus, 'unknown');
      assert.equal(kimi?.hasCredentialFile, false);

      const agy = scanned.find((entry) => entry.id === 'agy');
      assert.equal(agy?.found, false);
      assert.equal(agy?.ideDetected, true);
      assert.equal(agy?.ideInstallPath, idePath);
      assert.equal(agy?.authStatus, 'unknown');
      assert.equal(agy?.hasCredentialFile, false);

      const claude = scanned.find((entry) => entry.id === 'claude');
      assert.equal(claude?.found, false);
      assert.equal(claude?.authStatus, 'unknown');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('drives local model scanning from provider-descriptors (env host, endpoints, empty lists, skip, and timeout)', async () => {
    const requestedUrls: string[] = [];
    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith('/api/tags')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ models: [{ name: 'qwen3:8b' }, { name: 'nomic-embed-text' }] }),
        };
      }
      if (url.endsWith('/v1/models')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const env: NodeJS.ProcessEnv = {
      OLLAMA_HOST: 'http://127.0.0.1:21434',
      LMSTUDIO_HOST: 'http://127.0.0.1:21234',
    };
    const results = await scanLocalModels({ env, platform: 'linux', fetchFn });
    assert.deepEqual(results.map((entry) => entry.provider), localModels.map((desc) => desc.id));
    assert.deepEqual(requestedUrls, [
      'http://127.0.0.1:21434/api/tags',
      'http://127.0.0.1:21234/v1/models',
    ]);
    assert.equal(results[0]?.reachable, true);
    assert.deepEqual(results[0]?.models, ['qwen3:8b']);
    assert.equal(results[1]?.reachable, true);
    assert.deepEqual(results[1]?.models, []);

    const skipped = await scanLocalModels({ env, platform: 'linux', skipLocalModels: true });
    assert.deepEqual(
      skipped.map((entry) => [entry.provider, entry.baseUrl, entry.reachable, entry.error]),
      [
        ['ollama', 'http://127.0.0.1:21434', false, 'skipped'],
        ['lmstudio', 'http://127.0.0.1:21234', false, 'skipped'],
      ],
    );

    const hangingFetch: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const timedOut = await scanLocalModels({
      platform: 'linux',
      localModelTimeoutMs: 25,
      fetchFn: hangingFetch,
    });
    assert.equal(timedOut.every((entry) => !entry.reachable && entry.error === 'timeout'), true);

    const fullScanHome = makeTmpDir('leaf-p2-fullscan-');
    try {
      const fullScan = await scanLocalNodeCapabilities({
        platform: 'linux',
        includeSystemDirs: false,
        skipCliAuthProbe: true,
        env: { HOME: fullScanHome, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        localModelBaseUrls: { ollama: 'http://127.0.0.1:31434', lmstudio: 'http://127.0.0.1:31234' },
        skipLocalModels: true,
      });
      assert.deepEqual(
        fullScan.localModels.map((entry) => [entry.provider, entry.baseUrl, entry.error]),
        [
          ['ollama', 'http://127.0.0.1:31434', 'skipped'],
          ['lmstudio', 'http://127.0.0.1:31234', 'skipped'],
        ],
      );
    } finally {
      fs.rmSync(fullScanHome, { recursive: true, force: true });
    }
  });

  it('aligns default driver registry, CLI help, setup/doctor hints, remoteRuntimeId, and LM Studio completions fallback with provider-descriptors', async () => {
    assert.deepEqual([...DEFAULT_RUNTIME_DRIVER_PRIORITY], [...driverOrder]);
    const registry = createDefaultRuntimeDriverRegistry();
    assert.deepEqual(registry.list().map((driver) => driver.id), [...driverOrder]);

    const expectedSelectable = defaultDrivers
      .filter((driver) => driver.kind !== 'desktop_app')
      .map((driver) => driver.id);
    let helpOut = '';
    const code = await runNodeCli(['--help'], { stdout: (chunk) => { helpOut += chunk; } });
    assert.equal(code, 0);
    assert.ok(helpOut.includes(`(e.g. ${expectedSelectable.join(', ')})`), helpOut);

    const tmp = makeTmpDir('leaf-p2-hints-');
    try {
      const env = { HOME: tmp, PATH: '', LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' };
      const plan = await createSetupPlan({
        homeDir: tmp,
        configDir: tmp,
        platform: 'linux',
        env,
        pathExists: () => false,
        fetchFn: unreachableFetch,
      });
      assert.match(plan.nextAction ?? '', /Claude Code, Codex CLI, Gemini CLI, Antigravity CLI, Ollama \(with a pulled model\), or LM Studio/);

      const doc = await runNodeDoctor({
        homeDir: tmp,
        dataDir: tmp,
        configDir: tmp,
        platform: 'linux',
        env,
        pathExists: () => false,
        fetchFn: unreachableFetch,
      });
      assert.equal(doc.exitCode, DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME);
      const selectionCheck = doc.checks.find((c) => c.id === 'runtime.selection');
      assert.match(selectionCheck?.nextAction ?? '', /claude, codex, gemini, agy, ollama, or lmstudio/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    assert.equal(remoteRuntimeId('gemini-cli'), 'gemini');
    assert.equal(remoteRuntimeId('oar-gemini'), 'gemini');
    assert.equal(remoteRuntimeId('lm-studio'), 'lmstudio');
    assert.equal(remoteRuntimeId('lm_studio'), 'lm_studio');
    assert.equal(remoteRuntimeId('http-api'), 'api');
    assert.equal(remoteRuntimeId('constructor'), 'constructor');
    assert.deepEqual(parseRemoteModel('lm-studio'), { driverId: 'lmstudio' });
    assert.deepEqual(parseRemoteModel('gemini-cli'), { driverId: 'gemini' });
    assert.deepEqual(parseRemoteModel('ollama'), { driverId: 'ollama' });
    assert.deepEqual(parseRemoteModel('cursor'), { model: 'cursor' });
    assert.deepEqual(parseRemoteModel('delegate:unknown-runtime:m1'), { driverId: 'unknown-runtime', model: 'm1' });

    const lmCalls: string[] = [];
    const lmFetch: FetchLike = async (input) => {
      const url = String(input);
      lmCalls.push(url);
      if (url.endsWith('/api/v1/chat')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url.endsWith('/v1/completions')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ text: 'READY_FALLBACK' }] }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };
    const lmDriver = registry.get('lmstudio')!;
    const events = await Array.fromAsync(
      lmDriver.execute(
        { runtimeId: 'lmstudio', model: 'qwen3-8b', prompt: 'ping', timeoutMs: 2000 },
        new AbortController().signal,
        { platform: 'linux', homeDir: '/tmp', env: {}, fetchFn: lmFetch },
      ),
    );
    assert.deepEqual(lmCalls, [
      'http://127.0.0.1:1234/api/v1/chat',
      'http://127.0.0.1:1234/v1/completions',
    ]);
    const completed = events.find((event) => event.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.equal(completed.text, 'READY_FALLBACK');
  });
});

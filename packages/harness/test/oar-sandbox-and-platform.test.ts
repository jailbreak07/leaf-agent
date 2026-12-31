import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { SEATBELT_ALLOWED_MACH_SERVICES, SeatbeltProfileError, scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  isWindowsExecutableFile,
  resolveExternalOarBin,
  probeExternalOarInstallation,
  type ExternalOarLoader,
} from '../src/oar/external-bridge.ts';
import {
  createLauncherControlDir,
  resolveStaticLauncherShimPath,
  resolveWindowsLauncherShim,
} from '../src/oar/envelope-launcher.ts';
import {
  LEAF_OAR_ENVELOPE_SPEC_ENV,
  OAR_AGY_ACP_CAPABILITIES,
  OAR_CLAUDE_CAPABILITIES,
  OAR_CODEX_CAPABILITIES,
  OAR_OPENCODE_ACP_CAPABILITIES,
  buildStandaloneBwrapCommand,
  buildStandaloneReadOnlySeatbeltProfile,
  openExternalOarSession,
  probeStandaloneBwrap,
  type EnvelopeLaunchSpec,
} from '../src/oar/index.ts';
import { OarAcpDriver, OarClaudeDriver } from '../src/oar/oar-drivers.ts';
import { resolveLaunchCommand } from '../src/spawner/local-spawner.ts';
import { createTempDirTracker, resolveOarDistSubpathUrl } from './_test-helpers.ts';

function hasMask(args: readonly string[], target: string, kind: 'dir' | 'file'): boolean {
  if (kind === 'dir') {
    for (let i = 0; i < args.length - 3; i += 1) {
      if (args[i] === '--perms' && args[i + 1] === '0000' && args[i + 2] === '--tmpfs' && args[i + 3] === target) return true;
    }
    return false;
  }
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === '--ro-bind' && args[i + 1] === '/dev/null' && args[i + 2] === target) return true;
  }
  return false;
}

function makeSpecCapturingOarLoader(
  specs: EnvelopeLaunchSpec[],
  onSessionEnv?: (env: Record<string, string | null>, opts: Record<string, unknown>) => void,
): ExternalOarLoader {
  return async () => ({
    defaultRuntimes: {
      get: (id) => ({
        id,
        async session(_inst, sessionOpts) {
          const env = sessionOpts.env as Record<string, string | null>;
          const specPath = env[LEAF_OAR_ENVELOPE_SPEC_ENV];
          assert.ok(typeof specPath === 'string' && specPath.length > 0);
          specs.push(JSON.parse(fs.readFileSync(specPath, 'utf8')) as EnvelopeLaunchSpec);
          onSessionEnv?.(env, sessionOpts);
          return {
            rawEvents: () => () => {},
            id: 'standalone',
            async prompt() { throw new Error('unexpected prompt'); },
            async queue() { throw new Error('unexpected queue'); },
            async abort() { throw new Error('unexpected abort'); },
            async dispose() {},
          };
        },
      }),
    },
  });
}

describe('OAR probe env forwarding & auto-update suppression', () => {
  it('passes merged env overlay + timeoutMs=10_000 and injects AGY_CLI_DISABLE_AUTO_UPDATE=true for antigravity', async () => {
    const receivedOpts: Array<{ env?: Record<string, string | null>; timeoutMs?: number }> = [];
    const loader: ExternalOarLoader = async () => ({
      defaultRuntimes: {
        get: (id: string) =>
          id === 'antigravity'
            ? {
                id: 'antigravity',
                async session() { throw new Error('unexpected session during probe'); },
                installation: async (opts?: { env?: Record<string, string | null>; timeoutMs?: number }) => {
                  receivedOpts.push(opts ?? {});
                  return { kind: 'available', command: '/custom/agy/bin/agy', version: '1.5.32' };
                },
              }
            : undefined,
      },
    });

    const driver = new OarAcpDriver({ engine: 'agy', externalOarLoader: loader, defaultEnv: { AGY_HOME: '/default/agy-home' } });
    const inst = await driver.probe({ PATH: '/custom/agy/bin:/usr/bin', HTTPS_PROXY: 'http://127.0.0.1:7890' });

    assert.equal(inst.available, true);
    assert.equal(inst.binPath, '/custom/agy/bin/agy');
    assert.equal(inst.version, '1.5.32');
    assert.equal(receivedOpts.length, 1);
    assert.equal(receivedOpts[0]?.timeoutMs, 10_000);
    assert.equal(receivedOpts[0]?.env?.PATH, '/custom/agy/bin:/usr/bin');
    assert.equal(receivedOpts[0]?.env?.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(receivedOpts[0]?.env?.AGY_HOME, '/default/agy-home');
    assert.equal(receivedOpts[0]?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  });

  it('preserves explicit AGY_CLI_DISABLE_AUTO_UPDATE override and does not inject it onto non-antigravity drivers', async () => {
    const captured: Record<string, { env?: Record<string, string | null>; timeoutMs?: number }> = {};
    const loader: ExternalOarLoader = async () => ({
      defaultRuntimes: {
        get: (id: string) => ({
          id,
          async session() { throw new Error('unexpected session during probe'); },
          installation: async (opts?: { env?: Record<string, string | null>; timeoutMs?: number }) => {
            captured[id] = opts ?? {};
            return { kind: 'available', command: `/bin/${id}`, version: '2.1.320' };
          },
        }),
      },
    });

    const agy = new OarAcpDriver({ engine: 'agy', externalOarLoader: loader });
    await agy.probe({ PATH: '/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' });
    assert.equal(captured.antigravity?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, 'false');

    const claude = new OarClaudeDriver({ externalOarLoader: loader });
    await claude.probe({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/tmp/claude-cfg' });
    assert.equal(captured.claude?.timeoutMs, 10_000);
    assert.equal(captured.claude?.env?.CLAUDE_CONFIG_DIR, '/tmp/claude-cfg');
    assert.equal(captured.claude?.env?.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
  });
});

describe('OAR standalone read_only OS sandbox hardening: Linux bwrap & macOS Seatbelt', () => {
  const tracker = createTempDirTracker();
  afterEach(() => tracker.cleanup());

  it('local read_only uses CLI permissions on Windows and when the Linux bwrap probe fails', async () => {
    const cwd = tracker.mkTmp('leaf-sandbox-local-');
    for (const platformOverride of ['win32', 'linux'] as const) {
      const defaultEnv = { LEAF_MODE: 'local', LEAF_BWRAP_BIN: path.join(cwd, 'missing-bwrap') };
      for (const [runtimeId, capabilities] of [
        ['codex', OAR_CODEX_CAPABILITIES], ['claude', OAR_CLAUDE_CAPABILITIES],
        ['antigravity', OAR_AGY_ACP_CAPABILITIES], ['opencode', OAR_OPENCODE_ACP_CAPABILITIES],
      ] as const) {
        const specs: EnvelopeLaunchSpec[] = [];
        const session = await openExternalOarSession({
          runtimeId, capabilities, driverId: 'oar-' + runtimeId, bin: process.execPath, platformOverride, defaultEnv,
          options: { cwd, sandboxMode: 'read_only', env: { OAR_CODEX_SANDBOX: 'danger-full-access' } },
          loader: makeSpecCapturingOarLoader(specs, (env, opts) => {
            if (runtimeId === 'codex') assert.equal(env.OAR_CODEX_SANDBOX, 'read-only');
            if (runtimeId === 'claude') {
              const args = opts.launchArgs as string[];
              assert.ok(args.includes('dontAsk') && args.includes('Bash(ctx post *)'));
              assert.equal(args.includes('PowerShell(ctx show *)'), platformOverride === 'win32');
              assert.ok(!args.includes('Bash') && !args.includes('Bash(git commit *)'));
              assert.deepEqual(opts.disallowedTools, ['Edit', 'Write', 'NotebookEdit']);
            }
          }),
        });
        await session.dispose();
        assert.equal(specs[0]?.bwrapReadOnly, undefined);
        assert.equal(specs[0]?.seatbeltReadOnly, undefined);
        if (runtimeId === 'antigravity' || runtimeId === 'opencode') {
          assert.deepEqual(specs[0]?.acpFilter, {
            disableHostTerminal: true, cancelPermissions: true,
            ...(runtimeId === 'antigravity' ? { stripAgyPermissionBypass: true } : {}),
          });
        }
      }
    }
  });

  it('agy reaches ACP without upstream auto-approval when the OS sandbox is unavailable', async () => {
    const cwd = tracker.mkTmp('leaf-sandbox-agy-');
    const { antigravityAcpArgs } = await import(resolveOarDistSubpathUrl('runtimes/antigravity/session.js'));
    const args = antigravityAcpArgs({});
    const session = await openExternalOarSession({
      runtimeId: 'antigravity', driverId: 'oar-agy', capabilities: OAR_AGY_ACP_CAPABILITIES, bin: process.execPath,
      baseArgs: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))'],
      options: { cwd, sandboxMode: 'read_only' }, platformOverride: 'win32', defaultEnv: { LEAF_MODE: 'local' },
      loader: makeSpecCapturingOarLoader([], (env) => {
        const child = spawnSync(process.execPath, [env.LEAF_OAR_LAUNCHER_PATH!, ...args], {
          env: { ...scrubLiveLeafEnv(process.env), LEAF_OAR_ENVELOPE_SPEC: env.LEAF_OAR_ENVELOPE_SPEC! }, encoding: 'utf8', timeout: 5000,
        });
        assert.equal(child.status, 0, child.stderr);
        assert.deepEqual(JSON.parse(child.stdout), args.filter((arg: string) => arg !== '--dangerously-skip-permissions'));
      }),
    });
    await session.dispose();
  });

  it('strict, server, denied reads, required sandbox and unverified wrappers still fail closed', async () => {
    const cwd = tracker.mkTmp('leaf-sandbox-strict-');
    const specs: EnvelopeLaunchSpec[] = [];
    for (const overrides of [
      { defaultEnv: { LEAF_MODE: 'server' } },
      { defaultEnv: { LEAF_MODE: 'desktop', LEAF_STRICT_SANDBOX: '1' } },
      { defaultEnv: { LEAF_SANDBOX_DENY_READ: 'private' } },
      { defaultEnv: { LEAF_SERVER_STRICT_ISOLATION: '1' }, runtimeId: 'codex', capabilities: OAR_CODEX_CAPABILITIES },
      { options: { cwd, sandboxMode: 'read_only' as const, requireNativeSandbox: true } },
      { options: { cwd, sandboxMode: 'read_only' as const,
        launchWrapper: () => ({ bin: process.execPath, prefixArgs: [], sandboxed: false }) } },
    ]) {
      await assert.rejects(openExternalOarSession({
        runtimeId: 'claude', driverId: 'oar-claude', capabilities: OAR_CLAUDE_CAPABILITIES, bin: process.execPath,
        options: { cwd, sandboxMode: 'read_only' }, platformOverride: 'win32', defaultEnv: { LEAF_MODE: 'local' },
        loader: makeSpecCapturingOarLoader(specs), ...overrides,
      }), { code: 'SANDBOX_UNAVAILABLE' });
    }
    assert.equal(specs.length, 0);
  });

  it('Claude grants scoped ctx, git and test commands and separates skill and deliverables access', async () => {
    const root = fs.realpathSync(tracker.mkTmp('leaf-sandbox-claude-'));
    const cwd = path.join(root, 'worktree');
    const skill = path.join(root, 'external skill');
    const output = path.join(root, 'deliverables', 'I201');
    const writable = path.join(root, 'reports');
    const existing = path.join(root, 'extra');
    for (const dir of [cwd, skill, output, writable, existing]) fs.mkdirSync(dir, { recursive: true });
    const { claudePermissionArgs } = await import(resolveOarDistSubpathUrl('runtimes/claude/launch-args.js'));
    for (const mode of ['workspace_write', 'read_only', 'plan', 'supervised', 'full_access'] as const) {
      const session = await openExternalOarSession({
        runtimeId: 'claude', driverId: 'oar-claude', capabilities: OAR_CLAUDE_CAPABILITIES, bin: process.execPath,
        platformOverride: 'win32', defaultEnv: { LEAF_MODE: 'desktop' },
        options: {
          cwd, sandboxMode: mode === 'plan' || mode === 'supervised' ? 'workspace_write' : mode,
          ...(mode === 'plan' ? { interactionMode: 'plan' } : {}),
          ...(mode === 'supervised' ? { permissionMode: 'supervised' } : {}),
          additionalDirectories: [existing], additionalReadOnlyDirs: [skill, skill, path.join(root, 'missing')],
          additionalWritableDirs: [writable, path.parse(cwd).root],
          env: { LEAF_DELIVERABLES_DIR: output }, disallowedTools: ['WebFetch'],
        },
        loader: makeSpecCapturingOarLoader([], (_, opts) => {
          const args = (opts.launchArgs ?? []) as string[];
          const denied = opts.disallowedTools as string[];
          assert.ok(denied.includes('WebFetch'));
          if (mode === 'full_access') {
            assert.deepEqual(claudePermissionArgs(args), ['--dangerously-skip-permissions']);
            assert.deepEqual(opts.additionalDirectories, [existing]);
            return;
          }
          assert.deepEqual(claudePermissionArgs(args), ['--permission-prompts', 'none']);
          if (mode === 'read_only' || mode === 'plan') {
            assert.deepEqual(opts.additionalDirectories, [existing]);
            assert.ok(args.some((rule) => rule.startsWith('Read(//') && rule.endsWith('/external skill/**)')));
            assert.ok(denied.includes('Edit') && denied.includes('Write') && denied.includes('NotebookEdit'));
            assert.equal(args.includes('Bash(ctx post *)'), mode === 'read_only');
            assert.equal(args.includes('plan'), mode === 'plan');
            return;
          }
          assert.deepEqual(opts.additionalDirectories, [existing, writable, output]);
          if (mode === 'supervised') {
            assert.deepEqual(args, ['--permission-mode', 'default']);
          } else {
            assert.ok(args.includes('acceptEdits') && args.includes('--allowedTools'));
            assert.ok(args.some((rule) => rule.startsWith('Read(//') && rule.endsWith('/external skill/**)')));
            for (const cmd of ['ctx', 'git add', 'git commit', 'npm test']) assert.ok(args.includes(`Bash(${cmd} *)`));
          }
        }),
      });
      await session.dispose();
    }
  });

  it('Linux buildStandaloneBwrapCommand masks host credentials, Leaf secrets/DBs, sibling homes, worktree secrets, and LEAF_SANDBOX_DENY_READ', () => {
    const tmp = tracker.mkTmp('leaf-sandbox-bwrap-');
    const fakeHome = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'worktree');
    const homesRoot = path.join(tmp, 'delegate-homes');
    const ownSeededHome = path.join(homesRoot, 'worker-self');
    const siblingHome = path.join(homesRoot, 'worker-sibling');
    const hostCfgDir = path.join(tmp, 'host-cfg');
    const hostEnvFile = path.join(hostCfgDir, 'leaf.env');
    const providerKeysFile = path.join(tmp, 'provider-keys.json');
    const ungrantedDb = path.join(tmp, 'host-data', 'state.db');
    const grantedDb = path.join(tmp, 'granted', 'state.db');
    const explicitDenied = path.join(tmp, 'custom-denied.txt');

    for (const dir of [
      '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config', '.claude', '.codex', '.gemini',
    ].map((d) => path.join(fakeHome, d)).concat([
      path.join(cwd, 'secrets'), ownSeededHome, siblingHome, hostCfgDir, path.dirname(ungrantedDb), path.dirname(grantedDb),
    ])) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_rsa'), 'SSH_KEY');
    fs.writeFileSync(path.join(fakeHome, '.codex', 'auth.json'), '{"token":"CODEX"}');
    fs.writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"token":"CLAUDE"}');
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'oauth_creds.json'), '{"token":"GEMINI"}');
    fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[user]\nname = host\n');
    fs.writeFileSync(path.join(cwd, '.env'), 'API_SECRET=123\n');
    fs.writeFileSync(path.join(cwd, 'secrets', 'prod.key'), 'PRIVATE_KEY');
    fs.writeFileSync(path.join(ownSeededHome, 'own.txt'), 'OWN_HOME_OK');
    fs.writeFileSync(path.join(siblingHome, 'sibling.txt'), 'SIBLING_SECRET');
    fs.writeFileSync(hostEnvFile, 'MASTER_KEY=secret\n');
    fs.writeFileSync(providerKeysFile, '{"openai":"sk-host"}');
    fs.writeFileSync(ungrantedDb, 'HOST_DB');
    fs.writeFileSync(grantedDb, 'GRANTED_DB');
    fs.writeFileSync(explicitDenied, 'DENIED_BY_ENV');

    const cmd = buildStandaloneBwrapCommand(
      {
        targetBin: process.execPath,
        prefixArgs: [],
        bwrapReadOnly: {
          bwrapBin: '/usr/bin/bwrap',
          cwd,
          writablePaths: [ownSeededHome, fakeHome],
          readOnlyPaths: [],
          hostHomeDir: fakeHome,
          denyReadPaths: [explicitDenied],
          hostDenyReadMasks: [hostEnvFile, providerKeysFile, ungrantedDb, siblingHome],
        },
      },
      [],
      [],
      { LEAF_STATE_DB: grantedDb, LEAF_DELEGATE_HOMES_DIR: homesRoot },
    );

    const real = (p: string) => fs.realpathSync(p);
    for (const credDir of ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config', '.claude', '.codex', '.gemini']) {
      assert.equal(hasMask(cmd.args, real(path.join(fakeHome, credDir)), 'dir'), true, `expected --perms 0000 --tmpfs mask for ~/${credDir}`);
    }
    assert.equal(hasMask(cmd.args, real(path.join(cwd, '.env')), 'file'), true, 'expected /dev/null mask for cwd/.env');
    assert.equal(hasMask(cmd.args, real(path.join(cwd, 'secrets')), 'dir'), true, 'expected tmpfs mask for cwd/secrets');
    assert.equal(hasMask(cmd.args, real(hostEnvFile), 'file'), true, 'expected mask for host LEAF_ENV_FILE');
    assert.equal(hasMask(cmd.args, real(providerKeysFile), 'file'), true, 'expected mask for LEAF_PROVIDER_KEYS_FILE');
    assert.equal(hasMask(cmd.args, real(ungrantedDb), 'file'), true, 'expected mask for ungranted host state.db');
    assert.equal(hasMask(cmd.args, real(explicitDenied), 'file'), true, 'expected mask for explicit denyRead');
    assert.equal(hasMask(cmd.args, real(siblingHome), 'dir'), true, 'expected mask for sibling delegate home');
    assert.equal(hasMask(cmd.args, real(ownSeededHome), 'dir'), false, 'own seededHome must NOT be masked');
    assert.equal(hasMask(cmd.args, real(grantedDb), 'file'), false, 'granted LEAF_STATE_DB must NOT be masked');
    assert.equal(cmd.args.findIndex((a, i) => a === '--bind' && cmd.args[i + 1] === real(fakeHome)), -1, 'hostHomeDir must never be --bind writable');
  });

  it('live Linux bwrap standalone read_only blocks cwd writes AND blocks reading cwd/.env, host ~/.ssh, ~/.codex, and denyRead secrets', (t) => {
    const probe = probeStandaloneBwrap();
    if (!probe.available) {
      t.skip(`[CAPABILITY_SKIP] Linux bwrap unavailable: ${probe.reason}`);
      return;
    }
    const tmp = fs.realpathSync.native(tracker.mkTmp('leaf-sandbox-live-'));
    const fakeHome = path.join(tmp, 'home');
    const cwd = path.join(tmp, 'wt');
    const ownSeededHome = path.join(tmp, 'seeded-own');
    const secretEnvFile = path.join(tmp, 'leaf.env');
    fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(ownSeededHome, { recursive: true });
    fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_rsa'), 'SUPER_SECRET_SSH');
    fs.writeFileSync(path.join(fakeHome, '.codex', 'auth.json'), '{"secret":"SUPER_SECRET_CODEX"}');
    fs.writeFileSync(path.join(cwd, '.env'), 'WORKTREE_SECRET=xyz');
    fs.writeFileSync(path.join(cwd, 'readme.txt'), 'PUBLIC_README');
    fs.writeFileSync(path.join(ownSeededHome, 'own.txt'), 'OWN_OK');
    fs.writeFileSync(secretEnvFile, 'HOST_LEAF_ENV_SECRET=abc');

    const probeScript = [
      'const fs = require("node:fs");',
      'const targets = JSON.parse(process.argv[1]);',
      'const out = {};',
      'for (const [k, p] of Object.entries(targets.reads)) {',
      '  try { out[k] = { ok: true, data: fs.readFileSync(p, "utf8") }; }',
      '  catch (e) { out[k] = { ok: false, code: e.code || "ERR" }; }',
      '}',
      'try { fs.writeFileSync(targets.writeCwd, "x"); out.writeCwd = "WROTE"; }',
      'catch (e) { out.writeCwd = e.code || "ERR"; }',
      'process.stdout.write(JSON.stringify(out));',
    ].join(' ');

    const payload = JSON.stringify({
      reads: {
        readme: path.join(cwd, 'readme.txt'),
        dotEnv: path.join(cwd, '.env'),
        sshKey: path.join(fakeHome, '.ssh', 'id_rsa'),
        codexAuth: path.join(fakeHome, '.codex', 'auth.json'),
        leafEnv: secretEnvFile,
        ownHome: path.join(ownSeededHome, 'own.txt'),
      },
      writeCwd: path.join(cwd, 'pwned.txt'),
    });

    const built = buildStandaloneBwrapCommand(
      {
        targetBin: process.execPath,
        prefixArgs: ['-e', probeScript],
        bwrapReadOnly: {
          bwrapBin: probe.bwrapBin,
          cwd,
          writablePaths: [ownSeededHome],
          readOnlyPaths: [fakeHome],
          hostHomeDir: fakeHome,
          hostDenyReadMasks: [secretEnvFile],
        },
      },
      [payload],
      [],
      {},
    );

    const res = JSON.parse(execFileSync(built.bin, built.args, { encoding: 'utf8', timeout: 10_000 })) as Record<
      string,
      { ok?: boolean; data?: string; code?: string } | string
    >;
    assert.equal(res.writeCwd, 'EROFS', 'read_only cwd writes must fail with EROFS');
    assert.deepEqual(res.readme, { ok: true, data: 'PUBLIC_README' });
    assert.deepEqual(res.ownHome, { ok: true, data: 'OWN_OK' });
    assert.equal((res.dotEnv as { data?: string }).data?.includes('WORKTREE_SECRET') ?? false, false, 'cwd/.env must be masked');
    assert.equal((res.sshKey as { ok: boolean }).ok, false, '~/.ssh/id_rsa must be unreadable');
    assert.equal((res.codexAuth as { ok: boolean }).ok, false, '~/.codex/auth.json must be unreadable');
    assert.equal((res.leafEnv as { data?: string }).data?.includes('HOST_LEAF_ENV_SECRET') ?? false, false, 'LEAF_ENV_FILE must be masked');
  });

  it('macOS buildStandaloneReadOnlySeatbeltProfile enforces (deny default), minimal Mach services, fail-closed network, and full denyRead/denyWrite', () => {
    const tmp = tracker.mkTmp('leaf-sandbox-sbpl-');
    const cwd = path.join(tmp, 'wt');
    const isolatedTmp = path.join(tmp, 'worker-tmp');
    const ctrlDir = path.join(tmp, 'leaf-oar-ctrl-test');
    const hostEnvFile = path.join(tmp, 'secrets-cfg', 'leaf.env');
    const providerKeys = path.join(tmp, 'provider-keys.json');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(isolatedTmp, { recursive: true });
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.mkdirSync(path.dirname(hostEnvFile), { recursive: true });
    fs.writeFileSync(hostEnvFile, 'SECRET=1');
    fs.writeFileSync(providerKeys, '{}');

    const fakeHome = '/Users/alice';
    const sbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp, fakeHome], {
      cwd,
      homeDir: fakeHome,
      controlDir: ctrlDir,
      hostEnv: { LEAF_ENV_FILE: hostEnvFile, LEAF_PROVIDER_KEYS_FILE: providerKeys, LEAF_SANDBOX_DENY_READ: '/var/secrets/custom.pem' },
    });

    assert.ok(sbpl.includes('(version 1)'));
    assert.ok(sbpl.includes('(deny default)'), 'standalone Seatbelt MUST start with (deny default)');
    assert.equal(sbpl.includes('(allow default)'), false, 'standalone Seatbelt MUST NEVER use (allow default)');

    for (const svc of SEATBELT_ALLOWED_MACH_SERVICES) {
      assert.ok(sbpl.includes(`(global-name "${svc}")`), `expected allowed Mach service ${svc}`);
    }
    for (const forbidden of ['SecurityServer', 'securityd', 'launchservicesd', 'pasteboard']) {
      assert.equal(sbpl.includes(forbidden), false);
    }

    assert.ok(sbpl.includes('(deny network*)'));
    assert.ok(sbpl.includes('(deny network-outbound)'));
    assert.equal(sbpl.includes('(allow network-outbound'), false, 'default standalone Seatbelt must deny outbound network');

    const allowReadBlock = sbpl.slice(sbpl.indexOf('(allow file-read*'), sbpl.indexOf('(deny file-write*)'));
    const allowWriteBlock = sbpl.slice(sbpl.indexOf('(deny file-write*)'), sbpl.indexOf(';; Network egress policy'));
    assert.equal(allowReadBlock.includes(`(subpath "${fakeHome}")`), false, 'host homeDir must not be broadly readable');
    assert.equal(allowWriteBlock.includes(`(subpath "${fakeHome}")`), false, 'host homeDir must never be writable');
    assert.ok(allowWriteBlock.includes('(allow file-write* (literal "/dev/null"))'));
    assert.ok(allowWriteBlock.includes(`(subpath "${fs.realpathSync(isolatedTmp)}")`));

    const hardDenyRead = sbpl.slice(sbpl.lastIndexOf('(deny file-read*'), sbpl.lastIndexOf('(deny file-write*'));
    for (const expected of [
      '/Users/alice/Library/Keychains', '/Users/alice/Library/Safari', '/Users/alice/Library/Messages',
      '/Users/alice/.ssh', '/Users/alice/.aws', '/Users/alice/.gnupg',
      '/Users/alice/.claude', '/Users/alice/.codex', '/Users/alice/.gemini',
      '/var/lib/leaf/state.db', '/var/secrets/custom.pem',
    ]) {
      const darwinExpected = expected.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1');
      assert.ok(hardDenyRead.includes(`(subpath "${darwinExpected}")`), `expected hard deny file-read* for ${darwinExpected}`);
    }

    const proxySbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd, homeDir: fakeHome, allowNetwork: true, allowedHosts: ['localhost:18080'], egressProxyPort: 18080,
    });
    assert.ok(proxySbpl.includes('(remote tcp "localhost:18080")'));
    assert.equal(proxySbpl.includes('(allow network-outbound)\n'), false);

    const failClosedNetSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd, homeDir: fakeHome, allowNetwork: true, allowedHosts: ['api.anthropic.com'],
    });
    assert.equal(failClosedNetSbpl.includes('(allow network-outbound'), false);

    assert.throws(
      () => buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], { cwd, homeDir: fakeHome, denyReadPaths: ['/tmp/ok") (allow default) ("'] }),
      (err: unknown) => err instanceof SeatbeltProfileError && err.code === 'SCHEME_INJECTION',
    );
  });

  it('openExternalOarSession propagates host-only LEAF_ENV_FILE, LEAF_PROVIDER_KEYS_FILE, and LEAF_SANDBOX_DENY_READ into standalone read_only spec BEFORE env stripping', async (t) => {
    const probe = probeStandaloneBwrap();
    if (!probe.available) {
      t.skip(`[CAPABILITY_SKIP] Linux bwrap unavailable: ${probe.reason}`);
      return;
    }
    const tmp = tracker.mkTmp('leaf-sandbox-bridge-');
    const cwd = path.join(tmp, 'wt');
    const envFile = path.join(tmp, 'cfg', 'leaf.env');
    const keysFile = path.join(tmp, 'keys.json');
    const customDenied = path.join(tmp, 'denied.txt');
    const specs: EnvelopeLaunchSpec[] = [];
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, 'SECRET=1');
    fs.writeFileSync(keysFile, '{}');
    fs.writeFileSync(customDenied, 'DENIED');

    const session = await openExternalOarSession({
      runtimeId: 'claude',
      driverId: 'oar-claude',
      capabilities: OAR_CLAUDE_CAPABILITIES,
      bin: process.execPath,
      defaultEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        LEAF_ENV_FILE: envFile,
        LEAF_PROVIDER_KEYS_FILE: keysFile,
        LEAF_SANDBOX_DENY_READ: customDenied,
      },
      options: { cwd, sandboxMode: 'read_only' },
      loader: makeSpecCapturingOarLoader(specs, (env) => {
        assert.equal(env.LEAF_PROVIDER_KEYS_FILE ?? null, null);
      }),
    });
    await session.dispose();

    const capturedSpec = specs.at(-1);
    assert.ok(capturedSpec?.bwrapReadOnly, 'expected standalone bwrapReadOnly spec on Linux');
    assert.ok(capturedSpec.bwrapReadOnly.denyReadPaths?.includes(customDenied));
    const masks = capturedSpec.bwrapReadOnly.hostDenyReadMasks ?? [];
    assert.ok(masks.includes(path.resolve(envFile)));
    assert.ok(masks.includes(path.resolve(keysFile)));
  });

  it('standalone Seatbelt & openExternalOarSession forward additionalReadOnlyDirs (uploads/attachments/skills) read-only without relaxing writes', async (t) => {
    const tmp = tracker.mkTmp('leaf-r52-robinds-');
    const cwd = path.join(tmp, 'wt');
    const fakeHome = path.join(tmp, 'home');
    const skillDir = path.join(tmp, 'custom-skills', 'deploy');
    const uploadsFilesDir = path.join(tmp, 'data', 'uploads', 'files');
    const uploadsImagesDir = path.join(tmp, 'data', 'uploads', 'images');
    const attachmentsDir = path.join(tmp, 'data', 'attachments');
    const deniedSkillDir = path.join(tmp, 'custom-skills', 'secret-skill');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# deploy\n');
    fs.mkdirSync(deniedSkillDir, { recursive: true });
    fs.writeFileSync(path.join(deniedSkillDir, 'SKILL.md'), '# secret\n');

    const profile = buildStandaloneReadOnlySeatbeltProfile([], {
      cwd,
      homeDir: fakeHome,
      readOnlyPaths: [skillDir, uploadsFilesDir, uploadsImagesDir, attachmentsDir, deniedSkillDir, fakeHome, '/etc'],
      denyReadPaths: [deniedSkillDir],
      env: {},
      hostEnv: {},
    });

    const allowReadSection = profile.slice(profile.indexOf('(allow file-read*'), profile.indexOf('(deny file-write*)'));
    const allowWriteSection = profile.slice(profile.indexOf('(deny file-write*)'), profile.indexOf('(deny network*)'));
    const denyWriteSection = profile.slice(profile.lastIndexOf('(deny file-write*'));

    const norm = (p: string) => (p.startsWith('/tmp/') || p.startsWith('/var/') ? `/private${p}` : p);
    const realSkillDir = norm(fs.realpathSync(skillDir));
    const realDeniedSkillDir = norm(fs.realpathSync(deniedSkillDir));
    const realFakeHome = norm(fs.realpathSync(fakeHome));
    for (const expectedRo of [realSkillDir, norm(uploadsFilesDir), norm(uploadsImagesDir), norm(attachmentsDir)]) {
      assert.ok(allowReadSection.includes(`(subpath "${expectedRo}")`), `expected ${expectedRo} in Seatbelt (allow file-read*)`);
      assert.ok(!allowWriteSection.includes(expectedRo), `must NOT grant file-write* to read-only root ${expectedRo}`);
      assert.ok(denyWriteSection.includes(`(subpath "${expectedRo}")`), `expected ${expectedRo} in Seatbelt (deny file-write*)`);
    }
    assert.ok(!allowReadSection.includes(realDeniedSkillDir), 'explicitly denied skill dir must NOT be allowed');
    assert.ok(!allowReadSection.includes(`(subpath "${realFakeHome}")`), 'host homeDir must NOT be allowed');
    assert.ok(!allowReadSection.includes('(subpath "/etc")'), 'system protected root /etc must NOT be allowed');

    const probe = probeStandaloneBwrap();
    if (!probe.available) {
      t.skip(`[CAPABILITY_SKIP] Linux bwrap unavailable for openExternalOarSession forwarding check: ${probe.reason}`);
      return;
    }
    const specs: EnvelopeLaunchSpec[] = [];
    const session = await openExternalOarSession({
      runtimeId: 'claude',
      driverId: 'oar-claude',
      capabilities: OAR_CLAUDE_CAPABILITIES,
      bin: process.execPath,
      defaultEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      options: { cwd, sandboxMode: 'read_only', additionalReadOnlyDirs: [skillDir, uploadsFilesDir, attachmentsDir] },
      loader: makeSpecCapturingOarLoader(specs),
    });
    await session.dispose();

    const capturedSpec = specs.at(-1);
    assert.ok(capturedSpec?.bwrapReadOnly, 'expected standalone bwrapReadOnly spec on Linux');
    assert.ok(capturedSpec.bwrapReadOnly.readOnlyPaths.includes(skillDir));
    assert.ok(capturedSpec.bwrapReadOnly.readOnlyPaths.includes(uploadsFilesDir));
    assert.ok(capturedSpec.bwrapReadOnly.readOnlyPaths.includes(attachmentsDir));
  });

  it('buildStandaloneReadOnlySeatbeltProfile allows Leaf Agent.app, AppTranslocation, nvm/fnm/volta/mise/App bundles, and targetBin strictly read-only', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink test requires POSIX');
      return;
    }
    const tmp = tracker.mkTmp('leaf-harness-sb-');
    const cwd = path.join(tmp, 'wt');
    const isolatedTmp = path.join(tmp, 'worker-tmp');
    const pkgRoot = path.join(tmp, 'nvm-v22', 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    const pkgBin = path.join(pkgRoot, 'bin');
    const linkDir = path.join(tmp, 'nvm-v22', 'bin');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(isolatedTmp, { recursive: true });
    fs.mkdirSync(pkgBin, { recursive: true });
    fs.mkdirSync(linkDir, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'package.json'), '{"name":"@anthropic-ai/claude-code"}');
    const realCli = path.join(pkgBin, 'cli.js');
    fs.writeFileSync(realCli, 'console.log("claude");\n', { mode: 0o755 });
    const targetBin = path.join(linkDir, 'claude');
    fs.symlinkSync(realCli, targetBin);

    const appTranslocationNode =
      '/private/var/folders/12/34567890abcdef/T/AppTranslocation/12345678-1234-1234-1234-1234567890AB/d/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node';

    const sbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: '/Users/alice',
      targetBin,
      env: { LEAF_NODE_BIN: appTranslocationNode, PATH: '/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin:/usr/bin' },
      processExecPath: appTranslocationNode,
    });

    const allowReadBlock = sbpl.slice(sbpl.indexOf('(allow file-read*'), sbpl.indexOf('(deny file-write*)'));
    const allowWriteBlock = sbpl.slice(sbpl.indexOf('(deny file-write*)'), sbpl.indexOf(';; Network egress policy'));
    const hardDenyRead = sbpl.slice(sbpl.lastIndexOf('(deny file-read*'), sbpl.lastIndexOf('(deny file-write*'));
    const hardDenyWrite = sbpl.slice(sbpl.lastIndexOf('(deny file-write*'));

    const expectedReadOnly = [
      '/private/var/folders/12/34567890abcdef/T/AppTranslocation/12345678-1234-1234-1234-1234567890AB/d/Leaf Agent.app/Contents/Resources',
      '/Applications/Leaf Agent.app/Contents/Resources',
      '/Applications/Antigravity.app',
      '/Applications/Claude.app',
      '/Applications/Codex.app',
      '/Applications/ChatGPT.app',
      '/opt/local',
      '/nix',
      '/Users/alice/.nvm',
      '/Users/alice/.fnm',
      '/Users/alice/.volta',
      '/Users/alice/.local/share/mise',
      '/Users/alice/.local/share/fnm',
      '/Users/alice/.local/share/pnpm',
      '/Users/alice/.local/bin',
      '/Users/alice/.local/share/devin/cli',
      '/Users/alice/.gemini/bin',
      '/Users/alice/.gemini/antigravity-cli/bin',
      '/Users/alice/Library/Application Support/fnm',
      '/Users/alice/Library/pnpm',
      '/Users/alice/Library/Application Support/Claude/claude-code',
      '/Users/alice/.claude/local',
      '/Users/alice/.config/yarn',
      '/Users/alice/.config/nvm',
      '/Users/alice/.asdf',
      '/Users/alice/.bun',
      '/Users/alice/.npm-global',
      '/Users/alice/.kimi-code/bin',
      '/Users/alice/.pi/agent/install',
      fs.realpathSync(linkDir).replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1'),
      fs.realpathSync(pkgRoot).replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1'),
    ];
    for (const p of expectedReadOnly) {
      assert.ok(allowReadBlock.includes(`(subpath "${p}")`), `expected read subpath ${p}`);
      assert.equal(allowWriteBlock.includes(p), false, `SECURITY: must NEVER grant file-write* to ${p}`);
    }
    assert.equal(
      allowReadBlock.includes('(subpath "/Users/alice/.kimi-code")'),
      false,
      'SECURITY: default Seatbelt must not broadly allow reading ~/.kimi-code',
    );

    assert.ok(
      hardDenyRead.includes(
        '(require-all (subpath "/Users/alice/.local")',
      ),
    );
    assert.ok(hardDenyRead.includes('(require-not (subpath "/Users/alice/.local/share/devin/cli"))'));
    assert.ok(hardDenyRead.includes('(require-all (subpath "/Users/alice/.gemini")'));
    assert.ok(hardDenyRead.includes('(require-not (subpath "/Users/alice/.gemini/antigravity-cli/bin"))'));
    assert.ok(
      hardDenyRead.includes(
        '(require-all (subpath "/Users/alice/.claude") (require-not (subpath "/Users/alice/.claude/local")))',
      ),
    );
    assert.ok(
      hardDenyRead.includes(
        '(require-all (subpath "/Users/alice/.config") (require-not (subpath "/Users/alice/.config/nvm")) (require-not (subpath "/Users/alice/.config/yarn")))',
      ),
    );
    assert.ok(hardDenyRead.includes('(require-all (subpath "/Users/alice/.pi") (require-not (subpath "/Users/alice/.pi/agent/install")))'));
    assert.ok(hardDenyRead.includes('(require-all (subpath "/Users/alice/.kimi-code") (require-not (subpath "/Users/alice/.kimi-code/bin")))'));
    assert.ok(hardDenyRead.includes('(subpath "/Users/alice/.kimi-code/config.toml")'));
    assert.ok(hardDenyRead.includes('(subpath "/Users/alice/.kimi-code/oauth")'));
    assert.ok(hardDenyRead.includes('(subpath "/Users/alice/.kimi-code/sessions")'));
    assert.ok(hardDenyRead.includes('(subpath "/Users/alice/.ssh")'));
    assert.ok(hardDenyWrite.includes('(subpath "/Users/alice/.local")'));
    assert.ok(hardDenyWrite.includes('(subpath "/Users/alice/.claude")'));
    assert.ok(hardDenyWrite.includes('(subpath "/Users/alice/.config")'));
    assert.ok(hardDenyWrite.includes('(subpath "/Users/alice/.pi")'));
    assert.ok(hardDenyWrite.includes('(subpath "/Users/alice/.kimi-code")'));
    assert.equal(hardDenyWrite.includes('require-not'), false);
  });

  it('local desktop Seatbelt read_only enables LLM egress, DNS/TLS/Keychain Mach services, and scoped read-only CLI auth without relaxing writes or cross-CLI/host secrets', () => {
    const tmp = tracker.mkTmp('leaf-seatbelt-desktop-');
    const cwd = path.join(tmp, 'wt');
    const isolatedTmp = path.join(tmp, 'worker-tmp');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(isolatedTmp, { recursive: true });

    const fakeHome = '/Users/alice';
    const claudeLocalSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: true,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'claude',
    });

    assert.ok(claudeLocalSbpl.includes('(allow network-outbound)\n'), 'local mode must allow outbound LLM network');
    for (const svc of [
      'com.apple.dnssd.service',
      'com.apple.SystemConfiguration.configd',
      'com.apple.trustd.agent',
      'com.apple.SecurityServer',
      'com.apple.securityd',
    ]) {
      assert.ok(claudeLocalSbpl.includes(`(global-name "${svc}")`), `expected Mach service ${svc}`);
    }

    const trailingAllowIdx = claudeLocalSbpl.indexOf(';; Local desktop single-user CLI auth read-only allowlist');
    assert.ok(trailingAllowIdx > claudeLocalSbpl.lastIndexOf('(deny file-read*'), 'local CLI auth allowlist must follow (deny file-read*) for last-match-wins');
    const hardDenyWriteIdx = claudeLocalSbpl.lastIndexOf('(deny file-write*');
    const trailingAllowBlock = claudeLocalSbpl.slice(trailingAllowIdx, hardDenyWriteIdx);
    const hardDenyWriteBlock = claudeLocalSbpl.slice(hardDenyWriteIdx);

    assert.ok(trailingAllowBlock.includes('(subpath "/Users/alice/Library/Keychains")'));
    assert.ok(trailingAllowBlock.includes('(subpath "/Users/alice/.claude")'));
    assert.ok(trailingAllowBlock.includes('(literal "/Users/alice/.claude.json")'));
    assert.equal(trailingAllowBlock.includes('/Users/alice/.codex'), false, 'claude must not read codex creds');
    assert.equal(trailingAllowBlock.includes('/Users/alice/.gemini'), false, 'claude must not read gemini creds');
    assert.equal(trailingAllowBlock.includes('/Users/alice/.ssh'), false, 'must never allow ~/.ssh');
    assert.equal(trailingAllowBlock.includes('/Users/alice/.aws'), false, 'must never allow ~/.aws');

    const normCwd = fs.realpathSync(cwd).replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1');
    assert.ok(hardDenyWriteBlock.includes(`(subpath "${normCwd}")`), 'cwd must remain strictly write-denied');
    assert.ok(hardDenyWriteBlock.includes('(subpath "/Users/alice/Library/Keychains")'), 'Keychains must remain strictly write-denied');
    assert.ok(hardDenyWriteBlock.includes('(subpath "/Users/alice/.claude")'), '~/.claude must remain strictly write-denied');

    const codexLocalSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: true,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'codex',
    });
    const codexTrailing = codexLocalSbpl.slice(
      codexLocalSbpl.indexOf(';; Local desktop single-user CLI auth read-only allowlist'),
      codexLocalSbpl.lastIndexOf('(deny file-write*'),
    );
    assert.ok(codexTrailing.includes('(subpath "/Users/alice/.codex")'));
    assert.ok(codexTrailing.includes('(subpath "/Users/alice/Library/Keychains")'));
    assert.equal(codexTrailing.includes('/Users/alice/.claude'), false, 'codex must not read claude creds');

    // Explicit user denyReadPaths MUST still win over allowLocalCliAuth
    const explicitDeniedSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: true,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'claude',
      denyReadPaths: ['~/Library/Keychains', '~/.claude', '~/.claude.json'],
    });
    assert.equal(explicitDeniedSbpl.includes('com.apple.SecurityServer'), false);
    assert.equal(explicitDeniedSbpl.includes('com.apple.securityd'), false);
    assert.equal(explicitDeniedSbpl.includes(';; Local desktop single-user CLI auth read-only allowlist'), false);

    // Loopback proxy mode includes DNS/TLS Mach services + mDNSResponder unix socket without unrestricted outbound
    const proxySbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: true,
      allowedHosts: ['localhost:7890'],
      egressProxyPort: 7890,
    });
    assert.ok(proxySbpl.includes('(global-name "com.apple.dnssd.service")'));
    assert.ok(proxySbpl.includes('(global-name "com.apple.trustd.agent")'));
    assert.ok(proxySbpl.includes('(remote tcp "localhost:7890")'));
    assert.ok(proxySbpl.includes('(remote unix-socket (path-literal "/private/var/run/mDNSResponder"))'));
    assert.equal(proxySbpl.includes('(allow network-outbound)\n'), false);
  });

  it('local desktop Seatbelt read_only aligns kimi, devin, opencode, and pi auth/startup rules without exposing workspace or credential writes', () => {
    const tmp = tracker.mkTmp('leaf-seatbelt-7cli-');
    const cwd = path.join(tmp, 'wt');
    const isolatedTmp = path.join(tmp, 'worker-tmp');
    const realHome = path.join(tmp, 'host-home');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(isolatedTmp, { recursive: true });
    fs.mkdirSync(path.join(realHome, '.pi', 'agent'), { recursive: true });

    const fakeHome = '/Users/alice';
    const normCwd = fs.realpathSync(cwd).replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1');
    const runtimeWriteMarker = ';; Local desktop CLI minimal runtime state write/lock allowlist';

    // 1. Kimi: authorized read-only access to ~/.kimi-code & ~/.kimi only for localCliRuntimeId='kimi'
    const kimiSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: false,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'kimi',
      env: { KIMI_CODE_HOME: '/Users/alice/.custom-kimi' },
    });
    const kimiAuthBlock = kimiSbpl.slice(
      kimiSbpl.indexOf(';; Local desktop single-user CLI auth read-only allowlist'),
      kimiSbpl.lastIndexOf('(deny file-write*'),
    );
    const kimiDenyWriteBlock = kimiSbpl.slice(kimiSbpl.lastIndexOf('(deny file-write*'));
    assert.ok(kimiAuthBlock.includes('(subpath "/Users/alice/.kimi-code")'));
    assert.ok(kimiAuthBlock.includes('(subpath "/Users/alice/.kimi")'));
    assert.ok(kimiAuthBlock.includes('(subpath "/Users/alice/.custom-kimi")'));
    assert.equal(kimiAuthBlock.includes('/Users/alice/.local/share/devin'), false);
    assert.ok(kimiDenyWriteBlock.includes('(subpath "/Users/alice/.kimi-code")'));
    assert.equal(kimiSbpl.includes(runtimeWriteMarker), false);

    // 2. Devin: Keychains + ~/.local/share/devin (credentials.toml) + ~/.config/devin (config.json) + scoped XDG subdirs
    const devinSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: false,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'devin',
      env: {
        XDG_DATA_HOME: '/Users/alice/.xdg-data',
        XDG_CONFIG_HOME: '/Users/alice/.xdg-cfg',
      },
    });
    assert.ok(devinSbpl.includes('(global-name "com.apple.SecurityServer")'));
    assert.ok(devinSbpl.includes('(global-name "com.apple.securityd")'));
    const devinAuthIdx = devinSbpl.indexOf(';; Local desktop single-user CLI auth read-only allowlist');
    assert.ok(devinAuthIdx > devinSbpl.lastIndexOf('(deny file-read*'));
    const devinAuthBlock = devinSbpl.slice(devinAuthIdx, devinSbpl.lastIndexOf('(deny file-write*'));
    const devinDenyWriteBlock = devinSbpl.slice(devinSbpl.lastIndexOf('(deny file-write*'));
    for (const expectedSub of [
      '/Users/alice/Library/Keychains',
      '/Users/alice/.local/share/devin',
      '/Users/alice/.config/devin',
      '/Users/alice/.devin',
      '/Users/alice/Library/Application Support/devin',
      '/Users/alice/.xdg-data/devin',
      '/Users/alice/.xdg-cfg/devin',
    ]) {
      assert.ok(devinAuthBlock.includes(`(subpath "${expectedSub}")`), `devin auth allowlist missing ${expectedSub}`);
    }
    assert.equal(devinAuthBlock.includes('(subpath "/Users/alice/.xdg-data")'), false, 'must not expose full XDG_DATA_HOME');
    assert.equal(devinAuthBlock.includes('(subpath "/Users/alice/.xdg-cfg")'), false, 'must not expose full XDG_CONFIG_HOME');
    assert.equal(devinAuthBlock.includes('/Users/alice/.kimi-code'), false, 'devin must not read kimi creds');
    assert.ok(devinDenyWriteBlock.includes('(subpath "/Users/alice/.local")'));
    assert.ok(devinDenyWriteBlock.includes('(subpath "/Users/alice/.config")'));
    assert.ok(devinDenyWriteBlock.includes(`(subpath "${normCwd}")`));
    assert.equal(devinSbpl.includes(runtimeWriteMarker), false);

    // Explicit denyReadPaths still overrides devin allowLocalCliAuth
    const devinDeniedSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: false,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'devin',
      denyReadPaths: ['~/Library/Keychains', '~/.local/share/devin', '~/.config/devin', '~/.devin', '~/Library/Application Support/devin'],
    });
    assert.equal(devinDeniedSbpl.includes('com.apple.SecurityServer'), false);
    assert.equal(devinDeniedSbpl.includes(';; Local desktop single-user CLI auth read-only allowlist'), false);

    // 3. OpenCode: read-only auth/config + narrow writable log dir ONLY (default & custom XDG_DATA_HOME)
    const opencodeSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: false,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'opencode',
      env: { XDG_DATA_HOME: '/Users/alice/.xdg-data', XDG_CONFIG_HOME: '/Users/alice/.xdg-cfg' },
    });
    const ocDenyWriteIdx = opencodeSbpl.lastIndexOf('(deny file-write*');
    const ocRuntimeWriteIdx = opencodeSbpl.indexOf(runtimeWriteMarker);
    assert.ok(ocRuntimeWriteIdx > ocDenyWriteIdx, 'opencode log write allowlist must follow (deny file-write*) for last-match-wins');
    const ocAuthBlock = opencodeSbpl.slice(
      opencodeSbpl.indexOf(';; Local desktop single-user CLI auth read-only allowlist'),
      ocDenyWriteIdx,
    );
    const ocRuntimeWriteBlock = opencodeSbpl.slice(ocRuntimeWriteIdx);
    assert.ok(ocAuthBlock.includes('(subpath "/Users/alice/.config/opencode")'));
    assert.ok(ocAuthBlock.includes('(subpath "/Users/alice/.local/share/opencode")'));
    assert.ok(ocAuthBlock.includes('(subpath "/Users/alice/.xdg-data/opencode")'));
    assert.ok(ocAuthBlock.includes('(subpath "/Users/alice/.xdg-cfg/opencode")'));
    assert.ok(ocRuntimeWriteBlock.includes('(subpath "/Users/alice/.local/share/opencode/log")'));
    assert.ok(ocRuntimeWriteBlock.includes('(subpath "/Users/alice/.xdg-data/opencode/log")'));
    assert.equal(ocRuntimeWriteBlock.includes('(subpath "/Users/alice/.local/share/opencode")'), false, 'must never allow writing opencode auth.json dir');
    assert.equal(ocRuntimeWriteBlock.includes('/Users/alice/.config/opencode'), false, 'must never allow writing opencode config dir');
    assert.equal(ocRuntimeWriteBlock.includes(normCwd), false, 'must never allow writing workspace cwd');

    // OpenCode refuses XDG_DATA_HOME pointing inside read-only cwd or explicitly denied path
    const ocCwdEscapeSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: false,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'opencode',
      env: { XDG_DATA_HOME: cwd },
      denyReadPaths: ['~/.local/share/opencode/log'],
    });
    assert.equal(ocCwdEscapeSbpl.includes(runtimeWriteMarker), false, 'must refuse opencode log write inside cwd or denied path');

    // 4. Pi: read-only ~/.pi + narrow lockfile dirs ONLY (never settings.json, auth.json, ~/.pi/agent, or cwd)
    const piSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
      cwd,
      homeDir: fakeHome,
      allowNetwork: false,
      allowLocalCliAuth: true,
      localCliRuntimeId: 'pi',
      env: { PI_CODING_AGENT_DIR: '/Users/alice/.custom-pi/agent' },
    });
    const piDenyWriteIdx = piSbpl.lastIndexOf('(deny file-write*');
    const piRuntimeWriteIdx = piSbpl.indexOf(runtimeWriteMarker);
    assert.ok(piRuntimeWriteIdx > piDenyWriteIdx, 'pi lockfile write allowlist must follow (deny file-write*) for last-match-wins');
    const piRuntimeWriteBlock = piSbpl.slice(piRuntimeWriteIdx);
    assert.ok(piRuntimeWriteBlock.includes('(subpath "/Users/alice/.pi/agent/settings.json.lock")'));
    assert.ok(piRuntimeWriteBlock.includes('(subpath "/Users/alice/.pi/agent/auth.json.lock")'));
    assert.ok(piRuntimeWriteBlock.includes('(subpath "/Users/alice/.custom-pi/agent/settings.json.lock")'));
    assert.ok(piRuntimeWriteBlock.includes('(subpath "/Users/alice/.custom-pi/agent/auth.json.lock")'));
    assert.equal(piRuntimeWriteBlock.includes('(subpath "/Users/alice/.pi/agent")'), false, 'must never allow writing ~/.pi/agent');
    assert.equal(piRuntimeWriteBlock.includes('settings.json"'), false, 'must never allow writing settings.json directly');
    assert.equal(piRuntimeWriteBlock.includes('auth.json"'), false, 'must never allow writing auth.json directly');
    assert.equal(piRuntimeWriteBlock.includes(normCwd), false, 'must never allow writing workspace cwd');

    // Pi refuses symlinked settings.json.lock targeting workspace cwd
    if (process.platform !== 'win32') {
      fs.symlinkSync(cwd, path.join(realHome, '.pi', 'agent', 'settings.json.lock'));
      const piSymlinkSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
        cwd,
        homeDir: realHome,
        allowNetwork: false,
        allowLocalCliAuth: true,
        localCliRuntimeId: 'pi',
        env: { PI_CODING_AGENT_DIR: cwd },
      });
      const piSymWriteIdx = piSymlinkSbpl.indexOf(runtimeWriteMarker);
      const piSymWriteBlock = piSymWriteIdx >= 0 ? piSymlinkSbpl.slice(piSymWriteIdx) : '';
      assert.equal(piSymWriteBlock.includes('settings.json.lock'), false, 'must refuse symlinked lock targeting cwd');
      assert.equal(piSymWriteBlock.includes(normCwd), false, 'must refuse PI_CODING_AGENT_DIR pointing at cwd');
    }

    // 5. Default/strict mode (allowLocalCliAuth=false) NEVER emits runtime write/lock allowlist
    for (const runtimeId of ['opencode', 'pi', 'devin', 'kimi'] as const) {
      const strictSbpl = buildStandaloneReadOnlySeatbeltProfile([isolatedTmp], {
        cwd,
        homeDir: fakeHome,
        allowNetwork: false,
        allowLocalCliAuth: false,
        localCliRuntimeId: runtimeId,
      });
      assert.equal(strictSbpl.includes(runtimeWriteMarker), false, `allowLocalCliAuth=false must not emit runtime write block for ${runtimeId}`);
      assert.equal(strictSbpl.includes(';; Local desktop single-user CLI auth read-only allowlist'), false);
    }
  });

  it('resolveLaunchCommand pairs bare nvm symlink CLI with sibling node ahead of bundled Node 24', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink test requires POSIX');
      return;
    }
    const tmp = tracker.mkTmp('leaf-harness-launch-');
    const bundledDir = path.join(tmp, 'bundled', 'node', 'bin');
    const nvmBin = path.join(tmp, 'nvm', 'v22.14.0', 'bin');
    const pkgBin = path.join(tmp, 'nvm', 'v22.14.0', 'lib', 'node_modules', '@openai', 'codex', 'bin');
    fs.mkdirSync(bundledDir, { recursive: true });
    fs.mkdirSync(nvmBin, { recursive: true });
    fs.mkdirSync(pkgBin, { recursive: true });

    fs.writeFileSync(path.join(bundledDir, 'node'), 'bundled-node\n', { mode: 0o755 });
    fs.writeFileSync(path.join(nvmBin, 'node'), 'nvm-node\n', { mode: 0o755 });
    const entry = path.join(pkgBin, 'codex.js');
    fs.writeFileSync(entry, 'console.log("codex");\n', { mode: 0o755 });
    fs.symlinkSync(path.relative(nvmBin, entry), path.join(nvmBin, 'codex'));

    const env: NodeJS.ProcessEnv = { PATH: `${bundledDir}:${nvmBin}:/usr/bin:/bin` };
    const launched = resolveLaunchCommand('codex', ['--version'], env, 'darwin');
    const parts = (launched.env.PATH ?? '').split(':');
    assert.equal(parts[0], fs.realpathSync(nvmBin));
    assert.equal(parts[1], bundledDir);
  });
});

describe('OAR Windows launcher shim & missing executable diagnostics', () => {
  const tracker = createTempDirTracker();
  afterEach(() => tracker.cleanup());

  it('uses the same WindowsApps or PowerShell target for OAR verification and session open', async (t) => {
    const { parseWindowsShim } = await import(resolveOarDistSubpathUrl('shared/executable/windows-shim.js'));
    const cwd = tracker.mkTmp('leaf-oar-windows-probe-');
    const dir = path.join(cwd, '张 三', 'WindowsApps');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    const env = { USERPROFILE: cwd, PATH: dir, PATHEXT: '.EXE;.CMD' };
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file: string, ...args: unknown[]) => {
      if (file === path.join(dir, 'codex.exe')) throw Object.assign(new Error('alias'), { code: 'EACCES' });
      return Reflect.apply(stat, fs, [file, ...args]);
    });
    for (const ext of ['exe', 'ps1']) {
      const binary = path.join(dir, 'codex.' + ext);
      const fakeCommand = `#!${process.execPath}\nconsole.log(process.argv.slice(2).join('\\n'));\n`;
      fs.writeFileSync(binary, fakeCommand, { mode: 0o755 });
      if (ext === 'ps1') fs.writeFileSync(path.join(dir, 'powershell.exe'), fakeCommand, { mode: 0o755 });
      const specs: EnvelopeLaunchSpec[] = [];
      const sessionRuntime = (await makeSpecCapturingOarLoader(specs)())!.defaultRuntimes!.get('codex')!;
      let shim = '';
      const runtime = {
        ...sessionRuntime, id: 'codex',
        async installation(opts?: { env?: Readonly<Record<string, string | null>> }) {
          shim = opts?.env?.OAR_CODEX_BIN ?? '';
          const probeDir = path.dirname(shim);
          const probeScript = path.join(probeDir, 'probe.cjs');
          assert.equal(fs.existsSync(path.join(probeDir, 'node.exe')), false);
          assert.equal(opts?.env?.LEAF_OAR_PROBE_NODE, process.execPath);
          assert.equal(opts?.env?.LEAF_OAR_PROBE_SCRIPT, probeScript);
          const parsed = parseWindowsShim(shim, fs.readFileSync(shim, 'utf8'), fs.existsSync);
          assert.equal(parsed.command, 'node');
          assert.deepEqual(parsed.prefixArgs, [path.win32.normalize(probeScript)]);
          const target = JSON.parse(fs.readFileSync(path.join(probeDir, 'target.json'), 'utf8'));
          if (ext === 'ps1') {
            assert.match(target.bin, /powershell\.exe$/i);
            assert.deepEqual(target.args.slice(-2), ['-File', fs.realpathSync.native(binary)]);
          } else assert.deepEqual(target, { bin: fs.realpathSync.native(binary), args: [] });
          if (process.platform !== 'win32') {
            const argv = ['app-server', '--help', 'two words & %PATH%'];
            const output = execFileSync(process.execPath, [probeScript, ...argv], { encoding: 'utf8' });
            assert.deepEqual(output.trim().split('\n'), [...target.args, ...argv]);
          }
          return { kind: 'available', via: 'executable' as const, command: shim };
        },
      };
      const snapshot = await probeExternalOarInstallation(runtime, 'codex', env, env, 'win32');
      assert.equal(snapshot.command, fs.realpathSync.native(binary));
      assert.equal(fs.existsSync(shim), false);
      const session = await openExternalOarSession({
        runtimeId: 'codex', driverId: 'oar-codex', capabilities: OAR_CLAUDE_CAPABILITIES,
        platformOverride: 'win32', defaultEnv: env, options: { cwd, sandboxMode: 'full_access' },
        loader: async () => ({ defaultRuntimes: { get: () => runtime } }),
      });
      await session.dispose();
      assert.equal(fs.existsSync(shim), false);
      if (ext === 'exe') assert.equal(specs[0]?.targetBin, fs.realpathSync.native(binary));
      else {
        assert.match(specs[0]!.targetBin, /powershell\.exe$/i);
        assert.deepEqual(specs[0]!.prefixArgs.slice(-2), ['-File', fs.realpathSync.native(binary)]);
      }
      fs.unlinkSync(binary);
    }
  });

  it('OAR launches the Windows envelope through Node and preserves multiline and long arguments', async () => {
    const { parseWindowsShim, windowsSpawnTarget } = await import(
      resolveOarDistSubpathUrl('shared/executable/windows-shim.js')
    );
    const shim = resolveStaticLauncherShimPath('win32');
    const script = shim.replace(/\.cmd$/, '.mjs');
    const args = ['first\r\nsecond & %PATH%', 'x'.repeat(9001)];
    const winPath = path.win32.normalize(shim);
    assert.deepEqual(parseWindowsShim(winPath, fs.readFileSync(shim, 'utf8'), () => true), {
      command: path.win32.join(path.win32.dirname(winPath), 'node.exe'),
      prefixArgs: [path.win32.normalize(script)],
    });

    const cwd = process.cwd();
    const dir = tracker.mkTmp('leaf-oar-node-');
    try {
      const pinned = await resolveWindowsLauncherShim(shim, dir);
      process.chdir(dir);
      const name = path.basename(pinned);
      assert.deepEqual(windowsSpawnTarget(name, args, { platform: 'win32', resolve: () => name }), {
        command: 'node.exe',
        args: [path.basename(script), ...args],
      });
    } finally {
      process.chdir(cwd);
    }

    const ctrl = await createLauncherControlDir({
      spec: { targetBin: process.execPath, prefixArgs: ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))'], cwd, graceMs: 500 },
    });
    try {
      const child = spawnSync(process.execPath, [script, ...args], {
        env: { ...scrubLiveLeafEnv(process.env), LEAF_OAR_LAUNCHER_PATH: ctrl.launcherPath, LEAF_OAR_ENVELOPE_SPEC: ctrl.specPath },
        encoding: 'utf8', timeout: 15000,
      });
      assert.equal(child.status, 0, child.stderr);
      assert.deepEqual(JSON.parse(child.stdout), args);
    } finally {
      await ctrl.cleanup();
    }
  });

  it('preserves launcher diagnostics when there is no child to produce stderr', async () => {
    const ctrl = await createLauncherControlDir({
      spec: { targetBin: path.join(os.tmpdir(), 'leaf-missing-executable-bin'), prefixArgs: [], cwd: process.cwd(), graceMs: 100 },
    });
    try {
      const child = spawnSync(process.execPath, [ctrl.launcherPath], {
        env: { ...scrubLiveLeafEnv(process.env), LEAF_OAR_ENVELOPE_SPEC: ctrl.specPath }, encoding: 'utf8', timeout: 5000,
      });
      assert.notEqual(child.status, 0);
      assert.match(child.stderr, /ENOENT|not found|No such file/i);
    } finally {
      await ctrl.cleanup();
    }
  });

  it('isWindowsExecutableFile & resolveExternalOarBin support WindowsApps reparse points and .ps1 PATHEXT fallback', () => {
    const winAppsAlias = 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\codex.exe';
    const winAppsDir = 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\SubDir';
    const ps1Dir = 'C:\\Users\\alice\\AppData\\Roaming\\npm';
    const ps1Shim = path.join(ps1Dir, 'claude.ps1');
    const cmdShim = path.join(ps1Dir, 'dual.cmd');
    const dualPs1 = path.join(ps1Dir, 'dual.ps1');
    const unixNoExt = path.join(ps1Dir, 'unixonly');

    const fakeFs = {
      statSync(target: string) {
        if (target === winAppsAlias) {
          throw Object.assign(new Error('EACCES: app execution alias'), { code: 'EACCES' });
        }
        if (target === ps1Shim || target === cmdShim || target === dualPs1 || target === unixNoExt) {
          return { isFile: () => true };
        }
        if (target === winAppsDir) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      lstatSync(target: string) {
        if (target === winAppsAlias) {
          return { isDirectory: () => false };
        }
        if (target === winAppsDir) {
          return { isDirectory: () => true };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };

    assert.equal(isWindowsExecutableFile(winAppsAlias, fakeFs), true, 'WindowsApps alias should fall back to lstatSync');
    assert.equal(isWindowsExecutableFile(winAppsDir, fakeFs), false, 'WindowsApps directory must be rejected');
    assert.equal(
      isWindowsExecutableFile('C:\\Users\\alice\\missing.exe', fakeFs),
      false,
      'non-WindowsApps ENOENT must remain false',
    );

    // Direct WindowsApps path lookup
    assert.equal(
      resolveExternalOarBin(winAppsAlias, { platform: 'win32', env: {}, fsOps: fakeFs }),
      winAppsAlias,
    );

    // Bare command resolving WindowsApps alias via PATH (even when statSync throws ENOENT under WindowsApps)
    const enoentWinAppsFs = {
      statSync(target: string) {
        if (target.toLowerCase().endsWith('codex.exe')) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      lstatSync(target: string) {
        if (target.toLowerCase().endsWith('codex.exe')) {
          return { isDirectory: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    const resolvedAlias = resolveExternalOarBin('codex', {
      platform: 'win32',
      env: {
        PATH: 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      fsOps: enoentWinAppsFs,
    });
    assert.ok(resolvedAlias?.toLowerCase().endsWith('codex.exe'));

    // .ps1 fallback when Windows default PATHEXT omits .PS1
    const resolvedPs1 = resolveExternalOarBin('claude', {
      platform: 'win32',
      env: { PATH: ps1Dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      fsOps: fakeFs,
    });
    assert.equal(resolvedPs1, ps1Shim);

    // .cmd takes priority over .ps1 when both exist in the same dir
    const resolvedDual = resolveExternalOarBin('dual', {
      platform: 'win32',
      env: { PATH: ps1Dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      fsOps: fakeFs,
    });
    assert.equal(resolvedDual, cmdShim);

    // Extensionless Unix shim is rejected on Windows
    assert.equal(
      resolveExternalOarBin(unixNoExt, { platform: 'win32', env: {}, fsOps: fakeFs }),
      null,
    );
  });

  it('openExternalOarSession pre-creates <USERPROFILE>/.codex on Windows when HOME and CODEX_HOME are absent', async () => {
    const tmp = tracker.mkTmp('leaf-codex-userprofile-');
    const cwd = path.join(tmp, 'wt');
    const userProfile = path.join(tmp, 'win-profile');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(userProfile, { recursive: true });

    const specs: EnvelopeLaunchSpec[] = [];
    const session = await openExternalOarSession({
      runtimeId: 'codex',
      driverId: 'oar-codex',
      capabilities: OAR_CLAUDE_CAPABILITIES,
      bin: process.execPath,
      platformOverride: 'win32',
      defaultEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        USERPROFILE: userProfile,
      },
      options: { cwd, sandboxMode: 'full_access' },
      loader: makeSpecCapturingOarLoader(specs),
    });
    await session.dispose();

    assert.equal(
      fs.existsSync(path.join(userProfile, '.codex')),
      true,
      'expected <USERPROFILE>/.codex to be pre-created when HOME and CODEX_HOME are absent on Windows',
    );
  });

  it('standalone Seatbelt and standalone bwrap never mount shared LEAF_TRACES_DIR into non-root Worker sandboxes', () => {
    const tmp = tracker.mkTmp('leaf-traces-isolation-');
    const cwd = path.join(tmp, 'wt');
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const tracesDir = path.join(dataDir, 'traces');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(path.join(tracesDir, 'sample.zst'), 'trace-blob');

    const norm = (p: string) => (p.startsWith('/tmp/') || p.startsWith('/var/') ? `/private${p}` : p);
    const tracesSeatbelt = norm(tracesDir);
    const realTracesSeatbelt = norm(fs.realpathSync(tracesDir));
    const realTracesPosix = fs.realpathSync(tracesDir);

    // 1. Seatbelt: non-root Worker denies LEAF_TRACES_DIR while root allows read-only
    const workerSbpl = buildStandaloneReadOnlySeatbeltProfile([], {
      cwd,
      homeDir: fakeHome,
      env: { LEAF_ACTOR_KIND: 'worker', LEAF_ACTOR_ID: 'del-worker-1', LEAF_TRACES_DIR: tracesDir },
      hostEnv: { LEAF_TRACES_DIR: tracesDir },
    });
    const workerAllowRead = workerSbpl.slice(workerSbpl.indexOf('(allow file-read*'), workerSbpl.indexOf('(deny file-write*)'));
    const workerHardDenyRead = workerSbpl.slice(workerSbpl.lastIndexOf('(deny file-read*'), workerSbpl.lastIndexOf('(deny file-write*'));
    assert.equal(workerAllowRead.includes(`(subpath "${realTracesSeatbelt}")`), false, 'non-root Seatbelt must NOT allow file-read* on LEAF_TRACES_DIR');
    assert.equal(workerHardDenyRead.includes(`(subpath "${tracesSeatbelt}")`), true, 'non-root Seatbelt MUST hard-deny file-read* on LEAF_TRACES_DIR');

    const rootSbpl = buildStandaloneReadOnlySeatbeltProfile([], {
      cwd,
      homeDir: fakeHome,
      env: { LEAF_ACTOR_KIND: 'root', LEAF_ACTOR_ID: 'agent1', LEAF_TRACES_DIR: tracesDir },
      hostEnv: { LEAF_TRACES_DIR: tracesDir },
    });
    const rootAllowRead = rootSbpl.slice(rootSbpl.indexOf('(allow file-read*'), rootSbpl.indexOf('(deny file-write*)'));
    assert.equal(rootAllowRead.includes(`(subpath "${realTracesSeatbelt}")`), true, 'root Seatbelt allows read-only LEAF_TRACES_DIR');

    // 2. Standalone bwrap: non-root Worker masks LEAF_TRACES_DIR and never RO-binds it
    if (process.platform === 'linux') {
      const workerBwrap = buildStandaloneBwrapCommand(
        {
          targetBin: '/bin/true',
          prefixArgs: [],
          bwrapReadOnly: {
            bwrapBin: '/usr/bin/bwrap',
            cwd,
            writablePaths: [],
            readOnlyPaths: [dataDir],
            hostHomeDir: fakeHome,
          },
        },
        [],
        [],
        { LEAF_ACTOR_KIND: 'worker', LEAF_ACTOR_ID: 'del-worker-1', LEAF_TRACES_DIR: tracesDir },
      );
      const hasTracesRoBind = workerBwrap.args.some(
        (arg, idx) => arg === '--ro-bind' && workerBwrap.args[idx + 1] === realTracesPosix && workerBwrap.args[idx + 2] === realTracesPosix,
      );
      assert.equal(hasTracesRoBind, false, 'non-root standalone bwrap must NOT --ro-bind LEAF_TRACES_DIR');
      assert.equal(hasMask(workerBwrap.args, realTracesPosix, 'dir'), true, 'non-root standalone bwrap MUST mask LEAF_TRACES_DIR with 0000 tmpfs');
    }
  });
});

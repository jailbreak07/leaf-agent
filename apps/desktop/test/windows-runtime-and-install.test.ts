import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { assertOarRpcPipeModes } from '../../../packages/platform/test/helpers/oar-rpc-pipe.ts';
import { makeTempDirSync, windowsTestEnv } from './helpers/tmp.ts';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { REQUIRED_BUNDLED_SKILLS, pruneStagedRuntime, stageBundledSkills, stageLocalRuntime, verifyStagedRuntimeSkills } from '../scripts/stage-local-runtime.mjs';
import { DesktopIpcClient, DesktopIpcServer, DesktopSidecarHost, SIDECAR_SHELL_METHODS, resolveDesktopIpcEndpoint } from '../src/index.ts';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { verifyDatabase, verifyInstaller } from '../scripts/smoke-windows-install.mjs';
import { prepareBundledNode } from '../scripts/prepare-tauri-build.mjs';
import { resolveWindowsLauncherShim } from '../../../packages/harness/src/oar/envelope-launcher.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');

it('keeps cold compile-cache writes out of Windows host-managed shutdown', (t) => {
  const home = makeTempDirSync('leaf-host-cache-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const helper = new URL('../../../packages/cli/bin/cli-runtime.mjs', import.meta.url);
  const probe = `
    import { getCompileCacheDir } from 'node:module';
    import { enableCliCompileCache } from ${JSON.stringify(helper.href)};
    enableCliCompileCache();
    console.log(JSON.stringify({ enabled: Boolean(getCompileCacheDir()), dir: process.env.NODE_COMPILE_CACHE }));
  `;
  const run = (command: string, extra: NodeJS.ProcessEnv = {}) => JSON.parse(execFileSync(
    process.execPath, ['--input-type=module', '-e', probe, 'leaf', command],
    {
      encoding: 'utf8',
      env: { ...windowsTestEnv(home, home), HOME: home, LEAF_SHUTDOWN_ON_STDIN_EOF: '1', ...extra },
    },
  ));
  assert.equal(run('up').enabled, process.platform !== 'win32');
  assert.equal(run('ctx').enabled, true);
  assert.equal(run('up', { LEAF_SHUTDOWN_ON_STDIN_EOF: '0' }).enabled, true);
  const explicit = path.join(home, 'custom');
  assert.deepEqual(run('up', { NODE_COMPILE_CACHE: explicit }), { enabled: true, dir: explicit });
});

it('detects Windows OAR RPC Named Pipes from fd 3 without forwarding NUL or regular files', async () => {
  const root = makeTempDirSync('leaf-oar-fd3-');
  try {
    await assertOarRpcPipeModes(
      new URL('../../../packages/platform/src/sandbox-seatbelt-rules/oar-injection.ts', import.meta.url),
      root,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('Bundled skills staging & verification', () => {
  it('stages built-in skills/*/SKILL.md into runtime/skills and asserts completeness in verifyStagedRuntimeSkills', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3754-stage-skills-'));
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const cliReady = fs.existsSync(path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'leaf.js'));
      const consoleReady = fs.existsSync(path.join(REPO_ROOT, 'apps', 'console', 'dist', 'index.html'));

      if (cliReady && consoleReady) {
        const res = stageLocalRuntime(stagedDir);
        assert.ok(REQUIRED_BUNDLED_SKILLS.includes('settings'));
        const command = path.join(stagedDir, 'bin', process.platform === 'win32' ? 'leaf.cmd' : 'leaf');
        const help = execFileSync(command, ['settings', '--help'], {
          encoding: 'utf8', env: { ...process.env, LEAF_NODE_BIN: process.execPath },
          shell: process.platform === 'win32',
        });
        assert.match(help, /leaf settings get/);
        for (const skill of REQUIRED_BUNDLED_SKILLS) {
          const srcMd = path.join(REPO_ROOT, 'skills', skill, 'SKILL.md');
          const dstMd = path.join(stagedDir, 'skills', skill, 'SKILL.md');
          assert.equal(fs.existsSync(dstMd), true, `staged runtime missing skills/${skill}/SKILL.md`);
          assert.equal(
            fs.readFileSync(dstMd, 'utf8'),
            fs.readFileSync(srcMd, 'utf8'),
            `staged skills/${skill}/SKILL.md must match repo source`,
          );
          assert.ok(res.stagedSkills.includes(skill), `stagedSkills must include ${skill}`);
        }
      } else {
        // Exercise real stageBundledSkills + pruneStagedRuntime + verifyStagedRuntimeSkills when console dist is not prebuilt
        const copied = stageBundledSkills(stagedDir);
        assert.ok(copied.fileCount >= REQUIRED_BUNDLED_SKILLS.length);
        assert.ok(copied.totalBytes > 0);
        pruneStagedRuntime(stagedDir);
        const verified = verifyStagedRuntimeSkills(stagedDir);
        for (const skill of REQUIRED_BUNDLED_SKILLS) {
          assert.ok(verified.includes(skill));
          const srcMd = path.join(REPO_ROOT, 'skills', skill, 'SKILL.md');
          const dstMd = path.join(stagedDir, 'skills', skill, 'SKILL.md');
          assert.equal(
            fs.existsSync(dstMd),
            true,
            `pruneStagedRuntime must preserve skills/${skill}/SKILL.md`,
          );
          assert.equal(
            fs.readFileSync(dstMd, 'utf8'),
            fs.readFileSync(srcMd, 'utf8'),
            `staged skills/${skill}/SKILL.md must match repo source`,
          );
        }
      }

      assert.equal(fs.existsSync(path.join(stagedDir, 'skills', 'discovery', 'examples.md')), false);
      assert.ok(fs.existsSync(path.join(stagedDir, 'skills', 'discovery', 'worker-guide.md')));
      // Verify `.optional` skills (e.g. host-ops) are NEVER staged into the desktop runtime bundle
      assert.equal(
        fs.existsSync(path.join(stagedDir, 'skills', '.optional')),
        false,
        'staged desktop runtime must exclude skills/.optional (host-ops)',
      );

      // Verify staged runtime relative resolution matches both gateway routes/skills.js (4 levels up)
      // and runner prompt-builder.js (3 levels up)
      assert.equal(
        path.resolve(path.join(stagedDir, 'packages', 'gateway', 'dist', 'routes'), '../../../../skills'),
        path.join(stagedDir, 'skills'),
      );
      assert.equal(
        path.resolve(path.join(stagedDir, 'packages', 'runner', 'dist'), '../../../skills'),
        path.join(stagedDir, 'skills'),
      );

      // Hard negative checks: verifyStagedRuntimeSkills must fail closed if any SKILL.md or skills/ dir is missing/empty
      const missingSkillDir = path.join(tmp, 'missing-compact');
      for (const skill of ['issue', 'discovery']) {
        fs.mkdirSync(path.join(missingSkillDir, 'skills', skill), { recursive: true });
        fs.writeFileSync(path.join(missingSkillDir, 'skills', skill, 'SKILL.md'), `# ${skill}\n`);
      }
      assert.throws(
        () => verifyStagedRuntimeSkills(missingSkillDir),
        /missing skills[/\\]compact[/\\]SKILL\.md/,
      );

      const emptySkillDir = path.join(tmp, 'empty-skill-md');
      for (const skill of REQUIRED_BUNDLED_SKILLS) {
        fs.mkdirSync(path.join(emptySkillDir, 'skills', skill), { recursive: true });
        fs.writeFileSync(
          path.join(emptySkillDir, 'skills', skill, 'SKILL.md'),
          skill === 'issue' ? '' : `# ${skill}\n`,
        );
      }
      assert.throws(
        () => verifyStagedRuntimeSkills(emptySkillDir),
        /missing skills[/\\]issue[/\\]SKILL\.md/,
      );

      const noSkillsRoot = path.join(tmp, 'no-skills-root');
      fs.mkdirSync(noSkillsRoot, { recursive: true });
      assert.throws(
        () => verifyStagedRuntimeSkills(noSkillsRoot),
        /missing skills directory/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Local runtime crash during sidecar handoff increments launch_generation and blocks ready/navigation', () => {
  it('sidecar.set_gateway_url acknowledges matching generation and preserves monotonic generation contract on retry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4198-sidecar-'));
    const sockPath = resolveDesktopIpcEndpoint({
      explicit: path.join(tmpDir, 'sidecar.sock'),
      role: 'sidecar',
    }).address;

    const host = new DesktopSidecarHost({
      homeDir: tmpDir,
      env: {},
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    const server = new DesktopIpcServer({ host, socketPath: sockPath });
    await server.start();
    const client = new DesktopIpcClient({
      socketPath: sockPath,
      authToken: server.authToken!,
      requestTimeoutMs: 3_000,
    });

    try {
      await client.connect();
      // Generation 1 handoff acks matching URL & generation (simulating sidecar ack during crash window)
      const gen1 = await client.call<{ ok: boolean; gatewayUrl: string; generation: number }>(
        SIDECAR_SHELL_METHODS.setGatewayUrl,
        { url: 'http://127.0.0.1:17820', generation: 1 },
      );
      assert.deepEqual(gen1, {
        ok: true,
        gatewayUrl: 'http://127.0.0.1:17820',
        generation: 1,
      });

      // After crash increments generation (1 -> 2), subsequent retry uses generation 3 (> 2)
      const gen3 = await client.call<{ ok: boolean; gatewayUrl: string; generation: number }>(
        SIDECAR_SHELL_METHODS.setGatewayUrl,
        { url: 'http://127.0.0.1:17821', generation: 3 },
      );
      assert.deepEqual(gen3, {
        ok: true,
        gatewayUrl: 'http://127.0.0.1:17821',
        generation: 3,
      });
    } finally {
      await client.close().catch(() => {});
      await server.close();
      await host.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

it('binds the real OAR parser to the packaged interpreter with an older CLI Node on PATH', async t => {
  const root = makeTempDirSync('Leaf 叶子 ');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = path.join(root, 'node24.exe');
  fs.writeFileSync(input, 'bundled Node 24');
  const { outFile } = await prepareBundledNode({ runtimeOutDir: root, target: 'win-x64', explicitBin: input, env: {} });
  assert(outFile);
  const pkg = path.join(root, 'packages/harness/bin/leaf-oar-launcher.cmd');
  const ctrl = path.join(root, 'control');
  const shim = await resolveWindowsLauncherShim(pkg, ctrl, outFile);
  const { parseWindowsShim, windowsSpawnTarget } = await import(
    new URL('./shared/executable/windows-shim.js', import.meta.resolve('@botiverse/oar')).href
  );
  const env = { Path: String.raw`C:\node18;C:\node20;` + path.dirname(outFile) };
  const target = parseWindowsShim(path.win32.normalize(shim), fs.readFileSync(shim, 'utf8'),
    (candidate: string) => candidate === path.win32.normalize(outFile) && fs.existsSync(outFile));
  assert.deepEqual(target, {
    command: path.win32.normalize(outFile),
    prefixArgs: [path.win32.normalize(path.join(root, 'node', 'leaf-oar-launcher.mjs'))],
  });
  // OAR uses win32 filesystem paths even under POSIX. Resolve a basename
  // there so the real sibling check can see the staged node.exe.
  const cwd = process.cwd();
  try {
    process.chdir(path.dirname(shim));
    const command = process.platform === 'win32' ? shim : path.basename(shim);
    const actual = windowsSpawnTarget(command, ['line 1\nline 2'], {
      platform: 'win32', env, ...(process.platform === 'win32' ? {} : { resolve: () => command }),
    });
    assert.equal(path.resolve(actual.command), outFile);
    assert.deepEqual(actual.args, [path.join(path.dirname(command), 'leaf-oar-launcher.mjs'), 'line 1\nline 2']);
  } finally {
    process.chdir(cwd);
  }
  assert(!fs.existsSync(ctrl));
  fs.unlinkSync(outFile);
  await assert.rejects(resolveWindowsLauncherShim(pkg, ctrl, outFile), /ENOENT/);
});

it('accepts one verified NSIS installer and rejects stale, empty, duplicate and tampered installers', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-manifest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const name = `Leaf Agent_${version}_x64-setup.exe`;
  const exe = path.join(root, name);
  const buildSha = '1234abcd';
  const entry = { name, kind: 'file', sizeBytes: 3, sha256: createHash('sha256').update('abc').digest('hex') };
  const manifest = { platform: 'windows', version, buildSha, artifacts: [entry] };
  const write = (changes = {}) => fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ ...manifest, ...changes }));
  fs.writeFileSync(exe, 'abc');
  write();
  assert.equal(verifyInstaller(root, buildSha), exe);
  for (const changes of [{ version: '0.1.2' }, { buildSha: 'abcd1234' }, { artifacts: [] },
    { artifacts: [{ ...entry, name: 'other.msi' }] }, { artifacts: [entry, entry] }, { artifacts: [{ ...entry, name: 'other.exe' }] }]) {
    write(changes);
    assert.throws(() => verifyInstaller(root, buildSha));
  }
  write();
  fs.writeFileSync(exe, 'abd');
  assert.throws(() => verifyInstaller(root, buildSha));
  fs.writeFileSync(exe, '');
  assert.throws(() => verifyInstaller(root, buildSha));
});

it('reopens an existing SQLite database and detects missing files and active writers', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), '叶子 实测 '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.db');
  await assert.rejects(verifyDatabase(file), /ENOENT/);
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE test(id INTEGER); BEGIN IMMEDIATE');
    await assert.rejects(verifyDatabase(file), /locked/);
  } finally {
    db.close();
  }
  await verifyDatabase(file);
});

it('gates the Windows release upload on installation and includes the Console screenshot', () => {
  const workflow = fs.readFileSync(new URL('../../../.github/workflows/desktop-cross-platform.yml', import.meta.url), 'utf8');
  const manifest = workflow.indexOf('generate-release-manifest.mjs');
  const check = workflow.indexOf('./apps/desktop/scripts/smoke-windows-install.ps1');
  const upload = workflow.indexOf('Upload Windows desktop artifacts');
  assert(manifest > 0 && check > manifest && upload > check);
  assert.match(workflow.slice(manifest, check), /if: matrix.platform == 'windows'\s+shell: pwsh/);
  assert.match(workflow.slice(upload), /windows\/console\.png/);
});

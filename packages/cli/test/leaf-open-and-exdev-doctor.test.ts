import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  formatLeafDoctorHuman,
  runLeafDoctor,
  runLeafDoctorCli,
} from '../src/doctor-setup.ts';
import {
  buildConsoleOpenUrl,
  buildDesktopOpenDeepLink,
  buildSystemOpenCommand,
  LEAF_OPEN_HELP,
  resolveOpenWorkspace,
  runLeafOpenCli,
  type OpenLaunchRequest,
} from '../src/leaf-open.ts';
import { runCli, shouldDefaultToUp } from '../src/leaf.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'leaf.mjs');

function makeCleanEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv({
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    TMPDIR: os.tmpdir(),
  });
  return { ...clean, ...extra };
}

function initGitRepo(dir: string, branch = 'main'): string {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dir,
    GIT_AUTHOR_NAME: 'Leaf Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Leaf Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_TERMINAL_PROMPT: '0',
  };
  execFileSync('git', ['init', '-b', branch], { cwd: dir, env, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, env, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, env, stdio: 'pipe' });
  return fs.realpathSync(dir);
}

describe('leaf open [dir] CLI subcommand', () => {
  it('supports focused `leaf open --help`, top-level help entry, and never defaults `open` to `up`', () => {
    assert.equal(shouldDefaultToUp(['open']), false);
    assert.equal(shouldDefaultToUp(['--data-dir', '/tmp/leaf-d', 'open']), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-open-help-'));
    try {
      const env = makeCleanEnv(tmpDir);
      const topHelp = spawnSync(process.execPath, [BIN_LEAF, '--help'], { cwd: tmpDir, env, encoding: 'utf8' });
      assert.equal(topHelp.status, 0, topHelp.stderr);
      assert.match(topHelp.stdout, /leaf open \[dir\]/);

      const openHelp = spawnSync(process.execPath, [BIN_LEAF, 'open', '--help'], { cwd: tmpDir, env, encoding: 'utf8' });
      assert.equal(openHelp.status, 0, openHelp.stderr);
      assert.equal(openHelp.stdout, LEAF_OPEN_HELP);
      assert.match(openHelp.stdout, /--print-url/);
      assert.match(openHelp.stdout, /--dry-run/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves realpath, snaps Git subdirectories to repo root, preserves non-Git dirs, and fails cleanly on missing/file targets', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-open-resolve-'));
    try {
      const repoDir = initGitRepo(path.join(tmpDir, 'my-repo'), 'feature-open');
      const nestedDir = path.join(repoDir, 'packages', 'web');
      fs.mkdirSync(nestedDir, { recursive: true });
      const symlinkDir = path.join(tmpDir, 'repo-link');
      fs.symlinkSync(nestedDir, symlinkDir);

      const env = makeCleanEnv(tmpDir);
      const fromNested = await resolveOpenWorkspace('.', { cwd: nestedDir, env });
      assert.equal(fromNested.workspaceDir, repoDir);
      assert.equal(fromNested.cwd, fs.realpathSync(nestedDir));
      assert.equal(fromNested.relativeCwd, 'packages/web');
      assert.equal(fromNested.isGitRepo, true);
      assert.equal(fromNested.gitBranch, 'feature-open');

      const fromSymlink = await resolveOpenWorkspace(symlinkDir, { cwd: tmpDir, env });
      assert.equal(fromSymlink.workspaceDir, repoDir);
      assert.equal(fromSymlink.isGitRepo, true);

      const nonGitDir = path.join(tmpDir, 'plain-folder');
      fs.mkdirSync(nonGitDir, { recursive: true });
      const plain = await resolveOpenWorkspace(nonGitDir, { cwd: tmpDir, env });
      assert.equal(plain.workspaceDir, fs.realpathSync(nonGitDir));
      assert.equal(plain.isGitRepo, false);
      assert.equal(plain.relativeCwd, undefined);

      // Missing directory fails with exit 2 and clean human-readable message
      const missingErr: string[] = [];
      const missingCode = await runLeafOpenCli([path.join(tmpDir, 'does-not-exist'), '--print-url'], {
        cwd: tmpDir,
        env,
        stdout: () => {},
        stderr: (s) => missingErr.push(s),
      });
      assert.equal(missingCode, 2);
      assert.match(missingErr.join(''), /Directory does not exist:/);

      // Regular file fails with exit 2
      const filePath = path.join(tmpDir, 'notes.txt');
      fs.writeFileSync(filePath, 'hello\n', 'utf8');
      const fileErr: string[] = [];
      const fileCode = await runLeafOpenCli([filePath, '--print-url'], {
        cwd: tmpDir,
        env,
        stdout: () => {},
        stderr: (s) => fileErr.push(s),
      });
      assert.equal(fileCode, 2);
      assert.match(fileErr.join(''), /Path is not a directory:/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects filesystem roots, the home/data roots, and symlink escapes before constructing a launch URL', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-open-policy-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      const project = initGitRepo(path.join(tmpDir, 'project'));
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      const escape = path.join(dataDir, 'project-link');
      fs.symlinkSync(project, escape, 'dir');
      const env = makeCleanEnv(homeDir);
      for (const forbidden of [path.parse(tmpDir).root, homeDir, dataDir, escape]) {
        const errors: string[] = [];
        const code = await runLeafOpenCli([forbidden, '--data-dir', dataDir, '--gateway-url', 'http://127.0.0.1:3140', '--print-url'], {
          cwd: tmpDir,
          env,
          homeDir,
          stdout: () => {},
          stderr: (chunk) => errors.push(chunk),
        });
        assert.equal(code, 2, forbidden);
        assert.match(errors.join(''), /not allowed/i);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds injection-safe URLs, deep links, and platform argv commands (never shell-interpolated)', () => {
    const trickyPath = "/tmp/repo with spaces & $(rm -rf /) ; `id` 'quoted'";
    const consoleUrl = buildConsoleOpenUrl('http://127.0.0.1:3140/', trickyPath);
    const parsed = new URL(consoleUrl);
    assert.equal(parsed.origin, 'http://127.0.0.1:3140');
    assert.equal(parsed.pathname, '/');
    assert.equal(parsed.searchParams.get('workspace'), trickyPath);

    const deepLink = buildDesktopOpenDeepLink(trickyPath);
    assert.ok(deepLink?.startsWith('leaf://open?workspace='));
    assert.equal(new URL(deepLink!).searchParams.get('workspace'), trickyPath);

    // Unsafe deep-link inputs fail closed to null
    assert.equal(buildDesktopOpenDeepLink('//unc/share'), null);
    assert.equal(buildDesktopOpenDeepLink('https://evil.example/x'), null);
    assert.equal(buildDesktopOpenDeepLink('/tmp/bad\npath'), null);
    assert.equal(buildDesktopOpenDeepLink('/' + 'a'.repeat(600)), null);

    const macCmd = buildSystemOpenCommand(consoleUrl, 'darwin', {});
    assert.deepEqual(macCmd, { ok: true, command: 'open', args: [consoleUrl] });

    const winCmd = buildSystemOpenCommand(consoleUrl, 'win32', {});
    assert.deepEqual(winCmd, {
      ok: true,
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', consoleUrl],
    });

    const linuxGuiCmd = buildSystemOpenCommand(
      consoleUrl,
      'linux',
      { DISPLAY: ':0' },
      (bin) => (bin === 'xdg-open' ? '/usr/bin/xdg-open' : null),
    );
    assert.deepEqual(linuxGuiCmd, { ok: true, command: '/usr/bin/xdg-open', args: [consoleUrl] });

    const linuxHeadless = buildSystemOpenCommand(consoleUrl, 'linux', {});
    assert.equal(linuxHeadless.ok, false);
    if (!linuxHeadless.ok) {
      assert.equal(linuxHeadless.headless, true);
      assert.match(linuxHeadless.reason, /DISPLAY|WAYLAND_DISPLAY/);
    }
  });

  it('supports --print-url, --dry-run, headless fallback, Desktop deep-link priority, and live Gateway probing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-open-behavior-'));
    const server = createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/settings' && req.method === 'PUT') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const liveGatewayUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const repoDir = initGitRepo(path.join(tmpDir, 'proj'), 'main');
      const subDir = path.join(repoDir, 'src');
      fs.mkdirSync(subDir, { recursive: true });
      const env = makeCleanEnv(tmpDir);
      const expectedUrl = buildConsoleOpenUrl(liveGatewayUrl, repoDir);

      // 1. Subprocess `--print-url` prints ONLY the exact URL cleanly
      const subProc = spawnSync(
        process.execPath,
        [BIN_LEAF, 'open', subDir, '--gateway-url', liveGatewayUrl, '--print-url'],
        { cwd: tmpDir, env, encoding: 'utf8' },
      );
      assert.equal(subProc.status, 0, subProc.stderr);
      assert.equal(subProc.stdout.trim(), expectedUrl);

      // 2. `--dry-run --json` does not invoke launcher
      const launchesDry: OpenLaunchRequest[] = [];
      const dryOut: string[] = [];
      const dryCode = await runLeafOpenCli(
        [subDir, '--gateway-url', liveGatewayUrl, '--dry-run', '--json'],
        {
          cwd: tmpDir,
          env: { ...env, DISPLAY: ':0' },
          platform: 'linux',
          lookPathFn: () => '/usr/bin/xdg-open',
          launchTarget: async (req) => {
            launchesDry.push(req);
            return { ok: true };
          },
          stdout: (s) => dryOut.push(s),
          stderr: () => {},
        },
      );
      assert.equal(dryCode, 0);
      assert.equal(launchesDry.length, 0);
      const dryReport = JSON.parse(dryOut.join(''));
      assert.equal(dryReport.action, 'dry_run');
      assert.equal(dryReport.workspaceDir, repoDir);
      assert.equal(dryReport.url, expectedUrl);

      // 3. Headless Linux fallback prints exact Console URL cleanly with exit 0
      const headlessOut: string[] = [];
      const headlessCode = await runLeafOpenCli([subDir, '--gateway-url', liveGatewayUrl], {
        cwd: tmpDir,
        env, // no DISPLAY or WAYLAND_DISPLAY
        platform: 'linux',
        stdout: (s) => headlessOut.push(s),
        stderr: () => {},
      });
      assert.equal(headlessCode, 0);
      assert.match(headlessOut.join(''), /No GUI launcher available/);
      assert.ok(headlessOut.join('').includes(expectedUrl));

      // 4. Desktop running: tries Desktop single-instance argv forwarding first, falls back to browser if needed
      const desktopAttempts: OpenLaunchRequest[] = [];
      const desktopOut: string[] = [];
      const desktopCode = await runLeafOpenCli([subDir, '--json'], {
        cwd: tmpDir,
        env: { ...env, DISPLAY: ':0' },
        platform: 'linux',
        inspectRuntime: async () => ({
          stateDbPath: path.join(tmpDir, 'state.db'),
          runtimeState: null,
          socketPath: path.join(tmpDir, 'kernel.sock'),
          candidatePid: 4242,
          pidAlive: false,
          desktopPid: 4242,
          desktopAlive: true,
          desktopUnverified: false,
          staleRuntimeFile: false,
          kernelReachable: true,
          gatewayUrl: liveGatewayUrl,
        }),
        resolveDesktopBinary: () => '/opt/leaf-desktop/leaf-agent',
        lookPathFn: () => '/usr/bin/xdg-open',
        launchTarget: async (req) => {
          desktopAttempts.push(req);
          // First desktop binary attempt succeeds
          return { ok: true };
        },
        stdout: (s) => desktopOut.push(s),
        stderr: () => {},
      });
      assert.equal(desktopCode, 0);
      assert.equal(desktopAttempts.length, 1);
      assert.equal(desktopAttempts[0]!.kind, 'desktop');
      assert.equal(desktopAttempts[0]!.command, '/opt/leaf-desktop/leaf-agent');
      assert.deepEqual(desktopAttempts[0]!.args, [buildDesktopOpenDeepLink(repoDir)!]);
      const desktopReport = JSON.parse(desktopOut.join(''));
      assert.equal(desktopReport.action, 'opened');
      assert.equal(desktopReport.desktopAlive, true);
      assert.equal(desktopReport.launcher.kind, 'desktop');

      // 5. No local runtime running -> exits 1 with actionable message
      const noRtErr: string[] = [];
      const noRtCode = await runLeafOpenCli([subDir, '--data-dir', path.join(tmpDir, 'empty-data')], {
        cwd: tmpDir,
        env,
        stdout: () => {},
        stderr: (s) => noRtErr.push(s),
      });
      assert.equal(noRtCode, 1);
      assert.match(noRtErr.join(''), /No running Leaf Gateway or Desktop app found/);
      assert.match(noRtErr.join(''), /leaf up/);

      // 6. Supports `--` terminator for dash-prefixed directory names & rejects unknown options
      const dashDir = path.join(tmpDir, '-weird-project');
      fs.mkdirSync(dashDir, { recursive: true });
      const dashOut: string[] = [];
      const dashCode = await runLeafOpenCli(['--gateway-url', liveGatewayUrl, '--print-url', '--', '-weird-project'], {
        cwd: tmpDir,
        env,
        stdout: (s) => dashOut.push(s),
        stderr: () => {},
      });
      assert.equal(dashCode, 0);
      assert.equal(dashOut.join('').trim(), buildConsoleOpenUrl(liveGatewayUrl, fs.realpathSync(dashDir)));

      // Leading global flags normalize cleanly through runCli
      const captured: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array) => {
        captured.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const viaRoot = await runCli(['--data-dir', path.join(tmpDir, 'd'), 'open', '--help']);
        assert.equal(viaRoot, 0);
      } finally {
        process.stdout.write = origWrite;
      }
      assert.equal(captured.join(''), LEAF_OPEN_HELP);
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('binds a trusted local CLI workspace before opening while leaving dry runs side-effect free', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-open-bind-'));
    try {
      const repoDir = initGitRepo(path.join(tmpDir, 'repo'));
      const gatewayUrl = 'http://127.0.0.1:3140';
      const env = makeCleanEnv(tmpDir);
      const calls: Array<{ gatewayUrl: string; workspaceDir: string; dataDir: string }> = [];
      const base = {
        cwd: tmpDir,
        env: { ...env, DISPLAY: ':0' },
        platform: 'linux' as const,
        probeGateway: async () => ({ ok: true }),
        lookPathFn: () => '/usr/bin/xdg-open',
        launchTarget: async () => ({ ok: true as const }),
        bindWorkspace: async (url: string, workspaceDir: string, dataDir: string) => {
          calls.push({ gatewayUrl: url, workspaceDir, dataDir });
        },
        stdout: () => {},
        stderr: () => {},
      };
      const dryCode = await runLeafOpenCli([repoDir, '--gateway-url', gatewayUrl, '--dry-run'], base);
      assert.equal(dryCode, 0);
      assert.deepEqual(calls, []);
      const openCode = await runLeafOpenCli([repoDir, '--gateway-url', gatewayUrl], base);
      assert.equal(openCode, 0);
      assert.deepEqual(calls, [{ gatewayUrl, workspaceDir: repoDir, dataDir: path.join(tmpDir, '.local', 'share', 'leaf') }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('leaf doctor Cross-Volume Worktree CoW (EXDEV) diagnostics', () => {
  it('emits non-fatal WARN when repo and worktree base sit on different volumes without creating .leaf-worktrees', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-doctor-exdev-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      const repoDir = initGitRepo(path.join(tmpDir, 'workspace-repo'));
      const subDir = path.join(repoDir, 'crates', 'core');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(subDir, { recursive: true });

      const env = makeCleanEnv(homeDir, {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-proj-' + 'exdev-doctor-test-key-0123456789',
        LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      });

      const report = await runLeafDoctor({
        dataDir,
        homeDir,
        cwd: subDir,
        env,
        skipLocalModels: true,
        readDeviceId: (targetPath) => (targetPath.startsWith(repoDir) ? 101 : 202),
      });

      // Non-fatal: ready stays true even when cross-volume EXDEV WARN is emitted
      assert.equal(report.ready, true);
      const cowCheck = report.checks.find((c) => c.id === 'worktree_cow');
      assert.ok(cowCheck, 'expected worktree_cow check');
      assert.equal(cowCheck.status, 'warn');
      assert.match(cowCheck.detail, /EXDEV/);
      assert.match(cowCheck.detail, /APFS\/Reflink Copy-on-Write/);
      assert.match(cowCheck.detail, /shallow\/copy/);
      assert.match(cowCheck.detail, /Rust target\//);
      assert.ok(cowCheck.fix?.includes('LEAF_WORKTREE_BASE_DIR=<same-volume-path>'));
      assert.ok(report.fixes.some((f) => f.includes('LEAF_WORKTREE_BASE_DIR=<same-volume-path>')));

      const human = formatLeafDoctorHuman(report);
      assert.match(human, /\[WARN\] Worktree Copy-on-Write:/);
      assert.match(human, /LEAF_WORKTREE_BASE_DIR=<same-volume-path>/);
      assert.doesNotMatch(human, /[\u4e00-\u9fff]/);

      // Strictly read-only: never creates .leaf-worktrees inside repo or <dataDir>/worktrees
      assert.equal(fs.existsSync(path.join(repoDir, '.leaf-worktrees')), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'worktrees')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('clears EXDEV warning to OK when LEAF_WORKTREE_BASE_DIR is placed on the same volume, and exits 0 via runLeafDoctorCli', async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-doctor-samevol-')));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      const repoDir = initGitRepo(path.join(tmpDir, 'vol-a', 'my-app'));
      const sameVolWorktrees = path.join(tmpDir, 'vol-a', 'leaf-worktrees');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const env = makeCleanEnv(homeDir, {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-proj-' + 'samevol-doctor-test-key-0123456789',
        LEAF_WORKTREE_BASE_DIR: sameVolWorktrees,
        LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      });

      const volA = fs.realpathSync(path.join(tmpDir, 'vol-a'));
      const out: string[] = [];
      const exitCode = await runLeafDoctorCli(['--data-dir', dataDir, '--skip-local-models', '--json'], {
        cwd: repoDir,
        env,
        readDeviceId: (targetPath) => (targetPath.startsWith(volA) ? 77 : 88),
        stdout: (s) => out.push(s),
        stderr: () => {},
      });

      assert.equal(exitCode, 0);
      const report = JSON.parse(out.join(''));
      assert.equal(report.ready, true);
      const cowCheck = report.checks.find((c: { id: string }) => c.id === 'worktree_cow');
      assert.ok(cowCheck);
      assert.equal(cowCheck.status, 'ok');
      assert.ok(cowCheck.detail.includes(sameVolWorktrees));
      assert.equal(report.fixes.some((f: string) => f.includes('LEAF_WORKTREE_BASE_DIR')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('checks configured settings.json workspaceDir when cwd is outside Git, and omits check when neither exists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-doctor-ws-exdev-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      const plainCwd = path.join(tmpDir, 'bare-dir');
      const workspaceDir = path.join(tmpDir, 'external-vol', 'workspace');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(plainCwd, { recursive: true });
      fs.mkdirSync(workspaceDir, { recursive: true });

      const env = makeCleanEnv(homeDir, {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-proj-' + 'ws-exdev-doctor-test-key-0123456789',
        LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      });

      // 1. Outside Git (even with an empty bogus .git dir) and no configured workspaceDir -> worktree_cow omitted
      fs.mkdirSync(path.join(plainCwd, '.git'), { recursive: true });
      const bareReport = await runLeafDoctor({
        dataDir,
        homeDir,
        cwd: plainCwd,
        env,
        skipLocalModels: true,
        readDeviceId: () => 1,
      });
      assert.equal(bareReport.checks.find((c) => c.id === 'worktree_cow'), undefined);

      // 2. Outside Git, but settings.json has workspaceDir on another volume -> emits EXDEV WARN
      fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir }), 'utf8');
      const canonicalWs = fs.realpathSync(workspaceDir);
      const wsReport = await runLeafDoctor({
        dataDir,
        homeDir,
        cwd: plainCwd,
        env,
        skipLocalModels: true,
        readDeviceId: (targetPath) => (targetPath.startsWith(canonicalWs) ? 303 : 404),
      });
      const cowCheck = wsReport.checks.find((c) => c.id === 'worktree_cow');
      assert.ok(cowCheck);
      assert.equal(cowCheck.status, 'warn');
      assert.match(cowCheck.detail, /EXDEV/);
      assert.ok(cowCheck.fix?.includes('LEAF_WORKTREE_BASE_DIR=<same-volume-path>'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

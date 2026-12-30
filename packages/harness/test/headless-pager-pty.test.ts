import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS,
  HEADLESS_PAGER_ENV_KEYS,
  applyHeadlessPagerEnvInPlace,
  isNonInteractivePagerValue,
  withHeadlessPagerEnv,
} from '../../platform/src/index.ts';
import {
  LocalProcessSpawner,
  ensureIsolatedHomeGitConfig,
  mergeIsolatedGitConfigContent,
  prepareOarChildEnv,
  prepareSeededHome,
  LEAF_OAR_ENVELOPE_SPEC_ENV,
} from '../src/index.ts';
import { prepareStreamJsonDriverEnv } from '../src/drivers/stream-json-session.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const LAUNCHER_RUNTIME_MJS = path.join(REPO_ROOT, 'packages', 'harness', 'bin', 'leaf-oar-launcher-runtime.mjs');

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hasBinary(cmd: string): boolean {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  return res.status === 0;
}

const PTY_RUNNER_PY = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time

timeout_s = float(sys.argv[1])
cwd = sys.argv[2]
cmd = sys.argv[3:]

master_fd, slave_fd = pty.openpty()
# Force a small 24x80 terminal so a multi-screen diff triggers git's pager if unconfigured.
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))

t0 = time.monotonic()
proc = subprocess.Popen(
    cmd,
    cwd=cwd,
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    close_fds=True,
    start_new_session=True,
)
os.close(slave_fd)

chunks = []
timed_out = False
deadline = t0 + timeout_s

while True:
    rem = deadline - time.monotonic()
    if rem <= 0:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        break
    rlist, _, _ = select.select([master_fd], [], [], min(0.05, rem))
    if rlist:
        try:
            data = os.read(master_fd, 65536)
            if not data:
                break
            chunks.append(data)
        except OSError:
            break
    elif proc.poll() is not None:
        # Drain any remaining bytes after process exit.
        while True:
            r2, _, _ = select.select([master_fd], [], [], 0.02)
            if not r2:
                break
            try:
                data = os.read(master_fd, 65536)
                if not data:
                    break
                chunks.append(data)
            except OSError:
                break
        break

try:
    os.close(master_fd)
except OSError:
    pass

try:
    rc = proc.wait(timeout=1.0)
except subprocess.TimeoutExpired:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except OSError:
        pass
    rc = proc.wait(timeout=1.0)

elapsed_ms = int((time.monotonic() - t0) * 1000)
import json
out_text = b"".join(chunks).decode("utf-8", errors="replace")
sys.stdout.write(json.dumps({
    "exitCode": rc,
    "timedOut": timed_out,
    "elapsedMs": elapsed_ms,
    "output": out_text,
}))
`;

interface PtyRunResult {
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
  readonly output: string;
}

function runInRealPty(
  cmdArgs: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number },
): PtyRunResult {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const res = spawnSync(
    'python3',
    ['-c', PTY_RUNNER_PY, String(timeoutMs / 1000), opts.cwd, ...cmdArgs],
    {
      cwd: opts.cwd,
      env: opts.env,
      encoding: 'utf8',
      timeout: timeoutMs + 5_000,
    },
  );
  assert.equal(res.status, 0, `python3 PTY harness failed: status=${res.status} stderr=${res.stderr}`);
  return JSON.parse(res.stdout) as PtyRunResult;
}

function createMultiScreenGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: rootDir,
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const runGit = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repoDir, env: gitEnv, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  };
  runGit('init', '-q');
  const filePath = path.join(repoDir, 'big-file.txt');
  const initialLines = Array.from({ length: 140 }, (_, i) => `line-${String(i + 1).padStart(3, '0')}: initial content`);
  fs.writeFileSync(filePath, `${initialLines.join('\n')}\n`, 'utf8');
  runGit('add', 'big-file.txt');
  runGit('commit', '-q', '-m', 'initial commit');

  for (let c = 1; c <= 12; c += 1) {
    fs.appendFileSync(filePath, `commit-entry-${c}: multi-screen history line\n`, 'utf8');
    runGit('add', 'big-file.txt');
    runGit('commit', '-q', '-m', `commit ${c}: add history entry ${c}`);
  }

  // Create a 140-line multi-screen unstaged diff (guaranteed > 24 rows).
  const modifiedLines = initialLines.map((line, i) => `${line} -> updated-${i + 1}`);
  fs.writeFileSync(filePath, `${modifiedLines.join('\n')}\n`, 'utf8');
  return repoDir;
}

function createCanaryPagerBin(rootDir: string): { binDir: string; sentinelPath: string } {
  const binDir = path.join(rootDir, 'canary-bin');
  const sentinelPath = path.join(rootDir, 'pager-invoked.sentinel');
  fs.mkdirSync(binDir, { recursive: true });
  const script = `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(sentinelPath)}, process.argv[1] + '\\n');\nsetTimeout(() => {}, 30000);\n`;
  for (const name of ['pager', 'less', 'more']) {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, script, { mode: 0o755 });
  }
  return { binDir, sentinelPath };
}

describe('headless non-interactive pager defaults & isolated .gitconfig', () => {
  it('applyHeadlessPagerEnvInPlace overrides interactive pagers while preserving non-interactive sinks and developer toolchain vars', () => {
    assert.equal(isNonInteractivePagerValue('cat'), true);
    assert.equal(isNonInteractivePagerValue('/bin/cat'), true);
    assert.equal(isNonInteractivePagerValue('/usr/bin/cat'), true);
    assert.equal(isNonInteractivePagerValue('true'), true);
    assert.equal(isNonInteractivePagerValue(':'), true);
    assert.equal(isNonInteractivePagerValue('less'), false);
    assert.equal(isNonInteractivePagerValue('less -FRX'), false);
    assert.equal(isNonInteractivePagerValue('/usr/bin/pager'), false);
    assert.equal(isNonInteractivePagerValue('more'), false);
    assert.equal(isNonInteractivePagerValue('delta'), false);
    assert.equal(isNonInteractivePagerValue(''), false);

    const env = withHeadlessPagerEnv({
      PATH: '/usr/bin:/bin',
      CARGO_HOME: '/custom/cargo',
      XDG_CACHE_HOME: '/custom/xdg-cache',
      PAGER: 'less -R',
      GIT_PAGER: '/usr/bin/pager',
      GH_PAGER: 'more',
      manpager: 'nvim +Man!',
      SYSTEMD_PAGER: '   ',
    });

    for (const [key, expected] of Object.entries(HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS)) {
      assert.equal(env[key], expected, `expected ${key}=${expected}`);
    }
    assert.equal('manpager' in env, false, 'interactive lowercase pager key must be normalized to uppercase cat');
    assert.equal(env.CARGO_HOME, '/custom/cargo', 'must preserve developer toolchain vars');
    assert.equal(env.XDG_CACHE_HOME, '/custom/xdg-cache', 'must preserve XDG vars');

    // Explicit non-interactive sinks and explicit GIT_TERMINAL_PROMPT remain intact without case duplication.
    const preserved = applyHeadlessPagerEnvInPlace({
      GIT_PAGER: '/bin/cat',
      PAGER: 'true',
      git_terminal_prompt: '1',
    });
    assert.equal(preserved.GIT_PAGER, '/bin/cat');
    assert.equal(preserved.PAGER, 'true');
    assert.equal(preserved.GH_PAGER, 'cat');
    assert.equal(preserved.MANPAGER, 'cat');
    assert.equal(preserved.SYSTEMD_PAGER, 'cat');
    assert.equal(preserved.git_terminal_prompt, '1');
    assert.equal('GIT_TERMINAL_PROMPT' in preserved, false);
  });

  it('mergeIsolatedGitConfigContent preserves existing settings, overrides interactive core.pager, and is idempotent', () => {
    assert.equal(mergeIsolatedGitConfigContent(null), '[core]\n\tpager = cat\n');
    assert.equal(mergeIsolatedGitConfigContent('   \n'), '[core]\n\tpager = cat\n');

    const withUser = '[user]\n\tname = Worker Bot\n\temail = bot@example.invalid\n[core]\n\tautocrlf = false\n';
    const mergedUser = mergeIsolatedGitConfigContent(withUser);
    assert.ok(mergedUser.includes('name = Worker Bot'));
    assert.ok(mergedUser.includes('autocrlf = false'));
    assert.ok(mergedUser.includes('[core]\n\tpager = cat\n'));
    // Second merge is a strict no-op.
    assert.equal(mergeIsolatedGitConfigContent(mergedUser), mergedUser);

    const withInteractivePager = '[user]\n\tname = Seed User\n[core]\n\tpager = less -FRX\n';
    const mergedInteractive = mergeIsolatedGitConfigContent(withInteractivePager);
    assert.notEqual(mergedInteractive, withInteractivePager);
    assert.equal(mergeIsolatedGitConfigContent(mergedInteractive), mergedInteractive);

    // Real git config parsing confirms both preserved keys and final core.pager = cat.
    if (hasBinary('git')) {
      const tmp = makeTmpDir('leaf-gitconfig-merge-');
      try {
        const cfgFile = path.join(tmp, '.gitconfig');
        fs.writeFileSync(cfgFile, mergedInteractive, 'utf8');
        const pagerRes = spawnSync('git', ['config', '--file', cfgFile, '--get', 'core.pager'], { encoding: 'utf8' });
        assert.equal(pagerRes.status, 0, pagerRes.stderr);
        assert.equal(pagerRes.stdout.trim(), 'cat');
        const userRes = spawnSync('git', ['config', '--file', cfgFile, '--get', 'user.name'], { encoding: 'utf8' });
        assert.equal(userRes.status, 0, userRes.stderr);
        assert.equal(userRes.stdout.trim(), 'Seed User');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it('ensureIsolatedHomeGitConfig refuses host HOME and symlinks while seeding isolated homes idempotently', async () => {
    const tmp = makeTmpDir('leaf-gitconfig-guard-');
    try {
      const fakeHostHome = path.join(tmp, 'host-home');
      const isolatedHome = path.join(tmp, 'isolated-home');
      const symlinkTarget = path.join(tmp, 'outside.gitconfig');
      fs.mkdirSync(fakeHostHome, { recursive: true });
      fs.mkdirSync(isolatedHome, { recursive: true });
      fs.writeFileSync(path.join(fakeHostHome, '.gitconfig'), '[core]\n\tpager = less\n', 'utf8');
      fs.writeFileSync(symlinkTarget, '[user]\n\tname = Outside\n', 'utf8');

      // Refuses host HOME and never mutates host ~/.gitconfig.
      const hostRes = await ensureIsolatedHomeGitConfig(fakeHostHome, {
        baseEnv: { HOME: fakeHostHome },
      });
      assert.equal(hostRes.applied, false);
      assert.equal(hostRes.skippedReason, 'host_home_refused');
      assert.equal(fs.readFileSync(path.join(fakeHostHome, '.gitconfig'), 'utf8'), '[core]\n\tpager = less\n');

      // Seeds isolated home cleanly and is idempotent on re-run.
      const first = await ensureIsolatedHomeGitConfig(isolatedHome, { baseEnv: { HOME: fakeHostHome } });
      assert.equal(first.applied, true);
      assert.equal(first.written, true);
      assert.equal(fs.readFileSync(path.join(isolatedHome, '.gitconfig'), 'utf8'), '[core]\n\tpager = cat\n');

      const second = await ensureIsolatedHomeGitConfig(isolatedHome, { baseEnv: { HOME: fakeHostHome } });
      assert.equal(second.applied, true);
      assert.equal(second.written, false);

      // Refuses symlinked .gitconfig inside isolated home.
      if (process.platform !== 'win32') {
        const symHome = path.join(tmp, 'sym-home');
        fs.mkdirSync(symHome, { recursive: true });
        fs.symlinkSync(symlinkTarget, path.join(symHome, '.gitconfig'));
        const symRes = await ensureIsolatedHomeGitConfig(symHome, { baseEnv: { HOME: fakeHostHome } });
        assert.equal(symRes.applied, false);
        assert.equal(symRes.skippedReason, 'symlink_or_non_file');
        assert.equal(fs.readFileSync(symlinkTarget, 'utf8'), '[user]\n\tname = Outside\n');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('harness env builders (prepareOarChildEnv, prepareStreamJsonDriverEnv, LocalProcessSpawner, leaf-oar-launcher-runtime.mjs) enforce non-interactive pager defaults', async () => {
    const tmp = makeTmpDir('leaf-harness-pager-env-');
    try {
      const hostileEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: path.join(tmp, 'fake-host'),
        CARGO_HOME: path.join(tmp, 'cargo'),
        PAGER: 'less -R',
        GIT_PAGER: '/usr/bin/pager',
        GH_PAGER: 'more',
        MANPAGER: 'less',
        SYSTEMD_PAGER: 'less',
      };

      const oarPrepared = await prepareOarChildEnv({
        driverId: 'oar-agy',
        cwd: tmp,
        baseEnv: hostileEnv,
      });
      try {
        for (const key of HEADLESS_PAGER_ENV_KEYS) {
          assert.equal(oarPrepared.env[key], 'cat', `prepareOarChildEnv must set ${key}=cat`);
        }
        assert.equal(oarPrepared.env.GIT_TERMINAL_PROMPT, '0');
        assert.equal(oarPrepared.env.CARGO_HOME, hostileEnv.CARGO_HOME);
      } finally {
        await oarPrepared.cleanup();
      }

      const streamPrepared = await prepareStreamJsonDriverEnv({
        defaultEnv: hostileEnv,
        options: { cwd: tmp },
      });
      for (const key of HEADLESS_PAGER_ENV_KEYS) {
        assert.equal(streamPrepared.childEnv[key], 'cat', `prepareStreamJsonDriverEnv must set ${key}=cat`);
      }
      assert.equal(streamPrepared.childEnv.GIT_TERMINAL_PROMPT, '0');
      const turnEnv = streamPrepared.resolveTurnEnv({ PAGER: 'less', GIT_PAGER: 'delta' });
      assert.equal(turnEnv.PAGER, 'cat');
      assert.equal(turnEnv.GIT_PAGER, 'cat');
      assert.equal(turnEnv.GIT_TERMINAL_PROMPT, '0');

      // LocalProcessSpawner enforces pager defaults even when caller passes hostile pager env directly.
      const spawner = new LocalProcessSpawner();
      const spawned = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({GIT_PAGER:process.env.GIT_PAGER,PAGER:process.env.PAGER,GH_PAGER:process.env.GH_PAGER,MANPAGER:process.env.MANPAGER,SYSTEMD_PAGER:process.env.SYSTEMD_PAGER,GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT}))'],
        cwd: tmp,
        env: hostileEnv,
      });
      let stdout = '';
      spawned.child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
      const exitCode = await new Promise<number | null>((resolve) => {
        spawned.child.once('close', (code) => resolve(code));
      });
      await spawned.cleanup();
      assert.equal(exitCode, 0);
      assert.deepEqual(JSON.parse(stdout.trim()), HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS);

      // leaf-oar-launcher-runtime.mjs enforces pager defaults right before spawning target binary.
      const specPath = path.join(tmp, 'spec.json');
      fs.writeFileSync(
        specPath,
        JSON.stringify({
          targetBin: process.execPath,
          prefixArgs: ['-e', 'console.log(JSON.stringify({GIT_PAGER:process.env.GIT_PAGER,PAGER:process.env.PAGER,GH_PAGER:process.env.GH_PAGER,MANPAGER:process.env.MANPAGER,SYSTEMD_PAGER:process.env.SYSTEMD_PAGER,GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT}))'],
        }),
        'utf8',
      );
      const launcherRes = spawnSync(process.execPath, [LAUNCHER_RUNTIME_MJS], {
        cwd: tmp,
        env: { ...hostileEnv, [LEAF_OAR_ENVELOPE_SPEC_ENV]: specPath },
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(launcherRes.status, 0, launcherRes.stderr);
      assert.deepEqual(JSON.parse(launcherRes.stdout.trim()), HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('real PTY integration: git diff / git log / git diff --check complete in <2s without spawning pager under both harness env AND env -i isolated delegate-home', async (t) => {
    if (process.platform === 'win32' || !hasBinary('python3') || !hasBinary('git')) {
      t.skip('[PLATFORM_ONLY] POSIX PTY test requires python3 and git');
      return;
    }

    const tmp = makeTmpDir('leaf-pty-pager-int-');
    try {
      const repoDir = createMultiScreenGitRepo(tmp);
      const { binDir: canaryBin, sentinelPath } = createCanaryPagerBin(tmp);
      const basePath = `${canaryBin}:${process.env.PATH ?? '/usr/bin:/bin'}`;

      // 0. Negative baseline: confirm an unconfigured PTY git diff genuinely triggers the pager!
      const bareHome = path.join(tmp, 'bare-home');
      fs.mkdirSync(bareHome, { recursive: true });
      const baseline = runInRealPty(['git', 'diff'], {
        cwd: repoDir,
        env: {
          PATH: basePath,
          HOME: bareHome,
          GIT_CONFIG_NOSYSTEM: '1',
        },
        timeoutMs: 600,
      });
      assert.ok(
        baseline.timedOut || fs.existsSync(sentinelPath),
        `baseline PTY git diff must trigger pager (timedOut=${baseline.timedOut}, sentinel=${fs.existsSync(sentinelPath)})`,
      );
      fs.rmSync(sentinelPath, { force: true });

      // 1. Harness spawn env (prepareOarChildEnv with hostile host PAGER=less, GIT_PAGER=/usr/bin/pager)
      const oarEnv = await prepareOarChildEnv({
        driverId: 'oar-agy',
        cwd: repoDir,
        baseEnv: {
          PATH: basePath,
          HOME: bareHome,
          GIT_CONFIG_NOSYSTEM: '1',
          PAGER: 'less',
          GIT_PAGER: '/usr/bin/pager',
          GH_PAGER: 'less',
          MANPAGER: 'less',
          SYSTEMD_PAGER: 'less',
        },
      });
      try {
        for (const args of [['git', 'diff'], ['git', 'log'], ['git', 'diff', '--check']] as const) {
          const res = runInRealPty(args, { cwd: repoDir, env: oarEnv.env, timeoutMs: 2_000 });
          assert.equal(res.timedOut, false, `${args.join(' ')} must not hang in PTY under harness env`);
          assert.equal(res.exitCode, 0, `${args.join(' ')} exitCode=${res.exitCode} output=${res.output.slice(0, 300)}`);
          assert.ok(res.elapsedMs < 2_000, `${args.join(' ')} took ${res.elapsedMs}ms (>= 2000ms)`);
          assert.equal(fs.existsSync(sentinelPath), false, `${args.join(' ')} must never invoke canary pager`);
        }
        const diffCheck = runInRealPty(['git', 'diff'], { cwd: repoDir, env: oarEnv.env, timeoutMs: 2_000 });
        assert.ok(diffCheck.output.includes('updated-140'), 'full multi-screen diff must flush through cat');
      } finally {
        await oarEnv.cleanup();
      }

      // 2. Isolated delegate-homes (both ephemeral and persistent) under `env -i PATH=... HOME=$delegateHome`:
      //    Zero GIT_PAGER/PAGER env vars — relies solely on seeded `$delegateHome/.gitconfig`!
      const fakeHostHome = path.join(tmp, 'host-untouched');
      fs.mkdirSync(fakeHostHome, { recursive: true });
      fs.writeFileSync(path.join(fakeHostHome, '.gitconfig'), '[core]\n\tpager = less\n', 'utf8');

      const ephemeralHome = await prepareSeededHome({
        mode: 'ephemeral',
        ephemeralRootDir: path.join(tmp, 'ephemeral-homes'),
        baseEnv: { HOME: fakeHostHome },
      });
      const persistentHome = await prepareSeededHome({
        mode: 'persistent',
        persistentRootDir: path.join(tmp, 'delegate-homes'),
        slotId: 'slot-pty',
        actorId: 'worker-pty',
        baseEnv: { HOME: fakeHostHome },
      });
      try {
        // Host ~/.gitconfig must never be touched.
        assert.equal(fs.readFileSync(path.join(fakeHostHome, '.gitconfig'), 'utf8'), '[core]\n\tpager = less\n');

        for (const handle of [ephemeralHome, persistentHome]) {
          assert.equal(handle.seededFiles, 0, 'managed .gitconfig must not inflate seededFiles');
          assert.ok(
            fs.readFileSync(path.join(handle.homeDir, '.gitconfig'), 'utf8').includes('pager = cat'),
            `${handle.mode} delegate-home must seed core.pager = cat`,
          );

          // Exact `env -i PATH=... HOME=$delegateHome` minimal env with zero pager env vars!
          const strippedEnv: NodeJS.ProcessEnv = {
            PATH: basePath,
            HOME: handle.homeDir,
            GIT_CONFIG_NOSYSTEM: '1',
          };
          for (const args of [['git', 'diff'], ['git', 'log'], ['git', 'diff', '--check']] as const) {
            const res = runInRealPty(args, { cwd: repoDir, env: strippedEnv, timeoutMs: 2_000 });
            assert.equal(res.timedOut, false, `${handle.mode} ${args.join(' ')} must not hang in PTY under env -i`);
            assert.equal(res.exitCode, 0, `${handle.mode} ${args.join(' ')} failed: ${res.output.slice(0, 300)}`);
            assert.ok(res.elapsedMs < 2_000, `${handle.mode} ${args.join(' ')} took ${res.elapsedMs}ms (>= 2000ms)`);
            assert.equal(fs.existsSync(sentinelPath), false, `${handle.mode} ${args.join(' ')} must never spawn pager`);
          }
          const logRes = runInRealPty(['git', 'log'], { cwd: repoDir, env: strippedEnv, timeoutMs: 2_000 });
          assert.ok(logRes.output.includes('initial commit'), `${handle.mode} git log must output full history`);
        }
      } finally {
        await ephemeralHome.cleanup();
        await persistentHome.cleanup();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

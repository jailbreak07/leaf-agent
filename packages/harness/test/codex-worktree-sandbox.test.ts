import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  OarCodexDriver,
  TemplateCliDriver,
  buildCliProviderArgs,
  buildCodexCliArgs,
  createHarnessSession,
  resolveCodexWorktreeWritableRoots,
  resolveCodexWritableRoots,
  resolveHarnessExecutionPlan,
  type ExternalOarModule,
  type ProcessSpawnRequest,
  type ProcessSpawner,
} from '../src/index.ts';
import { createCapturingSpawner } from './_test-helpers.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Test',
      GIT_AUTHOR_EMAIL: 'leaf-test@example.com',
      GIT_COMMITTER_NAME: 'Leaf Test',
      GIT_COMMITTER_EMAIL: 'leaf-test@example.com',
    },
  }).trim();
}

function createFakeGitRepoWithWorktree(baseDir: string, branchName: string): {
  mainRepo: string;
  worktreeDir: string;
  wtGitDir: string;
  commonDir: string;
} {
  const mainRepo = path.join(baseDir, 'main-repo');
  const worktreeDir = path.join(baseDir, 'wt-worker');
  fs.mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, ['init', '-b', 'main']);
  git(mainRepo, ['config', 'user.email', 'test@example.com']);
  git(mainRepo, ['config', 'user.name', 'Test User']);
  fs.writeFileSync(path.join(mainRepo, 'README.md'), 'hello\n', 'utf8');
  git(mainRepo, ['add', 'README.md']);
  git(mainRepo, ['commit', '-m', 'init']);
  git(mainRepo, ['worktree', 'add', '-b', branchName, worktreeDir]);

  const dotGitText = fs.readFileSync(path.join(worktreeDir, '.git'), 'utf8');
  const m = /^gitdir:\s*(.+)$/m.exec(dotGitText);
  assert.ok(m?.[1], 'expected gitdir pointer in worktree .git');
  const wtGitDir = fs.realpathSync(path.resolve(worktreeDir, m[1].trim()));
  const commonDir = fs.realpathSync(path.join(mainRepo, '.git'));
  return { mainRepo: fs.realpathSync(mainRepo), worktreeDir: fs.realpathSync(worktreeDir), wtGitDir, commonDir };
}

function createFakeSpawner(): { spawner: ProcessSpawner; spawns: ProcessSpawnRequest[] } {
  return createCapturingSpawner(
    [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr-wt-1' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }),
      JSON.stringify({ type: 'turn.completed', final_response: 'ok' }),
    ],
    { onStdinFinish: true },
  );
}

describe('Codex linked-worktree minimal writable_roots sandbox whitelist', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves ONLY verified worktree gitdir + objects + exclusive per-worker ref/log dirs and rejects forged/standalone/top-level/shared refs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-codex-wt-wt-'));
    tempDirs.push(tmp);

    const { mainRepo, worktreeDir, wtGitDir, commonDir } = createFakeGitRepoWithWorktree(tmp, 'leaf/del-model-1/head');
    const nestedSubdir = path.join(worktreeDir, 'packages', 'sub');
    fs.mkdirSync(nestedSubdir, { recursive: true });

    const expectedRoots = [
      wtGitDir,
      path.join(commonDir, 'objects'),
      path.join(commonDir, 'refs', 'heads', 'leaf', 'del-model-1'),
      path.join(commonDir, 'logs', 'refs', 'heads', 'leaf', 'del-model-1'),
    ];
    assert.deepEqual(resolveCodexWorktreeWritableRoots(worktreeDir), expectedRoots);
    assert.deepEqual(resolveCodexWorktreeWritableRoots(nestedSubdir), expectedRoots);

    // Must NEVER expose main repo working tree, main .git root, hooks, config, refs/heads, or shared refs/heads/leaf
    assert.equal(expectedRoots.includes(mainRepo), false);
    assert.equal(expectedRoots.includes(commonDir), false);
    assert.equal(expectedRoots.includes(path.join(commonDir, 'refs', 'heads')), false);
    assert.equal(expectedRoots.includes(path.join(commonDir, 'refs', 'heads', 'leaf')), false);

    // Standalone repo (.git directory) and non-git dir return []
    assert.deepEqual(resolveCodexWorktreeWritableRoots(mainRepo), []);
    const nonGitDir = path.join(tmp, 'non-git');
    fs.mkdirSync(nonGitDir, { recursive: true });
    assert.deepEqual(resolveCodexWorktreeWritableRoots(nonGitDir), []);

    // Forged .git pointer pointing at real wtGitDir (back-pointer mismatch) MUST fail closed to []
    const forgedDir = path.join(tmp, 'forged-wt');
    fs.mkdirSync(forgedDir, { recursive: true });
    fs.writeFileSync(path.join(forgedDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
    assert.deepEqual(resolveCodexWorktreeWritableRoots(forgedDir), []);

    // Symlinked .git file MUST fail closed to []
    const symlinkDir = path.join(tmp, 'symlink-wt');
    fs.mkdirSync(symlinkDir, { recursive: true });
    fs.symlinkSync(path.join(worktreeDir, '.git'), path.join(symlinkDir, '.git'));
    assert.deepEqual(resolveCodexWorktreeWritableRoots(symlinkDir), []);

    // Top-level branch (direct child of refs/heads) must NOT expose refs/heads root (protects refs/heads/main)
    const topLevelWt = path.join(tmp, 'wt-top');
    git(mainRepo, ['worktree', 'add', '-b', 'top-branch', topLevelWt]);
    const topGitDir = fs.realpathSync(
      path.resolve(topLevelWt, fs.readFileSync(path.join(topLevelWt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()),
    );
    const topRoots = resolveCodexWorktreeWritableRoots(topLevelWt);
    assert.deepEqual(topRoots, [topGitDir, path.join(commonDir, 'objects')]);
    assert.equal(topRoots.includes(path.join(commonDir, 'refs', 'heads')), false);

    // Legacy flat `leaf/<worker>` branch MUST NOT expose shared `refs/heads/leaf` or `logs/refs/heads/leaf`
    const flatLeafWt = path.join(tmp, 'wt-flat-leaf');
    git(mainRepo, ['worktree', 'add', '-b', 'leaf/flat-legacy', flatLeafWt]);
    const flatGitDir = fs.realpathSync(
      path.resolve(flatLeafWt, fs.readFileSync(path.join(flatLeafWt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()),
    );
    const flatRoots = resolveCodexWorktreeWritableRoots(flatLeafWt);
    assert.deepEqual(flatRoots, [flatGitDir, path.join(commonDir, 'objects')]);
    assert.equal(flatRoots.includes(path.join(commonDir, 'refs', 'heads', 'leaf')), false);
    assert.equal(flatRoots.includes(path.join(commonDir, 'logs', 'refs', 'heads', 'leaf')), false);

    // Shared depth-2 dir (`leaf/shared-ns/a` with sibling `leaf/shared-ns/b`) MUST fail closed
    const sharedNsWt = path.join(tmp, 'wt-shared-ns');
    git(mainRepo, ['branch', 'leaf/shared-ns/sibling']);
    git(mainRepo, ['worktree', 'add', '-b', 'leaf/shared-ns/own', sharedNsWt]);
    const sharedGitDir = fs.realpathSync(
      path.resolve(sharedNsWt, fs.readFileSync(path.join(sharedNsWt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()),
    );
    assert.deepEqual(resolveCodexWorktreeWritableRoots(sharedNsWt), [sharedGitDir, path.join(commonDir, 'objects')]);

    // Fresh exclusive worktree after `git pack-refs --all --prune` (and pruned log dir) before first launch
    // MUST still recreate & expose its exclusive ref + log writable_roots, while packed shared sibling stays fail-closed
    const packedExclWt = path.join(tmp, 'wt-packed-excl');
    git(mainRepo, ['worktree', 'add', '-b', 'leaf/del-model-packed/head', packedExclWt]);
    const packedExclGitDir = fs.realpathSync(
      path.resolve(packedExclWt, fs.readFileSync(path.join(packedExclWt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()),
    );
    git(mainRepo, ['pack-refs', '--all', '--prune']);
    const packedRefDir = path.join(commonDir, 'refs', 'heads', 'leaf', 'del-model-packed');
    const packedLogDir = path.join(commonDir, 'logs', 'refs', 'heads', 'leaf', 'del-model-packed');
    fs.rmSync(packedLogDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(packedRefDir), false, 'pack-refs --all --prune should have pruned exclusive ref dir');
    assert.equal(fs.existsSync(packedLogDir), false, 'log dir should be absent before resolve');
    assert.deepEqual(resolveCodexWorktreeWritableRoots(packedExclWt), [
      packedExclGitDir,
      path.join(commonDir, 'objects'),
      packedRefDir,
      packedLogDir,
    ]);
    assert.equal(fs.existsSync(path.join(commonDir, 'refs', 'heads', 'leaf', 'shared-ns')), false);
    assert.deepEqual(resolveCodexWorktreeWritableRoots(sharedNsWt), [sharedGitDir, path.join(commonDir, 'objects')]);
    assert.equal(
      fs.existsSync(path.join(commonDir, 'refs', 'heads', 'leaf', 'shared-ns')),
      false,
      'packed shared depth-2 dir must fail closed without creating directory',
    );

    // leaf-pinned-head pointing to main (denied) prevents exposing refs/heads even if HEAD is valid
    fs.writeFileSync(path.join(wtGitDir, 'leaf-pinned-head'), 'refs/heads/main\n', 'utf8');
    const pinnedDeniedRoots = resolveCodexWorktreeWritableRoots(worktreeDir);
    assert.deepEqual(pinnedDeniedRoots, [wtGitDir, path.join(commonDir, 'objects')]);
  });

  it('restores only the pinned ref and reflog with Codex mountpoints left by a prior turn', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-codex-mountpoint-'));
    tempDirs.push(tmp);
    const branch = 'leaf/del-model-1/head';
    const { mainRepo, worktreeDir, wtGitDir, commonDir } = createFakeGitRepoWithWorktree(tmp, branch);
    git(mainRepo, ['branch', 'leaf/sibling/head']);
    fs.writeFileSync(path.join(wtGitDir, 'leaf-pinned-head'), `refs/heads/${branch}\n`);
    const base = [wtGitDir, path.join(commonDir, 'objects')];
    const refs = path.join(commonDir, 'refs', 'heads', 'leaf', 'del-model-1');
    const logs = path.join(commonDir, 'logs', 'refs', 'heads', 'leaf', 'del-model-1');
    const expected = [...base, refs, logs];
    assert.deepEqual(resolveCodexWorktreeWritableRoots(worktreeDir), expected);
    for (const root of [refs, logs]) {
      for (const name of ['.git', '.agents', '.codex', '.aws']) fs.mkdirSync(path.join(root, name));
    }
    assert.deepEqual(resolveCodexWorktreeWritableRoots(worktreeDir), expected);
    fs.writeFileSync(path.join(logs, '.aws', 'unexpected'), '');
    assert.deepEqual(resolveCodexWorktreeWritableRoots(worktreeDir), [...base, refs]);
    fs.mkdirSync(path.join(refs, '.unknown'));
    assert.deepEqual(resolveCodexWorktreeWritableRoots(worktreeDir), base);
  });

  it('injects writable_roots across Codex CLI planning, cli-template, and OarCodexDriver ONLY in workspace_write', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-codex-wt-drivers-'));
    tempDirs.push(tmp);
    const { worktreeDir, wtGitDir, commonDir } = createFakeGitRepoWithWorktree(tmp, 'leaf/del-model-2/head');
    const expectedRoots = [
      wtGitDir,
      path.join(commonDir, 'objects'),
      path.join(commonDir, 'refs', 'heads', 'leaf', 'del-model-2'),
      path.join(commonDir, 'logs', 'refs', 'heads', 'leaf', 'del-model-2'),
    ];
    const expectedConfigArg = `sandbox_workspace_write.writable_roots=${JSON.stringify(expectedRoots)}`;

    // 1. buildCodexCliArgs: workspace_write injects; read_only & full_access do NOT; explicit --add-dir/writable_roots wins
    const wsArgs = buildCodexCliArgs({ sandboxMode: 'workspace_write', cwd: worktreeDir });
    assert.ok(wsArgs.includes(expectedConfigArg), `expected writable_roots in ${JSON.stringify(wsArgs)}`);

    const roArgs = buildCodexCliArgs({ sandboxMode: 'read_only', cwd: worktreeDir });
    assert.equal(roArgs.some((a) => a.includes('writable_roots')), false, 'read_only MUST NEVER inject writable_roots');

    const fullArgs = buildCodexCliArgs({ sandboxMode: 'full_access', cwd: worktreeDir });
    assert.equal(fullArgs.some((a) => a.includes('writable_roots')), false);

    const explicitAddDir = buildCodexCliArgs({
      sandboxMode: 'workspace_write',
      cwd: worktreeDir,
      extraArgs: ['--add-dir', '/custom/dir'],
    });
    assert.equal(explicitAddDir.some((a) => a.includes('writable_roots')), false);

    // 2. buildCliProviderArgs (cli-template) forwards cwd to buildCodexCliArgs
    const codexSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'codex')!;
    const tplArgs = buildCliProviderArgs(codexSpec, {
      prompt: 'hi',
      cwd: worktreeDir,
      sandboxMode: 'workspace_write',
    });
    assert.ok(tplArgs.includes(expectedConfigArg));

    // 3. OarCodexDriver injects writable_roots in workspace_write and NEVER in read_only
    const seenLaunchArgs: Array<readonly string[] | undefined> = [];
    const fakeOarMod: ExternalOarModule = {
      defaultRuntimes: {
        get(id: string) {
          if (id !== 'codex') return undefined;
          return {
            id: 'codex',
            async session(_installation, options) {
              seenLaunchArgs.push(options.launchArgs as readonly string[] | undefined);
              return {
                id: 'thr-oar-wt-1',
                async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
                async queue() { throw new Error('unexpected queue'); },
                async abort() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
                rawEvents: () => () => {},
                async dispose() {},
              };
            },
          };
        },
      },
    };
    const oarDrv = new OarCodexDriver({ bin: process.execPath, externalOarLoader: async () => fakeOarMod });
    const spiWs = await oarDrv.open({ cwd: worktreeDir, sandboxMode: 'workspace_write' });
    await spiWs.dispose();
    const spiRo = await oarDrv.open({ cwd: worktreeDir, sandboxMode: 'read_only' });
    await spiRo.dispose();
    assert.ok(seenLaunchArgs[0]?.includes(expectedConfigArg));
    assert.equal(seenLaunchArgs[1]?.some((a) => a.includes('writable_roots')) ?? false, false);
  });

  it('real codex workspace-write sandbox succeeds on git add + git commit in a /var/tmp worktree while keeping main repo & sibling worktree RO', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] real Linux codex workspace-write probe runs on Linux');
      return;
    }
    try {
      execFileSync('codex', ['--version'], { stdio: 'ignore', timeout: 3_000 });
    } catch {
      t.skip('[CAPABILITY_SKIP] codex binary unavailable in test environment');
      return;
    }
    let varTmpRoot: string;
    try {
      varTmpRoot = fs.mkdtempSync(path.join('/var/tmp', 'leaf-codex-wt-real-'));
    } catch {
      t.skip('[CAPABILITY_SKIP] /var/tmp not writable');
      return;
    }
    tempDirs.push(varTmpRoot);

    const { mainRepo, worktreeDir, commonDir } = createFakeGitRepoWithWorktree(varTmpRoot, 'leaf/del-model-real/head');
    const siblingWt = path.join(varTmpRoot, 'wt-sibling');
    git(mainRepo, ['worktree', 'add', '-b', 'leaf/del-model-sib/head', siblingWt]);
    const siblingGitDir = fs.realpathSync(
      path.resolve(siblingWt, fs.readFileSync(path.join(siblingWt, '.git'), 'utf8').replace(/^gitdir:\s*/, '').trim()),
    );
    const codexHome = path.join(varTmpRoot, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });

    // Leave one empty Codex mountpoint in each directory before relaunch.
    for (const root of [commonDir, path.join(commonDir, 'logs')]) {
      fs.mkdirSync(path.join(root, 'refs', 'heads', 'leaf', 'del-model-real', '.codex'));
    }
    const roots = resolveCodexWorktreeWritableRoots(worktreeDir);
    assert.equal(roots.length, 4);

    const child = spawn(
      'codex',
      [
        'app-server',
        '-c', 'sandbox_mode="workspace-write"',
        '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
        '--listen', 'stdio://',
      ],
      { cwd: worktreeDir, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let buf = '';
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      }
    });
    const rpc = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await rpc(1, 'initialize', { clientInfo: { name: 'test', version: '0.0.0' }, capabilities: { experimentalApi: true } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
      const thr = await rpc(2, 'thread/start', { cwd: worktreeDir, approvalPolicy: 'never' });
      const sandboxPolicy = (thr.result as Record<string, unknown>).sandbox as Record<string, unknown>;

      const addCommit = await rpc(3, 'command/exec', {
        command: ['sh', '-c', 'echo "committed" >> README.md && git add README.md && git commit -m "worktree commit"'],
        cwd: worktreeDir,
        sandboxPolicy,
      });
      assert.equal((addCommit.result as { exitCode: number }).exitCode, 0, JSON.stringify(addCommit));

      // Main repo working tree, .git/config, refs/heads/main, and sibling worktree gitdir MUST stay RO
      for (const [idx, cmd] of [
        `touch "${path.join(mainRepo, 'escape.txt')}"`,
        `echo x >> "${path.join(mainRepo, '.git', 'config')}"`,
        `echo deadbeef > "${path.join(mainRepo, '.git', 'refs', 'heads', 'main')}"`,
        `touch "${path.join(commonDir, 'refs', 'heads', 'leaf', 'del-model-sib', 'head.lock')}"`,
        `touch "${path.join(siblingGitDir, 'escape-sib')}"`,
      ].entries()) {
        const res = await rpc(10 + idx, 'command/exec', {
          command: ['sh', '-c', cmd],
          cwd: worktreeDir,
          sandboxPolicy,
        });
        const out = res.result as { exitCode: number; stderr: string };
        assert.notEqual(out.exitCode, 0, `expected RO denial for ${cmd}`);
        assert.match(out.stderr, /Read-only file system/i);
      }
    } finally {
      child.kill('SIGKILL');
    }
  });
});

function parseWritableRootsFromArgs(args: readonly string[] | undefined): string[] | null {
  if (!args) return null;
  const prefix = 'sandbox_workspace_write.writable_roots=';
  const hit = args.find((a) => a.startsWith(prefix));
  if (!hit) return null;
  return JSON.parse(hit.slice(prefix.length)) as string[];
}

function createFakeOarCodexModule(seenLaunchArgs: Array<readonly string[] | undefined>): ExternalOarModule {
  return {
    defaultRuntimes: {
      get(id: string) {
        if (id !== 'codex') return undefined;
        return {
          id: 'codex',
          async session(_installation, options) {
            seenLaunchArgs.push(options.launchArgs as readonly string[] | undefined);
            return {
              id: 'thr-oar-deliv',
              async prompt() {
                return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } };
              },
              async queue() {
                throw new Error('unexpected queue');
              },
              async abort() {
                return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } };
              },
              rawEvents: () => () => {},
              async dispose() {},
            };
          },
        };
      },
    },
  };
}

describe('Codex additionalWritableDirs & LEAF_DELIVERABLES_DIR propagation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTmpRoot(prefix: string): string {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  it('resolveCodexWritableRoots combines worktree roots, additionalWritableDirs, and issue-scoped LEAF_DELIVERABLES_DIR with dedup & fail-closed validation', () => {
    const tmp = makeTmpRoot('leaf-codex-deliv-roots-');
    const { worktreeDir, wtGitDir } = createFakeGitRepoWithWorktree(tmp, 'leaf/del-model-deliv');
    const wtRoots = resolveCodexWorktreeWritableRoots(worktreeDir);
    assert.ok(wtRoots.length >= 2);

    const workspaceDir = path.join(tmp, 'master-work');
    const deliverablesDir = path.join(workspaceDir, 'deliverables', 'I201');
    const extraDir = path.join(tmp, 'extra-output');
    const regularFile = path.join(tmp, 'not-a-dir.txt');
    const symlinkLeaf = path.join(tmp, 'sym-deliverables');
    const symParent = path.join(tmp, 'sym-parent');
    const sshDir = path.join(tmp, '.ssh');
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(regularFile, 'file', 'utf8');
    fs.symlinkSync(deliverablesDir, symlinkLeaf);
    fs.symlinkSync(workspaceDir, symParent);

    // Combines worktree roots + additionalWritableDirs + LEAF_DELIVERABLES_DIR, deduplicating
    // trailing slashes, dot segments, overlaps with worktreeRoots, and overlaps with env.
    const combined = resolveCodexWritableRoots({
      cwd: worktreeDir,
      additionalWritableDirs: [
        deliverablesDir,
        `${deliverablesDir}${path.sep}`,
        `${deliverablesDir}${path.sep}.${path.sep}`,
        wtGitDir,
        extraDir,
        extraDir,
      ],
      env: { LEAF_DELIVERABLES_DIR: `${deliverablesDir}${path.sep}` },
    });
    assert.deepEqual(combined, [...wtRoots, deliverablesDir, extraDir]);

    // Works without a git worktree (standalone cwd or undefined cwd)
    const standalone = resolveCodexWritableRoots({
      cwd: workspaceDir,
      additionalWritableDirs: [extraDir, `${extraDir}/`],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.deepEqual(standalone, [extraDir, deliverablesDir]);

    const noCwd = resolveCodexWritableRoots({
      additionalWritableDirs: [extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.deepEqual(noCwd, [extraDir, deliverablesDir]);

    // Security fail-closed: rejects forbidden roots, system paths, host home, sensitive paths,
    // relative paths, traversals, NUL bytes, non-existent dirs, regular files, and symlinks
    const fakeHome = path.join(tmp, 'fake-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const rejectedAdditional = resolveCodexWritableRoots({
      hostHomeDir: fakeHome,
      additionalWritableDirs: [
        '',
        '   ',
        '/',
        '/tmp',
        '/etc',
        '/usr',
        '/var/lib/leaf',
        fakeHome,
        sshDir,
        'relative/dir',
        `${tmp}/deliverables/../extra-output`,
        `${extraDir}\0bad`,
        path.join(tmp, 'does-not-exist'),
        regularFile,
        symlinkLeaf,
        path.join(symParent, 'deliverables', 'I201'),
      ],
    });
    assert.deepEqual(rejectedAdditional, []);

    // Security fail-closed for env.LEAF_DELIVERABLES_DIR: MUST match <baseDir>/deliverables/<Ixxxx>
    const nonIssueSubdir = path.join(workspaceDir, 'deliverables', 'not-an-issue');
    fs.mkdirSync(nonIssueSubdir, { recursive: true });
    for (const badEnvDir of [
      extraDir,
      path.join(workspaceDir, 'deliverables'),
      nonIssueSubdir,
      path.join(symParent, 'deliverables', 'I201'),
      symlinkLeaf,
      '/tmp/deliverables/I201',
      '/etc/foo/deliverables/I201',
      path.join(fakeHome, 'deliverables', 'I201'),
      path.join(workspaceDir, 'deliverables', 'I999'), // nonexistent
    ]) {
      assert.deepEqual(
        resolveCodexWritableRoots({
          hostHomeDir: fakeHome,
          env: { LEAF_DELIVERABLES_DIR: badEnvDir },
        }),
        [],
        `expected LEAF_DELIVERABLES_DIR=${badEnvDir} to be rejected`,
      );
    }
  });

  it('buildCodexCliArgs, cli-template, and resolveHarnessExecutionPlan propagate & deduplicate additionalWritableDirs in workspace_write and forbid in read_only/plan', async () => {
    const tmp = makeTmpRoot('leaf-codex-deliv-exec-');
    const { worktreeDir } = createFakeGitRepoWithWorktree(tmp, 'leaf/del-model-exec');
    const wtRoots = resolveCodexWorktreeWritableRoots(worktreeDir);
    const deliverablesDir = path.join(tmp, 'master-work', 'deliverables', 'I201');
    const extraDir = path.join(tmp, 'extra-writable');
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });

    // 1. buildCodexCliArgs: workspace_write merges + deduplicates worktreeRoots, additionalWritableDirs, and LEAF_DELIVERABLES_DIR
    const wsArgs = buildCodexCliArgs({
      sandboxMode: 'workspace_write',
      cwd: worktreeDir,
      additionalWritableDirs: [deliverablesDir, `${deliverablesDir}/`, extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.deepEqual(parseWritableRootsFromArgs(wsArgs), [...wtRoots, deliverablesDir, extraDir]);

    // 1b. buildCodexCliArgs: works even when cwd is NOT a git worktree
    const nonGitDir = path.join(tmp, 'plain-cwd');
    fs.mkdirSync(nonGitDir, { recursive: true });
    const plainWsArgs = buildCodexCliArgs({
      sandboxMode: 'workspace_write',
      cwd: nonGitDir,
      additionalWritableDirs: [extraDir, extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.deepEqual(parseWritableRootsFromArgs(plainWsArgs), [extraDir, deliverablesDir]);

    // 2. buildCodexCliArgs: read_only & plan MUST NEVER expose additionalWritableDirs or LEAF_DELIVERABLES_DIR
    const roArgs = buildCodexCliArgs({
      sandboxMode: 'read_only',
      cwd: worktreeDir,
      additionalWritableDirs: [deliverablesDir, extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
      baseArgs: ['exec', '--json', '--add-dir', deliverablesDir, '-'],
      extraArgs: ['--add-dir', extraDir, '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([deliverablesDir])}`],
    });
    assert.equal(roArgs.some((a) => a.includes('writable_roots')), false, JSON.stringify(roArgs));
    assert.equal(roArgs.includes('--add-dir'), false, JSON.stringify(roArgs));
    assert.equal(roArgs.some((a) => a.startsWith('--add-dir=')), false, JSON.stringify(roArgs));
    assert.equal(roArgs[roArgs.indexOf('--sandbox') + 1], 'read-only', JSON.stringify(roArgs));

    const planArgs = buildCodexCliArgs({
      sandboxMode: 'workspace_write',
      interactionMode: 'plan',
      cwd: worktreeDir,
      additionalWritableDirs: [deliverablesDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.equal(planArgs.some((a) => a.includes('writable_roots')), false, JSON.stringify(planArgs));
    assert.equal(planArgs[planArgs.indexOf('--sandbox') + 1], 'read-only', JSON.stringify(planArgs));

    // 3. full_access does NOT inject workspace_write writable_roots
    const fullArgs = buildCodexCliArgs({
      sandboxMode: 'full_access',
      cwd: worktreeDir,
      additionalWritableDirs: [deliverablesDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.equal(fullArgs.some((a) => a.includes('writable_roots')), false, JSON.stringify(fullArgs));

    // 4. buildCliProviderArgs, resolveHarnessExecutionPlan (custom template), and TemplateCliDriver
    const codexSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'codex')!;
    const tplWsArgs = buildCliProviderArgs(codexSpec, {
      prompt: 'hi',
      cwd: worktreeDir,
      sandboxMode: 'workspace_write',
      additionalWritableDirs: [extraDir, extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.deepEqual(parseWritableRootsFromArgs(tplWsArgs), [...wtRoots, extraDir, deliverablesDir]);

    const tplRoArgs = buildCliProviderArgs(codexSpec, {
      prompt: 'hi',
      cwd: worktreeDir,
      sandboxMode: 'read_only',
      additionalWritableDirs: [extraDir, deliverablesDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    assert.equal(tplRoArgs.some((a) => a.includes('writable_roots')), false);

    const customPlanWs = resolveHarnessExecutionPlan({
      spec: codexSpec,
      prompt: 'hi',
      cwd: worktreeDir,
      sandboxMode: 'workspace_write',
      additionalWritableDirs: [extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
      hasCustomArgsTemplate: true,
    });
    assert.equal(customPlanWs.route, 'cli-template');
    assert.deepEqual(parseWritableRootsFromArgs(customPlanWs.args), [...wtRoots, extraDir, deliverablesDir]);

    const { spawner: tplSpawner, spawns: tplSpawns } = createFakeSpawner();
    const tplDrv = new TemplateCliDriver({ spec: codexSpec, defaultEnv: {} });
    const tplSpi = await tplDrv.open({
      cwd: worktreeDir,
      sandboxMode: 'workspace_write',
      additionalWritableDirs: [extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
      spawner: tplSpawner,
    });
    const tplSession = createHarnessSession(tplSpi, { cwd: worktreeDir });
    await tplSession.prompt({ inputId: 'p-tpl', text: 'deliver' });
    await tplSession.seal({ reason: 'close' });
    assert.equal(tplSpawns.length, 1);
    assert.deepEqual(parseWritableRootsFromArgs(tplSpawns[0]!.args), [...wtRoots, extraDir, deliverablesDir]);
  });

  it('OarCodexDriver propagates & deduplicates additionalWritableDirs and LEAF_DELIVERABLES_DIR (direct & launchWrapper) in workspace_write, blocks ambient leak, and forbids in read_only/plan', async () => {
    const tmp = makeTmpRoot('leaf-codex-deliv-oar-');
    const { worktreeDir } = createFakeGitRepoWithWorktree(tmp, 'leaf/del-model-oar');
    const wtRoots = resolveCodexWorktreeWritableRoots(worktreeDir);
    const deliverablesDir = path.join(tmp, 'master-work', 'deliverables', 'I201');
    const extraDir = path.join(tmp, 'extra-oar-dir');
    const nonGitDir = path.join(tmp, 'non-git-oar');
    fs.mkdirSync(deliverablesDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });

    const seenLaunchArgs: Array<readonly string[] | undefined> = [];
    const fakeOarMod = createFakeOarCodexModule(seenLaunchArgs);

    // 1. workspace_write with explicit additionalWritableDirs + overlapping LEAF_DELIVERABLES_DIR -> deduplicated
    const oarDrv = new OarCodexDriver({ bin: process.execPath, externalOarLoader: async () => fakeOarMod });
    const spiWs = await oarDrv.open({
      cwd: worktreeDir,
      sandboxMode: 'workspace_write',
      additionalWritableDirs: [deliverablesDir, `${deliverablesDir}/`, extraDir, extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    await spiWs.dispose();
    assert.deepEqual(parseWritableRootsFromArgs(seenLaunchArgs[0]), [...wtRoots, deliverablesDir, extraDir]);

    // 2. workspace_write with launchWrapper supplying LEAF_DELIVERABLES_DIR (execd SandboxProcessSpawner path, non-git cwd)
    const oarWithEmptyDefault = new OarCodexDriver({
      bin: process.execPath,
      defaultEnv: {},
      externalOarLoader: async () => fakeOarMod,
    });
    const spiWrapped = await oarWithEmptyDefault.open({
      cwd: nonGitDir,
      sandboxMode: 'workspace_write',
      launchWrapper: ({ targetBin, targetBaseArgs, cwd, env }) => ({
        bin: targetBin,
        prefixArgs: targetBaseArgs,
        cwd,
        env: { ...env, LEAF_DELIVERABLES_DIR: deliverablesDir },
        sandboxed: true,
      }),
    });
    await spiWrapped.dispose();
    assert.deepEqual(parseWritableRootsFromArgs(seenLaunchArgs[1]), [deliverablesDir]);

    // 3. Ambient process.env.LEAF_DELIVERABLES_DIR MUST NOT leak when caller omits defaultEnv/options.env/launchWrapper
    const prevAmbient = process.env.LEAF_DELIVERABLES_DIR;
    process.env.LEAF_DELIVERABLES_DIR = deliverablesDir;
    try {
      const spiAmbient = await oarDrv.open({
        cwd: nonGitDir,
        sandboxMode: 'workspace_write',
      });
      await spiAmbient.dispose();
      assert.equal(parseWritableRootsFromArgs(seenLaunchArgs[2]), null, 'ambient LEAF_DELIVERABLES_DIR must not leak');
    } finally {
      if (prevAmbient === undefined) delete process.env.LEAF_DELIVERABLES_DIR;
      else process.env.LEAF_DELIVERABLES_DIR = prevAmbient;
    }

    // 4. read_only & plan MUST NEVER inject writable_roots or --add-dir even with additionalWritableDirs,
    //    LEAF_DELIVERABLES_DIR (both options.env and launchWrapper env), and malicious extraArgs
    const spiRo = await oarDrv.open({
      cwd: worktreeDir,
      sandboxMode: 'read_only',
      additionalWritableDirs: [deliverablesDir, extraDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
      extraArgs: [
        '--add-dir',
        deliverablesDir,
        `--add-dir=${extraDir}`,
        '-c',
        `sandbox_workspace_write.writable_roots=${JSON.stringify([deliverablesDir])}`,
      ],
      launchWrapper: ({ targetBin, targetBaseArgs, cwd, env }) => ({
        bin: targetBin,
        prefixArgs: targetBaseArgs,
        cwd,
        env: { ...env, LEAF_DELIVERABLES_DIR: deliverablesDir },
        sandboxed: true,
      }),
    });
    await spiRo.dispose();
    assert.equal(seenLaunchArgs[3]?.some((a) => a.includes('writable_roots')) ?? false, false, JSON.stringify(seenLaunchArgs[3]));
    assert.equal(seenLaunchArgs[3]?.includes('--add-dir') ?? false, false, JSON.stringify(seenLaunchArgs[3]));
    assert.equal(seenLaunchArgs[3]?.some((a) => a.startsWith('--add-dir=')) ?? false, false, JSON.stringify(seenLaunchArgs[3]));

    const spiPlan = await oarDrv.open({
      cwd: worktreeDir,
      sandboxMode: 'workspace_write',
      interactionMode: 'plan',
      additionalWritableDirs: [deliverablesDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    await spiPlan.dispose();
    assert.equal(seenLaunchArgs[4]?.some((a) => a.includes('writable_roots')) ?? false, false, JSON.stringify(seenLaunchArgs[4]));

    // 5. full_access does NOT inject workspace_write writable_roots
    const spiFull = await oarDrv.open({
      cwd: worktreeDir,
      sandboxMode: 'full_access',
      additionalWritableDirs: [deliverablesDir],
      env: { LEAF_DELIVERABLES_DIR: deliverablesDir },
    });
    await spiFull.dispose();
    assert.equal(seenLaunchArgs[5]?.some((a) => a.includes('writable_roots')) ?? false, false, JSON.stringify(seenLaunchArgs[5]));
  });

  it('real codex workspace-write sandbox allows writing to issue deliverables dir alongside linked worktree while keeping sibling deliverables RO', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] real Linux codex workspace-write probe runs on Linux');
      return;
    }
    try {
      execFileSync('codex', ['--version'], { stdio: 'ignore', timeout: 3_000 });
    } catch {
      t.skip('[CAPABILITY_SKIP] codex binary unavailable in test environment');
      return;
    }
    let varTmpRoot: string;
    try {
      varTmpRoot = fs.realpathSync(fs.mkdtempSync(path.join('/var/tmp', 'leaf-codex-deliv-real-')));
    } catch {
      t.skip('[CAPABILITY_SKIP] /var/tmp not writable');
      return;
    }
    tempDirs.push(varTmpRoot);

    const { worktreeDir } = createFakeGitRepoWithWorktree(varTmpRoot, 'leaf/del-model-deliv-real');
    const deliverablesRoot = path.join(varTmpRoot, 'master-work', 'deliverables');
    const issueDir = path.join(deliverablesRoot, 'I201');
    const siblingIssueDir = path.join(deliverablesRoot, 'I999');
    const codexHome = path.join(varTmpRoot, 'codex-home');
    fs.mkdirSync(issueDir, { recursive: true });
    fs.mkdirSync(siblingIssueDir, { recursive: true });
    fs.mkdirSync(codexHome, { recursive: true });

    const roots = resolveCodexWritableRoots({
      cwd: worktreeDir,
      env: { LEAF_DELIVERABLES_DIR: issueDir },
    });
    assert.ok(roots.includes(issueDir), `expected ${issueDir} in ${JSON.stringify(roots)}`);

    const child = spawn(
      'codex',
      [
        'app-server',
        '-c', 'sandbox_mode="workspace-write"',
        '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`,
        '--listen', 'stdio://',
      ],
      { cwd: worktreeDir, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let buf = '';
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      }
    });
    const rpc = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await rpc(1, 'initialize', { clientInfo: { name: 'test', version: '0.0.0' }, capabilities: { experimentalApi: true } });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
      const thr = await rpc(2, 'thread/start', { cwd: worktreeDir, approvalPolicy: 'never' });
      const sandboxPolicy = (thr.result as Record<string, unknown>).sandbox as Record<string, unknown>;

      // Assigned deliverables/I201 dir is writable (test -w returns 0 and write succeeds)
      const writeDeliverable = await rpc(3, 'command/exec', {
        command: ['sh', '-c', `test -w "${issueDir}" && echo "report ok" > "${path.join(issueDir, 'report.md')}"`],
        cwd: worktreeDir,
        sandboxPolicy,
      });
      assert.equal((writeDeliverable.result as { exitCode: number }).exitCode, 0, JSON.stringify(writeDeliverable));
      assert.equal(fs.readFileSync(path.join(issueDir, 'report.md'), 'utf8').trim(), 'report ok');

      // Sibling deliverables/I999 and parent deliverables/ MUST stay RO
      for (const [idx, cmd] of [
        `touch "${path.join(siblingIssueDir, 'escape.txt')}"`,
        `touch "${path.join(deliverablesRoot, 'escape-parent.txt')}"`,
      ].entries()) {
        const res = await rpc(10 + idx, 'command/exec', {
          command: ['sh', '-c', cmd],
          cwd: worktreeDir,
          sandboxPolicy,
        });
        const out = res.result as { exitCode: number; stderr: string };
        assert.notEqual(out.exitCode, 0, `expected RO denial for ${cmd}`);
        assert.match(out.stderr, /Read-only file system/i);
      }
    } finally {
      child.kill('SIGKILL');
    }
  });
});

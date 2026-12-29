import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createWorkerCapabilityProxy, ROOT_ALLOWED_KERNEL_OPS } from '../../execd/src/index.ts';
import { openKernelDb, startKernel } from '../../kernel/src/index.ts';
import {
  provisionInstanceHmacSecrets,
  resolveInstanceRootTokenSecretPath,
} from '../../platform/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { runLeafDoctorCli } from '../src/doctor-setup.ts';
import { runLeafPolicyCli } from '../src/leaf-policy.ts';
import { runLeafSettingsCli } from '../src/leaf-settings.ts';
import { runCli } from '../src/leaf.ts';
import {
  inspectLeafStatus,
  isSameOrChildPath,
  runLeafStatusCli,
  runLeafStopCli,
  runLeafUninstall,
  runLeafUninstallCli,
  stopLeafLocalRuntime,
} from '../src/local-lifecycle.ts';
import { cleanCtxTestEnv, makeIsolatedHomeEnv } from './helpers/clean-ctx-env.ts';
import { git, initTempGitRepo } from './helpers/git.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { captureIo } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const BIN_CTX_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx.mjs');

function makeIsolatedEnv(homeDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith('LEAF_') || /^(https?|all|no)_proxy$/i.test(k)) continue;
    env[k] = v;
  }
  env.HOME = homeDir;
  env.XDG_DATA_HOME = path.join(homeDir, '.local', 'share');
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

async function getClosedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('CLI ergonomics & fail-closed safety regressions', () => {
  const tmp = createTempDirTracker('leaf-cli-ergo-');
  const chmodRestores: Array<{ target: string; mode: number }> = [];

  afterEach(() => {
    for (const item of chmodRestores.splice(0).reverse()) {
      try {
        fs.chmodSync(item.target, item.mode);
      } catch {
        // best-effort restore
      }
    }
    tmp.cleanup();
  });

  it('leaf uninstall / stop / status reject empty or whitespace --data-dir / --state-db / --gateway-url / --repo without falling back to ~/.leaf', async () => {
    const rootDir = tmp.makeDir('empty-datadir-');
    const homeDir = path.join(rootDir, 'home');
    const defaultDataDir = path.join(homeDir, '.leaf');
    fs.mkdirSync(defaultDataDir, { recursive: true });
    const sentinelPath = path.join(defaultDataDir, 'precious-user-data.txt');
    fs.writeFileSync(sentinelPath, 'DO_NOT_DELETE\n', 'utf8');

    const env = makeIsolatedHomeEnv(homeDir, { LEAF_DATA_DIR: defaultDataDir });

    for (const badArgs of [
      ['--data-dir', '', '--apply'],
      ['--data-dir', '   ', '--apply', '--json'],
      ['--data-dir=', '--yes'],
      ['--state-db', '', '--apply'],
      ['--repo', '  ', '--dry-run'],
    ]) {
      const io = captureIo();
      const code = await runLeafUninstallCli(badArgs, {
        stdout: io.stdoutFn,
        stderr: io.stderrFn,
        env,
      });
      assert.equal(code, 2, `leaf uninstall ${JSON.stringify(badArgs)} must exit 2`);
      assert.equal(io.stdout, '', 'must not emit uninstall report on rejected empty path');
      if (badArgs.includes('--json')) {
        const parsedErr = JSON.parse(io.stderr) as { event: string; error: string };
        assert.equal(parsedErr.event, 'cli.error');
        assert.match(parsedErr.error, /--data-dir requires a non-empty/);
      } else {
        assert.match(io.stderr, /requires a non-empty/);
      }
      assert.equal(fs.existsSync(sentinelPath), true, 'default ~/.leaf user data must survive');
    }

    for (const badStopArgs of [['--data-dir', ''], ['--data-dir', ' \t ']]) {
      const io = captureIo();
      const code = await runLeafStopCli(badStopArgs, { stdout: io.stdoutFn, stderr: io.stderrFn, env });
      assert.equal(code, 2);
      assert.match(io.stderr, /leaf stop: --data-dir requires a non-empty directory path/);
    }

    for (const badStatusArgs of [
      ['--data-dir', ''],
      ['--state-db', '  '],
      ['--gateway-url', ''],
      ['--repo', ''],
    ]) {
      const io = captureIo();
      const code = await runLeafStatusCli(badStatusArgs, { stdout: io.stdoutFn, stderr: io.stderrFn, env });
      assert.equal(code, 2);
      assert.match(io.stderr, /leaf status: --(data-dir|state-db|gateway-url|repo) requires a non-empty/);
    }

    await assert.rejects(() => runLeafUninstall({ dataDir: '', dryRun: false, env }), /--data-dir requires a non-empty/);
    await assert.rejects(() => stopLeafLocalRuntime({ dataDir: '   ', env }), /--data-dir requires a non-empty/);
    await assert.rejects(() => inspectLeafStatus({ dataDir: '', env }), /--data-dir requires a non-empty/);
    await assert.rejects(() => inspectLeafStatus({ stateDbPath: ' ', env }), /--state-db requires a non-empty/);
    await assert.rejects(() => inspectLeafStatus({ gatewayUrl: '', env }), /--gateway-url requires a non-empty/);
    await assert.rejects(() => inspectLeafStatus({ extraRepos: [''], env }), /--repo requires a non-empty/);
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'DO_NOT_DELETE\n');
  });

  it('leaf uninstall temp-dir protection normalizes realpath and Windows case-insensitive prefixes', async () => {
    assert.equal(
      isSameOrChildPath(
        'c:\\users\\alice\\appdata\\local\\temp\\leaf-workers\\repo',
        'C:\\Users\\Alice\\AppData\\Local\\Temp\\leaf-workers',
        'win32',
      ),
      true,
    );
    assert.equal(
      isSameOrChildPath(
        'C:/Users/Alice/AppData/Local/Temp/LEAF-WORKERS',
        'c:\\users\\alice\\appdata\\local\\temp\\leaf-workers\\',
        'win32',
      ),
      true,
    );
    assert.equal(
      isSameOrChildPath(
        'c:\\users\\alice\\appdata\\local\\temp\\leaf-workers-other\\repo',
        'C:\\Users\\Alice\\AppData\\Local\\Temp\\leaf-workers',
        'win32',
      ),
      false,
    );

    const rootDir = tmp.makeDir('win32-temp-protect-');
    const homeDir = path.join(rootDir, 'home');
    const realTmpRoot = path.join(rootDir, 'RealTmpRoot');
    const symlinkTmpRoot = path.join(rootDir, 'SymlinkTmpRoot');
    const leafWorkersDir = path.join(realTmpRoot, 'leaf-workers');
    const protectedRepoDir = path.join(leafWorkersDir, 'RepoInsideTemp');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(protectedRepoDir, { recursive: true });
    await initTempGitRepo(protectedRepoDir, { files: { 'README.md': 'keep\n' }, commitMessage: 'init' });
    fs.symlinkSync(realTmpRoot, symlinkTmpRoot, 'dir');

    const env = makeIsolatedHomeEnv(homeDir, { TMPDIR: symlinkTmpRoot });
    // Pass mixed-case extraRepos path under platform='win32' and symlinked tmpDirs to exercise both
    // realpath resolution and case-insensitive prefix protection.
    const mixedCaseRepoPath = protectedRepoDir.toUpperCase();
    const report = await runLeafUninstall({
      env,
      tmpDirs: [symlinkTmpRoot],
      extraRepos: [protectedRepoDir, mixedCaseRepoPath],
      dryRun: false,
      keepData: true,
      platform: 'win32',
    });

    assert.equal(report.tempDirs.length, 0, 'temp dir containing protected repo must not be scheduled for removal');
    assert.ok(
      report.skipped.some((s) => s.reason === 'contains_data_repo_or_worktree'),
      `expected contains_data_repo_or_worktree skip, got ${JSON.stringify(report.skipped)}`,
    );
    assert.equal(fs.existsSync(path.join(protectedRepoDir, 'README.md')), true);
  });

  it('ctx actor kill cleans up worktree & branch via LEAF_CTX_PROXY_SOCK when state.db is unreadable, and fails closed without proxy', async () => {
    const rootDir = tmp.makeDir('kill-proxy-wt-');
    const repoDir = path.join(rootDir, 'repo');
    const worktreesDir = path.join(rootDir, 'worktrees');
    const serverDir = path.join(rootDir, 'srv');
    const stateDbPath = path.join(serverDir, 'state.db');
    const tracesDir = path.join(serverDir, 'traces');
    const kernelSock = path.join(serverDir, 'k.sock');
    const proxySock = path.join(rootDir, 'p.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    await initTempGitRepo(repoDir, { files: { 'README.md': '# Repo\n' }, commitMessage: 'init' });

    const prevSandboxMode = process.env.LEAF_SANDBOX_MODE;
    process.env.LEAF_SANDBOX_MODE = 'local';
    const kernel = await startKernel({
      stateDbPath,
      tracesDir,
      socketPath: kernelSock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      commandWorktreeRoot: repoDir,
    });
    if (prevSandboxMode === undefined) delete process.env.LEAF_SANDBOX_MODE;
    else process.env.LEAF_SANDBOX_MODE = prevSandboxMode;

    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      socketPath: proxySock,
      actorId: 'root',
      actorKind: 'root',
      allowedOps: ROOT_ALLOWED_KERNEL_OPS,
    });

    try {
      await proxy.start();
      const now = Date.now();
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'root', 'idle', ?, ?)`)
        .run(repoDir, now);
      kernel.db.raw
        .prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I100', 100, 'Kill proxy worktree', 'doing', 1, ?, ?)`)
        .run(now, now);

      const directEnv = cleanCtxTestEnv({
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: stateDbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_ACTOR_ID: 'root',
        LEAF_WORKTREE_BASE_DIR: worktreesDir,
      });

      const delClean = await runCtxMain(
        ['delegate', 'agy', 'Proxy clean worker', '--issue', 'I100', '--id', 'w-proxy-clean', '--worktree', '--json'],
        { env: directEnv, cwd: repoDir },
      );
      assert.equal(delClean.exitCode, 0, delClean.stderr);
      const cleanWt = JSON.parse(delClean.stdout) as { workDir: string; worktree: { branch: string } };

      const delUnmerged = await runCtxMain(
        ['delegate', 'agy', 'Proxy unmerged worker', '--issue', 'I100', '--id', 'w-proxy-unmerged', '--worktree', '--json'],
        { env: directEnv, cwd: repoDir },
      );
      assert.equal(delUnmerged.exitCode, 0, delUnmerged.stderr);
      const unmergedWt = JSON.parse(delUnmerged.stdout) as { workDir: string; worktree: { branch: string } };
      await fsp.writeFile(path.join(unmergedWt.workDir, 'draft.txt'), 'unmerged work\n');
      await git(unmergedWt.workDir, ['add', 'draft.txt']);
      await git(unmergedWt.workDir, ['commit', '-q', '-m', 'feat: unmerged over proxy']);

      // Simulate cross-UID / remote proxy session where local state.db does not exist or is unreadable.
      const unreadableDbPath = path.join(rootDir, 'unreadable-state.db');
      fs.writeFileSync(unreadableDbPath, 'locked', 'utf8');
      if (process.platform !== 'win32' && (typeof process.getuid !== 'function' || process.getuid() !== 0)) {
        fs.chmodSync(unreadableDbPath, 0o000);
        chmodRestores.push({ target: unreadableDbPath, mode: 0o644 });
      } else {
        fs.unlinkSync(unreadableDbPath);
      }

      const proxyOnlyEnv = cleanCtxTestEnv({
        LEAF_STATE_DB: unreadableDbPath,
        LEAF_CTX_PROXY_SOCK: proxySock,
        LEAF_ACTOR_ID: 'root',
        LEAF_WORKTREE_BASE_DIR: worktreesDir,
      });

      // 1. Over proxy: --delete-branch on unmerged branch MUST still detect worktree metadata and refuse!
      const refusedOverProxy = await runCtxMain(
        ['actor', 'kill', 'w-proxy-unmerged', '--delete-branch', '--json'],
        { env: proxyOnlyEnv, cwd: repoDir },
      );
      assert.equal(refusedOverProxy.exitCode, 1);
      assert.match(refusedOverProxy.stderr, /unmerged commit\(s\)/i);
      assert.equal(fs.existsSync(unmergedWt.workDir), true);

      // 2. Over proxy: default kill removes worktree directory & preserves unmerged branch + pendingCleanup;
      //    follow-up --force-delete-branch reads pendingCleanup via actor.get and deletes the branch!
      const defaultKillProxy = await runCtxMain(
        ['actor', 'kill', 'w-proxy-unmerged', '--json'],
        { env: proxyOnlyEnv, cwd: repoDir },
      );
      assert.equal(defaultKillProxy.exitCode, 0, defaultKillProxy.stderr);
      const defaultKillObj = JSON.parse(defaultKillProxy.stdout) as {
        worktreeRemoved: boolean;
        branchDeleted: boolean;
        branchPreserved?: boolean;
      };
      assert.equal(defaultKillObj.worktreeRemoved, true);
      assert.equal(defaultKillObj.branchPreserved, true);
      assert.equal(fs.existsSync(unmergedWt.workDir), false);
      assert.ok(await git(repoDir, ['rev-parse', '--verify', `refs/heads/${unmergedWt.worktree.branch}`]));

      const forceKillProxy = await runCtxMain(
        ['actor', 'kill', 'w-proxy-unmerged', '--force-delete-branch', '--json'],
        { env: proxyOnlyEnv, cwd: repoDir },
      );
      assert.equal(forceKillProxy.exitCode, 0, forceKillProxy.stderr);
      await assert.rejects(() => git(repoDir, ['rev-parse', '--verify', `refs/heads/${unmergedWt.worktree.branch}`]));

      // 3. Without proxy and unreadable/missing state.db: MUST fail-closed (exit 1) rather than silently leaking worktree!
      const noProxyBrokenDbEnv = cleanCtxTestEnv({
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_STATE_DB: unreadableDbPath,
        LEAF_ACTOR_ID: 'root',
        LEAF_WORKTREE_BASE_DIR: worktreesDir,
      });
      const failClosedNoProxy = await runCtxMain(
        ['actor', 'kill', 'w-proxy-clean', '--json'],
        { env: noProxyBrokenDbEnv, cwd: repoDir },
      );
      assert.equal(failClosedNoProxy.exitCode, 1);
      assert.match(failClosedNoProxy.stderr, /Cannot verify worktree metadata.*--keep-worktree/);
      assert.equal(fs.existsSync(cleanWt.workDir), true, 'worktree must not be silently orphaned with rc=0');

      // 4. Over proxy: clean worker kills and deletes worktree + merged branch cleanly!
      const cleanKillProxy = await runCtxMain(
        ['actor', 'kill', 'w-proxy-clean', '--json'],
        { env: proxyOnlyEnv, cwd: repoDir },
      );
      assert.equal(cleanKillProxy.exitCode, 0, cleanKillProxy.stderr);
      const cleanKillObj = JSON.parse(cleanKillProxy.stdout) as { worktreeRemoved: boolean; branchDeleted: boolean };
      assert.equal(cleanKillObj.worktreeRemoved, true);
      assert.equal(cleanKillObj.branchDeleted, true);
      assert.equal(fs.existsSync(cleanWt.workDir), false);
      await assert.rejects(() => git(repoDir, ['rev-parse', '--verify', `refs/heads/${cleanWt.worktree.branch}`]));
    } finally {
      await proxy.close().catch(() => {});
      await kernel.stop();
    }
  });

  it('ctx note / issue / actor / friction route subcommands after leading --json / --actor flags instead of creating garbage notes', async () => {
    const fx = await startCtxKernel({
      dir: tmp.makeDir('note-leading-flags-'),
      actors: [
        { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4-neon' },
        { id: 'worker-1', kind: 'worker', parentId: 'root', name: 'Worker1', status: 'idle', model: 'gemini-4-neon' },
      ],
    });
    const rootEnv = fx.envFor('root');
    const countNotes = (): number =>
      Number(
        (fx.kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note'`).get() as { cnt: number })
          .cnt,
      );

    try {
      // `ctx note --json list` and `ctx note --actor worker-1 list` on empty DB must return [] without writing "list"
      const emptyListJson = await runCtxMain(['note', '--json', 'list'], { env: rootEnv, cwd: fx.dir });
      assert.equal(emptyListJson.exitCode, 0, emptyListJson.stderr);
      assert.deepEqual(JSON.parse(emptyListJson.stdout), []);
      assert.equal(countNotes(), 0, 'ctx note --json list must never create a note');

      const actorList = await runCtxMain(['note', '--actor', 'worker-1', '--json', 'list'], {
        env: rootEnv,
        cwd: fx.dir,
      });
      assert.equal(actorList.exitCode, 0, actorList.stderr);
      assert.deepEqual(JSON.parse(actorList.stdout), []);
      assert.equal(countNotes(), 0, 'ctx note --actor X list must never create a note');

      // Create one real note for worker-1, then pin/list/unpin using leading flags
      const created = await runCtxMain(['note', '--actor', 'worker-1', '-m', 'Real note body', '--json'], {
        env: rootEnv,
        cwd: fx.dir,
      });
      assert.equal(created.exitCode, 0, created.stderr);
      const noteId = (JSON.parse(created.stdout) as { id: string }).id;
      assert.equal(countNotes(), 1);

      const pinnedViaLeading = await runCtxMain(
        ['note', '--actor', 'worker-1', '--json', 'pin', noteId, '--scope', 'actor:worker-1', '--topic', 'TestPin'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(pinnedViaLeading.exitCode, 0, pinnedViaLeading.stderr);
      assert.equal((JSON.parse(pinnedViaLeading.stdout) as { id: string }).id, noteId);
      assert.equal(countNotes(), 1, 'ctx note --actor X pin <id> must pin, not create a note');

      const listPinnedViaLeading = await runCtxMain(
        ['note', '--actor', 'worker-1', '--pinned', '--json', 'list'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(listPinnedViaLeading.exitCode, 0, listPinnedViaLeading.stderr);
      const pinnedItems = JSON.parse(listPinnedViaLeading.stdout) as Array<{ id: string }>;
      assert.equal(pinnedItems.length, 1);
      assert.equal(pinnedItems[0]!.id, noteId);

      const unpinnedViaLeading = await runCtxMain(
        ['note', '--actor', 'worker-1', '--json', 'unpin', noteId],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(unpinnedViaLeading.exitCode, 0, unpinnedViaLeading.stderr);
      assert.equal((JSON.parse(unpinnedViaLeading.stdout) as { unpinned: boolean }).unpinned, true);
      assert.equal(countNotes(), 1);

      const frictionListViaLeading = await runCtxMain(['note', '--json', 'friction', 'list'], {
        env: rootEnv,
        cwd: fx.dir,
      });
      assert.equal(frictionListViaLeading.exitCode, 0, frictionListViaLeading.stderr);
      assert.deepEqual((JSON.parse(frictionListViaLeading.stdout) as { entries: unknown[] }).entries, []);
      assert.equal(countNotes(), 1);

      const issueListViaLeading = await runCtxMain(['issue', '--json', 'list'], { env: rootEnv, cwd: fx.dir });
      assert.equal(issueListViaLeading.exitCode, 0, issueListViaLeading.stderr);
      assert.ok(Array.isArray(JSON.parse(issueListViaLeading.stdout)));

      const actorListViaLeading = await runCtxMain(['actor', '--json', 'list'], { env: rootEnv, cwd: fx.dir });
      assert.equal(actorListViaLeading.exitCode, 0, actorListViaLeading.stderr);
      assert.ok(Array.isArray((JSON.parse(actorListViaLeading.stdout) as { actors: unknown[] }).actors));
    } finally {
      await fx.close();
    }
  });

  it('parseCliArgs accepts dash-prefixed values (--body "- item 1"), prevents -m/-f swallowing --json (including leaf --json ctx), and rejects single-dash multi-letter typos', async () => {
    const fx = await startCtxKernel({
      dir: tmp.makeDir('parse-cli-args-'),
      actors: [
        { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4-neon' },
        { id: 'worker-1', kind: 'worker', parentId: 'root', name: 'Worker1', status: 'idle', model: 'gemini-4-neon' },
      ],
    });
    const env = fx.envFor('worker-1');
    const countInbox = (): number =>
      Number((fx.kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox`).get() as { cnt: number }).cnt);

    try {
      // 1. Markdown list / horizontal rule / dash-prefixed values work on --body, -m, --title
      const postDashBody = await runCtxMain(
        ['post', '--to', 'root', '--body', '- item 1\n- item 2', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(postDashBody.exitCode, 0, postDashBody.stderr);
      assert.equal(countInbox(), 1);
      const inboxRow = fx.kdb.raw.prepare(`SELECT payload FROM inbox ORDER BY seq DESC LIMIT 1`).get() as {
        payload: string;
      };
      assert.equal((JSON.parse(inboxRow.payload) as { body: string }).body, '- item 1\n- item 2');

      const issueDashTitle = await runCtxMain(
        ['issue', 'create', '--title', '- [ ] checklist item', '--body', '---\n- step a', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(issueDashTitle.exitCode, 0, issueDashTitle.stderr);
      const createdIssue = JSON.parse(issueDashTitle.stdout) as { id: string; title: string };
      assert.equal(createdIssue.title, '- [ ] checklist item');
      const shownDashIssue = await runCtxMain(['issue', 'show', createdIssue.id, '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(shownDashIssue.exitCode, 0, shownDashIssue.stderr);
      assert.equal((JSON.parse(shownDashIssue.stdout) as { body: string }).body, '---\n- step a');

      // 2. `-m --json` and `-f --json` fail closed with JSON cli.error instead of posting "--json"
      for (const badShortArgs of [
        ['post', '--to', 'root', '-m', '--json'],
        ['post', '--to', 'root', '-f', '--json'],
      ]) {
        const res = await runCtxMain(badShortArgs, { env, cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        const errPayload = JSON.parse(res.stderr) as { event: string; error: string };
        assert.equal(errPayload.event, 'cli.error');
        assert.match(errPayload.error, /Missing (value for -m|path for -f)/);
      }
      assert.equal(countInbox(), 1, 'dangling -m/-f before --json must never post a message');

      // 3. `leaf --json ctx post --to root -m` forwards `--json` ahead of subcommand and fails closed
      const savedEnv: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(env)) {
        savedEnv[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      let leafStderr = '';
      const origStderrWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        leafStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof process.stderr.write;
      let leafCode = 0;
      try {
        leafCode = await runCli(['--json', 'ctx', 'post', '--to', 'root', '-m']);
      } finally {
        process.stderr.write = origStderrWrite;
        for (const [k, prev] of Object.entries(savedEnv)) {
          if (prev === undefined) delete process.env[k];
          else process.env[k] = prev;
        }
      }
      assert.equal(leafCode, 1);
      assert.equal(JSON.parse(leafStderr).event, 'cli.error');
      assert.match(JSON.parse(leafStderr).error, /Missing value for -m/);
      assert.equal(countInbox(), 1, 'leaf --json ctx post ... -m must never post "--json"');

      // 4. Single-dash multi-letter typos (`-json`, `-all`) fail closed as unknown flags
      const badNoteAll = await runCtxMain(['note', '-all'], { env, cwd: fx.dir });
      assert.equal(badNoteAll.exitCode, 2);
      assert.match(badNoteAll.stderr, /Unknown flag -all \(did you mean --all\?\)/);

      const badPostJson = await runCtxMain(['post', '--to', 'root', '-json'], { env, cwd: fx.dir });
      assert.equal(badPostJson.exitCode, 2);
      assert.match(badPostJson.stderr, /Unknown flag -json \(did you mean --json\?\)/);
      assert.equal(countInbox(), 1);
    } finally {
      await fx.close();
    }
  });

  it('strips Windows PowerShell 5.1 UTF-8 BOM (\\uFEFF) and normalizes CRLF across body files, stdin, JSON inputs, show, note list, and friction', async () => {
    const fx = await startCtxKernel({
      dir: tmp.makeDir('bom-crlf-'),
      actors: [{ id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4-neon' }],
    });
    const rootEnv = fx.envFor('root');

    try {
      // 1. --file with UTF-8 BOM + CRLF on issue create & idempotent issue set
      const bomFile = path.join(fx.dir, 'ps51-body.md');
      fs.writeFileSync(bomFile, '\uFEFF# Heading\r\n- item 1\r\n- item 2', 'utf8');

      const createdIssue = await runCtxMain(
        ['issue', 'create', '--title', 'BOM test', '--file', bomFile, '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(createdIssue.exitCode, 0, createdIssue.stderr);
      const issueId = (JSON.parse(createdIssue.stdout) as { id: string }).id;
      const shownIssue1 = await runCtxMain(['issue', 'show', issueId, '--json'], { env: rootEnv, cwd: fx.dir });
      assert.equal(shownIssue1.exitCode, 0, shownIssue1.stderr);
      const issueObj = JSON.parse(shownIssue1.stdout) as { id: string; body: string };
      assert.equal(issueObj.body, '# Heading\n- item 1\n- item 2');
      assert.notEqual(issueObj.body.charCodeAt(0), 0xfeff);
      assert.equal(issueObj.body.includes('\r'), false);

      // Re-applying identical BOM+CRLF file is idempotent because stored body matches normalized body
      const setAgain = await runCtxMain(
        ['issue', 'set', issueId, '--replace-body', '--file', bomFile, '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(setAgain.exitCode, 0, setAgain.stderr);
      const shownIssue2 = await runCtxMain(['issue', 'show', issueId, '--json'], { env: rootEnv, cwd: fx.dir });
      assert.equal((JSON.parse(shownIssue2.stdout) as { body: string }).body, '# Heading\n- item 1\n- item 2');

      // 2. Stdin (`--file -`) with UTF-8 BOM + CRLF on ctx note, note list, and ctx show
      const pipedNote = await runCtxMain(['note', '--file', '-', '--json'], {
        env: rootEnv,
        cwd: fx.dir,
        stdin: '\uFEFFFirst line\r\nSecond line',
      });
      assert.equal(pipedNote.exitCode, 0, pipedNote.stderr);
      const noteId = (JSON.parse(pipedNote.stdout) as { id: string }).id;

      const shown = await runCtxMain(['show', noteId, '--lines', '1-2', '--json'], {
        env: rootEnv,
        cwd: fx.dir,
      });
      assert.equal(shown.exitCode, 0, shown.stderr);
      assert.equal((JSON.parse(shown.stdout) as { content: string }).content, 'First line\nSecond line');

      const noteListHuman = await runCtxMain(['note', 'list'], { env: rootEnv, cwd: fx.dir });
      assert.equal(noteListHuman.exitCode, 0, noteListHuman.stderr);
      assert.equal(noteListHuman.stdout.includes('\r'), false);
      assert.equal(noteListHuman.stdout.includes('\uFEFF'), false);

      // 3. Historical CRLF friction detail parses without trailing \r
      const frictionAdd = await runCtxMain(
        ['note', 'friction', 'add', '--kind', 'cli_wall', '--summary', 'CRLF detail', '--detail', 'lineA\r\nlineB', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(frictionAdd.exitCode, 0, frictionAdd.stderr);
      const frictionList = await runCtxMain(['note', 'friction', 'list', '--json'], {
        env: rootEnv,
        cwd: fx.dir,
      });
      assert.equal(frictionList.exitCode, 0, frictionList.stderr);
      const parsedFriction = JSON.parse(frictionList.stdout) as { entries: Array<{ detail?: string }> };
      assert.equal(parsedFriction.entries[0]?.detail, 'lineA\nlineB');

      // 4. BOM-prefixed JSON files in `ctx status --diag --baseline` and `leaf doctor`
      const baselinePath = path.join(fx.dir, 'baseline-bom.json');
      fs.writeFileSync(baselinePath, '\uFEFF{"generatedAt":1700000000000,"kernel":{"available":true}}\r\n', 'utf8');
      const diagRes = await runCtxMain(
        ['status', '--diag', '--summary', '--baseline', baselinePath, '--timeout', '150', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.doesNotMatch(diagRes.stderr, /SyntaxError|Unexpected token/i);
      const diagPayload = JSON.parse(diagRes.stdout) as { baseline?: unknown };
      assert.ok(diagPayload && typeof diagPayload === 'object');

      const docDataDir = path.join(fx.dir, 'doctor-data');
      fs.mkdirSync(docDataDir, { recursive: true });
      fs.writeFileSync(path.join(docDataDir, 'settings.json'), '\uFEFF{"defaultProvider":"openai"}\r\n', 'utf8');
      fs.writeFileSync(
        path.join(docDataDir, 'provider-keys.json'),
        '\uFEFF{"providers":{}}\r\n',
        { encoding: 'utf8', mode: 0o600 },
      );
      const docIo = captureIo();
      await runLeafDoctorCli(['--data-dir', docDataDir, '--skip-local-models', '--timeout-ms', '100', '--json'], {
        stdout: docIo.stdoutFn,
        stderr: docIo.stderrFn,
        env: makeIsolatedHomeEnv(fx.dir, { PATH: '' }),
      });
      assert.doesNotMatch(docIo.stdout, /Unexpected token/i);
      assert.doesNotMatch(docIo.stderr, /Unexpected token/i);
    } finally {
      await fx.close();
    }
  });

  it('ctx search "help" executes a real search and ctx sql --schema "SELECT 1" rejects mode conflict with exit code 1', async () => {
    const fx = await startCtxKernel({
      dir: tmp.makeDir('search-sql-'),
      actors: [{ id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4-neon' }],
    });
    const rootEnv = fx.envFor('root');

    try {
      await runCtxMain(
        ['issue', 'create', '--title', 'Improve inline help banner', '--body', 'Searchable help keyword', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );

      // 1. `ctx search "help"` searches instead of printing SEARCH_HELP_TEXT
      const searchHelp = await runCtxMain(['search', 'help'], { env: rootEnv, cwd: fx.dir });
      assert.equal(searchHelp.exitCode, 0, searchHelp.stderr);
      assert.doesNotMatch(searchHelp.stdout, /^Usage:\s*\n\s*ctx search <query>/);
      assert.match(searchHelp.stdout, /Improve inline help banner/);

      // `ctx search --help` and `-h` still print help text
      for (const flag of ['--help', '-h']) {
        const helpOut = await runCtxMain(['search', flag], { env: rootEnv, cwd: fx.dir });
        assert.equal(helpOut.exitCode, 0);
        assert.match(helpOut.stdout, /Usage:\s*\n\s*ctx search <query>/);
      }

      // 2. `ctx sql --schema "SELECT 1"` fails closed with mode conflict instead of swallowing query
      for (const badSqlArgs of [
        ['sql', '--schema', 'SELECT 1'],
        ['sql', '--schema', 'SELECT id FROM actors'],
        ['sql', '--schema', 'PRAGMA table_list'],
        ['sql', '--schema', '-'],
        ['sql', '--schema=SELECT 1'],
      ]) {
        const res = await runCtxMain(badSqlArgs, { env: rootEnv, cwd: fx.dir });
        assert.equal(res.exitCode, 1, `expected exit 1 for ctx ${badSqlArgs.join(' ')}`);
        assert.match(res.stderr, /Cannot combine --tables, --schema, and a SQL query; choose one mode/);
      }

      // Valid `--schema` and `--schema actors` continue working
      const schemaAll = await runCtxMain(['sql', '--schema'], { env: rootEnv, cwd: fx.dir });
      assert.equal(schemaAll.exitCode, 0, schemaAll.stderr);
      assert.match(schemaAll.stdout, /CREATE TABLE actors/i);

      const schemaActors = await runCtxMain(['sql', '--schema', 'actors', '--json'], {
        env: rootEnv,
        cwd: fx.dir,
      });
      assert.equal(schemaActors.exitCode, 0, schemaActors.stderr);
      assert.equal((JSON.parse(schemaActors.stdout) as { table: string }).table, 'actors');
    } finally {
      await fx.close();
    }
  });
});

describe('CLI socket/proxy diagnostics, offline leaf settings, and exitCode=2 + redaction parity', () => {
  it('translates EACCES/EPERM on direct & proxy sockets and reports proxy session disconnect instead of leaf up when LEAF_CTX_PROXY_SOCK is dead', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'lf-cli-sock-diag-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');
    const db = openKernelDb(dbPath);
    db.close();

    // 1. Missing capability proxy socket (ENOENT) -> proxy disconnect message, never `leaf up`
    const missingProxySock = path.join(tmpDir, 'missing-proxy.sock');
    const missingProxyEnv = makeIsolatedEnv(tmpDir, {
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_CTX_PROXY_SOCK: missingProxySock,
      LEAF_ACTOR_ID: 'w-remote-1',
    });
    const missingProxyRes = await runCtxMain(['post', '--to', 'root', '-m', 'hello'], {
      env: missingProxyEnv,
      cwd: tmpDir,
    });
    assert.equal(missingProxyRes.exitCode, 1);
    assert.match(missingProxyRes.stderr, /Cannot reach the Leaf capability proxy at/);
    assert.match(missingProxyRes.stderr, /socket missing/);
    assert.match(missingProxyRes.stderr, /LEAF_CTX_PROXY_SOCK/);
    assert.doesNotMatch(missingProxyRes.stderr, /leaf up/);

    // 2. Dead capability proxy socket (ECONNREFUSED) via read fallback when local state.db is absent
    const deadProxySock = path.join(tmpDir, 'dead-proxy.sock');
    const dummySrv = net.createServer();
    await new Promise<void>((resolve, reject) => {
      dummySrv.once('error', reject);
      dummySrv.listen(deadProxySock, () => resolve());
    });
    await new Promise<void>((resolve) => dummySrv.close(() => resolve()));

    const remoteNoDbEnv = makeIsolatedEnv(tmpDir, {
      LEAF_DATA_DIR: path.join(tmpDir, 'remote-empty'),
      LEAF_STATE_DB: path.join(tmpDir, 'remote-empty', 'state.db'),
      LEAF_CTX_PROXY_SOCK: deadProxySock,
      LEAF_ACTOR_ID: 'w-remote-2',
    });
    const remoteReadFallback = await runCtxMain(['status'], {
      env: remoteNoDbEnv,
      cwd: tmpDir,
    });
    assert.equal(remoteReadFallback.exitCode, 1);
    assert.match(remoteReadFallback.stderr, /Cannot reach the Leaf capability proxy/);
    assert.doesNotMatch(remoteReadFallback.stderr, /leaf up/);

    // 3. Direct kernel socket missing -> still recommends `leaf up`
    const missingKernelEnv = makeIsolatedEnv(tmpDir, {
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: path.join(tmpDir, 'missing-kernel.sock'),
      LEAF_ACTOR_ID: 'root',
    });
    const missingKernelRes = await runCtxMain(['post', '--to', 'root', '-m', 'hello'], {
      env: missingKernelEnv,
      cwd: tmpDir,
    });
    assert.equal(missingKernelRes.exitCode, 1);
    assert.match(missingKernelRes.stderr, /Cannot reach the Leaf kernel/);
    assert.match(missingKernelRes.stderr, /leaf up/);

    // 4. Socket EACCES (0o000 permissions on live UDS, POSIX non-root) for both direct kernel.sock and LEAF_CTX_PROXY_SOCK
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const guardedKernelSock = path.join(tmpDir, 'guarded-k.sock');
      const guardedProxySock = path.join(tmpDir, 'guarded-p.sock');
      const srvK = net.createServer();
      const srvP = net.createServer();
      await new Promise<void>((resolve, reject) => {
        srvK.once('error', reject);
        srvK.listen(guardedKernelSock, () => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        srvP.once('error', reject);
        srvP.listen(guardedProxySock, () => resolve());
      });
      t.after(async () => {
        try { fs.chmodSync(guardedKernelSock, 0o600); } catch {}
        try { fs.chmodSync(guardedProxySock, 0o600); } catch {}
        await new Promise<void>((r) => srvK.close(() => r()));
        await new Promise<void>((r) => srvP.close(() => r()));
      });

      fs.chmodSync(guardedKernelSock, 0o000);
      fs.chmodSync(guardedProxySock, 0o000);

      const kernelDenied = await runCtxMain(['post', '--to', 'root', '-m', 'hi'], {
        env: makeIsolatedEnv(tmpDir, {
          LEAF_DATA_DIR: dataDir,
          LEAF_STATE_DB: dbPath,
          LEAF_KERNEL_SOCK: guardedKernelSock,
          LEAF_ACTOR_ID: 'root',
        }),
        cwd: tmpDir,
      });
      assert.equal(kernelDenied.exitCode, 1);
      assert.match(kernelDenied.stderr, /Permission denied \(EACCES\) connecting to Leaf socket/);
      assert.match(kernelDenied.stderr, /same OS user as the Leaf service/);
      assert.doesNotMatch(kernelDenied.stderr, /leaf up/);

      const proxyDenied = await runCtxMain(['post', '--to', 'root', '-m', 'hi'], {
        env: makeIsolatedEnv(tmpDir, {
          LEAF_DATA_DIR: dataDir,
          LEAF_STATE_DB: dbPath,
          LEAF_CTX_PROXY_SOCK: guardedProxySock,
          LEAF_ACTOR_ID: 'w-sandbox',
        }),
        cwd: tmpDir,
      });
      assert.equal(proxyDenied.exitCode, 1);
      assert.match(
        proxyDenied.stderr,
        /Permission denied \(EACCES\) connecting to Leaf capability proxy socket/,
      );
      assert.match(proxyDenied.stderr, /LEAF_CTX_PROXY_SOCK/);
    }
  });

  it('supports offline cold-start leaf settings before first leaf up, blocks live external-secret Gateways & workers with 403, diagnoses EACCES, and formats offline autopilot/lan errors', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'lf-cli-settings-offline-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const closedPort = await getClosedLoopbackPort();
    const freshDataDir = path.join(tmpDir, 'fresh-data');
    const baseOfflineEnv = makeIsolatedEnv(tmpDir, {
      LEAF_DATA_DIR: freshDataDir,
      LEAF_GATEWAY_PORT: String(closedPort),
    });

    const runSettings = async (argv: string[], env: NodeJS.ProcessEnv = baseOfflineEnv) => {
      let stdout = '';
      let stderr = '';
      const exitCode = await runLeafSettingsCli(argv, {
        env,
        cwd: tmpDir,
        stdout: (chunk) => { stdout += chunk; },
        stderr: (chunk) => { stderr += chunk; },
      });
      return { exitCode, stdout, stderr };
    };

    // 1. Cold-start pre-`leaf up` (no run/root-token.secret yet, Gateway offline): get & set work offline
    const coldGet = await runSettings(['get', '--json']);
    assert.equal(coldGet.exitCode, 0, coldGet.stderr);
    const coldGetJson = JSON.parse(coldGet.stdout) as { offline: boolean; settings: Record<string, unknown> };
    assert.equal(coldGetJson.offline, true);

    const coldSet = await runSettings(['set', 'reasoningEffort=high', 'dailyBudgetCents=1200', '--json']);
    assert.equal(coldSet.exitCode, 0, coldSet.stderr);
    const coldSetJson = JSON.parse(coldSet.stdout) as {
      offline: boolean;
      after: { reasoningEffort: string; dailyBudgetCents: number };
    };
    assert.equal(coldSetJson.offline, true);
    assert.equal(coldSetJson.after.reasoningEffort, 'high');
    assert.equal(coldSetJson.after.dailyBudgetCents, 1200);

    const verifyGet = await runSettings(['get', 'reasoningEffort', 'dailyBudgetCents', '--json']);
    assert.equal(verifyGet.exitCode, 0, verifyGet.stderr);
    assert.deepEqual(JSON.parse(verifyGet.stdout).settings, {
      reasoningEffort: 'high',
      dailyBudgetCents: 1200,
    });

    // 2. Live Gateway running with external secret (no root-token.secret file on disk): must fail closed with 403!
    const fakeGateway = http.createServer((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Root settings access required' }));
    });
    await new Promise<void>((resolve, reject) => {
      fakeGateway.once('error', reject);
      fakeGateway.listen(0, '127.0.0.1', () => resolve());
    });
    t.after(async () => {
      await new Promise<void>((resolve) => fakeGateway.close(() => resolve()));
    });
    const gwAddr = fakeGateway.address();
    assert.ok(gwAddr && typeof gwAddr === 'object');
    const liveExtEnv = makeIsolatedEnv(tmpDir, {
      LEAF_DATA_DIR: freshDataDir,
      LEAF_GATEWAY_PORT: String(gwAddr.port),
    });
    const liveBlocked = await runSettings(['set', 'dailyBudgetCents=9999'], liveExtEnv);
    assert.equal(liveBlocked.exitCode, 1);
    assert.match(liveBlocked.stderr, /403 Root settings access required/);
    const verifyUnchanged = await runSettings(['get', 'dailyBudgetCents', '--json']);
    assert.equal(JSON.parse(verifyUnchanged.stdout).settings.dailyBudgetCents, 1200);

    // 3. Worker actor or blank LEAF_ROOT_TOKEN fails closed with 403 even on uninitialized dir
    const workerDenied = await runSettings(
      ['get'],
      makeIsolatedEnv(tmpDir, {
        LEAF_DATA_DIR: freshDataDir,
        LEAF_GATEWAY_PORT: String(closedPort),
        LEAF_ACTOR_ID: 'worker-alpha',
      }),
    );
    assert.equal(workerDenied.exitCode, 1);
    assert.match(workerDenied.stderr, /403 Root settings access required/);

    const emptyTokenDenied = await runSettings(
      ['get'],
      makeIsolatedEnv(tmpDir, {
        LEAF_DATA_DIR: freshDataDir,
        LEAF_GATEWAY_PORT: String(closedPort),
        LEAF_ROOT_TOKEN: '   ',
      }),
    );
    assert.equal(emptyTokenDenied.exitCode, 1);
    assert.match(emptyTokenDenied.stderr, /403 Root settings access required/);

    // 4. Offline `autopilot` and `lan` surface actionable Gateway offline hint instead of raw ECONNREFUSED
    for (const subArgs of [['autopilot'], ['autopilot', '2h'], ['lan'], ['lan', 'off']]) {
      const offlineSub = await runSettings(subArgs);
      assert.equal(offlineSub.exitCode, 1);
      assert.match(offlineSub.stderr, /Gateway unreachable at http:\/\/127\.0\.0\.1:/);
      assert.match(offlineSub.stderr, /Start Leaf with `leaf up` first/);
      assert.doesNotMatch(offlineSub.stderr, /ECONNREFUSED/);
      assert.doesNotMatch(offlineSub.stderr, /fetch failed$/i);
    }

    // 5. Provisioned root-token.secret offline `autopilot`/`lan` hint + cross-UID EACCES diagnosis
    const provisionedDir = path.join(tmpDir, 'provisioned-data');
    provisionInstanceHmacSecrets(provisionedDir, {});
    for (const subArgs of [['autopilot'], ['lan', 'off']]) {
      const offlineProvisioned = await runSettings(
        subArgs,
        makeIsolatedEnv(tmpDir, {
          LEAF_DATA_DIR: provisionedDir,
          LEAF_GATEWAY_PORT: String(closedPort),
        }),
      );
      assert.equal(offlineProvisioned.exitCode, 1);
      assert.match(offlineProvisioned.stderr, /Leaf Gateway is unreachable at http:\/\/127\.0\.0\.1:/);
      assert.match(offlineProvisioned.stderr, /Start Leaf with `leaf up` first/);
      assert.doesNotMatch(offlineProvisioned.stderr, /ECONNREFUSED/);
    }
    const secretFile = resolveInstanceRootTokenSecretPath(provisionedDir);
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(secretFile, 0o000);
      try {
        const deniedRes = await runSettings(
          ['get'],
          makeIsolatedEnv(tmpDir, {
            LEAF_DATA_DIR: provisionedDir,
            LEAF_GATEWAY_PORT: String(closedPort),
          }),
        );
        assert.equal(deniedRes.exitCode, 1);
        assert.match(deniedRes.stderr, /Permission denied \(EACCES\) reading Leaf root secret at/);
        assert.match(deniedRes.stderr, /same OS user as the Leaf service or set LEAF_ROOT_TOKEN/);
        assert.doesNotMatch(deniedRes.stderr, /403 Root settings access required/);
      } finally {
        fs.chmodSync(secretFile, 0o600);
      }
    }
  });

  it('returns exitCode 2 for usage errors (1 for runtime failures), redacts secrets on non-JSON ctx error paths, and allows SQL leading -- comments', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'lf-cli-exitcode-redact-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');
    const db = openKernelDb(dbPath);
    db.close();

    const env = makeIsolatedEnv(tmpDir, {
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: path.join(tmpDir, 'missing-kernel.sock'),
      LEAF_ACTOR_ID: 'root',
    });

    // 1. `runCtxMain` usage errors -> 2 (text & --json), runtime failure -> 1
    assert.equal((await runCtxMain(['unknown-subcmd'], { env, cwd: tmpDir })).exitCode, 2);
    assert.equal((await runCtxMain(['--json', 'unknown-subcmd'], { env, cwd: tmpDir })).exitCode, 2);
    assert.equal((await runCtxMain(['status', '--bogus-flag'], { env, cwd: tmpDir })).exitCode, 2);
    assert.equal((await runCtxMain(['post', '--to', 'root', '-m', 'hi'], { env, cwd: tmpDir })).exitCode, 1);

    // 2. `leaf settings` usage errors -> 2
    for (const badSettingsArgs of [
      ['unknown-op'],
      ['get', '--data-dir'],
      ['set'],
      ['set', 'missing_equals'],
      ['lan', 'bogus'],
    ]) {
      let errText = '';
      const code = await runLeafSettingsCli(badSettingsArgs, {
        env,
        cwd: tmpDir,
        stdout: () => {},
        stderr: (c) => { errText += c; },
      });
      assert.equal(code, 2, `expected exit 2 for leaf settings ${badSettingsArgs.join(' ')} (${errText})`);
    }

    // 3. `leaf policy` usage errors -> 2, runtime failure -> 1
    for (const badPolicyArgs of [
      ['unknown-op'],
      ['get', '--bogus'],
      ['get', '--expected-revision', 'abc'],
      ['set'],
      ['set', 'only.path'],
    ]) {
      let errText = '';
      const code = await runLeafPolicyCli(badPolicyArgs, {
        env,
        cwd: tmpDir,
        stdout: () => {},
        stderr: (c) => { errText += c; },
      });
      assert.equal(code, 2, `expected exit 2 for leaf policy ${badPolicyArgs.join(' ')} (${errText})`);
    }
    const policyRuntimeCode = await runLeafPolicyCli(['get'], {
      env,
      cwd: tmpDir,
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(policyRuntimeCode, 1);

    // 4. Secret redaction on non-`--json` `ctx error:` across runCtxMain, `leaf ctx`, and `bin/ctx.mjs`
    const leakedApiKey = 'sk-ant-' + 'api03-secretkey9876543210abcdef123456';
    const mainLeak = await runCtxMain([`cmd-${leakedApiKey}`], { env, cwd: tmpDir });
    assert.equal(mainLeak.exitCode, 2);
    assert.match(mainLeak.stderr, /^ctx error:/);
    assert.ok(!mainLeak.stderr.includes(leakedApiKey), `leaked secret in runCtxMain stderr: ${mainLeak.stderr}`);

    let leafCtxStderr = '';
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of ['LEAF_DATA_DIR', 'LEAF_STATE_DB', 'LEAF_KERNEL_SOCK', 'LEAF_CTX_PROXY_SOCK', 'LEAF_ACTOR_ID']) {
      savedEnv[k] = process.env[k];
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    process.stderr.write = ((chunk: string | Uint8Array) => {
      leafCtxStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write;
    let leafCtxCode = 0;
    try {
      leafCtxCode = await runCli(['ctx', `cmd-${leakedApiKey}`]);
    } finally {
      process.stderr.write = origStderrWrite;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    assert.equal(leafCtxCode, 2);
    assert.match(leafCtxStderr, /^ctx error:/);
    assert.ok(!leafCtxStderr.includes(leakedApiKey), `leaked secret in leaf ctx stderr: ${leafCtxStderr}`);

    const subRes = spawnSync(process.execPath, [BIN_CTX_MJS, `cmd-${leakedApiKey}`], {
      cwd: tmpDir,
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(subRes.status, 2, subRes.stderr);
    assert.match(subRes.stderr, /^ctx error:/);
    assert.ok(!subRes.stderr.includes(leakedApiKey), `leaked secret in bin/ctx.mjs stderr: ${subRes.stderr}`);

    // 5. SQL query starting with `-- comment\n` is parsed as positional SQL (not unknown CLI flag)
    const sqlCommentOk = await runCtxMain(['sql', '-- comment header\nSELECT 1 AS ok', '--json'], {
      env,
      cwd: tmpDir,
    });
    assert.equal(sqlCommentOk.exitCode, 0, sqlCommentOk.stderr);
    assert.deepEqual(JSON.parse(sqlCommentOk.stdout).rows, [{ ok: 1 }]);

    const sqlCommentEvil = await runCtxMain(['sql', '-- comment header\nDROP TABLE actors'], {
      env,
      cwd: tmpDir,
    });
    assert.equal(sqlCommentEvil.exitCode, 1);
    assert.doesNotMatch(sqlCommentEvil.stderr, /Unknown flag/);
  });
});

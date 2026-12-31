import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { runLeafUninstall } from '../../cli/src/local-lifecycle.ts';
import { createWorktreeDriver, withGitWorktreeLock } from '../../execd/src/index.ts';
import { sleep } from './helpers/async.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
} from '../../kernel/src/index.ts';
import { deleteLandedBranch, inspectRemoval, removeWorktreeWithLockRetry, removeWorktreeWithLockRetryDetailed } from '../src/routes/issue-diff-cleanup.ts';
import { removeDirViaAtomicTrash, runHardenedGit } from '../../platform/src/index.ts';
import { createTurnStepCollector } from '../../runner/src/harness-turn-helpers.ts';
import { startGateway, type GatewayServer } from '../src/index.ts';
import {
  clearIssueDiffGitCachesForTests,
  detachBufferSlice,
  findIssueMerges,
  resolveEnclosingGitRepoTopLevelSync,
  runSafeGit,
  splitBufferNull,
  verifyActorWorktree,
} from '../src/routes/issue-diff-git.ts';
import { provisionActorWorktree } from '../../cli/src/ctx/worktree-lifecycle.ts';
import {
  type IssueDiffReviewSummary,
  ISSUE_DIFF_GIT_TIMEOUT_MS,
  ISSUE_DIFF_MAX_FILES,
  ISSUE_DIFF_MAX_PATCH_BYTES,
  ISSUE_DIFF_MAX_PATCH_LINES,
  classifyShellTestCommand,
  gitDiffPathPairKey,
  isDiffPathBytesSensitive,
  isDiffPathSensitive,
  parseGitDiffNumstatZ,
  parseGitDiffRawZ,
  redactDiffPatch,
  openEditor,
} from '../src/routes/issue-diff.ts';
import { githubCompareUrl, parseGithubRemoteUrl } from '../src/routes/issue-diff-github.ts';

describe('issue diff editor launcher', () => {
  it('selects a requested installed editor and passes the worktree as an argument array', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-editor-'));
    try {
      const bin = path.join(tmp, 'bin');
      const worktree = path.join(tmp, 'worktree');
      fs.mkdirSync(bin, { recursive: true });
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(bin, 'zed'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      let call: { file: string; args: readonly string[] } | undefined;
      const execFileFn = ((file: string, args: readonly string[], _options: unknown, callback: (error: Error | null) => void) => {
        call = { file, args };
        callback(null);
        return undefined as never;
      }) as typeof import('node:child_process').execFile;
      assert.equal(await openEditor(worktree, 'Zed', {
        platform: 'linux',
        env: { HOME: tmp, PATH: bin },
        searchPaths: [bin],
        execFileFn,
      }), true);
      assert.equal(call?.file, path.join(bin, 'zed'));
      assert.deepEqual(call?.args, [worktree]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers an allowlisted editor through PATH without invoking a shell', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-editor-path-'));
    try {
      const worktree = path.join(tmp, 'worktree');
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'cursor'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      let call: { file: string; args: readonly string[] } | undefined;
      const execFileFn = ((file: string, args: readonly string[], _options: unknown, callback: (error: Error | null) => void) => {
        call = { file, args };
        callback(null);
        return undefined as never;
      }) as typeof import('node:child_process').execFile;
      assert.equal(await openEditor(worktree, undefined, {
        platform: 'linux',
        env: { PATH: tmp },
        execFileFn,
      }), true);
      assert.equal(call?.file, path.join(tmp, 'cursor'));
      assert.deepEqual(call?.args, [worktree]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

let templateGitRepoDir: string | null = null;

function getTemplateGitRepoDir(): string {
  if (templateGitRepoDir) return templateGitRepoDir;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-git-tpl-'));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Test Author']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8');
  const sharedLines = Array.from({ length: 16 }, (_, idx) => `export const keep_${idx} = "shared-line-${idx}";`);
  fs.writeFileSync(
    path.join(repoDir, 'old name [1].ts'),
    [...sharedLines, 'export const v = 1;'].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_INIT=abc123\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  templateGitRepoDir = repoDir;
  process.once('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of per-process template repo.
    }
  });
  return templateGitRepoDir;
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });
  fs.cpSync(getTemplateGitRepoDir(), repoDir, { recursive: true });
}

function resetKernelDb(db: KernelDb, workspaceDir: string): void {
  const tables = db.raw
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'`,
    )
    .all() as Array<{ name: string }>;
  db.raw.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.raw.exec('BEGIN;');
    for (const { name } of tables) {
      if (name === 'schema_migrations' || name === 'meta' || name === 'kv') continue;
      db.raw.exec(`DELETE FROM "${name}"`);
    }
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', ?, -1, 0, ?)`,
      )
      .run(workspaceDir, Date.now());
    db.raw.exec('COMMIT;');
  } catch (err) {
    try { db.raw.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.raw.exec('PRAGMA foreign_keys = ON;');
  }
}

async function fetchJson(
  url: string,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const res = await fetch(url, { headers });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

describe('Owner-only read-only GET /api/issues/:id/diff functional, security & test-evidence suite', () => {
  let tmpDir: string;
  let repoDir: string;
  let uncontrolledRepoDir: string;
  let db: KernelDb;
  let kernel: KernelServer;
  let client: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;
  const ownerPassphrase = 'owner-secret-passphrase-i3827';
  const editorToken = 'editor-token-i3827';

  const ownerHeaders = { Authorization: `Bearer ${ownerPassphrase}` };
  const reviewEnv = () => ({
    ...process.env, GIT_CONFIG_GLOBAL: path.join(tmpDir, 'gitconfig'),
    // Never contact a real remote. The PR test provides a local receive-pack transport.
    GIT_SSH_COMMAND: `sh "${path.join(tmpDir, 'review-ssh.sh')}"`,
  });
  const editorHeaders = { Authorization: `Bearer ${editorToken}` };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3827-diff-'));
    repoDir = path.join(tmpDir, 'workspace', 'controlled-repo');
    uncontrolledRepoDir = path.join(tmpDir, 'outside-repo');

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    db = openKernelDb(dbPath);
    resetKernelDb(db, path.join(tmpDir, 'workspace'));

    kernel = new KernelServer(db, {
      socketPath,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    client = new KernelClient(socketPath);
    await client.connect();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: ownerPassphrase,
      env: reviewEnv(),
      editorToken,
      workFileRoots: [path.join(tmpDir, 'workspace')],
    });
    baseUrl = gw.address().url;
  });

  beforeEach(() => {
    fs.rmSync(path.join(tmpDir, 'workspace'), { recursive: true, force: true });
    fs.rmSync(uncontrolledRepoDir, { recursive: true, force: true });
    fs.rmSync(path.join(tmpDir, 'issue-merges'), { recursive: true, force: true });
    fs.rmSync(path.join(tmpDir, 'gitconfig'), { force: true });
    initGitRepo(repoDir);
    initGitRepo(uncontrolledRepoDir);
    resetKernelDb(db, path.join(tmpDir, 'workspace'));
  });

  after(async () => {
    await gw.close();
    await client.close();
    await kernel.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function insertWorkerActor(opts: {
    id: string;
    issueId: string | null;
    projectId?: string | null;
    workspace: Record<string, unknown> | null;
    workDir?: string | null;
  }): void {
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, issue_id, workspace_json, budget_cents, spent_cents, updated_at)
         VALUES (?, 'worker', ?, 'agent1', ?, 'idle', 'delegate:agy', ?, ?, ?, -1, 0, ?)`,
      )
      .run(
        opts.id,
        opts.id,
        opts.projectId ?? null,
        opts.workDir ?? null,
        opts.issueId,
        opts.workspace ? JSON.stringify(opts.workspace) : null,
        Date.now(),
      );
  }

  function insertMessageMeta(opts: {
    id: string;
    actorId: string;
    turnId?: string | null;
    role: string;
    kind: string;
    summary?: string;
    createdAt: number;
    meta: Record<string, unknown>;
  }): void {
    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
      )
      .run(
        opts.id,
        opts.actorId,
        opts.turnId ?? null,
        opts.role,
        opts.kind,
        opts.summary ?? '',
        opts.createdAt,
        JSON.stringify(opts.meta),
      );
  }

  function writeStepsCasBlob(steps: readonly unknown[]): string {
    const tracesDir = path.join(tmpDir, 'traces');
    const json = JSON.stringify(steps);
    const sha = crypto.createHash('sha256').update(json, 'utf8').digest('hex');
    const dir = path.join(tracesDir, sha.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sha}.zst`), zstdCompressSync(Buffer.from(json, 'utf8')));
    return sha;
  }

  it('enforces Owner-only auth, Cache-Control: no-store, strict opaque query validation, and never falls back to main workspace', async () => {
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3827',
        num: 3827,
        title: 'No worktree attached',
        body: `Please inspect ${repoDir}`,
        status: 'doing',
        assigneeId: 'agent1',
        createdBy: 'user',
        meta: { worktreeRoot: repoDir, branch: 'main' },
      },
    });

    // Anonymous -> 401
    const anon = await fetchJson(`${baseUrl}/api/issues/I3827/diff`);
    assert.equal(anon.status, 401);
    assert.equal(anon.headers.get('cache-control'), 'no-store');

    // Editor -> 403 (Owner-only)
    const editor = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, editorHeaders);
    assert.equal(editor.status, 403);
    assert.equal(editor.headers.get('cache-control'), 'no-store');

    // Owner on unassociated issue -> { reviews: [] } (NEVER falls back to main workspace!)
    const empty = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('cache-control'), 'no-store');
    assert.equal(empty.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(empty.body, { reviews: [] });

    // Unknown issue -> 404
    const missing = await fetchJson(`${baseUrl}/api/issues/I99999/diff`, ownerHeaders);
    assert.equal(missing.status, 404);

    // Reject client path / ref / cmd / unknown params / malformed opaque IDs -> 400
    const badQueries = [
      '?path=/etc/passwd',
      '?ref=HEAD',
      '?branch=main',
      '?repo=' + encodeURIComponent(repoDir),
      '?review=../../etc/passwd',
      '?review=HEAD',
      '?review=--ext-diff',
      '?file=file_0123456789abcdef01234567',
      '?review=rev_0123456789abcdef01234567&file=src/index.ts',
      '?review=rev_0123456789abcdef01234567&extra=1',
    ];
    for (const q of badQueries) {
      const res = await fetchJson(`${baseUrl}/api/issues/I3827/diff${q}`, ownerHeaders);
      assert.equal(res.status, 400, `Expected 400 for query ${q}, got ${res.status}`);
    }

    // Forged well-formed opaque ID -> 404
    const forged = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=rev_0123456789abcdef01234567`,
      ownerHeaders,
    );
    assert.equal(forged.status, 404);
  });

  it('rejects uncontrolled repos, main-repo bindings, symlinked worktrees, and target-branch spoofing', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I3827', num: 3827, title: 'Ownership validation', status: 'doing', createdBy: 'user' },
    });

    // 1. Worktree of uncontrolled repo outside authorized roots
    const outsideWt = path.join(uncontrolledRepoDir, '.worktrees', 'wt-outside');
    git(uncontrolledRepoDir, ['worktree', 'add', '-b', 'leaf/wt-outside', outsideWt, 'main']);
    insertWorkerActor({
      id: 'w-outside',
      issueId: 'I3827',
      workspace: {
        kind: 'worktree',
        id: 'wt-outside',
        root: outsideWt,
        repo: uncontrolledRepoDir,
        branch: 'leaf/wt-outside',
        writeScope: ['.'],
      },
    });

    // 2. Worker bound directly to main checkout (not a linked worktree)
    insertWorkerActor({
      id: 'w-main-direct',
      issueId: 'I3827',
      workspace: {
        kind: 'worktree',
        id: 'wt-main',
        root: repoDir,
        repo: repoDir,
        branch: 'main',
        writeScope: ['.'],
      },
    });

    // 3. Symlinked worktree directory inside .worktrees pointing to real linked worktree
    const realWt = path.join(repoDir, '.worktrees', 'wt-real-target');
    const symWt = path.join(repoDir, '.worktrees', 'wt-symlink');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/wt-real-target', realWt, 'main']);
    fs.symlinkSync(realWt, symWt, 'dir');
    insertWorkerActor({
      id: 'w-symlink',
      issueId: 'I3827',
      workspace: {
        kind: 'worktree',
        id: 'wt-symlink',
        root: symWt,
        repo: repoDir,
        branch: 'leaf/wt-real-target',
        writeScope: ['.'],
      },
    });

    // 4. Worker with kind='dir' pointing to main repo
    insertWorkerActor({
      id: 'w-dir-only',
      issueId: 'I3827',
      workspace: { kind: 'dir', root: repoDir },
      workDir: repoDir,
    });

    const res = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { reviews: [] });
  });

  it('allows local no-auth diff actions only for direct loopback browser requests', async t => {
    const num = 1;
    const id = `I${num}`;
    await client.request({
      op: 'issue.create',
      issue: { id, num, title: 'Direct review', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'direct'), branch = 'leaf/direct';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id: 'direct', issueId: id,
      workspace: { kind: 'worktree', id: 'direct', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });
    const local = await startGateway({
      port: 0, stateDbPath: path.join(tmpDir, 'state.db'), tracesDir: path.join(tmpDir, 'traces'),
      socketPath: path.join(tmpDir, 'kernel.sock'), workFileRoots: [path.join(tmpDir, 'workspace')], env: {},
    });
    t.after(() => local.close());
    const url = `${local.address().url}/api/issues/${id}/diff`;
    const list = await (await fetch(url)).json();
    const post = (headers: Record<string, string>) => fetch(`${url}?review=${list.reviews[0].id}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action: 'path' }),
    });
    assert.deepEqual(await (await post({})).json(), { path: fs.realpathSync(wt) });
    assert.equal((await post({ Origin: 'https://console.example.test' })).status, 403);
    for (const name of ['Forwarded', 'X-Forwarded-For', 'X-Forwarded-Proto', 'X-Forwarded-Host', 'X-Real-IP']) {
      assert.equal((await post({ [name]: '127.0.0.1' })).status, 403);
    }
  });

  it('previews live changes separately and removes only a confirmed clean idle worktree', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4405', num: 4405, title: 'Live review', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'live'), branch = 'leaf/live';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id: 'live', issueId: 'I4405',
      workspace: { kind: 'worktree', id: 'live', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });
    const url = `${baseUrl}/api/issues/I4405/diff`;
    const reviewUrl = async () => {
      const list = await fetchJson(url, ownerHeaders);
      return `${url}?review=${(list.body.reviews as { id: string }[])[0].id}`;
    };
    let review = await reviewUrl();
    const post = (action: string, confirm?: string, headers = ownerHeaders) => fetch(review, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ action, confirm }),
    });
    assert.equal((await post('path', undefined, editorHeaders)).status, 403);
    assert.deepEqual(await (await post('path')).json(), { path: fs.realpathSync(wt) });
    assert.equal((await post('discard')).status, 400);
    fs.writeFileSync(path.join(wt, 'README.md'), 'in index\n');
    git(wt, ['add', 'README.md']);
    fs.writeFileSync(path.join(wt, 'README.md'), 'on disk\n');
    fs.writeFileSync(path.join(wt, 'new.ts'), 'new content\n');
    fs.writeFileSync(path.join(wt, '.env'), 'private');
    fs.symlinkSync(path.join(wt, '.env'), path.join(wt, 'link'));
    assert.equal((await post('discard', branch)).status, 409);
    review = await reviewUrl();
    const { body } = await fetchJson(review, ownerHeaders);
    assert.deepEqual(body.files, []);
    const previews = new Map();
    for (const f of body.workspaceFiles as { id: string; stage: string; path: string }[]) {
      const patch = await fetchJson(`${review}&file=${f.id}`, ownerHeaders);
      previews.set(f.path + f.stage, patch.body.patch);
    }
    assert.equal(previews.size, 4);
    assert.match(previews.get('README.mdstaged'), /\+in index/);
    assert.match(previews.get('README.mdunstaged'), /-in index\n\+on disk/);
    assert.match(previews.get('new.tsuntracked'), /\+new content/);
    assert.equal(previews.get('linkuntracked'), '');
    git(wt, ['restore', '--staged', '--worktree', '.']);
    for (const file of ['link', 'new.ts']) fs.unlinkSync(path.join(wt, file));
    db.raw.prepare("UPDATE actors SET status='running' WHERE id='live'").run();
    assert.equal((await post('discard', branch)).status, 409);
    db.raw.prepare("UPDATE actors SET status='idle' WHERE id='live'").run();
    // Ignored files (e.g. .git/info/exclude, .env, node_modules) match GET /diff dirty=false and must not block discard.
    fs.appendFileSync(path.join(repoDir, '.git/info/exclude'), '\nignored-local\n');
    fs.writeFileSync(path.join(wt, 'ignored-local'), 'ephemeral');
    review = await reviewUrl();
    assert.equal((await post('discard', branch)).status, 200);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(git(repoDir, ['rev-parse', branch]), git(repoDir, ['rev-parse', 'main']));
    const reboundActor = await client.request<{ workDir: string | null; workspace?: { kind: string } | null }>({
      op: 'actor.get',
      actorId: 'live',
    });
    assert.equal(reboundActor.workDir, fs.realpathSync(repoDir));
    assert.equal(reboundActor.workspace?.kind, 'dir');
  });

  it('R73-3: discards worktree with materialized .env/node_modules, unbinds actors & leases, and retains committed diff fallback after merging', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4349', num: 4349, title: 'R73-3 discard consistency', status: 'doing', createdBy: 'user' },
    });
    // Add .gitignore for .env.local and node_modules (standard repo setup; initGitRepo tracks .env itself)
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.env.local\nnode_modules\n', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
    git(repoDir, ['add', '.gitignore']);
    git(repoDir, ['commit', '-m', 'add gitignore']);

    const wt = path.join(repoDir, '.worktrees', 'r73-worker');
    const branch = 'leaf/r73-worker';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    // Materialized ignored artifacts inside worktree
    fs.writeFileSync(path.join(wt, '.env.local'), 'LOCAL_DEV=1\n', 'utf8');
    fs.symlinkSync(path.join(repoDir, 'node_modules'), path.join(wt, 'node_modules'), 'dir');
    // Commit a real source change on the worker branch
    fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const r73Fixed = true;\n', 'utf8');
    git(wt, ['add', 'feature.ts']);
    git(wt, ['commit', '-m', 'feat: r73 change']);

    insertWorkerActor({
      id: 'r73-worker',
      issueId: 'I4349',
      workDir: wt,
      workspace: { kind: 'worktree', id: 'r73-worker', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });
    // Secondary actor sharing the same worktree path
    insertWorkerActor({
      id: 'r73-helper',
      issueId: 'I4349',
      workDir: wt,
      workspace: { kind: 'dir', root: wt },
    });

    const url = `${baseUrl}/api/issues/I4349/diff`;
    const listBefore = await fetchJson(url, ownerHeaders);
    assert.equal(listBefore.status, 200);
    const reviewsBefore = listBefore.body.reviews as Array<Record<string, unknown>>;
    assert.equal(reviewsBefore.length, 1);
    assert.equal(reviewsBefore[0].dirty, false);
    assert.equal(reviewsBefore[0].commits, 1);
    assert.equal(reviewsBefore[0].worktreeRemoved, undefined);

    const reviewIdBefore = String(reviewsBefore[0].id);
    const postAction = (revId: string, body: Record<string, unknown>) =>
      fetch(`${url}?review=${revId}`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Secondary actor running on the same worktree must block discard (409 WORKTREE_BUSY)
    db.raw.prepare("UPDATE actors SET status='running' WHERE id='r73-helper'").run();
    const busyRes = await postAction(reviewIdBefore, { action: 'discard', confirm: branch });
    assert.equal(busyRes.status, 409);
    assert.equal(fs.existsSync(wt), true);
    db.raw.prepare("UPDATE actors SET status='idle' WHERE id='r73-helper'").run();

    // Active turn lease on this worktree must block discard (409 WORKTREE_BUSY)
    const activeLease = await client.request<{ ok: boolean; lease?: { leaseId: string; leaseEpoch: number } }>({
      op: 'worktree_lease.acquire',
      leaseId: 'wl-r73-active',
      nodeId: 'local',
      actorId: 'r73-worker',
      turnId: 'turn-r73-active',
      worktreePath: wt,
      branch,
    });
    assert.equal(activeLease.ok, true);
    assert.equal((await postAction(reviewIdBefore, { action: 'discard', confirm: branch })).status, 409);
    assert.equal(fs.existsSync(wt), true);
    await client.request({ op: 'worktree_lease.release', leaseId: 'wl-r73-active' });

    // Idle lease (no active turnId) must be automatically released during discard
    const idleLease = await client.request<{ ok: boolean }>({
      op: 'worktree_lease.acquire',
      leaseId: 'wl-r73-idle',
      nodeId: 'local',
      actorId: 'r73-worker',
      worktreePath: wt,
      branch,
    });
    assert.equal(idleLease.ok, true);

    // Now discard succeeds despite ignored .env.local and symlinked node_modules
    const discardRes = await postAction(reviewIdBefore, { action: 'discard', confirm: branch });
    assert.equal(discardRes.status, 200);
    assert.equal(fs.existsSync(wt), false);
    const remainingLeases = await client.request<{ leases: unknown[] }>({
      op: 'worktree_lease.list',
      actorId: 'r73-worker',
      activeOnly: true,
    });
    assert.equal(remainingLeases.leases.length, 0);
    // Main repo node_modules target must remain untouched
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'node_modules', 'pkg', 'index.js'), 'utf8'),
      'module.exports = 1;\n',
    );

    // Both primary and secondary actors must be unbound to existing repoTopLevel (no dangling work_dir)
    const repoReal = fs.realpathSync(repoDir);
    const primaryAfter = await client.request<{
      workDir: string | null;
      workspace?: { kind: string; root?: string; retainedBranch?: { repo: string; branch: string } } | null;
    }>({ op: 'actor.get', actorId: 'r73-worker' });
    assert.equal(primaryAfter.workDir, repoReal);
    assert.equal(primaryAfter.workspace?.kind, 'dir');
    assert.equal(primaryAfter.workspace?.root, repoReal);
    assert.equal(primaryAfter.workspace?.retainedBranch?.branch, branch);
    assert.equal(fs.existsSync(primaryAfter.workDir!), true);

    const helperAfter = await client.request<{ workDir: string | null; workspace?: { kind: string } | null }>({
      op: 'actor.get',
      actorId: 'r73-helper',
    });
    assert.equal(helperAfter.workDir, repoReal);
    assert.equal(helperAfter.workspace?.kind, 'dir');

    // GET /diff STILL exposes the retained branch commits, file list, single-file patch, and merge preflight!
    const listAfter = await fetchJson(url, ownerHeaders);
    assert.equal(listAfter.status, 200);
    const reviewsAfter = listAfter.body.reviews as Array<Record<string, unknown>>;
    assert.equal(reviewsAfter.length, 1);
    assert.equal(reviewsAfter[0].branch, branch);
    assert.equal(reviewsAfter[0].commits, 1);
    assert.equal(reviewsAfter[0].dirty, false);
    assert.equal(reviewsAfter[0].worktreeRemoved, true);

    const retainedReviewId = String(reviewsAfter[0].id);
    const detailAfter = await fetchJson(`${url}?review=${retainedReviewId}`, ownerHeaders);
    assert.equal(detailAfter.status, 200);
    const committedFiles = detailAfter.body.files as Array<{ id: string; path: string }>;
    assert.equal(committedFiles.length, 1);
    assert.equal(committedFiles[0].path, 'feature.ts');

    const patchAfter = await fetchJson(
      `${url}?review=${retainedReviewId}&file=${committedFiles[0].id}`,
      ownerHeaders,
    );
    assert.equal(patchAfter.status, 200);
    assert.match(String(patchAfter.body.patch), /\+export const r73Fixed = true;/);

    // Preflight still succeeds on retained branch; path & discard return 409 WORKTREE_REMOVED
    const preflightAfter = await postAction(retainedReviewId, { action: 'preflight' });
    assert.equal(preflightAfter.status, 200);
    assert.deepEqual(await preflightAfter.json(), { state: 'clean' });
    assert.equal((await postAction(retainedReviewId, { action: 'path' })).status, 409);
    assert.equal((await postAction(retainedReviewId, { action: 'discard', confirm: branch })).status, 409);

    // Fast-forwarding a retained branch keeps the landed changes available.
    git(repoDir, ['merge', '--ff-only', branch]);
    const listMerged = await fetchJson(url, ownerHeaders);
    assert.equal(listMerged.status, 200);
    assert.deepEqual((listMerged.body.reviews as IssueDiffReviewSummary[]).map(r => [r.state, r.head, r.totals.files]),
      [['merged', reviewsAfter[0].head, 1]]);
  });

  it('serves only landed changes for a closed issue after branch and workspace cleanup', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4692', num: 4692, title: 'Merge history', status: 'doing', createdBy: 'user' },
    });
    await client.request({
      op: 'issue.close',
      close: { issueId: 'I4692', status: 'done', summary: 'merged', idempotencyKey: 'done-4692' },
    });
    db.raw.prepare("UPDATE actors SET workspace_json = ? WHERE id = 'agent1'").run(JSON.stringify({ kind: 'dir', root: repoDir }));
    const branch = 'leaf/del-worker/head';
    insertWorkerActor({ id: 'del-worker', issueId: 'I4692', workspace: null });
    insertWorkerActor({ id: 'outside', issueId: 'I4692', workspace: { kind: 'dir', root: uncontrolledRepoDir } });
    const subject = `Merge branch '${branch}' into main`;
    const message = `${subject}\n\nIssue: I100\nIssue: I4692`;
    const url = `${baseUrl}/api/issues/I4692/diff`;
    const merge = (repo: string, msg: string) => {
      git(repo, ['switch', '-c', branch]);
      fs.appendFileSync(path.join(repo, 'README.md'), 'worker change\n');
      git(repo, ['commit', '-am', 'worker']);
      git(repo, ['switch', 'main']);
      git(repo, ['merge', '--no-ff', '-m', msg, branch]);
      git(repo, ['branch', '-d', branch]);
      return git(repo, ['rev-parse', 'HEAD']);
    };
    merge(uncontrolledRepoDir, message);
    merge(repoDir, "Merge branch 'leaf/unrelated/head' into main");
    merge(repoDir, "Merge branch 'leaf/outside/head' into main");
    merge(repoDir, `${subject}\n\nIssue: I46920`);
    merge(repoDir, `${subject}\n\nIssue: I4692\n\nbody only`);
    git(repoDir, ['commit', '--allow-empty', '-m', message]);
    assert.deepEqual((await fetchJson(url, ownerHeaders)).body, { reviews: [] });

    git(repoDir, ['switch', '-c', branch]);
    fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'worker version\n');
    fs.appendFileSync(path.join(repoDir, '.env'), 'PRIVATE=hidden\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'feature']);
    git(repoDir, ['switch', 'main']);
    fs.writeFileSync(path.join(repoDir, 'main-only.ts'), 'main only\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'unrelated main change']);
    const base = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['merge', '--no-ff', '--no-commit', branch]);
    fs.writeFileSync(path.join(repoDir, 'feature.ts'), `landed version in ${repoDir}\n`);
    git(repoDir, ['commit', '-am', message]);
    const head = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['branch', '-d', branch]);
    // A title without trailers still maps to the issue through its worker,
    // even after kill has cleared workspace_json and removed the branch.
    const latest = merge(repoDir, `Merge branch '${branch}'`);
    fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'local unrelated version\n');

    assert.equal((await fetchJson(url, editorHeaders)).status, 403);
    const list = await fetchJson(url, ownerHeaders);
    assert.equal(list.status, 200);
    const reviews = list.body.reviews as IssueDiffReviewSummary[];
    assert.deepEqual(reviews.map(r => [r.state, r.head]), [['merged', latest], ['merged', head]]);
    assert.equal(reviews[0].branch, branch);
    const byTitle = await fetchJson(`${url}?review=${reviews[0].id}`, ownerHeaders);
    assert.equal(byTitle.status, 200);
    assert.equal((byTitle.body.files as { path: string }[])[0].path, 'README.md');
    db.raw.prepare("UPDATE actors SET issue_id = NULL WHERE id = 'del-worker'").run();
    assert.equal((await fetchJson(`${url}?review=${reviews[0].id}`, ownerHeaders)).status, 409);
    const review = reviews[1];
    assert.equal(review.actorId, 'del-worker');
    assert.equal(review.base, base);
    assert.equal(review.commits, 1);
    assert.equal(review.dirty, false);
    assert.deepEqual(review.totals, { files: 1, added: 1, deleted: 0 });
    const detailUrl = `${url}?review=${review.id}`;
    git(repoDir, ['commit', '--allow-empty', '-m', 'main advanced']);
    const detail = await fetchJson(detailUrl, ownerHeaders);
    assert.deepEqual(detail.body.workspaceFiles, []);
    const files = detail.body.files as Array<{ path: string; id: string }>;
    assert.deepEqual(files.map(f => f.path), ['feature.ts']);
    const patch = await fetchJson(`${detailUrl}&file=${files[0].id}`, ownerHeaders);
    assert.match(String(patch.body.patch), /\+landed version in \[REDACTED_PATH\]/);
    assert.doesNotMatch(JSON.stringify([list.body, detail.body, patch.body]), /worker version|local unrelated|\.env|leaf-i3827-diff-/);
    for (const action of ['preflight', 'path', 'discard']) {
      const result = await fetch(detailUrl, {
        method: 'POST', headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, confirm: branch }),
      });
      assert.equal(result.status, 409);
      assert.equal((await result.json()).code, 'REVIEW_MERGED');
    }
    assert.equal(fs.readFileSync(path.join(repoDir, 'feature.ts'), 'utf8'), 'local unrelated version\n');
    git(repoDir, ['restore', 'feature.ts']);
    git(repoDir, ['switch', '-c', 'unrelated', base]);
    assert.equal((await fetchJson(detailUrl, ownerHeaders)).status, 409);
  });

  it('distinguishes the merged tip from new active edits and bounds historical files and patches', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4692', num: 4692, title: 'Mixed history', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'live'), branch = 'leaf/live';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id: 'live', issueId: 'I4692',
      workspace: { kind: 'worktree', id: 'live', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });
    for (let i = 0; i < ISSUE_DIFF_MAX_FILES; i++) fs.writeFileSync(path.join(wt, `z${i}`), 'test\n');
    fs.writeFileSync(path.join(wt, 'lines'), 'line\n'.repeat(2200));
    fs.writeFileSync(path.join(wt, 'bytes'), 'a'.repeat(ISSUE_DIFF_MAX_PATCH_BYTES + 1));
    git(wt, ['add', '.']);
    git(wt, ['commit', '-m', 'large change']);
    git(repoDir, ['merge', '--no-ff', '-m', `Merge branch '${branch}' into main\n\nIssue: I4692`, branch]);
    const url = `${baseUrl}/api/issues/I4692/diff`;
    const list = async () => (await fetchJson(url, ownerHeaders)).body.reviews as IssueDiffReviewSummary[];
    const history = await list();
    assert.deepEqual(history.map(r => r.state), ['merged']);
    assert.equal(history[0].partial, true);
    const detailUrl = `${url}?review=${history[0].id}`;
    const files = (await fetchJson(detailUrl, ownerHeaders)).body.files as Array<{ path: string; id: string }>;
    assert.equal(files.length, ISSUE_DIFF_MAX_FILES);
    for (const file of files.slice(0, 2)) {
      const { body } = await fetchJson(`${detailUrl}&file=${file.id}`, ownerHeaders);
      assert.equal(body.reason, file.path === 'lines' ? 'line_limit' : 'size_limit');
      assert.equal(body.truncated, true);
      assert.ok(Buffer.byteLength(String(body.patch)) <= ISSUE_DIFF_MAX_PATCH_BYTES);
      assert.ok(String(body.patch).trimEnd().split('\n').length <= ISSUE_DIFF_MAX_PATCH_LINES);
    }
    fs.appendFileSync(path.join(wt, 'README.md'), 'new change\n');
    assert.deepEqual((await list()).map(r => [r.state, r.dirty]), [['active', true], ['merged', false]]);
    git(wt, ['commit', '-am', 'new change']);
    assert.deepEqual((await list()).map(r => [r.state, r.commits]), [['active', 1], ['merged', 1]]);
  });

  it('replays custom merges and linear commits by trailer without exposing subjects or duplicating source commits', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4720', num: 4720, title: 'Native Git', status: 'doing', createdBy: 'user' },
    });
    db.raw.prepare("UPDATE actors SET workspace_json = ? WHERE id = 'agent1'").run(JSON.stringify({ kind: 'dir', root: repoDir }));
    const url = `${baseUrl}/api/issues/I4720/diff`;
    const list = async () => (await fetchJson(url, ownerHeaders)).body.reviews as IssueDiffReviewSummary[];
    const wt = path.join(repoDir, '.worktrees', 'native'), branch = 'leaf/native/head';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id: 'native', issueId: 'I4720',
      workspace: { kind: 'worktree', id: 'native', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });
    const commit = (body: string) => {
      fs.appendFileSync(path.join(wt, 'README.md'), 'new line\n');
      git(wt, ['commit', '-am', 'worker', '-m', body]);
      return git(wt, ['rev-parse', 'HEAD']);
    };
    commit('Issue: I4720');
    commit('second commit');
    git(repoDir, ['merge', '--no-ff', branch, '-m', `Integrate ${repoDir}`, '-m', 'Issue: I4720']);
    const merged = git(repoDir, ['rev-parse', 'HEAD']);
    assert.deepEqual((await list()).map(r => [r.state, r.head, r.commits]), [['merged', merged, 2]]);
    git(wt, ['merge', '--ff-only', 'main']);
    commit('Issue: I47200');
    const base = commit('Issue: I4720\n\nbody only');
    const ff = commit('Issue: I4720');
    git(repoDir, ['merge', '--ff-only', branch]);
    git(repoDir, ['worktree', 'remove', wt]);
    git(repoDir, ['branch', '-d', branch]);
    db.raw.prepare("UPDATE actors SET workspace_json = NULL WHERE id = 'native'").run();
    const reviews = await list();
    assert.deepEqual(reviews.map(r => [r.state, r.head, r.commits]), [['merged', ff, 1], ['merged', merged, 2]]);
    assert.equal(reviews[0].base, base);
    assert.doesNotMatch(JSON.stringify(reviews), /Integrate|leaf-i3827-diff-/);
    for (const review of reviews) {
      const detailUrl = `${url}?review=${review.id}`;
      const files = (await fetchJson(detailUrl, ownerHeaders)).body.files as { id: string; added: number }[];
      assert.equal(files[0].added, review.commits);
      const patch = await fetchJson(`${detailUrl}&file=${files[0].id}`, ownerHeaders);
      assert.match(String(patch.body.patch), /\+new line/);
      const action = await fetch(detailUrl, {
        method: 'POST', headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'preflight' }),
      });
      assert.equal(action.status, 409);
      assert.equal((await action.json()).code, 'REVIEW_MERGED');
    }
  });

  it('recovers untagged fast-forwards after closure while preserving follow-up edits', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4720', num: 4720, title: 'Legacy FF', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'legacy'), branch = 'leaf/legacy/head';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id: 'legacy', issueId: 'I4720',
      workspace: { kind: 'worktree', id: 'legacy', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });
    fs.appendFileSync(path.join(wt, 'README.md'), 'legacy\n');
    git(wt, ['commit', '-am', 'no trailer']);
    git(repoDir, ['merge', '--ff-only', branch]);
    await client.request({
      op: 'issue.close',
      close: { issueId: 'I4720', status: 'done', summary: 'merged', idempotencyKey: 'done-4720' },
    });
    const url = `${baseUrl}/api/issues/I4720/diff`;
    const list = async () => (await fetchJson(url, ownerHeaders)).body.reviews as IssueDiffReviewSummary[];
    assert.deepEqual((await list()).map(r => [r.state, r.totals.files]), [['merged', 1]]);
    fs.appendFileSync(path.join(wt, 'README.md'), 'follow-up\n');
    assert.deepEqual((await list()).map(r => [r.state, r.dirty]), [['active', true], ['merged', false]]);
    git(wt, ['commit', '-am', 'new work']);
    assert.deepEqual((await list()).map(r => [r.state, r.commits]), [['active', 1], ['merged', 1]]);
  });

  async function actionFixture(withCommits = true) {
    const num = 51, issueId = `I${num}`, id = 'review-actions', branch = `leaf/${id}/head`;
    await client.request({ op: 'issue.create', issue: { id: issueId, num, title: 'Accept', status: 'doing', createdBy: 'user' } });
    const wt = path.join(repoDir, '.worktrees', id);
    const base = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id, issueId, workDir: wt,
      workspace: { kind: 'worktree', id, root: wt, repo: repoDir, branch, writeScope: ['.'], baseOid: base },
    });
    if (withCommits) {
      fs.writeFileSync(path.join(wt, 'work.ts'), 'first\n');
      git(wt, ['add', 'work.ts']);
      git(wt, ['commit', '-m', 'first']);
      fs.appendFileSync(path.join(wt, 'README.md'), 'second\n');
      git(wt, ['commit', '-am', 'second']);
    }
    const head = git(wt, ['rev-parse', 'HEAD']);
    const url = () => `${baseUrl}/api/issues/${issueId}/diff`;
    const list = async () => (await fetchJson(url(), ownerHeaders)).body.reviews as IssueDiffReviewSummary[];
    const post = (review: IssueDiffReviewSummary, action: string, body = {}, headers = {}) =>
      fetch(`${url()}?review=${review.id}`, {
        method: 'POST', headers: { ...ownerHeaders, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ action, ...body }),
      });
    return { wt, branch, id, issueId, base, head, url, list, post };
  }

  it('fast-forwards the reviewed range, optionally cleans up and replays after actor, reflog and Gateway restart', async () => {
    const { wt, branch, id, issueId, base, head, url, list, post } = await actionFixture();
    const [review] = await list();
    for (const action of ['merge', 'open-in-editor', 'apply_local', 'prepare_pr']) {
      assert.equal((await post(review, action, {}, editorHeaders)).status, 403);
      assert.equal((await post(review, action, { path: uncontrolledRepoDir })).status, 400);
    }
    const remote = await post(review, 'open-in-editor', {}, { 'X-Forwarded-Host': 'example.com' });
    assert.equal(remote.status, 403);
    assert.deepEqual(await remote.json(), {
      ok: false,
      error: '当前通过远端浏览器访问，无法直接唤起服务端本机编辑器',
      code: 'REMOTE_CLIENT',
      reason: 'remote-client',
    });
    assert.equal((await post(review, 'merge', { cleanup: true })).status, 400);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    fs.writeFileSync(path.join(repoDir, 'scratch.md'), 'notes');
    const result = await post(review, 'merge', { cleanup: true, confirm: branch });
    assert.deepEqual(await result.json(), { ok: true, removed: true });
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), head);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.readFileSync(path.join(repoDir, 'scratch.md'), 'utf8'), 'notes');
    assert.equal(git(repoDir, ['branch', '--list', branch]), '');
    const actor = await client.request<{ workspace: { retainedBranch?: unknown } }>({ op: 'actor.get', actorId: id });
    assert.equal(actor.workspace.retainedBranch, undefined);
    git(repoDir, ['commit', '--allow-empty', '-m', 'later']);
    git(repoDir, ['reflog', 'expire', '--expire=now', '--all']);
    db.raw.prepare("UPDATE actors SET workspace_json = NULL, issue_id = NULL WHERE id = ?").run(id);
    await client.request({
      op: 'issue.close', close: { issueId, status: 'done', summary: 'merged', idempotencyKey: 'close-merged' },
    });
    await gw.close();
    gw = await startGateway({
      host: '127.0.0.1', port: 0, stateDbPath: path.join(tmpDir, 'state.db'), tracesDir: path.join(tmpDir, 'traces'),
      socketPath: path.join(tmpDir, 'kernel.sock'), requireAuth: true, authPassphrase: ownerPassphrase,
      env: reviewEnv(),
      editorToken,
      workFileRoots: [path.join(tmpDir, 'workspace')],
    });
    baseUrl = gw.address().url;
    const reviews = await list();
    assert.deepEqual(reviews.map(r => [r.state, r.base, r.head, r.commits, r.totals.files]), [['merged', base, head, 2, 2]]);
    const detailUrl = `${url()}?review=${reviews[0].id}`;
    const files = (await fetchJson(detailUrl, ownerHeaders)).body.files as { path: string; id: string }[];
    assert.deepEqual(files.map(f => f.path), ['README.md', 'work.ts']);
    assert.match(String((await fetchJson(detailUrl + '&file=' + files[1].id, ownerHeaders)).body.patch), /\+first/);
    assert.equal((await post(reviews[0], 'merge')).status, 409);
    git(repoDir, ['switch', '-c', 'other', base]);
    assert.equal((await fetchJson(detailUrl, ownerHeaders)).status, 409);
    assert.deepEqual(await list(), []);
  });

  it('squashes reviewed commits into one commit with the configured identity and cleans the source branch', async () => {
    const { wt, branch, base, head, list, post } = await actionFixture();
    const [review] = await list();
    const response = await post(review, 'merge', {
      mode: 'squash', message: 'Ship reviewed work', cleanup: true, confirm: branch,
    });
    assert.equal(response.status, 200, await response.clone().text());
    const landed = git(repoDir, ['rev-parse', 'HEAD']);
    assert.notEqual(landed, head);
    assert.equal(git(repoDir, ['log', '-1', '--format=%P']), base);
    assert.equal(git(repoDir, ['log', '-1', '--format=%s']), 'Ship reviewed work');
    assert.equal(git(repoDir, ['log', '-1', '--format=%an <%ae>']), 'Test Author <test@example.com>');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD^{tree}']), git(repoDir, ['rev-parse', head + '^{tree}']));
    assert.equal(git(repoDir, ['branch', '--list', branch]), '');
    assert.equal(fs.existsSync(wt), false);
    const [historical] = await list();
    assert.equal(historical.state, 'merged');
    assert.equal(historical.head, landed);
    assert.equal(historical.commits, 1);
  });

  it('preserves the source branch when squash cleanup sees a different tree, source tip or target ancestry', async () => {
    const { wt, base, head, branch, list, post } = await actionFixture();
    const [review] = await list();
    assert.equal((await post(review, 'merge', { mode: 'squash' })).status, 200);
    git(repoDir, ['worktree', 'remove', wt]);
    const target = { ...review, repoTopLevel: repoDir };
    const squash = {
      head: git(repoDir, ['rev-parse', 'HEAD']), base, mergedSourceHead: head,
      squashTree: git(repoDir, ['rev-parse', 'HEAD^{tree}']),
    };
    assert.equal(await deleteLandedBranch(target, { ...squash, squashTree: git(repoDir, ['rev-parse', base + '^{tree}']) }), false);
    const next = git(repoDir, ['commit-tree', squash.squashTree, '-p', head, '-m', 'follow-up']);
    git(repoDir, ['update-ref', 'refs/heads/' + branch, next, head]);
    assert.equal(await deleteLandedBranch(target, squash), false);
    assert.equal(git(repoDir, ['rev-parse', branch]), next);
    git(repoDir, ['update-ref', 'refs/heads/' + branch, head, next]);
    git(repoDir, ['switch', '-c', 'separate', base]);
    git(repoDir, ['update-ref', 'refs/heads/main', base, squash.head]);
    assert.equal(await deleteLandedBranch(target, squash), false);
    assert.equal(git(repoDir, ['rev-parse', branch]), head);
  });

  it('signs a divergent squash, preserves target edits and hides only the landed tip without cleanup', async t => {
    try {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(tmpDir, 'review-key')]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('ssh-keygen unavailable');
      throw error;
    }
    const { wt, branch, head, list, post } = await actionFixture();
    const [review] = await list();
    fs.writeFileSync(path.join(repoDir, 'independent'), 'target\n');
    git(repoDir, ['add', 'independent']);
    git(repoDir, ['commit', '-m', 'independent']);
    const parent = git(repoDir, ['rev-parse', 'HEAD']);
    git(repoDir, ['config', 'gpg.format', 'ssh']);
    git(repoDir, ['config', 'user.signingKey', path.join(tmpDir, 'review-key')]);
    git(repoDir, ['config', 'commit.gpgSign', 'true']);
    const result = await post(review, 'merge', { mode: 'squash', message: '   ' });
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(git(repoDir, ['log', '-1', '--format=%P']), parent);
    assert.equal(git(repoDir, ['log', '-1', '--format=%s']), 'Squash merge reviewed changes');
    assert.match(git(repoDir, ['cat-file', 'commit', 'HEAD']), /^gpgsig -----BEGIN SSH SIGNATURE-----/m);
    assert.equal(git(repoDir, ['show', 'HEAD:independent']), 'target');
    assert.equal(git(repoDir, ['show', 'HEAD:work.ts']), 'first');
    assert.equal(git(repoDir, ['rev-parse', branch]), head);
    assert.deepEqual((await list()).map(r => [r.state, r.commits, r.totals.files]), [['merged', 1, 2]]);
    fs.writeFileSync(path.join(wt, 'next'), 'new changes\n');
    assert.equal((await list())[0].dirty, true);
  });

  it('rejects invalid merge options and never cleans up after a failed squash signature', async () => {
    const { wt, branch, base, list, post } = await actionFixture();
    const [review] = await list();
    assert.equal((await post(review, 'merge', { mode: 'rewrite' })).status, 400);
    assert.equal((await post(review, 'merge', { message: '\0' })).status, 400);
    assert.equal((await post(review, 'apply_local', { mode: 'squash' })).status, 400);
    git(repoDir, ['config', 'gpg.format', 'ssh']);
    git(repoDir, ['config', 'user.signingKey', path.join(tmpDir, 'missing-key')]);
    git(repoDir, ['config', 'commit.gpgSign', 'true']);
    const result = await post(review, 'merge', { mode: 'squash', cleanup: true, confirm: branch });
    assert.equal(result.status, 409);
    assert.equal((await result.json()).reason, 'signing');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(fs.existsSync(wt), true);
  });

  it('applies a reviewed range to the local worktree without committing and fails closed on conflicts', async () => {
    const clean = await actionFixture();
    const [cleanReview] = await clean.list();
    fs.writeFileSync(path.join(repoDir, 'local.ts'), 'staged\n');
    git(repoDir, ['add', 'local.ts']);
    const index = git(repoDir, ['write-tree']);
    const applied = await clean.post(cleanReview, 'apply_local');
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), clean.base);
    assert.equal(fs.readFileSync(path.join(repoDir, 'work.ts'), 'utf8'), 'first\n');
    assert.match(git(repoDir, ['status', '--porcelain']), / work\.ts$/m);
    assert.equal(git(repoDir, ['write-tree']), index);
    assert.equal(git(repoDir, ['show', ':local.ts']), 'staged');
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Sample Repo\nsecond\n');

    fs.unlinkSync(path.join(repoDir, 'work.ts'));
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'local conflicting edit\n');
    const blocked = await clean.post(cleanReview, 'apply_local');
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, 'APPLY_LOCAL_CONFLICT');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), clean.base);
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), 'local conflicting edit\n');
    assert.equal(fs.existsSync(path.join(repoDir, 'work.ts')), false);
  });

  const modulePath = 'vendor/lib [test]';
  async function gitlinkFixture(change: 'add' | 'update' | 'delete' = 'update', initialized = true) {
    fs.appendFileSync(path.join(repoDir, '.git', 'info', 'exclude'), '\n.worktrees/\n');
    const origin = fs.mkdtempSync(path.join(tmpDir, 'module-'));
    git(origin, ['init', '-b', 'main']);
    const versions = ['first', 'second'].map(version => {
      fs.writeFileSync(path.join(origin, 'version'), version);
      git(origin, ['add', 'version']);
      git(origin, ['commit', '-m', version]);
      return git(origin, ['rev-parse', 'HEAD']);
    });
    const [oldOid, newOid] = versions;
    const dir = path.join(repoDir, modulePath);
    const add = ['-c', 'protocol.file.allow=always', 'submodule', 'add', origin, modulePath];
    if (change !== 'add') {
      git(repoDir, add);
      git(dir, ['switch', '-c', 'local-version', oldOid]);
      git(repoDir, ['add', '--', modulePath]);
      git(repoDir, ['commit', '-m', 'baseline module']);
      if (!initialized) git(repoDir, ['submodule', 'deinit', '--', modulePath]);
    }
    const fixture = await actionFixture(false);
    const { wt } = fixture;
    if (change === 'add') {
      git(wt, add);
      fs.writeFileSync(path.join(wt, '.gitmodules'),
        '[submodule "lib"]\n\tpath = ' + modulePath + '\n\turl = https://example.invalid/unavailable\n');
      git(wt, ['add', '.gitmodules']);
    } else if (change === 'delete') {
      git(wt, ['rm', '--', modulePath]);
    } else {
      git(wt, ['update-index', '--cacheinfo', `160000,${newOid},${modulePath}`]);
    }
    git(wt, ['commit', '-m', change + ' module']);
    return { ...fixture, dir, oldOid, newOid, head: git(wt, ['rev-parse', 'HEAD']) };
  }

  for (const action of ['apply_local', 'merge']) {
    const local = action === 'apply_local';
    it(action + ' switches a clean initialized gitlink without running hooks or fetching', async () => {
      const { list, post, dir, oldOid, newOid, base, head } = await gitlinkFixture();
      const [review] = await list();
      const hook = path.join(repoDir, '.git', 'modules', modulePath, 'hooks', 'post-checkout');
      fs.writeFileSync(hook, '#!/bin/sh\ntouch unexpected\n', { mode: 0o755 });
      git(dir, ['remote', 'set-url', 'origin', 'https://example.invalid/unavailable']);
      if (local) {
        fs.writeFileSync(path.join(repoDir, 'local.txt'), 'staged');
        git(repoDir, ['add', 'local.txt']);
      }
      const index = git(repoDir, ['write-tree']);
      const result = await post(review, action);
      assert.equal(result.status, 200, await result.text());
      assert.equal(git(dir, ['rev-parse', 'HEAD']), newOid);
      assert.equal(git(dir, ['rev-parse', 'local-version']), oldOid);
      assert.equal(fs.readFileSync(path.join(dir, 'version'), 'utf8'), 'second');
      assert.equal(git(dir, ['status', '--porcelain']), '');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), local ? base : head);
      if (local) assert.equal(git(repoDir, ['write-tree']), index);
      else assert.equal(git(repoDir, ['status', '--porcelain']), '');
    });

    for (const change of ['add', 'update'] as const) {
      it(action + ' records an uninitialized gitlink ' + change + ' without cloning', async () => {
        const { list, post, dir, newOid, base, head } = await gitlinkFixture(change, false);
        const [review] = await list();
        const result = await post(review, action);
        assert.equal(result.status, 200, await result.text());
        assert.deepEqual(fs.readdirSync(dir), []);
        assert.equal(git(repoDir, ['rev-parse', 'HEAD']), local ? base : head);
        assert.equal(git(repoDir, ['rev-parse', ':' + modulePath]), newOid);
        assert.equal(git(repoDir, ['diff', '--name-only', '--', modulePath]), '');
        if (!local) assert.equal(git(repoDir, ['status', '--porcelain']), '');
        if (change === 'add') assert.match(fs.readFileSync(path.join(repoDir, '.gitmodules'), 'utf8'), /unavailable/);
      });
    }

    for (const initialized of [true, false]) {
      it(action + ' removes a ' + (initialized ? 'checked out' : 'deinitialized') + ' gitlink safely', async () => {
        const { list, post, dir, base, oldOid, head } = await gitlinkFixture('delete', initialized);
        const [review] = await list();
        if (initialized) {
          const ignored = path.join(dir, 'cache');
          fs.writeFileSync(path.join(repoDir, '.git', 'modules', modulePath, 'info', 'exclude'), 'cache\n');
          fs.writeFileSync(ignored, 'keep');
          assert.equal((await post(review, action)).status, 409);
          assert.equal(fs.readFileSync(ignored, 'utf8'), 'keep');
          fs.unlinkSync(ignored);
        }
        const result = await post(review, action);
        assert.equal(result.status, 200, await result.text());
        assert.equal(fs.existsSync(dir), false);
        assert.equal(git(repoDir, ['rev-parse', 'HEAD']), local ? base : head);
        if (local) assert.equal(git(repoDir, ['rev-parse', ':' + modulePath]), oldOid);
        else assert.equal(git(repoDir, ['status', '--porcelain']), '');
        assert.equal(git(repoDir, ['--git-dir=.git/modules/' + modulePath, '--work-tree=.', 'rev-parse', 'HEAD']), oldOid);
      });
    }

    it(action + ' rejects dirty or diverged gitlink targets before changing other files', async () => {
      const { list, post, wt, dir, base, oldOid, newOid } = await gitlinkFixture();
      fs.writeFileSync(path.join(wt, 'ordinary'), 'review');
      git(wt, ['add', 'ordinary']);
      git(wt, ['commit', '-m', 'ordinary file']);
      const [review] = await list();
      fs.writeFileSync(path.join(dir, 'version'), 'private');
      const blocked = await post(review, action);
      assert.equal(blocked.status, 409);
      assert.equal((await blocked.json()).code, local ? 'APPLY_LOCAL_CONFLICT' : 'MERGE_FAILED');
      assert.equal(fs.readFileSync(path.join(dir, 'version'), 'utf8'), 'private');
      git(dir, ['restore', 'version']);
      git(repoDir, ['update-index', '--cacheinfo', `160000,${newOid},${modulePath}`]);
      assert.equal((await post(review, action)).status, 409);
      assert.equal(git(repoDir, ['rev-parse', ':' + modulePath]), newOid);
      assert.equal(git(dir, ['rev-parse', 'HEAD']), oldOid);
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(fs.existsSync(path.join(repoDir, 'ordinary')), false);
    });

    it(action + ' refuses a locked submodule HEAD without partially updating its index', async () => {
      const { list, post, dir, base, oldOid } = await gitlinkFixture();
      const [review] = await list();
      const lock = path.join(repoDir, '.git', 'modules', modulePath, 'HEAD.lock');
      fs.writeFileSync(lock, 'busy');
      assert.equal((await post(review, action)).status, 409);
      assert.equal(fs.readFileSync(lock, 'utf8'), 'busy');
      assert.equal(git(dir, ['rev-parse', 'HEAD']), oldOid);
      assert.equal(fs.readFileSync(path.join(dir, 'version'), 'utf8'), 'first');
      assert.equal(git(dir, ['status', '--porcelain']), '');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    });

    it(action + ' refuses a missing module commit even when the origin has it', async () => {
      const { list, post, wt, dir, base, oldOid } = await gitlinkFixture();
      const origin = git(dir, ['remote', 'get-url', 'origin']);
      git(origin, ['commit', '--allow-empty', '-m', 'only on remote']);
      const remote = git(origin, ['rev-parse', 'HEAD']);
      git(wt, ['update-index', '--cacheinfo', `160000,${remote},${modulePath}`]);
      git(wt, ['commit', '-m', 'unavailable module']);
      const [review] = await list();
      assert.equal((await post(review, action)).status, 409);
      assert.throws(() => git(dir, ['cat-file', '-e', remote]));
      assert.equal(git(dir, ['rev-parse', 'HEAD']), oldOid);
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(git(repoDir, ['status', '--porcelain']), '');
    });

    it(action + ' restores the original submodule branch if a subsequent gitlink fails', async () => {
      const { list, post, wt, dir, base, oldOid } = await gitlinkFixture();
      git(wt, ['update-index', '--add', '--cacheinfo', `160000,${oldOid},z-module`]);
      git(wt, ['commit', '-m', 'second module']);
      fs.mkdirSync(path.join(wt, 'z-module'));
      const [review] = await list();
      fs.appendFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'z-module\n');
      fs.writeFileSync(path.join(repoDir, 'z-module'), 'keep');
      assert.equal((await post(review, action)).status, 409);
      assert.equal(git(dir, ['branch', '--show-current']), 'local-version');
      assert.equal(git(dir, ['rev-parse', 'HEAD']), oldOid);
      assert.equal(fs.readFileSync(path.join(repoDir, 'z-module'), 'utf8'), 'keep');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(git(repoDir, ['status', '--porcelain']), '');
    });
  }

  it('merge rolls back a removed gitlink when the parent index is locked', async () => {
    const { list, post, dir, oldOid, base } = await gitlinkFixture('delete');
    const [review] = await list();
    const lock = path.join(repoDir, '.git', 'index.lock');
    fs.writeFileSync(lock, 'busy');
    assert.equal((await post(review, 'merge')).status, 409);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'busy');
    fs.unlinkSync(lock);
    assert.equal(git(dir, ['rev-parse', 'HEAD']), oldOid);
    assert.equal(fs.readFileSync(path.join(dir, 'version'), 'utf8'), 'first');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(git(repoDir, ['status', '--porcelain']), '');
    assert.deepEqual(fs.readdirSync(path.join(repoDir, '.git')).filter(name => name.startsWith('review-')), []);
  });

  it('apply_local refuses a symlink ancestor of a new gitlink', { skip: process.platform === 'win32' }, async () => {
    const { list, post, base } = await gitlinkFixture('add');
    const [review] = await list();
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-'));
    fs.symlinkSync(outside, path.join(repoDir, 'vendor'));
    assert.equal((await post(review, 'apply_local')).status, 409);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(git(repoDir, ['diff', '--cached', '--name-only']), '');
    assert.equal(fs.existsSync(path.join(repoDir, '.gitmodules')), false);
  });

  it('apply_local refuses to create a new gitlink inside an unrelated nested repository', async () => {
    const { list, post, dir } = await gitlinkFixture('add');
    const [review] = await list();
    git(repoDir, ['init', '-b', 'main', 'vendor']);
    assert.equal((await post(review, 'apply_local')).status, 409);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(git(repoDir, ['diff', '--cached', '--name-only']), '');
    assert.equal(fs.existsSync(path.join(repoDir, '.gitmodules')), false);
  });

  it('gitlink action uses the result tree of a divergent squash merge', async () => {
    const { list, post, dir, newOid } = await gitlinkFixture();
    fs.writeFileSync(path.join(repoDir, 'main.txt'), 'independent');
    git(repoDir, ['add', 'main.txt']);
    git(repoDir, ['commit', '-m', 'main change']);
    const [review] = await list();
    const result = await post(review, 'merge', { mode: 'squash', message: 'module update' });
    assert.equal(result.status, 200, await result.text());
    assert.equal(git(dir, ['rev-parse', 'HEAD']), newOid);
    assert.equal(git(repoDir, ['show', 'HEAD:main.txt']), 'independent');
    assert.equal(git(repoDir, ['status', '--porcelain']), '');
  });

  it('protects untracked files including matching files removed from the index', async () => {
    const { list, post } = await actionFixture();
    const [review] = await list();
    const file = path.join(repoDir, 'work.ts');
    fs.writeFileSync(file, 'local\n');
    const conflict = await post(review, 'apply_local');
    assert.equal((await conflict.json()).code, 'APPLY_LOCAL_CONFLICT');
    assert.equal(fs.readFileSync(file, 'utf8'), 'local\n');
    fs.unlinkSync(file);
    git(repoDir, ['rm', '--cached', 'README.md']);
    assert.equal((await post(review, 'apply_local')).status, 409);
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Sample Repo\n');
    assert.equal(fs.existsSync(file), false);
  });

  it('rejects the entire local patch when a rename touches a sensitive source path', async () => {
    const { wt, list, post } = await actionFixture();
    git(wt, ['mv', '.env', 'public.txt']);
    git(wt, ['commit', '-m', 'rename']);
    const [review] = await list();
    const result = await post(review, 'apply_local');
    assert.equal(result.status, 409);
    assert.equal((await result.json()).reason, 'sensitive');
    assert.equal(fs.existsSync(path.join(repoDir, 'work.ts')), false);
    assert.equal(fs.existsSync(path.join(repoDir, '.env')), true);
    assert.equal(fs.existsSync(path.join(repoDir, 'public.txt')), false);
  });

  it('keeps GET /diff, preflight, apply_local, and merge/squash consistent when main checkout is detached at main tip or away from main', async () => {
    const { base, head, list, post } = await actionFixture();
    // Detach main checkout at refs/heads/main tip (keeping refs/heads/main intact)
    git(repoDir, ['switch', '--detach', 'HEAD']);
    assert.equal(git(repoDir, ['rev-parse', '--symbolic-full-name', 'HEAD']), 'HEAD');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), base);

    const [detachedAtTip] = await list();
    assert.equal(detachedAtTip.target, 'main');
    assert.deepEqual(detachedAtTip.conflict, {
      state: 'blocked',
      reason: 'target-branch',
      target: 'main',
      targetHead: base,
      head,
    });

    // Preflight must agree with merge instead of advertising a false green clean state
    const preflightAtTip = await post(detachedAtTip, 'preflight');
    assert.equal(preflightAtTip.status, 409);
    const preflightAtTipBody = await preflightAtTip.json();
    assert.equal(preflightAtTipBody.code, 'MERGE_CHECK_FAILED');
    assert.equal(preflightAtTipBody.reason, 'target-branch');

    // Both 3-way merge and squash merge fail cleanly with target-branch without touching HEAD or main
    for (const body of [{}, { mode: 'squash', message: 'Detached squash' }]) {
      const res = await post(detachedAtTip, 'merge', body);
      assert.equal(res.status, 409);
      const json = await res.json();
      assert.equal(json.code, 'MERGE_FAILED');
      assert.equal(json.reason, 'target-branch');
      assert.equal(git(repoDir, ['rev-parse', '--symbolic-full-name', 'HEAD']), 'HEAD');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), base);
      assert.equal(fs.existsSync(path.join(repoDir, 'work.ts')), false);
    }

    // apply_local applies working-tree changes cleanly on detached HEAD at target OID without moving HEAD
    const appliedAtTip = await post(detachedAtTip, 'apply_local');
    assert.equal(appliedAtTip.status, 200, await appliedAtTip.clone().text());
    assert.deepEqual(await appliedAtTip.json(), { ok: true });
    assert.equal(git(repoDir, ['rev-parse', '--symbolic-full-name', 'HEAD']), 'HEAD');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(git(repoDir, ['rev-parse', 'refs/heads/main']), base);
    assert.equal(fs.readFileSync(path.join(repoDir, 'work.ts'), 'utf8'), 'first\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Sample Repo\nsecond\n');

    // Reset local applied changes and detach onto an unrelated commit away from main/base
    fs.unlinkSync(path.join(repoDir, 'work.ts'));
    git(repoDir, ['checkout', '--', 'README.md']);
    fs.writeFileSync(path.join(repoDir, 'detached-only.txt'), 'detached\n');
    git(repoDir, ['add', 'detached-only.txt']);
    git(repoDir, ['commit', '-m', 'detached unrelated commit']);
    const unrelatedOid = git(repoDir, ['rev-parse', 'HEAD']);
    assert.notEqual(unrelatedOid, base);

    const [detachedAway] = await list();
    assert.equal(detachedAway.target, 'main');
    assert.equal(detachedAway.conflict.state, 'blocked');
    assert.equal(detachedAway.conflict.reason, 'target-branch');

    const preflightAway = await post(detachedAway, 'preflight');
    assert.equal(preflightAway.status, 409);
    assert.equal((await preflightAway.json()).reason, 'target-branch');

    const applyAway = await post(detachedAway, 'apply_local');
    assert.equal(applyAway.status, 409);
    const applyAwayBody = await applyAway.json();
    assert.equal(applyAwayBody.code, 'APPLY_LOCAL_FAILED');
    assert.equal(applyAwayBody.reason, 'target-branch');
    assert.equal(fs.existsSync(path.join(repoDir, 'work.ts')), false);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), unrelatedOid);

    // Re-attaching to symbolic main restores clean preflight and allows squash/merge landing
    git(repoDir, ['switch', 'main']);
    const [attached] = await list();
    assert.notEqual(attached.id, detachedAtTip.id);
    assert.deepEqual(attached.conflict, {
      state: 'clean',
      target: 'main',
      targetHead: base,
      head,
    });
    const preflightAttached = await post(attached, 'preflight');
    assert.equal(preflightAttached.status, 200);
    assert.deepEqual(await preflightAttached.json(), { state: 'clean' });
    const mergedAttached = await post(attached, 'merge', { mode: 'squash', message: 'Reattached squash' });
    assert.equal(mergedAttached.status, 200, await mergedAttached.clone().text());
    assert.equal(git(repoDir, ['rev-parse', '--symbolic-full-name', 'HEAD']), 'refs/heads/main');
    assert.equal(fs.readFileSync(path.join(repoDir, 'work.ts'), 'utf8'), 'first\n');
  });

  it('handles detached HEAD repositories without main or master across GET /diff, preflight, apply_local, and merge/squash', async () => {
    const { base, head, list, post } = await actionFixture();
    // Detach HEAD and delete main so resolveTargetBranch falls back to literal HEAD
    git(repoDir, ['switch', '--detach', 'HEAD']);
    git(repoDir, ['branch', '-D', 'main']);
    assert.equal(git(repoDir, ['branch', '--list', 'main']), '');
    assert.equal(git(repoDir, ['branch', '--list', 'master']), '');

    const [review] = await list();
    assert.equal(review.target, 'HEAD');
    assert.deepEqual(review.conflict, {
      state: 'blocked',
      reason: 'target-branch',
      target: 'HEAD',
      targetHead: base,
      head,
    });

    // Preflight, 3-way merge, and squash all honestly report target-branch (never false green clean)
    const preflight = await post(review, 'preflight');
    assert.equal(preflight.status, 409);
    const preflightBody = await preflight.json();
    assert.equal(preflightBody.code, 'MERGE_CHECK_FAILED');
    assert.equal(preflightBody.reason, 'target-branch');

    for (const body of [{}, { mode: 'squash', message: 'No-branch squash' }]) {
      const res = await post(review, 'merge', body);
      assert.equal(res.status, 409);
      const json = await res.json();
      assert.equal(json.code, 'MERGE_FAILED');
      assert.equal(json.reason, 'target-branch');
      assert.equal(git(repoDir, ['rev-parse', '--symbolic-full-name', 'HEAD']), 'HEAD');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(fs.existsSync(path.join(repoDir, 'work.ts')), false);
    }

    // apply_local succeeds cleanly on detached no-branch checkout without moving HEAD
    const applied = await post(review, 'apply_local');
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.deepEqual(await applied.json(), { ok: true });
    assert.equal(git(repoDir, ['rev-parse', '--symbolic-full-name', 'HEAD']), 'HEAD');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(fs.readFileSync(path.join(repoDir, 'work.ts'), 'utf8'), 'first\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Sample Repo\nsecond\n');
  });

  it('surfaces committed sensitive files in summary and preflight, blocks unconfirmed merge/squash/apply_local with 409 SENSITIVE_FILES_PRESENT, and allows explicit confirmation or cleanup', async () => {
    const { wt, branch, base, url, list, post } = await actionFixture(false);
    const workerEnvValue = ['WORKER', '_SECRET_VALUE_99'].join('');
    fs.writeFileSync(path.join(wt, '.env'), `TOKEN=${workerEnvValue}\n`, 'utf8');
    git(wt, ['add', '.env']);
    git(wt, ['commit', '-m', 'update local env']);
    const envCommitHead = git(wt, ['rev-parse', 'HEAD']);

    // 1. Summary & detail accurately report committed sensitive file counts without leaking path or content.
    const [review] = await list();
    assert.equal(review.commits, 1);
    assert.equal(review.dirty, false);
    assert.deepEqual(review.totals, { files: 0, added: 0, deleted: 0 });
    assert.equal(review.sensitiveHiddenCount, 1);
    assert.equal(review.committedSensitiveHiddenCount, 1);

    const detail = await fetchJson(`${url()}?review=${review.id}`, ownerHeaders);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.files, []);
    assert.equal(detail.body.sensitiveHiddenCount, 1);
    assert.equal(detail.body.committedSensitiveHiddenCount, 1);
    assert.doesNotMatch(JSON.stringify([review, detail.body]), /\.env|WORKER_SECRET_VALUE_99/);

    // 2. Preflight exposes the sensitive count metadata.
    const preflightRes = await post(review, 'preflight');
    assert.equal(preflightRes.status, 200);
    assert.deepEqual(await preflightRes.json(), {
      state: 'clean',
      sensitiveHiddenCount: 1,
      committedSensitiveHiddenCount: 1,
    });

    // 3. Invalid confirmSensitive payloads are rejected with 400.
    assert.equal((await post(review, 'preflight', { confirmSensitive: true })).status, 400);
    assert.equal((await post(review, 'merge', { confirmSensitive: 'yes' })).status, 400);

    // 4. Unconfirmed merge, merge+cleanup, squash, and apply_local are all blocked with 409 SENSITIVE_FILES_PRESENT.
    for (const [action, body] of [
      ['merge', {}],
      ['merge', { cleanup: true, confirm: branch }],
      ['merge', { mode: 'squash', message: 'squash env' }],
      ['apply_local', {}],
    ] as const) {
      const blocked = await post(review, action, body);
      assert.equal(blocked.status, 409, `${action} ${JSON.stringify(body)} must fail with 409`);
      const blockedBody = await blocked.json();
      assert.equal(blockedBody.code, 'SENSITIVE_FILES_PRESENT');
      assert.equal(blockedBody.reason, 'sensitive');
      assert.equal(blockedBody.sensitiveHiddenCount, 1);
      assert.equal(blockedBody.committedSensitiveHiddenCount, 1);
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(fs.readFileSync(path.join(repoDir, '.env'), 'utf8'), 'SECRET_INIT=abc123\n');
      assert.equal(fs.existsSync(wt), true);
    }

    // 5. Explicit confirmation allows apply_local when intentionally confirmed, without moving HEAD.
    const appliedConfirmed = await post(review, 'apply_local', { confirmSensitive: true });
    assert.equal(appliedConfirmed.status, 200, await appliedConfirmed.clone().text());
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    assert.equal(fs.readFileSync(path.join(repoDir, '.env'), 'utf8'), `TOKEN=${workerEnvValue}\n`);
    git(repoDir, ['restore', '.env']);

    // 6. Explicit confirmation allows squash merge when intentionally confirmed.
    const squashConfirmed = await post(review, 'merge', { mode: 'squash', message: 'intentional env update', confirmSensitive: true });
    assert.equal(squashConfirmed.status, 200, await squashConfirmed.clone().text());
    assert.equal(fs.readFileSync(path.join(repoDir, '.env'), 'utf8'), `TOKEN=${workerEnvValue}\n`);
    assert.notEqual(git(repoDir, ['rev-parse', 'HEAD']), envCommitHead);

    // 7. Reset main back to base and verify unconfirmed merge succeeds once the sensitive commit is removed,
    //    even if an untracked/ignored materialized .env.local exists in the worktree.
    git(repoDir, ['reset', '--hard', base]);
    git(wt, ['reset', '--hard', base]);
    fs.writeFileSync(path.join(wt, '.gitignore'), '.env.local\n', 'utf8');
    fs.writeFileSync(path.join(wt, 'clean.ts'), 'export const ok = true;\n', 'utf8');
    git(wt, ['add', '.gitignore', 'clean.ts']);
    git(wt, ['commit', '-m', 'clean change only']);
    fs.writeFileSync(path.join(wt, '.env.local'), 'LOCAL_ONLY=1\n', 'utf8');

    const [cleanReview] = await list();
    assert.equal(cleanReview.committedSensitiveHiddenCount, 0);
    assert.equal(cleanReview.totals.files, 2);
    const cleanMerge = await post(cleanReview, 'merge');
    assert.equal(cleanMerge.status, 200, await cleanMerge.clone().text());
    assert.equal(fs.readFileSync(path.join(repoDir, 'clean.ts'), 'utf8'), 'export const ok = true;\n');
    assert.equal(fs.readFileSync(path.join(repoDir, '.env'), 'utf8'), 'SECRET_INIT=abc123\n');
  });

  it('accepts only GitHub HTTPS and SSH remotes for compare links', async () => {
    assert.deepEqual(parseGithubRemoteUrl('https://github.com/acme/project.git'), { owner: 'acme', repo: 'project' });
    assert.deepEqual(parseGithubRemoteUrl('git@github.com:acme/project'), { owner: 'acme', repo: 'project' });
    assert.equal(parseGithubRemoteUrl('https://gitlab.com/acme/project.git'), null);
    assert.equal(parseGithubRemoteUrl('https://github.com/acme/..'), null);
    assert.equal(parseGithubRemoteUrl('https://github.com/acme/project.git\nhttps://github.com/acme/other.git'), null);
    assert.equal(parseGithubRemoteUrl('https://github.com/acme/project?token=secret'), null);
    git(repoDir, ['remote', 'add', 'origin', 'git@github.com:acme/project.git']);
    assert.equal(
      await githubCompareUrl({ repoTopLevel: repoDir, target: 'main', branch: 'leaf/review-actions/head' }),
      'https://github.com/acme/project/compare/main...leaf/review-actions/head?expand=1',
    );
  });

  it('pushes only the reviewed commit to the pinned GitHub branch on explicit owner request', async () => {
    const { branch, head, list, post } = await actionFixture();
    const bare = path.join(tmpDir, 'remote.git');
    const transport = path.join(tmpDir, 'review-ssh.sh');
    const marker = path.join(tmpDir, 'pre-push-ran');
    const compare = `https://github.com/acme/project/compare/main...${branch}?expand=1`;
    git(repoDir, ['init', '--bare', bare]);
    fs.writeFileSync(transport, `#!/bin/sh\nexec git receive-pack "${bare}"\n`);
    fs.writeFileSync(path.join(repoDir, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    git(repoDir, ['remote', 'add', 'origin', 'git@github.com:acme/project.git']);
    const [review] = await list();
    assert.equal(review.githubCompareUrl, compare);
    assert.equal(git(bare, ['for-each-ref']), '');
    assert.equal((await post(review, 'prepare_pr', {}, editorHeaders)).status, 403);
    assert.equal(git(bare, ['for-each-ref']), '');
    const result = await post(review, 'prepare_pr');
    assert.equal(result.status, 200, await result.clone().text());
    assert.deepEqual(await result.json(), { ok: true, githubCompareUrl: compare });
    assert.equal(git(bare, ['for-each-ref', '--format=%(objectname) %(refname)']), `${head} refs/heads/${branch}`);
    assert.equal(fs.existsSync(marker), false);
    fs.writeFileSync(transport, '#!/bin/sh\nexit 1\n');
    const failed = await post(review, 'prepare_pr');
    assert.equal(failed.status, 502);
    assert.equal((await failed.json()).code, 'GITHUB_PUSH_FAILED');
  });

  it('hides non-GitHub or mismatched push origins and rejects remote changes after review', async () => {
    const { list, post } = await actionFixture();
    git(repoDir, ['remote', 'add', 'origin', 'https://gitlab.com/acme/project']);
    assert.equal((await list())[0].githubCompareUrl, undefined);
    git(repoDir, ['remote', 'set-url', 'origin', 'git@github.com:acme/project.git']);
    const [review] = await list();
    assert.ok(review.githubCompareUrl);
    git(repoDir, ['remote', 'set-url', 'origin', 'git@github.com:acme/other.git']);
    const [changed] = await list();
    assert.notEqual(changed.id, review.id);
    assert.equal((await post(review, 'prepare_pr')).status, 409);
    git(repoDir, ['remote', 'set-url', '--push', 'origin', 'git@github.com:acme/project.git']);
    assert.equal((await list())[0].githubCompareUrl, undefined);
    assert.equal((await post(changed, 'prepare_pr')).status, 409);
  });

  it('merges divergent histories without checking out the worker or replaying unrelated target changes', async () => {
    const { wt, head, list, post } = await actionFixture();
    fs.writeFileSync(path.join(repoDir, 'other.ts'), 'independent\n');
    git(repoDir, ['add', 'other.ts']);
    git(repoDir, ['commit', '-m', 'independent']);
    const base = git(repoDir, ['rev-parse', 'HEAD']);
    const [review] = await list();
    fs.writeFileSync(path.join(repoDir, 'scratch.md'), 'notes');
    git(repoDir, ['config', 'user.name', 'Local Developer']);
    git(repoDir, ['config', 'user.email', 'local@example.org']);
    const results = await Promise.all([post(review, 'merge'), post(review, 'merge')]);
    assert.equal(fs.readFileSync(path.join(repoDir, 'scratch.md'), 'utf8'), 'notes');
    assert.equal(git(repoDir, ['log', '-1', '--format=%an <%ae>|%cn <%ce>']),
      'Local Developer <local@example.org>|Local Developer <local@example.org>');
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(git(repoDir, ['log', '-1', '--format=%P']), base + ' ' + head);
    assert.equal(git(repoDir, ['branch', '--show-current']), 'main');
    assert.equal(git(wt, ['rev-parse', 'HEAD']), head);
    assert.equal(fs.readFileSync(path.join(repoDir, 'work.ts'), 'utf8'), 'first\n');
    assert.deepEqual((await list()).map(r => [r.state, r.base, r.commits, r.totals.files]), [['merged', base, 2, 2]]);
  });

  it('rejects untracked path and directory collisions and unrelated staged edits before moving HEAD', async () => {
    const { base, wt, list, post } = await actionFixture();
    fs.mkdirSync(path.join(wt, 'src'));
    fs.writeFileSync(path.join(wt, 'src', 'new.ts'), 'incoming');
    git(wt, ['add', 'src']);
    git(wt, ['commit', '-m', 'nested file']);
    const [review] = await list();
    const blocked = async (file: string) => {
      fs.writeFileSync(file, 'local');
      const response = await post(review, 'merge');
      assert.equal(response.status, 409);
      assert.equal((await response.json()).reason, 'dirty');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
      assert.equal(fs.readFileSync(file, 'utf8'), 'local');
      fs.unlinkSync(file);
    };
    await blocked(path.join(repoDir, 'work.ts'));
    await blocked(path.join(repoDir, 'src'));
    fs.mkdirSync(path.join(repoDir, 'work.ts'));
    await blocked(path.join(repoDir, 'work.ts', 'draft'));
    fs.rmdirSync(path.join(repoDir, 'work.ts'));
    fs.writeFileSync(path.join(repoDir, 'scratch.md'), 'draft');
    git(repoDir, ['add', 'scratch.md']);
    assert.equal((await (await post(review, 'merge')).json()).reason, 'dirty');
    git(repoDir, ['commit', '-m', 'independent']);
    fs.writeFileSync(path.join(repoDir, 'work.ts'), 'local');
    const response = await post(review, 'merge');
    assert.equal((await response.json()).reason, 'dirty');
    assert.equal(fs.readFileSync(path.join(repoDir, 'work.ts'), 'utf8'), 'local');
  });

  it('rejects partial identity and uses global Git identity when local settings are absent', async () => {
    const { list, post } = await actionFixture();
    git(repoDir, ['commit', '--allow-empty', '-m', 'independent']);
    git(repoDir, ['config', '--unset', 'user.email']);
    const [review] = await list();
    const partial = await post(review, 'merge');
    assert.equal(partial.status, 409);
    assert.equal((await partial.json()).reason, 'identity');
    git(repoDir, ['config', '--unset', 'user.name']);
    fs.writeFileSync(path.join(tmpDir, 'gitconfig'), '[user]\nname = Global Developer\nemail = global@example.org\n');
    assert.equal((await post(review, 'merge')).status, 200);
    assert.equal(git(repoDir, ['log', '-1', '--format=%an <%ae>|%cn <%ce>']),
      'Global Developer <global@example.org>|Global Developer <global@example.org>');
  });

  it('uses the unsigned fallback only for a repository without local or global identity', async () => {
    const { list, post } = await actionFixture();
    git(repoDir, ['commit', '--allow-empty', '-m', 'independent']);
    git(repoDir, ['config', '--unset', 'user.name']);
    git(repoDir, ['config', '--unset', 'user.email']);
    git(repoDir, ['config', 'commit.gpgsign', 'true']);
    const [review] = await list();
    assert.equal((await post(review, 'merge')).status, 200);
    assert.equal(git(repoDir, ['log', '-1', '--format=%an <%ae>|%cn <%ce>']),
      'Leaf Agent <noreply@leafagent.app>|Leaf Agent <noreply@leafagent.app>');
    assert.doesNotMatch(git(repoDir, ['cat-file', 'commit', 'HEAD']), /^gpgsig /m);
  });

  it('fails closed on signing errors without running a repository signing command or cleaning the review', async () => {
    const { wt, branch, list, post } = await actionFixture();
    git(repoDir, ['commit', '--allow-empty', '-m', 'independent']);
    const before = git(repoDir, ['rev-parse', 'HEAD']);
    const marker = path.join(tmpDir, 'unexpected-signing-program');
    const signer = path.join(tmpDir, 'signer');
    fs.writeFileSync(signer, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    git(repoDir, ['config', 'gpg.format', 'ssh']);
    git(repoDir, ['config', 'gpg.ssh.program', signer]);
    git(repoDir, ['config', 'user.signingkey', path.join(tmpDir, 'missing-key')]);
    fs.writeFileSync(path.join(tmpDir, 'gitconfig'), '[commit]\ngpgsign = yes\n');
    const [review] = await list();
    const response = await post(review, 'merge', { cleanup: true, confirm: branch });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.reason, 'signing');
    assert.match(body.error, /Git .*签名/);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), before);
    assert.equal(fs.existsSync(wt), true);
    git(repoDir, ['config', 'commit.gpgsign', 'false']);
    assert.equal((await post(review, 'merge')).status, 200);
  });

  it('retains an unmerged review on discard and deletes its temporary branch after a later merge', async () => {
    const { wt, branch, head, list, post } = await actionFixture();
    const [review] = await list();
    const dependencies = path.join(wt, 'node_modules');
    fs.appendFileSync(path.join(repoDir, '.git/info/exclude'), '\nnode_modules/\n');
    fs.mkdirSync(dependencies);
    for (let n = 0; n < 512; n++) fs.writeFileSync(path.join(dependencies, String(n)), 'dependency');
    // On POSIX without elevated privileges Git stops partway through deletion.
    fs.chmodSync(dependencies, 0o500);
    try {
      assert.equal((await post(review, 'discard', { confirm: branch })).status, 200);
      await removeDirViaAtomicTrash.flushPending();
      assert.equal(fs.existsSync(wt), false);
      assert.equal(fs.readdirSync(path.dirname(wt)).some(name => name.startsWith('.leaf-wt-trash-')), false);
      assert.equal(git(repoDir, ['rev-parse', branch]), head);
      const [retained] = await list();
      assert.equal(retained.worktreeRemoved, true);
      assert.equal((await post(retained, 'merge')).status, 200);
      assert.equal(git(repoDir, ['branch', '--list', branch]), '');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), head);
    } finally {
      if (fs.existsSync(dependencies)) fs.chmodSync(dependencies, 0o700);
    }
  });

  it('never restores a damaged checkout when trash cleanup also fails', async (t) => {
    const { wt, branch, id, list, post } = await actionFixture();
    const [review] = await list();
    const deps = path.join(wt, 'node_modules');
    fs.appendFileSync(path.join(repoDir, '.git/info/exclude'), '\nnode_modules/\n');
    fs.mkdirSync(deps);
    fs.writeFileSync(path.join(deps, 'dependency'), 'local');
    fs.chmodSync(deps, 0o500);
    const original = fs.realpathSync(wt);
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (src: string, dst: string) => {
      if (src === original) throw Object.assign(new Error('trash unavailable'), { code: 'EIO' });
      return rename(src, dst);
    });
    try {
      const result = await post(review, 'discard', { confirm: branch });
      // Root and Windows may be able to remove the read-only directory directly.
      if (process.platform === 'win32' || process.getuid?.() === 0) {
        assert.ok(result.status === 200 || result.status === 409);
      } else {
        assert.equal(result.status, 409);
        assert.equal((await result.json()).code, 'REMOVE_FAILED');
        assert.equal(fs.existsSync(deps), true);
      }
      const actor = await client.request<{ workDir: string; workspace: { kind: string } }>({ op: 'actor.get', actorId: id });
      assert.equal(actor.workDir, fs.realpathSync(repoDir));
      assert.equal(actor.workspace.kind, 'dir');
    } finally {
      if (fs.existsSync(deps)) fs.chmodSync(deps, 0o700);
    }
  });

  it('drops a disposable branch already at main when its workspace is removed', async () => {
    const { branch, list, post } = await actionFixture(false);
    const [review] = await list();
    assert.equal((await post(review, 'discard', { confirm: branch })).status, 200);
    assert.equal(git(repoDir, ['branch', '--list', branch]), '');
  });

  it('keeps a landed branch when another checkout still uses it', async () => {
    const { branch, wt, head, list, post } = await actionFixture();
    const other = path.join(tmpDir, 'another-checkout');
    git(repoDir, ['worktree', 'add', '--force', other, branch]);
    const [review] = await list();
    const response = await post(review, 'merge', { cleanup: true, confirm: branch });
    assert.deepEqual(await response.json(), { ok: true, removed: true });
    assert.equal(fs.existsSync(wt), false);
    assert.equal(git(other, ['rev-parse', 'HEAD']), head);
    assert.equal(git(repoDir, ['rev-parse', branch]), head);
  });

  it('prunes a timed-out partial removal but never follows a replaced checkout', async () => {
    const fixture = await actionFixture();
    const wt = fs.realpathSync(fixture.wt);
    const { head } = fixture;
    const removal = await inspectRemoval(wt, fs.realpathSync(path.join(repoDir, '.git')));
    assert.ok(removal);
    const timeout = { ok: false, stdout: Buffer.alloc(0), timedOut: true, truncatedBytes: false, truncatedLines: false, exitCode: null };
    const moved = wt + '-old';
    assert.equal(await removeWorktreeWithLockRetry(repoDir, wt, head, removal, async () => {
      fs.renameSync(wt, moved);
      fs.mkdirSync(wt);
      fs.writeFileSync(path.join(wt, 'mine'), 'local');
      return timeout;
    }), false);
    assert.equal(fs.readFileSync(path.join(wt, 'mine'), 'utf8'), 'local');
    fs.renameSync(wt, wt + '-new');
    fs.renameSync(moved, wt);
    assert.equal(await removeWorktreeWithLockRetry(repoDir, wt, head, removal, async (cwd, args, opts) => {
      if (args[0] !== 'worktree' || args[1] !== 'remove') return runSafeGit(cwd, args, opts);
      assert.ok((opts?.timeoutMs ?? 0) >= 60_000);
      fs.unlinkSync(path.join(wt, '.git'));
      fs.unlinkSync(path.join(wt, 'work.ts'));
      return timeout;
    }), true);
    await removeDirViaAtomicTrash.flushPending();
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.existsSync(removal.gitDir), false);
  });

  it('leaves other missing worktree registrations intact during fallback cleanup', async () => {
    const fixture = await actionFixture();
    const wt = fs.realpathSync(fixture.wt);
    const other = path.join(tmpDir, 'unmounted');
    git(repoDir, ['worktree', 'add', '--detach', other, 'HEAD']);
    const otherAdmin = git(other, ['rev-parse', '--git-dir']);
    fs.renameSync(other, other + '-offline');
    const removal = await inspectRemoval(wt, fs.realpathSync(path.join(repoDir, '.git')));
    assert.ok(removal);
    const removed = await removeWorktreeWithLockRetry(repoDir, wt, fixture.head, removal, async (cwd, args, opts) => {
      if (args[1] !== 'remove' || !fs.existsSync(wt)) return runSafeGit(cwd, args, opts);
      fs.renameSync(wt, wt + '-offline');
      return { ok: false, stdout: Buffer.alloc(0), timedOut: true, truncatedBytes: false, truncatedLines: false, exitCode: null };
    });
    assert.equal(removed, true);
    assert.equal(fs.existsSync(removal.gitDir), false);
    assert.equal(fs.existsSync(otherAdmin), true);
  });

  it('blocks dirty, stale, unsafe and conflicting merges without changing target files or leaving a merge in progress', async () => {
    const { wt, base, list, post } = await actionFixture();
    const [review] = await list();
    const blocked = async () => {
      const result = await post(review, 'merge');
      assert.equal(result.status, 409);
      assert.equal((await result.json()).code, 'MERGE_FAILED');
      assert.equal(git(repoDir, ['rev-parse', 'HEAD']), base);
    };
    fs.writeFileSync(path.join(wt, 'extra'), 'pending');
    await blocked();
    fs.unlinkSync(path.join(wt, 'extra'));
    git(repoDir, ['config', 'branch.main.mergeoptions', '--no-ff']);
    await blocked();
    git(repoDir, ['config', '--unset', 'branch.main.mergeoptions']);
    git(repoDir, ['config', 'merge.bad=drv.driver', 'false']);
    await blocked();
    git(repoDir, ['config', '--unset', 'merge.bad=drv.driver']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'mine\n');
    await blocked();
    git(repoDir, ['commit', '-am', 'competing edit']);
    // Advancing target branch with a competing edit goes straight to 3-way merge-tree -> real MERGE_FAILED
    assert.equal((await (await post(review, 'merge')).json()).code, 'MERGE_FAILED');
    const [conflict] = await list();
    assert.equal((await (await post(conflict, 'merge')).json()).code, 'MERGE_FAILED');
    // Advancing the source worktree branch itself invalidates the snapshot -> STALE_SNAPSHOT
    fs.writeFileSync(path.join(wt, 'source-move.ts'), 'export const moved = 1;\n');
    git(wt, ['add', 'source-move.ts']);
    git(wt, ['commit', '-m', 'source advance']);
    assert.equal((await (await post(conflict, 'merge')).json()).code, 'STALE_SNAPSHOT');
    assert.equal(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD')), false);
    assert.equal(fs.existsSync(path.join(repoDir, 'work.ts')), false);
    assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), 'mine\n');
  });

  it('preflights diverged commits directly without temp bare repos or changing refs, indexes, or dirty files', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4004', num: 4004, title: 'Merge review', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'review');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/review', wt, 'main']);
    insertWorkerActor({
      id: 'reviewer',
      issueId: 'I4004',
      workspace: { kind: 'worktree', id: 'review', root: wt, repo: repoDir, branch: 'leaf/review', writeScope: ['.'] },
    });
    fs.writeFileSync(path.join(wt, 'README.md'), 'worker\n');
    git(wt, ['commit', '-am', 'worker edit']);
    fs.writeFileSync(path.join(repoDir, 'other'), 'main\n');
    git(repoDir, ['add', 'other']);
    git(repoDir, ['commit', '-m', 'independent edit']);

    // Plant a hostile repo-local merge driver to verify direct merge-tree never invokes it.
    const driverMarker = path.join(tmpDir, 'merge-driver-pwned');
    git(repoDir, ['config', 'merge.hostile.driver', `/bin/sh -c "touch '${driverMarker}'"`]);

    const url = `${baseUrl}/api/issues/I4004/diff`;
    const refs = () => [git(repoDir, ['show-ref']), git(repoDir, ['rev-parse', 'HEAD']), git(wt, ['rev-parse', 'HEAD'])];
    async function check(state: string) {
      const list = await fetchJson(url, ownerHeaders);
      assert.equal(list.status, 200);
      const [review] = list.body.reviews as Array<{ id: string }>;
      const detail = await fetchJson(`${url}?review=${review.id}`, ownerHeaders);
      assert.equal(detail.status, 200);
      const simulation = await fetch(`${url}?review=${review.id}`, {
        method: 'POST', headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'preflight' }),
      });
      assert.equal(simulation.status, state === 'clean' ? 200 : 409);
      if (state === 'conflicted') {
        const simulationBody = await simulation.json();
        assert.match(JSON.stringify(simulationBody), /冲突/);
        assert.deepEqual(simulationBody.conflictFiles, ['README.md']);
      }
      assert.deepEqual(detail.body.conflict, {
        state, target: 'main', targetHead: git(repoDir, ['rev-parse', 'HEAD']), head: git(wt, ['rev-parse', 'HEAD']),
        ...(state === 'conflicted' ? { conflictFiles: ['README.md'] } : {}),
      });
      return { reviewId: review.id, files: detail.body.files as Array<{ id: string; path: string }> };
    }
    const beforeRefs = refs();
    const cleanRes = await check('clean');
    assert.deepEqual(refs(), beforeRefs);
    assert.equal(fs.existsSync(driverMarker), false, 'repo-local merge driver must never execute');

    // Repeated preflight & per-file patch clicks reuse cached conflict/worktree state with zero new objects
    const objects = () => git(repoDir, ['count-objects', '-v']);
    const afterFirstClean = objects();
    await check('clean');
    assert.equal(objects(), afterFirstClean, 'cached merge-tree conflict check must not write additional objects');
    for (const f of cleanRes.files) {
      const patchRes = await fetchJson(`${url}?review=${cleanRes.reviewId}&file=${f.id}`, ownerHeaders);
      assert.equal(patchRes.status, 200);
    }

    // Immediate commit on target branch must invalidate worktree verification cache inside the 2.5s TTL
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'main\n');
    git(repoDir, ['commit', '-am', 'overlapping edit']);
    const staleDetail = await fetchJson(`${url}?review=${cleanRes.reviewId}`, ownerHeaders);
    assert.equal(staleDetail.status, 409);
    assert.equal(staleDetail.body.code, 'STALE_SNAPSHOT');

    for (const dir of [repoDir, wt]) {
      fs.writeFileSync(path.join(dir, 'README.md'), 'staged\n');
      git(dir, ['add', 'README.md']);
      fs.writeFileSync(path.join(dir, 'README.md'), 'unstaged\n');
    }
    const snapshot = () => [refs(), ...[repoDir, wt].map((dir) => [
      fs.readFileSync(path.join(git(dir, ['rev-parse', '--absolute-git-dir']), 'index')),
      fs.readFileSync(path.join(dir, 'README.md')),
    ])];
    const dirty = snapshot();
    await check('conflicted');
    assert.deepEqual(snapshot(), dirty);
    assert.equal(fs.existsSync(driverMarker), false, 'repo-local merge driver must never execute on conflict');
    git(repoDir, ['config', '--unset', 'merge.hostile.driver']);
  });

  it('supports multi-worktree reviews, NUL-parsed renames with special chars, binary/symlink safety, sensitive file hiding, redaction, external-diff blocking, cross-issue isolation, and 409 staleness', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I3827', num: 3827, title: 'Code review target', status: 'doing', createdBy: 'user' },
    });
    await client.request({
      op: 'issue.create',
      issue: { id: 'I3828', num: 3828, title: 'Other issue', status: 'doing', createdBy: 'user' },
    });

    // Plant hostile diff.external & textconv in repo .git/config to prove hardened git ignores both!
    const pwnMarker = path.join(tmpDir, 'pwned-by-ext-diff');
    git(repoDir, ['config', 'diff.external', `/bin/sh -c "touch '${pwnMarker}'"`]);
    git(repoDir, ['config', 'diff.evil.textconv', `/bin/sh -c "touch '${pwnMarker}'"`]);

    // Worktree 1: rename with spaces/special chars, binary, external symlink, sensitive files, secrets & host paths, dirty untracked file
    const wt1 = path.join(repoDir, '.worktrees', 'w1');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w1', wt1, 'main']);

    // Rename with spaces and glob characters (`[1]` -> `*2*`)
    git(wt1, ['mv', 'old name [1].ts', 'new name *2*.ts']);
    const sharedLines = Array.from({ length: 16 }, (_, idx) => `export const keep_${idx} = "shared-line-${idx}";`);
    fs.writeFileSync(
      path.join(wt1, 'new name *2*.ts'),
      [
        ...sharedLines,
        'export const v = 2;',
        `const leakedHost = "/Users/alice/private/data.txt";`,
        `const leakedRepo = "${repoDir}/internal/config.ts";`,
        `const leakedKey = "${'sk-proj-'}1234567890abcdefghijklmnop";`,
        `const leakedGh = "${'ghp_'}1234567890abcdef1234567890abcdef";`,
        `const envLine = "API_SECRET=supersecretvalue999";`,
      ].join('\n') + '\n',
      'utf8',
    );
    // Binary file
    fs.writeFileSync(path.join(wt1, 'logo.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x42]));
    // External symlink pointing to /etc/passwd (must NEVER be dereferenced!)
    fs.symlinkSync('/etc/passwd', path.join(wt1, 'escape-link'));
    // Benign repo dotfile (allowed)
    fs.writeFileSync(path.join(wt1, '.gitignore'), 'dist/\n', 'utf8');
    // Sensitive files (MUST be hidden!)
    fs.writeFileSync(path.join(wt1, '.env.local'), 'DB_PASSWORD=topsecret\n', 'utf8');
    fs.mkdirSync(path.join(wt1, 'secrets'), { recursive: true });
    fs.writeFileSync(path.join(wt1, 'secrets', 'token.txt'), 'secret-token\n', 'utf8');
    fs.writeFileSync(path.join(wt1, 'server.pem'), '-----BEGIN ' + 'PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n', 'utf8');
    // Rename-bypass attempt: git mv .env -> public-env.txt (oldPath is .env -> MUST be hidden!)
    git(wt1, ['mv', '.env', 'public-env.txt']);

    git(wt1, ['add', '-A']);
    git(wt1, ['commit', '-m', 'worker 1 changes']);
    // Dirty uncommitted file (must set dirty=true, MUST NOT appear in diff!)
    fs.writeFileSync(path.join(wt1, 'uncommitted-dirty.ts'), 'export const dirty = true;\n', 'utf8');

    // Worktree 2 on the same issue (clean, 1 commit)
    const wt2 = path.join(repoDir, '.worktrees', 'w2');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w2', wt2, 'main']);
    fs.writeFileSync(path.join(wt2, 'feature-b.ts'), 'export const b = 42;\n', 'utf8');
    git(wt2, ['add', 'feature-b.ts']);
    git(wt2, ['commit', '-m', 'worker 2 changes']);

    insertWorkerActor({
      id: 'w-1',
      issueId: 'I3827',
      workspace: { kind: 'worktree', id: 'wt-1', root: wt1, repo: repoDir, branch: 'leaf/w1', writeScope: ['.'] },
    });
    insertWorkerActor({
      id: 'w-2',
      issueId: 'I3827',
      workspace: { kind: 'worktree', id: 'wt-2', root: wt2, repo: repoDir, branch: 'leaf/w2', writeScope: ['.'] },
    });

    // 1. Default list -> 2 reviews
    const listRes = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.headers.get('cache-control'), 'no-store');
    const reviews = listRes.body.reviews as Array<Record<string, unknown>>;
    assert.equal(reviews.length, 2);

    const rev1 = reviews.find((r) => r.actorId === 'w-1')!;
    const rev2 = reviews.find((r) => r.actorId === 'w-2')!;
    assert.ok(rev1 && rev2);
    assert.match(String(rev1.id), /^rev_[0-9a-f]{24}$/);
    assert.equal(rev1.branch, 'leaf/w1');
    assert.equal(rev1.target, 'main');
    assert.equal(rev1.commits, 1);
    assert.equal(rev1.dirty, true);
    assert.equal(rev2.dirty, false);
    assert.equal((rev1.conflict as Record<string, unknown>).state, 'clean');
    assert.equal((rev1.tests as Record<string, unknown>).state, 'unconfigured');
    assert.deepEqual((rev1.tests as Record<string, unknown>).checks, []);
    assert.equal(rev1.partial, false);
    // Visible files in rev1: new name *2*.ts, logo.bin, escape-link, .gitignore (4 files; sensitive + dirty excluded!)
    assert.equal((rev1.totals as Record<string, number>).files, 4);

    // 2. Fetch file list for rev1
    const filesRes = await fetchJson(`${baseUrl}/api/issues/I3827/diff?review=${rev1.id}`, ownerHeaders);
    assert.equal(filesRes.status, 200);
    const files = filesRes.body.files as Array<Record<string, unknown>>;
    assert.equal(files.length, 4);
    const paths = files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['.gitignore', 'escape-link', 'logo.bin', 'new name *2*.ts']);
    // Confirm sensitive files & dirty file are completely absent
    assert.equal(paths.some((p) => String(p).includes('.env') || String(p).includes('secret') || String(p).includes('.pem') || String(p).includes('public-env') || String(p).includes('dirty')), false);

    const renamedFile = files.find((f) => f.path === 'new name *2*.ts')!;
    assert.equal(renamedFile.status, 'renamed');
    assert.equal(renamedFile.oldPath, 'old name [1].ts');
    assert.equal(renamedFile.binary, false);

    const binFile = files.find((f) => f.path === 'logo.bin')!;
    assert.equal(binFile.binary, true);
    assert.equal(binFile.added, 0);
    assert.equal(binFile.deleted, 0);

    const symFile = files.find((f) => f.path === 'escape-link')!;

    // 3. Single-file patch for renamed file: literal pathspec works, secrets & host paths redacted!
    const patchRes = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev1.id}&file=${renamedFile.id}`,
      ownerHeaders,
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.head, rev1.head);
    assert.equal(patchRes.body.truncated, false);
    assert.equal(patchRes.body.reason, null);
    const patch = String(patchRes.body.patch);
    assert.ok(patch.includes('new name *2*.ts'));
    assert.ok(patch.includes('old name [1].ts'));
    assert.equal(patch.includes('/Users/alice'), false, 'host absolute path must be redacted');
    assert.equal(patch.includes(repoDir), false, 'repo root path must be redacted');
    assert.equal(patch.includes('sk-proj-' + '1234567890'), false, 'API key must be redacted');
    assert.equal(patch.includes('ghp_' + '1234567890'), false, 'GitHub token must be redacted');
    assert.equal(patch.includes('supersecretvalue999'), false, 'env secret assignment must be redacted');
    assert.ok(patch.includes('[REDACTED_PATH]'));
    assert.ok(patch.includes('[REDACTED]'));

    // 4. Binary file patch -> status-only, no diff text
    const binPatch = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev1.id}&file=${binFile.id}`,
      ownerHeaders,
    );
    assert.equal(binPatch.status, 200);
    assert.deepEqual(binPatch.body, { head: rev1.head, patch: '', truncated: false, reason: 'binary' });

    // 5. External symlink patch -> NEVER dereferenced, returns reason='symlink'
    const symPatch = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev1.id}&file=${symFile.id}`,
      ownerHeaders,
    );
    assert.equal(symPatch.status, 200);
    assert.deepEqual(symPatch.body, { head: rev1.head, patch: '', truncated: false, reason: 'symlink' });

    // 6. Hostile diff.external / textconv MUST NOT have executed
    assert.equal(fs.existsSync(pwnMarker), false, 'hardened git must disable diff.external and textconv');

    // 7. Cross-issue isolation: rev1 belongs to, requesting under -> 404
    const crossIssue = await fetchJson(
      `${baseUrl}/api/issues/I3828/diff?review=${rev1.id}`,
      ownerHeaders,
    );
    assert.equal(crossIssue.status, 404);

    // 8. Cross-review file ID isolation: using rev1's fileId under rev2 -> 404
    const crossFile = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev2.id}&file=${renamedFile.id}`,
      ownerHeaders,
    );
    assert.equal(crossFile.status, 404);

    // 9. Staleness detection: commit new change on wt1 -> old rev1 returns 409 STALE_SNAPSHOT!
    fs.writeFileSync(path.join(wt1, 'extra.ts'), 'export const extra = 1;\n', 'utf8');
    git(wt1, ['add', 'extra.ts']);
    git(wt1, ['commit', '-m', 'advance head']);

    const staleReview = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev1.id}`,
      ownerHeaders,
    );
    assert.equal(staleReview.status, 409);
    assert.equal(staleReview.body.code, 'STALE_SNAPSHOT');

    const staleFile = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev1.id}&file=${renamedFile.id}`,
      ownerHeaders,
    );
    assert.equal(staleFile.status, 409);
    assert.equal(staleFile.body.code, 'STALE_SNAPSHOT');

    // Re-fetching default reviews issues a fresh opaque ID for the new HEAD
    const refreshed = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    const rev1Fresh = (refreshed.body.reviews as Array<Record<string, unknown>>).find((r) => r.actorId === 'w-1')!;
    const rev2Fresh = (refreshed.body.reviews as Array<Record<string, unknown>>).find((r) => r.actorId === 'w-2')!;
    assert.notEqual(rev1Fresh.id, rev1.id);
    assert.equal(rev1Fresh.commits, 2);

    // 10. Advancing target branch (`main`) invalidates existing snapshots -> 409 STALE_SNAPSHOT!
    fs.writeFileSync(path.join(repoDir, 'main-move.txt'), 'target moved\n', 'utf8');
    git(repoDir, ['add', 'main-move.txt']);
    git(repoDir, ['commit', '-m', 'advance target main']);

    const staleAfterTargetMove = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev2Fresh.id}`,
      ownerHeaders,
    );
    assert.equal(staleAfterTargetMove.status, 409);
    assert.equal(staleAfterTargetMove.body.code, 'STALE_SNAPSHOT');

    // 11. Reclaiming a worktree removes it from reviews and invalidates any snapshot referencing it
    const refreshedAfterTarget = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    const rev2BeforeReclaim = (refreshedAfterTarget.body.reviews as Array<Record<string, unknown>>).find((r) => r.actorId === 'w-2')!;
    git(repoDir, ['worktree', 'remove', '--force', wt2]);
    const staleAfterReclaim = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${rev2BeforeReclaim.id}`,
      ownerHeaders,
    );
    assert.equal(staleAfterReclaim.status, 409);
    const listAfterReclaim = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    assert.equal((listAfterReclaim.body.reviews as Array<Record<string, unknown>>).length, 1);
  });

  it('enforces 500-file partial cap, 2,000-line patch cap, and 256 KiB patch size cap', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I3827', num: 3827, title: 'Bounds test', status: 'doing', createdBy: 'user' },
    });

    const wtLimits = path.join(repoDir, '.worktrees', 'w-limits');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-limits', wtLimits, 'main']);

    // 1. > 2,000 lines file (line_limit)
    const manyLines = Array.from({ length: 2_150 }, (_, idx) => `const line_${idx} = ${idx};`).join('\n') + '\n';
    fs.writeFileSync(path.join(wtLimits, 'a-many-lines.ts'), manyLines, 'utf8');

    // 2. > 256 KiB file with fewer than 2,000 lines (size_limit)
    const longRow = 'x'.repeat(1_000);
    const bigBytes = Array.from({ length: 300 }, (_, idx) => `const row_${idx} = "${longRow}";`).join('\n') + '\n';
    fs.writeFileSync(path.join(wtLimits, 'a-big-bytes.ts'), bigBytes, 'utf8');

    // 3. 505 additional tiny files so total > 500
    const bulkDir = path.join(wtLimits, 'z-bulk');
    fs.mkdirSync(bulkDir, { recursive: true });
    for (let i = 0; i < 505; i += 1) {
      fs.writeFileSync(path.join(bulkDir, `f-${String(i).padStart(4, '0')}.txt`), `v=${i}\n`, 'utf8');
    }

    git(wtLimits, ['add', '-A']);
    git(wtLimits, ['commit', '-m', 'bulk limits']);

    insertWorkerActor({
      id: 'w-limits',
      issueId: 'I3827',
      workspace: {
        kind: 'worktree',
        id: 'wt-limits',
        root: wtLimits,
        repo: repoDir,
        branch: 'leaf/w-limits',
        writeScope: ['.'],
      },
    });

    const listRes = await fetchJson(`${baseUrl}/api/issues/I3827/diff`, ownerHeaders);
    assert.equal(listRes.status, 200);
    const review = (listRes.body.reviews as Array<Record<string, unknown>>)[0]!;
    assert.equal(review.partial, true);
    assert.equal((review.totals as Record<string, number>).files, ISSUE_DIFF_MAX_FILES);

    const filesRes = await fetchJson(`${baseUrl}/api/issues/I3827/diff?review=${review.id}`, ownerHeaders);
    const files = filesRes.body.files as Array<Record<string, unknown>>;
    assert.equal(files.length, ISSUE_DIFF_MAX_FILES);

    const lineFile = files.find((f) => f.path === 'a-many-lines.ts')!;
    const byteFile = files.find((f) => f.path === 'a-big-bytes.ts')!;
    assert.ok(lineFile && byteFile);

    const linePatch = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${review.id}&file=${lineFile.id}`,
      ownerHeaders,
    );
    assert.equal(linePatch.status, 200);
    assert.equal(linePatch.body.truncated, true);
    assert.equal(linePatch.body.reason, 'line_limit');
    const lineCount = String(linePatch.body.patch).split('\n').length - 1;
    assert.ok(lineCount <= ISSUE_DIFF_MAX_PATCH_LINES, `Expected <= ${ISSUE_DIFF_MAX_PATCH_LINES} lines, got ${lineCount}`);

    const bytePatch = await fetchJson(
      `${baseUrl}/api/issues/I3827/diff?review=${review.id}&file=${byteFile.id}`,
      ownerHeaders,
    );
    assert.equal(bytePatch.status, 200);
    assert.equal(bytePatch.body.truncated, true);
    assert.equal(bytePatch.body.reason, 'size_limit');
    assert.ok(
      Buffer.byteLength(String(bytePatch.body.patch), 'utf8') <= ISSUE_DIFF_MAX_PATCH_BYTES,
      'Patch byte length must not exceed 256 KiB',
    );
  });

  it('unit-tests NUL parsers, sensitive-path classifier, timeout constant, and absolute-path/secret redaction helpers', () => {
    assert.equal(ISSUE_DIFF_GIT_TIMEOUT_MS, 3_000);
    assert.equal(ISSUE_DIFF_MAX_FILES, 500);
    assert.equal(ISSUE_DIFF_MAX_PATCH_BYTES, 256 * 1024);
    assert.equal(ISSUE_DIFF_MAX_PATCH_LINES, 2_000);
    const rawBuf = Buffer.from(
      ':100644 100644 aaaa bbbb R095\0dir/old file.ts\0dir/new file.ts\0' +
      ':000000 120000 0000 cccc A\0link-file\0',
      'utf8',
    );
    const parsedRaw = parseGitDiffRawZ(rawBuf);
    assert.equal(parsedRaw.length, 2);
    assert.deepEqual(parsedRaw[0], {
      oldMode: '100644',
      newMode: '100644',
      oldSha: 'aaaa',
      newSha: 'bbbb',
      status: 'renamed',
      oldPath: 'dir/old file.ts',
      path: 'dir/new file.ts',
      oldPathBytes: Buffer.from('dir/old file.ts', 'utf8'),
      pathBytes: Buffer.from('dir/new file.ts', 'utf8'),
      nonUtf8Path: false,
    });
    assert.equal(parsedRaw[1]!.newMode, '120000');

    const numBuf = Buffer.from(
      '12\t3\t\0dir/old file.ts\0dir/new file.ts\0-\t-\timg.png\0',
      'utf8',
    );
    const parsedNum = parseGitDiffNumstatZ(numBuf);
    assert.deepEqual(parsedNum.get('dir/old file.ts\0dir/new file.ts'), { added: 12, deleted: 3, binary: false });
    assert.deepEqual(parsedNum.get('\0img.png'), { added: 0, deleted: 0, binary: true });

    // raw non-UTF-8 byte filenames preserve exact bytes without U+FFFD collisions
    const rawNonUtf8A = Buffer.from([0x62, 0xff, 0x2e, 0x74, 0x78, 0x74]); // b\xff.txt
    const rawNonUtf8B = Buffer.from([0x62, 0xfe, 0x2e, 0x74, 0x78, 0x74]); // b\xfe.txt
    const rawMixedUtf8 = Buffer.concat([Buffer.from('中文', 'utf8'), Buffer.from([0xff]), Buffer.from('.txt', 'utf8')]);
    const literalFffd = Buffer.from('b\uFFFD.txt', 'utf8');
    const rawNonUtf8Buf = Buffer.concat([
      Buffer.from(':000000 100644 0000000000000000000000000000000000000000 1111111111111111111111111111111111111111 A\0', 'ascii'),
      rawNonUtf8A,
      Buffer.from([0x00]),
      Buffer.from(':100644 100644 2222222222222222222222222222222222222222 3333333333333333333333333333333333333333 R090\0', 'ascii'),
      rawNonUtf8B,
      Buffer.from([0x00]),
      rawMixedUtf8,
      Buffer.from([0x00]),
    ]);
    const parsedNonUtf8 = parseGitDiffRawZ(rawNonUtf8Buf);
    assert.equal(parsedNonUtf8.length, 2);
    assert.equal(parsedNonUtf8[0]!.path, 'b\\xff.txt');
    assert.equal(parsedNonUtf8[0]!.nonUtf8Path, true);
    assert.equal(parsedNonUtf8[0]!.pathBytes.equals(rawNonUtf8A), true);
    assert.equal(parsedNonUtf8[1]!.oldPath, 'b\\xfe.txt');
    assert.equal(parsedNonUtf8[1]!.path, '中文\\xff.txt');
    assert.equal(parsedNonUtf8[1]!.nonUtf8Path, true);

    const numNonUtf8Buf = Buffer.concat([
      Buffer.from('4\t0\t', 'ascii'), rawNonUtf8A, Buffer.from([0x00]),
      Buffer.from('2\t1\t\0', 'ascii'), rawNonUtf8B, Buffer.from([0x00]), rawMixedUtf8, Buffer.from([0x00]),
      Buffer.from('9\t0\t', 'ascii'), literalFffd, Buffer.from([0x00]),
    ]);
    const parsedNumNonUtf8 = parseGitDiffNumstatZ(numNonUtf8Buf);
    assert.deepEqual(parsedNumNonUtf8.get(gitDiffPathPairKey(null, rawNonUtf8A)), { added: 4, deleted: 0, binary: false });
    assert.deepEqual(parsedNumNonUtf8.get(gitDiffPathPairKey(rawNonUtf8B, rawMixedUtf8)), { added: 2, deleted: 1, binary: false });
    assert.deepEqual(parsedNumNonUtf8.get(gitDiffPathPairKey(null, literalFffd)), { added: 9, deleted: 0, binary: false });
    assert.notEqual(gitDiffPathPairKey(null, rawNonUtf8A), gitDiffPathPairKey(null, rawNonUtf8B));
    assert.notEqual(gitDiffPathPairKey(null, rawNonUtf8A), gitDiffPathPairKey(null, literalFffd));

    assert.equal(isDiffPathSensitive('.env'), true);
    assert.equal(isDiffPathSensitive('apps/.env.production'), true);
    assert.equal(isDiffPathSensitive('certs/key.pem'), true);
    assert.equal(isDiffPathSensitive('../escape.ts'), true);
    assert.equal(isDiffPathSensitive('.gitignore'), false);
    assert.equal(isDiffPathSensitive('.gitmodules'), false);
    assert.equal(isDiffPathSensitive('.git/config'), true);
    assert.equal(isDiffPathSensitive('.git/modules/sub/config'), true);
    assert.equal(isDiffPathSensitive('.gitmodules.local'), true);
    assert.equal(isDiffPathSensitive('.github/workflows/ci.yml'), false);
    assert.equal(isDiffPathSensitive('packages/gateway/src/routes/issue-diff.ts'), false);
    assert.equal(isDiffPathBytesSensitive(rawNonUtf8A), false);
    assert.equal(isDiffPathBytesSensitive(Buffer.concat([Buffer.from('dir'), Buffer.from([0xff]), Buffer.from('/.env')])), true);
    assert.equal(isDiffPathBytesSensitive(Buffer.concat([Buffer.from('.env'), Buffer.from([0xff])])), true);
    assert.equal(isDiffPathBytesSensitive(Buffer.concat([Buffer.from('.gitmodules'), Buffer.from([0xff])])), true);
    assert.equal(isDiffPathBytesSensitive(Buffer.concat([Buffer.from('certs/key'), Buffer.from([0xff]), Buffer.from('.pem')])), true);

    const redacted = redactDiffPatch(
      '--- /dev/null\n+++ b/src/a.ts\n+const p = "/tmp/leaf-test/LeafAgent/secret";\n+const u = "https://example.com/home/page";\n',
      ['/data/custom-repo'],
    );
    assert.ok(redacted.includes('--- /dev/null'), 'standard /dev/null diff header preserved');
    assert.ok(redacted.includes('https://example.com/home/page'), 'URLs preserved');
    assert.equal(redacted.includes('/tmp/leaf-test'), false);
    assert.ok(redacted.includes('[REDACTED_PATH]'));

    // Shell test command classifier: high precision (rejects echo/grep/git/help/watch) & clean labels
    assert.deepEqual(
      classifyShellTestCommand('env -u LEAF_STATE_DB TMPDIR=/tmp node --test packages/gateway/test/i3827-issue-diff-route.test.ts'),
      { label: 'node --test test/i3827-issue-diff-route.test.ts', runner: 'node-test' },
    );
    assert.deepEqual(classifyShellTestCommand('npx tsc --noEmit -p apps/console/tsconfig.json'), {
      label: 'tsc --noEmit apps/console/tsconfig.json',
      runner: 'tsc',
    });
    assert.deepEqual(classifyShellTestCommand('npm run check:arch'), {
      label: 'npm run check:arch',
      runner: 'npm',
    });
    assert.deepEqual(classifyShellTestCommand('npm --prefix apps/console test'), {
      label: 'npm test (apps/console)',
      runner: 'npm',
    });
    assert.deepEqual(classifyShellTestCommand('npx vitest run apps/console/test/a.test.tsx'), {
      label: 'vitest apps/console/test/a.test.tsx',
      runner: 'vitest',
    });
    assert.deepEqual(classifyShellTestCommand('python3 -m pytest tests/test_api.py'), {
      label: 'pytest tests/test_api.py',
      runner: 'pytest',
    });
    assert.deepEqual(classifyShellTestCommand('cargo test'), { label: 'cargo test', runner: 'cargo' });
    assert.deepEqual(classifyShellTestCommand('go test ./...'), { label: 'go test ./...', runner: 'go' });
    assert.equal(classifyShellTestCommand('echo "node --test foo.test.ts"'), null);
    assert.equal(classifyShellTestCommand('grep "vitest" src/index.ts'), null);
    assert.equal(classifyShellTestCommand('git commit -m "fix node --test"'), null);
    assert.equal(classifyShellTestCommand('node --test --help'), null);
    assert.equal(classifyShellTestCommand('vitest --watch'), null);
    assert.equal(classifyShellTestCommand('npm run build'), null);
  });

  function startLongTurn(base: number, readCount: number) {
    const collector = createTurnStepCollector();
    const record = (name: string, detail: string, start: number, end: number, output?: string) => {
      const callId = `call-${base + start}`;
      collector.onToolStart(name, detail, callId, base + start);
      collector.onToolEnd(name, output, false, callId, base + end);
    };
    // Exhaust the full-detail byte budget before the edit and test events.
    for (let i = -readCount; i < 0; i++) {
      record('read_file', 'feature.ts', i, i + 1, 'x'.repeat(5_000));
    }
    return { collector, record };
  }

  it('derives honest passed/failed/incomplete/stale/unconfigured test evidence from turn logs (inline + CAS + API tool rows) without forging greens', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4004', num: 4004, title: 'Diff test evidence', status: 'doing', createdBy: 'user' },
    });

    const wt = path.join(repoDir, '.worktrees', 'w-tests');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-tests', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const v = 1;\n', 'utf8');
    git(wt, ['add', 'feature.ts']);
    git(wt, ['commit', '-m', 'feat: initial commit']);
    const head1 = git(wt, ['rev-parse', 'HEAD']);
    const head1CommitMs = Number.parseInt(git(wt, ['show', '-s', '--format=%ct', head1]), 10) * 1_000;

    insertWorkerActor({
      id: 'w-tests',
      issueId: 'I4004',
      workspace: { kind: 'worktree', id: 'wt-tests', root: wt, repo: repoDir, branch: 'leaf/w-tests', writeScope: ['.'] },
    });

    const fetchTests = async (actorId = 'w-tests') => {
      const list = await fetchJson(`${baseUrl}/api/issues/I4004/diff`, ownerHeaders);
      assert.equal(list.status, 200);
      const reviews = list.body.reviews as Array<Record<string, unknown>>;
      const rev = reviews.find((r) => r.actorId === actorId)!;
      assert.ok(rev, `Expected review for actor ${actorId}`);
      const detail = await fetchJson(`${baseUrl}/api/issues/I4004/diff?review=${rev.id}`, ownerHeaders);
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.body.tests, rev.tests);
      return rev.tests as {
        state: string;
        head: string;
        checks: Array<{ label: string; exitCode: number; finishedAt: number }>;
      };
    };

    // 1. Unverified prose in inbox + non-test shell commands + other-issue messages MUST stay 'unconfigured'
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
         VALUES ('agent1', 'w-tests', 'report', 'I4004', ?, ?, ?)`,
      )
      .run(JSON.stringify({ text: 'All tests passed! node --test green!' }), head1CommitMs + 100, head1CommitMs + 100);
    insertMessageMeta({
      id: 'msg-non-test',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: head1CommitMs + 200,
      meta: {
        issueId: 'I4004',
        steps: [
          { kind: 'tool', toolName: 'run_command', detail: 'echo "node --test a.test.ts"', output: 'Command exited with code 0.', status: 'done', ts: head1CommitMs + 150, endTs: head1CommitMs + 160 },
          { kind: 'tool', toolName: 'run_command', detail: 'grep "vitest" feature.ts', output: 'Command exited with code 0.', status: 'done', ts: head1CommitMs + 170, endTs: head1CommitMs + 180 },
          { kind: 'tool', toolName: 'run_command', detail: 'node --test --help', output: 'Command exited with code 0.', status: 'done', ts: head1CommitMs + 185, endTs: head1CommitMs + 190 },
        ],
      },
    });
    // Passing test attributed to a DIFFERENT issue must be isolated and ignored
    insertMessageMeta({
      id: 'msg-other-issue',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: head1CommitMs + 250,
      meta: {
        issueId: 'I9999',
        steps: [
          { kind: 'tool', toolName: 'run_command', detail: 'node --test other.test.ts', output: 'Command exited with code 0.', status: 'done', ts: head1CommitMs + 220, endTs: head1CommitMs + 240 },
        ],
      },
    });
    assert.deepEqual(await fetchTests(), { state: 'unconfigured', head: head1, checks: [] });

    // 2. Real Agy-style failed test (status='done' but output says 'Command exited with code 1.') -> 'failed'
    insertMessageMeta({
      id: 'msg-fail-1',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: head1CommitMs + 1_000,
      meta: {
        issueId: 'I4004',
        steps: [
          {
            kind: 'tool',
            toolName: 'run_command',
            detail: 'API_SECRET=supersecretvalue999 env -u LEAF_STATE_DB node --test /Users/alice/private/fail.test.ts',
            output: 'Command exited with code 1.\n# fail 1',
            status: 'done',
            ts: head1CommitMs + 800,
            endTs: head1CommitMs + 950,
          },
        ],
      },
    });
    const failedRes = await fetchTests();
    assert.equal(failedRes.state, 'failed');
    assert.equal(failedRes.head, head1);
    assert.equal(failedRes.checks.length, 1);
    assert.equal(failedRes.checks[0]!.exitCode, 1);
    assert.equal(failedRes.checks[0]!.finishedAt, head1CommitMs + 950);
    assert.equal(failedRes.checks[0]!.label.includes('supersecretvalue999'), false, 'secret must not leak in label');
    assert.equal(failedRes.checks[0]!.label.includes('/Users/alice'), false, 'host path must not leak in label');

    // 3. Pre-commit workflow (edit -> test pass -> tsc pass -> git commit) stored in CAS stepsCasSha256 + outside deliverable write -> 'passed'
    fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const v = 2;\n', 'utf8');
    git(wt, ['add', 'feature.ts']);
    git(wt, ['commit', '-m', 'fix: make tests pass']);
    const head2 = git(wt, ['rev-parse', 'HEAD']);
    const tBase = head1CommitMs + 2_000;
    // step 64 edits the file. All passing checks and the commit come after it.
    const { collector, record } = startLongTurn(tBase, 63);
    record('edit_file', path.join(wt, 'feature.ts'), 0, 50);
    record('run_command', 'TMPDIR=/tmp env -u LEAF_STATE_DB node --test packages/gateway/test/i3827-issue-diff-route.test.ts',
      100, 400, 'Command exited with code 0.\n# pass 6\n# fail 0');
    record('run_command', 'npx tsc --noEmit && npm run check:arch', 450, 700, 'Command exited with code 0.');
    record('run_command', 'git add feature.ts && git commit -m "fix: make tests pass"',
      750, 850, `Command exited with code 0.\n[leaf/w-tests ${head2.slice(0, 7)}] fix: make tests pass`);
    // Writing a deliverable outside the worktree MUST NOT invalidate test freshness
    record('write_file', path.join(tmpDir, 'deliverables', 'I4004', 'summary.md'), 900, 950);
    const steps = collector.getSteps();
    const casSha = writeStepsCasBlob(steps);
    insertMessageMeta({
      id: 'msg-pass-cas',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: tBase + 1_000,
      meta: { issueId: 'I4004', stepsCasSha256: casSha, stepsCount: steps.length },
    });
    const passedRes = await fetchTests();
    assert.equal(passedRes.state, 'passed');
    assert.equal(passedRes.head, head2);
    assert.equal(steps.length, 68);
    assert.deepEqual(
      passedRes.checks.map((c) => [c.label, c.exitCode]),
      [
        ['node --test test/i3827-issue-diff-route.test.ts', 0],
        ['tsc --noEmit', 0],
        ['npm run check:arch', 0],
      ],
    );

    // 4. Dirty worktree MUST NEVER show green 'passed' -> downgraded to 'stale'
    fs.writeFileSync(path.join(wt, 'uncommitted.ts'), 'export const dirty = true;\n', 'utf8');
    const dirtyRes = await fetchTests();
    assert.equal(dirtyRes.state, 'stale');
    assert.equal(dirtyRes.checks.length, 3);
    fs.rmSync(path.join(wt, 'uncommitted.ts'));
    assert.equal((await fetchTests()).state, 'passed');

    // 5. Advancing HEAD to a new commit without re-running tests -> 'stale' (even in the same second!)
    fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const v = 3;\n', 'utf8');
    git(wt, ['add', 'feature.ts']);
    git(wt, ['commit', '-m', 'chore: extra commit without tests']);
    const head3 = git(wt, ['rev-parse', 'HEAD']);
    const staleAfterCommit = await fetchTests();
    assert.equal(staleAfterCommit.state, 'stale');
    assert.equal(staleAfterCommit.head, head3);
    assert.equal(staleAfterCommit.checks.length, 3);

    // 6. Incomplete tests: unfinished tool_started (no endTs/output) and `|| true` failure suppression -> 'incomplete' (NEVER 'passed')
    const head3CommitMs = Number.parseInt(git(wt, ['show', '-s', '--format=%ct', head3]), 10) * 1_000;
    const tInc = Math.max(tBase + 3_000, head3CommitMs + 1_000);
    insertMessageMeta({
      id: 'msg-incomplete-1',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: tInc + 500,
      meta: {
        issueId: 'I4004',
        aborted: true,
        steps: [
          { kind: 'tool', toolName: 'run_command', detail: 'git rev-parse HEAD', output: `${head3}\n`, status: 'done', ts: tInc, endTs: tInc + 10 },
          { kind: 'tool', toolName: 'run_command', detail: 'node --test packages/gateway/test/a.test.ts || true', output: 'Command exited with code 0.', status: 'done', ts: tInc + 20, endTs: tInc + 40 },
          { kind: 'tool', toolName: 'run_command', detail: 'npx vitest run', status: 'done', ts: tInc + 50 },
        ],
      },
    });
    const incRes = await fetchTests();
    assert.equal(incRes.state, 'incomplete');
    assert.equal(incRes.head, head3);

    // 7. Piped command without pipefail: '# fail 1' overrides exit 0 to 'failed'; '# pass 4\n# fail 0' passes
    const tPipe = tInc + 2_000;
    insertMessageMeta({
      id: 'msg-pipe-fail',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: tPipe + 100,
      meta: {
        issueId: 'I4004',
        steps: [
          { kind: 'tool', toolName: 'edit_file', detail: 'feature.ts', status: 'done', ts: tPipe, endTs: tPipe + 10 },
          {
            kind: 'tool',
            toolName: 'run_command',
            detail: 'node --test packages/gateway/test/a.test.ts 2>&1 | tail -n 5',
            output: 'Command exited with code 0.\n# pass 3\n# fail 1',
            status: 'done',
            ts: tPipe + 20,
            endTs: tPipe + 50,
          },
        ],
      },
    });
    const pipeFailRes = await fetchTests();
    assert.equal(pipeFailRes.state, 'failed');
    assert.equal(pipeFailRes.checks[0]!.exitCode, 1);

    // 8. test passes at step 64, then step 65 edits the code -> 'stale'
    const tEditAfter = tPipe + 2_000;
    const editAfterPass = startLongTurn(tEditAfter, 62);
    editAfterPass.record('edit_file', 'feature.ts', 0, 10);
    editAfterPass.record('run_command', 'node --test packages/gateway/test/a.test.ts', 20, 50, 'Command exited with code 0.');
    editAfterPass.record('edit_file', 'feature.ts', 60, 70);
    insertMessageMeta({
      id: 'msg-pass-then-edit',
      actorId: 'w-tests',
      role: 'assistant',
      kind: 'delegate',
      createdAt: tEditAfter + 200,
      meta: {
        issueId: 'I4004',
        steps: editAfterPass.collector.getSteps(),
      },
    });
    const staleAfterEdit = await fetchTests();
    assert.equal(staleAfterEdit.state, 'stale');
    assert.equal(staleAfterEdit.checks.length, 1);
    assert.equal(staleAfterEdit.checks[0]!.exitCode, 0);

    // identical checks in sibling projects must only supersede their own results.
    const typecheck = 'tsc --noEmit --noUnusedLocals';
    const recordTypecheck = (offset: number, detail: string, exitCode: number) => {
      const ts = tEditAfter + offset;
      insertMessageMeta({
        id: `msg-tsc-${offset}`,
        actorId: 'w-tests',
        role: 'assistant',
        kind: 'delegate',
        createdAt: ts + 10,
        meta: {
          issueId: 'I4004',
          steps: [{
            kind: 'tool', toolName: 'run_command', detail, status: 'done', ts, endTs: ts + 10,
            output: `Command exited with code ${exitCode}.`,
          }],
        },
      });
    };
    recordTypecheck(300, `cd apps/desktop && ${typecheck}`, 2);
    recordTypecheck(400, `cd apps/console && ${typecheck}`, 0);
    const sibling = await fetchTests();
    assert.equal(sibling.state, 'failed');
    assert.deepEqual(sibling.checks.map((c) => c.exitCode), [2, 0]);

    recordTypecheck(500, `cd apps; cd -- "./desktop/"\n${typecheck}`, 0);
    const rerun = await fetchTests();
    assert.equal(rerun.state, 'passed');
    assert.deepEqual(rerun.checks.map((c) => c.finishedAt), [tEditAfter + 410, tEditAfter + 510]);

    recordTypecheck(600, `cd apps/desktop && ${typecheck} && cd ../console && ${typecheck}`, 0);
    const both = await fetchTests();
    assert.deepEqual(both.checks.map((c) => c.finishedAt), [tEditAfter + 610, tEditAfter + 610]);

    // Neither a piped cd nor env -C changes the directory of the following command.
    recordTypecheck(700, `cd apps | cat; env -C apps/desktop ${typecheck} && ${typecheck}`, 0);
    recordTypecheck(800, typecheck, 0);
    const rootRerun = await fetchTests();
    assert.deepEqual(rootRerun.checks.map((c) => c.finishedAt), [
      tEditAfter + 610, tEditAfter + 710, tEditAfter + 810,
    ]);

    // A successful cd skips its || fallback entirely.
    recordTypecheck(900, `cd apps/desktop && ${typecheck}`, 2);
    recordTypecheck(1000, `cd apps/desktop || ${typecheck}`, 0);
    const fallback = await fetchTests();
    assert.equal(fallback.state, 'failed');
    assert.ok(fallback.checks.some((c) => c.finishedAt === tEditAfter + 910 && c.exitCode === 2));

    // 9. API-runner format (`role='assistant'` meta.toolCalls + `role='tool'` rows with outcome/exitCode)
    const wtApi = path.join(repoDir, '.worktrees', 'w-api');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-api', wtApi, 'main']);
    fs.writeFileSync(path.join(wtApi, 'api.ts'), 'export const api = 1;\n', 'utf8');
    git(wtApi, ['add', 'api.ts']);
    git(wtApi, ['commit', '-m', 'feat: api worker commit']);
    const apiHead = git(wtApi, ['rev-parse', 'HEAD']);
    const apiHeadMs = Number.parseInt(git(wtApi, ['show', '-s', '--format=%ct', apiHead]), 10) * 1_000;
    insertWorkerActor({
      id: 'w-api',
      issueId: 'I4004',
      workspace: { kind: 'worktree', id: 'wt-api', root: wtApi, repo: repoDir, branch: 'leaf/w-api', writeScope: ['.'] },
    });

    insertMessageMeta({
      id: 'asst-api-1',
      actorId: 'w-api',
      role: 'assistant',
      kind: 'assistant',
      createdAt: apiHeadMs + 500,
      meta: {
        issueId: 'I4004',
        toolCalls: [
          { callId: 'call-1', tool: 'bash', args: { command: 'node --test packages/gateway/test/i3827-issue-diff-route.test.ts' } },
          { callId: 'call-2', tool: 'bash', args: { cwd: 'apps', command: 'npm run check:arch' } },
        ],
      },
    });
    insertMessageMeta({
      id: 'tool-api-1',
      actorId: 'w-api',
      role: 'tool',
      kind: 'tool',
      summary: '# pass 7\n# fail 0',
      createdAt: apiHeadMs + 600,
      meta: { assistantId: 'asst-api-1', callId: 'call-1', tool: 'bash', outcome: 'ok', exitCode: 0 },
    });
    insertMessageMeta({
      id: 'tool-api-2',
      actorId: 'w-api',
      role: 'tool',
      kind: 'tool',
      summary: 'Interrupted while running',
      createdAt: apiHeadMs + 700,
      meta: { assistantId: 'asst-api-1', callId: 'call-2', tool: 'bash', outcome: 'unknown', interrupted: true },
    });
    const apiInc = await fetchTests('w-api');
    assert.equal(apiInc.state, 'incomplete');
    assert.equal(apiInc.head, apiHead);
    assert.equal(apiInc.checks.length, 1);
    assert.equal(apiInc.checks[0]!.exitCode, 0);

    // Re-running call-2 cleanly resolves incomplete -> 'passed'
    insertMessageMeta({
      id: 'asst-api-2',
      actorId: 'w-api',
      role: 'assistant',
      kind: 'assistant',
      createdAt: apiHeadMs + 800,
      meta: {
        issueId: 'I4004',
        toolCalls: [{ callId: 'call-3', tool: 'bash', args: { command: 'cd apps && npm run check:arch' } }],
      },
    });
    insertMessageMeta({
      id: 'tool-api-3',
      actorId: 'w-api',
      role: 'tool',
      kind: 'tool',
      summary: 'ok',
      createdAt: apiHeadMs + 900,
      meta: { assistantId: 'asst-api-2', callId: 'call-3', tool: 'bash', outcome: 'ok', exitCode: 0 },
    });
    const apiPassed = await fetchTests('w-api');
    assert.equal(apiPassed.state, 'passed');
    assert.deepEqual(
      apiPassed.checks.map((c) => [c.label, c.exitCode]),
      [
        ['node --test test/i3827-issue-diff-route.test.ts', 0],
        ['npm run check:arch', 0],
      ],
    );

    // Unreadable/expired later CAS steps fail closed -> 'stale'
    insertMessageMeta({
      id: 'msg-expired-cas',
      actorId: 'w-api',
      role: 'assistant',
      kind: 'delegate',
      createdAt: apiHeadMs + 1_200,
      meta: { issueId: 'I4004', stepsCasSha256: 'f'.repeat(64), stepsCount: 2 },
    });
    const apiExpiredCas = await fetchTests('w-api');
    assert.equal(apiExpiredCas.state, 'stale');
  });

  it('serves real patches for non-UTF-8 Git filenames without U+FFFD collisions or empty silent patches', async () => {
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I5321',
        num: 5321,
        title: 'Non-UTF-8 Git diff paths',
        body: 'Test arbitrary byte filenames in Git diff',
        status: 'doing',
        assigneeId: 'agent1',
        createdBy: 'user',
      },
    });

    // Seed baseline non-UTF-8 files on main so we can test modify, rename, and delete too.
    const rawPath = (dir: string, parts: Array<string | number[]>): Buffer =>
      Buffer.concat([
        Buffer.from(dir + path.sep, 'utf8'),
        ...parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p))),
      ]);

    const sharedLines = Array.from({ length: 16 }, (_, idx) => `keep_line_${idx} = ${idx};`);
    fs.writeFileSync(rawPath(repoDir, ['mod', [0x80], '.txt']), 'before-line-1\nbefore-line-2\n', 'utf8');
    fs.writeFileSync(rawPath(repoDir, ['src', [0xfe], '.ts']), [...sharedLines, 'export const n = 1;'].join('\n') + '\n', 'utf8');
    fs.writeFileSync(rawPath(repoDir, ['del', [0xfe], '.txt']), 'goodbye-1\ngoodbye-2\n', 'utf8');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-m', 'seed non-utf8 baseline']);

    const wt = path.join(repoDir, '.worktrees', 'w-nonutf8');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-nonutf8', wt, 'main']);

    // 1. Two distinct non-UTF-8 files that previously collided on U+FFFD (`b.txt`)
    fs.writeFileSync(
      rawPath(wt, ['b', [0xff], '.txt']),
      'alpha-ff-1\nalpha-ff-2\nconst host = "/tmp/secret-leak/nonutf8";\n',
      'utf8',
    );
    fs.writeFileSync(rawPath(wt, ['b', [0xfe], '.txt']), 'beta-fe-only\n', 'utf8');
    // 2. Modified non-UTF-8 file
    fs.writeFileSync(rawPath(wt, ['mod', [0x80], '.txt']), 'before-line-1\nafter-line-2\nadded-line-3\n', 'utf8');
    // 3. Renamed + edited non-UTF-8 file
    fs.unlinkSync(rawPath(wt, ['src', [0xfe], '.ts']));
    fs.writeFileSync(rawPath(wt, ['dst', [0xff], '.ts']), [...sharedLines, 'export const n = 2;'].join('\n') + '\n', 'utf8');
    // 4. Deleted non-UTF-8 file
    fs.unlinkSync(rawPath(wt, ['del', [0xfe], '.txt']));
    // 5. Binary non-UTF-8 file
    fs.writeFileSync(rawPath(wt, ['bin', [0xff], '.dat']), Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]));
    // 6. Sensitive non-UTF-8 path (`dir\xff/.env`) MUST stay hidden
    const sensitiveDir = rawPath(wt, ['dir', [0xff]]);
    fs.mkdirSync(sensitiveDir, { recursive: true });
    fs.writeFileSync(Buffer.concat([sensitiveDir, Buffer.from('/.env', 'utf8')]), 'TOP_SECRET=hidden\n', 'utf8');

    git(wt, ['add', '-A']);
    git(wt, ['commit', '-m', 'non-utf8 committed changes']);

    // 7. Live workspace staged + untracked non-UTF-8 files
    fs.writeFileSync(rawPath(wt, ['staged', [0xff], '.txt']), 'staged-nonutf8-line\n', 'utf8');
    git(wt, ['add', '-A']);
    fs.writeFileSync(rawPath(wt, ['untracked', [0xff], '.txt']), 'untracked-nonutf8-line\n', 'utf8');

    insertWorkerActor({
      id: 'w-nonutf8',
      issueId: 'I5321',
      workspace: { kind: 'worktree', id: 'wt-nonutf8', root: wt, repo: repoDir, branch: 'leaf/w-nonutf8', writeScope: ['.'] },
    });

    const listRes = await fetchJson(`${baseUrl}/api/issues/I5321/diff`, ownerHeaders);
    assert.equal(listRes.status, 200);
    const reviews = listRes.body.reviews as Array<Record<string, unknown>>;
    assert.equal(reviews.length, 1);
    const rev = reviews[0]!;
    assert.equal((rev.totals as Record<string, number>).files, 6, '6 non-sensitive committed files (dir\\xff/.env hidden)');
    assert.equal(rev.dirty, true);

    const filesRes = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}`, ownerHeaders);
    assert.equal(filesRes.status, 200);
    const files = filesRes.body.files as Array<Record<string, unknown>>;
    const workspaceFiles = filesRes.body.workspaceFiles as Array<Record<string, unknown>>;
    assert.equal(files.length, 6);
    assert.equal(files.some((f) => String(f.path).includes('.env')), false, 'sensitive non-UTF-8 path must stay hidden');

    const fileFf = files.find((f) => f.path === 'b\\xff.txt');
    const fileFe = files.find((f) => f.path === 'b\\xfe.txt');
    const fileMod = files.find((f) => f.path === 'mod\\x80.txt');
    const fileRen = files.find((f) => f.path === 'dst\\xff.ts');
    const fileDel = files.find((f) => f.path === 'del\\xfe.txt');
    const fileBin = files.find((f) => f.path === 'bin\\xff.dat');
    assert.ok(fileFf && fileFe && fileMod && fileRen && fileDel && fileBin);
    assert.notEqual(fileFf.id, fileFe.id, 'b\\xff.txt and b\\xfe.txt must have distinct opaque file IDs');
    assert.equal(fileFf.added, 3);
    assert.equal(fileFe.added, 1);
    assert.equal(fileMod.added, 2);
    assert.equal(fileMod.deleted, 1);
    assert.equal(fileRen.status, 'renamed');
    assert.equal(fileRen.oldPath, 'src\\xfe.ts');
    assert.equal(fileDel.status, 'deleted');
    assert.equal(fileDel.deleted, 2);
    assert.equal(fileBin.binary, true);

    // Fetch single-file patches for every committed non-UTF-8 file
    const patchFf = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${fileFf.id}`, ownerHeaders);
    assert.equal(patchFf.status, 200);
    assert.equal(patchFf.body.reason, null);
    assert.equal(patchFf.body.truncated, false);
    assert.match(String(patchFf.body.patch), /\+alpha-ff-1/);
    assert.match(String(patchFf.body.patch), /\+alpha-ff-2/);
    assert.equal(String(patchFf.body.patch).includes('/tmp/secret-leak'), false, 'host paths in non-UTF-8 file must still be redacted');
    assert.match(String(patchFf.body.patch), /\[REDACTED_PATH\]/);

    const patchFe = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${fileFe.id}`, ownerHeaders);
    assert.equal(patchFe.status, 200);
    assert.equal(patchFe.body.reason, null);
    assert.match(String(patchFe.body.patch), /\+beta-fe-only/);

    const patchMod = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${fileMod.id}`, ownerHeaders);
    assert.equal(patchMod.status, 200);
    assert.equal(patchMod.body.reason, null);
    assert.match(String(patchMod.body.patch), /-before-line-2/);
    assert.match(String(patchMod.body.patch), /\+after-line-2/);
    assert.match(String(patchMod.body.patch), /\+added-line-3/);

    const patchRen = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${fileRen.id}`, ownerHeaders);
    assert.equal(patchRen.status, 200);
    assert.equal(patchRen.body.reason, null);
    assert.match(String(patchRen.body.patch), /rename from src\\xfe\.ts/);
    assert.match(String(patchRen.body.patch), /rename to dst\\xff\.ts/);
    assert.match(String(patchRen.body.patch), /-export const n = 1;/);
    assert.match(String(patchRen.body.patch), /\+export const n = 2;/);

    const patchDel = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${fileDel.id}`, ownerHeaders);
    assert.equal(patchDel.status, 200);
    assert.equal(patchDel.body.reason, null);
    assert.match(String(patchDel.body.patch), /-goodbye-1/);
    assert.match(String(patchDel.body.patch), /-goodbye-2/);

    const patchBin = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${fileBin.id}`, ownerHeaders);
    assert.equal(patchBin.status, 200);
    assert.equal(patchBin.body.patch, '');
    assert.equal(patchBin.body.reason, 'binary');

    // Workspace non-UTF-8 files: staged renders real patch, untracked reports explicit reason (never silent empty null)
    const stagedNonUtf8 = workspaceFiles.find((f) => f.path === 'staged\\xff.txt' && f.stage === 'staged');
    const untrackedNonUtf8 = workspaceFiles.find((f) => f.path === 'untracked\\xff.txt' && f.stage === 'untracked');
    assert.ok(stagedNonUtf8 && untrackedNonUtf8);

    const patchStaged = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${stagedNonUtf8.id}`, ownerHeaders);
    assert.equal(patchStaged.status, 200);
    assert.equal(patchStaged.body.reason, null);
    assert.match(String(patchStaged.body.patch), /\+staged-nonutf8-line/);

    const patchUntracked = await fetchJson(`${baseUrl}/api/issues/I5321/diff?review=${rev.id}&file=${untrackedNonUtf8.id}`, ownerHeaders);
    assert.equal(patchUntracked.status, 200);
    assert.equal(patchUntracked.body.patch, '');
    assert.equal(patchUntracked.body.reason, 'unsafe');
  });

  it('exposes.gitmodules source URLs (with secret redaction) and submodule gitlink commit pointer changes', async () => {
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I5347',
        num: 5347,
        title: 'Submodule and .gitmodules visibility',
        body: 'Verify .gitmodules and gitlink commit pointer diffs',
        status: 'doing',
        assigneeId: 'agent1',
        createdBy: 'user',
      },
    });

    // Build a real submodule source repository with two commits.
    const subRepoDir = path.join(tmpDir, 'submodule-origin');
    fs.mkdirSync(subRepoDir, { recursive: true });
    git(subRepoDir, ['init', '-b', 'main']);
    git(subRepoDir, ['config', 'user.name', 'Sub Author']);
    git(subRepoDir, ['config', 'user.email', 'sub@example.com']);
    fs.writeFileSync(path.join(subRepoDir, 'lib.ts'), 'export const version = 1;\n', 'utf8');
    git(subRepoDir, ['add', '.']);
    git(subRepoDir, ['commit', '-m', 'sub v1']);
    const subCommit1 = git(subRepoDir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(subRepoDir, 'lib.ts'), 'export const version = 2;\n', 'utf8');
    git(subRepoDir, ['add', '.']);
    git(subRepoDir, ['commit', '-m', 'sub v2']);
    const subCommit2 = git(subRepoDir, ['rev-parse', 'HEAD']);

    // Scenario A: Adding a new submodule + .gitmodules in a worker branch.
    const wtAdd = path.join(repoDir, '.worktrees', 'w-sub-add');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-sub-add', wtAdd, 'main']);
    git(wtAdd, ['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepoDir, 'vendor/sub']);
    git(path.join(wtAdd, 'vendor', 'sub'), ['checkout', subCommit1]);
    git(wtAdd, ['add', 'vendor/sub']);
    // Set a reviewable remote URL plus a second entry carrying embedded credentials to verify redaction.
    fs.writeFileSync(
      path.join(wtAdd, '.gitmodules'),
      [
        '[submodule "vendor/sub"]',
        '\tpath = vendor/sub',
        '\turl = https://github.com/example-org/sub-lib.git',
        '[submodule "vendor/private"]',
        '\tpath = vendor/private',
        '\turl = https://alice:supersecretpass99@github.com/example-org/private.git',
        '',
      ].join('\n'),
      'utf8',
    );
    git(wtAdd, ['add', '.gitmodules']);
    git(wtAdd, ['commit', '-m', 'add submodule vendor/sub']);

    insertWorkerActor({
      id: 'w-sub-add',
      issueId: 'I5347',
      workspace: { kind: 'worktree', id: 'wt-sub-add', root: wtAdd, repo: repoDir, branch: 'leaf/w-sub-add', writeScope: ['.'] },
    });

    const listRes = await fetchJson(`${baseUrl}/api/issues/I5347/diff`, ownerHeaders);
    assert.equal(listRes.status, 200);
    const reviews = listRes.body.reviews as Array<Record<string, unknown>>;
    assert.equal(reviews.length, 1);
    const revAdd = reviews[0]!;
    assert.equal((revAdd.totals as Record<string, number>).files, 2, 'must include both .gitmodules and vendor/sub');

    const filesRes = await fetchJson(`${baseUrl}/api/issues/I5347/diff?review=${revAdd.id}`, ownerHeaders);
    assert.equal(filesRes.status, 200);
    const files = filesRes.body.files as Array<Record<string, unknown>>;
    const gitmodulesFile = files.find((f) => f.path === '.gitmodules');
    const submoduleFile = files.find((f) => f.path === 'vendor/sub');
    assert.ok(gitmodulesFile, '.gitmodules must be visible in diff file list');
    assert.ok(submoduleFile, 'vendor/sub gitlink must be visible in diff file list');
    assert.equal(gitmodulesFile.status, 'added');
    assert.equal(submoduleFile.status, 'added');

    const gmPatchRes = await fetchJson(`${baseUrl}/api/issues/I5347/diff?review=${revAdd.id}&file=${gitmodulesFile.id}`, ownerHeaders);
    assert.equal(gmPatchRes.status, 200);
    assert.equal(gmPatchRes.body.reason, null);
    assert.equal(gmPatchRes.body.truncated, false);
    const gmPatch = String(gmPatchRes.body.patch);
    assert.match(gmPatch, /\+\[submodule "vendor\/sub"\]/);
    assert.match(gmPatch, /\+\tpath = vendor\/sub/);
    assert.match(gmPatch, /\+\turl = https:\/\/github\.com\/example-org\/sub-lib\.git/);
    assert.equal(gmPatch.includes('supersecretpass99'), false, 'embedded credentials in .gitmodules URL must be redacted');
    assert.match(gmPatch, /https:\/\/\[REDACTED\]@github\.com\/example-org\/private\.git/);

    const subAddPatchRes = await fetchJson(`${baseUrl}/api/issues/I5347/diff?review=${revAdd.id}&file=${submoduleFile.id}`, ownerHeaders);
    assert.equal(subAddPatchRes.status, 200);
    assert.equal(subAddPatchRes.body.reason, 'submodule');
    assert.equal(subAddPatchRes.body.truncated, false);
    const subAddPatch = String(subAddPatchRes.body.patch);
    assert.match(subAddPatch, /new file mode 160000/);
    assert.match(subAddPatch, new RegExp(`\\+Subproject commit ${subCommit1}`));

    // Scenario B: Updating an existing submodule pointer on main -> worker branch shows old -> new commit SHAs.
    git(repoDir, ['merge', '--no-ff', 'leaf/w-sub-add', '-m', 'merge submodule baseline']);
    const wtUpdate = path.join(repoDir, '.worktrees', 'w-sub-update');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-sub-update', wtUpdate, 'main']);
    git(wtUpdate, ['update-index', '--cacheinfo', `160000,${subCommit2},vendor/sub`]);
    git(wtUpdate, ['commit', '-m', 'bump submodule pointer to v2']);

    insertWorkerActor({
      id: 'w-sub-update',
      issueId: 'I5347',
      workspace: { kind: 'worktree', id: 'wt-sub-update', root: wtUpdate, repo: repoDir, branch: 'leaf/w-sub-update', writeScope: ['.'] },
    });

    const listAfterUpdate = await fetchJson(`${baseUrl}/api/issues/I5347/diff`, ownerHeaders);
    assert.equal(listAfterUpdate.status, 200);
    const revUpdate = (listAfterUpdate.body.reviews as Array<Record<string, unknown>>).find(
      (r) => r.actorId === 'w-sub-update',
    )!;
    assert.ok(revUpdate);
    const updateFilesRes = await fetchJson(`${baseUrl}/api/issues/I5347/diff?review=${revUpdate.id}`, ownerHeaders);
    assert.equal(updateFilesRes.status, 200);
    const subModFile = (updateFilesRes.body.files as Array<Record<string, unknown>>).find(
      (f) => f.path === 'vendor/sub',
    )!;
    assert.ok(subModFile);
    assert.equal(subModFile.status, 'modified');

    const subModPatchRes = await fetchJson(`${baseUrl}/api/issues/I5347/diff?review=${revUpdate.id}&file=${subModFile.id}`, ownerHeaders);
    assert.equal(subModPatchRes.status, 200);
    assert.equal(subModPatchRes.body.reason, 'submodule');
    const subModPatch = String(subModPatchRes.body.patch);
    assert.match(subModPatch, new RegExp(`-Subproject commit ${subCommit1}`));
    assert.match(subModPatch, new RegExp(`\\+Subproject commit ${subCommit2}`));
  });
});

describe('R70 #5: worktree discard & uninstall serialize on withGitWorktreeLock', () => {
  let tmpDir: string;
  let repoDir: string;
  let db: KernelDb;
  let kernel: KernelServer;
  let client: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;
  const ownerPassphrase = 'owner-secret-passphrase-r70';
  const ownerHeaders = { Authorization: `Bearer ${ownerPassphrase}` };

  function insertWorkerActor(params: {
    id: string;
    issueId: string;
    status?: string;
    workspace: Record<string, unknown>;
  }): void {
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, work_dir, workspace_json, budget_cents, spent_cents, updated_at)
         VALUES (?, 'worker', ?, 'agent1', NULL, ?, ?, 'gemini-4-neon', ?, ?, -1, 0, ?)`,
      )
      .run(
        params.id,
        params.id,
        params.issueId,
        params.status ?? 'idle',
        String(params.workspace.root),
        JSON.stringify(params.workspace),
        now,
      );
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r70-wt-lock-'));
    repoDir = path.join(tmpDir, 'workspace', 'controlled-repo');

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    db = openKernelDb(dbPath);
    resetKernelDb(db, path.join(tmpDir, 'workspace'));

    kernel = new KernelServer(db, {
      socketPath,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    client = new KernelClient(socketPath);
    await client.connect();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: ownerPassphrase,
      workFileRoots: [path.join(tmpDir, 'workspace')],
    });
    baseUrl = gw.address().url;
  });

  beforeEach(() => {
    fs.rmSync(path.join(tmpDir, 'workspace'), { recursive: true, force: true });
    fs.rmSync(path.join(tmpDir, 'issue-merges'), { recursive: true, force: true });
    initGitRepo(repoDir);
    resetKernelDb(db, path.join(tmpDir, 'workspace'));
  });

  after(async () => {
    await gw.close();
    await client.close();
    await kernel.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('waits for execd withGitWorktreeLock before discarding a worktree in issue-diff route', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4450', num: 4450, title: 'R70 lock wait', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'w-wait');
    const branch = 'leaf/w-wait';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    insertWorkerActor({
      id: 'w-wait',
      issueId: 'I4450',
      workspace: { kind: 'worktree', id: 'w-wait', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });

    const url = `${baseUrl}/api/issues/I4450/diff`;
    const list = await fetchJson(url, ownerHeaders);
    assert.equal(list.status, 200);
    const reviewId = (list.body.reviews as Array<{ id: string }>)[0]!.id;

    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    const holder = withGitWorktreeLock(repoDir, 'test.hold-for-discard', async () => {
      lockAcquired();
      await lockReleased;
    });
    await lockHeld;

    let discardSettled = false;
    const discardPromise = fetch(`${url}?review=${reviewId}`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discard', confirm: branch }),
    }).then(async (res) => {
      discardSettled = true;
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    });

    // While execd holds leaf-worktree.lock, gateway discard must wait instead of bypassing the lock.
    await sleep(80);
    assert.equal(discardSettled, false, 'discard must wait while leaf-worktree.lock is held');
    assert.equal(fs.existsSync(wt), true, 'worktree must not be removed before lock release');

    releaseLock();
    await holder;

    const result = await discardPromise;
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true });
    assert.equal(fs.existsSync(wt), false);
  });

  it('serializes concurrent discards and concurrent worktree add without 409 REMOVE_FAILED', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4451', num: 4451, title: 'R70 concurrent discard', status: 'doing', createdBy: 'user' },
    });

    const count = 6;
    const targets: Array<{ id: string; wt: string; branch: string }> = [];
    for (let i = 0; i < count; i += 1) {
      const id = `w-par-${i}`;
      const wt = path.join(repoDir, '.worktrees', id);
      const branch = `leaf/${id}`;
      git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
      insertWorkerActor({
        id,
        issueId: 'I4451',
        workspace: { kind: 'worktree', id, root: wt, repo: repoDir, branch, writeScope: ['.'] },
      });
      targets.push({ id, wt, branch });
    }

    const url = `${baseUrl}/api/issues/I4451/diff`;
    const list = await fetchJson(url, ownerHeaders);
    assert.equal(list.status, 200);
    const reviews = list.body.reviews as Array<{ id: string; branch: string }>;
    assert.equal(reviews.length, count);

    const extraWt = path.join(repoDir, '.worktrees', 'w-concurrent-add');
    const concurrentAdd = withGitWorktreeLock(repoDir, 'test.concurrent-add', async () => {
      git(repoDir, ['worktree', 'add', '-b', 'leaf/w-concurrent-add', extraWt, 'main']);
    });

    const discardResults = await Promise.all(
      reviews.map((rev) =>
        fetch(`${url}?review=${rev.id}`, {
          method: 'POST',
          headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'discard', confirm: rev.branch }),
        }).then(async (res) => ({
          status: res.status,
          body: (await res.json()) as Record<string, unknown>,
        })),
      ),
    );
    await concurrentAdd;

    for (const res of discardResults) {
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(res.body, { ok: true });
    }
    for (const t of targets) {
      assert.equal(fs.existsSync(t.wt), false);
    }
    assert.equal(fs.existsSync(extraWt), true);
  });

  it('refuses manually locked worktrees promptly with 409 REMOVE_FAILED', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I4452', num: 4452, title: 'R70 manual lock', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'w-locked');
    const branch = 'leaf/w-locked';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
    git(repoDir, ['worktree', 'lock', '--reason', 'manual-hold', wt]);
    insertWorkerActor({
      id: 'w-locked',
      issueId: 'I4452',
      workspace: { kind: 'worktree', id: 'w-locked', root: wt, repo: repoDir, branch, writeScope: ['.'] },
    });

    const url = `${baseUrl}/api/issues/I4452/diff`;
    const list = await fetchJson(url, ownerHeaders);
    const reviewId = (list.body.reviews as Array<{ id: string }>)[0]!.id;

    const res = await fetch(`${url}?review=${reviewId}`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discard', confirm: branch }),
    });
    const body = (await res.json()) as { code?: string };
    assert.equal(res.status, 409);
    assert.equal(body.code, 'REMOVE_FAILED');
    assert.equal(fs.existsSync(wt), true);

    git(repoDir, ['worktree', 'unlock', wt]);
  });

  it('serializes local-lifecycle uninstall worktree remove & prune via withGitWorktreeLock', async () => {
    const dataDir = path.join(tmpDir, 'leaf-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const containerDir = path.join(path.dirname(repoDir), '.leaf-worktrees');
    fs.mkdirSync(containerDir, { recursive: true });
    const wt = path.join(containerDir, 'leaf-uninstall-lock-test');
    const branch = 'leaf/uninstall-lock-test';
    git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);

    let releaseLock!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    const holder = withGitWorktreeLock(repoDir, 'test.hold-for-uninstall', async () => {
      lockAcquired();
      await lockReleased;
    });
    await lockHeld;

    let uninstallDone = false;
    const uninstallPromise = runLeafUninstall({
      dataDir,
      extraRepos: [repoDir],
      dryRun: false,
      force: false,
      keepData: true,
      // Strip ambient LEAF_* env (especially LEAF_WORKTREE_BASE_DIR / LEAF_DATA_DIR)
      // so the test never scans or removes real host worktrees outside tmpDir.
      env: {
        PATH: process.env.PATH,
        HOME: tmpDir,
        TMPDIR: tmpDir,
        USER: process.env.USER,
      },
    }).then((report) => {
      uninstallDone = true;
      return report;
    });

    await sleep(80);
    assert.equal(uninstallDone, false, 'uninstall must wait while leaf-worktree.lock is held');
    assert.equal(fs.existsSync(wt), true, 'worktree must not be removed before lock release');

    releaseLock();
    await holder;

    const report = await uninstallPromise;
    assert.equal(report.ok, true, `expected uninstall ok, got errors: ${JSON.stringify(report.errors)}`);
    assert.equal(fs.existsSync(wt), false);
    assert.equal(report.removed.worktrees.length, 1);
  });

  it('merges non-overlapping sibling branches sequentially without fake STALE_SNAPSHOT while rejecting true conflicts and source edits', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I101', num: 101, title: 'Sibling sequential merges', status: 'doing', createdBy: 'user' },
    });
    const wtBase = path.join(path.dirname(repoDir), '.leaf-worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    const makeSibling = (name: string, file: string, content: string) => {
      const wt = path.join(wtBase, `wt-${name}`);
      const branch = `leaf/${name}`;
      git(repoDir, ['worktree', 'add', '-b', branch, wt, 'main']);
      insertWorkerActor({
        id: name,
        issueId: 'I101',
        workspace: { kind: 'worktree', id: name, root: wt, repo: repoDir, branch, writeScope: ['.'] },
      });
      fs.writeFileSync(path.join(wt, file), content, 'utf8');
      git(wt, ['add', file]);
      git(wt, ['commit', '-m', `edit ${file}`]);
      return wt;
    };

    makeSibling('sib-a', 'alpha.ts', 'export const a = 1;\n');
    makeSibling('sib-b', 'beta.ts', 'export const b = 2;\n');
    makeSibling('sib-c', 'alpha.ts', 'export const a = 999;\n');
    const wtD = makeSibling('sib-d', 'delta.ts', 'export const d = 4;\n');

    const url = `${baseUrl}/api/issues/I101/diff`;
    const listRes = await fetchJson(url, ownerHeaders);
    assert.equal(listRes.status, 200);
    const reviews = listRes.body.reviews as Array<{ id: string; actorId: string }>;
    assert.equal(reviews.length, 4);
    const byActor = new Map(reviews.map((r) => [r.actorId, r.id]));

    const postMerge = (reviewId: string) =>
      fetch(`${url}?review=${reviewId}`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'merge' }),
      });

    // 1. Merge sib-a -> advances main
    const m1 = await postMerge(byActor.get('sib-a')!);
    assert.equal(m1.status, 200);

    // 2. Immediately merge sib-b using the original snapshot ID -> succeeds via 3-way merge-tree (NO fake STALE_SNAPSHOT!)
    const m2 = await postMerge(byActor.get('sib-b')!);
    assert.equal(m2.status, 200);
    assert.equal(fs.readFileSync(path.join(repoDir, 'alpha.ts'), 'utf8'), 'export const a = 1;\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'beta.ts'), 'utf8'), 'export const b = 2;\n');

    // 3. Merge sib-c (conflicting edit to alpha.ts) -> true conflict returns 409 MERGE_FAILED
    const m3 = await postMerge(byActor.get('sib-c')!);
    assert.equal(m3.status, 409);
    assert.equal((await m3.json()).code, 'MERGE_FAILED');

    // 4. Advance sib-d source branch -> stale source still returns 409 STALE_SNAPSHOT
    fs.writeFileSync(path.join(wtD, 'delta-extra.ts'), 'export const extra = 5;\n', 'utf8');
    git(wtD, ['add', 'delta-extra.ts']);
    git(wtD, ['commit', '-m', 'advance sib-d']);
    const m4 = await postMerge(byActor.get('sib-d')!);
    assert.equal(m4.status, 409);
    assert.equal((await m4.json()).code, 'STALE_SNAPSHOT');
  });

  it('merges cleanly in Git LFS repos without executing filter/diff/merge drivers while failing closed on attribute-bound merge drivers', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I102', num: 102, title: 'Git LFS driver neutralization', status: 'doing', createdBy: 'user' },
    });
    fs.writeFileSync(path.join(repoDir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n*.locked merge=hostile\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'shared.locked'), 'line1\nline2\nline3\n', 'utf8');
    git(repoDir, ['add', '.gitattributes', 'shared.locked']);
    git(repoDir, ['commit', '-m', 'add gitattributes']);

    const wtBase = path.join(path.dirname(repoDir), '.leaf-worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    const wtClean = path.join(wtBase, 'wt-lfs-clean');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/lfs-clean', wtClean, 'main']);
    insertWorkerActor({
      id: 'lfs-clean',
      issueId: 'I102',
      workspace: { kind: 'worktree', id: 'lfs-clean', root: wtClean, repo: repoDir, branch: 'leaf/lfs-clean', writeScope: ['.'] },
    });
    fs.writeFileSync(path.join(wtClean, 'service.ts'), 'export const lfsSafe = true;\n', 'utf8');
    git(wtClean, ['add', 'service.ts']);
    git(wtClean, ['commit', '-m', 'normal source change']);

    const wtBound = path.join(wtBase, 'wt-lfs-bound');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/lfs-bound', wtBound, 'main']);
    insertWorkerActor({
      id: 'lfs-bound',
      issueId: 'I102',
      workspace: { kind: 'worktree', id: 'lfs-bound', root: wtBound, repo: repoDir, branch: 'leaf/lfs-bound', writeScope: ['.'] },
    });
    fs.writeFileSync(path.join(wtBound, 'shared.locked'), 'line1-worker\nline2\nline3\n', 'utf8');
    git(wtBound, ['commit', '-am', 'edit attribute-bound file']);

    // Diverge main on an unrelated file and on shared.locked (non-overlapping line)
    fs.writeFileSync(path.join(repoDir, 'main-only.ts'), 'export const m = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'shared.locked'), 'line1\nline2\nline3-main\n', 'utf8');
    git(repoDir, ['add', 'main-only.ts', 'shared.locked']);
    git(repoDir, ['commit', '-m', 'diverge main']);

    const lfsMarker = path.join(tmpDir, 'lfs-driver-executed');
    const hostileMarker = path.join(tmpDir, 'hostile-driver-executed');
    git(repoDir, ['config', 'filter.lfs.clean', `/bin/sh -c "touch '${lfsMarker}'"`]);
    git(repoDir, ['config', 'filter.lfs.smudge', `/bin/sh -c "touch '${lfsMarker}'"`]);
    git(repoDir, ['config', 'filter.lfs.process', `/bin/sh -c "touch '${lfsMarker}'"`]);
    git(repoDir, ['config', 'filter.lfs.required', 'true']);
    git(repoDir, ['config', 'diff.lfs.textconv', `/bin/sh -c "touch '${lfsMarker}'"`]);
    git(repoDir, ['config', 'merge.lfs.driver', `/bin/sh -c "touch '${lfsMarker}'"`]);
    git(repoDir, ['config', 'merge.hostile.driver', `/bin/sh -c "touch '${hostileMarker}'"`]);

    const url = `${baseUrl}/api/issues/I102/diff`;
    const listRes = await fetchJson(url, ownerHeaders);
    assert.equal(listRes.status, 200);
    const reviews = listRes.body.reviews as Array<{ id: string; actorId: string }>;
    const cleanReviewId = reviews.find((r) => r.actorId === 'lfs-clean')!.id;
    const boundReviewId = reviews.find((r) => r.actorId === 'lfs-bound')!.id;

    // 1. Diverged merge of normal `.ts` file succeeds cleanly in LFS-configured repo without running any driver
    const mergeClean = await fetch(`${url}?review=${cleanReviewId}`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge' }),
    });
    assert.equal(mergeClean.status, 200);
    assert.equal(fs.readFileSync(path.join(repoDir, 'service.ts'), 'utf8'), 'export const lfsSafe = true;\n');
    assert.equal(fs.existsSync(lfsMarker), false, 'LFS drivers must never execute during merge');
    assert.equal(fs.existsSync(hostileMarker), false, 'Hostile merge driver must never execute');

    // 2. Diverged merge touching a file explicitly bound to `merge=hostile` fails closed without executing the driver
    const mergeBound = await fetch(`${url}?review=${boundReviewId}`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge' }),
    });
    assert.equal(mergeBound.status, 409);
    assert.equal((await mergeBound.json()).code, 'MERGE_FAILED');
    assert.equal(fs.existsSync(hostileMarker), false, 'Hostile merge driver must never execute even on bound files');
  });

  it('detaches splitBufferNull / parseGitDiffRawZ slices from 4 MiB parent ArrayBuffers and handles bounded concurrent git storms', async () => {
    // 1. Buffer detachment: ensure cached pathBytes never pin a 4 MiB git stdout ArrayBuffer
    const big = Buffer.alloc(4 * 1024 * 1024, 0x78);
    const record = Buffer.from(
      `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} R100\0src/old-name.ts\0src/new-name.ts\0`,
      'utf8',
    );
    record.copy(big, 0);
    const sliceWindow = big.subarray(0, record.length);
    const parts = splitBufferNull(sliceWindow);
    assert.equal(parts.length, 3);
    for (const part of parts) {
      assert.notEqual(part.buffer, big.buffer, 'splitBufferNull must not pin parent 4 MiB ArrayBuffer');
      assert.equal(part.buffer.byteLength, part.byteLength, 'detached slice must own an exact-sized unpooled ArrayBuffer');
    }
    const entries = parseGitDiffRawZ(sliceWindow);
    assert.equal(entries.length, 1);
    assert.notEqual(entries[0]!.pathBytes.buffer, big.buffer);
    assert.notEqual(entries[0]!.oldPathBytes!.buffer, big.buffer);
    assert.equal(entries[0]!.pathBytes.buffer.byteLength, entries[0]!.pathBytes.byteLength);
    assert.equal(detachBufferSlice(big.subarray(0, 16)).buffer.byteLength, 16);

    // 2. Bounded global git semaphore: 48 concurrent runHardenedGit calls complete cleanly without FD/spawn storm failures
    const results = await Promise.all(
      Array.from({ length: 48 }, () => runHardenedGit(repoDir, ['rev-parse', 'HEAD'])),
    );
    assert.equal(results.length, 48);
    for (const r of results) {
      assert.equal(r.ok, true);
      assert.match(r.stdout.toString('utf8').trim(), /^[0-9a-f]{40}$/);
    }
  });

  it('recognizes remote node persisted test steps with relative, remote-workspace, and redacted cwds to light up Verified Test badge', async () => {
    await client.request({
      op: 'issue.create',
      issue: { id: 'I42', num: 42, title: 'Remote diff test parity', status: 'doing', createdBy: 'user' },
    });
    const wt = path.join(repoDir, '.worktrees', 'w-remote-tests');
    git(repoDir, ['worktree', 'add', '-b', 'leaf/w-remote-tests', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'remote-feature.ts'), 'export const remoteOk = true;\n', 'utf8');
    git(wt, ['add', 'remote-feature.ts']);
    git(wt, ['commit', '-m', 'feat: remote change']);
    const headSha = git(wt, ['rev-parse', 'HEAD']);
    const headCommitMs = Number.parseInt(git(wt, ['show', '-s', '--format=%ct', headSha]), 10) * 1_000;

    await client.request({
      op: 'actor.upsert',
      actor: {
        id: 'w-remote-tests',
        kind: 'worker',
        name: 'Remote Test Worker',
        status: 'idle',
        parentId: 'agent1',
        issueId: 'I42',
        workDir: wt,
        workspace: { kind: 'worktree', id: 'wt-remote-tests', repo: repoDir, root: wt, branch: 'leaf/w-remote-tests', writeScope: ['.'] },
      },
    });

    const t0 = headCommitMs + 10_000;
    const remoteSteps = [
      {
        kind: 'tool',
        toolName: 'command_execution',
        callId: 'rem-c1',
        detail: 'cd /var/tmp/node-data/remote-workspaces/abc123/workspace && node --test packages/demo/a.test.ts',
        cwd: '.',
        output: '# tests 3\n# pass 3\n# fail 0\n',
        exitCode: 0,
        status: 'done',
        ts: t0,
        endTs: t0 + 150,
      },
      {
        kind: 'tool',
        toolName: 'run_shell_command',
        callId: 'rem-c2',
        detail: 'cargo test',
        cwd: '/Users/dev/node/remote-workspaces/abc123/workspace',
        output: 'test result: ok. 4 passed; 0 failed',
        exitCode: 0,
        status: 'done',
        ts: t0 + 200,
        endTs: t0 + 350,
      },
      {
        kind: 'tool',
        toolName: 'bash',
        callId: 'rem-c3',
        detail: 'npx vitest run packages/demo/b.test.ts',
        cwd: '[REDACTED_PATH]',
        output: 'Tests  2 passed (2)',
        exitCode: 0,
        status: 'done',
        ts: t0 + 400,
        endTs: t0 + 550,
      },
    ];
    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'w-remote-tests',
        idempotencyKey: 'remote-diff-tests-turn-1',
        messages: [
          {
            id: 'assistant:remote-diff-tests-1',
            role: 'assistant',
            kind: 'assistant',
            summary: 'Remote verification passed.',
            meta: {
              turnId: 'remote-diff-tests-1',
              issueId: 'I42',
              gitHead: headSha,
              steps: remoteSteps,
            },
          },
        ],
        viewEntries: [{ entryId: 'assistant:remote-diff-tests-1', entryKind: 'assistant' }],
      },
    });

    const diffRes = await fetchJson(`${baseUrl}/api/issues/I42/diff`, ownerHeaders);
    assert.equal(diffRes.status, 200);
    const reviews = diffRes.body.reviews as Array<{
      actorId: string;
      tests?: { state: string; checks: Array<{ label: string; exitCode: number | null }> };
    }>;
    const remoteReview = reviews.find((r) => r.actorId === 'w-remote-tests');
    assert.ok(remoteReview, 'expected remote worker review in /api/issues/I42/diff');
    assert.equal(remoteReview.tests?.state, 'passed', JSON.stringify(remoteReview.tests));
    assert.equal(remoteReview.tests?.checks.length, 3);
    assert.ok(remoteReview.tests?.checks.every((c) => c.exitCode === 0));
  });
});

describe('Monorepo subdirectory workspace visibility and strict repo-boundary isolation in issue-diff', () => {
  it('exposes diff, conflict check, merge, cleanup, and post-merge history for a monorepo subdir workspace while rejecting outer, nested, and sibling repos', async () => {
    clearIssueDiffGitCachesForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-mono-diff-'));
    const outerParentRepo = path.join(tmp, 'outer-parent');
    const monoRepo = path.join(outerParentRepo, 'mono');
    const webSubdir = path.join(monoRepo, 'apps', 'web');
    const sharedSubdir = path.join(monoRepo, 'packages', 'shared');
    const nestedOtherRepo = path.join(monoRepo, 'vendor', 'nested-repo');
    const siblingOtherRepo = path.join(tmp, 'other-repo');
    const worktreesDir = path.join(tmp, 'worktrees');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const ownerPass = 'mono-owner-passphrase';
    const headers = { Authorization: `Bearer ${ownerPass}` };

    fs.mkdirSync(worktreesDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    // Initialize an outer git repo enclosing `mono`, `mono` itself (with apps/web + packages/shared),
    // a nested separate git repo inside `mono/vendor/nested-repo`, and an external sibling repo `other-repo`.
    initGitRepo(outerParentRepo);
    initGitRepo(monoRepo);
    fs.mkdirSync(path.join(webSubdir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(sharedSubdir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(monoRepo, '.gitignore'), 'vendor/\n', 'utf8');
    fs.writeFileSync(path.join(webSubdir, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
    fs.writeFileSync(path.join(sharedSubdir, 'src', 'util.ts'), 'export const util = 1;\n', 'utf8');
    git(monoRepo, ['add', '.gitignore', 'apps/web/src/app.ts', 'packages/shared/src/util.ts']);
    git(monoRepo, ['commit', '-m', 'add monorepo packages']);

    initGitRepo(nestedOtherRepo);
    initGitRepo(siblingOtherRepo);

    const monoDb = openKernelDb(dbPath);
    resetKernelDb(monoDb, webSubdir);
    monoDb.raw
      .prepare("UPDATE actors SET workspace_json = ? WHERE id = 'agent1'")
      .run(JSON.stringify({ kind: 'dir', root: webSubdir }));

    const monoKernel = new KernelServer(monoDb, {
      socketPath,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await monoKernel.start();
    const monoClient = new KernelClient(socketPath);
    await monoClient.connect();

    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
    };
    const monoGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: ownerPass,
      workFileRoots: [webSubdir],
      env: testEnv,
    });

    try {
      await monoClient.request({
        op: 'issue.create',
        issue: { id: 'I701', num: 701, title: 'Monorepo subdir diff', status: 'doing', createdBy: 'user' },
      });

      // Provision a real worktree from the monorepo subdirectory `apps/web` with relative glob `src/**`
      const provisioned = await provisionActorWorktree({
        actorId: 'w-mono-web',
        sourceDir: webSubdir,
        rawWorktreeFlag: true,
        worktreeGlobFlag: 'src/**',
        worktreeBaseDir: worktreesDir,
        env: testEnv,
      });
      assert.ok(provisioned);
      assert.equal(fs.realpathSync(provisioned.baseRepo), fs.realpathSync(monoRepo));
      assert.equal(provisioned.workDir, path.join(provisioned.worktreePath, 'apps', 'web'));
      assert.deepEqual(provisioned.writeScope, ['apps/web/src/**']);

      fs.writeFileSync(path.join(provisioned.worktreePath, 'apps', 'web', 'src', 'app.ts'), 'export const app = 2;\n', 'utf8');
      git(provisioned.worktreePath, ['add', 'apps/web/src/app.ts']);
      git(provisioned.worktreePath, ['commit', '-m', 'feat: update web app']);

      const webWorkspace = {
        kind: 'worktree',
        id: provisioned.worktreeId ?? 'w-mono-web',
        root: provisioned.worktreePath,
        repo: provisioned.baseRepo,
        branch: provisioned.branch,
        writeScope: provisioned.writeScope,
        baseOid: provisioned.baseOid,
      };
      monoDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, issue_id, workspace_json, budget_cents, spent_cents, updated_at)
           VALUES ('w-mono-web', 'worker', 'w-mono-web', 'agent1', NULL, 'idle', 'delegate:agy', ?, 'I701', ?, -1, 0, ?)`,
        )
        .run(provisioned.workDir!, JSON.stringify(webWorkspace), Date.now());

      // Also create worktrees in unauthorized repos: sibling `/other-repo`, nested `/mono/vendor/nested-repo`,
      // and enclosing parent `/outer-parent` — all MUST stay rejected!
      const unauthorizedTargets = [
        { id: 'w-other-sibling', repo: siblingOtherRepo, branch: 'leaf/w-other-sibling/head' },
        { id: 'w-nested-repo', repo: nestedOtherRepo, branch: 'leaf/w-nested-repo/head' },
        { id: 'w-outer-parent', repo: outerParentRepo, branch: 'leaf/w-outer-parent/head' },
      ];
      for (const unauth of unauthorizedTargets) {
        const wtPath = path.join(worktreesDir, unauth.id);
        git(unauth.repo, ['worktree', 'add', '-b', unauth.branch, wtPath, 'main']);
        fs.appendFileSync(path.join(wtPath, 'README.md'), `change from ${unauth.id}\n`, 'utf8');
        git(wtPath, ['commit', '-am', `change ${unauth.id}`]);
        const ws = {
          kind: 'worktree',
          id: unauth.id,
          root: wtPath,
          repo: unauth.repo,
          branch: unauth.branch,
          writeScope: ['.'],
        };
        monoDb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, issue_id, workspace_json, budget_cents, spent_cents, updated_at)
             VALUES (?, 'worker', ?, 'agent1', NULL, 'idle', 'delegate:agy', ?, 'I701', ?, -1, 0, ?)`,
          )
          .run(unauth.id, unauth.id, wtPath, JSON.stringify(ws), Date.now());

        const directRejected = await verifyActorWorktree(
          { id: unauth.id, project_id: null, issue_id: 'I701', workspace_json: JSON.stringify(ws) },
          [fs.realpathSync(webSubdir)],
          testEnv,
        );
        assert.equal(directRejected, null, `verifyActorWorktree must reject unauthorized repo for ${unauth.id}`);
      }

      // Direct unit check on verifyActorWorktree with ONLY [webSubdir] as controlled root
      const webActorRow = {
        id: 'w-mono-web',
        project_id: null,
        issue_id: 'I701',
        workspace_json: JSON.stringify(webWorkspace),
      };
      const directVerified = await verifyActorWorktree(webActorRow, [fs.realpathSync(webSubdir)], testEnv);
      assert.ok(directVerified, 'verifyActorWorktree must authorize enclosing monorepo root for subdir workspace');
      assert.equal(directVerified.branch, provisioned.branch);
      assert.equal(directVerified.repoTopLevel, fs.realpathSync(monoRepo));

      // HTTP GET /api/issues/I701/diff returns ONLY the monorepo worktree review
      const diffUrl = `${monoGw.address().url}/api/issues/I701/diff`;
      const listRes = await fetchJson(diffUrl, headers);
      assert.equal(listRes.status, 200);
      const reviews = listRes.body.reviews as IssueDiffReviewSummary[];
      assert.equal(reviews.length, 1, JSON.stringify(reviews));
      assert.equal(reviews[0]!.actorId, 'w-mono-web');
      assert.equal(reviews[0]!.state, 'active');
      assert.equal(reviews[0]!.conflict.state, 'clean');
      assert.equal(reviews[0]!.commits, 1);

      // Review file list & patch preview work cleanly
      const detailRes = await fetchJson(`${diffUrl}?review=${reviews[0]!.id}`, headers);
      assert.equal(detailRes.status, 200);
      const files = detailRes.body.files as Array<{ id: string; path: string }>;
      assert.equal(files.length, 1);
      assert.equal(files[0]!.path, 'apps/web/src/app.ts');
      const patchRes = await fetchJson(`${diffUrl}?review=${reviews[0]!.id}&file=${files[0]!.id}`, headers);
      assert.equal(patchRes.status, 200);
      assert.match(String(patchRes.body.patch), /\+export const app = 2;/);

      // Merge + cleanup via POST /api/issues/I701/diff?review=<id>
      const mergeHttp = await fetch(`${diffUrl}?review=${reviews[0]!.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'merge', cleanup: true, confirm: provisioned.branch }),
      });
      assert.equal(mergeHttp.status, 200, await mergeHttp.clone().text());
      assert.deepEqual(await mergeHttp.json(), { ok: true, removed: true });
      assert.equal(fs.existsSync(provisioned.worktreePath), false);
      assert.equal(fs.readFileSync(path.join(webSubdir, 'src', 'app.ts'), 'utf8'), 'export const app = 2;\n');

      // Also verify findIssueMerges with explicit merge commit in monoRepo and unauthorized repos after actor cleanup
      const mergeBranch = 'leaf/w-mono-hist/head';
      git(monoRepo, ['switch', '-c', mergeBranch]);
      fs.writeFileSync(path.join(webSubdir, 'src', 'app.ts'), 'export const app = 3;\n', 'utf8');
      git(monoRepo, ['commit', '-am', 'feat: history commit']);
      git(monoRepo, ['switch', 'main']);
      git(monoRepo, ['merge', '--no-ff', '-m', `Merge branch '${mergeBranch}' into main\n\nIssue: I701`, mergeBranch]);
      git(monoRepo, ['branch', '-d', mergeBranch]);

      // Create an identical Issue: I701 merge in siblingOtherRepo — must NOT be surfaced!
      git(siblingOtherRepo, ['switch', '-c', mergeBranch]);
      fs.appendFileSync(path.join(siblingOtherRepo, 'README.md'), 'outside merge\n', 'utf8');
      git(siblingOtherRepo, ['commit', '-am', 'outside commit']);
      git(siblingOtherRepo, ['switch', 'main']);
      git(siblingOtherRepo, ['merge', '--no-ff', '-m', `Merge branch '${mergeBranch}' into main\n\nIssue: I701`, mergeBranch]);
      git(siblingOtherRepo, ['branch', '-d', mergeBranch]);

      const foundMerges = await findIssueMerges(
        'I701',
        [{ id: 'w-mono-hist', project_id: null, issue_id: 'I701', workspace_json: null }],
        [fs.realpathSync(webSubdir)],
        [fs.realpathSync(webSubdir), fs.realpathSync(siblingOtherRepo)],
      );
      assert.equal(foundMerges.merges.length, 1);
      assert.equal(foundMerges.merges[0]!.repoTopLevel, fs.realpathSync(monoRepo));
      assert.equal(foundMerges.merges[0]!.branch, mergeBranch);

      // Post-merge GET /api/issues/I701/diff surfaces the merged changes in monoRepo and never outside repos
      const afterMergeRes = await fetchJson(diffUrl, headers);
      assert.equal(afterMergeRes.status, 200);
      const afterReviews = afterMergeRes.body.reviews as IssueDiffReviewSummary[];
      assert.ok(afterReviews.length >= 2, JSON.stringify(afterReviews));
      assert.ok(afterReviews.every((r) => r.state === 'merged'));
      assert.ok(afterReviews.some((r) => r.branch === mergeBranch));
      assert.ok(afterReviews.some((r) => r.actorId === 'w-mono-web'));
    } finally {
      await monoGw.close();
      await monoClient.close();
      await monoKernel.close();
      monoDb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Linked worktree, bare-repo worktree, and initialized submodule cleanup safety in issue-diff', () => {
  it('targets user linked worktree (and bare-repo linked worktree) for diff, apply_local, and merge without touching main checkout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-linked-bare-diff-'));
    const mainRepo = path.join(tmp, 'main-repo');
    const featureWt = path.join(tmp, 'feature-wt');
    const bareRepo = path.join(tmp, 'bare.git');
    const bareMainWt = path.join(tmp, 'bare-worktrees', 'main');
    const managedBaseDir = path.join(tmp, 'managed-worktrees');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(mainRepo, { recursive: true });
    fs.mkdirSync(path.dirname(bareMainWt), { recursive: true });
    fs.mkdirSync(managedBaseDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const initLocalRepo = (dir: string) => {
      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.name', 'Test User']);
      git(dir, ['config', 'user.email', 'test@example.com']);
      git(dir, ['config', 'commit.gpgsign', 'false']);
    };

    initLocalRepo(mainRepo);
    fs.writeFileSync(path.join(mainRepo, 'README.md'), 'main baseline\n', 'utf8');
    git(mainRepo, ['add', '.']);
    git(mainRepo, ['commit', '-m', 'initial main']);
    const mainHead = git(mainRepo, ['rev-parse', 'HEAD']);

    // Create a user linked worktree ahead on feature-x.
    git(mainRepo, ['worktree', 'add', '-b', 'feature-x', featureWt]);
    fs.writeFileSync(path.join(featureWt, 'feature.txt'), 'feature-x commit\n', 'utf8');
    git(featureWt, ['add', 'feature.txt']);
    git(featureWt, ['commit', '-m', 'add feature.txt']);
    const featureHead = git(featureWt, ['rev-parse', 'HEAD']);

    // Create a bare repo + linked worktree layout.
    git(tmp, ['clone', '--bare', mainRepo, bareRepo]);
    git(bareRepo, ['worktree', 'add', bareMainWt, 'main']);
    git(bareMainWt, ['config', 'user.name', 'Test User']);
    git(bareMainWt, ['config', 'user.email', 'test@example.com']);
    git(bareMainWt, ['config', 'commit.gpgsign', 'false']);

    // Verify enclosing repo resolution directly for both linked worktree topologies.
    assert.equal(resolveEnclosingGitRepoTopLevelSync(featureWt), fs.realpathSync(featureWt));
    assert.equal(resolveEnclosingGitRepoTopLevelSync(bareMainWt), fs.realpathSync(bareMainWt));

    const testEnv: NodeJS.ProcessEnv = { ...process.env, LEAF_WORKTREE_BASE_DIR: managedBaseDir };
    const dbPath = path.join(dataDir, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const tracesDir = path.join(dataDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath });
    await kernel.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const gw = await startGateway({
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      workFileRoots: [featureWt, bareMainWt],
      env: testEnv,
      requireAuth: true,
      authPassphrase: 'linked-bare-owner-token',
    });

    try {
      const headers = { Authorization: 'Bearer linked-bare-owner-token' };
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I702', num: 702, title: 'Linked worktree diff', status: 'doing', createdBy: 'user' },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I703', num: 703, title: 'Bare worktree diff', status: 'doing', createdBy: 'user' },
      });

      // 1. Provision worker from user linked worktree (feature-x) without --base-ref.
      const featureWorker = await provisionActorWorktree({
        actorId: 'w-linked-feat',
        sourceDir: featureWt,
        rawWorktreeFlag: true,
        worktreeBaseDir: managedBaseDir,
        env: testEnv,
      });
      assert.ok(featureWorker);
      assert.equal(featureWorker.baseOid, featureHead);
      assert.equal(fs.readFileSync(path.join(featureWorker.worktreePath, 'feature.txt'), 'utf8'), 'feature-x commit\n');

      fs.writeFileSync(path.join(featureWorker.worktreePath, 'worker.txt'), 'worker on feature-x\n', 'utf8');
      git(featureWorker.worktreePath, ['add', 'worker.txt']);
      git(featureWorker.worktreePath, ['commit', '-m', 'worker feature edit']);

      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, issue_id, workspace_json, budget_cents, spent_cents, updated_at)
           VALUES (?, 'worker', ?, 'agent1', NULL, 'idle', 'delegate:agy', ?, 'I702', ?, -1, 0, ?)`,
        )
        .run(
          'w-linked-feat',
          'w-linked-feat',
          featureWorker.worktreePath,
          JSON.stringify({
            kind: 'worktree',
            id: featureWorker.worktreeId ?? 'w-linked-feat',
            root: featureWorker.worktreePath,
            repo: featureWorker.baseRepo,
            branch: featureWorker.branch,
            writeScope: featureWorker.writeScope,
            baseOid: featureWorker.baseOid,
          }),
          Date.now(),
        );

      const featureDiffUrl = `${gw.address().url}/api/issues/I702/diff`;
      const featList = await fetchJson(featureDiffUrl, headers);
      assert.equal(featList.status, 200);
      const featReviews = featList.body.reviews as IssueDiffReviewSummary[];
      assert.equal(featReviews.length, 1);
      assert.equal(featReviews[0]!.target, 'feature-x');
      assert.equal(featReviews[0]!.base, featureHead);
      assert.equal(featReviews[0]!.commits, 1);

      const featDetail = await fetchJson(`${featureDiffUrl}?review=${featReviews[0]!.id}`, headers);
      assert.equal(featDetail.status, 200);
      const featFiles = featDetail.body.files as Array<{ path: string }>;
      assert.deepEqual(featFiles.map((f) => f.path), ['worker.txt']);

      // apply_local modifies featureWt (NOT mainRepo).
      const applyHttp = await fetch(`${featureDiffUrl}?review=${featReviews[0]!.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'apply_local' }),
      });
      assert.equal(applyHttp.status, 200, await applyHttp.clone().text());
      assert.equal(fs.readFileSync(path.join(featureWt, 'worker.txt'), 'utf8'), 'worker on feature-x\n');
      assert.equal(fs.existsSync(path.join(mainRepo, 'worker.txt')), false);
      fs.unlinkSync(path.join(featureWt, 'worker.txt'));

      // merge + cleanup lands onto feature-x in featureWt while mainRepo stays untouched on main.
      const mergeFeatHttp = await fetch(`${featureDiffUrl}?review=${featReviews[0]!.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'merge', cleanup: true, confirm: featureWorker.branch }),
      });
      assert.equal(mergeFeatHttp.status, 200, await mergeFeatHttp.clone().text());
      assert.deepEqual(await mergeFeatHttp.json(), { ok: true, removed: true });
      assert.equal(fs.existsSync(featureWorker.worktreePath), false);
      assert.equal(fs.readFileSync(path.join(featureWt, 'worker.txt'), 'utf8'), 'worker on feature-x\n');
      assert.equal(git(mainRepo, ['rev-parse', 'HEAD']), mainHead);
      assert.equal(fs.existsSync(path.join(mainRepo, 'worker.txt')), false);

      // 2. Bare repo + linked worktree diff & merge + cleanup.
      const bareWorker = await provisionActorWorktree({
        actorId: 'w-bare-wt',
        sourceDir: bareMainWt,
        rawWorktreeFlag: true,
        worktreeBaseDir: managedBaseDir,
        env: testEnv,
      });
      assert.ok(bareWorker);
      fs.writeFileSync(path.join(bareWorker.worktreePath, 'bare-edit.txt'), 'landed in bare worktree\n', 'utf8');
      git(bareWorker.worktreePath, ['add', 'bare-edit.txt']);
      git(bareWorker.worktreePath, ['commit', '-m', 'bare worktree change']);

      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, issue_id, workspace_json, budget_cents, spent_cents, updated_at)
           VALUES (?, 'worker', ?, 'agent1', NULL, 'idle', 'delegate:agy', ?, 'I703', ?, -1, 0, ?)`,
        )
        .run(
          'w-bare-wt',
          'w-bare-wt',
          bareWorker.worktreePath,
          JSON.stringify({
            kind: 'worktree',
            id: bareWorker.worktreeId ?? 'w-bare-wt',
            root: bareWorker.worktreePath,
            repo: bareWorker.baseRepo,
            branch: bareWorker.branch,
            writeScope: bareWorker.writeScope,
            baseOid: bareWorker.baseOid,
          }),
          Date.now(),
        );

      const bareDiffUrl = `${gw.address().url}/api/issues/I703/diff`;
      const bareList = await fetchJson(bareDiffUrl, headers);
      assert.equal(bareList.status, 200);
      const bareReviews = bareList.body.reviews as IssueDiffReviewSummary[];
      assert.equal(bareReviews.length, 1);
      assert.equal(bareReviews[0]!.target, 'main');

      const bareMergeHttp = await fetch(`${bareDiffUrl}?review=${bareReviews[0]!.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'merge', cleanup: true, confirm: bareWorker.branch }),
      });
      assert.equal(bareMergeHttp.status, 200, await bareMergeHttp.clone().text());
      assert.deepEqual(await bareMergeHttp.json(), { ok: true, removed: true });
      assert.equal(fs.existsSync(bareWorker.worktreePath), false);
      assert.equal(fs.readFileSync(path.join(bareMainWt, 'bare-edit.txt'), 'utf8'), 'landed in bare worktree\n');
    } finally {
      await gw.close();
      await kClient.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cleans up initialized submodules on merge+cleanup and discard, and preserves actor binding when intact removal is refused', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-submod-discard-'));
    const subOrigin = path.join(tmp, 'sub-origin');
    const repo = path.join(tmp, 'repo');
    const managedBaseDir = path.join(tmp, 'managed-worktrees');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(subOrigin, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(managedBaseDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const initGit = (dir: string) => {
      git(dir, ['init', '-b', 'main']);
      git(dir, ['config', 'user.name', 'Test User']);
      git(dir, ['config', 'user.email', 'test@example.com']);
      git(dir, ['config', 'commit.gpgsign', 'false']);
    };

    initGit(subOrigin);
    fs.writeFileSync(path.join(subOrigin, 'sub.txt'), 'sub-v1\n', 'utf8');
    git(subOrigin, ['add', '.']);
    git(subOrigin, ['commit', '-m', 'init sub']);

    initGit(repo);
    fs.writeFileSync(path.join(repo, 'app.txt'), 'app-v1\n', 'utf8');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init repo']);
    git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'deps/sub', subOrigin, 'deps/sub']);
    git(repo, ['commit', '-m', 'add submodule']);

    const testEnv: NodeJS.ProcessEnv = { ...process.env, LEAF_WORKTREE_BASE_DIR: managedBaseDir };
    const dbPath = path.join(dataDir, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const tracesDir = path.join(dataDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sockPath });
    await kernel.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const gw = await startGateway({
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      workFileRoots: [repo],
      env: testEnv,
      requireAuth: true,
      authPassphrase: 'submod-owner-token',
    });

    const driver = createWorktreeDriver('git', managedBaseDir);
    const registerWorker = (actorId: string, issueId: string, wtDir: string, branch: string, baseOid: string) => {
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, issue_id, workspace_json, budget_cents, spent_cents, updated_at)
           VALUES (?, 'worker', ?, 'agent1', NULL, 'idle', 'delegate:agy', ?, ?, ?, -1, 0, ?)`,
        )
        .run(
          actorId,
          actorId,
          wtDir,
          issueId,
          JSON.stringify({
            kind: 'worktree',
            id: actorId,
            root: wtDir,
            repo,
            branch,
            writeScope: ['.'],
            baseOid,
          }),
          Date.now(),
        );
    };

    try {
      const headers = { Authorization: 'Bearer submod-owner-token' };
      for (const [id, num] of [['I704', 704], ['I705', 705], ['I706', 706], ['I707', 707]] as const) {
        await kClient.request({
          op: 'issue.create',
          issue: { id, num, title: `Submodule test ${num}`, status: 'doing', createdBy: 'user' },
        });
      }

      // 1. Merge + cleanup succeeds cleanly on a repo with a clean initialized submodule.
      const wtMerge = await driver.create({ sourceDir: repo, id: 'w-sub-merge', branch: 'leaf/w-sub-merge/head' });
      assert.equal(fs.readFileSync(path.join(wtMerge.worktreeDir, 'deps/sub/sub.txt'), 'utf8'), 'sub-v1\n');
      fs.writeFileSync(path.join(wtMerge.worktreeDir, 'app.txt'), 'app-v2\n', 'utf8');
      git(wtMerge.worktreeDir, ['commit', '-am', 'update app']);
      registerWorker('w-sub-merge', 'I704', wtMerge.worktreeDir, 'leaf/w-sub-merge/head', wtMerge.baseOid!);

      const url704 = `${gw.address().url}/api/issues/I704/diff`;
      const [revMerge] = (await fetchJson(url704, headers)).body.reviews as IssueDiffReviewSummary[];
      assert.ok(revMerge);
      const mergeRes = await fetch(`${url704}?review=${revMerge.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'merge', cleanup: true, confirm: 'leaf/w-sub-merge/head' }),
      });
      assert.equal(mergeRes.status, 200, await mergeRes.clone().text());
      assert.deepEqual(await mergeRes.json(), { ok: true, removed: true });
      assert.equal(fs.existsSync(wtMerge.worktreeDir), false);
      assert.equal(fs.readFileSync(path.join(repo, 'app.txt'), 'utf8'), 'app-v2\n');

      // 2. Discard succeeds cleanly even when the submodule has NO refs/remotes/* (local/detached).
      git(path.join(repo, 'deps/sub'), ['remote', 'remove', 'origin']);
      const wtDiscard = await driver.create({ sourceDir: repo, id: 'w-sub-discard', branch: 'leaf/w-sub-discard/head' });
      fs.writeFileSync(path.join(wtDiscard.worktreeDir, 'app.txt'), 'app-discard\n', 'utf8');
      git(wtDiscard.worktreeDir, ['commit', '-am', 'discardable commit']);
      registerWorker('w-sub-discard', 'I705', wtDiscard.worktreeDir, 'leaf/w-sub-discard/head', wtDiscard.baseOid!);

      const url705 = `${gw.address().url}/api/issues/I705/diff`;
      const [revDiscard] = (await fetchJson(url705, headers)).body.reviews as IssueDiffReviewSummary[];
      assert.ok(revDiscard);
      const discardRes = await fetch(`${url705}?review=${revDiscard.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'discard', confirm: 'leaf/w-sub-discard/head' }),
      });
      assert.equal(discardRes.status, 200, await discardRes.clone().text());
      assert.equal(fs.existsSync(wtDiscard.worktreeDir), false);

      // 3. Unpushed local commit inside submodule refuses discard AND keeps actor bound (never orphans!).
      const wtUnpushed = await driver.create({ sourceDir: repo, id: 'w-sub-unpushed', branch: 'leaf/w-sub-unpushed/head' });
      const unpushedSub = path.join(wtUnpushed.worktreeDir, 'deps/sub');
      fs.writeFileSync(path.join(unpushedSub, 'sub.txt'), 'unpushed-local-work\n', 'utf8');
      git(unpushedSub, ['-c', 'user.name=Test User', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-am', 'local unpushed sub commit']);
      git(wtUnpushed.worktreeDir, ['add', 'deps/sub']);
      git(wtUnpushed.worktreeDir, ['commit', '-m', 'advance gitlink to local commit']);
      registerWorker('w-sub-unpushed', 'I706', wtUnpushed.worktreeDir, 'leaf/w-sub-unpushed/head', wtUnpushed.baseOid!);

      const url706 = `${gw.address().url}/api/issues/I706/diff`;
      const [revUnpushed] = (await fetchJson(url706, headers)).body.reviews as IssueDiffReviewSummary[];
      assert.ok(revUnpushed);
      const blockedRes = await fetch(`${url706}?review=${revUnpushed.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'discard', confirm: 'leaf/w-sub-unpushed/head' }),
      });
      assert.equal(blockedRes.status, 409);
      assert.equal((await blockedRes.json()).code, 'REMOVE_FAILED');
      assert.equal(fs.existsSync(wtUnpushed.worktreeDir), true);
      assert.equal(fs.readFileSync(path.join(unpushedSub, 'sub.txt'), 'utf8'), 'unpushed-local-work\n');

      // Actor must STILL retain its worktree binding so the worktree stays visible & retryable in UI.
      const actorUnpushed = await kClient.request<{ workDir: string; workspace: { kind: string; root: string } }>({
        op: 'actor.get',
        actorId: 'w-sub-unpushed',
      });
      assert.equal(actorUnpushed.workspace.kind, 'worktree');
      assert.equal(actorUnpushed.workspace.root, wtUnpushed.worktreeDir);
      const refreshed706 = (await fetchJson(url706, headers)).body.reviews as IssueDiffReviewSummary[];
      assert.equal(refreshed706.length, 1);
      assert.equal(refreshed706[0]!.worktreeRemoved, undefined);

      // 4. Intact removal failure (e.g. locked worktree) preserves actor binding and succeeds on retry after unlock.
      const wtLocked = await driver.create({ sourceDir: repo, id: 'w-sub-locked', branch: 'leaf/w-sub-locked/head' });
      fs.writeFileSync(path.join(wtLocked.worktreeDir, 'app.txt'), 'locked-wt-edit\n', 'utf8');
      git(wtLocked.worktreeDir, ['commit', '-am', 'locked wt commit']);
      registerWorker('w-sub-locked', 'I707', wtLocked.worktreeDir, 'leaf/w-sub-locked/head', wtLocked.baseOid!);

      const url707 = `${gw.address().url}/api/issues/I707/diff`;
      const [revLocked] = (await fetchJson(url707, headers)).body.reviews as IssueDiffReviewSummary[];
      assert.ok(revLocked);
      git(repo, ['worktree', 'lock', '--reason', 'manual hold', wtLocked.worktreeDir]);
      const lockedDiscardRes = await fetch(`${url707}?review=${revLocked.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'discard', confirm: 'leaf/w-sub-locked/head' }),
      });
      assert.equal(lockedDiscardRes.status, 409);
      assert.equal((await lockedDiscardRes.json()).code, 'REMOVE_FAILED');
      assert.equal(fs.existsSync(wtLocked.worktreeDir), true);

      const actorLocked = await kClient.request<{ workspace: { kind: string; root: string } }>({
        op: 'actor.get',
        actorId: 'w-sub-locked',
      });
      assert.equal(actorLocked.workspace.kind, 'worktree');
      assert.equal(actorLocked.workspace.root, wtLocked.worktreeDir);

      // Unlock and retry via UI endpoint -> succeeds cleanly!
      git(repo, ['worktree', 'unlock', wtLocked.worktreeDir]);
      const [revRetry] = (await fetchJson(url707, headers)).body.reviews as IssueDiffReviewSummary[];
      assert.ok(revRetry);
      const retryRes = await fetch(`${url707}?review=${revRetry.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'discard', confirm: 'leaf/w-sub-locked/head' }),
      });
      assert.equal(retryRes.status, 200, await retryRes.clone().text());
      assert.equal(fs.existsSync(wtLocked.worktreeDir), false);

      // 5. Direct removeWorktreeWithLockRetryDetailed check: intact refusal vs partial damage.
      const wtDirect = await driver.create({ sourceDir: repo, id: 'w-sub-direct', branch: 'leaf/w-sub-direct/head' });
      const headDirect = git(wtDirect.worktreeDir, ['rev-parse', 'HEAD']);
      const removalDirect = await inspectRemoval(wtDirect.worktreeDir, fs.realpathSync(path.join(repo, '.git')));
      assert.ok(removalDirect);
      const intactRefusal = await removeWorktreeWithLockRetryDetailed(
        repo,
        wtDirect.worktreeDir,
        headDirect,
        removalDirect,
        async (cwd, args, opts) => {
          if (args[0] === 'worktree' && args[1] === 'remove') {
            return { ok: false, stdout: Buffer.alloc(0), timedOut: false, truncatedBytes: false, truncatedLines: false, exitCode: 128 };
          }
          return runSafeGit(cwd, args, opts);
        },
      );
      assert.deepEqual(intactRefusal, { ok: false, intact: true });
      assert.equal(fs.existsSync(wtDirect.worktreeDir), true);

      // Real removal of the same clean initialized submodule worktree succeeds via safe --force escalation.
      const realSuccess = await removeWorktreeWithLockRetryDetailed(repo, wtDirect.worktreeDir, headDirect, removalDirect);
      assert.deepEqual(realSuccess, { ok: true });
      assert.equal(fs.existsSync(wtDirect.worktreeDir), false);
    } finally {
      await gw.close();
      await kClient.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

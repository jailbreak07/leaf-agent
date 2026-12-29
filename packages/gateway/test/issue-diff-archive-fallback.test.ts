import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createWorktreeDriver, pruneOrphanWorktrees } from '../../execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { startGateway } from '../src/index.ts';
import {
  clearIssueDiffGitCachesForTests,
  verifyActorWorktree,
} from '../src/routes/issue-diff-git.ts';

function git(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Agent',
      GIT_AUTHOR_EMAIL: 'noreply@leafagent.app',
      GIT_COMMITTER_NAME: 'Leaf Agent',
      GIT_COMMITTER_EMAIL: 'noreply@leafagent.app',
      GIT_TERMINAL_PROMPT: '0',
      ...(extraEnv ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.name', 'Leaf Agent']);
  git(repoDir, ['config', 'user.email', 'noreply@leafagent.app']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
}

describe('Issue Diff fallback to refs/leaf/archive/<actorId>-* when worktree and branch are gone', () => {
  it('resolves Diff via latest archive ref after worktree and branch deletion, prevents prefix collision, and invalidates cache', async () => {
    clearIssueDiffGitCachesForTests();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-archive-'));
    const workspaceRoot = path.join(tmp, 'workspace');
    const repoDir = path.join(workspaceRoot, 'repo');
    const wtBase = path.join(tmp, 'worktrees');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    initGitRepo(repoDir);

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(socketPath);
    let gw: Awaited<ReturnType<typeof startGateway>> | null = null;
    const ownerPassphrase = 'owner-archive-diff-secret';
    const ownerHeaders = { Authorization: `Bearer ${ownerPassphrase}` };

    try {
      await kernel.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'Root',
          status: 'idle',
          workDir: workspaceRoot,
        },
      });
      const createdIssue = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: {
          title: 'Archive fallback diff test',
          assigneeId: 'root',
          ownerExposed: true,
        },
      });
      const issueId = createdIssue.id;

      const driver = createWorktreeDriver('git', wtBase);
      const wt = await driver.create({
        sourceDir: repoDir,
        id: 'del-arch1',
        branch: 'leaf/del-arch1/head',
      });

      // Add a committed file and an uncommitted file, then let pruneOrphanWorktrees archive and delete it.
      fs.writeFileSync(path.join(wt.worktreeDir, 'committed.ts'), 'export const committed = 1;\n', 'utf8');
      git(wt.worktreeDir, ['add', 'committed.ts']);
      git(wt.worktreeDir, ['commit', '-m', 'worker feature commit']);
      fs.writeFileSync(path.join(wt.worktreeDir, 'wip.ts'), 'export const wip = true;\n', 'utf8');

      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(path.join(wt.worktreeDir, 'wip.ts'), oldTime, oldTime);
      fs.utimesSync(wt.worktreeDir, oldTime, oldTime);

      const gcReport = await pruneOrphanWorktrees({
        baseDir: wtBase,
        sourceDir: repoDir,
        kernelSockPath: null,
        activeWorktrees: [],
        activeActorIds: [],
        activeBranches: [],
        gracePeriodMs: 0,
      });
      assert.equal(gcReport.archived.length, 1);
      const firstArchiveRef = gcReport.archived[0]!.archiveRef;
      const firstArchiveSha = gcReport.archived[0]!.commitSha;
      assert.ok(firstArchiveRef.startsWith('refs/leaf/archive/del-arch1-'));
      assert.equal(fs.existsSync(wt.worktreeDir), false, 'worktree directory must be removed');
      assert.throws(() => git(repoDir, ['rev-parse', '--verify', 'refs/heads/leaf/del-arch1/head']));

      // Also create a sibling actor archive with a colliding prefix (`del-arch1-extra-...`) that is NEWER,
      // to verify `del-arch1` never accidentally picks up another actor's archive ref.
      const extraWt = await driver.create({
        sourceDir: repoDir,
        id: 'del-arch1-extra',
        branch: 'leaf/del-arch1-extra/head',
      });
      fs.writeFileSync(path.join(extraWt.worktreeDir, 'sibling-secret.ts'), 'export const sibling = 99;\n', 'utf8');
      git(extraWt.worktreeDir, ['add', 'sibling-secret.ts']);
      git(extraWt.worktreeDir, ['commit', '-m', 'sibling commit'], {
        GIT_AUTHOR_DATE: '2099-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2099-01-01T00:00:00Z',
      });
      const siblingSha = git(extraWt.worktreeDir, ['rev-parse', 'HEAD']);
      git(repoDir, ['update-ref', 'refs/leaf/archive/del-arch1-extra-20990101T000000000Z', siblingSha]);
      git(repoDir, ['update-ref', 'refs/leaf/archive/del-arch1-foo', siblingSha]);
      git(repoDir, ['worktree', 'remove', '--force', extraWt.worktreeDir]);
      git(repoDir, ['branch', '-D', 'leaf/del-arch1-extra/head']);

      // Register the killed actor with its original worktree workspace binding pointing to the now-deleted path.
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-arch1',
          kind: 'worker',
          name: 'Archived Worker',
          parentId: 'root',
          issueId,
          status: 'killed',
          workDir: wt.worktreeDir,
          workspace: {
            kind: 'worktree',
            id: 'del-arch1',
            root: wt.worktreeDir,
            repo: repoDir,
            branch: 'leaf/del-arch1/head',
            writeScope: ['.'],
          },
        },
      });

      const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        LEAF_WORKTREE_BASE_DIR: wtBase,
      };
      const actorRow = db.raw
        .prepare(`SELECT id, project_id, issue_id, workspace_json FROM actors WHERE id = 'del-arch1'`)
        .get() as { id: string; project_id: string | null; issue_id: string | null; workspace_json: string | null };

      // 1. Direct verifyActorWorktree resolves the archived commit (not sibling prefix collision).
      const verified1 = await verifyActorWorktree(actorRow, [fs.realpathSync(workspaceRoot)], testEnv);
      assert.ok(verified1, 'verifyActorWorktree must fall back to refs/leaf/archive/<actorId>-*');
      assert.equal(verified1.worktreeRemoved, true);
      assert.equal(verified1.worktreeReal, null);
      assert.equal(verified1.head, firstArchiveSha);

      // 2. Real Gateway GET /api/issues/:id/diff displays the archived files and patch cleanly.
      gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        requireAuth: true,
        authPassphrase: ownerPassphrase,
        workFileRoots: [workspaceRoot],
        env: testEnv,
      });
      const baseUrl = gw.address().url;

      const listRes = await fetch(`${baseUrl}/api/issues/${issueId}/diff`, { headers: ownerHeaders });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        reviews: Array<{ id: string; actorId: string; head: string; worktreeRemoved?: boolean; totals: { files: number } }>;
      };
      assert.equal(listBody.reviews.length, 1);
      assert.equal(listBody.reviews[0]!.actorId, 'del-arch1');
      assert.equal(listBody.reviews[0]!.head, firstArchiveSha);
      assert.equal(listBody.reviews[0]!.worktreeRemoved, true);
      assert.equal(listBody.reviews[0]!.totals.files, 2);

      const reviewId = listBody.reviews[0]!.id;
      const detailRes = await fetch(`${baseUrl}/api/issues/${issueId}/diff?review=${reviewId}`, {
        headers: ownerHeaders,
      });
      assert.equal(detailRes.status, 200);
      const detailBody = (await detailRes.json()) as { files: Array<{ id: string; path: string }> };
      const filePaths = detailBody.files.map((f) => f.path).sort();
      assert.deepEqual(filePaths, ['committed.ts', 'wip.ts']);

      const wipFile = detailBody.files.find((f) => f.path === 'wip.ts')!;
      const patchRes = await fetch(
        `${baseUrl}/api/issues/${issueId}/diff?review=${reviewId}&file=${wipFile.id}`,
        { headers: ownerHeaders },
      );
      assert.equal(patchRes.status, 200);
      const patchBody = (await patchRes.json()) as { patch?: string };
      assert.match(patchBody.patch ?? '', /export const wip = true;/);

      // 3. Adding a newer archive ref for `del-arch1` invalidates the cache and selects the latest archive ref.
      const newerWt = await driver.create({
        sourceDir: repoDir,
        id: 'del-arch1-tmp-newer',
        branch: 'leaf/del-arch1-tmp-newer/head',
      });
      fs.writeFileSync(path.join(newerWt.worktreeDir, 'v2.ts'), 'export const v2 = 2;\n', 'utf8');
      git(newerWt.worktreeDir, ['add', 'v2.ts']);
      git(newerWt.worktreeDir, ['commit', '-m', 'newer archive snapshot'], {
        GIT_AUTHOR_DATE: '2098-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2098-01-01T00:00:00Z',
      });
      const newerSha = git(newerWt.worktreeDir, ['rev-parse', 'HEAD']);
      git(repoDir, ['update-ref', 'refs/leaf/archive/del-arch1-20980101T000000000Z', newerSha]);
      git(repoDir, ['worktree', 'remove', '--force', newerWt.worktreeDir]);
      git(repoDir, ['branch', '-D', 'leaf/del-arch1-tmp-newer/head']);

      const verified2 = await verifyActorWorktree(actorRow, [fs.realpathSync(workspaceRoot)], testEnv);
      assert.ok(verified2);
      assert.equal(verified2.head, newerSha, 'newer archive ref must win and invalidate cache');

      // 4. Removing all `del-arch1` archive refs invalidates cache and returns null (never falling back to `del-arch1-extra`).
      git(repoDir, ['update-ref', '-d', firstArchiveRef]);
      git(repoDir, ['update-ref', '-d', 'refs/leaf/archive/del-arch1-20980101T000000000Z']);

      const verified3 = await verifyActorWorktree(actorRow, [fs.realpathSync(workspaceRoot)], testEnv);
      assert.equal(verified3, null, 'must return null when actor archive refs are gone (never collide with sibling prefix)');
    } finally {
      await gw?.close().catch(() => {});
      await client.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

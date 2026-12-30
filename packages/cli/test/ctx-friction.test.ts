import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startKernel } from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

describe('ctx friction ledger (add / list)', () => {
  it('records structured friction notes via note.create and filters them via ctx friction list', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-friction-'));
    const kernel = await startKernel(
      {
        stateDbPath: path.join(dir, 'state.db'),
        tracesDir: path.join(dir, 'traces'),
        socketPath: path.join(dir, 'kernel.sock'),
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      cleanCtxTestEnv(),
    );
    const env: NodeJS.ProcessEnv = cleanCtxTestEnv({
      LEAF_STATE_DB: kernel.config.stateDbPath,
      LEAF_TRACES_DIR: kernel.config.tracesDir,
      LEAF_KERNEL_SOCK: kernel.config.socketPath,
      LEAF_ACTOR_ID: 'worker-1',
    });

    try {
      const longDetail = `credential helper unreadable by example-core: ${'x'.repeat(620)}-TAIL-MARKER`;
      const add1 = await runCtxMain(
        [
          'note',
          'friction',
          'add',
          '--kind',
          'bad_cred',
          '--summary',
          'Forgejo push prompted\nfor username under example-core',
          '--cmd',
          'git push\norigin main',
          '--detail',
          longDetail,
          '--json',
        ],
        { env },
      );
      assert.equal(add1.exitCode, 0, add1.stderr);
      const added1 = JSON.parse(add1.stdout) as { id: string; kind: string; summary: string; position: number };
      assert.ok(added1.id);
      assert.equal(added1.kind, 'bad_cred');
      assert.equal(added1.position, -1, 'friction notes must NOT attach to active view_entries');
      const activeViewCount = Number(
        (kernel.db.raw.prepare(`SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = 'worker-1'`).get() as { c: number }).c,
      );
      assert.equal(activeViewCount, 0, 'ctx friction add must not pollute caller view_entries');

      const add2 = await runCtxMain(
        [
          'note',
          'friction',
          'add',
          '--kind',
          'cli_wall',
          '--summary',
          'vitest failed on .vite-temp ACL without --configLoader native',
          '--actor',
          'agent208',
        ],
        { env: { ...env, LEAF_ACTOR_ID: 'root' } },
      );
      assert.equal(add2.exitCode, 0, add2.stderr);
      assert.match(add2.stdout, /recorded friction .* \[cli_wall\]/);

      // List all entries as JSON
      const listAll = await runCtxMain(['note', 'friction', 'list', '--since', '1h', '--json'], { env });
      assert.equal(listAll.exitCode, 0, listAll.stderr);
      const parsedAll = JSON.parse(listAll.stdout) as {
        count: number;
        entries: Array<{ id: string; actorId: string; kind: string; summary: string; cmd?: string; detail?: string }>;
      };
      assert.equal(parsedAll.count, 2);
      const badCred = parsedAll.entries.find((e) => e.kind === 'bad_cred');
      assert.ok(badCred);
      assert.equal(badCred.actorId, 'worker-1');
      assert.equal(badCred.summary, 'Forgejo push prompted for username under example-core');
      assert.equal(badCred.cmd, 'git push origin main');
      assert.ok(badCred.detail?.includes('-TAIL-MARKER'), 'detail > 512 chars must not be truncated');

      // Invalid --since fails fast instead of returning all-time records
      const badSince = await runCtxMain(['note', 'friction', 'list', '--since', 'yesterday'], { env });
      assert.equal(badSince.exitCode, 1);
      assert.match(badSince.stderr, /Invalid --since/);

      // Support weeks ('2w')
      const listWeeks = await runCtxMain(['note', 'friction', 'list', '--since', '2w', '--json'], { env });
      assert.equal(listWeeks.exitCode, 0, listWeeks.stderr);
      assert.equal((JSON.parse(listWeeks.stdout) as { count: number }).count, 2);

      // Filter by kind and actor
      const listFiltered = await runCtxMain(
        ['note', 'friction', 'list', '--kind', 'cli_wall', '--actor', 'agent208', '--json'],
        { env },
      );
      assert.equal(listFiltered.exitCode, 0, listFiltered.stderr);
      const parsedFiltered = JSON.parse(listFiltered.stdout) as { count: number; entries: Array<{ kind: string }> };
      assert.equal(parsedFiltered.count, 1);
      assert.equal(parsedFiltered.entries[0]!.kind, 'cli_wall');

      // Invalid kind rejected
      const badKind = await runCtxMain(['note', 'friction', 'add', '--kind', 'bogus', '--summary', 'x'], { env });
      assert.equal(badKind.exitCode, 1);
      assert.match(badKind.stderr, /Invalid --kind/);
    } finally {
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ctx friction list --subtree aggregates root/project/worker descendants while preserving --actor exact match', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-friction-subtree-'));
    const kernel = await startKernel(
      {
        stateDbPath: path.join(dir, 'state.db'),
        tracesDir: path.join(dir, 'traces'),
        socketPath: path.join(dir, 'kernel.sock'),
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      },
      cleanCtxTestEnv(),
    );
    const env: NodeJS.ProcessEnv = cleanCtxTestEnv({
      LEAF_STATE_DB: kernel.config.stateDbPath,
      LEAF_TRACES_DIR: kernel.config.tracesDir,
      LEAF_KERNEL_SOCK: kernel.config.socketPath,
      LEAF_ACTOR_ID: 'root',
    });

    try {
      const now = Date.now();
      const upsertActor = kernel.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      upsertActor.run('root', 'root', 'Master', null, null, now);
      upsertActor.run('proj-a', 'worker', 'Alpha', 'root', 'proj-a', now);
      upsertActor.run('proj-b', 'worker', 'Beta', 'root', 'proj-b', now);
      upsertActor.run('worker-a1', 'worker', 'WA1', 'proj-a', 'proj-a', now);
      upsertActor.run('grandchild-a1', 'worker', 'GCA1', 'worker-a1', 'proj-a', now);
      // Worker attached via project_id = proj-a even without parent_id chain
      upsertActor.run('orphan-proj-a', 'worker', 'OrphanA', null, 'proj-a', now);
      upsertActor.run('worker-b1', 'worker', 'WB1', 'proj-b', 'proj-b', now);
      // Legacy project with parent_id IS NULL and its child worker
      upsertActor.run('proj-legacy', 'worker', 'Legacy', null, 'proj-legacy', now);
      upsertActor.run('worker-legacy', 'worker', 'WL', 'proj-legacy', 'proj-legacy', now);

      const samples: Array<[string, string, string]> = [
        ['root', 'cli_wall', 'root friction'],
        ['proj-a', 'sandbox', 'proj-a friction'],
        ['worker-a1', 'bad_cred', 'worker-a1 friction'],
        ['grandchild-a1', 'silent_fail', 'grandchild-a1 friction'],
        ['orphan-proj-a', 'missing_file', 'orphan-proj-a friction'],
        ['proj-b', 'other', 'proj-b friction'],
        ['worker-b1', 'cli_wall', 'worker-b1 friction'],
        ['proj-legacy', 'sandbox', 'legacy project friction'],
        ['worker-legacy', 'cli_wall', 'legacy worker friction'],
      ];
      for (const [actorId, kind, summary] of samples) {
        const res = await runCtxMain(
          ['note', 'friction', 'add', '--kind', kind, '--summary', summary, '--actor', actorId],
          { env },
        );
        assert.equal(res.exitCode, 0, res.stderr);
      }

      // Only descendants connected by parent_id are in the subtree.
      const rootSubtree = await runCtxMain(
        ['note', 'friction', 'list', '--since', '7d', '--subtree', 'root', '--json'],
        { env },
      );
      assert.equal(rootSubtree.exitCode, 0, rootSubtree.stderr);
      const rootActors = (
        JSON.parse(rootSubtree.stdout) as { entries: Array<{ actorId: string }> }
      ).entries
        .map((e) => e.actorId)
        .sort();
      assert.deepEqual(rootActors, [
        'grandchild-a1',
        'proj-a',
        'proj-b',
        'root',
        'worker-a1',
        'worker-b1',
      ]);

      // 2. --subtree proj-a includes proj-a + worker-a1 + grandchild-a1, excludes root & sibling proj-b subtree
      const projASubtree = await runCtxMain(
        ['note', 'friction', 'list', '--since', '7d', '--subtree', 'proj-a', '--json'],
        { env },
      );
      assert.equal(projASubtree.exitCode, 0, projASubtree.stderr);
      const projAActors = (
        JSON.parse(projASubtree.stdout) as { entries: Array<{ actorId: string }> }
      ).entries
        .map((e) => e.actorId)
        .sort();
      assert.deepEqual(projAActors, ['grandchild-a1', 'proj-a', 'worker-a1']);

      // 3. Plain-text output clearly includes each authoring actor_id
      const projAText = await runCtxMain(
        ['note', 'friction', 'list', '--since', '7d', '--subtree', 'proj-a'],
        { env },
      );
      assert.equal(projAText.exitCode, 0, projAText.stderr);
      for (const expectedActor of ['proj-a', 'worker-a1', 'grandchild-a1']) {
        assert.ok(
          projAText.stdout.includes(`\t${expectedActor}\t`),
          `expected authoring actor ${expectedActor} in output:\n${projAText.stdout}`,
        );
      }
      assert.ok(!projAText.stdout.includes('\tworker-b1\t'), 'must exclude sibling worker-b1');

      // 4. --subtree worker-a1 includes worker-a1 and grandchild-a1, excludes parent proj-a & siblings
      const workerSubtree = await runCtxMain(
        ['note', 'friction', 'list', '--since', '7d', '--subtree', 'worker-a1', '--json'],
        { env },
      );
      assert.equal(workerSubtree.exitCode, 0, workerSubtree.stderr);
      const workerActors = (
        JSON.parse(workerSubtree.stdout) as { entries: Array<{ actorId: string }> }
      ).entries
        .map((e) => e.actorId)
        .sort();
      assert.deepEqual(workerActors, ['grandchild-a1', 'worker-a1']);

      // 5. --actor proj-a exact-match behavior remains untouched (only proj-a, no descendants)
      const exactProjA = await runCtxMain(
        ['note', 'friction', 'list', '--since', '7d', '--actor', 'proj-a', '--json'],
        { env },
      );
      assert.equal(exactProjA.exitCode, 0, exactProjA.stderr);
      const exactActors = (
        JSON.parse(exactProjA.stdout) as { entries: Array<{ actorId: string }> }
      ).entries.map((e) => e.actorId);
      assert.deepEqual(exactActors, ['proj-a']);

      // 6. Combining --actor and --subtree fails fast
      const conflict = await runCtxMain(
        ['note', 'friction', 'list', '--actor', 'proj-a', '--subtree', 'proj-a'],
        { env },
      );
      assert.equal(conflict.exitCode, 1);
      assert.match(conflict.stderr, /Cannot combine --actor and --subtree/);

      // 6b. Bare --subtree without a string value fails fast instead of listing all actors
      for (const badArgs of [
        ['note', 'friction', 'list', '--subtree'],
        ['note', 'friction', 'list', '--subtree', '--json'],
        ['note', 'friction', 'list', '--subtree='],
      ]) {
        const bareSubtree = await runCtxMain(badArgs, { env });
        assert.equal(bareSubtree.exitCode, 1, `expected failure for ${badArgs.join(' ')}`);
        assert.match(bareSubtree.stderr, /Invalid --subtree/);
      }

      // 7. Help text mentions --subtree
      const help = await runCtxMain(['note', 'friction', '--help'], { env });
      assert.equal(help.exitCode, 0);
      assert.match(help.stdout, /--subtree ID/);
    } finally {
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

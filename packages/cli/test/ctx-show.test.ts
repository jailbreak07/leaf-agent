import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createWorkerCapabilityProxy } from '../../execd/src/index.ts';
import { EXPIRED_TOOL_PLACEHOLDER, openKernelDb } from '../../kernel/src/index.ts';
import { createStoreEmbedResolver, expandEmbeds } from '../../store/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { runCtx } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

describe('ctx show CLI domain contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-show-');
  afterEach(() => tmp.cleanup());

  async function startProxyShowFixture(prefix: string, actorId: string) {
    const rootDir = tmp.makeDir(prefix);
    const serverDir = path.join(rootDir, 'srv');
    const workDir = path.join(rootDir, 'work');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startCtxKernel({ dir: serverDir });
    const proxySock = path.join(rootDir, 'p.sock');
    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernel.sockPath,
      socketPath: proxySock,
      actorId,
      actorKind: 'root',
      parentId: null,
    });
    await proxy.start();

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: path.join(workDir, 'nonexistent', 'state.db'),
      LEAF_ACTOR_ID: actorId,
      LEAF_CTX_PROXY_SOCK: proxySock,
    });
    return {
      db: kernel.db,
      workDir,
      env,
      close: async () => {
        await proxy.close().catch(() => {});
        await kernel.close();
      },
    };
  }

  function seedActorsWithManyClosedChildren(
    db: ReturnType<typeof openKernelDb>,
    parentId: string,
    workDir: string,
    closedCount: number,
  ): void {
    const baseTs = 1_700_000_000_000;
    const insertActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'test-model', ?, 0, 0, ?)`,
    );
    insertActor.run(parentId, 'root', 'Coordinator', null, 'idle', workDir, baseTs + 999_999);
    insertActor.run('w-held-old', 'worker', 'Held Old', parentId, 'held', workDir, baseTs - 10_000);
    insertActor.run('w-run-1', 'worker', 'Running Worker', parentId, 'running', workDir, baseTs + 500_000);
    insertActor.run('w-idle-1', 'worker', 'Idle Worker', parentId, 'idle', workDir, baseTs + 400_000);

    const closedStatuses = ['closed', 'exited', 'killed'] as const;
    for (let i = 1; i <= closedCount; i += 1) {
      insertActor.run(
        `del-closed-${String(i).padStart(4, '0')}`,
        'worker',
        `Closed ${i}`,
        parentId,
        closedStatuses[i % closedStatuses.length]!,
        workDir,
        baseTs + i * 1000,
      );
    }
  }

  function seedMultiShowDb(db: ReturnType<typeof openKernelDb>, workDir: string) {
    const now = 1_700_000_000_000;
    const insActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'test-model', ?, 0, 0, ?)`,
    );
    insActor.run('agent1', 'root', 'Root', null, 'idle', workDir, now);
    insActor.run('worker-1', 'worker', 'Worker 1', 'agent1', 'idle', workDir, now);

    const insertIssue = db.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, 2, 'agent1', ?, 'agent1', '[]', ?, ?, '{}')`,
    );
    insertIssue.run('I100', 100, 'Parent epic', 'Epic body line', 'doing', null, now, now);
    insertIssue.run('I101', 101, 'Second issue', 'Second issue body', 'todo', 'I100', now + 1, now + 1);
    for (let i = 1; i <= 15; i += 1) {
      const num = 200 + i;
      insertIssue.run(`I${num}`, num, `Closed child ${i}`, '', 'done', 'I100', now + i, now + i);
    }

    const inboxSeq = Number(
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
           VALUES ('agent1', 'worker-1', 'message', NULL, ?, ?, NULL, NULL, ?)`,
        )
        .run(JSON.stringify({ body: 'hello inbox i4304' }), now, now).lastInsertRowid,
    );

    const insertNote = db.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, created_at, meta)
       VALUES (?, 'agent1', 'assistant', 'note', ?, NULL, 10, ?, ?)`,
    );
    insertNote.run('note-a', 'note-a summary', now, JSON.stringify({ content: 'alpha-1\nalpha-2\nalpha-3' }));
    insertNote.run('note-b', 'note-b summary', now + 1, JSON.stringify({ content: 'beta-1\nbeta-2\nbeta-3' }));
    return { inboxSeq };
  }

  it('falls back to inline messages_meta content when note CAS blob is missing while preserving [output expired] for toolN', async () => {
    const dir = tmp.makeDir('leaf-i3699-cli-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    const missingSha = (seed: string) => crypto.createHash('sha256').update(seed).digest('hex');

    try {
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(now);
      const insertTrace = kdb.raw.prepare(
        `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
         VALUES (?, ?, ?, ?, 'zstd', ?, ?, ?)`,
      );
      const insertMsg = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
         VALUES (?, 'root', ?, ?, ?, ?, ?, ?)`,
      );

      insertTrace.run('note114', missingSha('note114'), 128, 64, now, null, 1);
      insertMsg.run(
        'note114', 'assistant', 'note', 'Pinned note 114 summary', 'note114', now,
        JSON.stringify({ systemPin: true, content: 'Pinned note 114 line 1\nPinned note 114 line 2\nPinned note 114 line 3' }),
      );
      insertTrace.run('note-deadbeef', missingSha('note-deadbeef'), 128, 64, now, null, 1);
      insertMsg.run(
        'note37', 'assistant', 'note', 'Pinned note 37 summary', 'note-deadbeef', now,
        JSON.stringify({ legacyId: 'note-deadbeef', systemPin: true, content: 'Full migrated note37 body intact in SQLite' }),
      );
      insertTrace.run('note65', missingSha('note65'), 64, 32, now - 10_000, now - 1_000, 0);
      insertMsg.run('note65', 'assistant', 'note', 'Summary fallback text for note65', 'note65', now, JSON.stringify({ systemPin: true }));

      insertTrace.run('tool42', missingSha('tool42'), 256, 90, now, null, 0);
      insertMsg.run(
        'tool42', 'tool', 'tool', 'tool42 summary should never leak', 'tool42', now,
        JSON.stringify({ content: 'tool42 inline should never leak' }),
      );
      insertTrace.run('tool43', missingSha('tool43'), 256, 90, now - 10_000, now - 500, 0);
    } finally {
      kdb.close();
    }

    const env = {
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: path.join(dir, 'nonexistent.sock'),
      LEAF_ACTOR_ID: 'root',
    };

    const show114 = await runCtx(['show', 'note114'], env);
    assert.equal(show114.exitCode, 0, show114.stderr);
    assert.equal(show114.stdout.trim(), 'Pinned note 114 line 1\nPinned note 114 line 2\nPinned note 114 line 3');

    const show114Json = await runCtx(['show', 'note114', '--json'], env);
    assert.equal(show114Json.exitCode, 0, show114Json.stderr);
    const parsed114 = JSON.parse(show114Json.stdout) as { id: string; expired: boolean; content: string };
    assert.equal(parsed114.id, 'note114');
    assert.equal(parsed114.expired, false);
    assert.equal(parsed114.content, 'Pinned note 114 line 1\nPinned note 114 line 2\nPinned note 114 line 3');

    const show114Range = await runCtx(['show', '-n', 'note114#L1-L2'], env);
    assert.equal(show114Range.exitCode, 0, show114Range.stderr);
    assert.equal(show114Range.stdout.trim(), '1: Pinned note 114 line 1\n2: Pinned note 114 line 2');

    const show37 = await runCtx(['show', 'note37', '--json'], env);
    assert.equal(show37.exitCode, 0, show37.stderr);
    const parsed37 = JSON.parse(show37.stdout) as { id: string; expired: boolean; content: string };
    assert.equal(parsed37.id, 'note37');
    assert.equal(parsed37.expired, false);
    assert.equal(parsed37.content, 'Full migrated note37 body intact in SQLite');

    const showLegacy37 = await runCtx(['show', 'note-deadbeef'], env);
    assert.equal(showLegacy37.exitCode, 0, showLegacy37.stderr);
    assert.equal(showLegacy37.stdout.trim(), 'Full migrated note37 body intact in SQLite');

    const show65 = await runCtx(['show', 'note65', '--json'], env);
    assert.equal(show65.exitCode, 0, show65.stderr);
    const parsed65 = JSON.parse(show65.stdout) as { id: string; expired: boolean; content: string };
    assert.equal(parsed65.id, 'note65');
    assert.equal(parsed65.expired, false);
    assert.equal(parsed65.content, 'Summary fallback text for note65');

    for (const toolId of ['tool42', 'tool43', 'tool9999']) {
      const res = await runCtx(['show', toolId], env);
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.stderr, '');
      assert.equal(res.stdout.trim(), EXPIRED_TOOL_PLACEHOLDER);

      const resJson = await runCtx(['show', toolId, '--json'], env);
      assert.equal(resJson.exitCode, 0, resJson.stderr);
      const parsedTool = JSON.parse(resJson.stdout) as { expired: boolean; content: string };
      assert.equal(parsedTool.expired, true);
      assert.equal(parsedTool.content, EXPIRED_TOOL_PLACEHOLDER);
    }
  });

  it('folds historical closed/exited children on local read-only DB and expands with --all-children', async () => {
    const dir = tmp.makeDir('i4166-local-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const closedCount = 250;
      seedActorsWithManyClosedChildren(db, 'agent1', dir, closedCount);

      const baseTs = 1_700_000_000_000;
      const insertActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, 'test-model', ?, 0, 0, ?)`,
      );
      insertActor.run('small-parent', 'worker', 'Small Parent', 'agent1', 'idle', dir, baseTs);
      for (let i = 1; i <= 5; i += 1) {
        insertActor.run(`small-c-${i}`, 'worker', `Small ${i}`, 'small-parent', 'closed', dir, baseTs + i);
      }

      const seq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'agent1', 'message', NULL, ?, ?, NULL, NULL, ?)`,
          )
          .run(JSON.stringify({ body: 'hello i4166' }), baseTs, baseTs).lastInsertRowid,
      );
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
           VALUES ('wait-i4166', 'agent1', 'until', NULL, ?, 'check', 'waiting', ?, NULL)`,
        )
        .run(Date.now() + 60_000, baseTs);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, created_at)
           VALUES ('note-i4166', 'agent1', 'assistant', 'note', 'note body for i4166', NULL, 5, ?)`,
        )
        .run(baseTs);

      const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });

      const defaultText = await runCtxMain(['show', 'agent1'], { env, cwd: dir });
      assert.equal(defaultText.exitCode, 0, defaultText.stderr);
      assert.ok(Buffer.byteLength(defaultText.stdout, 'utf8') < 2048);
      const childrenLine = defaultText.stdout.split('\n').find((l) => l.startsWith('children: ')) ?? '';
      assert.ok(childrenLine.includes('w-run-1(running)'));
      assert.ok(childrenLine.includes('w-idle-1(idle)'));
      assert.ok(childrenLine.includes('w-held-old(held)'));
      assert.ok(childrenLine.includes('small-parent(idle)'));
      assert.ok(childrenLine.includes('del-closed-0250('));
      assert.ok(childrenLine.includes('del-closed-0241('));
      assert.ok(!childrenLine.includes('del-closed-0240('));
      assert.ok(!childrenLine.includes('del-closed-0001('));
      assert.ok(childrenLine.includes('(+240 closed/exited, use --all-children to expand)'));

      const defaultJson = JSON.parse((await runCtxMain(['show', 'agent1', '--json'], { env, cwd: dir })).stdout) as {
        children: Array<{ id: string }>;
        childrenTruncated?: boolean;
        childrenTotal?: number;
        childrenOmitted?: number;
      };
      assert.equal(defaultJson.children.length, 4 + 10);
      assert.equal(defaultJson.childrenTruncated, true);
      assert.equal(defaultJson.childrenTotal, 4 + closedCount);
      assert.equal(defaultJson.childrenOmitted, closedCount - 10);
      assert.ok(defaultJson.children.some((c) => c.id === 'w-held-old'));
      assert.ok(defaultJson.children.some((c) => c.id === 'del-closed-0250'));
      assert.ok(!defaultJson.children.some((c) => c.id === 'del-closed-0001'));

      const expandedText = await runCtxMain(['show', 'agent1', '--all-children'], { env, cwd: dir });
      assert.equal(expandedText.exitCode, 0, expandedText.stderr);
      const expandedLine = expandedText.stdout.split('\n').find((l) => l.startsWith('children: ')) ?? '';
      assert.ok(expandedLine.includes('del-closed-0001('));
      assert.ok(expandedLine.includes('del-closed-0250('));
      assert.ok(!expandedLine.includes('use --all-children to expand'));

      const expandedJson = JSON.parse(
        (await runCtxMain(['show', 'agent1', '--all-children', '--json'], { env, cwd: dir })).stdout,
      ) as { children: Array<{ id: string }>; childrenTruncated?: boolean };
      assert.equal(expandedJson.children.length, 4 + closedCount);
      assert.equal(expandedJson.childrenTruncated, undefined);
      assert.ok(expandedJson.children.some((c) => c.id === 'del-closed-0001'));

      const explicitFalse = await runCtxMain(['show', 'agent1', '--all-children=false'], { env, cwd: dir });
      assert.equal(explicitFalse.exitCode, 0, explicitFalse.stderr);
      assert.ok(explicitFalse.stdout.includes('(+240 closed/exited, use --all-children to expand)'));

      assert.notEqual((await runCtxMain(['show', 'agent1', '--all-children=bogus'], { env, cwd: dir })).exitCode, 0);

      const smallText = await runCtxMain(['show', 'small-parent'], { env, cwd: dir });
      assert.equal(smallText.exitCode, 0, smallText.stderr);
      assert.ok(smallText.stdout.includes('small-c-1(closed)'));
      assert.ok(smallText.stdout.includes('small-c-5(closed)'));
      assert.ok(!smallText.stdout.includes('use --all-children to expand'));

      const smallJson = JSON.parse((await runCtxMain(['show', 'small-parent', '--json'], { env, cwd: dir })).stdout) as {
        children: unknown[];
        childrenTruncated?: boolean;
      };
      assert.equal(smallJson.children.length, 5);
      assert.equal(smallJson.childrenTruncated, undefined);

      for (const badArgv of [
        ['show', `inbox:${seq}`, '--all-children'],
        ['show', 'wait-i4166', '--all-children'],
        ['show', 'note-i4166', '--all-children'],
        ['show', 'note-i4166#L1-L1', '--all-children'],
      ]) {
        const res = await runCtxMain(badArgv, { env, cwd: dir });
        assert.notEqual(res.exitCode, 0, `expected failure for ctx ${badArgv.join(' ')}`);
        assert.match(res.stderr, /--all-children is not supported/i);
      }
    } finally {
      db.close();
    }
  });

  it('folds historical closed/exited children identically over LEAF_CTX_PROXY_SOCK and expands with --all-children', async () => {
    const fx = await startProxyShowFixture('i4166-proxy-', 'boss');
    try {
      const closedCount = 220;
      seedActorsWithManyClosedChildren(fx.db, 'boss', fx.workDir, closedCount);

      const defaultText = await runCtxMain(['show', 'boss'], { env: fx.env, cwd: fx.workDir });
      assert.equal(defaultText.exitCode, 0, defaultText.stderr);
      assert.ok(Buffer.byteLength(defaultText.stdout, 'utf8') < 2048);
      const childrenLine = defaultText.stdout.split('\n').find((l) => l.startsWith('children: ')) ?? '';
      assert.ok(childrenLine.includes('w-run-1(running)'));
      assert.ok(childrenLine.includes('w-idle-1(idle)'));
      assert.ok(childrenLine.includes('w-held-old(held)'));
      assert.ok(childrenLine.includes('del-closed-0220('));
      assert.ok(childrenLine.includes('del-closed-0211('));
      assert.ok(!childrenLine.includes('del-closed-0210('));
      assert.ok(!childrenLine.includes('del-closed-0001('));
      assert.ok(childrenLine.includes('(+210 closed/exited, use --all-children to expand)'));

      const defaultJson = JSON.parse((await runCtxMain(['show', 'boss', '--json'], { env: fx.env, cwd: fx.workDir })).stdout) as {
        children: Array<{ id: string }>;
        childrenTruncated?: boolean;
        childrenTotal?: number;
        childrenOmitted?: number;
      };
      assert.equal(defaultJson.children.length, 3 + 10);
      assert.equal(defaultJson.childrenTruncated, true);
      assert.equal(defaultJson.childrenTotal, 3 + closedCount);
      assert.equal(defaultJson.childrenOmitted, closedCount - 10);

      const expandedText = await runCtxMain(['show', 'boss', '--all-children'], { env: fx.env, cwd: fx.workDir });
      assert.equal(expandedText.exitCode, 0, expandedText.stderr);
      assert.ok(expandedText.stdout.includes('del-closed-0001('));
      assert.ok(!expandedText.stdout.includes('use --all-children to expand'));

      const expandedJson = JSON.parse(
        (await runCtxMain(['show', 'boss', '--all-children', '--json'], { env: fx.env, cwd: fx.workDir })).stdout,
      ) as { children: Array<{ id: string }>; childrenTruncated?: boolean };
      assert.equal(expandedJson.children.length, 3 + closedCount);
      assert.equal(expandedJson.childrenTruncated, undefined);
    } finally {
      await fx.close();
    }
  });

  it('folds large closed child lists on ctx show <issue> and expands with --all-children or --full', async () => {
    const dir = tmp.makeDir('i4166-issue-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'test', ?, 0, 0, ?)`,
        )
        .run(dir, now);
      const insertIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, created_at, updated_at, meta)
         VALUES (?, ?, ?, '', ?, 2, 'agent1', ?, 'agent1', '[]', ?, ?, '{}')`,
      );
      insertIssue.run('I100', 100, 'Epic parent', 'doing', null, now, now);
      insertIssue.run('I101', 101, 'Active child 1', 'todo', 'I100', now, now);
      insertIssue.run('I102', 102, 'Active child 2', 'doing', 'I100', now, now);
      for (let i = 1; i <= 25; i += 1) {
        const num = 200 + i;
        insertIssue.run(`I${num}`, num, `Closed child ${i}`, i % 2 === 0 ? 'done' : 'cancelled', 'I100', now, now);
      }

      const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });
      const defaultRes = await runCtxMain(['show', 'I100'], { env, cwd: dir });
      assert.equal(defaultRes.exitCode, 0, defaultRes.stderr);
      const childrenLine = defaultRes.stdout.split('\n').find((l) => l.startsWith('children: ')) ?? '';
      assert.ok(childrenLine.includes('I101(todo)'));
      assert.ok(childrenLine.includes('I102(doing)'));
      assert.ok(childrenLine.includes('I225('));
      assert.ok(!childrenLine.includes('I201('));
      assert.ok(childrenLine.includes('(+15 done/cancelled, use --all-children to expand)'));

      const allChildrenRes = await runCtxMain(['show', 'I100', '--all-children'], { env, cwd: dir });
      assert.equal(allChildrenRes.exitCode, 0, allChildrenRes.stderr);
      assert.ok(allChildrenRes.stdout.includes('I201('));
      assert.ok(!allChildrenRes.stdout.includes('(+15 done/cancelled'));

      const fullRes = await runCtxMain(['show', 'I100', '--full'], { env, cwd: dir });
      assert.equal(fullRes.exitCode, 0, fullRes.stderr);
      assert.ok(fullRes.stdout.includes('I201('));
      assert.ok(!fullRes.stdout.includes('(+15 done/cancelled'));
    } finally {
      db.close();
    }
  });

  it('maps --all to --full on ctx show <issueId> while preserving strict flag guards on other targets', async () => {
    const dir = tmp.makeDir('i4304-all-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const { inboxSeq } = seedMultiShowDb(db, dir);
      const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });

      const fullText = await runCtxMain(['show', 'I100', '--full'], { env, cwd: dir });
      const allText = await runCtxMain(['show', 'I100', '--all'], { env, cwd: dir });
      assert.equal(fullText.exitCode, 0, fullText.stderr);
      assert.equal(allText.exitCode, 0, allText.stderr);
      assert.equal(allText.stdout, fullText.stdout);
      assert.ok(allText.stdout.includes('assignee=agent1 created_by=agent1 parent=-'));
      assert.ok(allText.stdout.includes('I201(done)'));
      assert.ok(!allText.stdout.includes('use --all-children to expand'));

      const lowerAll = await runCtxMain(['show', 'i100', '--all=true'], { env, cwd: dir });
      assert.equal(lowerAll.exitCode, 0, lowerAll.stderr);
      assert.equal(lowerAll.stdout, fullText.stdout);

      const allJson = await runCtxMain(['show', 'I100', '--all', '--json'], { env, cwd: dir });
      assert.equal(allJson.exitCode, 0, allJson.stderr);
      assert.equal((JSON.parse(allJson.stdout) as { id: string }).id, 'I100');

      const allFalse = await runCtxMain(['show', 'I100', '--all=false'], { env, cwd: dir });
      assert.equal(allFalse.exitCode, 0, allFalse.stderr);
      assert.ok(!allFalse.stdout.includes('I201(done)'));
      assert.ok(allFalse.stdout.includes('use --all-children to expand'));

      const badBool = await runCtxMain(['show', 'I100', '--all=bogus'], { env, cwd: dir });
      assert.equal(badBool.exitCode, 2);
      assert.match(badBool.stderr, /Invalid boolean value "bogus" for --all/i);

      const issueLines = await runCtxMain(['show', 'I100', '--lines', '1-2'], { env, cwd: dir });
      assert.equal(issueLines.exitCode, 1);
      assert.match(issueLines.stderr, /--lines is not supported when showing an issue.*--all\/--full/i);

      const actorAll = await runCtxMain(['show', 'agent1', '--all'], { env, cwd: dir });
      assert.equal(actorAll.exitCode, 1);
      assert.match(actorAll.stderr, /--all is not supported when showing an actor/i);

      const inboxDefault = await runCtxMain(['show', `inbox:${inboxSeq}`], { env, cwd: dir });
      assert.equal(inboxDefault.exitCode, 0, inboxDefault.stderr);
      assert.ok(inboxDefault.stdout.includes('hello inbox i4304'));

      const inboxFull = await runCtxMain(['show', `inbox:${inboxSeq}`, '--full'], { env, cwd: dir });
      assert.equal(inboxFull.exitCode, 0, inboxFull.stderr);
      assert.equal(inboxFull.stdout, inboxDefault.stdout);

      const inboxAll = await runCtxMain(['show', `inbox:${inboxSeq}`, '--all'], { env, cwd: dir });
      assert.equal(inboxAll.exitCode, 0, inboxAll.stderr);
      assert.equal(inboxAll.stdout, inboxDefault.stdout);

      const inboxActorFull = await runCtxMain(['show', `inbox:agent1:${inboxSeq}`, '--full'], { env, cwd: dir });
      assert.equal(inboxActorFull.exitCode, 0, inboxActorFull.stderr);
      assert.equal(inboxActorFull.stdout, inboxDefault.stdout);

      const inboxActorAll = await runCtxMain(['show', `inbox:agent1:${inboxSeq}`, '--all', '--json'], { env, cwd: dir });
      assert.equal(inboxActorAll.exitCode, 0, inboxActorAll.stderr);
      assert.equal((JSON.parse(inboxActorAll.stdout) as { body: string }).body, 'hello inbox i4304');

      const bareInboxFull = await runCtxMain(['show', String(inboxSeq), '--full'], { env, cwd: dir });
      assert.equal(bareInboxFull.exitCode, 0, bareInboxFull.stderr);
      assert.equal(bareInboxFull.stdout, inboxDefault.stdout);

      const bareInboxAll = await runCtxMain(['show', String(inboxSeq), '--all'], { env, cwd: dir });
      assert.equal(bareInboxAll.exitCode, 0, bareInboxAll.stderr);
      assert.equal(bareInboxAll.stdout, inboxDefault.stdout);

      const bareInboxLines = await runCtxMain(['show', String(inboxSeq), '--lines', '1-1'], { env, cwd: dir });
      assert.equal(bareInboxLines.exitCode, 1);
      assert.match(bareInboxLines.stderr, /--lines is not supported when showing an inbox message/i);

      const inboxLinesAndFull = await runCtxMain(['show', `inbox:${inboxSeq}`, '--lines', '1-1', '--full'], { env, cwd: dir });
      assert.equal(inboxLinesAndFull.exitCode, 1);
      assert.match(inboxLinesAndFull.stderr, /Cannot combine --all\/--full with a line range/i);

      const inboxComments = await runCtxMain(['show', `inbox:${inboxSeq}`, '--comments', '5'], { env, cwd: dir });
      assert.equal(inboxComments.exitCode, 1);
      assert.match(inboxComments.stderr, /--comments is not supported when showing an inbox message/i);

      const inboxNumbered = await runCtxMain(['show', `inbox:${inboxSeq}`, '-n'], { env, cwd: dir });
      assert.equal(inboxNumbered.exitCode, 1);
      assert.match(inboxNumbered.stderr, /-n is not supported when showing an inbox message/i);

      const inboxAllChildren = await runCtxMain(['show', `inbox:${inboxSeq}`, '--all-children'], { env, cwd: dir });
      assert.equal(inboxAllChildren.exitCode, 1);
      assert.match(inboxAllChildren.stderr, /--all-children is not supported when showing an inbox message/i);

      const helpRes = await runCtxMain(['show', '--help'], { env, cwd: dir });
      assert.equal(helpRes.exitCode, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /show <id>\[#L1-L20\] \[<id> \.\.\.\] .*\[--all\|--full\]/);
    } finally {
      db.close();
    }
  });

  it('supports multi-ID ctx show in text and --json array modes across issues, actors, inbox, and notes', async () => {
    const dir = tmp.makeDir('i4304-multi-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const { inboxSeq } = seedMultiShowDb(db, dir);
      const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });

      const twoIssuesText = await runCtxMain(['show', 'I100', '--all', 'I101'], { env, cwd: dir });
      assert.equal(twoIssuesText.exitCode, 0, twoIssuesText.stderr);
      assert.ok(twoIssuesText.stdout.includes('--- I100 ---\nI100 [doing] P2: Parent epic'));
      assert.ok(twoIssuesText.stdout.includes('I201(done)'));
      assert.ok(twoIssuesText.stdout.includes('\n\n--- I101 ---\nI101 [todo] P2: Second issue'));
      assert.ok(twoIssuesText.stdout.includes('assignee=agent1 created_by=agent1 parent=I100'));

      const twoIssuesJson = await runCtxMain(['show', 'I100', 'I101', '--all', '--json'], { env, cwd: dir });
      assert.equal(twoIssuesJson.exitCode, 0, twoIssuesJson.stderr);
      const issueArr = JSON.parse(twoIssuesJson.stdout) as Array<{ id: string; title: string }>;
      assert.deepEqual(issueArr.map((x) => x.id), ['I100', 'I101']);
      assert.equal(issueArr[0]?.title, 'Parent epic');
      assert.equal(issueArr[1]?.title, 'Second issue');

      const mixedJson = await runCtxMain(
        ['--json', 'show', 'I101', 'worker-1', 'note-a', `inbox:${inboxSeq}`],
        { env, cwd: dir },
      );
      assert.equal(mixedJson.exitCode, 0, mixedJson.stderr);
      const mixedArr = JSON.parse(mixedJson.stdout) as Array<Record<string, unknown>>;
      assert.deepEqual(mixedArr.map((x) => x.id), ['I101', 'worker-1', 'note-a', `inbox:${inboxSeq}`]);

      const overrideText = await runCtxMain(['--json', 'show', '--json=false', 'I100', 'I101'], { env, cwd: dir });
      assert.equal(overrideText.exitCode, 0, overrideText.stderr);
      assert.ok(overrideText.stdout.includes('--- I100 ---\n'));
      assert.ok(overrideText.stdout.includes('--- I101 ---\n'));

      const multiCatRanges = await runCtxMain(['show', '-n', 'note-a#L1-L2', 'note-b#L2-L3'], { env, cwd: dir });
      assert.equal(multiCatRanges.exitCode, 0, multiCatRanges.stderr);
      assert.equal(
        multiCatRanges.stdout,
        '--- note-a#L1-L2 ---\n1: alpha-1\n2: alpha-2\n\n--- note-b#L2-L3 ---\n2: beta-2\n3: beta-3\n',
      );

      const multiCatLines = await runCtxMain(['show', 'note-a', 'note-b', '--lines', '2-2', '--json'], { env, cwd: dir });
      assert.equal(multiCatLines.exitCode, 0, multiCatLines.stderr);
      const catArr = JSON.parse(multiCatLines.stdout) as Array<{ id: string; content: string }>;
      assert.deepEqual(
        catArr.map((x) => ({ id: x.id, content: x.content })),
        [{ id: 'note-a', content: 'alpha-2' }, { id: 'note-b', content: 'beta-2' }],
      );

      const missingSecond = await runCtxMain(['show', 'I100', 'missing-id-xyz'], { env, cwd: dir });
      assert.equal(missingSecond.exitCode, 1);
      assert.equal(missingSecond.stdout, '');
      assert.match(missingSecond.stderr, /Not found: missing-id-xyz/);

      const missingSecondJson = await runCtxMain(['show', 'I100', 'missing-id-xyz', '--json'], { env, cwd: dir });
      assert.equal(missingSecondJson.exitCode, 1);
      assert.equal(missingSecondJson.stdout, '');
      assert.match((JSON.parse(missingSecondJson.stderr) as { error: string }).error, /Not found: missing-id-xyz/);

      const incompatibleFlag = await runCtxMain(['show', 'I100', 'worker-1', '--comments', '5'], { env, cwd: dir });
      assert.equal(incompatibleFlag.exitCode, 1);
      assert.equal(incompatibleFlag.stdout, '');
      assert.match(incompatibleFlag.stderr, /--comments is not supported when showing an actor/i);
    } finally {
      db.close();
    }
  });

  it('works identically over LEAF_CTX_PROXY_SOCK for --all/--full on issues, inbox, and multi-ID batch show', async () => {
    const fx = await startProxyShowFixture('i4304-proxy-', 'agent1');
    try {
      const { inboxSeq } = seedMultiShowDb(fx.db, fx.workDir);

      const issueAll = await runCtxMain(['show', 'I100', '--all'], { env: fx.env, cwd: fx.workDir });
      assert.equal(issueAll.exitCode, 0, issueAll.stderr);
      assert.ok(issueAll.stdout.includes('I201(done)'));

      const inboxFull = await runCtxMain(['show', `inbox:${inboxSeq}`, '--full'], { env: fx.env, cwd: fx.workDir });
      assert.equal(inboxFull.exitCode, 0, inboxFull.stderr);
      assert.ok(inboxFull.stdout.includes('hello inbox i4304'));

      const inboxActorAll = await runCtxMain(['show', `inbox:agent1:${inboxSeq}`, '--all'], { env: fx.env, cwd: fx.workDir });
      assert.equal(inboxActorAll.exitCode, 0, inboxActorAll.stderr);
      assert.equal(inboxActorAll.stdout, inboxFull.stdout);

      const batchJson = await runCtxMain(['show', 'I100', 'I101', `inbox:${inboxSeq}`, '--all', '--json'], { env: fx.env, cwd: fx.workDir });
      assert.equal(batchJson.exitCode, 0, batchJson.stderr);
      assert.deepEqual(
        (JSON.parse(batchJson.stdout) as Array<{ id: string }>).map((x) => x.id),
        ['I100', 'I101', `inbox:${inboxSeq}`],
      );
    } finally {
      await fx.close();
    }
  });

  it('keeps 1-for-1 inbox line coordinates across plain show, --full, --lines, #L, and embed truncation pointers in unconsumed, consumed, and pruned states', async () => {
    const dir = tmp.makeDir('inbox-line-coords-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'test', ?, 0, 0, ?)`,
        )
        .run(dir, now);

      const noteBody = Array.from({ length: 100 }, (_, i) => `note1 expanded line ${i + 1}`).join('\n');
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
           VALUES ('note1', 'agent1', 'assistant', 'note', ?, NULL, ?, ?)`,
        )
        .run(noteBody, now, JSON.stringify({ content: noteBody }));

      const rawLines = [
        'Line 1: alpha preamble for coordinate check',
        '![[note1]]',
        'Line 3: middle sentinel BRAVO-3',
        'Line 4: trailing checkpoint CHARLIE-4',
        'Line 5: final marker DELTA-5',
      ];
      const rawBody = rawLines.join('\n');
      const expandedSummary = [
        rawLines[0],
        '<embed id="note1" kind="note">',
        noteBody,
        '</embed>',
        ...rawLines.slice(2),
      ].join('\n');

      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES ('agent1', 'user', 'message', NULL, ?, ?, NULL, ?, ?)`,
      );
      const unconsumedSeq = Number(
        insInbox.run(JSON.stringify({ body: rawBody }), now, null, now).lastInsertRowid,
      );
      const consumedSeq = Number(
        insInbox.run(JSON.stringify({ body: rawBody }), now, now + 50, now + 10).lastInsertRowid,
      );
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
           VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
        )
        .run(
          `inbox:agent1:${consumedSeq}`,
          expandedSummary,
          now + 50,
          JSON.stringify({
            inboxSeq: consumedSeq,
            senderId: 'user',
            inboxKind: 'message',
            inboxCreatedAt: now + 10,
            inboxDeliverAt: now,
            inboxOriginalText: rawBody,
          }),
        );

      const prunedSeq = 8888;
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
           VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
        )
        .run(
          `inbox:agent1:${prunedSeq}`,
          expandedSummary,
          now + 80,
          JSON.stringify({
            inboxSeq: prunedSeq,
            senderId: 'user',
            inboxKind: 'message',
            inboxCreatedAt: now + 20,
            inboxDeliverAt: now + 20,
            inboxOriginalText: rawBody,
          }),
        );

      const env = cleanCtxTestEnv({ LEAF_STATE_DB: dbPath, LEAF_ACTOR_ID: 'agent1' });

      const verifyCoordinates = async (seq: number, label: string) => {
        for (const ref of [`inbox:agent1:${seq}`, `inbox:${seq}`]) {
          const plain = await runCtxMain(['show', ref], { env, cwd: dir });
          assert.equal(plain.exitCode, 0, `${label} plain ${ref}: ${plain.stderr}`);
          const full = await runCtxMain(['show', ref, '--full'], { env, cwd: dir });
          assert.equal(full.exitCode, 0, `${label} --full ${ref}: ${full.stderr}`);
          assert.equal(full.stdout, plain.stdout, `${label} ${ref} --full must equal plain`);

          const fullJson = await runCtxMain(['show', ref, '--full', '--json'], { env, cwd: dir });
          assert.equal(fullJson.exitCode, 0, fullJson.stderr);
          const jsonBody = (JSON.parse(fullJson.stdout) as { body: string }).body;
          assert.equal(jsonBody, rawBody, `${label} ${ref} --full --json body must be canonical raw text`);

          // Strip the single `-- inbox:<seq> · ...` metadata banner line to obtain body lines 1..N
          const fullOutputLines = full.stdout.replace(/\n$/, '').split('\n');
          assert.match(fullOutputLines[0]!, new RegExp(`^-- inbox:${seq} · `));
          const fullBodyLines = fullOutputLines.slice(1);
          assert.deepEqual(fullBodyLines, rawLines, `${label} ${ref} body lines must match raw payload 1-for-1`);
          assert.ok(!full.stdout.includes('<embed id="note1"'), `${label} ${ref} must not leak expanded embed`);

          // Full slice 1..N via --lines and #L must equal body lines 1..N of --full
          const linesAll = await runCtxMain(['show', ref, '--lines', `1-${rawLines.length}`], { env, cwd: dir });
          assert.equal(linesAll.exitCode, 0, linesAll.stderr);
          assert.deepEqual(linesAll.stdout.replace(/\n$/, '').split('\n'), fullBodyLines);

          const hashAll = await runCtxMain(['show', `${ref}#L1-L${rawLines.length}`], { env, cwd: dir });
          assert.equal(hashAll.exitCode, 0, hashAll.stderr);
          assert.equal(hashAll.stdout, linesAll.stdout);

          // Mid-document slice 2..4 via --lines, #L, and -n
          const expectedSlice = fullBodyLines.slice(1, 4);
          const linesMid = await runCtxMain(['show', ref, '--lines', '2-4'], { env, cwd: dir });
          assert.equal(linesMid.exitCode, 0, linesMid.stderr);
          assert.deepEqual(linesMid.stdout.replace(/\n$/, '').split('\n'), expectedSlice);

          const hashMid = await runCtxMain(['show', `${ref}#L2-L4`], { env, cwd: dir });
          assert.equal(hashMid.exitCode, 0, hashMid.stderr);
          assert.equal(hashMid.stdout, linesMid.stdout);

          const numberedMid = await runCtxMain(['show', '-n', `${ref}#L2-L4`], { env, cwd: dir });
          assert.equal(numberedMid.exitCode, 0, numberedMid.stderr);
          assert.equal(
            numberedMid.stdout.replace(/\n$/, ''),
            expectedSlice.map((line, i) => `${i + 2}: ${line}`).join('\n'),
          );
        }
      };

      await verifyCoordinates(unconsumedSeq, 'unconsumed');
      await verifyCoordinates(consumedSeq, 'consumed');
      await verifyCoordinates(prunedSeq, 'pruned');

      // End-to-end truncation pointer round-trip: follow `#Lstart-Lend` emitted by expandEmbeds
      const resolver = createStoreEmbedResolver({ db: db.raw }, { viewerActorId: 'agent1' });
      const expanded = expandEmbeds(`![[inbox:agent1:${consumedSeq}]]`, resolver, { maxTokens: 16 });
      const pointerMatch = /read more: ctx show (inbox:agent1:\d+#L(\d+)-L(\d+))/.exec(expanded.text);
      assert.ok(pointerMatch, `expected truncation pointer in: ${expanded.text}`);
      const [, pointerTarget, nextLineStr, endLineStr] = pointerMatch!;
      const nextLine = Number(nextLineStr);
      const endLine = Number(endLineStr);
      assert.equal(endLine, rawLines.length);

      const followUp = await runCtxMain(['show', pointerTarget!], { env, cwd: dir });
      assert.equal(followUp.exitCode, 0, followUp.stderr);
      assert.deepEqual(
        followUp.stdout.replace(/\n$/, '').split('\n'),
        rawLines.slice(nextLine - 1, endLine),
        'following the emitted #L truncation pointer must yield the exact remaining canonical lines',
      );
    } finally {
      db.close();
    }
  });

  it('keeps identical consumed and pruned inbox line coordinates over LEAF_CTX_PROXY_SOCK', async () => {
    const fx = await startProxyShowFixture('inbox-line-proxy-', 'agent1');
    try {
      const now = Date.now();
      fx.db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', 'test', ?, 0, 0, ?)`,
        )
        .run(fx.workDir, now);
      const rawLines = ['Proxy line 1', '![[note1]]', 'Proxy line 3'];
      const rawBody = rawLines.join('\n');
      const expandedSummary = [
        rawLines[0],
        '<embed id="note1" kind="note">',
        'expanded a',
        'expanded b',
        '</embed>',
        rawLines[2],
      ].join('\n');

      const seq = Number(
        fx.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
             VALUES ('agent1', 'user', 'message', NULL, ?, ?, NULL, ?, ?)`,
          )
          .run(JSON.stringify({ body: rawBody }), now, now + 10, now).lastInsertRowid,
      );
      fx.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
           VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
        )
        .run(
          `inbox:agent1:${seq}`,
          expandedSummary,
          now + 10,
          JSON.stringify({ inboxSeq: seq, senderId: 'user', inboxKind: 'message', inboxOriginalText: rawBody }),
        );

      const prunedSeq = 9001;
      fx.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
           VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
        )
        .run(
          `inbox:agent1:${prunedSeq}`,
          expandedSummary,
          now + 20,
          JSON.stringify({ inboxSeq: prunedSeq, senderId: 'user', inboxKind: 'message', inboxOriginalText: rawBody }),
        );

      for (const targetSeq of [seq, prunedSeq]) {
        for (const ref of [`inbox:agent1:${targetSeq}`, `inbox:${targetSeq}`]) {
          const full = await runCtxMain(['show', ref, '--full'], { env: fx.env, cwd: fx.workDir });
          assert.equal(full.exitCode, 0, full.stderr);
          const fullBodyLines = full.stdout.replace(/\n$/, '').split('\n').slice(1);
          assert.deepEqual(fullBodyLines, rawLines);

          const byLines = await runCtxMain(['show', ref, '--lines', '2-3'], { env: fx.env, cwd: fx.workDir });
          assert.equal(byLines.exitCode, 0, byLines.stderr);
          assert.deepEqual(byLines.stdout.replace(/\n$/, '').split('\n'), rawLines.slice(1, 3));

          const byHash = await runCtxMain(['show', `${ref}#L2-L3`], { env: fx.env, cwd: fx.workDir });
          assert.equal(byHash.exitCode, 0, byHash.stderr);
          assert.equal(byHash.stdout, byLines.stdout);
        }
      }
    } finally {
      await fx.close();
    }
  });
});

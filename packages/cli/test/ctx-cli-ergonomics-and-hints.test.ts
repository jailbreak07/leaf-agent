import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb, putTrace, rebuildAllSearchIndexesInTx } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID, renderScreenImage, SCREEN_IMAGE_SUFFIX, scrubLiveLeafEnv } from '../../platform/src/index.ts';
import * as contextMod from '../src/ctx/commands/context.ts';
import { DEFAULT_LOCAL_GATEWAY_URL, resolveGatewayUrl } from '../src/ctx/commands/diag.ts';
import * as issueMod from '../src/ctx/commands/issue.ts';
import * as worktreeMod from '../src/ctx/worktree-lifecycle.ts';
import * as sqlMod from '../src/ctx/commands/sql.ts';
import { parsePostWhenTime, parseWorktreeCommandArgs } from '../src/ctx/commands/work.ts';
import { getIntFlag, loadCtxEnv, parseCliArgs, parsePositiveLimitFlag } from '../src/ctx/env.ts';
import {
  HOST_OPS_CTX_VERBS,
  OSS_CORE_CTX_VERBS,
  runCtxMain,
} from '../src/ctx/index.ts';
import * as nodeDaemonMod from '../src/node-daemon.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

type ActorSeedRow = [
  id: string,
  kind: string,
  name: string,
  parentId: string | null,
  projectId: string | null,
  status: string,
  model?: string | null,
  workDir?: string | null,
  statusLine?: string | null,
  updatedAt?: number,
];

async function createCliDbFixture(opts: {
  dir: string;
  actors: ActorSeedRow[];
  withServer?: boolean;
}) {
  const dbPath = path.join(opts.dir, 'state.db');
  const tracesDir = path.join(opts.dir, 'traces');
  const socketPath = path.join(opts.dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const now = Date.now();

  const insActor = kdb.raw.prepare(
    `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, model, work_dir, budget_cents, spent_cents, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, -1, 0, ?)`,
  );
  for (const [id, kind, name, parentId, projectId, status, model, workDir, statusLine, updatedAt] of opts.actors) {
    insActor.run(id, kind, name, parentId, projectId, status, statusLine ?? null, model ?? null, workDir ?? opts.dir, updatedAt ?? now);
  }

  let server: KernelServer | null = null;
  if (opts.withServer) {
    server = new KernelServer(kdb, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env: cleanCtxTestEnv(),
    });
    await server.start();
  }

  const envFor = (actorId = 'root', optsEnv?: boolean | Record<string, string>): NodeJS.ProcessEnv => {
    const readOnly = typeof optsEnv === 'boolean' ? optsEnv : !opts.withServer;
    const extra = typeof optsEnv === 'object' ? optsEnv : undefined;
    return cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: readOnly ? path.join(opts.dir, 'missing.sock') : socketPath,
      LEAF_ACTOR_ID: actorId,
      ...extra,
    });
  };

  return {
    dir: opts.dir,
    dbPath,
    tracesDir,
    socketPath,
    kdb,
    db: kdb,
    server,
    now,
    envFor,
    async close() {
      if (server) await server.close();
      kdb.close();
    },
  };
}

const STANDARD_TEAM_ACTORS: ActorSeedRow[] = [
  ['agent1', 'root', 'Root', null, null, 'idle'],
  ['proj-1', 'worker', 'Project One', 'agent1', 'proj-1', 'idle'],
  ['proj-2', 'worker', 'Project Two', 'agent1', 'proj-2', 'idle'],
  ['worker-a', 'worker', 'Worker A', 'proj-1', 'proj-1', 'idle'],
  ['worker-a-sub', 'worker', 'Worker A Sub', 'worker-a', 'proj-1', 'idle'],
  ['worker-b', 'worker', 'Worker B', 'proj-1', 'proj-1', 'idle'],
  ['worker-p2', 'worker', 'Worker P2', 'proj-2', 'proj-2', 'idle'],
];

describe('ctx show inbox:<seq>, ctx inbox show/--history, RBAC, ctx sql anti-truncation & CLI friction', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-i3583-cli-');
  afterEach(cleanup);

  const createHarness = () => createCliDbFixture({ dir: makeDir(), actors: STANDARD_TEAM_ACTORS, withServer: true });

  it('resolves visible issue and inbox uploads for workers with or without local DB access', async () => {
    const fx = await createHarness();
    try {
      const root = path.join(fx.dir, 'uploads');
      const hash = 'a'.repeat(64);
      const id = crypto.randomUUID();
      const fileUrl = `/api/files/${id}`;
      const imageUrl = `/api/images/${hash}`;
      const image = path.join(root, 'images', hash + '.png');
      const file = path.join(root, 'files', id + '.xlsx');
      for (const f of [file, image]) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, 'fixture');
      }
      fs.writeFileSync(path.join(root, 'files', id + '.meta.json'), JSON.stringify({ name: '明细表.xlsx', ext: '.xlsx' }));
      const text = `See [table](${fileUrl})`;
      const payload = JSON.stringify({ text, files: [fileUrl], images: [{ url: imageUrl, name: 'shot.png', localPath: 'spoof' }] });
      fx.db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
        VALUES ('I4724', 4724, 'Uploads', ?, 'doing', 2, ?, ?, '{}')`).run(`![shot](${imageUrl})`, fx.now, fx.now);
      const seq = fx.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
        VALUES ('worker-a', 'user', 'issue_say', 'I4724', ?, ?, ?)`).run(payload, fx.now, fx.now).lastInsertRowid;
      for (const env of [fx.envFor('worker-a', true), fx.envFor('worker-a', {
        LEAF_STATE_DB: path.join(fx.dir, 'hidden', 'state.db'), LEAF_CTX_PROXY_SOCK: fx.socketPath, LEAF_UPLOADS_DIR: root,
      })]) {
        const run = async (...args: string[]) => {
          const res = await runCtxMain(args, { env, cwd: fx.dir });
          assert.equal(res.exitCode, 0, res.stderr);
          return res.stdout;
        };
        for (const args of [['show', 'I4724', '--comments', '1'], ['show', `inbox:${seq}`], ['inbox'], ['inbox', '--history']]) {
          const output = await run(...args);
          assert.ok(output.includes(`[image: shot.png] (${fs.realpathSync(image)})`), output);
          assert.equal(output.split(`[file: 明细表.xlsx] (${fs.realpathSync(file)})`).length, 2, output);
          assert.ok(!output.includes('spoof'));
        }
        const issue = JSON.parse(await run('show', 'I4724', '--json'));
        assert.equal(issue.replies[0].text, text);
        assert.equal(issue.replies[0].attachmentLines.length, 2);
        assert.ok(issue.attachmentLines[0].includes(fs.realpathSync(image)));
        assert.equal((JSON.parse(await run('show', `inbox:${seq}`, '--json'))).body, text);
        assert.ok(!(await run('show', 'I4724', '--comments', '0')).includes(fs.realpathSync(file)));
      }
      const png = fs.readFileSync(new URL('../../../apps/console/e2e/golden/01-overview-3pane.png', import.meta.url));
      const screen = path.join(root, 'images', hash + SCREEN_IMAGE_SUFFIX);
      fs.writeFileSync(image, png);
      fs.writeFileSync(screen, (await renderScreenImage(png, 'image/png'))!.data, 'base64');
      const show = await runCtxMain(['show', 'I4724'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      assert.ok(show.stdout.includes(fs.realpathSync(screen)), show.stdout);
      const denied = await runCtxMain(['show', 'I4724'], {
        env: fx.envFor('worker-a', { LEAF_SANDBOX_DENY_READ: image }), cwd: fx.dir,
      });
      assert.equal(denied.exitCode, 0, denied.stderr);
      assert.ok(!denied.stdout.includes(fs.realpathSync(screen)));
      const taken = await runCtxMain(['inbox', '--take'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      assert.equal(taken.exitCode, 0, taken.stderr);
      assert.ok(taken.stdout.includes(fs.realpathSync(screen)));
      assert.ok(taken.stdout.includes(fs.realpathSync(file)));
    } finally { await fx.close(); }
  });

  it('reads untruncated $.body / $.text / $.goal via ctx show inbox:<seq> (including #L1-L2 line ranges)', async () => {
    const fx = await createHarness();
    try {
      const longMultilineBody = [
        'Line 1: Owner 82428 architectural directive with more than seventy-two characters so truncation would definitely hit.',
        'Line 2: Verify ctx show inbox:<seq> reads full $.body with zero truncation and line-range slicing.',
        'Line 3: Third line sentinel XYZ-987654321.',
      ].join('\n');

      const ins = fx.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const s1 = Number(ins.run('worker-a', 'user', 'message', 'I3583', JSON.stringify({ body: longMultilineBody }), fx.now, null, fx.now + 500, fx.now).lastInsertRowid);
      const s2 = Number(ins.run('worker-a', 'proj-1', 'issue_say', 'I3583', JSON.stringify({ text: 'Issue comment via $.text field' }), fx.now, null, null, fx.now + 10).lastInsertRowid);
      const s3 = Number(ins.run('worker-a-sub', 'worker-a', 'delegate', null, JSON.stringify({ goal: 'Delegated goal via $.goal field' }), fx.now, null, null, fx.now + 20).lastInsertRowid);

      const cat1 = await runCtxMain(['show', `inbox:${s1}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(cat1.exitCode, 0, cat1.stderr);
      assert.ok(cat1.stdout.includes(longMultilineBody));

      const cat1Self = await runCtxMain(['show', `inbox:${s1}`], { env: fx.envFor('worker-a', true), cwd: fx.dir });
      assert.equal(cat1Self.exitCode, 0, cat1Self.stderr);
      assert.ok(cat1Self.stdout.includes(longMultilineBody));

      const catRange = await runCtxMain(['show', '-n', `inbox:${s1}#L1-L2`], { env: fx.envFor('worker-a', true), cwd: fx.dir });
      assert.equal(catRange.exitCode, 0, catRange.stderr);
      assert.match(catRange.stdout, /^1: Line 1:/);
      assert.match(catRange.stdout, /\n2: Line 2:/);
      assert.doesNotMatch(catRange.stdout, /XYZ-987654321/);

      assert.ok((await runCtxMain(['show', `inbox:${s2}`], { env: fx.envFor('worker-a', true), cwd: fx.dir })).stdout.includes('Issue comment via $.text field'));
      assert.ok((await runCtxMain(['show', `inbox:${s3}`], { env: fx.envFor('worker-a', true), cwd: fx.dir })).stdout.includes('Delegated goal via $.goal field'));
      assert.ok((await runCtxMain(['show', `inbox:worker-a:${s1}`], { env: fx.envFor('agent1', true), cwd: fx.dir })).stdout.includes(longMultilineBody));

      const cat3PartMismatch = await runCtxMain(['show', `inbox:worker-b:${s1}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(cat3PartMismatch.exitCode, 1);
      assert.match(cat3PartMismatch.stderr, /Inbox entry not found/);
    } finally {
      await fx.close();
    }
  });

  it('blocks unauthorized worker and cross-project reads across ctx show, ctx show, and ctx inbox (including drained/materialized entries)', async () => {
    const fx = await createHarness();
    try {
      const ins = fx.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const rootSeq = Number(ins.run('agent1', 'user', 'message', null, JSON.stringify({ body: 'PRIVATE_OWNER_TO_ROOT_SECRET' }), fx.now, null, fx.now + 100, fx.now).lastInsertRowid);
      const proj2Seq = Number(ins.run('proj-2', 'user', 'message', null, JSON.stringify({ body: 'PRIVATE_PROJ2_SECRET' }), fx.now, null, fx.now + 200, fx.now + 10).lastInsertRowid);
      const workerP2Seq = Number(ins.run('worker-p2', 'proj-2', 'delegate', null, JSON.stringify({ goal: 'PRIVATE_WORKER_P2_GOAL' }), fx.now, null, null, fx.now + 20).lastInsertRowid);
      const workerBSeq = Number(ins.run('worker-b', 'agent1', 'message', null, JSON.stringify({ text: 'PRIVATE_WORKER_B_SECRET' }), fx.now, null, null, fx.now + 30).lastInsertRowid);
      const workerASeq = Number(ins.run('worker-a', 'proj-1', 'message', null, JSON.stringify({ body: 'AUTHORIZED_WORKER_A_MSG' }), fx.now, null, null, fx.now + 40).lastInsertRowid);

      const rootEntryId = `inbox:agent1:${rootSeq}`;
      const matBody = 'MATERIALIZED_OWNER_TO_ROOT_SECRET';
      const sha = crypto.createHash('sha256').update(matBody, 'utf8').digest('hex');
      const blobDir = path.join(fx.tracesDir, sha.slice(0, 2));
      fs.mkdirSync(blobDir, { recursive: true });
      fs.writeFileSync(path.join(blobDir, `${sha}.raw`), matBody, 'utf8');
      fx.db.raw
        .prepare(`INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned) VALUES (?, ?, ?, ?, 'raw', ?, NULL, 1)`)
        .run(rootEntryId, sha, Buffer.byteLength(matBody), Buffer.byteLength(matBody), fx.now);
      fx.db.raw
        .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta) VALUES (?, 'agent1', 'user', 'input', 'root owner msg', ?, ?, ?)`)
        .run(rootEntryId, rootEntryId, fx.now, JSON.stringify({ content: matBody }));
      fx.db.raw
        .prepare(`INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned) VALUES ('inbox:agent1:9998', ?, ?, ?, 'raw', ?, NULL, 1)`)
        .run(sha, Buffer.byteLength(matBody), Buffer.byteLength(matBody), fx.now);
      fx.db.raw
        .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta) VALUES ('inbox:agent1:9998', 'agent1', 'user', 'input', 'pruned cas root', 'inbox:agent1:9998', ?, ?)`)
        .run(fx.now, JSON.stringify({ content: matBody }));
      fx.db.raw
        .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta) VALUES ('inbox:agent1:9999', 'agent1', 'user', 'input', 'pruned root', NULL, ?, ?)`)
        .run(fx.now, JSON.stringify({ content: 'PRUNED_ROOT_SECRET' }));

      for (const cmd of [
        ['show', `inbox:${rootSeq}`], ['show', `INBOX:${rootSeq}`], ['show', rootEntryId], ['show', `${rootEntryId}#L1-L5`],
        ['show', 'inbox:agent1:9998'], ['show', 'inbox:agent1:9998#L1-L5'],
        ['show', 'inbox:agent1:9999'], ['show', `inbox:${workerBSeq}`], ['show', `inbox:${proj2Seq}`],
        ['inbox', '--history', '--actor', 'agent1'], ['inbox', '--history', '--actor', 'worker-b'],
        ['inbox', '--history', '--actor', 'proj-1'], ['inbox', '--actor', 'worker-b'],
      ]) {
        const res = await runCtxMain(cmd, { env: fx.envFor('ghost-worker', true), cwd: fx.dir });
        assert.equal(res.exitCode, 1, `ghost-worker must be denied for: ctx ${cmd.join(' ')}`);
        assert.doesNotMatch(res.stdout + res.stderr, /SECRET|PRIVATE_/);
      }

      const ghostAllHist = await runCtxMain(['inbox', '--history', '--all', '--json'], { env: fx.envFor('ghost-worker', true), cwd: fx.dir });
      assert.equal(ghostAllHist.exitCode, 0, ghostAllHist.stderr);
      assert.deepEqual((JSON.parse(ghostAllHist.stdout) as { items: unknown[] }).items, []);

      for (const viewer of ['worker-a', 'proj-1', 'agent1']) {
        const allHist = await runCtxMain(['inbox', '--history', '--all', '--json'], { env: fx.envFor(viewer, true), cwd: fx.dir });
        assert.equal(allHist.exitCode, 0, allHist.stderr);
        const allSeqs = (JSON.parse(allHist.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq);
        for (const expectedSeq of [rootSeq, proj2Seq, workerP2Seq, workerBSeq, workerASeq]) {
          assert.ok(allSeqs.includes(expectedSeq));
        }

        const rootHist = await runCtxMain(['inbox', '--history', '--actor', 'agent1', '--json'], { env: fx.envFor(viewer, true), cwd: fx.dir });
        assert.equal(rootHist.exitCode, 0, rootHist.stderr);
        assert.deepEqual((JSON.parse(rootHist.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq), [rootSeq]);

        assert.equal((await runCtxMain(['show', `${rootEntryId}#L1-L5`], { env: fx.envFor(viewer, true), cwd: fx.dir })).stdout.trim(), 'PRIVATE_OWNER_TO_ROOT_SECRET');
        assert.equal((await runCtxMain(['show', 'inbox:agent1:9998#L1-L5'], { env: fx.envFor(viewer, true), cwd: fx.dir })).stdout.trim(), matBody);
        assert.equal((await runCtxMain(['show', 'inbox:agent1:9999#L1-L5'], { env: fx.envFor(viewer, true), cwd: fx.dir })).stdout.trim(), 'PRUNED_ROOT_SECRET');
      }

      assert.ok((await runCtxMain(['show', `inbox:${workerBSeq}`], { env: fx.envFor('proj-1', true), cwd: fx.dir })).stdout.includes('PRIVATE_WORKER_B_SECRET'));
      const rootReadProj2 = await runCtxMain(['show', `inbox:${proj2Seq}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(rootReadProj2.exitCode, 0, rootReadProj2.stderr);
      assert.match(rootReadProj2.stdout, new RegExp(`-- inbox:${proj2Seq}`));
      assert.match(rootReadProj2.stdout, /user -> proj-2/);
      assert.match(rootReadProj2.stdout, /PRIVATE_PROJ2_SECRET/);
    } finally {
      await fx.close();
    }
  });

  it('supports ctx show inbox:<seq> [--json] with zero truncation and actor visibility boundaries', async () => {
    const fx = await createHarness();
    try {
      const longBody = 'A'.repeat(160) + '\nSECOND-LINE-END-MARKER';
      const ins = fx.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const s1 = Number(ins.run('worker-a', 'user', 'message', 'I3583', JSON.stringify({ body: longBody }), fx.now, null, fx.now + 1000, fx.now).lastInsertRowid);
      const s2 = Number(ins.run('worker-a-sub', 'worker-a', 'delegate', null, JSON.stringify({ goal: 'Sub-worker objective' }), fx.now, null, null, fx.now + 10).lastInsertRowid);
      const s3 = Number(ins.run('worker-b', 'agent1', 'message', null, JSON.stringify({ text: 'Private worker-b secret' }), fx.now, null, null, fx.now + 20).lastInsertRowid);

      const show1 = await runCtxMain(['show', `inbox:${s1}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(show1.exitCode, 0, show1.stderr);
      assert.match(show1.stdout, new RegExp(`-- inbox:${s1}`));
      assert.match(show1.stdout, /user -> worker-a/);
      assert.match(show1.stdout, /kind=message/);
      assert.match(show1.stdout, /status=drained/);
      assert.match(show1.stdout, /ref=I3583/);
      assert.ok(show1.stdout.includes(longBody));

      const show2 = await runCtxMain(['show', `inbox:worker-a-sub:${s2}`, '--json'], { env: fx.envFor('worker-a', true), cwd: fx.dir });
      assert.equal(show2.exitCode, 0, show2.stderr);
      const parsed = JSON.parse(show2.stdout) as { seq: number; body: string; status: string };
      assert.equal(parsed.seq, s2);
      assert.equal(parsed.body, 'Sub-worker objective');
      assert.equal(parsed.status, 'queued');

      assert.equal((JSON.parse((await runCtxMain(['show', `inbox:${s3}`, '--json'], { env: fx.envFor('proj-1', true), cwd: fx.dir })).stdout) as { body: string }).body, 'Private worker-b secret');
      assert.equal((JSON.parse((await runCtxMain(['show', `inbox:${s3}`, '--json'], { env: fx.envFor('worker-a', true), cwd: fx.dir })).stdout) as { body: string }).body, 'Private worker-b secret');

      const denied = await runCtxMain(['show', `inbox:${s3}`], { env: fx.envFor('ghost-worker', true), cwd: fx.dir });
      assert.equal(denied.exitCode, 1);
      assert.match(denied.stderr, /Permission denied/);
      assert.doesNotMatch(denied.stdout + denied.stderr, /Private worker-b secret/);

      const mismatch = await runCtxMain(['show', `inbox:worker-b:${s1}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(mismatch.exitCode, 1);
      assert.match(mismatch.stderr, /Inbox entry not found/);

      const legacyInboxShow = await runCtxMain(['inbox', 'show', String(s1)], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(legacyInboxShow.exitCode, 1);
    } finally {
      await fx.close();
    }
  });

  it('supports ctx inbox --history [--actor ID] [--kind K] [--limit N] [--json] across drained and undrained rows', async () => {
    const fx = await createHarness();
    try {
      const ins = fx.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 1; i <= 23; i += 1) {
        ins.run('worker-a', 'agent1', 'message', null, JSON.stringify({ body: `Msg #${i}` }), fx.now, null, fx.now + i, fx.now + i);
      }
      const saySeq = Number(ins.run('worker-a', 'proj-1', 'issue_say', 'I3583', JSON.stringify({ text: 'Review note' }), fx.now, null, null, fx.now + 100).lastInsertRowid);
      const schedSeq = Number(ins.run('worker-a', 'agent1', 'message', null, JSON.stringify({ body: 'Future reminder' }), fx.now + 3_600_000, 'rem-1', null, fx.now + 200).lastInsertRowid);
      ins.run('worker-b', 'agent1', 'message', null, JSON.stringify({ body: 'Worker B only' }), fx.now, null, fx.now + 50, fx.now + 300);

      const defHist = await runCtxMain(['inbox', '--history', '--actor', 'worker-a', '--json'], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(defHist.exitCode, 0, defHist.stderr);
      const defData = JSON.parse(defHist.stdout) as { actor: string; limit: number; items: Array<{ seq: number; status: string }> };
      assert.equal(defData.actor, 'worker-a');
      assert.equal(defData.limit, 20);
      assert.equal(defData.items.length, 20);
      assert.equal(defData.items[0].seq, schedSeq);
      assert.equal(defData.items[0].status, 'scheduled');
      assert.equal(defData.items[1].seq, saySeq);
      assert.equal(defData.items[1].status, 'queued');
      assert.equal(defData.items[2].status, 'drained');

      const kindHist = await runCtxMain(['inbox', '--history', '--actor', 'worker-a', '--kind', 'issue_say', '--limit', '5'], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(kindHist.exitCode, 0, kindHist.stderr);
      assert.match(kindHist.stdout, new RegExp(`inbox:${saySeq}`));
      assert.match(kindHist.stdout, /\[queued\]/);
      assert.match(kindHist.stdout, /issue_say\(I3583\)/);
      assert.match(kindHist.stdout, /Review note/);
      assert.equal(kindHist.stdout.trim().split('\n').length, 1);

      const subHist = await runCtxMain(['inbox', 'history', '--limit', '3', '--json'], { env: fx.envFor('worker-a', true), cwd: fx.dir });
      assert.equal(subHist.exitCode, 0, subHist.stderr);
      assert.equal((JSON.parse(subHist.stdout) as { items: unknown[] }).items.length, 3);

      const workerBHist = await runCtxMain(['inbox', '--history', '--actor', 'worker-b', '--json'], { env: fx.envFor('worker-a', true), cwd: fx.dir });
      assert.equal(workerBHist.exitCode, 0, workerBHist.stderr);
      assert.equal((JSON.parse(workerBHist.stdout) as { items: Array<{ body: string }> }).items[0]?.body, 'Worker B only');

      const denied = await runCtxMain(['inbox', '--history', '--actor', 'worker-b'], { env: fx.envFor('ghost-worker', true), cwd: fx.dir });
      assert.equal(denied.exitCode, 1);
      assert.match(denied.stderr, /Permission denied/);
    } finally {
      await fx.close();
    }
  });

  it('prevents 72-char truncation on 1x1 scalar ctx sql queries, adds --full/--no-truncate, and shows footer tip when truncated', async () => {
    const fx = await createHarness();
    try {
      const longValue = 'START-' + 'x'.repeat(120) + '-END-SENTINEL';
      const seq = Number(
        fx.db.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES ('worker-a', 'agent1', 'message', ?, ?, ?)`)
          .run(JSON.stringify({ body: longValue }), fx.now, fx.now).lastInsertRowid,
      );

      const scalar = await runCtxMain(['sql', `SELECT json_extract(payload, '$.body') AS body FROM inbox WHERE seq = ${seq}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(scalar.exitCode, 0, scalar.stderr);
      assert.ok(scalar.stdout.includes(longValue));
      assert.doesNotMatch(scalar.stdout, /Tip: pass --full/);

      const multiTrunc = await runCtxMain(['sql', `SELECT seq, json_extract(payload, '$.body') AS body FROM inbox WHERE seq = ${seq}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(multiTrunc.exitCode, 0, multiTrunc.stderr);
      assert.doesNotMatch(multiTrunc.stdout, /END-SENTINEL/);
      assert.match(multiTrunc.stdout, /…/);
      assert.match(multiTrunc.stdout, /Tip: pass --full or --json for untruncated values\./);

      for (const flag of ['--full', '--no-truncate']) {
        const res = await runCtxMain(['sql', flag, `SELECT seq, json_extract(payload, '$.body') AS body FROM inbox WHERE seq = ${seq}`], { env: fx.envFor('agent1', true), cwd: fx.dir });
        assert.equal(res.exitCode, 0, res.stderr);
        assert.ok(res.stdout.includes(longValue));
        assert.doesNotMatch(res.stdout, /Tip: pass --full/);
      }
    } finally {
      await fx.close();
    }
  });

  it('fixes top CLI friction: ctx --help surfaces inbox/sql flags, ctx issue get alias, ctx delegate list hint, and ctx post --when examples', async () => {
    const fx = await createHarness();
    try {
      const topHelp = await runCtxMain(['--help'], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(topHelp.exitCode, 0, topHelp.stderr);
      assert.match(topHelp.stdout, /inbox \[--all\|--take\|--history\] \[--limit N\]/);
      assert.match(topHelp.stdout, /sql "<SELECT \.\.\.>" \[--limit N\] \[--full\]/);

      assert.doesNotMatch((await runCtxMain(['issue', 'create', '--help'], { env: fx.envFor('agent1', true), cwd: fx.dir })).stdout, /--project ID/);
      assert.doesNotMatch((await runCtxMain(['issue', '--help'], { env: fx.envFor('agent1', true), cwd: fx.dir })).stdout, /--project ID/);

      const created = await runCtxMain(['issue', 'create', '--title', 'Test issue get alias', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      const gotHuman = await runCtxMain(['issue', 'get', issueId], { env: fx.envFor('agent1', true), cwd: fx.dir });
      const shownHuman = await runCtxMain(['issue', 'show', issueId], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(gotHuman.exitCode, 0, gotHuman.stderr);
      assert.equal(gotHuman.stdout, shownHuman.stdout);

      const gotJson = await runCtxMain(['issue', 'get', issueId, '--json'], { env: fx.envFor('agent1', true), cwd: fx.dir });

      for (const badSub of ['list', 'ls', 'ps']) {
        const res = await runCtxMain(['delegate', badSub], { env: fx.envFor('agent1', true), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, new RegExp(`Unknown target/subcommand "${badSub}" — use "ctx ps" to list active workers/actors\\.`));
      }

      const badWhen = await runCtxMain(['post', '--to', 'worker-a', '--body', 'ping', '--when', 'next tuesday afternoon'], { env: fx.envFor('agent1', true), cwd: fx.dir });
      assert.equal(badWhen.exitCode, 1);
      assert.match(badWhen.stderr, /Unsupported time expression/);
      assert.match(badWhen.stderr, /"in 30m"/);
      assert.match(badWhen.stderr, /"2026-12-14 09:00"/);
      assert.match(badWhen.stderr, /2026-12-14T09:00:00Z/);

      const before = Date.now();
      const goodWhen = await runCtxMain(['post', '--to', 'worker-a', '--body', 'Reminder in 30m', '--when', 'in 30m', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.equal(goodWhen.exitCode, 0, goodWhen.stderr);
      const postedSeq = (JSON.parse(goodWhen.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq;
      const row = fx.db.raw.prepare(`SELECT deliver_at FROM inbox WHERE seq = ?`).get(postedSeq) as { deliver_at: number };
      assert.ok(row.deliver_at >= before + 29 * 60_000 && row.deliver_at <= Date.now() + 31 * 60_000);
    } finally {
      await fx.close();
    }
  });
});

describe('ctx log structured filters/stats, ctx inbox ergonomics, malformed JSON SQL hint & module re-export parity', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-i3605-');
  afterEach(cleanup);

  const seedFixture = () => createCliDbFixture({ dir: makeDir(), actors: STANDARD_TEAM_ACTORS });

  it('supports ctx log --kind, --failed, --since, and --stats with malformed-JSON safety and backwards-compatible --json', async () => {
    const fx = await seedFixture();
    try {
      const ins = fx.kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const day = 86_400_000;
      ins.run('m-ok', 'worker-a', 't1', 'assistant', 'assistant', 'Implemented feature alpha cleanly', null, 120, 0, fx.now - 30 * 60_000,
        JSON.stringify({ durationMs: 4210, usage: { inputTokens: 12400, outputTokens: 850, cacheReadTokens: 9000 }, contextTokens: 84000, exitCode: 0, failed: false, turnRetry: null, accountFatal: null, model: 'gemini-4-neon' }));
      ins.run('m-err', 'worker-a', 't2', 'assistant', 'error', 'Harness crash alpha', null, 40, 0, fx.now - 25 * 60_000,
        JSON.stringify({ durationMs: 1800, exitCode: 1, errorCode: 'harness_nonzero_exit' }));
      ins.run('m-int', 'worker-a', 't3', 'assistant', 'turn_interrupted', 'Interrupted mid-stream', null, 15, 0, fx.now - 20 * 60_000,
        JSON.stringify({ aborted: true }));
      ins.run('m-timeout', 'worker-a', 't4', 'assistant', 'assistant', 'Long running build alpha timed out', null, 50, 0, fx.now - 15 * 60_000,
        JSON.stringify({ durationMs: 30000, exitCode: 1, timedOut: true }));
      ins.run('m-retry', 'worker-b', 't5', 'assistant', 'delegate', 'Retried delegate turn', null, 30, 0, fx.now - 10 * 60_000,
        JSON.stringify({ turnRetry: { attempt: 1, reason: '429' }, durationMs: 900 }));
      ins.run('m-fatal', 'worker-b', 't6', 'assistant', 'assistant', 'Account quota fatal error', null, 20, 0, fx.now - 5 * 60_000,
        JSON.stringify({ accountFatal: { errorCode: 'HTTP_403', reason: 'quota' }, exitCode: 1 }));
      ins.run('m-corrupt', 'worker-a', 't7', 'tool', 'tool', 'Legacy tool row with broken JSON meta', null, 10, 0, fx.now - 2 * 60_000, '{corrupt-json');
      ins.run('m-old', 'worker-a', 't0', 'assistant', 'error', 'Ancient failure from last week', null, 10, 0, fx.now - 5 * day, JSON.stringify({ failed: true, exitCode: 1 }));
      rebuildAllSearchIndexesInTx(fx.kdb.raw);

      const kindRes = await runCtxMain(['log', '--all', '--kind', 'error,turn_interrupted', '--since', '24h', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.equal(kindRes.exitCode, 0, kindRes.stderr);
      const kindRows = JSON.parse(kindRes.stdout) as Array<Record<string, unknown>>;
      assert.deepEqual(kindRows.map((r) => r.id), ['m-int', 'm-err']);
      assert.equal('stats' in kindRows[0]!, false);
      assert.equal('_ext' in kindRows[0]!, false);

      const failedAll = await runCtxMain(['log', '--all', '--failed', '--since', '2h', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.equal(failedAll.exitCode, 0, failedAll.stderr);
      const failedRows = JSON.parse(failedAll.stdout) as Array<Record<string, unknown>>;
      assert.deepEqual(failedRows.map((r) => r.id), ['m-fatal', 'm-retry', 'm-timeout', 'm-int', 'm-err']);
      assert.equal('stats' in failedRows[0]!, false);

      const failedGrep = await runCtxMain(['log', '--actor', 'worker-a', '--failed', '--grep', 'alpha', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.deepEqual((JSON.parse(failedGrep.stdout) as Array<{ id: string }>).map((r) => r.id), ['m-timeout', 'm-err']);

      const sinceIso = await runCtxMain(['log', '--all', '--since', new Date(fx.now - 12 * 60_000).toISOString(), '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.deepEqual((JSON.parse(sinceIso.stdout) as Array<{ id: string }>).map((r) => r.id), ['m-corrupt', 'm-fatal', 'm-retry']);

      const sinceEpoch = await runCtxMain(['log', '--all', '--since', String(fx.now - 6 * 60_000), '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.deepEqual((JSON.parse(sinceEpoch.stdout) as Array<{ id: string }>).map((r) => r.id), ['m-corrupt', 'm-fatal']);

      const statsHuman = await runCtxMain(['log', '--actor', 'worker-a', '--since', '2h', '--stats'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.match(statsHuman.stdout, /m-ok\b.*\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} dur=4210ms in=12400 out=850 ctx=84000 exit=0\]/);
      assert.match(statsHuman.stdout, /m-timeout\b.*\[.*dur=30000ms exit=1 err=timeout\]/);
      assert.match(statsHuman.stdout, /m-corrupt\b.*\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/);

      const failedHuman = await runCtxMain(['log', '--all', '--failed', '--since', '2h'], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.match(failedHuman.stdout, /m-timeout\b.*\[.*exit=1 err=timeout\]/);
      assert.match(failedHuman.stdout, /m-fatal\b.*\[.*exit=1 err=HTTP_403 fatal=1\]/);
      assert.match(failedHuman.stdout, /m-retry\b.*\[.*dur=900ms retry=1\]/);

      const statsJson = await runCtxMain(['log', '--actor', 'worker-a', '--since', '2h', '--stats', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      const parsedStats = JSON.parse(statsJson.stdout) as Array<{ id: string; stats: Record<string, unknown> }>;
      const okRow = parsedStats.find((r) => r.id === 'm-ok')!;
      assert.equal(okRow.stats.durationMs, 4210);
      assert.equal(okRow.stats.inputTokens, 12400);
      assert.equal(okRow.stats.contextTokens, 84000);
      assert.equal(okRow.stats.exitCode, 0);
      assert.equal(okRow.stats.model, 'gemini-4-neon');
      const timeoutRow = parsedStats.find((r) => r.id === 'm-timeout')!;
      assert.equal(timeoutRow.stats.timedOut, true);
      assert.equal(timeoutRow.stats.errorCode, 'timeout');
      assert.equal(timeoutRow.stats.exitCode, 1);
      const corruptRow = parsedStats.find((r) => r.id === 'm-corrupt')!;
      assert.equal(corruptRow.stats.durationMs, null);
      assert.equal(corruptRow.stats.exitCode, null);

      for (const invalidSince of ['not-a-time', `${'9'.repeat(320)}d`]) {
        const badSince = await runCtxMain(['log', '--since', invalidSince], { env: fx.envFor('agent1'), cwd: fx.dir });
        assert.equal(badSince.exitCode, 1);
        assert.match(badSince.stderr, /Invalid --since value/);
      }

      ins.run('m-falsy-flags', 'worker-a', 't8', 'assistant', 'assistant', 'Healthy row with falsy literals', null, 10, 0, fx.now - 60_000,
        JSON.stringify({ exitCode: 0, failed: false, turnRetry: 0, accountFatal: 'false' }));
      ins.run('m-empty-flags', 'worker-a', 't9', 'assistant', 'assistant', 'Healthy row with empty string', null, 10, 0, fx.now - 55_000,
        JSON.stringify({ exitCode: 0, failed: false, turnRetry: '', accountFatal: false }));
      const failedAfterFalsy = await runCtxMain(['log', '--all', '--failed', '--since', '2h', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      const ids = (JSON.parse(failedAfterFalsy.stdout) as Array<{ id: string }>).map((r) => r.id);
      assert.ok(!ids.includes('m-falsy-flags'));
      assert.ok(!ids.includes('m-empty-flags'));
    } finally {
      await fx.close();
    }
  });

  it('auto-routes ctx inbox --actor/--from/--kind/--since to filtered history view with strict RBAC and CSV kinds', async () => {
    const fx = await seedFixture();
    try {
      const ins = fx.kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const hour = 3_600_000;
      const sOld = Number(ins.run('worker-a', 'proj-1', 'message', null, JSON.stringify({ body: 'Old msg 10h ago' }), fx.now - 10 * hour, null, fx.now - 9 * hour, fx.now - 10 * hour).lastInsertRowid);
      const sRecentSay = Number(ins.run('worker-a', 'proj-1', 'issue_say', 'I3605', JSON.stringify({ text: 'Recent review ping' }), fx.now - 30 * 60_000, null, fx.now - 29 * 60_000, fx.now - 30 * 60_000).lastInsertRowid);
      const sRecentDel = Number(ins.run('worker-a', 'agent1', 'delegate', 'I3605', JSON.stringify({ goal: 'Build Wave 6B' }), fx.now - 15 * 60_000, null, null, fx.now - 15 * 60_000).lastInsertRowid);
      const sWorkerB = Number(ins.run('worker-b', 'agent1', 'message', null, JSON.stringify({ body: 'SECRET_WORKER_B_MSG' }), fx.now - 10 * 60_000, null, null, fx.now - 10 * 60_000).lastInsertRowid);
      const sRootUser = Number(ins.run('agent1', 'user', 'message', null, JSON.stringify({ body: 'SECRET_OWNER_TO_ROOT' }), fx.now - 5 * 60_000, null, fx.now - 4 * 60_000, fx.now - 5 * 60_000).lastInsertRowid);
      const sProj1User = Number(ins.run('proj-1', 'user', 'message', null, JSON.stringify({ body: 'User note to proj-1' }), fx.now - 4 * 60_000, null, null, fx.now - 4 * 60_000).lastInsertRowid);

      const defaultInbox = await runCtxMain(['inbox', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      const defObj = JSON.parse(defaultInbox.stdout) as { queued: Array<{ seq: number }>; timed: unknown[] };
      assert.deepEqual(defObj.queued.map((q) => q.seq), [sRecentDel]);
      assert.deepEqual(defObj.timed, []);

      const autoActor = await runCtxMain(['inbox', '--actor', 'worker-a', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      const autoActorData = JSON.parse(autoActor.stdout) as { actor: string; items: Array<{ seq: number }> };
      assert.equal(autoActorData.actor, 'worker-a');
      assert.deepEqual(autoActorData.items.map((i) => i.seq), [sRecentDel, sRecentSay, sOld]);

      const csvKind = await runCtxMain(['inbox', '--actor', 'worker-a', '--kind', 'issue_say,delegate', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      const csvKindData = JSON.parse(csvKind.stdout) as { kind: string[]; items: Array<{ seq: number }> };
      assert.deepEqual(csvKindData.kind, ['issue_say', 'delegate']);
      assert.deepEqual(csvKindData.items.map((i) => i.seq), [sRecentDel, sRecentSay]);

      const fromSince = await runCtxMain(['inbox', '--from', 'proj-1', '--since', '2h', '--json'], { env: fx.envFor('agent1'), cwd: fx.dir });
      const fromSinceData = JSON.parse(fromSince.stdout) as { from: string; since: number; items: Array<{ seq: number }> };
      assert.equal(fromSinceData.from, 'proj-1');
      assert.equal(typeof fromSinceData.since, 'number');
      assert.deepEqual(fromSinceData.items.map((i) => i.seq), [sRecentSay]);

      const sinceOnly = await runCtxMain(['inbox', '--since', '2h', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      assert.deepEqual((JSON.parse(sinceOnly.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq), [sRecentDel, sRecentSay]);

      const workerReadB = await runCtxMain(['inbox', '--actor', 'worker-b', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      assert.deepEqual((JSON.parse(workerReadB.stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq), [sWorkerB]);

      const deniedActor = await runCtxMain(['inbox', '--actor', 'worker-b'], { env: fx.envFor('ghost-worker'), cwd: fx.dir });
      assert.equal(deniedActor.exitCode, 1);
      assert.match(deniedActor.stderr, /Permission denied/);
      assert.doesNotMatch(deniedActor.stdout + deniedActor.stderr, /SECRET_WORKER_B_MSG/);

      assert.deepEqual((JSON.parse((await runCtxMain(['inbox', '--from', 'agent1', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq), [sWorkerB, sRecentDel]);
      assert.deepEqual((JSON.parse((await runCtxMain(['inbox', '--from', 'agent1', '--json'], { env: fx.envFor('ghost-worker'), cwd: fx.dir })).stdout) as { items: unknown[] }).items, []);
      assert.deepEqual((JSON.parse((await runCtxMain(['inbox', '--from', 'user', '--json'], { env: fx.envFor('proj-1'), cwd: fx.dir })).stdout) as { items: Array<{ seq: number }> }).items.map((i) => i.seq), [sProj1User, sRootUser]);
      assert.deepEqual((JSON.parse((await runCtxMain(['inbox', '--from', 'user', '--json'], { env: fx.envFor('ghost-worker'), cwd: fx.dir })).stdout) as { items: unknown[] }).items, []);

      for (const badArgs of [['inbox', '--from', 'user', '--take'], ['inbox', '--kind', 'message', '--take']]) {
        const res = await runCtxMain(badArgs, { env: fx.envFor('agent1'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Cannot combine/);
      }
      for (const badActorArgs of [['inbox', '--actor='], ['inbox', '--actor', ''], ['inbox', '--actor', '   ']]) {
        const res = await runCtxMain(badActorArgs, { env: fx.envFor('agent1'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Missing value for --actor/);
      }
    } finally {
      await fx.close();
    }
  });

  it('appends actionable json_valid(<col>) = 1 hint when ctx sql hits malformed JSON', async () => {
    const fx = await seedFixture();
    try {
      fx.kdb.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('bad-meta-1', 'agent1', 'assistant', 'assistant', 'bad meta row', ?, '{not-valid-json')`).run(fx.now);
      fx.kdb.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('good-meta-1', 'agent1', 'assistant', 'assistant', 'good meta row', ?, '{"usage":{"inputTokens":42}}')`).run(fx.now + 1);

      const unguarded = await runCtxMain(['sql', `SELECT id, json_extract(meta, '$.usage.inputTokens') AS tok FROM messages_meta`], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.equal(unguarded.exitCode, 1);
      assert.match(unguarded.stderr, /malformed JSON/i);
      assert.ok(unguarded.stderr.includes('Hint: guard JSON SQL functions with "json_valid(<col>) = 1" before calling json_extract / json_type / json_array_length.'));

      const guarded = await runCtxMain(['sql', '--json', `SELECT id, json_extract(meta, '$.usage.inputTokens') AS tok FROM messages_meta WHERE json_valid(meta) = 1`], { env: fx.envFor('agent1'), cwd: fx.dir });
      assert.equal(guarded.exitCode, 0, guarded.stderr);
      assert.deepEqual((JSON.parse(guarded.stdout) as { rows: unknown[] }).rows, [{ id: 'good-meta-1', tok: 42 }]);
    } finally {
      await fx.close();
    }
  });

  it('preserves 100% re-export parity across decompressed CLI modules', () => {
    assert.equal(typeof contextMod.cmdNote, 'function');
    assert.equal(typeof contextMod.cmdCompact, 'function');
    assert.equal(typeof contextMod.cmdCat, 'function');
    assert.equal(typeof contextMod.cmdLog, 'function');
    assert.equal(typeof contextMod.cmdStatus, 'function');
    assert.equal(typeof contextMod.parseCatTarget, 'function');
    assert.equal(contextMod.DEFAULT_CAT_MAX_LINES, 120);

    assert.equal(typeof nodeDaemonMod.startNodeDaemon, 'function');
    assert.equal(typeof nodeDaemonMod.runNodeDaemon, 'function');
    assert.equal(typeof nodeDaemonMod.resolveLocalPaths, 'function');
    assert.equal(typeof nodeDaemonMod.LocalFsTurnTransportAdapter, 'function');
    assert.equal(typeof nodeDaemonMod.RemoteCasTurnTransportAdapter, 'function');

    assert.equal(typeof worktreeMod.expandBraceGlob, 'function');
    assert.equal(typeof worktreeMod.splitBraceAwareCsv, 'function');
    assert.equal(typeof worktreeMod.provisionActorWorktree, 'function');
    assert.equal(typeof worktreeMod.withProvisionedWorktree, 'function');
    assert.equal(typeof worktreeMod.lookupActorWorktreeMeta, 'function');
    assert.equal(typeof worktreeMod.cleanupActorWorktree, 'function');
    assert.equal(typeof worktreeMod.isManagedWorktreeBranch, 'function');

    assert.equal(typeof issueMod.cmdIssue, 'function');
    assert.equal(typeof issueMod.issueShow, 'function');
  });
});

describe('ctx wait list, ctx timers waits visibility, ctx ps filters, actionable hints & sql.ts exports', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-i3611-');
  afterEach(cleanup);

  async function seedWaitsFixture() {
    const now = Date.now();
    return createCliDbFixture({
      dir: makeDir(),
      actors: [
        ['root', 'root', 'Root', null, null, 'idle', 'agy-cli/gemini-4', '/tmp/example-workspace/root', null, now - 10_000],
        ['proj-1', 'worker', 'Platform', 'root', 'proj-1', 'idle', 'agy-cli/gemini-4', '/workspace/platform', 'coordinating wave 8', now - 20_000],
        ['proj-2', 'worker', 'Growth', 'root', 'proj-2', 'idle', 'claude/sonnet', '/workspace/growth', 'growth metrics', now - 30_000],
        ['worker-a', 'worker', 'Alpha Worker', 'proj-1', 'proj-1', 'running', 'delegate:agy', '/tmp/example-workspace/wt/alpha', 'implementing waits', now - 5 * 60_000],
        ['worker-a-sub', 'worker', 'Alpha Child', 'worker-a', 'proj-1', 'idle', 'delegate:codex', '/tmp/example-workspace/wt/alpha-sub', 'verifying cli', now - 5 * 3_600_000],
        ['worker-b', 'worker', 'Beta Worker', 'proj-1', 'proj-1', 'idle', 'delegate:claude', '/tmp/example-workspace/wt/beta', 'legacy batch job', now - 6 * 3_600_000],
        ['worker-p2', 'worker', 'Gamma Worker', 'proj-2', 'proj-2', 'idle', 'delegate:agy', '/tmp/example-workspace/wt/gamma', 'growth sync', now - 4 * 3_600_000],
        [RELEASE_CANARY_ACTOR_ID, 'worker', RELEASE_CANARY_ACTOR_ID, 'root', null, 'idle', 'mock/canary', '/tmp/example-workspace/canary', 'canary', now],
      ],
    });
  }

  it('supports ctx wait list / ls / --list / ps with status filters, limit, RBAC, and missing-table safety', async () => {
    const fx = await seedWaitsFixture();
    try {
      const insWait = fx.kdb.raw.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insWait.run('w-root-1', 'root', 'issue', 'I3611', null, 'review Wave 8B', 'waiting', fx.now - 10_000, null);
      insWait.run('w-root-fired', 'root', 'agent', 'worker-a', null, '', 'fired', fx.now - 60_000, fx.now - 30_000);
      insWait.run('w-proj1-1', 'proj-1', 'agent', 'worker-a', null, 'merge PR', 'waiting', fx.now - 20_000, null);
      insWait.run('w-wa-1', 'worker-a', 'until', null, fx.now + 3_600_000, 'check CI', 'waiting', fx.now - 30_000, null);
      insWait.run('w-wa-cancel', 'worker-a', 'owner', null, null, '', 'cancelled', fx.now - 90_000, null);
      insWait.run('w-wasub-1', 'worker-a-sub', 'issue', 'I3612', null, '', 'waiting', fx.now - 40_000, null);
      insWait.run('w-wb-1', 'worker-b', 'issue', 'I3613', null, 'secret-beta', 'waiting', fx.now - 50_000, null);
      insWait.run('w-p2-1', 'worker-p2', 'agent', 'proj-2', null, 'secret-p2', 'waiting', fx.now - 70_000, null);

      const rootDef = await runCtxMain(['wait', 'list', '--json'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(rootDef.exitCode, 0, rootDef.stderr);
      const rootDefData = JSON.parse(rootDef.stdout) as { actor: string | null; status: string; limit: number; waits: Array<{ id: string }> };
      assert.equal(rootDefData.actor, 'root');
      assert.equal(rootDefData.status, 'waiting');
      assert.equal(rootDefData.limit, 50);
      assert.deepEqual(rootDefData.waits.map((w) => w.id), ['w-root-1']);

      for (const args of [['wait', 'ls'], ['wait', '--list'], ['wait', 'ps']]) {
        const res = await runCtxMain(args, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 0, res.stderr);
        assert.match(res.stdout, /^w-root-1 · \[waiting\] · root waiting on issue:I3611 · since .* · next=review Wave 8B$/m);
      }

      assert.deepEqual((JSON.parse((await runCtxMain(['wait', '--json', 'list'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['w-root-1']);
      assert.deepEqual((JSON.parse((await runCtxMain(['wait', '--actor', 'worker-a', 'ls', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['w-wa-1']);

      const leadingReg = await runCtxMain(['wait', '--register-only', 'list'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(leadingReg.exitCode, 2);
      assert.match(leadingReg.stderr, /Unknown flag --register-only for "ctx wait list"/);

      const rootAllStatusData = JSON.parse((await runCtxMain(['wait', 'list', '--status', 'all', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { status: string; waits: Array<{ id: string }> };
      assert.equal(rootAllStatusData.status, 'all');
      assert.deepEqual(rootAllStatusData.waits.map((w) => w.id), ['w-root-1', 'w-root-fired']);

      const rootAllLimData = JSON.parse((await runCtxMain(['wait', 'list', '--all', '--limit', '2', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { actor: string | null; limit: number; waits: Array<{ id: string }> };
      assert.equal(rootAllLimData.actor, null);
      assert.equal(rootAllLimData.limit, 2);
      assert.deepEqual(rootAllLimData.waits.map((w) => w.id), ['w-root-1', 'w-proj1-1']);

      const expectedAllIds = ['w-root-1', 'w-proj1-1', 'w-wa-1', 'w-wasub-1', 'w-wb-1', 'w-p2-1'];
      for (const viewer of ['root', 'proj-1', 'worker-a']) {
        const res = await runCtxMain(['wait', 'list', '--all', '--json'], { env: fx.envFor(viewer), cwd: fx.dir });
        assert.deepEqual((JSON.parse(res.stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), expectedAllIds);
      }
      assert.deepEqual((JSON.parse((await runCtxMain(['wait', 'list', '--json'], { env: fx.envFor('proj-1'), cwd: fx.dir })).stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['w-proj1-1']);
      assert.deepEqual((JSON.parse((await runCtxMain(['wait', 'list', '--actor', 'worker-p2', '--json'], { env: fx.envFor('proj-1'), cwd: fx.dir })).stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['w-p2-1']);
      assert.deepEqual((JSON.parse((await runCtxMain(['wait', 'list', '--actor', 'worker-a-sub', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['w-wasub-1']);
      assert.deepEqual((JSON.parse((await runCtxMain(['wait', 'list', '--actor', 'worker-b', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout) as { waits: Array<{ id: string }> }).waits.map((w) => w.id), ['w-wb-1']);

      assert.deepEqual((JSON.parse((await runCtxMain(['wait', 'list', '--all', '--json'], { env: fx.envFor('ghost-worker'), cwd: fx.dir })).stdout) as { waits: unknown[] }).waits, []);
      const ghostDenied = await runCtxMain(['wait', 'list', '--actor', 'worker-b'], { env: fx.envFor('ghost-worker'), cwd: fx.dir });
      assert.equal(ghostDenied.exitCode, 1);
      assert.match(ghostDenied.stderr, /Permission denied/);
      assert.doesNotMatch(ghostDenied.stdout + ghostDenied.stderr, /secret-beta/);

      const waHuman = await runCtxMain(['wait', 'list'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      assert.match(waHuman.stdout, /^w-wa-1 · \[waiting\] · worker-a waiting on until:\d{4}-\d{2}-\d{2} \d{2}:\d{2} · since .* · next=check CI$/m);
      assert.equal((await runCtxMain(['wait', 'list'], { env: fx.envFor('proj-2'), cwd: fx.dir })).stdout.trim(), 'no active waits');
      assert.equal((await runCtxMain(['wait', 'list', '--status', 'fired'], { env: fx.envFor('proj-2'), cwd: fx.dir })).stdout.trim(), '(no matching waits)');

      for (const [badArgs, wantExit] of [
        [['wait', 'list', '--status', 'bogus'], 1], [['wait', 'list', '--actor'], 1], [['wait', 'list', '--limit', '0'], 2],
        [['wait', 'list', '--limit', '501'], 2], [['wait', 'list', '--limit', '10abc'], 2], [['wait', 'list', '-l', '5x'], 2], [['wait', 'list', '--bogus'], 2],
      ] as Array<[string[], number]>) {
        assert.equal((await runCtxMain(badArgs, { env: fx.envFor('root'), cwd: fx.dir })).exitCode, wantExit);
      }
    } finally {
      await fx.close();
    }

    const minDir = makeDir('leaf-i3611-min-');
    const minDbPath = path.join(minDir, 'state.db');
    const minDb = new DatabaseSync(minDbPath);
    minDb.exec(`
      CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT, project_id TEXT, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, target_actor_id TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, payload TEXT NOT NULL DEFAULT '{}', deliver_at INTEGER NOT NULL, dedup_key TEXT, drained_at INTEGER, created_at INTEGER NOT NULL);
      INSERT INTO actors VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', 1);
    `);
    minDb.close();
    const minEnv = cleanCtxTestEnv({ LEAF_STATE_DB: minDbPath, LEAF_ACTOR_ID: 'root' });
    assert.deepEqual(JSON.parse((await runCtxMain(['wait', 'list', '--all', '--json'], { env: minEnv, cwd: minDir })).stdout).waits, []);
    assert.deepEqual(JSON.parse((await runCtxMain(['ps', '--timers', '--all', '--json'], { env: minEnv, cwd: minDir })).stdout), { timers: [], waits: [] });
  });

  it('shows active actor_waits in ctx ps --timers [--all] [--json] while preserving empty and timer-only output', async () => {
    const fx = await seedWaitsFixture();
    try {
      assert.equal((await runCtxMain(['ps', '--timers'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout.trim(), 'no pending timers');
      assert.deepEqual(JSON.parse((await runCtxMain(['ps', '--timers', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout), { timers: [], waits: [] });

      fx.kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, drained_at, created_at) VALUES ('worker-a', 'root', 'message', '{"body":"ping later"}', ?, 'k-ping', NULL, ?)`).run(fx.now + 3_600_000, fx.now);
      const timerOnlyTxt = await runCtxMain(['ps', '--timers'], { env: fx.envFor('worker-a'), cwd: fx.dir });
      assert.match(timerOnlyTxt.stdout, /root -> worker-a .* key=k-ping · ping later/);
      assert.doesNotMatch(timerOnlyTxt.stdout, /^waits:/m);

      const insWait = fx.kdb.raw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      insWait.run('wt-p1', 'proj-1', 'issue', 'I3611', null, 'finish wave', 'waiting', fx.now - 5_000, null);
      insWait.run('wt-p1-fired', 'proj-1', 'issue', 'I3600', null, '', 'fired', fx.now - 10_000, fx.now - 4_000);
      insWait.run('wt-wa', 'worker-a', 'agent', 'worker-a-sub', null, 'collect tests', 'waiting', fx.now - 3_000, null);
      insWait.run('wt-p2', 'worker-p2', 'issue', 'I9999', null, 'other project', 'waiting', fx.now - 2_000, null);

      assert.match((await runCtxMain(['ps', '--timers'], { env: fx.envFor('proj-1'), cwd: fx.dir })).stdout.trim(), /^timers: none\nwaits:\nwt-p1 · \[waiting\] · proj-1 waiting on issue:I3611 .* · next=finish wave$/);
      assert.match((await runCtxMain(['ps', '--timers'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout, /root -> worker-a .* ping later\nwaits:\nwt-wa · \[waiting\] · worker-a waiting on agent:worker-a-sub/);

      const bothData = JSON.parse((await runCtxMain(['ps', '--timers', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout) as { timers: Array<{ key?: string }>; waits: Array<{ id: string }> };
      assert.equal(bothData.timers.length, 1);
      assert.equal(bothData.timers[0].key, 'k-ping');
      assert.deepEqual(bothData.waits.map((w) => w.id), ['wt-wa']);

      fx.kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, drained_at, created_at) VALUES ('worker-a-sub', 'worker-a', 'message', '{"body":"child timer"}', ?, 'k-wa-sub', NULL, ?)`).run(fx.now + 4_000_000, fx.now);
      fx.kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, drained_at, created_at) VALUES ('worker-p2', 'proj-2', 'message', '{"body":"secret p2 timer"}', ?, 'k-p2-secret', NULL, ?)`).run(fx.now + 5_000_000, fx.now);

      for (const viewer of ['worker-a', 'proj-1', 'root']) {
        const parsed = JSON.parse((await runCtxMain(['ps', '--timers', '--all', '--json'], { env: fx.envFor(viewer), cwd: fx.dir })).stdout) as { timers: Array<{ key?: string }>; waits: Array<{ id: string }> };
        assert.deepEqual(parsed.timers.map((t) => t.key), ['k-ping', 'k-wa-sub', 'k-p2-secret']);
        assert.deepEqual(parsed.waits.map((w) => w.id), ['wt-p2', 'wt-wa', 'wt-p1']);
        assert.ok(!parsed.waits.some((w) => w.id === 'wt-p1-fired'));
      }
      assert.deepEqual((JSON.parse((await runCtxMain(['inbox', '--all', '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout) as { timed: Array<{ key?: string }> }).timed.map((t) => t.key), ['k-ping', 'k-wa-sub', 'k-p2-secret']);
      assert.deepEqual(JSON.parse((await runCtxMain(['ps', '--timers', '--all', '--json'], { env: fx.envFor('ghost-worker'), cwd: fx.dir })).stdout), { timers: [], waits: [] });
      assert.deepEqual((JSON.parse((await runCtxMain(['inbox', '--all', '--json'], { env: fx.envFor('ghost-worker'), cwd: fx.dir })).stdout) as { timed: unknown[] }).timed, []);
    } finally {
      await fx.close();
    }
  });

  it('filters ctx ps by --parent, --grep, --since, disables collapse, and applies --limit AFTER filtering', async () => {
    const fx = await seedWaitsFixture();
    try {
      const byParent = await runCtxMain(['ps', '--parent', 'proj-1'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(byParent.exitCode, 0, byParent.stderr);
      assert.match(byParent.stdout, /\bworker-a\b/);
      assert.match(byParent.stdout, /\bworker-b\b/);
      assert.doesNotMatch(byParent.stdout, /\bworker-a-sub\b/);
      assert.doesNotMatch(byParent.stdout, /\bworker-p2\b/);
      assert.doesNotMatch(byParent.stdout, /pass --all/);

      for (const [needle, expectedIds] of [['ALPHA', ['worker-a', 'worker-a-sub']], ['BATCH JOB', ['worker-b']], ['CODEX', ['worker-a-sub']], ['/tmp/example-workspace/wt/gamma', ['worker-p2']]] as const) {
        const res = await runCtxMain(['ps', '--grep', needle, '--json'], { env: fx.envFor('root'), cwd: fx.dir });
        assert.deepEqual((JSON.parse(res.stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id).sort(), [...expectedIds].sort());
      }

      assert.deepEqual((JSON.parse((await runCtxMain(['ps', '--since', '1h', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id), ['root', 'proj-1', 'proj-2', 'worker-a']);
      assert.deepEqual((JSON.parse((await runCtxMain(['ps', '--since', new Date(fx.now - 25_000).toISOString(), '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id), ['root', 'proj-1']);
      assert.deepEqual((JSON.parse((await runCtxMain(['ps', '--parent', 'proj-2', '--limit', '1', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id), ['worker-p2']);
      assert.deepEqual((JSON.parse((await runCtxMain(['ps', '--grep', 'worker', '--limit', '2', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { actors: Array<{ id: string }> }).actors.map((a) => a.id), ['worker-a', 'worker-p2']);

      for (const badArgs of [['ps', '--parent'], ['ps', '--parent='], ['ps', '--grep'], ['ps', '--grep', '   '], ['ps', '--since'], ['ps', '--since', 'not-a-duration']]) {
        assert.equal((await runCtxMain(badArgs, { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 1);
      }
    } finally {
      await fx.close();
    }
  });

  it('appends actionable self-healing hints on ctx delegate misuse, and sql-error-hints, and preserves sql.ts exports', async () => {
    const fx = await seedWaitsFixture();
    try {
      for (const conflictArgs of [
        ['delegate', 'agy', 'positional goal', '-m', 'inline goal'],
        ['delegate', 'agy', 'positional goal', '--body', 'inline goal'],
        ['delegate', 'agy', 'positional goal', '--file', '-'],
      ]) {
        const res = await runCtxMain(conflictArgs, { env: fx.envFor('root'), cwd: fx.dir, stdin: 'stdin goal' });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Cannot combine/i);
      }

      for (const missingCliArgs of [['delegate', 'Fix bug X in worker'], ['delegate', '--worktree', 'Fix bug X']]) {
        const res = await runCtxMain(missingCliArgs, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /note: pass <cli> such as "agy" before "goal"/);
      }

      assert.match((await runCtxMain(['sql', 'SELECT bogus FROM actors'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Tip: prefer native CLI — actors: "ctx ps \[--parent\/--grep\/--since\/--status\]"\./);
      assert.match((await runCtxMain(['sql', 'SELECT bogus FROM actor_waits'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Tip: prefer native CLI — actor_waits: "ctx wait list"\./);
      assert.match((await runCtxMain(['sql', 'SELECT m.bogus FROM messages_meta m JOIN inbox i ON i.target_actor_id = m.actor_id'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Tip: prefer native CLI — messages_meta: "ctx log \[--kind\/--failed\/--since\/--stats\]", inbox: "ctx inbox \[--history\/--from\/--since\/--kind\]"\./);

      const tblAlias = await runCtxMain(['sql', 'SELECT * FROM waits'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(tblAlias.exitCode, 1);
      assert.match(tblAlias.stderr, /Hint: available tables:/);
      assert.match(tblAlias.stderr, /Tip: prefer native CLI — actor_waits: "ctx wait list"\./);

      assert.match((await runCtxMain(['sql', 'SELECT nonexistent_col FROM issues'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Tip: prefer native CLI — issues: "ctx issue list"\./);
      assert.doesNotMatch((await runCtxMain(['sql', 'SELECT * FROM totally_unknown_xyz'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Tip: prefer native CLI/);

      assert.equal(sqlMod.DEFAULT_SQL_ROW_LIMIT, 200);
      assert.equal(sqlMod.MAX_SQL_ROW_LIMIT, 10_000);
      assert.equal(typeof sqlMod.formatSqlTable, 'function');
      assert.equal(typeof sqlMod.cmdSql, 'function');
    } finally {
      await fx.close();
    }
  });
});

describe('orthogonal ctx verbs, true subtraction, and empirical CLI friction fixes', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-i3626-');
  afterEach(cleanup);

  const createHarness = () =>
    createCliDbFixture({
      dir: makeDir(),
      withServer: true,
      actors: [
        ['root', 'root', 'Root', null, null, 'idle', 'agy-cli/gemini-4'],
        ['proj-1', 'worker', 'Platform', 'root', 'proj-1', 'idle', 'agy-cli/gemini-4'],
        ['proj-2', 'worker', 'Growth', 'root', 'proj-2', 'idle', 'agy-cli/gemini-4'],
        ['worker-a', 'worker', 'Worker A', 'proj-1', 'proj-1', 'idle', 'delegate:agy'],
        ['worker-b', 'worker', 'Worker B', 'proj-2', 'proj-2', 'idle', 'delegate:agy'],
      ],
    });

  it('documents strictly 15 canonical verbs in HELP_TEXT, rejects removed legacy aliases, and deletes dead state.ts/sql-guard.ts/bg.ts/policy.ts', async () => {
    const canonicalVerbs = [...OSS_CORE_CTX_VERBS, ...HOST_OPS_CTX_VERBS];
    assert.equal(canonicalVerbs.length, 15);
    assert.deepEqual([...canonicalVerbs].sort(), [
      'show', 'status', 'ps', 'log', 'search', 'sql',
      'post', 'inbox', 'wait', 'issue', 'note', 'compact', 'cancel',
      'delegate', 'actor',
    ].sort());

    assert.equal(fs.existsSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/ctx/commands/state.ts')), false);
    assert.equal(fs.existsSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/ctx/commands/project.ts')), false);
    assert.equal(fs.existsSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/ctx/commands/sql-guard.ts')), false);
    assert.equal(fs.existsSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/ctx/commands/bg.ts')), false);
    assert.equal(fs.existsSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../src/ctx/commands/policy.ts')), false);

    const help = await runCtxMain(['--help'], { env: cleanCtxTestEnv() });
    assert.equal(help.exitCode, 0, help.stderr);
    for (const verb of canonicalVerbs) assert.match(help.stdout, new RegExp(`\\b${verb}\\b`));
    for (const demoted of ['memory', 'overview', 'cat', 'timers', 'hold', 'resume', 'kill', 'project', 'bg', 'diag', 'policy', 'spawn', 'fork', 'root', 'merge', 'friction']) {
      assert.doesNotMatch(help.stdout, new RegExp(`^\\s+${demoted}\\b`, 'm'));
    }

    assert.equal((await runCtxMain(['actor', '--help'], { env: cleanCtxTestEnv() })).exitCode, 0);
    assert.equal((await runCtxMain(['cat', '--help'], { env: cleanCtxTestEnv() })).exitCode, 2);
    assert.equal((await runCtxMain(['timers', '--help'], { env: cleanCtxTestEnv() })).exitCode, 2);
  });

  it('routes consolidated Path 2 verbs cleanly and keeps default ctx ps / --timers / --waits free of execd UDS probes', async () => {
    const fx = await createHarness();
    const probeSock = path.join(fx.dir, 'execd-probe.sock');
    let execdConnections = 0;
    const bgRpcOps: string[] = [];

    const mockExecd = net.createServer((sock) => {
      execdConnections += 1;
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; method: string; params?: { taskId?: string; byMs?: number } };
            bgRpcOps.push(req.method);
            if (req.method === 'bg.list') {
              sock.write(`${JSON.stringify({ id: req.id, ok: true, result: { tasks: [] } })}\n`);
            } else if (req.method === 'bg.extend') {
              sock.write(`${JSON.stringify({
                id: req.id, ok: true,
                result: {
                  taskId: req.params?.taskId ?? 'bg-1', actorId: 'root', status: 'running', command: 'sleep 60', cwd: fx.dir, pid: 1234,
                  elapsedMs: 1000, startedAt: fx.now - 1000, finishedAt: null, notifyAt: fx.now + (req.params?.byMs ?? 900_000),
                  notifyAfterMs: 900_000, renewalCount: 1, exitCode: null, signal: null, stdoutTail: '', stderrTail: '', stdoutBytes: 0, stderrBytes: 0, outputTruncated: false,
                },
              })}\n`);
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => mockExecd.listen(probeSock, resolve));

    try {
      const envWithExecd = fx.envFor('root', { LEAF_EXECD_SOCK: probeSock });
      for (const args of [['ps', '--json'], ['ps', '--timers', '--json'], ['ps', '--waits', '--json'], ['ps', '--timers', '--waits', '--json']]) {
        assert.equal((await runCtxMain(args, { env: envWithExecd, cwd: fx.dir })).exitCode, 0);
      }
      assert.equal(execdConnections, 0);

      for (const conflictArgs of [['ps', '--timers', '--bg'], ['ps', '--waits', '--bg'], ['ps', '--timers', '--waits', '--bg']]) {
        const res = await runCtxMain(conflictArgs, { env: envWithExecd, cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Cannot combine --bg with --timers or --waits/);
      }

      assert.equal((await runCtxMain(['ps', '--bg', '--json'], { env: envWithExecd, cwd: fx.dir })).exitCode, 0);
      assert.equal(execdConnections, 1);
      assert.deepEqual(bgRpcOps, ['bg.list']);

      const waitExtend = await runCtxMain(['wait', 'extend', 'bg-99', '--by', '15m', '--json'], { env: envWithExecd, cwd: fx.dir });
      assert.equal(waitExtend.exitCode, 0, waitExtend.stderr);
      assert.equal(JSON.parse(waitExtend.stdout).taskId, 'bg-99');
      assert.deepEqual(bgRpcOps, ['bg.list', 'bg.extend']);

      assert.equal((await runCtxMain(['note', 'friction', 'add', '--kind', 'cli_wall', '--summary', 'i3626 friction check', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      assert.match((await runCtxMain(['note', 'friction', 'list', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout, /i3626 friction check/);

      assert.equal(JSON.parse((await runCtxMain(['actor', 'hold', 'worker-a', '--reason', 'maintenance', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout).status, 'held');
      assert.equal(JSON.parse((await runCtxMain(['actor', 'resume', 'worker-a', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout).status, 'idle');

      for (const actor of ['proj-1', 'worker-a']) {
        const denied = await runCtxMain(['actor', 'hold', 'worker-b'], { env: fx.envFor(actor), cwd: fx.dir });
        assert.equal(denied.exitCode, 1);
        assert.match(denied.stderr, /PERMISSION_DENIED/i);
      }

      const retiredProj = await runCtxMain(['project', '--help'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(retiredProj.exitCode, 2);
      assert.match(retiredProj.stderr, /Unknown ctx command: project/i);

      assert.match((await runCtxMain(['status', '--help'], { env: fx.envFor('root'), cwd: fx.dir })).stdout, /ctx status --diag/);
    } finally {
      await new Promise<void>((resolve) => mockExecd.close(() => resolve()));
      await fx.close();
    }
  });

  it('fixes ctx show bugs: structured entity before -n, forwards --comments/--full to issueShow, --full on cat, and 3-part inbox:<actor>:<seq> with RBAC', async () => {
    const fx = await createHarness();
    try {
      fx.db.raw
        .prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, meta) VALUES ('I625', 625, 'Audit issue', 'Detailed issue body', 'doing', 1, 'root', 'root', ?, ?, '{}')`)
        .run(fx.now, fx.now);
      for (let i = 1; i <= 5; i += 1) {
        assert.equal((await runCtxMain(['issue', 'say', 'I625', '-m', `Comment number ${i}`, '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      }

      assert.match((await runCtxMain(['show', 'I625', '-n'], { env: fx.envFor('root'), cwd: fx.dir })).stdout, /I625 \[doing\] P1: Audit issue/);

      const showIssueFlags = await runCtxMain(['show', 'I625', '--comments', '2', '--full'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.match(showIssueFlags.stdout, /assignee=root created_by=root parent=-/);
      assert.match(showIssueFlags.stdout, /Comment number 4/);
      assert.match(showIssueFlags.stdout, /Comment number 5/);
      assert.doesNotMatch(showIssueFlags.stdout, /Comment number 1/);

      putTrace(fx.db, fx.tracesDir, 'tool-big-1', Array.from({ length: 160 }, (_, idx) => `row-${idx + 1}`).join('\n'), { pinned: true });
      const showFull = await runCtxMain(['show', 'tool-big-1', '--full'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.ok(showFull.stdout.includes('row-160'));
      assert.doesNotMatch(showFull.stdout, /truncated:/);
      assert.equal((await runCtxMain(['show', 'tool-big-1#L2-L4', '-n'], { env: fx.envFor('root'), cwd: fx.dir })).stdout.trim(), '2: row-2\n3: row-3\n4: row-4');

      const insInbox = fx.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at) VALUES (?, ?, 'message', ?, ?, NULL, ?)`);
      const seqA = Number(insInbox.run('worker-a', 'proj-1', JSON.stringify({ body: 'Hello worker A' }), fx.now, fx.now).lastInsertRowid);
      const seqB = Number(insInbox.run('worker-b', 'proj-2', JSON.stringify({ body: 'TOP SECRET B' }), fx.now, fx.now).lastInsertRowid);

      assert.match((await runCtxMain(['show', `inbox:worker-a:${seqA}`, '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout, /Hello worker A/);
      const mismatch3Part = await runCtxMain(['show', `inbox:proj-1:${seqA}`], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(mismatch3Part.exitCode, 1);
      assert.match(mismatch3Part.stderr, /Inbox entry not found/);
      assert.match((await runCtxMain(['show', `inbox:worker-b:${seqB}`, '--json'], { env: fx.envFor('worker-a'), cwd: fx.dir })).stdout, /TOP SECRET B/);

      const unregisteredProbe = await runCtxMain(['show', `inbox:worker-b:${seqB}`], { env: fx.envFor('ghost-worker'), cwd: fx.dir });
      assert.equal(unregisteredProbe.exitCode, 1);
      assert.match(unregisteredProbe.stderr, /Permission denied/i);
      assert.doesNotMatch(unregisteredProbe.stdout + unregisteredProbe.stderr, /TOP SECRET B/);
    } finally {
      await fx.close();
    }
  });

  it('fixes ctx note mistyped subcommand corruption, delegate --file/-m, inbox --limit, post --when +45s/in 2m, and LEAF_PI_AI_PATH scrub', async () => {
    const fx = await createHarness();
    try {
      for (const badNoteArgs of [
        ['note', 'show', 'note89'], ['note', 'get', 'note89'], ['note', 'view', 'note89', 'extra'], ['note', 'cat', 'note89'],
        ['note', 'read', 'note89'], ['note', 'inspect', 'note89'], ['note', 'create', 'my', 'note'], ['note', 'add', 'something'],
        ['note', 'delete', 'note89'], ['note', 'drop', 'note89'], ['note', 'rm', 'note89'], ['note', 'remove', 'note89'],
      ]) {
        const res = await runCtxMain(badNoteArgs, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Unknown note subcommand/);
      }
      assert.equal(Number((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE kind = 'note'`).get() as { c: number }).c), 0);
      assert.equal((await runCtxMain(['note', '-m', 'show note89 was intentionally saved', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);

      fx.db.raw.prepare(`INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES ('I3626', 3626, 'Orthogonal verbs test', 'doing', 2, ?, ?)`).run(fx.now, fx.now);
      const goalFile = path.join(fx.dir, 'goal.txt');
      fs.writeFileSync(goalFile, 'Goal from file with `backticks` and $VARS', 'utf8');

      for (const [id, flags] of [['del-stdin-1', ['--file', '-']], ['del-implicit', []]] as const) {
        assert.equal((await runCtxMain(['delegate', 'agy', '--issue', 'I3626', ...flags, '--id', id, '--json'], { env: fx.envFor('root'), cwd: fx.dir, stdin: 'Goal from stdin with `code`' })).exitCode, 0);
        assert.equal(JSON.parse((fx.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = ?`).get(id) as { payload: string }).payload).goal, 'Goal from stdin with `code`');
      }

      assert.equal((await runCtxMain(['delegate', 'agy', '--issue', 'I3626', '--file', goalFile, '--id', 'del-file-1', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      assert.equal(JSON.parse((fx.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'del-file-1'`).get() as { payload: string }).payload).goal, 'Goal from file with `backticks` and $VARS');

      assert.equal((await runCtxMain(['delegate', 'agy', '--issue', 'I3626', '-m', 'Goal via -m', '--id', 'del-m-1', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      assert.equal(JSON.parse((fx.db.raw.prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'del-m-1'`).get() as { payload: string }).payload).goal, 'Goal via -m');

      const delConflict = await runCtxMain(['delegate', 'agy', 'Positional goal', '--file', goalFile], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(delConflict.exitCode, 1);
      assert.match(delConflict.stderr, /Cannot combine/i);

      const pWt = parseWorktreeCommandArgs(['agy', '--worktree', 'Fix bug'], { booleanFlags: ['isolate', 'read-only'] });
      assert.equal(pWt.flags.get('worktree'), true);
      assert.deepEqual(pWt.positionals, ['agy', 'Fix bug']);

      const insInbox = fx.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at) VALUES (?, 'root', 'message', ?, ?, NULL, ?)`);
      for (let i = 1; i <= 5; i += 1) {
        insInbox.run('root', JSON.stringify({ body: `msg-${i}` }), fx.now - 1000 + i, fx.now);
        insInbox.run('worker-a', JSON.stringify({ body: `timer-${i}` }), fx.now + 60_000 * i, fx.now);
      }
      assert.equal((JSON.parse((await runCtxMain(['inbox', '--limit', '2', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { queued: unknown[] }).queued.length, 2);
      const allLimData = JSON.parse((await runCtxMain(['inbox', '--all', '--limit', '3', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { queued: unknown[]; timed: unknown[] };
      assert.equal(allLimData.queued.length, 3);
      assert.equal(allLimData.timed.length, 3);
      assert.equal((await runCtxMain(['inbox', '--limit', '0'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 2);

      const baseNow = 1_700_000_000_000;
      assert.equal(parsePostWhenTime('+45s', baseNow), baseNow + 45_000);
      assert.equal(parsePostWhenTime('in 45s', baseNow), baseNow + 45_000);
      assert.equal(parsePostWhenTime('+2m', baseNow), baseNow + 120_000);
      assert.equal(parsePostWhenTime('in 2m', baseNow), baseNow + 120_000);
      assert.equal(parsePostWhenTime('+1h', baseNow), baseNow + 3_600_000);

      assert.ok(JSON.parse((await runCtxMain(['post', '--to', 'worker-a', '--body', 'Check soon', '--when', '+45s', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout).posted.inboxSeq > 0);

      const scrubbed = scrubLiveLeafEnv({
        PATH: '/usr/bin', LEAF_PI_AI_PATH: '/custom/pi-ai/dist/index.js', LEAF_STATE_DB: '/live/state.db',
        LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock', LEAF_CTX_PROXY_SOCK: '/tmp/leaf-ctx-proxy-1002/p.sock', LEAF_ACTOR_ID: 'agent1',
      });
      assert.equal(scrubbed.LEAF_PI_AI_PATH, '/custom/pi-ai/dist/index.js');
      assert.equal(scrubbed.LEAF_STATE_DB, undefined);
      assert.equal(scrubbed.LEAF_KERNEL_SOCK, undefined);
      assert.equal(scrubbed.LEAF_CTX_PROXY_SOCK, undefined);
      assert.equal(scrubbed.LEAF_ACTOR_ID, undefined);
    } finally {
      await fx.close();
    }
  });

  it('fails closed on extra worktree/goal positionals, --worktree=<glob>, ctx note flags/positionals with -m, ctx ps --timers=true, and ctx actor hold --off unknown flags', async () => {
    const fx = await createHarness();
    try {
      for (const badWorktreeArgs of [['delegate', 'agy', 'Fix bug', '--worktree', 'src/**']]) {
        const res = await runCtxMain(badWorktreeArgs, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Unexpected extra positional argument "src\/\*\*".*--worktree-glob <GLOB>/);
      }
      for (const badEqArgs of [['delegate', 'agy', 'Fix bug', '--worktree=src/**']]) {
        const res = await runCtxMain(badEqArgs, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Flag --worktree takes no glob value; use --worktree --worktree-glob <GLOB>/);
      }

      const beforeNoteCount = Number((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE kind = 'note'`).get() as { c: number }).c);
      assert.match((await runCtxMain(['note', '--bogus', '-m', 'text'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Unknown flag --bogus for "ctx note"/);
      assert.match((await runCtxMain(['note', 'create', '-m', 'text'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Unknown note subcommand "create"/);
      assert.match((await runCtxMain(['note', 'delete', 'note1', '-m', 'reason'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Unknown note subcommand "delete"/);
      assert.match((await runCtxMain(['note', 'stray-token', '-m', 'text'], { env: fx.envFor('root'), cwd: fx.dir })).stderr, /Unexpected positional argument "stray-token"/);
      assert.equal(Number((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE kind = 'note'`).get() as { c: number }).c), beforeNoteCount);

      assert.equal((await runCtxMain(['ps', '--timers=true', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      assert.equal((await runCtxMain(['ps', '--waits=true', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);

      const holdOffBogus = await runCtxMain(['actor', 'hold', 'worker-a', '--off', '--bogus'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(holdOffBogus.exitCode, 2);
      assert.match(holdOffBogus.stderr, /Unknown flag --bogus for "ctx actor hold"/);
    } finally {
      await fx.close();
    }
  });
});

describe('CLI bug regressions (reopen, gateway URL, sql-guard AS alias, show flags, limit parsing, delegate allowlist & friction parity)', () => {
  const { makeDir, cleanup } = createTempDirTracker('leaf-i3656-');
  afterEach(cleanup);

  const createFixture = (withServer = false) =>
    createCliDbFixture({
      dir: makeDir(),
      withServer,
      actors: [
        ['root', 'root', 'Root', null, null, 'idle', 'agy-cli/gemini-4'],
        ['worker-1', 'worker', 'Worker One', 'root', null, 'idle', 'delegate:agy'],
      ],
    });

  it('ctx issue reopen --assignee none --reason posts to root (never literal "none") and clears assigneeId', async () => {
    const fx = await createFixture(true);
    try {
      const created = await runCtxMain(['issue', 'create', '--title', 'Reopen target', '--assignee', 'worker-1', '--json'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      assert.equal((await runCtxMain(['issue', 'close', issueId, '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      assert.equal((await runCtxMain(['issue', 'reopen', issueId, '--assignee', 'none', '--reason', 'needs fresh owner', '--json'], { env: fx.envFor('worker-1'), cwd: fx.dir })).exitCode, 0);

      const issueRow = fx.kdb.raw.prepare('SELECT status, assignee_id FROM issues WHERE id = ?').get(issueId) as { status: string; assignee_id: string | null };
      assert.equal(issueRow.status, 'todo');
      assert.equal(issueRow.assignee_id, null);

      const inboxRows = fx.kdb.raw.prepare('SELECT target_actor_id, sender_id, payload FROM inbox WHERE ref_id = ?').all(issueId) as Array<{ target_actor_id: string; sender_id: string; payload: string }>;
      assert.equal(inboxRows.length, 1);
      assert.equal(inboxRows[0]!.target_actor_id, 'root');
      assert.notEqual(inboxRows[0]!.target_actor_id, 'none');
      assert.equal(inboxRows[0]!.sender_id, 'worker-1');
      assert.match(inboxRows[0]!.payload, /Reopened: needs fresh owner/);
    } finally {
      await fx.close();
    }
  });

  it('DEFAULT_LOCAL_GATEWAY_URL and resolveGatewayUrl default to canonical http://127.0.0.1:3140', () => {
    assert.equal(DEFAULT_LOCAL_GATEWAY_URL, 'http://127.0.0.1:3140');
    assert.equal(resolveGatewayUrl(undefined, {}), 'http://127.0.0.1:3140');
    assert.equal(resolveGatewayUrl(undefined, { LEAF_GATEWAY_PORT: '8791' }), 'http://127.0.0.1:8791');
    assert.equal(resolveGatewayUrl('http://127.0.0.1:9100', {}), 'http://127.0.0.1:9100');
  });

  it('ctx sql allows write-keyword tokens legitimately after AS while natively blocking all writes, CTE write heads, PRAGMA=, ATTACH, LOAD_EXTENSION, and multi-statements', async () => {
    const fx = await createFixture(false);
    try {
      const execRes = await runCtxMain(
        ['sql', '--json', "SELECT release.id AS release, release.status AS rollback, 'ok' AS replace FROM actors AS release WHERE release.id = 'root'"],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(execRes.exitCode, 0, execRes.stderr);
      assert.deepEqual((JSON.parse(execRes.stdout) as { rows: unknown[] }).rows, [{ release: 'root', rollback: 'idle', replace: 'ok' }]);

      for (const q of [
        "DELETE FROM actors WHERE id = 'worker-1'", "UPDATE actors SET status = 'killed'",
        "INSERT INTO actors (id, kind, name, updated_at) VALUES ('x', 'worker', 'x', 0)", 'DROP TABLE actors',
        "ATTACH DATABASE ':memory:' AS evil", 'PRAGMA query_only = OFF',
        "SELECT load_extension('/tmp/evil.so')",
        'WITH c AS (SELECT id AS release FROM actors) DELETE FROM actors',
        "WITH c AS (SELECT id AS commit FROM actors) UPDATE actors SET status = 'killed'",
        "WITH c AS (SELECT 1) INSERT INTO actors (id, kind, name, updated_at) VALUES ('x', 'worker', 'x', 0)",
        'WITH c AS DELETE FROM actors SELECT 1', 'SELECT id AS release FROM actors; DROP TABLE actors',
        'SELECT id AS release FROM actors; SELECT 1', "SELECT 1 AS update actors SET status = 'killed'",
        "SELECT 1 AS attach DATABASE ':memory:'", 'RELEASE sp1', 'COMMIT',
      ]) {
        const res = await runCtxMain(['sql', q], { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1, `must strictly block: ${q}`);
        assert.match(res.stderr, /ctx error:/);
      }
    } finally {
      await fx.close();
    }
  });

  it('cmdShow validates unknown flags upfront on issues/actors/inbox and preserves non-NotFound errors from cmdCat fallback', async () => {
    const fx = await createFixture(false);
    try {
      fx.kdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta) VALUES ('I50', 50, 'Show flag check', 'body text', 'todo', 2, ?, ?, '{}')`).run(fx.now, fx.now);
      const seq = Number(fx.kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES ('root', 'worker-1', 'message', '{"body":"hello"}', ?, ?)`).run(fx.now, fx.now).lastInsertRowid);
      fx.kdb.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta) VALUES ('note-show-1', 'root', NULL, 'assistant', 'note', 'line1\nline2\nline3', NULL, 10, ?, '{"content":"line1\\nline2\\nline3"}')`).run(fx.now);

      for (const target of ['I50', 'root', `inbox:${seq}`, 'note-show-1']) {
        const res = await runCtxMain(['show', target, '--bogus'], { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 2);
        assert.match(res.stderr, /Unknown flag --bogus for "ctx show"/);
      }

      const badRange = await runCtxMain(['show', 'note-show-1', '--lines', 'not-a-range'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(badRange.exitCode, 2);
      assert.match(badRange.stderr, /Invalid line range/i);
      assert.doesNotMatch(badRange.stderr, /Not found: note-show-1/);

      const reversedRange = await runCtxMain(['show', 'note-show-1', '--lines', '10-2'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(reversedRange.exitCode, 2);
      assert.match(reversedRange.stderr, /Invalid line range bounds/i);
      assert.doesNotMatch(reversedRange.stderr, /Not found: note-show-1/);

      const badCatFlag = await runCtxMain(['show', 'note-show-1', '--comments', '5'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(badCatFlag.exitCode, 2);
      assert.match(badCatFlag.stderr, /Unknown flag --comments for "ctx show"/);
      assert.doesNotMatch(badCatFlag.stderr, /Not found: note-show-1/);

      const genuineMissing = await runCtxMain(['show', 'definitely-missing-id'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(genuineMissing.exitCode, 1);
      assert.match(genuineMissing.stderr, /Not found: definitely-missing-id/);
    } finally {
      await fx.close();
    }
  });

  it('parsePositiveLimitFlag strictly rejects bare/non-digit/0/negative/over-max limits across log, issue list, and note list', async () => {
    assert.equal(parsePositiveLimitFlag(parseCliArgs([]).flags, 'limit', { defaultValue: 50, max: 500 }), 50);
    assert.equal(parsePositiveLimitFlag(parseCliArgs(['--limit', '25']).flags, 'limit', { max: 500 }), 25);
    assert.equal(parsePositiveLimitFlag(parseCliArgs(['-l', '12']).flags, 'limit', { aliases: ['l'], max: 500 }), 12);
    assert.equal(parsePositiveLimitFlag(parseCliArgs([]).flags, 'limit', { max: 500 }), undefined);

    for (const [argv, errRe] of [
      [['--limit'], /Missing value for --limit/], [['--limit='], /Missing value for --limit/],
      [['--limit=-1'], /Invalid --limit value/], [['--limit', '0'], /Invalid --limit value/],
      [['--limit', 'abc'], /Invalid --limit value/], [['--limit', '10abc'], /Invalid --limit value/],
      [['--limit', '1.5'], /Invalid --limit value/], [['--limit', '501'], /Invalid --limit value/],
    ] as const) {
      assert.throws(() => parsePositiveLimitFlag(parseCliArgs([...argv]).flags, 'limit', { aliases: ['l'], max: 500 }), errRe);
    }

    const fx = await createFixture(true);
    try {
      const insMsg = fx.kdb.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, created_at, meta) VALUES (?, 'root', NULL, 'assistant', 'note', ?, NULL, 5, ?, '{}')`);
      const insIssue = fx.kdb.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta) VALUES (?, ?, ?, '', 'todo', 2, ?, ?, '{}')`);
      for (let i = 1; i <= 5; i += 1) {
        insMsg.run(`note-${i}`, `note summary ${i}`, fx.now + i);
        insIssue.run(`I${i}`, i, `Issue ${i}`, fx.now + i, fx.now + i);
      }

      for (const cmd of [['log'], ['issue', 'list'], ['note', 'list']]) {
        for (const bad of [['--limit'], ['--limit=-1'], ['--limit', '0'], ['--limit', 'abc'], ['--limit', '501'], ['-l', '-1']]) {
          const res = await runCtxMain([...cmd, ...bad], { env: fx.envFor('root'), cwd: fx.dir });
          assert.equal(res.exitCode, 2);
          assert.match(res.stderr, /(?:Missing value for|Invalid) --limit/i);
        }
        assert.equal((await runCtxMain([...cmd, '--limit', '2', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).exitCode, 0);
      }
    } finally {
      await fx.close();
    }
  });

  it('cmdDelegate enforces strict flag allowlist and suggests --name when --label is passed', async () => {
    const fx = await createFixture(false);
    try {
      for (const badFlag of ['--async', '--detach', '--bogus']) {
        const res = await runCtxMain(['delegate', 'agy', badFlag, 'implement feature'], { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, new RegExp(`Unknown flag ${badFlag} for "ctx delegate"`));
      }
      const labelRes = await runCtxMain(['delegate', 'agy', '--label', 'my-worker', 'implement feature'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(labelRes.exitCode, 1);
      assert.match(labelRes.stderr, /Unknown flag --label for "ctx delegate"/);
      assert.match(labelRes.stderr, /did you mean --name\?/);
    } finally {
      await fx.close();
    }
  });

  it('ctx issue say supports --message and implicit piped stdin; ctx ps --timers --waits combines output while rejecting --bg combos', async () => {
    const fx = await createFixture(true);
    try {
      const created = await runCtxMain(['issue', 'create', '--title', 'Say parity issue', '--assignee', 'worker-1', '--json'], { env: fx.envFor('root'), cwd: fx.dir });
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      assert.equal((JSON.parse((await runCtxMain(['issue', 'say', issueId, '--message', 'Update via --message flag', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { text: string }).text, 'Update via --message flag');
      assert.equal((JSON.parse((await runCtxMain(['issue', 'say', issueId, '--json'], { env: fx.envFor('root'), cwd: fx.dir, stdin: 'Update via implicit piped stdin\n' })).stdout) as { text: string }).text, 'Update via implicit piped stdin\n');

      fx.kdb.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, drained_at, created_at) VALUES ('root', 'root', 'message', '{"body":"check release"}', ?, 'k-rel', NULL, ?)`).run(fx.now + 3_600_000, fx.now);
      fx.kdb.raw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES ('wait-i3656-1', 'root', 'issue', ?, NULL, 'verify merge', 'waiting', ?, NULL)`).run(issueId, fx.now - 1000);

      const parsed = JSON.parse((await runCtxMain(['ps', '--timers', '--waits', '--json'], { env: fx.envFor('root'), cwd: fx.dir })).stdout) as { timers: Array<{ key?: string }>; waits: Array<{ id: string }> };
      assert.equal(parsed.timers.length, 1);
      assert.equal(parsed.timers[0]!.key, 'k-rel');
      assert.equal(parsed.waits.length, 1);
      assert.equal(parsed.waits[0]!.id, 'wait-i3656-1');

      const combinedHuman = await runCtxMain(['ps', '--timers', '--waits'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.match(combinedHuman.stdout, /key=k-rel/);
      assert.match(combinedHuman.stdout, /waits:/);
      assert.match(combinedHuman.stdout, /wait-i3656-1/);

      for (const bad of [['ps', '--bg', '--timers'], ['ps', '--bg', '--waits'], ['ps', '--timers', '--waits', '--bg']]) {
        const res = await runCtxMain(bad, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1);
        assert.match(res.stderr, /Cannot combine --bg with --timers or --waits/);
      }
    } finally {
      await fx.close();
    }
  });
});

describe('ctx CLI boundary flag validation, silent-drop guards, and dead-command cuts', () => {
  const { makeDir: makeFlagTmpDir, cleanup: cleanupFlagTmpDirs } = createTempDirTracker('leaf-ctx-flags-');
  afterEach(cleanupFlagTmpDirs);

  async function createFlagFixture(withCmdExec = false) {
    const dir = makeFlagTmpDir();
    return startCtxKernel({
      dir,
      serverOptions: {
        groupCommitMs: 2,
        ...(withCmdExec
          ? {
              commandExecutor: {
                exec: async () => ({ signal: null, exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false, killed: false }),
              },
            }
          : {}),
      },
      actors: [
        { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gemini-4-neon', workDir: dir },
        { id: 'worker-a', kind: 'worker', name: 'WorkerA', parentId: 'root', projectId: null, status: 'idle', model: 'gemini-4-neon', workDir: dir },
      ],
    });
  }

  it('rejects lost scalar arguments and blank write inputs before mutation', async () => {
    const fx = await createFlagFixture(true);
    try {
      const run = (args: string[]) => runCtxMain(args, {
        env: fx.envFor(), cwd: fx.dir, stdin: 'piped text',
      });
      const created = await run(['issue', 'create', 'original', '--json']);
      assert.equal(created.exitCode, 0, created.stderr);
      const { id } = JSON.parse(created.stdout);
      const cases: [string[], RegExp][] = [
        [['issue', 'say', id, 'hello', '--reply-to', '--reply-to', 'inbox:1'], /Missing value for --reply-to/],
        [['issue', 'set', id, '--defer-until='], /Missing value for --defer-until/],
        [['issue', 'reopen', id, '--assignee='], /Missing value for --assignee/],
        [['issue', 'say', id, ''], /Missing message text/],
        [['issue', 'create', 'test', '--num', '1', '--num', '2'], /Duplicate --num/],
        [['issue', 'close', id, '--summary', ' '], /Empty close result/],
        [['note', '--file', '--file', '-'], /Missing path for --file/],
        [['post', '--to', 'worker-a', '  '], /empty message body/i],
        [['post', '--to', 'worker-a', '-m', 'test', '--when', '1h', '--when', '2h'], /Duplicate --when/],
        [['actor', 'set', 'worker-a', '--status', 'one', '--status', 'two'], /Duplicate --status/],
        [['delegate', 'agy', 'test', '--issue', id, '--issue', 'I99999'], /Duplicate --issue/],
      ];
      for (const [args, error] of cases) {
        const result = await run(args);
        assert.notEqual(result.exitCode, 0, args.join(' '));
        assert.match(result.stderr, error, args.join(' ') + ' ' + result.stderr);
      }
      const shown = await run(['issue', 'show', id, '--json']);
      assert.equal(shown.exitCode, 0, shown.stderr);
      const issue = JSON.parse(shown.stdout);
      assert.equal(issue.status, 'todo');
    } finally {
      await fx.close();
    }
  });

  it('fixes a917cf7e regressions: actor hold --off=false, ps sibling =false flags, wait --list=true/false, and 6 =false guards', async () => {
    const fx = await createFlagFixture(true);
    try {
      putTrace(fx.kdb, fx.tracesDir, 'tool-reg-1', 'alpha\nbeta\ngamma\n', { pinned: true });
      const created = await runCtxMain(
        ['issue', 'create', '--title', 'Test regression issue', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      const holdOffFalse = await runCtxMain(
        ['actor', 'hold', 'worker-a', '--off=false', '--reason', 'maint', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(holdOffFalse.exitCode, 0, holdOffFalse.stderr);
      assert.equal((JSON.parse(holdOffFalse.stdout) as { status: string }).status, 'held');

      const holdOffTrue = await runCtxMain(
        ['actor', 'hold', 'worker-a', '--off=true', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(holdOffTrue.exitCode, 0, holdOffTrue.stderr);
      assert.equal((JSON.parse(holdOffTrue.stdout) as { status: string }).status, 'idle');

      for (const argv of [
        ['ps', '--timers', '--bg=false', '--waits=false', '--json'],
        ['ps', '--waits', '--bg=false', '--timers=false', '--json'],
        ['ps', '--timers=false', '--waits=false', '--bg=false', '--json'],
        ['ps', '--bg', '--timers=false', '--waits=false', '--help'],
      ]) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 0, `expected exit 0 for ctx ${argv.join(' ')}: ${res.stderr}`);
      }
      const psBgSiblings = await runCtxMain(
        ['ps', '--bg', '--timers=false', '--waits=false'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.doesNotMatch(psBgSiblings.stderr, /Unknown flag/i);

      for (const argv of [
        ['wait', '--list=true', '--json'],
        ['wait', '--list=1', '--json'],
      ]) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 0, `expected exit 0 for ctx ${argv.join(' ')}: ${res.stderr}`);
        assert.ok(Array.isArray((JSON.parse(res.stdout) as { waits: unknown[] }).waits));
      }
      const waitListFalse = await runCtxMain(
        ['wait', 'worker-a', '--list=false', '--register-only', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(waitListFalse.exitCode, 0, waitListFalse.stderr);
      assert.equal((JSON.parse(waitListFalse.stdout) as { status: string }).status, 'waiting');

      const legalFalseInvocations: string[][] = [
        ['post', '--waits', 'worker-a', '--end=false', '--json'],
        ['status', '--summary=false', '--refresh=false', '--json'],
        ['search', 'Test', '--scope', 'issues', '--word=false', '--ignore-case=false', '--all-workspaces=false', '--json'],
        ['sql', '--tables', '--full=false', '--no-truncate=false', '--json'],
        ['sql', '--schema', '--full=false', '--no-truncate=false', '--json'],
        ['show', 'worker-a', '--full=false', '--all=false', '--number=false', '--json'],
        ['show', issueId, '--all=false', '--json'],
      ];
      for (const argv of legalFalseInvocations) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 0, `expected exit 0 for ctx ${argv.join(' ')}: ${res.stderr}`);
      }
    } finally {
      await fx.close();
    }
  });

  it('strictly rejects invalid boolean values, empty/comma worktree globs, invalid issue close reasons, and fixes sql --schema=false', async () => {
    const fx = await createFlagFixture(true);
    try {
      const makeIssue = async (title: string): Promise<string> => {
        const res = await runCtxMain(['issue', 'create', '--title', title, '--json'], {
          env: fx.envFor('root'),
          cwd: fx.dir,
        });
        assert.equal(res.exitCode, 0, res.stderr);
        return (JSON.parse(res.stdout) as { id: string }).id;
      };
      const i1 = await makeIssue('Close upper not_planned');
      const i2 = await makeIssue('Close upper cancelled');
      const i3 = await makeIssue('Close upper completed');
      const i4 = await makeIssue('Close invalid reason');

      const invalidBools: Array<[string[], RegExp]> = [
        [['delegate', 'agy', 'goal', '--worktree=yes'], /Flag --worktree takes no glob value/i],
        [['actor', 'kill', 'worker-a', '--keep-worktree=yes'], /Invalid boolean value "yes" for --keep-worktree/i],
        [['actor', 'hold', 'worker-a', '--off=yes'], /Invalid boolean value "yes" for --off/i],
        [['ps', '--bg', '--timers=yes'], /Invalid boolean value "yes" for --timers/i],
        [['wait', '--list=yes'], /Invalid boolean value "yes" for --list/i],
        [['wait', 'worker-a', '--list=yes', '--register-only'], /Invalid boolean value "yes" for --list/i],
        [['status', '--diag=yes'], /Invalid boolean value "yes" for --diag/i],
        [['issue', 'create', '--title', 'X', '--quiet=yes'], /Invalid boolean value "yes" for --quiet/i],
        [['issue', 'close', i4, '--cancel=yes'], /Invalid boolean value "yes" for --cancel/i],
      ];
      for (const [argv, errRe] of invalidBools) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        const wantExit = argv[0] === 'delegate' ? 1 : 2;
        assert.equal(res.exitCode, wantExit, `expected exit ${wantExit} for ctx ${argv.join(' ')}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }

      for (const argv of [
        ['delegate', 'agy', 'goal', '--worktree-glob', ' , '],
        ['delegate', 'agy', 'goal', '--worktree-glob', ',,,'],
        ['delegate', 'agy', 'goal', '--write-scope', ' , '],
      ]) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.equal(res.exitCode, 1, `expected exit 1 for ctx ${argv.join(' ')}`);
        assert.match(res.stderr, /Invalid --(?:worktree-glob|write-scope) value/i, res.stderr);
      }
      await assert.rejects(
        () =>
          worktreeMod.provisionActorWorktree({
            actorId: 'w-bad-glob',
            sourceDir: fx.dir,
            rawWorktreeFlag: undefined,
            worktreeGlobFlag: ' , ',
            env: fx.envFor('root'),
          }),
        /Invalid --worktree-glob value/i,
      );
      await assert.rejects(
        () =>
          worktreeMod.provisionActorWorktree({
            actorId: 'w-bad-scope',
            sourceDir: fx.dir,
            rawWorktreeFlag: undefined,
            writeScopeFlag: ' , ',
            env: fx.envFor('root'),
          }),
        /Invalid --write-scope value/i,
      );

      const closeNotPlanned = await runCtxMain(
        ['issue', 'close', i1, '--reason', 'NOT_PLANNED', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(closeNotPlanned.exitCode, 0, closeNotPlanned.stderr);
      const closeNotPlannedJson = JSON.parse(closeNotPlanned.stdout) as { status: string; closeReason: string };
      assert.equal(closeNotPlannedJson.status, 'cancelled');
      assert.equal(closeNotPlannedJson.closeReason, 'not_planned');

      const closeCancelled = await runCtxMain(
        ['issue', 'close', i2, '--reason', 'CANCELLED', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(closeCancelled.exitCode, 0, closeCancelled.stderr);
      assert.equal((JSON.parse(closeCancelled.stdout) as { status: string }).status, 'cancelled');

      const closeCompleted = await runCtxMain(
        ['issue', 'close', i3, '--reason', 'COMPLETED', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(closeCompleted.exitCode, 0, closeCompleted.stderr);
      const closeCompletedJson = JSON.parse(closeCompleted.stdout) as { status: string; closeReason: string };
      assert.equal(closeCompletedJson.status, 'done');
      assert.equal(closeCompletedJson.closeReason, 'completed');

      const closeInvalid = await runCtxMain(
        ['issue', 'close', i4, '--reason', 'not_a_real_reason'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(closeInvalid.exitCode, 1);
      assert.match(closeInvalid.stderr, /Invalid --reason/i);

      const sqlSchemaFalseQuery = await runCtxMain(
        ['sql', 'SELECT 1 AS ok', '--schema=false', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(sqlSchemaFalseQuery.exitCode, 0, sqlSchemaFalseQuery.stderr);
      assert.deepEqual((JSON.parse(sqlSchemaFalseQuery.stdout) as { rows: unknown[] }).rows, [{ ok: 1 }]);

      const sqlSchemaFalseTables = await runCtxMain(
        ['sql', '--tables', '--schema=false', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(sqlSchemaFalseTables.exitCode, 0, sqlSchemaFalseTables.stderr);
      assert.ok(Array.isArray((JSON.parse(sqlSchemaFalseTables.stdout) as { tables: unknown[] }).tables));

      const sqlSchemaFalseAlone = await runCtxMain(
        ['sql', '--schema=false'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(sqlSchemaFalseAlone.exitCode, 1);
      assert.match(sqlSchemaFalseAlone.stderr, /Missing SQL query/i);

      const sqlSchemaTrue = await runCtxMain(
        ['sql', '--schema=true', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(sqlSchemaTrue.exitCode, 0, sqlSchemaTrue.stderr);
      assert.ok((JSON.parse(sqlSchemaTrue.stdout) as { count: number }).count > 0);
    } finally {
      await fx.close();
    }
  });

  it('rejects extra positionals, dangling multi-value flags, empty CSVs, non-positive diag --timeout, and formats short unknown flags cleanly', async () => {
    const fx = await createFlagFixture(true);
    try {
      putTrace(fx.kdb, fx.tracesDir, 'tool-reg-2', 'line1\nline2\n', { pinned: true });
      const created = await runCtxMain(['issue', 'create', '--title', 'CSV guard issue', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      const rejected: Array<[string[], RegExp]> = [
        [['show', 'worker-a', 'extra'], /Not found: extra/i],
        [['ps', 'extra'], /Unexpected argument "extra" for "ctx ps"/i],
        [['actor', 'list', 'extra'], /Unexpected argument "extra" for "ctx ps"/i],
        [['log', 'extra'], /Unexpected argument "extra" for "ctx log"/i],
        [['ps', '--status', 'running', '--status'], /Invalid --status value/i],
        [['ps', '--status', '--status', 'running'], /Invalid --status value/i],
        [['wait', 'list', '--status', 'waiting', '--status'], /Invalid --status value/i],
        [['post', '--to', 'worker-a', '--to', '-m', 'hi'], /Missing value for --to/i],
        [['search', 'foo', '--glob', '*.ts', '--glob'], /Missing value for --glob/i],
        [['search', 'foo', '--path', fx.dir, '--path'], /Missing value for --path/i],
        [['search', 'foo', '--path', ''], /Missing value for --path/i],
        [['search', 'foo', '--glob', ''], /Missing value for --glob/i],
        [['search', 'foo', '--scope', ',,,'], /Invalid --scope value/i],
        [['issue', 'set', issueId, '--add-blocker', ',,,'], /Missing value for --add-blocker/i],
        [['note', '-m', 'hello', '--sources', ',,,'], /Missing value for --sources/i],
        [['compact', '-m', 'hello', '--sources', ',,,'], /Missing value for --sources/i],
        [['status', '--diag', '--timeout', '0'], /Invalid --timeout value \(0\)/i],
        [['status', '--diag', '--timeout', '-500'], /Invalid --timeout value \(-500\)/i],
        [['status', '--diag', '--timeout=-500'], /Invalid --timeout value \(-500\)/i],
        [['search', 'foo', '-z'], /Unknown flag -z for "ctx search"/],
        [['sql', 'SELECT 1', '-z'], /Unknown flag -z for "ctx sql"/],
      ];

      for (const [argv, errRe] of rejected) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.ok(res.exitCode === 1 || res.exitCode === 2, `expected exit 1|2 for ctx ${argv.join(' ')}, got ${res.exitCode}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }
    } finally {
      await fx.close();
    }
  });

  it('keeps wait subcommand lexing in sync on negative integers, rejects dangling limits/flags, and merges repeated worktree scopes', async () => {
    const fx = await createFlagFixture(true);
    try {
      const created = await runCtxMain(['issue', 'create', '--title', 'Dangling flag check', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      const waitNegActor = await runCtxMain(
        ['wait', '--actor', '-10', 'list', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(waitNegActor.exitCode, 0, waitNegActor.stderr);
      assert.equal((JSON.parse(waitNegActor.stdout) as { actor: string }).actor, '-10');

      const waitNegLimit = await runCtxMain(
        ['wait', '--limit', '-10', 'list', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(waitNegLimit.exitCode, 2);
      assert.match(JSON.parse(waitNegLimit.stderr).error, /Invalid --limit value "-10"/i);

      const waitNegExtend = await runCtxMain(
        ['wait', '--limit', '-10', 'extend', 'bg-1'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(waitNegExtend.exitCode, 2);
      assert.match(waitNegExtend.stderr, /Unknown flag --limit/i);

      const danglingCases: Array<[string[], RegExp]> = [
        [['ps', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['wait', 'list', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['inbox', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['inbox', '--history', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['log', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['issue', 'list', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['note', 'list', '--limit', '--limit', '5', '--json'], /Missing value for --limit/i],
        [['post', '--to', 'worker-a', '--when', '--when', '10m', '-m', 'hi'], /Missing or empty --when/i],
        [['wait', 'list', '--actor', '--actor', 'worker-a', '--json'], /Missing value for --actor/i],
        [['ps', '--parent', '--parent', 'proj-a', '--json'], /Missing value for --parent/i],
        [['ps', '--grep', '--grep', 'worker', '--json'], /Missing value for --grep/i],
        [['show', issueId, '--comments', '--comments', '5', '--json'], /Missing value for --comments/i],
      ];
      for (const [argv, errRe] of danglingCases) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.ok(res.exitCode === 1 || res.exitCode === 2, `expected exit 1|2 for ctx ${argv.join(' ')}, got ${res.exitCode}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }

      const repoDir = makeFlagTmpDir('leaf-wt-repo-');
      const wtBaseDir = makeFlagTmpDir('leaf-wt-base-');
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n');
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });

      const ctxEnv = {
        stateDbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.sockPath,
        actorId: 'root',
        cwd: repoDir,
        rawEnv: { ...fx.envFor('root'), LEAF_WORKTREE_BASE_DIR: wtBaseDir },
      };
      const realWtBaseDir = fs.realpathSync(wtBaseDir);

      const parsedMultiGlob = parseWorktreeCommandArgs([
        'agy', 'goal', '--worktree-glob', 'packages/cli/**', '--worktree-glob', 'packages/store/**',
      ]);
      const globMeta = await worktreeMod.withProvisionedWorktree(
        'w-multi-glob',
        repoDir,
        parsedMultiGlob,
        ctxEnv,
        async (_workDir, wt) => wt,
      );
      assert.ok(globMeta);
      assert.ok(
        fs.realpathSync(globMeta.worktreePath).startsWith(`${realWtBaseDir}${path.sep}`),
        `expected worktree under ${realWtBaseDir}, got ${globMeta.worktreePath}`,
      );
      assert.deepEqual(globMeta.writeScope, ['packages/cli/**', 'packages/store/**']);
      await worktreeMod.cleanupActorWorktree(globMeta, { deleteBranch: true, forceDeleteBranch: true });

      const parsedMultiScope = parseWorktreeCommandArgs([
        'agy', 'goal', '--write-scope', 'packages/cli/**', '--write-scope', 'packages/kernel/**',
      ]);
      const scopeMeta = await worktreeMod.withProvisionedWorktree(
        'w-multi-scope',
        repoDir,
        parsedMultiScope,
        ctxEnv,
        async (_workDir, wt) => wt,
      );
      assert.ok(scopeMeta);
      assert.deepEqual(scopeMeta.writeScope, ['packages/cli/**', 'packages/kernel/**']);
      await worktreeMod.cleanupActorWorktree(scopeMeta, { deleteBranch: true, forceDeleteBranch: true });

      await assert.rejects(
        () =>
          worktreeMod.withProvisionedWorktree(
            'w-dangling-glob',
            repoDir,
            parseCliArgs(['--worktree-glob', '--worktree-glob', 'packages/cli/**']),
            ctxEnv,
            async (_workDir, wt) => wt,
          ),
        /Missing value for --worktree-glob/i,
      );
      await assert.rejects(
        () =>
          worktreeMod.withProvisionedWorktree(
            'w-empty-earlier-glob',
            repoDir,
            parseCliArgs(['--worktree-glob', ' , ', '--worktree-glob', 'packages/cli/**']),
            ctxEnv,
            async (_workDir, wt) => wt,
          ),
        /Invalid --worktree-glob value/i,
      );
    } finally {
      await fx.close();
    }
  });

  it('validates ctx post silent-drop combinations while preserving valid posts and waits', async () => {
    const fx = await createFlagFixture();
    try {
      const rejected: Array<[string[], RegExp]> = [
        [['post', '--to', 'worker-a', '-m', 'hi', '--next', 'follow up'], /--next requires --waits/i],
        [['post', '--waits', 'worker-a', '--when', '5m'], /--when require --to/i],
        [['post', '--waits', 'worker-a', '--key', 'k1'], /--key require --to/i],
        [['post', '--waits', 'worker-a', '--read', 'now'], /--read require --to/i],
        [['post', '--waits', 'worker-a', '--end'], /--end require --to/i],
        [['post', '--waits', 'worker-a', '-m', 'dropped body'], /-m require --to/i],
        [['post', '--waits', 'worker-a', 'dropped positional'], /Unexpected message text/i],
        [['post', '--to', 'worker-a', '--body', 'a', '-m', 'b'], /Conflicting message body flags/i],
        [['post', '--to', 'worker-a', '-m', 'a', 'extra text'], /Cannot combine -m with positional text/i],
        [['post', '--to', 'worker-a', '-m', 'hi', '--bogus'], /Unknown flag --bogus for "ctx post"/i],
        [['post', '--to', 'worker-a', '-m', 'hi', '--read'], /Missing value for --read/i],
      ];
      for (const [argv, errRe] of rejected) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.ok(res.exitCode === 1 || res.exitCode === 2, `expected exit 1|2 for ctx ${argv.join(' ')}, got ${res.exitCode}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }

      const okKeyImmediate = await runCtxMain(
        ['post', '--to', 'worker-a', '--key', 'dedup-1', '-m', 'hello', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okKeyImmediate.exitCode, 0, okKeyImmediate.stderr);

      const okWaitOnly = await runCtxMain(
        ['post', '--waits', 'worker-a', '--next', 'check result', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okWaitOnly.exitCode, 0, okWaitOnly.stderr);

      const okCombined = await runCtxMain(
        ['post', '--to', 'worker-a', '--waits', 'worker-a', '--next', 'review', '--end', '-m', 'go', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okCombined.exitCode, 0, okCombined.stderr);
    } finally {
      await fx.close();
    }
  });

  it('validates ctx issue silent-drop combinations while preserving valid issue operations', async () => {
    const fx = await createFlagFixture();
    try {
      const created = await runCtxMain(
        ['issue', 'create', '--title', 'Base issue', '--assignee', 'worker-a', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      const rejected: Array<[string[], RegExp]> = [
        [['issue', 'create', '--title', 'A', 'extra title'], /Cannot combine --title\/-t with positional title text/i],
        [['issue', 'create', '--title', 'A', '--participants', 'root', '--cc', 'worker-a'], /Conflicting flags: --participants and --cc/i],
        [['issue', 'create', '--title', 'A', '--body', 'x', '-m', 'y'], /Conflicting issue body flags/i],
        [['issue', 'create', '--title', 'A', '--assignee'], /Missing value for --assignee/i],
        [['issue', 'list', '--all', '--status', 'todo'], /Cannot combine --all with --status/i],
        [['issue', 'list', '--assignee'], /Missing value for --assignee/i],
        [['issue', 'set', issueId, '--participants', 'root', '--add-participant', 'worker-a'], /Cannot combine --participants with --add-participant/i],
        [['issue', 'set', issueId, '--participants', 'root', '--remove-participant', 'worker-a'], /Cannot combine --participants with --add-participant or --remove-participant/i],
        [['issue', 'set', issueId, '--add-blocker', 'I99', '--blocked-by', 'I98'], /Conflicting flags: --add-blocker and --blocked-by/i],
        [['issue', 'set', issueId, '--title', 'New', '--status'], /Missing value for --status/i],
        [['issue', 'say', issueId, '-m', 'a', '--text', 'b'], /Conflicting comment text flags/i],
        [['issue', 'say', issueId, '-m', 'a', 'extra'], /Cannot combine -m with positional text/i],
        [['issue', 'close', issueId, '--cancel', '--reason', 'completed'], /Cannot combine --cancel with --reason/i],
        [['issue', 'close', issueId, '--reason'], /Missing value for --reason/i],
        [['issue', 'reopen', issueId, '--to', 'todo', '--status', 'doing'], /Conflicting flags: --to and --status/i],
      ];
      for (const [argv, errRe] of rejected) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.ok(res.exitCode === 1 || res.exitCode === 2, `expected exit 1|2 for ctx ${argv.join(' ')}, got ${res.exitCode}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }

      const okPosTitle = await runCtxMain(
        ['issue', 'create', 'Positional title', '-m', 'Body text', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okPosTitle.exitCode, 0, okPosTitle.stderr);

      const okCancelReason = await runCtxMain(
        ['issue', 'close', issueId, '--cancel', '--reason', 'obsolete', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okCancelReason.exitCode, 0, okCancelReason.stderr);
      assert.equal((JSON.parse(okCancelReason.stdout) as { status: string }).status, 'cancelled');
    } finally {
      await fx.close();
    }
  });

  it('validates ctx delegate and ctx actor silent-drop combinations', async () => {
    const fx = await createFlagFixture();
    try {
      await fx.client.request({
        op: 'issue.create',
        issue: { id: 'I3708', num: 3708, title: 'Silent drop test issue', status: 'doing', assigneeId: 'root' },
      });
      const rejected: Array<[string[], RegExp]> = [
        [['delegate', 'agy', 'goal', '--issue', 'I3708', '--read-only'], /Unknown flag --read-only for "ctx delegate"/i],
        [['delegate', 'agy', 'goal', '--issue', 'I3708', '--branch', 'leaf/custom'], /--branch require --worktree/i],
        [['delegate', 'agy', 'goal', '--issue', 'I3708', '--worktree-dir', '/tmp/wt'], /--worktree-dir require --worktree/i],
        [['delegate', 'agy', 'goal', '--issue', 'I3708', '--worktree-glob', 'packages/cli/**', '--write-scope', 'packages/kernel/**'], /Cannot combine --worktree-glob and --write-scope/i],
        [['actor', 'kill', 'worker-a', '--keep-worktree', '--delete-branch'], /Cannot combine --keep-worktree with --delete-branch/i],
        [['actor', 'kill', 'worker-a', '--bogus'], /Unknown flag --bogus for "ctx actor kill"/i],
        [['actor', 'hold', 'worker-a', '--off', '--reason', 'ignored'], /Cannot combine --off with --reason/i],
        [['actor', 'resume', 'worker-a', '--reason', 'ignored'], /Unknown flag --reason for "ctx actor resume"/i],
        [['actor', 'set', 'root', '--status', 'a', '--status-line', 'b'], /Conflicting flags: --status and --status-line/i],
        [['actor', 'set', 'root', '--bogus', '1'], /Unknown flag --bogus for "ctx actor set"/i],
        [['actor', 'create', 'NewProj', '--description', 'desc'], /Subcommand "ctx actor create" has been retired/i],
        [['actor', 'move', 'worker-a', '--to', 'root'], /Subcommand "ctx actor move" has been retired/i],
        [['project', 'hold', 'ProjA'], /Unknown ctx command: project/i],
        [['project', 'create', 'NewProj', '--description', 'desc'], /Unknown ctx command: project/i],
      ];
      for (const [argv, errRe] of rejected) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.ok(res.exitCode === 1 || res.exitCode === 2, `expected exit 1|2 for ctx ${argv.join(' ')}, got ${res.exitCode}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }

      const okSetDashD = await runCtxMain(
        ['actor', 'set', 'root', '-d', 'Updated via -d', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okSetDashD.exitCode, 0, okSetDashD.stderr);
      assert.equal(
        (JSON.parse(okSetDashD.stdout) as { description: string }).description,
        'Updated via -d',
      );
    } finally {
      await fx.close();
    }
  });

  it('validates ctx status/diag, compact, show/cat, log, search, sql, inbox, wait, bg, note, friction', async () => {
    const fx = await createFlagFixture();
    try {
      putTrace(fx.kdb, fx.tracesDir, 'tool-d8-1', 'line1\nline2\nline3\nline4\n', { pinned: true });
      const created = await runCtxMain(
        ['issue', 'create', '--title', 'Show target', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(created.exitCode, 0, created.stderr);
      const issueId = (JSON.parse(created.stdout) as { id: string }).id;

      const noteRes = await runCtxMain(['note', '-m', 'Log entry marker-d8', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(noteRes.exitCode, 0, noteRes.stderr);
      const noteId = (JSON.parse(noteRes.stdout) as { id: string }).id;

      const posted = await runCtxMain(['post', '--to', 'worker-a', '-m', 'inbox body', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(posted.exitCode, 0, posted.stderr);
      const inboxSeq = (JSON.parse(posted.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq;

      const baselineFile = path.join(fx.dir, 'baseline.json');
      fs.writeFileSync(baselineFile, '{}', 'utf8');

      const rejected: Array<[string[], RegExp]> = [
        [['status', '--summary'], /--summary require --diag/i],
        [['status', '--refresh'], /--refresh require --diag/i],
        [['status', '--gateway', 'http://127.0.0.1:8790'], /--gateway require --diag/i],
        [['status', '--diag', '--actor', 'root'], /--actor is not supported with --diag/i],
        [['status', '--bogus'], /Unknown flag --bogus for "ctx status"/i],
        [['status', '--diag', '--baseline', baselineFile], /--baseline requires --summary/i],
        [['compact', '--scope', 'global', '-m', 'summary'], /Unknown flag --scope for "ctx compact"/i],
        [['compact', '--actor', '-m', 'summary'], /Missing value for --actor/i],
        [['compact', '-m', 'a', '--body', 'b'], /Conflicting compact document flags/i],
        [['compact', '-m', 'a', 'extra'], /Cannot combine -m with positional text/i],
        [['note', '-m', 'a', '--body', 'b'], /Conflicting note content flags/i],
        [['note', 'pin', noteId, '--id', noteId], /Cannot combine --id with positional noteId/i],
        [['note', 'friction', 'add', '--kind', 'cli_wall', '--summary', 'x', '--since', '24h'], /Unknown flag --since for "ctx note friction add"/i],
        [['note', 'friction', 'add', '--kind', 'cli_wall', '--summary', 'x', 'extra'], /Cannot combine --summary/i],
        [['note', 'friction', 'list', '--cmd', 'ctx note'], /Unknown flag --cmd for "ctx note friction list"/i],
        [['note', 'friction', 'list', '--limit', 'not-a-number'], /Invalid --limit value/i],
        [['show', 'tool-d8-1#L1-L2', '--lines', '3-4'], /Cannot combine --lines\/--range with inline line range/i],
        [['show', 'tool-d8-1', '--lines', '1-2', '--full'], /Cannot combine --all\/--full with a line range/i],
        [['show', 'tool-d8-1#L1-L2', '--all'], /Cannot combine --all\/--full with a line range/i],
        [['show', issueId, '--lines', '1-2'], /--lines is not supported when showing an issue/i],
        [['show', 'worker-a', '--comments', '5'], /--comments is not supported when showing an actor/i],
        [['show', 'worker-a', '--lines', '1-2'], /--lines is not supported when showing an actor/i],
        [['show', `inbox:${inboxSeq}`, '--comments', '5'], /--comments is not supported when showing an inbox message/i],
        [['log', '--all', '--actor', 'root'], /Cannot combine --all with --actor\/--from/i],
        [['log', '--actor', 'root', '--from', 'worker-a'], /Conflicting flags: --actor and --from/i],
        [['log', '--grep'], /Missing value for --grep/i],
        [['search', 'foo', '--scope', 'issues', '--glob', '*.ts'], /--glob only apply to workspace file search/i],
        [['search', 'foo', '--scope', 'inbox', '--path', fx.dir], /--path only apply to workspace file search/i],
        [['search', 'foo', '--scope', 'memories', '--all-workspaces'], /--all-workspaces only apply to workspace file search/i],
        [['search', 'foo', '--scope', 'issues', '-w'], /-w only apply to workspace file search/i],
        [['search', 'foo', '--scope', 'docs', '--path', fx.dir, '--all-workspaces'], /Cannot combine --path with --all-workspaces/i],
        [['sql', '--tables', '--limit', '5'], /--limit cannot be combined with --tables/i],
        [['sql', '--tables', '--full'], /--full cannot be combined with --tables/i],
        [['sql', '--schema', '--limit', '5'], /--limit cannot be combined with --schema/i],
        [['sql', '--schema', '--full'], /--full cannot be combined with --schema/i],
        [['inbox', '--history', '--all', '--actor', 'worker-a'], /Cannot combine --all with --actor/i],
        [['wait', 'list', '--all', '--actor', 'worker-a'], /Cannot combine --all with --actor/i],
        [['wait', 'until:1h', '--register-only', '--timeout', '5000'], /Cannot combine --register-only\/--async with --timeout/i],
        [['wait', 'until:1h', '--register-only', '--poll-ms', '50'], /Cannot combine --register-only\/--async with --poll-ms/i],
        [['wait', 'worker-a', '--next', 'dropped hint'], /--next requires --register-only/i],
        [['wait', 'worker-a', '--bogus'], /Unknown flag --bogus for "ctx wait"/i],
        [['ps', '--bg', '--status', 'running'], /Unknown flag --status for "ctx ps --bg"/i],
        [['wait', 'extend', 'bg-1', '--by', '10m', '20m'], /Cannot combine --by with positional duration/i],
        [['wait', 'extend', 'bg-1', '--timeout', '5000'], /Unknown flag --timeout for "ctx wait extend"/i],
        [['ps', '--project'], /Unknown flag --project for "ctx ps"/i],
        [['ps', '--parent'], /Missing value for --parent/i],
      ];

      for (const [argv, errRe] of rejected) {
        const res = await runCtxMain(argv, { env: fx.envFor('root'), cwd: fx.dir });
        assert.ok(res.exitCode === 1 || res.exitCode === 2, `expected exit 1|2 for ctx ${argv.join(' ')}, got ${res.exitCode}`);
        assert.match(res.stderr, errRe, `stderr mismatch for ctx ${argv.join(' ')}: ${res.stderr}`);
      }

      const okLogDashQ = await runCtxMain(['log', '-q', 'marker-d8', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(okLogDashQ.exitCode, 0, okLogDashQ.stderr);
      const logRows = JSON.parse(okLogDashQ.stdout) as Array<{ id: string }>;
      assert.ok(logRows.some((r) => r.id === noteId), `expected -q to match ${noteId}`);

      const okSearchFixedIssues = await runCtxMain(
        ['search', 'Show target', '--scope', 'issues', '-F', '--json'],
        { env: fx.envFor('root'), cwd: fx.dir },
      );
      assert.equal(okSearchFixedIssues.exitCode, 0, okSearchFixedIssues.stderr);

      const okStatusDiagFalse = await runCtxMain(['status', '--diag=false', '--json'], {
        env: fx.envFor('root'),
        cwd: fx.dir,
      });
      assert.equal(okStatusDiagFalse.exitCode, 0, okStatusDiagFalse.stderr);
    } finally {
      await fx.close();
    }
  });

  it('parseCliArgs isolates per-subcommand boolean flags so --cancel is boolean for issue close and value for inbox', () => {
    const closeParsed = parseCliArgs(['--cancel', 'I42'], { booleanFlags: ['cancel'] });
    assert.equal(closeParsed.flags.get('cancel'), true);
    assert.deepEqual(closeParsed.positionals, ['I42']);

    const inboxParsed = parseCliArgs(['--cancel', '101,102'], {
      booleanFlags: ['all', 'json', 'help'],
    });
    assert.equal(inboxParsed.flags.get('cancel'), '101,102');
    assert.deepEqual(inboxParsed.positionals, []);

    const setParsed = parseCliArgs(['--need-approval', 'I42', '--priority', '1'], {
      booleanFlags: ['need-approval', 'gate'],
    });
    assert.equal(setParsed.flags.get('need-approval'), true);
    assert.equal(setParsed.flags.get('priority'), '1');
    assert.deepEqual(setParsed.positionals, ['I42']);
  });

  it('ctx issue close --cancel <ID>, retired --need-approval, and rejected create|set signal flags (--needs-reply / --notify / --signal) work end-to-end against Kernel', async () => {
    const fx = await createFlagFixture();
    const env = fx.envFor('root');

    try {
      const created = await runCtxMain(['issue', 'create', 'Test flag parsing', '--json'], { env, cwd: fx.dir });
      assert.equal(created.exitCode, 0, created.stderr);
      const createdJson = JSON.parse(created.stdout) as { id: string };
      assert.ok(createdJson.id);

      const retiredSet = await runCtxMain(['issue', 'set', '--need-approval', createdJson.id, '--json'], { env, cwd: fx.dir });
      assert.notEqual(retiredSet.exitCode, 0);
      assert.match(retiredSet.stderr, /retired/i);

      const rejectedNeedsReplySet = await runCtxMain(['issue', 'set', '--needs-reply', createdJson.id, '--json'], { env, cwd: fx.dir });
      assert.notEqual(rejectedNeedsReplySet.exitCode, 0);
      assert.match(rejectedNeedsReplySet.stderr, /--needs-reply is not supported on \\?"ctx issue set\\?"/i);

      const rejectedNotifySet = await runCtxMain(['issue', 'set', '--notify', createdJson.id, '--json'], { env, cwd: fx.dir });
      assert.notEqual(rejectedNotifySet.exitCode, 0);
      assert.match(rejectedNotifySet.stderr, /--notify is not supported on \\?"ctx issue set\\?"/i);
      assert.match(rejectedNotifySet.stderr, new RegExp(`ctx issue say ${createdJson.id} --to user`));

      const rejectedSignalSet = await runCtxMain(['issue', 'set', createdJson.id, '--signal', 'notify', '--json'], { env, cwd: fx.dir });
      assert.notEqual(rejectedSignalSet.exitCode, 0);
      assert.match(rejectedSignalSet.stderr, /--signal notify is not supported on \\?"ctx issue set\\?"/i);

      const shownBeforeSay = await runCtxMain(['issue', 'show', createdJson.id, '--json'], { env, cwd: fx.dir });
      assert.equal(shownBeforeSay.exitCode, 0, shownBeforeSay.stderr);
      assert.equal((JSON.parse(shownBeforeSay.stdout) as { owner_signal?: string }).owner_signal, 'quiet');

      const sayRes = await runCtxMain(['issue', 'say', createdJson.id, 'Progress update for Owner', '--to', 'user', '--json'], { env, cwd: fx.dir });
      assert.equal(sayRes.exitCode, 0, sayRes.stderr);

      const shownAfterSay = await runCtxMain(['issue', 'show', createdJson.id, '--json'], { env, cwd: fx.dir });
      assert.equal(shownAfterSay.exitCode, 0, shownAfterSay.stderr);
      assert.equal((JSON.parse(shownAfterSay.stdout) as { owner_signal?: string }).owner_signal, 'notify');

      const closeRes = await runCtxMain(['issue', 'close', '--cancel', createdJson.id, '--reason', 'obsolete', '--json'], { env, cwd: fx.dir });
      assert.equal(closeRes.exitCode, 0, closeRes.stderr);
      const shownAfterClose = await runCtxMain(['issue', 'show', createdJson.id, '--json'], { env, cwd: fx.dir });
      assert.equal(shownAfterClose.exitCode, 0, shownAfterClose.stderr);
      assert.equal((JSON.parse(shownAfterClose.stdout) as { status?: string }).status, 'cancelled');
    } finally {
      await fx.close();
    }
  });

  it('rejects removed ctx lease, ctx resources, and the top-level friction alias while keeping ctx note friction intact', async () => {
    const tmp = makeFlagTmpDir('leaf-p0-ctx-dead-');
    const cleanEnv = cleanCtxTestEnv();
    const leaseRes = await runCtxMain(['lease', 'status'], { env: cleanEnv, cwd: tmp });
    assert.notEqual(leaseRes.exitCode, 0);
    assert.match(leaseRes.stderr, /Unknown ctx command: lease/);

    const resourcesRes = await runCtxMain(['resources'], { env: cleanEnv, cwd: tmp });
    assert.notEqual(resourcesRes.exitCode, 0);
    assert.match(resourcesRes.stderr, /Unknown ctx command: resources/);

    const legacyFrictionRes = await runCtxMain(['friction', '--help'], { env: cleanEnv, cwd: tmp });
    assert.notEqual(legacyFrictionRes.exitCode, 0);
    assert.match(legacyFrictionRes.stderr, /Unknown ctx command: friction/);

    const frictionRes = await runCtxMain(['note', 'friction', '--help'], { env: cleanEnv, cwd: tmp });
    assert.equal(frictionRes.exitCode, 0, frictionRes.stderr);
    assert.match(frictionRes.stdout, /friction/);
  });

  it('keeps ctx --help concise (<= 26 lines) while retaining core commands', async () => {
    const res = await runCtxMain(['--help'], { env: cleanCtxTestEnv() });
    assert.equal(res.exitCode, 0, res.stderr);
    const lines = res.stdout.trimEnd().split('\n');
    assert.ok(lines.length <= 26, `expected ctx --help <= 26 lines, got ${lines.length}`);
    for (const token of [
      'show <id>',
      'status',
      'ps',
      'log',
      'search',
      'sql',
      'post',
      'inbox',
      'wait',
      'issue',
      'note',
      'compact',
      'cancel',
      'delegate',
      'actor kill|hold|resume|set|list',
    ]) {
      assert.ok(res.stdout.includes(token), `ctx --help missing ${token}`);
    }
  });

  it('caps default ctx show output at 120 lines and supports --lines and --all expansion', async () => {
    const fx = await createFlagFixture();
    const env = fx.envFor('root');

    try {
      const content = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`).join('\n');
      putTrace(fx.kdb, fx.tracesDir, 'tool900', content, { pinned: true });

      const capped = await runCtxMain(['show', 'tool900'], { env, cwd: fx.dir });
      assert.equal(capped.exitCode, 0, capped.stderr);
      assert.ok(capped.stdout.includes('line-1'));
      assert.ok(capped.stdout.includes(`line-${contextMod.DEFAULT_CAT_MAX_LINES}`));
      assert.equal(capped.stdout.includes(`line-${contextMod.DEFAULT_CAT_MAX_LINES + 1}\n`), false);
      assert.match(capped.stdout, /truncated: showing lines 1-120 of 200/);

      const cappedJson = await runCtxMain(['show', 'tool900', '--json'], { env, cwd: fx.dir });
      assert.equal(cappedJson.exitCode, 0, cappedJson.stderr);
      const parsed = JSON.parse(cappedJson.stdout) as { truncated?: boolean; totalLines?: number; shownLines?: number };
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.totalLines, 200);
      assert.equal(parsed.shownLines, contextMod.DEFAULT_CAT_MAX_LINES);

      const ranged = await runCtxMain(['show', 'tool900', '--lines', '121-130'], { env, cwd: fx.dir });
      assert.equal(ranged.exitCode, 0, ranged.stderr);
      assert.equal(ranged.stdout.trim(), Array.from({ length: 10 }, (_, i) => `line-${121 + i}`).join('\n'));

      const full = await runCtxMain(['show', 'tool900', '--all'], { env, cwd: fx.dir });
      assert.equal(full.exitCode, 0, full.stderr);
      assert.ok(full.stdout.includes('line-200'));
      assert.doesNotMatch(full.stdout, /truncated:/);
    } finally {
      await fx.close();
    }
  });

  it('enforces leaf/ as the sole managed worktree branch prefix', () => {
    assert.equal(worktreeMod.MANAGED_BRANCH_PREFIX, 'leaf/');
    assert.equal(worktreeMod.isManagedWorktreeBranch('leaf/worker-1'), true);
    assert.equal(worktreeMod.isManagedWorktreeBranch('leaf/worker-1/head'), true);
    assert.equal(worktreeMod.isManagedWorktreeBranch('main'), false);
    assert.equal(worktreeMod.isManagedWorktreeBranch('master'), false);
    assert.equal(worktreeMod.isManagedWorktreeBranch('feature/other'), false);
    assert.equal(worktreeMod.isManagedWorktreeBranch('leaf/'), false);
  });

  it('supports ctx inbox --all to list all actors timed posts while preserving ctx timers alias', async () => {
    const fx = await createFlagFixture();
    const env = fx.envFor('root');

    try {
      const futureAt = Date.now() + 3_600_000;
      fx.kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
           VALUES ('worker-b', 'worker-c', 'message', ?, ?, ?)`,
        )
        .run(JSON.stringify({ text: 'other actor timer' }), futureAt, Date.now());

      const ownInbox = await runCtxMain(['inbox', '--json'], { env, cwd: fx.dir });
      assert.equal(ownInbox.exitCode, 0, ownInbox.stderr);
      assert.equal((JSON.parse(ownInbox.stdout) as { timed: unknown[] }).timed.length, 0);

      const allInbox = await runCtxMain(['inbox', '--all', '--json'], { env, cwd: fx.dir });
      assert.equal(allInbox.exitCode, 0, allInbox.stderr);
      const allData = JSON.parse(allInbox.stdout) as { timed: Array<{ first: string }> };
      assert.equal(allData.timed.length, 1);
      assert.equal(allData.timed[0]?.first, 'other actor timer');

      const timersAlias = await runCtxMain(['ps', '--timers', '--all', '--json'], { env, cwd: fx.dir });
      assert.equal(timersAlias.exitCode, 0, timersAlias.stderr);
      const timersData = JSON.parse(timersAlias.stdout) as { timers: Array<{ first: string }> };
      assert.equal(timersData.timers.length, 1);
      assert.equal(timersData.timers[0]?.first, 'other actor timer');

      const badTakeAll = await runCtxMain(['inbox', '--take', '--all'], { env, cwd: fx.dir });
      assert.notEqual(badTakeAll.exitCode, 0);
      assert.match(badTakeAll.stderr, /Cannot combine --all/);

      const badCancelFlag = await runCtxMain(['inbox', '--cancel', '1'], { env, cwd: fx.dir });
      assert.notEqual(badCancelFlag.exitCode, 0);
      assert.match(badCancelFlag.stderr, /Unknown flag --cancel/);
    } finally {
      await fx.close();
    }
  });

  it('issueCreate, issueList, and issueSet parse short value flags -s, -d, -q cleanly', async () => {
    const fx = await createFlagFixture();
    const env = fx.envFor('worker-a');

    try {
      const createRes = await runCtxMain(
        ['issue', 'create', '-t', 'Short flag alpha', '-s', 'doing', '-d', 'Created via -d flag', '-p', '1', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(createRes.exitCode, 0, createRes.stderr);
      const created = JSON.parse(createRes.stdout) as { id: string; title: string };
      assert.equal(created.id, 'I1');
      assert.equal(created.title, 'Short flag alpha');

      const showCreated = await runCtxMain(['issue', 'show', 'I1', '--json'], { env, cwd: fx.dir });
      assert.equal(showCreated.exitCode, 0, showCreated.stderr);
      const d1 = JSON.parse(showCreated.stdout) as Record<string, unknown>;
      assert.equal(d1.status, 'doing');
      assert.equal(d1.body, 'Created via -d flag');
      assert.equal(d1.priority, 1);

      const create2 = await runCtxMain(
        ['issue', 'create', '-t', 'Other beta item', '-s', 'todo', '-d', 'beta body', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(create2.exitCode, 0, create2.stderr);

      const listRes = await runCtxMain(
        ['issue', 'list', '-s', 'doing', '-q', 'alpha', '-l', '5', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(listRes.exitCode, 0, listRes.stderr);
      const rows = JSON.parse(listRes.stdout) as Array<{ id: string; status: string }>;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.id, 'I1');
      assert.equal(rows[0]!.status, 'doing');

      const listBeta = await runCtxMain(['issue', 'list', '-q', 'beta', '--json'], { env, cwd: fx.dir });
      assert.equal(listBeta.exitCode, 0, listBeta.stderr);
      assert.deepEqual((JSON.parse(listBeta.stdout) as Array<{ id: string }>).map((r) => r.id), ['I2']);

      const setRes = await runCtxMain(
        ['issue', 'set', 'I1', '-s', 'doing', '-d', 'Updated via -d', '--replace-body', '-t', 'Short flag alpha v2', '-p', '0', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(setRes.exitCode, 0, setRes.stderr);

      const showUpdated = await runCtxMain(['issue', 'show', 'I1', '--json'], { env, cwd: fx.dir });
      assert.equal(showUpdated.exitCode, 0, showUpdated.stderr);
      const d2 = JSON.parse(showUpdated.stdout) as Record<string, unknown>;
      assert.equal(d2.status, 'doing');
      assert.equal(d2.body, 'Updated via -d');
      assert.equal(d2.title, 'Short flag alpha v2');
      assert.equal(d2.priority, 0);
    } finally {
      await fx.close();
    }
  });

  it('ctx search restricts bare help alias so help queries with flags, multi-word, or -- execute real searches', async () => {
    const fx = await createFlagFixture();
    const docsDir = path.join(fx.dir, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'guide.md'), '# Help Menu Guide\n\nUse the help menu to inspect commands.\n', 'utf8');
    const env = fx.envFor('root');

    try {
      const bareHelp = await runCtxMain(['search', 'help'], { env, cwd: fx.dir });
      assert.equal(bareHelp.exitCode, 0, bareHelp.stderr);
      assert.doesNotMatch(bareHelp.stdout, /Usage:\s*\n\s*ctx search <query>/);
      assert.match(bareHelp.stdout, /guide\.md/i);

      const flagHelp = await runCtxMain(['search', '--help'], { env, cwd: fx.dir });
      assert.equal(flagHelp.exitCode, 0, flagHelp.stderr);
      assert.match(flagHelp.stdout, /Usage:\s*\n\s*ctx search <query>/);

      const searchHelpScoped = await runCtxMain(['search', 'help', '--scope', 'docs', '--json'], { env, cwd: fx.dir });
      assert.equal(searchHelpScoped.exitCode, 0, searchHelpScoped.stderr);
      const parsed1 = JSON.parse(searchHelpScoped.stdout) as { query: string; scope: string[]; count: number };
      assert.equal(parsed1.query, 'help');
      assert.deepEqual(parsed1.scope, ['docs']);
      assert.ok(parsed1.count >= 1, `expected docs hit for "help", got ${searchHelpScoped.stdout}`);

      const searchHelpMenu = await runCtxMain(['search', 'help', 'menu', '--json'], { env, cwd: fx.dir });
      assert.equal(searchHelpMenu.exitCode, 0, searchHelpMenu.stderr);
      const parsed2 = JSON.parse(searchHelpMenu.stdout) as { query: string; count: number };
      assert.equal(parsed2.query, 'help menu');
      assert.ok(parsed2.count >= 1, `expected hit for "help menu", got ${searchHelpMenu.stdout}`);

      const searchDashDashHelp = await runCtxMain(['search', '--', 'help'], { env, cwd: fx.dir });
      assert.equal(searchDashDashHelp.exitCode, 0, searchDashDashHelp.stderr);
      assert.doesNotMatch(searchDashDashHelp.stdout, /Usage:\s*\n\s*ctx search <query>/);
      assert.match(searchDashDashHelp.stdout, /guide\.md/i);
    } finally {
      await fx.close();
    }
  });

  it('issueSet rejects unexpected extra positionals, and rejects retired --need-approval/--gate', async () => {
    const fx = await createFlagFixture();
    const env = fx.envFor('root');

    try {
      const c1 = await runCtxMain(['issue', 'create', '--title', 'Flag guard test', '--json'], { env, cwd: fx.dir });
      assert.equal(c1.exitCode, 0, c1.stderr);

      const badApproval = await runCtxMain(['issue', 'set', 'I1', '--need-approval'], { env, cwd: fx.dir });
      assert.notEqual(badApproval.exitCode, 0);
      assert.match(badApproval.stderr, /retired/i);

      const badGate = await runCtxMain(['issue', 'set', 'I1', '--gate'], { env, cwd: fx.dir });
      assert.notEqual(badGate.exitCode, 0);
      assert.match(badGate.stderr, /retired/i);

      const badExtra = await runCtxMain(['issue', 'set', 'I1', 'stray-token', '--status', 'doing'], { env, cwd: fx.dir });
      assert.notEqual(badExtra.exitCode, 0);
      assert.match(badExtra.stderr, /Unexpected extra positional/i);

    } finally {
      await fx.close();
    }
  });

  it('getIntFlag, cmdWait, and cmdRoot enforce strict safe integers and positive bounds', async () => {
    assert.equal(getIntFlag(parseCliArgs(['--n', '42']), 'n'), 42);
    assert.equal(getIntFlag(parseCliArgs(['--n=-7']), 'n'), -7);
    assert.equal(getIntFlag(parseCliArgs(['--n', ' 0 ']), 'n'), 0);
    for (const bad of ['10s', '10abc', '1.5', '', '  ', '9007199254740993', '+10', '0x10']) {
      assert.throws(
        () => getIntFlag(parseCliArgs([`--n=${bad}`]), 'n'),
        /Invalid integer flag value/,
        `getIntFlag must reject ${JSON.stringify(bad)}`,
      );
    }

    const fx = await createFlagFixture();
    const env = fx.envFor('root');

    try {
      for (const badArgs of [
        ['wait', 'until:1s', '--timeout', '10s'],
        ['wait', 'until:1s', '--timeout', '10abc'],
        ['wait', 'until:1s', '--timeout', '0'],
        ['wait', 'until:1s', '--timeout=-5'],
        ['wait', 'until:1s', '--timeout'],
        ['wait', 'until:1s', '--poll-ms', '0'],
        ['wait', 'until:1s', '--poll-ms=-10'],
        ['wait', 'until:1s', '--poll-ms', '5ms'],
        ['wait', 'until:1s', '--poll-ms'],
      ]) {
        const res = await runCtxMain(badArgs, { env, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0, `ctx ${badArgs.join(' ')} must fail`);
      }
    } finally {
      await fx.close();
    }
  });
});

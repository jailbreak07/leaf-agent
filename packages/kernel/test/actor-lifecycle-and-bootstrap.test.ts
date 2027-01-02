// Domain contract suite: actor lifecycle (status_line cleanup, delegate open-issue gate,
// held worker wait wakeups / RetentionGc reaping / work_dir liveness) and standalone root bootstrap.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { queryPipelineDbSnapshot } from '../../cli/src/ctx/commands/work-ps-pipeline.ts';
import { buildWorldSnapshotWithDigest } from '../../runner/src/world-snapshot.ts';
import { queryOwnerLeftRail, ReadOnlyLocalStore } from '../../store/src/index.ts';
import { queryIssueList } from '../../store/src/queries-issues.ts';
import {
  type ActorRecord,
  HELD_WORKER_SCAN_CURSOR_KEY,
  KernelClient,
  KernelServer,
  openKernelDb,
  probeWorkDir,
  resolveRetentionGcOptions,
  RetentionGc,
  startKernel,
} from '../src/index.ts';
import { execInboxPost } from '../src/protocol/handlers/context-inbox.ts';
import { prepareKernelStatements } from '../src/protocol/statements.ts';
import { ISSUE_STAGE_CONSTRAINT, SCHEMA_DDL } from '../src/store/schema.ts';
import { makeTmpDir, openTempKernelDb, startTestKernel, waitFor } from './helpers.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const KERNEL_ENTRY = path.join(REPO_ROOT, 'packages/kernel/src/index.ts');

function spawnStandaloneKernel(env: NodeJS.ProcessEnv): {
  child: ChildProcess;
  started: Promise<Record<string, unknown>>;
  stop: () => Promise<void>;
} {
  const child = spawn(process.execPath, [KERNEL_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      LEAF_TEST_FAST_SQLITE: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stderrLines: string[] = [];
  if (child.stderr) {
    const errRl = readline.createInterface({ input: child.stderr });
    errRl.on('line', (l) => stderrLines.push(l));
  }

  const started = new Promise<Record<string, unknown>>((resolve, reject) => {
    let settled = false;
    const rl = readline.createInterface({ input: child.stdout! });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rl.close();
      reject(new Error(`Timed out waiting for kernel.started. stderr:\n${stderrLines.join('\n')}`));
    }, 10_000);

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.event === 'kernel.started') {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rl.close();
          resolve(parsed);
        }
      } catch {
        // ignore non-JSON output
      }
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      reject(
        new Error(
          `Standalone kernel exited before kernel.started (code=${code}, signal=${signal}). stderr:\n${stderrLines.join('\n')}`,
        ),
      );
    });
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.killed) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise<void>((resolve) => child.once('exit', () => resolve())),
      new Promise<void>((resolve) =>
        setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
          resolve();
        }, 4_000),
      ),
    ]);
  };

  return { child, started, stop };
}

describe('Boundary status_line cleanup & delegate open-issue gate', () => {
  it('clears all runner failure tags on normal turn commit, preserves custom status_line, and leaves status_line intact on failure/429 commits', async () => {
    const h = await startTestKernel({ prefix: 'leaf-actor-statusline-' });
    try {
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-err', kind: 'root', name: 'RootErr', status: 'idle', budgetCents: 10_000 },
      });
      await h.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'proj-custom',
          kind: 'worker',
          name: 'WorkerCustom',
          parentId: 'proj-err',
          status: 'idle',
          statusLine: 'Shipping Q4 milestone — waiting on review',
          budgetCents: 10_000,
        },
      });

      const readStatusLine = (actorId: string): string | null =>
        (h.db.raw.prepare(`SELECT status_line FROM actors WHERE id = ?`).get(actorId) as { status_line: string | null }).status_line;

      await h.client.request({
        op: 'actor.patch',
        actorId: 'proj-err',
        patch: { statusLine: '[turn_failed_exhausted x3] agy_cli_exit_code:1' },
      });
      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'proj-err',
          actorStatus: 'idle',
          messages: [{ id: 'msg-fail-1', role: 'assistant', kind: 'error', summary: 'failed again', meta: { failed: true, turnRetry: { attempt: 3, exhausted: true } } }],
        },
      });
      assert.equal(readStatusLine('proj-err'), '[turn_failed_exhausted x3] agy_cli_exit_code:1');

      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'proj-err', actorStatus: 'idle' } });
      assert.equal(readStatusLine('proj-err'), '[turn_failed_exhausted x3] agy_cli_exit_code:1');

      const failureTags = [
        '[turn_failed_exhausted x3] cli_exit_code:1',
        '[turn_failed] timeout',
        '[turn_failed x2] socket closed',
        '[circuit_open] provider_circuit_open',
        '[model_404] HTTP 404 model_not_found',
        '[fatal_4xx] HTTP 400 invalid_request_error',
      ];
      for (let i = 0; i < failureTags.length; i += 1) {
        const tag = failureTags[i]!;
        await h.client.request({ op: 'actor.patch', actorId: 'proj-err', patch: { statusLine: tag } });
        assert.equal(readStatusLine('proj-err'), tag);
        await h.client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'proj-err',
            actorStatus: 'idle',
            messages: [{ id: `msg-ok-${i}`, role: 'assistant', kind: 'assistant', summary: 'Turn completed cleanly.' }],
          },
        });
        assert.equal(readStatusLine('proj-err'), null, `normal boundary.commit must clear runner failure tag: ${tag}`);
      }

      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'proj-custom',
          actorStatus: 'idle',
          messages: [{ id: 'msg-custom-ok', role: 'assistant', kind: 'assistant', summary: 'Completed task normally.' }],
        },
      });
      assert.equal(readStatusLine('proj-custom'), 'Shipping Q4 milestone — waiting on review');
    } finally {
      await h.cleanup();
    }
  });

  it('rejects inbox.post(kind=delegate) and actor.upsert(requireOpenIssue) on missing/malformed/non-existent/closed issues with zero partial DB writes', async () => {
    const h = await startTestKernel({ prefix: 'leaf-actor-delegate-gate-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir } });
      for (const issue of [
        { id: 'I100', num: 100, title: 'Open todo', status: 'todo', assigneeId: 'root' },
        { id: 'I101', num: 101, title: 'Open doing', status: 'doing', assigneeId: 'root' },
        { id: 'I102', num: 102, title: 'Open second doing', status: 'doing', assigneeId: 'root' },
        { id: 'I103', num: 103, title: 'Closed done', status: 'done', assigneeId: 'root' },
        { id: 'I104', num: 104, title: 'Closed cancelled', status: 'cancelled', assigneeId: 'root' },
      ]) {
        await h.client.request({ op: 'issue.create', issue });
      }
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-legacy-null', kind: 'worker', name: 'LegacyWorker', parentId: 'root', status: 'idle', workDir: h.dir },
      });

      const countInbox = () => (h.db.raw.prepare('SELECT COUNT(*) AS c FROM inbox').get() as { c: number }).c;
      const countActors = () => (h.db.raw.prepare('SELECT COUNT(*) AS c FROM actors').get() as { c: number }).c;
      const inboxBefore = countInbox();
      const actorsBefore = countActors();

      const badPosts: Array<{ label: string; message: Record<string, unknown>; errMatch: RegExp }> = [
        { label: 'missing issue on null-issue worker', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: { goal: 'no issue' } }, errMatch: /requires an explicit open issue ID/i },
        { label: 'case-variant kind=Delegate', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'Delegate', payload: { goal: 'bypass casing' } }, errMatch: /requires an explicit open issue ID/i },
        { label: 'whitespace-padded kind', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: ' delegate ', payload: { goal: 'bypass spaces' } }, errMatch: /requires an explicit open issue ID/i },
        { label: 'malformed refId', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I007', payload: { goal: 'bad ref' } }, errMatch: /invalid refId/i },
        { label: 'malformed payload.issueId', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: { issueId: 'not-an-issue', goal: 'bad payload' } }, errMatch: /invalid payload\.issueId/i },
        { label: 'conflicting refId vs payload.issueId', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I100', payload: { issueId: 'I101', goal: 'conflict' } }, errMatch: /conflicting issue IDs/i },
        { label: 'malformed payload.issue alias', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: { issue: 'I007', goal: 'bad alias' } }, errMatch: /invalid payload\.issue/i },
        { label: 'closed issue via payload.issue alias', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: { issue: 'I103', goal: 'closed alias' } }, errMatch: /issue I103 is closed/i },
        { label: 'conflicting refId vs payload.issue alias', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I100', payload: { issue: 'I103', goal: 'alias conflict' } }, errMatch: /conflicting issue IDs/i },
        { label: 'conflicting payload.issueId vs payload.issue alias', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: { issueId: 'I100', issue: 'I101', goal: 'both payload fields conflict' } }, errMatch: /conflicting issue IDs/i },
        { label: 'JSON-string payload conflicting issueId vs refId', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I100', payload: JSON.stringify({ issueId: 'I103', goal: 'string payload conflict' }) }, errMatch: /conflicting issue IDs/i },
        { label: 'JSON-string payload conflicting issue alias vs refId', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I100', payload: JSON.stringify({ issue: 'I103', goal: 'string alias conflict' }) }, errMatch: /conflicting issue IDs/i },
        { label: 'JSON-string payload closed issue alias without refId', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: JSON.stringify({ issue: 'I104', goal: 'string closed alias' }) }, errMatch: /issue I104 is closed/i },
        { label: 'non-existent issue', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I99999', payload: { goal: 'ghost' } }, errMatch: /issue I99999 not found/i },
        { label: 'closed done issue', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I103', payload: { goal: 'done issue' } }, errMatch: /issue I103 is closed/i },
        { label: 'closed cancelled issue', message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', refId: 'I104', payload: { goal: 'cancelled issue' } }, errMatch: /issue I104 is closed/i },
      ];
      for (const tc of badPosts) {
        await assert.rejects(
          () => h.client.request({ op: 'inbox.post', message: tc.message }),
          (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT' && tc.errMatch.test(err.message),
          tc.label,
        );
      }
      assert.equal(countInbox(), inboxBefore, 'rejected inbox.post(kind=delegate) must write zero inbox rows');

      const badUpserts: Array<{ label: string; actor: Record<string, unknown>; errMatch: RegExp }> = [
        { label: 'missing issueId even with I100 in name', actor: { id: 'w-orphan-1', kind: 'worker', name: 'fix_i100', parentId: 'root', status: 'idle', requireOpenIssue: true }, errMatch: /requires an explicit open issue ID/i },
        { label: 'non-existent issueId', actor: { id: 'w-orphan-2', kind: 'worker', name: 'w2', parentId: 'root', status: 'idle', issueId: 'I99999', requireOpenIssue: true }, errMatch: /issue I99999 not found/i },
        { label: 'closed done issueId', actor: { id: 'w-orphan-3', kind: 'worker', name: 'w3', parentId: 'root', status: 'idle', issueId: 'I103', requireOpenIssue: true }, errMatch: /issue I103 is closed/i },
        { label: 'closed cancelled issueId', actor: { id: 'w-orphan-4', kind: 'worker', name: 'w4', parentId: 'root', status: 'idle', issueId: 'I104', requireOpenIssue: true }, errMatch: /issue I104 is closed/i },
      ];
      for (const tc of badUpserts) {
        await assert.rejects(
          () => h.client.request({ op: 'actor.upsert', actor: tc.actor }),
          (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT' && tc.errMatch.test(err.message),
          tc.label,
        );
      }
      assert.equal(countActors(), actorsBefore, 'rejected actor.upsert(requireOpenIssue) must write zero actor rows');

      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-bound-closed', kind: 'worker', name: 'BoundClosed', parentId: 'root', status: 'idle', issueId: 'I103' },
      });
      await assert.rejects(
        () => h.client.request({ op: 'inbox.post', message: { targetActorId: 'w-bound-closed', senderId: 'root', kind: 'delegate', refId: 'I103', payload: { goal: 'stale binding' } } }),
        (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT' && /issue I103 is closed/i.test(err.message),
      );

      const existingSeq = Number(
        h.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, created_at)
             VALUES ('w-legacy-null', 'root', 'message', NULL, '{"text":"keep me"}', 'now', ?, 'keep-dedup-key', ?)`,
          )
          .run(Date.now(), Date.now()).lastInsertRowid,
      );
      const fakeCtx = { db: h.db, stmts: prepareKernelStatements(h.db) } as unknown as Parameters<typeof execInboxPost>[0];
      assert.throws(
        () =>
          execInboxPost(
            fakeCtx,
            { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', dedupKey: 'keep-dedup-key', payload: { goal: 'must not wipe dedup' } },
            Date.now(),
          ),
        (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT',
      );
      assert.equal((h.db.raw.prepare('SELECT seq FROM inbox WHERE seq = ?').get(existingSeq) as { seq: number } | undefined)?.seq, existingSeq);

      for (const [workerId, rawIssue, expectedIssue, expectedPostStatus] of [
        ['w-ok-todo', 'i100', 'I100', 'doing'],
        ['w-ok-doing', 'I101', 'I101', 'doing'],
        ['w-ok-explicit', 'I102', 'I102', 'doing'],
      ] as const) {
        await h.client.request({
          op: 'actor.upsert',
          actor: { id: workerId, kind: 'worker', name: workerId, parentId: 'root', status: 'idle', model: 'delegate:agy', issueId: rawIssue, requireOpenIssue: true },
        });
        const posted = await h.client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: { targetActorId: workerId, senderId: 'root', kind: 'delegate', refId: rawIssue, payload: { cli: 'agy', goal: `work on ${expectedIssue}` } },
        });
        assert.equal((h.db.raw.prepare('SELECT ref_id FROM inbox WHERE seq = ?').get(posted.inboxSeq) as { ref_id: string | null }).ref_id, expectedIssue);
        assert.equal((h.db.raw.prepare('SELECT status FROM issues WHERE id = ?').get(expectedIssue) as { status: string }).status, expectedPostStatus);
      }

      await assert.rejects(
        h.client.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-ok-doing', senderId: 'root', kind: 'delegate', payload: { goal: 'Avoid [[I100]] and [[I101]]' } },
        }),
        (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT',
      );

      const strPosted = await h.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'w-legacy-null', senderId: 'root', kind: 'delegate', payload: JSON.stringify({ issue: 'i101', goal: 'valid string payload with issue alias' }) },
      });
      assert.equal((h.db.raw.prepare('SELECT ref_id FROM inbox WHERE seq = ?').get(strPosted.inboxSeq) as { ref_id: string | null }).ref_id, 'I101');

      const updatedWorkDir = path.join(h.dir, 'updated');
      fs.mkdirSync(updatedWorkDir, { recursive: true });
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'w-legacy-null', kind: 'worker', name: 'LegacyWorkerUpdated', parentId: 'root', status: 'idle', workDir: updatedWorkDir, statusLine: 'still alive' },
      });
      await h.client.request({ op: 'actor.patch', actorId: 'w-legacy-null', patch: { statusLine: 'patched ok' } });
      assert.equal((await h.client.request<{ status: string }>({ op: 'actor.hold', actorId: 'w-legacy-null', reason: 'pause_legacy' })).status, 'held');
      assert.equal((await h.client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-legacy-null' })).status, 'idle');
      const listed = await h.client.request<{ actors: ActorRecord[] }>({ op: 'actor.list' });
      assert.equal(listed.actors.find((a) => a.id === 'w-legacy-null')?.issueId, null);
      assert.equal((await h.client.request<{ actorId: string }>({ op: 'actor.kill', actorId: 'w-legacy-null', reason: 'done_legacy' })).actorId, 'w-legacy-null');

      const acq = await h.client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'root', turnId: 't-i3729-bound' });
      assert.equal(acq.ok, true);
      await assert.rejects(
        () =>
          h.client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'root',
              turnId: 't-i3729-bound',
              leaseEpoch: acq.leaseEpoch,
              idempotencyKey: 'i3729-bad-outbound',
              actorStatus: 'idle',
              outboundInbox: [{ targetActorId: 'w-bound-closed', senderId: 'root', kind: 'delegate', refId: 'I103', payload: { goal: 'outbound closed issue' } }],
            },
          }),
        (err: Error & { code?: string }) => err.code === 'INVALID_ARGUMENT' && /issue I103 is closed/i.test(err.message),
      );
      await h.client.request({ op: 'turn.release', actorId: 'root', turnId: 't-i3729-bound', leaseEpoch: acq.leaseEpoch });
    } finally {
      await h.cleanup();
    }
  });
});

describe('Unified idempotent root actor cold-start bootstrap in standalone kernel', () => {
  it('auto-creates unique healthy root actor on empty DB when launched standalone, and stays idempotent across restarts', async () => {
    const tmp = makeTmpDir('leaf-boot-empty-');
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const stateDbPath = path.join(dataDir, 'state.db');
      const tracesDir = path.join(dataDir, 'traces');
      const socketPath = path.join(dataDir, 'kernel.sock');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        HOME: homeDir,
        LEAF_DATA_DIR: dataDir,
        LEAF_STATE_DB: stateDbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: socketPath,
      };

      const k1 = spawnStandaloneKernel(env);
      try {
        const { socketPath: boundSocketPath } = await k1.started;
        assert.ok(typeof boundSocketPath === 'string' && boundSocketPath.length > 0);
        const client = new KernelClient(boundSocketPath);
        await client.connect();
        try {
          const list = await client.request<{ actors: Array<{ id: string; kind: string; name: string; status: string; workDir: string | null }> }>({
            op: 'actor.list',
            filter: { kind: 'root' },
          });
          assert.equal(list.actors.length, 1);
          assert.equal(list.actors[0]?.id, 'root');
          assert.equal(list.actors[0]?.status, 'idle');
          assert.ok(list.actors[0]?.workDir);
          await client.request({ op: 'actor.patch', actorId: 'root', patch: { model: 'anthropic/claude-opus-4-6' } });
        } finally {
          await client.close();
        }
      } finally {
        await k1.stop();
      }

      const k2 = spawnStandaloneKernel(env);
      try {
        await k2.started;
        const db = new DatabaseSync(stateDbPath, { readOnly: true });
        try {
          const roots = db
            .prepare(`SELECT id, kind, name, status, model, work_dir FROM actors WHERE kind = 'root'`)
            .all() as Array<{ id: string; model: string | null }>;
          assert.equal(roots.length, 1);
          assert.equal(roots[0]?.id, 'root');
          assert.equal(roots[0]?.model, 'anthropic/claude-opus-4-6');
        } finally {
          db.close();
        }
      } finally {
        await k2.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves existing custom root actor (e.g. agent1) without duplicating, reconciles valid settings.json workspaceDir, and ignores forbidden workspaceDir', async () => {
    const tmp = makeTmpDir('leaf-boot-existing-');
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const wsOld = path.join(tmp, 'ws-old');
      const wsNew = path.join(tmp, 'ws-new');
      const stateDbPath = path.join(dataDir, 'state.db');
      const tracesDir = path.join(dataDir, 'traces');
      const socketPath = path.join(dataDir, 'kernel.sock');
      const settingsPath = path.join(dataDir, 'settings.json');
      for (const d of [homeDir, dataDir, wsOld, wsNew]) fs.mkdirSync(d, { recursive: true });

      const seedKernel = await startKernel({ stateDbPath, tracesDir, socketPath, disableTimers: true });
      try {
        await seedKernel.server.handleRequest(
          {
            id: 'seed-agent1',
            op: 'actor.upsert',
            actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'openai/gpt-5', workDir: wsOld, budgetCents: 5000 },
          },
          'inproc:test',
        );
      } finally {
        await seedKernel.stop();
      }

      fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: '/etc' }), 'utf8');
      const env: NodeJS.ProcessEnv = {
        HOME: homeDir,
        LEAF_DATA_DIR: dataDir,
        LEAF_STATE_DB: stateDbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: socketPath,
        LEAF_SETTINGS_PATH: settingsPath,
      };
      const k1 = spawnStandaloneKernel(env);
      try {
        await k1.started;
        const db = new DatabaseSync(stateDbPath, { readOnly: true });
        try {
          const roots = db
            .prepare(`SELECT id, name, model, work_dir, budget_cents FROM actors WHERE kind = 'root'`)
            .all() as Array<{ id: string; name: string; model: string | null; work_dir: string | null; budget_cents: number }>;
          assert.equal(roots.length, 1);
          assert.equal(roots[0]?.id, 'agent1');
          assert.equal(roots[0]?.name, 'Master');
          assert.equal(roots[0]?.model, 'openai/gpt-5');
          assert.equal(roots[0]?.budget_cents, 5000);
          assert.equal(roots[0]?.work_dir, wsOld);
        } finally {
          db.close();
        }
      } finally {
        await k1.stop();
      }

      fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: wsNew }), 'utf8');
      const k2 = spawnStandaloneKernel(env);
      try {
        await k2.started;
        const db = new DatabaseSync(stateDbPath, { readOnly: true });
        try {
          const roots = db
            .prepare(`SELECT id, name, model, work_dir FROM actors WHERE kind = 'root'`)
            .all() as Array<{ id: string; model: string | null; work_dir: string | null }>;
          assert.equal(roots.length, 1);
          assert.equal(roots[0]?.id, 'agent1');
          assert.equal(roots[0]?.model, 'openai/gpt-5');
          assert.equal(roots[0]?.work_dir, fs.realpathSync(wsNew));
        } finally {
          db.close();
        }
      } finally {
        await k2.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('container-style HOME === LEAF_DATA_DIR falls back to <dataDir>/workspace instead of nesting LeafAgent inside dataDir', async () => {
    const tmp = makeTmpDir('leaf-boot-container-');
    try {
      const containerDataDir = path.join(tmp, 'container-leaf');
      fs.mkdirSync(containerDataDir, { recursive: true });
      const kernel = await startKernel(
        {
          stateDbPath: path.join(containerDataDir, 'state.db'),
          tracesDir: path.join(containerDataDir, 'traces'),
          socketPath: path.join(tmp, 'kernel.sock'),
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: containerDataDir,
        },
        { HOME: containerDataDir, LEAF_DATA_DIR: containerDataDir, LEAF_TEST_FAST_SQLITE: '1' },
      );
      try {
        const root = kernel.db.raw
          .prepare(`SELECT id, kind, status, work_dir FROM actors WHERE kind = 'root'`)
          .get() as { id: string; status: string; work_dir: string | null } | undefined;
        assert.ok(root);
        assert.equal(root.id, 'root');
        assert.equal(root.status, 'idle');
        assert.equal(root.work_dir, path.join(containerDataDir, 'workspace'));
      } finally {
        await kernel.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects custom standalone tracesDir outside dataDir (direct, child, ancestor, symlink) during root bootstrap & reconciliation', async () => {
    const tmp = makeTmpDir('leaf-boot-s1-traces-');
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const externalTracesDir = path.join(tmp, 'external-traces');
      const safeWs = path.join(tmp, 'safe-ws');
      const stateDbPath = path.join(dataDir, 'state.db');
      const settingsPath = path.join(dataDir, 'settings.json');
      const socketPath = path.join(tmp, 'kernel.sock');
      for (const d of [homeDir, dataDir, externalTracesDir, safeWs]) fs.mkdirSync(d, { recursive: true });

      const symlinkToTraces = path.join(tmp, 'link-to-external-traces');
      fs.symlinkSync(externalTracesDir, symlinkToTraces);

      for (const badTarget of [externalTracesDir, path.join(externalTracesDir, 'nested-child'), symlinkToTraces, path.join(symlinkToTraces, 'nested-child'), tmp]) {
        fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: badTarget }), 'utf8');
        const iterDb = path.join(dataDir, `state-${Math.random().toString(36).slice(2, 8)}.db`);
        const iterSock = path.join(tmp, `k-${Math.random().toString(36).slice(2, 8)}.sock`);
        const kernel = await startKernel(
          {
            stateDbPath: iterDb,
            tracesDir: externalTracesDir,
            socketPath: iterSock,
            disableTimers: true,
            bootstrapRootActor: true,
            bootstrapDataDir: dataDir,
            bootstrapSettingsPath: settingsPath,
          },
          { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_TRACES_DIR: externalTracesDir, LEAF_WORKSPACE_DIR: badTarget, LEAF_TEST_FAST_SQLITE: '1' },
        );
        try {
          const root = kernel.db.raw.prepare(`SELECT id, work_dir FROM actors WHERE kind = 'root'`).get() as { id: string; work_dir: string | null } | undefined;
          assert.ok(root);
          assert.equal(root.work_dir, path.join(dataDir, 'workspace'));
          assert.equal(fs.existsSync(path.join(homeDir, 'LeafAgent')), false);
        } finally {
          await kernel.stop();
        }
      }

      fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: safeWs }), 'utf8');
      const okKernel = await startKernel(
        {
          stateDbPath,
          tracesDir: externalTracesDir,
          socketPath,
          disableTimers: true,
          bootstrapRootActor: true,
          bootstrapDataDir: dataDir,
          bootstrapSettingsPath: settingsPath,
        },
        { HOME: homeDir, LEAF_DATA_DIR: dataDir, LEAF_TRACES_DIR: externalTracesDir, LEAF_TEST_FAST_SQLITE: '1' },
      );
      try {
        const root = okKernel.db.raw.prepare(`SELECT id, work_dir FROM actors WHERE kind = 'root'`).get() as { id: string; work_dir: string | null } | undefined;
        assert.ok(root);
        assert.equal(root.work_dir, fs.realpathSync(safeWs));
      } finally {
        await okKernel.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Held worker wait wakeup, RetentionGc reaping, and actor.resume work_dir liveness', () => {
  it('wakes parent agent waits across all held paths (actor.hold, fatal quarantine, maxStepsReached boundary, already-held register, restart hydration) while preserving existing wait semantics', async () => {
    const h = await startTestKernel({ prefix: 'leaf-held-waits-' });
    const wakeups: Array<{ actorId: string; reason: string; refId?: string | null }> = [];
    h.server.scheduler.onWakeup((ev) => wakeups.push({ actorId: ev.actorId, reason: ev.reason, refId: ev.refId }));

    try {
      const now = Date.now();
      for (const a of [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
        { id: 'w-manual', kind: 'worker', name: 'w-manual', parentId: 'agent1', status: 'running', workDir: h.dir },
        { id: 'w-cb', kind: 'worker', name: 'w-cb', parentId: 'agent1', status: 'running', workDir: h.dir },
        { id: 'w-maxsteps', kind: 'worker', name: 'w-maxsteps', parentId: 'agent1', status: 'running', workDir: h.dir },
        { id: 'w-active', kind: 'worker', name: 'w-active', parentId: 'agent1', status: 'running', workDir: h.dir },
        { id: 'w-exiting', kind: 'worker', name: 'w-exiting', parentId: 'agent1', status: 'running', workDir: h.dir },
      ]) {
        await h.client.request({ op: 'actor.upsert', actor: a });
      }

      await h.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-manual', senderId: 'agent1', kind: 'message', payload: { text: 'pending task' } },
      });

      const registerWait = (targetId: string, nextHint: string) =>
        h.client.request<{ id: string; status: string }>({ op: 'wait.register', wait: { actorId: 'agent1', waitKind: 'agent', targetId, nextHint } });
      const regManual = await registerWait('w-manual', 'check manual hold');
      const regCb = await registerWait('w-cb', 'check cb hold');
      const regMaxSteps = await registerWait('w-maxsteps', 'check max steps');
      const regActive = await registerWait('w-active', 'still running');
      const regExiting = await registerWait('w-exiting', 'normal exit');
      for (const reg of [regManual, regCb, regMaxSteps, regActive, regExiting]) assert.equal(reg.status, 'waiting');

      const readWaitStatus = (id: string) =>
        (h.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(id) as { status: string } | undefined)?.status;
      const readSatisfiedPayload = (targetId: string) => {
        const row = h.db.raw
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = ? ORDER BY seq DESC LIMIT 1`)
          .get(targetId) as { payload: string } | undefined;
        return row ? (JSON.parse(row.payload) as Record<string, unknown>) : null;
      };

      await h.client.request({ op: 'actor.hold', actorId: 'w-manual', reason: 'maintenance' });
      assert.equal(readWaitStatus(regManual.id), 'fired');
      const manualPayload = readSatisfiedPayload('w-manual');
      assert.ok(manualPayload);
      assert.equal(manualPayload.trigger, 'agent_held');
      assert.equal(h.db.raw.prepare("SELECT read_urgency FROM inbox WHERE kind='wait.satisfied' AND ref_id='w-manual'").get()?.read_urgency, 'now');
      assert.equal(manualPayload.actorStatus, 'held');
      assert.equal(manualPayload.holdReason, 'user');
      assert.equal(manualPayload.reason, 'maintenance');
      assert.match(String(manualPayload.text ?? ''), /w-manual.*held/);
      assert.equal(
        Number((h.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'w-manual' AND drained_at IS NULL`).get() as { cnt: number }).cnt),
        1,
      );

      await h.client.request({ op: 'actor.quarantine', actorId: 'w-cb', reason: 'http_400_invalid_request', fatal: true });
      assert.equal(readWaitStatus(regCb.id), 'fired');
      const cbPayload = readSatisfiedPayload('w-cb');
      assert.ok(cbPayload);
      assert.equal(cbPayload.trigger, 'agent_held');
      assert.equal(cbPayload.actorStatus, 'held');
      assert.equal(cbPayload.holdReason, 'circuit_breaker');
      assert.equal(cbPayload.reason, 'http_400_invalid_request');

      const acq = await h.client.request<{ ok: boolean; turnId?: string; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-maxsteps',
        runnerId: 'r-test',
        turnId: 'turn-maxsteps-1',
      });
      assert.equal(acq.ok, true);
      await h.client.request({
        op: 'boundary.commit',
        boundary: {
          idempotencyKey: 'idem-maxsteps-1',
          actorId: 'w-maxsteps',
          turnId: acq.turnId,
          leaseEpoch: acq.leaseEpoch,
          actorStatus: 'held',
          messages: [{ id: 'msg-maxsteps-1', turnId: acq.turnId, role: 'assistant', kind: 'say', summary: 'reached step cap', meta: { maxStepsReached: true } }],
        },
      });
      assert.equal(readWaitStatus(regMaxSteps.id), 'fired');
      const maxStepsPayload = readSatisfiedPayload('w-maxsteps');
      assert.ok(maxStepsPayload);
      assert.equal(maxStepsPayload.trigger, 'agent_held');
      assert.equal(maxStepsPayload.actorStatus, 'held');
      assert.equal(maxStepsPayload.reason, 'max_steps_reached');

      const regAlreadyHeld = await registerWait('w-cb', 'already held check');
      assert.equal(regAlreadyHeld.status, 'fired');
      const alreadyHeldPayload = readSatisfiedPayload('w-cb');
      assert.equal(alreadyHeldPayload?.trigger, 'agent_already_held');
      assert.equal(alreadyHeldPayload?.holdReason, 'circuit_breaker');

      assert.equal(readWaitStatus(regActive.id), 'waiting');
      await h.client.request({ op: 'actor.kill', actorId: 'w-exiting', reason: 'done' });
      assert.equal(readWaitStatus(regExiting.id), 'fired');
      const exitPayload = readSatisfiedPayload('w-exiting');
      assert.equal(exitPayload?.trigger, 'agent_exited');
      assert.equal(exitPayload?.exitStatus, 'killed');
      assert.ok(wakeups.some((w) => w.actorId === 'agent1' && w.reason === 'wait.satisfied'));

      await h.client.close();
      await h.server.close();

      h.db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, hold_reason, status_line, updated_at)
           VALUES ('w-restart-held', 'worker', 'w-restart-held', 'agent1', 'held', 'recovery_gate', '[circuit_open] provider outage', ?)`,
        )
        .run(now);
      h.db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, next_hint, created_at)
           VALUES ('wait-restart-held', 'agent1', 'agent', 'w-restart-held', 'waiting', 'check after restart', ?)`,
        )
        .run(now);

      const wakeups2: Array<{ actorId: string; reason: string }> = [];
      const server2 = new KernelServer(h.db, { socketPath: h.sockPath, idleSweepIntervalMs: 0 });
      server2.scheduler.onWakeup((ev) => wakeups2.push({ actorId: ev.actorId, reason: ev.reason }));
      try {
        await server2.start();
        await waitFor(() => readWaitStatus('wait-restart-held') === 'fired');
        const restartRow = h.db.raw
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'wait.satisfied' AND ref_id = 'w-restart-held'`)
          .get() as { payload: string } | undefined;
        assert.ok(restartRow);
        const restartPayload = JSON.parse(restartRow.payload) as Record<string, unknown>;
        assert.equal(restartPayload.trigger, 'agent_held_on_restart');
        assert.equal(restartPayload.actorStatus, 'held');
        assert.equal(restartPayload.holdReason, 'recovery_gate');
        assert.ok(wakeups2.some((w) => w.actorId === 'agent1' && w.reason === 'wait.satisfied'));
      } finally {
        await server2.close();
      }
    } finally {
      await h.cleanup();
    }
  });

  it('RetentionGc safely reaps long-stranded and missing-work_dir held workers, drains their pending inbox, and protects fresh/guarded/root/project held actors', () => {
    const tmp = openTempKernelDb('leaf-held-gc-');
    const existingDir = path.join(tmp.dir, 'existing-wt');
    const missingDir = path.join(tmp.dir, 'deleted-wt');
    fs.mkdirSync(existingDir, { recursive: true });
    const now = 2_000_000_000_000;
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;

    try {
      const defaults = resolveRetentionGcOptions({ env: {} });
      assert.equal(defaults.heldWorkerTtlMs, 24 * hourMs);
      assert.equal(defaults.heldMissingWorkDirWorkerTtlMs, 1 * hourMs);
      const fromEnv = resolveRetentionGcOptions({
        env: { LEAF_GC_HELD_WORKER_TTL_MS: String(12 * hourMs), LEAF_GC_HELD_MISSING_WORKDIR_WORKER_TTL_MS: String(30 * 60_000) },
      });
      assert.equal(fromEnv.heldWorkerTtlMs, 12 * hourMs);
      assert.equal(fromEnv.heldMissingWorkDirWorkerTtlMs, 30 * 60_000);

      const insActor = tmp.db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, work_dir, updated_at)
        VALUES (?, ?, ?, ?, ?, 'held', ?, ?, ?)
      `);
      const insInbox = tmp.db.raw.prepare(`
        INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
        VALUES (?, 'agent1', 'message', '{"text":"stranded"}', ?, NULL, ?)
      `);

      insActor.run('agent1', 'root', 'Master', null, null, 'circuit_breaker', missingDir, now - 30 * dayMs);
      insActor.run('w-missing-fresh', 'worker', 'w-missing-fresh', 'agent1', null, 'circuit_breaker', missingDir, now - 20 * 60_000);
      insActor.run('w-valid-fresh', 'worker', 'w-valid-fresh', 'agent1', null, 'user', existingDir, now - 5 * hourMs);

      insActor.run('w-guarded-lease', 'worker', 'w-guarded-lease', 'agent1', null, 'circuit_breaker', missingDir, now - 48 * hourMs);
      tmp.db.raw
        .prepare(
          `INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at)
           VALUES ('lease-held', 'node-remote-1', 'w-guarded-lease', ?, 'active', ?, ?, ?)`,
        )
        .run(missingDir, now - 48 * hourMs, now, now + hourMs);

      insActor.run('w-guarded-child', 'worker', 'w-guarded-child', 'agent1', null, 'user', missingDir, now - 48 * hourMs);
      tmp.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('w-live-child', 'worker', 'child', 'w-guarded-child', 'running', ?)`)
        .run(now - 10_000);

      insActor.run('w-guarded-active-turn', 'worker', 'w-guarded-active-turn', 'agent1', null, 'circuit_breaker', missingDir, now - 48 * hourMs);

      insActor.run('w-reap-missing-dir', 'worker', 'w-reap-missing-dir', 'agent1', null, 'circuit_breaker', missingDir, now - 2 * hourMs);
      insInbox.run('w-reap-missing-dir', now - 2 * hourMs, now - 2 * hourMs);
      insInbox.run('w-reap-missing-dir', now - hourMs, now - hourMs);
      tmp.db.raw
        .prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, status, created_at) VALUES ('wait-owned-held', 'w-reap-missing-dir', 'until', ?, 'waiting', ?)`)
        .run(now + hourMs, now - 2 * hourMs);

      insActor.run('w-reap-ttl', 'worker', 'w-reap-ttl', 'agent1', null, null, existingDir, now - 30 * hourMs);
      insInbox.run('w-reap-ttl', now - 29 * hourMs, now - 29 * hourMs);

      const gc = new RetentionGc(tmp.db);
      const res = gc.reapIdleWorkersInTx(now, (id) => id === 'w-guarded-active-turn');
      assert.deepEqual(res.closedHeldWorkerIds.sort(), ['w-reap-missing-dir', 'w-reap-ttl']);
      assert.deepEqual(res.closedWorkerIds.sort(), ['w-reap-missing-dir', 'w-reap-ttl']);

      const readRow = (id: string) => {
        const row = tmp.db.raw.prepare(`SELECT status, hold_reason FROM actors WHERE id = ?`).get(id) as
          | { status: string; hold_reason: string | null }
          | undefined;
        return row ? { status: row.status, hold_reason: row.hold_reason } : undefined;
      };
      assert.deepEqual(readRow('w-reap-missing-dir'), { status: 'closed', hold_reason: null });
      assert.deepEqual(readRow('w-reap-ttl'), { status: 'closed', hold_reason: null });
      assert.equal(
        Number((tmp.db.raw.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id IN ('w-reap-missing-dir', 'w-reap-ttl') AND drained_at IS NULL`).get() as { cnt: number }).cnt),
        0,
      );
      assert.equal((tmp.db.raw.prepare(`SELECT status FROM actor_waits WHERE id = 'wait-owned-held'`).get() as { status: string }).status, 'cancelled');

      for (const id of ['agent1', 'w-missing-fresh', 'w-valid-fresh', 'w-guarded-lease', 'w-guarded-child', 'w-guarded-active-turn']) {
        assert.equal(readRow(id)?.status, 'held', `expected ${id} to remain held`);
      }

      const laterRes = gc.reapIdleWorkersInTx(now + 8 * dayMs);
      assert.ok(laterRes.deletedWorkerIds.includes('w-reap-missing-dir'));
      assert.ok(laterRes.deletedWorkerIds.includes('w-reap-ttl'));
    } finally {
      tmp.cleanup();
    }
  });

  it('actor.resume validates work_dir liveness before resuming and returns structured WORK_DIR_MISSING error when deleted or non-directory', async () => {
    const h = await startTestKernel({ prefix: 'leaf-held-resume-' });
    const existingDir = path.join(h.dir, 'valid-wt');
    const missingDir = path.join(h.dir, 'deleted-wt');
    const regularFile = path.join(h.dir, 'not-a-dir.txt');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(regularFile, 'hello', 'utf8');

    try {
      const now = Date.now();
      for (const actor of [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir },
        { id: 'w-missing', kind: 'worker', name: 'w-missing', parentId: 'agent1', status: 'held', workDir: missingDir },
        { id: 'w-file', kind: 'worker', name: 'w-file', parentId: 'agent1', status: 'held', workDir: regularFile },
        { id: 'w-valid', kind: 'worker', name: 'w-valid', parentId: 'agent1', status: 'held', workDir: existingDir },
        { id: 'w-null', kind: 'worker', name: 'w-null', parentId: 'agent1', status: 'held' },
        { id: 'w-remote', kind: 'worker', name: 'w-remote', parentId: 'agent1', status: 'held', workDir: '/remote/only/path' },
      ]) {
        await h.client.request({ op: 'actor.upsert', actor });
      }

      h.db.raw
        .prepare(
          `INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at)
           VALUES ('lease-rem-1', 'node-remote-gpu', 'w-remote', '/remote/only/path', 'active', ?, ?, ?)`,
        )
        .run(now, now, now + 60_000);

      await assert.rejects(
        () => h.client.request({ op: 'actor.resume', actorId: 'w-missing' }),
        (err: unknown) => {
          const e = err as Error & { code?: string; data?: Record<string, unknown> };
          assert.equal(e.code, 'WORK_DIR_MISSING');
          assert.match(e.message, /does not exist/i);
          assert.match(e.message, /ctx actor kill w-missing/);
          assert.equal(e.data?.actorId, 'w-missing');
          assert.equal(e.data?.workDir, missingDir);
          assert.equal(e.data?.reason, 'missing');
          assert.deepEqual(e.data?.suggestedActions, ['kill', 'redelegate']);
          return true;
        },
      );
      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-missing'`).get() as { status: string }).status, 'held');

      await assert.rejects(
        () => h.client.request({ op: 'actor.resume', actorId: 'w-file' }),
        (err: unknown) => {
          const e = err as Error & { code?: string; data?: Record<string, unknown> };
          assert.equal(e.code, 'WORK_DIR_MISSING');
          assert.equal(e.data?.reason, 'not_a_directory');
          return true;
        },
      );
      assert.equal((h.db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-file'`).get() as { status: string }).status, 'held');

      assert.equal((await h.client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-valid' })).status, 'idle');
      assert.equal((await h.client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-null' })).status, 'idle');
      assert.equal((await h.client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-remote' })).status, 'idle');
    } finally {
      await h.cleanup();
    }
  });
});

it('backlog pagination ignores archival and deferrals, limits XML and expires bound issue deferrals', () => {
  const db=openKernelDb(':memory:');
  try {
    const add=db.raw.prepare('INSERT INTO issues(id,num,title,status,assignee_id,defer_until,created_at,updated_at,meta) VALUES(?,?,?,?,?,?,1,1,?)');
    add.run('I1',1,'archive','doing',null,null,'{"archived":true}');
    for(let n=2;n<505;n++) add.run('I'+n,n,'bad\u0001&','doing','x'.repeat(50000),2000,'{}');
    for(let n=505;n<1005;n++) add.run('I'+n,n,'later','todo',null,-1,'{}');
    db.raw.exec(`
      INSERT INTO actors(id,kind,name,status,issue_id,updated_at) VALUES ('quiet','worker','w','idle','I2',1);
      INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,read_urgency,deliver_at,created_at)
        VALUES ('quiet','ctrl','message','I2','next',5,5);
    `);
    const { block }=buildWorldSnapshotWithDigest({db:db.raw},{kind:'root',id:'ctrl',issueId:'I2',projectId:null},{nowMs:5000});
    assert.ok(block && block.length<14000);
    assert.doesNotMatch(block,/\u0001|deferred="true"|workers="quiet"/);
    assert.match(block,/doing="503" ready_todo="0" blocked_todo="0" deferred="500".*pages="2"/);
    const list=(page:number)=>queryIssueList(db.raw,{backlog:true,limit:500,page,nowMs:5000});
    assert.equal(list(1)[0].id,'I2');
    assert.deepEqual(list(2).map(r=>r.id), ['I502','I503','I504']);
  } finally { db.close(); }
});

it('keeps execution, approval, ordered replies and delivered tasks independent',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'i3954-'));
  const db=openKernelDb(':memory:');
  const socketPath=join(dir,'k.sock');
  const server=new KernelServer(db,{socketPath,groupCommitMs:1,idleSweepIntervalMs:0});
  const client=new KernelClient(socketPath);
  await server.start();
  await client.connect();
  try {
    const actor={id:'w',kind:'worker',name:'avoid [[I1]]',parentId:'ctrl',status:'idle'};
    await client.request({op:'actor.upsert',actor:{id:'ctrl',kind:'root',name:'ctrl',status:'idle'}});
    for(let n=1;n<=6;n++) await client.request({op:'issue.create',issue:{id:'I'+n,num:n,title:'task',...(n===2?{assigneeId:null,needsReply:true}:n===4?{ownerSignal:'needs_decision'}:n===5?{createdBy:'im:owner'}:{})}});
    const row=(id:string)=>db.raw.prepare('SELECT * FROM issues WHERE id=?').get(id)!;
    const open=()=>db.raw.prepare('SELECT issue_id FROM owner_requests WHERE resolved_at IS NULL ORDER BY issue_id').all().map(q=>q.issue_id);
    assert.equal(row('I5').assignee_id,'ctrl');
    db.raw.exec("UPDATE issues SET assignee_id='root' WHERE id='I4'");
    await client.request({op:'issue.update',issue:{id:'I4',priority:1}});
    assert.deepEqual(open(),['I2','I4']);
    assert.equal(row('I4').owner_signal,'needs_decision');
    await client.request({op:'issue.update',issue:{id:'I4',assigneeId:'root'}});
    assert.deepEqual(open(),['I2','I4']);
    for(const patch of [{status:'blocked'},{meta:{stage:'review'}},{meta:{stage:['review']}}]) await assert.rejects(client.request({op:'issue.update',issue:{id:'I1',...patch}}));
    await client.request({op:'issue.update',issue:{id:'I3',priority:1}});
    await client.request({op:'actor.upsert',actor});
    assert.equal(row('I1').status,'todo');
    const msg={kind:'delegate',targetActorId:'w',senderId:'ctrl',refId:'I1',payload:{issueIds:['I2','I3']}};
    for (const schedule of [{ when: 'every 2h' }, { _schedule: { kind: 'periodic', everyMs: 7200000 } }]) {
      await assert.rejects(client.request({
        op: 'actor.upsert', actor: { ...actor, issueId: 'I1', requireOpenIssue: true },
        delegation: { ...msg, payload: { issueIds: ['I6'], ...schedule } },
      }), /Invalid immediate delegation/);
      assert.equal(row('I1').status, 'todo');
      assert.equal(row('I6').status, 'todo');
      assert.equal(db.raw.prepare("SELECT 1 FROM inbox WHERE kind='delegate'").get(), undefined);
    }
    await assert.rejects(client.request({op:'actor.upsert',actor:{...actor,issueId:'I1',requireOpenIssue:true},delegation:{...msg,payload:{issueIds:['I999']}}}));
    assert.equal(row('I1').status,'todo');
    assert.equal(db.raw.prepare("SELECT issue_id FROM actors WHERE id='w'").get()?.issue_id,null);
    assert.equal(db.raw.prepare("SELECT 1 FROM actor_issues WHERE actor_id='w'").get(),undefined);
    await client.request({op:'inbox.post',message:msg});
    assert.equal(row('I1').status,'doing');
    assert.deepEqual(open(),['I2','I4']);
    const reply={senderId:'user',targetActorId:'ctrl',kind:'issue_say',refId:'I4',dedupKey:'cmid:reply',payload:{text:'ok'}};
    await client.request({op:'inbox.post',message:reply});
    await client.request({op:'issue.update',issue:{id:'I4',needsReply:true}});
    await client.request({op:'inbox.post',message:reply});
    assert.deepEqual(open(),['I2','I4']);
    assert.equal(row('I4').owner_signal,'needs_decision');
    db.raw.exec("UPDATE actors SET issue_id='I1' WHERE id='w'; DELETE FROM actor_issues; UPDATE issues SET status='todo',defer_until=-1 WHERE id='I1'");
    await assert.rejects(client.request({op:'actor.upsert',actor:{...actor,requireOpenIssue:true}}));
    await client.request({op:'actor.upsert',actor});
    assert.equal(row('I1').status,'todo');
    const next={...msg,refId:'I6',payload:{issueIds:['I1']}};
    await client.request({op:'inbox.post',message:{...next,kind:'message',readUrgency:'next'}});
    assert.equal(row('I6').status,'todo');
    await client.request({op:'inbox.post',message:{...next,deliverAt:Date.now()+150}});
    assert.equal(row('I6').status,'todo');
    await waitFor(()=>row('I6').status==='doing',3000);
    assert.equal(row('I1').defer_until,null);
    assert.equal(row('I1').status,'doing');
    const once={...next,dedupKey:'dispatch-1'};
    await client.request({op:'inbox.post',message:once});
    db.raw.exec("UPDATE issues SET status='todo' WHERE id='I6'");
    await client.request({op:'inbox.post',message:once});
    assert.equal(row('I6').status,'todo');
    await client.request({op:'inbox.post',message:{...next,dedupKey:'dispatch-2'}});
    assert.equal(row('I6').status,'doing');
  } finally {await client.close();await server.close();db.close();rmSync(dir,{recursive:true,force:true});}
});

it('sanitizes worker attributes and bounds complete world elements', () => {
  const db = openKernelDb(':memory:');
  try {
    const add = db.raw.prepare("INSERT INTO actors(id,kind,parent_id,name,status,updated_at) VALUES (?,'worker','ctrl',?,'running',1)");
    for (let n = 0; n < 100; n++) add.run('w'+n, 'a\u0001b' + '&'.repeat(n ? 500 : 50000));
    const { block } = buildWorldSnapshotWithDigest({ db: db.raw }, { kind:'root', id:'ctrl', issueId:null, projectId:null });
    assert.ok(block && block.length <= 32768);
    assert.doesNotMatch(block, /\u0001/);
    assert.match(block, /name="ab&amp;/);
    assert.match(block, /<workers running="100" truncated="\d+"/);
    assert.match(block, /<\/workers>\n<\/world>$/);

    db.raw.exec("INSERT INTO issues(id,num,title,created_at,updated_at) VALUES('I1',1,'question',1,1)");
    const ask = db.raw.prepare(`
      INSERT INTO owner_requests(inbox_seq, issue_id, request_num, sender_id, summary, created_at)
      VALUES (?, 'I1', ?, ?, ?, 1)`);
    for (let n = 1; n <= 20; n++) ask.run(n, n, '"'.repeat(500), '&'.repeat(500));
    const crowded = buildWorldSnapshotWithDigest({ db: db.raw }, { kind:'root', id:'ctrl', issueId:null, projectId:null });
    assert.ok(crowded.block && crowded.block.length <= 32768);
    assert.match(crowded.block, /<open_owner_requests\b[^>]*>[\s\S]*<\/open_owner_requests>/);
    assert.match(crowded.block, /<\/(?:workers|open_owner_requests|truncated[^>]*)>\n<\/world>$|<truncated sections="\d+" hint="ctx status" \/>\n<\/world>$/);
  } finally { db.close(); }
});

it('cancels an entire delayed delegation when a secondary closes and keeps it unreadable after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i3954-'));
  const dbPath = join(dir,'state.db');
  const socketPath = join(dir,'k.sock');
  try {
    for (let pass = 0; pass < 2; pass++) {
      const db = openKernelDb(dbPath);
      const server = new KernelServer(db, { socketPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(socketPath);
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir: dir, now: () => Date.now() + 10000 });
      try {
        await server.start();
        await client.connect();
        if (!pass) {
          await client.request({ op:'actor.upsert', actor:{ id:'ctrl', kind:'root', name:'ctrl', status:'idle' } });
          await client.request({ op:'actor.upsert', actor:{ id:'w', kind:'worker', parentId:'ctrl', name:'w', status:'idle' } });
          for (const num of [1,2]) {
            await client.request({ op:'issue.create', issue:{ id:'I'+num, num, title:'task' } });
          }
          const posted = await client.request<{ inboxSeq:number }>({ op:'inbox.post', message:{
            kind:'\tdelegate\n', senderId:'ctrl', targetActorId:'w', refId:'I1',
            payload:{ issueIds:['\ti2\n'] }, deliverAt:Date.now()+1000,
          } });
          assert.equal(db.raw.prepare('SELECT kind FROM inbox WHERE seq=?').get(posted.inboxSeq)?.kind, 'delegate');
          db.raw.prepare("UPDATE inbox SET kind=char(9)||'delegate'||char(10) WHERE seq=?").run(posted.inboxSeq);
          // A reader past the deadline still cannot see a delivery before the timer commits.
          assert.deepEqual(store.inbox.peekWaking('w'), []);
          assert.deepEqual(store.inbox.getBySeqs('w', [posted.inboxSeq]), []);
          assert.deepEqual(store.inbox.peek('w'), []);
          await client.request({ op:'issue.update', issue:{ id:'I2', status:'done' } });
          assert.ok(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(posted.inboxSeq)?.drained_at);
          await client.request({ op:'issue.update', issue:{ id:'I2', status:'todo' } });
          assert.equal(db.raw.prepare("SELECT status FROM issues WHERE id='I2'").get()?.status, 'todo');
        }
        const message = () => db.raw.prepare("SELECT * FROM inbox WHERE target_actor_id='w' AND ref_id='I1'").get()!;
        await waitFor(() => message().drained_at != null, 3000);
        assert.equal(message().delivered_at, null);
        assert.equal(JSON.parse(String(message().payload)).cancelledReason, 'issue_closed');
        assert.deepEqual(store.inbox.peekWaking('w'), []);
        assert.deepEqual(store.inbox.peek('w'), []);
        assert.equal(db.raw.prepare("SELECT status FROM issues WHERE id='I1'").get()?.status, 'todo');
        assert.equal(db.raw.prepare("SELECT 1 FROM actor_issues WHERE actor_id='w'").get(), undefined);
      } finally {
        store.close();
        await client.close();
        await server.close();
        db.close();
      }
    }
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

it('fits whole pending references beside escaped doing rows with a usable recovery query', () => {
  const db = openKernelDb(':memory:');
  try {
    const add = db.raw.prepare(`INSERT INTO issues(id,num,title,status,assignee_id,created_at,updated_at)
      VALUES (?,?,?,'doing','ctrl',1,1)`);
    const ask = db.raw.prepare(`INSERT INTO owner_requests(inbox_seq, issue_id, request_num, sender_id, summary, created_at)
      VALUES (?, ?, 1, ?, ?, 1)`);
    for (let i=1; i<=20; i++) {
      add.run('I'+i, i, '&'.repeat(175));
      ask.run(i,'I'+i,'x'+'"'.repeat(99),'&'.repeat(175));
    }
    const { block } = buildWorldSnapshotWithDigest({db:db.raw}, {kind:'root',id:'ctrl',issueId:null,projectId:null});
    assert.ok(block && block.length <= 32768);
    assert.match(block, /<doing /);
    assert.match(block, /<open_owner_requests truncated="\d+">/);
    assert.match(block, /<request issue="I1" ref="Q1"/);
    const sql = block.match(/<more total="20" hint="ctx sql '([^']+)'/);
    assert.ok(sql);
    assert.equal(db.raw.prepare(sql[1]).all().length,20);
  } finally { db.close(); }
});

it('retains explicit secondary bindings in JSON-string dispatches through close and reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'i3954-json-'));
  const db = openKernelDb(':memory:');
  const server = new KernelServer(db, { socketPath: join(dir,'k.sock'), groupCommitMs:1, idleSweepIntervalMs:0 });
  const send = (input: Record<string, unknown>) => server.handleRequest({ id:crypto.randomUUID(), ...input } as Parameters<KernelServer['handleRequest']>[0]);
  try {
    await server.start();
    await send({ op:'actor.upsert', actor:{ id:'ctrl', kind:'root', name:'ctrl', status:'idle' } });
    await send({ op:'actor.upsert', actor:{ id:'w', kind:'worker', name:'w', parentId:'ctrl', status:'idle' } });
    for (const num of [1,2,3,4]) await send({ op:'issue.create', issue:{ id:'I'+num, num, title:'task' } });
    const deliverAt = Date.now()+800;
    const base = { kind:'delegate', targetActorId:'w', senderId:'ctrl', refId:'I1', deliverAt };
    for (const prefix of ['', '\uFEFF', '\u00a0']) {
      const payload = prefix + JSON.stringify({ issueIds:['I2'], goal:'check' });
      const result = await send({ op:'inbox.post', message:{ ...base, payload, ...(!prefix ? {replyTo:'hi'} : {}) } }) as { inboxSeq:number };
      const stored = JSON.parse(String(db.raw.prepare('SELECT payload FROM inbox WHERE seq=?').get(result.inboxSeq)?.payload));
      assert.deepEqual(stored.issueIds,['I2']);
      if (!prefix) assert.equal(stored.replyTo,'hi');
    }
    await send({ op:'inbox.post', message:{ ...base, refId:'I3', replyTo:'keep', payload:'\uFEFF{"issueIds":["I4"]}' } });
    await send({ op:'issue.update', issue:{ id:'I2', status:'done' } });
    assert.equal(db.raw.prepare("SELECT count(*) n FROM inbox WHERE ref_id='I1' AND drained_at IS NOT NULL AND json_extract(payload,'$.cancelled')=1").get()?.n,3);
    await send({ op:'issue.update', issue:{ id:'I2', status:'todo' } });
    await waitFor(() => db.raw.prepare("SELECT status FROM issues WHERE id='I4'").get()?.status === 'doing', 5000);
    assert.deepEqual(db.raw.prepare('SELECT status FROM issues ORDER BY num').all().map(r=>r.status), ['todo','todo','doing','doing']);
    assert.deepEqual(db.raw.prepare("SELECT issue_id FROM actor_issues WHERE actor_id='w' ORDER BY issue_id").all().map(r=>r.issue_id), ['I3','I4']);
  } finally {
    await server.close();
    db.close();
    rmSync(dir, {recursive:true,force:true});
  }
});

{
  function withMockedStatSync<T>(
    overrides: Record<string, () => fs.Stats>,
    fn: () => T,
  ): T {
    const origStatSync = fs.statSync;
    (fs as unknown as { statSync: typeof fs.statSync }).statSync = ((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const key = typeof p === 'string' ? p : String(p);
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        return overrides[key]!();
      }
      return (origStatSync as unknown as (...args: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync;
    try {
      return fn();
    } finally {
      (fs as unknown as { statSync: typeof fs.statSync }).statSync = origStatSync;
    }
  }

  async function withMockedStatSyncAsync<T>(
    overrides: Record<string, () => fs.Stats>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const origStatSync = fs.statSync;
    (fs as unknown as { statSync: typeof fs.statSync }).statSync = ((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      const key = typeof p === 'string' ? p : String(p);
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        return overrides[key]!();
      }
      return (origStatSync as unknown as (...args: unknown[]) => fs.Stats)(p, ...rest);
    }) as typeof fs.statSync;
    try {
      return await fn();
    } finally {
      (fs as unknown as { statSync: typeof fs.statSync }).statSync = origStatSync;
    }
  }

  function makeErrno(code: string, message: string): NodeJS.ErrnoException {
    return Object.assign(new Error(message), { code });
  }

  describe('Kernel stability regressions: P1 #2 work_dir errors, P2 #1 held GC cursor timer hydration', () => {
    it('P1 #2a: probeWorkDir and RetentionGc distinguish definite missing (ENOENT/ENOTDIR/file) from transient/permission errors (EACCES/EIO/EPERM/EBUSY)', () => {
      const dir = makeTmpDir('leaf-p1-2-gc-');
      const normalDir = path.join(dir, 'normal-wt');
      const missingEnoent = path.join(dir, 'missing-enoent');
      const regularFile = path.join(dir, 'not-a-dir.txt');
      const missingEnotdir = path.join(regularFile, 'child-dir');
      const errEacces = path.join(dir, 'mount-eacces');
      const errEio = path.join(dir, 'mount-eio');
      const errEperm = path.join(dir, 'mount-eperm');
      const errEbusy = path.join(dir, 'mount-ebusy');
      fs.mkdirSync(normalDir, { recursive: true });
      fs.writeFileSync(regularFile, 'plain-file', 'utf8');

      const db = openKernelDb(path.join(dir, 'state.db'));
      const now = 2_000_000_000_000;
      const hourMs = 3_600_000;

      try {
        const overrides: Record<string, () => fs.Stats> = {
          [errEacces]: () => {
            throw makeErrno('EACCES', `EACCES: permission denied, stat '${errEacces}'`);
          },
          [errEio]: () => {
            throw makeErrno('EIO', `EIO: i/o error, stat '${errEio}'`);
          },
          [errEperm]: () => {
            throw makeErrno('EPERM', `EPERM: operation not permitted, stat '${errEperm}'`);
          },
          [errEbusy]: () => {
            throw makeErrno('EBUSY', `EBUSY: resource busy or locked, stat '${errEbusy}'`);
          },
        };

        withMockedStatSync(overrides, () => {
          // Direct probeWorkDir classification assertions
          assert.deepEqual(probeWorkDir(normalDir), { state: 'ok' });
          assert.deepEqual(probeWorkDir(missingEnoent), {
            state: 'missing',
            reason: 'missing',
            errno: 'ENOENT',
          });
          assert.deepEqual(probeWorkDir(missingEnotdir), {
            state: 'missing',
            reason: 'missing',
            errno: 'ENOTDIR',
          });
          assert.deepEqual(probeWorkDir(regularFile), {
            state: 'missing',
            reason: 'not_a_directory',
          });
          const eaccesProbe = probeWorkDir(errEacces);
          assert.equal(eaccesProbe.state, 'inaccessible');
          assert.equal(eaccesProbe.errno, 'EACCES');
          const eioProbe = probeWorkDir(errEio);
          assert.equal(eioProbe.state, 'inaccessible');
          assert.equal(eioProbe.errno, 'EIO');

          const insActor = db.raw.prepare(`
            INSERT INTO actors (id, kind, name, parent_id, status, hold_reason, work_dir, updated_at)
            VALUES (?, 'worker', ?, 'agent1', 'held', 'user', ?, ?)
          `);
          const insInbox = db.raw.prepare(`
            INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
            VALUES (?, 'agent1', 'message', '{"text":"keep-me"}', ?, NULL, ?)
          `);
          const insWait = db.raw.prepare(`
            INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, status, created_at)
            VALUES (?, ?, 'until', ?, 'waiting', ?)
          `);

          // Seed 7 held workers aged 2h (>1h missing-dir cutoff, <24h held TTL cutoff)
          const cases: Array<[string, string]> = [
            ['w-enoent', missingEnoent],
            ['w-enotdir', missingEnotdir],
            ['w-file', regularFile],
            ['w-eacces', errEacces],
            ['w-eio', errEio],
            ['w-eperm', errEperm],
            ['w-ebusy', errEbusy],
            ['w-normal', normalDir],
          ];
          for (const [id, workDir] of cases) {
            insActor.run(id, id, workDir, now - 2 * hourMs);
            insInbox.run(id, now - 2 * hourMs, now - 2 * hourMs);
            insWait.run(`wait-${id}`, id, now + hourMs, now - 2 * hourMs);
          }

          const gc = new RetentionGc(db);
          const res = gc.reapIdleWorkersInTx(now);

          // ONLY definitely missing work_dirs (ENOENT, ENOTDIR, regular file) are reaped early at 1h
          assert.deepEqual(res.closedHeldWorkerIds.sort(), ['w-enoent', 'w-enotdir', 'w-file']);

          for (const id of ['w-enoent', 'w-enotdir', 'w-file']) {
            const actor = db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string };
            const pending = db.raw
              .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL`)
              .get(id) as { cnt: number };
            const wait = db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(`wait-${id}`) as {
              status: string;
            };
            assert.equal(actor.status, 'closed', `${id} must be closed`);
            assert.equal(Number(pending.cnt), 0, `${id} pending inbox must be drained`);
            assert.equal(wait.status, 'cancelled', `${id} owned wait must be cancelled`);
          }

          // Transient/permission errors (EACCES, EIO, EPERM, EBUSY) and normal dir MUST preserve state completely
          for (const id of ['w-eacces', 'w-eio', 'w-eperm', 'w-ebusy', 'w-normal']) {
            const actor = db.raw
              .prepare(`SELECT status, hold_reason FROM actors WHERE id = ?`)
              .get(id) as { status: string; hold_reason: string | null };
            const pending = db.raw
              .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL`)
              .get(id) as { cnt: number };
            const wait = db.raw.prepare(`SELECT status FROM actor_waits WHERE id = ?`).get(`wait-${id}`) as {
              status: string;
            };
            assert.equal(actor.status, 'held', `${id} must stay held`);
            assert.equal(actor.hold_reason, 'user', `${id} must preserve hold_reason`);
            assert.equal(Number(pending.cnt), 1, `${id} pending inbox must NOT be drained`);
            assert.equal(wait.status, 'waiting', `${id} owned wait must NOT be cancelled`);
          }
        });
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('P1 #2b: actor.resume distinguishes WORK_DIR_MISSING (ENOENT/ENOTDIR/file) from WORK_DIR_UNACCESSIBLE (EACCES/EIO) with original errno and allows normal directory', async () => {
      const dir = makeTmpDir('leaf-p1-2-resume-');
      const normalDir = path.join(dir, 'normal-wt');
      const missingEnoent = path.join(dir, 'missing-enoent');
      const regularFile = path.join(dir, 'not-a-dir.txt');
      const missingEnotdir = path.join(regularFile, 'child');
      const errEacces = path.join(dir, 'mount-eacces');
      const errEio = path.join(dir, 'mount-eio');
      fs.mkdirSync(normalDir, { recursive: true });
      fs.writeFileSync(regularFile, 'file-body', 'utf8');

      const db = openKernelDb(path.join(dir, 'state.db'));
      const sock = path.join(dir, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sock, idleSweepIntervalMs: 0 });
      const client = new KernelClient(sock);

      try {
        await server.start();
        await client.connect();

        for (const a of [
          { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
          { id: 'w-enoent', kind: 'worker', name: 'w-enoent', parentId: 'agent1', status: 'held', workDir: missingEnoent },
          { id: 'w-enotdir', kind: 'worker', name: 'w-enotdir', parentId: 'agent1', status: 'held', workDir: missingEnotdir },
          { id: 'w-file', kind: 'worker', name: 'w-file', parentId: 'agent1', status: 'held', workDir: regularFile },
          { id: 'w-eacces', kind: 'worker', name: 'w-eacces', parentId: 'agent1', status: 'held', workDir: errEacces },
          { id: 'w-eio', kind: 'worker', name: 'w-eio', parentId: 'agent1', status: 'held', workDir: errEio },
          { id: 'w-normal', kind: 'worker', name: 'w-normal', parentId: 'agent1', status: 'held', workDir: normalDir },
        ]) {
          await client.request({ op: 'actor.upsert', actor: a });
        }

        await withMockedStatSyncAsync(
          {
            [errEacces]: () => {
              throw makeErrno('EACCES', `EACCES: permission denied, stat '${errEacces}'`);
            },
            [errEio]: () => {
              throw makeErrno('EIO', `EIO: i/o error, stat '${errEio}'`);
            },
          },
          async () => {
            // ENOENT -> WORK_DIR_MISSING
            await assert.rejects(
              () => client.request({ op: 'actor.resume', actorId: 'w-enoent' }),
              (err: unknown) => {
                const e = err as Error & { code?: string; data?: Record<string, unknown> };
                assert.equal(e.code, 'WORK_DIR_MISSING');
                assert.equal(e.data?.reason, 'missing');
                assert.equal(e.data?.errno, 'ENOENT');
                return true;
              },
            );

            // ENOTDIR -> WORK_DIR_MISSING
            await assert.rejects(
              () => client.request({ op: 'actor.resume', actorId: 'w-enotdir' }),
              (err: unknown) => {
                const e = err as Error & { code?: string; data?: Record<string, unknown> };
                assert.equal(e.code, 'WORK_DIR_MISSING');
                assert.equal(e.data?.reason, 'missing');
                assert.equal(e.data?.errno, 'ENOTDIR');
                return true;
              },
            );

            // Regular file -> WORK_DIR_MISSING (not_a_directory)
            await assert.rejects(
              () => client.request({ op: 'actor.resume', actorId: 'w-file' }),
              (err: unknown) => {
                const e = err as Error & { code?: string; data?: Record<string, unknown> };
                assert.equal(e.code, 'WORK_DIR_MISSING');
                assert.equal(e.data?.reason, 'not_a_directory');
                return true;
              },
            );

            // EACCES -> WORK_DIR_UNACCESSIBLE preserving errno
            await assert.rejects(
              () => client.request({ op: 'actor.resume', actorId: 'w-eacces' }),
              (err: unknown) => {
                const e = err as Error & { code?: string; data?: Record<string, unknown> };
                assert.equal(e.code, 'WORK_DIR_UNACCESSIBLE');
                assert.match(e.message, /EACCES/);
                assert.equal(e.data?.reason, 'inaccessible');
                assert.equal(e.data?.errno, 'EACCES');
                assert.equal(e.data?.retryable, true);
                return true;
              },
            );

            // EIO -> WORK_DIR_UNACCESSIBLE preserving errno
            await assert.rejects(
              () => client.request({ op: 'actor.resume', actorId: 'w-eio' }),
              (err: unknown) => {
                const e = err as Error & { code?: string; data?: Record<string, unknown> };
                assert.equal(e.code, 'WORK_DIR_UNACCESSIBLE');
                assert.match(e.message, /EIO/);
                assert.equal(e.data?.reason, 'inaccessible');
                assert.equal(e.data?.errno, 'EIO');
                assert.equal(e.data?.retryable, true);
                return true;
              },
            );

            // Inaccessible actors remain held (not corrupted or closed)
            for (const id of ['w-eacces', 'w-eio']) {
              const row = db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string };
              assert.equal(row.status, 'held');
            }

            // Normal existing directory -> resumes cleanly
            const okRes = await client.request<{ status: string }>({ op: 'actor.resume', actorId: 'w-normal' });
            assert.equal(okRes.status, 'idle');
          },
        );
      } finally {
        await client.close().catch(() => {});
        await server.close().catch(() => {});
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('P2 #1: RetentionGc advances deterministic (updated_at, id) cursor across held batches so worker #101 with missing work_dir is never starved by 100 valid held workers', () => {
      const dir = makeTmpDir('leaf-p2-1-cursor-');
      const validDir = path.join(dir, 'valid-wt');
      const missingDir = path.join(dir, 'missing-wt');
      const laterDeletedDir = path.join(dir, 'later-deleted-wt');
      fs.mkdirSync(validDir, { recursive: true });
      fs.mkdirSync(laterDeletedDir, { recursive: true });

      const db = openKernelDb(path.join(dir, 'state.db'));
      const now = 2_000_000_000_000;
      const hourMs = 3_600_000;

      try {
        const insActor = db.raw.prepare(`
          INSERT INTO actors (id, kind, name, parent_id, status, hold_reason, work_dir, updated_at)
          VALUES (?, 'worker', ?, 'agent1', 'held', 'user', ?, ?)
        `);
        const insInbox = db.raw.prepare(`
          INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
          VALUES (?, 'agent1', 'message', '{"text":"queued"}', ?, NULL, ?)
        `);

        // Seed 100 valid-dir held workers older than worker #101 (so naive LIMIT 100 always returns only these 100)
        for (let i = 1; i <= 100; i += 1) {
          const id = `w-${String(i).padStart(3, '0')}`;
          const workDir = i === 10 ? laterDeletedDir : validDir;
          insActor.run(id, id, workDir, now - 3 * hourMs + i * 1_000);
        }

        // Seed worker #101 (newer than all 100 above, >1h missing-dir cutoff) with missing work_dir + pending inbox
        insActor.run('w-101-missing', 'w-101-missing', missingDir, now - 2 * hourMs);
        insInbox.run('w-101-missing', now - 2 * hourMs, now - 2 * hourMs);

        // Also test identical updated_at tie-breaking past batch boundary (#102..#105 all share exact timestamp)
        const sharedTs = now - 2 * hourMs + 50_000;
        insActor.run('w-102-same-ts', 'w-102-same-ts', validDir, sharedTs);
        insActor.run('w-103-same-ts-missing', 'w-103-same-ts-missing', missingDir, sharedTs);

        // Cycle 1: strictly bounded to first 100 candidates (0 reaped), persists cursor at w-100
        const gc1 = new RetentionGc(db);
        const res1 = gc1.reapIdleWorkersInTx(now);
        assert.deepEqual(res1.closedHeldWorkerIds, []);
        const cursorAfter1 = db.raw
          .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
          .get(HELD_WORKER_SCAN_CURSOR_KEY) as { val: string } | undefined;
        assert.ok(cursorAfter1?.val, 'cursor must persist when full batch of 100 was scanned');
        const parsedCursor1 = JSON.parse(cursorAfter1.val) as { updatedAt: number; id: string };
        assert.equal(parsedCursor1.id, 'w-100');

        // Cycle 2 on a fresh RetentionGc instance (simulates kernel restart): resumes after w-100 and reaps #101 & #103!
        const gc2 = new RetentionGc(db);
        const res2 = gc2.reapIdleWorkersInTx(now);
        assert.deepEqual(res2.closedHeldWorkerIds.sort(), ['w-101-missing', 'w-103-same-ts-missing']);
        const pending101 = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'w-101-missing' AND drained_at IS NULL`)
          .get() as { cnt: number };
        assert.equal(Number(pending101.cnt), 0);

        // Tail batch had < 100 rows -> cursor resets cleanly to start (meta row removed)
        const cursorAfter2 = db.raw
          .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
          .get(HELD_WORKER_SCAN_CURSOR_KEY) as { val: string } | undefined;
        assert.equal(cursorAfter2, undefined, 'cursor must reset after reaching end of held candidates');

        // Wrap-around verification: delete w-010's work_dir -> Cycle 3 wraps to start and reaps w-010 immediately!
        fs.rmSync(laterDeletedDir, { recursive: true, force: true });
        const res3 = gc2.reapIdleWorkersInTx(now);
        assert.deepEqual(res3.closedHeldWorkerIds, ['w-010']);
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('after sync_actions pruning, restart TimerScheduler hydration never resurrects answered scheduled needsReply asks or breaks DiscoveryShadowTracker ready count', async () => {
      const dir = makeTmpDir('leaf-i3844-repro-');
      const dbPath = path.join(dir, 'state.db');
      const sock = path.join(dir, 'kernel.sock');
      const db1 = openKernelDb(dbPath);
      const server1 = new KernelServer(db1, { socketPath: sock, idleSweepIntervalMs: 0 });
      const client1 = new KernelClient(sock);

      let issueId = '';
      let notifyIssueId = '';
      let scheduledAskSeq = 0;

      try {
        await server1.start();
        await client1.connect();

        await client1.request({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
        });

        const created = await client1.request<{ id: string }>({
          op: 'issue.create',
          issue: { title: 'Scheduled question todo', status: 'todo', createdBy: 'agent1', assigneeId: 'agent1' },
        });
        issueId = created.id;

        const createdNotify = await client1.request<{ id: string }>({
          op: 'issue.create',
          issue: { title: 'Scheduled notify todo', status: 'todo', createdBy: 'agent1', assigneeId: 'agent1' },
        });
        notifyIssueId = createdNotify.id;

        // 1. Schedule future issue_say (needsReply=true) AND a scheduled notify issue_say
        const deliverAt = Date.now() + 140;
        const askPost = await client1.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          callerActorId: 'agent1',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: issueId,
            needsReply: true,
            deliverAt,
            payload: { text: 'Should we ship option A or B?' },
          },
        });
        scheduledAskSeq = askPost.inboxSeq;

        const notifyPost = await client1.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          callerActorId: 'agent1',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'issue_say',
            refId: notifyIssueId,
            deliverAt,
            payload: { text: 'Heads-up scheduled status update', signal: 'notify' },
          },
        });
        const scheduledNotifySeq = notifyPost.inboxSeq;

        // Before delivery: inbox.delivered_at is NULL
        const preAskRow = db1.raw
          .prepare(`SELECT delivered_at FROM inbox WHERE seq = ?`)
          .get(scheduledAskSeq) as { delivered_at: number | null };
        assert.equal(preAskRow.delivered_at, null);

        // 2. Wait for scheduled delivery to fire
        await waitFor(() => {
          const iss = db1.raw
            .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
            .get(issueId) as { owner_signal: string | null } | undefined;
          const notifIss = db1.raw
            .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
            .get(notifyIssueId) as { owner_signal: string | null } | undefined;
          return iss?.owner_signal === 'needs_decision' && notifIss?.owner_signal === 'notify';
        });

        const deliveredAskRow = db1.raw
          .prepare(`SELECT delivered_at FROM inbox WHERE seq = ?`)
          .get(scheduledAskSeq) as { delivered_at: number | null };
        const deliveredNotifyRow = db1.raw
          .prepare(`SELECT delivered_at FROM inbox WHERE seq = ?`)
          .get(scheduledNotifySeq) as { delivered_at: number | null };
        assert.ok(deliveredAskRow.delivered_at !== null, 'scheduled ask must latch durable inbox.delivered_at on delivery');
        assert.ok(deliveredNotifyRow.delivered_at !== null, 'scheduled notify must latch durable inbox.delivered_at on delivery');

        // 3. Owner answers both issues -> owner_requests resolved as 'answered', issues.owner_signal = 'quiet'
        await client1.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'agent1',
            senderId: 'user',
            kind: 'issue_say',
            refId: issueId,
            payload: { text: 'Go with option A' },
          },
        });
        await client1.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'agent1',
            senderId: 'user',
            kind: 'issue_say',
            refId: notifyIssueId,
            payload: { text: 'Ack, thanks' },
          },
        });

        const reqAfterAnswer = db1.raw
          .prepare(`SELECT resolved_at, resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
          .get(scheduledAskSeq) as { resolved_at: number | null; resolved_reason: string | null };
        assert.ok(reqAfterAnswer.resolved_at !== null);
        assert.equal(reqAfterAnswer.resolved_reason, 'answered');

        const issAfterAnswer = db1.raw
          .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
          .get(issueId) as { owner_signal: string | null };
        assert.equal(issAfterAnswer.owner_signal, 'quiet');

        await client1.close();
        await server1.close();

        // 4. Prune sync_actions via RetentionGc.pruneSyncActionsInTx (>7d retention) so delivery sync_actions are gone
        const eightDaysMs = 8 * 24 * 60 * 60 * 1000;
        const now = Date.now();
        db1.raw.prepare(`UPDATE sync_actions SET ts = ?`).run(now - eightDaysMs);
        db1.appendSyncAction('actor', 'agent1', 'upsert', { id: 'agent1', status: 'idle' }, now);

        const gc = new RetentionGc(db1);
        const pruneRes = gc.pruneSyncActionsInTx(now);
        assert.ok(pruneRes.pruned > 0, 'RetentionGc must prune old sync_actions');
        const remainingInboxSync = db1.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ?`)
          .get(String(scheduledAskSeq)) as { cnt: number };
        assert.equal(Number(remainingInboxSync.cnt), 0, 'delivery sync_action for scheduled ask must be pruned');
        const syncSeqBeforeRestart = Number(
          (db1.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions`).get() as { max_seq: number }).max_seq,
        );
        db1.close();

        // 5. Restart KernelServer (runs TimerScheduler.hydrateInboxTimers)
        const db2 = openKernelDb(dbPath);
        const shadowLogs: string[] = [];
        const server2 = new KernelServer(db2, {
          socketPath: sock,
          idleSweepIntervalMs: 0,
          logStream: { write: (chunk: string) => shadowLogs.push(chunk) },
        });
        try {
          await server2.start();
          // Allow any async queued hydration writes (if a regression tried to enqueue them) to flush
          await server2.queue.enqueue(() => true);
          await new Promise((r) => setTimeout(r, 80));

          const issAfterRestart = db2.raw
            .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
            .get(issueId) as { owner_signal: string | null };
          const notifyAfterRestart = db2.raw
            .prepare(`SELECT owner_signal FROM issues WHERE id = ?`)
            .get(notifyIssueId) as { owner_signal: string | null };
          assert.equal(issAfterRestart.owner_signal, 'quiet', 'I3844: restart hydration must NOT resurrect needs_decision');
          assert.equal(notifyAfterRestart.owner_signal, 'quiet', 'I3844: restart hydration must NOT resurrect notify');

          const reqAfterRestart = db2.raw
            .prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`)
            .get(scheduledAskSeq) as { resolved_reason: string | null };
          assert.equal(reqAfterRestart.resolved_reason, 'answered');

          const bogusDeliverySyncs = db2.raw
            .prepare(`SELECT COUNT(*) AS cnt FROM sync_actions WHERE seq > ? AND entity_type = 'inbox' AND entity_id = ?`)
            .get(syncSeqBeforeRestart, String(scheduledAskSeq)) as { cnt: number };
          assert.equal(Number(bogusDeliverySyncs.cnt), 0, 'must not re-emit inbox delivery sync_action on restart');

          // 6. Verify DiscoveryShadowTracker (via real KernelServer idle sweep) still counts BOTH executable todo issues
          const evalNow = Date.now();
          db2.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
               VALUES ('w-d1', 'worker', 'w-d1', 'agent1', 'running', ?),
                      ('w-d2', 'worker', 'w-d2', 'agent1', 'running', ?),
                      ('w-d3', 'worker', 'w-d3', 'agent1', 'running', ?),
                      ('w-d4', 'worker', 'w-d4', 'agent1', 'running', ?)`,
            )
            .run(evalNow, evalNow, evalNow, evalNow);
          server2.timers.onWorkerActivated(evalNow);
          db2.raw
            .prepare(`UPDATE actors SET status = 'exited', updated_at = ? WHERE id IN ('w-d1', 'w-d2', 'w-d3', 'w-d4')`)
            .run(evalNow + 60_000);
          await server2.timers.sweepIdleProjects(evalNow + 60_000);
          const shadowEvents = shadowLogs
            .join('')
            .split('\n')
            .filter((l) => l.trim().length > 0)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
            .filter((ev) => ev.event === 'discovery_trigger_shadow');
          const ruleA = shadowEvents.find((e) => e.rule === 'A');
          assert.ok(ruleA, 'expected Rule A discovery_trigger_shadow event');
          assert.equal(
            ruleA.readyTodoCount,
            2,
            'DiscoveryShadowTracker must count both answered/quiet todo issues (zero undercount)',
          );
        } finally {
          await server2.close();
          db2.close();
        }
      } finally {
        await client1.close().catch(() => {});
        await server1.close().catch(() => {});
        try {
          db1.close();
        } catch {
          // already closed
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('(F1): execActorPatch refuses to silently downgrade worktree isolation or drop writeScope on workDir-only patches', async () => {
      const dir = makeTmpDir('leaf-i5201-actor-patch-ws-');
      const repoDir = path.join(dir, 'repo');
      const wtDir = path.join(dir, 'wt-1');
      const symlinkToWt = path.join(dir, 'wt-1-link');
      const scopedDir = path.join(dir, 'scoped-dir');
      const unscopedDir = path.join(dir, 'unscoped-dir');
      const otherDir = path.join(dir, 'other-dir');
      const tracesDir = path.join(dir, 'traces');
      for (const p of [repoDir, wtDir, scopedDir, unscopedDir, otherDir, tracesDir]) {
        fs.mkdirSync(p, { recursive: true });
      }
      fs.symlinkSync(wtDir, symlinkToWt);

      const stateDbPath = path.join(dir, 'state.db');
      const socketPath = path.join(dir, 'kernel.sock');
      const k = await startKernel({ stateDbPath, tracesDir, socketPath, disableTimers: true });
      const client = new KernelClient(socketPath);
      try {
        await client.connect();
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-wt',
            kind: 'worker',
            name: 'w-wt',
            status: 'idle',
            workDir: wtDir,
            workspace: {
              kind: 'worktree',
              id: 'wt-1',
              root: wtDir,
              repo: repoDir,
              branch: 'leaf/w-wt/head',
              writeScope: ['packages/runner/**'],
            },
          },
        });

        // 1. workDir-only patch to parent repo or null MUST fail with INVALID_ARGUMENT and leave workspace untouched
        for (const badWorkDir of [repoDir, null]) {
          await assert.rejects(
            () =>
              client.request({
                op: 'actor.patch',
                actorId: 'w-wt',
                patch: { workDir: badWorkDir },
              }),
            (err: unknown) => {
              const e = err as { code?: string; message?: string };
              assert.equal(e.code, 'INVALID_ARGUMENT');
              assert.match(String(e.message ?? ''), /Cannot patch workDir without explicit workspace/);
              return true;
            },
          );
        }
        const afterRejected = await client.request<ActorRecord | null>({
          op: 'actor.get',
          actorId: 'w-wt',
        });
        assert.ok(afterRejected);
        assert.equal(afterRejected.workDir, wtDir);
        assert.deepEqual(afterRejected.workspace, {
          kind: 'worktree',
          id: 'wt-1',
          root: wtDir,
          repo: repoDir,
          branch: 'leaf/w-wt/head',
          writeScope: ['packages/runner/**'],
        });

        // 2. Same-realpath workDir patch preserves worktree binding & writeScope unchanged
        const sameRealpath = await client.request<{ actor: ActorRecord }>({
          op: 'actor.patch',
          actorId: 'w-wt',
          patch: { workDir: symlinkToWt },
        });
        assert.equal(sameRealpath.actor.workspace?.kind, 'worktree');
        if (sameRealpath.actor.workspace?.kind === 'worktree') {
          assert.deepEqual(sameRealpath.actor.workspace.writeScope, ['packages/runner/**']);
          assert.equal(sameRealpath.actor.workspace.branch, 'leaf/w-wt/head');
        }

        // 3. Scoped dir workspace also rejects workDir-only patch to another directory that would drop writeScope
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-scoped-dir',
            kind: 'worker',
            name: 'w-scoped-dir',
            status: 'idle',
            workDir: scopedDir,
            workspace: {
              kind: 'dir',
              root: scopedDir,
              writeScope: ['src/**'],
            },
          },
        });
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.patch',
              actorId: 'w-scoped-dir',
              patch: { workDir: otherDir },
            }),
          (err: unknown) => (err as { code?: string }).code === 'INVALID_ARGUMENT',
        );

        // 4. Unscoped dir workspace continues to allow legacy workDir-only rebinding
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'w-unscoped-dir',
            kind: 'worker',
            name: 'w-unscoped-dir',
            status: 'idle',
            workDir: unscopedDir,
            workspace: { kind: 'dir', root: unscopedDir },
          },
        });
        const patchedUnscoped = await client.request<{ actor: ActorRecord }>({
          op: 'actor.patch',
          actorId: 'w-unscoped-dir',
          patch: { workDir: otherDir },
        });
        assert.equal(patchedUnscoped.actor.workDir, otherDir);
        assert.deepEqual(patchedUnscoped.actor.workspace, { kind: 'dir', root: otherDir });
      } finally {
        await client.close();
        await k.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('inbox.drain returns exact drainedSeqs on partial/concurrent/duplicate/scoped drains and actor.kill/hold/resume fail closed on missing actors without writing sync_actions', async () => {
      const dir = makeTmpDir('leaf-i5383-i5392-kernel-');
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      const sock = path.join(dir, 'kernel.sock');
      const k = await startKernel({
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sock,
        idleSweepIntervalMs: 0,
        groupCommitMs: 1,
      });
      const client = new KernelClient(sock);
      try {
        await client.connect();
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w-alpha', kind: 'worker', name: 'w-alpha', parentId: 'root', status: 'idle' },
        });
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w-beta', kind: 'worker', name: 'w-beta', parentId: 'root', status: 'idle' },
        });

        const s1 = (
          await client.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: { targetActorId: 'w-alpha', senderId: 'root', kind: 'message', payload: { text: 'm1' } },
          })
        ).inboxSeq;
        const s2 = (
          await client.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: { targetActorId: 'w-alpha', senderId: 'root', kind: 'message', payload: { text: 'm2' } },
          })
        ).inboxSeq;
        const s3 = (
          await client.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: { targetActorId: 'w-alpha', senderId: 'root', kind: 'message', payload: { text: 'm3' } },
          })
        ).inboxSeq;
        const sBeta = (
          await client.request<{ inboxSeq: number }>({
            op: 'inbox.post',
            message: { targetActorId: 'w-beta', senderId: 'root', kind: 'message', payload: { text: 'beta' } },
          })
        ).inboxSeq;

        // Duplicate seq in first drain + partial overlap in second drain + cross-actor scoped skip
        const d1 = await client.request<{ drained: number; drainedSeqs: number[] }>({
          op: 'inbox.drain',
          ownerActorId: 'w-alpha',
          seqs: [s1, s2, s2, sBeta],
        });
        assert.equal(d1.drained, 2);
        assert.deepEqual(d1.drainedSeqs, [s1, s2]);

        const d2 = await client.request<{ drained: number; drainedSeqs: number[] }>({
          op: 'inbox.drain',
          ownerActorId: 'w-alpha',
          seqs: [s1, s2, s3],
        });
        assert.equal(d2.drained, 1);
        assert.deepEqual(d2.drainedSeqs, [s3]);

        const d3 = await client.request<{ drained: number; drainedSeqs: number[] }>({
          op: 'inbox.drain',
          ownerActorId: 'w-alpha',
          seqs: [s1, s2, s3],
        });
        assert.equal(d3.drained, 0);
        assert.deepEqual(d3.drainedSeqs, []);

        // Nonexistent actor kill/hold/resume must fail with ACTOR_NOT_FOUND and zero sync_actions writes
        const syncBefore = Number(
          (k.db.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions`).get() as { m: number }).m,
        );
        await assert.rejects(
          () => client.request({ op: 'actor.kill', actorId: 'ghost-missing-actor', reason: 'cleanup' }),
          (err: unknown) =>
            (err as { code?: string }).code === 'ACTOR_NOT_FOUND' &&
            /Actor not found: ghost-missing-actor/.test((err as Error).message),
        );
        await assert.rejects(
          () => client.request({ op: 'actor.hold', actorId: 'ghost-missing-actor', reason: 'pause' }),
          (err: unknown) =>
            (err as { code?: string }).code === 'ACTOR_NOT_FOUND' &&
            /Actor not found: ghost-missing-actor/.test((err as Error).message) &&
            !/inbox target actor not found/i.test((err as Error).message),
        );
        await assert.rejects(
          () => client.request({ op: 'actor.resume', actorId: 'ghost-missing-actor' }),
          (err: unknown) =>
            (err as { code?: string }).code === 'ACTOR_NOT_FOUND' &&
            /Actor not found: ghost-missing-actor/.test((err as Error).message) &&
            !/inbox target actor not found/i.test((err as Error).message),
        );
        const syncAfter = Number(
          (k.db.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions`).get() as { m: number }).m,
        );
        assert.equal(syncAfter, syncBefore, 'missing actor kill/hold/resume must not append phantom sync_actions');
      } finally {
        await client.close();
        await k.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('inbox.post reports structured worker issueBinding receipt for bound, skipped, and passive deliveries', async () => {
      const dir = makeTmpDir('leaf-kernel-ref-receipt-');
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      const sock = path.join(dir, 'kernel.sock');
      const k = await startKernel({
        stateDbPath: dbPath,
        tracesDir,
        socketPath: sock,
        idleSweepIntervalMs: 0,
        groupCommitMs: 1,
      });
      const client = new KernelClient(sock);
      try {
        await client.connect();
        await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle', issueId: 'I21' },
        });
        await client.request({ op: 'issue.create', issue: { id: 'I21', num: 21, title: 'Primary', status: 'doing' } });
        await client.request({ op: 'issue.create', issue: { id: 'I22', num: 22, title: 'Open secondary', status: 'todo' } });
        await client.request({ op: 'issue.create', issue: { id: 'I23', num: 23, title: 'Needs decision', status: 'todo' } });
        await client.request({ op: 'issue.create', issue: { id: 'I24', num: 24, title: 'Done issue', status: 'done' } });
        k.db.raw.prepare(`INSERT OR IGNORE INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w1', 'I21', ?)`).run(Date.now());
        k.db.raw.prepare(`UPDATE issues SET owner_signal = 'needs_decision' WHERE id = 'I23'`).run();

        type PostRes = {
          inboxSeq: number;
          issueBinding?: {
            boundIssueIds: string[];
            promotedIssueIds: string[];
            skipped: Array<{ issueId: string; reason: string; status?: string }>;
          };
        };

        const rOpen = await client.request<PostRes>({
          op: 'inbox.post',
          message: { targetActorId: 'w1', senderId: 'agent1', kind: 'message', refId: 'I22', payload: { body: 'Take I22' } },
        });
        assert.deepEqual(rOpen.issueBinding, { boundIssueIds: ['I22'], promotedIssueIds: ['I22'], skipped: [] });

        const rMixed = await client.request<PostRes>({
          op: 'inbox.post',
          message: {
            targetActorId: 'w1',
            senderId: 'agent1',
            kind: 'message',
            refId: 'I23',
            payload: { body: 'Check I23 and I24 and I999', issueIds: ['I24', 'I999'] },
          },
        });
        assert.deepEqual(rMixed.issueBinding, {
          boundIssueIds: [],
          promotedIssueIds: [],
          skipped: [
            { issueId: 'I23', reason: 'needs_decision', status: 'todo' },
            { issueId: 'I24', reason: 'issue_closed', status: 'done' },
            { issueId: 'I999', reason: 'issue_not_found' },
          ],
        });
        assert.equal((k.db.raw.prepare(`SELECT status FROM issues WHERE id = 'I23'`).get() as { status: string }).status, 'todo');

        const rNext = await client.request<PostRes>({
          op: 'inbox.post',
          message: {
            targetActorId: 'w1',
            senderId: 'agent1',
            kind: 'message',
            refId: 'I23',
            readUrgency: 'next',
            payload: { body: 'Passive FYI' },
          },
        });
        assert.equal(rNext.issueBinding, undefined);
      } finally {
        await client.close();
        await k.stop();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

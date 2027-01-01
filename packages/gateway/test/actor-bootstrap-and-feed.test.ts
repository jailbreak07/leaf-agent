import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { WireActor as ConsoleWireActor } from '../../../apps/console/src/core/protocol/types.ts';
import { extractWorkBasis, formatWorkBasisRef } from '../../../apps/console/src/core/state/actor-label.ts';
import { createSandboxDriver } from '../../execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, SCHEMA_DDL, type KernelDb } from '../../kernel/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { BoundaryClient, KeyPoolModelProvider, ProviderHttpError, ProviderKeyPool, ToolExecutorBridge } from '../../runner/src/index.ts';
import { FeedReadOnlyQueries, INBOX_SEQ_BASE, ReadOnlyStoreContext, decodeFeedCursor } from '../../store/src/index.ts';
import { ImAdapterRegistry } from '../src/adapters/interface.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { extractFileLinksFromText, type WireKeptFile } from '../src/deliverables.ts';
import { GatewayRoStore, GatewayServer, startGateway } from '../src/index.ts';
import type { RouteContext } from '../src/routes/context.ts';
import { getSyncResponseCacheStats, handleSyncAndSse, publishLiveEvent } from '../src/routes/sync-and-sse.ts';
import { buildCompatBootstrap } from '../src/routes/sync-vnext-compat.ts';
import { ActorWorkBasisBatch, clearActorWorkBasisCache, toCompatActor, toCompatMessageFromFeed } from '../src/routes/sync-vnext-mappers.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

interface CompatMessageWire {
  id: string;
  seq?: number;
  threadId: string;
  issueId?: string | null;
  role: string;
  text: string;
  clientMutationId?: string;
}

interface ParsedSseFrame {
  id: number | null;
  event: string | null;
  data: Record<string, unknown>;
}

async function readSseUntil(
  url: string,
  opts: { stopWhen: (frames: readonly ParsedSseFrame[]) => boolean; timeoutMs?: number },
): Promise<ParsedSseFrame[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 6_000);
  const frames: ParsedSseFrame[] = [];
  try {
    const res = await fetch(url, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!opts.stopWhen(frames)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep = buf.indexOf('\n\n');
      while (sep !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        sep = buf.indexOf('\n\n');
        let id: number | null = null;
        let event: string | null = null;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('id:')) {
            const parsed = Number.parseInt(line.slice(3).trim(), 10);
            if (Number.isFinite(parsed)) id = parsed;
          } else if (line.startsWith('event:')) {
            event = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trim());
          }
        }
        if (dataLines.length > 0) {
          frames.push({ id, event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
          if (opts.stopWhen(frames)) break;
        }
      }
    }
    controller.abort();
    return frames;
  } finally {
    clearTimeout(timeout);
  }
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Leaf Test',
      GIT_AUTHOR_EMAIL: 'leaf@example.com',
      GIT_COMMITTER_NAME: 'Leaf Test',
      GIT_COMMITTER_EMAIL: 'leaf@example.com',
    },
  }).trim();
}

function makeBaseActor(overrides: Record<string, unknown> = {}) {
  return {
    id: 'root',
    kind: 'root',
    name: 'Leaf Root',
    parent_id: null,
    project_id: null,
    issue_id: null,
    status: 'idle',
    model: 'claude-opus-4-6',
    work_dir: null,
    budget_cents: -1,
    spent_cents: 0,
    updated_at: 1_700_000_000_000,
    ...overrides,
  };
}

function createMemoryFeedStore(): {
  db: DatabaseSync;
  ctx: ReadOnlyStoreContext;
  feedStore: FeedReadOnlyQueries<WireKeptFile>;
} {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_DDL);
  db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', 100)`).run();
  const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db, excludeClosedFromUnread: true });
  const feedStore = new FeedReadOnlyQueries<WireKeptFile>(ctx, extractFileLinksFromText);
  return { db, ctx, feedStore };
}

class FakeSseResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  chunks: string[] = [];

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  writeHead(code: number, headers: Record<string, string>): this {
    this.statusCode = code;
    Object.assign(this.headers, headers);
    return this;
  }
  flushHeaders(): void {}
  write(chunk: Buffer | string): boolean {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    return true;
  }
  end(): void {
    this.writableEnded = true;
    this.emit('close');
  }
  destroy(): void {
    this.destroyed = true;
    this.writableEnded = true;
    this.emit('close');
  }
  parsedFeedEvents(): Array<{ id?: number; at?: number; feed: Array<{ seq: number; text: string }> }> {
    const out: Array<{ id?: number; at?: number; feed: Array<{ seq: number; text: string }> }> = [];
    for (const frame of this.chunks.join('').split('\n\n')) {
      let id: number | undefined;
      let dataStr: string | undefined;
      for (const line of frame.split('\n')) {
        if (line.startsWith('id: ')) id = Number.parseInt(line.slice(4), 10);
        else if (line.startsWith('data: ')) dataStr = line.slice(6);
      }
      if (!dataStr) continue;
      const parsed = JSON.parse(dataStr) as { at?: number; feed?: Array<{ seq: number; text: string }> };
      if (Array.isArray(parsed.feed)) out.push({ id, at: parsed.at, feed: parsed.feed });
    }
    return out;
  }
}

function makeFeedRouteCtx(store: GatewayRoStore, dbPath: string): RouteContext {
  const dir = path.dirname(dbPath);
  const config = loadGatewayConfig({}, {
    LEAF_HOME: dir,
    LEAF_AUTH_MODE: 'none',
    LEAF_SSE_POLL_MS: '15',
    LEAF_SSE_HEARTBEAT_MS: '60000',
  });
  const bridge = createStubKernelBridge();
  return {
    config,
    env: { LEAF_AUTH_MODE: 'none' },
    store,
    bridge,
    auth: new GatewayAuth(config),
    adapters: new ImAdapterRegistry({
      sink: (post) => bridge.postInbox(post),
      store,
    }),
    startedAt: Date.now(),
    settingsOverlay: new Map(),
    activeSseCloseFns: new Set(),
  };
}

describe('Gateway bootstrap clientMutationId & recentMessages window', () => {
  let stack: GatewayStackHandle;

  beforeEach(async () => {
    const now = Date.now();
    stack = await startGatewayStack({
      prefix: 'leaf-bootstrap-cmid-',
      seed: (db) => {
        db.inTransaction(() => {
          const ins = db.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          ins.run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
          ins.run('proj-alpha', 'worker', 'alpha', 'root', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
          ins.run('worker-1', 'worker', 'worker-1', 'proj-alpha', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 5000, 0, now);
        });
      },
      gatewayOptions: { ssePollMs: 15, sseHeartbeatMs: 5000 },
    });
  });

  afterEach(async () => {
    await stack.cleanup();
  });

  it('activity projection preserves live filtering, cursor and canary exclusion', async () => {
    stack.db.raw.exec(`UPDATE actors SET status='running' WHERE id='root';
      UPDATE actors SET status='waiting' WHERE id='worker-1';
      INSERT INTO actors (id, kind, name, status, updated_at)
        VALUES ('__leaf_release_canary__', 'worker', 'canary', 'running', 1)`);
    const url = stack.baseUrl + '/api/agents?activeOnly=1&view=activity';
    type Page = { agents: { id: string }[]; more: boolean; nextCursor: string };
    const first = (await fetchJson<Page>(url + '&limit=1')).body;
    assert.deepEqual(first.agents, []);
    assert.equal(first.more, true);
    const page = (await fetchJson<Page>(url + '&cursor=' + first.nextCursor)).body;
    assert.deepEqual(page.agents, [
      { id: 'worker-1', status: 'waiting', kind: 'worker', hasQueuedInput: 0 },
      { id: 'root', status: 'running', kind: 'root', hasQueuedInput: 0 },
    ]);
    assert.deepEqual((await fetchJson<Page>(url + '&kind=root')).body.agents, page.agents.slice(1));
    stack.db.raw.exec("UPDATE actors SET status='idle' WHERE id='root'");
    assert.deepEqual((await fetchJson<Page>(url + '&kind=root')).body.agents, []);
  });

  for (const about of [undefined, 'I5126']) {
    it(`fresh bootstrap, feed and replies retain a completed API read + post in ${about ?? 'main'}`, async () => {
      const { baseUrl, db, dir, dbPath, tracesDir, socketPath } = stack;
      if (about) db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES ('I5126', 5126, 'reply trace', 'doing', 1, 1, 1)`);
      fs.writeFileSync(path.join(dir, 'marker.txt'), 'private file contents');
      const syncCursor = await fetchJson<{ seq: number; epoch: string }>(baseUrl + '/api/bootstrap');
      const stream = readSseUntil(
        `${baseUrl}/api/sync/stream?since=${syncCursor.body.seq}&epoch=${encodeURIComponent(syncCursor.body.epoch)}`,
        { timeoutMs: 4_000, stopWhen: frames => frames.some((frame) =>
          frame.event === 'sync' && frame.data.entityType === 'message' &&
          (frame.data.payload as { text?: string } | undefined)?.text === 'checked') },
      );
      assert.equal((await postJson(baseUrl + '/api/say', { text: 'check the marker', about })).status, 200);
      const calls = [
        { callId: 'first', tool: 'read', args: { path: 'marker.txt' } },
        { callId: 'last', tool: 'post', args: { to: 'user', body: 'checked', end: true, ...(about ? { kind: 'issue_say', issueId: about } : {}) } },
      ];
      const turn = await runFixtureTurn({
        dbPath, tracesDir, socketPath, actorId: 'root', sessionId: 'read-post', runtimeMode: 'api',
        provider: { kind: 'mock', async generate(req) {
          if (calls.length === 1) assert.ok(req.messages.some(m => m.role === 'tool' && m.content.includes('private file contents')));
          return { text: '', toolCalls: [calls.shift()!], stopReason: 'tool_calls', usage: { inputTokens: 20, outputTokens: 1, costCents: 0 } };
        } },
        toolExecutor: new ToolExecutorBridge({ tracesDir, runtime: {
          worktreeRoot: dir, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }), actorId: 'root',
        } }),
      });
      assert.equal(turn.status, 'completed', turn.reason);
      assert.equal(turn.stepsCompleted, 2);
      type Trace = { turnId?: string; durationMs?: number; steps?: { toolName: string; status: string }[] };
      type Report = Trace & { text: string };
      const boot = await fetchJson<{ recentMessages: { text: string; meta?: Trace }[] }>(baseUrl + '/api/bootstrap');
      const page = await fetchJson<{ feed: Report[] }>(baseUrl + '/api/feed?limit=40&includeSteps=1');
      const reports = [boot.body.recentMessages.find(m => m.text === 'checked')?.meta,
        page.body.feed.find(m => m.text === 'checked')];
      if (about) {
        const detail = await fetchJson<{ replies: Report[] }>(baseUrl + '/api/issues/' + about);
        reports.push(detail.body.replies.find(m => m.text === 'checked'));
      }
      assert.deepEqual(reports.map(m => m?.turnId), reports.map(() => turn.turnId));
      for (const report of reports) {
        assert.equal(typeof report?.durationMs, 'number');
        assert.deepEqual(report?.steps?.map(s => [s.toolName, s.status]), [['read', 'done'], ['post', 'done']]);
        assert.doesNotMatch(JSON.stringify(report!.steps), /private file contents|marker\.txt/);
      }
      // The owner-facing ctx post is an inbox sync action. Its payload starts
      // with only the turn join key, so /api/sync must join the persisted
      // assistant trace before the console receives the action.
      const sync = await fetchJson<{ actions: Array<{ entityType: string; payload?: { text?: string; meta?: Trace } }> }>(
        `${baseUrl}/api/sync?since=${syncCursor.body.seq}&epoch=${encodeURIComponent(syncCursor.body.epoch)}&limit=200`,
      );
      const syncedReport = sync.body.actions.find((a) => a.entityType === 'message' && a.payload?.text === 'checked');
      assert.ok(syncedReport, 'ctx post report must be present in incremental sync');
      assert.equal(syncedReport.payload?.meta?.turnId, turn.turnId);
      assert.deepEqual(syncedReport.payload?.meta?.steps?.map((s) => [s.toolName, s.status]), [['read', 'done'], ['post', 'done']]);
      const streamFrames = await stream;
      const streamedReport = streamFrames.find((frame) =>
        frame.event === 'sync' && frame.data.entityType === 'message' &&
        (frame.data.payload as { text?: string } | undefined)?.text === 'checked');
      assert.deepEqual(
        (streamedReport?.data.payload as { meta?: Trace } | undefined)?.meta?.steps?.map((s) => [s.toolName, s.status]),
        [['read', 'done'], ['post', 'done']],
      );
      const slim = await fetchJson<{ feed: Report[] }>(baseUrl + '/api/feed?limit=40&includeSteps=0');
      const item = slim.body.feed.find(m => m.text === 'checked');
      assert.equal(item?.turnId, turn.turnId);
      assert.equal(item?.steps, undefined);
    });
  }

  for (const refId of [undefined, 'I42']) {
    it(`timestamps queued ${refId ?? 'main'} questions at acquire across live replies, settlement and reload`, async t => {
      const { baseUrl, db, socketPath } = stack;
      if (refId) db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES ('I42', 42, 'queued questions', 'doing', 1, 1, 1)`);
      const client = new BoundaryClient(socketPath);
      await client.connect();
      t.after(() => client.close());
      const reply = (turnId: string, leaseEpoch: number, text: string) => client.postInbox({
        senderId: 'root', targetActorId: 'user', kind: refId ? 'issue_say' : 'message',
        refId, turnId, leaseEpoch, payload: { text },
      });
      const first = await client.acquireTurn('root', 'first');
      assert.ok(first.ok);
      const questions = ['queued a', 'queued b'];
      for (const text of questions) {
        const sent = await postJson(baseUrl + (refId ? `/api/issues/${refId}/say` : '/api/say'),
          { text, clientMutationId: text.replace(' ', '-'), noInterrupt: true });
        assert.equal(sent.status, 200, sent.raw);
      }
      await reply('first', first.leaseEpoch, 'previous answer');
      await client.releaseTurn('root', 'first', first.leaseEpoch);
      type Item = { text: string; receipt?: { readAt?: number }; createdAt: number };
      const bootstrap = async () => (await fetchJson<{ recentMessages: Item[]; seq: number; epoch: string }>(
        baseUrl + '/api/bootstrap')).body;
      const detail = async () => (await fetchJson<{ replies: Item[] }>(baseUrl + '/api/issues/' + refId)).body.replies;
      const check = (items: Item[], at?: number) => {
        for (const text of questions) {
          const question = items.find(m => m.text === text);
          assert.ok(question?.receipt, text);
          assert.equal(question.receipt.readAt, at);
        }
      };
      const cursor = await bootstrap();
      check(cursor.recentMessages);
      if (refId) check(await detail());
      const second = await client.acquireTurn('root', 'second');
      assert.ok(second.ok);
      const seqs = second.claimedInboxSeqs!;
      assert.equal(seqs.length, 2);
      const started = Number(db.raw.prepare("SELECT started_at FROM turn_attempts WHERE turn_id='second'").get()!.started_at);
      assert.ok(started > cursor.recentMessages.find(m => m.text === 'previous answer')!.createdAt);
      const query = `since=${cursor.seq}&epoch=${encodeURIComponent(cursor.epoch)}`;
      const frames = await readSseUntil(baseUrl + '/api/sync/stream?' + query, {
        stopWhen: events => events.filter(e => e.event === 'sync' && e.data.entityType === 'message').length >= 2,
      });
      check(frames.filter(e => e.event === 'sync' && e.data.entityType === 'message').map(e => e.data.payload as Item), started);
      await reply('second', second.leaseEpoch, 'current answer');
      const verify = async () => {
        const boot = await bootstrap();
        check(boot.recentMessages, started);
        assert.ok(boot.recentMessages.find(m => m.text === 'current answer')!.createdAt > started);
        check((await fetchJson<{ feed: Item[] }>(baseUrl + '/api/feed?limit=20')).body.feed, started);
        if (refId) check(await detail(), started);
        const sync = await fetchJson<{ actions: { entityType: string; payload: Item }[] }>(baseUrl + '/api/sync?' + query);
        check(sync.body.actions.filter(a => a.entityType === 'message').map(a => a.payload), started);
      };
      await verify();
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seqs[0]!)!.drained_at, null);
      await client.commitBoundary({
        actorId: 'root', turnId: 'second', leaseEpoch: second.leaseEpoch, actorStatus: 'idle', drainInboxSeqs: seqs,
        messages: seqs.map((seq, i) => ({ id: `inbox:root:${seq}`, role: 'user', kind: 'user', summary: questions[i]!,
          meta: { inboxSeq: seq, senderId: 'user', inboxKind: refId ? 'issue_say' : 'user_message' } })),
      });
      await verify();
      for (const seq of seqs) {
        assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)!.drained_at, started);
        assert.equal(db.raw.prepare("SELECT json_extract(meta, '$.consumedAt') AS at FROM messages_meta WHERE id=?")
          .get(`inbox:root:${seq}`)!.at, started);
      }
      // A pre-fix commit stamped the same time on the drain and completed claim.
      db.raw.exec(`UPDATE inbox SET drained_at=(SELECT settled_at FROM turn_attempts WHERE turn_id='second')
        WHERE sender_id='user'`);
      check((await bootstrap()).recentMessages, started);
    });
  }

  it('delivers an issue answer before the next claim and retains inbox order across replay and reload', async t => {
    const { baseUrl, db, socketPath } = stack;
    db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
      VALUES ('issue-alpha', 42, 'mid-turn question', 'doing', 1, 1, 1)`);
    const client = new BoundaryClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    const first = await client.acquireTurn('root', 'ongoing');
    assert.ok(first.ok);
    type Item = CompatMessageWire & { receipt?: { readAt?: number }; createdAt: number };
    const boot = async () => (await fetchJson<{ recentMessages: Item[]; seq: number; epoch: string }>(
      baseUrl + '/api/bootstrap')).body;
    const cursor = await boot();
    const query = `since=${cursor.seq}&epoch=${encodeURIComponent(cursor.epoch)}`;
    const stream = readSseUntil(baseUrl + '/api/sync/stream?' + query, {
      stopWhen: frames => frames.some(f => f.event === 'sync' && (f.data.payload as Item)?.text === 'answer'),
    });
    const sent = await postJson<{ input: { seq: number } }>(baseUrl + '/api/issues/issue-alpha/say',
      { text: 'question', clientMutationId: 'ask', noInterrupt: true });
    assert.equal(sent.status, 200, sent.raw);
    const seq = sent.body.input.seq;
    await client.postInbox({ senderId: 'root', targetActorId: 'root', kind: 'message', payload: { text: 'internal' } });
    const answer = await client.postInbox({ senderId: 'root', targetActorId: 'user', kind: 'issue_say',
      refId: 'issue-alpha', turnId: 'ongoing', leaseEpoch: first.leaseEpoch, payload: { issueId: 'issue-alpha', text: 'answer' } });
    assert.equal(answer.inboxSeq, seq + 2);
    const check = (items: Item[], claimed: boolean) => {
      const question = items.findLast(m => m?.id === `inbox:${seq}`), reply = items.findLast(m => m?.id === `inbox:${seq + 2}`);
      assert.ok(question && reply);
      assert.equal(question.issueId, 'issue-alpha');
      assert.equal(reply.issueId, 'issue-alpha');
      assert.equal(question.seq, INBOX_SEQ_BASE + seq);
      assert.equal(reply.seq, INBOX_SEQ_BASE + seq + 2);
      if (claimed) assert.ok(question.receipt!.readAt! > reply.createdAt);
      else assert.equal(question.receipt?.readAt, undefined);
    };
    check((await stream).filter(f => f.event === 'sync' && f.data.entityType === 'message').map(f => f.data.payload as Item), false);
    await client.releaseTurn('root', 'ongoing', first.leaseEpoch);
    const second = await client.acquireTurn('root', 'following');
    assert.ok(second.ok);
    assert.ok(second.claimedInboxSeqs!.includes(seq));
    await client.commitBoundary({ actorId: 'root', turnId: 'following', leaseEpoch: second.leaseEpoch,
      actorStatus: 'idle', drainInboxSeqs: second.claimedInboxSeqs });
    check((await boot()).recentMessages, true);
    const delta = await fetchJson<{ actions: { entityType: string; payload: Item }[] }>(baseUrl + '/api/sync?' + query);
    check(delta.body.actions.filter(a => a.entityType === 'message').map(a => a.payload), true);
    const detail = await fetchJson<{ replies: { seq: number; at: number; receipt?: { readAt?: number } }[] }>(baseUrl + '/api/issues/issue-alpha');
    assert.deepEqual(detail.body.replies.map(m => m.seq), [seq, seq + 2]);
    assert.ok(detail.body.replies[0]!.receipt!.readAt! > detail.body.replies[1]!.at);
  });

  it('bounds a main chat mid-turn injection by its persisted step even if drain follows the reply', async t => {
    const { baseUrl, db, socketPath } = stack;
    const client = new BoundaryClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    const lease = await client.acquireTurn('root', 'ongoing');
    assert.ok(lease.ok);
    const turn = { actorId: 'root', turnId: 'ongoing', leaseEpoch: lease.leaseEpoch };
    const { inboxSeq } = await client.postInbox({ senderId: 'user', targetActorId: 'root', kind: 'user_message',
      payload: { text: 'follow up' } });
    const id = `inbox:root:${inboxSeq}`;
    await client.commitBoundary({ ...turn, actorStatus: 'running', messages: [
      { id, role: 'user', kind: 'user', summary: 'follow up', meta: { inboxSeq, midTurnInjected: true } },
    ] });
    const injected = db.raw.prepare('SELECT created_at FROM messages_meta WHERE id=?').get(id)!.created_at;
    await client.postInbox({ senderId: 'root', targetActorId: 'user', kind: 'message', turnId: turn.turnId,
      leaseEpoch: lease.leaseEpoch, payload: { text: 'answer' } });
    await client.commitBoundary({ ...turn, actorStatus: 'idle', drainInboxSeqs: [inboxSeq] });
    const items = (await fetchJson<{ recentMessages: { text: string; receipt?: { readAt?: number } }[] }>(
      baseUrl + '/api/bootstrap')).body.recentMessages;
    assert.equal(items.find(m => m.text === 'follow up')?.receipt?.readAt, injected);
  });

  it('re-emits a mid-turn Owner report when messages_meta settles so incremental sync and SSE gain all steps', async t => {
    const { baseUrl, socketPath } = stack;
    const cursor = await fetchJson<{ seq: number; epoch: string }>(baseUrl + '/api/bootstrap');
    const client = new BoundaryClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    const turnId = 'mid-turn-report-sync';
    const lease = await client.acquireTurn('root', turnId);
    assert.ok(lease.ok);
    const stream = readSseUntil(
      `${baseUrl}/api/sync/stream?since=${cursor.body.seq}&epoch=${encodeURIComponent(cursor.body.epoch)}`,
      { timeoutMs: 4_000, stopWhen: frames => frames.some(frame => {
        if (frame.event !== 'sync' || frame.data.entityType !== 'message') return false;
        const meta = (frame.data.payload as { meta?: { turnId?: string; steps?: unknown[] } } | undefined)?.meta;
        return meta?.turnId === turnId && meta.steps?.length === 3;
      }) },
    );
    const posted = await client.postInbox({
      senderId: 'root', targetActorId: 'user', kind: 'message', turnId, leaseEpoch: lease.leaseEpoch,
      payload: { text: 'mid-turn report' },
    });
    const before = await fetchJson<{ actions: Array<{ entityType: string; payload?: { text?: string; meta?: { steps?: unknown[] } } }> }>(
      `${baseUrl}/api/sync?since=${cursor.body.seq}&epoch=${encodeURIComponent(cursor.body.epoch)}&limit=200`,
    );
    const beforeReport = before.body.actions.find(action => action.entityType === 'message' && action.payload?.text === 'mid-turn report');
    assert.ok(beforeReport);
    assert.equal(beforeReport.payload?.meta?.steps, undefined);
    const steps = [
      { kind: 'tool', toolName: 'read', status: 'done', ts: Date.now() },
      { kind: 'tool', toolName: 'post', status: 'done', ts: Date.now() + 1 },
      { kind: 'tool', toolName: 'delegate', status: 'done', ts: Date.now() + 2 },
    ];
    await client.commitBoundary({
      actorId: 'root', turnId, leaseEpoch: lease.leaseEpoch, actorStatus: 'idle',
      messages: [{ id: 'mid-turn-report-meta', role: 'assistant', kind: 'delegate', summary: 'settled', meta: { steps, durationMs: 42 } }],
      turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 3 },
    });
    const after = await fetchJson<{ actions: Array<{ entityType: string; payload?: { text?: string; meta?: { turnId?: string; durationMs?: number; steps?: unknown[] } } }> }>(
      `${baseUrl}/api/sync?since=${posted.syncSeq}&epoch=${encodeURIComponent(cursor.body.epoch)}&limit=200`,
    );
    const afterReport = after.body.actions.find(action => action.entityType === 'message' && action.payload?.text === 'mid-turn report');
    assert.ok(stack.db.raw.prepare("SELECT json_extract(meta, '$.stepsCasSha256') AS sha FROM messages_meta WHERE id='mid-turn-report-meta'").get()?.sha);
    assert.equal(afterReport?.payload?.meta?.turnId, turnId);
    assert.equal(afterReport?.payload?.meta?.durationMs, 42);
    assert.equal(afterReport?.payload?.meta?.steps?.length, 3);
    const frames = await stream;
    const settledFrame = frames.find(frame => {
      const meta = (frame.data.payload as { meta?: { turnId?: string; steps?: unknown[] } } | undefined)?.meta;
      return frame.event === 'sync' && frame.data.entityType === 'message' && meta?.turnId === turnId && meta.steps?.length === 3;
    });
    assert.ok(settledFrame, 'open SSE tab must receive the settled report upsert');
  });

  for (const lazy of [false, true]) it(`returns identical ${lazy ? 'deferred' : 'inline'} slices in bootstrap, SSE and sync after two posts`, async t => {
    const { baseUrl, db, socketPath } = stack;
    const client = new BoundaryClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    const turnId = 'split-posts';
    const lease = await client.acquireTurn('root', turnId);
    assert.ok(lease.ok);
    const post = (text: string) => client.postInbox({
      senderId: 'root', targetActorId: 'user', kind: 'message', turnId, leaseEpoch: lease.leaseEpoch, payload: { text },
    });
    const first = await post('stage one');
    const boundary = Number(db.raw.prepare("SELECT MAX(created_at) AS at FROM inbox WHERE target_actor_id='user'").get()!.at);
    const second = await post('stage two');
    type Report = { text: string; meta: { turnId: string; steps?: unknown[]; stepSummary?: { ref: string; count: number }; durationMs: number } };
    const { body: cursor } = await fetchJson<{ epoch: string }>(baseUrl + '/api/bootstrap');
    const stream = readSseUntil(
      `${baseUrl}/api/sync/stream?since=${second.syncSeq}&epoch=${encodeURIComponent(cursor.epoch)}`,
      { timeoutMs: 4_000, stopWhen: frames => frames.filter(f => f.event === 'sync' && f.data.entityType === 'message' &&
        (f.data.payload as Report)?.meta?.turnId === turnId).length >= 2 },
    );
    const steps = Array.from({ length: 7 }, (_, i) => ({ kind: 'tool', toolName: 'read', ts: boundary + i - 3, ...(lazy ? { output: String(i).repeat(4096) } : {}) }));
    await client.commitBoundary({
      actorId: 'root', turnId, leaseEpoch: lease.leaseEpoch, actorStatus: 'idle',
      messages: [{ id: 'split-meta', role: 'assistant', kind: 'delegate', summary: 'settled', meta: { steps, durationMs: 10_000 } }],
      turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 7 },
    });
    const boot = await fetchJson<{ recentMessages: Report[]; epoch: string }>(baseUrl + '/api/bootstrap');
    const reports = boot.body.recentMessages.filter(m => m.meta?.turnId === turnId);
    if (lazy) {
      assert.deepEqual(reports.map(m => m.meta.stepSummary?.count), [4, 3]);
      assert.ok(reports.every(m => !m.meta.steps));
      const expanded = await Promise.all(reports.map(m =>
        fetchJson(baseUrl + '/api/turn-steps?ref=' + encodeURIComponent(m.meta.stepSummary!.ref))));
      assert.deepEqual(expanded.map(r => r.body.steps), [steps.slice(0, 4), steps.slice(4)]);
    } else {
      assert.deepEqual(reports.map(m => m.meta.steps), [steps.slice(0, 4), steps.slice(4)]);
    }
    assert.equal(reports.reduce((ms, m) => ms + m.meta.durationMs, 0), 10_000);
    const streamed = (await stream).filter(f => f.event === 'sync' && f.data.entityType === 'message')
      .map(f => f.data.payload as Report).filter(m => m.meta?.turnId === turnId);
    assert.deepEqual(streamed.map(m => m.meta), reports.map(m => m.meta));
    for (const [index, posted] of [first, second].entries()) {
      const sync = await fetchJson<{ actions: { payload: Report }[] }>(
        baseUrl + `/api/sync?since=${posted.syncSeq - 1}&epoch=${encodeURIComponent(boot.body.epoch)}&limit=1`);
      assert.deepEqual(sync.body.actions[0]?.payload.meta, reports[index]!.meta);
    }
  });

  it('skips Owner report re-emission for worker turn commits', async t => {
    const client = new BoundaryClient(stack.socketPath);
    await client.connect();
    t.after(() => client.close());
    const turnId = 'worker-no-owner-report-reemit';
    const lease = await client.acquireTurn('worker-1', turnId);
    assert.ok(lease.ok);
    const before = Number((stack.db.raw.prepare("SELECT COUNT(*) AS n FROM sync_actions WHERE entity_type = 'inbox'").get() as { n: number }).n);
    await client.commitBoundary({
      actorId: 'worker-1', turnId, leaseEpoch: lease.leaseEpoch, actorStatus: 'idle',
      messages: [{ id: 'worker-trace-only', role: 'assistant', kind: 'delegate', summary: 'worker done', meta: { steps: [{ kind: 'tool', toolName: 'read', status: 'done', ts: Date.now() }] } }],
      turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
    });
    const after = Number((stack.db.raw.prepare("SELECT COUNT(*) AS n FROM sync_actions WHERE entity_type = 'inbox'").get() as { n: number }).n);
    assert.equal(after, before, 'worker commit must append zero extra inbox sync actions');
  });

  it('leased issue_say picks up later CAS steps even if the issue detail was already cached', async t => {
    const { baseUrl, db, socketPath } = stack;
    db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
      VALUES ('I5126', 5126, 'reply trace', 'doing', 1, 1, 1)`);
    const client = new BoundaryClient(socketPath), turnId = 'cli-issue-say';
    await client.connect();
    t.after(() => client.close());
    const lease = await client.acquireTurn('root', turnId);
    assert.ok(lease.ok);
    const leaseEpoch = lease.leaseEpoch;
    const post = { senderId: 'root', targetActorId: 'user', kind: 'issue_say', refId: 'I5126', turnId, leaseEpoch };
    await assert.rejects(client.postInbox({ ...post, payload: { text: 'mismatch', turnId: 'wrong' } }), { code: 'TURN_NOT_OWNED' });
    await client.postInbox({ ...post, payload: { text: 'done' } });
    const reply = async (query = '') => (await fetchJson<{ replies: Record<string, unknown>[] }>(
      baseUrl + '/api/issues/I5126' + query)).body.replies[0]!;
    assert.equal((await reply()).steps, undefined);
    const steps = [{ kind: 'tool', toolName: 'bash', status: 'done', ts: Date.now() }];
    await client.commitBoundary({ actorId: 'root', turnId, leaseEpoch, actorStatus: 'idle',
      messages: [{ id: 'cli-message', role: 'assistant', kind: 'delegate', summary: 'done', meta: { steps } }],
      turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
    });
    assert.ok(db.raw.prepare("SELECT json_extract(meta, '$.stepsCasSha256') AS sha FROM messages_meta WHERE id='cli-message'").get()?.sha);
    const after = await reply();
    assert.equal(after.turnId, turnId);
    assert.deepEqual(after.steps, steps);
    assert.equal((await reply('?replies=summary')).steps, undefined);
  });

  it('isolates includeSteps=0 from default recent and history caches and keeps a 40-report page cacheable', async (t) => {
    const { baseUrl, db, gateway } = stack;
    // Each large trace belongs to a distinct turn. Repeated posts from
    // one turn share its steps and would no longer exercise a 5 MB page.
    const trace = db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
      VALUES (?, 'root', ?, 'assistant', 'delegate', 'internal', 1, ?)`);
    const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES ('user', 'root', 'message', ?, 1, 1)`);
    const meta = JSON.stringify({ steps: [{ output: '界'.repeat(41_400) }] });
    for (let i = 0; i < 41; i++) {
      trace.run(`trace-${i}`, `t${i}`, meta);
      insert.run(JSON.stringify({ text: 'report', turnId: `t${i}` }));
    }
    const reads = t.mock.method(gateway.store, 'getFeed');
    const history = `${baseUrl}/api/feed?before=${INBOX_SEQ_BASE + 42}&limit=40&scope=main`;
    const recent = `${baseUrl}/api/feed?limit=1`;
    type Page = { feed: Array<{ seq: number; steps?: unknown[] }>; more?: boolean };
    const small = await fetchJson<Page>(history + '&includeSteps=0');
    assert.equal(small.status, 200);
    assert.equal(small.body.more, true);
    assert.equal(small.body.feed.length, 40);
    assert.ok(small.body.feed.every(item => !('steps' in item)));
    const full = await fetchJson<Page>(history);
    assert.ok(full.body.feed.every(item => item.steps?.length === 1));
    assert.deepEqual(small.body, { ...full.body, feed: full.body.feed.map(({ steps, ...rest }) => rest) });
    const [fullBytes, smallBytes] = [full, small].map(page => Buffer.byteLength(page.rawText));
    t.diagnostic(`40 reports, uncompressed JSON: ${fullBytes} -> ${smallBytes} bytes`);
    assert.ok(fullBytes! > 4_900_000 && smallBytes! < 12_000);
    assert.equal((await fetchJson(history + '&includeSteps=0')).rawText, small.rawText);
    assert.equal(reads.mock.callCount(), 2);
    const recentFull = await fetchJson<Page>(recent);
    assert.equal(recentFull.body.feed[0]!.steps?.length, 1);
    const recentSmall = await fetchJson<Page>(recent + '&includeSteps=0', { headers: { 'If-None-Match': recentFull.headers.get('etag')! } });
    assert.equal(recentSmall.status, 200);
    assert.ok(!('steps' in recentSmall.body.feed[0]!));
    assert.equal((await fetchJson(recent + '&includeSteps=1')).rawText, recentFull.rawText);
    assert.equal(reads.mock.callCount(), 4);
  });

  for (const mode of ['main', 'issue', 'mixed claim']) {
    it(`a delayed Stop leaves the next window's input runnable exactly once (${mode})`, async () => {
      const { baseUrl, db, dir, dbPath, tracesDir, socketPath } = stack;
      const issueId = mode === 'issue' ? 'I5238' : null;
      if (issueId) db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES ('I5238', 5238, 'stop order', 'doing', 1, 1, 1)`);
      const say = async (text: string) => {
        const url = baseUrl + (issueId ? '/api/issues/I5238/say' : '/api/say');
        const res = await postJson<{ inboxSeq: number; input: { seq: number } }>(url, { text, clientMutationId: text });
        assert.equal(res.status, 200);
        return issueId ? res.body.input.seq : res.body.inboxSeq;
      };
      const a = await say('window-A');
      const stop = () => postJson<{ data: { interrupted: boolean; reason?: string; cancelled?: number } }>(
        baseUrl + '/api/agents/root/interrupt', { text: 'owner_stop', issueId, throughInboxSeq: a,
          requestedAt: Date.now() + (issueId ? -60_000 : 60_000) });
      const b = await say('window-B');
      assert.ok(b > a);
      assert.equal(await say('window-B'), b);
      const time = Date.now() - 1;
      db.raw.prepare('UPDATE inbox SET created_at = ?, deliver_at = ? WHERE seq IN (?, ?)').run(time, time, a, b);
      const config = { dbPath, tracesDir, socketPath, actorId: 'root', runtimeMode: 'api' as const };
      if (mode === 'mixed claim') {
        const started = Promise.withResolvers<void>();
        const active = runFixtureTurn({ ...config, sessionId: 'mixed', provider: {
          kind: 'mock', async generate(_req, signal) {
            started.resolve();
            return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
          },
        } });
        await started.promise;
        assert.equal((await stop()).body.data.interrupted, true);
        assert.deepEqual((await active).drainedInboxSeqs, [a]);
      } else {
        assert.equal((await stop()).body.data.cancelled, 1);
      }
      assert.equal((await stop()).body.data.reason, 'no_active_turn');
      assert.deepEqual(db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id='root' AND drained_at IS NULL").all().map(r => r.seq), [b]);
      let calls = 0;
      const run = (sessionId: string) => runFixtureTurn({ ...config, sessionId,
        provider: { kind: 'mock', async generate(req) {
          calls++;
          assert.equal(req.messages.filter(m => m.role === 'user' && m.content.includes('window-B')).length, 1);
          return { text: '', stopReason: 'tool_calls', usage: { inputTokens: 20, outputTokens: 1, costCents: 0 },
            toolCalls: [{ callId: 'reply', tool: 'post', args: { to: 'user', body: 'done', end: true,
              ...(issueId ? { kind: 'issue_say', issueId } : {}) } }] };
        } },
        toolExecutor: new ToolExecutorBridge({ tracesDir, runtime: {
          worktreeRoot: dir, writeScope: ['.'], sandbox: createSandboxDriver({ mode: 'local' }), actorId: 'root',
        } }),
      });
      const result = await run('next');
      assert.equal(result.status, 'completed', result.reason);
      assert.deepEqual(result.drainedInboxSeqs, [b]);
      assert.equal((await run('again')).status, 'idle');
      assert.equal(calls, 1);
    });
  }

  it('reject invalid bounds and allow only explicitly aborted POSTs beyond the snapshot', async () => {
    const { baseUrl, db } = stack;
    const say = (clientMutationId: string) => postJson<{ inboxSeq: number }>(baseUrl + '/api/say', { text: clientMutationId, clientMutationId });
    const stop = (throughInboxSeq: unknown, extra: Record<string, unknown> = {}) => postJson<{ data: { cancelled: number } }>(baseUrl + '/api/agents/root/interrupt', {
      text: 'owner_stop', throughInboxSeq, clientMutationIds: ['slow', 'late'], ...extra,
    });
    const a = await say('A');
    await say('slow');
    const b = await say('B');
    for (const value of [-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) assert.equal((await stop(value)).status, 400);
    for (const observedTurnId of ['', '   ', 123, 'x'.repeat(513)]) assert.equal((await stop(0, { observedTurnId })).status, 400);
    assert.equal((await stop(a.body.inboxSeq)).body.data.cancelled, 2);
    assert.equal((await say('late')).status, 409);
    assert.deepEqual(db.raw.prepare('SELECT seq FROM inbox WHERE drained_at IS NULL').all().map(r => r.seq), [b.body.inboxSeq]);
  });

  it('an issue Stop also bounds the claims of workers resolved at request time', async t => {
    const { db, baseUrl, socketPath } = stack;
    db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
      VALUES ('I5238', 5238, 'stop order', 'doing', 1, 1, 1);
      UPDATE actors SET issue_id = 'I5238' WHERE id = 'worker-1'`);
    const say = async (to: string) => (await postJson<{ input: { seq: number } }>(
      baseUrl + '/api/issues/I5238/say', { to, text: 'for ' + to })).body.input.seq;
    const a = await say('root'), b = await say('worker-1');
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    const turn = { actorId: 'worker-1', turnId: 'next-worker' };
    const lease = await client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({ op: 'turn.acquire', ...turn });
    assert.deepEqual(lease.claimedInboxSeqs, [b]);
    const stop = await postJson<{ descendantCount: number; interruptedActors: string[]; data: { cancelled: number } }>(
      baseUrl + '/api/agents/root/interrupt', { text: 'owner_stop', issueId: 'I5238', throughInboxSeq: a });
    assert.equal(stop.body.descendantCount, 1);
    assert.equal(stop.body.data.cancelled, 1);
    assert.deepEqual(stop.body.interruptedActors, []);
    assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(b)?.drained_at, null);
    assert.equal(db.raw.prepare('SELECT status FROM turn_attempt_inbox WHERE inbox_seq = ?').get(b)?.status, 'running');
    await client.request({ op: 'turn.release', ...turn, leaseEpoch: lease.leaseEpoch });
  });

  it('throughInboxSeq bounds silent issue/CC claims (read_urgency=next, main_chat=0) unless observedTurnId or clientMutationIds matches', async t => {
    const { db, baseUrl, socketPath, gateway } = stack;
    db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
      VALUES ('I5238', 5238, 'stop cc bound', 'doing', 1, 'worker-1', 1, 1);
      UPDATE actors SET issue_id = 'I5238' WHERE id = 'worker-1'`);
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(() => client.close());

    // Message 1 -> primary seq=1 on worker-1, silent CC seq=2 on root (read_urgency='next', dedup_key='cmid:cc-1:cc')
    const posted1 = await postJson<{ input: { seq: number; ccActorIds?: string[] } }>(
      baseUrl + '/api/issues/I5238/say', { text: 'issue msg with cc', clientMutationId: 'cc-1' },
    );
    assert.equal(posted1.status, 200);
    const primarySeq = posted1.body.input.seq;
    const ccRow = db.raw.prepare(
      "SELECT seq, read_urgency, dedup_key FROM inbox WHERE target_actor_id = 'root' AND ref_id = 'I5238'",
    ).get() as { seq: number; read_urgency: string; dedup_key: string };
    assert.ok(ccRow && ccRow.seq > primarySeq);
    assert.equal(ccRow.read_urgency, 'next');
    assert.equal(ccRow.dedup_key, 'cmid:cc-1:cc');

    // Drain primary on worker-1 so only root's CC claim is tested first
    db.raw.prepare('UPDATE inbox SET drained_at = 1 WHERE seq = ?').run(primarySeq);

    // 1. root acquires issue CC seq=2 (main_chat=0, read_urgency='next'); Stop with throughInboxSeq=primarySeq (< ccRow.seq) MUST NOT interrupt or drain it
    const lease1 = await client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
      op: 'turn.acquire', actorId: 'root', turnId: 'cc-turn-1',
    });
    assert.deepEqual(lease1.claimedInboxSeqs, [ccRow.seq]);
    const directStop = await gateway.bridge.interruptActor('root', 'owner_stop', {
      issueId: 'I5238', throughInboxSeq: primarySeq,
    });
    assert.partialDeepStrictEqual(directStop, { interrupted: false, reason: 'no_active_turn' });
    assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(ccRow.seq)?.drained_at, null);
    assert.equal(db.raw.prepare('SELECT status FROM turn_attempt_inbox WHERE inbox_seq = ?').get(ccRow.seq)?.status, 'running');

    const httpStop = await postJson<{ interruptedActors: string[]; data: { interrupted: boolean; reason?: string } }>(
      baseUrl + '/api/agents/root/interrupt', { text: 'owner_stop', issueId: 'I5238', throughInboxSeq: primarySeq },
    );
    assert.equal(httpStop.status, 200);
    assert.equal(httpStop.body.data.interrupted, false);
    assert.deepEqual(httpStop.body.interruptedActors, []);
    assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(ccRow.seq)?.drained_at, null);

    // 2. Explicit clientMutationIds match (even against ':cc' dedup_key suffix) overrides throughInboxSeq bound
    const byCmid = await gateway.bridge.interruptActor('root', 'owner_stop', {
      issueId: 'I5238', throughInboxSeq: primarySeq, clientMutationIds: ['cc-1'],
    });
    assert.partialDeepStrictEqual(byCmid, { interrupted: true });
    assert.notEqual(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(ccRow.seq)?.drained_at, null);
    await client.request({ op: 'turn.release', actorId: 'root', turnId: 'cc-turn-1', leaseEpoch: lease1.leaseEpoch });

    // 3. Non-owner silent CC (read_urgency='next', main_chat=0) is also bounded by throughInboxSeq, unless observedTurnId matches
    const now = Date.now();
    const agentCcSeq = Number(db.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, payload, deliver_at, created_at)
       VALUES ('root', 'worker-1', 'message', 'I5238', 'next', '{"text":"passive"}', ?, ?)`,
    ).run(now, now).lastInsertRowid);
    const lease2 = await client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
      op: 'turn.acquire', actorId: 'root', turnId: 'cc-turn-2',
    });
    assert.deepEqual(lease2.claimedInboxSeqs, [agentCcSeq]);
    const staleAgentCcStop = await gateway.bridge.interruptActor('root', 'owner_stop', {
      issueId: 'I5238', throughInboxSeq: agentCcSeq - 1,
    });
    assert.partialDeepStrictEqual(staleAgentCcStop, { interrupted: false });
    assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(agentCcSeq)?.drained_at, null);

    const byObservedTurn = await gateway.bridge.interruptActor('root', 'owner_stop', {
      issueId: 'I5238', throughInboxSeq: agentCcSeq - 1, observedTurnId: 'cc-turn-2',
    });
    assert.partialDeepStrictEqual(byObservedTurn, { interrupted: true });
    assert.notEqual(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(agentCcSeq)?.drained_at, null);
    await client.request({ op: 'turn.release', actorId: 'root', turnId: 'cc-turn-2', leaseEpoch: lease2.leaseEpoch });
  });

  for (const issueId of [null, 'I5237']) {
    it(`cancelled clientMutationId rejects late/replayed POSTs with 409, hides ghost read bubbles, and preserves completed lost-receipt dedup (${issueId ?? 'main'})`, async t => {
      const { baseUrl, db, socketPath } = stack;
      const kc = new KernelClient(socketPath);
      await kc.connect();
      t.after(() => kc.close());
      const targetActor = issueId ? 'worker-1' : 'root';
      if (issueId) {
        db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
          VALUES ('I5237', 5237, 'retry after stop', 'doing', 1, 'worker-1', 1, 1);
          UPDATE actors SET issue_id = 'I5237' WHERE id = 'worker-1'`);
      }
      const sayUrl = baseUrl + (issueId ? `/api/issues/${issueId}/say` : '/api/say');
      const say = (clientMutationId: string, text: string) =>
        postJson<{ inboxSeq?: number; input?: { seq: number }; deduplicated?: boolean; error?: { code?: string; message?: string } }>(sayUrl, { text, clientMutationId });
      const seqOf = (res: Awaited<ReturnType<typeof say>>) => Number(issueId ? res.body.input?.seq : res.body.inboxSeq);
      const stop = (clientMutationIds: string[], onlyInflight = false) =>
        postJson<{ ok: boolean; data: { reason?: string; cancelled?: number; fenced?: number }; descendants?: Array<{ agent: string; data?: { cancelled?: number; fenced?: number } }> }>(
          baseUrl + '/api/agents/root/interrupt',
          { text: 'owner_stop', ...(issueId ? { issueId } : {}), throughInboxSeq: 0, clientMutationIds, onlyInflight },
        );

      // 1. Completed-before-cancel + lost-receipt dedup: already drained before Stop must NOT be fenced or hidden
      const doneRes = await say('cmid-done', '> quote\n\n已完成消息');
      assert.equal(doneRes.status, 200);
      const doneSeq = seqOf(doneRes);
      const doneLease = await kc.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: targetActor, turnId: 'done-turn' });
      assert.deepEqual(doneLease.claimedInboxSeqs, [doneSeq]);
      await kc.request({ op: 'inbox.drain', seqs: [doneSeq] });
      await kc.request({ op: 'turn.release', actorId: targetActor, turnId: 'done-turn', leaseEpoch: doneLease.leaseEpoch, outcome: 'completed' });
      const lateDoneStop = await stop(['cmid-done'], true);
      assert.equal(lateDoneStop.status, 200);
      assert.equal((lateDoneStop.body.data.fenced ?? 0) + (lateDoneStop.body.descendants?.[0]?.data?.fenced ?? 0), 0);
      const dedupRetry = await say('cmid-done', '> quote\n\n已完成消息');
      assert.equal(dedupRetry.status, 200);
      assert.equal(seqOf(dedupRetry), doneSeq);

      // 2. Cancel-before-insert: Stop fences cmid-first before /say arrives -> 409 on old cmid, 200 once on rotated cmid
      assert.equal((await stop(['cmid-first'])).status, 200);
      const conflictFirst = await say('cmid-first', '> quote\n\n先取消后入库');
      assert.equal(conflictFirst.status, 409);
      const retryFirst = await say('cmid-first-r1', '> quote\n\n先取消后入库');
      assert.equal(retryFirst.status, 200);

      // 3. Insert-before-cancel: /say commits first -> Stop drains, marks cancelled, emits delete sync action, and rejects replay with 409
      const syncBefore = Number(db.raw.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM sync_actions').get()?.s ?? 0);
      const inserted = await say('cmid-second', '> quote\n\n先入库再取消');
      assert.equal(inserted.status, 200);
      const insertedSeq = seqOf(inserted);
      const cancelInserted = await stop(['cmid-second']);
      assert.equal(cancelInserted.status, 200);
      const replayInserted = await say('cmid-second', '> quote\n\n先入库再取消');
      assert.equal(replayInserted.status, 409, 'replaying a cancelled cmid must return 409 instead of fake 200 OK on drained row');

      // Cancelled row must never leak as a ghost "已读" bubble across bootstrap, sync, feed, or issue detail
      const boot = await fetchJson<{ recentMessages: CompatMessageWire[] }>(baseUrl + '/api/bootstrap');
      assert.equal(boot.body.recentMessages.some(m => m.clientMutationId === 'cmid-second'), false);
      assert.equal(boot.body.recentMessages.some(m => m.clientMutationId === 'cmid-done'), true);
      const syncRes = await fetchJson<{ actions: Array<{ op: string; entityId: string; clientMutationId?: string }> }>(`${baseUrl}/api/sync?since=${syncBefore}`);
      assert.equal(syncRes.body.actions.some(a => a.op === 'delete' && a.entityId === `inbox:${insertedSeq}`), true);
      assert.equal(syncRes.body.actions.some(a => a.op === 'upsert' && a.clientMutationId === 'cmid-second'), false);
      const feed = await fetchJson<{ feed: Array<{ clientMutationId?: string }> }>(`${baseUrl}/api/feed?limit=50${issueId ? '' : '&scope=main'}`);
      assert.equal(feed.body.feed.some(f => f.clientMutationId === 'cmid-second'), false);
      if (issueId) {
        const detail = await fetchJson<{ replies: CompatMessageWire[] }>(`${baseUrl}/api/issues/${issueId}`);
        assert.equal(detail.body.replies.some(r => r.clientMutationId === 'cmid-second'), false);
      }

      // Active retry with rotated cmid queues once and real turn claim drains only the two retried inputs
      const retrySecond = await say('cmid-second-r1', '> quote\n\n先入库再取消');
      assert.equal(retrySecond.status, 200);
      const claim = await kc.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: targetActor, turnId: 'retry-turn' });
      assert.deepEqual(claim.claimedInboxSeqs, [seqOf(retryFirst), seqOf(retrySecond)]);
      await kc.request({ op: 'turn.release', actorId: targetActor, turnId: 'retry-turn', leaseEpoch: claim.leaseEpoch, outcome: 'completed' });
    });
  }

  for (const issueId of [null, 'I5239']) {
    it(`slow-send onlyInflight cancel drains and hides the committed message without interrupting active turns or queued siblings (${issueId ?? 'main'})`, async t => {
      const { baseUrl, db, socketPath } = stack;
      const kc = new KernelClient(socketPath);
      await kc.connect();
      t.after(() => kc.close());
      const targetActor = issueId ? 'worker-1' : 'root';
      if (issueId) {
        db.raw.exec(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
          VALUES ('I5239', 5239, 'slow cancel', 'doing', 1, 'worker-1', 1, 1);
          UPDATE actors SET issue_id = 'I5239' WHERE id = 'worker-1'`);
      }
      const sayUrl = baseUrl + (issueId ? `/api/issues/${issueId}/say` : '/api/say');
      const say = (clientMutationId: string, text: string) =>
        postJson<{ inboxSeq?: number; input?: { seq: number } }>(sayUrl, { text, clientMutationId });
      const seqOf = (res: Awaited<ReturnType<typeof say>>) => Number(issueId ? res.body.input?.seq : res.body.inboxSeq);

      // Start an active turn on targetActor + enqueue an unrelated sibling message
      const activeInput = await say('other-running', '正在执行的回合');
      const activeLease = await kc.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: targetActor, turnId: 'active-turn' });
      assert.deepEqual(activeLease.claimedInboxSeqs, [seqOf(activeInput)]);
      const siblingQueued = await say('other-queued', '另一条正常排队消息');
      const slowCommitted = await say('slow-10s', '慢网入库后点取消');
      const slowSeq = seqOf(slowCommitted);
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(slowSeq)?.drained_at, null);

      // User clicks slow-send Cancel after 10s -> onlyInflight: true targeting only ['slow-10s']
      const cancelRes = await postJson<{ ok: boolean; interruptedActors?: string[]; data: { interrupted?: boolean; cancelled?: number; fenced?: number }; descendants?: Array<{ interrupted: boolean; data?: { cancelled?: number; fenced?: number } }> }>(
        baseUrl + '/api/agents/root/interrupt',
        { text: 'owner_stop', ...(issueId ? { issueId } : {}), clientMutationIds: ['slow-10s'], onlyInflight: true },
      );
      assert.equal(cancelRes.status, 200);
      assert.equal(Boolean(cancelRes.body.data.interrupted), false);
      assert.deepEqual(cancelRes.body.interruptedActors ?? [], []);
      const totalCancelled = (cancelRes.body.data.cancelled ?? 0) + (cancelRes.body.descendants?.reduce((n, d) => n + (d.data?.cancelled ?? 0), 0) ?? 0);
      assert.equal(totalCancelled, 1);

      // Verify real DB queue + visible endpoints: slow-10s (and any :cc copy) is drained & hidden, active turn is still running, sibling stays queued
      assert.notEqual(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(slowSeq)?.drained_at, null);
      if (issueId) {
        assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM inbox WHERE ref_id = 'I5239' AND dedup_key LIKE 'cmid:slow-10s%' AND drained_at IS NULL").get()?.n, 0);
      }
      assert.equal(db.raw.prepare('SELECT status FROM turn_attempts WHERE turn_id = ?').get('active-turn')?.status, 'running');
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seqOf(siblingQueued))?.drained_at, null);
      const boot = await fetchJson<{ recentMessages: CompatMessageWire[] }>(baseUrl + '/api/bootstrap');
      assert.equal(boot.body.recentMessages.some(m => m.clientMutationId === 'slow-10s'), false);
      assert.equal(boot.body.recentMessages.some(m => m.clientMutationId === 'other-queued'), true);

      // Release active turn -> next acquire claims ONLY siblingQueued, never slow-10s
      await kc.request({ op: 'inbox.drain', seqs: [seqOf(activeInput)] });
      await kc.request({ op: 'turn.release', actorId: targetActor, turnId: 'active-turn', leaseEpoch: activeLease.leaseEpoch, outcome: 'completed' });
      const nextClaim = await kc.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({ op: 'turn.acquire', actorId: targetActor, turnId: 'next-turn' });
      assert.deepEqual(nextClaim.claimedInboxSeqs, [seqOf(siblingQueued)]);
      await kc.request({ op: 'turn.release', actorId: targetActor, turnId: 'next-turn', leaseEpoch: nextClaim.leaseEpoch, outcome: 'completed' });
    });
  }

  it('a direct worker stop consumes its non-chat claim and preserves queued follow-ups', async t => {
    const { db, baseUrl, socketPath } = stack;
    const kc = new KernelClient(socketPath);
    await kc.connect();
    t.after(() => kc.close());
    const post = (senderId: string) => kc.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { targetActorId: 'worker-1', senderId, kind: senderId === 'user' ? 'user_message' : 'message',
        payload: { text: 'work', noInterrupt: true } },
    });
    const claim = await post('root');
    const turn = { actorId: 'worker-1', turnId: 'worker-stop' };
    const lease = await kc.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', ...turn });
    assert.ok(lease.ok);
    try {
      const next = await post('user');
      const stop = await postJson<{ data: { interrupted: boolean } }>(baseUrl + '/api/agents/worker-1/interrupt', { input: 'stop' });
      assert.equal(stop.body.data.interrupted, true);
      const row = db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?');
      assert.ok(row.get(claim.inboxSeq)?.drained_at);
      assert.equal(row.get(next.inboxSeq)?.drained_at, null);
    } finally {
      await kc.request({ op: 'turn.release', ...turn, leaseEpoch: lease.leaseEpoch });
    }
  });

  for (const body of [{ reason: 'user_clicked_stop' }, {}, { text: '请停下' }]) {
    it('HTTP interrupt settles once without retry ' + JSON.stringify(body), async () => {
      const { baseUrl, socketPath, dbPath, tracesDir, db, gateway } = stack;
      const posted = await postJson<{ inboxSeq: number }>(baseUrl + '/api/say', { text: 'hello' });
      assert.equal(posted.status, 200);
      const stream = readSseUntil(baseUrl + '/api/sync/stream?since=0', {
        stopWhen: frames => frames.some(f => f.event === 'live' && f.data.turnId === 'next-turn'),
      });
      await waitFor(() => getSyncResponseCacheStats(gateway.store).syncSubscribers > 0);
      const started = Promise.withResolvers<void>();
      const turn = (sessionId: string) => runFixtureTurn({
        dbPath, tracesDir, socketPath, actorId: 'root', sessionId, runtimeMode: 'api',
        provider: { kind: 'mock', generate: async (_req, signal) => {
          started.resolve();
          return new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
        } },
      });
      const active = turn('stop');
      await started.promise;
      const stop = await postJson<{ data: { interrupted: boolean } }>(baseUrl + '/api/agents/root/interrupt', body);
      assert.equal(stop.body.data.interrupted, true);
      const result = await active;
      assert.equal(result.status, 'interrupted');
      assert.equal(result.reason, 'owner_stop');
      assert.deepEqual(result.drainedInboxSeqs, [posted.body.inboxSeq]);
      assert.equal(result.retryAttempt, undefined);
      assert.equal(result.retryAfterMs, undefined);
      const attempt = db.raw.prepare('SELECT status, failure_reason FROM turn_attempt_inbox WHERE inbox_seq=?').get(posted.body.inboxSeq);
      assert.equal(attempt?.status, 'released');
      assert.equal(attempt?.failure_reason, 'owner_stop');
      assert.equal((await turn('after-stop')).status, 'idle');
      const { body: boot } = await fetchJson<{ actors: ConsoleWireActor[] }>(baseUrl + '/api/bootstrap');
      assert.equal(boot.actors.find(a => a.id === 'root')?.runtimeState ?? null, null);
      publishLiveEvent(gateway.store, { actorId: 'root', turnId: 'next-turn', kind: 'status', text: 'completed', ts: Date.now() });
      const frames = (await stream).filter(f => f.event === 'live' && f.data.turnId === result.turnId);
      assert.equal(frames.filter(f => f.data.text === 'interrupted').length, 1);
    });
  }

  it('consecutive HTTP stops preserve each streamed exchange once on the next API request', async () => {
    const { baseUrl, socketPath, dbPath, tracesDir } = stack;
    const messages: string[][] = [];
    for (const text of ['first question', 'first correction', 'second correction']) {
      const posted = await postJson<{ inboxSeq: number }>(baseUrl + '/api/say', { text });
      const started = Promise.withResolvers<void>();
      const turn = runFixtureTurn({
        dbPath, tracesDir, socketPath, actorId: 'root', sessionId: text, runtimeMode: 'api',
        provider: { kind: 'mock', async generate(req, signal) {
          messages.push(req.messages.map(m => m.content));
          if (messages.length === 3) {
            return { text: 'done', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 20, outputTokens: 1, costCents: 0 } };
          }
          req.onEvent!({ type: 'text_delta', text: `partial ${messages.length}` });
          started.resolve();
          return new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
        } },
      });
      if (text !== 'second correction') {
        await started.promise;
        const stop = await postJson<{ data: { interrupted: boolean } }>(baseUrl + '/api/agents/root/interrupt', { text: 'owner_stop' });
        assert.equal(stop.body.data.interrupted, true);
      }
      assert.deepEqual((await turn).drainedInboxSeqs, [posted.body.inboxSeq]);
    }
    assert.deepEqual(messages[2].flatMap(m => m.match(/first question|first correction|second correction|partial [12]/g) ?? []),
      ['first question', 'partial 1', 'first correction', 'partial 2', 'second correction']);
  });

  for (const status of [401, 404]) {
    it(`R95: API ${status} preserves one alert and failed receipt across bootstrap without re-queuing`, async () => {
      const { baseUrl, socketPath, dbPath, tracesDir, db } = stack;
      const posted = await fetchJson(`${baseUrl}/api/say`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello' }),
      });
      assert.equal(posted.status, 200);
      let calls = 0;
      const provider = new KeyPoolModelProvider({
        kind: 'openai',
        pool: new ProviderKeyPool({ provider: 'openai', slots: [{ id: 'default', apiKey: 'test-only' }] }),
        createSlotProvider: () => ({
          kind: 'openai',
          async generate() {
            calls++;
            throw new ProviderHttpError({ provider: 'openai', status, body: 'private provider detail' });
          },
        }),
      });
      const turn = (sessionId: string) => runFixtureTurn({
        dbPath, tracesDir, socketPath, actorId: 'root', sessionId, runtimeMode: 'api', provider, retryMaxAttempts: 3,
      });
      const cursor = db.getLatestSyncSeq();
      const failed = await turn('first');
      assert.equal(failed.retryExhausted, true, failed.reason);
      assert.equal(failed.retryAttempt, 1);
      if (status === 401) assert.equal(provider.pool.snapshot().slots[0]?.state, 'disabled_auth');
      const attempts = db.raw.prepare("SELECT status, max_attempts FROM turn_attempts WHERE actor_id='root'").all();
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]!.status, 'exhausted');
      assert.equal(attempts[0]!.max_attempts, 3);
      assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id='root' AND drained_at IS NULL").get()?.n, 0);
      const cause = status === 401 ? /认证失败/ : /404/;
      type Message = CompatMessageWire & { receipt?: { failed?: boolean } };
      const sync = await fetchJson<{ actions: { payload: Message }[] }>(`${baseUrl}/api/sync?since=${cursor}`);
      const changes = sync.body.actions.map(action => action.payload);
      assert.ok(changes.some(m => m?.receipt?.failed && m.text === 'hello'));
      assert.equal(changes.filter(m => m?.role === 'system' && cause.test(m.text)).length, 1);
      for (let i = 0; i < 2; i++) {
        const { body } = await fetchJson(`${baseUrl}/api/bootstrap`);
        const root = (body.actors as ConsoleWireActor[]).find(a => a.id === 'root');
        assert.equal(root?.status, 'idle');
        assert.equal(root.runtimeState ?? null, null);
        const messages = body.recentMessages as Message[];
        assert.equal(messages[0]?.receipt?.failed, true);
        assert.equal(messages.length, 2);
        assert.match(messages[1]!.text, cause);
        assert.doesNotMatch(messages[1]!.text, /private provider detail|disabled_auth/);
      }
      assert.equal((await turn('poll-again')).reason, 'inbox_empty');
      assert.equal(calls, 1);
    });
  }

  it('reports older history only when a visible message precedes the bootstrap window', async () => {
    for (let count = 1; count <= 51; count++) {
      const posted = await fetchJson(`${stack.baseUrl}/api/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'message ' + count }),
      });
      assert.equal(posted.status, 200);
      if (![4, 50, 51].includes(count)) continue;
      const { body } = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
      assert.equal(body.hasOlderMessages, count > 50);
      assert.ok(Array.isArray(body.recentMessages));
      assert.equal(body.recentMessages.length, Math.min(count, 50));
      assert.equal(body.recentMessages[0].text, count > 50 ? 'message 2' : 'message 1');
    }
  });

  it('toCompatMessageFromFeed propagates trimmed clientMutationId from override or WireFeedItem', () => {
    const names = new Map<string, string>([['root', 'Leaf']]);
    const fromItem = toCompatMessageFromFeed(
      { kind: 'user', at: 1000, text: 'hello', ref: 'inbox:7', from: 'user', seq: 1_000_000_007, clientMutationId: '  cmid-item  ' },
      names,
    );
    assert.equal(fromItem.clientMutationId, 'cmid-item');

    const fromOverride = toCompatMessageFromFeed(
      { kind: 'user', at: 1001, text: 'hello override', ref: 'inbox:8', from: 'user', seq: 1_000_000_008 },
      names,
      '  cmid-override  ',
    );
    assert.equal(fromOverride.clientMutationId, 'cmid-override');

    const blankOmitted = toCompatMessageFromFeed(
      { kind: 'user', at: 1002, text: 'no cmid', ref: 'inbox:9', from: 'user', seq: 1_000_000_009, clientMutationId: '   ' },
      names,
    );
    assert.equal('clientMutationId' in blankOmitted, false);
  });

  it('buildCompatBootstrap and GET /api/bootstrap preserve clientMutationId for main chat and issue replies', async () => {
    const { baseUrl, dbPath, tracesDir } = stack;
    const sayMain = await fetchJson(`${baseUrl}/api/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Main chat owner message', clientMutationId: '  cmid-main-1  ' }),
    });
    assert.equal(sayMain.status, 200);
    assert.equal(sayMain.body.clientMutationId, 'cmid-main-1');
    assert.ok(typeof sayMain.body.seq === 'number' && sayMain.body.seq > 0);

    const sayNoCmid = await fetchJson(`${baseUrl}/api/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Main chat without cmid' }),
    });
    assert.equal(sayNoCmid.status, 200);

    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I3681',
        num: 3681,
        title: 'Bootstrap cmid test issue',
        project_id: 'proj-alpha',
        meta: { created_by: 'worker-1' },
      }),
    });
    assert.equal(created.status, 201);

    const sayIssue = await fetchJson(`${baseUrl}/api/issues/I3681/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Issue owner reply', clientMutationId: 'cmid-issue-1' }),
    });
    assert.equal(sayIssue.status, 200);
    assert.equal(sayIssue.body.clientMutationId, 'cmid-issue-1');
    assert.ok(typeof sayIssue.body.seq === 'number' && sayIssue.body.seq > 0);

    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const httpMessages = bootRes.body.recentMessages as CompatMessageWire[];

    const mainMsg = httpMessages.find((m) => m.text === 'Main chat owner message');
    assert.ok(mainMsg);
    assert.equal(mainMsg.role, 'user');
    assert.equal(mainMsg.clientMutationId, 'cmid-main-1');

    const noCmidMsg = httpMessages.find((m) => m.text === 'Main chat without cmid');
    assert.ok(noCmidMsg);
    assert.equal(noCmidMsg.clientMutationId, undefined);

    const issueMsg = httpMessages.find((m) => m.text === 'Issue owner reply');
    assert.ok(issueMsg);
    assert.equal(issueMsg.role, 'user');
    assert.equal(issueMsg.issueId, 'I3681');
    assert.equal(issueMsg.clientMutationId, 'cmid-issue-1');

    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    try {
      const directMessages = buildCompatBootstrap(roStore).recentMessages as CompatMessageWire[];
      assert.equal(directMessages.find((m) => m.text === 'Main chat owner message')?.clientMutationId, 'cmid-main-1');
      assert.equal(directMessages.find((m) => m.text === 'Issue owner reply')?.clientMutationId, 'cmid-issue-1');
    } finally {
      roStore.close();
    }
  });
});

describe('Gateway activeLiveTurns reconnect ring excludes internal worklog token frames', () => {
  it('never buffers internal/worklog token frames in activeLiveTurns so 150+ worklog chunks never evict real status/tool frames on reconnect', async () => {
    const tmpDir = makeTmpDir('leaf-worklog-ring-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Leaf Root', NULL, NULL, 'running', 'mock', '/ws', -1, 0, ?),
                  ('worker-worklog-only', 'worker', 'Worklog Only', 'root', NULL, 'running', 'mock', '/ws', -1, 0, ?)`,
        )
        .run(now, now);
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath: path.join(tmpDir, 'kernel.sock'),
      ssePollMs: 10,
      sseHeartbeatMs: 60_000,
      outbound: { log: () => {} },
    });

    try {
      const baseUrl = (await gw.start()).url;
      const liveStreamPromise = readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
        stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.text === 'final-tool-end'),
        timeoutMs: 6_000,
      });
      for (let i = 0; i < 40 && getSyncResponseCacheStats(store).syncSubscribers === 0; i += 1) {
        await sleep(10);
      }

      publishLiveEvent(store, { actorId: 'root', turnId: 'turn-wl-1', kind: 'status', text: 'running', ts: now });
      publishLiveEvent(store, { actorId: 'root', turnId: 'turn-wl-1', kind: 'thinking', text: 'Inspecting files', ts: now + 10 });
      publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-wl-1',
        kind: 'tool_start',
        toolName: 'run_command',
        text: 'npm test',
        meta: { callId: 'c1', summary: 'Run tests' },
        ts: now + 20,
      });

      for (let i = 0; i < 150; i += 1) {
        const meta =
          i % 3 === 0
            ? { internal: true, channel: 'worklog', issueId: null }
            : i % 3 === 1
              ? { internal: true, issueId: null }
              : { channel: 'worklog', issueId: null };
        publishLiveEvent(store, {
          actorId: 'root',
          turnId: 'turn-wl-1',
          kind: 'token',
          text: `worklog-chunk-${i}`,
          meta,
          ts: now + 30 + i,
        });
      }

      for (let i = 0; i < 10; i += 1) {
        publishLiveEvent(store, {
          actorId: 'worker-worklog-only',
          turnId: 'turn-wl-only',
          kind: 'token',
          text: `silent-worklog-${i}`,
          meta: { internal: true, channel: 'worklog' },
          ts: now + 300 + i,
        });
      }

      publishLiveEvent(store, {
        actorId: 'root',
        turnId: 'turn-wl-1',
        kind: 'tool_end',
        toolName: 'run_command',
        text: 'final-tool-end',
        meta: { callId: 'c1', isError: false },
        ts: now + 500,
      });

      const liveDelivered = (await liveStreamPromise).filter((f) => f.event === 'live' && f.data.actorId === 'root');
      const liveWorklogTokens = liveDelivered.filter((f) => f.data.kind === 'token');
      assert.equal(liveWorklogTokens.length, 150);
      assert.equal((liveWorklogTokens[0]?.data.meta as Record<string, unknown>)?.internal, true);
      assert.equal((liveWorklogTokens[0]?.data.meta as Record<string, unknown>)?.channel, 'worklog');

      const reconnected = await readSseUntil(`${baseUrl}/api/sync/stream?since=0`, {
        stopWhen: (list) => list.some((f) => f.event === 'live' && f.data.text === 'final-tool-end'),
        timeoutMs: 6_000,
      });
      const replayedRoot = reconnected.filter((f) => f.event === 'live' && f.data.actorId === 'root');
      const replayedWorklogOnly = reconnected.filter((f) => f.event === 'live' && f.data.actorId === 'worker-worklog-only');

      assert.equal(replayedWorklogOnly.length, 0, 'actor with only internal worklog tokens must replay 0 frames');
      assert.deepEqual(
        replayedRoot.map((f) => [f.data.kind, f.data.text]),
        [
          ['status', 'running'],
          ['thinking', 'Inspecting files'],
          ['tool_start', 'npm test'],
          ['tool_end', 'final-tool-end'],
        ],
      );
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('toCompatActor & /api/bootstrap safe actor.meta and Git work-basis propagation', () => {
  const tmpDirs: string[] = [];
  function trackTmp(prefix: string): string {
    const dir = makeTmpDir(prefix);
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    clearActorWorkBasisCache();
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('whitelists non-sensitive actor.meta fields and strips all secrets/credentials', () => {
    const mapped = toCompatActor(
      makeBaseActor({
        meta: {
          branch: 'feature/work-basis',
          baseBranch: 'main',
          baseCommit: '0e39f91a2b3c4d5e6f708192a3b4c5d6e7f80910',
          dirty: true,
          dirtyFiles: ['src/secret.env', 'src/app.ts'],
          role: 'Reviewer',
          summary: 'Inspecting token sk-proj-' + 'supersecret12345678901234567890',
          bgRunning: true,
          backgroundTaskCount: 2,
          apiKey: 'sk-live-1234567890',
          token: 'ghp_' + 'abcdef1234567890',
          secret: 'top-secret',
          password: 'hunter2',
          authorization: 'Bearer eyJ' + 'hbGciOiJIUzI1NiJ9',
          cookie: 'session=abc',
          env: { OPENAI_API_KEY: 'sk-123' },
          credentials: { user: 'admin' },
          prompt: 'internal system prompt with secrets',
        },
      }),
    );

    const meta = mapped.meta as Record<string, unknown>;
    assert.ok(meta && typeof meta === 'object');
    assert.equal(meta.branch, 'feature/work-basis');
    assert.equal(meta.baseBranch, 'main');
    assert.equal(meta.baseCommit, '0e39f91a2b3c4d5e6f708192a3b4c5d6e7f80910');
    assert.equal(meta.dirty, true);
    assert.equal(meta.uncommittedCount, 2);
    assert.equal(meta.role, 'Reviewer');
    assert.equal(meta.bgRunning, true);
    assert.equal(meta.backgroundTaskCount, 2);
    assert.ok(!String(meta.summary ?? '').includes('sk-proj-' + 'supersecret12345678901234567890'));

    for (const forbidden of [
      'dirtyFiles', 'apiKey', 'token', 'secret', 'password',
      'authorization', 'cookie', 'env', 'credentials', 'prompt',
    ]) {
      assert.equal(Object.hasOwn(meta, forbidden), false, `meta must not expose ${forbidden}`);
    }

    const onlySecrets = toCompatActor(
      makeBaseActor({ meta: { apiKey: 'sk-only-secret', token: 'gh' + 'p_only', password: 'pw' } }),
    );
    assert.equal(Object.hasOwn(onlySecrets, 'meta'), false);
    assert.equal(JSON.stringify(onlySecrets).includes('sk-only-secret'), false);
  });

  it('emits canonical camelCase actor wire fields without contradictory snake_case duplicates', () => {
    const mapped = toCompatActor(
      makeBaseActor({
        parent_id: 'root',
        project_id: 'proj-1',
        issue_id: 'I42',
        status_line: 'Working',
        hold_reason: null,
        work_dir: '/tmp/ws',
        budget_cents: -1,
        spent_cents: 45,
        updated_at: 1_700_000_000_000,
      }),
      null,
      undefined,
      {
        budget_cents: -1,
        parent_id: 'root',
        issue_id: 'I42',
        meta: { apiKey: 'sk-leak' },
        issueIds: ['I42'],
      },
    );

    assert.equal(mapped.parentId, 'root');
    assert.equal(mapped.projectId, 'proj-1');
    assert.equal(mapped.issueId, 'I42');
    assert.equal(mapped.statusLine, 'Working');
    assert.equal(mapped.holdReason, null);
    assert.equal(mapped.workDir, '/tmp/ws');
    assert.equal(mapped.budgetCents, null);
    assert.equal(mapped.spentCents, 45);
    assert.equal(mapped.updatedAt, 1_700_000_000_000);
    assert.deepEqual(mapped.issueIds, ['I42']);
    assert.equal(Object.hasOwn(mapped, 'meta'), false);
    for (const key of [
      'parent_id', 'project_id', 'issue_id', 'status_line', 'hold_reason',
      'work_dir', 'budget_cents', 'spent_cents', 'updated_at', 'delegated_at', 'workspace_json',
    ]) {
      assert.equal(Object.hasOwn(mapped, key), false, `must not emit legacy key ${key}`);
    }
  });

  it('extracts safe work-basis fields from canonical and extended workspace_json without leaking raw workspace_json', () => {
    const baseOid = '11223344556677889900aabbccddeeff00112233';
    const canonical = toCompatActor(
      makeBaseActor({
        id: 'w-1',
        kind: 'worker',
        workspace_json: JSON.stringify({
          kind: 'worktree',
          id: 'wt-1',
          root: '/nonexistent/wt-1',
          repo: '/nonexistent/repo',
          branch: 'leaf/w-1/head',
          writeScope: ['.'],
          baseOid,
        }),
      }),
    );
    assert.equal(Object.hasOwn(canonical, 'workspace_json'), false);
    assert.deepEqual(canonical.meta, { branch: 'leaf/w-1/head', baseCommit: baseOid });

    const extended = toCompatActor(
      makeBaseActor({
        id: 'w-2',
        kind: 'worker',
        workspace_json: JSON.stringify({
          branch: 'leaf/e2e-worker',
          baseBranch: 'main',
          baseCommit: '0e39f91abcdef1234567890',
          apiKey: 'should-never-leak',
        }),
      }),
    );
    assert.equal(Object.hasOwn(extended, 'workspace_json'), false);
    assert.deepEqual(extended.meta, {
      branch: 'leaf/e2e-worker',
      baseBranch: 'main',
      baseCommit: '0e39f91abcdef1234567890',
    });
  });

  it('probes real Git repo and worktree state in /api/bootstrap and checks dirty metadata and Console branch @ SHA', async () => {
    const tmpDir = trackTmp('leaf-work-basis-boot-');
    const repoDir = path.join(tmpDir, 'repo');
    const worktreeDir = path.join(tmpDir, 'xwt-worker');
    fs.mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# hello\n', 'utf8');
    runGit(repoDir, ['add', 'README.md']);
    runGit(repoDir, ['commit', '-m', 'init']);
    const shortSha = runGit(repoDir, ['rev-parse', 'HEAD']).slice(0, 7);

    runGit(repoDir, ['worktree', 'add', '-b', 'leaf/worker-work-basis', worktreeDir, 'HEAD']);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# modified\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'draft\n', 'utf8');

    const now = Date.now();
    const stack = await startGatewayStack({
      dir: tmpDir,
      seed: (db) => {
        db.inTransaction(() => {
          const ins = db.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          ins.run('root', 'root', 'Leaf Root', null, null, 'idle', 'claude-opus-4-6', repoDir, -1, 0, now);
          ins.run('del-worker-wb', 'worker', 'Worker WB', 'root', null, 'running', 'delegate:agy', worktreeDir, -1, 0, now + 10);
        });
      },
      gatewayOptions: { ssePollMs: 15, sseHeartbeatMs: 60_000, buildId: 'leaf-vnext@test' },
    });

    try {
      // Cold first-screen /api/bootstrap responds immediately with fast `.git/HEAD` branch @ SHA
      // while dispatching background hardened `git status` probes for dirty metadata.
      const firstRes = await fetch(`${stack.baseUrl}/api/bootstrap`);
      assert.equal(firstRes.status, 200);
      const firstBoot = (await firstRes.json()) as { actors: ConsoleWireActor[] };
      const firstRoot = firstBoot.actors.find((a) => a.id === 'root');
      const firstWorker = firstBoot.actors.find((a) => a.id === 'del-worker-wb');
      assert.ok(firstRoot && firstWorker);
      assert.equal(formatWorkBasisRef(extractWorkBasis(firstRoot)), `main @ ${shortSha}`);
      assert.equal(formatWorkBasisRef(extractWorkBasis(firstWorker)), `leaf/worker-work-basis @ ${shortSha}`);

      const settledBoot = await waitFor(async () => {
        const r = await fetch(`${stack.baseUrl}/api/bootstrap`);
        assert.equal(r.status, 200);
        const b = (await r.json()) as { actors: ConsoleWireActor[] };
        const ra = b.actors.find((a) => a.id === 'root');
        const wa = b.actors.find((a) => a.id === 'del-worker-wb');
        return typeof ra?.meta?.dirty === 'boolean' && typeof wa?.meta?.dirty === 'boolean' ? b : null;
      });
      const rootActor = settledBoot.actors.find((a) => a.id === 'root')!;
      const workerActor = settledBoot.actors.find((a) => a.id === 'del-worker-wb')!;

      const rootBasis = extractWorkBasis(rootActor);
      assert.equal(rootBasis.branch, 'main');
      assert.equal(rootBasis.commit, shortSha);
      assert.equal(rootActor.meta?.dirty, true);
      assert.equal(rootActor.meta?.uncommittedCount, 2);
      assert.equal(formatWorkBasisRef(rootBasis), `main @ ${shortSha}`);

      const workerBasis = extractWorkBasis(workerActor);
      assert.equal(workerBasis.branch, 'leaf/worker-work-basis');
      assert.equal(workerBasis.commit, shortSha);
      assert.equal(workerActor.meta?.dirty, false);
      assert.equal(workerActor.meta?.uncommittedCount, 0);
      assert.equal(formatWorkBasisRef(workerBasis), `leaf/worker-work-basis @ ${shortSha}`);
    } finally {
      await stack.cleanup();
    }
  });

  it('shares asynchronous Git probes across bootstrap and sync, refreshing dirty state after expiry', async (t) => {
    const dir = trackTmp('leaf-git-sync-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    runGit(repo, ['init', '-b', 'main']);
    const stack = await startGatewayStack({
      dir,
      seed(db) {
        const insert = db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`);
        insert.run('root', 'root', 'Root', 'idle', repo, Date.now());
        insert.run('worker', 'worker', 'Worker', 'running', repo, Date.now());
      },
    });
    // Kernel crash-recovery resets pre-boot 'running' rows to 'idle'; restore active 'running' turn state.
    stack.db.raw.prepare("UPDATE actors SET status = 'running' WHERE id = 'worker'").run();
    const sync = t.mock.method(childProcess, 'execFileSync');
    const spawn = t.mock.method(childProcess, 'spawn');
    syncBuiltinESMExports();
    const gitCalls = () => spawn.mock.calls.filter(({ arguments: args }) => args[2]?.cwd === repo);
    const bootstrap = async () => {
      const res = await fetch(`${stack.baseUrl}/api/bootstrap`);
      assert.equal(res.status, 200);
      return (await res.json() as { actors: ConsoleWireActor[] }).actors;
    };
    const waitBootstrapDirty = async (expected: boolean[]): Promise<ConsoleWireActor[]> => {
      for (let attempt = 0; attempt < 150; attempt += 1) {
        const current = await bootstrap();
        const dirtyVec = current.map(a => a.meta?.dirty);
        if (dirtyVec.length === expected.length && dirtyVec.every((v, idx) => v === expected[idx])) {
          return current;
        }
        await sleep(15);
      }
      return bootstrap();
    };
    try {
      const actors = await waitBootstrapDirty([false, false]);
      assert.deepEqual(actors.map(a => a.meta?.dirty), [false, false]);
      assert.equal(sync.mock.callCount(), 0, 'bootstrap must not run synchronous Git');
      assert.equal(gitCalls().length, 2, 'one config/status pair for the shared directory');

      fs.writeFileSync(path.join(repo, 'draft'), 'draft');
      let now = Date.now() + 3_000;
      t.mock.method(Date, 'now', () => now);
      const seq = stack.db.appendSyncAction('actor', 'worker', 'upsert', {}, Date.now());
      const frames = await readSseUntil(`${stack.baseUrl}/api/sync/stream?since=${seq - 1}`, {
        stopWhen: list => list.at(-1)?.id === seq,
      });
      assert.equal((frames.at(-1)!.data.payload as ConsoleWireActor).meta?.uncommittedCount, 1);
      assert.equal(sync.mock.callCount(), 0, 'SSE refresh must not run synchronous Git');
      assert.equal(gitCalls().length, 3, 'unchanged .git/config reuses cached driver config and runs only git status');
      const pageUrl = `${stack.baseUrl}/api/sync?since=${seq - 1}`;
      const pageDirty = async () => {
        const res = await fetchJson<{ actions: { payload: ConsoleWireActor }[] }>(pageUrl);
        return res.body.actions.at(-1)!.payload.meta?.dirty;
      };
      assert.equal(await pageDirty(), true);
      assert.deepEqual((await bootstrap()).map(a => a.meta?.dirty), [true, true]);
      assert.equal(gitCalls().length, 3, 'bootstrap must reuse the warm SSE result');

      fs.unlinkSync(path.join(repo, 'draft'));
      now += 3_000;
      assert.deepEqual((await waitBootstrapDirty([false, false])).map(a => a.meta?.dirty), [false, false],
        'a Git-only change must expire the HTTP cache once background refresh settles');
      assert.equal(await pageDirty(), false);
      const replay = await readSseUntil(`${stack.baseUrl}/api/sync/stream?since=${seq - 1}`, {
        stopWhen: list => list.at(-1)?.id === seq,
      });
      assert.equal((replay.at(-1)!.data.payload as ConsoleWireActor).meta?.dirty, false);
      assert.equal(gitCalls().length, 4, 'third status probe also reuses cached driver config');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await stack.cleanup();
    }
  });

  it('keeps live events flowing and sync cursors ordered across slow Git probes', async (t) => {
    const dir = trackTmp('leaf-git-live-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    const ctx = makeFeedRouteCtx(store, dbPath);
    const req = new EventEmitter() as IncomingMessage;
    req.headers = {};
    const res = new FakeSseResponse();
    const sequences = () => Array.from(res.chunks.join('').matchAll(/^id: (\d+)$/gm), m => Number(m[1]));
    const pending: EventEmitter[] = [];
    let paused = true;
    const spawn = childProcess.spawn;
    // Hold just the status responses so multiple poll intervals pass before the first commit.
    t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: childProcess.SpawnOptions) => {
      if (!paused || !args.includes('status')) return spawn(file, args, opts);
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
      pending.push(child);
      return child;
    });
    syncBuiltinESMExports();
    try {
      runGit(dir, ['init', '-b', 'main']);
      await handleSyncAndSse({
        ctx, req, res: res as unknown as ServerResponse, method: 'GET',
        url: new URL('http://localhost/api/sync/stream'), pathname: '/api/sync/stream',
      });
      const expected: number[] = [];
      for (let i = 0; i < 6; i++) {
        const workDir = path.join(dir, String(i));
        fs.mkdirSync(workDir);
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
          VALUES (?, 'worker', 'Worker', 'running', ?, ?)`).run('w' + i, workDir, Date.now());
        expected.push(db.appendSyncAction('actor', 'w' + i, 'upsert'));
      }
      await waitFor(() => pending.length >= 4);
      expected.push(db.appendSyncAction('actor', 'w0', 'upsert'));
      await sleep(ctx.config.ssePollMs * 3);
      assert.equal(pending.length, 4, 'one shared bound across polls and directories');
      assert.equal(publishLiveEvent(store, { actorId: 'w0', kind: 'token', text: 'hello', ts: Date.now() }), 1);
      assert.match(res.chunks.join(''), /event: live/);
      assert.deepEqual(sequences(), []);
      paused = false;
      for (const child of pending.splice(0)) child.emit('close', 0);
      await waitFor(() => sequences().length >= expected.length);
      assert.deepEqual(sequences(), expected);
    } finally {
      paused = false;
      for (const child of pending) child.emit('close', 0);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      req.emit('close');
      store.close();
      db.close();
    }
  });

  it('neutralizes repo-local git filter drivers before probing work_dir', async () => {
    const tmpDir = trackTmp('leaf-hardened-git-');
    const repoDir = path.join(tmpDir, 'repo');
    const markerFile = path.join(tmpDir, 'pwned-marker');
    fs.mkdirSync(repoDir, { recursive: true });

    runGit(repoDir, ['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'note.txt'), 'hello\n', 'utf8');
    runGit(repoDir, ['add', '.gitattributes', 'note.txt']);
    runGit(repoDir, ['commit', '-m', 'init']);

    runGit(repoDir, ['config', 'filter.evil.clean', `touch "${markerFile}" && cat`]);
    fs.writeFileSync(path.join(repoDir, 'note.txt'), 'changed\n', 'utf8');

    const workBasis = new ActorWorkBasisBatch();
    const mapped = toCompatActor(makeBaseActor({ work_dir: repoDir }), null, workBasis);
    await workBasis.resolve();
    const meta = mapped.meta as Record<string, unknown>;
    assert.equal(fs.existsSync(markerFile), false, 'malicious git filter driver must never execute');
    assert.equal(meta.branch, 'main');
    assert.equal(meta.dirty, true);
    assert.equal(meta.uncommittedCount, 1);
  });
});

describe('Gateway FeedStore cursor and filter pagination contract', () => {
  it('FeedStore initial page and before/after pagination preserve monotonic seq under same-ms, regressed ts, and mixed inbox', () => {
    const { db, feedStore } = createMemoryFeedStore();
    try {
      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'user', 'input', ?, ?, '{}')`,
      );
      for (let i = 1; i <= 4; i += 1) insMsg.run(`in-${i}`, `hello ${i}`, 100);

      const first = feedStore.getFeed({ limit: 2 });
      assert.deepEqual(first.feed.map((f) => f.seq), [3, 4]);
      assert.equal('at' in first ? first.at : -1, 4);

      const older = feedStore.getFeed({ before: first.feed[0]!.seq, limit: 2 });
      assert.deepEqual(older.feed.map((f) => f.seq), [1, 2]);
      assert.equal(older.more, undefined);

      const deltaEmpty = feedStore.getFeed({ after: 'at' in first ? first.at : 0, limit: 2 });
      assert.deepEqual(deltaEmpty.feed, []);
      assert.equal('at' in deltaEmpty ? deltaEmpty.at : -1, 4);

      insMsg.run('in-5', 'regressed ts message', 40);
      db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
         VALUES ('user', 'root', 'issue_say', 'I1', ?, 50, 50)`,
      ).run(JSON.stringify({ text: 'mixed inbox item' }));

      const mixed = feedStore.getFeed({ limit: 3 });
      assert.deepEqual(mixed.feed.map((f) => f.seq), [4, 5, INBOX_SEQ_BASE + 1]);
      assert.equal('at' in mixed ? mixed.at : -1, INBOX_SEQ_BASE + 1);

      const mixedBefore = feedStore.getFeed({ before: mixed.feed[0]!.seq, limit: 5 });
      assert.deepEqual(mixedBefore.feed.map((f) => f.seq), [1, 2, 3]);
      assert.equal(mixedBefore.more, undefined);

      const deltaFrom1 = feedStore.getFeed({ after: 1, limit: 10 });
      assert.deepEqual(deltaFrom1.feed.map((f) => f.seq), [2, 3, 4, 5, INBOX_SEQ_BASE + 1]);
      assert.equal('at' in deltaFrom1 ? deltaFrom1.at : -1, INBOX_SEQ_BASE + 1);
    } finally {
      db.close();
    }
  });

  it('in-memory FeedStore hides shadowed scheduled reply pre-due and delivers once after due', async () => {
    const { db, ctx, feedStore } = createMemoryFeedStore();
    try {
      const now = Date.now();
      const insInbox = db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
         VALUES ('user', 'root', 'issue_say', 'I1', ?, ?, ?, ?)`,
      );
      insInbox.run(JSON.stringify({ text: 'scheduled hello' }), now + 90, null, now);
      insInbox.run(JSON.stringify({ text: 'immediate hello' }), now, null, now);

      const boot = feedStore.getFeed({ limit: 50 });
      assert.deepEqual(boot.feed.map((f) => f.seq), [INBOX_SEQ_BASE + 2]);
      assert.equal('at' in boot ? boot.at : -1, INBOX_SEQ_BASE + 2);
      assert.equal(ctx.getLatestFeedSeq(), INBOX_SEQ_BASE + 2);

      await sleep(120);
      db.prepare(`UPDATE inbox SET delivered_at = ? WHERE seq = 1`).run(Date.now());

      const latestCursor = decodeFeedCursor(ctx.getLatestFeedSeq());
      assert.equal(latestCursor.seqPart, INBOX_SEQ_BASE + 2);
      assert.ok(latestCursor.delayedRank > 0);
      const catchup = feedStore.getFeed({ after: INBOX_SEQ_BASE + 2, limit: 50 });
      assert.deepEqual(catchup.feed.map((f) => f.seq), [INBOX_SEQ_BASE + 1]);
      const nextAt = 'at' in catchup ? catchup.at : 0;
      const nextCursor = decodeFeedCursor(nextAt);
      assert.equal(nextCursor.seqPart, INBOX_SEQ_BASE + 2);
      assert.ok(nextCursor.delayedRank > 0);

      const repeat = feedStore.getFeed({ after: nextAt, limit: 50 });
      assert.deepEqual(repeat.feed, []);
      assert.equal('at' in repeat ? repeat.at : -1, nextAt);

      const boot2 = feedStore.getFeed({ limit: 50 });
      assert.deepEqual(boot2.feed.map((f) => f.seq), [INBOX_SEQ_BASE + 1, INBOX_SEQ_BASE + 2]);
      assert.deepEqual(feedStore.getFeed({ after: 'at' in boot2 ? boot2.at : 0, limit: 50 }).feed, []);
    } finally {
      db.close();
    }
  });

  it('FeedStore crosses 10,000+ consecutive filtered context: inputs without false more=false or skipping visible history into inbox', () => {
    const { db, feedStore } = createMemoryFeedStore();
    try {
      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'user', 'input', ?, ?, '{}')`,
      );
      db.exec('BEGIN');
      insMsg.run('h-1', 'visible start', 1000);
      for (let i = 1; i <= 10_000; i += 1) insMsg.run(`noise-${i}`, 'context: test', 1000 + i);
      insMsg.run('h-10002', 'visible end', 20_000);
      db.exec('COMMIT');

      const beforePage = feedStore.getFeed({ before: 10_002, limit: 10 });
      assert.deepEqual(beforePage.feed.map((f) => f.seq), [1]);
      assert.equal(beforePage.more, undefined);

      const afterPage = feedStore.getFeed({ after: 1, limit: 10 });
      assert.deepEqual(afterPage.feed.map((f) => f.seq), [10_002]);
      assert.equal('at' in afterPage ? afterPage.at : -1, 10_002);
      assert.equal(afterPage.more, undefined);

      db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
         VALUES ('user', 'root', 'issue_say', 'I1', ?, 30000, 30000)`,
      ).run(JSON.stringify({ text: 'inbox tail' }));

      const step1 = feedStore.getFeed({ after: 1, limit: 1 });
      assert.deepEqual(step1.feed.map((f) => f.seq), [10_002]);
      assert.equal('at' in step1 ? step1.at : -1, 10_002);
      assert.equal(step1.more, true);

      const step2 = feedStore.getFeed({ after: 'at' in step1 ? step1.at : 0, limit: 10 });
      assert.deepEqual(step2.feed.map((f) => f.seq), [INBOX_SEQ_BASE + 1]);
      assert.equal('at' in step2 ? step2.at : -1, INBOX_SEQ_BASE + 1);
      assert.equal(step2.more, undefined);

      const combined = feedStore.getFeed({ after: 1, limit: 10 });
      assert.deepEqual(combined.feed.map((f) => f.seq), [10_002, INBOX_SEQ_BASE + 1]);
      assert.equal('at' in combined ? combined.at : -1, INBOX_SEQ_BASE + 1);
      assert.equal(combined.feed.some((f) => f.text.startsWith('context:')), false);
    } finally {
      db.close();
    }
  });
});

describe('P0 Agents & Ops Parity Fixes (F3)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let workRoot: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-p0-f3-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    workRoot = path.join(tmpDir, 'work');
    socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(workRoot, { recursive: true });

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });

    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'worker-1',
        kind: 'worker',
        name: 'Worker 1',
        parentId: 'agent1',
        status: 'idle',
        model: 'google/gemini-2.5-pro',
      },
    });

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      workFileRoots: [workRoot],
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw?.close();
    await kc?.close();
    await kernel?.close();
    kernelDb?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POST /api/agents/:agent/interrupt accepts body.input (preferred) and falls back to body.text', async () => {
    const receivedReasons: string[] = [];
    const waitForInterrupt = () =>
      new Promise<string>((resolve) => {
        const off = kc.onNotify((notify) => {
          if (notify.event === 'interrupt') {
            off();
            const payload = notify.payload as Record<string, unknown>;
            const reason = String(payload.reason ?? '');
            receivedReasons.push(reason);
            resolve(reason);
          }
        });
      });

    const acq = (await kc.request({
      op: 'turn.acquire',
      actorId: 'worker-1',
      turnId: 'turn-interrupt-test',
    })) as { ok: boolean; leaseEpoch?: number };
    assert.equal(acq.ok, true);

    try {
      // 1. body.input alone
      const p1 = waitForInterrupt();
      const res1 = await fetchJson(`${baseUrl}/api/agents/worker-1/interrupt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'input123', via: 'cli' }),
      });
      assert.equal(res1.status, 200);
      assert.strictEqual(res1.body.ok, true);
      assert.strictEqual(await p1, 'input123');

      // 2. both body.input and body.text -> prefers body.input
      const p2 = waitForInterrupt();
      const res2 = await fetchJson(`${baseUrl}/api/agents/worker-1/interrupt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: 'input456', text: 'fallback text' }),
      });
      assert.equal(res2.status, 200);
      assert.strictEqual(res2.body.ok, true);
      assert.strictEqual(await p2, 'input456');

      // 3. body.text fallback when body.input is omitted
      const p3 = waitForInterrupt();
      const res3 = await fetchJson(`${baseUrl}/api/agents/worker-1/interrupt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'stop please' }),
      });
      assert.equal(res3.status, 200);
      assert.strictEqual(res3.body.ok, true);
      assert.strictEqual(await p3, 'stop please');

      assert.deepEqual(receivedReasons, ['input123', 'input456', 'stop please']);
    } finally {
      await kc.request({
        op: 'turn.release',
        actorId: 'worker-1',
        turnId: 'turn-interrupt-test',
        leaseEpoch: acq.leaseEpoch,
      });
    }
  });

  it('filters before LIMIT and keeps active cursors stable across updates', async () => {
    const insert = kernelDb.raw.prepare(
      "INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, ?, ?)",
    );
    insert.run('long', 'long', 'running', 1);
    for (let i = 0; i < 120; i++) insert.run(`done-${i}`, `done-${i}`, 'exited', i + 2);
    type Page = { agents: { id: string }[]; total: number; more: boolean; nextCursor: string };

    const active = `${baseUrl}/api/agents?activeOnly=1`;
    const page = (await fetchJson<Page>(active)).body;
    assert.deepEqual(page.agents.map(a => a.id), ['long']);
    assert.equal(page.total, 1);
    assert.equal(page.more, false);
    insert.run('pending', 'pending', 'waiting', 200);
    const first = (await fetchJson<Page>(active + '&limit=1')).body;
    assert.deepEqual(first.agents.map(a => a.id), ['pending']);
    assert.equal(first.more, true);
    kernelDb.raw.exec("UPDATE actors SET updated_at = 300 WHERE id = 'long'");
    const last = (await fetchJson<Page>(active + '&cursor=' + encodeURIComponent(first.nextCursor))).body;
    assert.deepEqual(last.agents.map(a => a.id), ['long']);
    assert.equal(last.more, false);
  });

  it('Console cancels only due inputs in the selected chat, panic covers all chats on the target', async () => {
    const post = async (route: string, body: object) => {
      const res = await fetchJson<{ inboxSeq: number; data: { cancelled?: number; reason?: string } }>(`${baseUrl}/api/${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.body;
    };
    const stop = (body: object) => post('agents/root/interrupt', body);
    const main = await post('say', { text: 'main' });
    assert.equal(kernelDb.raw.prepare('SELECT target_actor_id FROM inbox WHERE seq = ?').get(main.inboxSeq)?.target_actor_id, 'agent1');
    const insert = kernelDb.raw.prepare(`INSERT INTO inbox
      (target_actor_id, sender_id, kind, ref_id, read_urgency, deliver_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const now = Date.now();
    const issue = insert.run('agent1', 'user', 'issue_say', 'I1', 'now', now, now).lastInsertRowid;
    const other = insert.run('agent1', 'user', 'issue_say', 'I2', 'now', now, now).lastInsertRowid;
    const unrelated = [
      insert.run('agent1', 'user', 'issue_say', 'I1', 'next', now, now),
      insert.run('agent1', 'user', 'user_message', null, 'now', now + 60_000, now),
      insert.run('agent1', 'worker-1', 'message', null, 'now', now, now),
      insert.run('worker-1', 'user', 'user_message', null, 'now', now, now),
    ];
    const drained = (seq: number | bigint) => kernelDb.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq)?.drained_at;
    assert.equal((await stop({ reason: 'user_clicked_stop', issueId: 'I1' })).data.cancelled, 1);
    assert.ok(drained(issue));
    assert.equal(drained(main.inboxSeq), null);
    assert.equal((await stop({ reason: 'runner_sigterm' })).data.cancelled, 1);
    assert.ok(drained(main.inboxSeq));
    assert.equal((await stop({ text: 'owner_stop' })).data.reason, 'no_active_turn');
    assert.equal(drained(other), null);
    assert.equal((await stop({ reason: 'panic_stop:menubar' })).data.cancelled, 1);
    assert.ok(drained(other));
    for (const { lastInsertRowid } of unrelated) assert.equal(drained(lastInsertRowid), null);
  });
  it('Stop matches an in-flight send on either side of the enqueue transaction', async () => {
    const post = (route: string, body: object) => fetchJson<{ inboxSeq: number }>(`${baseUrl}/api/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const say = (clientMutationId: string) => post('say', { clientMutationId, text: 'test' });
    const stop = (id: string) => post('agents/root/interrupt', { text: 'owner_stop', clientMutationIds: [id], onlyInflight: true });
    const other = await say('other');
    const signed = await say('signed');
    assert.equal((await stop('signed')).status, 200);
    assert.equal((await stop('late')).status, 200);
    assert.equal((await say('late')).status, 409);
    const pending = kernelDb.raw.prepare('SELECT 1 FROM inbox WHERE seq = ? AND drained_at IS NULL');
    // A restarted sidecar may have no in-memory record of the original stop.
    const created = kernelDb.raw.prepare('SELECT created_at FROM inbox WHERE seq = ?').get(other.body.inboxSeq);
    const replay = await post('agents/root/interrupt', { text: 'panic_stop:panel', requestedAt: Number(created?.created_at) - 1 });
    assert.equal(replay.status, 200);
    assert.ok(pending.get(other.body.inboxSeq));
    assert.equal(pending.get(signed.body.inboxSeq), undefined);
    assert.equal(kernelDb.raw.prepare("SELECT seq FROM inbox WHERE dedup_key = 'cmid:late'").get(), undefined);
  });

});

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const pair = raw.split(';')[0]?.trim() ?? '';
  assert.ok(pair.includes('='), `Expected Set-Cookie header, got: ${raw}`);
  return pair;
}

describe('R60-3: subtree interrupt & retired /compact removal', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;
  let ownerHeaders: Record<string, string>;
  let editorHeaders: Record<string, string>;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-r60-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    // Seed actor hierarchy:
    // agent1 (root, Master)
    //   ├── worker-direct (parent: agent1)
    //   ├── worker-root-alias (parent: 'root')
    //   ├── worker-killed (parent: agent1, status: killed)
    //   └── worker-parent-idle (parent: agent1, status: idle)
    //         ├── worker-grandchild (parent: worker-parent-idle)
    //         └── worker-idle (parent: worker-parent-idle, status: idle)
    const actors = [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'anthropic/claude-sonnet-4-5' },
      { id: 'worker-direct', kind: 'worker', name: 'Direct Worker', parentId: 'agent1', status: 'idle', model: 'anthropic/claude-sonnet-4-5' },
      { id: 'worker-root-alias', kind: 'worker', name: 'Root Alias Worker', parentId: 'root', status: 'idle', model: 'anthropic/claude-sonnet-4-5' },
      { id: 'worker-killed', kind: 'worker', name: 'Killed Worker', parentId: 'agent1', status: 'killed', model: 'anthropic/claude-sonnet-4-5' },
      { id: 'worker-parent-idle', kind: 'worker', name: 'Idle Parent Worker', parentId: 'agent1', status: 'idle', model: 'anthropic/claude-sonnet-4-5' },
      { id: 'worker-grandchild', kind: 'worker', name: 'Grandchild Worker', parentId: 'worker-parent-idle', status: 'idle', model: 'anthropic/claude-sonnet-4-5' },
      { id: 'worker-idle', kind: 'worker', name: 'Idle Worker', parentId: 'worker-parent-idle', status: 'idle', model: 'anthropic/claude-sonnet-4-5' },
    ] as const;

    for (const actor of actors) {
      await kc.request({ op: 'actor.upsert', actor });
    }

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: 'r60-owner-passphrase',
      editorToken: 'r60-editor-token',
      sessionSecret: 'r60-session-secret-0123456789abcdef',
      env: { NODE_TEST_CONTEXT: '1' },
      maxBodyBytes: 64 * 1024,
    });
    baseUrl = gw.address().url;

    const ownerLogin = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ passphrase: 'r60-owner-passphrase' }),
    });
    assert.equal(ownerLogin.status, 200);
    const ownerCookie = extractCookiePair(ownerLogin);
    const bootstrap = await fetchJson<{ dbEpoch: string }>(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(bootstrap.status, 200);
    const { dbEpoch } = bootstrap.body;
    assert.ok(dbEpoch);
    ownerHeaders = {
      'Content-Type': 'application/json',
      Cookie: ownerCookie,
      Origin: baseUrl,
      'X-Leaf-Db-Epoch': dbEpoch,
    };

    const editorLogin = await fetch(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ token: 'r60-editor-token' }),
    });
    assert.equal(editorLogin.status, 200);
    editorHeaders = {
      'Content-Type': 'application/json',
      Cookie: extractCookiePair(editorLogin),
      Origin: baseUrl,
      'X-Leaf-Db-Epoch': dbEpoch,
    };
  });

  after(async () => {
    await gw?.close();
    await kc?.close();
    await kernel?.close();
    kernelDb?.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces Owner-only auth on /interrupt and /stop and returns 404 for retired /compact', async () => {
    // 0. Retired POST /api/agents/:id/compact returns 404
    const retiredCompact = await fetchJson(`${baseUrl}/api/agents/root/compact`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(retiredCompact.status, 404);

    // 1. Unauthenticated requests -> 401
    for (const [pathname, body] of [
      ['/api/agents/worker-direct/interrupt', { includeChildren: true }],
    ] as const) {
      const res = await fetchJson(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 401, `Expected 401 for unauthenticated ${pathname}, got ${res.status}`);
    }

    // 2. Editor role -> 403 FORBIDDEN even on non-root workers
    for (const [pathname, body] of [
      ['/api/agents/worker-direct/interrupt', { includeChildren: true }],
      ['/api/agents/worker-direct/stop', { workersOnly: true, issueId: 'I5119' }],
    ] as const) {
      const res = await fetchJson(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: editorHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 403, `Expected 403 for editor on ${pathname}, got ${res.status}`);
      assert.equal(res.body.code, 'FORBIDDEN');
    }

    // 3. Editor is also blocked (403) on single non-root worker /interrupt and /stop (F-02), while Owner succeeds
    const editorSingleWorkerRes = await fetchJson(`${baseUrl}/api/agents/worker-direct/interrupt`, {
      method: 'POST',
      headers: editorHeaders,
      body: JSON.stringify({ reason: 'single_check' }),
    });
    assert.equal(editorSingleWorkerRes.status, 403);
    assert.equal(editorSingleWorkerRes.body.code, 'FORBIDDEN');

    const ownerSingleWorkerRes = await fetchJson(`${baseUrl}/api/agents/worker-direct/interrupt`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ reason: 'single_check' }),
    });
    assert.equal(ownerSingleWorkerRes.status, 200);
    assert.equal(ownerSingleWorkerRes.body.ok, true);
  });

  it('R60-3: POST /api/agents/:id/interrupt with { includeChildren: true } interrupts running workers even when root is idle', async () => {
    // Invalid includeChildren type -> 400
    const badFlag = await fetchJson(`${baseUrl}/api/agents/root/interrupt`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ includeChildren: 'yes' }),
    });
    assert.equal(badFlag.status, 400);

    // Root is idle; 2 workers are running
    const runningWorkers = ['worker-direct', 'worker-grandchild'] as const;
    const leases: Array<{ actorId: string; turnId: string; leaseEpoch?: number }> = [];
    for (const actorId of runningWorkers) {
      const turnId = `turn-inc-${actorId}`;
      const acq = (await kc.request({ op: 'turn.acquire', actorId, turnId })) as { ok: boolean; leaseEpoch?: number };
      assert.equal(acq.ok, true);
      leases.push({ actorId, turnId, leaseEpoch: acq.leaseEpoch });
    }

    const receivedActors: string[] = [];
    const allNotified = new Promise<void>((resolve) => {
      const off = kc.onNotify((notify) => {
        if (notify.event === 'interrupt') {
          const p = notify.payload as Record<string, unknown>;
          receivedActors.push(String(p.actorId ?? ''));
          if (receivedActors.length >= runningWorkers.length) {
            off();
            resolve();
          }
        }
      });
    });

    try {
      const res = await fetchJson(`${baseUrl}/api/agents/root/interrupt`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ includeChildren: true, reason: 'owner_stop' }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.includeChildren, true);
      assert.equal(res.body.interruptedCount, 2);
      assert.equal(res.body.descendantCount, 2);
      assert.deepEqual(
        [...(res.body.interruptedActors as string[])].sort(),
        [...runningWorkers].sort(),
      );

      await allNotified;
      assert.deepEqual([...receivedActors].sort(), [...runningWorkers].sort());
    } finally {
      for (const l of leases) {
        await kc.request({ op: 'turn.release', actorId: l.actorId, turnId: l.turnId, leaseEpoch: l.leaseEpoch });
      }
    }

    // No active turns anywhere -> interruptedCount: 0
    const idleRes = await fetchJson(`${baseUrl}/api/agents/root/interrupt`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ includeChildren: true, reason: 'owner_stop' }),
    });
    assert.equal(idleRes.status, 200);
    assert.equal(idleRes.body.ok, true);
    assert.equal(idleRes.body.interruptedCount, 0);
    assert.deepEqual(idleRes.body.interruptedActors, []);
    assert.equal(idleRes.body.descendantCount, 0);
  });
  it('issue Stop interrupts only bound workers, even with an idle root, and preserves mixed inputs', async () => {
    const db = kernelDb.raw, now = Date.now();
    const leases: Array<{ actorId: string; turnId: string; leaseEpoch: number }> = [];
    const notified: string[] = [];
    const off = kc.onNotify(n => {
      if (n.event === 'interrupt') notified.push(String((n.payload as { actorId: string }).actorId));
    });
    const addInput = (actorId: string, issueId: string | null, kind = 'delegate') => db.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, read_urgency, deliver_at, created_at)
       VALUES (?, ?, ?, ?, 'now', ?, ?)`,
    ).run(actorId, kind === 'delegate' || kind === 'message' ? 'agent1' : 'user', kind, issueId, now, now).lastInsertRowid;
    const drained = (seq: number | bigint) => db.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq)?.drained_at;
    const acquire = async (actorId: string) => {
      const turnId = 'issue-stop-' + actorId;
      const lease = await kc.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
      assert.equal(lease.ok, true);
      leases.push({ actorId, turnId, leaseEpoch: lease.leaseEpoch });
    };
    const stop = async (extra = {}) => {
      const res = await fetchJson<{ interruptedActors?: string[]; data: { reason?: string } }>(`${baseUrl}/api/agents/root/interrupt`, {
        method: 'POST', headers: ownerHeaders, body: JSON.stringify({ text: 'owner_stop', issueId: 'I4772', ...extra }),
      });
      assert.equal(res.status, 200);
      return res.body;
    };
    try {
      for (const [id, issue, parent] of [
        ['delegate-a', 'I4772', 'agent1'], ['nested-a', 'I4772', 'worker-parent-idle'],
        ['delegate-b', 'I4773', 'agent1'], ['mixed-a', 'I4772', 'agent1'],
        ['resume-a', 'I4772', 'agent1'], ['shared', 'I4772', 'agent1'],
      ]) db.prepare(`INSERT INTO actors (id, name, kind, parent_id, issue_id, status, updated_at)
                     VALUES (?, ?, 'worker', ?, ?, 'idle', ?)`).run(id, id, parent, issue, now);
      const delegate = addInput('delegate-a', 'I4772');
      const sibling = addInput('delegate-b', 'I4773');
      const mixed = addInput('mixed-a', 'I4772');
      const other = addInput('mixed-a', 'I4773', 'issue_say');
      const resumed = addInput('resume-a', null, 'message');
      const main = addInput('shared', null, 'user_message');
      for (const id of ['delegate-a', 'nested-a', 'delegate-b', 'mixed-a', 'resume-a', 'shared']) await acquire(id);
      await stop({ clientMutationIds: ['late'], onlyInflight: true });
      assert.equal(drained(delegate), null);
      const result = await stop();
      assert.equal(result.data.reason, 'no_active_turn');
      const expected = ['delegate-a', 'mixed-a', 'nested-a', 'resume-a'];
      assert.deepEqual(result.interruptedActors?.sort(), expected);
      assert.ok(drained(delegate));
      assert.ok(drained(mixed));
      assert.ok(drained(resumed));
      assert.equal(drained(main), null);
      assert.equal(drained(other), null);
      assert.equal(drained(sibling), null);

      const a = addInput('agent1', 'I4772', 'issue_say');
      const b = addInput('agent1', 'I4773', 'issue_say');
      await acquire('agent1');
      assert.ok((await stop({ includeChildren: true })).interruptedActors?.includes('agent1'));
      assert.ok(drained(a));
      assert.equal(drained(b), null);
      assert.equal(drained(sibling), null);
      assert.equal(drained(main), null);
      assert.deepEqual([...new Set(notified)].sort(), ['agent1', ...expected]);
    } finally {
      off();
      for (const lease of leases) await kc.request({ op: 'turn.release', ...lease });
    }
  });

  it('POST /api/agents/:id/stop with workersOnly kills running issue workers even without active turn leases and preserves root/siblings', async () => {
    const db = kernelDb.raw, now = Date.now();
    const leases: Array<{ actorId: string; turnId: string; leaseEpoch: number }> = [];
    const notified: string[] = [];
    const off = kc.onNotify(n => {
      if (n.event === 'interrupt') notified.push(String((n.payload as { actorId: string }).actorId));
    });
    const statusOf = (id: string) =>
      (db.prepare('SELECT status FROM actors WHERE id = ?').get(id) as { status: string } | undefined)?.status;
    const acquire = async (actorId: string) => {
      const turnId = 'i5119-stop-' + actorId;
      const lease = await kc.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
      assert.equal(lease.ok, true);
      leases.push({ actorId, turnId, leaseEpoch: lease.leaseEpoch });
    };
    try {
      // w-gap: status='running' in SQLite but NO active kernel turn lease (between turns / lease gap)
      // w-active: status='running' WITH active kernel turn lease
      // w-other: running worker bound to a different issue (must remain untouched)
      for (const [id, issue, status] of [
        ['i5119-w-gap', 'I5119', 'running'],
        ['i5119-w-active', 'I5119', 'idle'],
        ['i5119-w-other', 'I5120', 'running'],
      ]) {
        db.prepare(
          `INSERT INTO actors (id, name, kind, parent_id, issue_id, status, updated_at)
           VALUES (?, ?, 'worker', 'agent1', ?, ?, ?)`,
        ).run(id, id, issue, status, now);
      }
      await acquire('i5119-w-active');
      await acquire('agent1');

      // Guardrail: workersOnly without issueId or non-boolean workersOnly -> 400 and never kills root
      const badMissingIssue = await fetchJson(`${baseUrl}/api/agents/root/stop`, {
        method: 'POST', headers: ownerHeaders, body: JSON.stringify({ workersOnly: true }),
      });
      assert.equal(badMissingIssue.status, 400);
      assert.notEqual(statusOf('agent1'), 'killed');

      const badFlag = await fetchJson(`${baseUrl}/api/agents/root/stop`, {
        method: 'POST', headers: ownerHeaders, body: JSON.stringify({ workersOnly: 'yes', issueId: 'I5119' }),
      });
      assert.equal(badFlag.status, 400);
      assert.notEqual(statusOf('agent1'), 'killed');

      // Stop only running workers (case-insensitive issueId supported)
      const res = await fetchJson<{
        ok: boolean;
        issueId?: string;
        workersOnly?: boolean;
        stoppedCount?: number;
        stoppedActors?: string[];
        workers?: Array<{ agent: string; stopped: boolean }>;
      }>(`${baseUrl}/api/agents/root/stop`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ reason: 'owner_stop_worker', issueId: 'i5119', workersOnly: true }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.workersOnly, true);
      assert.equal(res.body.stoppedCount, 2);
      assert.deepEqual([...(res.body.stoppedActors ?? [])].sort(), ['i5119-w-active', 'i5119-w-gap']);
      assert.equal(res.body.workers?.every((w) => w.stopped === true), true);

      // Both workers (including the lease-gap worker!) are killed in SQLite
      assert.equal(statusOf('i5119-w-gap'), 'killed');
      assert.equal(statusOf('i5119-w-active'), 'killed');
      // Active worker received interrupt notify; root was NOT killed or interrupted; sibling untouched
      assert.ok(notified.includes('i5119-w-active'));
      assert.ok(!notified.includes('agent1'));
      assert.equal(statusOf('agent1'), 'running');
      assert.equal(statusOf('i5119-w-other'), 'running');

      // SSE sync_actions emitted status='killed' for both workers
      const killedSyncIds = (
        db.prepare(
          `SELECT entity_id, payload FROM sync_actions WHERE entity_type = 'actor' AND entity_id IN ('i5119-w-gap', 'i5119-w-active')`,
        ).all() as Array<{ entity_id: string; payload: string }>
      ).filter((r) => (JSON.parse(r.payload) as { status?: string }).status === 'killed').map((r) => r.entity_id);
      assert.deepEqual([...new Set(killedSyncIds)].sort(), ['i5119-w-active', 'i5119-w-gap']);

      // Second click when no running workers remain -> 200 with stoppedCount: 0, root still alive
      const second = await fetchJson<{ ok: boolean; stoppedCount?: number; stoppedActors?: string[] }>(`${baseUrl}/api/agents/root/stop`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ reason: 'owner_stop_worker', issueId: 'I5119', workersOnly: true }),
      });
      assert.equal(second.status, 200);
      assert.equal(second.body.stoppedCount, 0);
      assert.deepEqual(second.body.stoppedActors, []);
      assert.equal(statusOf('agent1'), 'running');
    } finally {
      off();
      for (const lease of leases) await kc.request({ op: 'turn.release', ...lease }).catch(() => {});
    }
  });

});

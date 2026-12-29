import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { InProcessKernelBridge } from '../../packages/cli/src/in-process-bridge.ts';
import { GatewayRoStore } from '../../packages/gateway/src/index.ts';
import { issueMetaPatch, stripLegacySources } from '../../packages/gateway/src/routes/issues-verbs.ts';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  KernelServer,
  listAllPinnedNotes,
  openKernelDb,
  putTrace,
  readTrace,
  runCasGcAsync,
  type CanonicalIssueStatus,
  type KernelDb,
} from '../../packages/kernel/src/index.ts';

/**
 * Core Blackbox Contract Suite (C01–C30) wired directly to the real `@leaf/kernel`
 * (`openKernelDb` + `KernelServer` + `InProcessKernelBridge`) and `@leaf/gateway` (`GatewayRoStore`).
 */
export interface ContractIssueCreateInput {
  title: string;
  body?: string;
  status?: CanonicalIssueStatus;
  priority?: number;
  assignee_id?: string | null;
  parent_id?: string | null;
  defer_until?: number | null;
  blockedBy?: string[];
  /** Legacy field — must be stripped at the write boundary, never persisted. */
  sources?: string[];
}

export interface ContractIssueUpdateInput {
  title?: string;
  body?: string;
  status?: CanonicalIssueStatus;
  priority?: number;
  assignee_id?: string | null;
  defer_until?: number | null;
  addBlockedBy?: string[];
  removeBlockedBy?: string[];
  progress?: { phase: 'doing'; text: string; sources?: string[] };
  /** Legacy field — must be stripped at the write boundary, never persisted. */
  sources?: string[];
}

export interface IssueView {
  id: string;
  num: number;
  title: string;
  body: string;
  status: CanonicalIssueStatus;
  defer_until: number | null;
  priority: number;
  assignee_id: string | null;
  parent_id: string | null;
  blockedBy: string[];
  result: string | null;
  created_at: number;
  updated_at: number;
  meta: Record<string, unknown>;
  /** API compatibility view — always empty array, never persisted. */
  sources: string[];
}

export interface InboxEvent {
  seq: number;
  target_actor_id: string;
  kind: string;
  ref_id: string | null;
  payload: Record<string, unknown>;
}

export interface ToolReadResult {
  id: string;
  text: string;
  expired: boolean;
  warning?: string;
}

export interface SyncPage {
  seq: number;
  hasMore: boolean;
  actions: Array<{
    seq: number;
    ts: number;
    entity_type: string;
    entity_id: string;
    op: string;
    payload: unknown;
  }>;
}

export interface PinnedNoteInput {
  id?: string;
  topic?: string;
  content: string;
  scope?: string;
}

function buildIsolatedEnv(dir: string, dbPath: string, tracesDir: string, socketPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LEAF_MODE: 'local',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_STATE_DB: dbPath,
    LEAF_DATA_DIR: dir,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_KERNEL_SOCKET: socketPath,
  };
  delete env.LEAF_CTX_PROXY_SOCK;
  return env;
}

class RealKernelContractHarness {
  readonly dir: string;
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly socketPath: string;
  readonly db: KernelDb;
  readonly server: KernelServer;
  readonly bridge: InProcessKernelBridge;
  readonly roStore: GatewayRoStore;

  private clockMs: number;
  private lastMutationTs = 0;

  private constructor(params: {
    dir: string;
    dbPath: string;
    tracesDir: string;
    socketPath: string;
    db: KernelDb;
    server: KernelServer;
    bridge: InProcessKernelBridge;
    roStore: GatewayRoStore;
  }) {
    this.dir = params.dir;
    this.dbPath = params.dbPath;
    this.tracesDir = params.tracesDir;
    this.socketPath = params.socketPath;
    this.db = params.db;
    this.server = params.server;
    this.bridge = params.bridge;
    this.roStore = params.roStore;
    this.clockMs = Date.now();
  }

  static async start(): Promise<RealKernelContractHarness> {
    const dir = mkdtempSync(join(tmpdir(), 'leaf-core-contract-'));
    writeFileSync(join(dir, 'package.json'), '{}');
    const dbPath = join(dir, 'state.db');
    const tracesDir = join(dir, 'traces');
    const socketPath = join(dir, 'kernel.sock');
    mkdirSync(tracesDir, { recursive: true });

    const env = buildIsolatedEnv(dir, dbPath, tracesDir, socketPath);
    const db = openKernelDb(dbPath, { env });

    const now = Date.now();
    db.inTransaction(() => {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', 'mock/contract-model', ?, -1, 0, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, dir, now);
      for (const workerId of ['worker1', 'worker9', 'w1', 'w2', 'w3', 'w4', 'lead1', 'lead2']) {
        insActor.run(workerId, 'worker', workerId, 'root', null, dir, now);
      }
    });

    const silentStream = { write: () => true };
    const server = new KernelServer(db, {
      dataDir: dir,
      socketPath,
      tracesDir,
      groupCommitMs: 0,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      disableTimers: true,
      env,
      logStream: silentStream,
      errorLogStream: silentStream,
    });
    await server.start();

    const bridge = new InProcessKernelBridge(server, 'inproc:contract', env);
    const roStore = new GatewayRoStore({ dbPath, tracesDir });

    return new RealKernelContractHarness({
      dir,
      dbPath,
      tracesDir,
      socketPath,
      db,
      server,
      bridge,
      roStore,
    });
  }

  private async ensureMonotonicWallClock(): Promise<void> {
    while (Date.now() <= this.lastMutationTs) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    this.lastMutationTs = Date.now();
  }

  now(): number {
    return this.clockMs;
  }

  advanceClock(ms: number): void {
    this.clockMs += ms;
  }

  async createIssue(input: ContractIssueCreateInput): Promise<IssueView> {
    await this.ensureMonotonicWallClock();
    const meta = stripLegacySources(
      input.sources !== undefined ? { sources: input.sources } : undefined,
    );
    const created = await this.bridge.createIssue({
      title: input.title,
      body: input.body ?? '',
      ...(input.status !== undefined ? { status: input.status } : {}),
      priority: input.priority ?? 2,
      ...(input.assignee_id !== undefined ? { assigneeId: input.assignee_id } : {}),
      ...(input.parent_id !== undefined ? { parentId: input.parent_id } : {}),
      ...(input.defer_until !== undefined ? { deferUntil: input.defer_until } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    });

    for (const depId of new Set(input.blockedBy ?? [])) {
      await this.bridge.addIssueDep(created.id, depId);
    }

    return this.getIssue(created.id)!;
  }

  async updateIssue(id: string, input: ContractIssueUpdateInput): Promise<IssueView> {
    await this.ensureMonotonicWallClock();
    const hasMetaInput = input.progress !== undefined || input.sources !== undefined;
    const rawMetaPatch: Record<string, unknown> = {
      ...(input.sources !== undefined ? { sources: input.sources } : {}),
      ...(input.progress !== undefined
        ? {
            progress: {
              ...input.progress,
              at: Date.now(),
            },
          }
        : {}),
    };
    const hasIssueFieldEdits =
      input.title !== undefined ||
      input.body !== undefined ||
      input.status !== undefined ||
      input.priority !== undefined ||
      input.assignee_id !== undefined ||
      input.defer_until !== undefined ||
      hasMetaInput;

    if (hasIssueFieldEdits) {
      await this.bridge.updateIssue({
        id,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.assignee_id !== undefined ? { assigneeId: input.assignee_id } : {}),
        ...(input.defer_until !== undefined ? { deferUntil: input.defer_until } : {}),
        ...(hasMetaInput ? issueMetaPatch(rawMetaPatch) : {}),
      });
    }

    for (const dep of input.addBlockedBy ?? []) {
      await this.bridge.addIssueDep(id, dep);
    }
    for (const dep of input.removeBlockedBy ?? []) {
      await this.bridge.removeIssueDep(id, dep);
    }

    return this.getIssue(id)!;
  }

  async closeIssue(
    id: string,
    opts?: { reason?: 'completed' | 'not_planned'; result?: string },
  ): Promise<IssueView> {
    await this.ensureMonotonicWallClock();
    const reason = opts?.reason ?? 'completed';
    const status: CanonicalIssueStatus = reason === 'not_planned' ? 'cancelled' : 'done';
    const metaSet: Record<string, unknown> = {
      closeReason: reason,
      ...(opts?.result !== undefined ? { result: opts.result } : {}),
    };
    const unset = opts?.result === undefined ? ['result'] : [];

    await this.bridge.updateIssue({
      id,
      status,
      deferUntil: null,
      closeSummary: opts?.result ?? '',
      ...issueMetaPatch(metaSet, unset),
    });

    return this.getIssue(id)!;
  }

  async reopenIssue(id: string, toStatus: 'todo' | 'doing' = 'todo'): Promise<IssueView> {
    await this.ensureMonotonicWallClock();
    await this.bridge.updateIssue({
      id,
      status: toStatus,
      deferUntil: null,
      ...issueMetaPatch({}, ['closeReason', 'reason', 'result', 'stage', 'snooze', 'revisitAt'], true),
    });
    return this.getIssue(id)!;
  }

  getIssue(id: string): IssueView | null {
    const detail = this.roStore.getIssueDetail(id, { repliesMode: 'none' });
    if (!detail) return null;
    return {
      id: detail.id,
      num: detail.num,
      title: detail.title,
      body: detail.body ?? '',
      status: detail.status as CanonicalIssueStatus,
      defer_until: detail.defer_until ?? null,
      priority: detail.priority,
      assignee_id: detail.assignee_id ?? null,
      parent_id: detail.parent_id ?? null,
      blockedBy: [...detail.blockedBy].sort(),
      result: typeof detail.result === 'string' ? detail.result : null,
      created_at: detail.created_at,
      updated_at: detail.updated_at,
      meta: (detail.meta ?? {}) as Record<string, unknown>,
      sources: detail.sources,
    };
  }

  getIssuesTableColumns(): string[] {
    return (this.db.raw.prepare('PRAGMA table_info(issues)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
  }

  getRawIssueMetaJson(id: string): string {
    const row = this.db.raw.prepare('SELECT meta FROM issues WHERE id = ?').get(id) as
      | { meta: string }
      | undefined;
    return row?.meta ?? '{}';
  }

  async drainInbox(actorId: string): Promise<InboxEvent[]> {
    const rows = (await this.server.handleRequest({
      id: 'contract-inbox-list',
      op: 'inbox.list',
      callerActorId: 'root',
      targetActorId: actorId,
      mode: 'pending',
      limit: 500,
    })) as Array<{
      seq: number;
      target_actor_id: string;
      kind: string;
      ref_id: string | null;
      payload: string;
    }>;

    if (rows.length > 0) {
      await this.bridge.drainInbox(
        rows.map((r) => Number(r.seq)),
        actorId,
      );
    }

    return rows.map((r) => ({
      seq: Number(r.seq),
      target_actor_id: r.target_actor_id,
      kind: r.kind,
      ref_id: r.ref_id,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }

  writeToolTrace(id: string, content: string, opts?: { retentionMs?: number; pinned?: boolean }): void {
    const retentionMs = opts?.retentionMs ?? 14 * 86_400_000;
    const pinned = opts?.pinned ?? false;
    const expiresAt = pinned ? null : this.clockMs + retentionMs;
    putTrace(this.db, this.tracesDir, id, content, {
      now: this.clockMs,
      pinned,
      expiresAt,
    });
  }

  readToolTrace(id: string, range?: { fromLine: number; toLine: number }): ToolReadResult {
    const rawTrace = readTrace(this.db, this.tracesDir, id, this.clockMs);
    const view = this.roStore.readRecord(id, {
      now: this.clockMs,
      ...(range ? { lines: `${range.fromLine}-${range.toLine}` } : {}),
    });
    assert.ok(view, `Expected record view for ${id}`);
    if (!rawTrace.hit) {
      assert.equal(rawTrace.content, EXPIRED_TOOL_PLACEHOLDER);
      assert.equal(view.expired, true);
      assert.equal(view.text, EXPIRED_TOOL_PLACEHOLDER);
    }
    const viewWithOptionalWarning = view as unknown as { warning?: string };
    return {
      id,
      text: view.text,
      expired: Boolean(view.expired),
      ...(viewWithOptionalWarning.warning !== undefined
        ? { warning: viewWithOptionalWarning.warning }
        : {}),
    };
  }

  async runTraceGc(): Promise<{ deleted: number; sweptBlobFiles: number }> {
    const stats = await runCasGcAsync(this.db, this.tracesDir, { now: this.clockMs });
    return { deleted: stats.sweptIndexRows, sweptBlobFiles: stats.sweptBlobFiles };
  }

  sync(sinceSeq: number, limit = 500): SyncPage {
    const page = this.roStore.getSync(sinceSeq, limit);
    return {
      seq: page.seq,
      hasMore: page.hasMore,
      actions: page.actions,
    };
  }

  async createPinnedNote(input: PinnedNoteInput): Promise<{ id: string; seq: number }> {
    await this.ensureMonotonicWallClock();
    const res = await this.bridge.createNote({
      ...(input.id !== undefined ? { id: input.id } : {}),
      actorId: 'root',
      content: input.content,
      systemPin: true,
      scope: input.scope ?? 'global',
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
    });
    return { id: res.id, seq: res.seq };
  }

  async close(): Promise<void> {
    this.roStore.close();
    await this.bridge.close();
    await this.server.close();
    this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

describe('Leaf vNext Core Blackbox Contracts (30 real @leaf/kernel tests)', () => {
  const prevFastSqlite = process.env.LEAF_TEST_FAST_SQLITE;
  let core: RealKernelContractHarness;

  before(() => {
    process.env.LEAF_TEST_FAST_SQLITE = '1';
  });

  after(() => {
    if (prevFastSqlite === undefined) {
      delete process.env.LEAF_TEST_FAST_SQLITE;
    } else {
      process.env.LEAF_TEST_FAST_SQLITE = prevFastSqlite;
    }
  });

  beforeEach(async () => {
    core = await RealKernelContractHarness.start();
  });

  afterEach(async () => {
    await core.close();
  });

  // =========================================================================
  // Group 1: 工单四态流转与 defer_until 语义 (5 tests)
  // =========================================================================
  describe('1. Issue lifecycle & four-state (todo | doing | done | cancelled) + defer_until transitions', () => {
    it('C01: newly created issue starts in todo status with default priority 2 and null defer_until', async () => {
      const i = await core.createIssue({
        title: '初始化底座',
        assignee_id: 'worker1',
      });
      assert.equal(i.id, 'I1');
      assert.equal(i.status, 'todo');
      assert.equal(i.priority, 2);
      assert.equal(i.defer_until, null);
      assert.equal(i.meta.stage, undefined);
    });

    it('C02: todo -> done (completed) persists closeReason and canonical close result', async () => {
      const i = await core.createIssue({ title: '完成迁移' });
      const closed = await core.closeIssue(i.id, { reason: 'completed', result: '3500 单零差异' });
      assert.equal(closed.status, 'done');
      assert.equal(closed.meta.closeReason, 'completed');
      assert.equal(closed.result, '3500 单零差异');
      assert.equal(closed.meta.stage, undefined);
    });

    it('C03: todo -> cancelled (not_planned) transitions to cancelled status and preserves closeReason', async () => {
      const i = await core.createIssue({ title: '取消冗余特性' });
      const closed = await core.closeIssue(i.id, { reason: 'not_planned', result: 'Owner 否决' });
      assert.equal(closed.status, 'cancelled');
      assert.equal(closed.meta.closeReason, 'not_planned');
      assert.equal(closed.result, 'Owner 否决');
    });

    it('C04: done -> todo (reopen) restores todo status and clears closeReason & defer_until', async () => {
      const i = await core.createIssue({ title: '回归问题' });
      await core.closeIssue(i.id, { reason: 'completed' });
      const reopened = await core.reopenIssue(i.id);
      assert.equal(reopened.status, 'todo');
      assert.equal(reopened.defer_until, null);
      assert.equal(reopened.meta.closeReason, undefined);
      assert.equal(reopened.meta.stage, undefined);
    });

    it('C05: four-state status & defer_until transitions (deferred todo -> todo -> doing) keep monotonic updated_at', async () => {
      const futureDefer = Date.now() + 3_600_000;
      const i0 = await core.createIssue({
        title: '阶段流转',
        status: 'todo',
        defer_until: futureDefer,
      });
      assert.equal(i0.status, 'todo');
      assert.equal(i0.defer_until, futureDefer);
      assert.equal(i0.meta.stage, undefined);

      const i1 = await core.updateIssue(i0.id, {
        status: 'todo',
        defer_until: null,
        priority: 1,
      });
      const i2 = await core.updateIssue(i0.id, {
        status: 'doing',
        assignee_id: 'worker9',
      });
      const i3 = await core.updateIssue(i0.id, { priority: 2 });

      assert.equal(i1.status, 'todo');
      assert.equal(i1.defer_until, null);
      assert.equal(i1.priority, 1);
      assert.equal(i2.status, 'doing');
      assert.equal(i2.assignee_id, 'worker9');
      assert.equal(i2.defer_until, null);
      assert.equal(i3.status, 'doing');
      assert.equal(i3.priority, 2);
      assert.ok(
        i0.updated_at < i1.updated_at &&
          i1.updated_at < i2.updated_at &&
          i2.updated_at < i3.updated_at,
      );
    });
  });

  // =========================================================================
  // Group 2: blockedBy 全关自动唤醒语义 (5 tests)
  // =========================================================================
  describe('2. blockedBy dependency auto-wake semantics (issue.unblocked)', () => {
    it('C06: closing the sole blocker wakes the blocked issue assignee with issue.unblocked', async () => {
      const b = await core.createIssue({ title: '前置单', assignee_id: 'w1' });
      const a = await core.createIssue({ title: '后续单', assignee_id: 'w2', blockedBy: [b.id] });
      await core.closeIssue(b.id, { reason: 'completed' });

      const events = await core.drainInbox('w2');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'issue.unblocked');
      assert.equal(events[0]?.ref_id, a.id);
      assert.equal(events[0]?.payload.issueId, a.id);
      assert.equal(events[0]?.payload.lastBlockerId, b.id);
      assert.deepEqual(events[0]?.payload.notPlannedBlockers, []);
      assert.deepEqual(events[0]?.payload.cancelledBlockers, []);
    });

    it('C07: closing only 1 of 2 blockers does NOT wake the blocked issue', async () => {
      const b1 = await core.createIssue({ title: '前置1', assignee_id: 'w1' });
      const b2 = await core.createIssue({ title: '前置2', assignee_id: 'w1' });
      await core.createIssue({ title: '后续单', assignee_id: 'w2', blockedBy: [b1.id, b2.id] });

      await core.closeIssue(b1.id);
      assert.equal((await core.drainInbox('w2')).length, 0);
    });

    it('C08: closing the last remaining open blocker wakes assignee exactly once', async () => {
      const b1 = await core.createIssue({ title: '前置1', assignee_id: 'w1' });
      const b2 = await core.createIssue({ title: '前置2', assignee_id: 'w1' });
      const a = await core.createIssue({
        title: '后续单',
        assignee_id: 'w2',
        blockedBy: [b1.id, b2.id],
      });

      await core.closeIssue(b1.id);
      assert.equal((await core.drainInbox('w2')).length, 0);
      await core.closeIssue(b2.id);
      const events = await core.drainInbox('w2');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'issue.unblocked');
      assert.equal(events[0]?.ref_id, a.id);
      assert.equal(events[0]?.payload.lastBlockerId, b2.id);
    });

    it('C09: when an upstream blocker closes as not_planned, wake payload names it in notPlannedBlockers & cancelledBlockers', async () => {
      const b1 = await core.createIssue({ title: '前置1' });
      const b2 = await core.createIssue({ title: '前置2' });
      const a = await core.createIssue({
        title: '下游单',
        assignee_id: 'w3',
        blockedBy: [b1.id, b2.id],
      });

      await core.closeIssue(b1.id, { reason: 'not_planned' });
      await core.closeIssue(b2.id, { reason: 'completed' });
      const events = await core.drainInbox('w3');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'issue.unblocked');
      assert.equal(events[0]?.ref_id, a.id);
      assert.deepEqual(events[0]?.payload.notPlannedBlockers, [b1.id]);
      assert.deepEqual(events[0]?.payload.cancelledBlockers, [b1.id]);
    });

    it('C10: removing the last open blocker via issue.dep.remove also triggers issue.unblocked wake', async () => {
      const b = await core.createIssue({ title: '前置单' });
      const a = await core.createIssue({ title: '下游单', assignee_id: 'w4', blockedBy: [b.id] });
      await core.updateIssue(a.id, { removeBlockedBy: [b.id] });

      const events = await core.drainInbox('w4');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'issue.unblocked');
      assert.equal(events[0]?.ref_id, a.id);
      assert.equal(events[0]?.payload.lastBlockerId, b.id);
    });
  });

  // =========================================================================
  // Group 3: 子单全关通知语义 (5 tests)
  // =========================================================================
  describe('3. Last open child closed notification semantics (issue.children_closed)', () => {
    it('C11: closing a non-last child does NOT notify parent', async () => {
      const p = await core.createIssue({ title: '父单', assignee_id: 'lead1' });
      const c1 = await core.createIssue({ title: '子单1', parent_id: p.id });
      await core.createIssue({ title: '子单2', parent_id: p.id });

      await core.closeIssue(c1.id, { reason: 'completed', result: '子1完成' });
      assert.equal((await core.drainInbox('lead1')).length, 0);
    });

    it('C12: closing the last open child notifies parent assignee with issue.children_closed & every child status/closeReason/result', async () => {
      const p = await core.createIssue({ title: '父单', assignee_id: 'lead1' });
      const c1 = await core.createIssue({ title: '子单1', parent_id: p.id });
      const c2 = await core.createIssue({ title: '子单2', parent_id: p.id });

      await core.closeIssue(c1.id, { reason: 'completed', result: 'ok-1' });
      await core.closeIssue(c2.id, { reason: 'not_planned', result: 'skip-2' });

      const events = await core.drainInbox('lead1');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'issue.children_closed');
      assert.equal(events[0]?.ref_id, p.id);
      assert.equal(events[0]?.payload.parentId, p.id);
      assert.equal(events[0]?.payload.lastClosedChildId, c2.id);
      assert.deepEqual(events[0]?.payload.children, [
        { id: c1.id, title: '子单1', status: 'done', closeReason: 'completed', result: 'ok-1' },
        { id: c2.id, title: '子单2', status: 'cancelled', closeReason: 'not_planned', result: 'skip-2' },
      ]);
    });

    it('C13: parent issue itself stays active (todo) when all children close (assignee judges acceptance)', async () => {
      const p = await core.createIssue({ title: '父单', assignee_id: 'lead1' });
      const c1 = await core.createIssue({ title: '子单1', parent_id: p.id });
      await core.closeIssue(c1.id);

      assert.equal(core.getIssue(p.id)?.status, 'todo');
      const events = await core.drainInbox('lead1');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind, 'issue.children_closed');
    });

    it('C14: when parent has no executor, last-child-closed notification routes to root', async () => {
      const p = await core.createIssue({
        title: 'Owner父单',
        assignee_id: null,
      });
      const c1 = await core.createIssue({ title: '子单1', parent_id: p.id });
      await core.closeIssue(c1.id);

      assert.equal((await core.drainInbox('user')).length, 0);
      const rootEvents = await core.drainInbox('root');
      assert.equal(rootEvents.length, 1);
      assert.equal(rootEvents[0]?.kind, 'issue.children_closed');
      assert.equal(rootEvents[0]?.ref_id, p.id);
    });

    it('C15: adding a new open child after earlier children closed re-arms issue.children_closed notification', async () => {
      const p = await core.createIssue({ title: '父单', assignee_id: 'lead2' });
      const c1 = await core.createIssue({ title: '子单1', parent_id: p.id });
      await core.closeIssue(c1.id);
      assert.equal((await core.drainInbox('lead2')).length, 1);

      const c2 = await core.createIssue({ title: '补充子单2', parent_id: p.id });
      await core.closeIssue(c2.id);
      const secondWake = await core.drainInbox('lead2');
      assert.equal(secondWake.length, 1);
      assert.equal(secondWake[0]?.kind, 'issue.children_closed');
      assert.equal(secondWake[0]?.payload.lastClosedChildId, c2.id);
    });
  });

  // =========================================================================
  // Group 4: sources 剥离后无残留 (5 tests)
  // =========================================================================
  describe('4. Issue sources field stripped with zero residue', () => {
    it('C16: issues table schema strictly excludes legacy sources column', () => {
      const cols = core.getIssuesTableColumns();
      assert.equal(cols.includes('sources'), false);
    });

    it('C17: creating an issue with legacy sources drops it silently without error or persistence', async () => {
      const i = await core.createIssue({
        title: '带历史 sources 的单',
        sources: ['input100', 'tool200', 'note300'],
      });
      const rawMeta = core.getRawIssueMetaJson(i.id);
      assert.equal(rawMeta.includes('"sources"'), false);
    });

    it('C18: updating an issue with legacy sources drops it silently', async () => {
      const i = await core.createIssue({ title: '普通单' });
      await core.updateIssue(i.id, { title: '改标题', sources: ['tool999'] });
      assert.equal(core.getRawIssueMetaJson(i.id).includes('"sources"'), false);
    });

    it('C19: progress update strips nested progress.sources completely', async () => {
      const i = await core.createIssue({ title: '进度单' });
      await core.updateIssue(i.id, {
        progress: { phase: 'doing', text: '推进中', sources: ['tool123', 'note456'] },
      });
      const rawMeta = core.getRawIssueMetaJson(i.id);
      assert.equal(rawMeta.includes('"sources"'), false);
      const parsed = JSON.parse(rawMeta) as { progress?: { text?: string; sources?: unknown } };
      assert.equal(parsed.progress?.text, '推进中');
      assert.equal(parsed.progress?.sources, undefined);
    });

    it('C20: GatewayRoStore read view returns compatible empty sources array without persisting anything', async () => {
      const i = await core.createIssue({ title: '兼容视图', sources: ['input1'] });
      const fetched = core.getIssue(i.id)!;
      assert.deepEqual(fetched.sources, []);
      assert.equal(core.getRawIssueMetaJson(i.id).includes('input1'), false);
    });
  });

  // =========================================================================
  // Group 5: toolN 保留期冷读与过期静默占位 (5 tests)
  // =========================================================================
  describe('5. toolN cold read within retention & EXPIRED_TOOL_PLACEHOLDER on expiry', () => {
    it('C21: within retention window, toolN cold-reads exact original bytes from zstd CAS', () => {
      const payload = 'line1: 构建开始\nline2: 编译成功\nline3: 耗时 120ms\n';
      core.writeToolTrace('tool5001', payload, { retentionMs: 14 * 86_400_000 });
      core.advanceClock(7 * 86_400_000); // Day 7 < 14d
      const res = core.readToolTrace('tool5001');
      assert.equal(res.expired, false);
      assert.equal(res.text, payload);
      assert.equal(res.warning, undefined);
    });

    it('C22: line-range cold read ([[toolN#L2-L3]]) returns exact sliced lines', () => {
      core.writeToolTrace('tool5002', 'L1\nL2-target\nL3-target\nL4', {
        retentionMs: 14 * 86_400_000,
      });
      const res = core.readToolTrace('tool5002', { fromLine: 2, toLine: 3 });
      assert.equal(res.expired, false);
      assert.equal(res.text, 'L2-target\nL3-target');
    });

    it('C23: after retention expires and CAS GC runs, read returns EXPIRED_TOOL_PLACEHOLDER without throwing', async () => {
      core.writeToolTrace('tool5003', 'very long tool output', { retentionMs: 14 * 86_400_000 });
      core.advanceClock(15 * 86_400_000); // Day 15 > 14d
      const gc = await core.runTraceGc();
      assert.equal(gc.deleted, 1);
      assert.equal(gc.sweptBlobFiles, 1);

      const res = core.readToolTrace('tool5003');
      assert.equal(res.expired, true);
      assert.equal(res.text, EXPIRED_TOOL_PLACEHOLDER);
    });

    it('C24: expired toolN placeholder carries zero warning and zero prompt-rule noise', () => {
      core.writeToolTrace('tool5004', 'ephemeral output', { retentionMs: 1000 });
      core.advanceClock(2000);
      const res = core.readToolTrace('tool5004');
      assert.equal(res.expired, true);
      assert.equal(res.text, EXPIRED_TOOL_PLACEHOLDER);
      assert.equal(res.warning, undefined);
      assert.equal(/warning|error|prompt|rule|forbidden/i.test(res.text), false);
    });

    it('C25: pinned toolN survives retention expiry GC and remains cold-readable', async () => {
      core.writeToolTrace('tool5005', 'important pinned evidence', {
        retentionMs: 1000,
        pinned: true,
      });
      core.advanceClock(365 * 86_400_000);
      const gc = await core.runTraceGc();
      assert.equal(gc.deleted, 0);
      assert.equal(gc.sweptBlobFiles, 0);

      const res = core.readToolTrace('tool5005');
      assert.equal(res.expired, false);
      assert.equal(res.text, 'important pinned evidence');
    });
  });

  // =========================================================================
  // Group 6: sync_actions 增量顺序一致性与真实置顶笔记契约 (5 tests)
  // =========================================================================
  describe('6. sync_actions incremental ordering consistency & pinned notes contract', () => {
    it('C26: every mutation appends a strictly monotonically increasing seq', async () => {
      const i1 = await core.createIssue({ title: 'A' });
      await core.updateIssue(i1.id, { title: 'A2' });
      await core.closeIssue(i1.id);
      const page = core.sync(0);
      assert.equal(page.actions.length, 3);
      assert.ok(page.actions[0]!.seq < page.actions[1]!.seq);
      assert.ok(page.actions[1]!.seq < page.actions[2]!.seq);
      assert.equal(page.seq, page.actions[2]!.seq);
    });

    it('C27: sync(since=0) returns full ordered history with hasMore=false when under limit', async () => {
      for (let k = 0; k < 5; k++) await core.createIssue({ title: `Item ${k}` });
      const page = core.sync(0, 50);
      assert.equal(page.actions.length, 5);
      assert.equal(page.hasMore, false);
    });

    it('C28: paginated sync(since, limit) with hasMore reproduces exact full sequence with zero gaps/dups', async () => {
      for (let k = 0; k < 11; k++) await core.createIssue({ title: `Paginated ${k}` });
      const collected: number[] = [];
      let cursor = 0;
      let pages = 0;
      while (true) {
        const p = core.sync(cursor, 4);
        pages++;
        for (const a of p.actions) collected.push(a.seq);
        cursor = p.seq;
        if (!p.hasMore) break;
      }
      assert.equal(pages, 3);
      assert.equal(collected.length, 11);
      assert.equal(new Set(collected).size, 11);
      for (let idx = 1; idx < collected.length; idx++) {
        assert.equal(collected[idx], collected[idx - 1]! + 1);
      }
    });

    it('C29: client reconnecting with last seen seq receives strictly newer mutations only', async () => {
      const i1 = await core.createIssue({ title: 'Before disconnect' });
      const snap = core.sync(0);
      const savedSeq = snap.seq;

      await core.updateIssue(i1.id, { title: 'During disconnect 1' });
      await core.closeIssue(i1.id);

      const delta = core.sync(savedSeq);
      assert.equal(delta.actions.length, 2);
      assert.ok(delta.actions.every((a) => a.seq > savedSeq));
    });

    it('C30: interleaved issue & pinned note (note.create --pin) writes preserve causal ordering without touching retired memories', async () => {
      const i1 = await core.createIssue({ title: 'Issue First' });
      await core.createPinnedNote({
        id: 'note9001',
        topic: 'Pinned Note Second',
        content: '内容',
        scope: 'global',
      });
      await core.closeIssue(i1.id);

      const page = core.sync(0);
      assert.deepEqual(
        page.actions.map((a) => `${a.entity_type}:${a.entity_id}`),
        ['issue:I1', 'message:note9001', 'issue:I1'],
      );
      const notePayload = page.actions[1]?.payload as Record<string, unknown>;
      assert.equal(notePayload.kind, 'note');
      assert.equal(notePayload.systemPin, true);
      assert.equal(notePayload.scope, 'global');
      assert.equal(notePayload.topic, 'Pinned Note Second');

      const pinnedNotes = listAllPinnedNotes(core.db.raw);
      assert.equal(pinnedNotes.length, 1);
      assert.equal(pinnedNotes[0]?.id, 'note9001');
      assert.equal(pinnedNotes[0]?.content, '内容');

      assert.equal(page.actions.some((a) => a.entity_type === 'memory'), false);
      const memoriesTable = core.db.raw
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'`)
        .get();
      assert.equal(memoriesTable, undefined);
    });
  });
});

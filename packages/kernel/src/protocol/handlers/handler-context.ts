import path from 'node:path';
import {
  compactInboxMeta,
  extractInboxPayloadText,
  isGitWorkspace,
  managedReportWorkspace,
  redactSecrets,
  redactSecretValue,
  type PolicyStore,
} from '../../../../platform/src/index.ts';
import {
  parseJsonObject,
  resolveHostDeliverablesDir,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
} from '../../../../store/src/index.ts';
import { canonicalHostRoot, type KernelDb, tryLockHostWriteback } from '../../store/db.ts';
import type { GroupCommitTx, SpendLedgerMap } from '../../store/group-commit.ts';
import { indexMessageMetaInTx } from '../../store/search-index-writer.ts';
import type { NodeCredentialStore } from '../../scheduler/node-credentials.ts';
import type { NodeRegistry } from '../../scheduler/node-registry.ts';
import type { TimerScheduler } from '../../scheduler/timers.ts';
import type { TurnScheduler } from '../../scheduler/turn-scheduler.ts';
import type { KernelStatements } from '../statements.ts';
import type { KernelNotify, LiveEvent } from '../types.ts';

export interface KernelHandlerContext {
  readonly turnPhases?: import('../turn-phases.ts').TurnPhaseMetrics;
  readonly db: KernelDb;
  readonly stmts: KernelStatements;
  readonly ledger: SpendLedgerMap;
  readonly scheduler: TurnScheduler;
  readonly nodeRegistry: NodeRegistry;
  readonly nodeCredentials: NodeCredentialStore;
  readonly timers: TimerScheduler;
  readonly policyStore: PolicyStore;
  readonly dataDir?: string | null;
  readonly tracesDir: string | null;
  readonly vaultDir: string | null;
  readonly uploadsDir?: string;
  readonly attachmentsDir?: string;
  readonly traceRetentionMs: number;
  readonly rootTokenSecret: string | null;
  readonly runtimeEnv: NodeJS.ProcessEnv;
  /** Long-lived read projection and prepared search statements for context RPCs. */
  readonly readOnlyStore?: ReadOnlyStoreContext;
  readonly searchQueries?: SearchReadOnlyQueries;
  readonly logStream: { write: (chunk: string) => unknown };
  readonly sendNotifyToConn: (connId: string, notify: KernelNotify) => boolean;
  readonly broadcastLive?: (event: LiveEvent) => number;
}

export function makeCodedError(
  code: string,
  message: string,
  data?: unknown,
): Error & { code: string; data?: unknown } {
  const err = new Error(message) as Error & { code: string; data?: unknown };
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

export function makeBadRequest(message: string): Error & { code: string } {
  return makeCodedError('BAD_REQUEST', message);
}

export function makeInvalidParams(message: string): Error & { code: string } {
  return makeCodedError('INVALID_PARAMS', message);
}

export function makeInvalidArgument(
  message: string,
  data?: unknown,
): Error & { code: string; data?: unknown } {
  return makeCodedError('INVALID_ARGUMENT', message, data);
}

export function makeFailedPrecondition(message: string): Error & { code: string } {
  return makeCodedError('FAILED_PRECONDITION', message);
}

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function safeParseMeta(raw: string): Record<string, unknown> {
  return parseJsonObject(raw);
}

export function readQuarantinedActorIds(ctx: KernelHandlerContext, now: number): string[] {
  if (typeof ctx.scheduler?.getMetrics !== 'function') return [];
  const raw = ctx.scheduler.getMetrics(now)?.quarantinedActorIds;
  return Array.isArray(raw) && raw.length > 0 ? [...raw].sort() : [];
}

export function assertMessageOwnership(
  stmts: KernelStatements,
  messageId: string,
  actorId: string,
): void {
  const existing = stmts.stmtSelectMessageOwner.get(messageId) as
    | { actor_id: string }
    | undefined;
  if (existing && existing.actor_id !== actorId) {
    throw makeCodedError(
      'ID_CONFLICT',
      `Message id "${messageId}" is already owned by actor "${existing.actor_id}" and cannot be overwritten by "${actorId}"`,
      { id: messageId, ownerActorId: existing.actor_id, actorId },
    );
  }
}

function checkTraceRefForeignOwner(
  stmts: KernelStatements,
  refId: string,
  traceId: string,
  actorId: string,
): void {
  const foreignOwner =
    (stmts.stmtSelectTraceOwnerFromMessages.get(refId, actorId, refId, actorId) as
      | { actor_id: string }
      | undefined) ??
    (stmts.stmtSelectTraceOwnerFromViews.get(refId, actorId, refId, actorId) as
      | { actor_id: string }
      | undefined);
  if (foreignOwner && foreignOwner.actor_id !== actorId) {
    throw makeCodedError(
      'ID_CONFLICT',
      `Trace id "${traceId}" is already owned by actor "${foreignOwner.actor_id}" and cannot be overwritten by "${actorId}"`,
      { id: traceId, ownerActorId: foreignOwner.actor_id, actorId },
    );
  }
}

export function assertTraceOwnership(
  stmts: KernelStatements,
  traceId: string,
  actorId: string,
  opts?: { rejectUnownedExisting?: boolean },
): void {
  checkTraceRefForeignOwner(stmts, traceId, traceId, actorId);

  const stepsBaseId = traceId.startsWith('steps:') ? traceId.slice('steps:'.length) : '';
  if (stepsBaseId) {
    checkTraceRefForeignOwner(stmts, stepsBaseId, traceId, actorId);
  }

  if (opts?.rejectUnownedExisting) {
    const exists = stmts.stmtSelectTraceExists.get(traceId) as { id: string } | undefined;
    if (exists) {
      const selfOwned =
        Boolean(stmts.stmtSelectTraceOwnedByActor.get(actorId, traceId, traceId, actorId, traceId, traceId)) ||
        (Boolean(stepsBaseId) &&
          Boolean(
            stmts.stmtSelectTraceOwnedByActor.get(actorId, stepsBaseId, stepsBaseId, actorId, stepsBaseId, stepsBaseId),
          ));
      if (!selfOwned) {
        throw makeCodedError(
          'ID_CONFLICT',
          `Trace id "${traceId}" already exists and is not owned by actor "${actorId}"`,
          { id: traceId, actorId },
        );
      }
    }
  }
}

export function resolveInboxTargetActorId(
  stmts: KernelStatements,
  rawTargetActorId: string,
  senderActorId?: string,
): string {
  const target = rawTargetActorId.trim();
  if (!target) {
    throw makeCodedError('INVALID_TARGET', 'inbox targetActorId must not be empty');
  }
  if (target === 'user') {
    return 'user';
  }
  if (target.toLowerCase() === 'parent') {
    const sender = senderActorId?.trim();
    if (!sender) {
      throw makeCodedError(
        'INVALID_TARGET',
        'Cannot resolve inbox target "parent": senderId is missing',
        { targetActorId: target },
      );
    }
    let senderRow = stmts.stmtSelectActorParent.get(sender) as
      | { parent_id: string | null }
      | undefined;
    if (!senderRow && sender === 'root') {
      const rootActor = stmts.stmtSelectRootActor.get() as { id: string } | undefined;
      if (rootActor) {
        senderRow = stmts.stmtSelectActorParent.get(rootActor.id) as
          | { parent_id: string | null }
          | undefined;
      }
    }
    if (!senderRow) {
      throw makeCodedError(
        'ACTOR_NOT_FOUND',
        `Cannot resolve inbox target "parent": sender actor "${sender}" not found`,
        { targetActorId: target, senderId: sender },
      );
    }
    const parentId = senderRow.parent_id?.trim();
    if (!parentId) {
      throw makeCodedError(
        'NO_PARENT',
        `Cannot resolve inbox target "parent": sender actor "${sender}" has no parent_id`,
        { targetActorId: target, senderId: sender },
      );
    }
    const parentById = stmts.stmtSelectActorIdById.get(parentId) as { id: string } | undefined;
    if (parentById) {
      return parentById.id;
    }
    if (parentId === 'root') {
      const rootActor = stmts.stmtSelectRootActor.get() as { id: string } | undefined;
      return rootActor ? rootActor.id : 'root';
    }
    return parentId;
  }
  const byId = stmts.stmtSelectActorIdById.get(target) as { id: string } | undefined;
  if (byId) {
    return byId.id;
  }
  if (target === 'root') {
    const rootActor = stmts.stmtSelectRootActor.get() as { id: string } | undefined;
    return rootActor ? rootActor.id : 'root';
  }
  throw makeCodedError(
    'ACTOR_NOT_FOUND',
    `inbox target actor not found: ${target}`,
    { targetActorId: target },
  );
}

export const DEFAULT_TRACE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const TERMINAL_ACTOR_STATUSES = new Set(['exited', 'killed', 'closed']);

export function unpinTraceIfUnreferenced(
  stmts: KernelStatements,
  traceId: string,
  retentionMs: number = DEFAULT_TRACE_RETENTION_MS,
): void {
  stmts.stmtUnpinTraceIfUnreferenced.run(retentionMs, traceId, traceId, traceId);
}

export function deactivateActorViewEntriesAndUnpin(
  ctx: KernelHandlerContext,
  actorId: string,
  now: number,
): number {
  const traceRows = ctx.stmts.stmtSelectActiveTraceIdsByActor.all(actorId) as Array<{
    trace_id: string;
  }>;
  const res = ctx.stmts.stmtDeactivateAllViewEntriesByActor.run(now, actorId);
  for (const row of traceRows) {
    unpinTraceIfUnreferenced(ctx.stmts, row.trace_id, ctx.traceRetentionMs);
  }
  return Number(res.changes);
}

export interface PendingInboxKeepEntry {
  id: string;
  existingMessage: boolean;
  traceId: string | null;
  text: string;
  tokenCount: number;
  createdAt: number;
  meta: Record<string, unknown>;
}

const DURABLE_ATTACHMENT_URL_RE = /^(?:https?:\/\/|\/api\/(?:images|files)\/)/i;

export function hasDurableAttachmentRef(obj: Record<string, unknown>): boolean {
  if (typeof obj.localPath === 'string' && obj.localPath.trim().length > 0) return true;
  if (typeof obj.url === 'string') {
    const trimmedUrl = obj.url.trim();
    if (
      trimmedUrl.length > 0 &&
      !trimmedUrl.toLowerCase().startsWith('data:') &&
      DURABLE_ATTACHMENT_URL_RE.test(trimmedUrl)
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizePersistedAttachments(raw: unknown[]): unknown[] {
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const obj = item as Record<string, unknown>;
    if (!('base64' in obj) && !('dataUrl' in obj)) return obj;
    if (!hasDurableAttachmentRef(obj)) return obj;
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'base64' || k === 'dataUrl') continue;
      cleaned[k] = v;
    }
    return cleaned;
  });
}

function extractInboxPayloadDetails(rawPayload: string, refId: string | null) {
  const payload = parseJsonObject(rawPayload);
  const meta = compactInboxMeta(payload, refId);
  for (const key of ['attachments', 'images', 'files']) {
    const list = payload[key];
    if (Array.isArray(list) && list.length) meta[key] = sanitizePersistedAttachments(list);
  }
  return {
    text: Object.keys(payload).length ? extractInboxPayloadText(payload) : rawPayload,
    meta: { ...meta, inboxPayloadMeta: structuredClone(meta) },
  };
}

/**
 * Reconcile requested `keepIds` that were not yet present in active `view_entries` up to `watermarkPos`:
 * - Preserves already-active post-watermark entries (not missing).
 * - Materializes pending or drained `inbox:<actorId>:<seq>` items from the `inbox` table
 *   when not yet present in `view_entries` (idempotent; never resurrects deactivated rows).
 * - Reports any remaining unresolved IDs in `missingKeepIds` so dropped keep IDs never fail silently.
 */
export function resolvePendingKeepInboxEntries(
  ctx: KernelHandlerContext,
  actorId: string,
  requestedKeepIds: readonly string[],
  alreadyKeptIds: ReadonlySet<string>,
  watermarkPos: number,
): { toMaterialize: PendingInboxKeepEntry[]; missingKeepIds: string[] } {
  const unresolved = requestedKeepIds.filter((id) => !alreadyKeptIds.has(id));
  if (unresolved.length === 0) {
    return { toMaterialize: [], missingKeepIds: [] };
  }
  const activeAfterRows = ctx.stmts.stmtSelectActiveViewEntryIdsAfter.all(
    actorId,
    watermarkPos,
  ) as Array<{ entry_id: string }>;
  const activeAfterIds = new Set(activeAfterRows.map((r) => r.entry_id));
  const inboxPrefix = `inbox:${actorId}:`;
  const toMaterialize: PendingInboxKeepEntry[] = [];
  const missingKeepIds: string[] = [];

  for (const id of unresolved) {
    if (activeAfterIds.has(id)) continue;
    if (id.startsWith(inboxPrefix)) {
      const seqStr = id.slice(inboxPrefix.length);
      if (/^\d+$/.test(seqStr)) {
        const alreadyInView = ctx.stmts.stmtSelectViewEntryExists.get(actorId, id) as
          | { found: number }
          | undefined;
        if (!alreadyInView) {
          const inboxRow = ctx.stmts.stmtSelectKeepInboxBySeq.get(
            actorId,
            Number(seqStr),
          ) as
            | {
                seq: number;
                deliver_at: number;
                message_id: string | null;
                token_count: number | null;
                trace_id: string | null;
                sender_id: string;
                kind: string;
                ref_id: string | null;
                payload: string;
                created_at: number;
              }
            | undefined;
          if (inboxRow) {
            const { text, meta } = extractInboxPayloadDetails(inboxRow.payload, inboxRow.ref_id);
            const tokenCount = Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4));
            const inboxCreatedAt = Number(inboxRow.created_at);
            toMaterialize.push({
              id,
              text,
              tokenCount: inboxRow.token_count ?? tokenCount,
              existingMessage: inboxRow.message_id !== null,
              traceId: inboxRow.trace_id,
              createdAt: inboxCreatedAt,
              meta: {
                inboxSeq: Number(inboxRow.seq),
                senderId: inboxRow.sender_id,
                inboxKind: inboxRow.kind,
                ...(Number.isSafeInteger(inboxCreatedAt) && inboxCreatedAt > 0 ? { inboxCreatedAt } : {}),
                ...(inboxRow.ref_id ? { refId: inboxRow.ref_id } : {}),
                inboxDeliverAt: inboxRow.deliver_at,
                ...meta,
              },
            });
            continue;
          }
        }
      }
    }
    missingKeepIds.push(id);
  }

  return { toMaterialize, missingKeepIds };
}

export function normalizeCompactKeepIds(ctx: KernelHandlerContext, actorId: string, rawKeepIds: unknown): {
  keepIdSet: Set<string>;
  requestedKeepIds: string[];
} {
  const keepIdSet = new Set<string>();
  const requestedKeepIds: string[] = [];
  if (rawKeepIds === undefined) return { keepIdSet, requestedKeepIds };
  if (
    !Array.isArray(rawKeepIds) ||
    rawKeepIds.some((id) => typeof id !== 'string' || id.trim().length === 0)
  ) {
    const err = new Error(
      'compact.commit keepIds must be an array of non-empty strings',
    ) as Error & { code?: string };
    err.code = 'INVALID_COMPACT_KEEP_IDS';
    throw err;
  }
  for (const id of rawKeepIds) {
    let trimmed = id.trim();
    const short = /^inbox:(\d+)$/i.exec(trimmed);
    if (short) {
      const seq = Number(short[1]);
      if (Number.isSafeInteger(seq) && seq > 0 && ctx.stmts.stmtSelectKeepInboxBySeq.get(actorId, seq)) {
        trimmed = `inbox:${actorId}:${seq}`;
      }
    }
    if (!keepIdSet.has(trimmed)) {
      keepIdSet.add(trimmed);
      requestedKeepIds.push(trimmed);
    }
  }
  return { keepIdSet, requestedKeepIds };
}

export function materializePendingKeepInboxEntries(
  ctx: KernelHandlerContext,
  actorId: string,
  entries: readonly PendingInboxKeepEntry[],
  startPos: number,
  now: number,
): number {
  let pos = startPos;
  for (const item of entries) {
    assertMessageOwnership(ctx.stmts, item.id, actorId);
    // A turn may have committed the message but skipped its view entry.
    // Keep its original turn, trace, rendered text and receipt metadata intact.
    if (!item.existingMessage) {
      const redactedText = redactSecrets(item.text);
      const metaStr = JSON.stringify(redactSecretValue(item.meta));
      ctx.stmts.stmtInsertMessage.run(
        item.id, actorId, null, 'user', 'user', redactedText, null,
        item.tokenCount, 0, item.createdAt || now, metaStr,
      );
      indexMessageMetaInTx(ctx.db.raw, {
        id: item.id,
        role: 'user',
        kind: 'user',
        actorId,
        summary: redactedText,
        meta: metaStr,
      });
    }
    pos += 1;
    ctx.stmts.stmtInsertViewEntry.run(
      actorId, item.id, 'user', pos, 1, item.tokenCount, item.traceId, now, now,
    );
  }
  return pos;
}

const grantBatches = new WeakMap<GroupCommitTx, Set<string>>();

function hostScopeDbFingerprint(
  ctx: KernelHandlerContext,
  actorId: string,
  worktreePath?: string,
): string {
  const actor = ctx.stmts.stmtSelectActorById.get(actorId) as
    | {
        id?: string;
        kind?: string;
        name?: string | null;
        parent_id?: string | null;
        project_id?: string | null;
        issue_id?: string | null;
        work_dir?: string | null;
      }
    | undefined;
  if (!actor) return JSON.stringify([actorId, null, worktreePath ?? null]);
  const chain: Array<[string, string | null, string | null, string | null]> = [];
  if (actor.kind === 'worker' && actor.issue_id) {
    const visited = new Set<string>([actorId]);
    let cursor = typeof actor.parent_id === 'string' && actor.parent_id.trim() ? actor.parent_id.trim() : null;
    for (let hops = 0; cursor && hops < 16; hops += 1) {
      if (visited.has(cursor)) break;
      visited.add(cursor);
      const anc = ctx.stmts.stmtSelectActorById.get(cursor) as
        | { id?: string; kind?: string; parent_id?: string | null; work_dir?: string | null }
        | undefined;
      if (!anc) break;
      chain.push([anc.id ?? cursor, anc.kind ?? null, anc.parent_id ?? null, anc.work_dir ?? null]);
      cursor = typeof anc.parent_id === 'string' && anc.parent_id.trim() ? anc.parent_id.trim() : null;
    }
    const projId = typeof actor.project_id === 'string' && actor.project_id.trim() ? actor.project_id.trim() : null;
    if (projId && !visited.has(projId)) {
      const proj = ctx.stmts.stmtSelectActorById.get(projId) as
        | { id?: string; kind?: string; parent_id?: string | null; work_dir?: string | null }
        | undefined;
      if (proj) {
        chain.push([proj.id ?? projId, proj.kind ?? null, proj.parent_id ?? null, proj.work_dir ?? null]);
      }
    }
    const rootRow = ctx.db.raw
      .prepare(
        `SELECT id, work_dir FROM actors
         WHERE kind = 'root' AND work_dir IS NOT NULL AND TRIM(work_dir) != ''
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get() as { id?: string; work_dir?: string | null } | undefined;
    if (rootRow) {
      chain.push([rootRow.id ?? '', 'latest_root', null, rootRow.work_dir ?? null]);
    }
  }
  return JSON.stringify([
    actorId,
    actor.kind ?? null,
    actor.name ?? null,
    actor.parent_id ?? null,
    actor.project_id ?? null,
    actor.issue_id ?? null,
    actor.work_dir ?? null,
    worktreePath ?? null,
    chain,
  ]);
}

function hostScope(ctx: KernelHandlerContext, actorId: string, worktreePath?: string) {
  const actor = ctx.stmts.stmtSelectActorById.get(actorId);
  const dir = (worktreePath ?? (typeof actor?.work_dir === 'string' ? actor.work_dir : '')).trim();
  const reports = actor?.issue_id && resolveHostDeliverablesDir(ctx.db.raw, actorId, ctx.runtimeEnv, 'grant');
  const managed = actor?.kind === 'root' && isGitWorkspace(dir)
    ? managedReportWorkspace(ctx.db.dbPath, ctx.runtimeEnv) : null;
  return {
    workDir: dir ? canonicalHostRoot(dir) : null,
    issueId: typeof actor?.issue_id === 'string' ? actor.issue_id.trim().toUpperCase() : null,
    deliverablesDir: managed ? canonicalHostRoot(path.join(managed, 'deliverables'))
      : reports ? canonicalHostRoot(reports.hostDir) : null,
  };
}

type HostScope = ReturnType<typeof hostScope>;

export interface PrecomputedHostScope {
  readonly fingerprint: string;
  readonly scope: HostScope;
}

/**
 * Pre-computes canonical host scope (`realpathSync`/`statSync`/`isGitWorkspace`) strictly
 * OUTSIDE SQLite `BEGIN IMMEDIATE` so `guardHostLeaseGrant` inside a write transaction performs
 * zero filesystem syscalls when actor/coordinator bindings did not change while queued.
 */
export function precomputeHostScope(
  ctx: KernelHandlerContext,
  actorId: string,
  worktreePath?: string,
): PrecomputedHostScope | undefined {
  if (!ctx.db.raw.location()) return undefined;
  try {
    const fingerprint = hostScopeDbFingerprint(ctx, actorId, worktreePath);
    const scope = hostScope(ctx, actorId, worktreePath);
    return { fingerprint, scope };
  } catch {
    return undefined;
  }
}

/** Hold the exact granted paths until the transaction becomes visible. */
export function guardHostLeaseGrant(
  ctx: KernelHandlerContext, actorId: string, tx: GroupCommitTx, worktreePath?: string,
  scope?: HostScope,
  precomputed?: PrecomputedHostScope,
): HostScope | null {
  let resolvedScope = scope;
  if (!resolvedScope) {
    if (precomputed && hostScopeDbFingerprint(ctx, actorId, worktreePath) === precomputed.fingerprint) {
      resolvedScope = precomputed.scope;
    } else {
      resolvedScope = hostScope(ctx, actorId, worktreePath);
    }
  }
  if (!ctx.db.raw.location()) return resolvedScope;
  let batch = grantBatches.get(tx);
  if (!batch) grantBatches.set(tx, batch = new Set());
  const unlock = tryLockHostWriteback(ctx.db.raw, actorId, resolvedScope.workDir, resolvedScope.issueId,
    'grant', resolvedScope.deliverablesDir ?? undefined, batch, true);
  if (!unlock) return null;
  tx.onCommit(unlock);
  tx.onRollback?.(unlock);
  return resolvedScope;
}

/** Runner reloads the actor after acquire. Fence every binding visible during
 * this attempt, including report paths changed via a coordinator rebind.
 * Called after the actor UPDATE inside the same transaction; busy aborts it. */
export function guardRunningHostBindings(ctx: KernelHandlerContext, tx: GroupCommitTx): void {
  const db = ctx.db.raw;
  const running = db.prepare(`SELECT actor_id, host_scope_json FROM turn_attempts WHERE status = 'running'`).all();
  for (const row of running) {
    const id = String(row.actor_id);
    const scope = hostScope(ctx, id);
    const original = typeof row.host_scope_json === 'string'
      ? JSON.parse(row.host_scope_json) as HostScope & { additional?: HostScope[] } : null;
    if (original && [original, ...(original.additional ?? [])].some(old =>
      old.workDir === scope.workDir && old.issueId === scope.issueId &&
      (old.deliverablesDir ?? null) === scope.deliverablesDir)) continue;
    if (!guardHostLeaseGrant(ctx, id, tx, undefined, scope)) {
      throw Object.assign(new Error('writeback_busy: ' + id), { code: 'WRITEBACK_BUSY' });
    }
    if (!original) continue; // unknown pre-upgrade grants still block publication
    (original.additional ??= []).push(scope);
    db.prepare(`UPDATE turn_attempts SET host_scope_json = ? WHERE actor_id = ? AND status = 'running'`)
      .run(JSON.stringify(original), id);
  }
}

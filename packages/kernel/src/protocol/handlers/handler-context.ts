import path from 'node:path';
import {
  compactInboxMeta,
  coordinatorIssueDirectory,
  ISSUE_DELIVERABLES_ID_RE,
  extractInboxPayloadText,
  isGitWorkspace,
  managedReportWorkspace,
  redactSecrets,
  redactSecretValue,
  type PolicyStore,
} from '../../../../platform/src/index.ts';
import {
  parseJsonObject,
  hostCoordinatorDirs,
  latestHostRootDir,
  resolveHostCoordinatorDir,
  type HostActorBinding,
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

/** Only the database inputs consumed by canonical path resolution belong in
 * the fingerprint. An actor update may be queued behind another rebind. */
function hostScopeInputs(
  ctx: KernelHandlerContext, actorId: string, worktreePath?: string,
  replacement?: HostActorBinding, fallback?: string | null,
) {
  const lookup = (id: string) => replacement?.id === id ? replacement :
    ctx.stmts.stmtSelectActorById.get(id) as unknown as HostActorBinding | undefined;
  const actor = lookup(actorId);
  const issueId = actor?.issue_id?.trim().toUpperCase() ?? null;
  const worker = actor?.kind === 'worker' && issueId && ISSUE_DELIVERABLES_ID_RE.test(issueId);
  return {
    workDir: (worktreePath ?? actor?.work_dir ?? '').trim(),
    issueId,
    root: actor?.kind === 'root',
    coordinators: worker ? [...hostCoordinatorDirs(actor, lookup)] : [],
    fallback: worker ? (fallback === undefined ? latestHostRootDir(ctx.db.raw) : fallback) : null,
  };
}

type HostScopeInputs = ReturnType<typeof hostScopeInputs>;

function hostScope(ctx: KernelHandlerContext, input: HostScopeInputs) {
  const { workDir, issueId, root, coordinators, fallback } = input;
  const owner = resolveHostCoordinatorDir(fallback ? [...coordinators, fallback] : coordinators, ctx.runtimeEnv);
  const reports = owner && issueId && coordinatorIssueDirectory(owner, issueId, ctx.db.raw.location(), ctx.runtimeEnv);
  const managed = root && isGitWorkspace(workDir) ? managedReportWorkspace(ctx.db.dbPath, ctx.runtimeEnv) : null;
  return {
    workDir: workDir ? canonicalHostRoot(workDir) : null,
    issueId,
    deliverablesDir: managed ? canonicalHostRoot(path.join(managed, 'deliverables'))
      : reports ? canonicalHostRoot(reports) : null,
  };
}

type HostScope = ReturnType<typeof hostScope>;

export interface PrecomputedHostScope {
  readonly fingerprint: string;
  readonly scope: HostScope;
}

export function precomputeHostScope(
  ctx: KernelHandlerContext, actorId: string, worktreePath?: string,
): PrecomputedHostScope | undefined {
  if (!ctx.db.raw.location()) return undefined;
  try {
    const input = hostScopeInputs(ctx, actorId, worktreePath);
    return { fingerprint: JSON.stringify(input), scope: hostScope(ctx, input) };
  } catch {
    return undefined;
  }
}

interface HostBindingChange {
  next: HostActorBinding;
  changed: boolean;
  descendants: boolean;
  previousRoot?: string | null;
}

/** Snapshot the fallback before updating updated_at. In a multi-root workspace
 * even a status edit can switch the latest root for an orphaned worker. */
export function hostBindingChange(
  ctx: KernelHandlerContext, before: HostActorBinding | undefined, next: HostActorBinding,
): HostBindingChange | undefined {
  const root = before?.kind === 'root' || next.kind === 'root';
  const descendants = before?.kind !== next.kind || before.parent_id !== next.parent_id ||
    (root && before.work_dir !== next.work_dir);
  const changed = descendants || before?.project_id !== next.project_id ||
    before?.work_dir !== next.work_dir || before?.issue_id !== next.issue_id;
  if (!changed && !root) return undefined;
  return { next, changed, descendants, previousRoot: root ? latestHostRootDir(ctx.db.raw) : undefined };
}

function affectedLeases(ctx: KernelHandlerContext, change: HostBindingChange, latest?: string | null) {
  const { next, changed, descendants, previousRoot } = change;
  const fallbackChanged = latest !== previousRoot;
  if (!changed && !fallbackChanged) return [];
  if (!descendants && !fallbackChanged) {
    return ctx.db.raw.prepare(`SELECT actor_id, host_scope_json FROM turn_attempts
      WHERE status = 'running' AND actor_id = ?`).all(next.id);
  }
  // Follow parent edges recursively (UNION breaks cycles). project_id is a
  // direct fallback only. Unbound workers do not inherit a report directory.
  return ctx.db.raw.prepare(`
    WITH RECURSIVE affected(id) AS (
      SELECT :actor WHERE :descendants
      UNION SELECT a.id FROM actors a JOIN affected p ON a.parent_id = p.id
    )
    SELECT t.actor_id, t.host_scope_json,
      (a.id NOT IN affected AND NOT (:descendants AND a.project_id IS :actor)) AS fallback_only
    FROM turn_attempts t JOIN actors a ON a.id = t.actor_id
    WHERE t.status = 'running' AND (
      (a.id = :actor AND :changed) OR
      (a.kind = 'worker' AND a.issue_id IS NOT NULL AND
        (:fallbackChanged OR a.id IN affected OR (:descendants AND a.project_id = :actor)))
    )`).all({
      actor: next.id, descendants: Number(descendants), changed: Number(changed), fallbackChanged: Number(fallbackChanged),
    });
}

type PreparedBinding = { fingerprint: string; scope: HostScope | null };
export type PreparedBindings = ReadonlyMap<string, PreparedBinding>;

/** Project the actual UPDATE into the parent walk, without writing to SQLite.
 * Computing the old paths here would always miss the in-transaction check. */
export function precomputeRunningHostScopes(
  ctx: KernelHandlerContext, change: HostBindingChange | undefined,
): PreparedBindings | undefined {
  if (!change) return undefined;
  const { next } = change;
  const latest = change.previousRoot === undefined ? undefined :
    next.kind === 'root' && next.work_dir?.trim() ? next.work_dir : latestHostRootDir(ctx.db.raw, next.id);
  const prepared = new Map<string, PreparedBinding>();
  const explicitOwners = new Map<string, boolean>();
  for (const row of affectedLeases(ctx, change, latest)) {
    const id = String(row.actor_id);
    const input = hostScopeInputs(ctx, id, undefined, next, latest);
    const fingerprint = JSON.stringify(input);
    // Check each distinct explicit parent chain once when only the fallback moved.
    if (row.fallback_only && input.coordinators.length) {
      const key = JSON.stringify(input.coordinators);
      if (!explicitOwners.has(key)) {
        explicitOwners.set(key, !!resolveHostCoordinatorDir(input.coordinators, ctx.runtimeEnv));
      }
      if (explicitOwners.get(key)) {
        prepared.set(id, { fingerprint, scope: null });
        continue;
      }
    }
    prepared.set(id, { fingerprint, scope: hostScope(ctx, input) });
  }
  return prepared;
}

/** Hold the exact granted paths until the transaction becomes visible. */
export function guardHostLeaseGrant(
  ctx: KernelHandlerContext, actorId: string, tx: GroupCommitTx, worktreePath?: string,
  scope?: HostScope,
  precomputed?: PrecomputedHostScope,
): HostScope | null {
  let resolvedScope = scope;
  if (!resolvedScope) {
    const input = hostScopeInputs(ctx, actorId, worktreePath);
    resolvedScope = precomputed && JSON.stringify(input) === precomputed.fingerprint
      ? precomputed.scope : hostScope(ctx, input);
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
export function guardRunningHostBindings(
  ctx: KernelHandlerContext, tx: GroupCommitTx, change: HostBindingChange | undefined, prepared?: PreparedBindings,
): void {
  if (!change) return;
  const db = ctx.db.raw;
  const latest = change.previousRoot === undefined ? undefined : latestHostRootDir(db);
  for (const row of affectedLeases(ctx, change, latest)) {
    const id = String(row.actor_id);
    const input = hostScopeInputs(ctx, id, undefined, undefined, latest);
    const cached = prepared?.get(id);
    const matches = cached && cached.fingerprint === JSON.stringify(input);
    if (matches && row.fallback_only && !cached.scope) continue;
    const scope = (matches && cached.scope) || hostScope(ctx, input);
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

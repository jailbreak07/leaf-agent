import { createHash, randomUUID } from 'node:crypto';
import { parseCliDispatchBlockCode } from '../../../node/src/index.ts';
import { isOwnerInboxMessage } from '../../../platform/src/index.ts';
import {
  batchLoadIssueDeliverableUpdatedAt,
  batchLoadIssueDeps,
  batchLoadLatestCloseEvents,
  batchLoadOpenOwnerRequests,
  batchLoadSyncActorsByIds,
  batchLoadSyncInboxFeedExtras,
  batchLoadSyncInboxRowsBySeqs,
  batchLoadSyncIssueDepsByIds,
  batchLoadSyncIssuesByIds,
  batchLoadSyncMessageMetaByIds,
  batchProjectActorRuntimeStates,
  buildInboxReceipt,
  classifySystemFeedItem,
  extractFeedText,
  INBOX_SEQ_BASE,
  isSystemAlertEvent,
  isSystemAlertKind,
  runtimeAlertDetail,
  normalizeInboxSeq,
  normalizeOwnerSignal,
  parseJsonObject,
  parseParticipants,
  parseTabSeenJson,
  queryAllSyncIssueDeps,
  queryBootstrapRawSnapshot,
  queryLatestIssueReceipts,
  queryRunningTurnStartedAtByActor,
  querySyncMinSeq,
  resolveIssueCreatedBy,
  withPinnedDbSchema,
  type OwnerIssueStateRecord,
  type OwnerSignal,
  type WireActor,
  type WireActorRuntimeState,
  type WireIssue,
  type WireReceipt,
  type WireSyncAction,
} from '../../../store/src/index.ts';
import { canonicalizeDeliverablePath, type DeliverablePathNormOptions } from '../deliverables.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import {
  asObj,
  EXITED_ACTOR_STATUSES,
  extractIssueArtifactTabs,
  INTERNAL_INBOX_KINDS,
  isReleaseCanaryActorId,
  isReleaseCanaryFeedItem,
  messageThreadId,
  resolveCompatMessageSenderAndRole,
  resolveIssueClosedCompatSender,
  safeParseObj,
  toCompatActor,
  toCompatIssueSummary,
  toCompatMessageFromFeed,
  type ActorWorkBasisBatch,
  type CompatFeedMessageExtras,
  type InboxRow,
  type MessageMetaRow,
  type RawIssueRow,
} from './sync-vnext-mappers.ts';

type SyncEntityType = 'issue' | 'issueDep' | 'actor' | 'message';
type SyncLiveEventKind = 'thinking' | 'token' | 'tool_start' | 'tool_stdout' | 'tool_end' | 'status';

export interface SyncLiveEvent {
  actorId: string; turnId?: string; liveSeq?: number; kind: SyncLiveEventKind; ts: number;
  text?: string; toolName?: string; exitCode?: number; meta?: Record<string, unknown>;
}

interface CompatOptions {
  workPathAliases?: Readonly<Record<string, string>>;
  workBasis?: ActorWorkBasisBatch;
  /** Internal fence for callers that already captured the stream epoch. */
  expectedDbEpoch?: string;
  /**
   * When true, returned non-actor projections (and static actor projections
   * without a workBasis enrichment target) may be shared deep-frozen objects
   * directly from the projection cache without per-caller deep cloning.
   */
  readOnly?: boolean;
}

const MAX_SHARED_SYNC_PROJECTION_ENTRIES = 8_192;

interface SharedSyncProjectionEntry {
  rawEntityType: string;
  rawEntityId: string;
  rawOp: string;
  value?: Record<string, unknown>;
  skipped?: boolean;
  actor?: WireActor;
  actorRuntimeState?: WireActorRuntimeState | null;
  actorActiveTurnStartedAt?: number | null;
  actorPayload?: Record<string, unknown>;
  actorStaticValue?: Record<string, unknown>;
}

interface SharedSyncProjectionCache {
  dbEpoch: string;
  dataVersion: number;
  aliasesKey: string;
  /** Earliest wall-clock deadline at which a projected row can change without a SQLite write. */
  expiresAt: number;
  entries: Map<number, SharedSyncProjectionEntry>;
  actors: Map<string, WireActor>;
  actorRuntimeStates: Map<string, WireActorRuntimeState>;
}

interface SyncHydrationCache {
  workBasis?: ActorWorkBasisBatch;
  issues: Map<string, WireIssue>; actors: Map<string, WireActor>;
  issueSummaryById: Map<string, Record<string, unknown>>;
  actorRuntimeStates: Map<string, WireActorRuntimeState>;
  activeTurnStartedAtByActor: Map<string, number>;
  blockedByByIssue: Map<string, string[]>;
  inboxRows: Map<number, InboxRow>; messageRows: Map<string, MessageMetaRow>;
  /** One trace per visible report, even when several reports share a turn. */
  turnTraces: Map<string, { steps?: unknown[]; durationMs?: number }>;
  latestReceipts: Map<string, WireReceipt>; hasLiveInbox: Set<string>; rootId: string;
  ownerStates: Map<string, OwnerIssueStateRecord>;
  latestUnreadSeqs: Map<string, number>;
  unseenDelayedIssues: Set<string>;
  openReqsByIssue: Map<string, unknown[]>;
  latestCloseByIssue: Map<string, { summary: string }>;
  deliverableAtByIssue: Map<string, Map<string, number>>;
  unreadCutoverAt: number;
  normOpts?: DeliverablePathNormOptions;
  expiresAt: number;
}

const VALID_LIVE_KINDS = new Set<SyncLiveEventKind>([
  'thinking', 'token', 'tool_start', 'tool_stdout', 'tool_end', 'status',
]);

const epochByStore = new WeakMap<GatewayRoStore, { epoch: string; dbEpoch: string }>();
const sharedSyncProjectionByStore = new WeakMap<GatewayRoStore, SharedSyncProjectionCache>();

export function resetSyncEpoch(store: GatewayRoStore) {
  epochByStore.delete(store);
  sharedSyncProjectionByStore.delete(store);
}

export function clearSyncProjectionCache(store: GatewayRoStore): void {
  sharedSyncProjectionByStore.delete(store);
}

export function getSyncEpoch(store: GatewayRoStore) {
  let epoch = epochByStore.get(store);
  // `db_epoch` is written by Kernel during startup migrations, which may happen
  // after this read-only Gateway connection has already served bootstrap. Keep
  // the generated fallback only while the persistent value is unavailable, and
  // adopt the live value as soon as it appears or rotates. The lookup is a
  // single indexed metadata-row read and does not scan any workspace data.
  const persistedDbEpoch = store.getDbEpoch();
  if (!epoch) {
    const digest = createHash('sha256').update(`${store.dbPath}|${store.buildId}`).digest('hex').slice(0, 12);
    // Legacy read-only databases cannot be upgraded here. Fail closed on
    // reconnect to another store until the kernel persists a database ID.
    epoch = { epoch: `ep-${digest}`, dbEpoch: persistedDbEpoch ?? randomUUID() };
    epochByStore.set(store, epoch);
  } else if (persistedDbEpoch && persistedDbEpoch !== epoch.dbEpoch) {
    epoch.dbEpoch = persistedDbEpoch;
  }
  return epoch;
}

export function getSyncMinSeq(store: GatewayRoStore): number {
  return typeof store.getSyncMinSeq === 'function' ? store.getSyncMinSeq() : querySyncMinSeq(store.db);
}

const MAX_INCREMENTAL_SYNC_GAP = 10_000;
function getMaxIncrementalSyncGap(): number {
  const raw = Number(process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP);
  return Number.isInteger(raw) && raw > 0 ? raw : MAX_INCREMENTAL_SYNC_GAP;
}

function syncProjectionAliasesKey(opts?: CompatOptions): string {
  if (!opts?.workPathAliases) return '';
  try {
    return JSON.stringify(Object.entries(opts.workPathAliases).sort(([a], [b]) => a.localeCompare(b)));
  } catch {
    return '';
  }
}

function syncProjectionCacheKey(dbEpoch: string, seq: number): string {
  return `${dbEpoch}|${seq}`;
}

function cloneForCache<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    for (let i = 0; i < len; i += 1) {
      const item = value[i];
      out[i] = item !== null && typeof item === 'object' ? cloneForCache(item) : item;
    }
    return out as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    try {
      return structuredClone(value);
    } catch {
      return value;
    }
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key in src) {
    if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
    const item = src[key];
    out[key] = item !== null && typeof item === 'object' ? cloneForCache(item) : item;
  }
  return out as T;
}

function freezeDeep<T>(value: T, depth = 0, seen?: WeakSet<object>): T {
  if (!value || typeof value !== 'object') return value;
  const obj = value as unknown as object;
  if (Object.isFrozen(obj)) return value;
  if (depth >= 12) {
    const visited = seen ?? new WeakSet<object>();
    if (visited.has(obj)) return value;
    visited.add(obj);
    seen = visited;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (item && typeof item === 'object' && !Object.isFrozen(item)) {
        freezeDeep(item, depth + 1, seen);
      }
    }
  } else {
    const rec = value as Record<string, unknown>;
    for (const key in rec) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const item = rec[key];
      if (item && typeof item === 'object' && !Object.isFrozen(item)) {
        freezeDeep(item, depth + 1, seen);
      }
    }
  }
  return Object.freeze(value);
}

function freezeCacheValue<T>(value: T): T {
  return freezeDeep(cloneForCache(value));
}

function sameSyncEpoch(a: { epoch: string; dbEpoch: string }, b: { epoch: string; dbEpoch: string }): boolean {
  return a.epoch === b.epoch && a.dbEpoch === b.dbEpoch;
}

function snapshotSyncEpoch(store: GatewayRoStore): { epoch: string; dbEpoch: string } {
  // getSyncEpoch keeps a mutable per-store object so it can adopt a rotated
  // persisted db_epoch. A read transaction must copy the two scalar values or
  // the post-read lookup would mutate the very snapshot being compared.
  return { ...getSyncEpoch(store) };
}

/** Error used by the HTTP route to turn an unstable snapshot into reset_required. */
export class SyncEpochChangedError extends Error {
  readonly oldEpoch: string;
  readonly oldDbEpoch: string;

  constructor(snapshot: { epoch: string; dbEpoch: string }) {
    super('sync snapshot crossed a database epoch boundary');
    this.name = 'SyncEpochChangedError';
    this.oldEpoch = snapshot.epoch;
    this.oldDbEpoch = snapshot.dbEpoch;
  }
}

function getSharedSyncProjectionCache(store: GatewayRoStore, opts?: CompatOptions): SharedSyncProjectionCache {
  // Read `data_version` before `db_epoch` so a single post-`data_version` epoch
  // read simultaneously fences a workspace reset occurring across either the
  // caller's page load or `store.getDataVersion()` before touching the cache.
  const dataVersion = store.getDataVersion();
  const aliasesKey = syncProjectionAliasesKey(opts);
  let state = sharedSyncProjectionByStore.get(store);
  if (
    state &&
    state.dataVersion === dataVersion &&
    state.aliasesKey === aliasesKey &&
    state.expiresAt > Date.now()
  ) {
    if (opts?.expectedDbEpoch && state.dbEpoch !== opts.expectedDbEpoch) {
      throw new SyncEpochChangedError(snapshotSyncEpoch(store));
    }
    return state;
  }
  const currentEpoch = snapshotSyncEpoch(store);
  if (opts?.expectedDbEpoch && currentEpoch.dbEpoch !== opts.expectedDbEpoch) {
    throw new SyncEpochChangedError(currentEpoch);
  }
  const dbEpoch = currentEpoch.dbEpoch;
  if (
    state &&
    state.dbEpoch === dbEpoch &&
    state.dataVersion === dataVersion &&
    state.aliasesKey === aliasesKey &&
    state.expiresAt <= Date.now()
  ) {
    state = undefined;
  }
  if (!state || state.dbEpoch !== dbEpoch || state.dataVersion !== dataVersion || state.aliasesKey !== aliasesKey) {
    state = {
      dbEpoch,
      dataVersion,
      aliasesKey,
      expiresAt: Infinity,
      entries: new Map(),
      actors: new Map(),
      actorRuntimeStates: new Map(),
    };
    sharedSyncProjectionByStore.set(store, state);
  }
  return state;
}

/**
 * Peeks at the inner projection deadline without creating a new cache state.
 * SSE frame caches use this to avoid replaying an inbox/cooldown projection
 * after its wall-clock state changes while `data_version` stays constant.
 */
export function getSyncProjectionExpiresAt(
  store: GatewayRoStore,
  opts?: CompatOptions,
  now = Date.now(),
): number {
  const state = sharedSyncProjectionByStore.get(store);
  if (!state) return Infinity;
  const dataVersion = store.getDataVersion();
  if (state.dataVersion !== dataVersion) return 0;
  const aliasesKey = syncProjectionAliasesKey(opts);
  if (state.aliasesKey !== aliasesKey) return 0;
  const dbEpoch = getSyncEpoch(store).dbEpoch;
  if (state.dbEpoch !== dbEpoch) return 0;
  return state.expiresAt <= now ? 0 : state.expiresAt;
}

function getSharedSyncProjectionEntry(
  state: SharedSyncProjectionCache,
  action: WireSyncAction,
): SharedSyncProjectionEntry | undefined {
  const key = action.seq;
  const entry = state.entries.get(key);
  if (!entry) return undefined;
  if (
    entry.rawEntityType !== action.entity_type ||
    entry.rawEntityId !== action.entity_id ||
    entry.rawOp !== action.op
  ) {
    state.entries.delete(key);
    return undefined;
  }
  // Only pay LRU map-reinsertion cost when the cache is actually at eviction capacity.
  if (state.entries.size >= MAX_SHARED_SYNC_PROJECTION_ENTRIES) {
    state.entries.delete(key);
    state.entries.set(key, entry);
  }
  return entry;
}

function storeSharedSyncProjection(
  state: SharedSyncProjectionCache,
  action: WireSyncAction,
  entry: Omit<SharedSyncProjectionEntry, 'rawEntityType' | 'rawEntityId' | 'rawOp'>,
): void {
  const key = action.seq;
  const safeEntry: SharedSyncProjectionEntry = {
    rawEntityType: action.entity_type,
    rawEntityId: action.entity_id,
    rawOp: action.op,
    ...(entry.skipped ? { skipped: true } : {}),
    ...(entry.value !== undefined ? { value: freezeDeep(entry.value) } : {}),
    ...(entry.actor !== undefined ? { actor: freezeDeep(entry.actor) } : {}),
    ...(entry.actorRuntimeState !== undefined ? { actorRuntimeState: freezeDeep(entry.actorRuntimeState) } : {}),
    ...(entry.actorActiveTurnStartedAt !== undefined ? { actorActiveTurnStartedAt: entry.actorActiveTurnStartedAt } : {}),
    ...(entry.actorPayload !== undefined ? { actorPayload: freezeCacheValue(entry.actorPayload) } : {}),
    ...(entry.actorStaticValue !== undefined ? { actorStaticValue: freezeDeep(entry.actorStaticValue) } : {}),
  };
  state.entries.delete(key);
  state.entries.set(key, safeEntry);
  while (state.entries.size > MAX_SHARED_SYNC_PROJECTION_ENTRIES) {
    const oldest = state.entries.keys().next().value;
    if (oldest === undefined) break;
    state.entries.delete(oldest);
  }
}

export function checkSyncResetRequired(
  store: GatewayRoStore,
  since: number,
  requestedEpoch: string | null,
  knownEpoch?: string,
): { required: boolean; epoch: string; minSeq: number; reason?: string } {
  const epoch = knownEpoch ?? getSyncEpoch(store).epoch;
  const minSeq = getSyncMinSeq(store);
  if (requestedEpoch && requestedEpoch !== epoch) return { required: true, epoch, minSeq, reason: 'epoch_mismatch' };
  if (minSeq > 1 && since < minSeq - 1) return { required: true, epoch, minSeq, reason: 'sync_actions_compacted' };
  const latestSeq = store.getLatestSyncSeq();
  if (latestSeq - since > getMaxIncrementalSyncGap()) return { required: true, epoch, minSeq, reason: 'sync_gap_too_large' };
  return { required: false, epoch, minSeq };
}

function trimFast(s: string): string {
  const len = s.length;
  if (len === 0) return '';
  if (s.charCodeAt(0) > 32 && s.charCodeAt(len - 1) > 32) return s;
  return s.trim();
}

export function normalizeLiveEvent(input: SyncLiveEvent): SyncLiveEvent | null {
  if (!input || typeof input.actorId !== 'string') return null;
  const actorId = trimFast(input.actorId);
  if (!actorId) return null;
  const kind = input.kind;
  if (!VALID_LIVE_KINDS.has(kind)) return null;
  const ts =
    typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts >= 0
      ? Math.floor(input.ts)
      : Date.now();
  const out: SyncLiveEvent = { actorId, kind, ts };
  if (typeof input.turnId === 'string') {
    const turnId = trimFast(input.turnId);
    if (turnId) out.turnId = turnId;
  }
  if (typeof input.text === 'string') out.text = input.text;
  if (typeof input.toolName === 'string') {
    const toolName = trimFast(input.toolName);
    if (toolName) out.toolName = toolName;
  }
  if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
    out.exitCode = Math.trunc(input.exitCode);
  }
  if (input.meta && typeof input.meta === 'object' && !Array.isArray(input.meta)) {
    out.meta = input.meta;
  }
  return out;
}

export function buildCompatBootstrap(
  store: GatewayRoStore,
  opts: CompatOptions & { includeClosed?: boolean; limit?: number } = {},
): Record<string, unknown> {
  return withPinnedDbSchema(store.db, () => buildCompatBootstrapInner(store, opts));
}

function loadActiveTurnStartedAtByActor(
  db: GatewayRoStore['db'],
  actors: readonly Pick<WireActor, 'id' | 'status'>[],
): Map<string, number> {
  const candidates = actors.filter((a) => a.status === 'running' || a.status === 'idle');
  return queryRunningTurnStartedAtByActor(db, candidates.map(a => a.id));
}

function buildCompatBootstrapInner(
  store: GatewayRoStore,
  opts: CompatOptions & { includeClosed?: boolean; limit?: number } = {},
): Record<string, unknown> {
  const startEpoch = snapshotSyncEpoch(store);
  if (opts.expectedDbEpoch && startEpoch.dbEpoch !== opts.expectedDbEpoch) {
    throw new SyncEpochChangedError(startEpoch);
  }
  const baseSeq = store.getLatestSyncSeq();
  const rawSnapshot = queryBootstrapRawSnapshot(store.db, {
    includeClosed: opts.includeClosed,
    limit: opts.limit,
    actorSelectCols: store.resolveActorSelectCols(),
  });

  const actorNames = new Map<string, string>();
  for (const a of rawSnapshot.recentExitedActorNames) {
    if (isReleaseCanaryActorId(a.id)) continue;
    actorNames.set(a.id, a.name);
  }
  const visibleActors: WireActor[] = [];
  for (const a of rawSnapshot.activeActors) {
    if (isReleaseCanaryActorId(a.id)) continue;
    actorNames.set(a.id, a.name);
    if (a.kind === 'root' || !EXITED_ACTOR_STATUSES.has(a.status)) visibleActors.push(a);
  }
  const actorRuntimeStates = batchProjectActorRuntimeStates(store.db, visibleActors, undefined, {
    parseDispatchBlockCode: parseCliDispatchBlockCode,
  });
  const activeTurnStartedAtByActor = loadActiveTurnStartedAtByActor(store.db, visibleActors);
  const actors = visibleActors.map((a) =>
    toCompatActor(a, actorRuntimeStates.get(a.id) ?? null, opts.workBasis, undefined, activeTurnStartedAtByActor.get(a.id) ?? null),
  );

  const issueIdList = rawSnapshot.issueRows.map((i) => i.id);
  let blockedByByIssue: Map<string, string[]>;
  const issueDeps: Array<Record<string, unknown>> = [];
  if (!opts.includeClosed) {
    const batchedDeps = batchLoadIssueDeps(store.db, issueIdList);
    blockedByByIssue = batchedDeps.blockedByMap;
    for (const d of batchedDeps.edges) {
      issueDeps.push({
        id: `${d.blocked_by_id}->${d.issue_id}`,
        blockerId: d.blocked_by_id,
        blockedId: d.issue_id,
        kind: 'blocks' as const,
        createdAt: Number(d.created_at ?? 0),
      });
    }
  } else {
    blockedByByIssue = new Map<string, string[]>();
    for (const d of queryAllSyncIssueDeps(store.db)) {
      let list = blockedByByIssue.get(d.issue_id);
      if (!list) blockedByByIssue.set(d.issue_id, (list = []));
      if (!list.includes(d.blocked_by_id)) list.push(d.blocked_by_id);
      issueDeps.push({
        id: `${d.blocked_by_id}->${d.issue_id}`,
        blockerId: d.blocked_by_id,
        blockedId: d.issue_id,
        kind: 'blocks' as const,
        createdAt: Number(d.created_at ?? 0),
      });
    }
  }
  const rootId = rawSnapshot.activeActors.find((a) => a.kind === 'root')?.id ?? 'root';
  const { receipts: latestReceipts, hasLiveInbox } = queryLatestIssueReceipts(store.db, issueIdList, rootId);
  const ownerStates = store.batchLoadOwnerIssueState(issueIdList);
  const { latestUnreadSeqs, unseenDelayedIssues } = store.queryUnreadInfoByIssue(issueIdList);
  const openReqsByIssue = batchLoadOpenOwnerRequests(store.db, issueIdList);
  // Close summaries are only needed for closed issues, issues with legacy
  // meta.result that a canonical close event may supersede, or bodies that
  // already reference embeds. Skip the query for ordinary open issues.
  const closeCandidateIds = rawSnapshot.issueRows
    .filter(
      (row) =>
        row.status === 'done' ||
        row.status === 'cancelled' ||
        (typeof row.body === 'string' && row.body.includes('![[')) ||
        (typeof row.meta === 'string' && row.meta.includes('"result"')),
    )
    .map((row) => row.id);
  const latestCloseByIssue = closeCandidateIds.length > 0
    ? batchLoadLatestCloseEvents(store.db, closeCandidateIds)
    : new Map<string, { summary: string }>();
  const unreadCutoverAt = store.getUnreadCutoverAt();
  const normOpts: DeliverablePathNormOptions | undefined = opts.workPathAliases
    ? { aliases: opts.workPathAliases }
    : undefined;
  const deliverableAtByIssue = batchLoadIssueDeliverableUpdatedAt(store.db, issueIdList, (rawPath) =>
    canonicalizeDeliverablePath(rawPath, normOpts),
  );
  const openIssues = rawSnapshot.issueRows.map((row) => {
    const meta = row.meta && row.meta !== '{}' ? parseJsonObject(row.meta) : {};
    const issue = {
      ...row,
      num: Number(row.num),
      priority: Number(row.priority),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      owner_exposed_at: row.owner_exposed_at ?? null,
      created_by: resolveIssueCreatedBy(row.created_by, meta),
      meta,
    } as unknown as WireIssue;
    return toCompatIssueSummary(
      issue,
      extractIssueArtifactTabs(issue, deliverableAtByIssue.get(row.id), unreadCutoverAt, normOpts, latestCloseByIssue.get(row.id)),
      blockedByByIssue.get(row.id),
      latestReceipts.get(row.id),
      hasLiveInbox.has(row.id),
      ownerStates.get(row.id),
      latestUnreadSeqs.get(row.id),
      openReqsByIssue.get(row.id)?.length ?? 0,
      unseenDelayedIssues.has(row.id),
    );
  });

  let hasOlderMessages = false;
  let recentMessages: Array<Record<string, unknown>> = [];
  try {
    const recent = store.getFeed({ limit: 51, includeIssues: false }).feed.filter((item) => !isReleaseCanaryFeedItem(item));
    hasOlderMessages = recent.length > 50;
    const feedItems = recent.slice(-50);
    const inboxSeqs = feedItems
      .flatMap((it) => (it.ref?.startsWith('inbox:') ? [Number.parseInt(it.ref.slice(6), 10)] : []))
      .filter((n) => Number.isFinite(n) && n > 0);
    const histIds = feedItems
      .filter((it) => it.ref && !it.ref.startsWith('inbox:'))
      .map((it) => it.ref);
    const seenCol = store.resolveConsoleSeenCol();
    const cmids = new Map<number, string>();
    const inboxExtrasBySeq = new Map<number, CompatFeedMessageExtras>();
    const histExtrasById = new Map<string, CompatFeedMessageExtras>();
    const readTrimmed = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() ? v.trim() : undefined;
    const extractPayloadExtras = (parsed: Record<string, unknown>): CompatFeedMessageExtras => {
      const event = readTrimmed(parsed.event);
      const severity = readTrimmed(parsed.severity);
      const payloadKind = readTrimmed(parsed.kind);
      const alert = parsed.alert === true ? true : undefined;
      const detail = runtimeAlertDetail(event, parsed.detail, parsed.reason).detail;
      const replyTo = readTrimmed(parsed.replyTo) ?? readTrimmed(parsed.reply_to);
      const turnId = readTrimmed(parsed.turnId);
      const durationMs =
        typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs) && parsed.durationMs >= 0
          ? parsed.durationMs
          : undefined;
      const steps = Array.isArray(parsed.steps) && parsed.steps.length > 0 ? parsed.steps : undefined;
      const status = readTrimmed(parsed.status);
      return {
        ...(event ? { event } : {}),
        ...(severity ? { severity } : {}),
        ...(detail ? { detail } : {}),
        ...(alert ? { alert } : {}),
        ...(payloadKind ? { payloadKind } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(turnId ? { turnId } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(steps ? { steps } : {}),
        ...(status ? { status } : {}),
      };
    };
    for (const r of batchLoadSyncInboxFeedExtras(store.db, inboxSeqs, seenCol)) {
      const seqNum = Number(r.seq);
      const parsed = safeParseObj(r.payload);
      const c = readTrimmed(parsed.clientMutationId);
      if (c) cmids.set(seqNum, c);
      const sig = normalizeOwnerSignal(parsed.signal);
      inboxExtrasBySeq.set(seqNum, {
        ...extractPayloadExtras(parsed),
        seenAt: r.console_seen_at !== null && r.console_seen_at !== undefined ? Number(r.console_seen_at) : null,
        ...(sig ? { signal: sig } : {}),
      });
    }
    if (histIds.length > 0) {
      for (const m of batchLoadSyncMessageMetaByIds<MessageMetaRow>(store.db, histIds)) {
        const parsed = safeParseObj(m.meta);
        const extras = extractPayloadExtras(parsed);
        if (Object.keys(extras).length > 0) histExtrasById.set(m.id, extras);
      }
    }
    recentMessages = feedItems.map((it) => {
      const inboxSeq = it.ref?.startsWith('inbox:') ? Number.parseInt(it.ref.slice(6), 10) : NaN;
      const hasInbox = Number.isFinite(inboxSeq) && inboxSeq > 0;
      const extra = hasInbox ? inboxExtrasBySeq.get(inboxSeq) : it.ref ? histExtrasById.get(it.ref) : undefined;
      return toCompatMessageFromFeed(
        it,
        actorNames,
        it.clientMutationId ?? (hasInbox ? cmids.get(inboxSeq) : undefined),
        extra,
        rootId,
      );
    });
  } catch { /* optional */ }

  const minSeq = getSyncMinSeq(store);
  const seq = Math.max(baseSeq, minSeq > 0 ? minSeq - 1 : 0);
  const endEpoch = snapshotSyncEpoch(store);
  if (!sameSyncEpoch(startEpoch, endEpoch) || (opts.expectedDbEpoch && endEpoch.dbEpoch !== opts.expectedDbEpoch)) {
    clearSyncProjectionCache(store);
    throw new SyncEpochChangedError(endEpoch);
  }
  return {
    ...endEpoch,
    minSeq,
    seq,
    serverTime: Date.now(),
    build: store.buildId || 'leaf-agent',
    actors,
    openIssues,
    hasOlderIssues: rawSnapshot.hasOlderIssues,
    issueDeps,
    recentMessages,
    hasOlderMessages,
    unreadRepliesCount: 0,
    unreadCutoverAt,
  };
}

function classifySyncEntityType(raw: WireSyncAction, origPayload: Record<string, unknown>): SyncEntityType | null {
  if (raw.entity_type === 'issue') return 'issue';
  if (raw.entity_type === 'issue_dep') return 'issueDep';
  if (raw.entity_type === 'actor') return 'actor';
  if (raw.entity_type === 'message') return 'message';
  if (raw.entity_type === 'inbox') {
    if (raw.op === 'event') return null;
    const senderId = typeof origPayload.senderId === 'string' ? origPayload.senderId : '';
    const kind = typeof origPayload.kind === 'string' ? origPayload.kind : '';
    return senderId === 'harness' || INTERNAL_INBOX_KINDS.has(kind) ? null : 'message';
  }
  return null;
}

function makeInternalNoopAction(raw: WireSyncAction, clientMutationId?: string): Record<string, unknown> {
  return {
    seq: raw.seq, ts: raw.ts, entityType: 'message' as SyncEntityType,
    entityId: `internal:${raw.entity_type}:${raw.entity_id}`, op: 'delete' as const,
    // Suppressed internal sync actions advance the cursor without disclosing original payloads.
    payload: null,
    ...(clientMutationId ? { clientMutationId } : {}),
  };
}

function prefetchSyncBatch(
  store: GatewayRoStore,
  actions: readonly WireSyncAction[],
  normOpts?: DeliverablePathNormOptions,
  seeds?: Pick<SharedSyncProjectionCache, 'actors' | 'actorRuntimeStates'>,
): SyncHydrationCache {
  const issueIds = new Set<string>();
  const actorIds = new Set<string>();
  const inboxSeqs = new Set<number>();
  const messageIds = new Set<string>();
  const nowMs = Date.now();
  let expiresAt = Infinity;

  for (const raw of actions) {
    if (raw.entity_type === 'inbox') {
      const seqNum = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
      if (Number.isFinite(seqNum) && seqNum > 0) inboxSeqs.add(seqNum);
    } else if (raw.entity_type === 'message') {
      messageIds.add(raw.entity_id);
    }
    if (raw.op === 'delete') continue;
    const origPayload = asObj(raw.payload);
    const entityType = classifySyncEntityType(raw, origPayload);
    if (!entityType) continue;
    if (entityType === 'issue') issueIds.add(raw.entity_id);
    else if (entityType === 'actor') actorIds.add(raw.entity_id);
    else if (entityType === 'message') {
      const sId =
        (typeof origPayload.senderId === 'string' && origPayload.senderId) ||
        (typeof origPayload.actorId === 'string' && origPayload.actorId) ||
        '';
      if (sId && sId !== 'user' && sId !== 'system' && sId !== 'harness') actorIds.add(sId);
    }
  }

  const issues = new Map<string, WireIssue>();
  const blockedByByIssue = new Map<string, string[]>();
  if (issueIds.size > 0) {
    const issueIdList = Array.from(issueIds);
    const rows = batchLoadSyncIssuesByIds<RawIssueRow>(store.db, issueIdList);
    for (const r of rows) {
      const meta = safeParseObj(r.meta);
      issues.set(r.id, {
        ...r,
        num: Number(r.num),
        priority: Number(r.priority),
        created_at: Number(r.created_at),
        updated_at: Number(r.updated_at),
        owner_exposed_at: r.owner_exposed_at ?? null,
        created_by: resolveIssueCreatedBy(r.created_by, meta),
        participants: parseParticipants(r.participants),
        defer_until: r.defer_until ?? null,
        meta,
      } as unknown as WireIssue);
    }
    const depRows = batchLoadSyncIssueDepsByIds(store.db, issueIdList);
    for (const d of depRows) {
      let list = blockedByByIssue.get(d.issue_id);
      if (!list) blockedByByIssue.set(d.issue_id, (list = []));
      if (!list.includes(d.blocked_by_id)) list.push(d.blocked_by_id);
    }
  }

  const rootId = store.getRootActorId();
  const seenCol = store.resolveConsoleSeenCol();
  const inboxRows = new Map<number, InboxRow>();
  if (inboxSeqs.size > 0) {
    const rows = batchLoadSyncInboxRowsBySeqs<InboxRow>(store.db, Array.from(inboxSeqs), seenCol);
    for (const r of rows) {
      inboxRows.set(Number(r.seq), r);
      const deliverAt = Number(r.deliver_at ?? 0);
      if (Number.isFinite(deliverAt) && deliverAt > nowMs) expiresAt = Math.min(expiresAt, deliverAt);
      if (r.sender_id && r.sender_id !== 'user' && r.sender_id !== 'harness') actorIds.add(r.sender_id);
      if (r.target_actor_id && r.target_actor_id !== 'user') actorIds.add(r.target_actor_id === 'root' ? rootId : r.target_actor_id);
    }
  }

  const messageRows = new Map<string, MessageMetaRow>();
  if (messageIds.size > 0) {
    const rows = batchLoadSyncMessageMetaByIds<MessageMetaRow>(store.db, Array.from(messageIds));
    for (const r of rows) {
      messageRows.set(r.id, r);
      if (r.actor_id && r.actor_id !== 'user' && r.actor_id !== 'harness') actorIds.add(r.actor_id);
    }
  }

  const turnTraces = new Map<string, Record<string, unknown> & { steps?: unknown[]; durationMs?: number }>();
  for (const raw of actions) {
    if (raw.op === 'delete' || (raw.entity_type !== 'inbox' && raw.entity_type !== 'message')) continue;
    const seq = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
    const inbox = raw.entity_type === 'inbox' ? inboxRows.get(seq) : undefined;
    const message = raw.entity_type === 'message' ? messageRows.get(raw.entity_id) : undefined;
    if (inbox && inbox.target_actor_id !== 'user') continue;
    if (message && message.kind !== 'message') continue;
    const orig = asObj(raw.payload), payload = safeParseObj(inbox?.payload ?? message?.meta ?? '');
    const turnId = payload.turnId ?? orig.turnId;
    const actor = inbox?.sender_id ?? message?.actor_id ?? orig.senderId ?? orig.actorId;
    if (typeof turnId !== 'string' || !turnId.trim() || typeof actor !== 'string') continue;
    const ref = raw.entity_type === 'inbox' && Number.isFinite(seq) ? `inbox:${seq}` : raw.entity_id;
    const about =
      (typeof inbox?.ref_id === 'string' && inbox.ref_id.trim()) ||
      (typeof payload.about === 'string' && payload.about.trim()) ||
      (typeof orig.about === 'string' && orig.about.trim()) ||
      (typeof orig.refId === 'string' && orig.refId.trim()) ||
      undefined;
    turnTraces.set(ref, {
      ref, seq, kind: 'report', turnId: turnId.trim(), from: actor === 'root' ? rootId : actor,
      at: inbox?.created_at ?? message?.created_at ?? raw.ts,
      ...(about ? { about } : {}),
    });
  }
  if (turnTraces.size) store.attachTurnSteps([...turnTraces.values()]);

  // A lone root alias must resolve even when no other action mentions the canonical ID.
  if (actorIds.has('root')) actorIds.add(rootId);
  const actors = new Map<string, WireActor>(seeds?.actors);
  const missingActorIds = Array.from(actorIds).filter((id) => !actors.has(id));
  if (missingActorIds.length > 0) {
    for (const r of batchLoadSyncActorsByIds<WireActor>(store.db, missingActorIds, store.resolveActorSelectCols())) actors.set(r.id, r);
  }
  const visibleActorsForRuntime = Array.from(actors.values()).filter(
    (a) => a.kind === 'root' || !EXITED_ACTOR_STATUSES.has(a.status),
  );
  const actorRuntimeStates = new Map<string, WireActorRuntimeState>(seeds?.actorRuntimeStates);
  const missingRuntimeActors = visibleActorsForRuntime.filter((a) => !actorRuntimeStates.has(a.id));
  if (missingRuntimeActors.length > 0) {
    for (const [id, state] of batchProjectActorRuntimeStates(store.db, missingRuntimeActors, undefined, {
      parseDispatchBlockCode: parseCliDispatchBlockCode,
    })) {
      actorRuntimeStates.set(id, state);
      const retryAt = Number((state as { retryAt?: unknown }).retryAt ?? 0);
      if (Number.isFinite(retryAt) && retryAt > nowMs) expiresAt = Math.min(expiresAt, retryAt);
    }
  }
  // Seeded runtime states can still carry a deadline from a prior overlapping
  // window. Include them in the same fence when no fresh actor query was needed.
  for (const state of actorRuntimeStates.values()) {
    const retryAt = Number((state as { retryAt?: unknown }).retryAt ?? 0);
    if (Number.isFinite(retryAt) && retryAt > nowMs) expiresAt = Math.min(expiresAt, retryAt);
  }

  const issueIdArr = Array.from(issueIds);
  const { receipts: latestReceipts, hasLiveInbox } = queryLatestIssueReceipts(store.db, issueIdArr, rootId);
  const ownerStates = issueIdArr.length > 0 ? store.batchLoadOwnerIssueState(issueIdArr) : new Map<string, OwnerIssueStateRecord>();
  const unreadInfo =
    issueIdArr.length > 0
      ? store.queryUnreadInfoByIssue(issueIdArr)
      : { latestUnreadSeqs: new Map<string, number>(), unseenDelayedIssues: new Set<string>() };
  const latestUnreadSeqs = unreadInfo.latestUnreadSeqs;
  const unseenDelayedIssues = unreadInfo.unseenDelayedIssues;
  const openReqsByIssue = issueIdArr.length > 0 ? batchLoadOpenOwnerRequests(store.db, issueIdArr) : new Map();
  const latestCloseByIssue = issueIdArr.length > 0 ? batchLoadLatestCloseEvents(store.db, issueIdArr) : new Map();
  const unreadCutoverAt = store.getUnreadCutoverAt();
  const deliverableAtByIssue =
    issueIdArr.length > 0
      ? batchLoadIssueDeliverableUpdatedAt(store.db, issueIdArr, (rawPath) =>
          canonicalizeDeliverablePath(rawPath, normOpts),
        )
      : new Map<string, Map<string, number>>();
  const activeTurnStartedAtByActor = loadActiveTurnStartedAtByActor(store.db, visibleActorsForRuntime);
  return {
    issues, actors, issueSummaryById: new Map(), actorRuntimeStates, activeTurnStartedAtByActor, blockedByByIssue, inboxRows, messageRows, turnTraces,
    latestReceipts, hasLiveInbox, rootId, ownerStates, latestUnreadSeqs, unseenDelayedIssues, openReqsByIssue, latestCloseByIssue, deliverableAtByIssue, unreadCutoverAt, normOpts,
    expiresAt,
  };
}

function hydrateSyncPayload(
  cache: SyncHydrationCache,
  entityType: SyncEntityType,
  raw: WireSyncAction,
  origPayload: Record<string, unknown>,
): { entityId: string; op: 'upsert' | 'delete'; payload: unknown; clientMutationId?: string; internalNoop?: boolean } {
  // Adds and removals must use the same edge ID as bootstrap, including history tombstones.
  if (entityType === 'issueDep') {
    const blockedId = typeof origPayload.issueId === 'string' ? origPayload.issueId : raw.entity_id.split(':')[0] ?? raw.entity_id;
    const blockerId = typeof origPayload.blockedById === 'string' ? origPayload.blockedById : raw.entity_id.split(':')[1] ?? '';
    const depId = blockerId ? `${blockerId}->${blockedId}` : raw.entity_id;
    if (raw.op === 'delete') return { entityId: depId, op: 'delete', payload: null };
    return { entityId: depId, op: 'upsert', payload: { id: depId, blockerId, blockedId, kind: 'blocks', createdAt: raw.ts } };
  }
  if (raw.op === 'delete') {
    const entityId = raw.entity_type === 'inbox' && /^\d+$/.test(raw.entity_id)
      ? `inbox:${raw.entity_id}` : raw.entity_id;
    return { entityId, op: 'delete', payload: typeof origPayload.reason === 'string' ? { reason: origPayload.reason } : null };
  }
  if (entityType === 'issue') {
    const isOwnerStateEvent = raw.op === 'event' && origPayload.op === 'issue_owner_state';
    const issue = cache.issues.get(raw.entity_id);
    if (issue) {
      let ownerState = cache.ownerStates.get(issue.id);
      const canCacheSummary = Boolean(ownerState) || !isOwnerStateEvent;
      if (canCacheSummary) {
        let cachedSummary = cache.issueSummaryById.get(issue.id);
        if (!cachedSummary) {
          cachedSummary = toCompatIssueSummary(
            issue,
            extractIssueArtifactTabs(issue, cache.deliverableAtByIssue.get(issue.id), cache.unreadCutoverAt, cache.normOpts, cache.latestCloseByIssue.get(issue.id)),
            cache.blockedByByIssue.get(issue.id),
            cache.latestReceipts.get(issue.id),
            cache.hasLiveInbox.has(issue.id),
            ownerState,
            cache.latestUnreadSeqs.get(issue.id),
            cache.openReqsByIssue.get(issue.id)?.length ?? 0,
            cache.unseenDelayedIssues.has(issue.id),
          );
          cache.issueSummaryById.set(issue.id, cachedSummary);
        }
        return { entityId: issue.id, op: 'upsert', payload: cachedSummary };
      }
      if (!ownerState && isOwnerStateEvent) {
        ownerState = {
          issueId: issue.id,
          lastReadSeq: typeof origPayload.lastReadSeq === 'number' ? normalizeInboxSeq(origPayload.lastReadSeq) : 0,
          lastReadAt: typeof origPayload.lastReadAt === 'number' ? Math.trunc(origPayload.lastReadAt) : 0,
          manualUnread: origPayload.manualUnread === true,
          starred: origPayload.starred === true,
          tabSeen: parseTabSeenJson(
            origPayload.tabSeen && typeof origPayload.tabSeen === 'object'
              ? JSON.stringify(origPayload.tabSeen)
              : null,
          ),
          updatedAt: typeof origPayload.updatedAt === 'number' ? Math.trunc(origPayload.updatedAt) : raw.ts,
        };
      }
      return {
        entityId: issue.id,
        op: 'upsert',
        payload: toCompatIssueSummary(
          issue,
          extractIssueArtifactTabs(issue, cache.deliverableAtByIssue.get(issue.id), cache.unreadCutoverAt, cache.normOpts, cache.latestCloseByIssue.get(issue.id)),
          cache.blockedByByIssue.get(issue.id),
          cache.latestReceipts.get(issue.id),
          cache.hasLiveInbox.has(issue.id),
          ownerState,
          cache.latestUnreadSeqs.get(issue.id),
          cache.openReqsByIssue.get(issue.id)?.length ?? 0,
          cache.unseenDelayedIssues.has(issue.id),
        ),
      };
    }
    if (isOwnerStateEvent) {
      return { entityId: raw.entity_id, op: 'delete', payload: null, internalNoop: true };
    }
    return {
      entityId: raw.entity_id, op: 'upsert',
      payload: {
        id: raw.entity_id, title: typeof origPayload.title === 'string' ? origPayload.title : raw.entity_id,
        status: typeof origPayload.status === 'string' ? origPayload.status : 'todo',
        state: typeof origPayload.status === 'string' ? origPayload.status : 'todo',
        priority: typeof origPayload.priority === 'number' ? origPayload.priority : 2,
        projectId: typeof origPayload.projectId === 'string' ? origPayload.projectId : null,
        assigneeId: typeof origPayload.assigneeId === 'string' ? origPayload.assigneeId : null,
        parentId: typeof origPayload.parentId === 'string' ? origPayload.parentId : null,
        updatedAt: raw.ts, bodyPreview: '', hasArtifacts: false, artifactCount: 0, artifactTabs: [],
        meta: {}, latestReceipt: null, ...origPayload,
      },
    };
  }
  if (entityType === 'actor') {
    const actor = cache.actors.get(raw.entity_id);
    if (actor) {
      if (actor.kind !== 'root' && EXITED_ACTOR_STATUSES.has(actor.status)) {
        return { entityId: actor.id, op: 'delete', payload: null };
      }
      const projectedState = cache.actorRuntimeStates.get(actor.id) ?? null;
      return {
        entityId: actor.id,
        op: 'upsert',
        payload: toCompatActor(actor, projectedState, cache.workBasis, origPayload, cache.activeTurnStartedAtByActor.get(actor.id) ?? null),
      };
    }
    const fallbackKind = typeof origPayload.kind === 'string' ? origPayload.kind : 'worker';
    const fallbackStatus = typeof origPayload.status === 'string' ? origPayload.status : 'idle';
    if (fallbackKind !== 'root' && EXITED_ACTOR_STATUSES.has(fallbackStatus)) {
      return { entityId: raw.entity_id, op: 'delete', payload: null };
    }
    return {
      entityId: raw.entity_id, op: 'upsert',
      payload: {
        id: raw.entity_id, name: typeof origPayload.name === 'string' ? origPayload.name : raw.entity_id,
        kind: fallbackKind,
        status: fallbackStatus,
        parentId: null, projectId: null, issueId: null, model: null, workDir: null, budgetCents: null, spentCents: 0, updatedAt: raw.ts, ...origPayload,
      },
    };
  }

  let rowPayload: Record<string, unknown> = {};
  let senderId = (typeof origPayload.senderId === 'string' && origPayload.senderId) || (typeof origPayload.actorId === 'string' && origPayload.actorId) || 'system';
  let kind = typeof origPayload.kind === 'string' ? origPayload.kind : '';
  let refId: string | null = typeof origPayload.refId === 'string' ? origPayload.refId : null;
  let createdAt = raw.ts;
  let entityId = raw.entity_id;

  let inboxRowForReceipt: InboxRow | undefined;
  let targetActorId: string | undefined;
  let feedSeq: number | undefined;
  if (raw.entity_type === 'inbox') {
    const seqNum = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
    entityId = Number.isFinite(seqNum) ? `inbox:${seqNum}` : raw.entity_id;
    if (Number.isFinite(seqNum) && seqNum > 0) feedSeq = INBOX_SEQ_BASE + seqNum;
    const inboxRow = Number.isFinite(seqNum) ? cache.inboxRows.get(seqNum) : undefined;
    inboxRowForReceipt = inboxRow;
    if (inboxRow) {
      senderId = inboxRow.sender_id || senderId; kind = inboxRow.kind || kind; refId = inboxRow.ref_id ?? refId;
      createdAt = Number(inboxRow.created_at ?? raw.ts); rowPayload = safeParseObj(inboxRow.payload);
      // F03: Suppress future-scheduled (`deliver_at > now`) and pre-due-cancelled inbox rows from `/api/sync`.
      const nowMs = Date.now();
      const deliverAt = Number(inboxRow.deliver_at ?? inboxRow.created_at ?? 0);
      const drainedAt = inboxRow.drained_at !== null && inboxRow.drained_at !== undefined ? Number(inboxRow.drained_at) : null;
      const schedObj = asObj(rowPayload._schedule);
      const isUndeliveredOrCancelled =
        (deliverAt > createdAt && deliverAt > nowMs) ||
        (drainedAt !== null && drainedAt < deliverAt) ||
        rowPayload.cancelled === true || rowPayload.cancelled === 1 ||
        schedObj.cancelled === true || schedObj.cancelled === 1;
      if (isUndeliveredOrCancelled) {
        return { entityId, op: 'delete', payload: null, internalNoop: true };
      }
    } else if (Number.isFinite(seqNum) && seqNum > 0) {
      // Deleted inbox row (e.g. dedup-superseded before delivery): never emit stale upsert body.
      return { entityId, op: 'delete', payload: null, internalNoop: true };
    }
    targetActorId = inboxRow?.target_actor_id ?? (typeof origPayload.targetActorId === 'string' ? origPayload.targetActorId : '');
    const isFeedInbox =
      rowPayload.cc !== true && rowPayload.cc !== 1 &&
      origPayload.cc !== true && origPayload.cc !== 1 &&
      (isOwnerInboxMessage({ senderId, kind }) ||
        (targetActorId === 'user' && !INTERNAL_INBOX_KINDS.has(kind)));
    if (!isFeedInbox) return { entityId, op: 'delete', payload: null, internalNoop: true };
  } else {
    if (Number.isFinite(raw.seq) && raw.seq > 0) feedSeq = raw.seq;
    const msgRow = cache.messageRows.get(raw.entity_id);
    if (msgRow) {
      senderId = msgRow.actor_id || senderId; kind = msgRow.kind || kind;
      createdAt = Number(msgRow.created_at ?? raw.ts); rowPayload = { ...safeParseObj(msgRow.meta), summary: msgRow.summary };
    }
    const actorKind = cache.actors.get(senderId)?.kind;
    const isUserMsg = kind === 'say'
      || (kind === 'input' && (actorKind === 'root' || senderId === 'root' || senderId === cache.rootId))
      || (kind === 'message' && ((rowPayload.to ?? origPayload.to) === 'user' || (rowPayload.kind ?? origPayload.kind) === 'report'));
    if (!isUserMsg) return { entityId, op: 'delete', payload: null, internalNoop: true };
  }

  if (senderId === 'harness' || INTERNAL_INBOX_KINDS.has(kind)) {
    return { entityId, op: 'delete', payload: null, internalNoop: true };
  }
  const rowText = extractFeedText(rowPayload);
  const origText = extractFeedText(origPayload);
  const text = rowText.trim() ? rowText : origText.trim() ? origText : rowText || origText;
  const isIssueClosedEvent = kind === 'issue.closed';
  if (!text.trim() && !isIssueClosedEvent) return { entityId, op: 'delete', payload: null, internalNoop: true };

  const readTrimmedStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const clientMutationId =
    readTrimmedStr(rowPayload.clientMutationId) ??
    readTrimmedStr(origPayload.clientMutationId);
  const aboutIssueId =
    readTrimmedStr(rowPayload.about) ??
    readTrimmedStr(origPayload.about);
  const normalizeIssueRef = (v: string | undefined): string | null =>
    v ? (/^I\d+$/i.test(v) ? v.toUpperCase() : v) : null;
  const issueId =
    normalizeIssueRef(readTrimmedStr(rowPayload.issueId)) ??
    normalizeIssueRef(readTrimmedStr(origPayload.issueId)) ??
    (refId && /^I\d+$/i.test(refId) ? refId.toUpperCase() : null) ??
    (aboutIssueId && /^I\d+$/i.test(aboutIssueId) ? aboutIssueId.toUpperCase() : null);
  const rowEvent =
    readTrimmedStr(rowPayload.event) ??
    readTrimmedStr(origPayload.event);
  const isAlertKind =
    !isIssueClosedEvent &&
    (isSystemAlertKind(kind) ||
      isSystemAlertKind(rowPayload.kind) ||
      rowPayload.alert === true ||
      isSystemAlertEvent(rowEvent));
  const baseSysKind = isIssueClosedEvent
    ? null
    : classifySystemFeedItem(
        text,
        rowEvent && !rowPayload.event ? { ...rowPayload, event: rowEvent } : rowPayload,
        senderId,
        kind,
      );
  const sysKind = isIssueClosedEvent ? null : isAlertKind ? 'alert' : baseSysKind;
  const isOwnerMsg = !sysKind && !isIssueClosedEvent && isOwnerInboxMessage({ senderId, kind });
  const canonicalSenderId = senderId === 'root' && cache.rootId ? cache.rootId : senderId;
  const resolvedSender = isIssueClosedEvent
    ? resolveIssueClosedCompatSender(senderId, (id) => cache.actors.get(id)?.name, cache.rootId)
    : {
        senderId: sysKind ?? (isOwnerMsg ? 'user' : canonicalSenderId),
        ...resolveCompatMessageSenderAndRole(
          sysKind,
          isOwnerMsg,
          sysKind ?? (isOwnerMsg ? 'user' : canonicalSenderId),
          (id) => cache.actors.get(id)?.name,
        ),
      };
  const { senderId: effSenderId, senderName, role } = resolvedSender;

  const replyTo =
    readTrimmedStr(rowPayload.replyTo) ??
    readTrimmedStr(rowPayload.reply_to) ??
    readTrimmedStr(origPayload.replyTo) ??
    readTrimmedStr(origPayload.reply_to);
  const turnId = readTrimmedStr(rowPayload.turnId) ?? readTrimmedStr(origPayload.turnId);
  const rawDurationMs = rowPayload.durationMs ?? origPayload.durationMs;
  const durationMs =
    typeof rawDurationMs === 'number' && Number.isFinite(rawDurationMs) && rawDurationMs >= 0
      ? rawDurationMs
      : undefined;
  const joinedTurn = (!isOwnerMsg && !sysKind && !isIssueClosedEvent && turnId)
    ? cache.turnTraces.get(entityId)
    : undefined;
  const steps = Array.isArray(rowPayload.steps)
    ? rowPayload.steps
    : joinedTurn?.steps;
  const severity =
    readTrimmedStr(rowPayload.severity) ??
    readTrimmedStr(origPayload.severity);
  const closeStatus =
    isIssueClosedEvent
      ? (readTrimmedStr(rowPayload.status) ?? readTrimmedStr(origPayload.status))
      : undefined;
  const msgMetaObj: Record<string, unknown> = {
    ...(isAlertKind ? { kind: 'alert', ...runtimeAlertDetail(rowEvent, rowPayload.detail, rowPayload.reason) } : {}),
    ...(closeStatus ? { status: closeStatus } : {}),
    ...(rowEvent ? { event: rowEvent } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(severity ? { severity } : {}),
    ...(turnId ? { turnId } : {}),
    ...(durationMs !== undefined ? { durationMs } : joinedTurn?.durationMs !== undefined ? { durationMs: joinedTurn.durationMs } : {}),
    ...(steps ? { steps } : {}),
  };
  const msgMeta = Object.keys(msgMetaObj).length > 0 ? msgMetaObj : undefined;
  let receipt: WireReceipt | undefined;
  if (isOwnerMsg && raw.entity_type === 'inbox' && inboxRowForReceipt) {
    const tid = inboxRowForReceipt.target_actor_id === 'root' ? cache.rootId : inboxRowForReceipt.target_actor_id;
    receipt = buildInboxReceipt(inboxRowForReceipt, cache.actors.get(tid), cache.rootId);
  }
  const seenAt =
    raw.entity_type === 'inbox' && inboxRowForReceipt
      ? inboxRowForReceipt.console_seen_at !== null && inboxRowForReceipt.console_seen_at !== undefined
        ? Number(inboxRowForReceipt.console_seen_at)
        : null
      : undefined;
  const signal =
    normalizeOwnerSignal(rowPayload.signal) ??
    normalizeOwnerSignal(origPayload.signal) ??
    undefined;
  return {
    entityId, op: 'upsert', clientMutationId,
    payload: {
      id: entityId,
      ...(feedSeq !== undefined ? { seq: feedSeq } : {}),
      threadId: messageThreadId(issueId, targetActorId, cache.rootId),
      issueId, senderId: effSenderId, senderName,
      role,
      ...(sysKind ? { kind: sysKind } : isIssueClosedEvent ? { kind: 'issue.closed' } : {}), text, createdAt,
      ...(seenAt !== undefined ? { seenAt } : {}),
      ...(signal ? { signal } : {}),
      ...(receipt ? { receipt } : {}),
      ...(clientMutationId ? { clientMutationId } : {}),
      ...(msgMeta ? { meta: msgMeta } : {}),
    },
  };
}

function toCompatSyncActionWithCache(cache: SyncHydrationCache, raw: WireSyncAction): Record<string, unknown> {
  const origPayload = asObj(raw.payload);
  let clientMutationId =
    typeof origPayload.clientMutationId === 'string' && origPayload.clientMutationId
      ? origPayload.clientMutationId
      : undefined;
  const entityType = classifySyncEntityType(raw, origPayload);
  if (!entityType) return makeInternalNoopAction(raw, clientMutationId);

  const hydrated = hydrateSyncPayload(cache, entityType, raw, origPayload);
  if (hydrated.internalNoop) return makeInternalNoopAction(raw, hydrated.clientMutationId ?? clientMutationId);
  clientMutationId = hydrated.clientMutationId ?? clientMutationId;
  return {
    seq: raw.seq, ts: raw.ts, entityType, entityId: hydrated.entityId, op: hydrated.op,
    payload: hydrated.payload,
    ...(clientMutationId ? { clientMutationId } : {}),
  };
}

function materializeSharedSyncProjection(
  entry: SharedSyncProjectionEntry,
  workBasis?: ActorWorkBasisBatch,
): Record<string, unknown> | null {
  if (entry.skipped) return null;
  if (!entry.actor) return entry.value ?? null;
  // Only the actor work basis can vary between readers of the same projection.
  return {
    ...entry.value,
    payload: toCompatActor(entry.actor, entry.actorRuntimeState ?? null, workBasis, entry.actorPayload, entry.actorActiveTurnStartedAt ?? null),
  };
}

function isReleaseCanarySyncAction(raw: WireSyncAction, cache: SyncHydrationCache): boolean {
  if (isReleaseCanaryActorId(raw.entity_id)) return true;
  const origPayload = asObj(raw.payload);
  if (
    isReleaseCanaryActorId(origPayload.actorId) ||
    isReleaseCanaryActorId(origPayload.actor_id) ||
    isReleaseCanaryActorId(origPayload.targetActorId) ||
    isReleaseCanaryActorId(origPayload.target_actor_id) ||
    isReleaseCanaryActorId(origPayload.senderId) ||
    isReleaseCanaryActorId(origPayload.sender_id) ||
    isReleaseCanaryActorId(origPayload.to) ||
    (raw.entity_type === 'actor' && isReleaseCanaryActorId(origPayload.id))
  ) {
    return true;
  }
  if (raw.entity_type === 'inbox') {
    const seqNum = Number.parseInt(raw.entity_id.replace(/^inbox:/, ''), 10);
    const inboxRow = Number.isFinite(seqNum) ? cache.inboxRows.get(seqNum) : undefined;
    if (inboxRow && (isReleaseCanaryActorId(inboxRow.sender_id) || isReleaseCanaryActorId(inboxRow.target_actor_id))) {
      return true;
    }
  } else if (raw.entity_type === 'message') {
    const msgRow = cache.messageRows.get(raw.entity_id);
    if (msgRow && isReleaseCanaryActorId(msgRow.actor_id)) return true;
  }
  return false;
}

export function toCompatSyncActions(
  store: GatewayRoStore,
  actions: readonly WireSyncAction[],
  opts?: CompatOptions,
): Array<Record<string, unknown>> {
  const len = actions.length;
  if (len === 0) return [];
  const expectedDbEpoch = opts?.expectedDbEpoch;
  const readOnly = opts?.readOnly === true;
  const workBasis = opts?.workBasis;
  // Reads `data_version` and validates `expectedDbEpoch` in a single pass
  // before touching or populating the shared projection cache.
  const sharedProjection = getSharedSyncProjectionCache(store, opts);
  const cachedEntries = new Array<SharedSyncProjectionEntry | undefined>(len);
  let uncachedActions: WireSyncAction[] | null = null;
  for (let i = 0; i < len; i += 1) {
    const action = actions[i]!;
    const entry = getSharedSyncProjectionEntry(sharedProjection, action);
    if (entry) {
      cachedEntries[i] = entry;
    } else {
      if (!uncachedActions) uncachedActions = [];
      uncachedActions.push(action);
    }
  }
  if (!uncachedActions) {
    // 100% cache hit: skip SQLite schema pinning and emit directly.
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < len; i += 1) {
      const shared = cachedEntries[i]!;
      if (shared.skipped) continue;
      if (readOnly) {
        if (!shared.actor) {
          if (shared.value) out.push(shared.value);
        } else if (workBasis) {
          const projected = materializeSharedSyncProjection(shared, workBasis);
          if (projected) out.push(projected);
        } else {
          let staticVal = shared.actorStaticValue;
          if (!staticVal) {
            const built = materializeSharedSyncProjection(shared, undefined);
            if (built) {
              staticVal = freezeDeep(built);
              shared.actorStaticValue = staticVal;
            }
          }
          if (staticVal) out.push(staticVal);
        }
      } else {
        const projected = materializeSharedSyncProjection(shared, workBasis);
        if (projected) {
          out.push(shared.actor && workBasis ? projected : cloneForCache(projected));
        }
      }
    }
    return out;
  }

  return withPinnedDbSchema(store.db, () => {
    const normOpts: DeliverablePathNormOptions | undefined = opts?.workPathAliases
      ? { aliases: opts.workPathAliases }
      : undefined;
    const cache = prefetchSyncBatch(store, uncachedActions!, normOpts, sharedProjection);
    if (expectedDbEpoch) {
      const postHydrateEpoch = snapshotSyncEpoch(store);
      if (postHydrateEpoch.dbEpoch !== expectedDbEpoch) {
        throw new SyncEpochChangedError(postHydrateEpoch);
      }
    }
    cache.workBasis = workBasis;
    for (const [id, actor] of cache.actors) sharedProjection.actors.set(id, freezeDeep(actor));
    for (const [id, state] of cache.actorRuntimeStates) sharedProjection.actorRuntimeStates.set(id, freezeDeep(state));
    sharedProjection.expiresAt = Math.min(sharedProjection.expiresAt, cache.expiresAt);
    const emittedIssueIds = readOnly ? null : new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < len; i += 1) {
      const action = actions[i]!;
      const shared = cachedEntries[i];
      if (shared) {
        if (shared.skipped) continue;
        if (readOnly) {
          if (!shared.actor) {
            if (shared.value) out.push(shared.value);
          } else if (workBasis) {
            const projected = materializeSharedSyncProjection(shared, workBasis);
            if (projected) out.push(projected);
          } else {
            let staticVal = shared.actorStaticValue;
            if (!staticVal) {
              const built = materializeSharedSyncProjection(shared, undefined);
              if (built) {
                staticVal = freezeDeep(built);
                shared.actorStaticValue = staticVal;
              }
            }
            if (staticVal) out.push(staticVal);
          }
          continue;
        }
        const projected = materializeSharedSyncProjection(shared, workBasis);
        if (projected) {
          // Actor projections register the returned payload as a WorkBasis
          // target. Keep that identity while Git metadata is resolved. Other
          // payloads are cloned so mutable callers cannot tamper with cache state.
          out.push(shared.actor && workBasis ? projected : cloneForCache(projected));
        }
        continue;
      }
      if (isReleaseCanarySyncAction(action, cache)) {
        storeSharedSyncProjection(sharedProjection, action, { skipped: true });
        continue;
      }
      const projected = toCompatSyncActionWithCache(cache, action);
      const actor = projected.entityType === 'actor' && projected.op === 'upsert'
        ? cache.actors.get(action.entity_id)
        : undefined;
      if (actor) {
        // Only cache the envelope fields for actor actions; `payload` is rebuilt
        // from the frozen actor/runtime inputs when a WorkBasis target is needed.
        const header: Record<string, unknown> = {
          seq: projected.seq,
          ts: projected.ts,
          entityType: projected.entityType,
          entityId: projected.entityId,
          op: projected.op,
          ...(projected.clientMutationId !== undefined ? { clientMutationId: projected.clientMutationId } : {}),
        };
        const actorStaticValue = readOnly && !workBasis ? freezeDeep(projected) : undefined;
        storeSharedSyncProjection(sharedProjection, action, {
          value: header,
          actor,
          actorRuntimeState: cache.actorRuntimeStates.get(actor.id) ?? null,
          actorActiveTurnStartedAt: cache.activeTurnStartedAtByActor.get(actor.id) ?? null,
          actorPayload: asObj(action.payload),
          ...(actorStaticValue ? { actorStaticValue } : {}),
        });
        out.push(workBasis || readOnly ? projected : cloneForCache(projected));
      } else if (readOnly) {
        const frozen = freezeDeep(projected);
        storeSharedSyncProjection(sharedProjection, action, { value: frozen });
        out.push(frozen);
      } else {
        const cachedValue = freezeCacheValue(projected);
        storeSharedSyncProjection(sharedProjection, action, { value: cachedValue });
        if (projected.entityType === 'issue' && projected.op === 'upsert') {
          const issueId = String(projected.entityId);
          if (emittedIssueIds!.has(issueId)) {
            out.push(cloneForCache(projected));
          } else {
            emittedIssueIds!.add(issueId);
            out.push(projected);
          }
        } else {
          out.push(projected);
        }
      }
    }
    return out;
  });
}

export function buildCompatSyncResponse(
  store: GatewayRoStore,
  since: number,
  limit: number,
  opts?: CompatOptions,
): Record<string, unknown> {
  return withPinnedDbSchema(store.db, () => {
    let nextSnapshot = snapshotSyncEpoch(store);
    let lastSnapshot = nextSnapshot;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = nextSnapshot;
      lastSnapshot = snapshot;
      const page = store.getSync(since, limit);
      let actions: Array<Record<string, unknown>>;
      if (page.actions.length === 0) {
        actions = [];
      } else {
        try {
          actions = toCompatSyncActions(store, page.actions, {
            ...opts,
            expectedDbEpoch: snapshot.dbEpoch,
          });
        } catch (error) {
          if (error instanceof SyncEpochChangedError) {
            clearSyncProjectionCache(store);
            nextSnapshot = { epoch: error.oldEpoch, dbEpoch: error.oldDbEpoch };
            continue;
          }
          throw error;
        }
      }
      const minSeq = getSyncMinSeq(store);
      const afterMinSeq = snapshotSyncEpoch(store);
      if (!sameSyncEpoch(snapshot, afterMinSeq)) {
        clearSyncProjectionCache(store);
        nextSnapshot = afterMinSeq;
        continue;
      }
      return {
        ...snapshot,
        minSeq,
        seq: page.seq,
        hasMore: page.hasMore,
        actions,
      };
    }
    clearSyncProjectionCache(store);
    throw new SyncEpochChangedError(lastSnapshot);
  });
}

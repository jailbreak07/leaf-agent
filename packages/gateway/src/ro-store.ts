import path from 'node:path';
import { RuntimeSettingsStore } from './settings-store.ts';
import type { DatabaseSync } from 'node:sqlite';
import {
  AgentsReadOnlyQueries,
  FeedReadOnlyQueries,
  getRoundToolSteps,
  IssuesReadOnlyQueries,
  OverviewReadOnlyQueries,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  extractFileLinksFromText,
  getHumanArtifactsFreshnessToken,
  getHumanArtifactsMutationWatermark,
  getOwnerRailFreshnessToken,
  issueHasDeliverableReferences,
  queryDeliverableOrigin,
  queryHumanEmbeddedArtifacts,
  queryIssueOwnerRequests,
  queryNextScheduledOwnerInboxDeliverAt,
  queryOwnerLeftRail,
  queryPinnedNoteMeta,
  queryPinnedNotesSummary,
  type HumanArtifactKind,
  type HumanArtifactQuery,
  type IssueDeliverableFileInspectSession,
  type IssueDetailOptions,
  type OwnerIssueStateRecord,
  type OwnerRailProjection,
  type OwnerRailQueryOptions,
  type OwnerRailRequestSummary,
  type OwnerSignal,
  type ProjectedIssueListItem,
  type RawInboxRow,
  type ReadOnlyStoreContextOptions,
  type RoAgentListFilter,
  type RoFindHit,
  type RoIssueBatchFilter,
  type RoIssueListFilter,
  type RoPendingUserInboxRow,
  type RoRecordReadView,
  type RoSyncPayload,
  type RoUserInboxMetrics,
  type SearchQueryOptions,
  type WireActor,
  type WireActorRuntimeState,
  type WireFeedDelta,
  type WireFeedHistoryPage,
  type WireFeedItem,
  type WireHumanArtifactItem,
  type WireIssue,
  type WireIssueDetail,
  type WireIssueEvent,
  type WireIssueListResult,
  type WireKeptFile,
  type WireNote,
  type WireReply,
  type WireSyncAction,
  type WireTimer,
  type WorkFileResolveOptions,
} from '../../store/src/index.ts';
import { createDeliverableInspectSession, getDeliverableStatFingerprint, inspectDeliverableMeta } from './deliverables/readers.ts';

export type GatewayRoStoreOptions = ReadOnlyStoreContextOptions & {
  settingsStore?: Pick<RuntimeSettingsStore, 'readAll'>;
  offloadDbSearch?: boolean;
};

export type IssueListFilter = RoIssueListFilter;
export type IssueBatchFilter = RoIssueBatchFilter;
export type IssueListResult = WireIssueListResult;
export type AgentListFilter = RoAgentListFilter;
export type FindHit = RoFindHit;
export type RecordReadView = RoRecordReadView<WireKeptFile>;
export type SyncPayload = RoSyncPayload;
export type PendingUserInboxRow = RoPendingUserInboxRow;
export type UserInboxMetrics = RoUserInboxMetrics;

export type {
  HumanArtifactKind,
  OwnerSignal,
  ProjectedIssueListItem,
  RawInboxRow,
  WireActor,
  WireActorRuntimeState,
  WireFeedDelta,
  WireFeedHistoryPage,
  WireFeedItem,
  WireHumanArtifactItem,
  WireIssue,
  WireIssueDetail,
  WireIssueEvent,
  WireNote,
  WireReply,
  WireSyncAction,
  WireTimer,
};

/**
 * Stateless read-only store facade held directly by @leaf/gateway.
 * Uses node:sqlite `readOnly: true` + direct CAS zstd reads:
 * zero IPC to leaf-kernel, zero write locks, zero event-loop contention.
 */
export class GatewayRoStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly tracesDir: string;
  readonly buildId: string;

  private readonly settings: Pick<RuntimeSettingsStore, 'readAll'>;
  private readonly ctx: ReadOnlyStoreContext;
  private readonly issuesStore: IssuesReadOnlyQueries;
  private readonly feedStore: FeedReadOnlyQueries<WireKeptFile>;
  private readonly searchStore: SearchReadOnlyQueries<WireKeptFile>;
  private readonly overviewStore: OverviewReadOnlyQueries;
  private readonly agentsStore: AgentsReadOnlyQueries;

  constructor(opts: GatewayRoStoreOptions) {
    this.ctx = new ReadOnlyStoreContext({ ...opts, excludeClosedFromUnread: true });
    this.db = this.ctx.db;
    this.dbPath = this.ctx.dbPath;
    this.settings = opts.settingsStore ?? new RuntimeSettingsStore(path.join(path.dirname(this.dbPath), 'settings.json'));
    this.tracesDir = this.ctx.tracesDir;
    this.buildId = this.ctx.buildId;

    this.issuesStore = new IssuesReadOnlyQueries(this.ctx, {
      getStatFingerprint: getDeliverableStatFingerprint,
      inspectMeta: inspectDeliverableMeta,
      createSession: createDeliverableInspectSession,
    });
    this.feedStore = new FeedReadOnlyQueries<WireKeptFile>(this.ctx, extractFileLinksFromText);
    this.searchStore = new SearchReadOnlyQueries<WireKeptFile>(this.ctx, {
      getIssueSummaryById: (idOrNum) => this.issuesStore.getIssueById(idOrNum),
      extractFileLinks: (text) => extractFileLinksFromText(text),
      offloadDbSearch: opts.offloadDbSearch ?? true,
    });
    this.overviewStore = new OverviewReadOnlyQueries(this.ctx);
    this.agentsStore = new AgentsReadOnlyQueries(this.ctx);
  }

  get actorSelectCols(): string { return this.ctx.resolveActorSelectCols(); }
  resolveActorSelectCols(): string { return this.ctx.resolveActorSelectCols(); }
  getDataVersion(): number { return this.ctx.getDataVersion(); }
  getDbEpoch(): string | null { return this.ctx.getDbEpoch(); }
  getLatestInboxSeq(): number { return this.ctx.getLatestInboxSeq(); }
  getLatestFeedSeq(): number { return this.ctx.getLatestFeedSeq(); }
  getRootActorId(): string { return this.ctx.getRootActorId(); }
  getLatestSyncSeq(): number { return this.ctx.getLatestSyncSeq(); }
  getSyncMinSeq(): number { return this.ctx.getSyncMinSeq(); }
  resolveConsoleSeenCol(): 'console_seen_at' | 'drained_at' { return this.ctx.resolveConsoleSeenCol(); }
  getUnreadCutoverAt(): number { return this.ctx.getUnreadCutoverAt(); }
  batchLoadOwnerIssueState(issueIds?: readonly string[]): Map<string, OwnerIssueStateRecord> {
    return this.ctx.batchLoadOwnerIssueState(issueIds);
  }
  queryUnreadInfoByIssue(issueIds?: readonly string[]): {
    latestUnreadSeqs: Map<string, number>;
    unseenDelayedIssues: Set<string>;
  } {
    return this.ctx.queryUnreadInfoByIssue(issueIds);
  }

  getSync(since = 0, limit = 500): SyncPayload {
    return this.agentsStore.getSync(since, limit);
  }

  getDeliverableOrigin(
    askedPath: string,
    opts: { aliases?: Readonly<Record<string, string>>; workFileRoots?: readonly string[] } = {},
  ) {
    return queryDeliverableOrigin(this.ctx, askedPath, opts);
  }

  listHumanEmbeddedArtifacts(
    { aliases, ...query }: HumanArtifactQuery & { aliases?: Readonly<Record<string, string>> } = {},
  ): WireHumanArtifactItem[] {
    return queryHumanEmbeddedArtifacts(this.ctx, {
      ...query,
      normOpts: aliases ? { aliases } : undefined,
    });
  }

  issueHasDeliverableReferences(issueId: string): boolean {
    return issueHasDeliverableReferences(this.ctx.db, issueId);
  }

  getHumanArtifactsMutationWatermark(): string {
    return getHumanArtifactsMutationWatermark(this.ctx.db);
  }

  getHumanArtifactsFreshnessToken(): string {
    return getHumanArtifactsFreshnessToken(this.ctx.db);
  }

  attachTurnSteps(reports: readonly Record<string, unknown>[]): void {
    this.feedStore.attachTurnSteps(reports, true);
  }

  getReportSteps(ref: string) {
    return this.feedStore.getReportSteps(ref);
  }

  getRoundToolSteps(actor: string, round: string) {
    return getRoundToolSteps(this.ctx, actor, round);
  }

  getFeed(
    opts: Parameters<FeedReadOnlyQueries<WireKeptFile>['getFeed']>[0] = {},
  ): WireFeedDelta | WireFeedHistoryPage {
    return this.feedStore.getFeed(opts);
  }

  listIssues(filter: IssueListFilter = {}): IssueListResult {
    return this.issuesStore.listIssues(filter);
  }

  listIssuesByIds(filter: IssueBatchFilter): IssueListResult {
    return this.issuesStore.listIssuesByIds(filter);
  }

  createIssueDetailInspectSession(opts: WorkFileResolveOptions): IssueDeliverableFileInspectSession | undefined {
    return this.issuesStore.createFileInspectSession(opts);
  }

  getOwnerLeftRail(opts: OwnerRailQueryOptions = {}): OwnerRailProjection {
    return queryOwnerLeftRail(this.ctx.db, opts);
  }

  getOwnerRailFreshnessToken(): string {
    return getOwnerRailFreshnessToken(this.ctx.db);
  }

  listIssueOwnerRequests(issueId?: string, opts?: { openOnly?: boolean; nowMs?: number }): OwnerRailRequestSummary[] {
    return queryIssueOwnerRequests(this.ctx.db, issueId, opts);
  }

  getNextScheduledOwnerInboxDeliverAt(nowMs = Date.now(), issueId?: string): number | null {
    return queryNextScheduledOwnerInboxDeliverAt(this.ctx.db, nowMs, issueId);
  }

  getIssueById(idOrNum: string): WireIssue | null {
    return this.issuesStore.getIssueById(idOrNum);
  }

  getIssueDetailFreshnessToken(
    idOrNum: string,
    opts?: IssueDetailOptions,
  ): string {
    return this.issuesStore.getIssueDetailFreshnessToken(idOrNum, opts);
  }

  getCachedIssueDetailToken(
    issueId: string,
    opts?: IssueDetailOptions,
  ): string {
    return this.issuesStore.getCachedIssueDetailToken(issueId, opts);
  }

  getIssueDetail(
    idOrNum: string,
    opts?: IssueDetailOptions,
  ): WireIssueDetail | null {
    const detail = this.issuesStore.getIssueDetail(idOrNum, opts);
    // A CLI reply can precede its step commit. Enrich the returned page after
    // the issue cache, whose revision does not track messages_meta.
    if (detail && (opts?.repliesMode ?? 'full') === 'full') this.feedStore.attachTurnSteps(detail.replies, true);
    return detail;
  }

  getAuthorizedSearchRoots(extraRoots?: readonly string[], env?: NodeJS.ProcessEnv): string[] {
    return this.searchStore.getAuthorizedSearchRoots(extraRoots, env);
  }

  async searchAsync(
    query: string,
    limit = 20,
    scope?: string | null,
    opts?: SearchQueryOptions,
  ): Promise<{ hits: FindHit[]; next: string | null; truncated: boolean; warnings?: string[] }> {
    return (await this.searchStore.searchAsync(query, limit, scope, opts)) as {
      hits: FindHit[];
      next: string | null;
      truncated: boolean;
      warnings?: string[];
    };
  }

  readRecord(
    name: string,
    opts: { from?: number; lines?: string; now?: number; quote?: boolean } = {},
  ): RecordReadView | null {
    return this.searchStore.readRecord(name, opts) as RecordReadView | null;
  }

  getSettings(): Record<string, unknown> {
    return this.settings.readAll();
  }

  listAgents(filter: AgentListFilter = {}) {
    return this.agentsStore.listAgents(filter);
  }

  listActiveActors(filter: AgentListFilter = {}) {
    return this.agentsStore.listActiveActors(filter);
  }

  getAgent(id: string): WireActor | null {
    return this.agentsStore.getAgent(id);
  }

  getAgentDetail(id: string): (WireActor & Record<string, unknown>) | null {
    return this.agentsStore.getAgentDetail(id);
  }

  getInboxRowBySeq(seq: number): WireReply | null {
    return this.feedStore.getInboxRowBySeq(seq);
  }

  listPinnedNotes() {
    return queryPinnedNotesSummary(this.db);
  }

  getPinnedNoteMeta(id: string) {
    return queryPinnedNoteMeta(this.db, id);
  }

  getNoteById(id: string): WireNote | null {
    return this.searchStore.getNoteById(id);
  }

  listTimers(now: number = Date.now()): { timers: WireTimer[] } {
    return this.overviewStore.listTimers(now);
  }

  listAgentRounds(agentId: string, limit: number = 50) { return this.agentsStore.listAgentRounds(agentId, limit); }
  listPendingUserInbox(nowMs = Date.now(), limit = 64, afterSeq = 0): PendingUserInboxRow[] { return this.agentsStore.listPendingUserInbox(nowMs, limit, afterSeq); }
  getUserInboxMetrics(nowMs = Date.now()): UserInboxMetrics { return this.agentsStore.getUserInboxMetrics(nowMs); }
  getLatestInboundConversation(channel: string): string | null { return this.agentsStore.getLatestInboundConversation(channel); }
  getLatestInboundRoute(opts?: {
    refId?: string | null;
    maxSeq?: number | null;
    allowedChannels?: readonly string[] | ReadonlySet<string>;
  }) {
    return this.agentsStore.getLatestInboundRoute(opts);
  }
  getHealth() { return this.agentsStore.getHealth(); }
  close(): void {
    this.searchStore.close();
    this.ctx.close();
  }
}

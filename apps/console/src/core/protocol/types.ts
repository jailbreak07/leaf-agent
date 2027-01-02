import type { UiPrefs, UiSnapshot } from "@leaf/platform/ui-prefs";
export type SkinId = UiPrefs["skin"];
export type ThemeMode = "light" | "dark" | "system";
export type ConnectionStatus = "idle" | "connecting" | "open" | "reconnecting" | "resetting" | "offline" | "auth_required";
export interface AuthState { authenticated: boolean; checked: boolean; reason?: string; }
export interface WireReceipt { failed?: boolean; error?: string | null; replyId?: string; repliedAt?: number | null; deliveredAt?: number | null; wokenAt?: number | null; readAt?: number | null; readerId?: string | null; readerName?: string | null; }
export type ArtifactTabKind = "html" | "md" | "txt" | "csv" | "pdf" | "binary" | "code" | "diff" | "img" | "image" | "video" | "record" | "worker" | "live" | "live_lens";
export type OwnerSignal = "quiet" | "notify" | "needs_decision";
export interface WireArtifactTab {
	producedByActorId?: string;
	id: string; kind: ArtifactTabKind; label: string; title?: string; path?: string; url?: string;
	recordId?: string; actorId?: string; mimeType?: string; sizeBytes?: number; updatedAt?: number; fileMtime?: number; refreshNonce?: number;
}
export interface WireUnsyncedReplyArtifact extends WireArtifactTab { replyId: string; replyAt: number; }
export type ActorRuntimeStateKind = "cooldown" | "at_capacity" | "retrying" | "held" | "waiting" | "queued";
export interface WireActorRuntimeState {
	kind: ActorRuntimeStateKind; nodeId?: string; slotId?: string; reason?: string | null; retryAt?: number | null; attempt?: number | null; maxAttempts?: number | null;
	waitingCount?: number; waitingActors?: ReadonlyArray<{ id: string; name: string; status: string }>; pendingInboxCount?: number; updatedAt: number;
}
export interface WireActor {
	id: string; name: string; kind: "root" | "project" | "worker" | "command" | "external" | "user" | "system";
	status: "idle" | "running" | "waiting" | "paused" | "held" | "stopped" | "exited" | "killed" | "closed" | "error" | "failed";
	parentId?: string | null; projectId?: string | null; model?: string | null; workDir?: string | null; budgetCents?: number | null; spentCents?: number;
	issueId?: string | null; issue_id?: string | null; issueIds?: readonly string[]; delegatedAt?: number | null; activeTurnStartedAt?: number | null; updatedAt: number;
	statusLine?: string | null; holdReason?: string | null; runtimeState?: WireActorRuntimeState | null; meta?: Record<string, unknown>;
}
type CanonicalIssueState = "todo" | "doing" | "done" | "cancelled";
export type IssueState = CanonicalIssueState | "open" | "in_progress" | "blocked" | "closed" | "not_planned";
export interface IssueSession { id: string; role: "lead" | "candidate"; model?: string | null; usedPct?: number; }
export interface IssueSessionEvent { epoch: number; at: number; kind: "handoff" | "promotion" | "fallback"; model?: string | null; }
export interface WireIssueSummary {
	leadActorId?: string | null; leadEpoch?: number;
	issueSessions?: IssueSession[]; sessionEvents?: IssueSessionEvent[];
	id: string; num?: number; title: string; status?: string; state: IssueState; column?: "doing" | "queued" | "done"; priority: number;
	projectId?: string | null; assigneeId?: string | null; parentId?: string | null; createdBy?: string | null;
	participants?: readonly string[];
	deferUntil?: number | null; defer_until?: number | null; createdAt?: number; updatedAt: number; ownerExposedAt?: number | null;
	ownerSignal?: OwnerSignal; owner_signal?: OwnerSignal; notifyAt?: number; notify_at?: number; openRequestCount?: number;
	latestUnreadSeq?: number; lastReadSeq?: number; lastReadAt?: number; manualUnread?: boolean; hasUnseenDelayed?: boolean; flagged?: boolean;
	tabSeenAt?: Record<string, number>; bodyUpdatedAt?: number; dueAt?: number | null; bodyPreview?: string;
	hasArtifacts: boolean; artifactCount: number; artifactTabs?: WireArtifactTab[];
	approvalVersion?: number;
	spendAmount?: number; meta?: Record<string, unknown>; latestReceipt?: WireReceipt | null; sources?: readonly string[]; clientMutationId?: string;
}
export interface WireIssueHistoryItem { id: string; kind: string; actorId?: string | null; summary: string; ts: number; meta?: Record<string, unknown>; }
interface WireOwnerRailRequestSummary { inboxSeq: number; issueId: string; requestNum: number; requestRef: string; senderId: string; summary: string; createdAt: number; resolvedAt: number | null; resolvedReason: "answered" | "obsolete" | "issue_closed" | null; resolvedBy: string | null; resolvedSourceSeq: number | null; }
interface WireOwnerRailCloseSummary { id: number; issueId: string; status: "done" | "cancelled"; summary: string; closedBy: string; inboxSeq: number | null; createdAt: number; }
export interface WireOwnerRailItem {
	id: string; num: number; title: string; status: string; priority: number; projectId: string | null; assigneeId: string | null; deferUntil: number | null; createdBy: string | null;
	createdAt: number; updatedAt: number; ownerExposedAt: number; section: "pending" | "recent"; attentionKind: "needs_reply" | "unread" | null;
	openRequestCount: number; openRequests: readonly WireOwnerRailRequestSummary[]; latestOpenRequestAt: number;
	latestVisibleSeq: number; lastReadSeq: number; lastReadAt: number; manualUnread: boolean; starred: boolean; isUnread: boolean; lastActivityAt: number;
	hasUnreadDeliverable?: boolean;
	latestClose: WireOwnerRailCloseSummary | null; result: string | null;
}
export interface WireOwnerRailCounts { pending: number; pendingNeedsReply: number; pendingUnread: number; recent: number; unread: number; totalExposed: number; }
export interface OwnerRailProjection { pending: readonly WireOwnerRailItem[]; recent: readonly WireOwnerRailItem[]; counts: WireOwnerRailCounts; hasMoreRecent?: boolean; }
export interface WireIssueDetail extends WireIssueSummary {
	body: string; result?: string; latestCloseAt?: number | null; unsyncedReplyArtifacts?: WireUnsyncedReplyArtifact[];
	replies?: WireMessage[]; history?: WireIssueHistoryItem[]; etag?: string;
}
export interface WireIssueDep { id: string; blockerId: string; blockedId: string; kind?: "blocks" | "waits" | "parent"; createdAt?: number; }
export interface WireMessage {
	id: string; seq?: number; threadId: string; issueId?: string | null; senderId?: string | null; senderName?: string;
	role: "user" | "assistant" | "system" | "agent"; kind?: string; text: string; createdAt: number; updatedAt?: number;
	clientMutationId?: string; pending?: boolean; seenAt?: number | null; signal?: OwnerSignal; receipt?: WireReceipt | null;
	artifacts?: WireArtifactTab[]; meta?: Record<string, unknown>;
}
export interface WireFeedItem {
	kind: "user" | "report" | "event"; at: number; text: string; ref: string; from: string; to?: string; turnId?: string; steps?: unknown[]; durationMs?: number;
	about?: string; replyTo?: string; author?: { kind: string; human: boolean }; receipt?: WireReceipt | null; seenAt?: number | null; signal?: OwnerSignal;
	event?: string; detail?: string; alertKind?: string; inboxKind?: string; status?: string; clientMutationId?: string; seq: number;
}
export type SyncEntityType = "issue" | "issueDep" | "actor" | "message";
interface SyncEntityMap { issue: WireIssueSummary; issueDep: WireIssueDep; actor: WireActor; message: WireMessage; }
type SyncUpsertAction<T extends SyncEntityType = SyncEntityType> = { [K in T]: { seq: number; op: "upsert"; entityType: K; entityId: string; payload: SyncEntityMap[K]; clientMutationId?: string; ts?: number } }[T];
interface SyncDeleteAction<T extends SyncEntityType = SyncEntityType> { seq: number; op: "delete"; entityType: T; entityId: string; clientMutationId?: string; ts?: number; }
export type SyncAction<T extends SyncEntityType = SyncEntityType> = SyncUpsertAction<T> | SyncDeleteAction<T>;
export interface BootstrapResponse extends Partial<UiSnapshot> {
	epoch: string; dbEpoch?: string; minSeq: number; seq: number; serverTime: number; build: string;
	managedRuntime?: boolean; managedQuota?: { dailyLimitTokens: number | null; hourlyLimitTokens: number | null; dailyUsedTokens: number; hourlyUsedTokens: number; dayResetTz?: string } | null;
	actors: WireActor[]; openIssues: WireIssueSummary[]; hasOlderIssues?: boolean; issueDeps: WireIssueDep[];
	recentMessages: WireMessage[]; hasOlderMessages?: boolean; unreadRepliesCount?: number; unreadCutoverAt?: number; onboardingDone?: boolean;
}
export interface SyncResponse { epoch: string; dbEpoch?: string; minSeq: number; seq: number; hasMore: boolean; actions: SyncAction[]; }
type LiveEventKind = "thinking" | "token" | "tool_start" | "tool_stdout" | "tool_end" | "status";
export interface LiveEvent { actorId: string; turnId?: string; liveSeq?: number; kind: LiveEventKind; text?: string; toolName?: string; exitCode?: number; meta?: Record<string, unknown>; ts: number; }
interface ApiErrorOptions { status: number; code?: string; details?: unknown; retryAfterMs?: number; }
export class ApiError extends Error {
	readonly status: number; readonly code: string; readonly details?: unknown; readonly retryAfterMs?: number;
	constructor(message: string, opts: ApiErrorOptions) {
		super(message);
		this.name = "ApiError"; this.status = opts.status; this.code = opts.code ?? `http_${opts.status}`;
		this.details = opts.details; this.retryAfterMs = opts.retryAfterMs;
	}
}

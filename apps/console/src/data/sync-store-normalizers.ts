import type { ActorRuntimeStateKind, IssueState, WireActor, WireActorRuntimeState, WireFeedItem, WireIssueSummary, WireMessage } from "../core/protocol/types.ts";
import { displayActorName, isRootActorId, normalizeReceipt, scrubRootName } from "../core/state/actor-label.ts";
import { readStorage, writeStorage } from "../core/state/drafts.ts";
import { isClosedIssue, isIssueClosedKind, issueRecencyAt, normalizeInboxSeq, normalizePriority } from "../core/state/issue-classify.ts";
import { createListeners, definedFields, pickNumber, pickString, positiveInt } from "../core/state/utils.ts";
export { isIssueClosedKind };

const normalizedTag = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
const TURN_SETTLEMENT_EVENTS = new Set("turn.zero_delivery_guard turn.max_steps_reached turn.context_hard_limit_exceeded turn.context_pressure_interrupt".split(" "));
const TURN_TERMINAL_FAILURE_EVENTS = new Set("turn.retry_exhausted runner.runtime.auth_required runner.runtime.halted_fatal runner.engine.halted_fatal runner.actor.auth_held runner.actor.fatal_held runner.actor.failure runner.workspace_budget_blocked".split(" "));
export const isTurnSettlementAlert = (msg: WireMessage): boolean => msg.role === "system" && TURN_SETTLEMENT_EVENTS.has(normalizedTag(msg.meta?.event));
export const isTurnTerminalAlert = (msg: WireMessage): boolean => msg.role === "system" && (isTurnSettlementAlert(msg) || TURN_TERMINAL_FAILURE_EVENTS.has(normalizedTag(msg.meta?.event)) || normalizedTag(msg.kind) === "engine_halt_alert");
export const isNonDiscussionKind = (kind?: string | null): boolean => { const k = normalizedTag(kind); return Boolean(k) && (SYSTEM_ROLES_OR_KINDS.has(k) || isIssueClosedKind(k) || k === "status"); };
export const isOwnerSenderId = (senderId?: string | null, kind?: string | null): boolean => {
	if (normalizedTag(kind) === "user") return true;
	const norm = normalizedTag(senderId);
	return norm === "user" || norm === "owner" || (norm.startsWith("im:") && norm.length > 3);
};

const ISSUE_SEARCH_CACHE = new WeakMap<WireIssueSummary, string>();
const SYSTEM_ROLES_OR_KINDS = new Set("system hook external alert engine_halt_alert system_alert event harness notice cron".split(" "));
const ALERT_ROLES_OR_KINDS = new Set("alert engine_halt_alert system_alert".split(" ")), SYSTEM_SENDER_IDS = new Set("system harness hook external alert cron scheduler".split(" "));
const SYSTEM_EVENT_PREFIX_RE = /^(?:runner\.|turn\.retry_exhausted|engine\.|system\.)/i, RUNTIME_ALERT_TEXT_RE = /^(?:WARN|CRITICAL):\s*Runtime\b/i;
const SYSTEM_SENDER_PREFIX_RE = /^(?:hook|external|ext|system|harness|alert|cron)[:/_-]/i, SYSTEM_NAME_RE = /^(?:hook(?:\s+|:)|\[(?:hook|system|alert|harness|external|cron|notice|event)\]|harness\b|system\b|系统$)/i;
const HOOK_TEXT_RE = /^Hook\s+([a-zA-Z0-9_.:/-]+)\s*\(/i, BRACKET_SYSTEM_TEXT_RE = /^\[(hook|system|alert|harness|external|cron|notice|event)\]/i;
const ENVELOPE_SYSTEM_TEXT_RE = /^<(harness|external|system)-[a-z0-9_-]+>/i, EXPLICIT_ALERT_TEXT_RE = /^(?:System alert|External alert|Harness notice):/i;
const OWNER_NAME_ALIASES = new Set("owner 你 user me".split(" ")), isOwnerAlias = (name?: string | null) => OWNER_NAME_ALIASES.has(normalizedTag(name));

type NoticeTone = "neutral" | "warn" | "danger";
interface MessageSourceInfo { role: WireMessage["role"]; isSystemNotice: boolean; label?: string; tone?: NoticeTone; }

function inferNoticeTone(msg: WireMessage, text: string): NoticeTone {
	const metaLevel = typeof msg.meta?.severity === "string" ? msg.meta.severity : typeof msg.meta?.level === "string" ? msg.meta.level : "";
	const metaEvent = normalizedTag(msg.meta?.event), rawKind = normalizedTag(msg.kind);
	if (rawKind === "engine_halt_alert" || metaEvent === "runner.runtime.halted_fatal" || metaEvent === "runner.engine.halted_fatal") return "danger";
	if (metaEvent === "runner.runtime.auth_required" || metaEvent === "turn.retry_exhausted" || /^WARN:\s*/i.test(text)) return "warn";
	const probe = `${metaLevel} ${text.slice(0, 160)}`.toLowerCase();
	return /\b(?:error|critical|fatal|failed|danger)\b/.test(probe) ? "danger" : /\b(?:warn|warning|alert|degraded)\b/.test(probe) ? "warn" : "neutral";
}

/** Classify untagged hooks and alerts before owner aliases to prevent false user bubbles. */
export function classifyMessageSource(msg: WireMessage): MessageSourceInfo {
	const rawRole = String(msg.role ?? "").trim().toLowerCase(), rawKind = normalizedTag(msg.kind);
	if (isIssueClosedKind(rawKind)) return { role: "system", isSystemNotice: false };
	const metaKind = normalizedTag(msg.meta?.kind), metaSource = normalizedTag(msg.meta?.source), metaType = normalizedTag(msg.meta?.type);
	const isStructuredAlertEvent = SYSTEM_EVENT_PREFIX_RE.test(pickString(msg.meta?.event) ?? ""), isMetaAlertFlag = msg.meta?.alert === true;
	const senderId = (msg.senderId ?? "").trim().toLowerCase(), senderName = (msg.senderName ?? "").trim(), trimmedText = (msg.text ?? "").trimStart();
	const hookMatch = HOOK_TEXT_RE.exec(trimmedText), bracketMatch = BRACKET_SYSTEM_TEXT_RE.exec(trimmedText), envelopeMatch = ENVELOPE_SYSTEM_TEXT_RE.exec(trimmedText);
	const explicitAlertMatch = EXPLICIT_ALERT_TEXT_RE.test(trimmedText), runtimeAlertTextMatch = RUNTIME_ALERT_TEXT_RE.test(trimmedText);
	const tags = [rawRole, rawKind, metaKind, metaSource, metaType];
	const isSystemNotice = tags.some((t) => SYSTEM_ROLES_OR_KINDS.has(t)) || isStructuredAlertEvent || isMetaAlertFlag
		|| SYSTEM_SENDER_IDS.has(senderId) || SYSTEM_SENDER_PREFIX_RE.test(senderId) || SYSTEM_NAME_RE.test(senderName)
		|| Boolean(hookMatch || bracketMatch || envelopeMatch || explicitAlertMatch || runtimeAlertTextMatch);

	if (isSystemNotice) {
		const nonOwnerName = isOwnerAlias(senderName) ? "" : senderName, bracketTag = bracketMatch?.[1]?.toLowerCase();
		const isHook = Boolean(hookMatch) || tags.slice(0, 4).includes("hook") || /^hook(?:$|:|-)/.test(senderId) || bracketTag === "hook";
		const isExternal = tags.slice(0, 4).includes("external") || /^(?:external(?:$|:)|ext:)/.test(senderId) || bracketTag === "external" || envelopeMatch?.[1]?.toLowerCase() === "external";
		const isAlert = [rawRole, rawKind, metaKind, metaType].some((t) => ALERT_ROLES_OR_KINDS.has(t)) || isStructuredAlertEvent || isMetaAlertFlag || /^alert(?:$|:)/.test(senderId) || bracketTag === "alert" || explicitAlertMatch || runtimeAlertTextMatch;
		const useGenericAlertLabel = isAlert && (!nonOwnerName || SYSTEM_NAME_RE.test(nonOwnerName) || isStructuredAlertEvent || runtimeAlertTextMatch || ALERT_ROLES_OR_KINDS.has(rawKind) || ALERT_ROLES_OR_KINDS.has(metaKind));
		const label = hookMatch?.[1] ? `Hook · ${hookMatch[1]}` : isHook ? (nonOwnerName ? (nonOwnerName.toLowerCase().startsWith("hook") ? nonOwnerName : `Hook · ${nonOwnerName}`) : "Hook 通知") : isExternal ? (nonOwnerName || "外部通知") : isAlert ? (useGenericAlertLabel ? "系统告警" : nonOwnerName) : (nonOwnerName || "系统通知");
		return { role: "system", isSystemNotice: true, label, tone: inferNoticeTone(msg, trimmedText) };
	}
	if (rawRole === "user" || senderId === "user" || senderId.startsWith("im:")) return { role: "user", isSystemNotice: false };
	return { role: rawRole === "assistant" ? "assistant" : "agent", isSystemNotice: false };
}

/** `undefined` = field omitted (keep previous), `null` = explicit clear, otherwise trimmed `Ixxxx`. */
function normalizeActorIssueId(raw: unknown): string | null | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") return null;
	const t = raw.trim();
	return t ? (/^i\d+$/i.test(t) ? t.toUpperCase() : t) : null;
}

const RUNTIME_STATE_KINDS = new Set("cooldown at_capacity retrying held waiting queued".split(" ") as ActorRuntimeStateKind[]);
const TERMINAL_ACTOR_STATUS_SET = new Set("exited killed closed".split(" ")), SNAKE_ACTOR_KEYS = ["issue_id", "status_line", "hold_reason", "delegated_at"] as const;

export function parseActorRuntimeState(raw: unknown, fallbackTs = Date.now()): WireActorRuntimeState | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>, kind = normalizedTag(r.kind) as ActorRuntimeStateKind;
	if (!kind || !RUNTIME_STATE_KINDS.has(kind)) return null;
	const waitingActors = Array.isArray(r.waitingActors)
		? r.waitingActors.filter((x): x is { id: string; name?: string; status?: string } => Boolean(x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string"))
			.map((x) => ({ id: x.id, name: displayActorName(typeof x.name === "string" ? x.name : "", x.id), status: typeof x.status === "string" ? x.status : "running" }))
		: undefined;
	return {
		kind, ...definedFields({ nodeId: pickString(r.nodeId), slotId: pickString(r.slotId), reason: pickString(r.reason), retryAt: pickNumber(r.retryAt), attempt: pickNumber(r.attempt), maxAttempts: pickNumber(r.maxAttempts), waitingCount: positiveInt(r.waitingCount), pendingInboxCount: positiveInt(r.pendingInboxCount) }),
		...(waitingActors?.length ? { waitingActors } : {}), updatedAt: pickNumber(r.updatedAt) ?? fallbackTs,
	};
}

const normalizeDelegatedAt = (raw: unknown): number | null | undefined => (raw === undefined ? undefined : (positiveInt(raw) ?? null));

/** Public display names only: the internal root-orchestrator vocabulary never reaches a rendered label. */
export function normalizeActor(actor: WireActor): WireActor {
	const name = displayActorName(actor.name, actor.id) || actor.id;
	const rec = actor as WireActor & { status_line?: unknown; hold_reason?: unknown; delegated_at?: unknown };
	const hasSnake = SNAKE_ACTOR_KEYS.some((k) => Object.hasOwn(rec, k));
	const issueId = normalizeActorIssueId(actor.issueId !== undefined ? actor.issueId : rec.issue_id);
	const delegatedAt = normalizeDelegatedAt(actor.delegatedAt !== undefined ? actor.delegatedAt : rec.delegated_at);
	const statusLine = actor.statusLine !== undefined ? actor.statusLine : (typeof rec.status_line === "string" ? rec.status_line : undefined);
	const holdReason = actor.holdReason !== undefined ? actor.holdReason : (typeof rec.hold_reason === "string" ? rec.hold_reason : undefined);
	const hasRuntimeState = Object.hasOwn(actor, "runtimeState");
	const runtimeState = hasRuntimeState ? parseActorRuntimeState(actor.runtimeState, actor.updatedAt || Date.now()) : undefined;
	if (!hasSnake && name === actor.name && issueId === actor.issueId && delegatedAt === actor.delegatedAt && statusLine === actor.statusLine && holdReason === actor.holdReason && (!hasRuntimeState || runtimeState === actor.runtimeState)) return actor;
	const next = { ...rec, name };
	for (const key of SNAKE_ACTOR_KEYS) delete next[key];
	if (issueId === undefined) delete next.issueId; else next.issueId = issueId;
	if (delegatedAt === undefined) delete next.delegatedAt; else next.delegatedAt = delegatedAt;
	return Object.assign(next, definedFields({ statusLine, holdReason, runtimeState }));
}

/** Merges actor upsert: preserves omitted `issueId`, preserves `delegatedAt` on same issue, clears transient `runtimeState` on running/terminal. */
export function mergeActorUpsert(prev: WireActor | undefined, incoming: WireActor): WireActor {
	const next = normalizeActor(incoming), issueId = next.issueId !== undefined ? next.issueId : prev?.issueId;
	const hasExplicitDelegated = Object.hasOwn(incoming, "delegatedAt") || Object.hasOwn(incoming, "delegated_at");
	const delegatedAt = hasExplicitDelegated ? next.delegatedAt : (issueId && issueId === prev?.issueId ? prev?.delegatedAt : undefined);
	const hasExplicitRt = Object.hasOwn(incoming, "runtimeState"), clearRt = next.status === "running" || TERMINAL_ACTOR_STATUS_SET.has(next.status);
	const runtimeState = hasExplicitRt ? next.runtimeState : clearRt ? null : (prev && prev.status === next.status ? prev.runtimeState : null);
	if (issueId === next.issueId && delegatedAt === next.delegatedAt && runtimeState === next.runtimeState) return next;
	return { ...next, ...(issueId !== undefined ? { issueId } : {}), ...(delegatedAt !== undefined ? { delegatedAt } : {}), runtimeState: runtimeState ?? null };
}

const FLAGGED_ISSUES_KEY = "leaf.pref.flaggedIssues", flagBus = createListeners();
let flaggedCache: { raw: string | null; ids: ReadonlySet<string> } = { raw: null, ids: new Set() };
export function readFlaggedIssueIds(): ReadonlySet<string> {
	const raw = readStorage(FLAGGED_ISSUES_KEY);
	if (raw === flaggedCache.raw) return flaggedCache.ids;
	let ids = new Set<string>();
	try { const p = raw ? JSON.parse(raw) : null; if (Array.isArray(p)) ids = new Set(p.filter((v): v is string => typeof v === "string" && v.length > 0)); } catch { /* ignore */ }
	return (flaggedCache = { raw, ids }).ids;
}
export function writeIssueFlagged(issueId: string, flagged: boolean): boolean {
	const ids = new Set(readFlaggedIssueIds()), prev = ids.has(issueId);
	if (flagged) ids.add(issueId); else ids.delete(issueId);
	const nextRaw = ids.size > 0 ? JSON.stringify([...ids]) : "";
	writeStorage(FLAGGED_ISSUES_KEY, nextRaw);
	flaggedCache = { raw: nextRaw || null, ids };
	flagBus.emit();
	return prev;
}
export const subscribeFlaggedIssues = flagBus.subscribe;

const normOptSeq = (v: number | undefined) => (v !== undefined ? normalizeInboxSeq(v) : undefined);

export function normalizeIssue(issue: WireIssueSummary): WireIssueSummary {
	const title = scrubRootName(issue.title ?? ""), bodyPreview = issue.bodyPreview === undefined ? undefined : scrubRootName(issue.bodyPreview);
	const latestReceipt = normalizeReceipt(issue.latestReceipt) ?? null, ownerSignal = issue.ownerSignal ?? issue.owner_signal;
	const notifyAt = issue.notifyAt ?? issue.notify_at, rawFlag = issue.flagged ?? (issue as { starred?: boolean }).starred;
	const flagged = typeof rawFlag === "boolean" ? rawFlag : (readFlaggedIssueIds().has(issue.id) ? true : undefined);
	const lastReadSeq = normOptSeq(issue.lastReadSeq), latestUnreadSeq = normOptSeq(issue.latestUnreadSeq);
	const sameOwner = ownerSignal === issue.ownerSignal && notifyAt === issue.notifyAt && flagged === issue.flagged && lastReadSeq === issue.lastReadSeq && latestUnreadSeq === issue.latestUnreadSeq;
	return title === issue.title && bodyPreview === issue.bodyPreview && latestReceipt === (issue.latestReceipt ?? null) && sameOwner
		? issue : { ...issue, title, bodyPreview, latestReceipt, ...(ownerSignal ? { ownerSignal } : {}), ...definedFields({ notifyAt, flagged, lastReadSeq, latestUnreadSeq }) };
}

function mergeTabSeenAt(base: Record<string, number> | undefined, incoming: Record<string, number> | undefined, truncPositive = false): Record<string, number> | undefined {
	if (!incoming) return base;
	const out: Record<string, number> = { ...(base ?? {}) };
	for (const [k, ts] of Object.entries(incoming)) { const n = truncPositive ? positiveInt(ts) : pickNumber(ts); if (k && n !== undefined) out[k] = Math.max(out[k] ?? 0, n); }
	return out;
}

export function mergeIssueUpsert(prev: WireIssueSummary | undefined, incoming: WireIssueSummary): WireIssueSummary {
	const next = normalizeIssue(incoming);
	if (!prev) return next;
	const mergedTabSeenAt = mergeTabSeenAt(next.tabSeenAt, prev.tabSeenAt);
	const prevReadSeq = normalizeInboxSeq(prev.lastReadSeq ?? 0), nextReadSeq = normOptSeq(next.lastReadSeq) ?? 0;
	const prevReadAt = prev.lastReadAt ?? 0, nextReadAt = next.lastReadAt ?? 0;
	const lastReadSeq = prev.lastReadSeq !== undefined || next.lastReadSeq !== undefined ? Math.max(prevReadSeq, nextReadSeq) : undefined;
	const lastReadAt = prev.lastReadAt !== undefined || next.lastReadAt !== undefined ? Math.max(prevReadAt, nextReadAt) : undefined;
	const closed = isClosedIssue(next), prevUnread = normOptSeq(prev.latestUnreadSeq), nextUnread = normOptSeq(next.latestUnreadSeq);
	const latestUnreadSeq = closed ? nextUnread : prevUnread !== undefined || nextUnread !== undefined ? Math.max(prevUnread ?? 0, nextUnread ?? 0) : undefined;
	const notifyAt = Math.max(prev.notifyAt ?? prev.notify_at ?? 0, next.notifyAt ?? next.notify_at ?? 0);
	const advancedRead = nextReadSeq > prevReadSeq || (nextReadAt > prevReadAt && (notifyAt === 0 || nextReadAt >= notifyAt));
	const hasUnseenDelayed = closed ? undefined : next.hasUnseenDelayed !== undefined ? next.hasUnseenDelayed : prev.hasUnseenDelayed === true && !advancedRead ? true : undefined;
	const manualUnread = next.manualUnread === undefined ? prev.manualUnread : next.manualUnread, flagged = next.flagged === undefined ? prev.flagged : next.flagged;
	if (lastReadSeq === next.lastReadSeq && lastReadAt === next.lastReadAt && latestUnreadSeq === next.latestUnreadSeq && hasUnseenDelayed === next.hasUnseenDelayed && manualUnread === next.manualUnread && flagged === next.flagged && mergedTabSeenAt === next.tabSeenAt) return next;
	return { ...next, ...definedFields({ lastReadSeq, lastReadAt, latestUnreadSeq, hasUnseenDelayed, manualUnread, flagged, tabSeenAt: mergedTabSeenAt || undefined }) };
}

export function normalizeIncomingMessage(raw: WireMessage): WireMessage {
	const cleanName = raw.senderName ? displayActorName(raw.senderName, raw.senderId) : raw.senderName;
	const cleanText = scrubRootName(raw.text ?? ""), cleanReceipt = normalizeReceipt(raw.receipt);
	const rawIssueId = typeof raw.issueId === "string" ? raw.issueId.trim() : raw.issueId;
	const cleanIssueId = typeof rawIssueId === "string" ? (/^i\d+$/i.test(rawIssueId) ? rawIssueId.toUpperCase() : (rawIssueId || null)) : rawIssueId;
	const rawThreadId = typeof raw.threadId === "string" ? raw.threadId.trim() : raw.threadId;
	const cleanThreadId = typeof rawThreadId === "string" && /^issue:i\d+$/i.test(rawThreadId) ? `issue:${rawThreadId.slice(6).toUpperCase()}` : raw.threadId;
	const msg = cleanName === raw.senderName && cleanText === raw.text && cleanReceipt === raw.receipt && cleanIssueId === raw.issueId && cleanThreadId === raw.threadId
		? raw : { ...raw, senderName: cleanName, text: cleanText, ...(cleanIssueId !== raw.issueId ? { issueId: cleanIssueId } : {}), ...(cleanThreadId !== raw.threadId ? { threadId: cleanThreadId } : {}), ...(cleanReceipt !== undefined ? { receipt: cleanReceipt } : {}) };
	if (isIssueClosedKind(msg.kind)) return msg.role === "system" ? msg : { ...msg, role: "system" };
	const info = classifyMessageSource(msg);
	if (info.isSystemNotice && (msg.role !== "system" || isOwnerAlias(msg.senderName))) return { ...msg, role: "system", senderName: info.label ?? "系统通知" };
	if (info.role === "user" && (msg.role !== "user" || (msg.senderId ?? "").trim().toLowerCase().startsWith("im:"))) return { ...msg, role: "user", senderId: "user", senderName: "Owner" };
	return msg;
}

function getIssueSearchText(issue: WireIssueSummary): string {
	const cached = ISSUE_SEARCH_CACHE.get(issue);
	if (cached !== undefined) return cached;
	const text = `${issue.id} ${issue.title} ${issue.bodyPreview ?? ""} ${issue.projectId ?? ""} ${issue.assigneeId ?? ""}`.toLowerCase();
	ISSUE_SEARCH_CACHE.set(issue, text);
	return text;
}

export interface IssueFilterOptions { state?: IssueState | "all" | "open_only"; projectId?: string | null; assigneeId?: string | null; hasArtifacts?: boolean; query?: string; }
export function filterIssueList(source: Iterable<WireIssueSummary>, opts: IssueFilterOptions = {}): WireIssueSummary[] {
	const query = (opts.query?.trim().toLowerCase() ?? "").replace(/^#(?=i\d+$)/, ""), out: WireIssueSummary[] = [];
	for (const issue of source) {
		if (opts.state && opts.state !== "all" && opts.state !== "open_only" && issue.state !== opts.state) continue;
		if ((opts.projectId !== undefined && issue.projectId !== opts.projectId) || (opts.assigneeId !== undefined && issue.assigneeId !== opts.assigneeId)) continue;
		if ((opts.hasArtifacts !== undefined && issue.hasArtifacts !== opts.hasArtifacts) || (query && !getIssueSearchText(issue).includes(query))) continue;
		out.push(issue);
	}
	return out;
}

export function sortIssues(issues: Iterable<WireIssueSummary>) {
	const nextOpen: WireIssueSummary[] = [], nextClosed: WireIssueSummary[] = [];
	for (const issue of issues) (isClosedIssue(issue) ? nextClosed : nextOpen).push(issue);
	nextOpen.sort((a, b) => normalizePriority(a.priority) - normalizePriority(b.priority) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
	nextClosed.sort((a, b) => issueRecencyAt(b) - issueRecencyAt(a) || a.id.localeCompare(b.id));
	return { nextOpen, nextClosed };
}

export function feedItemToWireMessage(item: WireFeedItem, actors: ReadonlyMap<string, WireActor>): WireMessage {
	const rawText = typeof item.text === "string" ? item.text : "";
	const isIssueClosed = isIssueClosedKind(item.inboxKind) || isIssueClosedKind(item.kind), isEvent = !isIssueClosed && item.kind === "event";
	const authorKind = item.author?.kind, isAlertEvent = isEvent && (authorKind === "alert" || Boolean(item.alertKind) || Boolean(item.event && SYSTEM_EVENT_PREFIX_RE.test(item.event)));
	const rawSenderId = item.from || (item.kind === "user" ? "user" : "root"), isOwnerSender = isOwnerSenderId(rawSenderId);
	const isOwnerMsg = !isEvent && !isIssueClosed && (item.kind === "user" || isOwnerSender);
	const senderId = isEvent ? (authorKind === "hook" || authorKind === "external" || authorKind === "alert" ? authorKind : isAlertEvent ? "alert" : "system") : isOwnerMsg ? "user" : rawSenderId;
	const senderName = senderId === "hook" ? "Hook" : senderId === "external" ? "External" : senderId === "alert" || senderId === "system" ? "System" : (isOwnerMsg || (isIssueClosed && isOwnerSender)) ? "Owner" : (actors.get(senderId)?.name ?? senderId);
	const role: WireMessage["role"] = (isEvent || isIssueClosed) ? "system" : isOwnerMsg ? "user" : isRootActorId(senderId) ? "assistant" : "agent";
	const closeStatus = isIssueClosed && typeof item.status === "string" && item.status.trim() ? item.status.trim() : undefined;
	const metaObj = definedFields({ kind: isEvent ? senderId : undefined, status: closeStatus, detail: item.detail || undefined, event: item.event || undefined, replyTo: item.replyTo || undefined, turnId: item.turnId || undefined, steps: item.steps?.length ? item.steps : undefined, durationMs: item.durationMs });
	// /api/feed carries the inbox recipient instead of the threadId used by bootstrap and sync.
	const target = item.ref?.startsWith("inbox:") ? item.to : undefined, isBranch = target && target !== "user" && !isRootActorId(target) && actors.get(target)?.kind !== "root";
	return {
		id: item.ref || `feed-${item.seq}`, seq: item.seq, threadId: item.about || (isBranch ? `actor:${target}` : "main"), issueId: item.about ?? null,
		senderId, senderName, role, ...(isAlertEvent ? { kind: "alert" } : isIssueClosed ? { kind: "issue.closed" } : {}), ...(Object.keys(metaObj).length > 0 ? { meta: metaObj } : {}),
		text: rawText, createdAt: Number(item.at ?? 0), ...definedFields({ seenAt: item.seenAt, signal: item.signal || undefined, receipt: item.receipt || undefined, clientMutationId: item.clientMutationId || undefined }),
	};
}

export function minPositiveSeq(messages: Iterable<{ seq?: number }>, min: number | null = null): number | null {
	for (const { seq } of messages) if (typeof seq === "number" && Number.isFinite(seq) && seq > 0 && (min === null || seq < min)) min = seq;
	return min;
}

export interface IssueOwnerStatePatch extends Pick<WireIssueSummary, "lastReadSeq" | "lastReadAt" | "manualUnread" | "flagged" | "ownerSignal" | "latestUnreadSeq" | "hasUnseenDelayed"> { tabSeen?: WireIssueSummary["tabSeenAt"]; }
const OWNER_SIGNAL_RANK: Record<string, number> = { quiet: 0, notify: 1, needs_decision: 2 };

export function applyIssueOwnerStatePatch(cur: WireIssueSummary, patch: IssueOwnerStatePatch): WireIssueSummary {
	const nextTabSeenAt = mergeTabSeenAt(cur.tabSeenAt, patch.tabSeen, true);
	const prevLastReadSeq = normalizeInboxSeq(cur.lastReadSeq ?? 0), curLatestUnread = normalizeInboxSeq(cur.latestUnreadSeq ?? 0);
	const patchSeq = normOptSeq(patch.lastReadSeq), nextLastReadSeq = patchSeq !== undefined ? Math.max(prevLastReadSeq, patchSeq) : prevLastReadSeq;
	const patchBeforeNotify = patch.lastReadAt !== undefined && (cur.notifyAt ?? 0) > 0 && Math.trunc(patch.lastReadAt) < (cur.notifyAt ?? 0);
	const patchStale = curLatestUnread > nextLastReadSeq || patchBeforeNotify, curSignal = cur.ownerSignal ?? cur.owner_signal;
	const nextOwnerSignal = patch.ownerSignal !== undefined && (!patchStale || (OWNER_SIGNAL_RANK[patch.ownerSignal] ?? 0) >= (OWNER_SIGNAL_RANK[curSignal ?? ""] ?? -1)) ? patch.ownerSignal : undefined;
	const nextLatestUnreadSeq = patch.latestUnreadSeq !== undefined ? (patchStale ? Math.max(curLatestUnread, normalizeInboxSeq(patch.latestUnreadSeq)) : normalizeInboxSeq(patch.latestUnreadSeq)) : undefined;
	const clearedDelayed = patchSeq !== undefined && !patchBeforeNotify && ((curLatestUnread > 0 && patchSeq === curLatestUnread) || (patchSeq > prevLastReadSeq && patchSeq >= curLatestUnread));
	const nextHasUnseenDelayed = patch.hasUnseenDelayed === undefined ? (!patchStale && clearedDelayed ? false : undefined) : patchStale && patch.hasUnseenDelayed === false ? cur.hasUnseenDelayed : patch.hasUnseenDelayed;
	return {
		...cur, lastReadSeq: nextLastReadSeq, lastReadAt: patch.lastReadAt !== undefined ? Math.max(cur.lastReadAt ?? 0, Math.trunc(patch.lastReadAt)) : (cur.lastReadAt ?? 0),
		manualUnread: patch.manualUnread !== undefined ? patch.manualUnread : (cur.manualUnread ?? false),
		...(nextOwnerSignal !== undefined ? { ownerSignal: nextOwnerSignal, ...(cur.owner_signal !== undefined ? { owner_signal: nextOwnerSignal } : {}) } : {}),
		...definedFields({ latestUnreadSeq: nextLatestUnreadSeq, hasUnseenDelayed: nextHasUnseenDelayed, flagged: patch.flagged, tabSeenAt: nextTabSeenAt || undefined }),
	};
}

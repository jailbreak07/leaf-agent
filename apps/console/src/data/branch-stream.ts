import type { TurnTrace, TurnTraceStep } from "../core/state/live-turn.ts";
import { computeSummary } from "../core/state/turn-trace-format.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, type WireActor } from "../core/protocol/types.ts";
import { actorMatchesIssue, scrubRootName } from "../core/state/actor-label.ts";
import { subscribeByKey, asRecord, errorMessage, isAbortError, pickNumber, pickString } from "../core/state/utils.ts";
import { apiFetch } from "./api.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";
import { normalizeActor } from "./sync-store-normalizers.ts";
import { syncStore, useActors, useSyncSlice, type SyncStore } from "./sync-store.ts";

export type BranchEntry = { kind: "message"; id: string; at: number; from: string; text: string; mail?: "delegate" | "followup" | "report" } | { kind: "tool"; turnId?: string; id: string; at: number; summary: string; ok: boolean; stepsRef?: string };
export function buildBranchToolTrace(steps: readonly { id: string; at: number; summary: string; ok: boolean }[], key: string, stepsRef?: string): TurnTrace {
	const traceSteps: TurnTraceStep[] = steps.map((s) => ({ id: s.id, kind: "tool", text: s.summary, status: s.ok ? "done" : "error", ts: s.at }));
	const startedAt = steps[0]?.at ?? 0, updatedAt = steps[steps.length - 1]?.at ?? startedAt;
	const stepSummary = stepsRef
		? { ref: stepsRef, count: traceSteps.length, failedCount: traceSteps.filter((step) => step.status === "error").length }
		: undefined;
	return { id: key, issueId: null, status: "completed", live: false, startedAt, updatedAt, steps: traceSteps,
		...(stepSummary ? { stepSummary } : {}), latestSummary: computeSummary(traceSteps), streamedTokens: "" };
}

interface RawBranchMessage { inboxKind?: unknown; ref?: unknown; from?: unknown; at?: unknown; text?: unknown; }
interface RawRound { id?: unknown; at?: unknown; stepsRef?: unknown; reply?: RawBranchMessage; trigger?: { messages?: RawBranchMessage[] }; actions?: Array<{ turnId?: unknown; at?: unknown; ref?: unknown; kind?: unknown; gist?: unknown; summary?: unknown; ok?: unknown }>; }
const BRANCH_ROUNDS_LIMIT = 80, MAX_BRANCH_ROUNDS = 500;
const branchOrder = new Intl.Collator("en", { numeric: true });
/** Flattens rounds into one chronological stream of real messages and tool steps (empty rounds dropped). */
function parseBranchRounds(raw: unknown, limit = BRANCH_ROUNDS_LIMIT): { entries: BranchEntry[]; truncated: boolean } {
	const rec = asRecord(raw), rounds = rec?.rounds as RawRound[] | undefined;
	if (!Array.isArray(rounds)) return { entries: [], truncated: false };
	const out: BranchEntry[] = [], seen = new Set<string>();
	const addMessages = (messages: RawBranchMessage[], at: number, roundId: number) => {
		for (const msg of messages) {
			const text = pickString(msg.text), id = pickString(msg.ref) ?? `m-${roundId}-${out.length}`;
			if (!text || seen.has(id)) continue;
			seen.add(id);
			const from = pickString(msg.from) ?? "system";
			const mail = !msg.inboxKind ? undefined : from === rec?.agent ? "report"
				: msg.inboxKind === "delegate" || msg.inboxKind === "goal" ? "delegate" : "followup";
			out.push({ kind: "message", id, at: pickNumber(msg.at) ?? at, from, text: scrubRootName(text), mail });
		}
	};
	if (Array.isArray(rec?.workerMessages)) addMessages(rec.workerMessages, 0, 0);
	if (Array.isArray(rec?.directMessages)) addMessages(rec.directMessages, 0, 0);
	for (const round of rounds) {
		const at = pickNumber(round.at) ?? 0, roundId = pickNumber(round.id) ?? 0;
		addMessages(round.trigger?.messages ?? [], at, roundId);
		if (round.reply) addMessages([round.reply], at, roundId);
		for (const act of round.actions ?? []) {
			const summary = pickString(act.gist, act.summary), id = pickString(act.ref) ?? `t-${roundId}-${out.length}`;
			if (!summary || seen.has(id)) continue;
			seen.add(id);
			out.push({ kind: "tool", id, at: pickNumber(act.at) ?? at, turnId: pickString(act.turnId), summary: scrubRootName(summary), ok: act.ok !== false, stepsRef: pickString(round.stepsRef) });
		}
	}
	// A boundary commit can stamp the input, tool steps and answer in the same millisecond.
	const position = (e: BranchEntry) => e.kind === "tool" ? 1 : e.from === "user" || (e.mail && e.mail !== "report") ? 0 : 2;
	out.sort((a, b) => a.at - b.at || position(a) - position(b) || branchOrder.compare(a.id, b.id));
	return { entries: out, truncated: typeof rec?.more === "boolean" ? rec.more : rounds.length >= limit };
}
interface BranchStreamState { entries: readonly BranchEntry[]; loading: boolean; error: string | null; truncated: boolean; fetchSeq: number; }
interface BranchDispatchNotice { id: string; actorId: string; at: number; text: string; }
const branchDispatchListeners = new Map<string, Set<(msg: BranchDispatchNotice) => void>>();
/** Subscribes a mounted BranchConversation to out-of-band sends (e.g. QuickDispatchModal). */
export const subscribeBranchDispatches = (actorId: string, fn: (msg: BranchDispatchNotice) => void): (() => void) => subscribeByKey(branchDispatchListeners, actorId, fn);
export const emitBranchDispatch = (msg: BranchDispatchNotice): void => { for (const fn of [...(branchDispatchListeners.get(msg.actorId) ?? [])]) { try { fn(msg); } catch { /* isolate */ } } };
/** Loads a branch's conversation & execution stream; re-fetches when `version` changes or `rounds:<id>` is invalidated. */
export function useBranchStream(actorId: string | null, version: string | number | undefined, cache: ColdCache = coldCache) {
	const key = actorId ? `rounds:${actorId}` : "";
	// The rounds API exposes a bounded tail, not a cursor. Grow it only on demand.
	const [windowSize, setWindowSize] = useState({ key, limit: BRANCH_ROUNDS_LIMIT });
	const limit = windowSize.key === key ? windowSize.limit : BRANCH_ROUNDS_LIMIT;
	const [invSeq, setInvSeq] = useState(0);
	const [state, setState] = useState<{ key: string; data: BranchStreamState }>(() => {
		const cached = key ? cache.peek(key) : undefined;
		return { key, data: { ...parseBranchRounds(cached), loading: Boolean(key) && !cached, error: null, fetchSeq: 0 } };
	});
	useEffect(() => (key ? cache.subscribe(key, () => { if (cache.peek(key) === undefined) setInvSeq((n) => n + 1); }) : undefined), [cache, key]);
	useEffect(() => {
		if (!actorId) return;
		const controller = new AbortController(), cached = cache.peek(key), initial = parseBranchRounds(cached);
		const effectiveVersion = `${version ?? ""}#${invSeq}:${limit}`;
		setState((prev) => (prev.key === key && !cached && prev.data.entries.length > 0
			? { key, data: { ...prev.data, error: null } }
			: { key, data: { ...initial, loading: !cached || limit > BRANCH_ROUNDS_LIMIT, error: null, fetchSeq: prev.key === key ? prev.data.fetchSeq : 0 } }));
		cache.fetchJson<unknown>(key, `/api/agents/${encodeURIComponent(actorId)}/rounds?limit=${limit}`, { signal: controller.signal, version: effectiveVersion })
			.then((data) => { if (controller.signal.aborted) return; setState((prev) => ({ key, data: { ...parseBranchRounds(data, limit), loading: false, error: null, fetchSeq: (prev.key === key ? prev.data.fetchSeq : 0) + 1 } })); })
			.catch((err: unknown) => { if (controller.signal.aborted || isAbortError(err)) return; setState((prev) => ({ key, data: { ...(prev.key === key && prev.data.entries.length > 0 ? prev.data : { ...initial, fetchSeq: prev.key === key ? prev.data.fetchSeq : 0 }), loading: false, error: errorMessage(err, "加载失败") } })); });
		return () => controller.abort();
	}, [actorId, key, version, invSeq, cache, limit]);
	const data = state.key === key ? state.data : { entries: [], loading: Boolean(key), error: null, truncated: false, fetchSeq: 0 };
	const loadOlder = data.truncated && limit < MAX_BRANCH_ROUNDS && !data.loading && !data.error
		? () => setWindowSize({ key, limit: Math.min(limit * 2, MAX_BRANCH_ROUNDS) }) : undefined;
	return { ...data, loadOlder };
}

const VALID_ACTOR_STATUS = new Set(["running", "waiting", "idle", "paused", "held", "failed", "error", "stopped", "exited", "killed", "closed"]);
const VALID_ACTOR_KIND = new Set(["root", "project", "worker", "command", "user", "system"]);
function normalizeRemoteActor(raw: unknown): WireActor | null {
	const r = asRecord(raw), id = pickString(r?.id);
	if (!id || !r) return null;
	const k = pickString(r.kind), s = pickString(r.status)?.toLowerCase(), delegatedAt = pickNumber(r.delegatedAt, r.delegated_at, r.startedAt, r.started, r.createdAt, r.created_at), activeTurnStartedAt = pickNumber(r.activeTurnStartedAt, r.active_turn_started_at, (asRecord(r.liveness) as Record<string, unknown> | null)?.activeTurnStartedAt);
	const statusLine = pickString(r.statusLine, r.status_line), holdReason = pickString(r.holdReason, r.hold_reason);
	return normalizeActor({
		id, name: pickString(r.name) ?? id, kind: (k && VALID_ACTOR_KIND.has(k) ? k : "worker") as WireActor["kind"],
		status: (s && VALID_ACTOR_STATUS.has(s) ? s : "exited") as WireActor["status"],
		parentId: pickString(r.parentId, r.parent_id) ?? null, projectId: pickString(r.projectId, r.project_id) ?? null,
		issueId: pickString(r.issueId, r.issue_id) ?? null, model: pickString(r.model) ?? null, workDir: pickString(r.workDir, r.work_dir) ?? null,
		updatedAt: pickNumber(r.updatedAt, r.updated_at, r.since) ?? 0,
		...(delegatedAt !== undefined ? { delegatedAt } : {}), ...(activeTurnStartedAt !== undefined ? { activeTurnStartedAt } : {}), ...(statusLine ? { statusLine } : {}), ...(holdReason ? { holdReason } : {}),
	});
}
export function mergeActorsWithHistory(live: readonly WireActor[], history: readonly WireActor[]): WireActor[] {
	if (history.length === 0) return live as WireActor[];
	const map = new Map(live.map((a) => [a.id, a] as const));
	for (const a of history) if (!map.has(a.id)) map.set(a.id, a);
	return [...map.values()];
}
export function useRemoteActors(url: string | null, depsKey: string | number = 0, store: SyncStore = syncStore): {
	actors: readonly WireActor[]; settledUrl: string | null; error: string | null; retry: () => void; loadMore?: () => void;
	patchActorName: (actorId: string, name: string, ifCurrentName?: string) => void;
} {
	const [page, setPage] = useState<{ url: string; depsKey: string | number; cursor: string }>();
	const cursor = page && page.url === url && page.depsKey === depsKey ? page.cursor : null;
	const [state, setState] = useState<{ actors: readonly WireActor[]; settledUrl: string | null; error: string | null; next?: string }>({ actors: [], settledUrl: null, error: null });
	const [retrySeq, setRetrySeq] = useState(0), conn = useSyncSlice((s) => s.getConnectionStatus(), Object.is, store), prevConnRef = useRef(conn);
	useEffect(() => {
		const wasDown = prevConnRef.current !== "open"; prevConnRef.current = conn;
		if (wasDown && conn === "open" && state.error) setRetrySeq((n) => n + 1);
	}, [conn, state.error]);
	useEffect(() => {
		if (!url || typeof fetch !== "function") return;
		const controller = new AbortController();
		setState((p) => ({ ...p, error: null, next: undefined }));
		apiFetch<{ agents?: unknown[]; agent?: unknown; more?: boolean; nextCursor?: string }>(cursor ? `${url}&cursor=${encodeURIComponent(cursor)}` : url, { signal: controller.signal }).then((d) => {
			if (controller.signal.aborted) return;
			const raw = Array.isArray(d?.agents) ? d.agents : d?.agent ? [d.agent] : [];
			const actors = raw.map(normalizeRemoteActor).filter((a): a is WireActor => Boolean(a));
			const next = d.more && d.nextCursor && d.nextCursor !== cursor ? d.nextCursor : undefined;
			setState(p => ({ actors: cursor && p.settledUrl === url ? mergeActorsWithHistory(p.actors, actors) : actors, next, settledUrl: url, error: null }));
		}).catch((err: unknown) => {
			if (controller.signal.aborted || isAbortError(err)) return;
			const unstubbedJsdomUrl = err instanceof TypeError && (/failed to parse url/i.test(err.message) || (err as { code?: string }).code === "ERR_INVALID_URL");
			const is404 = (err instanceof ApiError && err.status === 404) || unstubbedJsdomUrl;
			setState((p) => ({ actors: is404 && !cursor ? [] : (p.settledUrl === url ? p.actors : []), settledUrl: url, error: is404 ? null : errorMessage(err, "加载对话记录失败，请稍后重试") }));
		});
		return () => controller.abort();
	}, [url, depsKey, retrySeq, cursor]);
	const retry = useCallback(() => setRetrySeq((n) => n + 1), []);
	const patchActorName = useCallback((actorId: string, name: string, ifCurrentName?: string) => {
		setState((prev) => {
			const idx = prev.actors.findIndex((a) => a.id === actorId);
			if (idx < 0) return prev;
			const cur = prev.actors[idx]!;
			if (ifCurrentName !== undefined && cur.name !== ifCurrentName) return prev;
			const patched = normalizeActor({ ...cur, name });
			if (patched.name === cur.name) return prev;
			const actors = prev.actors.slice(); actors[idx] = patched;
			return { ...prev, actors };
		});
	}, []);
	const next = state.next;
	const loadMore = url && state.settledUrl === url && next ? () => setPage({ url, depsKey, cursor: next }) : undefined;
	return { ...state, retry, patchActorName, loadMore };
}

// Session bindings and historical timestamps can be absent from a live actor update.
export function useCollaborationActors(store: SyncStore, issueId: string | null) {
	const live = useActors(store);
	const url = issueId ? `/api/agents?kind=worker&issueId=${encodeURIComponent(issueId)}&limit=1000` : "/api/agents?kind=worker&limit=24";
	const { actors, settledUrl, loadMore } = useRemoteActors(url, `${live.length}:${issueId ?? ""}`, store);
	useEffect(() => { if (issueId) loadMore?.(); }, [issueId, loadMore]);
	return useMemo(() => {
		const history = settledUrl === url ? actors : [];
		if (!issueId) return mergeActorsWithHistory(live, history);
		const workers = new Map(history.filter(a => a.kind === "worker" && actorMatchesIssue(a, issueId)).map(a => [a.id, a]));
		for (const actor of live) {
			if (actor.kind !== "worker") continue;
			const remote = workers.get(actor.id);
			if (remote || actorMatchesIssue(actor, issueId)) workers.set(actor.id, {
				...actor, issueId, delegatedAt: actor.delegatedAt ?? remote?.delegatedAt,
				activeTurnStartedAt: actor.activeTurnStartedAt ?? (actor.status === remote?.status ? remote.activeTurnStartedAt : undefined),
			});
		}
		return [...workers.values()];
	}, [live, actors, settledUrl, url, issueId]);
}

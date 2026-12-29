import { subscribeByKey } from "../core/state/utils.ts";
/** Per-actor rings batch notifications by frame. Live events never persist or advance the durable sequence. */
import { useSyncExternalStore } from "react";
import type { LiveEvent, WireMessage } from "../core/protocol/types.ts";
import { resolveInboxMessageSeq } from "../core/state/issue-classify.ts";
import { isInactiveTurnStatus, normalizeTraceIssueId, scanLiveTurn, scopeLiveTurn } from "../core/state/live-turn.ts";
import { apiFetch } from "./api.ts";

export const LIVE_RING_CAPACITY = 256;
const MAX_SETTLED_ACTORS = 48, EMPTY_EVENTS: readonly LiveEvent[] = Object.freeze([]);
interface ActorRing { events: LiveEvent[]; snapshot: readonly LiveEvent[]; active: boolean; pendingUnsequencedReset: boolean; }

function findOpenTurnBoundary(events: readonly LiveEvent[]): { start: number; turnId?: string; maxLiveSeq: number } {
	let turnId: string | undefined, start = 0, maxLiveSeq = 0;
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const ev = events[i]!;
		if ((ev.kind === "status" && isInactiveTurnStatus(ev.text)) || (turnId && ev.turnId && ev.turnId !== turnId)) { start = i + 1; break; }
		if (!turnId && ev.turnId) turnId = ev.turnId;
		if (typeof ev.liveSeq === "number" && ev.liveSeq > maxLiveSeq) maxLiveSeq = ev.liveSeq;
	}
	return { start, turnId, maxLiveSeq };
}

const isSameLiveEvent = (a: LiveEvent, b: LiveEvent): boolean => a.kind === b.kind && a.ts === b.ts && a.text === b.text && a.toolName === b.toolName;

const isDisposable = ({ kind, text, toolName, meta }: LiveEvent) => kind === "thinking" || kind === "token" || kind === "tool_stdout" ||
	(kind === "status" && text?.trim().toLowerCase() === "running" && !toolName && !(typeof meta?.detail === "string" && meta.detail.trim()));

function liveSeqStart(event: LiveEvent): number {
	const start = event.meta?.liveSeqStart;
	return typeof start === "number" && Number.isSafeInteger(start) && start > 0 && start <= (event.liveSeq ?? 0) ? start : event.liveSeq ?? 0;
}

function mergeAdjacentDelta(a: LiveEvent | undefined, b: LiveEvent): LiveEvent | undefined {
	if (!a || a.kind !== b.kind || (b.kind !== "token" && b.kind !== "thinking" && b.kind !== "tool_stdout") ||
		a.turnId !== b.turnId || a.toolName !== b.toolName || !a.text || !b.text ||
		a.meta?.liveChunkStart !== b.meta?.liveChunkStart ||
		(b.kind === "thinking" && b.ts - a.ts > 2_000) ||
		(a.liveSeq === undefined ? b.liveSeq !== undefined : liveSeqStart(b) !== a.liveSeq + 1) ||
		a.text.length + b.text.length > 64 * 1024) return;
	for (const key of ["channel", "internal", "issueId", "issue_id", "refId", "ref_id", "itemId", "item_id", "messageId", "message_id", "callId", "mainInputSeq", "main_input_seq"]) {
		if (a.meta?.[key] !== b.meta?.[key]) return;
	}
	const meta = a.liveSeq === undefined ? b.meta : { ...b.meta, liveSeqStart: liveSeqStart(a) };
	return { ...b, text: a.text + b.text, meta };
}

// Older tabs can send a straddling range without the gateway's character
// offsets. Match a suffix against the prefix in linear time, on overlap only.
function legacyOverlap(a: LiveEvent, b: LiveEvent): number {
	const left = a.text!, right = b.text!, start = liveSeqStart(b);
	const width = right.length / (b.liveSeq! - start + 1);
	const fixed = (a.liveSeq! - start + 1) * width;
	if (Number.isInteger(width) && left.length === (a.liveSeq! - liveSeqStart(a) + 1) * width &&
		left.endsWith(right.slice(0, fixed))) return fixed;
	const limit = Math.min(left.length - (start - liveSeqStart(a)), right.length - (b.liveSeq! - a.liveSeq!));
	if (limit <= 0) return 0;
	const prefix = new Uint32Array(limit);
	let n = 0;
	const advance = (ch: string) => {
		while (n && right[n] !== ch) n = prefix[n - 1]!;
		if (right[n] === ch) n++;
	};
	for (let i = 1; i < limit; i++) { advance(right[i]!); prefix[i] = n; }
	n = 0;
	for (let i = left.length - limit; i < left.length; i++) advance(left[i]!);
	return n;
}

// Both SSE replay and a leader snapshot may extend either end of a local
// range. Sort once on recovery and keep only the uncovered suffix of each.
function reconcileRanges(events: LiveEvent[]): LiveEvent[] {
	if (events.every(e => e.liveSeq !== undefined)) events.sort((a, b) => liveSeqStart(a) - liveSeqStart(b) || b.liveSeq! - a.liveSeq!);
	const out: LiveEvent[] = [];
	for (const ev of events) {
		const prev = out.at(-1);
		if (ev.liveSeq === undefined) {
			if (out.some(m => isSameLiveEvent(m, ev))) continue;
		} else if (prev?.liveSeq !== undefined) {
			if (ev.liveSeq <= prev.liveSeq) continue;
			if (liveSeqStart(ev) <= prev.liveSeq && prev.text && ev.text) {
				const first = prev.liveSeq + 1;
				// Prefer an exact continuation over inferring a split in legacy data.
				if (events.some(e => liveSeqStart(e) === first && e.liveSeq! >= ev.liveSeq!)) continue;
				const tail = Number(ev.meta?.liveTextEnd) - Number(prev.meta?.liveTextEnd);
				const skip = Number.isSafeInteger(tail) && tail > 0 && tail < ev.text.length ? ev.text.length - tail : legacyOverlap(prev, ev);
				out.push({ ...ev, text: ev.text.slice(skip), meta: { ...ev.meta, liveSeqStart: first } });
				continue;
			}
		}
		const combined = mergeAdjacentDelta(prev, ev);
		if (combined) out[out.length - 1] = combined;
		else out.push(ev);
	}
	return out;
}

// Keep reset markers and original sequence numbers in the ring for replay and tab sync.
// Readers see only the regenerated deltas, including after a late snapshot merge.
function visibleEvents(events: readonly LiveEvent[]): LiveEvent[] {
	const isReset = (ev: LiveEvent) => ev.kind === "status" && ev.text === "stream_reset";
	if (!events.some(isReset)) return events.slice();
	const visible: LiveEvent[] = [];
	let reset: LiveEvent | undefined;
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i]!;
		if (isReset(ev)) { reset = ev; continue; }
		if (reset) {
			if (ev.turnId !== reset.turnId || ev.kind === "tool_start" || ev.kind === "tool_end" ||
				(ev.kind === "status" && isInactiveTurnStatus(ev.text))) reset = undefined;
			else if (ev.kind === "thinking" || ev.kind === "token") continue;
		}
		visible.push(ev);
	}
	return visible.reverse();
}

export class LiveLaneStore {
	readonly #rings = new Map<string, ActorRing>();
	#flushScheduled = false;
	readonly #actorListeners = new Map<string, Set<() => void>>();
	readonly #dirtyActors = new Set<string>();

	#touchRing(actorId: string, ring: ActorRing): void { this.#rings.delete(actorId); this.#rings.set(actorId, ring); }
	#trimAndMarkDirty(actorId: string, ring: ActorRing, turnStart: number, immediate = false): void {
		const events = ring.events;
		// Expire prior turns first. Keep the latest frame and prefer tool boundaries over older deltas and heartbeats.
		if (turnStart && events.length > LIVE_RING_CAPACITY) events.splice(0, Math.min(turnStart, events.length - LIVE_RING_CAPACITY));
		while (events.length > LIVE_RING_CAPACITY) {
			const drop = events.findIndex(isDisposable);
			events.splice(drop < 0 || drop === events.length - 1 ? 0 : drop, 1);
		}
		this.#dirtyActors.add(actorId);
		if (immediate) this.flushNow(); else this.#scheduleFlush();
	}

	#pruneSettledRings(): void {
		if (this.#rings.size <= MAX_SETTLED_ACTORS) return;
		const settled = this.getTrackedActors().filter(id => !this.#rings.get(id)!.active);
		for (const id of settled.slice(0, -MAX_SETTLED_ACTORS)) {
			this.#rings.delete(id);
			this.#dirtyActors.add(id);
		}
	}

	push(event: LiveEvent): void {
		let ring = this.#rings.get(event.actorId);
		if (!ring) this.#rings.set(event.actorId, ring = { events: [], snapshot: EMPTY_EVENTS, active: false, pendingUnsequencedReset: false });
		else this.#touchRing(event.actorId, ring);
		const { start: openStart, turnId: openTurnId, maxLiveSeq } = findOpenTurnBoundary(ring.events);
		const sameOpenTurn = openStart < ring.events.length && (!event.turnId || !openTurnId || openTurnId === event.turnId);
		const isTerminalStatus = event.kind === "status" && isInactiveTurnStatus(event.text), lastEvent = ring.events[ring.events.length - 1];
		if (isTerminalStatus && event.meta?.controlOp === "actor.interrupt" && openTurnId && event.turnId && openTurnId !== event.turnId) return;
		if (isTerminalStatus && lastEvent && isSameLiveEvent(lastEvent, event)) return;
		let eventToPush = event;
		if (typeof event.liveSeq === "number") {
			ring.pendingUnsequencedReset = false;
			const evTurnKey = event.turnId ?? "", scanStart = evTurnKey ? 0 : openStart;
			const first = liveSeqStart(event);
			if (!isTerminalStatus && sameOpenTurn && first < event.liveSeq && first <= maxLiveSeq) {
				const current = ring.events.slice(openStart);
				if (current.some(e => e.liveSeq !== undefined && liveSeqStart(e) <= first && e.liveSeq >= event.liveSeq! &&
					(liveSeqStart(e) < first || e.liveSeq > event.liveSeq! || e.text === event.text))) return;
				ring.events.splice(openStart, current.length, ...reconcileRanges([event, ...current]));
				this.#trimAndMarkDirty(event.actorId, ring, openStart);
				return;
			}
			let matched: LiveEvent | undefined;
			for (let i = ring.events.length - 1; i >= scanStart; i -= 1) {
				const cur = ring.events[i]!;
				if ((cur.turnId ?? "") === evTurnKey && cur.liveSeq !== undefined && event.liveSeq >= liveSeqStart(cur) && event.liveSeq <= cur.liveSeq) { matched = cur; break; }
			}
			if (isTerminalStatus) {
				if (matched && isSameLiveEvent(matched, event)) return;
				if (sameOpenTurn && maxLiveSeq > 0 && event.liveSeq <= maxLiveSeq) eventToPush = { ...event, liveSeq: maxLiveSeq + 1 };
			} else if (matched) {
				const replayedPrefix = matched.liveSeq !== 1 && event.kind === matched.kind && event.text && matched.text?.startsWith(event.text);
				if (event.liveSeq === 1 && sameOpenTurn && !replayedPrefix && !isSameLiveEvent(matched, event)) ring.events.splice(openStart); else return;
			} else if (event.liveSeq === 1 && sameOpenTurn) ring.events.splice(openStart);
			else if (sameOpenTurn && maxLiveSeq > 0 && event.liveSeq <= maxLiveSeq) return;
		} else if (ring.pendingUnsequencedReset) {
			ring.pendingUnsequencedReset = false;
			if (sameOpenTurn && !isTerminalStatus) ring.events.splice(openStart);
		}
		const merged = mergeAdjacentDelta(ring.events[ring.events.length - 1], eventToPush);
		if (merged) {
			ring.events[ring.events.length - 1] = merged;
			this.#trimAndMarkDirty(event.actorId, ring, sameOpenTurn ? openStart : Math.max(0, ring.events.length - 1));
			return;
		}
		ring.events.push(eventToPush);
		ring.active = !isTerminalStatus;
		if (!ring.active) this.#pruneSettledRings();
		this.#trimAndMarkDirty(event.actorId, ring, sameOpenTurn ? openStart : ring.events.length - 1);
	}

	getActiveTurnEvents(isRunning?: (actorId: string) => boolean): LiveEvent[] {
		const out: LiveEvent[] = [];
		for (const [actorId, ring] of this.#rings) {
			if (!ring.active || (isRunning && !isRunning(actorId))) continue;
			const { start } = findOpenTurnBoundary(ring.events);
			if (start < ring.events.length) out.push(...ring.events.slice(start));
		}
		return out;
	}

	mergeTurnSnapshot(events: readonly LiveEvent[]): void {
		if (events.length === 0) return;
		const byActor = new Map<string, LiveEvent[]>();
		for (const ev of events) {
			if (!ev?.actorId || (ev.kind === "status" && isInactiveTurnStatus(ev.text))) continue;
			const list = byActor.get(ev.actorId);
			if (list) list.push(ev); else byActor.set(ev.actorId, [ev]);
		}
		for (const [actorId, snapEvents] of byActor) {
			const ring = this.#rings.get(actorId);
			if (!ring || !ring.active) {
				const last = ring?.events[ring.events.length - 1], snapTurn = snapEvents.find((e) => e.turnId)?.turnId;
				if (last && snapTurn && last.turnId === snapTurn && last.kind === "status" && isInactiveTurnStatus(last.text)) continue;
				for (const ev of snapEvents) this.push(ev);
				continue;
			}
			const { start: openStart, turnId: openTurnId } = findOpenTurnBoundary(ring.events);
			const existing = ring.events.slice(openStart), incoming = snapEvents.filter((ev) => !openTurnId || !ev.turnId || ev.turnId === openTurnId);
			if (incoming.length === 0) continue;
			ring.events.splice(openStart, existing.length, ...reconcileRanges([...incoming, ...existing]));
			this.#touchRing(actorId, ring);
			this.#trimAndMarkDirty(actorId, ring, openStart);
		}
	}

	onStreamReconnect(): void { for (const ring of this.#rings.values()) ring.pendingUnsequencedReset = true; }
	getOpenTurnId(actorId: string): string | undefined { const r = this.#rings.get(actorId); return r?.active ? findOpenTurnBoundary(r.events).turnId : undefined; }

	settleActor(actorId: string, status = "idle", scopeIssueId?: string | null): void {
		const ring = this.#rings.get(actorId);
		if (!ring?.active) return;
		const { start, turnId } = findOpenTurnBoundary(ring.events);
		const turn = scanLiveTurn(ring.events.slice(start));
		if (scopeIssueId !== undefined && !scopeLiveTurn(turn, normalizeTraceIssueId(scopeIssueId))) return;
		ring.pendingUnsequencedReset = false;
		ring.events.push({ actorId, turnId, kind: "status", text: isInactiveTurnStatus(status) ? status : "idle", ts: Date.now(), meta: { issueId: turn?.issueId } });
		ring.active = false; this.#touchRing(actorId, ring); this.#pruneSettledRings();
		this.#trimAndMarkDirty(actorId, ring, start, true);
	}

	clearActor(actorId: string): void {
		if (this.#rings.delete(actorId)) { this.#dirtyActors.add(actorId); this.flushNow(); }
	}
	clearAll(): void {
		if (this.#rings.size === 0) return;
		for (const actorId of this.#rings.keys()) this.#dirtyActors.add(actorId);
		this.#rings.clear(); this.flushNow();
	}

	getLiveActors(): readonly string[] { return this.getTrackedActors().filter(id => this.#rings.get(id)!.active).sort(); }
	getTrackedActors(): string[] { return [...this.#rings.keys()]; }
	getActorEvents(actorId: string | undefined): readonly LiveEvent[] { return actorId ? (this.#rings.get(actorId)?.snapshot ?? EMPTY_EVENTS) : EMPTY_EVENTS; }

	flushNow(): void {
		this.#flushScheduled = false;
		const notifiedActors = [...this.#dirtyActors];
		this.#dirtyActors.clear();
		for (const actorId of notifiedActors) {
			const ring = this.#rings.get(actorId);
			if (ring) ring.snapshot = visibleEvents(ring.events);
			const listeners = this.#actorListeners.get(actorId);
			if (listeners) for (const fn of listeners) fn();
		}
	}

	subscribeActor(actorId: string, listener: () => void): () => void { return subscribeByKey(this.#actorListeners, actorId, listener); }
	#scheduleFlush(): void {
		if (this.#flushScheduled) return;
		this.#flushScheduled = true;
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => this.flushNow());
		else setTimeout(() => this.flushNow(), 16);
	}
}

export const liveLane = new LiveLaneStore();
export function useActorLiveEvents(actorId: string | undefined, lane: LiveLaneStore = liveLane): readonly LiveEvent[] {
	return useActorLiveSlice(actorId, lane, events => events);
}

export function useActorLiveSlice<T>(actorId: string | undefined, lane: LiveLaneStore, evaluate: (events: readonly LiveEvent[]) => T): T {
	const get = () => evaluate(lane.getActorEvents(actorId));
	return useSyncExternalStore((cb) => (actorId ? lane.subscribeActor(actorId, cb) : () => {}), get, get);
}

export const confirmedChatSeq = (messages: readonly WireMessage[], acknowledged = 0): number => messages.reduce((max, m) => {
	if (m.pending || m.role !== "user") return max;
	const seq = m.id.startsWith("opt:") ? m.meta?.inboxSeq : resolveInboxMessageSeq(m);
	return typeof seq === "number" && Number.isSafeInteger(seq) ? Math.max(max, seq) : max;
}, acknowledged);

interface InterruptNodeResult { interrupted?: boolean; nodeCancelled?: boolean; nodeTurnId?: string; data?: { turnId?: string; interrupted?: boolean; reason?: string; cancelled?: number; fenced?: number }; }
const NO_ACTIVE_TURN_ERR = "当前没有可中断的活跃回复，请等待状态同步后确认。", UNCONFIRMED_TURN_ERR = "停止回复未获服务确认，当前回复可能仍在继续。", UNCONFIRMED_WORKER_ERR = "停止后台任务未获服务确认，后台任务可能仍在继续。";
const SOCKET_CLOSED_TURN_ERR = "停止指令未能送达执行进程（连接已断开），当前回复可能仍在继续。", SOCKET_CLOSED_WORKER_ERR = "停止指令未能送达执行进程（连接已断开），后台任务可能仍在继续。";

export async function stopOrInterruptActor(actorId: string, opts: {
	mode: "interrupt" | "stop" | "issue_workers"; reason?: string; issueId?: string | null;
	clientMutationIds?: readonly string[]; onlyInflight?: boolean; requireActiveTurn?: boolean; throughInboxSeq?: number;
	lane?: LiveLaneStore; fetchImpl?: typeof fetch; onStoppedActors?: (ids: string[]) => void;
}): Promise<"interrupted" | "cancelled" | "no_active_turn"> {
	const lane = opts.lane ?? liveLane, pathId = encodeURIComponent(actorId);
	if (opts.mode === "interrupt") {
		const cmids = opts.clientMutationIds, observedTurnId = lane.getOpenTurnId(actorId);
		const boundary = opts.onlyInflight && cmids?.length ? {} : { throughInboxSeq: opts.throughInboxSeq ?? 0, ...(observedTurnId ? { observedTurnId } : {}) };
		const res = await apiFetch<InterruptNodeResult & { ok?: boolean; descendants?: (InterruptNodeResult & { agent: string })[] }>(
			`/api/agents/${pathId}/interrupt`,
			{ method: "POST", body: { text: "owner_stop", ...boundary, ...(opts.issueId ? { issueId: opts.issueId } : {}), ...(cmids?.length ? { clientMutationIds: cmids, onlyInflight: Boolean(opts.onlyInflight) } : {}) }, fetchImpl: opts.fetchImpl },
		);
		const r0 = typeof res?.data?.reason === "string" ? res.data.reason.trim() : "";
		if (res?.ok !== true) throw new Error(r0 === "no_active_turn" ? NO_ACTIVE_TURN_ERR : r0 === "socket_closed" ? SOCKET_CLOSED_TURN_ERR : r0 || UNCONFIRMED_TURN_ERR);
		let interrupted = false, cancelled = false, error = "";
		const record = (id: string, r: InterruptNodeResult) => {
			if (r.interrupted === true || r.data?.interrupted === true || r.nodeCancelled === true) {
				const stopped = r.data?.turnId ?? (id === actorId ? observedTurnId : undefined) ?? r.nodeTurnId, cur = lane.getOpenTurnId(id);
				if (!cur || cur === stopped) lane.settleActor(id, "interrupted", opts.issueId);
				interrupted = true;
			} else if (r.data?.reason === "cancelled" && ((r.data.cancelled ?? 0) > 0 || (r.data.fenced ?? 0) > 0)) cancelled = true;
			else if (r.data?.reason !== "no_active_turn") error = r.data?.reason === "socket_closed" ? SOCKET_CLOSED_TURN_ERR : error || r.data?.reason?.trim() || UNCONFIRMED_TURN_ERR;
		};
		record(actorId, res); for (const child of res.descendants ?? []) record(child.agent, child);
		if (error && (!opts.onlyInflight || error === SOCKET_CLOSED_TURN_ERR)) throw new Error(error);
		if (opts.requireActiveTurn && !interrupted && !cancelled) throw new Error(NO_ACTIVE_TURN_ERR);
		return interrupted ? "interrupted" : cancelled ? "cancelled" : "no_active_turn";
	}
	if (opts.mode === "issue_workers") {
		if (!opts.issueId) return "no_active_turn";
		const res = await apiFetch<{ ok?: boolean; stoppedCount?: number; workers?: { agent: string; stopped?: boolean; error?: string }[] }>(
			`/api/agents/${pathId}/stop`, { method: "POST", body: { reason: opts.reason ?? "owner_stop_worker", issueId: opts.issueId, workersOnly: true }, fetchImpl: opts.fetchImpl },
		);
		if (res?.ok !== true) throw new Error(UNCONFIRMED_WORKER_ERR);
		const stopped: string[] = []; let error = "";
		for (const w of res.workers ?? []) {
			if (w.stopped === true) { lane.settleActor(w.agent, "interrupted", opts.issueId); stopped.push(w.agent); }
			else error = w.error === "socket_closed" ? SOCKET_CLOSED_WORKER_ERR : error || w.error || UNCONFIRMED_WORKER_ERR;
		}
		if (stopped.length) opts.onStoppedActors?.(stopped);
		if (error) throw new Error(error);
		return stopped.length > 0 || (res.stoppedCount ?? 0) > 0 ? "interrupted" : "no_active_turn";
	}
	const res = await apiFetch<{ ok?: boolean; error?: string; message?: string } | null | undefined>(
		`/api/agents/${pathId}/stop`, { method: "POST", body: { reason: opts.reason ?? "owner_stop_worker" }, fetchImpl: opts.fetchImpl },
	);
	if (res?.ok === false) throw new Error(res.error || res.message || "停止任务失败，请稍后重试");
	lane.settleActor(actorId, "interrupted", opts.issueId ?? undefined);
	return "interrupted";
}

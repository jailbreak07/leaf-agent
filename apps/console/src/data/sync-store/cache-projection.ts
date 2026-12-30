/** Snapshot equality, rollback builders, transient actor settle coalescing, and table retention/projection helpers. */
import type {
	SyncEntityType,
	WireActor,
	WireActorRuntimeState,
	WireIssueDep,
	WireIssueSummary,
} from "../../core/protocol/types.ts";
import { isRootActor } from "../../core/state/actor-label.ts";
import { deriveIssueExecution } from "../../core/state/issue-classify.ts";
import { sortIssues } from "../sync-store-normalizers.ts";
import type { MessageTable } from "./message-table.ts";

export const ALL_TABLES: readonly SyncEntityType[] = ["issue", "issueDep", "actor", "message"];
const MAX_CLOSED_ISSUES = 300;
export const MAX_INACTIVE_ISSUE_MESSAGES = 30;
export const MAX_INACTIVE_ISSUE_BUCKETS = 200;
export const MAX_MAIN_MESSAGES = 400;
export const MAX_MAIN_MESSAGES_WITH_HISTORY = 800;
const MAX_TERMINAL_WORKERS = 64;
const TRANSIENT_RUNNING_SETTLE_MS = 250;

const isTerminalWorker = (a: WireActor): boolean =>
	a.kind === "worker" && (a.status === "exited" || a.status === "killed" || a.status === "closed" || a.status === "stopped");

export function shallowEqual<T>(a: T, b: T): boolean {
	if (Object.is(a, b)) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
	}
	const left = a as Record<string, unknown>;
	const right = b as Record<string, unknown>;
	const keys = Object.keys(left);
	return keys.length === Object.keys(right).length && keys.every((key) => Object.is(left[key], right[key]));
}

function sameRuntimeState(a: WireActorRuntimeState | null | undefined, b: WireActorRuntimeState | null | undefined): boolean {
	if (!a && !b) return true;
	if (
		!a ||
		!b ||
		a.kind !== b.kind ||
		(a.reason ?? null) !== (b.reason ?? null) ||
		(a.retryAt ?? null) !== (b.retryAt ?? null) ||
		(a.attempt ?? null) !== (b.attempt ?? null) ||
		(a.maxAttempts ?? null) !== (b.maxAttempts ?? null) ||
		a.waitingCount !== b.waitingCount ||
		a.pendingInboxCount !== b.pendingInboxCount
	) {
		return false;
	}
	const aw = a.waitingActors;
	const bw = b.waitingActors;
	if (aw === bw) return true;
	return Boolean(
		aw &&
			bw &&
			aw.length === bw.length &&
			aw.every((x, i) => x.id === bw[i]!.id && x.name === bw[i]!.name && x.status === bw[i]!.status),
	);
}

function sameActorRenderFields(a: WireActor, b: WireActor): boolean {
	if (a === b) return true;
	return (
		a.id === b.id &&
		a.name === b.name &&
		a.kind === b.kind &&
		a.status === b.status &&
		(a.parentId ?? null) === (b.parentId ?? null) &&
		(a.projectId ?? null) === (b.projectId ?? null) &&
		(a.model ?? null) === (b.model ?? null) &&
		(a.workDir ?? null) === (b.workDir ?? null) &&
		(a.issueId ?? a.issue_id ?? null) === (b.issueId ?? b.issue_id ?? null) &&
		shallowEqual(a.issueIds, b.issueIds) &&
		(a.delegatedAt ?? null) === (b.delegatedAt ?? null) &&
		(a.statusLine ?? null) === (b.statusLine ?? null) &&
		(a.holdReason ?? null) === (b.holdReason ?? null) &&
		(a.activeTurnStartedAt ?? null) === (b.activeTurnStartedAt ?? null) &&
		sameRuntimeState(a.runtimeState, b.runtimeState) &&
		shallowEqual(a.meta, b.meta)
	);
}

export function rollbackFields<T extends object>(prev: T, next: T, keys: readonly (keyof T)[]) {
	const changes = keys.filter((k) => prev[k] !== next[k]).map((k) => [k, prev[k], next[k]] as const);
	return (current: T) => {
		const copy = { ...current };
		for (const [key, old, value] of changes) {
			if (copy[key] === value) {
				if (old === undefined) delete copy[key];
				else copy[key] = old;
			}
		}
		return copy;
	};
}

/** Keep a just-settled actor visually running while a sub-second release/reacquire
 * race resolves. The raw actor table remains authoritative for persistence and
 * message routing. */
export class TransientSettleTracker {
	readonly #onSettled: (actorIds: string[]) => void;
	readonly #pending = new Map<string, number>();
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(onSettled: (actorIds: string[]) => void) {
		this.#onSettled = onSettled;
	}

	has(actorId: string): boolean {
		return this.#pending.has(actorId);
	}

	cancel(actorId: string): void {
		if (!this.#pending.delete(actorId) || this.#pending.size) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	defer(prev: WireActor | undefined, next: WireActor, now = Date.now()): void {
		if (next.status !== "idle" && next.status !== "waiting") {
			this.cancel(next.id);
			return;
		}
		if (prev?.status !== "running" && !this.#pending.has(next.id)) return;
		this.#pending.set(next.id, now + TRANSIENT_RUNNING_SETTLE_MS);
		this.#schedule();
	}

	clear(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#pending.clear();
	}

	#schedule(): void {
		if (this.#timer !== undefined || !this.#pending.size) return;
		const nextAt = Math.min(...this.#pending.values());
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const now = Date.now();
			const settled: string[] = [];
			for (const [actorId, dueAt] of this.#pending) {
				if (dueAt <= now) {
					this.#pending.delete(actorId);
					settled.push(actorId);
				}
			}
			if (settled.length) this.#onSettled(settled);
			this.#schedule();
		}, Math.max(0, nextAt - Date.now()));
	}
}

function pruneTerminalWorkers(actors: Map<string, WireActor>): void {
	if (actors.size <= MAX_TERMINAL_WORKERS) return;
	const terminal: WireActor[] = [];
	for (const actor of actors.values()) {
		if (isTerminalWorker(actor) && !isRootActor(actor)) terminal.push(actor);
	}
	if (terminal.length <= MAX_TERMINAL_WORKERS) return;
	terminal.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
	for (const actor of terminal.slice(MAX_TERMINAL_WORKERS)) actors.delete(actor.id);
}

interface IssueProjectionResult {
	issuesVersion: string;
	openIssues: readonly WireIssueSummary[];
	closedIssues: readonly WireIssueSummary[];
	closedChanged: boolean;
	droppedAnyMessages: boolean;
}

export function recomputeIssueProjection(
	issues: Map<string, WireIssueSummary>,
	issueDeps: Map<string, WireIssueDep>,
	messages: MessageTable,
	entityListeners: ReadonlyMap<string, Set<() => void>>,
	threadListeners: ReadonlyMap<string, Set<() => void>>,
	historyMessageIds: Set<string>,
	prevOpen: readonly WireIssueSummary[],
	prevClosed: readonly WireIssueSummary[],
): IssueProjectionResult {
	const { nextOpen, nextClosed } = sortIssues(issues.values());
	let droppedAnyMessages = false;
	if (nextClosed.length > MAX_CLOSED_ISSUES) {
		const kept: WireIssueSummary[] = [];
		const dropped = new Set<string>();
		for (const it of nextClosed) {
			if (kept.length < MAX_CLOSED_ISSUES || entityListeners.has(`issue:${it.id}`) || threadListeners.has(`issue:${it.id}`)) {
				kept.push(it);
			} else {
				issues.delete(it.id);
				dropped.add(it.id);
				messages.trimBucket(`issue:${it.id}`, 0, (id) => historyMessageIds.delete(id));
			}
		}
		if (dropped.size) {
			for (const [did, dep] of issueDeps) {
				if (dropped.has(dep.blockedId) || dropped.has(dep.blockerId)) issueDeps.delete(did);
			}
			droppedAnyMessages = true;
		}
		nextClosed.length = 0;
		nextClosed.push(...kept);
	}
	let maxTs = 0;
	for (const i of issues.values()) if (i.updatedAt > maxTs) maxTs = i.updatedAt;
	const openIssues = shallowEqual(prevOpen, nextOpen) ? prevOpen : nextOpen;
	const closedChanged = !shallowEqual(prevClosed, nextClosed);
	const closedIssues = closedChanged ? nextClosed : prevClosed;
	return {
		issuesVersion: `${issues.size}:${maxTs}`,
		openIssues,
		closedIssues,
		closedChanged,
		droppedAnyMessages,
	};
}

interface ActorProjectionResult {
	execution: { running: boolean; rootId?: string; issues: readonly string[] };
	actors: readonly WireActor[];
	actorsMap: ReadonlyMap<string, WireActor>;
	heldSig: string;
}

export function recomputeActorProjection(
	actors: Map<string, WireActor>,
	transientSettles: TransientSettleTracker,
	prevActorsMap: ReadonlyMap<string, WireActor>,
): ActorProjectionResult {
	pruneTerminalWorkers(actors);
	const execution = deriveIssueExecution(actors.values());
	const visibleActors: WireActor[] = [...actors.values()].map((actor): WireActor => {
		const pending = transientSettles.has(actor.id);
		return pending && actor.status !== "running" ? { ...actor, status: "running", runtimeState: null } : actor;
	});
	const sortedActors = visibleActors.sort((a, b) => a.name.localeCompare(b.name));
	const mapStable =
		visibleActors.length === prevActorsMap.size &&
		visibleActors.every((a) => {
			const p = prevActorsMap.get(a.id);
			return p !== undefined && sameActorRenderFields(p, a);
		});
	const actorsMap = mapStable ? prevActorsMap : new Map(visibleActors.map((actor) => [actor.id, actor]));
	const heldSig = sortedActors.filter((a) => a.status === "held").map((a) => a.id).join(",");
	return { execution, actors: sortedActors, actorsMap, heldSig };
}

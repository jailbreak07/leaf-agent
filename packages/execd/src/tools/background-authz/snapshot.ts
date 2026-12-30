// Background task projections, active queries, and actor lineage cache helpers.

import {
	summarizeCommand,
	type ActiveBackgroundTasksQueryInput,
	type ActiveBackgroundTasksQueryResult,
	type ActiveBackgroundTaskSummary,
	type BackgroundTaskSnapshot,
} from "../background-notifier.ts";
import { isTrustedSandboxActorKind } from "../bash-admission.ts";
import type { ActorLineageNode, InternalBackgroundTask, RecordActorLineageInput } from "./state.ts";

export function toBackgroundTaskSnapshot(
	entry: InternalBackgroundTask,
	nowMs: number,
	tailChars = 4_000,
): BackgroundTaskSnapshot {
	const endMs = entry.finishedAt ?? nowMs;
	const out = entry.handle.readOutputTail(tailChars);
	return {
		taskId: entry.taskId,
		status: entry.status,
		pid: entry.handle.pid ?? null,
		actorId: entry.actorId,
		actorKind: entry.actorKind,
		parentId: entry.parentId,
		projectId: entry.projectId,
		command: entry.command,
		cwd: entry.cwd,
		startedAt: entry.startedAt,
		finishedAt: entry.finishedAt,
		elapsedMs: Math.max(0, endMs - entry.startedAt),
		notifyAfterMs: entry.notifyAfterMs,
		notifyAt: entry.notifyAt,
		renewalCount: entry.renewalCount,
		exitCode: entry.exitCode,
		signal: entry.signal,
		stdoutTail: out.stdoutTail,
		stderrTail: out.stderrTail,
		stdoutBytes: out.stdoutBytes,
		stderrBytes: out.stderrBytes,
		outputTruncated: out.truncated,
		settled: entry.settled,
	};
}

function toActiveBackgroundTaskSummary(
	entry: InternalBackgroundTask,
	nowMs: number,
): ActiveBackgroundTaskSummary {
	const endMs = entry.finishedAt ?? nowMs;
	return {
		taskId: entry.taskId,
		actorId: entry.actorId,
		actorKind: entry.actorKind,
		parentId: entry.parentId,
		projectId: entry.projectId,
		status: entry.status,
		pid: entry.handle.pid ?? null,
		commandPreview: summarizeCommand(entry.command),
		cwd: entry.cwd,
		startedAt: entry.startedAt,
		elapsedMs: Math.max(0, endMs - entry.startedAt),
		notifyAfterMs: entry.notifyAfterMs,
		notifyAt: entry.notifyAt,
		renewalCount: entry.renewalCount,
	};
}

export function queryActiveTaskSummaries(
	tasks: ReadonlyMap<string, InternalBackgroundTask>,
	input: ActiveBackgroundTasksQueryInput | undefined,
	nowMs: number,
): ActiveBackgroundTasksQueryResult {
	const hasActorIdFilter = typeof input?.actorId === "string" && input.actorId.trim().length > 0;
	const hasActorIdsFilter = Array.isArray(input?.actorIds);
	let filterSet: Set<string> | null = null;
	if (hasActorIdFilter || hasActorIdsFilter) {
		filterSet = new Set<string>();
		if (hasActorIdFilter) filterSet.add(input!.actorId!.trim());
		if (hasActorIdsFilter) {
			for (const rawId of input!.actorIds!) {
				if (typeof rawId === "string" && rawId.trim()) {
					filterSet.add(rawId.trim());
				}
			}
		}
	}

	const activeByActor: Record<string, number> = {};
	const summaries: ActiveBackgroundTaskSummary[] = [];
	for (const entry of tasks.values()) {
		if (entry.finishedAt !== null) continue;
		if (filterSet !== null && !filterSet.has(entry.actorId)) continue;
		summaries.push(toActiveBackgroundTaskSummary(entry, nowMs));
		activeByActor[entry.actorId] = (activeByActor[entry.actorId] ?? 0) + 1;
	}
	summaries.sort((a, b) => b.startedAt - a.startedAt || a.taskId.localeCompare(b.taskId));
	return {
		activeCount: summaries.length,
		hasActive: summaries.length > 0,
		activeByActor,
		tasks: summaries,
	};
}

export const DEFAULT_MAX_KNOWN_ACTOR_LINEAGE = 1_024;
const MAX_LINEAGE_PROTECT_HOPS = 16;

interface UpdateActorLineageCacheOptions {
	readonly maxEntries?: number;
	readonly tasks?: ReadonlyMap<string, InternalBackgroundTask>;
}

function collectProtectedLineageActorIds(
	tasks: ReadonlyMap<string, InternalBackgroundTask> | undefined,
	lineageCache: ReadonlyMap<string, ActorLineageNode>,
	activeOnly: boolean,
	extraRoots: readonly (string | null | undefined)[] = [],
): Set<string> {
	const protectedIds = new Set<string>();
	const addWithAncestors = (startId: string | null | undefined) => {
		let cur = startId?.trim() || null;
		for (let hop = 0; cur && hop < MAX_LINEAGE_PROTECT_HOPS; hop += 1) {
			if (protectedIds.has(cur)) break;
			protectedIds.add(cur);
			const node = lineageCache.get(cur);
			if (!node) break;
			if (node.projectId && !protectedIds.has(node.projectId)) {
				protectedIds.add(node.projectId);
			}
			cur = node.parentId;
		}
	};

	for (const root of extraRoots) {
		addWithAncestors(root);
	}
	if (tasks) {
		for (const entry of tasks.values()) {
			if (activeOnly && entry.finishedAt !== null) continue;
			addWithAncestors(entry.actorId);
			addWithAncestors(entry.parentId);
			addWithAncestors(entry.projectId);
		}
	}
	return protectedIds;
}

function evictLineageCacheEntries(
	cache: Map<string, ActorLineageNode>,
	maxEntries: number,
	protectedIds: ReadonlySet<string>,
): void {
	for (const key of cache.keys()) {
		if (cache.size <= maxEntries) break;
		if (protectedIds.has(key)) continue;
		cache.delete(key);
	}
}

export function updateActorLineageCache(
	cache: Map<string, ActorLineageNode>,
	input: RecordActorLineageInput,
	opts?: UpdateActorLineageCacheOptions,
): void {
	const actorId = input.actorId.trim();
	if (!actorId || actorId === "unknown") return;
	const prev = cache.get(actorId);
	const kind = input.actorKind?.trim().toLowerCase() || prev?.kind || null;
	const parentId = input.parentId?.trim() || prev?.parentId || null;
	const projectId = input.projectId?.trim() || prev?.projectId || null;
	// Refresh insertion order so active actors stay at the MRU tail.
	if (prev !== undefined) cache.delete(actorId);
	cache.set(actorId, { kind, parentId, projectId });

	const rawCap = opts?.maxEntries ?? DEFAULT_MAX_KNOWN_ACTOR_LINEAGE;
	const maxEntries = Number.isFinite(rawCap) && rawCap >= 1 ? Math.floor(rawCap) : DEFAULT_MAX_KNOWN_ACTOR_LINEAGE;
	if (cache.size <= maxEntries) return;

	// Pass 1: Evict oldest entries not referenced by any retained task (active or completed) or its ancestors.
	const protectedAll = collectProtectedLineageActorIds(opts?.tasks, cache, false, [actorId, parentId, projectId]);
	evictLineageCacheEntries(cache, maxEntries, protectedAll);
	if (cache.size <= maxEntries) return;

	// Pass 2: If still above cap (e.g. tight cap with many completed tasks), evict oldest entries
	// not referenced by any *active* task or its ancestors, keeping active worker lineage intact.
	const protectedActive = collectProtectedLineageActorIds(opts?.tasks, cache, true, [actorId]);
	evictLineageCacheEntries(cache, maxEntries, protectedActive);
}

/**
 * Evicts a closed/terminated actor from `knownActorLineage` unless it is still referenced
 * as an owner or ancestor of an active background task.
 */
export function evictActorLineageEntry(
	cache: Map<string, ActorLineageNode>,
	actorIdRaw: string,
	tasks?: ReadonlyMap<string, InternalBackgroundTask>,
): boolean {
	const actorId = actorIdRaw.trim();
	if (!actorId || !cache.has(actorId)) return false;
	if (tasks && tasks.size > 0) {
		const protectedActive = collectProtectedLineageActorIds(tasks, cache, true);
		if (protectedActive.has(actorId)) return false;
	}
	return cache.delete(actorId);
}


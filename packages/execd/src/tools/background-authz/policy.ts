// Background task authorization and verified caller role resolution.

import { verifyRootToken } from "../../../../kernel/src/protocol/root-policy.ts";
import {
	BackgroundTaskError,
	type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier,
	type BackgroundTaskSnapshot,
	parseExtendDurationMs,
} from "../background-notifier.ts";
import { isTrustedSandboxActorKind } from "../bash-admission.ts";
import { toBackgroundTaskSnapshot } from "./snapshot.ts";
import type { ActorLineageNode, InternalBackgroundTask } from "./state.ts";
function canCallerAccessTask(
	entry: Pick<InternalBackgroundTask, "taskId" | "actorId" | "actorKind" | "parentId" | "projectId">,
	callerActorId: string,
	callerActorKind: string | null | undefined,
): boolean {
	const kind = (callerActorKind ?? "").trim().toLowerCase();
	if (kind === "root") return true;
	return entry.actorId === callerActorId;
}

export function requireAuthorizedTaskEntry(
	tasks: ReadonlyMap<string, InternalBackgroundTask>,
	lineageCache: ReadonlyMap<string, ActorLineageNode>,
	taskIdRaw: unknown,
	callerActorIdRaw: unknown,
	callerActorKind?: string | null,
): { entry: InternalBackgroundTask; callerActorId: string } {
	const taskId = typeof taskIdRaw === "string" ? taskIdRaw.trim() : "";
	if (!taskId) throw new BackgroundTaskError("INVALID_PARAMS", 'Missing required "taskId" string');
	const callerActorId = typeof callerActorIdRaw === "string" ? callerActorIdRaw.trim() : "";
	if (!callerActorId) throw new BackgroundTaskError("INVALID_PARAMS", 'Missing required "callerActorId" string');
	const entry = tasks.get(taskId);
	if (!entry) throw new BackgroundTaskError("TASK_NOT_FOUND", `Background task not found: "${taskId}"`);
	if (!canCallerAccessTask(entry, callerActorId, callerActorKind)) {
		throw new BackgroundTaskError(
			"PERMISSION_DENIED",
			`PERMISSION_DENIED: actor "${callerActorId}" cannot access background task "${taskId}" owned by "${entry.actorId}"`,
		);
	}
	return { entry, callerActorId };
}

export function listAuthorizedTaskSnapshots(opts: {
	tasks: ReadonlyMap<string, InternalBackgroundTask>;
	lineageCache: ReadonlyMap<string, ActorLineageNode>;
	callerActorId: string;
	callerActorKind?: string | null;
	actorId?: string | null;
	all?: boolean;
	nowMs: number;
}): { tasks: BackgroundTaskSnapshot[] } {
	const callerActorId = opts.callerActorId.trim();
	if (!callerActorId) {
		throw new BackgroundTaskError("INVALID_PARAMS", 'bg.list requires a non-empty "callerActorId"');
	}
	const filterActor = opts.actorId?.trim() || null;
	const isCoordinator = isTrustedSandboxActorKind(opts.callerActorKind);
	if (!isCoordinator && filterActor && filterActor !== callerActorId) {
		throw new BackgroundTaskError(
			"PERMISSION_DENIED",
			`PERMISSION_DENIED: worker "${callerActorId}" cannot list background tasks for actor "${filterActor}"`,
		);
	}
	const includeCompleted = opts.all === true;
	const results: BackgroundTaskSnapshot[] = [];
	for (const entry of opts.tasks.values()) {
		if (!canCallerAccessTask(entry, callerActorId, opts.callerActorKind)) continue;
		if (filterActor && entry.actorId !== filterActor) continue;
		if (!includeCompleted && entry.finishedAt !== null) continue;
		results.push(toBackgroundTaskSnapshot(entry, opts.nowMs));
	}
	results.sort((a, b) => b.startedAt - a.startedAt || a.taskId.localeCompare(b.taskId));
	return { tasks: results };
}

export function applyAuthorizedTaskExtension(
	entry: InternalBackgroundTask,
	input: { extendMs?: unknown; by?: unknown },
	nowMs: number,
): void {
	if (entry.finishedAt !== null || entry.status === "exited" || entry.status === "killed") {
		throw new BackgroundTaskError(
			"INVALID_STATE",
			`Cannot extend completed background task "${entry.taskId}" (status=${entry.status})`,
		);
	}
	const rawDuration = input.extendMs !== undefined ? input.extendMs : (input.by ?? "15m");
	const extendMs = parseExtendDurationMs(rawDuration, nowMs);
	const nextNotifyAt = Math.max(nowMs, entry.notifyAt ?? nowMs) + extendMs;
	entry.renewalCount += 1;
	entry.notifyAt = nextNotifyAt;
	// Keep the duration field aligned with the effective window from this renewal.
	// This preserves a future deadline when callers extend before it expires.
	entry.notifyAfterMs = Math.max(0, nextNotifyAt - nowMs);
	entry.status = "running";
}

export interface CallerRoleVerificationDeps {
	readonly lineageCache: Map<string, ActorLineageNode>;
	readonly maxLineageEntries?: number;
	readonly tasks?: ReadonlyMap<string, InternalBackgroundTask>;
	readonly rootTokenSecret?: string | null;
	readonly nowMs?: number;
	readonly lookupActorState?: (
		actorId: string,
	) => Promise<{ known: boolean; actor: BackgroundTaskKernelActorInfo | null }>;
}

export function createAuthzActorLookup(opts: {
	notifier: BackgroundTaskNotifier;
	hasCustomGetActor: boolean;
	defaultKernelSockPath: string | null;
	tasks: ReadonlyMap<string, InternalBackgroundTask>;
}): (actorId: string) => Promise<{ known: boolean; actor: BackgroundTaskKernelActorInfo | null }> {
	return async (actorId: string) => {
		let sock = opts.defaultKernelSockPath;
		if (!sock) {
			for (const entry of opts.tasks.values()) {
				if (entry.kernelSockPath) {
					sock = entry.kernelSockPath;
					break;
				}
			}
		}
		if ((!opts.hasCustomGetActor && !sock) || !opts.notifier.getActor) {
			return { known: false, actor: null };
		}
		try {
			const actor = await opts.notifier.getActor(actorId, sock);
			return { known: true, actor };
		} catch {
			return { known: false, actor: null };
		}
	};
}

/**
 * Server-side caller role verifier:
 * - Never blindly trusts client-supplied `callerActorKind: "root"`.
 * - Grants `"root"` ONLY when `callerActorId === "root"` or a valid HMAC `rootToken` for `callerActorId` is presented.
 * - Downgrades all unverified or retired privilege claims to `"worker"`.
 */
export async function resolveVerifiedCallerActorKind(
	callerActorId: string,
	claimedKindRaw: unknown,
	rawRootToken: unknown,
	deps?: CallerRoleVerificationDeps,
): Promise<string> {
	const claimed =
		typeof claimedKindRaw === "string" && claimedKindRaw.trim()
			? claimedKindRaw.trim().toLowerCase()
			: "worker";
	if (claimed === "root") {
		if (callerActorId === "root") return "root";
		if (typeof rawRootToken === "string" && rawRootToken.trim() && deps?.rootTokenSecret) {
			const verified = verifyRootToken(rawRootToken.trim(), deps.rootTokenSecret, deps.nowMs);
			if (
				verified.ok &&
				verified.actorId === callerActorId &&
				verified.actorKind !== "worker" &&
				verified.actorKind !== "command"
			) {
				return "root";
			}
		}
		return "worker";
	}
	return "worker";
}

/**
 * Fail-closed `bg.*` RPC dispatcher:
 * - Rejects missing/empty `callerActorId` with `INVALID_PARAMS` (NEVER defaults to `"root"`).
 * - Defaults omitted `callerActorKind` to `"worker"` and verifies `"root"` claims server-side.
 */

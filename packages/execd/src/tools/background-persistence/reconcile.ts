// Two-phase restart reconciliation for persisted active and pending-notification
// background tasks: parallel orphan reaping followed by alert delivery.

import { isProcessAlive } from "../../../../platform/src/index.ts";
import { deliverBackgroundAlertWithProxyFallback, type TaskAlertRuntimeDeps } from "../background-escalation.ts";
import {
	terminateBackgroundGroup,
	type BackgroundGroupReapOutcome,
	type BackgroundProcessOps,
} from "./process-group.ts";
import {
	isExpiredNotification,
	type PersistedBackgroundTaskRecord,
} from "./state-file.ts";

export interface ReconcileInterruptedTasksResult {
	readonly reconciled: number;
	readonly delivered: number;
	readonly suppressed: number;
	readonly retained: number;
}

export async function reconcilePersistedInterruptedTasks(opts: {
	reason: string;
	now: () => number;
	isClosed: () => boolean;
	isSuperseded?: () => boolean;
	pendingRestartNotifications: Map<string, PersistedBackgroundTaskRecord>;
	defaultKernelSockPath: string | null;
	alertDeps: TaskAlertRuntimeDeps;
	enqueuePersistState: () => Promise<void>;
	processOps?: BackgroundProcessOps;
	log?: (entry: Record<string, unknown>) => void;
}): Promise<ReconcileInterruptedTasksResult> {
	const nowMs = opts.now();
	let prunedExpired = false;
	const candidates = new Map<string, PersistedBackgroundTaskRecord>();
	for (const [taskId, pending] of opts.pendingRestartNotifications) {
		if (!isExpiredNotification(pending, nowMs)) {
			candidates.set(taskId, pending);
		} else {
			opts.pendingRestartNotifications.delete(taskId);
			prunedExpired = true;
		}
	}

	if (candidates.size === 0) {
		if (prunedExpired) await opts.enqueuePersistState();
		return { reconciled: 0, delivered: 0, suppressed: 0, retained: 0 };
	}

	let delivered = 0;
	let suppressed = 0;
	let retained = 0;
	let transitionedActive = false;

	// Phase 1: Synchronously sample/signal ALL active process groups and settle reaping in parallel
	// BEFORE awaiting any Kernel notification RPC (preventing subsequent tasks from running unsupervised while
	// an earlier task's notification waits on a SQLite write lock).
	const phase1Outcomes = await Promise.all(
		Array.from(candidates.values(), async (record) => {
			let reapOutcome: BackgroundGroupReapOutcome | undefined;
			if (record.state === "active") {
				if (record.group) {
					try {
						reapOutcome = await terminateBackgroundGroup(record.group, opts.processOps);
					} catch (err) {
						opts.log?.({ event: "execd.bg_tasks.reap_failed", taskId: record.taskId, error: String(err) });
						opts.pendingRestartNotifications.set(record.taskId, record);
						return { kind: "retained" as const, record };
					}
				} else if (record.untrackedPid !== undefined) {
					const alive = opts.processOps?.isPidAlive
						? opts.processOps.isPidAlive(record.untrackedPid)
						: isProcessAlive(record.untrackedPid);
					if (alive) {
						opts.log?.({
							event: "execd.bg_tasks.reap_failed",
							taskId: record.taskId,
							pid: record.untrackedPid,
							error: "Active background task lacks verified group identity while process is still alive; refusing to emit false killed notification",
						});
						opts.pendingRestartNotifications.set(record.taskId, record);
						return { kind: "retained" as const, record };
					}
				}
			}

			const hasRecordedCleanExit =
				!record.killedBy && !record.killReason && record.exitCode !== null && !record.signal;
			const confirmedExitedBeforeReap =
				reapOutcome === "already_exited" || (record.terminalStatus === undefined && hasRecordedCleanExit);

			// Preserve recorded terminal outcomes or confirmed pre-reap natural exits; never falsely report
			// a command that already finished on its own as terminated before completion.
			const pending: PersistedBackgroundTaskRecord =
				record.state === "pending_notify" && record.terminalStatus
					? record
					: confirmedExitedBeforeReap && record.terminalStatus !== "killed"
						? {
								...record,
								group: undefined,
								untrackedPid: undefined,
								state: "pending_notify",
								terminalStatus: "exited",
								exitCode: record.exitCode ?? null,
								signal: record.signal ?? null,
								finishedAt: record.finishedAt ?? opts.now(),
								killedBy: null,
								killReason: null,
								updatedAt: nowMs,
							}
						: {
								...record,
								group: undefined,
								untrackedPid: undefined,
								state: "pending_notify",
								terminalStatus: record.terminalStatus ?? "killed",
								finishedAt: record.finishedAt ?? opts.now(),
								killedBy:
									(record.terminalStatus ?? "killed") === "killed"
										? (record.killedBy || "daemon")
										: null,
								killReason:
									(record.terminalStatus ?? "killed") === "killed"
										? (record.killReason || opts.reason)
										: null,
								updatedAt: nowMs,
							};

			if (record.state === "active") {
				transitionedActive = true;
			}
			opts.pendingRestartNotifications.set(record.taskId, pending);
			return { kind: "ready" as const, record, pending };
		}),
	);

	if (transitionedActive || prunedExpired) {
		await opts.enqueuePersistState();
		if (opts.isSuperseded?.()) {
			return { reconciled: 0, delivered: 0, suppressed: 0, retained: 0 };
		}
	}

	// Phase 2: Deliver exit notifications now that all active orphan groups have been sampled/reaped.
	for (const item of phase1Outcomes) {
		if (item.kind === "retained") {
			retained += 1;
			continue;
		}
		const { record, pending } = item;
		if (opts.isClosed()) {
			opts.pendingRestartNotifications.set(record.taskId, pending);
			retained += 1;
			continue;
		}
		const effectiveStatus = pending.terminalStatus ?? "killed";
		const res = await deliverBackgroundAlertWithProxyFallback({
			spec: {
				kind: "exit",
				taskId: record.taskId,
				actorId: record.actorId,
				actorKind: record.actorKind,
				parentId: record.parentId,
				projectId: record.projectId,
				command: record.command,
				cwd: record.cwd,
				status: effectiveStatus,
				exitCode: pending.exitCode ?? null,
				signal: pending.signal ?? null,
				durationMs: Math.max(0, (pending.finishedAt ?? nowMs) - record.startedAt),
				stdoutTail: pending.stdoutTail ?? "",
				stderrTail: pending.stderrTail ?? "",
				killRequested: effectiveStatus === "killed",
				killedBy: effectiveStatus === "killed" ? pending.killedBy : null,
				killReason: effectiveStatus === "killed" ? pending.killReason : null,
			},
			notifier: opts.alertDeps.notifier,
			kernelSockPath: record.kernelSockPath ?? opts.defaultKernelSockPath,
			fallbackProxySockPath: null,
			bgNotifyToken: null,
			hasCustomGetActor: opts.alertDeps.hasCustomGetActor,
			hasCustomNotifier: opts.alertDeps.hasCustomNotifier,
			onNotification: opts.alertDeps.onNotification,
		});

		if (res.delivered) {
			delivered += 1;
			opts.pendingRestartNotifications.delete(record.taskId);
		} else if (res.suppressed) {
			suppressed += 1;
			opts.pendingRestartNotifications.delete(record.taskId);
		} else {
			retained += 1;
			opts.pendingRestartNotifications.set(record.taskId, pending);
		}
	}

	await opts.enqueuePersistState();

	opts.log?.({
		event: "execd.bg_tasks.reconciled",
		ts: nowMs,
		reconciled: candidates.size,
		delivered,
		suppressed,
		retained,
	});

	return { reconciled: candidates.size, delivered, suppressed, retained };
}

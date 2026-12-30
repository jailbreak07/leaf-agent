// Startup state reconciliation, periodic GC loop orchestration, worktree GC serialization,
// and graceful shutdown drain / force-kill teardown for `ExecdDaemon`.

import type net from "node:net";
import { killProcessGroupBestEffort } from "../../../platform/src/index.ts";
import type { AdmissionController, OrphanReconcileReport } from "../admission/psi-cgroup.ts";
import {
	startDelegateHomeGcLoop,
	sweepExecdDelegateHomes,
	type DelegateHomeGcLoopHandle,
	type PersistentHomeWorkDirRecord,
} from "../delegate/home-gc.ts";
import type { ActiveDelegateEntry, DelegateAdapter } from "../delegate/rpc-runner.ts";
import type { SandboxDriver } from "../sandbox/driver.ts";
import type { InFlightToolMeta } from "../tools/daemon-tool-handler.ts";
import type { BackgroundTaskRegistry } from "../tools/index.ts";
import {
	startWorktreeGcLoop,
	type OrphanWorktreeGcReport,
	type PruneOrphanWorktreesOptions,
	type WorktreeGcLoopHandle,
} from "../worktree/driver.ts";

export class WorktreeGcCoordinator {
	private chain: Promise<void> = Promise.resolve();
	private activeCount = 0;

	runSerialized<T>(fn: () => Promise<T>): Promise<T> {
		this.activeCount += 1;
		const run = this.chain.then(fn, fn);
		this.chain = run.then(
			() => undefined,
			() => undefined,
		);
		return run.finally(() => {
			this.activeCount = Math.max(0, this.activeCount - 1);
		});
	}

	async runIfIdle(fn: () => Promise<void>): Promise<boolean> {
		if (this.activeCount > 0) return false;
		await this.runSerialized(fn);
		return true;
	}
}

export interface DaemonGcLoopHandles {
	worktreeGcHandle: WorktreeGcLoopHandle | null;
	delegateHomeGcHandle: DelegateHomeGcLoopHandle | null;
}

export async function reconcileExecdStartupState(params: {
	env: NodeJS.ProcessEnv;
	admission: AdmissionController;
	bashAdmission: AdmissionController;
	activeDelegates: Map<string, ActiveDelegateEntry>;
	delegateAdapter: DelegateAdapter;
	persistentHomeWorkDirs: Map<string, PersistentHomeWorkDirRecord>;
	backgroundTasks: BackgroundTaskRegistry;
	log: (entry: Record<string, unknown>) => void;
}): Promise<OrphanReconcileReport | null> {
	const {
		env,
		admission,
		bashAdmission,
		activeDelegates,
		delegateAdapter,
		persistentHomeWorkDirs,
		backgroundTasks,
		log,
	} = params;

	let lastOrphanReconcile: OrphanReconcileReport | null = null;
	try {
		const report = await admission.reconcileOrphans();
		if (bashAdmission !== admission) {
			const bashReport = await bashAdmission.reconcileOrphans().catch(() => null);
			if (bashReport) {
				report.adopted.push(...bashReport.adopted);
				report.cleaned.push(...bashReport.cleaned);
				report.staleRemoved.push(...bashReport.staleRemoved);
			}
		}
		lastOrphanReconcile = report;
		log({
			event: "execd.orphans_reconciled",
			ts: Date.now(),
			adopted: report.adopted.length,
			cleaned: report.cleaned.length,
			staleRemoved: report.staleRemoved.length,
		});
	} catch (err) {
		lastOrphanReconcile = null;
		log({
			event: "execd.orphan_reconcile_failed",
			ts: Date.now(),
			error: err instanceof Error ? err.message : String(err),
		});
	}

	await sweepExecdDelegateHomes(
		env,
		activeDelegates,
		log,
		delegateAdapter?.persistentPool,
		persistentHomeWorkDirs,
	);

	try {
		await backgroundTasks.reconcileInterruptedTasks("execd_restarted");
	} catch (err) {
		log({
			event: "execd.bg_tasks.reconcile_failed",
			ts: Date.now(),
			error: err instanceof Error ? err.message : String(err),
		});
	}

	return lastOrphanReconcile;
}

export function startDaemonGcLoops(params: {
	env: NodeJS.ProcessEnv;
	worktreeGcOptions: PruneOrphanWorktreesOptions | false;
	worktreeGcIntervalMs: number;
	delegateHomeGcIntervalMs: number;
	activeDelegates: Map<string, ActiveDelegateEntry>;
	delegateAdapter: DelegateAdapter;
	persistentHomeWorkDirs: Map<string, PersistentHomeWorkDirRecord>;
	getSecondaryActiveWorktrees: () => string[];
	getLastAuthoritativeGcPushAt: () => number;
	runWorktreeGcIfIdle: (fn: () => Promise<void>) => Promise<boolean>;
	onWorktreeGcReport: (report: OrphanWorktreeGcReport) => void;
	log: (entry: Record<string, unknown>) => void;
}): DaemonGcLoopHandles {
	const worktreeGcHandle = startWorktreeGcLoop({
		options: params.worktreeGcOptions,
		intervalMs: params.worktreeGcIntervalMs,
		env: params.env,
		getSecondaryActiveWorktrees: params.getSecondaryActiveWorktrees,
		getLastAuthoritativeGcPushAt: params.getLastAuthoritativeGcPushAt,
		runExclusiveIfIdle: params.runWorktreeGcIfIdle,
		onReport: params.onWorktreeGcReport,
		log: params.log,
	});
	const delegateHomeGcHandle = startDelegateHomeGcLoop({
		env: params.env,
		activeDelegates: params.activeDelegates,
		persistentPool: params.delegateAdapter?.persistentPool,
		persistentHomeWorkDirs: params.persistentHomeWorkDirs,
		intervalMs: params.delegateHomeGcIntervalMs,
		log: params.log,
	});
	return { worktreeGcHandle, delegateHomeGcHandle };
}

export function stopDaemonGcLoops(handles: DaemonGcLoopHandles): void {
	handles.delegateHomeGcHandle?.stop();
	handles.delegateHomeGcHandle = null;
	handles.worktreeGcHandle?.stop();
	handles.worktreeGcHandle = null;
}

export function logDaemonStarted(params: {
	startedAt: number;
	socketPath: string;
	socketMode: number;
	authToken: string | null;
	admission: AdmissionController;
	sandbox: SandboxDriver;
	workerSandbox: SandboxDriver;
	log: (entry: Record<string, unknown>) => void;
}): void {
	params.log({
		event: "execd.started",
		ts: params.startedAt,
		pid: process.pid,
		uid: typeof process.getuid === "function" ? process.getuid() : -1,
		gid: typeof process.getgid === "function" ? process.getgid() : -1,
		socketPath: params.socketPath,
		socketMode: `0${params.socketMode.toString(8)}`,
		authRequired: params.authToken !== null,
		requestedAdmissionMode: params.admission.requestedMode,
		admissionMode: params.admission.status().mode,
		sandboxMode: params.sandbox.mode,
		sandboxBackend: params.sandbox.backend ?? "lightweight",
		workerSandboxMode: params.workerSandbox.mode,
		workerSandboxBackend: params.workerSandbox.backend ?? "lightweight",
	});
}

export interface DaemonShutdownDrainContext {
	reason: string;
	hadServer: boolean;
	hadOwnership: boolean;
	startedAt: number;
	shutdownDrainTimeoutMs: number;
	ownsAdmission: boolean;
	ownsBashAdmission: boolean;
	admission: AdmissionController;
	bashAdmission: AdmissionController;
	backgroundTasks: BackgroundTaskRegistry;
	delegateAdapter: DelegateAdapter;
	inFlightControllers: Map<AbortController, InFlightToolMeta>;
	activeDelegates: Map<string, ActiveDelegateEntry>;
	inFlightRpcs: Set<Promise<void>>;
	connections: Set<net.Socket>;
	serverClosed: Promise<void>;
	log: (entry: Record<string, unknown>) => void;
}

export async function drainAndShutdownDaemon(ctx: DaemonShutdownDrainContext): Promise<void> {
	const { reason } = ctx;

	for (const ac of ctx.inFlightControllers.keys()) {
		if (!ac.signal.aborted) ac.abort(`execd ${reason}`);
	}
	for (const entry of ctx.activeDelegates.values()) {
		if (!entry.controller.signal.aborted) entry.controller.abort(`execd ${reason}`);
	}

	const cancelAdmissionReason = `Admission aborted: execd ${reason}`;
	if (ctx.hadOwnership || ctx.ownsAdmission) {
		ctx.admission.cancelWaiters?.(cancelAdmissionReason);
	}
	if ((ctx.hadOwnership || ctx.ownsBashAdmission) && ctx.bashAdmission !== ctx.admission) {
		ctx.bashAdmission.cancelWaiters?.(cancelAdmissionReason);
	}

	let drainTimedOut = false;
	if (ctx.inFlightRpcs.size > 0) {
		let drainTimer: NodeJS.Timeout | undefined;
		const drainOutcome = await Promise.race([
			Promise.allSettled([...ctx.inFlightRpcs]).then(() => "drained" as const),
			new Promise<"timeout">((resolve) => {
				drainTimer = setTimeout(() => resolve("timeout"), ctx.shutdownDrainTimeoutMs);
				drainTimer.unref?.();
			}),
		]);
		if (drainTimer) clearTimeout(drainTimer);
		drainTimedOut = drainOutcome === "timeout";
	}

	if (ctx.activeDelegates.size > 0) {
		const remainingDelegates = [...ctx.activeDelegates.values()];
		const detached = process.platform !== "win32";
		const killedPids: number[] = [];
		const forceCleanups: Promise<void>[] = [];
		for (const entry of remainingDelegates) {
			const pids = new Set<number>();
			if (typeof entry.childPid === "number" && Number.isInteger(entry.childPid) && entry.childPid > 1) {
				pids.add(entry.childPid);
			}
			if (entry.childPids) {
				for (const pid of entry.childPids) {
					if (Number.isInteger(pid) && pid > 1) pids.add(pid);
				}
			}
			for (const pid of pids) {
				if (killProcessGroupBestEffort(pid, "SIGKILL", detached)) {
					killedPids.push(pid);
				}
			}
			if (entry.forceCleanup) {
				forceCleanups.push(entry.forceCleanup().catch(() => {}));
			}
		}
		if (forceCleanups.length > 0) {
			await Promise.allSettled(forceCleanups);
		}
		ctx.log({
			event: "execd.shutdown_force_killed_delegates",
			ts: Date.now(),
			reason,
			drainTimedOut,
			remainingCount: remainingDelegates.length,
			killedPids,
		});
	}

	ctx.inFlightControllers.clear();
	ctx.activeDelegates.clear();
	await ctx.delegateAdapter.dispose().catch(() => {});
	if (ctx.hadOwnership) {
		await ctx.backgroundTasks.close(`execd ${reason}`).catch(() => {});
		await ctx.admission.close().catch(() => {});
		if (ctx.bashAdmission !== ctx.admission) {
			await ctx.bashAdmission.close().catch(() => {});
		}
	} else {
		if (ctx.ownsAdmission) {
			ctx.admission.cancelWaiters?.(cancelAdmissionReason);
		}
		if (ctx.ownsBashAdmission && ctx.bashAdmission !== ctx.admission) {
			ctx.bashAdmission.cancelWaiters?.(cancelAdmissionReason);
		}
	}

	for (const sock of ctx.connections) {
		sock.end();
		sock.destroy();
	}
	ctx.connections.clear();

	await ctx.serverClosed;

	if (ctx.hadServer) {
		ctx.log({
			event: "execd.stopped",
			ts: Date.now(),
			pid: process.pid,
			uptimeMs: ctx.startedAt > 0 ? Date.now() - ctx.startedAt : 0,
			reason,
		});
	}
}

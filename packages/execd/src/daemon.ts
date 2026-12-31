// Standalone NDJSON Unix-socket IPC daemon for @leaf/execd.
// Runs as an unprivileged worker service user (isolated from secret env files and private gateways) and executes
// lightweight policy-contained tools (read, edit, write, bash, post) and delegated runs.

import type net from "node:net";
import { assertRuntimeResource, isMainModuleUrl } from "../../platform/src/index.ts";
import type { AdmissionController, OrphanReconcileReport } from "./admission/psi-cgroup.ts";
import type { PersistentHomeWorkDirRecord } from "./delegate/home-gc.ts";
import type {
	ActiveDelegateEntry,
	DelegateAdapter,
	ExecdDelegateCancelParams,
	ExecdDelegateCancelResult,
	ExecdDelegateResolvePlanParams,
	ExecdDelegateResolvePlanResult,
	ExecdDelegateRunParams,
	ExecdDelegateSteerParams,
	ExecdDelegateSteerResult,
} from "./delegate/rpc-runner.ts";
import type { SandboxDriver } from "./sandbox/driver.ts";
import {
	BashAdmissionError,
	DEFAULT_FORBIDDEN_WORKTREE_ROOTS,
	EXECD_RUNTIME_ENV_ALLOWLIST,
	filterRuntimeEnv,
	isTrustedSandboxActorKind,
	parseForbiddenWorktreeRootsEnv,
	parseSocketMode,
	resolveBashMaxConcurrency,
	verifyAuthTokenConstantTime,
	type BashAdmissionErrorCode,
} from "./tools/bash-admission.ts";
import { killDaemonActor, type InFlightToolMeta } from "./tools/daemon-tool-handler.ts";
import type { BackgroundTaskRegistry } from "./tools/index.ts";
import type { OrphanWorktreeGcReport, PruneOrphanWorktreesOptions } from "./worktree/driver.ts";
import { validateWorktreeAndWorkDir, WorkDirRefTracker } from "./worktree/validation.ts";
import {
	DEFAULT_EXECD_SOCKET_PATH,
	resolveDaemonRuntimeConfig,
	type ExecdDaemonOptions,
	type ExecdErrorPayload,
	type ExecdInboxPost,
	type ExecdPingResult,
	type ExecdRequest,
	type ExecdResponse,
	type ExecdToolCall,
	type ExecdToolResult,
	type ExecdWaitRegister,
	type ExecuteToolParams,
} from "./daemon/config.ts";
import {
	drainAndShutdownDaemon,
	logDaemonStarted,
	reconcileExecdStartupState,
	startDaemonGcLoops,
	stopDaemonGcLoops,
	WorktreeGcCoordinator,
	type DaemonGcLoopHandles,
} from "./daemon/lifecycle.ts";
import { attachDaemonSocketConnection, type DaemonConnectionContext } from "./daemon/rpc-connection.ts";
import {
	acquireExecdInstanceLockAndProbeSocket,
	bindDaemonServerSocket,
	releaseExecdInstanceLock,
	unlinkOwnedExecdSocketIfMatching,
	type ExecdInstanceLock,
	type ExecdSocketIdentity,
} from "./daemon/socket-ownership.ts";

export {
	BashAdmissionError,
	DEFAULT_EXECD_SOCKET_PATH,
	DEFAULT_FORBIDDEN_WORKTREE_ROOTS,
	EXECD_RUNTIME_ENV_ALLOWLIST,
	filterRuntimeEnv,
	isTrustedSandboxActorKind,
	parseForbiddenWorktreeRootsEnv,
	parseSocketMode,
	resolveBashMaxConcurrency,
	verifyAuthTokenConstantTime,
	type BashAdmissionErrorCode,
	type ExecdDaemonOptions,
	type ExecdDelegateCancelParams,
	type ExecdDelegateCancelResult,
	type ExecdDelegateResolvePlanParams,
	type ExecdDelegateResolvePlanResult,
	type ExecdDelegateRunParams,
	type ExecdDelegateSteerParams,
	type ExecdDelegateSteerResult,
	type ExecdErrorPayload,
	type ExecdInboxPost,
	type ExecdPingResult,
	type ExecdRequest,
	type ExecdResponse,
	type ExecdToolCall,
	type ExecdToolResult,
	type ExecdWaitRegister,
	type ExecuteToolParams,
};

export class ExecdDaemon {
	readonly socketPath: string;
	readonly socketMode: number;
	readonly authToken: string | null;
	readonly sandbox: SandboxDriver;
	readonly workerSandbox: SandboxDriver;
	readonly admission: AdmissionController;
	readonly bashAdmission: AdmissionController;
	private readonly ownsAdmission: boolean;
	private readonly ownsBashAdmission: boolean;
	readonly backgroundTasks: BackgroundTaskRegistry;
	readonly delegateAdapter: DelegateAdapter;
	readonly forbiddenWorktreeRoots: readonly string[];
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly log: (entry: Record<string, unknown>) => void;
	private server: net.Server | null = null;
	private socketIdentity: ExecdSocketIdentity | null = null;
	private instanceLock: ExecdInstanceLock | null = null;
	private acquiredInstanceOwnership = false;
	private startingPromise: Promise<void> | null = null;
	private startedAt = 0;
	private closing = false;
	private closePromise: Promise<void> | null = null;
	private readonly shutdownDrainTimeoutMs: number;
	private readonly connections = new Set<net.Socket>();
	private readonly inFlightRpcs = new Set<Promise<void>>();
	private readonly inFlightControllers = new Map<AbortController, InFlightToolMeta>();
	private readonly activeDelegates = new Map<string, ActiveDelegateEntry>();
	private readonly persistentHomeWorkDirs = new Map<string, PersistentHomeWorkDirRecord>();
	private readonly workDirTracker = new WorkDirRefTracker();
	private readonly worktreeGcOptions: PruneOrphanWorktreesOptions | false;
	private readonly worktreeGcIntervalMs: number;
	private readonly delegateHomeGcIntervalMs: number;
	private readonly gcHandles: DaemonGcLoopHandles = {
		worktreeGcHandle: null,
		delegateHomeGcHandle: null,
	};
	private readonly worktreeGcCoordinator = new WorktreeGcCoordinator();
	lastOrphanReconcile: OrphanReconcileReport | null = null;
	lastWorktreeGc: OrphanWorktreeGcReport | null = null;
	lastAuthoritativeGcPushAt = 0;

	constructor(options: ExecdDaemonOptions = {}) {
		const resolved = resolveDaemonRuntimeConfig(options, {
			activeDelegates: this.activeDelegates,
			persistentHomeWorkDirs: this.persistentHomeWorkDirs,
		});
		this.env = resolved.env;
		this.platform = resolved.platform;
		this.socketPath = resolved.socketPath;
		this.authToken = resolved.authToken;
		this.socketMode = resolved.socketMode;
		this.sandbox = resolved.sandbox;
		this.workerSandbox = resolved.workerSandbox;
		this.ownsAdmission = resolved.ownsAdmission;
		this.admission = resolved.admission;
		this.ownsBashAdmission = resolved.ownsBashAdmission;
		this.bashAdmission = resolved.bashAdmission;
		this.forbiddenWorktreeRoots = resolved.forbiddenWorktreeRoots;
		this.worktreeGcOptions = resolved.worktreeGcOptions;
		this.worktreeGcIntervalMs = resolved.worktreeGcIntervalMs;
		this.delegateHomeGcIntervalMs = resolved.delegateHomeGcIntervalMs;
		this.shutdownDrainTimeoutMs = resolved.shutdownDrainTimeoutMs;
		this.log = resolved.log;
		this.backgroundTasks = resolved.backgroundTasks;
		this.delegateAdapter = resolved.delegateAdapter;
	}

	async start(): Promise<void> {
		assertRuntimeResource(this.socketPath, "socket", "server");
		if (this.server) return;
		if (this.startingPromise) return this.startingPromise;
		this.closing = false;
		const startTask = this.performStart();
		this.startingPromise = startTask;
		try {
			await startTask;
		} finally {
			if (this.startingPromise === startTask) {
				this.startingPromise = null;
			}
		}
	}

	private releaseInstanceLock(): void {
		const owned = this.instanceLock;
		this.instanceLock = null;
		releaseExecdInstanceLock(owned);
	}

	private unlinkOwnedSocketIfMatching(): void {
		const owned = this.socketIdentity;
		this.socketIdentity = null;
		unlinkOwnedExecdSocketIfMatching(this.socketPath, owned);
	}

	private async performStart(): Promise<void> {
		if (this.server) return;
		this.instanceLock = await acquireExecdInstanceLockAndProbeSocket(this.socketPath);
		this.acquiredInstanceOwnership = true;
		if (this.closing) {
			this.acquiredInstanceOwnership = false;
			this.releaseInstanceLock();
			return;
		}
		try {
			this.lastOrphanReconcile = await reconcileExecdStartupState({
				env: this.env,
				admission: this.admission,
				bashAdmission: this.bashAdmission,
				activeDelegates: this.activeDelegates,
				delegateAdapter: this.delegateAdapter,
				persistentHomeWorkDirs: this.persistentHomeWorkDirs,
				backgroundTasks: this.backgroundTasks,
				log: this.log,
			});

			const connCtx = this.connectionContext();
			const bound = await bindDaemonServerSocket({
				socketPath: this.socketPath,
				socketMode: this.socketMode,
				onConnection: (socket) => attachDaemonSocketConnection(connCtx, socket),
			});
			this.server = bound.server;
			this.socketIdentity = bound.socketIdentity;

			try {
				this.startedAt = Date.now();
				const loops = startDaemonGcLoops({
					env: this.env,
					worktreeGcOptions: this.worktreeGcOptions,
					worktreeGcIntervalMs: this.worktreeGcIntervalMs,
					delegateHomeGcIntervalMs: this.delegateHomeGcIntervalMs,
					activeDelegates: this.activeDelegates,
					delegateAdapter: this.delegateAdapter,
					persistentHomeWorkDirs: this.persistentHomeWorkDirs,
					getSecondaryActiveWorktrees: () => this.getActiveWorkDirs(),
					getLastAuthoritativeGcPushAt: () => this.lastAuthoritativeGcPushAt,
					runWorktreeGcIfIdle: (fn) => this.worktreeGcCoordinator.runIfIdle(fn),
					onWorktreeGcReport: (r) => {
						this.lastWorktreeGc = r;
					},
					log: this.log,
				});
				this.gcHandles.worktreeGcHandle = loops.worktreeGcHandle;
				this.gcHandles.delegateHomeGcHandle = loops.delegateHomeGcHandle;
			} catch (err) {
				stopDaemonGcLoops(this.gcHandles);
				this.server = null;
				this.unlinkOwnedSocketIfMatching();
				try {
					bound.server.close();
				} catch {
					// Ignore close error
				}
				throw err;
			}
		} catch (err) {
			this.acquiredInstanceOwnership = false;
			this.releaseInstanceLock();
			throw err;
		}

		logDaemonStarted({
			startedAt: this.startedAt,
			socketPath: this.socketPath,
			socketMode: this.socketMode,
			authToken: this.authToken,
			admission: this.admission,
			sandbox: this.sandbox,
			workerSandbox: this.workerSandbox,
			log: this.log,
		});
	}

	close(reason = "shutdown", deadline?: number): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closePromise = this.performClose(reason, deadline).finally(() => {
			this.closePromise = null;
		});
		return this.closePromise;
	}

	private async performClose(reason: string, deadline?: number): Promise<void> {
		this.closing = true;
		if (this.startingPromise) {
			await this.startingPromise.catch(() => {});
		}
		const hadServer = this.server !== null;
		const hadOwnership = this.acquiredInstanceOwnership || hadServer;
		this.acquiredInstanceOwnership = false;
		stopDaemonGcLoops(this.gcHandles);

		const srv = this.server;
		this.server = null;
		// Verify (dev, ino) ownership and unlink our socket + instance lock BEFORE closing the listener or draining RPCs:
		// while `srv` is still open, our inode cannot be reused by a replacement daemon, and clearing
		// `socketIdentity` + `instanceLock` synchronously allows a rolling-restart replacement daemon to bind cleanly.
		this.unlinkOwnedSocketIfMatching();
		this.releaseInstanceLock();
		const serverClosed = srv
			? new Promise<void>((resolve) => srv.close(() => resolve()))
			: Promise.resolve();

		await drainAndShutdownDaemon({
			reason,
			hadServer,
			hadOwnership,
			startedAt: this.startedAt,
			// A co-located runner has already spent part of its shutdown budget.
			shutdownDrainTimeoutMs: deadline === undefined ? this.shutdownDrainTimeoutMs
				: Math.min(this.shutdownDrainTimeoutMs, Math.max(0, deadline - performance.now())),
			ownsAdmission: this.ownsAdmission,
			ownsBashAdmission: this.ownsBashAdmission,
			admission: this.admission,
			bashAdmission: this.bashAdmission,
			backgroundTasks: this.backgroundTasks,
			delegateAdapter: this.delegateAdapter,
			inFlightControllers: this.inFlightControllers,
			activeDelegates: this.activeDelegates,
			inFlightRpcs: this.inFlightRpcs,
			connections: this.connections,
			serverClosed,
			log: this.log,
		});
	}

	private validateWorktree(worktreeRoot: string, workDir: string, writeScope: readonly string[], tool: string) {
		return validateWorktreeAndWorkDir({
			worktreeRoot,
			workDir,
			writeScope,
			tool,
			forbiddenWorktreeRoots: this.forbiddenWorktreeRoots,
		});
	}

	private resolveSandboxForActor(actorKind?: string | null): SandboxDriver {
		return isTrustedSandboxActorKind(actorKind) ? this.sandbox : this.workerSandbox;
	}

	private connectionContext(): DaemonConnectionContext {
		return {
			connections: this.connections,
			inFlightRpcs: this.inFlightRpcs,
			inFlightControllers: this.inFlightControllers,
			activeDelegates: this.activeDelegates,
			backgroundTasks: this.backgroundTasks,
			authToken: this.authToken,
			isClosing: () => this.closing,
			getToolHandlerDeps: () => this.toolHandlerDeps(),
		};
	}

	private toolHandlerDeps() {
		return {
			env: this.env,
			socketPath: this.socketPath,
			startedAt: this.startedAt,
			admission: this.admission,
			bashAdmission: this.bashAdmission,
			backgroundTasks: this.backgroundTasks,
			workDirTracker: this.workDirTracker,
			inFlightControllers: this.inFlightControllers,
			activeDelegates: this.activeDelegates,
			persistentHomeWorkDirs: this.persistentHomeWorkDirs,
			delegateAdapter: this.delegateAdapter,
			resolveSandboxForActor: (kind?: string | null) => this.resolveSandboxForActor(kind),
			validateWorktree: (wt: string, wd: string, ws: readonly string[], tool: string) =>
				this.validateWorktree(wt, wd, ws, tool),
			forbiddenWorktreeRoots: this.forbiddenWorktreeRoots,
			worktreeGcOptions: this.worktreeGcOptions,
			getActiveWorkDirs: () => this.getActiveWorkDirs(),
			runWorktreeGcSerialized: <T>(fn: () => Promise<T>) => this.worktreeGcCoordinator.runSerialized(fn),
			onWorktreeGcReport: (report: OrphanWorktreeGcReport, pushedAt: number, dryRun: boolean) => {
				this.lastWorktreeGc = report;
				if (!dryRun) {
					this.lastAuthoritativeGcPushAt = pushedAt;
				}
			},
			log: this.log,
			platform: this.platform,
		};
	}

	getActiveWorkDirs(): string[] {
		const dirs = new Set(this.workDirTracker.listActive(this.activeDelegates));
		for (const dir of this.delegateAdapter?.persistentPool?.getRetainedWorkDirs?.() ?? []) {
			if (dir) dirs.add(dir);
		}
		return [...dirs];
	}

	async killActor(actorIdRaw: string, reason = "actor.kill") {
		return killDaemonActor(this.toolHandlerDeps(), actorIdRaw, reason);
	}
}

export function createExecdDaemon(options: ExecdDaemonOptions = {}): ExecdDaemon {
	return new ExecdDaemon(options);
}

if (isMainModuleUrl(import.meta.url)) {
	const daemon = createExecdDaemon();
	let shuttingDown = false;
	const shutdown = (signal: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		void daemon
			.close(signal)
			.then(() => process.exit(0))
			.catch((err) => {
				process.stderr.write(
					`${JSON.stringify({ event: "execd.shutdown_error", ts: Date.now(), error: err instanceof Error ? err.message : String(err) })}\n`,
				);
				process.exit(1);
			});
	};
	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
	daemon.start().catch((err) => {
		process.stderr.write(
			`${JSON.stringify({ event: "execd.start_failed", ts: Date.now(), socketPath: daemon.socketPath, error: err instanceof Error ? err.message : String(err) })}\n`,
		);
		process.exit(1);
	});
}

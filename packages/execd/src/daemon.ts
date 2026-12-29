// Standalone NDJSON Unix-socket IPC daemon for @leaf/execd.
// Runs as an unprivileged worker service user (isolated from secret env files and private gateways) and executes
// lightweight policy-contained tools (read, edit, write, bash, post) and delegated runs.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { MAX_FRAME_BYTES, readRequestFrames } from "./ndjson.ts";
import {
	isMainModuleUrl,
	assertRuntimeResource,
	isProcessAlive,
	isProductionResourcePath,
	isTestRuntime,
	isWindowsNamedPipe,
	killProcessGroupBestEffort,
	normalizeWindowsNamedPipe,
	probeUnixSocket,
	readProcessIdentity,
	resolveShortPosixSocketPath,
} from "../../platform/src/index.ts";
import {
	createAdmissionController,
	type AdmissionController,
	type AdmissionControllerOptions,
	type CgroupLimits,
	type OrphanReconcileReport,
} from "./admission/psi-cgroup.ts";
import {
	evictExecdActorPersistentHomes, resolveDelegateHomeGcIntervalMs, startDelegateHomeGcLoop, sweepExecdDelegateHomes,
	type DelegateHomeGcLoopHandle, type PersistentHomeWorkDirRecord,
} from "./delegate/home-gc.ts";
import {
	createDelegateAdapter,
	type ActiveDelegateEntry, type DelegateAdapter, type ExecdDelegateCancelParams,
	type ExecdDelegateCancelResult, type ExecdDelegateResolvePlanParams,
	type ExecdDelegateResolvePlanResult, type ExecdDelegateRunParams,
	type ExecdDelegateSteerParams, type ExecdDelegateSteerResult,
} from "./delegate/rpc-runner.ts";
import {
	SandboxUnavailableError, type SandboxDriver, type SandboxMode, type SandboxPolicy,
} from "./sandbox/driver.ts";
import {
	BashAdmissionError, createBashAdmissionController, DEFAULT_FORBIDDEN_WORKTREE_ROOTS,
	EXECD_RUNTIME_ENV_ALLOWLIST, filterRuntimeEnv, isTrustedSandboxActorKind,
	parseForbiddenWorktreeRootsEnv, parseSocketMode, resolveBashMaxConcurrency,
	resolveDaemonSandboxDrivers, verifyAuthTokenConstantTime, type BashAdmissionErrorCode,
} from "./tools/bash-admission.ts";
import {
	dispatchDaemonRpcMethod, killDaemonActor, type InFlightToolMeta,
} from "./tools/daemon-tool-handler.ts";
import {
	BackgroundTaskError, BackgroundTaskRegistry, resolveBackgroundTasksStateFilePath,
	type BackgroundTaskRegistryOptions, type SharedInboxPost, type SharedToolResult, type SharedWaitRegister,
} from "./tools/index.ts";
import {
	resolveWorktreeGcIntervalMs, startWorktreeGcLoop,
	type OrphanWorktreeGcReport, type PruneOrphanWorktreesOptions, type WorktreeGcLoopHandle,
} from "./worktree/driver.ts";
import { RpcValidationError, validateWorktreeAndWorkDir, WorkDirRefTracker } from "./worktree/validation.ts";

export {
	BashAdmissionError, DEFAULT_FORBIDDEN_WORKTREE_ROOTS, EXECD_RUNTIME_ENV_ALLOWLIST,
	filterRuntimeEnv, isTrustedSandboxActorKind, parseForbiddenWorktreeRootsEnv,
	parseSocketMode, resolveBashMaxConcurrency, verifyAuthTokenConstantTime,
	type BashAdmissionErrorCode,
};

export const DEFAULT_EXECD_SOCKET_PATH = "/run/leaf-execd/execd.sock";

export interface ExecdToolCall {
	callId?: string;
	tool: string;
	args: Record<string, unknown>;
}

export type ExecdInboxPost = SharedInboxPost;
export type ExecdWaitRegister = SharedWaitRegister;
export type ExecdToolResult = SharedToolResult;

export interface ExecdPingResult {
	ok: true;
	uid: number;
	gid: number;
	pid: number;
	uptimeMs: number;
	admissionErrorTotal?: number;
	admissionErrorCounts?: Record<string, number>;
}

export interface ExecuteToolParams {
	call: ExecdToolCall;
	workDir: string;
	worktreeRoot: string;
	writeScope?: readonly string[];
	actorId: string;
	/** Actor kind (`root` | `project` | `worker`); used to scope the capability-proxy allowlist. */
	actorKind?: string | null;
	parentId?: string | null;
	projectId?: string | null;
	runtimeEnv?: Record<string, string>;
	/** Per-proxy privileged notification token from `RunnerCtxProxy` (NEVER exposed to childEnv). */
	bgNotifyToken?: string;
	timeoutMs?: number;
	admissionWaitTimeoutMs?: number;
	cgroupLimits?: CgroupLimits;
	sandboxPolicy?: Partial<Omit<SandboxPolicy, "worktreeRoot" | "writeScope">>;
}

export interface ExecdRequest {
	id: string;
	method?: string;
	op?: string;
	token?: string;
	params?: Record<string, unknown>;
}

export interface ExecdErrorPayload {
	code: string;
	message: string;
	data?: unknown;
}

export interface ExecdResponse<T = unknown> {
	id: string;
	ok: boolean;
	stream?: true;
	event?: unknown;
	result?: T;
	error?: ExecdErrorPayload;
}

export type {
	ExecdDelegateCancelParams,
	ExecdDelegateCancelResult,
	ExecdDelegateResolvePlanParams,
	ExecdDelegateResolvePlanResult,
	ExecdDelegateRunParams,
	ExecdDelegateSteerParams,
	ExecdDelegateSteerResult,
};

export interface ExecdDaemonOptions {
	socketPath?: string;
	socketMode?: number;
	authToken?: string;
	sandbox?: SandboxDriver;
	workerSandbox?: SandboxDriver;
	sandboxMode?: SandboxMode;
	bwrapBin?: string;
	seatbeltBin?: string;
	platform?: NodeJS.Platform;
	admission?: AdmissionController;
	admissionOptions?: AdmissionControllerOptions;
	bashAdmission?: AdmissionController;
	env?: NodeJS.ProcessEnv;
	forbiddenWorktreeRoots?: readonly string[];
	worktreeGc?: PruneOrphanWorktreesOptions | false;
	worktreeGcIntervalMs?: number;
	delegateHomeGcIntervalMs?: number;
	backgroundTasks?: BackgroundTaskRegistry;
	backgroundTaskOptions?: BackgroundTaskRegistryOptions;
	delegateAdapter?: DelegateAdapter;
	shutdownDrainTimeoutMs?: number;
	log?: (entry: Record<string, unknown>) => void;
}

function defaultLog(entry: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(entry)}\n`);
}

const EXECD_LOCK_EXCL_FLAGS =
	fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
const EXECD_LOCK_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const CORRUPT_LOCK_GRACE_MS = 1_000;
const activeExecdSocketLocks = new Set<string>();

interface ExecdInstanceLockMeta {
	pid?: unknown;
	startTime?: unknown;
	token?: unknown;
	acquiredAt?: unknown;
}

function makeExecdAddrInUseError(socketPath: string, detail: string): NodeJS.ErrnoException {
	const err = new Error(`Execd IPC endpoint already in use (${detail}): ${socketPath}`) as NodeJS.ErrnoException;
	err.code = "EADDRINUSE";
	return err;
}

function isExecdLockHolderAlive(pid: number, expectedStartTime: unknown): boolean {
	if (!isProcessAlive(pid)) return false;
	if (expectedStartTime !== undefined && expectedStartTime !== null && expectedStartTime !== "") {
		const ident = readProcessIdentity(pid);
		if (ident && ident.startTime !== undefined && ident.startTime !== null) {
			if (String(ident.startTime) !== String(expectedStartTime)) {
				return false;
			}
		}
	}
	return true;
}

function isExplicitBackgroundToolArgs(args: unknown): boolean {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const rec = args as Record<string, unknown>;
	return rec.run_in_background === true || rec.background === true;
}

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
	private socketIdentity: { dev: bigint; ino: bigint } | null = null;
	private instanceLock: { lockPath: string; dev: bigint; ino: bigint } | null = null;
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
	private worktreeGcHandle: WorktreeGcLoopHandle | null = null;
	private delegateHomeGcHandle: DelegateHomeGcLoopHandle | null = null;
	private worktreeGcChain: Promise<void> = Promise.resolve();
	private worktreeGcActiveCount = 0;
	lastOrphanReconcile: OrphanReconcileReport | null = null;
	lastWorktreeGc: OrphanWorktreeGcReport | null = null;
	lastAuthoritativeGcPushAt = 0;

	constructor(options: ExecdDaemonOptions = {}) {
		const env = options.env ?? process.env;
		this.env = env;
		this.platform = options.platform ?? process.platform;
		const rawSocketPath =
			options.socketPath?.trim() ||
			(env.LEAF_EXECD_SOCK && env.LEAF_EXECD_SOCK.trim() !== ""
				? env.LEAF_EXECD_SOCK.trim()
				: DEFAULT_EXECD_SOCKET_PATH);
		this.socketPath = isWindowsNamedPipe(rawSocketPath)
			? normalizeWindowsNamedPipe(rawSocketPath)
			: resolveShortPosixSocketPath({
					canonical: path.resolve(rawSocketPath),
					shortPrefix: "e",
					platform: this.platform,
					tmpDir: env.TMPDIR?.trim() || undefined,
					reserveSiblingTemp: true,
				}).address;

		const rawToken = options.authToken ?? env.LEAF_EXECD_AUTH_TOKEN;
		this.authToken = typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : null;
		this.socketMode = parseSocketMode(options.socketMode ?? env.LEAF_EXECD_SOCK_MODE, this.authToken !== null);

		const drivers = resolveDaemonSandboxDrivers({
			env,
			sandbox: options.sandbox,
			workerSandbox: options.workerSandbox,
			sandboxMode: options.sandboxMode,
			bwrapBin: options.bwrapBin,
			seatbeltBin: options.seatbeltBin,
			platform: options.platform,
		});
		this.sandbox = drivers.defaultSandbox;
		this.workerSandbox = drivers.workerSandbox;

		this.ownsAdmission = options.admission === undefined;
		this.admission =
			options.admission ??
			createAdmissionController({
				env,
				...(options.admissionOptions ?? {}),
			});
		this.ownsBashAdmission = options.bashAdmission === undefined;
		this.bashAdmission = options.bashAdmission ?? createBashAdmissionController(env, this.admission);
		this.forbiddenWorktreeRoots = options.forbiddenWorktreeRoots ?? parseForbiddenWorktreeRootsEnv(env);
		this.worktreeGcOptions = options.worktreeGc ?? {};
		this.worktreeGcIntervalMs = resolveWorktreeGcIntervalMs(options.worktreeGcIntervalMs, env);
		this.delegateHomeGcIntervalMs = resolveDelegateHomeGcIntervalMs(options.delegateHomeGcIntervalMs, env);
		const envDrainMs = env.LEAF_EXECD_SHUTDOWN_DRAIN_MS?.trim();
		const parsedEnvDrainMs = envDrainMs && /^\d+$/.test(envDrainMs) ? Number.parseInt(envDrainMs, 10) : undefined;
		this.shutdownDrainTimeoutMs = Math.max(
			50,
			options.shutdownDrainTimeoutMs ?? parsedEnvDrainMs ?? 5_000,
		);
		this.log = options.log ?? defaultLog;
		const ignoreAmbientDataDirInTest = options.env === undefined && options.socketPath !== undefined;
		const defaultBgStateFilePath = resolveBackgroundTasksStateFilePath({
			explicitPath: options.backgroundTaskOptions?.stateFilePath,
			socketPath: this.socketPath,
			env,
			ignoreAmbientDataDirInTest,
		});
		const legacyBgStateFilePaths: string[] = [];
		if (options.backgroundTaskOptions?.stateFilePath === undefined && defaultBgStateFilePath) {
			const inTest = isTestRuntime(env) || isTestRuntime();
			const sockBase = !isWindowsNamedPipe(this.socketPath) ? path.basename(this.socketPath) : "execd.sock";
			const rawDataDir = !(inTest && ignoreAmbientDataDirInTest) ? env.LEAF_DATA_DIR?.trim() : undefined;
			if (rawDataDir && !(inTest && isProductionResourcePath(rawDataDir, "data_dir"))) {
				const dataDirCandidate = path.join(path.resolve(rawDataDir), `${sockBase}.bg-tasks.json`);
				if (
					dataDirCandidate !== defaultBgStateFilePath &&
					!(inTest && isProductionResourcePath(dataDirCandidate, "path"))
				) {
					legacyBgStateFilePaths.push(dataDirCandidate);
				}
			}
			if (!isWindowsNamedPipe(this.socketPath)) {
				const socketCandidate = `${this.socketPath}.bg-tasks.json`;
				if (
					socketCandidate !== defaultBgStateFilePath &&
					!legacyBgStateFilePaths.includes(socketCandidate) &&
					!(inTest && isProductionResourcePath(socketCandidate, "path"))
				) {
					legacyBgStateFilePaths.push(socketCandidate);
				}
			}
		}
		this.backgroundTasks =
			options.backgroundTasks ??
			new BackgroundTaskRegistry({
				env,
				log: this.log,
				socketPath: this.socketPath,
				ignoreAmbientDataDirInTest,
				legacyStateFilePaths: legacyBgStateFilePaths,
				...(options.backgroundTaskOptions ?? {}),
				stateFilePath: defaultBgStateFilePath,
			});
		this.delegateAdapter =
			options.delegateAdapter ??
			createDelegateAdapter(env, undefined, {
				onOrphanWorkDirEvict: async (entry) => {
					const hasOtherActive = Array.from(this.activeDelegates.values()).some(
						(active) => active.actorId === entry.actorId,
					);
					if (hasOtherActive) return;
					await evictExecdActorPersistentHomes(
						this.env,
						entry.actorId,
						this.activeDelegates,
						this.delegateAdapter?.persistentPool,
						this.log,
					).catch(() => {});
					if (entry.seededHome?.homeDir && !fs.existsSync(entry.seededHome.homeDir)) {
						this.persistentHomeWorkDirs.delete(entry.seededHome.homeDir);
					}
				},
			});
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

	private async acquireInstanceLockAndProbeSocket(): Promise<void> {
		assertRuntimeResource(this.socketPath, "socket", "server");
		if (isWindowsNamedPipe(this.socketPath)) {
			const outcome = await probeUnixSocket(this.socketPath);
			if (outcome === "connected" || outcome === "inconclusive") {
				throw makeExecdAddrInUseError(this.socketPath, `probe=${outcome}`);
			}
			this.acquiredInstanceOwnership = true;
			return;
		}

		const dir = path.dirname(this.socketPath);
		await fsp.mkdir(dir, { recursive: true });
		let canonicalDir = dir;
		try {
			canonicalDir = fs.realpathSync(dir);
		} catch {
			canonicalDir = path.resolve(dir);
		}
		const lockPath = `${path.join(canonicalDir, path.basename(this.socketPath))}.lock`;
		if (activeExecdSocketLocks.has(lockPath)) {
			throw makeExecdAddrInUseError(this.socketPath, "active lock in current process");
		}

		let acquiredLock: { lockPath: string; dev: bigint; ino: bigint } | null = null;
		for (let attempt = 0; attempt < 6; attempt += 1) {
			if (activeExecdSocketLocks.has(lockPath)) {
				throw makeExecdAddrInUseError(this.socketPath, "active lock in current process");
			}
			try {
				const fd = fs.openSync(lockPath, EXECD_LOCK_EXCL_FLAGS, 0o600);
				try {
					const selfIdent = readProcessIdentity(process.pid);
					const payload = JSON.stringify({
						pid: process.pid,
						startTime: selfIdent?.startTime ?? null,
						token: crypto.randomBytes(8).toString("hex"),
						acquiredAt: Date.now(),
					});
					fs.writeFileSync(fd, `${payload}\n`, "utf8");
					const fstat = fs.fstatSync(fd, { bigint: true });
					acquiredLock = { lockPath, dev: fstat.dev, ino: fstat.ino };
					activeExecdSocketLocks.add(lockPath);
				} finally {
					try {
						fs.closeSync(fd);
					} catch {
						// ignore close error
					}
				}
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code !== "EEXIST") throw err;
				if (activeExecdSocketLocks.has(lockPath)) {
					throw makeExecdAddrInUseError(this.socketPath, "active lock in current process");
				}
				let stat: fs.BigIntStats;
				try {
					stat = fs.lstatSync(lockPath, { bigint: true });
				} catch (statErr) {
					if ((statErr as NodeJS.ErrnoException)?.code === "ENOENT") continue;
					throw statErr;
				}
				if (stat.isSymbolicLink() || !stat.isFile()) {
					throw new Error(`Refusing to overwrite non-regular execd lock file: ${lockPath}`);
				}
				let raw = "";
				let readOk = false;
				try {
					const rfd = fs.openSync(lockPath, EXECD_LOCK_READ_FLAGS);
					try {
						const rfstat = fs.fstatSync(rfd, { bigint: true });
						if (rfstat.isFile() && rfstat.dev === stat.dev && rfstat.ino === stat.ino) {
							const buf = Buffer.allocUnsafe(2048);
							const bytesRead = fs.readSync(rfd, buf, 0, buf.length, 0);
							raw = buf.subarray(0, bytesRead).toString("utf8");
							readOk = true;
						}
					} finally {
						try {
							fs.closeSync(rfd);
						} catch {
							// ignore
						}
					}
				} catch (readErr) {
					if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") continue;
				}

				let meta: ExecdInstanceLockMeta | null = null;
				if (readOk && raw.trim().length > 0) {
					try {
						const parsed = JSON.parse(raw) as unknown;
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
							meta = parsed as ExecdInstanceLockMeta;
						}
					} catch {
						meta = null;
					}
				}

				const holderPid =
					typeof meta?.pid === "number" && Number.isInteger(meta.pid) && meta.pid > 0
						? meta.pid
						: null;
				if (holderPid !== null) {
					if (isExecdLockHolderAlive(holderPid, meta?.startTime)) {
						throw makeExecdAddrInUseError(this.socketPath, `lock held by live pid ${holderPid}`);
					}
				} else {
					const ageMs = Date.now() - Number(stat.mtimeMs);
					if (ageMs < CORRUPT_LOCK_GRACE_MS) {
						if (attempt < 5) {
							await new Promise((r) => setTimeout(r, 40));
							continue;
						}
						throw makeExecdAddrInUseError(this.socketPath, "lock file currently being initialized");
					}
				}

				// Stale lock from a dead process or expired corrupt lock: verify inode before unlinking.
				try {
					const cur = fs.lstatSync(lockPath, { bigint: true });
					if (cur.isFile() && !cur.isSymbolicLink() && cur.dev === stat.dev && cur.ino === stat.ino) {
						fs.unlinkSync(lockPath);
					}
				} catch (unlinkErr) {
					if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
						throw unlinkErr;
					}
				}
			}
		}

		if (!acquiredLock) {
			throw makeExecdAddrInUseError(this.socketPath, "unable to acquire execd instance lock");
		}
		this.instanceLock = acquiredLock;

		try {
			let existingStat: fs.Stats | null = null;
			try {
				existingStat = fs.lstatSync(this.socketPath);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code !== "ENOENT" && code !== "ENOTDIR") {
					throw err;
				}
			}
			if (existingStat) {
				if (existingStat.isDirectory() || existingStat.isSymbolicLink()) {
					throw new Error(`Refusing to overwrite directory or symlink at socket path: ${this.socketPath}`);
				}
				if (existingStat.isSocket()) {
					const outcome = await probeUnixSocket(this.socketPath);
					if (outcome === "connected" || outcome === "inconclusive") {
						throw makeExecdAddrInUseError(this.socketPath, `socket probe ${outcome}`);
					}
				}
			}
			this.acquiredInstanceOwnership = true;
		} catch (err) {
			this.releaseInstanceLock();
			throw err;
		}
	}

	private releaseInstanceLock(): void {
		const owned = this.instanceLock;
		this.instanceLock = null;
		if (!owned) return;
		activeExecdSocketLocks.delete(owned.lockPath);
		try {
			const cur = fs.lstatSync(owned.lockPath, { bigint: true });
			if (cur.isFile() && !cur.isSymbolicLink() && cur.dev === owned.dev && cur.ino === owned.ino) {
				fs.unlinkSync(owned.lockPath);
			}
		} catch {
			// Ignore ENOENT if already removed.
		}
	}

	private async performStart(): Promise<void> {
		if (this.server) return;
		await this.acquireInstanceLockAndProbeSocket();
		if (this.closing) {
			this.acquiredInstanceOwnership = false;
			this.releaseInstanceLock();
			return;
		}
		try {
			try {
				const report = await this.admission.reconcileOrphans();
				if (this.bashAdmission !== this.admission) {
					const bashReport = await this.bashAdmission.reconcileOrphans().catch(() => null);
					if (bashReport) {
						report.adopted.push(...bashReport.adopted);
						report.cleaned.push(...bashReport.cleaned);
						report.staleRemoved.push(...bashReport.staleRemoved);
					}
				}
				this.lastOrphanReconcile = report;
				this.log({
					event: "execd.orphans_reconciled",
					ts: Date.now(),
					adopted: report.adopted.length,
					cleaned: report.cleaned.length,
					staleRemoved: report.staleRemoved.length,
				});
			} catch (err) {
				this.lastOrphanReconcile = null;
				this.log({
					event: "execd.orphan_reconcile_failed",
					ts: Date.now(),
					error: err instanceof Error ? err.message : String(err),
				});
			}
			await sweepExecdDelegateHomes(
				this.env,
				this.activeDelegates,
				this.log,
				this.delegateAdapter?.persistentPool,
				this.persistentHomeWorkDirs,
			);
			try {
				await this.backgroundTasks.reconcileInterruptedTasks("execd_restarted");
			} catch (err) {
				this.log({
					event: "execd.bg_tasks.reconcile_failed",
					ts: Date.now(),
					error: err instanceof Error ? err.message : String(err),
				});
			}

			const isWinPipe = isWindowsNamedPipe(this.socketPath);
			let listenTarget = this.socketPath;
			let stagedBindPath: string | null = null;
			if (!isWinPipe) {
				const dir = path.dirname(this.socketPath);
				await fsp.mkdir(dir, { recursive: true });
				// Bind to a private sibling path first so Node's `net.Server.close()` can NEVER
				// unlink `this.socketPath` (which may belong to a replacement daemon by the time we close).
				for (let i = 0; i < 4; i += 1) {
					const candidate = path.join(dir, `.e${crypto.randomBytes(4).toString("hex")}`);
					if (candidate !== this.socketPath) {
						stagedBindPath = candidate;
						listenTarget = candidate;
						break;
					}
				}
			}

			const server = net.createServer((socket) => this.handleConnection(socket));
			this.server = server;

			try {
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(listenTarget, () => {
						server.removeListener("error", reject);
						resolve();
					});
				});
				if (!isWinPipe) {
					fs.chmodSync(listenTarget, this.socketMode);
					const st = fs.lstatSync(listenTarget, { bigint: true });
					if (stagedBindPath) {
						fs.renameSync(stagedBindPath, this.socketPath);
						stagedBindPath = null;
					}
					this.socketIdentity = { dev: st.dev, ino: st.ino };
				}
				this.startedAt = Date.now();
				this.worktreeGcHandle = startWorktreeGcLoop({
					options: this.worktreeGcOptions,
					intervalMs: this.worktreeGcIntervalMs,
					env: this.env,
					getSecondaryActiveWorktrees: () => this.getActiveWorkDirs(),
					getLastAuthoritativeGcPushAt: () => this.lastAuthoritativeGcPushAt,
					runExclusiveIfIdle: (fn) => this.runWorktreeGcIfIdle(fn),
					onReport: (r) => {
						this.lastWorktreeGc = r;
					},
					log: this.log,
				});
				this.delegateHomeGcHandle = startDelegateHomeGcLoop({
					env: this.env,
					activeDelegates: this.activeDelegates,
					persistentPool: this.delegateAdapter?.persistentPool,
					persistentHomeWorkDirs: this.persistentHomeWorkDirs,
					intervalMs: this.delegateHomeGcIntervalMs,
					log: this.log,
				});
			} catch (err) {
				this.stopGcLoops();
				this.server = null;
				this.unlinkOwnedSocketIfMatching();
				if (stagedBindPath) {
					try {
						fs.unlinkSync(stagedBindPath);
					} catch {
						// Ignore ENOENT
					}
				}
				try {
					server.close();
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

		this.log({
			event: "execd.started",
			ts: this.startedAt,
			pid: process.pid,
			uid: typeof process.getuid === "function" ? process.getuid() : -1,
			gid: typeof process.getgid === "function" ? process.getgid() : -1,
			socketPath: this.socketPath,
			socketMode: `0${this.socketMode.toString(8)}`,
			authRequired: this.authToken !== null,
			requestedAdmissionMode: this.admission.requestedMode,
			admissionMode: this.admission.status().mode,
			sandboxMode: this.sandbox.mode,
			sandboxBackend: this.sandbox.backend ?? "lightweight",
			workerSandboxMode: this.workerSandbox.mode,
			workerSandboxBackend: this.workerSandbox.backend ?? "lightweight",
		});
	}

	close(reason = "shutdown"): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closePromise = this.performClose(reason).finally(() => {
			this.closePromise = null;
		});
		return this.closePromise;
	}

	private unlinkOwnedSocketIfMatching(): void {
		const owned = this.socketIdentity;
		this.socketIdentity = null;
		if (!owned || isWindowsNamedPipe(this.socketPath)) return;
		try {
			const current = fs.lstatSync(this.socketPath, { bigint: true });
			if (current.dev === owned.dev && current.ino === owned.ino) {
				fs.unlinkSync(this.socketPath);
			}
		} catch {
			// Ignore ENOENT if already removed or replaced.
		}
	}

	private stopGcLoops(): void {
		this.delegateHomeGcHandle?.stop();
		this.delegateHomeGcHandle = null;
		this.worktreeGcHandle?.stop();
		this.worktreeGcHandle = null;
	}

	private async performClose(reason: string): Promise<void> {
		this.closing = true;
		if (this.startingPromise) {
			await this.startingPromise.catch(() => {});
		}
		const hadServer = this.server !== null;
		const hadOwnership = this.acquiredInstanceOwnership || hadServer;
		this.acquiredInstanceOwnership = false;
		this.stopGcLoops();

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

		for (const ac of this.inFlightControllers.keys()) {
			if (!ac.signal.aborted) ac.abort(`execd ${reason}`);
		}
		for (const entry of this.activeDelegates.values()) {
			if (!entry.controller.signal.aborted) entry.controller.abort(`execd ${reason}`);
		}
		const cancelAdmissionReason = `Admission aborted: execd ${reason}`;
		if (hadOwnership || this.ownsAdmission) {
			this.admission.cancelWaiters?.(cancelAdmissionReason);
		}
		if ((hadOwnership || this.ownsBashAdmission) && this.bashAdmission !== this.admission) {
			this.bashAdmission.cancelWaiters?.(cancelAdmissionReason);
		}

		let drainTimedOut = false;
		if (this.inFlightRpcs.size > 0) {
			let drainTimer: NodeJS.Timeout | undefined;
			const drainOutcome = await Promise.race([
				Promise.allSettled([...this.inFlightRpcs]).then(() => "drained" as const),
				new Promise<"timeout">((resolve) => {
					drainTimer = setTimeout(() => resolve("timeout"), this.shutdownDrainTimeoutMs);
					drainTimer.unref?.();
				}),
			]);
			if (drainTimer) clearTimeout(drainTimer);
			drainTimedOut = drainOutcome === "timeout";
		}

		if (this.activeDelegates.size > 0) {
			const remainingDelegates = [...this.activeDelegates.values()];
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
			this.log({
				event: "execd.shutdown_force_killed_delegates",
				ts: Date.now(),
				reason,
				drainTimedOut,
				remainingCount: remainingDelegates.length,
				killedPids,
			});
		}

		this.inFlightControllers.clear();
		this.activeDelegates.clear();
		await this.delegateAdapter.dispose().catch(() => {});
		if (hadOwnership) {
			await this.backgroundTasks.close(`execd ${reason}`).catch(() => {});
			await this.admission.close().catch(() => {});
			if (this.bashAdmission !== this.admission) {
				await this.bashAdmission.close().catch(() => {});
			}
		} else {
			if (this.ownsAdmission) {
				this.admission.cancelWaiters?.(cancelAdmissionReason);
			}
			if (this.ownsBashAdmission && this.bashAdmission !== this.admission) {
				this.bashAdmission.cancelWaiters?.(cancelAdmissionReason);
			}
		}

		for (const sock of this.connections) {
			sock.end();
			sock.destroy();
		}
		this.connections.clear();

		await serverClosed;

		if (hadServer) {
			this.log({
				event: "execd.stopped",
				ts: Date.now(),
				pid: process.pid,
				uptimeMs: this.startedAt > 0 ? Date.now() - this.startedAt : 0,
				reason,
			});
		}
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
			runWorktreeGcSerialized: <T>(fn: () => Promise<T>) => this.runWorktreeGcSerialized(fn),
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

	private runWorktreeGcSerialized<T>(fn: () => Promise<T>): Promise<T> {
		this.worktreeGcActiveCount += 1;
		const run = this.worktreeGcChain.then(fn, fn);
		this.worktreeGcChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run.finally(() => {
			this.worktreeGcActiveCount = Math.max(0, this.worktreeGcActiveCount - 1);
		});
	}

	private async runWorktreeGcIfIdle(fn: () => Promise<void>): Promise<boolean> {
		if (this.worktreeGcActiveCount > 0) return false;
		await this.runWorktreeGcSerialized(fn);
		return true;
	}

	async killActor(actorIdRaw: string, reason = "actor.kill") {
		return killDaemonActor(this.toolHandlerDeps(), actorIdRaw, reason);
	}

	private handleConnection(socket: net.Socket): void {
		this.connections.add(socket);
		const unrespondedToolCalls = new Map<string, string>();
		let disconnected = false;
		const writeResponse = (resp: ExecdResponse) => {
			const pendingCallId = !resp.stream ? unrespondedToolCalls.get(resp.id) : undefined;
			const wasPromotedBg =
				Boolean(pendingCallId) &&
				resp.ok &&
				(resp.result as { backgrounded?: boolean } | undefined)?.backgrounded === true;
			let outbound = resp;
			let json = JSON.stringify(outbound);
			const frameBytes = Buffer.byteLength(json, "utf8");
			if (frameBytes > MAX_FRAME_BYTES && outbound.error?.code !== "FRAME_TOO_LARGE") {
				if (resp.stream) return;
				if (wasPromotedBg && pendingCallId) {
					void this.backgroundTasks.killByOriginCallId(pendingCallId, "response_frame_too_large").catch(() => {});
				}
				outbound = {
					id: resp.id,
					ok: false,
					error: {
						code: "FRAME_TOO_LARGE",
						message: `Execd response frame (${frameBytes} bytes) exceeds maximum allowed size (${MAX_FRAME_BYTES} bytes)`,
					},
				};
				json = JSON.stringify(outbound);
			}
			if (!disconnected && !socket.destroyed && !socket.writableEnded) {
				if (pendingCallId) {
					unrespondedToolCalls.delete(resp.id);
				}
				socket.write(`${json}\n`, (err) => {
					if (err && pendingCallId && outbound.ok && wasPromotedBg) {
						void this.backgroundTasks.killByOriginCallId(pendingCallId, "client_disconnected").catch(() => {});
					}
				});
			} else if (pendingCallId) {
				unrespondedToolCalls.delete(resp.id);
				void this.backgroundTasks.killByOriginCallId(pendingCallId, "client_disconnected").catch(() => {});
			}
		};

		readRequestFrames(socket, (line) => {
			const rpcPromise = this.handleLine(line, writeResponse, socket, unrespondedToolCalls, () => disconnected)
				.catch(() => {})
				.finally(() => {
					this.inFlightRpcs.delete(rpcPromise);
				});
			this.inFlightRpcs.add(rpcPromise);
		});

		const onDisconnect = () => {
			if (disconnected) return;
			disconnected = true;
			this.connections.delete(socket);
			for (const entry of this.activeDelegates.values()) {
				if (entry.owner === socket && !entry.controller.signal.aborted) {
					entry.controller.abort("client_disconnected");
				}
			}
			const callIdsToReap = new Set<string>(unrespondedToolCalls.values());
			unrespondedToolCalls.clear();
			for (const [ac, meta] of this.inFlightControllers) {
				if (meta.owner === socket) {
					if (!ac.signal.aborted) ac.abort("client_disconnected");
				}
			}
			for (const callId of callIdsToReap) {
				void this.backgroundTasks.killByOriginCallId(callId, "client_disconnected").catch(() => {});
			}
		};
		socket.on("close", onDisconnect);
		socket.on("error", onDisconnect);
	}

	private async handleLine(
		line: string,
		writeResponse: (resp: ExecdResponse) => void,
		socket?: net.Socket,
		unrespondedToolCalls?: Map<string, string>,
		isDisconnected?: () => boolean,
	): Promise<void> {
		let req: ExecdRequest;
		try {
			req = JSON.parse(line) as ExecdRequest;
		} catch {
			writeResponse({ id: "unknown", ok: false, error: { code: "INVALID_JSON", message: "Malformed JSON request" } });
			return;
		}

		const id = typeof req.id === "string" && req.id.length > 0 ? req.id : "unknown";
		const method = typeof req.method === "string" ? req.method : typeof req.op === "string" ? req.op : "";

		if (this.closing) {
			writeResponse({ id, ok: false, error: { code: "DAEMON_CLOSING", message: "execd daemon is shutting down" } });
			return;
		}

		if (this.authToken !== null && !verifyAuthTokenConstantTime(req.token, this.authToken)) {
			writeResponse({ id, ok: false, error: { code: "UNAUTHORIZED", message: "Invalid or missing execd auth token" } });
			return;
		}

		if (method === "executeTool" && unrespondedToolCalls && id !== "unknown") {
			const rawCall =
				req.params && typeof req.params === "object" && !Array.isArray(req.params)
					? (req.params as { call?: unknown }).call
					: undefined;
			if (rawCall && typeof rawCall === "object" && !Array.isArray(rawCall)) {
				const callObj = rawCall as { callId?: unknown; args?: unknown };
				const callId = typeof callObj.callId === "string" ? callObj.callId.trim() : "";
				if (callId && !isExplicitBackgroundToolArgs(callObj.args)) {
					if (isDisconnected?.()) {
						void this.backgroundTasks.killByOriginCallId(callId, "client_disconnected").catch(() => {});
						return;
					}
					unrespondedToolCalls.set(id, callId);
				}
			}
		}

		try {
			await dispatchDaemonRpcMethod(this.toolHandlerDeps(), id, method, req.params, writeResponse, socket);
		} catch (err) {
			if (err instanceof RpcValidationError) {
				writeResponse({ id, ok: false, error: { code: err.code, message: err.message, data: err.data } });
				return;
			}
			if (
				err instanceof SandboxUnavailableError ||
				err instanceof BashAdmissionError ||
				err instanceof BackgroundTaskError
			) {
				writeResponse({ id, ok: false, error: { code: err.code, message: err.message } });
				return;
			}
			writeResponse({
				id,
				ok: false,
				error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
			});
		} finally {
			unrespondedToolCalls?.delete(id);
		}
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

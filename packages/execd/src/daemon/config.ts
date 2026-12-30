// Configuration types, default constants, and dependency bootstrap for `ExecdDaemon`.

import fs from "node:fs";
import path from "node:path";
import {
	isProductionResourcePath,
	isTestRuntime,
	isWindowsNamedPipe,
	normalizeWindowsNamedPipe,
	resolveShortPosixSocketPath,
} from "../../../platform/src/index.ts";
import {
	createAdmissionController,
	type AdmissionController,
	type AdmissionControllerOptions,
	type CgroupLimits,
} from "../admission/psi-cgroup.ts";
import {
	evictExecdActorPersistentHomes,
	resolveDelegateHomeGcIntervalMs,
	type PersistentHomeWorkDirRecord,
} from "../delegate/home-gc.ts";
import {
	createDelegateAdapter,
	type ActiveDelegateEntry,
	type DelegateAdapter,
} from "../delegate/rpc-runner.ts";
import type { SandboxDriver, SandboxMode, SandboxPolicy } from "../sandbox/driver.ts";
import {
	createBashAdmissionController,
	parseForbiddenWorktreeRootsEnv,
	parseSocketMode,
	resolveDaemonSandboxDrivers,
} from "../tools/bash-admission.ts";
import {
	BackgroundTaskRegistry,
	resolveBackgroundTasksStateFilePath,
	type BackgroundTaskRegistryOptions,
	type SharedInboxPost,
	type SharedToolResult,
	type SharedWaitRegister,
} from "../tools/index.ts";
import {
	resolveWorktreeGcIntervalMs,
	type PruneOrphanWorktreesOptions,
} from "../worktree/driver.ts";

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

export interface ResolvedDaemonRuntimeConfig {
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	socketPath: string;
	authToken: string | null;
	socketMode: number;
	sandbox: SandboxDriver;
	workerSandbox: SandboxDriver;
	ownsAdmission: boolean;
	admission: AdmissionController;
	ownsBashAdmission: boolean;
	bashAdmission: AdmissionController;
	forbiddenWorktreeRoots: readonly string[];
	worktreeGcOptions: PruneOrphanWorktreesOptions | false;
	worktreeGcIntervalMs: number;
	delegateHomeGcIntervalMs: number;
	shutdownDrainTimeoutMs: number;
	log: (entry: Record<string, unknown>) => void;
	backgroundTasks: BackgroundTaskRegistry;
	delegateAdapter: DelegateAdapter;
}

export function defaultDaemonLog(entry: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify(entry)}\n`);
}

function resolveLegacyBgStateFilePaths(params: {
	explicitStateFilePath: string | null | undefined;
	defaultBgStateFilePath: string | null | undefined;
	socketPath: string;
	env: NodeJS.ProcessEnv;
	ignoreAmbientDataDirInTest: boolean;
}): string[] {
	const {
		explicitStateFilePath,
		defaultBgStateFilePath,
		socketPath,
		env,
		ignoreAmbientDataDirInTest,
	} = params;
	const legacyBgStateFilePaths: string[] = [];
	if (explicitStateFilePath !== undefined || !defaultBgStateFilePath) {
		return legacyBgStateFilePaths;
	}
	const inTest = isTestRuntime(env) || isTestRuntime();
	const sockBase = !isWindowsNamedPipe(socketPath) ? path.basename(socketPath) : "execd.sock";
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
	if (!isWindowsNamedPipe(socketPath)) {
		const socketCandidate = `${socketPath}.bg-tasks.json`;
		if (
			socketCandidate !== defaultBgStateFilePath &&
			!legacyBgStateFilePaths.includes(socketCandidate) &&
			!(inTest && isProductionResourcePath(socketCandidate, "path"))
		) {
			legacyBgStateFilePaths.push(socketCandidate);
		}
	}
	return legacyBgStateFilePaths;
}

export function resolveDaemonRuntimeConfig(
	options: ExecdDaemonOptions,
	state: {
		activeDelegates: Map<string, ActiveDelegateEntry>;
		persistentHomeWorkDirs: Map<string, PersistentHomeWorkDirRecord>;
	},
): ResolvedDaemonRuntimeConfig {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const rawSocketPath =
		options.socketPath?.trim() ||
		(env.LEAF_EXECD_SOCK && env.LEAF_EXECD_SOCK.trim() !== ""
			? env.LEAF_EXECD_SOCK.trim()
			: DEFAULT_EXECD_SOCKET_PATH);
	const socketPath = isWindowsNamedPipe(rawSocketPath)
		? normalizeWindowsNamedPipe(rawSocketPath)
		: resolveShortPosixSocketPath({
				canonical: path.resolve(rawSocketPath),
				shortPrefix: "e",
				platform,
				tmpDir: env.TMPDIR?.trim() || undefined,
				reserveSiblingTemp: true,
			}).address;

	const rawToken = options.authToken ?? env.LEAF_EXECD_AUTH_TOKEN;
	const authToken = typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : null;
	const socketMode = parseSocketMode(options.socketMode ?? env.LEAF_EXECD_SOCK_MODE, authToken !== null);

	const drivers = resolveDaemonSandboxDrivers({
		env,
		sandbox: options.sandbox,
		workerSandbox: options.workerSandbox,
		sandboxMode: options.sandboxMode,
		bwrapBin: options.bwrapBin,
		seatbeltBin: options.seatbeltBin,
		platform: options.platform,
	});

	const ownsAdmission = options.admission === undefined;
	const admission =
		options.admission ??
		createAdmissionController({
			env,
			...(options.admissionOptions ?? {}),
		});
	const ownsBashAdmission = options.bashAdmission === undefined;
	const bashAdmission = options.bashAdmission ?? createBashAdmissionController(env, admission);
	const forbiddenWorktreeRoots = options.forbiddenWorktreeRoots ?? parseForbiddenWorktreeRootsEnv(env);
	const worktreeGcOptions = options.worktreeGc ?? {};
	const worktreeGcIntervalMs = resolveWorktreeGcIntervalMs(options.worktreeGcIntervalMs, env);
	const delegateHomeGcIntervalMs = resolveDelegateHomeGcIntervalMs(options.delegateHomeGcIntervalMs, env);
	const envDrainMs = env.LEAF_EXECD_SHUTDOWN_DRAIN_MS?.trim();
	const parsedEnvDrainMs = envDrainMs && /^\d+$/.test(envDrainMs) ? Number.parseInt(envDrainMs, 10) : undefined;
	const shutdownDrainTimeoutMs = Math.max(
		50,
		options.shutdownDrainTimeoutMs ?? parsedEnvDrainMs ?? 5_000,
	);
	const log = options.log ?? defaultDaemonLog;

	const ignoreAmbientDataDirInTest = options.env === undefined && options.socketPath !== undefined;
	const defaultBgStateFilePath = resolveBackgroundTasksStateFilePath({
		explicitPath: options.backgroundTaskOptions?.stateFilePath,
		socketPath,
		env,
		ignoreAmbientDataDirInTest,
	});
	const legacyBgStateFilePaths = resolveLegacyBgStateFilePaths({
		explicitStateFilePath: options.backgroundTaskOptions?.stateFilePath,
		defaultBgStateFilePath,
		socketPath,
		env,
		ignoreAmbientDataDirInTest,
	});
	const backgroundTasks =
		options.backgroundTasks ??
		new BackgroundTaskRegistry({
			env,
			log,
			socketPath,
			ignoreAmbientDataDirInTest,
			legacyStateFilePaths: legacyBgStateFilePaths,
			...(options.backgroundTaskOptions ?? {}),
			stateFilePath: defaultBgStateFilePath,
		});

	let delegateAdapter: DelegateAdapter;
	delegateAdapter =
		options.delegateAdapter ??
		createDelegateAdapter(env, undefined, {
			onOrphanWorkDirEvict: async (entry) => {
				const hasOtherActive = Array.from(state.activeDelegates.values()).some(
					(active) => active.actorId === entry.actorId,
				);
				if (hasOtherActive) return;
				await evictExecdActorPersistentHomes(
					env,
					entry.actorId,
					state.activeDelegates,
					delegateAdapter?.persistentPool,
					log,
				).catch(() => {});
				if (entry.seededHome?.homeDir && !fs.existsSync(entry.seededHome.homeDir)) {
					state.persistentHomeWorkDirs.delete(entry.seededHome.homeDir);
				}
			},
		});

	return {
		env,
		platform,
		socketPath,
		authToken,
		socketMode,
		sandbox: drivers.defaultSandbox,
		workerSandbox: drivers.workerSandbox,
		ownsAdmission,
		admission,
		ownsBashAdmission,
		bashAdmission,
		forbiddenWorktreeRoots,
		worktreeGcOptions,
		worktreeGcIntervalMs,
		delegateHomeGcIntervalMs,
		shutdownDrainTimeoutMs,
		log,
		backgroundTasks,
		delegateAdapter,
	};
}

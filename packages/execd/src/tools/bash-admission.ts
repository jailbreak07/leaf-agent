// Daemon helper module: role-tiered sandbox driver resolution, AdmissionController gating
// for `bash` tool execution, socket/token/env validation helpers (keeps `daemon.ts` <= 800 LOC).

import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
	isProductionResourcePath,
	isTestRuntime,
	readPathEnv,
} from "../../../platform/src/index.ts";
import {
	createAdmissionController,
	resolveDefaultAdmissionStateBase,
	type AdmissionController,
	type AdmissionLease,
	type CgroupLimits,
} from "../admission/psi-cgroup.ts";
import {
	createSandboxDriver,
	sanitizeSandboxChildEnv,
	type SandboxDriver,
	type SandboxMode,
} from "../sandbox/driver.ts";

/**
 * Strict allowlist of non-secret environment variables accepted from callers in `runtimeEnv`.
 * All other keys (and any secret-like key) are dropped before reaching child processes.
 */
export const EXECD_RUNTIME_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
	"PATH", "HOME", "LANG", "TERM", "TZ", "TMPDIR", "TEMP", "TMP",
	"COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV", "PORT",
	"GIT_PAGER", "PAGER", "GH_PAGER", "MANPAGER", "SYSTEMD_PAGER", "GIT_TERMINAL_PROMPT",
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"http_proxy", "https_proxy", "all_proxy", "no_proxy",
	"LEAF_KERNEL_SOCK", "LEAF_CTX_PROXY_SOCK", "LEAF_STATE_DB", "LEAF_TRACES_DIR",
	"LEAF_UPLOADS_DIR", "LEAF_ATTACHMENTS_DIR",
	"LEAF_ACTOR_ID", "LEAF_TURN_ID", "LEAF_LEASE_EPOCH", "LEAF_PROJECT_ID", "LEAF_SANDBOX_ROOT", "LEAF_WORKTREE_ROOT",
	"LEAF_DELIVERABLES_DIR", "LEAF_DATA_DIR", "LEAF_GATEWAY_PORT", "LEAF_BUILD_ID", "LEAF_ROOT_TOKEN",
	"LEAF_CODEX_DISABLE_WORKSPACE_NETWORK",
]);

/**
 * Read-only deployment paths that must NEVER be used as a mutable worktreeRoot.
 * Populated via env/config (`LEAF_FORBIDDEN_WORKTREE_ROOTS`, `LEAF_RELEASES_DIR`, `LEAF_CURRENT_DIR`).
 */
export const DEFAULT_FORBIDDEN_WORKTREE_ROOTS: readonly string[] = [];

export function parseForbiddenWorktreeRootsEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const roots: string[] = [];
	const pushSplit = (raw: string | undefined): void => {
		if (!raw) return;
		for (const part of raw.split(",")) {
			const trimmed = part.trim();
			if (trimmed) roots.push(trimmed);
		}
	};
	pushSplit(env.LEAF_FORBIDDEN_WORKTREE_ROOTS);
	pushSplit(env.LEAF_RELEASES_DIR);
	pushSplit(env.LEAF_CURRENT_DIR);
	return [...new Set(roots)];
}

export function parseSocketMode(
	raw: string | number | undefined,
	hasAuthToken: boolean,
): number {
	const fallback = hasAuthToken ? 0o666 : 0o660;
	if (raw === undefined) return fallback;
	if (typeof raw === "number") {
		if (!Number.isInteger(raw) || raw < 0 || raw > 0o777) {
			throw new Error(`Invalid LEAF_EXECD_SOCK_MODE: ${raw}`);
		}
		return raw;
	}
	const trimmed = raw.trim();
	if (!trimmed) return fallback;
	if (!/^0?[0-7]{3}$/.test(trimmed)) {
		throw new Error(`Invalid LEAF_EXECD_SOCK_MODE=${JSON.stringify(raw)} (expected octal e.g. 0660)`);
	}
	return Number.parseInt(trimmed, 8);
}

/**
 * Constant-time token verification using SHA-256 digest comparison to prevent
 * both byte-level and length-based timing side channels.
 */
export function verifyAuthTokenConstantTime(
	provided: unknown,
	expected: string,
): boolean {
	if (typeof provided !== "string" || provided.length === 0) {
		return false;
	}
	const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
	const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
	return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Filters caller-supplied `runtimeEnv` against `EXECD_RUNTIME_ENV_ALLOWLIST` and
 * runs `sanitizeSandboxChildEnv` to guarantee zero secret env leakage.
 */
export function filterRuntimeEnv(
	runtimeEnv: Record<string, unknown> | undefined,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	if (!runtimeEnv || typeof runtimeEnv !== "object") return {};
	const candidate: NodeJS.ProcessEnv = {};
	const stringEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(runtimeEnv)) {
		if (typeof value !== "string") continue;
		stringEnv[key] = value;
		if (platform === "win32" && /^path$/i.test(key)) {
			continue;
		}
		if (!EXECD_RUNTIME_ENV_ALLOWLIST.has(key) && !key.startsWith("LC_")) {
			continue;
		}
		candidate[key] = value;
	}
	if (platform === "win32") {
		const mergedWinPath = readPathEnv(stringEnv, "win32");
		if (mergedWinPath) {
			candidate.PATH = mergedWinPath;
		}
	}
	const sanitized = sanitizeSandboxChildEnv({}, candidate);
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(sanitized)) {
		if (v !== undefined) out[k] = v;
	}
	return out;
}

/** Returns `true` only for trusted platform roles (`root` | `project`) permitted explicit `lightweight` mode. */
export function isTrustedSandboxActorKind(actorKind?: string | null): boolean {
	const norm = actorKind?.trim().toLowerCase() ?? "";
	return norm === "root" || norm === "project";
}

interface ResolveDaemonSandboxDriversInput {
	readonly env: NodeJS.ProcessEnv;
	readonly sandbox?: SandboxDriver;
	readonly workerSandbox?: SandboxDriver;
	readonly sandboxMode?: SandboxMode;
	readonly bwrapBin?: string;
	readonly seatbeltBin?: string;
	readonly platform?: NodeJS.Platform;
}

/**
 * Sandbox Mode Policy for ExecdDaemon:
 * - Explicit caller-injected `sandbox` (and optional `workerSandbox`) is honored directly.
 * - Otherwise ALL actors (including `worker`) respect the configured `defaultSandbox` mode
 *   (`LEAF_SANDBOX_MODE=lightweight` by default, leaving sandboxing to each CLI/Harness's
 *   native sandbox & config; `local` for dev/tests; `strict` only when explicitly configured).
 */
export function resolveDaemonSandboxDrivers(
	input: ResolveDaemonSandboxDriversInput,
): { defaultSandbox: SandboxDriver; workerSandbox: SandboxDriver } {
	const sharedOpts = {
		env: input.env,
		...(input.bwrapBin !== undefined ? { bwrapBin: input.bwrapBin } : {}),
		...(input.seatbeltBin !== undefined ? { seatbeltBin: input.seatbeltBin } : {}),
		...(input.platform !== undefined ? { platform: input.platform } : {}),
	};

	const defaultSandbox =
		input.sandbox ??
		createSandboxDriver({
			...sharedOpts,
			...(input.sandboxMode ? { mode: input.sandboxMode } : {}),
		});

	return {
		defaultSandbox,
		workerSandbox: input.workerSandbox ?? defaultSandbox,
	};
}

export type BashAdmissionErrorCode = "ADMISSION_TIMEOUT" | "ADMISSION_ABORTED" | "ADMISSION_REJECTED";

/**
 * Resolves the dedicated `bash` tool concurrency budget (separate from long-lived `delegate.run`
 * slots so active delegates never starve or deadlock short-lived `bash` calls).
 */
export function resolveBashMaxConcurrency(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.LEAF_BASH_MAX_CONCURRENCY?.trim();
	if (raw) {
		const parsed = Number(raw);
		if (!Number.isFinite(parsed) || parsed < 1) {
			throw new Error(`Invalid env LEAF_BASH_MAX_CONCURRENCY=${JSON.stringify(raw)} (expected number >= 1)`);
		}
		return Math.floor(parsed);
	}
	return Math.max(16, os.cpus().length * 2);
}

/**
 * Creates a dedicated `AdmissionController` semaphore for `executeTool("bash")`, inheriting
 * the requested mode and PSI/cgroup settings from the primary controller while keeping
 * an independent concurrency pool and persisted cgroup registry file.
 */
export function createBashAdmissionController(
	env: NodeJS.ProcessEnv,
	primaryAdmission?: AdmissionController,
	opts?: { dataDir?: string; dbPath?: string },
): AdmissionController {
	const defaultStateBase = resolveDefaultAdmissionStateBase({
		dataDir: opts?.dataDir,
		dbPath: opts?.dbPath,
		env,
	});
	const inTest = isTestRuntime(env) || isTestRuntime();
	const rawEnvBashStateFile = env.LEAF_BASH_ADMISSION_STATE_FILE?.trim();
	const envBashStateFile =
		rawEnvBashStateFile && !(inTest && isProductionResourcePath(rawEnvBashStateFile, "path"))
			? rawEnvBashStateFile
			: undefined;
	const derivedStateFile = envBashStateFile
		? path.resolve(envBashStateFile)
		: primaryAdmission?.stateFilePath
			? `${primaryAdmission.stateFilePath.replace(/\.json$/i, "")}-bash.json`
			: path.join(defaultStateBase, "leaf-execd-bash-cgroups.json");

	return createAdmissionController({
		env,
		...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
		...(opts?.dbPath !== undefined ? { dbPath: opts.dbPath } : {}),
		maxConcurrency: resolveBashMaxConcurrency(env),
		stateFilePath: derivedStateFile,
		...(primaryAdmission
			? {
					mode: primaryAdmission.requestedMode,
					platform: primaryAdmission.platform,
					psiCpuPath: primaryAdmission.psiCpuPath,
					psiMemoryPath: primaryAdmission.psiMemoryPath,
					psiThresholds: primaryAdmission.psiThresholds,
					cgroupRoot: primaryAdmission.cgroupRoot,
					pollIntervalMs: primaryAdmission.pollIntervalMs,
				}
			: {}),
	});
}

export class BashAdmissionError extends Error {
	readonly code: BashAdmissionErrorCode;

	constructor(code: BashAdmissionErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "BashAdmissionError";
		this.code = code;
	}
}

interface ExecuteWithBashAdmissionInput<T> {
	readonly admission: AdmissionController;
	readonly callId?: string;
	readonly limits?: CgroupLimits;
	readonly waitTimeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly allowForwardProgress?: boolean;
	readonly run: (
		onSpawn: (pid: number) => Promise<void>,
		detachAdmissionSlot: () => Promise<() => Promise<void>>,
	) => Promise<T>;
}

/**
 * Executes a `bash` tool call through `AdmissionController.acquire(...)`, attaches the spawned
 * child PID to the lease's cgroup (when available), maps acquisition errors cleanly, and
 * guarantees `lease.release()` in `finally` (unless promoted to background via `detachAdmissionSlot`).
 */
export async function executeWithBashAdmission<T>(
	input: ExecuteWithBashAdmissionInput<T>,
): Promise<T> {
	const base = input.callId?.trim() || "bash";
	const leaseId = `bash-${base}-${crypto.randomBytes(6).toString("hex")}`;

	let lease: AdmissionLease | null = null;
	try {
		try {
			lease = await input.admission.acquire(leaseId, {
				...(input.limits ? { limits: input.limits } : {}),
				...(input.waitTimeoutMs !== undefined && input.waitTimeoutMs > 0
					? { waitTimeoutMs: input.waitTimeoutMs }
					: {}),
				...(input.signal ? { signal: input.signal } : {}),
				...(input.allowForwardProgress ? { allowForwardProgress: true } : {}),
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/timed out/i.test(msg)) {
				throw new BashAdmissionError("ADMISSION_TIMEOUT", msg, { cause: err });
			}
			if (/aborted/i.test(msg)) {
				throw new BashAdmissionError("ADMISSION_ABORTED", msg, { cause: err });
			}
			throw new BashAdmissionError("ADMISSION_REJECTED", msg, { cause: err });
		}

		const acquiredLease = lease;
		return await input.run(
			async (pid: number) => {
				await acquiredLease.attachPid(pid);
			},
			async () => {
				if (acquiredLease.detachSlot) {
					return acquiredLease.detachSlot();
				}
				await acquiredLease.release().catch(() => {});
				return async () => {};
			},
		);
	} finally {
		if (lease) {
			await lease.release().catch(() => {});
		}
	}
}

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	PolicyStore,
	isProductionResourcePath,
	isTestRuntime,
	resolvePolicyFilePath,
} from "../../../platform/src/index.ts";
import {
	createCallCgroupDir, isDirectoryWritable, killAndRemoveCgroupTree,
	reconcilePersistedCgroupOrphans, resolveDefaultAdmissionStateBase, sanitizeCallId,
	sweepStaleCgroupRegistryTmpFiles, writePersistedCgroupRegistry,
	type CgroupLimits, type OrphanReconcileReport, type PersistedCallCgroup,
	type ResolveDefaultAdmissionStateBaseOptions, type SweepStaleCgroupRegistryTmpOptions,
} from "./cgroup-v2.ts";
import {
	createCgroupErrorTracker, enqueueAdmissionWaiter, isPsiUnderPressure, parseNumberEnv,
	parseProcStatStartTime, parsePsiContent, readPidStartTime, readPsiSnapshot,
	resolveEffectivePsiThresholds,
	type AdmissionWaiter, type CgroupErrorTracker, type PsiResource, type PsiSnapshot,
	type PsiStats, type PsiThresholds,
} from "./psi-monitor.ts";

export {
	isPsiUnderPressure, parseProcStatStartTime, parsePsiContent, readPidStartTime,
	readPsiSnapshot, resolveDefaultAdmissionStateBase, sanitizeCallId,
	sweepStaleCgroupRegistryTmpFiles,
	type CgroupLimits, type OrphanReconcileReport, type PersistedCallCgroup,
	type PsiResource, type PsiSnapshot, type PsiStats, type PsiThresholds,
	type ResolveDefaultAdmissionStateBaseOptions, type SweepStaleCgroupRegistryTmpOptions,
};

export type AdmissionMode = "linux-psi-cgroup" | "linux-psi-only" | "local-concurrency";
type RequestedAdmissionMode = AdmissionMode | "auto";

function parseAdmissionMode(raw: string | undefined): RequestedAdmissionMode {
	const mode = raw?.trim().toLowerCase() || "auto";
	if (mode === "auto" || mode === "local-concurrency" || mode === "linux-psi-only" || mode === "linux-psi-cgroup") {
		return mode;
	}
	throw new Error(`Invalid LEAF_ADMISSION_MODE=${JSON.stringify(raw)} (expected auto|local-concurrency|linux-psi-only|linux-psi-cgroup)`);
}

export interface AdmissionLease {
	readonly callId: string;
	readonly mode: AdmissionMode;
	readonly cgroupPath: string | null;
	readonly acquiredAt: number;
	attachPid(pid: number): Promise<void>;
	/** Frees the concurrency slot immediately while keeping any cgroup alive until the returned cleanup runs. */
	detachSlot?(): Promise<() => Promise<void>>;
	release(): Promise<void>;
}

export interface AcquireOptions {
	limits?: CgroupLimits;
	waitTimeoutMs?: number;
	signal?: AbortSignal;
	/** Allows one idle forward-progress slot under CPU-only PSI pressure. */
	allowForwardProgress?: boolean;
}

export type PsiReader = (
	cpuPath: string,
	memoryPath: string,
) => Promise<PsiSnapshot | null> | PsiSnapshot | null;

export interface AdmissionControllerOptions {
	env?: NodeJS.ProcessEnv;
	mode?: RequestedAdmissionMode;
	platform?: NodeJS.Platform;
	maxConcurrency?: number;
	psiCpuPath?: string;
	psiMemoryPath?: string;
	readPsi?: PsiReader;
	psiThresholds?: Partial<PsiThresholds>;
	policyFilePath?: string;
	policyPath?: string;
	dataDir?: string;
	dbPath?: string;
	cgroupRoot?: string | null;
	stateFilePath?: string;
	pollIntervalMs?: number;
	warnLogStream?: { write: (chunk: string) => unknown };
	warnRateLimitMs?: number;
}

export interface AdmissionStatus {
	mode: AdmissionMode;
	activeCount: number;
	queuedCount: number;
	maxConcurrency: number;
	psiAvailable: boolean;
	cgroupAvailable: boolean;
	lastPsi: PsiSnapshot | null;
	totalErrors: number;
	errorCounts: Record<string, number>;
}

export class AdmissionController {
	readonly requestedMode: RequestedAdmissionMode;
	readonly platform: NodeJS.Platform;
	readonly maxConcurrency: number;
	readonly psiCpuPath: string;
	readonly psiMemoryPath: string;
	readonly readPsi: PsiReader;
	private readonly explicitPsiThresholds: Partial<PsiThresholds>;
	private readonly basePsiThresholds: PsiThresholds;
	private readonly policyStore: PolicyStore;
	readonly cgroupRoot: string | null;
	readonly stateFilePath: string;
	readonly pollIntervalMs: number;
	private readonly env: NodeJS.ProcessEnv;

	private mode: AdmissionMode = "local-concurrency";
	private psiAvailable = false;
	private cgroupAvailable = false;
	private initialized = false;
	private initPromise: Promise<AdmissionStatus> | null = null;
	private lastPsi: PsiSnapshot | null = null;
	private activeCalls = new Map<string, PersistedCallCgroup>();
	private detachedCgroups = new Map<string, PersistedCallCgroup>();
	private failedCleanupCgroups = new Map<string, PersistedCallCgroup>();
	private registryPreservedCorrupt = false;
	private waiters: AdmissionWaiter<PersistedCallCgroup>[] = [];
	private pumpTimer: NodeJS.Timeout | undefined;
	private pumping = false;
	private pumpAgain = false;
	private closed = false;
	private cancelGeneration = 0;
	private lastCancelReason = "AdmissionController closed";
	private persistChain: Promise<void> = Promise.resolve();
	private readonly errors: CgroupErrorTracker;

	constructor(options: AdmissionControllerOptions = {}) {
		const env = options.env ?? process.env;
		this.env = env;
		this.requestedMode = parseAdmissionMode(options.mode ?? env.LEAF_ADMISSION_MODE);
		this.platform = options.platform ?? process.platform;
		this.maxConcurrency =
			options.maxConcurrency ??
			parseNumberEnv(env, "LEAF_MAX_CONCURRENCY", Math.max(2, os.cpus().length), 1);
		// Tests often pass a minimal daemon env. Keep the runner's PSI fixtures
		// in that case, while letting admission tests supply their own samples.
		const testEnv = isTestRuntime() ? process.env : undefined;
		this.psiCpuPath = options.psiCpuPath ?? env.LEAF_PSI_CPU_PATH ?? testEnv?.LEAF_PSI_CPU_PATH ?? "/proc/pressure/cpu";
		this.psiMemoryPath = options.psiMemoryPath ?? env.LEAF_PSI_MEMORY_PATH ?? testEnv?.LEAF_PSI_MEMORY_PATH ?? "/proc/pressure/memory";
		this.readPsi = options.readPsi ?? readPsiSnapshot;
		this.explicitPsiThresholds = options.psiThresholds ? { ...options.psiThresholds } : {};
		this.basePsiThresholds = {
			cpuSomeAvg10: options.psiThresholds?.cpuSomeAvg10 ?? parseNumberEnv(env, "LEAF_PSI_CPU_MAX_AVG10", 60, 0),
			memorySomeAvg10: options.psiThresholds?.memorySomeAvg10 ?? parseNumberEnv(env, "LEAF_PSI_MEM_MAX_AVG10", 40, 0),
			memoryFullAvg10: options.psiThresholds?.memoryFullAvg10 ?? parseNumberEnv(env, "LEAF_PSI_MEM_FULL_MAX_AVG10", 15, 0),
		};
		const policyFilePath = resolvePolicyFilePath({
			policyFilePath: options.policyFilePath ?? options.policyPath,
			dataDir: options.dataDir,
			dbPath: options.dbPath,
			env,
		});
		this.policyStore = new PolicyStore({ policyFilePath, env });
		const envCgroupRoot = env.LEAF_CGROUP_ROOT?.trim();
		this.cgroupRoot =
			options.cgroupRoot !== undefined ? options.cgroupRoot : (envCgroupRoot ? path.resolve(envCgroupRoot) : null);
		const defaultStateBase = resolveDefaultAdmissionStateBase({
			dataDir: options.dataDir,
			dbPath: options.dbPath,
			env,
		});
		const inTest = testEnv !== undefined || isTestRuntime(env);
		const explicitStateFile = options.stateFilePath?.trim();
		const rawEnvStateFile = env.LEAF_ADMISSION_STATE_FILE?.trim();
		const envStateFile =
			rawEnvStateFile && !(inTest && isProductionResourcePath(rawEnvStateFile, "path"))
				? rawEnvStateFile
				: undefined;
		this.stateFilePath = explicitStateFile
			? path.resolve(explicitStateFile)
			: envStateFile
				? path.resolve(envStateFile)
				: path.join(defaultStateBase, "leaf-execd-cgroups.json");
		this.pollIntervalMs = options.pollIntervalMs ?? parseNumberEnv(env, "LEAF_PSI_POLL_MS", 200, 10);
		this.errors = createCgroupErrorTracker(options.warnLogStream, options.warnRateLimitMs);
	}

	private readonly recordCgroupError = (op: string, err: unknown, extra?: Record<string, unknown>): void => {
		this.errors.record(op, err, extra);
	};

	get psiThresholds(): PsiThresholds {
		return resolveEffectivePsiThresholds(
			this.explicitPsiThresholds,
			this.policyStore.getSnapshot().policy.psiThresholds,
			this.basePsiThresholds,
		);
	}

	private get cgroupsEnabled(): boolean {
		return this.requestedMode === "auto" || this.requestedMode === "linux-psi-cgroup";
	}

	async init(): Promise<AdmissionStatus> {
		if (this.initialized) return this.status();
		if (this.initPromise) return this.initPromise;
		this.initPromise = (async () => {
			// A container can see host-wide PSI even when it has its own concurrency budget.
			if (this.platform === "linux" && this.requestedMode !== "local-concurrency") {
				const psi = await this.readPsi(this.psiCpuPath, this.psiMemoryPath);
				this.psiAvailable = psi !== null;
				this.lastPsi = psi;
				if (this.cgroupsEnabled && this.cgroupRoot) {
					this.cgroupAvailable = await isDirectoryWritable(this.cgroupRoot);
					if (!this.cgroupAvailable) {
						this.recordCgroupError("cgroup_probe", new Error(`cgroupRoot not writable: ${this.cgroupRoot}`), {
							cgroupRoot: this.cgroupRoot,
						});
					}
				}
			}
			this.mode =
				this.psiAvailable && this.cgroupAvailable
					? "linux-psi-cgroup"
					: this.psiAvailable
						? "linux-psi-only"
						: "local-concurrency";
			this.initialized = true;
			return this.status();
		})();
		try {
			return await this.initPromise;
		} finally {
			this.initPromise = null;
		}
	}

	status(): AdmissionStatus {
		const errSnap = this.errors.snapshot();
		return {
			mode: this.mode,
			activeCount: this.activeCalls.size,
			queuedCount: this.waiters.length,
			maxConcurrency: this.maxConcurrency,
			psiAvailable: this.psiAvailable,
			cgroupAvailable: this.cgroupAvailable,
			lastPsi: this.lastPsi,
			totalErrors: errSnap.totalErrors,
			errorCounts: errSnap.errorCounts,
		};
	}

	private async backupCorruptRegistryBeforeOverwrite(): Promise<boolean> {
		let st: fs.Stats;
		try {
			st = await fsp.lstat(this.stateFilePath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				// File was already removed externally; nothing forensic left to preserve.
				return true;
			}
			this.recordCgroupError("preserve_corrupt_registry", err, { stateFilePath: this.stateFilePath });
			return false;
		}
		if (st.isSymbolicLink() || !st.isFile()) {
			this.recordCgroupError(
				"preserve_corrupt_registry",
				new Error(`Refusing to overwrite non-regular or symlinked cgroup registry: ${this.stateFilePath}`),
				{ stateFilePath: this.stateFilePath },
			);
			return false;
		}
		const ts = Date.now();
		for (let attempt = 0; attempt < 8; attempt += 1) {
			const suffix = attempt === 0 ? `${ts}` : `${ts}-${attempt}`;
			const backupPath = `${this.stateFilePath}.corrupt-${suffix}`;
			try {
				await fsp.copyFile(this.stateFilePath, backupPath, fs.constants.COPYFILE_EXCL);
				if (process.platform !== "win32") {
					await fsp.chmod(backupPath, 0o600).catch(() => {});
				}
				return true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
				this.recordCgroupError("preserve_corrupt_registry", err, {
					stateFilePath: this.stateFilePath,
					backupPath,
				});
				return false;
			}
		}
		this.recordCgroupError(
			"preserve_corrupt_registry",
			new Error(`Unable to allocate unique corrupt registry backup path for ${this.stateFilePath}`),
			{ stateFilePath: this.stateFilePath },
		);
		return false;
	}

	private persistRegistry(): Promise<void> {
		const byCallId = new Map<string, PersistedCallCgroup>();
		for (const e of this.failedCleanupCgroups.values()) {
			if (e.cgroupPath !== "") byCallId.set(e.callId, e);
		}
		for (const e of this.detachedCgroups.values()) {
			if (e.cgroupPath !== "") byCallId.set(e.callId, e);
		}
		for (const e of this.activeCalls.values()) {
			if (e.cgroupPath !== "") byCallId.set(e.callId, e);
		}
		const entries = [...byCallId.values()];
		this.persistChain = this.persistChain
			.then(async () => {
				if (this.registryPreservedCorrupt) {
					if (entries.length === 0) {
						return;
					}
					const backedUp = await this.backupCorruptRegistryBeforeOverwrite();
					if (!backedUp) {
						return;
					}
					this.registryPreservedCorrupt = false;
				}
				if (entries.length === 0 && !this.cgroupAvailable && !fs.existsSync(this.stateFilePath)) {
					return;
				}
				await writePersistedCgroupRegistry(this.stateFilePath, entries, this.env);
			})
			.catch((err) => this.recordCgroupError("persist_registry", err, { stateFilePath: this.stateFilePath }));
		return this.persistChain;
	}

	async reconcileOrphans(opts: { killOrphans?: boolean } = {}): Promise<OrphanReconcileReport> {
		this.closed = false;
		await this.init();
		// A mode that opts out of cgroups must leave any existing registry untouched.
		if (!this.cgroupsEnabled) return { adopted: [], cleaned: [], staleRemoved: [] };
		const stateDir = path.resolve(path.dirname(this.stateFilePath));
		const sweepDirs = isTestRuntime(this.env)
			? new Set([stateDir])
			: new Set([stateDir, path.resolve(this.env.TMPDIR?.trim() || os.tmpdir())]);
		for (const dir of sweepDirs) {
			await sweepStaleCgroupRegistryTmpFiles(dir).catch(() => 0);
		}
		let registryLoadFailed = false;
		const report = await reconcilePersistedCgroupOrphans({
			stateFilePath: this.stateFilePath,
			cgroupRoot: this.cgroupRoot,
			platform: this.platform,
			killOrphans: opts.killOrphans ?? true,
			activeCalls: this.activeCalls,
			detachedCgroups: this.detachedCgroups,
			failedEntries: this.failedCleanupCgroups,
			onRegistryLoadError: () => {
				registryLoadFailed = true;
				this.registryPreservedCorrupt = true;
			},
			onError: this.recordCgroupError,
		});
		if (!registryLoadFailed) {
			this.registryPreservedCorrupt = false;
			await this.persistRegistry();
		}
		return report;
	}

	/**
	 * PSI is a backpressure signal, but CPU pressure alone must not make an idle
	 * admission controller unable to start any work. When there are no other
	 * active calls, allow one forward-progress slot unless memory full pressure
	 * indicates an OOM-like condition. Subsequent slots remain gated by PSI.
	 */
	private async checkPsiOk(allowForwardProgress = false): Promise<boolean> {
		if (!this.psiAvailable) return true;
		const snapshot = await this.readPsi(this.psiCpuPath, this.psiMemoryPath);
		this.lastPsi = snapshot;
		if (!snapshot) {
			this.recordCgroupError("psi_probe", new Error("failed to read PSI snapshot"), {
				psiCpuPath: this.psiCpuPath,
				psiMemoryPath: this.psiMemoryPath,
			});
			return true;
		}
		const thresholds = this.psiThresholds;
		if (!isPsiUnderPressure(snapshot, thresholds)) return true;
		if (!allowForwardProgress) return false;
		const memoryFullAvg10 = snapshot.memory.full?.avg10 ?? 0;
		return memoryFullAvg10 < thresholds.memoryFullAvg10;
	}

	private schedulePump(): void {
		if (this.closed || this.pumpTimer || this.waiters.length === 0) return;
		this.pumpTimer = setTimeout(async () => {
			this.pumpTimer = undefined;
			await this.pumpWaiters();
			if (!this.closed && this.waiters.length > 0) this.schedulePump();
		}, this.pollIntervalMs);
		this.pumpTimer.unref();
	}

	private async pumpWaiters(): Promise<void> {
		if (this.closed) {
			this.cancelWaiters("AdmissionController closed");
			return;
		}
		if (this.pumping) {
			this.pumpAgain = true;
			return;
		}
		this.pumping = true;
		try {
			await this.init();
			if (this.closed) {
				this.cancelWaiters("AdmissionController closed");
				return;
			}
			do {
				this.pumpAgain = false;
				while (!this.closed && this.waiters.length > 0) {
					if (this.activeCalls.size >= this.maxConcurrency) break;
					if (!(await this.checkPsiOk(this.activeCalls.size === 0 && this.waiters[0]?.allowForwardProgress === true))) break;
					if (this.closed) {
						this.cancelWaiters("AdmissionController closed");
						return;
					}
					if (this.waiters.length === 0 || this.activeCalls.size >= this.maxConcurrency) break;
					const next = this.waiters.shift()!;
					next.cleanup();
					const record: PersistedCallCgroup = { callId: next.callId, cgroupPath: "", createdAt: Date.now() };
					this.activeCalls.set(next.callId, record);
					next.resolve(record);
				}
			} while (!this.closed && this.pumpAgain && this.waiters.length > 0);
		} finally {
			this.pumping = false;
		}
	}

	private enqueueWaiter(
		callId: string,
		opts: AcquireOptions,
		front = false,
		expectedGeneration?: number,
	): Promise<PersistedCallCgroup> {
		if (opts.signal?.aborted) {
			return Promise.reject(new Error(`Admission aborted while waiting for call "${callId}"`));
		}
		if (this.closed) {
			return Promise.reject(new Error("AdmissionController closed"));
		}
		if (expectedGeneration !== undefined && this.cancelGeneration !== expectedGeneration) {
			return Promise.reject(new Error(this.lastCancelReason));
		}
		return enqueueAdmissionWaiter(this.waiters, callId, opts, front, () => this.schedulePump());
	}

	cancelWaiters(reason = "AdmissionController closed"): void {
		this.cancelGeneration += 1;
		this.lastCancelReason = reason;
		if (this.pumpTimer) {
			clearTimeout(this.pumpTimer);
			this.pumpTimer = undefined;
		}
		while (this.waiters.length > 0) {
			const w = this.waiters.shift()!;
			w.cleanup();
			w.reject(new Error(reason));
		}
	}

	async acquire(callId: string, opts: AcquireOptions = {}): Promise<AdmissionLease> {
		if (opts.signal?.aborted) throw new Error(`Admission aborted before acquire for call "${callId}"`);
		if (this.closed) throw new Error("AdmissionController closed");
		const startGeneration = this.cancelGeneration;
		const assertNotCancelled = (phase: "before" | "while") => {
			if (opts.signal?.aborted) {
				throw new Error(`Admission aborted ${phase} waiting for call "${callId}"`.replace("before waiting for", "before acquire for"));
			}
			if (this.closed) {
				throw new Error("AdmissionController closed");
			}
			if (this.cancelGeneration !== startGeneration) {
				throw new Error(this.lastCancelReason);
			}
		};

		let slotKey = callId;
		while (
			this.activeCalls.has(slotKey) ||
			this.detachedCgroups.has(slotKey) ||
			this.waiters.some((w) => w.callId === slotKey)
		) {
			slotKey = `${callId}-${crypto.randomBytes(4).toString("hex")}`;
		}

		let record: PersistedCallCgroup | undefined;
		if (this.waiters.length === 0 && this.activeCalls.size < this.maxConcurrency && !this.activeCalls.has(slotKey)) {
			record = { callId: slotKey, cgroupPath: "", createdAt: Date.now() };
			this.activeCalls.set(slotKey, record);
		}

		try {
			if (record) {
				await this.init();
				assertNotCancelled("before");
				if (!(await this.checkPsiOk(this.activeCalls.size <= 1 && opts.allowForwardProgress === true))) {
					this.activeCalls.delete(slotKey);
					record = undefined;
					assertNotCancelled("while");
					record = await this.enqueueWaiter(slotKey, opts, true, startGeneration);
				}
			} else {
				const waitPromise = this.enqueueWaiter(slotKey, opts, false, startGeneration);
				if (!this.initialized) void this.init().then(() => this.pumpWaiters());
				record = await waitPromise;
			}
			assertNotCancelled("before");

			const cgroupPath =
				this.cgroupAvailable && this.cgroupRoot
					? await createCallCgroupDir({
							cgroupRoot: this.cgroupRoot,
							callId: slotKey,
							limits: opts.limits,
							onError: this.recordCgroupError,
						})
					: null;
			record.cgroupPath = cgroupPath ?? "";
			record.createdAt = Date.now();
			if (cgroupPath) await this.persistRegistry();

			let fullyReleased = false;
			let releasing = false;
			let slotDetached = false;
			let inFlightAttachPid: Promise<void> | null = null;
			const controller = this;
			const finalRecord = record;

			const teardownCgroup = async (): Promise<void> => {
				if (inFlightAttachPid) await inFlightAttachPid.catch(() => {});
				fullyReleased = true;
				if (cgroupPath) {
					controller.detachedCgroups.delete(slotKey);
					const removed = await killAndRemoveCgroupTree({
						cgroupRoot: controller.cgroupRoot,
						cgroupPath,
						platform: controller.platform,
						trackedPid: finalRecord.pid,
						trackedPidStartTime: finalRecord.pidStartTime,
						onError: controller.recordCgroupError,
					});
					if (!removed) {
						controller.failedCleanupCgroups.set(slotKey, finalRecord);
					} else {
						controller.failedCleanupCgroups.delete(slotKey);
					}
					await controller.persistRegistry();
				}
			};

			return {
				callId,
				mode: this.mode,
				cgroupPath,
				acquiredAt: finalRecord.createdAt,
				async attachPid(pid: number): Promise<void> {
					if (fullyReleased || releasing) return;
					const run = (async () => {
						if (fullyReleased) return;
						finalRecord.pid = pid;
						if (controller.platform === "linux") {
							const startTime = await readPidStartTime(pid);
							if (fullyReleased) return;
							if (startTime !== undefined) finalRecord.pidStartTime = startTime;
						}
						if (!fullyReleased && cgroupPath) {
							await fsp
								.writeFile(path.join(cgroupPath, "cgroup.procs"), `${pid}\n`)
								.catch((err) => controller.recordCgroupError("attach_pid", err, { cgroupPath, pid }));
							if (!fullyReleased) await controller.persistRegistry();
						}
					})();
					const tracked = inFlightAttachPid ? inFlightAttachPid.then(() => run, () => run) : run;
					inFlightAttachPid = tracked.finally(() => {
						if (inFlightAttachPid === tracked) inFlightAttachPid = null;
					});
					await tracked;
				},
				async detachSlot(): Promise<() => Promise<void>> {
					if (fullyReleased || releasing || slotDetached) return async () => {};
					slotDetached = true;
					controller.activeCalls.delete(slotKey);
					if (cgroupPath) controller.detachedCgroups.set(slotKey, finalRecord);
					await controller.pumpWaiters();
					return async () => {
						if (fullyReleased || releasing) return;
						releasing = true;
						await teardownCgroup();
					};
				},
				async release(): Promise<void> {
					if (fullyReleased || releasing || slotDetached) return;
					releasing = true;
					controller.activeCalls.delete(slotKey);
					await teardownCgroup();
					await controller.pumpWaiters();
				},
			};
		} catch (err) {
			if (record) {
				this.activeCalls.delete(slotKey);
				if (!this.closed && this.waiters.length > 0) {
					void this.pumpWaiters();
				}
			}
			throw err;
		}
	}

	close(): Promise<void> {
		this.closed = true;
		this.cancelWaiters("AdmissionController closed");
		const toClean: PersistedCallCgroup[] = [];
		for (const [key, entry] of [...this.activeCalls.entries()]) {
			this.activeCalls.delete(key);
			if (entry.cgroupPath) toClean.push(entry);
		}
		for (const [key, entry] of [...this.detachedCgroups.entries()]) {
			this.detachedCgroups.delete(key);
			if (entry.cgroupPath) toClean.push(entry);
		}
		if (toClean.length === 0) {
			return this.persistChain;
		}
		return (async () => {
			await Promise.allSettled(
				toClean.map(async (entry) => {
					const removed = await killAndRemoveCgroupTree({
						cgroupRoot: this.cgroupRoot,
						cgroupPath: entry.cgroupPath,
						platform: this.platform,
						trackedPid: entry.pid,
						trackedPidStartTime: entry.pidStartTime,
						onError: this.recordCgroupError,
					});
					if (!removed) {
						this.failedCleanupCgroups.set(entry.callId, entry);
					} else {
						this.failedCleanupCgroups.delete(entry.callId);
					}
				}),
			);
			await this.persistRegistry();
		})();
	}
}

export function createAdmissionController(options: AdmissionControllerOptions = {}): AdmissionController {
	return new AdmissionController(options);
}

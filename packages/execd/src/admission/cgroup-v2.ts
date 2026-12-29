// Linux cgroup v2 directory lifecycle, collision-free 96-char callId sanitization,
// orphan cgroup reconciliation, and persisted call->cgroup registry helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	assertNotProdResourceInTest,
	isProductionResourcePath,
	isTestRuntime,
} from "../../../platform/src/index.ts";
import { isPidAlive, readPidStartTime } from "./psi-monitor.ts";

export interface CgroupLimits {
	memoryMaxBytes?: number;
	cpuQuotaUs?: number;
	cpuPeriodUs?: number;
	pidsMax?: number;
}

export interface PersistedCallCgroup {
	callId: string;
	cgroupPath: string;
	pid?: number;
	pidStartTime?: string;
	createdAt: number;
}

export interface OrphanReconcileReport {
	adopted: PersistedCallCgroup[];
	cleaned: PersistedCallCgroup[];
	staleRemoved: PersistedCallCgroup[];
}

type CgroupErrorRecorder = (
	op: string,
	err: unknown,
	extra?: Record<string, unknown>,
) => void;

const CGROUP_EVENTS_POLL_MAX = 12;
const CGROUP_RMDIR_RETRY_MAX = 8;
const CGROUP_RETRY_DELAY_MS = 25;
const SYNTHETIC_CGROUP_FILES = new Set([
	"memory.max", "cpu.max", "pids.max", "cgroup.procs", "cgroup.kill", "cgroup.events",
]);

const sleepMs = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		t.unref?.();
	});

/**
 * Sanitizes a `callId` into a safe cgroup directory suffix (`<= 96` chars).
 * When `clean.length > 96`, preserves full suffix entropy via a 16-hex-char SHA-256 digest
 * (`${clean.slice(0, 79)}-${sha256_16}` = exact 96 chars) so long reused `callId`s never collide.
 */
export function sanitizeCallId(callId: string): string {
	const clean = callId.replace(/[^a-zA-Z0-9._-]/g, "_");
	if (clean.length <= 96) return clean;
	const hashSuffix = crypto.createHash("sha256").update(callId).digest("hex").slice(0, 16);
	return `${clean.slice(0, 79)}-${hashSuffix}`;
}

let cachedCgroup2Mounts: string[] | null = null;

function isCgroup2MountPath(targetPath: string): boolean {
	const resolved = path.resolve(targetPath);
	if (cachedCgroup2Mounts === null) {
		try {
			const raw = fs.readFileSync("/proc/self/mounts", "utf8");
			cachedCgroup2Mounts = raw
				.split("\n")
				.map((l) => l.split(" "))
				.filter((p) => p[2] === "cgroup2" && p[1])
				.map((p) => path.resolve(p[1]!));
		} catch {
			cachedCgroup2Mounts = [];
		}
	}
	const mounts = cachedCgroup2Mounts.length > 0 ? cachedCgroup2Mounts : ["/sys/fs/cgroup"];
	return mounts.some(
		(m) => resolved === m || resolved.startsWith(m.endsWith(path.sep) ? m : `${m}${path.sep}`),
	);
}

async function waitForCgroupUnpopulated(cgroupPath: string): Promise<void> {
	const eventsFile = path.join(cgroupPath, "cgroup.events");
	for (let i = 0; i < CGROUP_EVENTS_POLL_MAX; i += 1) {
		try {
			const raw = await fsp.readFile(eventsFile, "utf8");
			if (/(?:^|\n)populated\s+0(?:\s|$)/.test(raw)) return;
		} catch {
			return;
		}
		if (i + 1 < CGROUP_EVENTS_POLL_MAX) await sleepMs(CGROUP_RETRY_DELAY_MS);
	}
}

async function collectSubdirsPostOrder(rootPath: string): Promise<string[]> {
	const out: string[] = [];
	const visit = async (dir: string): Promise<void> => {
		let entries: fs.Dirent[];
		try {
			entries = await fsp.readdir(dir, { withFileTypes: true });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
			throw err;
		}
		for (const ent of entries) {
			if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
			await visit(path.join(dir, ent.name));
		}
		out.push(dir);
	};
	await visit(rootPath);
	return out;
}

async function rmdirCgroupDir(dirPath: string, onCgroup2: boolean): Promise<void> {
	for (let attempt = 0; attempt < CGROUP_RMDIR_RETRY_MAX; attempt += 1) {
		try {
			await fsp.rmdir(dirPath);
			return;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			if (code === "EBUSY" && attempt + 1 < CGROUP_RMDIR_RETRY_MAX) {
				await sleepMs(CGROUP_RETRY_DELAY_MS);
				continue;
			}
			if (code === "ENOTEMPTY" && !onCgroup2) {
				const entries = await fsp.readdir(dirPath, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
				for (const ent of entries) {
					if (!ent.isSymbolicLink() && ent.isFile() && SYNTHETIC_CGROUP_FILES.has(ent.name)) {
						await fsp.unlink(path.join(dirPath, ent.name)).catch(() => {});
					}
				}
				try {
					await fsp.rmdir(dirPath);
					return;
				} catch (retryErr) {
					if ((retryErr as NodeJS.ErrnoException).code === "ENOENT") return;
					throw retryErr;
				}
			}
			throw err;
		}
	}
}

export async function isDirectoryWritable(dirPath: string): Promise<boolean> {
	try {
		await fsp.mkdir(dirPath, { recursive: true });
		await fsp.access(dirPath, fs.constants.W_OK | fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

interface LoadPersistedCgroupRegistryResult {
	readonly status: "ok" | "missing" | "corrupt" | "unreadable" | "unsafe";
	readonly entries: PersistedCallCgroup[];
	readonly error?: unknown;
}

async function loadPersistedCgroupRegistryDetailed(
	stateFilePath: string,
): Promise<LoadPersistedCgroupRegistryResult> {
	try {
		const resolvedFile = path.resolve(stateFilePath);
		const parentDir = path.dirname(resolvedFile);
		const parentBase = path.basename(parentDir);
		const grandDir = path.dirname(parentDir);
		const grandBase = path.basename(grandDir);
		const ownUid = typeof process.getuid === "function" ? process.getuid() : null;
		const isTestUnderLeafExecd = parentBase.startsWith("test-") && isPrivateExecdStateDirName(grandBase);
		const isLeafExecd = isPrivateExecdStateDirName(parentBase);

		const parentSt = await fsp.lstat(parentDir);
		if (parentSt.isSymbolicLink() && !isSystemTmpDir(parentDir)) {
			return { status: "unsafe", entries: [], error: makeEpermError(`Refusing symlinked cgroup registry directory: ${parentDir}`) };
		}
		if (isTestUnderLeafExecd) {
			const grandSt = await fsp.lstat(grandDir);
			if (grandSt.isSymbolicLink() || !grandSt.isDirectory()) {
				return { status: "unsafe", entries: [], error: makeEpermError(`Unsafe cgroup registry parent: ${grandDir}`) };
			}
			if (process.platform !== "win32" && ((ownUid !== null && grandSt.uid !== ownUid) || (grandSt.mode & 0o022) !== 0)) {
				return { status: "unsafe", entries: [], error: makeEpermError(`Unsafe ownership/mode on cgroup registry parent: ${grandDir}`) };
			}
		}
		if ((isLeafExecd || isTestUnderLeafExecd) && process.platform !== "win32") {
			if (!parentSt.isDirectory() || (ownUid !== null && parentSt.uid !== ownUid) || (parentSt.mode & 0o022) !== 0) {
				return { status: "unsafe", entries: [], error: makeEpermError(`Unsafe ownership/mode on cgroup registry directory: ${parentDir}`) };
			}
		}

		const fileSt = await fsp.lstat(resolvedFile);
		if (fileSt.isSymbolicLink() || !fileSt.isFile()) {
			return { status: "unsafe", entries: [], error: makeEpermError(`Refusing non-regular or symlinked cgroup registry file: ${resolvedFile}`) };
		}
		if ((isLeafExecd || isTestUnderLeafExecd) && process.platform !== "win32" && ownUid !== null && fileSt.uid !== ownUid) {
			return { status: "unsafe", entries: [], error: makeEpermError(`Unsafe owner on cgroup registry file: ${resolvedFile}`) };
		}

		let raw: string;
		try {
			raw = await fsp.readFile(resolvedFile, "utf8");
		} catch (readErr) {
			if ((readErr as NodeJS.ErrnoException).code === "ENOENT") {
				return { status: "missing", entries: [] };
			}
			return { status: "unreadable", entries: [], error: readErr };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (parseErr) {
			return { status: "corrupt", entries: [], error: parseErr };
		}
		if (!Array.isArray(parsed)) {
			return {
				status: "corrupt",
				entries: [],
				error: new Error(`Persisted cgroup registry must be a JSON array: ${resolvedFile}`),
			};
		}
		const entries = parsed.filter(
			(item): item is PersistedCallCgroup =>
				Boolean(item) &&
				typeof item.callId === "string" &&
				typeof item.cgroupPath === "string" &&
				typeof item.createdAt === "number",
		);
		return { status: "ok", entries };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { status: "missing", entries: [] };
		}
		return { status: "unreadable", entries: [], error: err };
	}
}

export interface ResolveDefaultAdmissionStateBaseOptions {
	dataDir?: string;
	dbPath?: string;
	env?: NodeJS.ProcessEnv;
	uid?: number | null;
	pid?: number;
}

export interface SweepStaleCgroupRegistryTmpOptions {
	maxAgeMs?: number;
	uid?: number | null;
	nowMs?: number;
}

const STALE_CGROUP_REGISTRY_TMP_RE =
	/^leaf-execd-(?:bash-)?cgroups(?:-bash)?\.json\.\d+(?:\.\d+)?(?:\.[0-9a-f]{8})?\.tmp$/i;

let tmpWriteSeq = 0;

function isSystemTmpDir(dirPath: string): boolean {
	return path.resolve(dirPath) === path.resolve(os.tmpdir());
}

function makeEpermError(message: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code: "EPERM" });
}

function isPrivateExecdStateDirName(dirBaseName: string): boolean {
	return dirBaseName === "leaf-execd" || dirBaseName.startsWith("leaf-execd-");
}

async function validateRegistryDir(
	dirPath: string,
	opts: { ownUid: number | null; enforcePrivateOwnership: boolean },
): Promise<void> {
	const st = await fsp.lstat(dirPath);
	if (st.isSymbolicLink()) {
		if (isSystemTmpDir(dirPath)) {
			const targetSt = await fsp.stat(dirPath);
			if (!targetSt.isDirectory()) {
				throw makeEpermError(`EPERM: cgroup registry directory is not a directory: ${dirPath}`);
			}
			return;
		}
		throw makeEpermError(`EPERM: refusing symlinked cgroup registry directory: ${dirPath}`);
	}
	if (!st.isDirectory()) {
		throw makeEpermError(`EPERM: cgroup registry parent is not a directory: ${dirPath}`);
	}
	if (opts.enforcePrivateOwnership && process.platform !== "win32") {
		if (opts.ownUid !== null && st.uid !== opts.ownUid) {
			throw makeEpermError(
				`EPERM: cgroup registry directory ${dirPath} is owned by uid ${st.uid}, expected ${opts.ownUid}`,
			);
		}
		if ((st.mode & 0o022) !== 0) {
			try {
				await fsp.chmod(dirPath, 0o700);
			} catch (chmodErr) {
				throw makeEpermError(
					`EPERM: failed to tighten permissions on cgroup registry directory ${dirPath}: ${chmodErr instanceof Error ? chmodErr.message : String(chmodErr)}`,
				);
			}
			const st2 = await fsp.lstat(dirPath);
			if (st2.isSymbolicLink() || !st2.isDirectory()) {
				throw makeEpermError(`EPERM: cgroup registry directory changed during validation: ${dirPath}`);
			}
			if (opts.ownUid !== null && st2.uid !== opts.ownUid) {
				throw makeEpermError(
					`EPERM: cgroup registry directory ${dirPath} is owned by uid ${st2.uid}, expected ${opts.ownUid}`,
				);
			}
			if ((st2.mode & 0o022) !== 0) {
				throw makeEpermError(
					`EPERM: cgroup registry directory ${dirPath} remains group/world-writable (mode 0${(st2.mode & 0o777).toString(8)})`,
				);
			}
		}
	}
}

async function mkdirAndValidateRegistryDir(
	dirPath: string,
	opts: { ownUid: number | null; enforcePrivateOwnership: boolean },
): Promise<void> {
	try {
		await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
	}
	await validateRegistryDir(dirPath, opts);
}

async function ensureSafeRegistryParentDir(parentDir: string, ownUid: number | null): Promise<void> {
	const resolvedParent = path.resolve(parentDir);
	const base = path.basename(resolvedParent);
	const grandParent = path.dirname(resolvedParent);
	const grandBase = path.basename(grandParent);
	const isTestUnderLeafExecd = base.startsWith("test-") && isPrivateExecdStateDirName(grandBase);
	const isLeafExecd = isPrivateExecdStateDirName(base);

	if (isTestUnderLeafExecd) {
		await mkdirAndValidateRegistryDir(grandParent, { ownUid, enforcePrivateOwnership: true });
		await mkdirAndValidateRegistryDir(resolvedParent, { ownUid, enforcePrivateOwnership: true });
		return;
	}

	await mkdirAndValidateRegistryDir(resolvedParent, { ownUid, enforcePrivateOwnership: isLeafExecd });
}

/**
 * Resolves the default directory for persisted cgroup registry state files:
 * 1. `opts.dataDir`
 * 2. `path.dirname(opts.dbPath)` (excluding SQLite in-memory paths)
 * 3. `env.LEAF_DATA_DIR` (ignored in test runtimes when pointing to a production resource path)
 * 4. Per-UID subdir under `env.TMPDIR || os.tmpdir()` (`leaf-execd-<uid>` or `leaf-execd`),
 *    with an extra `test-<pid>` subdir in test runtimes so test runners never clobber a
 *    live daemon's registry under the same UID.
 */
export function resolveDefaultAdmissionStateBase(
	opts: ResolveDefaultAdmissionStateBaseOptions = {},
): string {
	const dataDir = opts.dataDir?.trim();
	if (dataDir) {
		return path.resolve(dataDir);
	}
	const dbPath = opts.dbPath?.trim();
	if (dbPath && dbPath !== ":memory:" && !dbPath.startsWith("file::memory:")) {
		return path.dirname(path.resolve(dbPath));
	}
	const env = opts.env ?? process.env;
	const inTest = isTestRuntime(env) || isTestRuntime();
	const envDataDir = env.LEAF_DATA_DIR?.trim();
	if (envDataDir && !(inTest && isProductionResourcePath(envDataDir, "data_dir"))) {
		return path.resolve(envDataDir);
	}
	const tmpBase = path.resolve(env.TMPDIR?.trim() || os.tmpdir());
	const uid =
		opts.uid !== undefined
			? opts.uid
			: typeof process.getuid === "function"
				? process.getuid()
				: null;
	const uidSubdir = uid === null ? "leaf-execd" : `leaf-execd-${uid}`;
	// The fallback layout models the supplied process. The host test
	// marker above still blocks production paths from any supplied env.
	if (isTestRuntime(env)) {
		return path.join(tmpBase, uidSubdir, `test-${opts.pid ?? process.pid}`);
	}
	return path.join(tmpBase, uidSubdir);
}

/**
 * Best-effort sweep of stale own-UID `.tmp` orphan files left behind by interrupted
 * `writePersistedCgroupRegistry()` calls. Never throws.
 */
export async function sweepStaleCgroupRegistryTmpFiles(
	dirPath: string = os.tmpdir(),
	opts: SweepStaleCgroupRegistryTmpOptions = {},
): Promise<number> {
	const maxAgeMs = opts.maxAgeMs ?? 60_000;
	const nowMs = opts.nowMs ?? Date.now();
	const ownUid =
		opts.uid !== undefined
			? opts.uid
			: typeof process.getuid === "function"
				? process.getuid()
				: null;
	if (ownUid === null) return 0;

	let dirSt: fs.Stats;
	try {
		dirSt = await fsp.lstat(dirPath);
	} catch {
		return 0;
	}
	if (dirSt.isSymbolicLink()) {
		if (!isSystemTmpDir(dirPath)) return 0;
		try {
			const targetSt = await fsp.stat(dirPath);
			if (!targetSt.isDirectory()) return 0;
		} catch {
			return 0;
		}
	} else if (!dirSt.isDirectory()) {
		return 0;
	}

	let names: string[];
	try {
		names = await fsp.readdir(dirPath);
	} catch {
		return 0;
	}

	let removed = 0;
	for (const name of names) {
		if (!STALE_CGROUP_REGISTRY_TMP_RE.test(name)) continue;
		const fullPath = path.join(dirPath, name);
		let st: fs.Stats;
		try {
			st = await fsp.lstat(fullPath);
		} catch {
			continue;
		}
		if (st.isSymbolicLink() || !st.isFile()) continue;
		if (st.uid !== ownUid) continue;
		if (nowMs - st.mtimeMs < maxAgeMs) continue;
		try {
			await fsp.unlink(fullPath);
			removed += 1;
		} catch {
			// Best-effort sweep: ignore ENOENT/EPERM/EACCES races
		}
	}
	return removed;
}

export async function writePersistedCgroupRegistry(
	stateFilePath: string,
	entries: readonly PersistedCallCgroup[],
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	assertNotProdResourceInTest(stateFilePath, "path", env);
	const ownUid = typeof process.getuid === "function" ? process.getuid() : null;
	await ensureSafeRegistryParentDir(path.dirname(stateFilePath), ownUid);
	const tmp = `${stateFilePath}.${process.pid}.${++tmpWriteSeq}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	let createdTmp = false;
	try {
		await fsp.writeFile(tmp, JSON.stringify(entries, null, 2), { mode: 0o600, flag: "wx" });
		createdTmp = true;
		await fsp.rename(tmp, stateFilePath);
	} catch (err) {
		if (createdTmp) {
			await fsp.unlink(tmp).catch(() => {});
		} else if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
			try {
				const tmpSt = await fsp.lstat(tmp);
				if (!tmpSt.isSymbolicLink() && tmpSt.isFile() && (ownUid === null || tmpSt.uid === ownUid)) {
					await fsp.unlink(tmp).catch(() => {});
				}
			} catch {
				// File was not created or is inaccessible; do not unlink
			}
		}
		throw err;
	}
}

async function readCgroupPids(cgroupPath: string): Promise<number[]> {
	try {
		const raw = await fsp.readFile(path.join(cgroupPath, "cgroup.procs"), "utf8");
		return raw
			.split(/\s+/)
			.map((x) => Number.parseInt(x, 10))
			.filter((n) => Number.isInteger(n) && n > 0);
	} catch {
		return [];
	}
}

function isSafeCgroupPath(cgroupRoot: string | null, cgroupPath: string): boolean {
	if (!cgroupRoot || !cgroupPath || cgroupPath.includes("\0")) return false;
	const resolvedRoot = path.resolve(cgroupRoot);
	const resolvedRootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
	const resolvedTarget = path.resolve(cgroupPath);
	if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(resolvedRootPrefix)) {
		return false;
	}
	let realRoot = resolvedRoot;
	try {
		realRoot = fs.realpathSync(resolvedRoot);
	} catch {
		// Keep resolvedRoot when root does not exist yet
	}
	const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
	let realTarget: string;
	try {
		const lst = fs.lstatSync(resolvedTarget);
		if (lst.isSymbolicLink()) return false;
		realTarget = fs.realpathSync(resolvedTarget);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			try {
				const realParent = fs.realpathSync(path.dirname(resolvedTarget));
				realTarget = path.join(realParent, path.basename(resolvedTarget));
			} catch {
				return false;
			}
		} else {
			return false;
		}
	}
	return realTarget !== realRoot && realTarget.startsWith(realRootPrefix);
}

export async function removeCgroupTree(
	cgroupPath: string,
	platform: NodeJS.Platform,
	op: string,
	onError: CgroupErrorRecorder,
): Promise<boolean> {
	try {
		await waitForCgroupUnpopulated(cgroupPath);
		const onCgroup2 = platform === "linux" && isCgroup2MountPath(cgroupPath);
		const dirs = await collectSubdirsPostOrder(cgroupPath);
		for (const dir of dirs) {
			await rmdirCgroupDir(dir, onCgroup2);
		}
		return true;
	} catch (err) {
		onError(op, err, { cgroupPath });
		return false;
	}
}

export async function killAndRemoveCgroupTree(opts: {
	cgroupRoot: string | null;
	cgroupPath: string;
	platform: NodeJS.Platform;
	trackedPid?: number;
	trackedPidStartTime?: string | number;
	onError: CgroupErrorRecorder;
}): Promise<boolean> {
	const { cgroupRoot, cgroupPath, platform, trackedPid, trackedPidStartTime, onError } = opts;
	if (!isSafeCgroupPath(cgroupRoot, cgroupPath)) return false;
	const killFile = path.join(cgroupPath, "cgroup.kill");
	if (fs.existsSync(killFile)) {
		await fsp.writeFile(killFile, "1").catch((err) => onError("cgroup_kill", err, { cgroupPath }));
	} else {
		const pids = await readCgroupPids(cgroupPath);
		if (trackedPid && !pids.includes(trackedPid)) pids.push(trackedPid);
		for (const pid of pids) {
			if (pid !== process.pid && isPidAlive(pid)) {
				if (trackedPid !== undefined && pid === trackedPid && trackedPidStartTime !== undefined && platform === "linux") {
					const currentStartTime = await readPidStartTime(pid);
					if (currentStartTime !== undefined && String(currentStartTime) !== String(trackedPidStartTime)) {
						continue;
					}
				}
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// Already exited
				}
			}
		}
	}
	return removeCgroupTree(cgroupPath, platform, "cgroup_rm", onError);
}

export async function createCallCgroupDir(opts: {
	cgroupRoot: string;
	callId: string;
	limits?: CgroupLimits;
	onError: CgroupErrorRecorder;
}): Promise<string> {
	const cgPath = path.join(opts.cgroupRoot, `call-${sanitizeCallId(opts.callId)}`);
	await fsp.mkdir(cgPath, { recursive: true });
	if (opts.limits?.memoryMaxBytes !== undefined) {
		await fsp
			.writeFile(path.join(cgPath, "memory.max"), String(opts.limits.memoryMaxBytes))
			.catch((err) => opts.onError("write_memory_max", err, { cgPath }));
	}
	if (opts.limits?.cpuQuotaUs !== undefined) {
		const period = opts.limits.cpuPeriodUs ?? 100_000;
		await fsp
			.writeFile(path.join(cgPath, "cpu.max"), `${opts.limits.cpuQuotaUs} ${period}`)
			.catch((err) => opts.onError("write_cpu_max", err, { cgPath }));
	}
	if (opts.limits?.pidsMax !== undefined) {
		await fsp
			.writeFile(path.join(cgPath, "pids.max"), String(opts.limits.pidsMax))
			.catch((err) => opts.onError("write_pids_max", err, { cgPath }));
	}
	return cgPath;
}

export async function reconcilePersistedCgroupOrphans(opts: {
	stateFilePath: string;
	cgroupRoot: string | null;
	platform: NodeJS.Platform;
	killOrphans: boolean;
	activeCalls: Map<string, PersistedCallCgroup>;
	detachedCgroups: ReadonlyMap<string, PersistedCallCgroup>;
	failedEntries?: Map<string, PersistedCallCgroup>;
	onRegistryLoadError?: (status: "corrupt" | "unreadable" | "unsafe", err: unknown) => void;
	onError: CgroupErrorRecorder;
}): Promise<OrphanReconcileReport> {
	const loaded = await loadPersistedCgroupRegistryDetailed(opts.stateFilePath);
	const report: OrphanReconcileReport = { adopted: [], cleaned: [], staleRemoved: [] };
	if (loaded.status === "corrupt" || loaded.status === "unreadable" || loaded.status === "unsafe") {
		opts.onError(
			"load_registry",
			loaded.error ?? new Error(`Failed to load cgroup registry (${loaded.status}): ${opts.stateFilePath}`),
			{ stateFilePath: opts.stateFilePath, status: loaded.status },
		);
		opts.onRegistryLoadError?.(loaded.status, loaded.error);
		return report;
	}

	const candidatesByCallId = new Map<string, PersistedCallCgroup>();
	for (const entry of loaded.entries) {
		candidatesByCallId.set(entry.callId, entry);
	}
	if (opts.failedEntries) {
		for (const entry of opts.failedEntries.values()) {
			if (!candidatesByCallId.has(entry.callId)) {
				candidatesByCallId.set(entry.callId, entry);
			}
		}
	}

	for (const entry of candidatesByCallId.values()) {
		if (
			opts.activeCalls.has(entry.callId) ||
			opts.detachedCgroups.has(entry.callId) ||
			!isSafeCgroupPath(opts.cgroupRoot, entry.cgroupPath)
		) {
			continue;
		}
		const cgPids = await readCgroupPids(entry.cgroupPath);
		const livePids = cgPids.filter((pid) => pid !== process.pid && isPidAlive(pid));
		let hasTrackedLive = entry.pid !== undefined && entry.pid !== process.pid && isPidAlive(entry.pid);
		if (hasTrackedLive && entry.pid !== undefined && entry.pidStartTime !== undefined && opts.platform === "linux") {
			const currentStartTime = await readPidStartTime(entry.pid);
			if (currentStartTime !== undefined && String(currentStartTime) !== String(entry.pidStartTime)) {
				hasTrackedLive = false;
			}
		}
		if (livePids.length > 0 || hasTrackedLive) {
			if (opts.killOrphans) {
				const removed = await killAndRemoveCgroupTree({
					cgroupRoot: opts.cgroupRoot,
					cgroupPath: entry.cgroupPath,
					platform: opts.platform,
					trackedPid: entry.pid,
					trackedPidStartTime: entry.pidStartTime,
					onError: opts.onError,
				});
				if (removed) {
					opts.failedEntries?.delete(entry.callId);
					report.cleaned.push(entry);
				} else {
					opts.failedEntries?.set(entry.callId, entry);
				}
			} else {
				opts.failedEntries?.delete(entry.callId);
				opts.activeCalls.set(entry.callId, entry);
				report.adopted.push(entry);
			}
		} else {
			const removed = await removeCgroupTree(entry.cgroupPath, opts.platform, "orphan_rm", opts.onError);
			if (removed) {
				opts.failedEntries?.delete(entry.callId);
				report.staleRemoved.push(entry);
			} else {
				opts.failedEntries?.set(entry.callId, entry);
			}
		}
	}
	return report;
}

// Linux cgroup v2 directory lifecycle, collision-free 96-char callId sanitization,
// orphan cgroup reconciliation, and persisted call->cgroup registry helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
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


import {
	loadPersistedCgroupRegistryDetailed,
	resolveDefaultAdmissionStateBase,
	sweepStaleCgroupRegistryTmpFiles,
	writePersistedCgroupRegistry,
	type LoadPersistedCgroupRegistryResult,
} from "./cgroup-v2/registry.ts";

export {
	resolveDefaultAdmissionStateBase, sweepStaleCgroupRegistryTmpFiles, writePersistedCgroupRegistry,
} from "./cgroup-v2/registry.ts";
export type { ResolveDefaultAdmissionStateBaseOptions, SweepStaleCgroupRegistryTmpOptions } from "./cgroup-v2/registry.ts";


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

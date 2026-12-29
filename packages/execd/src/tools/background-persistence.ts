// Atomic persistence helpers for active / pending-notification background tasks.
// Stores routing metadata, process identity and bounded exit details (NEVER persists `bgNotifyToken`) so an abrupt crash
// or temporary Kernel outage during `execd` shutdown can be reconciled and notified on restart.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import {
	isProcessAlive,
	isProductionResourcePath,
	isTestRuntime,
	isWindowsNamedPipe,
	isZombieState,
	listEnvelopeMembers,
	parseDarwinBootTimeOutput,
	parseWindowsBootTimeOutput,
	readHostBootId,
	readProcessIdentity,
	renameWithRetry,
	rmWithRetry,
	signalPidVerified,
	withFileLock,
	type EnvelopeMembersResult,
	type ProcessIdentity,
	type SignalVerifiedResult,
} from "../../../platform/src/index.ts";
import { deliverBackgroundAlertWithProxyFallback, type TaskAlertRuntimeDeps } from "./background-escalation.ts";

export interface ReconcileInterruptedTasksResult {
	readonly reconciled: number;
	readonly delivered: number;
	readonly suppressed: number;
	readonly retained: number;
}

export type PersistedBackgroundTaskStateKind = "active" | "pending_notify";

export interface GroupIdentity {
	readonly pid: number;
	readonly startTime: string;
	readonly bootId: string;
	readonly platform?: NodeJS.Platform;
	readonly detached?: boolean;
}

export interface BackgroundProcessOps {
	readonly platform?: NodeJS.Platform;
	readonly selfPid?: number;
	readonly getBootId?: (platform: NodeJS.Platform) => string | undefined;
	readonly readIdentity?: (pid: number, platform: NodeJS.Platform) => ProcessIdentity | null;
	readonly listMembers?: (opts: {
		rootPid?: number;
		rootPgid?: number;
		rootIdentity?: ProcessIdentity | null;
		platform: NodeJS.Platform;
	}) => EnvelopeMembersResult;
	readonly signalGroup?: (pgid: number, signal: NodeJS.Signals) => void;
	readonly signalPid?: (target: ProcessIdentity, signal: NodeJS.Signals) => SignalVerifiedResult;
	readonly terminateWin32Tree?: (pid: number) => void;
	readonly isPidAlive?: (pid: number) => boolean;
	readonly pollIntervalMs?: number;
	readonly pollAttempts?: number;
}

const VALID_PLATFORMS = new Set<string>(["linux", "darwin", "win32", "freebsd", "openbsd", "sunos", "aix", "netbsd"]);
export { parseDarwinBootTimeOutput, parseWindowsBootTimeOutput, readHostBootId };

/**
 * Checks whether `pid` is a live process belonging to the current daemon when full group identity
 * capture failed (e.g. transient `ps`/`powershell`/`sysctl` timeout), without treating foreign EPERM PIDs as ours.
 */
export function detectUntrackedLiveChildPid(
	pid: number | undefined,
	ops?: BackgroundProcessOps,
): number | undefined {
	if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return;
	const plat = ops?.platform ?? process.platform;
	const selfPid = ops?.selfPid ?? process.pid;
	const ident = ops?.readIdentity
		? ops.readIdentity(pid, plat)
		: readProcessIdentity(pid, { platform: plat });
	if (ident) {
		if (isZombieState(ident.state) || ident.ppid !== selfPid) return;
		return pid;
	}
	if (ops?.isPidAlive) {
		return ops.isPidAlive(pid) ? pid : undefined;
	}
	try {
		process.kill(pid, 0);
		return pid;
	} catch {
		return;
	}
}

// Capture once at promotion. A later state flush must never adopt a recycled PID.
export function captureBackgroundGroup(
	pid: number | undefined,
	opts: { detached?: boolean; ops?: BackgroundProcessOps } = {},
): GroupIdentity | undefined {
	if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return;
	const ops = opts.ops;
	const plat = ops?.platform ?? process.platform;
	const selfPid = ops?.selfPid ?? process.pid;
	const detached = opts.detached ?? (plat !== "win32");
	if (plat !== "win32" && !detached) return;

	const boot = ops?.getBootId ? ops.getBootId(plat) : readHostBootId(plat);
	if (!boot) return;
	const leader = ops?.readIdentity
		? ops.readIdentity(pid, plat)
		: readProcessIdentity(pid, { platform: plat });
	if (!leader || isZombieState(leader.state) || !leader.startTime) return;
	if (leader.ppid !== selfPid) return;
	if (plat !== "win32" && leader.pgid !== pid) return;
	return { pid, startTime: leader.startTime, bootId: boot, platform: plat, detached };
}

export type BackgroundGroupReapOutcome = "terminated" | "already_exited" | "rebooted";

export async function terminateBackgroundGroup(
	group: GroupIdentity,
	ops?: BackgroundProcessOps,
): Promise<BackgroundGroupReapOutcome> {
	const plat = ops?.platform ?? group.platform ?? process.platform;
	const selfPid = ops?.selfPid ?? process.pid;
	const { pid, startTime } = group;
	if (!group.bootId) {
		throw new Error("Persisted background group is missing bootId; refusing unverified reap");
	}
	const currentBoot = ops?.getBootId ? ops.getBootId(plat) : readHostBootId(plat);
	if (!currentBoot) {
		throw new Error(`Unable to read host bootId on ${plat}; refusing unverified reap`);
	}
	if (currentBoot !== group.bootId) return "rebooted";
	if (pid === selfPid) return "already_exited";

	const readIdent = (p: number) =>
		ops?.readIdentity ? ops.readIdentity(p, plat) : readProcessIdentity(p, { platform: plat });
	const pollIntervalMs = Math.max(5, ops?.pollIntervalMs ?? 20);
  // leaf-proc envelopes need their configured 1.5s SIGTERM grace window to
  // sweep a detached CLI process group before escalation to SIGKILL.
  const pollAttempts = Math.max(1, ops?.pollAttempts ?? 100);

	if (plat === "win32") {
		const matchesWin = (member: ProcessIdentity): boolean => {
			const current = readIdent(member.pid);
			return Boolean(current && current.startTime === member.startTime && !isZombieState(current.state));
		};
		const leader: ProcessIdentity = { pid, startTime };
		if (!matchesWin(leader)) return "already_exited";
		const scan = ops?.listMembers
			? ops.listMembers({ rootPid: pid, rootIdentity: leader, platform: "win32" })
			: listEnvelopeMembers({ rootPid: pid, rootIdentity: leader, selfPid, platform: "win32" });
		const members: ProcessIdentity[] = [
			leader,
			...scan.targets.filter((m) => m.pid !== pid),
		];
		if (!matchesWin(leader)) return "already_exited";

		const killTree =
			ops?.terminateWin32Tree ??
			((targetPid: number) => {
				const res = spawnSync("taskkill", ["/PID", String(targetPid), "/T", "/F"], {
					windowsHide: true,
					timeout: 4_000,
				});
				if (res.error) throw res.error;
			});

		killTree(pid);
		for (let i = 0; i < pollAttempts; i++) {
			await delay(pollIntervalMs);
			if (!members.some(matchesWin)) return "terminated";
		}
		for (const member of members) {
			if (matchesWin(member)) {
				killTree(member.pid);
			}
		}
		for (let i = 0; i < pollAttempts; i++) {
			await delay(pollIntervalMs);
			if (!members.some(matchesWin)) return "terminated";
		}
		throw new Error("Background process tree still alive after Windows taskkill");
	}

	const matches = (member: ProcessIdentity): boolean => {
		const current = readIdent(member.pid);
		return Boolean(current && current.pgid === pid && current.startTime === member.startTime && !isZombieState(current.state));
	};
	const isLeaderRecycled = (): boolean => {
		const leaderIdent = readIdent(pid);
		return Boolean(
			leaderIdent &&
				!isZombieState(leaderIdent.state) &&
				(leaderIdent.startTime !== startTime || leaderIdent.pgid !== pid),
		);
	};
	const leader: ProcessIdentity = { pid, startTime };
	if (isLeaderRecycled()) return "already_exited";
	// The leader may exit before reconcile or on TERM while children in the same
	// process group survive. Reap all non-exempt live members sharing `pgid === pid`.
	const scan = ops?.listMembers
		? ops.listMembers({ rootPid: pid, rootPgid: pid, rootIdentity: leader, platform: plat })
		: listEnvelopeMembers({ rootPid: pid, rootPgid: pid, rootIdentity: leader, selfPid, platform: plat });
	if (scan.skippedRecycledPids.includes(pid)) return "already_exited";
	const exemptSet = new Set<number>(scan.exemptPids);
	const members: ProcessIdentity[] = [
		...(matches(leader) && !exemptSet.has(pid) ? [leader] : []),
		...scan.targets.filter((m) => m.pgid === pid && m.pid !== pid && !exemptSet.has(m.pid)),
	];
	if (members.length === 0) return "already_exited";
	if (isLeaderRecycled() || !members.some(matches)) return "already_exited";

	const hasExempt = exemptSet.size > 0;
	const signalGroup = ops?.signalGroup ?? ((pgid: number, sig: NodeJS.Signals) => process.kill(-pgid, sig));
	const signalPid =
		ops?.signalPid ??
		((target: ProcessIdentity, sig: NodeJS.Signals) =>
			signalPidVerified(target, sig, { readIdentity: readIdent }));

	let anyDelivered = false;
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (hasExempt) {
			// On macOS, never blind-signal `-pgid` when a LaunchServices desktop app is in the group.
			let anySignaled = false;
			for (const member of members) {
				if (!matches(member)) continue;
				const res = signalPid(member, signal);
				if (res === "error") {
					throw new Error(`Failed to send ${signal} to verified member pid ${member.pid}`);
				}
				if (res === "signaled") {
					anySignaled = true;
					anyDelivered = true;
				}
			}
			if (!anySignaled && !members.some(matches)) {
				return anyDelivered ? "terminated" : "already_exited";
			}
		} else {
			if (isLeaderRecycled()) {
				return anyDelivered ? "terminated" : "already_exited";
			}
			try {
				signalGroup(pid, signal);
				anyDelivered = true;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === "ESRCH") {
					if (!members.some(matches)) {
						return anyDelivered ? "terminated" : "already_exited";
					}
				} else {
					throw err;
				}
			}
		}
		for (let i = 0; i < pollAttempts; i++) {
			await delay(pollIntervalMs);
			if (!members.some(matches)) {
				return anyDelivered ? "terminated" : "already_exited";
			}
		}
	}
	throw new Error("Background process group still alive after SIGKILL");
}

export interface PersistedBackgroundTaskRecord {
	readonly group?: GroupIdentity;
	readonly untrackedPid?: number;
	readonly terminalStatus?: "exited" | "killed";
	readonly exitCode?: number | null;
	readonly signal?: string | null;
	readonly killedBy?: string | null;
	readonly stdoutTail?: string;
	readonly stderrTail?: string;
	readonly taskId: string;
	readonly actorId: string;
	readonly actorKind: string | null;
	readonly parentId: string | null;
	readonly projectId: string | null;
	readonly command: string;
	readonly cwd: string;
	readonly startedAt: number;
	readonly finishedAt: number | null;
	readonly kernelSockPath: string | null;
	readonly killReason: string | null;
	readonly state: PersistedBackgroundTaskStateKind;
	readonly updatedAt: number;
}

interface PersistedBackgroundTasksFile {
	readonly version: 1;
	readonly instanceId: string;
	readonly daemonPid: number;
	readonly updatedAt: number;
	readonly tasks: readonly PersistedBackgroundTaskRecord[];
}

export const MAX_PERSISTED_PENDING_AGE_MS = 24 * 60 * 60_000;

export function isExpiredNotification(record: PersistedBackgroundTaskRecord, nowMs: number): boolean {
	// Active records retained after a failed identity check still need reaping, regardless of age.
	return record.state === "pending_notify" && nowMs - record.updatedAt > MAX_PERSISTED_PENDING_AGE_MS;
}

export function resolveBackgroundTasksStateFilePath(opts: {
	explicitPath?: string | null;
	socketPath?: string | null;
	env?: NodeJS.ProcessEnv;
	ignoreAmbientDataDirInTest?: boolean;
}): string | null {
	if (opts.explicitPath === null) return null;
	const env = opts.env ?? process.env;
	const inTest = isTestRuntime(env) || isTestRuntime();

	const explicit = opts.explicitPath?.trim();
	if (explicit) {
		if (inTest && isProductionResourcePath(explicit, "path")) return null;
		return path.resolve(explicit);
	}

	const rawFileEnv = env.LEAF_BG_TASKS_STATE_FILE?.trim() || env.LEAF_EXECD_BG_STATE_FILE?.trim();
	if (rawFileEnv) {
		if (inTest && isProductionResourcePath(rawFileEnv, "path")) return null;
		return path.resolve(rawFileEnv);
	}

	const rawSock = opts.socketPath?.trim();
	const sockBase =
		rawSock && !isWindowsNamedPipe(rawSock)
			? path.basename(rawSock)
			: "execd.sock";
	const fileName = `${sockBase}.bg-tasks.json`;

	const rawStateDir = env.LEAF_EXECD_STATE_DIR?.trim();
	if (rawStateDir && !(inTest && isProductionResourcePath(rawStateDir, "data_dir"))) {
		const candidate = path.join(path.resolve(rawStateDir), fileName);
		if (!(inTest && isProductionResourcePath(candidate, "path"))) {
			return candidate;
		}
	}

	if (rawSock && !(inTest && opts.ignoreAmbientDataDirInTest)) {
		const rawDataDir = env.LEAF_DATA_DIR?.trim();
		if (rawDataDir && !(inTest && isProductionResourcePath(rawDataDir, "data_dir"))) {
			const candidate = path.join(path.resolve(rawDataDir), fileName);
			if (!(inTest && isProductionResourcePath(candidate, "path"))) {
				return candidate;
			}
		}
	}

	if (rawSock && !isWindowsNamedPipe(rawSock)) {
		const fallback = `${path.resolve(rawSock)}.bg-tasks.json`;
		if (inTest && isProductionResourcePath(fallback, "path")) return null;
		return fallback;
	}

	return null;
}

function isValidPersistedRecord(raw: unknown): raw is PersistedBackgroundTaskRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const r = raw as Record<string, unknown>;
	return (
		typeof r.taskId === "string" &&
		r.taskId.trim().length > 0 &&
		typeof r.actorId === "string" &&
		r.actorId.trim().length > 0 &&
		typeof r.command === "string" &&
		typeof r.cwd === "string" &&
		typeof r.startedAt === "number" &&
		Number.isFinite(r.startedAt) &&
		(r.state === "active" || r.state === "pending_notify")
	);
}

async function readPersistedBackgroundTasks(
	filePath: string,
	restoreTasks: boolean,
	log?: (entry: Record<string, unknown>) => void,
): Promise<PersistedBackgroundTasksFile | null> {
	let rawText: string;
	try {
		rawText = await fsp.readFile(filePath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}

	try {
		const parsed = JSON.parse(rawText) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.tasks)) {
			return null;
		}
		const tasks: PersistedBackgroundTaskRecord[] = [];
		// Ordinary flushes only need the owner, not a second copy of every pending exit.
		for (const item of restoreTasks ? parsed.tasks : []) {
			if (!isValidPersistedRecord(item)) continue;
			tasks.push({
				taskId: item.taskId.trim(),
				actorId: item.actorId.trim(),
				actorKind: typeof item.actorKind === "string" && item.actorKind.trim() ? item.actorKind.trim() : null,
				parentId: typeof item.parentId === "string" && item.parentId.trim() ? item.parentId.trim() : null,
				projectId: typeof item.projectId === "string" && item.projectId.trim() ? item.projectId.trim() : null,
				command: item.command,
				cwd: item.cwd,
				startedAt: item.startedAt,
				finishedAt: typeof item.finishedAt === "number" && Number.isFinite(item.finishedAt) ? item.finishedAt : null,
				kernelSockPath:
					typeof item.kernelSockPath === "string" && item.kernelSockPath.trim()
						? item.kernelSockPath.trim()
						: null,
				killReason: typeof item.killReason === "string" && item.killReason.trim() ? item.killReason.trim() : null,
				group:
					item.state === "active" &&
					item.group &&
					Number.isSafeInteger(item.group.pid) &&
					item.group.pid > 1 &&
					item.group.pid <= 0x7fffffff &&
					typeof item.group.startTime === "string" &&
					item.group.startTime.trim().length > 0 &&
					typeof item.group.bootId === "string" &&
					item.group.bootId.trim().length > 0
						? {
								pid: item.group.pid,
								startTime: item.group.startTime,
								bootId: item.group.bootId,
								...(typeof item.group.platform === "string" && VALID_PLATFORMS.has(item.group.platform)
									? { platform: item.group.platform as NodeJS.Platform }
									: {}),
								...(typeof item.group.detached === "boolean" ? { detached: item.group.detached } : {}),
							}
						: undefined,
				untrackedPid:
					item.state === "active" &&
					!item.group &&
					typeof item.untrackedPid === "number" &&
					Number.isSafeInteger(item.untrackedPid) &&
					item.untrackedPid > 1 &&
					item.untrackedPid <= 0x7fffffff
						? item.untrackedPid
						: undefined,
				terminalStatus:
					item.terminalStatus === "exited" || item.terminalStatus === "killed"
						? item.terminalStatus
						: undefined,
				exitCode: Number.isInteger(item.exitCode) ? item.exitCode : null,
				signal: typeof item.signal === "string" ? item.signal : null,
				killedBy: typeof item.killedBy === "string" ? item.killedBy : null,
				stdoutTail: typeof item.stdoutTail === "string" ? item.stdoutTail.slice(-4000) : "",
				stderrTail: typeof item.stderrTail === "string" ? item.stderrTail.slice(-4000) : "",
				state: item.state,
				updatedAt:
					typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) ? item.updatedAt : item.startedAt,
			});
		}
		return {
			version: 1,
			instanceId: typeof parsed.instanceId === "string" ? parsed.instanceId : "",
			daemonPid: typeof parsed.daemonPid === "number" ? parsed.daemonPid : -1,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
			tasks,
		};
	} catch (err) {
		log?.({
			event: "execd.bg_tasks.state_corrupt",
			ts: Date.now(),
			filePath,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}

async function replaceSnapshot(
	filePath: string,
	state: PersistedBackgroundTasksFile,
): Promise<void> {
	if (state.tasks.length === 0) {
		await rmWithRetry(filePath, { force: true });
		return;
	}

	const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
	try {
		await fsp.writeFile(tmpPath, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
		try {
			fs.chmodSync(tmpPath, 0o600);
		} catch {
			// Best-effort permission tightening
		}
		await renameWithRetry(tmpPath, filePath);
	} catch (err) {
		try {
			await fsp.unlink(tmpPath);
		} catch {
			// Ignore cleanup error
		}
		throw err;
	}
}

// A replacement may share our PID. Serialize adoption and every check + rename/unlink across processes.
// Only the first, startup reconciliation may import a predecessor's records. Retries use memory.
export class BackgroundTaskStateFile {
	private readonly instanceId = crypto.randomBytes(6).toString("hex");
	private ownership: "initial" | "empty" | "published" | "superseded" = "initial";
	private persistChain: Promise<void> = Promise.resolve();

	get superseded(): boolean {
		return this.ownership === "superseded";
	}

	enqueue(opts: {
		filePath: string;
		legacyFilePaths?: readonly string[];
		env?: NodeJS.ProcessEnv;
		now: () => number;
		records: () => PersistedBackgroundTaskRecord[];
		restore?: (records: readonly PersistedBackgroundTaskRecord[]) => void;
		log?: (entry: Record<string, unknown>) => void;
	}): Promise<void> {
		const { filePath, log } = opts;
		const run = this.persistChain.then(async () => {
			if (this.superseded) return;
			const inTest = isTestRuntime() || (opts.env ? isTestRuntime(opts.env) : false);
			if (inTest && isProductionResourcePath(filePath, "path")) return;
			// Never allow a later retry to claim another daemon's file, even if startup I/O failed.
			const restore = this.ownership === "initial" ? opts.restore : undefined;
			if (this.ownership === "initial") this.ownership = "empty";
			let event = "execd.bg_tasks.state_read_failed";
			try {
				await fsp.mkdir(path.dirname(filePath), { recursive: true });
				await withFileLock(`${filePath}.lock`, async () => {
					const current = await readPersistedBackgroundTasks(filePath, !!restore, log);
					const replaced = current && (current.instanceId !== this.instanceId || current.daemonPid !== process.pid);
					// The successor may already have reconciled and removed our last snapshot.
					const removed = !current && this.ownership === "published";
					if (restore) {
						const mergedById = new Map<string, PersistedBackgroundTaskRecord>();
						const migratedLegacyPaths: string[] = [];
						const resolvedPrimary = path.resolve(filePath);
						for (const rawLegacy of opts.legacyFilePaths ?? []) {
							const legacyTrimmed = rawLegacy?.trim();
							if (!legacyTrimmed) continue;
							const resolvedLegacy = path.resolve(legacyTrimmed);
							if (resolvedLegacy === resolvedPrimary) continue;
							if (inTest && isProductionResourcePath(resolvedLegacy, "path")) continue;
							if (!fs.existsSync(resolvedLegacy)) continue;
							try {
								await withFileLock(`${resolvedLegacy}.lock`, async () => {
									const legacyCurrent = await readPersistedBackgroundTasks(resolvedLegacy, true, log);
									if (legacyCurrent) {
										for (const t of legacyCurrent.tasks) {
											mergedById.set(t.taskId, t);
										}
										migratedLegacyPaths.push(resolvedLegacy);
									}
								}, { mode: 0o600, orphanGraceMs: 2_000 });
							} catch (legacyErr) {
								log?.({
									event: "execd.bg_tasks.legacy_state_read_failed",
									ts: opts.now(),
									filePath: resolvedLegacy,
									error: legacyErr instanceof Error ? legacyErr.message : String(legacyErr),
								});
							}
						}
						if (current) {
							for (const t of current.tasks) {
								mergedById.set(t.taskId, t);
							}
						}
						if (mergedById.size > 0) {
							restore([...mergedById.values()]);
						}
						const tasks = opts.records();
						event = tasks.length ? "execd.bg_tasks.state_write_failed" : "execd.bg_tasks.state_unlink_failed";
						if (current || tasks.length || migratedLegacyPaths.length > 0) {
							await replaceSnapshot(filePath, {
								version: 1, instanceId: this.instanceId, daemonPid: process.pid, updatedAt: opts.now(), tasks,
							});
						}
						this.ownership = tasks.length ? "published" : "empty";
						for (const migratedPath of migratedLegacyPaths) {
							try {
								await withFileLock(`${migratedPath}.lock`, async () => {
									await rmWithRetry(migratedPath, { force: true });
								}, { mode: 0o600, orphanGraceMs: 2_000 });
							} catch {
								// Best-effort cleanup of migrated legacy snapshot
							}
						}
						return;
					}
					if (replaced || removed) {
						this.ownership = "superseded";
						log?.({ event: "execd.bg_tasks.state_superseded", ts: opts.now(), filePath });
						return;
					}
					const tasks = opts.records();
					event = tasks.length ? "execd.bg_tasks.state_write_failed" : "execd.bg_tasks.state_unlink_failed";
					if (current || tasks.length) {
						await replaceSnapshot(filePath, {
							version: 1, instanceId: this.instanceId, daemonPid: process.pid, updatedAt: opts.now(), tasks,
						});
					}
					this.ownership = tasks.length ? "published" : "empty";
				}, { mode: 0o600, orphanGraceMs: 2_000 });
			} catch (err) {
				log?.({ event, ts: Date.now(), filePath, error: err instanceof Error ? err.message : String(err) });
			}
		});
		this.persistChain = run.catch(() => {});
		return run;
	}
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

// Atomic JSON state journal, file-lock ownership tracking, and legacy snapshot
// migration for persisted background tasks.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	isProductionResourcePath,
	isTestRuntime,
	isWindowsNamedPipe,
	renameWithRetry,
	rmWithRetry,
	withFileLock,
} from "../../../../platform/src/index.ts";
import type { GroupIdentity } from "./process-group.ts";

export type PersistedBackgroundTaskStateKind = "active" | "pending_notify";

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

const VALID_PLATFORMS = new Set<string>(["linux", "darwin", "win32", "freebsd", "openbsd", "sunos", "aix", "netbsd"]);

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

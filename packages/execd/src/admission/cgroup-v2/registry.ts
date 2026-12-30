// Persisted cgroup registry lifecycle and secure state-directory helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertNotProdResourceInTest, isProductionResourcePath, isTestRuntime } from "../../../../platform/src/index.ts";
import type { PersistedCallCgroup } from "../cgroup-v2.ts";

export interface LoadPersistedCgroupRegistryResult {
	readonly status: "ok" | "missing" | "corrupt" | "unreadable" | "unsafe";
	readonly entries: PersistedCallCgroup[];
	readonly error?: unknown;
}

export async function loadPersistedCgroupRegistryDetailed(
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

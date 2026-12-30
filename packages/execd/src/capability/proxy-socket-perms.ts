// Socket path, group ownership, and permission helpers for WorkerCapabilityProxy.
// Supports cross-user runner -> execd worker proxy sockets (0660 runner:worker-group)
// inside traverse-only (0710) directories while degrading cleanly in unit tests or non-Linux envs.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	getPosixSunPathMaxBytes,
	isWindowsNamedPipe,
	normalizeWindowsNamedPipe,
	POSIX_FALLBACK_TMP_DIR,
	PROXY_SOCKET_BASENAME_RE,
	SYSTEM_PROXY_DIR_BASENAME_RE,
	resolveShortPrivateSocketDir,
	resolveIpcEndpoint,
} from "../../../platform/src/index.ts";

const DEFAULT_ETC_GROUP_PATH = "/etc/group";

export { PROXY_SOCKET_BASENAME_RE };
const WINDOWS_PROXY_PIPE_NAME_RE = /^(?:leaf-ctx-proxy-\d+-[0-9a-f]{12,64}|cp-(?:\d+-)?[0-9a-f]{32,64})(?:\.sock)?$/;

const PRIVATE_TMP_PROXY_DIR_RE = /^leaf-(?:ctx-proxy|cp)-(?:\d+|user)$/;
const COMPACT_PROXY_DIR_PREFIX = "leaf-cp";
const COMPACT_PROXY_BASENAME_BYTES = Buffer.byteLength(`cp-${"0".repeat(32)}.sock`, "utf8");
const DEFAULT_SYSTEM_RUN_DIR = "/run";

const emittedProxyPermWarnings = new Set<string>();

/** Resets one-time proxy permission warning deduplication (for unit tests). */
export function resetProxyPermsWarningsForTest(): void {
	emittedProxyPermWarnings.clear();
}

function warnProxyPermsOnce(
	dedupeKey: string,
	payload: Record<string, unknown>,
	onWarn?: (line: string) => void,
): void {
	if (emittedProxyPermWarnings.has(dedupeKey)) return;
	emittedProxyPermWarnings.add(dedupeKey);
	const line = JSON.stringify({
		event: "execd.ctx_proxy_perms_warn",
		...payload,
	});
	if (onWarn) {
		onWarn(line);
	} else {
		process.stderr.write(`${line}\n`);
	}
}

function safeRealpath(targetPath: string): string | null {
	try {
		return fs.realpathSync(targetPath);
	} catch {
		return null;
	}
}

/**
 * Resolves a Unix group name or numeric GID to a numeric GID by reading `/etc/group`.
 * Returns `null` if the group does not exist or cannot be read (e.g. unit tests, Windows).
 */
export function resolveGroupGid(
	group: string | number | undefined,
	groupFilePath: string = DEFAULT_ETC_GROUP_PATH,
): number | null {
	if (group === undefined) return null;
	if (typeof group === "number") {
		return Number.isInteger(group) && group >= 0 ? group : null;
	}
	const trimmed = group.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const parsed = Number.parseInt(trimmed, 10);
		return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
	}
	try {
		const content = fs.readFileSync(groupFilePath, "utf8");
		for (const rawLine of content.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			const parts = line.split(":");
			if (parts.length >= 3 && parts[0] === trimmed) {
				const parsed = Number.parseInt(parts[2] ?? "", 10);
				if (Number.isSafeInteger(parsed) && parsed >= 0) {
					return parsed;
				}
			}
		}
	} catch {
		// Silently skip when /etc/group is unavailable (Windows or restricted test env)
	}
	return null;
}

function bestEffortRealpathSync(rawPath: string): string {
	const resolved = path.resolve(rawPath);
	const direct = safeRealpath(resolved);
	if (direct) return direct;
	const tail: string[] = [];
	let cur = resolved;
	for (;;) {
		const parent = path.dirname(cur);
		if (parent === cur) return resolved;
		tail.unshift(path.basename(cur));
		cur = parent;
		const ancestorReal = safeRealpath(cur);
		if (ancestorReal) return path.join(ancestorReal, ...tail);
	}
}

/**
 * Resolves the Unix domain socket path for a WorkerCapabilityProxy instance with 128-bit random entropy
 * while strictly respecting POSIX `sun_path` byte limits (`<= 103B` darwin, `<= 107B` linux).
 * Precedence: explicit `socketPath` -> explicit `socketDir` -> `LEAF_CTX_PROXY_DIR` -> `os.tmpdir()`.
 * Compacts the socket basename (`cp-<32hex>.sock`) and falls back to `/tmp/leaf-cp-<uid>` when needed.
 */
export function resolveProxySocketPath(options: {
	socketPath?: string;
	socketDir?: string;
	socketGroup?: string | number;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	tmpDir?: string;
	uid?: number | string;
}): string {
	const explicit = options.socketPath?.trim();
	if (explicit) {
		return resolveIpcEndpoint({
			explicit,
			role: "ctx-proxy",
			dataDir: process.cwd(),
			platform: options.platform,
			tmpDir: options.tmpDir ?? options.env?.TMPDIR,
		}).address;
	}
	const plat = options.platform ?? process.platform;
	const entropy = crypto.randomBytes(16).toString("hex");
	if (plat === "win32") {
		return `\\\\.\\pipe\\leaf-ctx-proxy-${process.pid}-${entropy}`;
	}
	const env = options.env ?? process.env;
	const maxBytes = getPosixSunPathMaxBytes(plat);
	const rawDirInput =
		options.socketDir?.trim() ||
		env.LEAF_CTX_PROXY_DIR?.trim() ||
		options.tmpDir?.trim() ||
		env.TMPDIR?.trim() ||
		os.tmpdir();
	const rawDir = path.resolve(rawDirInput);
	const effectiveDirBytes =
		plat === process.platform
			? Math.max(Buffer.byteLength(rawDir, "utf8"), Buffer.byteLength(bestEffortRealpathSync(rawDir), "utf8"))
			: Buffer.byteLength(rawDir, "utf8");
	const compactBase = `cp-${entropy}.sock`;
	const legacyBase = `leaf-ctx-proxy-${process.pid}-${entropy}.sock`;
	const preferCompactDir = path.basename(rawDir).startsWith(`${COMPACT_PROXY_DIR_PREFIX}-`);

	if (!preferCompactDir) {
		if (effectiveDirBytes + 1 + Buffer.byteLength(legacyBase, "utf8") <= maxBytes) {
			return path.join(rawDir, legacyBase);
		}
	}

	if (effectiveDirBytes + 1 + Buffer.byteLength(compactBase, "utf8") <= maxBytes) {
		return path.join(rawDir, compactBase);
	}

	const fallback = resolveShortPrivateSocketDir({
		tmpDir: POSIX_FALLBACK_TMP_DIR,
		platform: plat,
		dirPrefix: COMPACT_PROXY_DIR_PREFIX,
		uid: options.uid ?? (typeof process.getuid === "function" ? process.getuid() : "user"),
		suffixBytes: Buffer.byteLength(compactBase, "utf8"),
		reserveSiblingTemp: false,
		maxBytes,
	});
	return path.join(fallback.dir, compactBase);
}

export interface ProxyPermissionsOptions {
	groupFilePath?: string;
	onWarn?: (line: string) => void;
}

/**
 * Creates or verifies a non-symlink proxy socket directory owned by the current UID,
 * applies optional group ownership (`chownSync(dir, -1, gid)`), and locks mode to `0710`
 * (traverse-only for the worker group so concurrent workers cannot `ls` sibling proxy sockets).
 */
export function ensurePrivateProxyDir(
	dir: string,
	socketGroup?: string | number,
	options?: ProxyPermissionsOptions,
): string {
	const trimmed = dir.trim();
	if (!trimmed) {
		throw new Error("ensurePrivateProxyDir requires a non-empty directory path");
	}
	const targetDir = path.resolve(trimmed);

	let existing: fs.Stats | null = null;
	try {
		existing = fs.lstatSync(targetDir);
	} catch {
		existing = null;
	}
	if (existing) {
		if (existing.isSymbolicLink()) {
			throw new Error(`Refusing to use symlink proxy directory: ${targetDir}`);
		}
		if (!existing.isDirectory()) {
			throw new Error(`Proxy directory path is not a directory: ${targetDir}`);
		}
	} else {
		fs.mkdirSync(targetDir, { recursive: true, mode: 0o710 });
	}

	const st = fs.lstatSync(targetDir);
	if (st.isSymbolicLink()) {
		throw new Error(`Refusing to use symlink proxy directory: ${targetDir}`);
	}
	if (!st.isDirectory()) {
		throw new Error(`Proxy directory path is not a directory: ${targetDir}`);
	}
	if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
		throw new Error(
			`Refusing to use proxy directory not owned by current uid (${process.getuid()}): ${targetDir} (owner uid ${st.uid})`,
		);
	}

	applyGroupOwnership(targetDir, socketGroup, "dir_", "dir", options);

	try {
		fs.chmodSync(targetDir, 0o710);
	} catch (err) {
		warnProxyPermsOnce(
			`dir_chmod_failed:${targetDir}`,
			{
				reason: "dir_chmod_failed",
				dir: targetDir,
				mode: "0710",
				error: err instanceof Error ? err.message : String(err),
			},
			options?.onWarn,
		);
	}

	return targetDir;
}

function applyGroupOwnership(
	targetPath: string,
	socketGroup: string | number | undefined,
	reasonPrefix: "dir_" | "",
	pathField: "dir" | "socketPath",
	options?: ProxyPermissionsOptions,
): void {
	if (socketGroup === undefined) return;
	const gid = resolveGroupGid(socketGroup, options?.groupFilePath);
	if (gid === null) {
		warnProxyPermsOnce(
			`${reasonPrefix}group_unresolved:${String(socketGroup)}`,
			{
				reason: `${reasonPrefix}group_unresolved`,
				socketGroup: String(socketGroup),
				[pathField]: targetPath,
			},
			options?.onWarn,
		);
		return;
	}
	try {
		fs.chownSync(targetPath, -1, gid);
	} catch (err) {
		warnProxyPermsOnce(
			`${reasonPrefix}chown_failed:${String(socketGroup)}:${gid}`,
			{
				reason: `${reasonPrefix}chown_failed`,
				socketGroup: String(socketGroup),
				gid,
				[pathField]: targetPath,
				error: err instanceof Error ? err.message : String(err),
			},
			options?.onWarn,
		);
	}
}

/**
 * Applies optional group ownership (`chown`) and file mode (`chmod`) to a newly bound proxy socket.
 * Emits a one-time structured stderr warning (`execd.ctx_proxy_perms_warn`) if an explicitly
 * requested `socketGroup` cannot be resolved or `chownSync`/`chmodSync` fails.
 */
export function applyProxySocketPermissions(
	socketPath: string,
	socketMode: number,
	socketGroup?: string | number,
	options?: ProxyPermissionsOptions,
): void {
	applyGroupOwnership(socketPath, socketGroup, "", "socketPath", options);
	try {
		fs.chmodSync(socketPath, socketMode);
	} catch (err) {
		warnProxyPermsOnce(
			`chmod_failed:${socketMode.toString(8)}`,
			{
				reason: "chmod_failed",
				socketMode: `0${socketMode.toString(8)}`,
				socketPath,
				error: err instanceof Error ? err.message : String(err),
			},
			options?.onWarn,
		);
	}
}

export interface TrustedProxySocketOptions {
	expectedDir?: string;
	forbiddenPaths?: readonly string[];
	env?: NodeJS.ProcessEnv;
	systemRunDir?: string;
}

/**
 * Strictly validates a preconfigured `LEAF_CTX_PROXY_SOCK` path before reuse and returns its
 * canonical path (`path.join(realParentDir, basename)`), or `null` if untrusted:
 * 1. Rejects non-absolute paths (never resolves relative paths against cwd) and `.` / `..` segments.
 * 2. Rejects symlinks via `lstatSync` on both the socket and its immediate parent directory,
 *    and requires a Unix domain socket.
 * 3. Requires basename matching `PROXY_SOCKET_BASENAME_RE` (blocks kernel.sock / execd.sock / ops.sock).
 * 4. Resolves parent dir `realpathSync`, verifies canonical socket identity, rejects any match in
 *    `forbiddenPaths`, and requires the parent dir to match the trusted proxy directory
 *    (`expectedDir` / `LEAF_CTX_PROXY_DIR` / `os.tmpdir()` / `os.tmpdir()/leaf-ctx-proxy-<uid>` /
 *    exact or per-instance systemd runtime proxy dir directly under `/run`).
 */
export function resolveTrustedPreconfiguredProxySocket(
	rawPath: string,
	options: TrustedProxySocketOptions = {},
): string | null {
	if (!rawPath || typeof rawPath !== "string") return null;
	if (rawPath.trim() !== rawPath || rawPath.includes("\0")) return null;
	if (isWindowsNamedPipe(rawPath)) {
		const normPipe = normalizeWindowsNamedPipe(rawPath);
		const pipeName = normPipe.slice("\\\\.\\pipe\\".length);
		if (!WINDOWS_PROXY_PIPE_NAME_RE.test(pipeName)) return null;
		const forbiddenPipes = new Set(
			(options.forbiddenPaths ?? [])
				.map((fp) => fp?.trim())
				.filter((fp): fp is string => Boolean(fp && isWindowsNamedPipe(fp)))
				.map((fp) => normalizeWindowsNamedPipe(fp).toLowerCase()),
		);
		return forbiddenPipes.has(normPipe.toLowerCase()) ? null : normPipe;
	}
	if (rawPath.endsWith(path.sep)) return null;
	if (!path.isAbsolute(rawPath)) return null;
	const rawSegments = rawPath.split(/[\\/]/);
	if (rawSegments.includes(".") || rawSegments.includes("..")) return null;

	const parentDir = path.dirname(rawPath);
	let parentLstat: fs.Stats;
	try {
		parentLstat = fs.lstatSync(parentDir);
	} catch {
		return null;
	}
	if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) return null;

	let lstat: fs.Stats;
	try {
		lstat = fs.lstatSync(rawPath);
	} catch {
		return null;
	}
	if (lstat.isSymbolicLink() || !lstat.isSocket()) return null;

	const base = path.basename(rawPath);
	if (!PROXY_SOCKET_BASENAME_RE.test(base)) return null;

	const realParentDir = safeRealpath(parentDir);
	if (!realParentDir) return null;

	const canonicalSockPath = path.join(realParentDir, base);
	let canonicalLstat: fs.Stats;
	try {
		canonicalLstat = fs.lstatSync(canonicalSockPath);
	} catch {
		return null;
	}
	if (
		canonicalLstat.isSymbolicLink() ||
		!canonicalLstat.isSocket() ||
		canonicalLstat.dev !== lstat.dev ||
		canonicalLstat.ino !== lstat.ino
	) {
		return null;
	}

	if (options.forbiddenPaths && options.forbiddenPaths.length > 0) {
		const forbiddenSet = new Set<string>();
		for (const fp of options.forbiddenPaths) {
			const clean = fp?.trim();
			if (!clean) continue;
			forbiddenSet.add(path.resolve(clean));
			const realFp = safeRealpath(clean);
			if (realFp) {
				forbiddenSet.add(realFp);
			} else {
				const realFpParent = safeRealpath(path.dirname(clean));
				if (realFpParent) {
					forbiddenSet.add(path.join(realFpParent, path.basename(clean)));
				}
			}
		}
		if (forbiddenSet.has(canonicalSockPath) || forbiddenSet.has(path.resolve(rawPath))) {
			return null;
		}
	}

	const env = options.env ?? process.env;
	const explicitDir = options.expectedDir?.trim() || env.LEAF_CTX_PROXY_DIR?.trim() || "";
	const realFallbackTmp = safeRealpath(POSIX_FALLBACK_TMP_DIR);
	const isInFallbackShortPrivateDir = Boolean(
		realFallbackTmp &&
			path.dirname(realParentDir) === realFallbackTmp &&
			PRIVATE_TMP_PROXY_DIR_RE.test(path.basename(realParentDir)),
	);
	if (explicitDir) {
		const resolvedExplicitDir = path.resolve(explicitDir);
		const realExpected = safeRealpath(resolvedExplicitDir);
		if (realExpected && realParentDir === realExpected) {
			return canonicalSockPath;
		}
		// Allow verified short fallback dir ONLY when resolved explicitDir itself (or its canonical realpath) exceeded the platform sun_path budget.
		const explicitMaxDirBytes = Math.max(
			Buffer.byteLength(resolvedExplicitDir, "utf8"),
			Buffer.byteLength(realExpected ?? bestEffortRealpathSync(resolvedExplicitDir), "utf8"),
		);
		const explicitExceedsBudget =
			explicitMaxDirBytes + 1 + COMPACT_PROXY_BASENAME_BYTES > getPosixSunPathMaxBytes();
		return explicitExceedsBudget && isInFallbackShortPrivateDir ? canonicalSockPath : null;
	}

	const tmpCandidates = new Set<string>([os.tmpdir()]);
	if (env.TMPDIR?.trim()) tmpCandidates.add(env.TMPDIR.trim());
	for (const candidateTmp of tmpCandidates) {
		const realTmpDir = safeRealpath(candidateTmp);
		if (!realTmpDir) continue;
		if (realParentDir === realTmpDir) return canonicalSockPath;
		if (
			path.dirname(realParentDir) === realTmpDir &&
			PRIVATE_TMP_PROXY_DIR_RE.test(path.basename(realParentDir))
		) {
			return canonicalSockPath;
		}
	}
	if (isInFallbackShortPrivateDir) {
		return canonicalSockPath;
	}

	const realRunDir = safeRealpath(options.systemRunDir?.trim() || DEFAULT_SYSTEM_RUN_DIR);
	if (
		realRunDir &&
		path.dirname(realParentDir) === realRunDir &&
		SYSTEM_PROXY_DIR_BASENAME_RE.test(path.basename(realParentDir))
	) {
		return canonicalSockPath;
	}
	return null;
}

/**
 * Returns true if `socketPath` exists on disk and is a Unix domain socket.
 */
export function isExistingUnixSocket(socketPath: string): boolean {
	try {
		return fs.statSync(socketPath).isSocket();
	} catch {
		return false;
	}
}

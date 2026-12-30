// Core types, POSIX/Linux directory-open flags, /proc/self/fd resolution, and denial/error
// helpers shared across fd-anchored directory walking and regular-file opening.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isContainedRelativePath } from "../../worktree/scope.ts";

export type SafeFileOp = "read" | "write" | "edit";

export interface SafeFileDenial {
	text: string;
	isError: true;
}

export interface AncestorIdentity {
	path: string;
	dev: bigint;
	ino: bigint;
}

export interface OpenContainedRegularFileOptions {
	op: SafeFileOp;
	rawPath: string;
	/** Canonical existing root directory (`realWorktree` or validated `realBind`). */
	anchorRoot: string;
	/** Canonical expected target file path strictly inside `anchorRoot`. */
	canonicalTarget: string;
	/** Base open flags (must NOT include `O_TRUNC` or `O_CREAT`; `O_NOFOLLOW | O_NONBLOCK` enforced). */
	openFlags: number;
	/** When true (`runWrite`), creates missing parent directories one segment at a time safely. */
	createMissingDirs?: boolean;
	/** When true (`runWrite`), creates the leaf file via `O_CREAT | O_EXCL` if missing. */
	createFileIfMissing?: boolean;
	/** File creation mode when `createFileIfMissing` is true (default `0o666`). */
	createFileMode?: number;
	/** Optional hook invoked immediately on each newly created, verified directory handle. */
	onCreatedDir?: (
		dirFh: fsp.FileHandle,
		dirPath: string,
		existingAncestorStat: fs.BigIntStats | null,
	) => Promise<void>;
	/** Re-validates containment and `denyRead`/`denyWrite`/`writeScope` policy on a kernel-resolved path. */
	verifyCanonicalPolicy: (resolvedPath: string) => SafeFileDenial | null;
}

export interface OpenedContainedRegularFile {
	fh: fsp.FileHandle;
	canonicalPath: string;
	existingAncestorStat: fs.BigIntStats | null;
	/** Re-verifies fd path, policy, regular-file type, `nlink === 1`, and leaf `lstat` `(dev, ino)` before mutation. */
	verifyBeforeWrite: () => Promise<SafeFileDenial | null>;
	/** Closes the file handle and any pinned parent directory handle. */
	close: () => Promise<void>;
}

export type OpenContainedRegularFileResult =
	| { ok: true; opened: OpenedContainedRegularFile }
	| { ok: false; denial: SafeFileDenial };

export interface PinnedParentDir {
	parentDirFh: fsp.FileHandle | null;
	procFdAvailable: boolean;
	existingAncestorStat: fs.BigIntStats | null;
	ancestorChain: AncestorIdentity[];
	parentDirPath: string;
}

export type WalkParentResult =
	| { ok: true; pinned: PinnedParentDir }
	| { ok: false; denial: SafeFileDenial };

export const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

const DIR_OPEN_FLAGS =
	fs.constants.O_RDONLY |
	(fs.constants.O_DIRECTORY ?? 0) |
	(fs.constants.O_NOFOLLOW ?? 0) |
	(fs.constants.O_NONBLOCK ?? 0);

function resolveLinuxOPathDirOpenFlags(): number | null {
	if (process.platform !== "linux") return null;
	const oDir = fs.constants.O_DIRECTORY;
	const oNoFollow = fs.constants.O_NOFOLLOW;
	if (typeof oDir !== "number" || oDir <= 0 || typeof oNoFollow !== "number" || oNoFollow <= 0) {
		return null;
	}
	const nativeOPath = (fs.constants as Record<string, number | undefined>).O_PATH;
	let oPath: number | null = typeof nativeOPath === "number" && nativeOPath > 0 ? nativeOPath : null;
	if (oPath === null) {
		// Linux asm-generic/fcntl.h defines O_PATH = 010000000 (0x200000) across these arches.
		switch (process.arch) {
			case "x64":
			case "arm64":
			case "arm":
			case "ia32":
			case "ppc64":
			case "riscv64":
			case "s390x":
			case "loong64":
			case "mips":
			case "mipsel":
				oPath = 0o10000000;
				break;
			default:
				oPath = null;
		}
	}
	return oPath !== null ? oPath | oDir | oNoFollow : null;
}

const LINUX_OPATH_DIR_FLAGS = resolveLinuxOPathDirOpenFlags();

export async function openDirHandlePosix(dirPath: string): Promise<fsp.FileHandle> {
	try {
		return await fsp.open(dirPath, DIR_OPEN_FLAGS);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "EACCES" && LINUX_OPATH_DIR_FLAGS !== null) {
			// Execute-only directories (e.g. 0300 / 0111) deny O_RDONLY (+r) but allow POSIX traversal (+x).
			// O_PATH | O_DIRECTORY | O_NOFOLLOW opens a non-following directory fd without requiring +r.
			return fsp.open(dirPath, LINUX_OPATH_DIR_FLAGS);
		}
		throw err;
	}
}

export function isSameCanonicalPath(a: string, b: string): boolean {
	if (IS_CASE_INSENSITIVE_FS) {
		return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
	}
	return path.resolve(a) === path.resolve(b);
}

export function isLinuxFdPathDeleted(fdPath: string, expectedPath: string): boolean {
	return fdPath.endsWith(" (deleted)") && !expectedPath.endsWith(" (deleted)");
}

export type LinuxFdPathResult =
	| { status: "ok"; fdPath: string }
	| { status: "invalid"; reason: string }
	| { status: "unavailable" };

export async function readLinuxFdPath(fd: number): Promise<LinuxFdPathResult> {
	if (process.platform !== "linux") return { status: "unavailable" };
	try {
		const raw = await fsp.readlink(`/proc/self/fd/${fd}`);
		if (!raw || !path.isAbsolute(raw)) {
			return { status: "invalid", reason: "empty or non-absolute /proc/self/fd target" };
		}
		return { status: "ok", fdPath: raw };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
			try {
				await fsp.lstat("/proc/self/fd");
				return { status: "invalid", reason: `failed to read /proc/self/fd/${fd} (${code})` };
			} catch {
				return { status: "unavailable" };
			}
		}
		return { status: "invalid", reason: `failed to read /proc/self/fd/${fd}` };
	}
}

export function mapOpenSpecialFileError(
	openErr: unknown,
	op: SafeFileOp,
	rawPath: string,
): SafeFileDenial | null {
	const code = (openErr as NodeJS.ErrnoException)?.code;
	if (code === "EISDIR") {
		return { text: `${op}: "${rawPath}" is a directory`, isError: true };
	}
	// Darwin EOPNOTSUPP may pass through libuv as an unmapped negative errno.
	const errno = (openErr as NodeJS.ErrnoException)?.errno;
	if (code === "ENXIO" || code === "EOPNOTSUPP" || errno === -102 || code === "Unknown system error -102") {
		return { text: `${op} denied for "${rawPath}": not a regular file`, isError: true };
	}
	if (code === "ELOOP" || code === "EMLINK") {
		return { text: `${op} denied for "${rawPath}": symbolic link blocked (ELOOP)`, isError: true };
	}
	return null;
}

export function makeSymlinkDenial(op: SafeFileOp, rawPath: string, detail = "ELOOP"): SafeFileDenial {
	return { text: `${op} denied for "${rawPath}": intermediate symbolic link blocked (${detail})`, isError: true };
}

export function makePathDivergedDenial(op: SafeFileOp, rawPath: string, detail: string): SafeFileDenial {
	return { text: `${op} denied for "${rawPath}": ${detail}`, isError: true };
}

export function splitContainedTarget(
	anchorRoot: string,
	canonicalTarget: string,
	op: SafeFileOp,
	rawPath: string,
): { ok: true; dirSegments: string[]; leafName: string | null } | { ok: false; denial: SafeFileDenial } {
	const rel = path.relative(anchorRoot, canonicalTarget);
	if (!isContainedRelativePath(rel)) {
		return { ok: false, denial: makePathDivergedDenial(op, rawPath, `resolved path escapes anchor root "${anchorRoot}"`) };
	}
	if (rel === "") return { ok: true, dirSegments: [], leafName: null };
	const segments = rel.split(path.sep);
	for (const seg of segments) {
		if (!seg || seg === "." || seg === ".." || seg.includes("\0") || seg.includes("/")) {
			return { ok: false, denial: makePathDivergedDenial(op, rawPath, `invalid path segment "${seg}"`) };
		}
	}
	return { ok: true, dirSegments: segments.slice(0, -1), leafName: segments[segments.length - 1]! };
}

export async function classifyDirOpenError(
	err: unknown,
	stepPath: string,
	op: SafeFileOp,
	rawPath: string,
): Promise<SafeFileDenial | null> {
	const code = (err as NodeJS.ErrnoException)?.code;
	if (code === "ELOOP" || code === "EMLINK") {
		return makeSymlinkDenial(op, rawPath, "ELOOP");
	}
	if (code === "ENOTDIR") {
		const lst = await fsp.lstat(stepPath).catch(() => null);
		if (lst?.isSymbolicLink()) {
			return makeSymlinkDenial(op, rawPath, "ELOOP");
		}
	}
	return null;
}

export async function verifyLinuxDirHandlePath(
	dirFh: fsp.FileHandle,
	expectedDirPath: string,
	op: SafeFileOp,
	rawPath: string,
): Promise<SafeFileDenial | null> {
	const check = await readLinuxFdPath(dirFh.fd);
	if (check.status === "invalid") {
		return makePathDivergedDenial(op, rawPath, `directory handle verification failed (${check.reason})`);
	}
	if (check.status === "ok") {
		if (isLinuxFdPathDeleted(check.fdPath, expectedDirPath)) {
			return makePathDivergedDenial(op, rawPath, "intermediate directory was unlinked while opening");
		}
		if (check.fdPath !== expectedDirPath) {
			return makePathDivergedDenial(
				op,
				rawPath,
				"intermediate directory changed or symbolic link detected while opening",
			);
		}
	}
	return null;
}

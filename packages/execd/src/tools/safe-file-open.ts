// Fd-anchored, symlink-TOCTOU-resistant directory traversal, directory creation, and regular-file opening
// for @leaf/execd file tools (`runRead`, `runWrite`, `runEdit`).
//
// On Linux, walks every intermediate directory segment from a canonical anchor root (`worktreeRoot` or
// validated `rwBind` root) via `/proc/self/fd/<dirFd>/<segment>` with `O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK`,
// creates missing directories one level at a time inside the pinned directory fd, opens the leaf via the
// pinned parent fd with `O_NOFOLLOW | O_NONBLOCK`, and verifies the kernel-resolved `/proc/self/fd/<fd>`
// path against the expected canonical path and caller policy before any read, truncate, or write.
//
// On macOS / non-`/proc` POSIX and Windows, performs single-segment non-following directory traversal and
// single-level `mkdir`, plus post-open ancestor `lstat` (`dev`/`ino`) and `realpath` re-verification.

import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { isContainedRelativePath } from "../worktree/scope.ts";

type SafeFileOp = "read" | "write" | "edit";

export interface SafeFileDenial {
	text: string;
	isError: true;
}

interface AncestorIdentity {
	path: string;
	dev: bigint;
	ino: bigint;
}

interface OpenContainedRegularFileOptions {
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

interface OpenedContainedRegularFile {
	fh: fsp.FileHandle;
	canonicalPath: string;
	existingAncestorStat: fs.BigIntStats | null;
	/** Re-verifies fd path, policy, regular-file type, `nlink === 1`, and leaf `lstat` `(dev, ino)` before mutation. */
	verifyBeforeWrite: () => Promise<SafeFileDenial | null>;
	/** Closes the file handle and any pinned parent directory handle. */
	close: () => Promise<void>;
}

type OpenContainedRegularFileResult =
	| { ok: true; opened: OpenedContainedRegularFile }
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

async function openDirHandlePosix(dirPath: string): Promise<fsp.FileHandle> {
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

function isSameCanonicalPath(a: string, b: string): boolean {
	if (IS_CASE_INSENSITIVE_FS) {
		return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
	}
	return path.resolve(a) === path.resolve(b);
}

function isLinuxFdPathDeleted(fdPath: string, expectedPath: string): boolean {
	return fdPath.endsWith(" (deleted)") && !expectedPath.endsWith(" (deleted)");
}

type LinuxFdPathResult =
	| { status: "ok"; fdPath: string }
	| { status: "invalid"; reason: string }
	| { status: "unavailable" };

async function readLinuxFdPath(fd: number): Promise<LinuxFdPathResult> {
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

function mapOpenSpecialFileError(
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

function makeSymlinkDenial(op: SafeFileOp, rawPath: string, detail = "ELOOP"): SafeFileDenial {
	return { text: `${op} denied for "${rawPath}": intermediate symbolic link blocked (${detail})`, isError: true };
}

function makePathDivergedDenial(op: SafeFileOp, rawPath: string, detail: string): SafeFileDenial {
	return { text: `${op} denied for "${rawPath}": ${detail}`, isError: true };
}

function splitContainedTarget(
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

async function verifyAncestorChainNonProc(
	ancestorChain: readonly AncestorIdentity[],
	op: SafeFileOp,
	rawPath: string,
): Promise<SafeFileDenial | null> {
	for (const entry of ancestorChain) {
		let st: fs.BigIntStats;
		try {
			st = await fsp.lstat(entry.path, { bigint: true });
		} catch {
			return makePathDivergedDenial(op, rawPath, "intermediate directory changed or disappeared while opening");
		}
		if (st.isSymbolicLink()) return makeSymlinkDenial(op, rawPath);
		if (!st.isDirectory() || st.dev !== entry.dev || st.ino !== entry.ino) {
			return makePathDivergedDenial(op, rawPath, "intermediate directory changed while opening");
		}
	}
	return null;
}

async function verifyWindowsAncestors(
	anchorRoot: string,
	dirSegments: readonly string[],
	op: SafeFileOp,
	rawPath: string,
): Promise<SafeFileDenial | null> {
	let cur = anchorRoot;
	const toCheck = [cur, ...dirSegments.map((seg) => (cur = path.join(cur, seg)))];
	for (const dirPath of toCheck) {
		let st: fs.Stats;
		try {
			st = await fsp.lstat(dirPath);
		} catch {
			return makePathDivergedDenial(op, rawPath, "intermediate directory changed or disappeared while opening");
		}
		if (st.isSymbolicLink()) return makeSymlinkDenial(op, rawPath);
		if (!st.isDirectory()) return makePathDivergedDenial(op, rawPath, "intermediate path component is not a directory");
	}
	return null;
}

interface PinnedParentDir {
	parentDirFh: fsp.FileHandle | null;
	procFdAvailable: boolean;
	existingAncestorStat: fs.BigIntStats | null;
	ancestorChain: AncestorIdentity[];
	parentDirPath: string;
}

type WalkParentResult =
	| { ok: true; pinned: PinnedParentDir }
	| { ok: false; denial: SafeFileDenial };

async function walkAndPinParentDirWindows(
	anchorRoot: string,
	dirSegments: readonly string[],
	createMissingDirs: boolean,
	op: SafeFileOp,
	rawPath: string,
): Promise<WalkParentResult> {
	const rootStat = await fsp.lstat(anchorRoot);
	if (rootStat.isSymbolicLink()) {
		return { ok: false, denial: makeSymlinkDenial(op, rawPath, "ELOOP") };
	}
	if (!rootStat.isDirectory()) {
		return { ok: false, denial: makePathDivergedDenial(op, rawPath, "anchor root is not a directory") };
	}

	let curPath = anchorRoot;
	for (const seg of dirSegments) {
		curPath = path.join(curPath, seg);
		let existing: fs.Stats | null = null;
		try {
			existing = await fsp.lstat(curPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
		}
		if (existing) {
			if (existing.isSymbolicLink()) {
				return { ok: false, denial: makeSymlinkDenial(op, rawPath, "ELOOP") };
			}
			if (!existing.isDirectory()) {
				const err = new Error(`ENOTDIR: not a directory, scandir '${curPath}'`) as NodeJS.ErrnoException;
				err.code = "ENOTDIR";
				throw err;
			}
			continue;
		}
		if (!createMissingDirs) {
			const err = new Error(`ENOENT: no such file or directory, open '${curPath}'`) as NodeJS.ErrnoException;
			err.code = "ENOENT";
			throw err;
		}
		try {
			await fsp.mkdir(curPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
		}
		const createdStat = await fsp.lstat(curPath);
		if (createdStat.isSymbolicLink()) {
			return { ok: false, denial: makeSymlinkDenial(op, rawPath, "ELOOP") };
		}
		if (!createdStat.isDirectory()) {
			return { ok: false, denial: makePathDivergedDenial(op, rawPath, "created parent is not a directory") };
		}
		const realCur = await fsp.realpath(curPath);
		if (!isSameCanonicalPath(realCur, curPath)) {
			return {
				ok: false,
				denial: makePathDivergedDenial(op, rawPath, "intermediate directory symlink or path divergence detected"),
			};
		}
	}

	return {
		ok: true,
		pinned: {
			parentDirFh: null,
			procFdAvailable: false,
			existingAncestorStat: null,
			ancestorChain: [],
			parentDirPath: curPath,
		},
	};
}

async function classifyDirOpenError(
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

async function verifyLinuxDirHandlePath(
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

async function verifyNonProcStep(
	nextExpectedPath: string,
	ancestorChain: readonly AncestorIdentity[],
	op: SafeFileOp,
	rawPath: string,
): Promise<SafeFileDenial | null> {
	const realNext = await fsp.realpath(nextExpectedPath);
	if (!isSameCanonicalPath(realNext, nextExpectedPath)) {
		return makePathDivergedDenial(op, rawPath, "intermediate directory changed or symbolic link detected while opening");
	}
	return verifyAncestorChainNonProc(ancestorChain, op, rawPath);
}

// Keep full-width device and inode values throughout the walk, including on APFS.
// Node has no mkdirat(2). Pin the parent as a short-lived child's cwd: after
// chdir, "." keeps referring to that directory even if an ancestor is renamed.
// Verify its identity *inside* the child before mkdir. This also works for
// +x-only parents and never changes the daemon's process-wide working directory.
const execFileAsync = promisify(execFile);
const MKDIR_IN_VERIFIED_PARENT = `
const fs = require("node:fs");
const [dev, ino, name] = process.argv.slice(1);
const here = fs.statSync(".", { bigint: true });
if (String(here.dev) !== dev || String(here.ino) !== ino) {
	process.stdout.write("changed");
} else {
	try {
		fs.mkdirSync("./" + name);
		process.stdout.write("created");
	} catch (err) {
		process.stdout.write(err.code || "EIO");
	}
}
`;

async function mkdirInVerifiedParent(parent: AncestorIdentity, segment: string): Promise<boolean> {
	const { stdout } = await execFileAsync(
		process.execPath,
		["--input-type=commonjs", "-e", MKDIR_IN_VERIFIED_PARENT, "--", String(parent.dev), String(parent.ino), segment],
		{ cwd: parent.path, env: {}, encoding: "utf8" },
	);
	if (stdout === "created") return true;
	if (stdout === "EEXIST") return false;
	if (stdout === "changed") throw new Error("intermediate directory changed before mkdir");
	throw Object.assign(new Error(`${stdout}: could not create intermediate directory`), { code: stdout });
}

async function openStepDirOrCreate(params: {
	curFh: fsp.FileHandle | null;
	curPath: string;
	stepPath: string;
	procFdAvailable: boolean;
	ancestorChain: readonly AncestorIdentity[];
	createMissingDirs: boolean;
	op: SafeFileOp;
	rawPath: string;
}): Promise<
	| { ok: true; nextFh: fsp.FileHandle | null; fallbackStat?: fs.BigIntStats; createdThisDir: boolean }
	| { ok: false; denial: SafeFileDenial }
> {
	const { curFh, curPath, stepPath, procFdAvailable, ancestorChain, createMissingDirs, op, rawPath } = params;
	try {
		return { ok: true, nextFh: await openDirHandlePosix(stepPath), createdThisDir: false };
	} catch (openErr) {
		const code = (openErr as NodeJS.ErrnoException)?.code;
		// On non-Linux POSIX (e.g. macOS without O_PATH), preserve +x-only traversal on EACCES via lstat + realpath.
		if (code === "EACCES" && !procFdAvailable && process.platform !== "linux") {
			const lst = await fsp.lstat(stepPath, { bigint: true });
			if (lst.isSymbolicLink()) return { ok: false, denial: makeSymlinkDenial(op, rawPath) };
			if (!lst.isDirectory()) {
				return { ok: false, denial: makePathDivergedDenial(op, rawPath, "intermediate path component is not a directory") };
			}
			return { ok: true, nextFh: null, fallbackStat: lst, createdThisDir: false };
		}
		if (code !== "ENOENT" || !createMissingDirs) {
			const denial = await classifyDirOpenError(openErr, stepPath, op, rawPath);
			if (denial) return { ok: false, denial };
			throw openErr;
		}
	}

	const preMkdirErr = procFdAvailable && curFh !== null
		? await verifyLinuxDirHandlePath(curFh, curPath, op, rawPath)
		: await verifyAncestorChainNonProc(ancestorChain, op, rawPath);
	if (preMkdirErr) return { ok: false, denial: preMkdirErr };

	let createdThisDir = false;
	try {
		if (procFdAvailable) {
			await fsp.mkdir(stepPath);
			createdThisDir = true;
		} else {
			createdThisDir = await mkdirInVerifiedParent(ancestorChain.at(-1)!, path.basename(stepPath));
		}
	} catch (mkdirErr) {
		if ((mkdirErr as NodeJS.ErrnoException)?.code !== "EEXIST") {
			const denial = await classifyDirOpenError(mkdirErr, stepPath, op, rawPath);
			if (denial) return { ok: false, denial };
			throw mkdirErr;
		}
	}

	try {
		return { ok: true, nextFh: await openDirHandlePosix(stepPath), createdThisDir };
	} catch (reopenErr) {
		const denial = await classifyDirOpenError(reopenErr, stepPath, op, rawPath);
		if (denial) return { ok: false, denial };
		throw reopenErr;
	}
}

async function walkAndPinParentDirPosix(
	anchorRoot: string,
	dirSegments: readonly string[],
	createMissingDirs: boolean,
	op: SafeFileOp,
	rawPath: string,
	onCreatedDir?: OpenContainedRegularFileOptions["onCreatedDir"],
): Promise<WalkParentResult> {
	let curFh: fsp.FileHandle | null = null;
	let anchorFallbackStat: fs.BigIntStats | null = null;
	try {
		curFh = await openDirHandlePosix(anchorRoot);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "EACCES" && process.platform !== "linux") {
			const lst = await fsp.lstat(anchorRoot, { bigint: true });
			if (lst.isSymbolicLink()) return { ok: false, denial: makeSymlinkDenial(op, rawPath) };
			if (!lst.isDirectory()) return { ok: false, denial: makePathDivergedDenial(op, rawPath, "anchor root is not a directory") };
			anchorFallbackStat = lst;
		} else {
			const denial = await classifyDirOpenError(err, anchorRoot, op, rawPath);
			if (denial) return { ok: false, denial };
			throw err;
		}
	}

	const fail = async (denial: SafeFileDenial, extraFh?: fsp.FileHandle | null): Promise<WalkParentResult> => {
		if (extraFh) await extraFh.close().catch(() => {});
		if (curFh) await curFh.close().catch(() => {});
		return { ok: false, denial };
	};

	let curPath = anchorRoot;
	const ancestorChain: AncestorIdentity[] = [];
	try {
		const anchorStat = curFh ? await curFh.stat({ bigint: true }) : anchorFallbackStat!;
		if (!anchorStat.isDirectory()) {
			return fail(makePathDivergedDenial(op, rawPath, "anchor root is not a directory"));
		}

		let procFdAvailable = false;
		if (curFh) {
			const anchorFdCheck = await readLinuxFdPath(curFh.fd);
			if (anchorFdCheck.status === "invalid") {
				return fail(makePathDivergedDenial(op, rawPath, `anchor root verification failed (${anchorFdCheck.reason})`));
			}
			if (anchorFdCheck.status === "ok") {
				if (isLinuxFdPathDeleted(anchorFdCheck.fdPath, anchorRoot) || anchorFdCheck.fdPath !== anchorRoot) {
					return fail(makePathDivergedDenial(op, rawPath, "anchor root changed or symbolic link detected"));
				}
				procFdAvailable = true;
			} else if (!isSameCanonicalPath(await fsp.realpath(anchorRoot), anchorRoot)) {
				return fail(makePathDivergedDenial(op, rawPath, "anchor root canonical path diverged"));
			}
		} else if (!isSameCanonicalPath(await fsp.realpath(anchorRoot), anchorRoot)) {
			return fail(makePathDivergedDenial(op, rawPath, "anchor root canonical path diverged"));
		}

		ancestorChain.push({ path: anchorRoot, dev: anchorStat.dev, ino: anchorStat.ino });
		let existingAncestorStat: fs.BigIntStats = anchorStat;
		let createdAny = false;

		for (const seg of dirSegments) {
			const nextExpectedPath = path.join(curPath, seg);
			const stepPath = procFdAvailable && curFh !== null ? `/proc/self/fd/${curFh.fd}/${seg}` : nextExpectedPath;
			const stepRes = await openStepDirOrCreate({
				curFh,
				curPath,
				stepPath,
				procFdAvailable,
				ancestorChain,
				createMissingDirs,
				op,
				rawPath,
			});
			if (!stepRes.ok) return fail(stepRes.denial);

			const { nextFh, fallbackStat, createdThisDir } = stepRes;
			try {
				const nextStat = nextFh ? await nextFh.stat({ bigint: true }) : fallbackStat!;
				if (!nextStat.isDirectory()) {
					return fail(makePathDivergedDenial(op, rawPath, "intermediate path component is not a directory"), nextFh);
				}
				const stepErr = procFdAvailable && nextFh !== null
					? await verifyLinuxDirHandlePath(nextFh, nextExpectedPath, op, rawPath)
					: await verifyNonProcStep(nextExpectedPath, ancestorChain, op, rawPath);
				if (stepErr) return fail(stepErr, nextFh);

				if (createdThisDir) {
					createdAny = true;
					if (onCreatedDir && nextFh) await onCreatedDir(nextFh, nextExpectedPath, existingAncestorStat);
				} else if (!createdAny) {
					existingAncestorStat = nextStat;
				}
				ancestorChain.push({ path: nextExpectedPath, dev: nextStat.dev, ino: nextStat.ino });
			} catch (err) {
				if (nextFh) await nextFh.close().catch(() => {});
				throw err;
			}

			if (curFh) await curFh.close();
			curFh = nextFh;
			curPath = nextExpectedPath;
		}

		return {
			ok: true,
			pinned: {
				parentDirFh: curFh,
				procFdAvailable,
				existingAncestorStat,
				ancestorChain,
				parentDirPath: curPath,
			},
		};
	} catch (err) {
		if (curFh) await curFh.close().catch(() => {});
		throw err;
	}
}

async function verifyOpenedFileHandle(params: {
	fh: fsp.FileHandle;
	anchorRoot: string;
	dirSegments: readonly string[];
	expectedCanonicalPath: string;
	leafLstatPath: string;
	procFdAvailable: boolean;
	ancestorChain: readonly AncestorIdentity[];
	op: SafeFileOp;
	rawPath: string;
	verifyCanonicalPolicy: (resolvedPath: string) => SafeFileDenial | null;
}): Promise<SafeFileDenial | null> {
	const {
		fh,
		anchorRoot,
		dirSegments,
		expectedCanonicalPath,
		leafLstatPath,
		procFdAvailable,
		ancestorChain,
		op,
		rawPath,
		verifyCanonicalPolicy,
	} = params;

	const stat = await fh.stat();
	if (stat.isDirectory()) {
		return { text: `${op}: "${rawPath}" is a directory`, isError: true };
	}
	if (!stat.isFile()) {
		return { text: `${op} denied for "${rawPath}": not a regular file`, isError: true };
	}
	if (stat.nlink > 1) {
		return {
			text: `${op} denied for "${rawPath}": hardlinked file blocked (nlink=${stat.nlink})`,
			isError: true,
		};
	}

	// Verify the live kernel path of the opened fd on Linux (catches any intermediate symlink or directory rename).
	const fdPathCheck = await readLinuxFdPath(fh.fd);
	if (fdPathCheck.status === "invalid") {
		return makePathDivergedDenial(op, rawPath, `opened file descriptor verification failed (${fdPathCheck.reason})`);
	}
	if (fdPathCheck.status === "ok") {
		if (isLinuxFdPathDeleted(fdPathCheck.fdPath, expectedCanonicalPath)) {
			return makePathDivergedDenial(op, rawPath, "file changed or unlinked while opening");
		}
		if (fdPathCheck.fdPath !== expectedCanonicalPath) {
			return makePathDivergedDenial(
				op,
				rawPath,
				"opened file path diverged (intermediate directory symlink or rename detected)",
			);
		}
		const policyErr = verifyCanonicalPolicy(fdPathCheck.fdPath);
		if (policyErr) return policyErr;
	} else {
		// Fail closed if Linux /proc/self/fd was active during traversal yet vanished before fd verification.
		if (procFdAvailable) {
			return makePathDivergedDenial(op, rawPath, "unable to verify opened file descriptor via /proc/self/fd");
		}
		if (process.platform === "win32") {
			const winErr = await verifyWindowsAncestors(anchorRoot, dirSegments, op, rawPath);
			if (winErr) return winErr;
		} else {
			const chainErr = await verifyAncestorChainNonProc(ancestorChain, op, rawPath);
			if (chainErr) return chainErr;
		}
		let realOpened: string;
		try {
			realOpened = await fsp.realpath(expectedCanonicalPath);
		} catch {
			return makePathDivergedDenial(op, rawPath, "file changed or disappeared while opening");
		}
		if (!isSameCanonicalPath(realOpened, expectedCanonicalPath)) {
			return makePathDivergedDenial(
				op,
				rawPath,
				"opened file path diverged (intermediate directory symlink or rename detected)",
			);
		}
		const policyErr = verifyCanonicalPolicy(realOpened);
		if (policyErr) return policyErr;
	}

	// Post-open leaf lstat closes hardlink-unlink races and confirms inode identity at leafLstatPath.
	let postLstat: fs.Stats;
	try {
		postLstat = await fsp.lstat(leafLstatPath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return {
				text: `${op} denied for "${rawPath}": file changed or hardlinked while opening`,
				isError: true,
			};
		}
		throw err;
	}
	if (
		postLstat.isSymbolicLink() ||
		!postLstat.isFile() ||
		postLstat.dev !== stat.dev ||
		postLstat.ino !== stat.ino ||
		postLstat.nlink !== 1
	) {
		return {
			text: `${op} denied for "${rawPath}": file changed or hardlinked while opening`,
			isError: true,
		};
	}
	return null;
}

export async function openContainedRegularFile(
	opts: OpenContainedRegularFileOptions,
): Promise<OpenContainedRegularFileResult> {
	const {
		op,
		rawPath,
		anchorRoot,
		canonicalTarget,
		createMissingDirs = false,
		createFileIfMissing = false,
		createFileMode = 0o666,
		onCreatedDir,
		verifyCanonicalPolicy,
	} = opts;

	const splitRes = splitContainedTarget(anchorRoot, canonicalTarget, op, rawPath);
	if (!splitRes.ok) return splitRes;
	const { dirSegments, leafName } = splitRes;
	if (leafName === null) {
		return { ok: false, denial: { text: `${op}: "${rawPath}" is a directory`, isError: true } };
	}

	const walkRes =
		process.platform === "win32"
			? await walkAndPinParentDirWindows(anchorRoot, dirSegments, createMissingDirs, op, rawPath)
			: await walkAndPinParentDirPosix(anchorRoot, dirSegments, createMissingDirs, op, rawPath, onCreatedDir);
	if (!walkRes.ok) return walkRes;

	const { pinned } = walkRes;
	const closeParent = async (): Promise<void> => {
		if (pinned.parentDirFh) await pinned.parentDirFh.close().catch(() => {});
	};
	const failParent = async (denial: SafeFileDenial): Promise<OpenContainedRegularFileResult> => {
		await closeParent();
		return { ok: false, denial };
	};

	const safeFlags = opts.openFlags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

	// Use fd-anchored `/proc/self/fd/<dirFd>/<leaf>` whenever traversing intermediate directories on Linux.
	// Direct children of `anchorRoot` have zero intermediate directories inside the anchor root and are
	// still verified via `O_NOFOLLOW` + `/proc/self/fd/<fh.fd>` + `verifyCanonicalPolicy`.
	const useFdAnchoredLeaf = pinned.procFdAvailable && pinned.parentDirFh !== null && dirSegments.length > 0;
	const leafOpenPath = useFdAnchoredLeaf ? `/proc/self/fd/${pinned.parentDirFh!.fd}/${leafName}` : canonicalTarget;

	let fh: fsp.FileHandle | null = null;
	let createdByUs = false;
	try {
		const checkParent = async (): Promise<SafeFileDenial | null> =>
			pinned.procFdAvailable && pinned.parentDirFh !== null
				? verifyLinuxDirHandlePath(pinned.parentDirFh, pinned.parentDirPath, op, rawPath)
				: null;

		const preOpenParentErr = await checkParent();
		if (preOpenParentErr) return failParent(preOpenParentErr);

		try {
			fh = await fsp.open(leafOpenPath, safeFlags);
		} catch (openErr) {
			if ((openErr as NodeJS.ErrnoException)?.code === "ENOENT" && createFileIfMissing) {
				const preCreateParentErr = await checkParent();
				if (preCreateParentErr) return failParent(preCreateParentErr);
				try {
					fh = await fsp.open(leafOpenPath, safeFlags | fs.constants.O_CREAT | fs.constants.O_EXCL, createFileMode);
					createdByUs = true;
				} catch (createErr) {
					if ((createErr as NodeJS.ErrnoException)?.code === "EEXIST") {
						try {
							fh = await fsp.open(leafOpenPath, safeFlags);
						} catch (retryErr) {
							const mapped = mapOpenSpecialFileError(retryErr, op, rawPath);
							if (mapped) return failParent(mapped);
							throw retryErr;
						}
					} else {
						const mapped = mapOpenSpecialFileError(createErr, op, rawPath);
						if (mapped) return failParent(mapped);
						throw createErr;
					}
				}
			} else {
				const mapped = mapOpenSpecialFileError(openErr, op, rawPath);
				if (mapped) return failParent(mapped);
				throw openErr;
			}
		}

		const runVerify = (): Promise<SafeFileDenial | null> =>
			verifyOpenedFileHandle({
				fh: fh!,
				anchorRoot,
				dirSegments,
				expectedCanonicalPath: canonicalTarget,
				leafLstatPath: leafOpenPath,
				procFdAvailable: pinned.procFdAvailable,
				ancestorChain: pinned.ancestorChain,
				op,
				rawPath,
				verifyCanonicalPolicy,
			});

		const verifyErr = await runVerify();
		if (verifyErr) {
			if (createdByUs) {
				// Clean up the empty file we just created if the parent directory raced right before O_CREAT|O_EXCL.
				try {
					const st = await fh.stat();
					const lst = await fsp.lstat(leafOpenPath);
					if (
						st.isFile() &&
						st.nlink === 1 &&
						st.size === 0 &&
						!lst.isSymbolicLink() &&
						lst.dev === st.dev &&
						lst.ino === st.ino &&
						lst.nlink === 1
					) {
						await fsp.unlink(leafOpenPath).catch(() => {});
					}
				} catch {
					// Best-effort cleanup only.
				}
			}
			await fh.close().catch(() => {});
			await closeParent();
			return { ok: false, denial: verifyErr };
		}

		const openedFh = fh;
		let closed = false;
		return {
			ok: true,
			opened: {
				fh: openedFh,
				canonicalPath: canonicalTarget,
				existingAncestorStat: pinned.existingAncestorStat,
				verifyBeforeWrite: runVerify,
				close: async () => {
					if (closed) return;
					closed = true;
					await openedFh.close().catch(() => {});
					await closeParent();
				},
			},
		};
	} catch (err) {
		if (fh) await fh.close().catch(() => {});
		await closeParent();
		throw err;
	}
}

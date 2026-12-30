// Single-segment, non-following parent directory traversal, pinning, safe directory creation,
// and ancestor-chain verification for POSIX (Linux /proc/self/fd + macOS/non-proc) and Windows.

import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
	classifyDirOpenError,
	isLinuxFdPathDeleted,
	isSameCanonicalPath,
	makePathDivergedDenial,
	makeSymlinkDenial,
	openDirHandlePosix,
	readLinuxFdPath,
	verifyLinuxDirHandlePath,
	type AncestorIdentity,
	type OpenContainedRegularFileOptions,
	type SafeFileDenial,
	type SafeFileOp,
	type WalkParentResult,
} from "./primitives.ts";

export async function verifyAncestorChainNonProc(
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

export async function verifyWindowsAncestors(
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

export async function walkAndPinParentDirWindows(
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

export async function walkAndPinParentDirPosix(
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

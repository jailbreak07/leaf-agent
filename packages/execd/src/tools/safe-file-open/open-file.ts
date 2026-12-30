// Leaf regular-file opening (`O_NOFOLLOW | O_NONBLOCK`, optional `O_CREAT | O_EXCL`),
// post-open fd/inode/policy verification, and empty-file rollback cleanup on race detection.

import fs from "node:fs";
import fsp from "node:fs/promises";
import {
	isLinuxFdPathDeleted,
	isSameCanonicalPath,
	makePathDivergedDenial,
	mapOpenSpecialFileError,
	readLinuxFdPath,
	splitContainedTarget,
	verifyLinuxDirHandlePath,
	type AncestorIdentity,
	type OpenContainedRegularFileOptions,
	type OpenContainedRegularFileResult,
	type SafeFileDenial,
	type SafeFileOp,
} from "./primitives.ts";
import {
	verifyAncestorChainNonProc,
	verifyWindowsAncestors,
	walkAndPinParentDirPosix,
	walkAndPinParentDirWindows,
} from "./parent-walk.ts";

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

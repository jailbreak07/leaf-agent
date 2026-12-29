// Verified git-worktree metadata resolution and minimal RW/RO bind planning for Linux `bwrap`.
// Keeps shared `commonDir` read-only (`HEAD`, `index`, `config`, `hooks`, `info`, `packed-refs`,
// `refs/heads/`, `refs/heads/leaf/`, legacy branch roots, sibling worktrees) and exposes RW ONLY
// to `objects` (with `info`/`pack` RO), a verified exclusive per-worktree ref/log subdirectory
// (depth >= 2 under `refs/heads/`, e.g. `refs/heads/leaf/<worker>/head`, with zero sibling refs),
// and this worktree's own `gitDir` (with `gitdir`, `commondir`, `config*`, `hooks`, `info` protected).

import fs from "node:fs";
import path from "node:path";
import { hasOnlyOwnGitRefEntries, LEAF_MOUNT_PIN_DIRNAME } from "../../../platform/src/index.ts";
import { LEAF_PINNED_HEAD_FILENAME, writePinnedHeadFile } from "../worktree/permissions.ts";
import { recoverOrphanedGitPseudoRefsSync } from "../worktree/archive-inspect.ts";
import { isPosixSubpath, safeRealpath } from "./bwrap-masks.ts";

/**
 * Empty non-dot directory placed inside exclusive per-worktree ref/reflog directories
 * (e.g. `.git/refs/heads/leaf/<worker>/_leaf-mount-pin`) so `git pack-refs --all --prune` /
 * `git branch -D` cannot `rmdir()` the active mountpoint and trigger Linux kernel
 * `vfs_rmdir()` -> `detach_mounts()` on active `bwrap --bind` mounts.
 */
export { LEAF_MOUNT_PIN_DIRNAME };

interface VerifiedGitWorktreeDirs {
	readonly gitFilePath: string;
	readonly gitDir: string;
	readonly commonDir: string | null;
}

interface GitWorktreeBindPlan {
	readonly roBinds: string[];
	readonly rwBinds: string[];
	readonly protectedRo: string[];
	readonly protectedMaskDirs: string[];
	readonly protectedMaskFiles: string[];
}

function safeStat(target: string): fs.Stats | null {
	try {
		return fs.statSync(target);
	} catch {
		return null;
	}
}

function safeLstat(target: string): fs.Stats | null {
	try {
		return fs.lstatSync(target);
	} catch {
		return null;
	}
}

function isValidStandaloneGitDir(dotGitDir: string): boolean {
	if (!safeStat(dotGitDir)?.isDirectory()) return false;
	return (
		Boolean(safeStat(path.join(dotGitDir, "HEAD"))?.isFile()) &&
		Boolean(safeStat(path.join(dotGitDir, "objects"))?.isDirectory())
	);
}

function isWritableDir(dirPath: string): boolean {
	if (!safeStat(dirPath)?.isDirectory()) return false;
	try {
		fs.accessSync(dirPath, fs.constants.W_OK | fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function isRealDirNoSymlink(target: string): boolean {
	const lst = safeLstat(target);
	return Boolean(lst && !lst.isSymbolicLink() && lst.isDirectory());
}

function isRealFileNoSymlink(target: string): boolean {
	const lst = safeLstat(target);
	return Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
}

/**
 * Returns true if `.git/config` enables `extensions.worktreeConfig`, includes external config files
 * that could enable it, or cannot be read (fail-closed). Used to detect whether a missing
 * standalone `.git/config.worktree` could be created inside the sandbox to hijack git execution.
 */
function hasPotentialWorktreeConfigExtension(configPath: string): boolean {
	try {
		const raw = fs.readFileSync(configPath, "utf8");
		if (/^\s*\[include(?:if\b[^\]]*)?\]/im.test(raw)) return true;
		const matches = raw.matchAll(/^\s*worktreeconfig\s*=\s*([^\r\n#;]+)/gim);
		for (const m of matches) {
			const val = m[1]?.trim().toLowerCase();
			if (val && val !== "false" && val !== "0" && val !== "no" && val !== "off") {
				return true;
			}
		}
		return false;
	} catch {
		return true;
	}
}

/**
 * Safely resolves linked git worktree metadata (`gitdir` + `commondir`) only when the back-pointer
 * inside `gitdir/gitdir` matches this worktree's `.git` file (prevents a crafted `.git` file from
 * binding arbitrary host directories).
 */
function resolveVerifiedGitWorktree(
	realWorktreeRoot: string,
	hostHomeDir: string,
	systemProtectedRoots: ReadonlySet<string>,
): VerifiedGitWorktreeDirs | null {
	const dotGitPath = path.join(realWorktreeRoot, ".git");
	const lst = safeLstat(dotGitPath);
	if (!lst || !lst.isFile() || lst.size > 4096) return null;

	let rawText: string;
	try {
		rawText = fs.readFileSync(dotGitPath, "utf8");
	} catch {
		return null;
	}
	const match = /^gitdir:\s*(.+)$/m.exec(rawText);
	if (!match?.[1]) return null;

	const rawGitDir = match[1].trim();
	if (!rawGitDir || rawGitDir.includes("\0")) return null;
	const candidateGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(realWorktreeRoot, rawGitDir);
	const realGitDir = safeRealpath(candidateGitDir);
	if (!realGitDir || systemProtectedRoots.has(realGitDir) || realGitDir === hostHomeDir) return null;

	const gitDirStat = safeStat(realGitDir);
	if (!gitDirStat?.isDirectory()) return null;
	if (!safeStat(path.join(realGitDir, "HEAD"))?.isFile()) return null;

	const backPtrPath = path.join(realGitDir, "gitdir");
	const backPtrStat = safeLstat(backPtrPath);
	if (!backPtrStat?.isFile() || backPtrStat.size > 4096) return null;
	let backPtrRaw: string;
	try {
		backPtrRaw = fs.readFileSync(backPtrPath, "utf8").trim();
	} catch {
		return null;
	}
	const resolvedBackPtr = safeRealpath(path.resolve(realGitDir, backPtrRaw));
	const resolvedDotGit = safeRealpath(dotGitPath);
	if (!resolvedBackPtr || !resolvedDotGit || (resolvedBackPtr !== resolvedDotGit && resolvedBackPtr !== realWorktreeRoot)) {
		return null;
	}

	let commonDir: string | null = null;
	const commonDirFile = path.join(realGitDir, "commondir");
	const commonStat = safeLstat(commonDirFile);
	if (commonStat?.isFile() && commonStat.size <= 4096) {
		try {
			const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
			if (relCommon && !relCommon.includes("\0")) {
				const candidateCommon = safeRealpath(path.resolve(realGitDir, relCommon));
				if (
					candidateCommon &&
					!systemProtectedRoots.has(candidateCommon) &&
					candidateCommon !== hostHomeDir &&
					safeStat(path.join(candidateCommon, "HEAD"))?.isFile() &&
					safeStat(path.join(candidateCommon, "objects"))?.isDirectory() &&
					isPosixSubpath(candidateCommon, realGitDir)
				) {
					commonDir = candidateCommon;
				}
			}
		} catch {
			commonDir = null;
		}
	}

	return { gitFilePath: resolvedDotGit, gitDir: realGitDir, commonDir };
}

function validateHeadsBranchRef(ref: string): string | null {
	if (!/^refs\/heads\/[^\s\x00-\x1f\x7f]+$/.test(ref)) return null;
	if (
		ref.includes("..") ||
		ref.includes("\\") ||
		ref.includes("//") ||
		ref.endsWith("/") ||
		ref.includes("/./") ||
		ref.endsWith("/.") ||
		ref.endsWith(".lock")
	) {
		return null;
	}
	if (ref.slice("refs/heads/".length).split("/").includes(LEAF_MOUNT_PIN_DIRNAME)) {
		return null;
	}
	return ref;
}

function readWorktreeHeadRef(gitDir: string): string | null {
	const headPath = path.join(gitDir, "HEAD");
	const st = safeLstat(headPath);
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 4096) return null;
	try {
		const raw = fs.readFileSync(headPath, "utf8").trim();
		const m = /^ref:\s*(refs\/heads\/[^\s]+)$/.exec(raw);
		if (!m?.[1]) return null;
		return validateHeadsBranchRef(m[1]);
	} catch {
		return null;
	}
}

function readPinnedHeadFile(gitDir: string): { exists: boolean; ref: string | null } {
	const pinnedPath = path.join(gitDir, LEAF_PINNED_HEAD_FILENAME);
	const st = safeLstat(pinnedPath);
	if (!st) return { exists: false, ref: null };
	if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) {
		return { exists: true, ref: null };
	}
	try {
		const raw = fs.readFileSync(pinnedPath, "utf8").trim();
		if (!raw) return { exists: true, ref: null };
		return { exists: true, ref: validateHeadsBranchRef(raw) };
	} catch {
		return { exists: true, ref: null };
	}
}

function atomicPinWorktreeHead(pinnedPath: string, authorizedRef: string | null): boolean {
	return writePinnedHeadFile(pinnedPath, `${authorizedRef ?? ""}\n`, { ignoreChmodError: true });
}

function readPackedRefsStrict(commonDir: string): { ok: boolean; refs: string[] } {
	const packedPath = path.join(commonDir, "packed-refs");
	const lst = safeLstat(packedPath);
	if (!lst) return { ok: true, refs: [] };
	if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, refs: [] };
	let content: string;
	try {
		content = fs.readFileSync(packedPath, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: true, refs: [] };
		}
		return { ok: false, refs: [] };
	}
	const refs: string[] = [];
	for (const line of content.split(/\r?\n/)) {
		if (!line || line.startsWith("#") || line.startsWith("^")) continue;
		const match = /^([0-9a-f]{40,64})\s+(refs\/[^\s]+)$/.exec(line);
		if (
			match?.[1] &&
			match[2] &&
			!match[2].includes("..") &&
			!match[2].includes("\\") &&
			!match[2].includes("\0")
		) {
			refs.push(match[2]);
		}
	}
	return { ok: true, refs };
}

function readSiblingWorktreeRefsStrict(
	commonDir: string,
	excludeGitDir?: string,
): { ok: boolean; refs: string[] } {
	const refs = new Set<string>();
	const worktreesDir = path.join(commonDir, "worktrees");
	const excludeBase = excludeGitDir ? path.basename(excludeGitDir) : null;
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(worktreesDir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return { ok: true, refs: [] };
		}
		return { ok: false, refs: [] };
	}
	for (const ent of entries) {
		if (!ent.isDirectory()) continue;
		const wtGitDir = path.join(worktreesDir, ent.name);
		if (excludeGitDir) {
			const realWtGitDir = safeRealpath(wtGitDir) ?? wtGitDir;
			if (ent.name === excludeBase && realWtGitDir === excludeGitDir) continue;
		}
		// Prefer immutable `leaf-pinned-head` when present so a sandbox-mutated sibling `HEAD`
		// cannot forge a denylist entry to DoS another worktree's authorized branch.
		const pinned = readPinnedHeadFile(wtGitDir);
		if (pinned.exists) {
			if (pinned.ref) refs.add(pinned.ref);
		} else {
			const headRef = readWorktreeHeadRef(wtGitDir);
			if (headRef) refs.add(headRef);
		}
	}
	return { ok: true, refs: [...refs] };
}

function collectDeniedBranchRefs(commonDir: string, selfGitDir: string): Set<string> {
	const denied = new Set<string>([
		"refs/heads/main",
		"refs/heads/master",
		`refs/heads/${LEAF_MOUNT_PIN_DIRNAME}`,
	]);
	const primaryHead = readWorktreeHeadRef(commonDir);
	if (primaryHead) denied.add(primaryHead);
	const siblingRes = readSiblingWorktreeRefsStrict(commonDir, selfGitDir);
	for (const sibRef of siblingRes.refs) {
		denied.add(sibRef);
	}
	return denied;
}

function resolveAuthorizedHeadRef(
	commonDir: string,
	gitDir: string,
	isWritable: boolean,
): string | null {
	const denylist = collectDeniedBranchRefs(commonDir, gitDir);
	const existing = readPinnedHeadFile(gitDir);
	if (existing.exists) {
		return existing.ref && !denylist.has(existing.ref) ? existing.ref : null;
	}

	const candidate = readWorktreeHeadRef(gitDir);
	const authorized = candidate && !denylist.has(candidate) ? candidate : null;
	if (!isWritable) {
		return authorized;
	}

	const pinnedPath = path.join(gitDir, LEAF_PINNED_HEAD_FILENAME);
	const created = atomicPinWorktreeHead(pinnedPath, authorized);
	if (!created) {
		const raced = readPinnedHeadFile(gitDir);
		if (raced.exists) {
			return raced.ref && !denylist.has(raced.ref) ? raced.ref : null;
		}
	}
	return authorized;
}

interface ExclusiveHeadsRefParts {
	readonly ownBranchBase: string;
	readonly parentSegments: readonly string[];
	readonly parentRefPrefix: string;
}

/**
 * Parses an authorized `refs/heads/...` ref ONLY when it resides in a dedicated per-worktree
 * subdirectory at depth >= 2 under `refs/heads/` (i.e. at least 3 segments after `refs/heads/`,
 * such as `refs/heads/leaf/<worker>/head`).
 *
 * Structurally rejects shared directories (`refs/heads`, `refs/heads/leaf`, legacy branch roots,
 * or any 1-level shared prefix) so a live `bwrap` worker can NEVER write future sibling refs or
 * sibling `.lock` files in a shared parent directory.
 */
function parseExclusiveHeadsRef(headRef: string): ExclusiveHeadsRefParts | null {
	const valid = validateHeadsBranchRef(headRef);
	if (!valid) return null;
	const segments = valid.slice("refs/heads/".length).split("/");
	if (segments.length < 3) return null;
	for (const seg of segments) {
		if (!seg || seg === "." || seg === ".." || seg === LEAF_MOUNT_PIN_DIRNAME) {
			return null;
		}
	}
	const ownBranchBase = segments[segments.length - 1]!;
	const parentSegments = segments.slice(0, -1);
	return {
		ownBranchBase,
		parentSegments,
		parentRefPrefix: `refs/heads/${parentSegments.join("/")}/`,
	};
}

function resolveNoSymlinkSubdir(
	realBaseDir: string,
	segments: readonly string[],
	createIfMissing: boolean,
): string | null {
	let cur = realBaseDir;
	for (const seg of segments) {
		cur = path.join(cur, seg);
		let st = safeLstat(cur);
		if (!st && createIfMissing) {
			try {
				fs.mkdirSync(cur, { recursive: false });
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
					return null;
				}
			}
			st = safeLstat(cur);
		}
		if (!st || st.isSymbolicLink() || !st.isDirectory()) {
			return null;
		}
	}
	const realCur = safeRealpath(cur);
	const expected = path.join(realBaseDir, ...segments);
	if (!realCur || realCur !== expected) {
		return null;
	}
	return realCur;
}

function ensureMountPinDir(parentDir: string): string | null {
	const pinDir = path.join(parentDir, LEAF_MOUNT_PIN_DIRNAME);
	try {
		fs.mkdirSync(pinDir, { recursive: false });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
			return null;
		}
	}
	const st = safeLstat(pinDir);
	if (!st || st.isSymbolicLink() || !st.isDirectory()) {
		return null;
	}
	return pinDir;
}

function isExclusiveRefNamespaceFreeOfSiblings(
	commonDir: string,
	headRef: string,
	parentRefPrefix: string,
	selfGitDir: string,
): boolean {
	const primaryHead = readWorktreeHeadRef(commonDir);
	if (primaryHead && primaryHead.startsWith(parentRefPrefix)) {
		return false;
	}
	const siblingRes = readSiblingWorktreeRefsStrict(commonDir, selfGitDir);
	if (!siblingRes.ok) {
		return false;
	}
	for (const sibRef of siblingRes.refs) {
		if (sibRef.startsWith(parentRefPrefix)) {
			return false;
		}
	}
	const packedRes = readPackedRefsStrict(commonDir);
	if (!packedRes.ok) {
		return false;
	}
	for (const packedRef of packedRes.refs) {
		if (packedRef !== headRef && packedRef.startsWith(parentRefPrefix)) {
			return false;
		}
	}
	return true;
}

function prepareExclusiveMountedDir(
	commonDir: string,
	baseSegments: readonly string[],
	parentSegments: readonly string[],
	ownBranchBase: string,
): { dir: string; pinPath: string } | null {
	const fullSegments = [...baseSegments, ...parentSegments];
	// Check existing directory before mutating anything so fail-closed shared dirs never get `_leaf-mount-pin`.
	const existing = resolveNoSymlinkSubdir(commonDir, fullSegments, false);
	if (existing && !hasOnlyOwnGitRefEntries(existing, ownBranchBase, parentSegments)) {
		return null;
	}
	const dir = existing ?? resolveNoSymlinkSubdir(commonDir, fullSegments, true);
	if (!dir) return null;
	const pinPath = ensureMountPinDir(dir);
	if (!pinPath) return null;
	if (!hasOnlyOwnGitRefEntries(dir, ownBranchBase, parentSegments)) {
		return null;
	}
	return { dir, pinPath };
}

export function planGitWorktreeBinds(input: {
	realWorktreeRoot: string;
	hostHomeDir: string;
	isWritable: boolean;
	allowGitConfig: boolean;
	systemProtectedRoots: ReadonlySet<string>;
}): GitWorktreeBindPlan {
	const plan: GitWorktreeBindPlan = {
		roBinds: [],
		rwBinds: [],
		protectedRo: [],
		protectedMaskDirs: [],
		protectedMaskFiles: [],
	};
	const protectExistingPath = (target: string): void => {
		if (safeStat(target)) {
			plan.protectedRo.push(target);
		}
	};
	const protectLinkedGitDirPath = (
		target: string,
		kind: "dir" | "file",
		canMaskMissing: boolean,
	): void => {
		if (safeStat(target)) {
			plan.protectedRo.push(target);
		} else if (!canMaskMissing) {
			return;
		} else if (kind === "dir") {
			plan.protectedMaskDirs.push(target);
		} else {
			plan.protectedMaskFiles.push(target);
		}
	};

	const gitWorktree = resolveVerifiedGitWorktree(
		input.realWorktreeRoot,
		input.hostHomeDir,
		input.systemProtectedRoots,
	);
	if (gitWorktree) {
		if (input.isWritable) {
			// Git 2.43 may strand CHERRY_PICK_HEAD/REBASE_HEAD in the private
			// worktree gitDir after a successful operation because cleanup tries to
			// lock the read-only shared packed-refs. Recover only when the helper's
			// active-operation and unmerged-index guards both pass.
			recoverOrphanedGitPseudoRefsSync(input.realWorktreeRoot, gitWorktree.gitDir);
			if (gitWorktree.commonDir) {
				plan.roBinds.push(gitWorktree.commonDir);
				const objectsDir = path.join(gitWorktree.commonDir, "objects");
				const realObjectsDir = safeRealpath(objectsDir);
				if (realObjectsDir && safeStat(realObjectsDir)?.isDirectory()) {
					// Protect shared `objects/info` (alternates poisoning) & `objects/pack` (history wipe) RO.
					// Fail closed: do NOT mount `objects` RW unless both protected subdirs exist as real directories.
					const protectedObjSubdirs: string[] = [];
					let allObjSubdirsProtected = true;
					for (const objSubdir of ["info", "pack"] as const) {
						const subPath = path.join(realObjectsDir, objSubdir);
						try {
							fs.mkdirSync(subPath, { recursive: true });
						} catch {
							// Checked fail-closed below.
						}
						const subLstat = safeLstat(subPath);
						if (subLstat && !subLstat.isSymbolicLink() && subLstat.isDirectory()) {
							protectedObjSubdirs.push(subPath);
						} else {
							allObjSubdirsProtected = false;
							break;
						}
					}
					if (allObjSubdirsProtected) {
						plan.rwBinds.push(realObjectsDir);
						plan.protectedRo.push(...protectedObjSubdirs);
					}
				}

				// Resolve authorized branch solely from immutable `<gitDir>/leaf-pinned-head` + denylist;
				// NEVER mount shared `refs/heads/`, `refs/heads/leaf/`, or other shared branch roots RW.
				// Mount RW ONLY when the branch resides in a verified exclusive per-worktree subdirectory
				// (depth >= 2 under `refs/heads/`, e.g. `refs/heads/leaf/<worker>/head`) with zero sibling refs.
				const headRef = resolveAuthorizedHeadRef(
					gitWorktree.commonDir,
					gitWorktree.gitDir,
					input.isWritable,
				);
				const exclusiveRef = headRef ? parseExclusiveHeadsRef(headRef) : null;
				if (
					headRef &&
					exclusiveRef &&
					isExclusiveRefNamespaceFreeOfSiblings(
						gitWorktree.commonDir,
						headRef,
						exclusiveRef.parentRefPrefix,
						gitWorktree.gitDir,
					)
				) {
					const refMount = prepareExclusiveMountedDir(
						gitWorktree.commonDir,
						["refs", "heads"],
						exclusiveRef.parentSegments,
						exclusiveRef.ownBranchBase,
					);
					if (refMount) {
						plan.rwBinds.push(refMount.dir);
						plan.protectedRo.push(refMount.pinPath);

						const logMount = prepareExclusiveMountedDir(
							gitWorktree.commonDir,
							["logs", "refs", "heads"],
							exclusiveRef.parentSegments,
							exclusiveRef.ownBranchBase,
						);
						if (logMount) {
							plan.rwBinds.push(logMount.dir);
							plan.protectedRo.push(logMount.pinPath);
						}
					}
				}
			}

			plan.rwBinds.push(gitWorktree.gitDir);
			plan.protectedRo.push(gitWorktree.gitFilePath);
			for (const ptrName of ["gitdir", "commondir"] as const) {
				const ptrTarget = path.join(gitWorktree.gitDir, ptrName);
				if (safeStat(ptrTarget)) plan.protectedRo.push(ptrTarget);
			}
			const canMaskMissingLinkedGitDir = isWritableDir(gitWorktree.gitDir);
			const pinnedHeadPath = path.join(gitWorktree.gitDir, LEAF_PINNED_HEAD_FILENAME);
			const pinnedHeadStat = safeLstat(pinnedHeadPath);
			if (pinnedHeadStat?.isFile() && !pinnedHeadStat.isSymbolicLink()) {
				plan.protectedRo.push(pinnedHeadPath);
			} else if (pinnedHeadStat?.isDirectory()) {
				plan.protectedMaskDirs.push(pinnedHeadPath);
			} else if (canMaskMissingLinkedGitDir) {
				plan.protectedMaskFiles.push(pinnedHeadPath);
			}
			protectLinkedGitDirPath(path.join(gitWorktree.gitDir, "hooks"), "dir", canMaskMissingLinkedGitDir);
			protectLinkedGitDirPath(path.join(gitWorktree.gitDir, "info"), "dir", canMaskMissingLinkedGitDir);
			if (!input.allowGitConfig) {
				protectLinkedGitDirPath(path.join(gitWorktree.gitDir, "config"), "file", canMaskMissingLinkedGitDir);
				protectLinkedGitDirPath(path.join(gitWorktree.gitDir, "config.worktree"), "file", canMaskMissingLinkedGitDir);
			}
		} else {
			if (gitWorktree.commonDir) plan.roBinds.push(gitWorktree.commonDir);
			plan.roBinds.push(gitWorktree.gitDir);
		}
		return plan;
	}

	const dotGitDir = path.join(input.realWorktreeRoot, ".git");
	const dotGitLstat = safeLstat(dotGitDir);
	if (input.isWritable && dotGitLstat && !dotGitLstat.isSymbolicLink() && isValidStandaloneGitDir(dotGitDir)) {
		recoverOrphanedGitPseudoRefsSync(input.realWorktreeRoot, dotGitDir);
		const hooksPath = path.join(dotGitDir, "hooks");
		const infoPath = path.join(dotGitDir, "info");
		const objectsInfoPath = path.join(dotGitDir, "objects", "info");
		const configPath = path.join(dotGitDir, "config");
		const configWorktreePath = path.join(dotGitDir, "config.worktree");
		const objectsInfoLstat = safeLstat(objectsInfoPath);
		const missingCriticalStandaloneGuard =
			isWritableDir(dotGitDir) &&
			(!isRealDirNoSymlink(hooksPath) ||
				!isRealDirNoSymlink(infoPath) ||
				(objectsInfoLstat !== null && !isRealDirNoSymlink(objectsInfoPath)) ||
				(!input.allowGitConfig &&
					(!isRealFileNoSymlink(configPath) ||
						(!isRealFileNoSymlink(configWorktreePath) &&
							hasPotentialWorktreeConfigExtension(configPath)))));
		// Pin `.git` as its own mountpoint (`--ro-bind` when locking down, else `--bind`) so `mv .git` / `rm -rf .git` fails with EBUSY.
		if (missingCriticalStandaloneGuard) plan.protectedRo.push(dotGitDir);
		else plan.rwBinds.push(dotGitDir);
		for (const p of [hooksPath, infoPath, objectsInfoPath, path.join(dotGitDir, LEAF_PINNED_HEAD_FILENAME), path.join(dotGitDir, "gitdir"), path.join(dotGitDir, "commondir")]) {
			protectExistingPath(p);
		}
		if (!input.allowGitConfig) {
			protectExistingPath(configPath);
			protectExistingPath(configWorktreePath);
		}
	} else if (input.isWritable && dotGitLstat && !dotGitLstat.isSymbolicLink() && (dotGitLstat.isDirectory() || dotGitLstat.isFile())) {
		// Unverified `.git` file or incomplete `.git/` dir: mount RO so it cannot be overwritten, renamed, or populated.
		plan.protectedRo.push(dotGitDir);
	}
	return plan;
}

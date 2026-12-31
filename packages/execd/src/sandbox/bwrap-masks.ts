// Re-export barrel for shared Linux bwrap mask primitives from @leaf/platform,
// plus strict extraWritablePaths / delegate-home-root validators shared across
// bwrap, macOS Seatbelt, driver, and SandboxProcessSpawner.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	collectHostRuntimeDenyReadMasks,
	expandTildeWithHome,
	hasPathTraversalSegment,
	isPosixSubpath,
	isSensitiveFilePath,
	safeRealpathStrict,
} from "../../../platform/src/index.ts";

export {
	HOST_DEFAULT_IM_STATE_DB_PATHS,
	HOST_DEFAULT_STATE_DB_PATHS,
	HOST_DEFAULT_TRACES_DIR_PATHS,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	SKIP_SCAN_DIRS,
	SYSTEM_PROTECTED_ROOTS,
	collapseTruncatedDirs,
	collectHostRuntimeDenyReadMasks,
	collectResolvedMasks,
	createExplicitDenyReadMatcher,
	expandTildeWithHome,
	getCompiledGlobCacheSizeForTest,
	getEmptyReadOnlyMaskFile,
	isExemptEnvTemplateFileName,
	isPosixSubpath,
	isUnderDevShm,
	safeLstat,
	safeRealpathStrict as safeRealpath,
	safeStat,
	scanWorktreeEntries,
	type CollectHostRuntimeDenyReadOptions,
	type ExplicitDenyReadMatcher,
	type MaskTarget,
	type WorktreeScanItem,
	type WorktreeScanOptions,
	type WorktreeScanResult,
} from "../../../platform/src/index.ts";

const EXTRA_WRITABLE_EXACT_FORBIDDEN_ROOTS_LOWER = new Set<string>([
	"/",
	"/tmp",
	"/private",
	"/private/tmp",
	"/var",
	"/private/var",
	"/var/folders",
	"/private/var/folders",
	"/home",
	"/users",
	"/srv",
	"/opt",
	"/dev/shm",
]);

const EXTRA_WRITABLE_PREFIX_FORBIDDEN_ROOTS_LOWER: readonly string[] = [
	"/bin",
	"/sbin",
	"/usr",
	"/lib",
	"/lib64",
	"/boot",
	"/etc",
	"/private/etc",
	"/proc",
	"/sys",
	"/root",
	"/run",
	"/var/run",
	"/private/var/run",
	"/system",
	"/library",
];

const EXTRA_WRITABLE_LEAF_STATE_ROOTS_LOWER: readonly string[] = [
	"/var/lib/leaf",
	"/var/lib/leaf-dev",
	"/private/var/lib/leaf",
	"/private/var/lib/leaf-dev",
];

const DELEGATE_HOME_SUBDIRS = [
	"ephemeral-homes",
	"delegate-homes",
	"harness-homes",
	"agy-homes",
] as const;

function toLowerPosixClean(p: string): string {
	return (p.replace(/\\/g, "/").replace(/\/+$/, "") || "/").toLowerCase();
}

function isSameOrAncestorLower(ancestorLower: string, targetLower: string): boolean {
	if (ancestorLower === targetLower) return true;
	if (ancestorLower === "/") return targetLower.startsWith("/");
	return targetLower.startsWith(`${ancestorLower}/`);
}

function normalizeHostDarwinAlias(absPath: string): string {
	if (process.platform !== "darwin") return absPath;
	if (absPath === "/tmp" || absPath.startsWith("/tmp/")) return `/private${absPath}`;
	if (absPath === "/var" || absPath.startsWith("/var/")) return `/private${absPath}`;
	return absPath;
}

interface ExtraWritableOptions {
	hostHomeDir?: string;
	/** Exact HOME prepared by execd. Never taken from the child environment or policy. */
	seededHomeDir?: string;
}

// The default data root is hidden. Scope the dot-directory check to the
// managed homes tree only for the leased <slot>/<actor> directory itself.
// The ordinary sensitive-segment checks and no-symlink walk still apply.
export function isDefaultSeededHome(target: string, hostHome: string, seededHomeDir?: string): boolean {
	if (target !== seededHomeDir) return false;
	const root = path.join(hostHome, ".leaf", "delegate-homes");
	const segments = path.relative(root, target).split(path.sep);
	return segments.length === 2 && segments.every(seg => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(seg));
}

/**
 * Pure static policy validator for `extraWritablePaths` (isolated delegate seeded homes).
 * Rejects exact protected roots (`/`, `/tmp`, `/var`, `/home`, `/Users`, `/srv`, `/opt`, `/dev/shm`),
 * prefix-forbidden system trees (`/etc/...`, `/usr/...`, `/run/...`, `/System/...`, `/Library/...`),
 * `/dev` outside `/dev/shm/<child>`, `/var/lib/leaf*` outside `<root>/{ephemeral,delegate,harness,agy}-homes/<child>`,
 * host `$HOME` and all of its ancestors, traversal segments, NUL bytes, and sensitive paths.
 */
export function isForbiddenExtraWritablePath(
	candidatePath: string,
	opts?: ExtraWritableOptions,
): boolean {
	if (typeof candidatePath !== "string") return true;
	const trimmed = candidatePath.trim();
	if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) return true;
	if (!path.isAbsolute(trimmed)) return true;

	const normalized = path.resolve(trimmed);
	const parsed = path.parse(normalized);
	if (normalized === parsed.root) return true;

	const cleanLower = toLowerPosixClean(normalized);
	if (EXTRA_WRITABLE_EXACT_FORBIDDEN_ROOTS_LOWER.has(cleanLower)) return true;
	if (
		EXTRA_WRITABLE_PREFIX_FORBIDDEN_ROOTS_LOWER.some(
			(prefix) => cleanLower === prefix || cleanLower.startsWith(`${prefix}/`),
		)
	) {
		return true;
	}
	if (cleanLower === "/dev" || (cleanLower.startsWith("/dev/") && !cleanLower.startsWith("/dev/shm/"))) {
		return true;
	}
	for (const leafRoot of EXTRA_WRITABLE_LEAF_STATE_ROOTS_LOWER) {
		if (cleanLower === leafRoot || cleanLower.startsWith(`${leafRoot}/`)) {
			const allowedChild = DELEGATE_HOME_SUBDIRS.some((sub) =>
				cleanLower.startsWith(`${leafRoot}/${sub}/`),
			);
			if (!allowedChild) return true;
		}
	}

	const rawHostHome = opts?.hostHomeDir !== undefined
		? opts.hostHomeDir
		: (() => { try { return os.homedir(); } catch { return undefined; } })();
	if (rawHostHome) {
		const normHome = path.resolve(rawHostHome);
		if (isSameOrAncestorLower(cleanLower, toLowerPosixClean(normHome))) return true;
		const realHome = safeRealpathStrict(normHome);
		if (realHome && isSameOrAncestorLower(cleanLower, toLowerPosixClean(realHome))) return true;
	}

	const workFileRoots = rawHostHome && isDefaultSeededHome(normalized, rawHostHome, opts?.seededHomeDir)
		? [path.join(rawHostHome, ".leaf", "delegate-homes")] : undefined;
	return isSensitiveFilePath(normalized, { homeDir: rawHostHome, workFileRoots }).blocked;
}

/**
 * Validates an existing directory for `extraWritablePaths` (e.g. isolated delegate seeded HOME):
 * enforces `isForbiddenExtraWritablePath`, walks EVERY path component from root to leaf rejecting
 * any symlink or non-directory, and confirms canonical `realpathSync` parity.
 */
export function validateExistingExtraWritableDirSync(
	rawDir: string | null | undefined,
	opts?: ExtraWritableOptions,
): string | null {
	if (typeof rawDir !== "string") return null;
	const trimmed = rawDir.trim();
	if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) return null;
	if (!path.isAbsolute(trimmed)) return null;

	const abs = normalizeHostDarwinAlias(path.resolve(trimmed));
	if (isForbiddenExtraWritablePath(abs, opts)) return null;

	const parsed = path.parse(abs);
	const root = parsed.root;
	const segments = abs.slice(root.length).split(/[\\/]/).filter(Boolean);
	if (segments.length === 0) return null;

	let cursor = root;
	for (const seg of segments) {
		cursor = path.join(cursor, seg);
		let st: fs.Stats;
		try {
			st = fs.lstatSync(cursor);
		} catch {
			return null;
		}
		if (st.isSymbolicLink() || !st.isDirectory()) return null;
	}

	const real = safeRealpathStrict(abs);
	if (!real) return null;
	const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
	const samePath = caseInsensitive ? real.toLowerCase() === abs.toLowerCase() : real === abs;
	if (!samePath) return null;
	if (isForbiddenExtraWritablePath(real, opts)) return null;
	return real;
}

/**
 * Collects canonical paths of shared delegate home roots (`LEAF_DELEGATE_HOMES_DIR`,
 * `LEAF_EPHEMERAL_HOME_ROOT`, `LEAF_AGY_HOMES_DIR`, and `<LEAF_DATA_DIR>/{ephemeral,delegate,harness,agy}-homes`).
 * An actor's own strict child directory under one of these roots is allowed as an `extraWritablePaths`
 * isolated HOME while sibling actor homes are masked; the shared roots themselves are never writable.
 */
export function collectDelegateHomeRootDirs(
	hostEnv: NodeJS.ProcessEnv,
	childEnv: NodeJS.ProcessEnv,
	realWorktreeRoot: string,
	hostHomeDir: string,
): Set<string> {
	const roots = new Set<string>();
	const addRoot = (raw: string | undefined): void => {
		const val = raw?.trim();
		if (!val || val.includes("\0")) return;
		const expanded = expandTildeWithHome(val, hostHomeDir);
		const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
		roots.add(abs);
		const real = safeRealpathStrict(abs);
		if (real) roots.add(real);
	};
	for (const envObj of hostEnv === childEnv ? [hostEnv] : [hostEnv, childEnv]) {
		for (const [key, val] of Object.entries(envObj)) {
			const upper = key.toUpperCase();
			if (
				upper === "LEAF_DELEGATE_HOMES_DIR" ||
				upper === "LEAF_EPHEMERAL_HOME_ROOT" ||
				upper === "LEAF_AGY_HOMES_DIR"
			) {
				addRoot(val);
			}
		}
		const dataDir = envObj.LEAF_DATA_DIR?.trim();
		if (dataDir && !dataDir.includes("\0")) {
			const expanded = expandTildeWithHome(dataDir, hostHomeDir);
			const absDataDir = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
			for (const sub of DELEGATE_HOME_SUBDIRS) {
				addRoot(path.join(absDataDir, sub));
			}
		}
	}
	return roots;
}

/**
 * Checks whether `targetPath` overlaps any host runtime denyRead mask (secret files/dirs,
 * DBs, traces, `*_SEED_HOME`, or shared delegate homes roots). When `allowChildOfDelegateHomeRoots`
 * is `true` (used strictly for validated `extraWritablePaths`), a strict child directory under a
 * shared delegate homes root is permitted while the shared root itself and any ancestor are blocked.
 */
export function isBlockedByHostRuntimeMasks(
	targetPath: string,
	preBindHostMasks: readonly string[],
	delegateHomeRootDirs: ReadonlySet<string>,
	opts: { readonly allowChildOfDelegateHomeRoots: boolean },
): boolean {
	for (const rawMask of preBindHostMasks) {
		const absMask = path.resolve(rawMask);
		const realMask = safeRealpathStrict(absMask);
		const maskCandidates = realMask && realMask !== absMask ? [absMask, realMask] : [absMask];
		for (const mask of maskCandidates) {
			if (opts.allowChildOfDelegateHomeRoots && delegateHomeRootDirs.has(mask)) {
				if (targetPath === mask || isPosixSubpath(targetPath, mask)) return true;
			} else if (isPosixSubpath(mask, targetPath) || isPosixSubpath(targetPath, mask)) {
				return true;
			}
		}
	}
	return false;
}

export function createPreBindHostRuntimeMaskGuard(opts: {
	hostEnv: NodeJS.ProcessEnv;
	childEnv: NodeJS.ProcessEnv;
	hostHomeDir: string;
	realWorktreeRoot: string;
	protectAncestorsOf: readonly string[];
	isExplicitlyDeniedRead: (p: string) => boolean;
	skipDevShmHomes?: boolean;
}) {
	const stateDbEnv = opts.childEnv.LEAF_STATE_DB?.trim();
	const stateDbDenied = Boolean(stateDbEnv && opts.isExplicitlyDeniedRead(stateDbEnv));
	const tracesDirEnv = opts.childEnv.LEAF_TRACES_DIR?.trim();
	const tracesDirDenied = Boolean(tracesDirEnv && opts.isExplicitlyDeniedRead(tracesDirEnv));
	const grantedStateDbReal =
		stateDbEnv && !stateDbDenied ? (safeRealpathStrict(path.resolve(stateDbEnv)) ?? path.resolve(stateDbEnv)) : null;
	const grantedTracesDirReal =
		tracesDirEnv && !tracesDirDenied ? (safeRealpathStrict(path.resolve(tracesDirEnv)) ?? path.resolve(tracesDirEnv)) : null;
	const preBindHostMasks = collectHostRuntimeDenyReadMasks({
		hostEnv: opts.hostEnv, childEnv: opts.childEnv, hostHomeDir: opts.hostHomeDir,
		realWorktreeRoot: opts.realWorktreeRoot, protectAncestorsOf: opts.protectAncestorsOf,
		grantedStateDbReal, grantedTracesDirReal,
		...(opts.skipDevShmHomes !== undefined ? { skipDevShmHomes: opts.skipDevShmHomes } : {}),
	});
	const delegateHomeRootDirs = collectDelegateHomeRootDirs(opts.hostEnv, opts.childEnv, opts.realWorktreeRoot, opts.hostHomeDir);
	return {
		stateDbEnv, stateDbDenied, tracesDirEnv, tracesDirDenied, grantedStateDbReal, grantedTracesDirReal,
		isBlocked: (realTarget: string, checkOpts: { readonly allowChildOfDelegateHomeRoots: boolean } = { allowChildOfDelegateHomeRoots: false }) =>
			isBlockedByHostRuntimeMasks(realTarget, preBindHostMasks, delegateHomeRootDirs, checkOpts),
	};
}

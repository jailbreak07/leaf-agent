// Path collection, security filtering, and deny-read / deny-write / socket / rwBind resolution
// for macOS Seatbelt strict sandbox launches.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	extractOarRpcDirectoryPaths,
	extractOarTempFilePaths,
	hasPathTraversalSegment,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	normalizeDarwinAliasPath,
	validateExistingWritableMountDirSync,
} from "../../../../platform/src/index.ts";
import { hasWritableScope } from "../../worktree/scope.ts";
import { SandboxUnavailableError } from "../bwrap.ts";
import {
	createExplicitDenyReadMatcher,
	createPreBindHostRuntimeMaskGuard,
	isPosixSubpath,
	safeRealpath,
	validateExistingExtraWritableDirSync,
} from "../bwrap-masks.ts";
import {
	containsGlobChars,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	globPatternToRegex,
	parseSandboxDenyReadEnv,
} from "../env-sanitize.ts";
import type { PrepareStrictSandboxLaunchInput } from "./types.ts";

export interface DarwinSeatbeltCollectedPaths {
	readonly envDenyRead: string[];
	readonly effectivePreBindChildEnv: NodeJS.ProcessEnv;
	readonly allowDirectTracesDirMount: boolean;
	readonly stateDbDenied: boolean;
	readonly tracesDirDenied: boolean;
	readonly ctxProxyDenied: boolean;
	readonly bgProxyDenied: boolean;
	readonly grantedStateDbReal: string | null;
	readonly grantedTracesDirReal: string | null;
	readonly extraReads: string[];
	readonly extraReadLiterals: string[];
	readonly extraSocketPaths: string[];
	readonly extraWritables: string[];
	readonly policyRwBinds: string[];
	readonly roDenyWritePaths: string[];
	readonly oarRoDenyWrites: string[];
}

export function collectDarwinSeatbeltPaths(params: {
	input: PrepareStrictSandboxLaunchInput;
	hostEnv: NodeJS.ProcessEnv;
	homeDir: string;
	realWorktree: string;
	realSbTempDir: string;
}): DarwinSeatbeltCollectedPaths {
	const { input, hostEnv, homeDir, realWorktree, realSbTempDir } = params;
	const envDenyRead = parseSandboxDenyReadEnv(hostEnv);
	const expandDarwinPath = (raw: string): string =>
		raw === "~" ? homeDir : raw.startsWith("~/") ? path.join(homeDir, raw.slice(2)) : raw;
	const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
		[...envDenyRead, ...(input.policy.denyRead ?? [])],
		realWorktree,
		homeDir,
	);
	const { isExplicitlyDeniedRead: isBlockedByDefaultDenyRead } = createExplicitDenyReadMatcher(
		[...DEFAULT_DENY_READ, ...HOST_HOME_CLI_CREDENTIAL_PATHS],
		realWorktree,
		homeDir,
	);

	// Global shared traces are directly readable only by root. Worker sandboxes
	// must use the capability proxy, matching the Linux bwrap F-02 guard.
	const actorKindEnv = input.env.LEAF_ACTOR_KIND?.trim().toLowerCase();
	const actorIdEnv = input.env.LEAF_ACTOR_ID?.trim().toLowerCase();
	const allowDirectTracesDirMount = actorKindEnv
		? actorKindEnv === "root"
		: Boolean(input.env.LEAF_ROOT_TOKEN?.trim()) ||
			(actorIdEnv === "root" && !input.env.LEAF_CTX_PROXY_SOCK?.trim());
	const effectivePreBindChildEnv: NodeJS.ProcessEnv = allowDirectTracesDirMount
		? input.env
		: { ...input.env, LEAF_TRACES_DIR: undefined };

	const {
		stateDbEnv,
		stateDbDenied,
		tracesDirEnv,
		tracesDirDenied,
		grantedStateDbReal,
		grantedTracesDirReal,
		isBlocked: isBlockedByPreBindHostMasks,
	} = createPreBindHostRuntimeMaskGuard({
		hostEnv,
		childEnv: effectivePreBindChildEnv,
		hostHomeDir: homeDir,
		realWorktreeRoot: realWorktree,
		protectAncestorsOf: [realWorktree, realSbTempDir],
		isExplicitlyDeniedRead,
		skipDevShmHomes: false,
	});

	for (const dir of input.policy.readOnlyProjects ?? []) {
		if (validateExistingWritableMountDirSync(dir) !== dir) throw new SandboxUnavailableError("Invalid read-only project");
	}

	const extraReads = [...(input.policy.roBinds ?? []), ...(input.extraReadOnlyPaths ?? [])];
	const extraReadLiterals: string[] = [];
	const extraSocketPaths: string[] = [];

	const addDarwinReadable = (rawPath: string | undefined): void => {
		const trimmed = rawPath?.trim();
		if (!trimmed || trimmed.includes("\0")) return;
		const abs = path.resolve(expandDarwinPath(trimmed));
		if (isExplicitlyDeniedRead(abs)) return;
		try {
			const real = fs.realpathSync(abs);
			if (isExplicitlyDeniedRead(real)) return;
			fs.statSync(real);
			extraReads.push(real);
		} catch {
			// Missing optional path
		}
	};

	const addDarwinProxySocket = (rawPath: string | undefined): boolean => {
		const trimmed = rawPath?.trim();
		if (!trimmed || trimmed.includes("\0")) return false;
		const abs = path.resolve(expandDarwinPath(trimmed));
		const real = safeRealpath(abs);
		if (
			isExplicitlyDeniedRead(abs) ||
			(real && isExplicitlyDeniedRead(real)) ||
			isBlockedByDefaultDenyRead(abs) ||
			(real && isBlockedByDefaultDenyRead(real)) ||
			isBlockedByPreBindHostMasks(abs, { allowChildOfDelegateHomeRoots: false }) ||
			(real && isBlockedByPreBindHostMasks(real, { allowChildOfDelegateHomeRoots: false }))
		) {
			return true;
		}
		if (real) {
			try {
				const st = fs.statSync(real);
				if (st.isSocket()) {
					// macOS Seatbelt requires both file-read* and file-write* literals on a Unix socket for connect(2).
					extraSocketPaths.push(real);
					if (abs !== real) extraSocketPaths.push(abs);
				} else {
					// Never grant file-write* to non-socket targets.
					extraReadLiterals.push(real);
				}
			} catch {
				// Missing optional path
			}
		}
		return false;
	};

	if (stateDbEnv && !stateDbDenied) {
		addDarwinReadable(stateDbEnv);
		addDarwinReadable(`${stateDbEnv}-wal`);
		addDarwinReadable(`${stateDbEnv}-shm`);
	}
	if (allowDirectTracesDirMount && tracesDirEnv && !tracesDirDenied) {
		addDarwinReadable(tracesDirEnv);
	}
	const ctxProxyDenied = addDarwinProxySocket(input.env.LEAF_CTX_PROXY_SOCK);
	const bgProxyDenied = addDarwinProxySocket(input.env.LEAF_BG_PROXY_SOCK);
	if (input.providerSocket && addDarwinProxySocket(input.providerSocket)) {
		throw new SandboxUnavailableError("Controlled Pi socket denied by sandbox policy");
	}

	// Also allow any OAR-managed `<hostTmpDir>/oar-*` temp files already present in argv/env
	// as strictly read-only literals (non-writable).
	const hostTmpForOar = hostEnv.TMPDIR?.trim() || os.tmpdir();
	const preExistingOarTempFiles = extractOarTempFilePaths(input.args, input.env, hostTmpForOar, true);
	const oarRpcDirectories = extractOarRpcDirectoryPaths(input.env, hostTmpForOar, true);
	const oarRoDenyWrites: string[] = [];
	for (const oarFile of preExistingOarTempFiles) {
		if (
			isExplicitlyDeniedRead(oarFile) ||
			isBlockedByDefaultDenyRead(oarFile) ||
			isBlockedByPreBindHostMasks(oarFile, { allowChildOfDelegateHomeRoots: false })
		) {
			continue;
		}
		extraReadLiterals.push(oarFile);
		oarRoDenyWrites.push(oarFile);
	}

	const roDenyWritePaths: string[] = [];
	const explicitDenyWriteSet = new Set<string>();
	const explicitDenyWriteGlobs: RegExp[] = [];
	for (const rawRo of [...(input.policy.roBinds ?? []), ...(input.extraReadOnlyPaths ?? [])]) {
		const trimmed = rawRo?.trim();
		if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
		const expanded = expandDarwinPath(trimmed);
		const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktree, expanded);
		if (!roDenyWritePaths.includes(abs)) roDenyWritePaths.push(abs);
		explicitDenyWriteSet.add(abs);
		try {
			const real = fs.realpathSync(abs);
			if (!roDenyWritePaths.includes(real)) roDenyWritePaths.push(real);
			explicitDenyWriteSet.add(real);
		} catch {
			// Keep abs
		}
	}
	for (const rawDw of [
		".git",
		".git/hooks",
		...(input.policy.allowGitConfig ? [] : [".git/config", ".git/config.worktree"]),
		...DEFAULT_DENY_WRITE,
		...(input.policy.denyWrite ?? []),
	]) {
		const trimmed = rawDw?.trim();
		if (!trimmed || trimmed.includes("\0")) continue;
		const expanded = expandDarwinPath(trimmed);
		if (!containsGlobChars(expanded)) {
			const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktree, expanded);
			explicitDenyWriteSet.add(abs);
			try {
				explicitDenyWriteSet.add(fs.realpathSync(abs));
			} catch {
				// Ignore missing path
			}
		} else {
			explicitDenyWriteGlobs.push(globPatternToRegex(expanded.replace(/\\/g, "/"), { caseInsensitive: true }));
		}
	}
	const isBlockedByDenyWriteOrRoBind = (realTarget: string): boolean => {
		for (const denied of explicitDenyWriteSet) {
			if (isPosixSubpath(denied, realTarget)) return true;
		}
		if (explicitDenyWriteGlobs.length > 0) {
			const normReal = realTarget.replace(/\\/g, "/");
			const base = path.basename(realTarget);
			for (const re of explicitDenyWriteGlobs) {
				if (re.test(normReal) || re.test(base)) return true;
			}
		}
		return false;
	};

	const normWorktreeLower = normalizeDarwinAliasPath(realWorktree).toLowerCase();
	const extraWritables: string[] = [];
	for (const rpcDir of oarRpcDirectories) {
		if (
			!isExplicitlyDeniedRead(rpcDir) &&
			!isBlockedByDefaultDenyRead(rpcDir) &&
			!isBlockedByPreBindHostMasks(rpcDir, { allowChildOfDelegateHomeRoots: false }) &&
			!isBlockedByDenyWriteOrRoBind(rpcDir)
		) {
			extraWritables.push(rpcDir);
		}
	}
	for (const rawExtraRw of input.extraWritablePaths ?? []) {
		const trimmed = rawExtraRw?.trim();
		if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
		const expanded = expandDarwinPath(trimmed);
		const real = validateExistingExtraWritableDirSync(expanded, { hostHomeDir: homeDir, seededHomeDir: input.seededHomeDir });
		const normRealLower = real ? normalizeDarwinAliasPath(real).toLowerCase() : "";
		if (
			!real ||
			isPosixSubpath(normRealLower, normWorktreeLower) ||
			isPosixSubpath(normWorktreeLower, normRealLower) ||
			isExplicitlyDeniedRead(expanded) ||
			isExplicitlyDeniedRead(real) ||
			isBlockedByDefaultDenyRead(real) ||
			isBlockedByPreBindHostMasks(real, { allowChildOfDelegateHomeRoots: true }) ||
			isBlockedByDenyWriteOrRoBind(real)
		) {
			continue;
		}
		if (!extraWritables.includes(real)) extraWritables.push(real);
	}
	const policyRwBinds: string[] = [];
	if (hasWritableScope(input.policy.writeScope) && input.policy.rwBinds?.length) {
		for (const rawRw of input.policy.rwBinds) {
			const trimmed = rawRw?.trim();
			if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
			const expanded = expandDarwinPath(trimmed);
			const real = validateExistingWritableMountDirSync(expanded, { hostHomeDir: homeDir });
			const normRealLower = real ? normalizeDarwinAliasPath(real).toLowerCase() : "";
			if (
				!real ||
				isPosixSubpath(normRealLower, normWorktreeLower) ||
				isExplicitlyDeniedRead(expanded) ||
				isExplicitlyDeniedRead(real) ||
				isBlockedByDefaultDenyRead(real) ||
				isBlockedByPreBindHostMasks(real, { allowChildOfDelegateHomeRoots: false }) ||
				isBlockedByDenyWriteOrRoBind(real)
			) {
				continue;
			}
			if (!policyRwBinds.includes(real)) policyRwBinds.push(real);
		}
	}

	return {
		envDenyRead,
		effectivePreBindChildEnv,
		allowDirectTracesDirMount,
		stateDbDenied,
		tracesDirDenied,
		ctxProxyDenied,
		bgProxyDenied,
		grantedStateDbReal,
		grantedTracesDirReal,
		extraReads,
		extraReadLiterals,
		extraSocketPaths,
		extraWritables,
		policyRwBinds,
		roDenyWritePaths,
		oarRoDenyWrites,
	};
}

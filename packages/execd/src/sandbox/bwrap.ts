// Linux bubblewrap (`bwrap`) strict OS sandbox backend for @leaf/execd.
// Enforces kernel mount/PID/IPC/UTS/network namespace containment (`--unshare-net` by default)
// with a private root, read-only runtimes, fresh `/tmp`, scoped writable binds (`worktreeRoot` / `writeScope`),
// validated git-worktree metadata binds, and last-mount-wins `denyWrite` (`--ro-bind`) + `denyRead`
// masking (`--perms 0000 --tmpfs` for directories, `--ro-bind /dev/null` for files/sockets).
// Strict fail-closed: missing/broken `bwrap` or unsupported platform ALWAYS throws
// `SandboxUnavailableError` (never silently downgrades).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	hasPathTraversalSegment,
	validateExistingWritableMountDirSync,
} from "../../../platform/src/index.ts";
import { assertWithinWorktreeRoot } from "../worktree/driver.ts";
import { hasWritableScope, isNonBlankScopeEntry, parseWriteScopeEntry } from "../worktree/scope.ts";
import { linuxSystemMounts, planToolchainMounts } from "./bwrap-runtime.ts";
import { planGitWorktreeBinds } from "./bwrap-git-worktree.ts";
import {
	collapseTruncatedDirs,
	collectHostRuntimeDenyReadMasks,
	collectResolvedMasks,
	createExplicitDenyReadMatcher,
	createPreBindHostRuntimeMaskGuard,
	expandTildeWithHome,
	getEmptyReadOnlyMaskFile,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	isExemptEnvTemplateFileName,
	isPosixSubpath,
	safeLstat,
	safeRealpath,
	safeStat,
	scanWorktreeEntries,
	SYSTEM_PROTECTED_ROOTS,
	validateExistingExtraWritableDirSync,
	type WorktreeScanItem,
} from "./bwrap-masks.ts";
import {
	probeBwrapAvailable,
	resetBwrapProbeCacheForTest,
	resolveBwrapBin,
	SandboxUnavailableError,
} from "./bwrap-probe.ts";
import {
	containsGlobChars,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	globPatternToRegex,
	LINUX_SENSITIVE_REL_PATHS,
	parseSandboxDenyReadEnv,
	resolveStrictAllowNetwork,
} from "./env-sanitize.ts";
import type { SandboxPolicy } from "./driver.ts";

export { probeBwrapAvailable, resetBwrapProbeCacheForTest, resolveBwrapBin, SandboxUnavailableError };

export interface BuildBwrapArgsInput {
	readonly bwrapBin: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly policy: SandboxPolicy;
	readonly env: NodeJS.ProcessEnv;
	readonly hostEnv?: NodeJS.ProcessEnv;
	/**
	 * Optional per-invocation network egress override (defaults to `false`, enabling `--unshare-net`).
	 * Cannot escalate past an explicit `policy.allowNetwork === false`.
	 */
	readonly allowNetwork?: boolean;
	/** Optional extra writable directories (e.g. isolated seeded HOME for delegate CLIs). */
	readonly extraWritablePaths?: readonly string[];
	/** Optional extra read-only paths (e.g. executable script outside worktreeRoot). */
	readonly extraReadOnlyPaths?: readonly string[];
	readonly providerSocket?: string;
	/** Optional override for host homeDir (defaults to `os.homedir()`). */
	readonly hostHomeDir?: string;
	/** Optional override for worktree scan entry cap (defaults to 25,000; fail-closed on truncation). */
	readonly maxScanEntries?: number;
	/** Optional override for worktree scan depth cap (defaults to 16; fail-closed on truncation). */
	readonly maxScanDepth?: number;
	/** Optional structured diagnostic sink invoked when non-fatal scan truncation masks subdirectories. */
	readonly onScanTruncated?: (message: string) => void;
}

export interface BwrapExecSpec {
	readonly bin: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
}

const SENSITIVE_REL_WRITE_PATHS = LINUX_SENSITIVE_REL_PATHS.filter((p) => p !== ".git");

/**
 * Deterministically builds Linux `bwrap` argv and sanitized child env enforcing:
 * - `--unshare-pid --unshare-ipc --unshare-uts` + `--unshare-net` (unless `allowNetwork` is enabled) + `--die-with-parent`
 * - Private root with read-only system and developer runtimes, minimal `/dev`, `/proc`, clean writable `--tmpfs /tmp`
 * - Scoped writable binds for `worktreeRoot` / `writeScope` and verified git worktree metadata
 * - Explicit `--ro-bind` for `roBinds`, `denyWrite`, and `.git/hooks` + `.git/config`
 * - Last-mount-wins `denyRead` masking (`--perms 0000 --tmpfs` for dirs, `--ro-bind /dev/null` for files/sockets)
 */
export function buildBwrapArgs(input: BuildBwrapArgsInput): BwrapExecSpec {
	const realWorktreeRoot = safeRealpath(path.resolve(input.policy.worktreeRoot));
	if (!realWorktreeRoot || !safeStat(realWorktreeRoot)?.isDirectory()) {
		throw new SandboxUnavailableError(
			`Strict Linux sandbox unavailable: worktreeRoot does not exist or is not a directory (${input.policy.worktreeRoot})`,
		);
	}
	if (SYSTEM_PROTECTED_ROOTS.has(realWorktreeRoot)) {
		throw new SandboxUnavailableError(
			`Strict Linux sandbox refuses system root as worktreeRoot: ${realWorktreeRoot}`,
		);
	}
	const realCwd = safeRealpath(path.resolve(input.cwd));
	if (!realCwd || !safeStat(realCwd)?.isDirectory()) {
		throw new SandboxUnavailableError(
			`Strict Linux sandbox unavailable: cwd does not exist or is not a directory (${input.cwd})`,
		);
	}
	const hostHomeDir = safeRealpath(path.resolve(input.hostHomeDir ?? os.homedir()))
		?? path.resolve(input.hostHomeDir ?? os.homedir());

	const allowNetwork = resolveStrictAllowNetwork({
		allowNetwork: input.allowNetwork,
		policyAllowNetwork: input.policy.allowNetwork,
		hostEnv: input.hostEnv,
	});

	const args: string[] = [
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		...(allowNetwork ? [] : ["--unshare-net"]),
		...linuxSystemMounts(),
		"--dev", "/dev",
		"--proc", "/proc",
		"--tmpfs", "/tmp",
		"--perms", "0700", "--dir", "/tmp/.cache",
		"--perms", "0700", "--dir", "/tmp/.npm",
		"--perms", "0700", "--dir", "/tmp/.pip",
		"--perms", "0700", "--dir", "/tmp/.uv",
		"--perms", "0700", "--dir", "/tmp/.gocache",
		"--die-with-parent",
	];

	// Only the daemon's environment can grant runtime mounts. A command can override
	// PATH or XDG variables in its own environment without changing host visibility.
	const tools = planToolchainMounts(hostHomeDir, input.hostEnv ?? {}, realWorktreeRoot);
	for (const dir of tools.roots) args.push("--ro-bind", dir, dir);
	args.push(...tools.nixLink);

	const writableRoots: string[] = [];
	const pushRwBind = (target: string): void => {
		args.push("--bind", target, target);
		writableRoots.push(target);
	};
	const pushRoBind = (target: string): void => {
		args.push("--ro-bind", target, target);
	};

	// 1. Worktree root and writeScope containment
	const writeScope = input.policy.writeScope.filter(isNonBlankScopeEntry);
	const isWritable = hasWritableScope(writeScope);
	if (!isWritable) {
		pushRoBind(realWorktreeRoot);
	} else {
		const resolvedScopeTargets: string[] = [];
		const negatedSubtreeTargets: string[] = [];
		let isFullWorktree = false;
		for (const rawScope of writeScope) {
			const parsedList = parseWriteScopeEntry(realWorktreeRoot, rawScope);
			for (const parsed of parsedList) {
				if (parsed.negated) {
					if (parsed.isSubtreeMatch && parsed.basePrefix !== ".") {
						const candidate = path.isAbsolute(parsed.basePrefix)
							? parsed.basePrefix
							: path.resolve(realWorktreeRoot, parsed.basePrefix);
						const safeTarget = assertWithinWorktreeRoot(realWorktreeRoot, candidate);
						if (safeTarget !== realWorktreeRoot) {
							negatedSubtreeTargets.push(safeTarget);
						}
					}
					continue;
				}
				if (parsed.basePrefix === ".") {
					isFullWorktree = true;
					continue;
				}
				const candidate = path.isAbsolute(parsed.basePrefix)
					? parsed.basePrefix
					: path.resolve(realWorktreeRoot, parsed.basePrefix);
				const safeTarget = assertWithinWorktreeRoot(realWorktreeRoot, candidate);
				if (safeTarget === realWorktreeRoot) {
					isFullWorktree = true;
					continue;
				}
				resolvedScopeTargets.push(safeTarget);
			}
		}

		if (isFullWorktree) {
			pushRwBind(realWorktreeRoot);
		} else {
			pushRoBind(realWorktreeRoot);
			const boundScopes = new Set<string>();
			for (const safeTarget of resolvedScopeTargets) {
				const realTarget = safeRealpath(safeTarget);
				if (realTarget && isPosixSubpath(realWorktreeRoot, realTarget) && !boundScopes.has(realTarget)) {
					boundScopes.add(realTarget);
					pushRwBind(realTarget);
				} else if (!realTarget) {
					// Walk up to nearest existing ancestor strictly inside realWorktreeRoot (never widen to root).
					let cur = path.dirname(safeTarget);
					while (cur !== realWorktreeRoot && isPosixSubpath(realWorktreeRoot, cur)) {
						const realAncestor = safeRealpath(cur);
						if (realAncestor && realAncestor !== realWorktreeRoot && isPosixSubpath(realWorktreeRoot, realAncestor)) {
							if (!boundScopes.has(realAncestor)) {
								boundScopes.add(realAncestor);
								pushRwBind(realAncestor);
							}
							break;
						}
						const parent = path.dirname(cur);
						if (parent === cur) break;
						cur = parent;
					}
				}
			}
		}
		const maskedNegated = new Set<string>();
		for (const negTarget of negatedSubtreeTargets) {
			const realNeg = safeRealpath(negTarget);
			if (realNeg && realNeg !== realWorktreeRoot && isPosixSubpath(realWorktreeRoot, realNeg) && !maskedNegated.has(realNeg)) {
				maskedNegated.add(realNeg);
				pushRoBind(realNeg);
			}
		}
	}

	// 2. Linked git worktree metadata (strictly verified back-pointer) + git hooks/config hardening
	if (isWritable && safeLstat(path.join(realWorktreeRoot, ".git"))?.isSymbolicLink()) {
		throw new SandboxUnavailableError(
			`Strict Linux sandbox refuses symlinked .git entry in writable worktree: ${realWorktreeRoot}`,
		);
	}
	const gitPlan = planGitWorktreeBinds({
		realWorktreeRoot,
		hostHomeDir,
		isWritable,
		allowGitConfig: input.policy.allowGitConfig === true,
		systemProtectedRoots: SYSTEM_PROTECTED_ROOTS,
	});
	for (const ro of gitPlan.roBinds) pushRoBind(ro);
	for (const rw of gitPlan.rwBinds) pushRwBind(rw);
	const gitProtectedRo = gitPlan.protectedRo;
	const gitProtectedMaskDirs = gitPlan.protectedMaskDirs;
	const gitProtectedMaskFiles = gitPlan.protectedMaskFiles;

	// Never auto-bind worktree symlink targets (including node_modules).
	// Only policy grants and validated runtime paths may add host mounts.
	// Build explicit denyRead matcher + default/host-cred denyRead matcher before binding extra
	// rwBinds / extraWritablePaths / runtime paths so denied paths (state.db*, traces/, proxy sockets,
	// secrets) are never RW/RO-bound or kept in child env.
	const envDenyReadEntries = parseSandboxDenyReadEnv(input.hostEnv ?? input.env);
	const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
		[...envDenyReadEntries, ...(input.policy.denyRead ?? [])],
		realWorktreeRoot,
		hostHomeDir,
	);
	const { isExplicitlyDeniedRead: isBlockedByDefaultDenyRead } = createExplicitDenyReadMatcher(
		[...DEFAULT_DENY_READ, ...HOST_HOME_CLI_CREDENTIAL_PATHS],
		realWorktreeRoot,
		hostHomeDir,
	);

	// Pre-compute denyWrite entries and roBinds/extraReadOnlyPaths ancestors so `policy.rwBinds`
	// can NEVER override an ancestor/exact `denyWrite`, `roBinds`, or `denyRead` rule.
	const denyWriteEntries: string[] = [
		...DEFAULT_DENY_WRITE,
		...SENSITIVE_REL_WRITE_PATHS,
		...(input.policy.allowGitConfig ? [] : [".git/config"]),
		...(input.policy.denyWrite ?? []),
	];
	const explicitDenyWriteSet = new Set<string>();
	const explicitDenyWriteGlobs: RegExp[] = [];
	for (const raw of denyWriteEntries) {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.includes("\0")) continue;
		const exp = expandTildeWithHome(trimmed, hostHomeDir);
		if (!containsGlobChars(exp)) {
			const abs = path.isAbsolute(exp) ? path.resolve(exp) : path.resolve(realWorktreeRoot, exp);
			explicitDenyWriteSet.add(abs);
			const real = safeRealpath(abs);
			if (real) explicitDenyWriteSet.add(real);
		} else {
			explicitDenyWriteGlobs.push(globPatternToRegex(exp.replace(/\\/g, "/"), { caseInsensitive: true }));
		}
	}
	const roAncestorDenySet = new Set<string>();
	for (const rawRo of [...(input.policy.roBinds ?? []), ...(input.extraReadOnlyPaths ?? [])]) {
		const trimmed = rawRo?.trim();
		if (!trimmed || trimmed.includes("\0")) continue;
		const exp = expandTildeWithHome(trimmed, hostHomeDir);
		const abs = path.isAbsolute(exp) ? path.resolve(exp) : path.resolve(realWorktreeRoot, exp);
		roAncestorDenySet.add(abs);
		const real = safeRealpath(abs);
		if (real) roAncestorDenySet.add(real);
	}
	const isBlockedByDenyWriteOrRoBind = (realTarget: string): boolean => {
		for (const denied of explicitDenyWriteSet) {
			if (isPosixSubpath(denied, realTarget)) return true;
		}
		for (const ro of roAncestorDenySet) {
			if (isPosixSubpath(ro, realTarget)) return true;
		}
		if (explicitDenyWriteGlobs.length > 0) {
			const normReal = realTarget.replace(/\\/g, "/");
			const base = path.basename(realTarget);
			if (!isExemptEnvTemplateFileName(base)) {
				for (const re of explicitDenyWriteGlobs) {
					if (re.test(normReal) || re.test(base)) return true;
				}
			}
		}
		return false;
	};

	// Collect host runtime secret/DB/traces mask paths up front so `policy.rwBinds` cannot mount them RW.
	// Global shared `LEAF_TRACES_DIR` is never mounted directly into non-root Worker sandboxes (F-02);
	// non-root Workers access authorized traces exclusively via `RunnerCtxProxy` / `WorkerCapabilityProxy`.
	const hostEnv = input.hostEnv ?? input.env;
	const actorKindEnv = input.env.LEAF_ACTOR_KIND?.trim().toLowerCase();
	const actorIdEnv = input.env.LEAF_ACTOR_ID?.trim().toLowerCase();
	const allowDirectTracesDirMount = actorKindEnv
		? actorKindEnv === "root"
		: Boolean(input.env.LEAF_ROOT_TOKEN?.trim()) ||
			(actorIdEnv === "root" && !input.env.LEAF_CTX_PROXY_SOCK?.trim());
	const rawChildTracesDirEnv = input.env.LEAF_TRACES_DIR?.trim();
	const effectivePreBindChildEnv: NodeJS.ProcessEnv = allowDirectTracesDirMount
		? input.env
		: { ...input.env, LEAF_TRACES_DIR: undefined };
	const extraDenyReadMasks: string[] = [...tools.denyRead];
	const preBindProtectAncestors = [realWorktreeRoot, realCwd];
	const {
		stateDbEnv,
		stateDbDenied,
		tracesDirEnv,
		tracesDirDenied,
		grantedStateDbReal,
		grantedTracesDirReal,
		isBlocked: isBlockedByExtraDenyReadMask,
	} = createPreBindHostRuntimeMaskGuard({
		hostEnv,
		childEnv: effectivePreBindChildEnv,
		hostHomeDir,
		realWorktreeRoot,
		protectAncestorsOf: preBindProtectAncestors,
		isExplicitlyDeniedRead,
	});

	// 3. Explicit extra writable paths (strictly validated isolated seeded HOME + validated policy.rwBinds)
	const boundExtraWritablePaths: string[] = [];
	const extraRwSeen = new Set<string>(writableRoots);
	for (const rawExtraRw of input.extraWritablePaths ?? []) {
		const trimmed = rawExtraRw?.trim();
		if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
		const expanded = expandTildeWithHome(trimmed, hostHomeDir);
		const realRw = validateExistingExtraWritableDirSync(expanded, { hostHomeDir });
		if (
			!realRw ||
			isPosixSubpath(realRw, realWorktreeRoot) ||
			isPosixSubpath(realWorktreeRoot, realRw) ||
			isExplicitlyDeniedRead(expanded) ||
			isExplicitlyDeniedRead(realRw) ||
			isBlockedByDefaultDenyRead(realRw) ||
			isBlockedByExtraDenyReadMask(realRw, { allowChildOfDelegateHomeRoots: true }) ||
			isBlockedByDenyWriteOrRoBind(realRw)
		) {
			continue;
		}
		if (!extraRwSeen.has(realRw)) {
			extraRwSeen.add(realRw);
			pushRwBind(realRw);
		}
		if (!boundExtraWritablePaths.includes(realRw)) {
			boundExtraWritablePaths.push(realRw);
		}
	}
	const boundPolicyRwBinds: string[] = [];
	if (isWritable && input.policy.rwBinds?.length) {
		const rwBindSeen = new Set<string>(writableRoots);
		for (const rawRw of input.policy.rwBinds) {
			const trimmed = rawRw?.trim();
			if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
			const expanded = expandTildeWithHome(trimmed, hostHomeDir);
			const realRw = validateExistingWritableMountDirSync(expanded, { hostHomeDir });
			if (
				!realRw ||
				isExplicitlyDeniedRead(expanded) ||
				isExplicitlyDeniedRead(realRw) ||
				isBlockedByDefaultDenyRead(realRw) ||
				isBlockedByExtraDenyReadMask(realRw, { allowChildOfDelegateHomeRoots: false }) ||
				isBlockedByDenyWriteOrRoBind(realRw)
			) {
				continue;
			}
			if (!rwBindSeen.has(realRw)) {
				rwBindSeen.add(realRw);
				pushRwBind(realRw);
			}
			if (!boundPolicyRwBinds.includes(realRw)) {
				boundPolicyRwBinds.push(realRw);
			}
		}
	}

	// 4. Explicit roBinds + extraReadOnlyPaths + read-only Leaf runtime data (LEAF_STATE_DB, LEAF_TRACES_DIR)
	const roBindSet = new Set<string>();
	const addRoOnce = (rawPath: string): string | null => {
		const expanded = expandTildeWithHome(rawPath.trim(), hostHomeDir);
		if (!expanded || expanded.includes("\0")) return null;
		const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktreeRoot, expanded);
		const real = safeRealpath(abs);
		if (!real || SYSTEM_PROTECTED_ROOTS.has(real)) return null;
		if (isExplicitlyDeniedRead(abs) || isExplicitlyDeniedRead(real)) return null;
		if (!safeStat(real)) return null;
		if (!roBindSet.has(real)) {
			roBindSet.add(real);
			pushRoBind(real);
		}
		return real;
	};
	const boundProjects: string[] = [];
	for (const ro of input.policy.roBinds ?? []) {
		if (input.policy.readOnlyProjects?.includes(ro)) {
			if (validateExistingWritableMountDirSync(ro) !== ro || addRoOnce(ro) !== ro) {
				throw new SandboxUnavailableError("Invalid or denied read-only project");
			}
			boundProjects.push(ro);
		} else addRoOnce(ro);
	}
	for (const ro of input.extraReadOnlyPaths ?? []) addRoOnce(ro);

	// Allow read-only access to LEAF_STATE_DB (+ WAL/SHM) and LEAF_TRACES_DIR ONLY when explicitly granted
	// in input.env (required by `ctx` CLI read commands that still open read-only SQLite) and NOT in denyRead.
	// Any ungranted or denied host state.db* / traces/ / im-state.db* paths are masked in step 6 below.
	let resolvedStateDb: string | null = null;
	if (stateDbEnv && !stateDbDenied) {
		resolvedStateDb = addRoOnce(stateDbEnv);
		for (const suffix of ["-wal", "-shm"] as const) {
			const sidecar = `${stateDbEnv}${suffix}`;
			if (!isExplicitlyDeniedRead(sidecar)) {
				addRoOnce(sidecar);
			} else {
				extraDenyReadMasks.push(sidecar);
			}
		}
	} else if (stateDbEnv && stateDbDenied) {
		extraDenyReadMasks.push(stateDbEnv, `${stateDbEnv}-wal`, `${stateDbEnv}-shm`);
	}

	const resolvedTracesDir =
		allowDirectTracesDirMount && tracesDirEnv && !tracesDirDenied ? addRoOnce(tracesDirEnv) : null;
	if (tracesDirEnv && tracesDirDenied) {
		extraDenyReadMasks.push(tracesDirEnv);
	} else if (!allowDirectTracesDirMount && rawChildTracesDirEnv) {
		extraDenyReadMasks.push(rawChildTracesDirEnv);
	}

	// Bind WorkerCapabilityProxy socket (`LEAF_CTX_PROXY_SOCK`) / background proxy socket
	// (`LEAF_BG_PROXY_SOCK`) so sandboxed ctx/bg calls reach the proxy.
	// Security: enforces full `denyRead` checks (exact, directory prefix, glob, default &
	// host runtime masks) and NEVER adds bound proxy sockets to `protectAncestorsOf` so ancestor
	// directory masking is never suppressed.
	const isProxySockDenied = (absSock: string, realProxy: string | null): boolean => {
		if (isExplicitlyDeniedRead(absSock)) return true;
		if (realProxy && isExplicitlyDeniedRead(realProxy)) return true;
		if (isBlockedByDefaultDenyRead(absSock)) return true;
		if (realProxy && isBlockedByDefaultDenyRead(realProxy)) return true;
		if (isBlockedByExtraDenyReadMask(absSock, { allowChildOfDelegateHomeRoots: false })) return true;
		if (realProxy && isBlockedByExtraDenyReadMask(realProxy, { allowChildOfDelegateHomeRoots: false })) return true;
		return false;
	};
	const bindAllowedProxySock = (rawSock: string | undefined): { bound: string | null; denied: boolean } => {
		const trimmed = rawSock?.trim();
		if (!trimmed || trimmed.includes("\0")) return { bound: null, denied: false };
		const absSock = path.resolve(trimmed);
		const realProxy = safeRealpath(absSock);
		if (isProxySockDenied(absSock, realProxy)) {
			extraDenyReadMasks.push(absSock);
			if (realProxy && realProxy !== absSock) extraDenyReadMasks.push(realProxy);
			return { bound: null, denied: true };
		}
		if (realProxy && safeStat(realProxy)?.isSocket()) {
			args.push("--bind", realProxy, realProxy);
			return { bound: realProxy, denied: false };
		}
		return { bound: null, denied: false };
	};
	if (input.providerSocket && !bindAllowedProxySock(input.providerSocket).bound) {
		throw new SandboxUnavailableError("Controlled Pi socket missing or denied by sandbox policy");
	}
	const ctxProxySock = input.env.LEAF_CTX_PROXY_SOCK?.trim();
	const ctxProxyRes = bindAllowedProxySock(ctxProxySock);
	const boundCtxProxySock = ctxProxyRes.bound;
	const bgProxySock = input.env.LEAF_BG_PROXY_SOCK?.trim();
	const bgProxyRes = !bgProxySock
		? { bound: null, denied: false }
		: bgProxySock === ctxProxySock
			? ctxProxyRes
			: bindAllowedProxySock(bgProxySock);
	const boundBgProxySock = bgProxyRes.bound;

	const protectAncestorsOf = [
		realWorktreeRoot,
		realCwd,
		...boundExtraWritablePaths,
		...boundPolicyRwBinds,
	];

	// Mask host runtime secrets, ungranted DBs/traces, and non-`/dev/shm` `*_SEED_HOME` / homes dirs
	// (`/dev/shm` is already isolated by `--dev /dev` and never penetrated by untrusted symlinks).
	extraDenyReadMasks.push(
		...collectHostRuntimeDenyReadMasks({
			hostEnv,
			childEnv: input.env,
			hostHomeDir,
			realWorktreeRoot,
			protectAncestorsOf,
			grantedStateDbReal,
			grantedTracesDirReal,
		}),
	);

	const envMaxScanRaw = hostEnv.LEAF_BWRAP_MAX_SCAN_ENTRIES?.trim();
	const envMaxScan = envMaxScanRaw && /^\d+$/.test(envMaxScanRaw) ? Number.parseInt(envMaxScanRaw, 10) : undefined;
	const scanOptions = {
		...(input.maxScanEntries !== undefined
			? { maxEntries: input.maxScanEntries }
			: envMaxScan !== undefined
				? { maxEntries: envMaxScan }
				: {}),
		...(input.maxScanDepth !== undefined ? { maxDepth: input.maxScanDepth } : {}),
	};
	const scanResult = scanWorktreeEntries(realWorktreeRoot, scanOptions);
	const worktreeItems: WorktreeScanItem[] = [...scanResult.items];

	// Fail-closed on truncated worktree scans so secrets beyond entry/depth limits can never leak unmasked:
	// - If worktreeRoot itself or any ancestor of cwd/protected roots was truncated, refuse launch.
	// - Otherwise collapse excessive deep truncated subdirs and mask every unscanned subtree with
	//   `--perms 0000 --tmpfs`, emitting a structured diagnostic warning instead of masking silently.
	const emitScanTruncatedWarn =
		input.onScanTruncated ?? ((msg: string) => { process.stderr.write(`${msg}\n`); });
	const enforceScanTruncation = (scan: ReturnType<typeof scanWorktreeEntries>, rootLabel: string): void => {
		if (!scan.truncated) return;
		if (scan.truncatedRoot) {
			throw new SandboxUnavailableError(
				`Strict Linux sandbox fail-closed: scan exceeded limit (${scan.totalEntries} entries) at root ${rootLabel}; cannot guarantee denyRead/denyWrite masking`,
			);
		}
		const truncRealDirs: string[] = [];
		for (const truncDir of scan.truncatedDirs) {
			const realTrunc = safeRealpath(truncDir) ?? path.resolve(truncDir);
			if (protectAncestorsOf.some((keep) => isPosixSubpath(realTrunc, keep))) {
				throw new SandboxUnavailableError(
					`Strict Linux sandbox fail-closed: scan truncated on required directory ${realTrunc}; cannot guarantee denyRead/denyWrite masking`,
				);
			}
			truncRealDirs.push(realTrunc);
		}
		const collapsed = collapseTruncatedDirs(truncRealDirs, rootLabel, protectAncestorsOf);
		for (const dir of collapsed) {
			extraDenyReadMasks.push(dir);
		}
		if (collapsed.length > 0) {
			emitScanTruncatedWarn(
				JSON.stringify({
					event: "execd.bwrap_scan_truncated",
					ts: Date.now(),
					root: rootLabel,
					totalEntries: scan.totalEntries,
					rawTruncatedDirs: truncRealDirs.length,
					maskedDirs: collapsed.length,
					sampleMaskedDirs: collapsed.slice(0, 8),
				}),
			);
		}
	};
	enforceScanTruncation(scanResult, realWorktreeRoot);

	// Apply the same sensitive file masks to approved projects and extra writable roots.
	const maskRoots = [...boundPolicyRwBinds, ...boundProjects];
	for (const root of maskRoots) {
		if (isPosixSubpath(realWorktreeRoot, root)) continue;
		const scan = scanWorktreeEntries(root, scanOptions);
		enforceScanTruncation(scan, root);
		for (const item of scan.items) {
			worktreeItems.push(item);
		}
	}

	// 5. denyWrite mounts (applied AFTER writable binds, BEFORE denyRead)
	const denyWriteTargets = collectResolvedMasks(
		denyWriteEntries,
		realWorktreeRoot,
		hostHomeDir,
		worktreeItems,
		protectAncestorsOf,
		boundPolicyRwBinds,
	);
	const appliedRoWrite = new Set<string>();
	for (const target of denyWriteTargets) {
		// Only need to re-mount RO when the target lies inside one of the writable mounts.
		if (writableRoots.some((root) => isPosixSubpath(root, target.realPath)) && !appliedRoWrite.has(target.realPath)) {
			appliedRoWrite.add(target.realPath);
			pushRoBind(target.realPath);
		}
	}
	for (const roPath of gitProtectedRo) {
		const st = safeStat(roPath);
		if (!st) continue;
		const realRo = safeRealpath(roPath);
		if (!realRo || SYSTEM_PROTECTED_ROOTS.has(realRo)) continue;
		if (st.isDirectory() && protectAncestorsOf.some((k) => isPosixSubpath(realRo, k) && realRo !== k)) continue;
		if (writableRoots.some((root) => isPosixSubpath(root, realRo)) && !appliedRoWrite.has(realRo)) {
			appliedRoWrite.add(realRo);
			pushRoBind(realRo);
		}
	}
	const canMountGitMaskTarget = (target: string): boolean => {
		if (safeLstat(target)) return true;
		const parentDir = path.dirname(target);
		if (!safeStat(parentDir)?.isDirectory()) return false;
		try {
			fs.accessSync(parentDir, fs.constants.W_OK | fs.constants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	for (const maskDir of gitProtectedMaskDirs) {
		if (writableRoots.some((root) => isPosixSubpath(root, maskDir)) && canMountGitMaskTarget(maskDir)) {
			args.push("--perms", "0000", "--tmpfs", maskDir);
		}
	}
	const writableGitMaskFiles = gitProtectedMaskFiles.filter(
		(maskFile) =>
			writableRoots.some((root) => isPosixSubpath(root, maskFile)) &&
			canMountGitMaskTarget(maskFile),
	);
	if (writableGitMaskFiles.length > 0) {
		const emptyRoFile = getEmptyReadOnlyMaskFile();
		for (const maskFile of writableGitMaskFiles) {
			args.push("--ro-bind", emptyRoFile, maskFile);
		}
	}

	// ~/.local can also contain CLI credentials. Replace it with a private tree
	// containing only runtime subdirectories, even under a broader read grant.
	// Do this BEFORE resolving denies so an explicit child mask always wins.
	const local = path.join(hostHomeDir, ".local");
	// A worktree under ~/.local/share already has private synthetic parents.
	// Mounting a new tmpfs over those parents would hide the worktree.
	const overlayLocal = tools.local.length > 0 &&
		!protectAncestorsOf.some((root) => isPosixSubpath(local, root));
	if (overlayLocal) args.push("--tmpfs", local);
	for (const dir of tools.local) pushRoBind(dir);

	// 6. denyRead masks (applied LAST: last-mount-wins guarantees unreadable & unwritable)
	const hostGitconfigAbs = path.join(hostHomeDir, ".gitconfig");
	const hostGitconfigReal = safeRealpath(hostGitconfigAbs);
	const denyReadEntries: string[] = [
		...DEFAULT_DENY_READ,
		...HOST_HOME_CLI_CREDENTIAL_PATHS.filter((entry) => !overlayLocal || entry !== "~/.local"),
		...extraDenyReadMasks,
		...envDenyReadEntries,
		...(input.policy.denyRead ?? []),
	];
	const denyReadTargets = collectResolvedMasks(
		denyReadEntries,
		realWorktreeRoot,
		hostHomeDir,
		worktreeItems,
		protectAncestorsOf,
		maskRoots,
	);
	for (const target of denyReadTargets) {
		if (target.isDirectory) {
			args.push("--perms", "0000", "--tmpfs", target.realPath);
		} else if (hostGitconfigReal && target.realPath === hostGitconfigReal && !isExplicitlyDeniedRead(hostGitconfigAbs)) {
			// Use a 0-byte 0o444 regular file instead of `/dev/null` so `git` inside unprivileged userns
			// reads EOF without EACCES while host `~/.gitconfig` contents remain completely hidden.
			args.push("--ro-bind", getEmptyReadOnlyMaskFile(), target.realPath);
		} else {
			args.push("--ro-bind", "/dev/null", target.realPath);
		}
	}

	// Sanitize TMPDIR inside the container so tools never target a vanished host /tmp subdir,
	// and point symlink-resolved runtime paths (under /tmp or /dev/shm) to their bound realPath.
	const finalEnv: NodeJS.ProcessEnv = { ...input.env };
	if (ctxProxyRes.denied) {
		delete finalEnv.LEAF_CTX_PROXY_SOCK;
	} else if (boundCtxProxySock && ctxProxySock && boundCtxProxySock !== ctxProxySock) {
		finalEnv.LEAF_CTX_PROXY_SOCK = boundCtxProxySock;
	}
	if (bgProxyRes.denied) {
		delete finalEnv.LEAF_BG_PROXY_SOCK;
	} else if (boundBgProxySock && bgProxySock && boundBgProxySock !== bgProxySock) {
		finalEnv.LEAF_BG_PROXY_SOCK = boundBgProxySock;
	}
	if (stateDbDenied) {
		delete finalEnv.LEAF_STATE_DB;
	} else if (resolvedStateDb && stateDbEnv && resolvedStateDb !== stateDbEnv) {
		finalEnv.LEAF_STATE_DB = resolvedStateDb;
	}
	if (tracesDirDenied || !allowDirectTracesDirMount) {
		delete finalEnv.LEAF_TRACES_DIR;
	} else if (resolvedTracesDir && tracesDirEnv && resolvedTracesDir !== tracesDirEnv) {
		finalEnv.LEAF_TRACES_DIR = resolvedTracesDir;
	}
	for (const tmpKey of ["TMPDIR", "TEMP", "TMP"] as const) {
		const val = finalEnv[tmpKey]?.trim();
		if (val && !writableRoots.some((r) => isPosixSubpath(r, val))) {
			finalEnv[tmpKey] = "/tmp";
		}
	}
	// Route package/tool caches and XDG_CACHE_HOME into the container-private ephemeral `--tmpfs /tmp`
	// so delegated builds never accumulate caches in persistent `/dev/shm/leaf-delegate-homes-*`, while
	// keeping `/tmp/.cache` pre-created (0700, non-symlink) so `bin/ctx` V8 compile cache stays active.
	for (const [cacheKey, ephemeralDir] of [
		["XDG_CACHE_HOME", "/tmp/.cache"],
		["NPM_CONFIG_CACHE", "/tmp/.npm"],
		["PIP_CACHE_DIR", "/tmp/.pip"],
		["UV_CACHE_DIR", "/tmp/.uv"],
		["GOCACHE", "/tmp/.gocache"],
	] as const) {
		const val = finalEnv[cacheKey]?.trim();
		if (
			!val ||
			!isPosixSubpath(realWorktreeRoot, val) ||
			!writableRoots.some((r) => isPosixSubpath(r, val))
		) {
			finalEnv[cacheKey] = ephemeralDir;
		}
	}

	// Lock synthetic parents after creating mount points. This is non-recursive,
	// so scoped writable binds and the private /tmp stay writable.
	if (overlayLocal) args.push("--remount-ro", local);
	args.push("--remount-ro", "/", "--chdir", realCwd, "--", input.command, ...input.args);
	return { bin: input.bwrapBin, args, env: finalEnv };
}

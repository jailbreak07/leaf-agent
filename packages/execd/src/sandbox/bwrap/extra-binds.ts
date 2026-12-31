import path from "node:path";
import {
	hasPathTraversalSegment,
	validateExistingWritableMountDirSync,
} from "../../../../platform/src/index.ts";
import {
	collectHostRuntimeDenyReadMasks,
	createExplicitDenyReadMatcher,
	createPreBindHostRuntimeMaskGuard,
	expandTildeWithHome,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	isExemptEnvTemplateFileName,
	isPosixSubpath,
	safeRealpath,
	safeStat,
	SYSTEM_PROTECTED_ROOTS,
	validateExistingExtraWritableDirSync,
} from "../bwrap-masks.ts";
import {
	containsGlobChars,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	globPatternToRegex,
	LINUX_SENSITIVE_REL_PATHS,
	parseSandboxDenyReadEnv,
} from "../env-sanitize.ts";
import { SandboxUnavailableError } from "../bwrap-probe.ts";
import type { BuildBwrapArgsInput, WorktreeMounts } from "./worktree.ts";

const SENSITIVE_REL_WRITE_PATHS = LINUX_SENSITIVE_REL_PATHS.filter((p) => p !== ".git");

export type ExtraBinds = ReturnType<typeof bindExtraPaths>;

export function bindExtraPaths(input: BuildBwrapArgsInput, mounts: WorktreeMounts) {
	const {
		args, realWorktreeRoot, realCwd, hostHomeDir, tools,
		writableRoots, pushRwBind, pushRoBind, isWritable,
	} = mounts;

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
		const realRw = validateExistingExtraWritableDirSync(expanded, { hostHomeDir, seededHomeDir: input.seededHomeDir });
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
	const bgProxySock = input.env.LEAF_BG_PROXY_SOCK?.trim();
	const bgProxyRes = !bgProxySock
		? { bound: null, denied: false }
		: bgProxySock === ctxProxySock
			? ctxProxyRes
			: bindAllowedProxySock(bgProxySock);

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

	return {
		hostEnv,
		protectAncestorsOf,
		boundPolicyRwBinds,
		boundProjects,
		denyWriteEntries,
		envDenyReadEntries,
		extraDenyReadMasks,
		isExplicitlyDeniedRead,
		runtime: {
			ctxProxyRes, ctxProxySock, bgProxyRes, bgProxySock,
			stateDbDenied, stateDbEnv, resolvedStateDb,
			tracesDirDenied, allowDirectTracesDirMount, tracesDirEnv, resolvedTracesDir,
		},
	};
}

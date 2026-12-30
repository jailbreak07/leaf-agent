// Linux bubblewrap (`bwrap`) strict OS sandbox backend for @leaf/execd.
// Enforces kernel mount/PID/IPC/UTS/network namespace containment (`--unshare-net` by default)
// with a private root, read-only runtimes, fresh `/tmp`, scoped writable binds (`worktreeRoot` / `writeScope`),
// validated git-worktree metadata binds, and last-mount-wins `denyWrite` (`--ro-bind`) + `denyRead`
// masking (`--perms 0000 --tmpfs` for directories, `--ro-bind /dev/null` for files/sockets).
// Strict fail-closed: missing/broken `bwrap` or unsupported platform ALWAYS throws
// `SandboxUnavailableError` (never silently downgrades).

import { isPosixSubpath } from "./bwrap-masks.ts";
import { bindExtraPaths } from "./bwrap/extra-binds.ts";
import { applyBwrapMasks } from "./bwrap/masks.ts";
import { bindWorktree, type BuildBwrapArgsInput } from "./bwrap/worktree.ts";

export type { BuildBwrapArgsInput };
export {
	probeBwrapAvailable,
	resetBwrapProbeCacheForTest,
	resolveBwrapBin,
	SandboxUnavailableError,
} from "./bwrap-probe.ts";

export interface BwrapExecSpec {
	readonly bin: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
}

/**
 * Deterministically builds Linux `bwrap` argv and sanitized child env enforcing:
 * - `--unshare-pid --unshare-ipc --unshare-uts` + `--unshare-net` (unless `allowNetwork` is enabled) + `--die-with-parent`
 * - Private root with read-only system and developer runtimes, minimal `/dev`, `/proc`, clean writable `--tmpfs /tmp`
 * - Scoped writable binds for `worktreeRoot` / `writeScope` and verified git worktree metadata
 * - Explicit `--ro-bind` for `roBinds`, `denyWrite`, and `.git/hooks` + `.git/config`
 * - Last-mount-wins `denyRead` masking (`--perms 0000 --tmpfs` for dirs, `--ro-bind /dev/null` for files/sockets)
 */
export function buildBwrapArgs(input: BuildBwrapArgsInput): BwrapExecSpec {
	const mounts = bindWorktree(input);
	const binds = bindExtraPaths(input, mounts);
	const localOverlay = applyBwrapMasks(input, mounts, binds);

	const { args, realWorktreeRoot, realCwd, writableRoots } = mounts;
	const {
		ctxProxyRes, ctxProxySock, bgProxyRes, bgProxySock,
		stateDbDenied, stateDbEnv, resolvedStateDb,
		tracesDirDenied, allowDirectTracesDirMount, tracesDirEnv, resolvedTracesDir,
	} = binds.runtime;
	const boundCtxProxySock = ctxProxyRes.bound;
	const boundBgProxySock = bgProxyRes.bound;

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
	if (localOverlay) args.push("--remount-ro", localOverlay);
	args.push("--remount-ro", "/", "--chdir", realCwd, "--", input.command, ...input.args);
	return { bin: input.bwrapBin, args, env: finalEnv };
}

import os from "node:os";
import path from "node:path";
import { assertWithinWorktreeRoot } from "../../worktree/driver.ts";
import { hasWritableScope, isNonBlankScopeEntry, parseWriteScopeEntry } from "../../worktree/scope.ts";
import { linuxSystemMounts, planToolchainMounts } from "../bwrap-runtime.ts";
import { planGitWorktreeBinds } from "../bwrap-git-worktree.ts";
import { isPosixSubpath, safeLstat, safeRealpath, safeStat, SYSTEM_PROTECTED_ROOTS } from "../bwrap-masks.ts";
import { SandboxUnavailableError } from "../bwrap-probe.ts";
import type { SandboxPolicy } from "../driver.ts";
import { resolveStrictAllowNetwork } from "../env-sanitize.ts";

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
	readonly seededHomeDir?: string;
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

export type WorktreeMounts = ReturnType<typeof bindWorktree>;

/** Establish the private root and scoped mounts before adding any external grants. */
export function bindWorktree(input: BuildBwrapArgsInput) {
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

	return {
		args,
		realWorktreeRoot,
		realCwd,
		hostHomeDir,
		tools,
		writableRoots,
		pushRwBind,
		pushRoBind,
		isWritable,
		gitPlan,
	};
}

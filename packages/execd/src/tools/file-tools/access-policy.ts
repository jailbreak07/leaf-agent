// Deny-read, deny-write, virtual filesystem, and unified file-access policy enforcement
// for @leaf/execd and @leaf/runner file tools.

import path from "node:path";
import { isSensitiveFilePath } from "../../../../platform/src/index.ts";
import { appendStateDbDenyWrite, deriveKernelAndDbPaths } from "../../capability/worker-proxy-policy.ts";
import {
	containsGlobChars,
	DEFAULT_DENY_READ,
	DEFAULT_DENY_WRITE,
	globPatternToRegex,
	LINUX_SENSITIVE_REL_PATHS,
	parseSandboxDenyReadEnv,
} from "../../sandbox/driver.ts";
import { resolveRealPathWithMissingLeaf } from "../../worktree/driver.ts";
import { isContainedRelativePath } from "../../worktree/scope.ts";
import type { SafeFileDenial } from "../safe-file-open.ts";
import {
	assertTargetReadable,
	assertTargetWritable,
	collectFileReadRootCandidates,
	collectTargetCandidates,
	collectValidatedRwBindRoots,
	expandTilde,
	isSubpath,
	resolveCanonicalWorktree,
	type SharedToolRuntimeContext,
} from "./path-scope.ts";

function matchDenyEntries(
	denyEntries: readonly string[],
	targetCandidates: ReadonlySet<string>,
	roots: readonly string[],
): string | null {
	for (const rawEntry of denyEntries) {
		const trimmed = rawEntry.trim();
		if (!trimmed) continue;

		if (containsGlobChars(trimmed)) {
			const expanded = expandTilde(trimmed);
			const normalized = expanded.replace(/^\.\//, "").replace(/\\/g, "/");
			const isAbsGlob = path.isAbsolute(expanded);
			const hasSlash = normalized.includes("/");
			const regex = globPatternToRegex(normalized, { caseInsensitive: true });
			for (const candidate of targetCandidates) {
				if (isAbsGlob) {
					if (regex.test(candidate.replace(/\\/g, "/"))) {
						return rawEntry;
					}
				} else if (hasSlash) {
					const lowerCandidate = candidate.toLowerCase();
					for (const root of roots) {
						const relLower = path.relative(root.toLowerCase(), lowerCandidate);
						if (!isContainedRelativePath(relLower)) continue;
						if (regex.test(relLower.replace(/\\/g, "/"))) {
							return rawEntry;
						}
					}
				} else {
					const base = path.basename(candidate);
					if (regex.test(base)) {
						return rawEntry;
					}
				}
			}
			continue;
		}

		const expanded = expandTilde(trimmed);
		const denyCandidates = new Set<string>();
		if (path.isAbsolute(expanded)) {
			const denyAbs = path.resolve(expanded);
			denyCandidates.add(denyAbs);
			try {
				denyCandidates.add(resolveRealPathWithMissingLeaf(denyAbs));
			} catch {
				// Keep denyAbs if canonicalization fails.
			}
		} else {
			for (const root of roots) {
				const denyAbs = path.resolve(root, expanded);
				denyCandidates.add(denyAbs);
				try {
					denyCandidates.add(resolveRealPathWithMissingLeaf(denyAbs));
				} catch {
					// Keep denyAbs if canonicalization fails.
				}
			}
		}
		for (const candidate of targetCandidates) {
			for (const denyPath of denyCandidates) {
				// Always match deny rules case-insensitively to defend APFS/NTFS & casefolded mounts cross-platform.
				if (isSubpath(denyPath, candidate, { caseInsensitive: true })) {
					return rawEntry;
				}
			}
		}
	}
	return null;
}

export function findDenyReadMatch(
	targetAbs: string,
	ctx: SharedToolRuntimeContext,
): string | null {
	const denyEntries = [
		...DEFAULT_DENY_READ,
		...(ctx.includeEnvDenyRead ? parseSandboxDenyReadEnv(process.env) : []),
		...(ctx.sandboxPolicy?.denyRead ?? []),
	];
	const canonicalWorktree = resolveCanonicalWorktree(ctx.worktreeRoot);
	const roots = [canonicalWorktree, ...collectValidatedRwBindRoots(ctx)];
	const targetCandidates = collectTargetCandidates(targetAbs);
	for (const root of ctx.sandboxPolicy?.fileReadRoots ?? []) {
		const rootCandidates = collectFileReadRootCandidates(root);
		for (const rootCandidate of rootCandidates) {
			for (const candidate of targetCandidates) {
				if (!isSubpath(rootCandidate, candidate)) continue;
				const sensitive = isSensitiveFilePath(candidate, { workFileRoots: [rootCandidate] });
				if (sensitive.blocked) return sensitive.reason ?? "sensitive file";
				roots.push(rootCandidate);
			}
		}
	}
	return matchDenyEntries(denyEntries, targetCandidates, roots);
}

export function isForbiddenVirtualFsPath(targetAbs: string): boolean {
	const resolved = path.resolve(targetAbs);
	return isSubpath("/proc", resolved, { caseInsensitive: true }) || isSubpath("/sys", resolved, { caseInsensitive: true });
}

export function findDenyWriteMatch(
	targetAbs: string,
	ctx: SharedToolRuntimeContext,
): string | null {
	const dbEnv = ctx.pathEnv && ctx.env
		? { ...ctx.pathEnv, ...ctx.env }
		: (ctx.pathEnv ?? ctx.env);
	const cwdBase = ctx.cwd || ctx.worktreeRoot;
	const allStateDbPaths = new Set(deriveKernelAndDbPaths(dbEnv, cwdBase).allStateDbPaths);
	if (ctx.worktreeRoot && path.resolve(ctx.worktreeRoot) !== path.resolve(cwdBase)) {
		for (const p of deriveKernelAndDbPaths(dbEnv, ctx.worktreeRoot).allStateDbPaths) {
			allStateDbPaths.add(p);
		}
	}
	const stateDbDenyWrite = appendStateDbDenyWrite(undefined, allStateDbPaths);

	const denyEntries = [
		...DEFAULT_DENY_WRITE,
		...LINUX_SENSITIVE_REL_PATHS,
		...(ctx.sandboxPolicy?.allowGitConfig ? [] : [".git/config"]),
		...(ctx.sandboxPolicy?.denyWrite ?? []),
		...stateDbDenyWrite,
		...(ctx.sandboxPolicy?.roBinds ?? []),
	];

	const canonicalWorktree = resolveCanonicalWorktree(ctx.worktreeRoot);
	const roots = [canonicalWorktree, ...collectValidatedRwBindRoots(ctx)];
	const targetCandidates = collectTargetCandidates(targetAbs);

	// These paths are literal even when a directory name contains glob characters.
	for (const root of ctx.sandboxPolicy?.fileReadRoots ?? []) {
		for (const rootCandidate of collectFileReadRootCandidates(root)) {
			for (const candidate of targetCandidates) {
				if (isSubpath(rootCandidate, candidate, { caseInsensitive: true })) return root;
			}
		}
	}

	// Block any `.git` component case-insensitively across all platforms (defends APFS/NTFS & casefolded mounts).
	for (const candidate of targetCandidates) {
		const lowerCandidate = candidate.toLowerCase();
		for (const root of roots) {
			const rel = path.relative(root.toLowerCase(), lowerCandidate);
			if (isContainedRelativePath(rel)) {
				const segments = rel.split(/[\\/]/);
				if (segments.some((seg) => seg === ".git")) {
					return ".git";
				}
			}
		}
	}

	return matchDenyEntries(denyEntries, targetCandidates, roots);
}

export function verifyFileAccessPolicy(
	op: "read" | "write" | "edit",
	candidatePath: string,
	rawPath: string,
	ctx: SharedToolRuntimeContext,
	anchorRoot?: string,
): SafeFileDenial | null {
	const deny = (reason: string): SafeFileDenial => ({
		text: `${op} denied for "${rawPath}": ${reason}`,
		isError: true,
	});
	const checks: ReadonlyArray<["denyRead" | "denyWrite", () => string | null]> =
		op === "read"
			? [["denyRead", () => findDenyReadMatch(candidatePath, ctx)]]
			: op === "edit"
				? [
						["denyRead", () => findDenyReadMatch(candidatePath, ctx)],
						["denyWrite", () => findDenyWriteMatch(candidatePath, ctx)],
					]
				: [
						["denyWrite", () => findDenyWriteMatch(candidatePath, ctx)],
						["denyRead", () => findDenyReadMatch(candidatePath, ctx)],
					];
	for (const [policyName, check] of checks) {
		const matched = check();
		if (matched !== null) {
			return deny(`path is blocked by ${policyName} policy ("${matched}")`);
		}
	}
	if (isForbiddenVirtualFsPath(candidatePath)) {
		return deny(`${op === "read" ? "reading" : "accessing"} /proc or /sys is forbidden`);
	}
	if (anchorRoot !== undefined) {
		if (!isSubpath(anchorRoot, candidatePath)) {
			return deny("resolved path escaped allowed root");
		}
		try {
			if (op === "read") {
				assertTargetReadable(ctx, candidatePath);
			} else {
				assertTargetWritable(ctx, candidatePath);
			}
		} catch (err) {
			return deny(err instanceof Error ? err.message : String(err));
		}
	}
	return null;
}

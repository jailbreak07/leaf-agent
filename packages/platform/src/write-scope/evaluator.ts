import fs from "node:fs";
import path from "node:path";
import { resolveRealPathWithMissingLeaf } from "../realpath.ts";
import { globPatternToRegex } from '../security-policy/sensitive-path-rules.ts';
function hasScopeTraversalSegment(rawPath: string): boolean {
	const trimmed = rawPath.trimStart();
	const body = trimmed.startsWith("!") ? trimmed.slice(1).trimStart() : trimmed;
	return body.split(/[\\/]+/).some((seg) => seg === "..");
}

function containsWriteScopeGlobChars(pattern: string): boolean {
	return /[*?]/.test(pattern);
}

function isAbsoluteOrRootLikeScope(trimmed: string): boolean {
	return path.isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(trimmed);
}

import {
  expandWriteScopeBraces,
  hasWritableScope,
  isContainedRelativePath,
  isNonBlankScopeEntry,
  isSubpath,
  parseWriteScopeEntry,
  type ParsedWriteScopePattern,
  WriteScopeViolationError,
} from './parser.ts';

function resolveContainedScopeBase(realRoot: string, basePrefix: string, replacingFile?: string): string | null {
	const scopeAbs = path.isAbsolute(basePrefix)
		? basePrefix
		: basePrefix === "."
			? realRoot
			: `${realRoot}${path.sep}${basePrefix}`;
	let realScope: string;
	try {
		realScope = replacingFile && scopeAbs.startsWith(replacingFile + path.sep) && path.normalize(scopeAbs) === scopeAbs
			? scopeAbs : resolveRealPathWithMissingLeaf(scopeAbs);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOTDIR" || code === "ELOOP" || code === "EINVAL") return null;
		throw err;
	}
	if (!isSubpath(realRoot, realScope)) return null;
	return realScope;
}

function matchesResolvedScopePattern(
	realBase: string,
	realTarget: string,
	pattern: ParsedWriteScopePattern,
): boolean {
	if (!isSubpath(realBase, realTarget)) return false;
	if (pattern.isSubtreeMatch) {
		if (pattern.hadTrailingGlobstar && realTarget === realBase) {
			try {
				if (!fs.statSync(realBase).isDirectory()) return false;
			} catch {
				// Non-existent directory target (e.g. missing subdir before mkdir) is allowed.
			}
		}
		return true;
	}
	const relFromBase = path.relative(realBase, realTarget);
	if (relFromBase === "") return false;
	const relPosix = relFromBase.split(path.sep).join("/");
	const regex = globPatternToRegex(pattern.globSuffix ?? "*");
	return regex.test(relPosix);
}

/**
 * Validates that `targetPath` resolves strictly inside `worktreeRoot` (read containment).
 * Prevents `..` traversal, null-byte injection, and symlink escapes WITHOUT requiring a non-empty `writeScope`.
 */
export function assertWithinWorktreeRoot(worktreeRoot: string, targetPath: string): string {
	if (worktreeRoot.includes("\0") || targetPath.includes("\0")) {
		throw new WriteScopeViolationError(worktreeRoot, targetPath, "path contains null byte");
	}
	if (!fs.existsSync(worktreeRoot)) {
		throw new WriteScopeViolationError(worktreeRoot, targetPath, "worktree root does not exist");
	}

	let realRoot: string;
	try {
		realRoot = fs.realpathSync(worktreeRoot);
	} catch (err) {
		throw new WriteScopeViolationError(
			worktreeRoot,
			targetPath,
			`unable to resolve worktree root: ${(err as Error).message}`,
		);
	}
	const candidateAbs = path.isAbsolute(targetPath)
		? targetPath
		: `${realRoot}${path.sep}${targetPath}`;
	let realTarget: string;
	try {
		realTarget = resolveRealPathWithMissingLeaf(candidateAbs);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ELOOP") {
			throw new WriteScopeViolationError(realRoot, targetPath, "too many levels of symbolic links (ELOOP)");
		}
		if (code === "ENOTDIR") {
			throw new WriteScopeViolationError(realRoot, targetPath, "non-directory component in target path (ENOTDIR)");
		}
		if (code === "EINVAL") {
			throw new WriteScopeViolationError(realRoot, targetPath, "invalid target path");
		}
		throw err;
	}

	if (!isSubpath(realRoot, realTarget)) {
		throw new WriteScopeViolationError(
			realRoot,
			targetPath,
			`resolved path "${realTarget}" escapes worktree root`,
		);
	}

	return realTarget;
}

/**
 * Validates that `targetPath` resolves strictly inside `worktreeRoot` AND within at least one
 * allowed `writeScope` entry (defaults to `["."]`, i.e., the whole worktreeRoot).
 * Supports plain paths, directory globs (`src/**`, `**`, `./**`), file/single-level globs
 * (`src/*.ts`, `src/*`, middle wildcards), and brace alternation (`packages/{a,b}/**`).
 */
function evaluateWriteScope(
	realRoot: string,
	writeScope: readonly string[],
	positivePredicate: (realScopeBase: string, parsed: ParsedWriteScopePattern) => boolean,
	negatedPredicate: (realScopeBase: string, parsed: ParsedWriteScopePattern) => boolean,
	replacingFile?: string,
): boolean {
	let matchedPositive = false;
	for (const scopeEntry of writeScope) {
		if (!isNonBlankScopeEntry(scopeEntry) || scopeEntry.includes("\0")) continue;
		let parsedList: ParsedWriteScopePattern[];
		try {
			parsedList = parseWriteScopeEntry(realRoot, scopeEntry);
		} catch {
			continue;
		}
		for (const parsed of parsedList) {
			const realScopeBase = resolveContainedScopeBase(realRoot, parsed.basePrefix, replacingFile);
			if (!realScopeBase) continue;
			if (parsed.negated) {
				if (negatedPredicate(realScopeBase, parsed)) return false;
			} else if (!matchedPositive && positivePredicate(realScopeBase, parsed)) {
				matchedPositive = true;
			}
		}
	}
	return matchedPositive;
}

export function assertWithinWriteScope(
	worktreeRoot: string,
	targetPath: string,
	writeScope: readonly string[] = ["."],
	// During CAS preflight a canonical regular file can become a directory.
	replacingFile?: string,
): string {
	let realTarget: string;
	if (replacingFile && targetPath.startsWith(replacingFile + path.sep) && path.normalize(targetPath) === targetPath &&
		assertWithinWorktreeRoot(worktreeRoot, replacingFile) === replacingFile && fs.lstatSync(replacingFile).isFile()) {
		realTarget = targetPath;
	} else {
		realTarget = assertWithinWorktreeRoot(worktreeRoot, targetPath);
		replacingFile = undefined;
	}
	const realRoot = fs.realpathSync(worktreeRoot);

	if (!hasWritableScope(writeScope)) {
		throw new WriteScopeViolationError(realRoot, targetPath, "writeScope is empty (read-only)");
	}
	if (
		evaluateWriteScope(
			realRoot,
			writeScope,
			(realScope, parsed) => matchesResolvedScopePattern(realScope, realTarget, parsed),
			(realScope, parsed) => matchesResolvedScopePattern(realScope, realTarget, parsed),
			replacingFile,
		)
	) {
		return realTarget;
	}

	throw new WriteScopeViolationError(
		realRoot,
		targetPath,
		`resolved path "${realTarget}" is outside allowed writeScope [${writeScope.join(", ")}]`,
	);
}

/**
 * Validates a working directory (`workDir` / `cwd`) for a writable operation under `writeScope`:
 * - `workDir` MUST resolve strictly inside `worktreeRoot`.
 * - `writeScope` MUST contain at least one valid positive entry contained within `worktreeRoot`.
 * - `workDir` MUST be either an ancestor of (including `worktreeRoot` itself) or inside at least
 *   one valid positive `writeScope` base directory, and MUST NOT sit inside a negated subtree.
 *   Disjoint sibling directories outside `writeScope`
 *   (e.g. `cwd = /wt/forbidden` with `writeScope = ["allowed"]`) are rejected fail-closed.
 */
export function assertWorkDirWithinWriteScope(
	worktreeRoot: string,
	workDir: string,
	writeScope: readonly string[] = ["."],
): string {
	const realWorkDir = assertWithinWorktreeRoot(worktreeRoot, workDir);
	const realRoot = fs.realpathSync(worktreeRoot);

	if (!hasWritableScope(writeScope)) {
		throw new WriteScopeViolationError(realRoot, workDir, "writeScope is empty (read-only)");
	}
	if (
		evaluateWriteScope(
			realRoot,
			writeScope,
			(realScopeBase) => isSubpath(realWorkDir, realScopeBase) || isSubpath(realScopeBase, realWorkDir),
			(realScopeBase, parsed) => parsed.isSubtreeMatch && isSubpath(realScopeBase, realWorkDir),
		)
	) {
		return realWorkDir;
	}

	throw new WriteScopeViolationError(
		realRoot,
		workDir,
		`working directory "${realWorkDir}" is outside allowed writeScope [${writeScope.join(", ")}]`,
	);
}

function deepestExistingPrefixDepth(baseDir: string, segs: readonly string[]): number {
	let cur = baseDir;
	let depth = 0;
	for (const seg of segs) {
		cur = path.join(cur, seg);
		try {
			fs.lstatSync(cur);
			depth += 1;
		} catch {
			break;
		}
	}
	return depth;
}

/**
 * Normalizes `writeScope` patterns supplied from a subdirectory (`relSubdir`) of a Git repository
 * into repository-root-relative patterns so runtime `assertWorkDirWithinWriteScope` and
 * `assertWithinWriteScope` evaluate consistently against `worktreeRoot`:
 * - Relative subdirectory patterns (e.g. `src/**`, `./src/**`, `*.ts`, `new-dir/**`) map to
 *   `<relSubdir>/<pattern>` (e.g. `apps/web/src/**`).
 * - Patterns already anchored at `<relSubdir>` (e.g. `apps/web/src/**`, `apps/web`) are preserved
 *   without double-prefixing.
 * - Explicit cross-package repository-root paths whose static prefix exists under `repoRoot` and
 *   not under `subdirPath` (e.g. `packages/shared/**`, `README.md`) remain repo-root-relative.
 * - Leading `!` negation prefixes are preserved and their inner pattern normalized identically.
 * - Path traversal (`..`), empty negations (`!`), and nested negations (`!!`) are rejected fail-closed.
 */
export function normalizeSubdirWriteScope(
	writeScope: readonly string[],
	relSubdir: string,
	repoRoot: string,
	subdirPath: string,
): string[] {
	const relSubdirPosix = relSubdir
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!relSubdirPosix || relSubdirPosix === ".") {
		return [...writeScope];
	}
	if (hasScopeTraversalSegment(relSubdirPosix)) {
		throw new Error(`Invalid subdirectory "${relSubdir}": path traversal segment ".." is forbidden`);
	}

	const out: string[] = [];
	const seen = new Set<string>();
	for (const rawEntry of writeScope) {
		const trimmed = rawEntry.trim();
		if (!trimmed) continue;
		if (trimmed.includes("\0")) {
			throw new Error(`Invalid worktree writeScope "${rawEntry}": null byte is forbidden`);
		}
		for (const expandedEntry of expandWriteScopeBraces(trimmed)) {
			const entry = expandedEntry.trim();
			if (!entry) continue;
			let negated = false;
			let body = entry;
			if (body.startsWith("!")) {
				negated = true;
				body = body.slice(1).trim();
				if (!body) {
					throw new Error(`Invalid worktree writeScope "${rawEntry}": empty negation pattern is forbidden`);
				}
				if (body.startsWith("!")) {
					throw new Error(`Invalid worktree writeScope "${rawEntry}": nested negation is forbidden`);
				}
			}
			if (hasScopeTraversalSegment(body)) {
				throw new Error(`Invalid worktree writeScope "${rawEntry}": path traversal segment ".." is forbidden`);
			}

			let normalizedBody: string;
			if (isAbsoluteOrRootLikeScope(body)) {
				normalizedBody = body;
			} else {
				const posixBody = body.replace(/\\/g, "/");
				const hadDotSlash = posixBody === "." || posixBody === "./" || posixBody.startsWith("./");
				let stripped = posixBody;
				while (stripped.startsWith("./")) stripped = stripped.slice(2);
				stripped = stripped.replace(/\/+$/, "");

				if (stripped === "" || stripped === ".") {
					normalizedBody = relSubdirPosix;
				} else if (hadDotSlash) {
					normalizedBody = `${relSubdirPosix}/${stripped}`;
				} else if (stripped === relSubdirPosix || stripped.startsWith(`${relSubdirPosix}/`)) {
					normalizedBody = stripped;
				} else {
					const segs = stripped.split("/").filter(Boolean);
					const firstGlobIdx = segs.findIndex((seg) => containsWriteScopeGlobChars(seg));
					const staticSegs = firstGlobIdx === -1 ? segs : segs.slice(0, firstGlobIdx);
					if (staticSegs.length === 0) {
						normalizedBody = `${relSubdirPosix}/${stripped}`;
					} else {
						const subdirDepth = deepestExistingPrefixDepth(subdirPath, staticSegs);
						const repoDepth = deepestExistingPrefixDepth(repoRoot, staticSegs);
						normalizedBody = subdirDepth === 0 && repoDepth > 0
							? stripped
							: `${relSubdirPosix}/${stripped}`;
					}
				}
			}

			const finalEntry = negated ? `!${normalizedBody}` : normalizedBody;
			if (!seen.has(finalEntry)) {
				seen.add(finalEntry);
				out.push(finalEntry);
			}
		}
	}
	return out;
}

export function isWithinWriteScope(
	worktreeRoot: string,
	targetPath: string,
	writeScope: readonly string[] = ["."],
): boolean {
	try {
		assertWithinWriteScope(worktreeRoot, targetPath, writeScope);
		return true;
	} catch {
		return false;
	}
}

export function normalizeWriteScopes(worktreeRoot: string, rawScopes?: readonly string[]): string[] {
	const realRoot = fs.realpathSync(worktreeRoot);
	const scopes = rawScopes === undefined ? ["."] : rawScopes;
	const resolved: string[] = [];
	for (const rawEntry of scopes) {
		const parsedList = parseWriteScopeEntry(realRoot, rawEntry);
		for (const parsed of parsedList) {
			const abs = path.isAbsolute(parsed.basePrefix)
				? parsed.basePrefix
				: parsed.basePrefix === "."
					? realRoot
					: `${realRoot}${path.sep}${parsed.basePrefix}`;
			let real: string;
			try {
				real = resolveRealPathWithMissingLeaf(abs);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "ELOOP") {
					throw new WriteScopeViolationError(
						realRoot,
						rawEntry,
						`configured writeScope entry "${rawEntry}" has too many symbolic links (ELOOP)`,
					);
				}
				if (code === "ENOTDIR" || code === "EINVAL") {
					throw new WriteScopeViolationError(
						realRoot,
						rawEntry,
						`configured writeScope entry "${rawEntry}" is invalid (${code})`,
					);
				}
				throw err;
			}
			if (!isSubpath(realRoot, real)) {
				throw new WriteScopeViolationError(
					realRoot,
					rawEntry,
					`configured writeScope entry "${rawEntry}" escapes worktree root`,
				);
			}
			if (!parsed.negated && !resolved.includes(real)) {
				resolved.push(real);
			}
		}
	}
	if (scopes.length > 0 && resolved.length === 0) {
		throw new WriteScopeViolationError(
			realRoot,
			scopes.join(", "),
			"writeScope must include at least one positive include pattern",
		);
	}
	return resolved;
}

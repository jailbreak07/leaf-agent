import fs from "node:fs";
import path from "node:path";
import { resolveRealPathWithMissingLeaf } from "./realpath.ts";
import { globPatternToRegex } from './security-policy/sensitive-path-rules.ts';

const MAX_BRACE_EXPANSIONS = 128;

export class WriteScopeViolationError extends Error {
	readonly worktreeRoot: string;
	readonly targetPath: string;
	readonly reason: string;

	constructor(worktreeRoot: string, targetPath: string, reason: string) {
		super(`Write scope violation for "${targetPath}" (root "${worktreeRoot}"): ${reason}`);
		this.name = "WriteScopeViolationError";
		this.worktreeRoot = worktreeRoot;
		this.targetPath = targetPath;
		this.reason = reason;
	}
}

// path.relative emits native separators. On POSIX a backslash is a legal filename character.
export function isContainedRelativePath(rel: string): boolean {
	return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

export function isSubpath(
	parentReal: string,
	childReal: string,
	options?: { caseInsensitive?: boolean },
): boolean {
	const ci = options?.caseInsensitive ?? IS_CASE_INSENSITIVE_FS;
	const p = ci ? parentReal.toLowerCase() : parentReal;
	const c = ci ? childReal.toLowerCase() : childReal;
	return isContainedRelativePath(path.relative(p, c));
}

export function isNonBlankScopeEntry(entry: unknown): entry is string {
	return typeof entry === "string" && entry.trim() !== "";
}

export function hasWritableScope(writeScope: readonly string[] | undefined): boolean {
	return Array.isArray(writeScope) && writeScope.some((entry) => isNonBlankScopeEntry(entry) && !entry.trim().startsWith("!"));
}

function hasScopeTraversalSegment(rawPath: string): boolean {
	const trimmed = rawPath.trimStart();
	const body = trimmed.startsWith("!") ? trimmed.slice(1).trimStart() : trimmed;
	return body.split(/[\\/]+/).some((seg) => seg === "..");
}

function containsWriteScopeGlobChars(pattern: string): boolean {
	return /[*?]/.test(pattern);
}

/**
 * Expands balanced brace alternation groups (e.g. `packages/{a,b}/**` ->
 * `["packages/a/**", "packages/b/**"]`).
 * Fails closed on empty/whitespace alternatives, excessive expansion count, or
 * `..` traversal introduced inside/by brace alternation.
 */
export function expandWriteScopeBraces(pattern: string, maxExpansions = MAX_BRACE_EXPANSIONS): string[] {
	const results: string[] = [];
	const queue: string[] = [pattern];
	let expandedAny = false;

	while (queue.length > 0) {
		const current = queue.shift()!;
		let openIdx = -1;
		let closeIdx = -1;
		let hasTopLevelComma = false;

		for (let start = 0; start < current.length; start += 1) {
			if (current[start] !== "{") continue;
			let depth = 0;
			let commaFound = false;
			let matchedClose = -1;
			for (let i = start; i < current.length; i += 1) {
				const ch = current[i]!;
				if (ch === "{") {
					depth += 1;
				} else if (ch === "}") {
					depth -= 1;
					if (depth === 0) {
						matchedClose = i;
						break;
					}
				} else if (ch === "," && depth === 1) {
					commaFound = true;
				}
			}
			if (matchedClose !== -1 && commaFound) {
				openIdx = start;
				closeIdx = matchedClose;
				hasTopLevelComma = true;
				break;
			}
		}

		if (!hasTopLevelComma || openIdx === -1 || closeIdx === -1) {
			if (expandedAny && hasScopeTraversalSegment(current)) {
				throw new Error(`Invalid writeScope "${pattern}": path traversal segment ".." is forbidden`);
			}
			results.push(current);
			continue;
		}

		expandedAny = true;
		const prefix = current.slice(0, openIdx);
		const body = current.slice(openIdx + 1, closeIdx);
		const suffix = current.slice(closeIdx + 1);

		const parts: string[] = [];
		let segStart = 0;
		let depth = 0;
		for (let i = 0; i < body.length; i += 1) {
			const ch = body[i]!;
			if (ch === "{") depth += 1;
			else if (ch === "}") depth = Math.max(0, depth - 1);
			else if (ch === "," && depth === 0) {
				parts.push(body.slice(segStart, i));
				segStart = i + 1;
			}
		}
		parts.push(body.slice(segStart));

		if (results.length + queue.length + parts.length > maxExpansions) {
			throw new Error(`Invalid writeScope "${pattern}": brace expansion exceeded maximum (${maxExpansions})`);
		}
		for (const part of parts) {
			const trimmedPart = part.trim();
			if (trimmedPart.length === 0) {
				throw new Error(`Invalid writeScope "${pattern}": empty brace alternation is forbidden`);
			}
			if (hasScopeTraversalSegment(trimmedPart)) {
				throw new Error(`Invalid writeScope "${pattern}": path traversal segment ".." is forbidden`);
			}
			const candidate = `${prefix}${trimmedPart}${suffix}`;
			if (hasScopeTraversalSegment(candidate)) {
				throw new Error(`Invalid writeScope "${pattern}": path traversal segment ".." is forbidden`);
			}
			queue.push(candidate);
		}
	}

	return results;
}

export interface ParsedWriteScopePattern {
	/** Original trimmed scope entry (after brace expansion). */
	readonly raw: string;
	/**
	 * Static directory/file prefix before the first glob segment (`.` for root-level globs
	 * such as `**`, `./**`, `*`, `./*`, `*.ts`).
	 */
	readonly basePrefix: string;
	/**
	 * `true` when the pattern grants recursive subtree access under `basePrefix`
	 * (plain path, `.`, `**`, `./**`, `src/**`, `/wt/**`, `/wt/src/**`).
	 * `false` when a narrower glob suffix (single-level wildcard, extension glob, or middle wildcard)
	 * must be matched against the path relative to the resolved `basePrefix`.
	 */
	readonly isSubtreeMatch: boolean;
	/** `true` when `isSubtreeMatch` came from a trailing `/**` globstar (requires child or directory). */
	readonly hadTrailingGlobstar: boolean;
	/** Relative POSIX glob pattern under `basePrefix` when `isSubtreeMatch === false`. */
	readonly globSuffix?: string;
	/** `true` when the pattern came from a `!`-prefixed exclusion rule. */
	readonly negated?: boolean;
}

function isAbsoluteOrRootLikeScope(trimmed: string): boolean {
	return (
		path.isAbsolute(trimmed) ||
		trimmed.startsWith("/") ||
		trimmed.startsWith("\\") ||
		/^[A-Za-z]:[\\/]/.test(trimmed)
	);
}

function isFilesystemRootPath(p: string): boolean {
	if (p === "" || p === "/" || p === "\\") return true;
	if (/^[A-Za-z]:[\\/]?$/.test(p)) return true;
	const parsed = path.parse(p);
	return parsed.root !== "" && path.resolve(p) === parsed.root;
}

function parseSingleScopePattern(realRoot: string, rawEntry: string): ParsedWriteScopePattern {
	const trimmed = rawEntry.trim();
	if (trimmed === "") {
		throw new WriteScopeViolationError(
			realRoot,
			rawEntry,
			"configured writeScope entry must not be empty",
		);
	}
	if (trimmed.includes("\0")) {
		throw new WriteScopeViolationError(
			realRoot,
			rawEntry,
			"configured writeScope entry contains null byte",
		);
	}
	if (trimmed.startsWith("!")) {
		const inner = trimmed.slice(1).trim();
		if (inner === "") {
			throw new WriteScopeViolationError(
				realRoot,
				rawEntry,
				"configured writeScope negation entry must not be empty",
			);
		}
		if (inner.startsWith("!")) {
			throw new WriteScopeViolationError(
				realRoot,
				rawEntry,
				`configured writeScope entry "${rawEntry}" contains nested negation`,
			);
		}
		if (hasScopeTraversalSegment(inner)) {
			throw new WriteScopeViolationError(
				realRoot,
				rawEntry,
				`configured writeScope entry "${rawEntry}" contains forbidden traversal segment ".."`,
			);
		}
		const parsedInner = parseSingleScopePattern(realRoot, inner);
		return {
			...parsedInner,
			raw: trimmed,
			negated: true,
		};
	}

	const isAbs = isAbsoluteOrRootLikeScope(trimmed);
	if (!containsWriteScopeGlobChars(trimmed)) {
		if (isAbs) {
			if (isFilesystemRootPath(trimmed)) {
				throw new WriteScopeViolationError(
					realRoot,
					rawEntry,
					`configured writeScope entry "${rawEntry}" targets filesystem root`,
				);
			}
			const strippedAbs = trimmed.replace(/[\\/]+$/, "");
			if (strippedAbs === "" || isFilesystemRootPath(strippedAbs)) {
				throw new WriteScopeViolationError(
					realRoot,
					rawEntry,
					`configured writeScope entry "${rawEntry}" targets filesystem root`,
				);
			}
			return {
				raw: trimmed,
				basePrefix: strippedAbs,
				isSubtreeMatch: true,
				hadTrailingGlobstar: false,
			};
		}
		if (trimmed === "." || trimmed === "./" || trimmed === ".\\") {
			return {
				raw: trimmed,
				basePrefix: ".",
				isSubtreeMatch: true,
				hadTrailingGlobstar: false,
			};
		}
		const strippedRel = trimmed.replace(/[\\/]+$/, "");
		if (strippedRel === "" || strippedRel === ".") {
			return {
				raw: trimmed,
				basePrefix: ".",
				isSubtreeMatch: true,
				hadTrailingGlobstar: false,
			};
		}
		return {
			raw: trimmed,
			basePrefix: strippedRel,
			isSubtreeMatch: true,
			hadTrailingGlobstar: false,
		};
	}

	// Entry contains glob wildcard characters (`*` or `?`).
	let rootPrefix = "";
	let remainder = trimmed;
	if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
		rootPrefix = trimmed.slice(0, 3);
		remainder = trimmed.slice(3);
	} else if (trimmed.startsWith("/")) {
		rootPrefix = "/";
		remainder = trimmed.slice(1);
	} else if (trimmed.startsWith("\\")) {
		rootPrefix = "\\";
		remainder = trimmed.slice(1);
	}

	const rawSegs = remainder.split(/[\\/]+/).filter((seg) => seg.length > 0);
	const segs = rootPrefix
		? rawSegs
		: (() => {
			let start = 0;
			while (start < rawSegs.length && rawSegs[start] === ".") start += 1;
			return rawSegs.slice(start);
		})();

	const globIdx = segs.findIndex((seg) => containsWriteScopeGlobChars(seg));
	if (globIdx === -1) {
		throw new WriteScopeViolationError(
			realRoot,
			rawEntry,
			`configured writeScope entry "${rawEntry}" is invalid`,
		);
	}

	const prefixSegs = segs.slice(0, globIdx);
	const globSegs = segs.slice(globIdx);
	if (globSegs.includes("..")) {
		throw new WriteScopeViolationError(
			realRoot,
			rawEntry,
			`configured writeScope entry "${rawEntry}" contains forbidden traversal segment ".."`,
		);
	}

	let basePrefix: string;
	if (rootPrefix !== "") {
		if (prefixSegs.length === 0) {
			throw new WriteScopeViolationError(
				realRoot,
				rawEntry,
				`configured writeScope entry "${rawEntry}" targets filesystem root`,
			);
		}
		const sep = rootPrefix === "/" ? "/" : rootPrefix.slice(-1);
		basePrefix = `${rootPrefix}${prefixSegs.join(sep)}`;
		if (isFilesystemRootPath(basePrefix)) {
			throw new WriteScopeViolationError(
				realRoot,
				rawEntry,
				`configured writeScope entry "${rawEntry}" targets filesystem root`,
			);
		}
	} else {
		basePrefix = prefixSegs.length === 0 ? "." : prefixSegs.join("/");
	}

	const isPureGlobstar = globSegs.length > 0 && globSegs.every((seg) => seg === "**");
	if (isPureGlobstar) {
		return {
			raw: trimmed,
			basePrefix,
			isSubtreeMatch: true,
			hadTrailingGlobstar: true,
		};
	}

	return {
		raw: trimmed,
		basePrefix,
		isSubtreeMatch: false,
		hadTrailingGlobstar: false,
		globSuffix: globSegs.join("/"),
	};
}

/**
 * Expands braces and parses a raw `writeScope` entry into one or more structured patterns.
 * Throws `WriteScopeViolationError` on blank entries, null bytes, filesystem root globs,
 * invalid brace alternations, or traversal segments after globs.
 */
export function parseWriteScopeEntry(worktreeRoot: string, rawEntry: string): ParsedWriteScopePattern[] {
	if (rawEntry.includes("\0")) {
		throw new WriteScopeViolationError(
			worktreeRoot,
			rawEntry,
			"configured writeScope entry contains null byte",
		);
	}
	const trimmed = rawEntry.trim();
	if (trimmed === "") {
		throw new WriteScopeViolationError(
			worktreeRoot,
			rawEntry,
			"configured writeScope entry must not be empty",
		);
	}
	let expanded: string[];
	try {
		expanded = expandWriteScopeBraces(trimmed);
	} catch (err) {
		throw new WriteScopeViolationError(
			worktreeRoot,
			rawEntry,
			err instanceof Error ? err.message : String(err),
		);
	}
	return expanded.map((entry) => parseSingleScopePattern(worktreeRoot, entry));
}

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

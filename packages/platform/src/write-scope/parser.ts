import fs from "node:fs";
import path from "node:path";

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


import path from "node:path";
import {
	createExplicitDenyReadMatcher,
	DEFAULT_SENSITIVE_WRITE_PATTERNS,
	isForbiddenWritableMountPath,
	SYSTEM_PROTECTED_ROOTS,
} from "../../../../platform/src/index.ts";
import { hasWritableScope, parseWriteScopeEntry, type ParsedWriteScopePattern } from "../../worktree/scope.ts";
import { isDefaultSeededHome, isForbiddenExtraWritablePath } from "../bwrap-masks.ts";
import {
	ALLOWED_SEATBELT_TEMP_PREFIXES,
	assertSafeAbsolutePosixPath,
	buildMacosReadDenySubpathExemptions,
	collectDenyEntryFilters,
	collectLeafAppRuntimeReadSubpaths,
	collectMacosHomeRuntimeReadSubpaths,
	collectMacosTargetBinReadOnlyPaths,
	expandAndValidatePath,
	hasTraversalSegment,
	isPosixSubpath,
	MACOS_CLI_APP_READ_SUBPATHS,
	MACOS_PROTECTED_USER_PATHS,
	normalizeDarwinAliasPath,
	OAR_LAUNCHER_CTRL_DIR_PREFIX,
	SCHEME_FORBIDDEN_PATH_RE,
	SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
	SEATBELT_PROFILE_DIR_PREFIX,
	SeatbeltProfileError,
	SYSTEM_READ_LITERALS,
	SYSTEM_READ_SUBPATHS,
} from "../seatbelt-rules.ts";

import { DEFAULT_SEATBELT_TEMP_DIR, normalizeSeatbeltPolicy, type GenerateSeatbeltProfileInput } from "./policy.ts";

/** Validate path grants against the same deny filters used to render the final profile. */
export function resolveSeatbeltPaths(input: GenerateSeatbeltProfileInput) {
	const policy = normalizeSeatbeltPolicy(input.policy);

	if (input.egressProxyPort !== undefined) {
		if (!Number.isInteger(input.egressProxyPort) || input.egressProxyPort < 1 || input.egressProxyPort > 65535) {
			throw new SeatbeltProfileError(
				"INVALID_POLICY",
				`egressProxyPort must be an integer between 1 and 65535 (got ${String(input.egressProxyPort)})`,
			);
		}
	}

	const homeDir = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(input.homeDir, "homeDir"));
	const worktreePath = normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(input.worktreePath, "worktreePath"));
	if (worktreePath.toLowerCase() === homeDir.toLowerCase()) {
		throw new SeatbeltProfileError("INVALID_PATH", `worktreePath must not equal homeDir: ${JSON.stringify(input.worktreePath)}`);
	}
	if (policy.allowedWorktreeRoots.length > 0) {
		if (!policy.allowedWorktreeRoots.some((root) => isPosixSubpath(root, worktreePath))) {
			throw new SeatbeltProfileError(
				"INVALID_PATH",
				`worktreePath ${JSON.stringify(input.worktreePath)} is outside policy.allowedWorktreeRoots`,
			);
		}
	}
	const tempDir = normalizeDarwinAliasPath(
		assertSafeAbsolutePosixPath(input.tempDir ?? DEFAULT_SEATBELT_TEMP_DIR, "tempDir"),
	);
	if (!ALLOWED_SEATBELT_TEMP_PREFIXES.some((prefix) => tempDir.startsWith(prefix))) {
		throw new SeatbeltProfileError(
			"INVALID_PATH",
			`tempDir must be under /private/tmp/ or /private/var/folders/ (got ${JSON.stringify(input.tempDir ?? DEFAULT_SEATBELT_TEMP_DIR)})`,
		);
	}
	if (tempDir.split("/").some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX))) {
		throw new SeatbeltProfileError(
			"INVALID_PATH",
			`tempDir must not overlap internal Seatbelt profile directory (${JSON.stringify(input.tempDir ?? DEFAULT_SEATBELT_TEMP_DIR)})`,
		);
	}

	const extraReadSubpaths: string[] = [];
	for (const rawExtra of input.extraReadPaths ?? []) {
		extraReadSubpaths.push(normalizeDarwinAliasPath(expandAndValidatePath(rawExtra, homeDir, "extraReadPaths entry")));
	}

	const extraReadLiteralSet = new Set<string>();
	for (const rawLit of input.extraReadLiterals ?? []) {
		const expandedLit = expandAndValidatePath(rawLit, homeDir, "extraReadLiterals entry");
		const normLit = normalizeDarwinAliasPath(expandedLit);
		extraReadLiteralSet.add(normLit);
		if (expandedLit !== normLit) extraReadLiteralSet.add(expandedLit);
	}

	const readDeny = collectDenyEntryFilters(homeDir, [
		...MACOS_PROTECTED_USER_PATHS,
		...policy.denyReadPaths,
		...SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
	]);
	const writeDeny = collectDenyEntryFilters(homeDir, [
		...MACOS_PROTECTED_USER_PATHS,
		...policy.denyReadPaths,
		...DEFAULT_SENSITIVE_WRITE_PATTERNS,
		"**/.git",
		".git/hooks",
		".git/info",
		".git/objects/info",
		".git/leaf-pinned-head",
		".git/gitdir",
		".git/commondir",
		...SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
		...(input.extraDenyWritePaths ?? []),
	]);
	// Keep explicit denies separate from the built-in ~/.leaf write ban.
	// Only the latter can exclude this launch's validated delegate HOME.
	const leafDir = path.posix.join(homeDir, ".leaf");
	const policyDenied = [...new Set([...readDeny.subpaths, ...writeDeny.subpaths])].map((p) => p.toLowerCase());
	const deniedSubpathsLower = [...policyDenied, leafDir.toLowerCase()];
	const writeDenySubpathExemptions = new Map<string, readonly string[]>();
	if (!writeDeny.subpaths.includes(leafDir)) writeDeny.subpaths.push(leafDir);
	const deniedRegexes = [...new Set([...readDeny.regexes, ...writeDeny.regexes])].map((pattern) => new RegExp(pattern));
	const worktreeLower = worktreePath.toLowerCase();
	const isWorktreeWritable = input.writeScope === undefined || hasWritableScope(input.writeScope);

	const socketLiteralSet = new Set<string>();
	for (const rawSock of input.extraSocketPaths ?? []) {
		const expandedSock = expandAndValidatePath(rawSock, homeDir, "extraSocketPaths entry");
		const normSock = normalizeDarwinAliasPath(expandedSock);
		const normSockLower = normSock.toLowerCase();
		if (
			normSockLower === homeDir.toLowerCase() ||
			SYSTEM_PROTECTED_ROOTS.has(expandedSock) ||
			SYSTEM_PROTECTED_ROOTS.has(normSock) ||
			normSock.split("/").some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) ||
			deniedSubpathsLower.some((denied) => isPosixSubpath(denied, normSockLower)) ||
			deniedRegexes.some((re) => re.test(normSock) || re.test(expandedSock))
		) {
			throw new SeatbeltProfileError(
				"INVALID_PATH",
				`extraSocketPaths entry is forbidden by sandbox policy: ${JSON.stringify(rawSock)}`,
			);
		}
		socketLiteralSet.add(normSock);
		extraReadLiteralSet.add(normSock);
		if (expandedSock !== normSock) {
			socketLiteralSet.add(expandedSock);
			extraReadLiteralSet.add(expandedSock);
		}
	}
	const sortedSocketLiterals = [...socketLiteralSet].sort();

	const extraWriteSubpaths: string[] = [];
	const seededHomeDir = input.seededHomeDir && normalizeDarwinAliasPath(input.seededHomeDir);
	for (const rawExtraRw of input.extraWritablePaths ?? []) {
		const resolvedRw = normalizeDarwinAliasPath(
			expandAndValidatePath(rawExtraRw, homeDir, "extraWritablePaths entry"),
		);
		const resolvedLower = resolvedRw.toLowerCase();
		const managedHome = isDefaultSeededHome(resolvedRw, homeDir, seededHomeDir);
		if (
			isForbiddenExtraWritablePath(resolvedRw, { hostHomeDir: homeDir, seededHomeDir }) ||
			resolvedRw.split("/").some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) ||
			isPosixSubpath(resolvedLower, worktreeLower) ||
			isPosixSubpath(worktreeLower, resolvedLower) ||
			(managedHome ? policyDenied : deniedSubpathsLower).some((denied) => isPosixSubpath(denied, resolvedLower))
		) {
			throw new SeatbeltProfileError(
				"INVALID_PATH",
				`extraWritablePaths entry is forbidden by sandbox policy: ${JSON.stringify(rawExtraRw)}`,
			);
		}
		if (managedHome) writeDenySubpathExemptions.set(leafDir, [resolvedRw]);
		extraWriteSubpaths.push(resolvedRw);
		extraReadSubpaths.push(resolvedRw);
	}
	if (!isWorktreeWritable && (input.rwBindPaths?.length ?? 0) > 0) {
		throw new SeatbeltProfileError(
			"INVALID_PATH",
			"rwBindPaths are forbidden in read-only mode (writeScope has no writable entries)",
		);
	}
	for (const rawRwBind of input.rwBindPaths ?? []) {
		const expandedRw = expandAndValidatePath(rawRwBind, homeDir, "rwBindPaths entry");
		const resolvedRw = normalizeDarwinAliasPath(expandedRw);
		const unaliasedRw = resolvedRw.replace(/^\/private(?=\/(?:tmp|var)(?:\/|$))/, "");
		const resolvedLower = resolvedRw.toLowerCase();
		if (
			isForbiddenWritableMountPath(expandedRw, { hostHomeDir: homeDir }) ||
			isForbiddenWritableMountPath(resolvedRw, { hostHomeDir: homeDir }) ||
			isForbiddenWritableMountPath(unaliasedRw, { hostHomeDir: homeDir }) ||
			isForbiddenExtraWritablePath(resolvedRw, { hostHomeDir: homeDir }) ||
			resolvedRw.split("/").some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) ||
			isPosixSubpath(resolvedLower, worktreeLower) ||
			deniedSubpathsLower.some((denied) => isPosixSubpath(denied, resolvedLower)) ||
			deniedRegexes.some((re) => re.test(resolvedRw))
		) {
			throw new SeatbeltProfileError(
				"INVALID_PATH",
				`rwBindPaths entry is forbidden by sandbox policy: ${JSON.stringify(rawRwBind)}`,
			);
		}
		extraWriteSubpaths.push(resolvedRw);
		if (!isPosixSubpath(worktreeLower, resolvedLower)) {
			extraReadSubpaths.push(resolvedRw);
		}
	}
	const sortedExtraWriteSubpaths = [...new Set(extraWriteSubpaths)].sort();

	let worktreeWriteSubpaths: string[];
	if (input.writeScope === undefined) {
		worktreeWriteSubpaths = [worktreePath];
	} else if (!hasWritableScope(input.writeScope)) {
		worktreeWriteSubpaths = [];
	} else {
		const scoped = new Set<string>();
		let fullWorktree = false;
		for (const rawScope of input.writeScope) {
			const trimmed = rawScope.trim();
			if (!trimmed) continue;
			if (SCHEME_FORBIDDEN_PATH_RE.test(trimmed)) {
				throw new SeatbeltProfileError(
					"SCHEME_INJECTION",
					`writeScope entry contains forbidden characters: ${JSON.stringify(rawScope)}`,
				);
			}
			if (hasTraversalSegment(trimmed)) {
				throw new SeatbeltProfileError(
					"INVALID_PATH",
					`writeScope entry must not contain '..' traversal: ${JSON.stringify(rawScope)}`,
				);
			}
			let parsedList: ParsedWriteScopePattern[];
			try {
				parsedList = parseWriteScopeEntry(worktreePath, trimmed);
			} catch (err) {
				throw new SeatbeltProfileError(
					"INVALID_PATH",
					err instanceof Error ? err.message : `Invalid writeScope entry: ${JSON.stringify(rawScope)}`,
				);
			}
			for (const parsed of parsedList) {
				if (parsed.negated) continue;
				if (hasTraversalSegment(parsed.basePrefix)) {
					throw new SeatbeltProfileError(
						"INVALID_PATH",
						`writeScope entry must not contain '..' traversal: ${JSON.stringify(rawScope)}`,
					);
				}
				if (parsed.basePrefix === ".") {
					fullWorktree = true;
					continue;
				}
				const resolved = parsed.basePrefix.startsWith("/")
					? normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(parsed.basePrefix, "writeScope entry"))
					: assertSafeAbsolutePosixPath(path.posix.join(worktreePath, parsed.basePrefix), "writeScope entry");
				if (!isPosixSubpath(worktreePath, resolved)) {
					throw new SeatbeltProfileError(
						"INVALID_PATH",
						`writeScope entry ${JSON.stringify(rawScope)} escapes worktreePath ${JSON.stringify(worktreePath)}`,
					);
				}
				if (resolved === worktreePath) {
					fullWorktree = true;
					continue;
				}
				scoped.add(resolved);
			}
		}
		worktreeWriteSubpaths = fullWorktree ? [worktreePath] : [...scoped].sort();
	}

	const allowedBinaryLiterals = policy.allowedBinaries
		.filter((bin) => bin.startsWith("/"))
		.map((bin) => normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(bin, "allowedBinaries entry")))
		.sort();

	const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
		input.explicitDenyReadPaths ?? input.policy?.denyReadPaths ?? [],
		worktreePath,
		homeDir,
	);
	const macosHomeRuntimeReadSubpaths = collectMacosHomeRuntimeReadSubpaths(homeDir, { isExplicitlyDeniedRead });
	const leafAppRuntimeReadSubpaths = collectLeafAppRuntimeReadSubpaths({
		env: input.env,
		hostEnv: input.hostEnv,
		execPath: input.processExecPath,
		argv1: input.processArgv1,
		homeDir,
		isExplicitlyDeniedRead,
	});
	const macosCliAppReadSubpaths = MACOS_CLI_APP_READ_SUBPATHS.filter((p) => !isExplicitlyDeniedRead(p));
	const targetBinReadOnly = input.targetBin
		? collectMacosTargetBinReadOnlyPaths(input.targetBin, { homeDir, isExplicitlyDeniedRead })
		: { subpaths: [], literals: [] };
	const readDenySubpathExemptions = buildMacosReadDenySubpathExemptions(homeDir, { isExplicitlyDeniedRead });

	const readSubpaths = [
		...new Set([
			...SYSTEM_READ_SUBPATHS,
			...macosCliAppReadSubpaths,
			...macosHomeRuntimeReadSubpaths,
			...leafAppRuntimeReadSubpaths,
			...targetBinReadOnly.subpaths,
			worktreePath,
			tempDir,
			...extraReadSubpaths,
		]),
	].sort();
	const readLiterals = [
		...new Set([
			...SYSTEM_READ_LITERALS,
			...allowedBinaryLiterals,
			...targetBinReadOnly.literals,
			...extraReadLiteralSet,
		]),
	].sort();
	const writeSubpaths = [...new Set([...worktreeWriteSubpaths, tempDir, ...sortedExtraWriteSubpaths])];
	const writeLiterals = ["/dev/null", ...sortedSocketLiterals.filter((p) => p !== "/dev/null")];

	return {
		policy,
		readSubpaths,
		readLiterals,
		writeSubpaths,
		writeLiterals,
		sortedSocketLiterals,
		readDeny,
		writeDeny,
		writeDenySubpathExemptions,
		readDenySubpathExemptions,
	};
}

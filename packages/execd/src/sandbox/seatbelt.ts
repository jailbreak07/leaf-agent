// Pure deterministic macOS Seatbelt (.sb / SBPL version 1) profile generator and
// `/usr/bin/sandbox-exec` command builder for `@leaf/execd`.
// Enforces default-deny posture, worktree+temp-only writes, explicit proxy socket literal writes,
// network policy gating, Scheme string injection rejection, and last-match-wins hard denies
// on all macOS protected paths and `@leaf/platform` canonical sensitive read/write patterns.

import path from "node:path";
import {
	createExplicitDenyReadMatcher,
	DEFAULT_SENSITIVE_WRITE_PATTERNS,
	isForbiddenWritableMountPath,
	PrivateFileError,
	SYSTEM_PROTECTED_ROOTS,
	writeAtomicPrivateFileSync,
} from "../../../platform/src/index.ts";
import { hasWritableScope, parseWriteScopeEntry, type ParsedWriteScopePattern } from "../worktree/scope.ts";
import { isForbiddenExtraWritablePath } from "./bwrap-masks.ts";
import {
	ALLOWED_SEATBELT_TEMP_PREFIXES,
	ASCII_CONTROL_RE,
	assertSafeAbsolutePosixPath,
	buildMacosReadDenySubpathExemptions,
	collectDenyEntryFilters,
	collectLeafAppRuntimeReadSubpaths,
	collectMacosHomeRuntimeReadSubpaths,
	collectMacosTargetBinReadOnlyPaths,
	DEFAULT_MAC_DENY_READ_PATHS,
	escapeSeatbeltString,
	expandAndValidatePath,
	extractOarTempFilePaths,
	formatDenyFilterLines,
	hasTraversalSegment,
	injectReadOnlyPathsIntoSeatbeltProfile,
	injectRoPathsIntoExistingSeatbelt,
	isPosixSubpath,
	MACOS_CLI_APP_READ_SUBPATHS,
	MACOS_PROTECTED_USER_PATHS,
	normalizeDarwinAliasPath,
	OAR_LAUNCHER_CTRL_DIR_PREFIX,
	resolveSeatbeltOutboundTcpTargets,
	SCHEME_FORBIDDEN_PATH_RE,
	SEATBELT_ALLOWED_MACH_SERVICES,
	SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
	SEATBELT_PROFILE_DIR_PREFIX,
	SeatbeltProfileError,
	SYSTEM_READ_LITERALS,
	SYSTEM_READ_SUBPATHS,
	type SeatbeltProfileErrorCode,
} from "./seatbelt-rules.ts";

export {
	DEFAULT_MAC_DENY_READ_PATHS,
	escapeSeatbeltString,
	extractOarTempFilePaths,
	injectReadOnlyPathsIntoSeatbeltProfile,
	injectRoPathsIntoExistingSeatbelt,
	MACOS_PROTECTED_USER_PATHS,
	SEATBELT_ALLOWED_MACH_SERVICES,
	SeatbeltProfileError,
	type SeatbeltProfileErrorCode,
};

export const SEATBELT_SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec" as const;
export const DEFAULT_SEATBELT_TEMP_DIR = "/private/tmp/leaf-sandbox";
export const SEATBELT_PROFILE_FILE_MODE = 0o600;

export interface SeatbeltPolicyConfig {
	readonly allowedWorktreeRoots?: readonly string[];
	readonly allowedBinaries?: readonly string[];
	readonly allowNetwork?: boolean;
	readonly allowedHosts?: readonly string[];
	readonly denyReadPaths?: readonly string[];
}

interface NormalizedSeatbeltPolicy {
	readonly allowedWorktreeRoots: readonly string[];
	readonly allowedBinaries: readonly string[];
	readonly allowNetwork: boolean;
	readonly allowedHosts: readonly string[];
	readonly denyReadPaths: readonly string[];
}

const BARE_BINARY_RE = /^[A-Za-z0-9._+-]+$/;
const HOST_PATTERN_RE =
	/^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)(?::(?:[1-9][0-9]{0,4}))?$/;
const OTHER_USER_TILDE_RE = /^~[^/\\]+(?:[/\\]|$)/;

function normalizeSeatbeltPolicy(raw: SeatbeltPolicyConfig | undefined): NormalizedSeatbeltPolicy {
	if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw))) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt policy must be an object");
	}
	const cfg = raw ?? {};
	if (cfg.allowNetwork !== undefined && typeof cfg.allowNetwork !== "boolean") {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt policy allowNetwork must be a boolean");
	}
	if (cfg.allowedWorktreeRoots !== undefined && !Array.isArray(cfg.allowedWorktreeRoots)) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt policy allowedWorktreeRoots must be an array");
	}
	const allowedWorktreeRoots = [
		...new Set(
			(cfg.allowedWorktreeRoots ?? []).map((entry) =>
				normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(entry, "allowedWorktreeRoots entry")),
			),
		),
	];

	if (cfg.allowedBinaries !== undefined && !Array.isArray(cfg.allowedBinaries)) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt policy allowedBinaries must be an array");
	}
	const allowedBinaries = [
		...new Set(
			(cfg.allowedBinaries ?? []).map((entry) => {
				if (typeof entry !== "string" || entry.length === 0 || ASCII_CONTROL_RE.test(entry) || /\s/.test(entry)) {
					throw new SeatbeltProfileError("INVALID_POLICY", `Invalid allowedBinaries entry: ${JSON.stringify(entry)}`);
				}
				if (entry.includes("\\") || hasTraversalSegment(entry)) {
					throw new SeatbeltProfileError(
						"INVALID_POLICY",
						`allowedBinaries entry contains traversal or backslash: ${JSON.stringify(entry)}`,
					);
				}
				if (entry.startsWith("/")) {
					return normalizeDarwinAliasPath(assertSafeAbsolutePosixPath(entry, "allowedBinaries entry"));
				}
				if (entry.includes("/") || entry === "." || entry === ".." || !BARE_BINARY_RE.test(entry)) {
					throw new SeatbeltProfileError(
						"INVALID_POLICY",
						`allowedBinaries entry must be canonical absolute path or bare name: ${JSON.stringify(entry)}`,
					);
				}
				return entry;
			}),
		),
	];

	if (cfg.allowedHosts !== undefined && !Array.isArray(cfg.allowedHosts)) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt policy allowedHosts must be an array");
	}
	const allowedHosts = [
		...new Set(
			(cfg.allowedHosts ?? []).map((entry) => {
				if (typeof entry !== "string" || entry.length === 0 || ASCII_CONTROL_RE.test(entry) || !HOST_PATTERN_RE.test(entry)) {
					throw new SeatbeltProfileError("INVALID_POLICY", `Invalid allowedHosts entry: ${JSON.stringify(entry)}`);
				}
				const portMatch = /:([0-9]+)$/.exec(entry);
				if (portMatch && !entry.endsWith("]")) {
					const port = Number(portMatch[1]);
					if (!Number.isInteger(port) || port < 1 || port > 65535) {
						throw new SeatbeltProfileError("INVALID_POLICY", `Invalid port in allowedHosts entry: ${JSON.stringify(entry)}`);
					}
				}
				return entry.toLowerCase();
			}),
		),
	];

	if (cfg.denyReadPaths !== undefined && !Array.isArray(cfg.denyReadPaths)) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt policy denyReadPaths must be an array");
	}
	const customDenyRead = (cfg.denyReadPaths ?? []).map((entry) => {
		if (typeof entry !== "string") {
			throw new SeatbeltProfileError("INVALID_POLICY", `denyReadPaths entry must be a string: ${JSON.stringify(entry)}`);
		}
		const trimmed = entry.trim();
		if (!trimmed || ASCII_CONTROL_RE.test(trimmed) || hasTraversalSegment(trimmed)) {
			throw new SeatbeltProfileError("INVALID_POLICY", `Invalid denyReadPaths entry: ${JSON.stringify(entry)}`);
		}
		if (OTHER_USER_TILDE_RE.test(trimmed)) {
			throw new SeatbeltProfileError("INVALID_POLICY", `Other-user tilde not allowed in denyReadPaths: ${JSON.stringify(entry)}`);
		}
		return trimmed;
	});

	return {
		allowedWorktreeRoots,
		allowedBinaries,
		allowNetwork: cfg.allowNetwork ?? false,
		allowedHosts,
		denyReadPaths: [...new Set([...DEFAULT_MAC_DENY_READ_PATHS, ...customDenyRead])],
	};
}

export interface GenerateSeatbeltProfileInput {
	readonly homeDir: string;
	readonly worktreePath: string;
	readonly policy?: SeatbeltPolicyConfig;
	readonly tempDir?: string;
	readonly extraReadPaths?: readonly string[];
	/**
	 * Optional read-only single-file literal paths (e.g. OAR temp configs/prompts).
	 * Emitted as `(literal "...")` inside `(allow file-read* ...)`.
	 */
	readonly extraReadLiterals?: readonly string[];
	/**
	 * Optional Unix domain socket paths (e.g. `LEAF_CTX_PROXY_SOCK`, `LEAF_BG_PROXY_SOCK`).
	 * Emitted as `(literal "...")` in BOTH `(allow file-read* ...)` and `(allow file-write* ...)`
	 * (macOS Seatbelt requires write permission on Unix sockets for `connect(2)`).
	 */
	readonly extraSocketPaths?: readonly string[];
	/**
	 * Optional write scope relative to `worktreePath` (mirrors `SandboxPolicy.writeScope`):
	 * - Omitted (`undefined`): allows writes anywhere inside `worktreePath` (default).
	 * - Empty array (`[]`): read-only worker — `worktreePath` is NOT writable.
	 * - Non-empty array: allows writes ONLY to matching subpaths strictly inside `worktreePath`
	 *   (or full `worktreePath` if `"."` is included). Blank entries grant no access.
	 */
	readonly writeScope?: readonly string[];
	/**
	 * Optional extra writable directories (e.g. isolated `seededHome.homeDir`).
	 * Added to both `file-read*` and `file-write*`. Refuses host `homeDir` and any overlap with `worktreePath`.
	 */
	readonly extraWritablePaths?: readonly string[];
	/**
	 * Optional policy `rwBinds` writable directories (e.g. `<workspace>/deliverables/<Ixxxx>`).
	 * Only permitted when `writeScope` is writable; allows valid non-sensitive external directories
	 * as well as strict subdirectories inside `worktreePath`, while fail-closed rejecting `worktreePath`
	 * itself, ancestors/parents, sensitive/denied paths, and read-only mode.
	 */
	readonly rwBindPaths?: readonly string[];
	/**
	 * Optional extra write-deny patterns/paths (e.g. `policy.denyWrite`, `.git/hooks`, `.git/config`).
	 * Placed in the final hard `(deny file-write* ...)` block (SBPL last-match-wins).
	 */
	readonly extraDenyWritePaths?: readonly string[];
	/**
	 * Optional per-invocation network toggle. Cannot escalate past `policy.allowNetwork`:
	 * effective outbound network is `policy.allowNetwork && (allowNetwork ?? true)`.
	 */
	readonly allowNetwork?: boolean;
	/**
	 * Local loopback egress proxy port used when `policy.allowNetwork` is `true` and
	 * `policy.allowedHosts` contains non-loopback hostnames. Apple `libsandbox` only
	 * permits `*` or `localhost` in `(remote tcp "<host>:<port>")`.
	 */
	readonly egressProxyPort?: number;
	/** Optional child environment for discovering active `Leaf Agent.app` bundled runtime paths. */
	readonly env?: NodeJS.ProcessEnv;
	/** Optional host environment for discovering active `Leaf Agent.app` bundled runtime paths. */
	readonly hostEnv?: NodeJS.ProcessEnv;
	/** Optional target binary (may be a symlink) whose bin dir, resolved package root, and interpreter dir are allowed strictly read-only. */
	readonly targetBin?: string;
	/** Optional `process.execPath` override for deterministic testing of `Leaf Agent.app` / AppTranslocation discovery. */
	readonly processExecPath?: string;
	/** Optional `process.argv[1]` override for deterministic testing of `Leaf Agent.app` / AppTranslocation discovery. */
	readonly processArgv1?: string;
	/** Optional explicit user/policy denyRead entries (without broad host defaults) so user denies still override runtime carveouts. */
	readonly explicitDenyReadPaths?: readonly string[];
}

export interface BuildSeatbeltExecArgsInput {
	readonly profilePath: string;
	readonly command: string;
	readonly args?: readonly string[];
	/**
	 * When `true`, enforces `platform === "darwin"` before returning exec args.
	 * Defaults to `false` so deterministic arg construction works on Linux in tests.
	 */
	readonly requireDarwin?: boolean;
	/** Optional platform override (defaults to `process.platform`). */
	readonly platform?: NodeJS.Platform;
}

export interface SeatbeltExecSpec {
	readonly bin: typeof SEATBELT_SANDBOX_EXEC_BIN;
	readonly args: readonly string[];
}

/**
 * Generates a deterministic macOS Seatbelt (SBPL `(version 1)`) sandbox profile.
 *
 * Security invariants:
 * - Starts with `(version 1)` and `(deny default)`.
 * - Validates `worktreePath` is inside `policy.allowedWorktreeRoots` (when configured) and never equals `homeDir`.
 * - Constrains `tempDir` under `/private/tmp/` or `/private/var/folders/` after Darwin alias normalization.
 * - Allows `file-write*` ONLY inside canonical `worktreePath`, designated `tempDir`, validated extra/rw dirs,
 *   explicit Unix proxy socket literals (`extraSocketPaths`), and `/dev/null`.
 * - Gates `network-outbound` by `policy.allowNetwork` and `policy.allowedHosts` (per-call `allowNetwork`
 *   may tighten to `false`, never escalate past `policy.allowNetwork = false`).
 * - Places hard `(deny file-read* ...)` and `(deny file-write* ...)` rules LAST (SBPL last-match-wins)
 *   for Keychains, Chrome, Safari, Messages, `.ssh`, `.aws`, `.gnupg`, `~/.leaf` (writes), and all `policy.denyReadPaths`.
 */
export function generateSeatbeltProfile(input: GenerateSeatbeltProfileInput): string {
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
		"~/.leaf",
		...SEATBELT_INTERNAL_PROFILE_DENY_PATTERNS,
		...(input.extraDenyWritePaths ?? []),
	]);
	const deniedSubpathsLower = [...new Set([...readDeny.subpaths, ...writeDeny.subpaths])].map((p) => p.toLowerCase());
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
	for (const rawExtraRw of input.extraWritablePaths ?? []) {
		const resolvedRw = normalizeDarwinAliasPath(
			expandAndValidatePath(rawExtraRw, homeDir, "extraWritablePaths entry"),
		);
		const resolvedLower = resolvedRw.toLowerCase();
		if (
			isForbiddenExtraWritablePath(resolvedRw, { hostHomeDir: homeDir }) ||
			resolvedRw.split("/").some((seg) => seg.startsWith(SEATBELT_PROFILE_DIR_PREFIX) || seg.startsWith(OAR_LAUNCHER_CTRL_DIR_PREFIX)) ||
			isPosixSubpath(resolvedLower, worktreeLower) ||
			isPosixSubpath(worktreeLower, resolvedLower) ||
			deniedSubpathsLower.some((denied) => isPosixSubpath(denied, resolvedLower))
		) {
			throw new SeatbeltProfileError(
				"INVALID_PATH",
				`extraWritablePaths entry is forbidden by sandbox policy: ${JSON.stringify(rawExtraRw)}`,
			);
		}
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

	const effectiveAllowNetwork = policy.allowNetwork && (input.allowNetwork ?? true);
	const hasUnrestrictedOutboundNetwork = effectiveAllowNetwork && policy.allowedHosts.length === 0;

	const lines: string[] = [
		"(version 1)",
		"(deny default)",
		";; Auto-generated deterministic macOS Seatbelt profile (@leaf/execd)",
		"",
		";; Process and runtime metadata baseline",
		"(allow process-exec)",
		"(allow process-fork)",
		"(allow signal (target self))",
		"(allow sysctl-read)",
		"(allow mach-lookup",
		...SEATBELT_ALLOWED_MACH_SERVICES.map((svc) => `  (global-name "${escapeSeatbeltString(svc)}")`),
		")",
		"(allow file-read-metadata)",
		"",
		";; Least-privilege file-read* allowances (system roots, worktree, tempDir, extraReadPaths)",
		"(allow file-read*",
		...readSubpaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
		...readLiterals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
		")",
		"",
		";; Strict worktree-only + designated tempDir file-write* confinement",
		'(deny file-write* (subpath "/"))',
		"(allow file-write*",
		...writeSubpaths.map((p) => `  (subpath "${escapeSeatbeltString(p)}")`),
		...writeLiterals.map((p) => `  (literal "${escapeSeatbeltString(p)}")`),
		")",
		"",
		";; Network egress policy",
		"(deny network*)",
		"(deny network-outbound)",
	];

	if (effectiveAllowNetwork) {
		if (policy.allowedHosts.length === 0) {
			lines.push("(allow network-outbound)");
		} else {
			const outbound = resolveSeatbeltOutboundTcpTargets(policy.allowedHosts, input.egressProxyPort);
			if (outbound.allowed) {
				lines.push("(allow network-outbound");
				for (const target of outbound.targets) {
					lines.push(`  (remote tcp "${escapeSeatbeltString(target)}")`);
				}
				lines.push(")");
			} else {
				lines.push(";; Outbound network denied (fail-closed): non-loopback allowedHosts require egressProxyPort");
			}
		}
	}

	if (!hasUnrestrictedOutboundNetwork && sortedSocketLiterals.length > 0) {
		lines.push("(allow network-outbound");
		for (const sock of sortedSocketLiterals) {
			lines.push(`  (literal "${escapeSeatbeltString(sock)}")`);
		}
		lines.push(")");
	}

	const readDenyFilters = formatDenyFilterLines(readDeny, {
		subpathExemptions: readDenySubpathExemptions,
	});
	const writeDenyFilters = formatDenyFilterLines(writeDeny);

	lines.push(
		"",
		";; Hard-deny protected macOS user data and canonical sensitive paths (last-match-wins)",
		"(deny file-read*",
		...readDenyFilters,
		")",
		"(deny file-write*",
		...writeDenyFilters,
		")",
		"",
	);

	return lines.join("\n");
}

/** Guard enforcing that actual `/usr/bin/sandbox-exec` execution only runs on macOS (`darwin`). */
export function assertSeatbeltExecutionSupported(platform: NodeJS.Platform = process.platform): void {
	if (platform !== "darwin") {
		throw new SeatbeltProfileError(
			"UNSUPPORTED_PLATFORM",
			`macOS Seatbelt (/usr/bin/sandbox-exec) execution requires darwin (current platform: ${platform})`,
		);
	}
}

/**
 * Deterministically builds `/usr/bin/sandbox-exec` argv (`['-f', profilePath, '--', command, ...args]`).
 * Rejects path traversal, NUL bytes, and Scheme/control characters in `profilePath` and `command`.
 */
export function buildSeatbeltExecArgs(input: BuildSeatbeltExecArgsInput): SeatbeltExecSpec {
	if (input.requireDarwin === true) {
		assertSeatbeltExecutionSupported(input.platform);
	}

	const safeProfilePath = assertSafeAbsolutePosixPath(input.profilePath, "profilePath");

	if (typeof input.command !== "string" || input.command.trim().length === 0) {
		throw new SeatbeltProfileError("INVALID_COMMAND", "Seatbelt command must be a non-empty string");
	}
	if (SCHEME_FORBIDDEN_PATH_RE.test(input.command) || hasTraversalSegment(input.command)) {
		throw new SeatbeltProfileError(
			"INVALID_COMMAND",
			`Seatbelt command contains forbidden control/Scheme characters or '..' traversal: ${JSON.stringify(input.command)}`,
		);
	}

	const args: string[] = [];
	for (const arg of input.args ?? []) {
		if (typeof arg !== "string" || arg.includes("\0")) {
			throw new SeatbeltProfileError("INVALID_COMMAND", "Seatbelt command args must be strings without NUL bytes");
		}
		args.push(arg);
	}

	return {
		bin: SEATBELT_SANDBOX_EXEC_BIN,
		args: ["-f", safeProfilePath, "--", input.command, ...args],
	};
}

/** Atomically writes a generated `.sb` profile file with `0600` permissions (refusing symlinks and traversal). */
export function writeSeatbeltProfileFile(profilePath: string, profileContent: string): string {
	const safeProfilePath = assertSafeAbsolutePosixPath(profilePath, "profilePath");
	if (typeof profileContent !== "string" || !profileContent.includes("(version 1)")) {
		throw new SeatbeltProfileError("INVALID_POLICY", "Seatbelt profile content must include (version 1)");
	}
	try {
		writeAtomicPrivateFileSync(safeProfilePath, profileContent, {
			mode: SEATBELT_PROFILE_FILE_MODE,
			dirMode: 0o700,
			ensureDir: true,
			fsyncParentDir: true,
		});
	} catch (err: unknown) {
		if (err instanceof PrivateFileError && (err.code === "SYMLINK" || err.code === "NON_REGULAR")) {
			throw new SeatbeltProfileError("INVALID_PATH", `Refusing to overwrite symlinked Seatbelt profile: ${safeProfilePath}`);
		}
		const msg = err instanceof Error ? err.message : String(err);
		throw new SeatbeltProfileError("IO_ERROR", `Failed to write Seatbelt profile atomically: ${msg}`);
	}

	return safeProfilePath;
}

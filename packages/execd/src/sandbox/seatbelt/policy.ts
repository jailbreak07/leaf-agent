import {
	ASCII_CONTROL_RE,
	assertSafeAbsolutePosixPath,
	DEFAULT_MAC_DENY_READ_PATHS,
	hasTraversalSegment,
	normalizeDarwinAliasPath,
	SeatbeltProfileError,
} from "../seatbelt-rules.ts";

export const DEFAULT_SEATBELT_TEMP_DIR = "/private/tmp/leaf-sandbox";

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

export function normalizeSeatbeltPolicy(raw: SeatbeltPolicyConfig | undefined): NormalizedSeatbeltPolicy {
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
	readonly seededHomeDir?: string;
	/**
	 * Optional policy `rwBinds` writable directories (e.g. `<workspace>/deliverables/<task>`).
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

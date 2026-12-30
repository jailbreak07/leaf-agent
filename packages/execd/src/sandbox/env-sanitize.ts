// Lightweight process/policy containment helpers: child env sanitization, proxy env builders,
// deny-path constants, glob helpers, and dynamic localhost port allocation.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
	CLAUDE_PARENT_SESSION_MARKER_KEYS,
	DEFAULT_SENSITIVE_READ_PATTERNS,
	DEFAULT_SENSITIVE_WRITE_PATTERNS,
	globPatternToRegex,
	isLocalCliProviderEnvKey,
} from "../../../platform/src/index.ts";

/**
 * Runtime containment mode parsed from `LEAF_SANDBOX_MODE`:
 * - `"strict"`: fail-closed native OS sandbox (`bwrap` on Linux, `seatbelt` on macOS).
 * - `"lightweight"`: process/policy containment without kernel OS sandbox (`sandboxed: false`).
 * - `"local"`: local host execution mode (`sandboxed: false`).
 */
export type SandboxMode = "lightweight" | "strict" | "local";

export const DEFAULT_DENY_READ = DEFAULT_SENSITIVE_READ_PATTERNS;
export const DEFAULT_DENY_WRITE = DEFAULT_SENSITIVE_WRITE_PATTERNS;
export const LINUX_SENSITIVE_REL_PATHS = [
	".git", ".git/hooks", ".gitconfig", ".gitmodules", ".bashrc", ".bash_profile",
	".zshrc", ".zprofile", ".profile", ".ripgreprc", ".mcp.json",
	".claude/commands", ".claude/agents", ".vscode", ".idea", ".env",
] as const;

/**
 * Compatibility no-op retained for callers/tests outside `@leaf/execd`.
 * `LEAF_SANDBOX_MODE="strict"` is an active first-class fail-closed OS sandbox mode
 * and MUST NOT emit a deprecation warning telling operators to downgrade to `"lightweight"`.
 */
export function resetStrictSandboxModeWarningForTest(): void {
	// No-op: strict mode is active and never emits deprecation warnings.
}

/**
 * Compatibility no-op retained for callers outside `@leaf/execd`.
 * Always returns `false` without emitting any warning because `LEAF_SANDBOX_MODE="strict"`
 * enables real fail-closed OS sandboxing (`StrictSandboxDriver`), not a deprecated alias.
 */
export function warnStrictSandboxModeDeprecatedOnce(
	_onWarn?: (message: string) => void,
): boolean {
	return false;
}

export function parseSandboxModeEnv(
	env: NodeJS.ProcessEnv = process.env,
	_onWarn?: (message: string) => void,
): SandboxMode {
	const raw = env.LEAF_SANDBOX_MODE?.trim().toLowerCase();
	if (!raw) return "lightweight";
	if (raw === "lightweight" || raw === "local" || raw === "strict") return raw;
	throw new Error(`Invalid LEAF_SANDBOX_MODE=${JSON.stringify(env.LEAF_SANDBOX_MODE)} (expected lightweight|strict|local)`);
}

export function parseSandboxDenyReadEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env.LEAF_SANDBOX_DENY_READ?.trim();
	return raw ? [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))] : [];
}

/**
 * Parses `LEAF_SANDBOX_ALLOW_NETWORK` (default `false` — fail-closed network isolation in `strict` mode).
 * Only explicit `"1"` or `"true"` (case-insensitive) opts into allowing network egress.
 */
export function parseSandboxAllowNetworkEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.LEAF_SANDBOX_ALLOW_NETWORK?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

/**
 * Resolves effective network egress permission for `strict` OS sandboxes (`bwrap` / Seatbelt).
 * Default is fail-closed (`false`). Explicit `false` on either `policyAllowNetwork` or
 * `allowNetwork` always blocks network and cannot be escalated by the other flag or host env.
 * `LEAF_SANDBOX_ALLOW_NETWORK` is read strictly from trusted `hostEnv`, never child `env`.
 */
export function resolveStrictAllowNetwork(opts: {
	readonly allowNetwork?: boolean;
	readonly policyAllowNetwork?: boolean;
	readonly hostEnv?: NodeJS.ProcessEnv;
}): boolean {
	if (opts.policyAllowNetwork === false || opts.allowNetwork === false) return false;
	if (opts.allowNetwork === true || opts.policyAllowNetwork === true) return true;
	return opts.hostEnv ? parseSandboxAllowNetworkEnv(opts.hostEnv) : false;
}

export const containsGlobChars = (pattern: string): boolean => /[*?]/.test(pattern);

export { globPatternToRegex };

const BASE_ENV_ALLOWLIST = new Set([
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TZ", "TMPDIR", "TEMP", "TMP",
	"PWD", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV", "NODE_OPTIONS",
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"GIT_TERMINAL_PROMPT", "GIT_ASKPASS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
	"GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
	"CODEX_HOME", "CLAUDE_CONFIG_DIR",
	"NPM_CONFIG_CACHE", "PIP_CACHE_DIR", "UV_CACHE_DIR", "GOCACHE",
	"LEAF_NODE_BIN", "LEAF_CTX_PROXY_SOCK", "LEAF_STATE_DB", "LEAF_TRACES_DIR",
	"LEAF_UPLOADS_DIR", "LEAF_ATTACHMENTS_DIR", "LEAF_GATEWAY_URL",
	"LEAF_ACTOR_ID", "LEAF_TURN_ID", "LEAF_LEASE_EPOCH", "LEAF_PROJECT_ID", "LEAF_SANDBOX_ROOT", "LEAF_SANDBOX_MODE",
	"LEAF_WORKTREE_ROOT", "LEAF_DELIVERABLES_DIR", "LEAF_DATA_DIR", "LEAF_PROCESS_MODEL", "LEAF_BUILD_ID",
	"LEAF_CODEX_DISABLE_WORKSPACE_NETWORK",
	// Windows non-secret base system environment variables (required for Winsock, Named Pipes, PowerShell/cmd):
	"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
	"PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
	"PROGRAMW6432", "COMMONPROGRAMW6432", "HOMEDRIVE", "HOMEPATH", "OS",
	"NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "COMPUTERNAME", "USERNAME", "PUBLIC", "PSMODULEPATH",
]);

const NON_STRICT_ALLOWED_LEAF_KEYS = new Set([
	...BASE_ENV_ALLOWLIST,
	"LEAF_WORKTREE_BASE_DIR",
	"LEAF_CONFIG_DIR",
	"LEAF_MODE",
]);

const FORBIDDEN_SECRET_EXACT = new Set([
	"OPENAI_API_KEY", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
	"DEEPSEEK_API_KEY", "KIMI_API_KEY", "MOONSHOT_API_KEY", "OPENROUTER_API_KEY", "WINDSURF_API_KEY",
	"LEAF_AUTH_PASSPHRASE", "LEAF_AUTH_TOKEN", "LEAF_EXECD_AUTH_TOKEN", "LEAF_KERNEL_AUTH_TOKEN",
	"LEAF_EDITOR_TOKEN", "LEAF_SESSION_SECRET", "LEAF_ROOT_TOKEN_SECRET",
	"LEAF_FEISHU_APP_SECRET", "LEAF_FEISHU_APP_ID", "LEAF_FEISHU_ENCRYPT_KEY",
	"LEAF_FEISHU_VERIFICATION_TOKEN", "LARKSUITE_CLI_APP_SECRET", "LARKSUITE_CLI_APP_ID",
	"LEAF_OPENAI_KEYS", "LEAF_ANTHROPIC_KEYS", "LEAF_GEMINI_KEYS", "LEAF_CUSTOM_KEYS",
	"LEAF_PROVIDER_KEYS_FILE", "LEAF_CONTAINER_ISOLATED", "AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "FORGEJO_TOKEN",
]);

const FORBIDDEN_SECRET_PREFIXES = [
	"LEAF_FEISHU_", "LARKSUITE_", "LEAF_AUTH_", "LEAF_EDITOR_", "LEAF_EXECD_AUTH_", "LEAF_KERNEL_AUTH_",
	"LEAF_DAEMON_", "LEAF_INTERNAL_",
] as const;
const FORBIDDEN_DELEGATE_SENSITIVE_RE = /^LEAF_DELEGATE_[A-Z0-9_]+_(?:ACCOUNTS_JSON|UPSTREAM_PROXY_URL|SEED_HOME)$/i;
const FORBIDDEN_NESTED_EXACT: ReadonlySet<string> = CLAUDE_PARENT_SESSION_MARKER_KEYS;
const FORBIDDEN_NESTED_PREFIXES = [] as const;
const FORBIDDEN_SECRET_RE = /(?:^|_)(?:KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSPHRASES?|CREDENTIALS?)(?:_|$)/i;
const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);

export const DELEGATE_AUTH_KEYS: ReadonlySet<string> = new Set([
	"OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "GEMINI_API_KEY", "GEMINI_BASE_URL", "GOOGLE_API_KEY",
	"OPENROUTER_API_KEY", "KIMI_API_KEY", "MOONSHOT_API_KEY", "DEEPSEEK_API_KEY", "WINDSURF_API_KEY",
]);

export interface SanitizeSandboxEnvOptions {
	allowDelegateAuthEnv?: boolean;
	delegateAuthEnv?: Readonly<Record<string, string>>;
	scrubEnvKeys?: readonly string[];
	scrubEnvPrefixes?: readonly string[];
	/** When true, enforces the narrow `BASE_ENV_ALLOWLIST` for strict OS sandboxes (bwrap/Seatbelt). */
	strict?: boolean;
}

const SAFE_GIT_PATH_KEYS = new Set(["GIT_ASKPASS", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]);
const SENSITIVE_GIT_PATH_RE = /(?:^|[\\/])(?:\.git-credentials|\.netrc|\.npmrc|\.pypirc|\.env(?:\..+)?|.*\.pem|.*\.key)$/i;

/** Validates that a URL env value (e.g. LEAF_GATEWAY_URL) is http(s) with no embedded credentials or query secrets. */
function sanitizeSafeHttpUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
		return trimmed;
	} catch {
		return null;
	}
}

/** Validates that a host-configured git helper/config path is non-secret and free of shell/control characters. */
function sanitizeSafeGitPath(key: string, raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
	if (key === "GIT_ASKPASS" && /[;&|`$<>]/.test(trimmed)) return null;
	if (SENSITIVE_GIT_PATH_RE.test(trimmed)) return null;
	return trimmed;
}

const isAllowedBaseKey = (k: string): boolean => {
	const u = k.toUpperCase();
	return BASE_ENV_ALLOWLIST.has(u) || u.startsWith("LC_") || u.startsWith("XDG_");
};

function isForbiddenSecretKey(k: string): boolean {
	const u = k.toUpperCase();
	return (
		FORBIDDEN_SECRET_EXACT.has(u) ||
		FORBIDDEN_SECRET_PREFIXES.some((p) => u.startsWith(p)) ||
		FORBIDDEN_SECRET_RE.test(u) ||
		FORBIDDEN_DELEGATE_SENSITIVE_RE.test(u)
	);
}

function isForbiddenNestedKey(k: string): boolean {
	const u = k.toUpperCase();
	return (
		FORBIDDEN_NESTED_EXACT.has(u) ||
		(u.startsWith("CLAUDE_CODE_") && !isLocalCliProviderEnvKey(u)) ||
		FORBIDDEN_NESTED_PREFIXES.some((p) => u.startsWith(p))
	);
}

const parseUpperCsv = (raw: string | undefined): string[] =>
	raw?.trim() ? [...new Set(raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))] : [];

/** Builds standard uppercase + lowercase proxy env vars from an upstream proxy URL. */
export function buildProxyEnv(upstreamProxyUrl?: string, noProxy?: string): Record<string, string> {
	const out: Record<string, string> = {};
	const trimmed = upstreamProxyUrl?.trim();
	if (trimmed) {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error(`Invalid upstreamProxyUrl: ${JSON.stringify(upstreamProxyUrl)}`);
		}
		if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
			throw new Error(`Unsupported proxy protocol "${parsed.protocol}" in upstreamProxyUrl`);
		}
		out.HTTP_PROXY = out.HTTPS_PROXY = out.ALL_PROXY = trimmed;
		out.http_proxy = out.https_proxy = out.all_proxy = trimmed;
	}
	if (noProxy !== undefined) {
		out.NO_PROXY = out.no_proxy = noProxy;
	} else if (trimmed) {
		out.NO_PROXY = out.no_proxy = "127.0.0.1,localhost";
	}
	return out;
}

const DUAL_CASE_PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv | undefined, targetUpper: string): string | undefined {
	if (!env) return undefined;
	for (const [k, v] of Object.entries(env)) {
		if (k.toUpperCase() === targetUpper && v !== undefined) return v;
	}
	return undefined;
}

/** Strips all secret/token/key env vars while passing allowlisted base + proxy env vars cleanly. */
export function sanitizeSandboxChildEnv(
	baseEnv: NodeJS.ProcessEnv,
	extraEnv?: NodeJS.ProcessEnv,
	opts?: SanitizeSandboxEnvOptions,
): NodeJS.ProcessEnv {
	const scrubKeys = new Set([
		...parseUpperCsv(
			readEnvCaseInsensitive(baseEnv, "LEAF_SANDBOX_SCRUB_ENV_KEYS") ?? process.env.LEAF_SANDBOX_SCRUB_ENV_KEYS,
		),
		...(opts?.scrubEnvKeys ?? []).map((k) => k.trim().toUpperCase()).filter(Boolean),
	]);
	const scrubPrefixes = [
		...new Set([
			...parseUpperCsv(
				readEnvCaseInsensitive(baseEnv, "LEAF_SANDBOX_SCRUB_ENV_PREFIXES") ??
					process.env.LEAF_SANDBOX_SCRUB_ENV_PREFIXES,
			),
			...(opts?.scrubEnvPrefixes ?? []).map((p) => p.trim().toUpperCase()).filter(Boolean),
		]),
	];
	const isScrubbed = (k: string): boolean => {
		const u = k.toUpperCase();
		return scrubKeys.has(u) || scrubPrefixes.some((p) => u.startsWith(p));
	};

	const hasCtxProxy = Boolean(readEnvCaseInsensitive(extraEnv, "LEAF_CTX_PROXY_SOCK")?.trim());
	const out: NodeJS.ProcessEnv = {};
	const upperToKeys = new Map<string, Set<string>>();
	const proxyTouchedBySource: Record<"base" | "extra", Set<string>> = {
		base: new Set<string>(),
		extra: new Set<string>(),
	};
	const setDeduped = (k: string, v: string, source: "base" | "extra" | "delegate"): void => {
		const upper = k.toUpperCase();
		const isDualCaseProxy =
			(source === "base" || source === "extra") &&
			DUAL_CASE_PROXY_KEYS.has(upper) &&
			(k === upper || k === upper.toLowerCase());
		const allowDualProxyPair = isDualCaseProxy && proxyTouchedBySource[source].has(upper);
		if (!allowDualProxyPair) {
			const existing = upperToKeys.get(upper);
			if (existing) {
				for (const prevKey of existing) delete out[prevKey];
				existing.clear();
			}
		}
		if (isDualCaseProxy) {
			proxyTouchedBySource[source].add(upper);
		}
		let bucket = upperToKeys.get(upper);
		if (!bucket) {
			bucket = new Set<string>();
			upperToKeys.set(upper, bucket);
		}
		bucket.add(k);
		out[k] = v;
	};
	const assignSafe = (k: string, v: string, source: "base" | "extra"): void => {
		const upper = k.toUpperCase();
		if (upper === "LEAF_GATEWAY_URL") {
			const safeUrl = sanitizeSafeHttpUrl(v);
			if (safeUrl) setDeduped(k, safeUrl, source);
			return;
		}
		if (SAFE_GIT_PATH_KEYS.has(upper)) {
			const safePath = sanitizeSafeGitPath(upper, v);
			if (safePath) setDeduped(k, safePath, source);
			return;
		}
		setDeduped(k, v, source);
	};
	const strictMode =
		opts?.strict ??
		((readEnvCaseInsensitive(extraEnv, "LEAF_SANDBOX_MODE") ??
			readEnvCaseInsensitive(baseEnv, "LEAF_SANDBOX_MODE"))?.trim().toLowerCase() === "strict");
	for (const [k, v] of Object.entries(baseEnv)) {
		const upper = k.toUpperCase();
		if (v === undefined || upper === "LEAF_ROOT_TOKEN" || upper === "LEAF_KERNEL_SOCK" || upper === "LEAF_KERNEL_AUTH_TOKEN") continue;
		if (isScrubbed(k) || isForbiddenSecretKey(k) || isForbiddenNestedKey(k)) continue;
		if (strictMode) {
			if (!isAllowedBaseKey(k)) continue;
		} else if (upper.startsWith("LEAF_") && !NON_STRICT_ALLOWED_LEAF_KEYS.has(upper)) {
			continue;
		}
		assignSafe(k, v, "base");
	}
	for (const [k, v] of Object.entries(extraEnv ?? {})) {
		const upper = k.toUpperCase();
		if (v === undefined || isScrubbed(k) || isForbiddenNestedKey(k)) continue;
		if (upper === "LEAF_KERNEL_AUTH_TOKEN") continue;
		if (hasCtxProxy && upper === "LEAF_KERNEL_SOCK") continue;
		if (upper === "LEAF_ROOT_TOKEN") { if (v.trim()) setDeduped(k, v, "extra"); continue; }
		if (isForbiddenSecretKey(k)) {
			if (opts?.allowDelegateAuthEnv && DELEGATE_AUTH_KEYS.has(upper) && v.trim()) setDeduped(k, v, "extra");
			continue;
		}
		assignSafe(k, v, "extra");
	}
	for (const [k, v] of Object.entries(opts?.delegateAuthEnv ?? {})) {
		if (typeof v === "string" && v.trim() && !isScrubbed(k) && DELEGATE_AUTH_KEYS.has(k.toUpperCase())) {
			setDeduped(k, v, "delegate");
		}
	}
	const gitPromptVal = readEnvCaseInsensitive(out, "GIT_TERMINAL_PROMPT");
	if (Object.keys(baseEnv).length > 0 && !gitPromptVal?.trim()) {
		setDeduped("GIT_TERMINAL_PROMPT", "0", "extra");
	}
	return out;
}

const WORKER_TMP_SUBDIR_RE = /\/leaf-workers(?:-[^/]+)?(?:\/|$)/i;

function isAccessibleWritableDir(dirPath: string): boolean {
	try {
		const st = fs.statSync(dirPath);
		if (!st.isDirectory()) return false;
		if (process.platform !== "win32" && typeof process.getuid === "function") {
			const uid = process.getuid();
			if (st.uid === uid && (st.mode & 0o700) !== 0o700) return false;
		}
		fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolves and ensures a per-UID, per-actor 0700 temporary directory owned by the current execd
 * process user so spawned workers never inherit an inaccessible cross-UID `TMPDIR`
 * (e.g. another service user's 0700 `/tmp/leaf-workers/worker-*` dir that breaks Linux sandboxes).
 */
export function resolveExecdWorkerTmpDir(
	actorId: string,
	opts: { baseEnv?: NodeJS.ProcessEnv; ensureDir?: boolean } = {},
): string {
	const baseEnv = opts.baseEnv ?? process.env;
	const trimmed = actorId.trim() || "worker";
	const safeBase = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
	const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
	const seg = safeBase === trimmed && trimmed.length <= 48 ? `worker-${safeBase}` : `worker-${safeBase}-${hash}`;
	const workersDirName = typeof process.getuid === "function" ? `leaf-workers-${process.getuid()}` : "leaf-workers";
	const explicitRoot = baseEnv.LEAF_WORKER_TMP_ROOT?.trim();
	const candidates: string[] = [];
	if (explicitRoot) {
		candidates.push(path.join(path.resolve(explicitRoot), seg));
	}
	const envTmp = baseEnv.TMPDIR?.trim();
	if (envTmp && !WORKER_TMP_SUBDIR_RE.test(envTmp.replaceAll("\\", "/"))) {
		const resolvedEnvTmp = path.resolve(envTmp);
		if (isAccessibleWritableDir(resolvedEnvTmp)) {
			candidates.push(path.join(resolvedEnvTmp, workersDirName, seg));
		}
	}
	const osTmp = os.tmpdir();
	if (osTmp && !WORKER_TMP_SUBDIR_RE.test(osTmp.replaceAll("\\", "/"))) {
		const resolvedOsTmp = path.resolve(osTmp);
		if (isAccessibleWritableDir(resolvedOsTmp)) {
			candidates.push(path.join(resolvedOsTmp, workersDirName, seg));
		}
	}
	if (process.platform !== "win32" && isAccessibleWritableDir("/tmp")) {
		candidates.push(path.join("/tmp", workersDirName, seg));
	}
	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		if (opts.ensureDir === false) return candidate;
		try {
			fs.mkdirSync(candidate, { recursive: true, mode: 0o700 });
			if (isAccessibleWritableDir(candidate)) return candidate;
		} catch {
			// Fall through to next candidate root
		}
	}
	return process.platform !== "win32" && isAccessibleWritableDir("/tmp") ? "/tmp" : os.tmpdir();
}

function workerTmpSegment(actorId: string): string {
	const trimmed = actorId.trim() || "worker";
	const safeBase = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
	const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
	return safeBase === trimmed && trimmed.length <= 48 ? `worker-${safeBase}` : `worker-${safeBase}-${hash}`;
}

/**
 * Removes a terminal actor's private temporary directory after all of its
 * delegates and background tasks have drained. The path is accepted only when
 * it is the expected direct child of a managed per-UID worker root. Symlinked
 * roots and actor directories are rejected so cleanup cannot escape the root.
 */
export async function removeExecdWorkerTmpDir(
	actorId: string,
	opts: { baseEnv?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
	const candidate = resolveExecdWorkerTmpDir(actorId, { baseEnv: opts.baseEnv, ensureDir: false });
	const parent = path.dirname(candidate);
	const explicitRoot = opts.baseEnv?.LEAF_WORKER_TMP_ROOT?.trim();
	const managedRoot = explicitRoot ? path.resolve(explicitRoot) : null;
	if (managedRoot ? parent !== managedRoot : !/^leaf-workers(?:-\d+)?$/.test(path.basename(parent))) return false;
	if (path.basename(candidate) !== workerTmpSegment(actorId)) return false;
	try {
		const parentStat = await fsp.lstat(parent);
		const candidateStat = await fsp.lstat(candidate);
		if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return false;
		if (!candidateStat.isDirectory() || candidateStat.isSymbolicLink()) return false;
		await fsp.rm(candidate, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
		return true;
	} catch {
		return false;
	}
}

/**
 * Ensures `TMPDIR` / `TEMP` / `TMP` in a child environment point to a directory readable, writable,
 * and traversable by the current executing UID, rebinding inaccessible/missing paths to an
 * execd-owned per-UID worker tmpdir.
 */
export function ensureAccessibleChildTmpEnv(
	targetEnv: NodeJS.ProcessEnv,
	opts: { actorId?: string; baseEnv?: NodeJS.ProcessEnv; allocateWhenMissing?: boolean } = {},
): NodeJS.ProcessEnv {
	const rawTmpDir = targetEnv.TMPDIR?.trim();
	const resolvedTmpDir = rawTmpDir ? path.resolve(rawTmpDir) : "";
	if (resolvedTmpDir && isAccessibleWritableDir(resolvedTmpDir)) {
		for (const k of ["TEMP", "TMP"] as const) {
			const val = targetEnv[k]?.trim();
			if (!val || !isAccessibleWritableDir(path.resolve(val))) {
				targetEnv[k] = resolvedTmpDir;
			}
		}
		return targetEnv;
	}
	const actorId = opts.actorId?.trim() || targetEnv.LEAF_ACTOR_ID?.trim() || "worker";
	if (!rawTmpDir && !opts.allocateWhenMissing) {
		let fallback: string | null = null;
		for (const k of ["TEMP", "TMP"] as const) {
			const val = targetEnv[k]?.trim();
			if (val && !isAccessibleWritableDir(path.resolve(val))) {
				fallback ??= resolveExecdWorkerTmpDir(actorId, { baseEnv: opts.baseEnv });
				targetEnv[k] = fallback;
			}
		}
		return targetEnv;
	}
	const workerTmpDir = resolveExecdWorkerTmpDir(actorId, { baseEnv: opts.baseEnv });
	targetEnv.TMPDIR = workerTmpDir;
	targetEnv.TEMP = workerTmpDir;
	targetEnv.TMP = workerTmpDir;
	return targetEnv;
}

/** Allocates a free ephemeral localhost TCP port by binding `host:0` and cleanly releasing it. */
export function allocateDynamicPort(host = "127.0.0.1"): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.once("error", reject);
		server.listen(0, host, () => {
			const addr = server.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			server.close((err) => {
				if (err) reject(err);
				else if (port > 0) resolve(port);
				else reject(new Error(`Failed to allocate ephemeral port on ${host}`));
			});
		});
	});
}

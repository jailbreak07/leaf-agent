import os from "node:os";
import path from "node:path";
import {
	DEFAULT_SENSITIVE_READ_PATTERNS,
	globPatternToRegex,
	isForbiddenUploadRootPath,
} from "../../../../platform/src/index.ts";
import { isContainedRelativePath } from "../scope.ts";

const BENIGN_ENV_TEMPLATE_RE = /^\.env(?:\.[^/\\]+)?\.(?:example|sample|template|schema)$/i;
const EXTRA_WORKTREE_SECRET_PATTERNS = [
	"**/*.jks",
	"**/*.keystore",
	"**/id_rsa*",
	"**/id_ed25519*",
	"**/id_ecdsa*",
	"**/*service-account*.json",
	"**/*service_account*.json",
] as const;

const WORKTREE_SENSITIVE_REGEXES: readonly RegExp[] = [
	...DEFAULT_SENSITIVE_READ_PATTERNS.filter((p) => !p.startsWith("~/") && p !== "~"),
	...EXTRA_WORKTREE_SECRET_PATTERNS,
].map((pattern) => globPatternToRegex(pattern, { caseInsensitive: true }));

const HOME_SENSITIVE_SUBPATHS: readonly string[] = DEFAULT_SENSITIVE_READ_PATTERNS
	.filter((p) => p.startsWith("~/"))
	.map((p) => p.slice(2).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase())
	.filter(Boolean);

const FORBIDDEN_EXTERNAL_SYMLINK_ROOTS = [
	"/etc",
	"/private/etc",
	"/proc",
	"/sys",
	"/run",
	"/var/run",
] as const;

const ROOT_HOME_SAFE_TOOLCHAIN_PREFIXES = [
	"/root/.local/",
	"/root/.pyenv/",
	"/root/.asdf/",
	"/root/.cargo/",
	"/root/.rustup/",
	"/root/.cache/",
] as const;

/**
 * Classifies a single path segment (file or directory basename) as a sensitive secret
 * using the canonical `@leaf/platform` sensitive-read patterns (`DEFAULT_SENSITIVE_READ_PATTERNS`)
 * plus keystore/SSH/service-account patterns, while preserving benign tracked dotfiles/dotdirs
 * (`.gitignore`, `.github`, `.eslintrc*`, `.prettierrc*`, `.editorconfig`, `.nvmrc`,
 * `.node-version`, `.vscode`, `.env.example`, `.env.sample`, `.env.template`, `.env.schema`).
 */
export function isSensitiveWorktreeSegment(name: string): boolean {
	if (!name || name === "." || name === ".." || name === ".git") return false;
	if (BENIGN_ENV_TEMPLATE_RE.test(name)) return false;
	// Match both as a leaf file (`name`) and as a directory prefix (`name/_`) so `**/secrets/**` and `**/.aws/**` exclude the directory itself.
	const asDirProbe = `${name}/_`;
	return WORKTREE_SENSITIVE_REGEXES.some((re) => re.test(name) || re.test(asDirProbe));
}

export function isSensitiveWorktreeEntry(entryPath: string, sourceDir: string): boolean {
	const rel = path.relative(path.resolve(sourceDir), path.resolve(entryPath));
	if (!rel || !isContainedRelativePath(rel)) {
		return isSensitiveWorktreeSegment(path.basename(entryPath));
	}
	const segments = rel.split(/[\\/]+/).filter(Boolean);
	return segments.some((seg) => isSensitiveWorktreeSegment(seg));
}

export function isAllowedExternalVenvLinkLocation(relInDir: string): boolean {
	const normalized = relInDir.replace(/\\/g, "/");
	if (!normalized || normalized.startsWith("/") || normalized.includes("..")) return false;
	if (normalized === ".Python") return true;
	const firstSlash = normalized.indexOf("/");
	if (firstSlash <= 0) return false;
	const top = normalized.slice(0, firstSlash);
	return top === "bin" || top === "Scripts" || top === "lib" || top === "lib64" || top === "include";
}

export function isSensitiveExternalSymlinkTarget(targetPath: string): boolean {
	const resolved = path.resolve(targetPath);
	const posix = resolved.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
	const lower = posix.toLowerCase();

	for (const root of FORBIDDEN_EXTERNAL_SYMLINK_ROOTS) {
		if (lower === root || lower.startsWith(`${root}/`)) return true;
	}
	if (lower === "/root" || lower.startsWith("/root/")) {
		const isRootUserHome = path.resolve(os.homedir()).replace(/\\/g, "/") === "/root";
		if (!isRootUserHome || !ROOT_HOME_SAFE_TOOLCHAIN_PREFIXES.some((p) => lower.startsWith(p))) {
			return true;
		}
	}
	if (!lower.startsWith("/dev/shm/") && isForbiddenUploadRootPath(resolved)) {
		return true;
	}

	const candidateHomes = new Set<string>();
	for (const rawHome of [os.homedir(), process.env.HOME, process.env.USERPROFILE]) {
		if (rawHome && rawHome.trim()) {
			candidateHomes.add(path.resolve(rawHome).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase());
		}
	}
	for (const home of candidateHomes) {
		if (!home || home === "/") continue;
		for (const sub of HOME_SENSITIVE_SUBPATHS) {
			const prefix = `${home}/${sub}`;
			if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
		}
	}

	const segments = posix.split("/").filter(Boolean);
	for (let i = 0; i < segments.length; i += 1) {
		const seg = segments[i]!;
		const segLower = seg.toLowerCase();
		if (segLower === ".git" || segLower === ".config") return true;
		if (isSensitiveWorktreeSegment(seg)) return true;
		if (i < segments.length - 1 && segLower === "library") {
			const nextLower = segments[i + 1]!.toLowerCase();
			if (nextLower === "keychains" || nextLower === "cookies") return true;
		}
	}
	return false;
}

export function isSensitiveSymlinkHop(hopPath: string, sourceDir: string): boolean {
	const rel = path.relative(sourceDir, hopPath);
	if (rel === "") return false;
	if (isContainedRelativePath(rel)) {
		const segments = rel.split(/[\\/]+/).filter(Boolean);
		return segments.some((seg) => {
			const lower = seg.toLowerCase();
			return lower === ".git" || lower === ".config" || isSensitiveWorktreeSegment(seg);
		});
	}
	return isSensitiveExternalSymlinkTarget(hopPath);
}

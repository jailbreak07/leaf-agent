import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_RO_ROOT_MAX_PATH_BYTES = 64;

export interface RoRootTmpDirOptions {
	readonly platform?: NodeJS.Platform;
	readonly candidates?: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly tmpdir?: string;
	readonly maxPathLength?: number;
	readonly probeDir?: (dir: string) => boolean;
}

/** Resolves symlinks via `fs.realpathSync` when the path exists on disk, falling back to `path.resolve`. */
function resolveCandidateRealPath(dir: string): string {
	const abs = path.resolve(dir);
	try {
		return fs.realpathSync(abs);
	} catch {
		return abs;
	}
}

// On macOS a Linux test's /tmp resolves to /private/tmp for existing paths.
const shadowedRoots = new Set(["/tmp", "/dev", resolveCandidateRealPath("/tmp")]);

/** Returns true if `dir` lives under `/tmp` or `/dev`, which Linux `bwrap` shadows with `--tmpfs /tmp` and `--dev /dev`. */
export function isShadowedByLinuxBwrap(dir: string): boolean {
	const resolved = resolveCandidateRealPath(dir);
	for (const root of shadowedRoots) {
		if (resolved === root || resolved.startsWith(root + "/")) return true;
	}
	return false;
}

/** Ground-truth writability probe via `mkdtempSync` + `rmdirSync` (avoids `accessSync(W_OK)` false positives under RO-root mounts). */
export function probeWritableTempParent(dir: string): boolean {
	let created: string | null = null;
	try {
		created = fs.mkdtempSync(path.join(dir, ".leaf-ro-probe-"));
		return true;
	} catch {
		return false;
	} finally {
		if (created) {
			try {
				fs.rmdirSync(created);
			} catch {
				// Best-effort cleanup of probe directory
			}
		}
	}
}

/**
 * Resolves a writable base directory outside `/tmp` and `/dev` for real Linux `bwrap` host-path tests.
 * Prefers `/var/tmp` when actually writable (preserving host/CI behavior), falls back cleanly when `/var/tmp`
 * is `EROFS` inside an outer RO-root sandbox, resolves symlinks via `fs.realpathSync`, enforces UTF-8 byte
 * length against `maxPathLength` (default 64 bytes for AF_UNIX `sun_path` headroom), and returns `null` if
 * no suitable host mount exists.
 */
export function resolveRoRootTmpBase(options: RoRootTmpDirOptions = {}): string | null {
	const platform = options.platform ?? process.platform;
	const tmpdir = options.tmpdir ?? os.tmpdir();
	if (platform !== "linux") return tmpdir;

	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const probe = options.probeDir ?? probeWritableTempParent;
	const maxPathBytes = options.maxPathLength ?? DEFAULT_RO_ROOT_MAX_PATH_BYTES;
	const rawCandidates = options.candidates ?? [
		"/var/tmp",
		env.LEAF_TEST_RO_BASE?.trim() ?? "",
		tmpdir,
		cwd,
	];

	const seen = new Set<string>();
	for (const raw of rawCandidates) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const resolved = resolveCandidateRealPath(trimmed);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		if (isShadowedByLinuxBwrap(resolved)) continue;
		if (Buffer.byteLength(resolved, "utf8") > maxPathBytes) continue;
		if (probe(resolved)) return resolved;
	}
	return null;
}

// Binary discovery and Linux namespace availability probing for bubblewrap (`bwrap`).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { linuxSystemMounts } from "./bwrap-runtime.ts";

export class SandboxUnavailableError extends Error {
	readonly code = "SANDBOX_UNAVAILABLE" as const;

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SandboxUnavailableError";
	}
}

const DEFAULT_BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap"] as const;
const probeCache = new Map<string, { ok: boolean; error?: string }>();

/** Clears the cached bwrap probe results (for tests). */
export function resetBwrapProbeCacheForTest(): void {
	probeCache.clear();
}

function isExecutableFile(filePath: string): boolean {
	try {
		const st = fs.statSync(filePath);
		if (!st.isFile()) return false;
		fs.accessSync(filePath, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function findInPath(binName: string, rawPath?: string): string | null {
	const pathVal = rawPath ?? process.env.PATH ?? "";
	for (const dir of pathVal.split(path.delimiter)) {
		const trimmed = dir.trim();
		if (!trimmed) continue;
		const candidate = path.join(trimmed, binName);
		if (isExecutableFile(candidate)) return candidate;
	}
	return null;
}

/**
 * Resolves the `bwrap` binary path from explicit option, `LEAF_BWRAP_BIN`, standard system paths,
 * or `PATH`. Throws `SandboxUnavailableError` when missing or non-executable.
 */
export function resolveBwrapBin(explicitBin?: string, env: NodeJS.ProcessEnv = process.env): string {
	const requested = explicitBin?.trim() || env.LEAF_BWRAP_BIN?.trim();
	if (requested) {
		if (requested.includes("\0")) {
			throw new SandboxUnavailableError(`Invalid bwrapBin path: ${JSON.stringify(requested)}`);
		}
		if (path.isAbsolute(requested)) {
			if (isExecutableFile(requested)) return requested;
			throw new SandboxUnavailableError(`Strict Linux sandbox unavailable: bwrap binary not executable at "${requested}"`);
		}
		const foundInPath = findInPath(requested, env.PATH);
		if (foundInPath) return foundInPath;
		throw new SandboxUnavailableError(`Strict Linux sandbox unavailable: bwrap binary "${requested}" not found on PATH`);
	}

	for (const candidate of DEFAULT_BWRAP_CANDIDATES) {
		if (isExecutableFile(candidate)) return candidate;
	}
	const fromPath = findInPath("bwrap", env.PATH);
	if (fromPath) return fromPath;
	throw new SandboxUnavailableError(
		"Strict Linux sandbox unavailable: bubblewrap (bwrap) binary not found (install bubblewrap or set LEAF_BWRAP_BIN)",
	);
}

/**
 * Verifies that `bwrap` can create user/mount/pid/ipc/uts (and by default network) namespaces on Linux.
 * Result is cached per `(bwrapBin, ino, mtimeMs, size, netMode)`. Throws `SandboxUnavailableError` on failure.
 */
export function probeBwrapAvailable(
	bwrapBin: string,
	platform: NodeJS.Platform = process.platform,
	opts?: { readonly allowNetwork?: boolean },
): void {
	if (platform !== "linux") {
		throw new SandboxUnavailableError(
			`bwrap strict sandbox requires Linux (current platform: ${platform})`,
		);
	}
	const unshareNet = opts?.allowNetwork !== true;
	const netTag = unshareNet ? "net-unshare" : "net-allow";
	let cacheKey = `${bwrapBin}:${netTag}`;
	try {
		const st = fs.statSync(bwrapBin);
		if (!st.isFile()) {
			throw new SandboxUnavailableError(`Strict Linux sandbox unavailable: "${bwrapBin}" is not a regular file`);
		}
		cacheKey = `${bwrapBin}:${st.ino}:${st.mtimeMs}:${st.size}:${netTag}`;
	} catch (err) {
		if (err instanceof SandboxUnavailableError) throw err;
		throw new SandboxUnavailableError(
			`Strict Linux sandbox unavailable: cannot stat bwrap binary "${bwrapBin}": ${err instanceof Error ? err.message : String(err)}`,
			{ cause: err },
		);
	}

	const cached = probeCache.get(cacheKey);
	if (cached) {
		if (cached.ok) return;
		throw new SandboxUnavailableError(cached.error ?? `bwrap probe failed for "${bwrapBin}"`);
	}

	try {
		execFileSync(
			bwrapBin,
			[
				"--unshare-pid",
				"--unshare-ipc",
				"--unshare-uts",
				...(unshareNet ? ["--unshare-net"] : []),
				...linuxSystemMounts(),
				"--dev", "/dev",
				"--proc", "/proc",
				"--tmpfs", "/tmp",
				"--die-with-parent",
				"--remount-ro", "/",
				"--chdir", "/",
				"--",
				"/bin/true",
			],
			{ stdio: "ignore", timeout: 3_000 },
		);
		probeCache.set(cacheKey, { ok: true });
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		const message = `Strict Linux sandbox unavailable: bwrap namespace probe failed (${bwrapBin}): ${detail}`;
		probeCache.set(cacheKey, { ok: false, error: message });
		throw new SandboxUnavailableError(message, { cause: err });
	}
}

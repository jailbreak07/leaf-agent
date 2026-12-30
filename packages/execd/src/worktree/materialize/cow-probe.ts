import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isSensitiveWorktreeEntry } from "./sensitivity.ts";
import {
	APFS_CP,
	defaultExec,
	type CowExecFn,
	type CowProbeResult,
	type ProbeCowOptions,
} from "./shared.ts";

async function findExistingRegularFile(dir: string): Promise<string | null> {
	let entries: fs.Dirent[];
	try {
		entries = await fsp.readdir(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		if (
			entry.name === ".git" ||
			entry.name === "node_modules" ||
			entry.name === ".venv" ||
			entry.name === "target"
		) {
			continue;
		}
		const candidate = path.join(dir, entry.name);
		if (isSensitiveWorktreeEntry(candidate, dir)) continue;
		try {
			const st = await fsp.lstat(candidate);
			if (st.isFile() && !st.isSymbolicLink()) return candidate;
		} catch {
			continue;
		}
	}
	return null;
}

const MAX_COW_PROBE_CACHE_ENTRIES = 64;
const cowProbeCache = new Map<string, CowProbeResult>();
const cowProbeInFlight = new Map<string, Promise<CowProbeResult>>();

/** @internal Clear cached `(platform, srcDev, dstDev)` CoW probe results (for tests). */
export function clearCowProbeCache(): void {
	cowProbeCache.clear();
	cowProbeInFlight.clear();
}

function cacheCowProbeResult(key: string, result: CowProbeResult): void {
	if (cowProbeCache.size >= MAX_COW_PROBE_CACHE_ENTRIES && !cowProbeCache.has(key)) {
		const oldest = cowProbeCache.keys().next().value;
		if (oldest !== undefined) cowProbeCache.delete(oldest);
	}
	cowProbeCache.set(key, { ...result });
}

async function runCowProbeOnce(
	sourceDir: string,
	targetDir: string,
	platform: "linux" | "darwin",
	run: CowExecFn,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<CowProbeResult> {
	const tag = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
	const tempSrc = path.join(sourceDir, `.leaf-cow-probe-src-${tag}`);
	const tempDst = path.join(targetDir, `.leaf-cow-probe-dst-${tag}`);
	let probeSrc: string | null = null;
	let createdTempSrc = false;

	try {
		// Prefer probing an existing regular file in sourceDir to avoid writing temp files into user's repo.
		probeSrc = await findExistingRegularFile(sourceDir);
		if (!probeSrc) {
			try {
				await fsp.writeFile(tempSrc, "leaf-cow-probe\n", { flag: "wx" });
				probeSrc = tempSrc;
				createdTempSrc = true;
			} catch {
				probeSrc = null;
			}
		}

		if (!probeSrc) {
			return { supported: false, kind: "none", sameDevice: true, reason: "no_probe_source_file" };
		}

		const resolvedSrc = path.resolve(probeSrc);
		const resolvedDst = path.resolve(tempDst);
		const args =
			platform === "darwin"
				? ["-c", "--", resolvedSrc, resolvedDst]
				: ["--reflink=always", "--", resolvedSrc, resolvedDst];
		await run(platform === "darwin" ? APFS_CP : "cp", args, { timeout: timeoutMs, signal });
		return {
			supported: true,
			kind: platform === "darwin" ? "apfs" : "reflink",
			sameDevice: true,
		};
	} catch {
		signal?.throwIfAborted();
		return { supported: false, kind: "none", sameDevice: true, reason: "cow_unsupported" };
	} finally {
		if (createdTempSrc) {
			await fsp.rm(tempSrc, { force: true }).catch(() => {});
		}
		await fsp.rm(tempDst, { force: true }).catch(() => {});
	}
}

/**
 * Probes actual Copy-on-Write (CoW) support FROM `sourceDir` TO `targetDir`.
 * Fast-fails on cross-device pairs (`st_dev` mismatch) to avoid EXDEV, and probes
 * APFS `cp -c` on macOS or `cp --reflink=always` on Linux (Btrfs/XFS).
 * Definitive per-device results are cached and deduplicated across concurrent spawns.
 */
export async function probeCowBetweenDirs(
	sourceDir: string,
	targetDir: string,
	options: ProbeCowOptions = {},
): Promise<CowProbeResult> {
	const platform = options.platform ?? process.platform;
	if (platform !== "linux" && platform !== "darwin") {
		return { supported: false, kind: "none", sameDevice: false, reason: "unsupported_platform" };
	}

	options.signal?.throwIfAborted();
	await fsp.mkdir(targetDir, { recursive: true });

	let srcStat: fs.Stats;
	let dstStat: fs.Stats;
	try {
		srcStat = await fsp.stat(sourceDir);
		dstStat = await fsp.stat(targetDir);
	} catch {
		return { supported: false, kind: "none", sameDevice: false, reason: "stat_failed" };
	}

	if (srcStat.dev !== dstStat.dev) {
		return { supported: false, kind: "none", sameDevice: false, reason: "cross_device_exdev" };
	}

	const timeoutMs = options.timeoutMs ?? 5_000;
	// Custom exec hooks (e.g. unit test mocks) bypass the shared device cache.
	if (options.execFileFn) {
		return runCowProbeOnce(sourceDir, targetDir, platform, options.execFileFn, timeoutMs, options.signal);
	}

	const cacheKey = `${platform}:${srcStat.dev}:${dstStat.dev}`;
	const cached = cowProbeCache.get(cacheKey);
	if (cached) {
		return { ...cached };
	}

	let inFlight = cowProbeInFlight.get(cacheKey);
	if (!inFlight) {
		inFlight = runCowProbeOnce(sourceDir, targetDir, platform, defaultExec, timeoutMs).then((res) => {
			if (res.supported || res.reason === "cow_unsupported") {
				cacheCowProbeResult(cacheKey, res);
			}
			return res;
		}).finally(() => {
			if (cowProbeInFlight.get(cacheKey) === inFlight) {
				cowProbeInFlight.delete(cacheKey);
			}
		});
		cowProbeInFlight.set(cacheKey, inFlight);
	}

	if (!options.signal) {
		return { ...(await inFlight) };
	}
	const signal = options.signal;
	const res = await new Promise<CowProbeResult>((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
			return;
		}
		const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		signal.addEventListener("abort", onAbort, { once: true });
		inFlight!.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
	return { ...res };
}

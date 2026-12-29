import { spawn } from "node:child_process";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import crypto from "node:crypto";
import type fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	runGit,
	spawnGit,
	tryRevParseCommit,
	type NestedSubrepoFileEntry,
	type WorktreeArchiveInspection,
} from "./archive-inspect.ts";
import {
	assertNeutralizedGitDriverArgs,
	buildCleanGitEnv,
	buildGitArgs,
	validateGitRefArg,
	withGitWorktreeLock,
	withTransientGitLockRetry,
} from "./git-lock.ts";

export const WORKTREE_ARCHIVE_REF_PREFIX = "refs/leaf/archive/";
export const DEFAULT_ARCHIVE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const NUL_BYTE = Buffer.from([0]);

export interface ArchivedWorktreeMetadata {
	version: number;
	worktreeName: string;
	worktreePath: string;
	branch: string | null;
	baseHead: string | null;
	targetRef: string | null;
	commitsAhead: number;
	trackedChanges: number;
	untrackedCount: number;
	untrackedBytes: number;
	skippedOversizeCount: number;
	reason: string;
	createdAt: string;
	expiresAt: string;
}

export interface ArchiveWorktreeOptions {
	/** Reject existing directories without valid Git metadata. Missing directories remain idempotent. */
	requireGit?: boolean;
	repoDir?: string;
	worktreeName?: string;
	targetBranch?: string;
	reason?: string;
	maxUntrackedBytes?: number;
	retentionMs?: number;
	now?: number;
	platform?: NodeJS.Platform;
	timeoutMs?: number;
}

export interface WorktreeArchiveResult {
	archived: boolean;
	reason: string;
	archiveRef?: string;
	commitSha?: string;
	treeSha?: string;
	stagedTree?: string | null;
	repoDir?: string;
	metadata?: ArchivedWorktreeMetadata;
	inspection: WorktreeArchiveInspection;
}

export interface ArchivedWorktreeEntry {
	ref: string;
	commitSha: string;
	worktreeName: string;
	createdAtMs: number;
	expiresAtMs: number;
	metadata: ArchivedWorktreeMetadata | null;
}

export interface RestoreArchivedWorktreeOptions {
	/** Abort Git checkout and roll back registration. */
	signal?: AbortSignal;
	branch?: string;
	platform?: NodeJS.Platform;
}

export interface RestoreArchivedWorktreeResult {
	repoDir: string;
	archiveRef: string;
	commitSha: string;
	worktreeDir: string;
	branch?: string;
	metadata: ArchivedWorktreeMetadata | null;
}

export interface ExpireArchivedWorktreeRefsOptions {
	retentionMs?: number;
	now?: number;
	dryRun?: boolean;
	platform?: NodeJS.Platform;
}

export interface ExpireArchivedWorktreeRefsResult {
	scanned: number;
	expired: string[];
	kept: string[];
	errors: Array<{ ref: string; error: string }>;
}

export function sanitizeRefComponent(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/\.{2,}/g, "-")
		.replace(/^[./-]+|[./-]+$/g, "");
	return cleaned || "worktree";
}

export function formatCompactTimestamp(nowMs: number): string {
	const d = new Date(nowMs);
	const pad = (n: number, len = 2): string => String(n).padStart(len, "0");
	return (
		`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
		`T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}` +
		`${pad(d.getUTCMilliseconds(), 3)}Z`
	);
}

export function buildArchiveCommitMessage(meta: ArchivedWorktreeMetadata): string {
	return [
		`Leaf worktree soft-archive: ${meta.worktreeName}`,
		"",
		`Leaf-Archive-Version: ${meta.version}`,
		`Leaf-Archive-Worktree: ${meta.worktreeName}`,
		`Leaf-Archive-Path: ${meta.worktreePath}`,
		`Leaf-Archive-Branch: ${meta.branch ?? "(detached)"}`,
		`Leaf-Archive-Base-Head: ${meta.baseHead ?? "(unborn)"}`,
		`Leaf-Archive-Target-Ref: ${meta.targetRef ?? "(none)"}`,
		`Leaf-Archive-Commits-Ahead: ${meta.commitsAhead}`,
		`Leaf-Archive-Tracked-Changes: ${meta.trackedChanges}`,
		`Leaf-Archive-Untracked-Count: ${meta.untrackedCount}`,
		`Leaf-Archive-Untracked-Bytes: ${meta.untrackedBytes}`,
		`Leaf-Archive-Skipped-Oversize: ${meta.skippedOversizeCount}`,
		`Leaf-Archive-Reason: ${meta.reason}`,
		`Leaf-Archive-Created-At: ${meta.createdAt}`,
		`Leaf-Archive-Expires-At: ${meta.expiresAt}`,
		"",
	].join("\n");
}

export function parseArchiveCommitMessage(message: string): ArchivedWorktreeMetadata | null {
	const fields = new Map<string, string>();
	for (const line of message.split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim();
		if (!key.startsWith("Leaf-Archive-")) continue;
		fields.set(key, line.slice(idx + 1).trim());
	}
	const worktreeName = fields.get("Leaf-Archive-Worktree");
	if (!worktreeName) return null;

	const parseNullable = (raw?: string): string | null => {
		if (!raw || raw === "(detached)" || raw === "(unborn)" || raw === "(none)") return null;
		return raw;
	};
	const parseNum = (raw?: string): number => {
		const n = Number.parseInt(raw ?? "0", 10);
		return Number.isFinite(n) ? n : 0;
	};

	return {
		version: parseNum(fields.get("Leaf-Archive-Version")) || 1,
		worktreeName,
		worktreePath: fields.get("Leaf-Archive-Path") ?? "",
		branch: parseNullable(fields.get("Leaf-Archive-Branch")),
		baseHead: parseNullable(fields.get("Leaf-Archive-Base-Head")),
		targetRef: parseNullable(fields.get("Leaf-Archive-Target-Ref")),
		commitsAhead: parseNum(fields.get("Leaf-Archive-Commits-Ahead")),
		trackedChanges: parseNum(fields.get("Leaf-Archive-Tracked-Changes")),
		untrackedCount: parseNum(fields.get("Leaf-Archive-Untracked-Count")),
		untrackedBytes: parseNum(fields.get("Leaf-Archive-Untracked-Bytes")),
		skippedOversizeCount: parseNum(fields.get("Leaf-Archive-Skipped-Oversize")),
		reason: fields.get("Leaf-Archive-Reason") ?? "unknown",
		createdAt: fields.get("Leaf-Archive-Created-At") ?? "",
		expiresAt: fields.get("Leaf-Archive-Expires-At") ?? "",
	};
}

export function deduplicateBuffers(buffers: readonly Buffer[]): Buffer[] {
	const seen = new Set<string>();
	const unique: Buffer[] = [];
	for (const buf of buffers) {
		if (buf.length === 0) continue;
		const key = buf.toString("hex");
		if (seen.has(key)) continue;
		seen.add(key);
		unique.push(buf);
	}
	return unique;
}

export function joinNulTerminated(buffers: readonly Buffer[]): Buffer {
	const parts: Buffer[] = [];
	for (const buf of buffers) {
		parts.push(buf, NUL_BYTE);
	}
	return Buffer.concat(parts);
}

export async function snapshotNestedSubrepoFiles(
	worktreeDir: string,
	entries: readonly NestedSubrepoFileEntry[],
	indexEnv: NodeJS.ProcessEnv,
	platform?: NodeJS.Platform,
): Promise<void> {
	for (const entry of entries) {
		const fullPath = path.join(worktreeDir, entry.relPath);
		let st: fs.Stats;
		try {
			st = await fsp.lstat(fullPath);
		} catch {
			continue;
		}
		if (st.isSymbolicLink()) {
			const linkTarget = await fsp.readlink(fullPath);
			const { stdout } = await spawnGit(worktreeDir, ["hash-object", "-w", "--no-filters", "--stdin"], {
				platform,
				safeDirectory: true,
				env: indexEnv,
				stdin: Buffer.from(linkTarget, "utf8"),
			});
			const blobSha = stdout.toString("utf8").trim();
			await runGit(worktreeDir, ["update-index", "--add", "--cacheinfo", "120000", blobSha, entry.relPath], {
				platform,
				safeDirectory: true,
				env: indexEnv,
			});
		} else if (st.isFile()) {
			const { stdout } = await runGit(worktreeDir, ["hash-object", "-w", "--no-filters", "--", path.resolve(fullPath)], {
				platform,
				safeDirectory: true,
				env: indexEnv,
			});
			const blobSha = stdout.trim();
			const mode = entry.executable ? "100755" : "100644";
			await runGit(worktreeDir, ["update-index", "--add", "--cacheinfo", mode, blobSha, entry.relPath], {
				platform,
				safeDirectory: true,
				env: indexEnv,
			});
		}
	}
}

export async function transferStandaloneCommitToRepo(
	realWtDir: string,
	realRepoDir: string,
	commitSha: string,
	platform?: NodeJS.Platform,
): Promise<void> {
	// Stream a pack directly between local object stores. No fetch, URL
	// rewriting, remote helpers, upload-pack configuration or temporary refs.
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitSha)) throw new Error("Invalid archive commit");
	const options = { platform, safeDirectory: true };
	const targetHead = await tryRevParseCommit(realRepoDir, "HEAD", platform);
	const exclude = targetHead && await tryRevParseCommit(realWtDir, targetHead, platform);
	const revisions = commitSha + "\n" + (exclude ? `^${exclude}\n` : "");
	const transferArgs = async (dir: string, args: string[]) => {
		const extraConfigArgs = await assertNeutralizedGitDriverArgs(dir, options);
		return buildGitArgs(dir, args, { ...options, extraConfigArgs });
	};
	const packArgs = await transferArgs(realWtDir, ["pack-objects", "--stdout", "--revs", "--quiet"]);
	const indexArgs = await transferArgs(realRepoDir, ["index-pack", "--stdin", "--strict"]);
	const opts = { env: buildCleanGitEnv(), timeout: 120_000 };
	const pack = spawn("git", packArgs, opts);
	const index = spawn("git", indexArgs, opts);
	const check = async (child: typeof pack, name: string) => {
		let detail = "";
		child.stderr.on("data", (chunk: Buffer) => {
			if (detail.length < 4096) detail += chunk.toString();
		});
		const [code] = await once(child, "close");
		if (code !== 0) throw new Error(`git ${name} failed (${code}): ${detail}`);
	};
	index.stdout.resume();
	try {
		await Promise.all([
			check(pack, "pack-objects"), check(index, "index-pack"),
			pipeline([revisions], pack.stdin), pipeline(pack.stdout, index.stdin),
		]);
	} finally {
		if (pack.exitCode === null) pack.kill();
		if (index.exitCode === null) index.kill();
	}

	const transferred = await tryRevParseCommit(realRepoDir, commitSha, platform);
	if (!transferred) {
		throw new Error(
			`Failed to transfer standalone archive commit ${commitSha} from "${realWtDir}" into "${realRepoDir}"`,
		);
	}
}

export async function pinArchiveRefAtomic(
	repoDir: string,
	baseRef: string,
	commitSha: string,
	platform?: NodeJS.Platform,
): Promise<string> {
	const zeroOid = "0".repeat(commitSha.length);
	return withGitWorktreeLock(
		repoDir,
		"archive.update-ref",
		async () => {
			for (let attempt = 0; attempt < 6; attempt += 1) {
				const candidate =
					attempt === 0 ? baseRef : `${baseRef}-${crypto.randomBytes(3).toString("hex")}`;
				const safeRef = validateGitRefArg(candidate, "archiveRef");
				try {
					await withTransientGitLockRetry(() =>
						runGit(repoDir, ["update-ref", "--no-deref", "--", safeRef, commitSha, zeroOid], {
							platform,
							safeDirectory: true,
						}),
					);
					return safeRef;
				} catch (err) {
					if (attempt === 5) throw err;
					// Retry only if the ref already existed; otherwise propagate real git error.
					const existing = await tryRevParseCommit(repoDir, safeRef, platform);
					if (!existing) throw err;
				}
			}
			throw new Error(`Failed to allocate unique archive ref from "${baseRef}"`);
		},
		{ platform },
	);
}

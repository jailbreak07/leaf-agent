// Authoritative worktree GC and archive-remove RPC handlers for ExecdDaemon.
// Runs as the unprivileged worker service user with ZERO SQLite access.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { safeRealpathOrResolve as safeRealpath, tempWorktreeRoots } from "../../../platform/src/index.ts";
import { SubmoduleArchiveError } from "./archive-submodules.ts";
import { archiveWorktreeBeforeDelete, removeArchivedWorktree, WorktreeChangedError } from "./archive.ts";
import {
	branchSnapshot,
	deleteManagedBranchAfterWorktreeRemoval,
	isManagedWorktreeBranch,
	MANAGED_WORKTREE_BRANCH_PREFIX,
	resolveWorktreeCheckedOutBranch,
} from "./branch-cleanup.ts";
import {
	pruneMissingWorktreeMetadata,
	resolveGitWorktreeSourceRepo,
	resolveWorktreeBaseDir,
	unlockTrashedGitWorktree,
	withGitWorktreeLock,
} from "./git-lock.ts";
import { pruneOrphanWorktrees, type OrphanWorktreeGcReport, type PruneOrphanWorktreesOptions } from "./gc.ts";
import type { WorktreeGcSnapshot } from "./gc-scan.ts";
import { isSubpath } from "./scope.ts";
import { RpcValidationError } from "./validation.ts";

export {
	deleteManagedBranchAfterWorktreeRemoval,
	isManagedWorktreeBranch,
	MANAGED_WORKTREE_BRANCH_PREFIX,
	resolveWorktreeCheckedOutBranch,
};

interface WorktreeGcParams {
	activeWorktrees: string[];
	activeBranches?: string[];
	activeActorIds?: string[];
	sourceRepos?: string[];
	baseDir?: string;
	extraBaseDirs?: string[];
	minAgeMs?: number;
	dryRun?: boolean;
}

// A coordinated request deliberately lacks the legacy activeWorktrees array:
// older daemons must reject it instead of silently running snapshot-only GC.
export type ExecdWorktreeGcParams = WorktreeGcParams | (Omit<WorktreeGcParams, keyof WorktreeGcSnapshot> &
	{ activeWorktrees?: never } & (
		| { coordinatorSnapshot: WorktreeGcSnapshot; recheckId?: never }
		| { coordinatorSnapshot: WorktreeGcSnapshot | null; recheckId: string }
	));

export interface ExecdWorktreeArchiveRemoveParams {
	actorId: string;
	worktreePath: string;
	baseRepo?: string;
	reason?: string;
	readonly allowForeignOwner?: boolean;
}

export interface ExecdWorktreeArchiveRemoveResult {
	actorId: string;
	worktreePath: string;
	removed: boolean;
	archived: boolean;
	archiveRef?: string;
	commitSha?: string;
	branchDeleted: boolean;
	deletedBranch?: string;
	skippedReason?: string;
}

function buildForbiddenRoots(
	env: NodeJS.ProcessEnv,
	forbiddenWorktreeRoots: readonly string[],
): Set<string> {
	const roots = new Set<string>([
		"/",
		safeRealpath(os.homedir()),
		safeRealpath(os.tmpdir()),
		safeRealpath("/var/tmp"),
	]);
	for (const k of [env.LEAF_WORKSPACE_DIR, env.LEAF_REPO_DIR, env.HOME]) {
		if (typeof k === "string" && k.trim() !== "") {
			roots.add(safeRealpath(k));
		}
	}
	for (const forbidden of forbiddenWorktreeRoots) {
		if (forbidden && forbidden.trim() !== "") {
			roots.add(safeRealpath(forbidden));
		}
	}
	return roots;
}

function collectManagedBaseDirs(env: NodeJS.ProcessEnv): string[] {
	const bases: string[] = [];
	for (const raw of [env.LEAF_WORKTREE_BASE_DIR, env.LEAF_COMMAND_WORKTREE_ROOT]) {
		if (typeof raw === "string" && raw.trim() !== "") {
			bases.push(safeRealpath(raw.trim()));
		}
	}
	bases.push(safeRealpath(resolveWorktreeBaseDir(env)));
	bases.push(...tempWorktreeRoots().map(dir => safeRealpath(dir)));
	return [...new Set(bases)];
}

function isCanonicalGcContainerRoot(
	realDir: string,
	env: NodeJS.ProcessEnv,
	configuredBaseDirs: readonly string[],
): boolean {
	const allowedRoots = new Set<string>([
		...collectManagedBaseDirs(env),
		...configuredBaseDirs.map((d) => safeRealpath(d)),
	]);
	if (allowedRoots.has(realDir)) return true;

	const baseName = path.basename(realDir);
	if (baseName === ".leaf-worktrees" || baseName === ".worktrees" || baseName === "leaf-worktrees") {
		return true;
	}
	const parentName = path.basename(path.dirname(realDir));
	if (parentName === "xwt" && baseName !== "" && baseName !== "." && baseName !== "..") {
		return true;
	}
	return false;
}

function validateRpcGcBaseDir(
	rawDir: string,
	label: string,
	env: NodeJS.ProcessEnv,
	forbiddenWorktreeRoots: readonly string[],
	configuredBaseDirs: readonly string[],
): string {
	const absDir = path.resolve(rawDir);
	const realDir = safeRealpath(absDir);

	const systemRoots = new Set<string>([
		"/",
		safeRealpath(os.homedir()),
		safeRealpath(os.tmpdir()),
		safeRealpath("/var/tmp"),
		...(env.HOME?.trim() ? [safeRealpath(env.HOME.trim())] : []),
	]);
	for (const sysRoot of systemRoots) {
		if (realDir === sysRoot || isSubpath(realDir, sysRoot)) {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Refusing unsafe ${label} overlapping system/home root: "${rawDir}"`,
			);
		}
	}

	const workspaceAndForbidden: string[] = [];
	for (const raw of [env.LEAF_WORKSPACE_DIR, env.LEAF_REPO_DIR, ...forbiddenWorktreeRoots]) {
		if (typeof raw === "string" && raw.trim() !== "") {
			workspaceAndForbidden.push(safeRealpath(raw.trim()));
		}
	}
	for (const forbidden of workspaceAndForbidden) {
		if (realDir === forbidden || isSubpath(forbidden, realDir) || isSubpath(realDir, forbidden)) {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Refusing unsafe ${label} overlapping workspace or forbidden root: "${rawDir}"`,
			);
		}
	}

	if (fs.existsSync(path.join(realDir, ".git"))) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing ${label} that is itself a git repository: "${rawDir}"`,
		);
	}

	if (!isCanonicalGcContainerRoot(realDir, env, configuredBaseDirs)) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing ${label} outside canonical managed worktree container roots: "${rawDir}"`,
		);
	}
	return realDir;
}

function assertNotActiveWorkDir(realWorktreePath: string, getActiveWorkDirs: () => string[]): void {
	const activeDirs = getActiveWorkDirs().map((d) => safeRealpath(d));
	if (activeDirs.some((active) => active === realWorktreePath || isSubpath(realWorktreePath, active))) {
		throw new RpcValidationError(
			"WORKTREE_ACTIVE",
			`Refusing to remove active in-flight worktree: "${realWorktreePath}"`,
		);
	}
}

export function parseWorktreeGcRpcParams(rawParams: unknown): WorktreeGcParams {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new RpcValidationError("INVALID_PARAMS", "worktree.gc requires an object params payload");
	}
	const p = rawParams as Record<string, unknown>;
	if ("kernelSockPath" in p) {
		throw new RpcValidationError("INVALID_PARAMS", "worktree.gc cannot select a Kernel socket");
	}
	if (!Array.isArray(p.activeWorktrees)) {
		throw new RpcValidationError(
			"INVALID_PARAMS",
			"worktree.gc requires params.activeWorktrees to be a string array",
		);
	}
	const activeWorktrees: string[] = [];
	for (const item of p.activeWorktrees) {
		if (typeof item !== "string" || item.includes("\0")) {
			throw new RpcValidationError(
				"INVALID_PARAMS",
				"worktree.gc requires all entries in params.activeWorktrees to be strings",
			);
		}
		const trimmed = item.trim();
		if (trimmed.length > 0) activeWorktrees.push(trimmed);
	}

	let baseDir: string | undefined;
	if (p.baseDir !== undefined) {
		if (typeof p.baseDir !== "string" || p.baseDir.includes("\0")) {
			throw new RpcValidationError("INVALID_PARAMS", "worktree.gc params.baseDir must be a valid string");
		}
		if (p.baseDir.trim() !== "") baseDir = p.baseDir.trim();
	}

	let extraBaseDirs: string[] | undefined;
	if (p.extraBaseDirs !== undefined) {
		if (!Array.isArray(p.extraBaseDirs) || !p.extraBaseDirs.every((v) => typeof v === "string" && !v.includes("\0"))) {
			throw new RpcValidationError(
				"INVALID_PARAMS",
				"worktree.gc params.extraBaseDirs must be a string array",
			);
		}
		extraBaseDirs = (p.extraBaseDirs as string[]).map((v) => v.trim()).filter(Boolean);
	}

	let minAgeMs: number | undefined;
	if (p.minAgeMs !== undefined) {
		if (typeof p.minAgeMs !== "number" || !Number.isFinite(p.minAgeMs) || p.minAgeMs < 0) {
			throw new RpcValidationError(
				"INVALID_PARAMS",
				"worktree.gc params.minAgeMs must be a non-negative finite number",
			);
		}
		minAgeMs = p.minAgeMs;
	}

	let dryRun: boolean | undefined;
	if (p.dryRun !== undefined) {
		if (typeof p.dryRun !== "boolean") {
			throw new RpcValidationError("INVALID_PARAMS", "worktree.gc params.dryRun must be a boolean");
		}
		dryRun = p.dryRun;
	}

	const parseOptionalStringArray = (raw: unknown, field: string): string[] | undefined => {
		if (raw === undefined) return undefined;
		if (!Array.isArray(raw) || !raw.every((v) => typeof v === "string" && !v.includes("\0"))) {
			throw new RpcValidationError(
				"INVALID_PARAMS",
				`worktree.gc params.${field} must be a string array`,
			);
		}
		return (raw as string[]).map((v) => v.trim()).filter(Boolean);
	};
	const activeBranches = parseOptionalStringArray(p.activeBranches, "activeBranches");
	const activeActorIds = parseOptionalStringArray(p.activeActorIds, "activeActorIds");
	const sourceRepos = parseOptionalStringArray(p.sourceRepos, "sourceRepos");

	return {
		activeWorktrees,
		...(activeBranches !== undefined ? { activeBranches } : {}),
		...(activeActorIds !== undefined ? { activeActorIds } : {}),
		...(sourceRepos !== undefined ? { sourceRepos } : {}),
		...(baseDir !== undefined ? { baseDir } : {}),
		...(extraBaseDirs !== undefined ? { extraBaseDirs } : {}),
		...(minAgeMs !== undefined ? { minAgeMs } : {}),
		...(dryRun !== undefined ? { dryRun } : {}),
	};
}

// Keep the original pass (and its serialization lock) alive across round trips.
// A single-use id resumes only the waiting check. A lost caller or failed
// refresh denies this and all remaining deletions in the pass.
const waitingForSnapshot = new Map<string, {
	owner: object;
	resume: (snapshot: WorktreeGcSnapshot | null) => Promise<OrphanWorktreeGcReport>;
}>();

function runCoordinatedGc(
	run: (refresh: NonNullable<PruneOrphanWorktreesOptions["refreshSnapshot"]>) => Promise<OrphanWorktreeGcReport>,
	owner: object,
	timeoutMs: number,
): Promise<OrphanWorktreeGcReport> {
	let reply = Promise.withResolvers<OrphanWorktreeGcReport>();
	const first = reply.promise;
	let failed = false;
	const pass = run(async (candidate) => {
		if (failed) return null;
		const id = randomUUID();
		const answer = Promise.withResolvers<WorktreeGcSnapshot | null>();
		const timer = setTimeout(() => {
			waitingForSnapshot.delete(id);
			answer.resolve(null);
		}, timeoutMs);
		timer.unref();
		waitingForSnapshot.set(id, {
			owner,
			resume(snapshot) {
				waitingForSnapshot.delete(id);
				clearTimeout(timer);
				reply = Promise.withResolvers<OrphanWorktreeGcReport>();
				answer.resolve(snapshot);
				return reply.promise;
			},
		});
		reply.resolve({
			recheck: { id, ...(candidate ? { candidate } : {}) },
			baseDir: "", scanned: 0, pruned: [], archived: [], skippedActive: [], skippedRecent: [], skippedUnsafe: [], errors: [],
		});
		const snapshot = await answer.promise;
		if (!snapshot) failed = true;
		return snapshot;
	});
	void pass.then(report => reply.resolve(report), err => reply.reject(err));
	return first;
}

function parseCoordinatorSnapshot(raw: unknown): WorktreeGcSnapshot {
	const { activeWorktrees, activeActorIds, activeBranches } = parseWorktreeGcRpcParams(raw);
	if (!activeActorIds?.length || !activeBranches) {
		throw new RpcValidationError("INVALID_PARAMS", "worktree.gc requires a complete coordinator snapshot");
	}
	return { activeWorktrees, activeActorIds, activeBranches };
}

export async function handleWorktreeGcRpc(deps: {
	rawParams: unknown;
	env: NodeJS.ProcessEnv;
	forbiddenWorktreeRoots: readonly string[];
	worktreeGcOptions: PruneOrphanWorktreesOptions | false;
	getActiveWorkDirs: () => string[];
	runSerialized?: <T>(fn: () => Promise<T>) => Promise<T>;
	onReport: (report: OrphanWorktreeGcReport, pushedAt: number, dryRun: boolean) => void;
	log: (entry: Record<string, unknown>) => void;
}): Promise<OrphanWorktreeGcReport> {
	const raw = deps.rawParams as Record<string, unknown> | null;
	const owner = deps.worktreeGcOptions || deps.env;
	if (raw?.recheckId !== undefined) {
		const pending = typeof raw.recheckId === "string" && waitingForSnapshot.get(raw.recheckId);
		if (!pending || pending.owner !== owner || Object.keys(raw).some(k => k !== "recheckId" && k !== "coordinatorSnapshot")) {
			throw new RpcValidationError("INVALID_PARAMS", "Invalid or expired worktree.gc recheck");
		}
		return pending.resume(raw.coordinatorSnapshot === null ? null : parseCoordinatorSnapshot(raw.coordinatorSnapshot));
	}
	const coordinated = raw?.coordinatorSnapshot !== undefined;
	if (coordinated && ("activeWorktrees" in raw || "activeActorIds" in raw || "activeBranches" in raw)) {
		throw new RpcValidationError("INVALID_PARAMS", "worktree.gc accepts only one initial snapshot");
	}
	const parsed = parseWorktreeGcRpcParams(coordinated
		? { ...raw, ...parseCoordinatorSnapshot(raw.coordinatorSnapshot) }
		: raw);
	const baseOpts: PruneOrphanWorktreesOptions =
		deps.worktreeGcOptions === false ? {} : deps.worktreeGcOptions;
	const configuredBaseDirs: string[] = [
		...(baseOpts.baseDir ? [baseOpts.baseDir] : []),
		...(baseOpts.extraBaseDirs ?? []),
	];

	const validatedBaseDir =
		parsed.baseDir !== undefined
			? validateRpcGcBaseDir(
					parsed.baseDir,
					"params.baseDir",
					deps.env,
					deps.forbiddenWorktreeRoots,
					configuredBaseDirs,
				)
			: undefined;
	const validatedExtraBaseDirs =
		parsed.extraBaseDirs !== undefined
			? parsed.extraBaseDirs.map((d) =>
					validateRpcGcBaseDir(
						d,
						"params.extraBaseDirs",
						deps.env,
						deps.forbiddenWorktreeRoots,
						configuredBaseDirs,
					),
				)
			: undefined;

	const execPass = async (refreshSnapshot?: PruneOrphanWorktreesOptions["refreshSnapshot"]): Promise<OrphanWorktreeGcReport> => {
		const secondaryActiveWorktrees = deps.getActiveWorkDirs();
		const report = await pruneOrphanWorktrees({
			env: deps.env,
			...baseOpts,
			...(validatedBaseDir !== undefined ? { baseDir: validatedBaseDir } : {}),
			...(validatedExtraBaseDirs !== undefined ? { extraBaseDirs: validatedExtraBaseDirs } : {}),
			...(parsed.minAgeMs !== undefined ? { gracePeriodMs: parsed.minAgeMs } : {}),
			...(parsed.dryRun !== undefined ? { dryRun: parsed.dryRun } : {}),
			...(parsed.activeBranches !== undefined ? { activeBranches: parsed.activeBranches } : {}),
			...(parsed.activeActorIds !== undefined ? { activeActorIds: parsed.activeActorIds } : {}),
			...(parsed.sourceRepos !== undefined ? { sourceRepos: parsed.sourceRepos } : {}),
			activeWorktrees: parsed.activeWorktrees,
			secondaryActiveWorktrees,
			getSecondaryActiveWorktrees: deps.getActiveWorkDirs,
			requireLiveCheck: true,
			...(refreshSnapshot ? { refreshSnapshot } : {}),
		});
		const ts = Date.now();
		// A rejected push must not suppress the daemon's own fallback checks.
		if (!report.skippedReason) deps.onReport(report, ts, parsed.dryRun === true);
		deps.log({
			...(report.skippedReason || report.errors.length > 0 ? { level: "warn" } : {}),
			event: "execd.worktree_gc",
			source: "rpc",
			ts,
			dryRun: parsed.dryRun === true,
			scanned: report.scanned,
			pruned: report.pruned.length,
			...(report.prunedDangling?.length ? { prunedDangling: report.prunedDangling.length } : {}),
			...(report.prunedTrash?.length ? { prunedTrash: report.prunedTrash.length } : {}),
			archived: report.archived.length,
			prunedBranches: report.prunedBranches?.length ?? 0,
			skippedActive: report.skippedActive.length,
			skippedRecent: report.skippedRecent.length,
			skippedUnsafe: report.skippedUnsafe.length,
			...(report.skippedReason ? { skippedReason: report.skippedReason } : {}),
			errors: report.errors.length,
			...(report.errors.length > 0 ? { errorSamples: report.errors.slice(0, 10) } : {}),
		});
		return report;
	};

	const run = (refresh?: PruneOrphanWorktreesOptions["refreshSnapshot"]) =>
		deps.runSerialized ? deps.runSerialized(() => execPass(refresh)) : execPass(refresh);
	return coordinated ? runCoordinatedGc(run, owner, baseOpts.rpcTimeoutMs ?? 10_000) : run();
}

export async function handleWorktreeArchiveRemoveRpc(deps: {
	rawParams: unknown;
	env: NodeJS.ProcessEnv;
	forbiddenWorktreeRoots: readonly string[];
	getActiveWorkDirs: () => string[];
	evictIdleWorktreeSessions?: (
		worktreePath: string,
	) => Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }>;
	log: (entry: Record<string, unknown>) => void;
}): Promise<ExecdWorktreeArchiveRemoveResult> {
	if (!deps.rawParams || typeof deps.rawParams !== "object" || Array.isArray(deps.rawParams)) {
		throw new RpcValidationError(
			"INVALID_PARAMS",
			"worktree.archive_remove requires an object params payload",
		);
	}
	const p = deps.rawParams as Record<string, unknown>;
	const actorId = typeof p.actorId === "string" ? p.actorId.trim() : "";
	if (!actorId) {
		throw new RpcValidationError(
			"INVALID_PARAMS",
			"worktree.archive_remove requires a non-empty params.actorId",
		);
	}
	const rawWorktreePath = typeof p.worktreePath === "string" ? p.worktreePath.trim() : "";
	if (!rawWorktreePath || rawWorktreePath.includes("\0")) {
		throw new RpcValidationError(
			"INVALID_PARAMS",
			"worktree.archive_remove requires a valid params.worktreePath",
		);
	}
	const rawBaseRepo = typeof p.baseRepo === "string" && p.baseRepo.trim() !== "" ? p.baseRepo.trim() : undefined;
	if (rawBaseRepo && rawBaseRepo.includes("\0")) {
		throw new RpcValidationError(
			"INVALID_PARAMS",
			"worktree.archive_remove params.baseRepo must not contain NUL bytes",
		);
	}
	const reason = typeof p.reason === "string" && p.reason.trim() !== "" ? p.reason.trim() : "worktree.archive_remove";

	const resolvedInput = path.resolve(rawWorktreePath);
	const forbiddenRoots = buildForbiddenRoots(deps.env, deps.forbiddenWorktreeRoots);
	if (forbiddenRoots.has(resolvedInput) || forbiddenRoots.has(safeRealpath(resolvedInput))) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing to remove forbidden root path: "${rawWorktreePath}"`,
		);
	}
	for (const forbidden of deps.forbiddenWorktreeRoots) {
		if (forbidden && isSubpath(safeRealpath(forbidden), safeRealpath(resolvedInput))) {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Refusing to remove read-only deployment path: "${rawWorktreePath}"`,
			);
		}
	}

	let lstat: fs.Stats;
	try {
		lstat = await fsp.lstat(resolvedInput);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return {
				actorId,
				worktreePath: resolvedInput,
				removed: false,
				archived: false,
				branchDeleted: false,
				skippedReason: "not_found",
			};
		}
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Cannot stat worktreePath "${rawWorktreePath}": ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	if (lstat.isSymbolicLink()) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing to remove symlink worktreePath: "${rawWorktreePath}"`,
		);
	}
	if (!lstat.isDirectory()) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`worktreePath is not a directory: "${rawWorktreePath}"`,
		);
	}

	const realWorktreePath = fs.realpathSync(resolvedInput);
	if (forbiddenRoots.has(realWorktreePath)) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing to remove forbidden canonical path: "${realWorktreePath}"`,
		);
	}

	// Reject any managed container root itself or any ancestor of a managed container root.
	for (const base of collectManagedBaseDirs(deps.env)) {
		if (realWorktreePath === base || isSubpath(realWorktreePath, base)) {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Refusing to remove managed worktree container root or ancestor: "${realWorktreePath}"`,
			);
		}
	}

	const effectiveSourceRepo = await resolveGitWorktreeSourceRepo(realWorktreePath);
	const resolvedBaseRepo = rawBaseRepo ? safeRealpath(rawBaseRepo) : null;

	// NEVER allow deleting a main repository root!
	if (resolvedBaseRepo === realWorktreePath || effectiveSourceRepo === realWorktreePath) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing to remove main repository root: "${realWorktreePath}"`,
		);
	}

	let dotGitStat: fs.Stats | null = null;
	try {
		dotGitStat = await fsp.lstat(path.join(realWorktreePath, ".git"));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT" && code !== "ENOTDIR") {
			throw new RpcValidationError(
				"WORKTREE_REJECTED",
				`Cannot inspect .git inside "${realWorktreePath}": ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	if (dotGitStat?.isDirectory()) {
		throw new RpcValidationError(
			"WORKTREE_REJECTED",
			`Refusing to remove primary git repository root: "${realWorktreePath}"`,
		);
	}

	if (!effectiveSourceRepo || !dotGitStat?.isFile()) {
		throw new RpcValidationError("WORKTREE_REJECTED", `Path "${realWorktreePath}" is not a valid managed leaf worktree`);
	}

	const checkedOutBranch = await resolveWorktreeCheckedOutBranch(realWorktreePath);

	if (p.allowForeignOwner !== true) {
		const ownsByDir = path.basename(realWorktreePath) === actorId;
		const ownsByBranch =
			checkedOutBranch === `${MANAGED_WORKTREE_BRANCH_PREFIX}${actorId}` ||
			checkedOutBranch === `${MANAGED_WORKTREE_BRANCH_PREFIX}${actorId}/head` ||
			checkedOutBranch === `agent/${actorId}`;
		if (!ownsByDir && !ownsByBranch) {
			throw new RpcValidationError(
				"WORKTREE_NOT_OWNED",
				`Refusing to remove worktree "${realWorktreePath}" (branch "${checkedOutBranch ?? "detached"}"): not owned by actor "${actorId}"`,
			);
		}
	}

	// Release any idle warm pooled delegate sessions holding a cwd handle on this owned worktree,
	// then verify no active in-flight execd tool/delegate or in-use session still references it.
	if (deps.evictIdleWorktreeSessions) {
		await deps.evictIdleWorktreeSessions(realWorktreePath).catch(() => {});
	}
	assertNotActiveWorkDir(realWorktreePath, deps.getActiveWorkDirs);

	// Fail-closed soft-archive BEFORE deleting any directory or branch.
	const archiveRes = await archiveWorktreeBeforeDelete(realWorktreePath, {
		requireGit: true,
		repoDir: effectiveSourceRepo,
		worktreeName: path.basename(realWorktreePath),
		reason,
	}).catch((err) => {
		if (!(err instanceof SubmoduleArchiveError)) throw err;
		deps.log({
			level: "warn", event: "execd.worktree_submodule_unarchived", ts: Date.now(),
			actorId, worktreePath: realWorktreePath, error: err.message,
		});
		throw new RpcValidationError("WORKTREE_SUBMODULE_UNARCHIVED", err.message);
	});
	if (archiveRes.inspection.skippedOversizeFiles.length > 0) {
		throw new RpcValidationError(
			"WORKTREE_OVERSIZE_UNARCHIVED",
			`Refusing to delete "${realWorktreePath}": ${archiveRes.inspection.skippedOversizeFiles.length} oversize untracked file(s) skipped from archive`,
		);
	}
	const { archived, archiveRef, commitSha } = archiveRes;

	// NB2: Re-evict any late-retained idle warm session and re-check active in-flight workDirs
	// after async archival to eliminate TOCTOU races before deletion.
	if (deps.evictIdleWorktreeSessions) {
		await deps.evictIdleWorktreeSessions(realWorktreePath).catch(() => {});
	}
	assertNotActiveWorkDir(realWorktreePath, deps.getActiveWorkDirs);

	let branchDeleted = false;
	let deletedBranch: string | undefined;

	let trashRes;
	try {
		trashRes = await removeArchivedWorktree(realWorktreePath, archiveRes, { deferDrain: true });
	} catch (err) {
		if (!(err instanceof WorktreeChangedError)) throw err;
		deps.log({ level: "warn", event: "execd.worktree_changed", ts: Date.now(), actorId, worktreePath: realWorktreePath });
		return {
			actorId, worktreePath: realWorktreePath, removed: false, archived, archiveRef, commitSha,
			branchDeleted: false, skippedReason: "worktree_changed",
		};
	}
	let primaryErr: unknown = null;
	try {
		await withGitWorktreeLock(effectiveSourceRepo, "worktree.archive_remove", async () => {
			await unlockTrashedGitWorktree(effectiveSourceRepo, realWorktreePath, 10_000);
			await pruneMissingWorktreeMetadata(effectiveSourceRepo).catch(() => {});
			if (checkedOutBranch && isManagedWorktreeBranch(checkedOutBranch)) {
				branchDeleted = await deleteManagedBranchAfterWorktreeRemoval(
					effectiveSourceRepo,
					checkedOutBranch,
					{ snapshot: branchSnapshot(archiveRes) },
				);
				if (branchDeleted) deletedBranch = checkedOutBranch;
			}
		});
	} catch (err) {
		primaryErr = err;
		throw err;
	} finally {
		try {
			await trashRes.drain?.();
		} catch (drainErr) {
			deps.log({
				level: "warn",
				event: "execd.worktree_trash_drain_failed",
				ts: Date.now(),
				actorId,
				worktreePath: realWorktreePath,
				...(trashRes.trashedPath ? { trashedPath: trashRes.trashedPath } : {}),
				error: drainErr instanceof Error ? drainErr.message : String(drainErr),
			});
			if (!primaryErr) throw drainErr;
		}
	}
	const removed = trashRes.removed;

	const result: ExecdWorktreeArchiveRemoveResult = {
		actorId,
		worktreePath: realWorktreePath,
		removed,
		archived,
		...(archiveRef ? { archiveRef } : {}),
		...(commitSha ? { commitSha } : {}),
		branchDeleted,
		...(deletedBranch ? { deletedBranch } : {}),
	};

	deps.log({
		event: "execd.worktree_archive_remove",
		ts: Date.now(),
		actorId,
		worktreePath: realWorktreePath,
		reason,
		removed: result.removed,
		archived: result.archived,
		...(archiveRef ? { archiveRef } : {}),
		branchDeleted: result.branchDeleted,
		...(deletedBranch ? { deletedBranch } : {}),
	});

	return result;
}

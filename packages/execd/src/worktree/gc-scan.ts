import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { KernelClient, type ActorRecord, type WorktreeLeaseListResponse } from "../../../kernel/src/index.ts";
import {
	TERMINAL_WORKTREE_ACTOR_STATUSES,
	buildForbiddenWorktreeContainerDirs,
	discoverHomeXwtWorktreeContainers,
	isDiscoveredWorktreeContainer,
	isWindowsNamedPipe,
	normalizeWindowsNamedPipe,
	safeRealpathOrResolve,
	siblingLeafWorktreesDir,
	tempWorktreeRoots,
} from "../../../platform/src/index.ts";
import { expireArchivedWorktreeRefs } from "./archive.ts";
import {
	type BranchSnapshot,
	deleteManagedBranchAfterWorktreeRemoval,
	extractManagedBranchActorId,
	pruneOrphanManagedBranchesInRepo,
} from "./branch-cleanup.ts";
import {
	pruneMissingWorktreeMetadata,
	resolveLinkedWorktree,
	withGitWorktreeLock,
} from "./git-lock.ts";

const MAX_MTIME_SCAN_ENTRIES = 2000;
const DEFAULT_KERNEL_RPC_TIMEOUT_MS = 5_000;

export const buildForbiddenBaseDirs = buildForbiddenWorktreeContainerDirs;

type ActiveActorLookupResult =
	| { ok: true; workDirs: string[]; activeActorIds: string[]; activeBranches: string[]; repoDirs: string[] }
	| { ok: false; reason: "kernel_unavailable" | "kernel_rpc_error" | "actor_list_empty" | "worktree_leases_failed"; error?: string };

async function loadActiveActorWorkDirs(
	kernelSockPath: string,
	timeoutMs: number = DEFAULT_KERNEL_RPC_TIMEOUT_MS,
	signal?: AbortSignal,
	env?: NodeJS.ProcessEnv,
): Promise<ActiveActorLookupResult> {
	if (signal?.aborted) return { ok: false, reason: "kernel_rpc_error", error: "Aborted" };
	const endpoint = isWindowsNamedPipe(kernelSockPath) ? normalizeWindowsNamedPipe(kernelSockPath) : kernelSockPath;
	if (!isWindowsNamedPipe(endpoint) && !fs.existsSync(endpoint)) {
		return { ok: false, reason: "kernel_unavailable" };
	}
	const client = new KernelClient(endpoint, env ? { env } : undefined);
	let settled = false;
	let readingLeases = false;
	let rejectControl: ((err: Error) => void) | null = null;
	const controlPromise = new Promise<never>((_resolve, reject) => { rejectControl = reject; });
	const cancel = (message: string): void => {
		settled = true;
		void client.close().catch(() => {});
		rejectControl?.(new Error(message));
	};
	const onAbort = (): void => cancel("Worktree GC kernel RPC aborted");
	signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => cancel(`Kernel RPC timed out after ${timeoutMs}ms`), Math.max(10, timeoutMs));
	timer.unref?.();

	try {
		const res = await Promise.race([
			(async () => {
				await client.connect();
				if (settled) { await client.close().catch(() => {}); return null; }
				return client.request<{ actors?: ActorRecord[] }>({ op: "actor.list", filter: { activeOnly: true } });
			})(),
			controlPromise,
		]);
		if (!res || !Array.isArray(res.actors)) {
			return { ok: false, reason: "kernel_rpc_error", error: "Malformed actor.list response" };
		}
		if (res.actors.length === 0) return { ok: false, reason: "actor_list_empty" };
		if (res.actors.some(a => !a?.id?.trim() || !a.status)) {
			return { ok: false, reason: "kernel_rpc_error", error: "Malformed actor.list row" };
		}
		// Keep both reads within the same abort/timeout budget. Never use an actor-only snapshot.
		readingLeases = true;
		const result = await Promise.race([
			client.request<WorktreeLeaseListResponse>({ op: "worktree_lease.list", activeOnly: true }),
			controlPromise,
		]);
		if (!Array.isArray(result?.leases)) {
			return { ok: false, reason: "worktree_leases_failed", error: "Malformed worktree_lease.list response" };
		}
		const workDirs: string[] = [];
		const activeActorIds: string[] = [];
		const activeBranches: string[] = [];
		const repoDirs: string[] = [];
		for (const lease of result.leases) {
			if (!lease?.actorId?.trim() || !lease.worktreePath?.trim() ||
				(lease.status !== "active" && lease.status !== "waiting_node")) {
				return { ok: false, reason: "worktree_leases_failed", error: "Malformed worktree_lease.list row" };
			}
			workDirs.push(lease.worktreePath.trim());
			activeActorIds.push(lease.actorId.trim());
			if (lease.branch?.trim()) activeBranches.push(lease.branch.trim().replace(/^refs\/heads\//, ""));
		}
		readingLeases = false;
		for (const a of res.actors) {
			if (TERMINAL_WORKTREE_ACTOR_STATUSES.has(a.status)) continue;
			if (typeof a.id === "string" && a.id.trim() !== "") activeActorIds.push(a.id.trim());
			if (typeof a.workDir === "string" && a.workDir.trim() !== "") workDirs.push(a.workDir.trim());
			const ws = a.workspace;
			if (ws && typeof ws === "object") {
				if ("root" in ws && typeof ws.root === "string" && ws.root.trim() !== "") {
					workDirs.push(ws.root.trim());
				}
				if (ws.kind === "worktree") {
					if (typeof ws.branch === "string" && ws.branch.trim() !== "") {
						activeBranches.push(ws.branch.trim().replace(/^refs\/heads\//, ""));
					}
					if (typeof ws.repo === "string" && ws.repo.trim() !== "") {
						repoDirs.push(ws.repo.trim());
					}
				}
			}
		}
		return { ok: true, workDirs, activeActorIds, activeBranches, repoDirs };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (isWindowsNamedPipe(endpoint) && code === "ENOENT") return { ok: false, reason: "kernel_unavailable" };
		return { ok: false, reason: readingLeases ? "worktree_leases_failed" : "kernel_rpc_error", error: err instanceof Error ? err.message : String(err) };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		await client.close().catch(() => {});
	}
}

export async function computeLatestWorktreeMtimeMs(
	worktreeDir: string,
	rootMtimeMs: number,
	cutoffMs: number,
): Promise<number> {
	let latest = rootMtimeMs;
	if (latest > cutoffMs) return latest;

	const statMtime = async (p: string): Promise<void> => {
		try {
			const st = await fsp.lstat(p);
			if (!st.isSymbolicLink() && st.mtimeMs > latest) latest = st.mtimeMs;
		} catch { /* ignore missing/unreadable entry */ }
	};

	const dotGitPath = path.join(worktreeDir, ".git");
	try {
		const gitStat = await fsp.lstat(dotGitPath);
		if (!gitStat.isSymbolicLink()) {
			if (gitStat.mtimeMs > latest) latest = gitStat.mtimeMs;
			if (latest > cutoffMs) return latest;
			const gitDir = gitStat.isFile()
				? ((await resolveLinkedWorktree(worktreeDir))?.gitDir ?? null)
				: gitStat.isDirectory()
					? dotGitPath
					: null;
			if (gitDir) {
				for (const rel of ["HEAD", "index"]) {
					await statMtime(path.join(gitDir, rel));
					if (latest > cutoffMs) return latest;
				}
			}
		}
	} catch { /* no .git or unreadable */ }

	const queue: string[] = [worktreeDir];
	let visited = 0;
	while (queue.length > 0 && visited < MAX_MTIME_SCAN_ENTRIES) {
		const dir = queue.shift()!;
		let dirEntries: fs.Dirent[];
		try { dirEntries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
		const isGitDir = path.basename(dir) === ".git";
		for (const ent of dirEntries) {
			if (visited >= MAX_MTIME_SCAN_ENTRIES) break;
			visited += 1;
			if (ent.name === "node_modules" || (isGitDir && ent.name === "objects") || ent.isSymbolicLink()) continue;
			const fullPath = path.join(dir, ent.name);
			let st: fs.Stats;
			try { st = await fsp.lstat(fullPath); } catch { continue; }
			if (st.isSymbolicLink()) continue;
			if (st.mtimeMs > latest) {
				latest = st.mtimeMs;
				if (latest > cutoffMs) return latest;
			}
			if (st.isDirectory()) queue.push(fullPath);
		}
	}
	return latest;
}

export function collectCandidateBaseDirs(
	primaryBaseDir: string,
	options: { baseDir?: string; sourceDir?: string; extraBaseDirs?: readonly string[]; explicitEnvProvided?: boolean },
	env: NodeJS.ProcessEnv,
	activePaths: readonly string[],
): string[] {
	const rawCandidates: string[] = [primaryBaseDir];
	if (options.extraBaseDirs) {
		for (const d of options.extraBaseDirs) {
			if (d && d.trim() !== "") rawCandidates.push(path.resolve(d));
		}
	}
	const hasExplicitBaseDir = Boolean(options.baseDir?.trim() || env.LEAF_WORKTREE_BASE_DIR?.trim());
	if (!hasExplicitBaseDir) {
		for (const anchor of [options.sourceDir, env.LEAF_WORKSPACE_DIR, env.LEAF_REPO_DIR]) {
			const sibling = siblingLeafWorktreesDir(anchor);
			if (sibling) rawCandidates.push(sibling);
		}
		for (const activePath of activePaths) {
			const parent = path.dirname(activePath);
			if (parent !== activePath && isDiscoveredWorktreeContainer(parent)) {
				rawCandidates.push(parent);
			}
		}
		rawCandidates.push(...discoverHomeXwtWorktreeContainers(env, options.explicitEnvProvided === true));
		rawCandidates.push(...tempWorktreeRoots());
	}
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const candidate of rawCandidates) {
		const canonical = safeRealpathOrResolve(candidate);
		if (!seen.has(canonical)) {
			seen.add(canonical);
			deduped.push(canonical);
		}
	}
	return deduped;
}

export interface WorktreeGcSnapshot {
	activeWorktrees: string[];
	activeActorIds: string[];
	activeBranches: string[];
}

export async function resolveActiveWorktreeSet(
	options: {
		kernelSockPath?: string | null;
		requireLiveCheck?: boolean;
		refreshSnapshot?: (candidate?: string) => Promise<WorktreeGcSnapshot | null>;
		activeWorktrees?: ReadonlySet<string> | readonly string[];
		secondaryActiveWorktrees?: ReadonlySet<string> | readonly string[];
		activeBranches?: ReadonlySet<string> | readonly string[];
		activeActorIds?: ReadonlySet<string> | readonly string[];
		rpcTimeoutMs?: number;
		signal?: AbortSignal;
	},
	env: NodeJS.ProcessEnv,
	recheck?: { candidate?: string },
): Promise<
	| {
			ok: true;
			activeNames: Set<string>;
			activePaths: string[];
			activeBranches: Set<string>;
			activeActorIds: Set<string>;
			observedRepos: Set<string>;
			hasLiveSource: boolean;
		}
	| { ok: false; skippedReason: string; error?: { path: string; error: string } }
> {
	const resolvedKernelSockPath = options.refreshSnapshot ? null :
		options.kernelSockPath === undefined
			? env.LEAF_KERNEL_SOCK?.trim() ||
				(env.LEAF_DATA_DIR?.trim()
					? path.join(env.LEAF_DATA_DIR.trim(), "kernel.sock")
					: env.LEAF_STATE_DB?.trim()
						? path.join(path.dirname(env.LEAF_STATE_DB.trim()), "kernel.sock")
						: null)
			: options.kernelSockPath?.trim() || null;

	const hasLiveSource = Boolean(resolvedKernelSockPath || options.refreshSnapshot);
	if (!hasLiveSource && (options.requireLiveCheck || options.activeWorktrees === undefined)) {
		return { ok: false, skippedReason: "no_active_source" };
	}

	const activeNames = new Set<string>();
	const activePaths: string[] = [];
	const activeBranches = new Set<string>();
	const activeActorIds = new Set<string>();
	const observedRepos = new Set<string>();
	const registerActive = (raw: string): void => {
		const trimmed = raw.trim();
		if (!trimmed) return;
		if (!trimmed.includes("/") && !trimmed.includes("\\")) {
			activeNames.add(trimmed);
			activeActorIds.add(trimmed);
		}
		const resolved = safeRealpathOrResolve(trimmed);
		activePaths.push(resolved);
		const base = path.basename(resolved);
		if (base && base !== "." && base !== "..") activeActorIds.add(base);
	};

	if (resolvedKernelSockPath) {
		const rpcTimeoutMs =
			typeof options.rpcTimeoutMs === "number" && Number.isFinite(options.rpcTimeoutMs) && options.rpcTimeoutMs > 0
				? options.rpcTimeoutMs
				: DEFAULT_KERNEL_RPC_TIMEOUT_MS;
		const rpcLookup = await loadActiveActorWorkDirs(resolvedKernelSockPath, rpcTimeoutMs, options.signal, env);
		if (!rpcLookup.ok) {
			return {
				ok: false,
				skippedReason: rpcLookup.reason,
				...(rpcLookup.error ? { error: { path: resolvedKernelSockPath, error: rpcLookup.error } } : {}),
			};
		}
		for (const workDir of rpcLookup.workDirs) registerActive(workDir);
		for (const id of rpcLookup.activeActorIds) activeActorIds.add(id);
		for (const b of rpcLookup.activeBranches) activeBranches.add(b);
		for (const repo of rpcLookup.repoDirs) observedRepos.add(safeRealpathOrResolve(repo));
	}
	if (recheck && options.refreshSnapshot) {
		const fresh = await options.refreshSnapshot(recheck.candidate);
		if (!fresh) return { ok: false, skippedReason: "coordinator_recheck_failed" };
		for (const item of fresh.activeWorktrees) registerActive(item);
		for (const id of fresh.activeActorIds) activeActorIds.add(id);
		for (const branch of fresh.activeBranches) activeBranches.add(branch.replace(/^refs\/heads\//, ""));
	}
	if (options.activeWorktrees) for (const item of options.activeWorktrees) registerActive(item);
	if (options.secondaryActiveWorktrees) for (const item of options.secondaryActiveWorktrees) registerActive(item);
	if (options.activeBranches) {
		for (const raw of options.activeBranches) {
			const trimmed = raw.trim().replace(/^refs\/heads\//, "");
			if (trimmed) activeBranches.add(trimmed);
		}
	}
	if (options.activeActorIds) {
		for (const raw of options.activeActorIds) {
			const trimmed = raw.trim();
			if (trimmed) activeActorIds.add(trimmed);
		}
	}
	return { ok: true, activeNames, activePaths, activeBranches, activeActorIds, observedRepos, hasLiveSource };
}

export async function resolveSafeCandidateBaseDirs(
	rawCandidates: readonly string[],
	isUnsafeBaseDir: (realDir: string) => boolean,
): Promise<{ realBaseDirs: string[]; skippedUnsafe: string[] }> {
	const realBaseDirs: string[] = [];
	const skippedUnsafe: string[] = [];
	const seenBaseDirs = new Set<string>();
	for (const candidateBase of rawCandidates) {
		try {
			const st = await fsp.stat(candidateBase);
			if (!st.isDirectory()) continue;
			const realBase = fs.realpathSync(candidateBase);
			if (seenBaseDirs.has(realBase)) continue;
			seenBaseDirs.add(realBase);
			if (isUnsafeBaseDir(realBase)) {
				skippedUnsafe.push(realBase);
				continue;
			}
			realBaseDirs.push(realBase);
		} catch { /* Candidate base dir does not exist; skip. */ }
	}
	return { realBaseDirs, skippedUnsafe };
}

export async function finalizeGcRepoCleanup(params: {
	reposToPrune: ReadonlySet<string>;
	reposToExpireArchives: ReadonlySet<string>;
	branchesToDeleteByRepo: ReadonlyMap<string, Array<{ branch: string; snapshot: BranchSnapshot }>>;
	deferBranchCleanup?: boolean;
	protectedBranches?: ReadonlySet<string>;
	protectedActorIds?: ReadonlySet<string>;
	recheckProtectedBranches?: () => Promise<{
		ok: boolean;
		protectedBranches: ReadonlySet<string>;
		protectedActorIds: ReadonlySet<string>;
		error?: string;
	}>;
	now: number;
}): Promise<{
	prunedBranches: string[];
	expiredArchiveRefs: string[];
	errors: Array<{ path: string; error: string }>;
}> {
	const prunedBranchesSet = new Set<string>();
	const expiredArchiveRefs: string[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const allRepos = new Set<string>([...params.reposToPrune, ...params.reposToExpireArchives]);
	for (const repoDir of allRepos) {
		const needsWorktreePrune = params.reposToPrune.has(repoDir);
		const repoBranches = params.branchesToDeleteByRepo.get(repoDir) ?? [];
		const shouldSweepOrphanBranches = !params.deferBranchCleanup;
		await withGitWorktreeLock(
			repoDir,
			needsWorktreePrune ? "gc.prune" : shouldSweepOrphanBranches ? "gc.sweep-branches" : "gc.expire-archives",
			async () => {
				if (needsWorktreePrune || shouldSweepOrphanBranches) {
					await pruneMissingWorktreeMetadata(repoDir).catch(() => {});
				}
				const fresh = repoBranches.length ? await params.recheckProtectedBranches?.() : undefined;
				if (fresh && !fresh.ok) {
					errors.push({ path: repoDir, error: fresh.error ?? "Could not verify active branches" });
					return;
				}
				for (const entry of repoBranches) {
					const owner = extractManagedBranchActorId(entry.branch);
					if ((fresh?.protectedBranches ?? params.protectedBranches)?.has(entry.branch) ||
						(owner && (fresh?.protectedActorIds ?? params.protectedActorIds)?.has(owner))) continue;
					if (await deleteManagedBranchAfterWorktreeRemoval(repoDir, entry.branch, { snapshot: entry.snapshot })) {
						prunedBranchesSet.add(entry.branch);
					}
				}
				if (shouldSweepOrphanBranches) {
					const protectedBranches = new Set(params.protectedBranches);
					for (const entry of repoBranches) protectedBranches.add(entry.branch);
					const orphanRes = await pruneOrphanManagedBranchesInRepo(repoDir, {
						protectedBranches,
						protectedActorIds: params.protectedActorIds ?? new Set<string>(),
						...(params.recheckProtectedBranches ? { recheckProtected: params.recheckProtectedBranches } : {}),
					});
					for (const b of orphanRes.prunedBranches) prunedBranchesSet.add(b);
					if (orphanRes.errors.length > 0) errors.push(...orphanRes.errors);
				}
				const expiry = await expireArchivedWorktreeRefs(repoDir, { now: params.now }).catch(() => null);
				if (expiry && expiry.expired.length > 0) expiredArchiveRefs.push(...expiry.expired);
			},
		).catch(() => {});
	}
	return { prunedBranches: [...prunedBranchesSet], expiredArchiveRefs, errors };
}

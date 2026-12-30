import path from "node:path";
import { finalizeGcRepoCleanup, resolveActiveWorktreeSet } from "../gc-scan.ts";
import type { PruneOrphanWorktreesOptions, OrphanWorktreeGcReport } from "./types.ts";

export async function finalizeGcReport(params: {
	report: OrphanWorktreeGcReport;
	options: PruneOrphanWorktreesOptions;
	env: NodeJS.ProcessEnv;
	activeBranches: ReadonlySet<string>;
	activeActorIds: ReadonlySet<string>;
	hasLiveSource: boolean;
	mergeLiveSecondaryInto: (entries: readonly string[], namesOut: Set<string>, pathsOut: string[], actorIdsOut?: Set<string>) => void;
	reposToPrune: Set<string>;
	reposToExpireArchives: Set<string>;
	branchesToDeleteByRepo: Map<string, Array<{ branch: string; snapshot: import("../branch-cleanup.ts").BranchSnapshot }>>;
	now: number;
}): Promise<OrphanWorktreeGcReport> {
	const { report, options, env, activeBranches, activeActorIds } = params;
	const protectedBranches = new Set<string>(activeBranches);
	const protectedActorIds = new Set<string>(activeActorIds);
	for (const p of [...report.skippedActive, ...report.skippedRecent, ...report.skippedUnsafe]) {
		const base = path.basename(p);
		if (base && base !== "." && base !== "..") protectedActorIds.add(base);
	}
	const recheckProtectedBranches = async (): Promise<{
		ok: boolean;
		protectedBranches: ReadonlySet<string>;
		protectedActorIds: ReadonlySet<string>;
		error?: string;
	}> => {
		const freshBranches = new Set<string>(protectedBranches);
		const freshActorIds = new Set<string>(protectedActorIds);
		if (params.hasLiveSource) {
			const freshRes = await resolveActiveWorktreeSet(options, env, {});
			if (!freshRes.ok) {
				if (options.refreshSnapshot) report.skippedReason = freshRes.skippedReason;
				return {
					ok: false,
					protectedBranches: freshBranches,
					protectedActorIds: freshActorIds,
					error: freshRes.error?.error ?? `Fail-closed GC orphan-branch Kernel recheck skipped (${freshRes.skippedReason})`,
				};
			}
			for (const b of freshRes.activeBranches) freshBranches.add(b);
			for (const id of freshRes.activeActorIds) freshActorIds.add(id);
		}
		if (options.getSecondaryActiveWorktrees) {
			try {
				params.mergeLiveSecondaryInto(await options.getSecondaryActiveWorktrees(), new Set(), [], freshActorIds);
			} catch (err) {
				return {
					ok: false,
					protectedBranches: freshBranches,
					protectedActorIds: freshActorIds,
					error: `Fail-closed GC orphan-branch active recheck failed: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}
		return { ok: true, protectedBranches: freshBranches, protectedActorIds: freshActorIds };
	};
	const finalized = await finalizeGcRepoCleanup({
		reposToPrune: params.reposToPrune,
		reposToExpireArchives: params.reposToExpireArchives,
		branchesToDeleteByRepo: params.branchesToDeleteByRepo,
		deferBranchCleanup: options.deferBranchCleanup,
		protectedBranches,
		protectedActorIds,
		recheckProtectedBranches,
		now: params.now,
	});
	if (finalized.prunedBranches.length > 0) report.prunedBranches = finalized.prunedBranches;
	if (finalized.expiredArchiveRefs.length > 0) report.expiredArchiveRefs = finalized.expiredArchiveRefs;
	if (finalized.errors.length > 0) report.errors.push(...finalized.errors);
	return report;
}

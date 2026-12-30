import { ApiError } from "@/core/protocol/types.ts";
import { apiFetch } from "./api.ts";

type IssueDiffFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange" | "A" | "M" | "D" | "R" | "C" | "T" | "U";
export type IssueDiffPatchReason = null | "binary" | "symlink" | "submodule" | "timeout" | "unsafe" | "size_limit" | "line_limit";

export interface IssueDiffReviewSummary {
	id: string; actorId: string; branch: string; base: string; head: string; target: string;
	state?: "active" | "merged"; commits: number; dirty: boolean; worktreeRemoved?: boolean;
	conflict: { state: "unknown" | "clean" | "conflicted" | "blocked"; reason?: string; target: string; targetHead: string; head: string; conflictFiles?: string[] };
	tests: {
		state: "unconfigured" | "passed" | "failed" | "incomplete" | "stale"; head: string;
		checks: Array<{ label: string; exitCode: number; finishedAt: number }>;
	};
	totals: { files: number; added: number; deleted: number }; partial: boolean;
	workspaceTotals?: IssueDiffReviewSummary["totals"]; sensitiveHiddenCount?: number; committedSensitiveHiddenCount?: number; githubCompareUrl?: string;
}
export interface IssueDiffFileEntry {
	id: string; path: string; oldPath: string | null;
	stage?: "staged" | "unstaged" | "untracked"; status: IssueDiffFileStatus;
	added: number; deleted: number; binary: boolean;
}
interface IssueDiffReviewDetail extends IssueDiffReviewSummary { files: IssueDiffFileEntry[]; workspaceFiles?: IssueDiffFileEntry[]; }
export interface IssueDiffPatchResult { head: string; patch: string; truncated: boolean; reason: IssueDiffPatchReason; }
interface DiffFetchOptions { signal?: AbortSignal; fetchImpl?: typeof fetch; }

const diffPath = (issueId: string, query?: string) => `/api/issues/${encodeURIComponent(issueId)}/diff${query ? `?${query}` : ""}`;

export type ReviewAction = "path" | "preflight" | "discard" | "merge" | "open-in-editor" | "apply_local" | "prepare_pr";
export function reviewAction(
	issueId: string,
	review: IssueDiffReviewSummary,
	action: ReviewAction,
	fetchImpl?: typeof fetch,
	cleanup = false,
	options: { mode?: "merge" | "squash"; message?: string; confirmSensitive?: boolean } = {},
) {
	return apiFetch<{
		path?: string;
		opened?: boolean;
		removed?: boolean;
		ok?: boolean;
		githubCompareUrl?: string;
		sensitiveHiddenCount?: number;
		committedSensitiveHiddenCount?: number;
	}>(diffPath(issueId, `review=${encodeURIComponent(review.id)}`), {
		method: "POST", fetchImpl,
		timeoutMs: action === "prepare_pr" || action === "apply_local" || action === "merge" ? 180_000 : undefined,
		body: { action, confirm: action === "discard" || cleanup ? review.branch : undefined,
			confirmSensitive: (action === "merge" || action === "apply_local") && options.confirmSensitive ? true : undefined,
			cleanup: cleanup || undefined, mode: action === "merge" && options.mode === "squash" ? "squash" : undefined,
			message: action === "merge" && options.mode === "squash" && options.message?.trim() ? options.message : undefined },
	});
}

export async function fetchIssueDiffReviews(issueId: string, opts: DiffFetchOptions = {}): Promise<IssueDiffReviewSummary[]> {
	const res = await apiFetch<{ reviews?: IssueDiffReviewSummary[] }>(diffPath(issueId), { signal: opts.signal, fetchImpl: opts.fetchImpl });
	return Array.isArray(res?.reviews) ? res.reviews : [];
}

export function fetchIssueDiffFiles(issueId: string, reviewId: string, opts: DiffFetchOptions = {}): Promise<IssueDiffReviewDetail> {
	return apiFetch<IssueDiffReviewDetail>(diffPath(issueId, `review=${encodeURIComponent(reviewId)}`), { signal: opts.signal, fetchImpl: opts.fetchImpl });
}

export function fetchIssueDiffPatch(issueId: string, reviewId: string, fileId: string, opts: DiffFetchOptions = {}): Promise<IssueDiffPatchResult> {
	return apiFetch<IssueDiffPatchResult>(diffPath(issueId, `review=${encodeURIComponent(reviewId)}&file=${encodeURIComponent(fileId)}`), { signal: opts.signal, fetchImpl: opts.fetchImpl });
}
export const isStaleDiffError = (err: unknown): boolean =>
	err instanceof ApiError && (err.status === 409 || err.code.toUpperCase() === "STALE_SNAPSHOT");
export const isSilentDiffError = (err: unknown): boolean =>
	err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404);

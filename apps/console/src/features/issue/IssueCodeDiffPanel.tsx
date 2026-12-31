import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { ConfirmPopover } from "@/ui/primitives/Tooltip.tsx";
import { revealArtifactMatch } from "@leaf/platform/artifact-bridge";
import { ApiError, type WireActor } from "@/core/protocol/types.ts";
import { BoundedMap } from "@/core/state/bounded-map.ts";
import { displayActorName } from "@/core/state/actor-label.ts";
import { injectComposerDraft } from "@/core/state/draft-injection.ts";
import { onWorkspaceDraftsReset } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue } from "@/core/state/drafts.ts";
import { addDraftAnnotation, packDraftAnnotations, readDraftAnnotations, removeDraftAnnotation, subscribeDraftAnnotations, type DraftAnnotation } from "@/core/state/artifact-annotations.ts";
import { errorMessage, isAbortError, rovingTabKey } from "@/core/state/utils.ts";
import {
	fetchIssueDiffFiles, fetchIssueDiffPatch, fetchIssueDiffReviews, reviewAction, isSilentDiffError, isStaleDiffError,
	type ReviewAction, type IssueDiffFileEntry, type IssueDiffPatchReason, type IssueDiffPatchResult, type IssueDiffReviewSummary,
} from "@/data/issue-diff.ts";
import { Badge, Button, CodeDiffView, copyText, showToast, useElementSelection, type BadgeTone } from "@/ui/index.ts";
import { ChevronDown, ChevronRight, FileCode2, GitBranch, MessageSquarePlus, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { lazy, Suspense } from "react";
import { useAnnotationHighlights } from "@/ui/artifact/use-annotation-highlights.ts";
import type { PendingArtifactAnnotation } from "@/ui/artifact/ArtifactAnnotationRail.tsx";

const ArtifactAnnotationRail = lazy(() => import("@/ui/artifact/ArtifactAnnotationRail.tsx").then(module => ({ default: module.ArtifactAnnotationRail })));

type Selection = { open: boolean; reviewId: string | null; branch?: string; file: IssueDiffFileEntry | null };
const selections = new BoundedMap<string, Selection>(32);
onWorkspaceDraftsReset(() => selections.clear());
// Gateway review IDs include the porcelain paths and workspace numstat.
// Untracked line counts and hidden files also need explicit comparison.
const fingerprint = (r: IssueDiffReviewSummary) => JSON.stringify([r.id, r.head, r.base, r.dirty, r.totals, r.workspaceTotals, r.sensitiveHiddenCount, r.committedSensitiveHiddenCount]);
const TEST_META: Record<IssueDiffReviewSummary["tests"]["state"], { label: string; tone: BadgeTone }> = {
	passed: { label: "测试通过", tone: "ok" }, failed: { label: "测试失败", tone: "danger" },
	incomplete: { label: "测试不完整", tone: "warn" }, stale: { label: "测试验证已过期", tone: "warn" }, unconfigured: { label: "尚未运行测试验证", tone: "neutral" },
};
const CONFLICT_META: Record<IssueDiffReviewSummary["conflict"]["state"], { label: string; tone: BadgeTone }> = {
	clean: { label: "无冲突", tone: "ok" }, conflicted: { label: "存在冲突", tone: "danger" },
	blocked: { label: "未在目标分支", tone: "warn" }, unknown: { label: "冲突未预检", tone: "neutral" },
};
const FILE_STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
	a: { label: "新增", tone: "ok" }, added: { label: "新增", tone: "ok" }, d: { label: "删除", tone: "danger" }, deleted: { label: "删除", tone: "danger" },
	r: { label: "重命名", tone: "info" }, renamed: { label: "重命名", tone: "info" }, c: { label: "复制", tone: "info" }, copied: { label: "复制", tone: "info" },
	m: { label: "修改", tone: "neutral" }, modified: { label: "修改", tone: "neutral" }, t: { label: "类型变更", tone: "warn" }, typechange: { label: "类型变更", tone: "warn" }, u: { label: "未合并", tone: "danger" },
};
const fileStatusMeta = (s: string) => FILE_STATUS_META[s.trim().toLowerCase()] ?? { label: s, tone: "neutral" as BadgeTone };
const PATCH_REASON_TEXT: Record<Exclude<IssueDiffPatchReason, null>, string> = {
	binary: "二进制文件，仅展示变更状态。", symlink: "符号链接不解引用，仅展示统计。", submodule: "子模块变更，仅展示统计。",
	timeout: "计算补丁超时，可刷新后重试。", unsafe: "该补丁无法安全展示，仅提供统计信息。",
	size_limit: "补丁体积超出上限，仅展示部分差异。", line_limit: "补丁行数超出上限，仅展示部分差异。",
};
const stageLabels = { staged: "已暂存", unstaged: "未暂存", untracked: "未跟踪" };
const DIFF_LAYOUT_MEMORY = new BoundedMap<string, number>(256);
const shortSha = (sha: string) => sha?.slice(0, 7) ?? "";
const fileDisplayPath = (f: IssueDiffFileEntry) => (f.oldPath ? `${f.oldPath} → ${f.path}` : f.path);

function selectedDiffLines(): { start: number; end: number } | undefined {
	const selection = typeof window !== "undefined" ? window.getSelection() : null;
	if (!selection?.rangeCount || selection.isCollapsed) return;
	const line = (node: Node | null) => {
		const row = (node?.parentElement ?? node as HTMLElement | null)?.closest<HTMLElement>("[data-diff-line]");
		return Number(row?.dataset.newLine ?? row?.dataset.oldLine ?? row?.dataset.lineIndex);
	};
	const start = line(selection.anchorNode), end = line(selection.focusNode);
	return start && end ? { start, end } : undefined;
}

function DiffTotals({ totals }: { totals: IssueDiffReviewSummary["totals"] }) {
	return <span className="font-mono num-tabular">{totals.files} 文件{" "}
		<span className="text-diff-add-ink">+{totals.added}</span>{" "}
		<span className="text-diff-del-ink">-{totals.deleted}</span>
	</span>;
}

function DiffAlert({ tone = "danger", message, actionLabel = "重试", onAction, disabled, withIcon, className = "", attrs, btnAttr }: {
	tone?: "danger" | "warn"; message: string; actionLabel?: string; onAction: () => void; disabled?: boolean; withIcon?: boolean;
	className?: string; attrs?: Record<string, string>; btnAttr?: Record<string, string>;
}) {
	const toneCls = tone === "warn" ? "border-warn-edge bg-warn-surface text-warn-ink" : "border-danger-edge bg-danger-surface text-danger-ink";
	return <div role="alert" {...attrs} className={`flex items-center justify-between gap-2 ${className || `rounded-sm border px-3 py-2 ${toneCls}`}`}>
		<span>{message}</span>
		<Button size="sm" variant="secondary" disabled={disabled} {...btnAttr} onClick={onAction}>
			{withIcon && <RefreshCw className="size-3" aria-hidden="true" />}<span>{actionLabel}</span>
		</Button>
	</div>;
}

function MergeConfirmation({ review, cleanup, onClose, onConfirm }: {
	review: IssueDiffReviewSummary; cleanup: boolean; onClose: () => void; onConfirm: () => void;
}) {
	const passed = review.tests.state === "passed";
	return <Dialog open onClose={onClose} className="[--container-dialog:420px]"
		title={passed ? "确认合并代码改动？" : "尚未通过测试验证，确认仍要合并？"}
		description={passed ? "将把当前工单分支的提交合并入目标主分支。" : "当前分支测试尚未运行或未通过，合并后可能影响目标主分支。"}
		footer={<>
			<Button data-autofocus="" onClick={onClose}>取消</Button>
			<Button variant={passed && !cleanup ? "primary" : "danger"} onClick={onConfirm}>
				{cleanup ? "合并并清理" : passed ? "确认合并" : "仍要合并"}
			</Button>
		</>}>
		<code className="break-all">{review.branch} → {review.target}</code>
		{cleanup && <span> · 合并后清理工作区</span>}
	</Dialog>;
}

function settleDiff<T>(ctrl: AbortController, request: Promise<T>, done: () => void,
	success: (value: T) => void, failure: (error: unknown) => void, isCurrent = () => true) {
	const current = () => !ctrl.signal.aborted && isCurrent();
	void request.then(
		(value) => { if (current()) { done(); success(value); } },
		(err) => { if (current() && !isAbortError(err)) { done(); failure(err); } },
	);
}

interface PanelProps {
	issueId: string; actorsMap: ReadonlyMap<string, WireActor>; fetchImpl?: typeof fetch;
	deferMs?: number; updatedAt?: number; workerStatus?: WireActor["status"];
}
export function IssueCodeDiffPanel(props: PanelProps) {
	return <ReviewPanel key={props.issueId} {...props} />;
}

function ReviewPanel({ issueId, actorsMap, fetchImpl, deferMs = 0, updatedAt = 0, workerStatus }: PanelProps) {
	const [saved] = useState(() => selections.get(issueId));
	const annotationKey = draftKeyForIssue(issueId);
	const [annotations, setAnnotations] = useState<DraftAnnotation[]>(() => readDraftAnnotations(annotationKey));
	const [pendingAnnotation, setPendingAnnotation] = useState<PendingArtifactAnnotation | null>(null);
	const [focusAnnotation, setFocusAnnotation] = useState<DraftAnnotation | null>(null);
	useEffect(() => { setAnnotations(readDraftAnnotations(annotationKey)); return subscribeDraftAnnotations(annotationKey, setAnnotations); }, [annotationKey]);
	const [busy, setBusy] = useState<string | null>(null);
	const discardButton = useRef<HTMLButtonElement>(null);
	const [confirmation, setConfirmation] = useState<{ review: IssueDiffReviewSummary; action: "merge" | "discard" }>();
	const [cleanupId, setCleanupId] = useState<string | null>(null);
	const [mergeMode, setMergeMode] = useState<"merge" | "squash">("merge");
	const [commitMessage, setCommitMessage] = useState("");
	const [preparedPr, setPreparedPr] = useState<string | null>(null);
	const [reviews, setReviews] = useState<IssueDiffReviewSummary[]>([]);
	const [loadedIssueId, setLoadedIssueId] = useState<string | null>(null), [refreshing, setRefreshing] = useState(false);
	const [summaryError, setSummaryError] = useState<string | null>(null), [open, setOpen] = useState(saved?.open ?? false);
	const [selectedReviewId, setSelectedReviewId] = useState(saved?.reviewId ?? null);
	const [filesByReview, setFilesByReview] = useState<Record<string, IssueDiffFileEntry[]>>({}), [filesLoading, setFilesLoading] = useState(false);
	const [filesErrorByReview, setFilesErrorByReview] = useState<Record<string, string>>({}), [filesRetryNonce, setFilesRetryNonce] = useState(0);
	const [staleByReview, setStaleByReview] = useState<Record<string, boolean>>({}), [selection, setSelection] = useState(saved?.file ?? null);
	const [patchByKey, setPatchByKey] = useState<Record<string, IssueDiffPatchResult>>({}), [patchLoading, setPatchLoading] = useState(false);
	const [patchError, setPatchError] = useState<{ key: string; message: string } | null>(null), [refreshNonce, setRefreshNonce] = useState(0);
	const loadedIssueIdRef = useRef<string | null>(null), patchCtrlRef = useRef<AbortController | null>(null), patchBoxRef = useRef<HTMLDivElement>(null), diffCodeRef = useRef<HTMLDivElement>(null), reviewTabListRef = useRef<HTMLDivElement>(null);
	const reviewsRef = useRef({ reviews, selectedReviewId }), manualRefresh = useRef(false);
	reviewsRef.current = { reviews, selectedReviewId };
	loadedIssueIdRef.current = loadedIssueId;
	const previousUpdatedAtRef = useRef(updatedAt), previousWorkerStatusRef = useRef(workerStatus), refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const layoutRef = useRef<HTMLElement>(null);
	const rememberedLayout = DIFF_LAYOUT_MEMORY.get(issueId);

	useEffect(() => () => clearTimeout(refreshTimer.current), []);
	useEffect(() => {
		const changedAt = updatedAt > previousUpdatedAtRef.current;
		const becameIdle = previousWorkerStatusRef.current === "running" && workerStatus === "idle";
		previousUpdatedAtRef.current = updatedAt;
		previousWorkerStatusRef.current = workerStatus;
		if (changedAt || becameIdle) {
			clearTimeout(refreshTimer.current);
			refreshTimer.current = setTimeout(() => setRefreshNonce(n => n + 1), 300);
		}
	}, [issueId, updatedAt, workerStatus]);

	const abortPatch = useCallback(() => {
		patchCtrlRef.current?.abort();
		patchCtrlRef.current = null;
		setPatchLoading(false);
	}, []);

	useEffect(() => () => patchCtrlRef.current?.abort(), []);
	useEffect(() => setConfirmation(undefined), [issueId, open, selectedReviewId, refreshNonce, cleanupId, mergeMode, commitMessage]);
	useEffect(() => {
		if (!fetchImpl && typeof fetch !== "function") return;
		const ctrl = new AbortController(), isRefresh = loadedIssueIdRef.current === issueId;
		setSummaryError(null);
		if (isRefresh) setRefreshing(true);

		const run = () => {
			if (ctrl.signal.aborted) return;
			settleDiff(ctrl, fetchIssueDiffReviews(issueId, { signal: ctrl.signal, fetchImpl }),
				() => { setLoadedIssueId(issueId); setRefreshing(false); },
				(list) => {
					const { reviews: previous, selectedReviewId: id } = reviewsRef.current;
					const prior = previous.find(r => r.id === id);
					const kept = list.find(r => r.id === id) ?? list.find(r => r.branch && r.branch === (prior?.branch ?? saved?.branch))
						?? list.find(r => r.actorId && r.actorId === prior?.actorId);
					setReviews(list);
					setSelectedReviewId(kept?.id ?? list[0]?.id ?? null);
					if (isRefresh) {
						// A different branch can advance or move in the list while the
						// user is selecting text. Expire only snapshots that changed.
						const signatures = new Set(list.map(fingerprint));
						const expired = previous.filter(r => manualRefresh.current || !signatures.has(fingerprint(r))).map(r => r.id);
						if (expired.length) {
							const retain = <T,>(cache: Record<string, T>) => Object.fromEntries(Object.entries(cache).filter(([key]) => !expired.includes(key)));
							setFilesByReview(retain); setFilesErrorByReview(retain); setStaleByReview(retain);
							setPatchByKey(cache => Object.fromEntries(Object.entries(cache).filter(([key]) => !expired.some(rev => key.startsWith(`${rev}:`)))));
							if (id && expired.includes(id)) { abortPatch(); setPatchError(null); }
						}
					}
					manualRefresh.current = false;
				},
				(err) => {
					if (isSilentDiffError(err)) { setReviews([]); setSelectedReviewId(null); }
					else setSummaryError(errorMessage(err, "加载代码变更失败"));
				});
		};
		const timer = deferMs > 0 && refreshNonce === 0 ? setTimeout(run, deferMs) : null;
		if (timer === null) run();
		return () => { if (timer !== null) clearTimeout(timer); ctrl.abort(); };
	}, [issueId, fetchImpl, refreshNonce, deferMs, abortPatch, saved]);

	const activeReview = reviews.find((r) => r.id === selectedReviewId) ?? reviews[0] ?? null;
	const activeReviewId = activeReview?.id ?? null, merged = activeReview?.state === "merged";
	useEffect(() => {
		setMergeMode("merge");
		setCommitMessage("");
	}, [activeReviewId]);
	const activeFiles = activeReviewId ? filesByReview[activeReviewId] : undefined;
	const selectedFile = activeFiles?.find(f => f.id === selection?.id)
		?? activeFiles?.find(f => f.path === selection?.path && f.stage === selection?.stage) ?? null;
	const selectedFileId = selectedFile?.id ?? null;
	useLayoutEffect(() => {
		if (activeReview) selections.set(issueId, { open, reviewId: activeReview.id, branch: activeReview.branch, file: activeFiles ? selectedFile : selection });
	}, [issueId, open, activeReview, activeFiles, selectedFile, selection]);
	const isActiveStale = Boolean(activeReviewId && staleByReview[activeReviewId]);
	const activeFilesError = activeReviewId ? (filesErrorByReview[activeReviewId] ?? null) : null;
	const { selectedText: selectedDiffText, syncSelection: syncDiffSelection, clearSelection: clearDiffSelection } =
		useElementSelection(diffCodeRef, Boolean(open && selectedFileId), `${issueId}|${activeReviewId ?? ""}|${selectedFileId ?? ""}`);

	useEffect(() => {
		if (!open || !activeReviewId || refreshing || activeFiles || isActiveStale) return setFilesLoading(false);
		const ctrl = new AbortController();
		setFilesLoading(true);
		setFilesErrorByReview((prev) => { if (!(activeReviewId in prev)) return prev; const next = { ...prev }; delete next[activeReviewId]; return next; });
		settleDiff(ctrl, fetchIssueDiffFiles(issueId, activeReviewId, { signal: ctrl.signal, fetchImpl }),
			() => setFilesLoading(false),
			(detail) => setFilesByReview((prev) => ({ ...prev, [activeReviewId]: [...(detail.workspaceFiles ?? []), ...(detail.files ?? [])] })),
			(err) => {
				if (isStaleDiffError(err)) setStaleByReview((prev) => ({ ...prev, [activeReviewId]: true }));
				else setFilesErrorByReview((prev) => ({ ...prev, [activeReviewId]: errorMessage(err, "加载变更文件清单失败") }));
			});
		return () => ctrl.abort();
	}, [open, issueId, activeReviewId, refreshing, activeFiles, isActiveStale, filesRetryNonce, fetchImpl]);

	const loadFilePatch = useCallback((reviewId: string, fileId: string) => {
		const key = `${reviewId}:${fileId}`;
		abortPatch();
		setPatchError(null);
		const ctrl = new AbortController();
		patchCtrlRef.current = ctrl;
		setPatchLoading(true);
		settleDiff(ctrl, fetchIssueDiffPatch(issueId, reviewId, fileId, { signal: ctrl.signal, fetchImpl }),
			() => { patchCtrlRef.current = null; setPatchLoading(false); },
			(res) => setPatchByKey((prev) => ({ ...prev, [key]: res })),
			(err) => {
				if (isStaleDiffError(err)) setStaleByReview((prev) => ({ ...prev, [reviewId]: true }));
				else setPatchError({ key, message: errorMessage(err, "加载文件差异失败") });
			}, () => patchCtrlRef.current === ctrl);
	}, [abortPatch, fetchImpl, issueId]);

	const handleSelectFile = (file: IssueDiffFileEntry) => {
		abortPatch();
		setSelection(selectedFileId === file.id ? null : file);
		setPatchError(null);
	};
	const patchKey = activeReviewId && selectedFileId ? `${activeReviewId}:${selectedFileId}` : null;
	const cachedPatch = patchKey ? patchByKey[patchKey] : undefined;
	useAnnotationHighlights(diffCodeRef, annotations, open && cachedPatch?.patch && !isActiveStale ? selectedFile?.path : undefined, selectedFile?.oldPath);
	useEffect(() => {
		if (open && activeReviewId && selectedFileId && !cachedPatch && !isActiveStale && !patchCtrlRef.current && !patchError)
			loadFilePatch(activeReviewId, selectedFileId);
	}, [open, activeReviewId, selectedFileId, cachedPatch, isActiveStale, patchError, loadFilePatch]);

	// Workspace contents can change without a new path or line count. Keep
	// the old DOM (and browser selection) until a changed patch arrives.
	const previousSummary = useRef(activeReview);
	useEffect(() => {
		const prev = previousSummary.current;
		previousSummary.current = activeReview;
		if (open && activeReview && prev !== activeReview && prev?.id === activeReview.id && selectedFile?.stage && cachedPatch && !isActiveStale)
			loadFilePatch(activeReview.id, selectedFile.id);
	}, [activeReview, open, selectedFile, cachedPatch, isActiveStale, loadFilePatch]);

	useEffect(() => {
		if (selectedFileId) patchBoxRef.current?.scrollIntoView?.({ block: "nearest" });
		if (activeReviewId && reviews.length > 1)
			Array.from(reviewTabListRef.current?.querySelectorAll<HTMLButtonElement>("[data-code-diff-review]") ?? [])
				.find((b) => b.dataset.codeDiffReview === activeReviewId)?.scrollIntoView?.({ block: "nearest", inline: "nearest" }); }, [selectedFileId, activeReviewId, reviews.length]);

	const actorLabel = (id: string) => displayActorName(actorsMap.get(id)?.name ?? id, id);
	const conflictNote = activeReview?.conflict.state === "conflicted"
		? `（当前与目标分支存在合并冲突，请先消解冲突文件并验证通过${activeReview.conflict.conflictFiles?.length ? `：${activeReview.conflict.conflictFiles.join("、")}` : ""}）`
		: "";
	const reviewContext = activeReview ? [
		activeReview.branch && `分支 \`${activeReview.branch}\``,
		`${merged ? "已合入提交" : "提交"} \`${shortSha(activeReview.head)}\``,
		activeReview.actorId && `协作者 ${actorLabel(activeReview.actorId)}`,
	].filter(Boolean).join("，") : "";
	const handleQuoteReview = () => {
		if (!activeReview) return;
		const file = activeFiles?.find((f) => f.id === selectedFileId);
		const lines = [
			`关于代码变更（${reviewContext}）：${conflictNote}`,
			...(file ? [`- 文件${file.stage ? `（${stageLabels[file.stage]}，未提交）` : ""}：\`${file.path}\``] : [`- 变更统计：${activeReview.totals.files} 个文件（+${activeReview.totals.added} / -${activeReview.totals.deleted}）`]),
			"- 验收意见：",
		];
		injectComposerDraft(draftKeyForIssue(issueId), lines.join("\n"), "append", `code-review:${issueId}:${activeReview.id}`);
		showToast({ message: "已将提交验收上下文加入草稿", tone: "ok" });
	};
	const handleQuoteSelection = () => {
		if (!activeReview || !selectedDiffText) return;
		const file = activeFiles?.find((f) => f.id === selectedFileId);
		if (!file) return;
		const fence = "`".repeat(Math.max(3, ...Array.from(selectedDiffText.matchAll(/`+/g), (m) => m[0].length + 1)));
		const stageNote = file.stage ? `（${stageLabels[file.stage]}，未提交）` : "";
		const snippet = [`关于 \`${file.path}\`${stageNote}（${reviewContext}）：${conflictNote}`, `${fence}diff`, selectedDiffText, fence].join("\n");
		injectComposerDraft(draftKeyForIssue(issueId), snippet, "append", `code-diff-sel:${issueId}:${activeReview.id}:${file.id}`);
		clearDiffSelection();
		showToast({ message: "已将选中代码片段加入草稿", tone: "ok" });
	};

	const refresh = () => { clearTimeout(refreshTimer.current); manualRefresh.current = true; setRefreshNonce(n => n + 1); };
	const cleanup = activeReview?.id === cleanupId && !activeReview.worktreeRemoved;
	const runAction = async (review: IssueDiffReviewSummary, action: "branch" | ReviewAction, confirmed = false) => {
		if (!confirmed && (action === "discard" || action === "merge")) return setConfirmation({ review, action });
		setBusy(action === "merge" ? review.id : action);
		try {
			const result = action === "branch" ? { path: review.branch } : await reviewAction(issueId, review, action, fetchImpl, action === "merge" && cleanup, {
				mode: mergeMode, message: commitMessage,
			});
			if (action === "merge") {
				if (!result.ok) throw new Error("操作失败，请刷新重试");
				showToast({ tone: "ok", message: "代码已合并到目标分支" });
				if (result.removed === false) showToast({ tone: "warn", message: "工作区清理失败，请刷新并检查锁定状态。" });
				setCleanupId(null);
				refresh();
			} else if (action === "discard") {
				showToast({ tone: "ok", message: "已移除工作区" });
				refresh();
			} else if (action === "preflight") {
				const hidden = result.committedSensitiveHiddenCount ?? 0;
				showToast(hidden > 0
					? { tone: "warn", message: `${review.branch} → ${review.target} 含 ${hidden} 个已隐藏的本地敏感文件` }
					: { tone: "ok", message: `${review.branch} → ${review.target} 无冲突，尚未合入` });
			} else if (action === "apply_local") {
				if (!result.ok) throw new Error("操作失败，请刷新重试");
				showToast({ tone: "ok", message: "已将改动应用到本地工作区（未自动提交）" });
			} else if (action === "prepare_pr") {
				const url = result.githubCompareUrl;
				if (!result.ok || !url?.startsWith("https://github.com/") || url !== review.githubCompareUrl)
					throw new Error("操作失败，请刷新重试");
				// Keep a direct link if the browser blocks a popup after a slow push.
				setPreparedPr(review.id);
				window.open(url, "_blank", "noopener,noreferrer");
			} else if (!result.opened) {
				if (!result.path || !await copyText(result.path)) throw new Error("无法复制，请检查剪贴板权限");
				showToast({ tone: "ok", message: action === "open-in-editor" ? "已复制工作树路径" : "已复制" });
			}
		} catch (err) {
			if (err instanceof ApiError && (err.code === "REMOTE_CLIENT" || err.code === "remote-client")) showToast({ tone: "danger", message: "当前通过远端浏览器访问，无法直接唤起服务端本机编辑器" });
			else if (err instanceof ApiError && err.code === "MERGE_FAILED") {
				const details = err.details && typeof err.details === "object" ? err.details as Record<string, unknown> : null;
				const reason = typeof details?.reason === "string" ? details.reason : "";
				const message = reason === "target-branch" ? "主代码仓当前不在目标分支，请先切回目标分支后再合并"
					: reason === "dirty" ? (review.worktreeRemoved ? "主代码仓存在未提交改动，请先在主代码仓处理后再合并" : "目标分支或工作树存在未提交改动，请先处理后再合并")
					: reason === "conflict" ? "与目标分支存在代码冲突，请点「引用验收」交由助手消解后再合并"
					: reason === "signing" || reason === "identity" ? err.message
					: reason === "constraint" ? "主代码仓正处于变基或合并过程中，请先完成或中止后再试"
					: "目标分支存在冲突或未提交改动，请先在工作树中处理后再合并";
				showToast({ tone: "danger", message });
			}
			else if (err instanceof ApiError && err.code === "MERGE_CHECK_FAILED") {
				const details = err.details && typeof err.details === "object" ? err.details as Record<string, unknown> : null;
				const reason = typeof details?.reason === "string" ? details.reason : "";
				const message = reason === "target-branch"
					? "主代码仓当前不在目标分支，请先切回目标分支后再合并"
					: err.message || "无法完成合并预检，请刷新重试";
				showToast({ tone: "danger", message });
			}
			else if (err instanceof ApiError && err.code === "SENSITIVE_FILES_PRESENT") showToast({ tone: "danger", message: err.message });
			else if (err instanceof ApiError && err.code === "APPLY_LOCAL_CONFLICT") showToast({ tone: "danger", message: "本地工作区存在冲突改动，未能自动应用，请先处理冲突文件" });
			else if (err instanceof ApiError && err.code === "GITHUB_PUSH_FAILED") showToast({ tone: "danger", message: "推送远端分支失败，请检查本机 Git 远端权限" });
			else if (err instanceof ApiError && err.code === "APPLY_LOCAL_FAILED") {
				const details = err.details && typeof err.details === "object" ? err.details as Record<string, unknown> : null;
				const reason = typeof details?.reason === "string" ? details.reason : "";
				showToast({ tone: "danger", message: reason === "target-branch" && err.message ? err.message : "操作失败，请刷新重试" });
			}
			else if (isStaleDiffError(err)) setStaleByReview((prev) => ({ ...prev, [review.id]: true }));
			else showToast({ tone: "danger", message: errorMessage(err, "操作失败，请刷新重试") });
		} finally { setBusy(null); }
	};
	const loaded = loadedIssueId === issueId;
	useLayoutEffect(() => {
		const node = layoutRef.current;
		if (!loaded || summaryError || open) return;
		if (!activeReview) { DIFF_LAYOUT_MEMORY.set(issueId, 0); return; }
		if (!node) return;
		const record = () => {
			const height = Math.max(0, Math.ceil(node.getBoundingClientRect().height || node.offsetHeight));
			if (height) {
				const style = getComputedStyle(node);
				DIFF_LAYOUT_MEMORY.set(issueId, height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0));
			}
		};
		record();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(record);
		observer.observe(node);
		return () => observer.disconnect();
	}, [issueId, loaded, open, activeReview, summaryError]);
	useEffect(() => {
		const item = focusAnnotation;
		if (!item || !open || !selectedFileId || !cachedPatch?.patch || (item.sourceId !== selectedFile?.path && item.sourceId !== selectedFile?.oldPath)) return;
		const code = patchBoxRef.current?.querySelector<HTMLElement>("[data-artifact-code]");
		if (!code) return;
		if (!item.lineStart) { revealArtifactMatch(code, item.quote); return; }
		let attempts = 0;
		const jump = () => {
			let row: HTMLElement | null = null;
			for (const candidate of code.querySelectorAll<HTMLElement>(`[data-new-line="${item.lineStart}"],[data-old-line="${item.lineStart}"]`)) {
				if (candidate.textContent?.includes(item.quote)) { row = candidate; break; }
			}
			row ??= code.querySelector<HTMLElement>(`[data-line-index="${item.lineStart}"]`);
			if (row) { row.scrollIntoView({ behavior: "smooth", block: "center" }); revealArtifactMatch(code, item.quote); return; }
			if (++attempts >= 4) { revealArtifactMatch(code, item.quote); return; }
			code.scrollTop = Math.max(0, (item.lineStart! - 1) * 20);
			code.dispatchEvent(new Event("scroll", { bubbles: true }));
			if (typeof requestAnimationFrame === "function") requestAnimationFrame(jump); else setTimeout(jump, 0);
		};
		jump();
	}, [focusAnnotation, open, selectedFileId, selectedFile, cachedPatch]);
	if (!loaded) {
		if (rememberedLayout === 0) return null;
		return <section ref={layoutRef} aria-label="代码变更验收" data-issue-code-diff-placeholder="" style={{ minHeight: `${rememberedLayout ?? 60}px` }} />;
	}
	if (summaryError) {
		return (
			<section aria-label="代码变更验收" data-issue-code-diff="" className="my-3 flex items-center justify-between gap-2 rounded-lg border border-danger-edge bg-danger-surface/60 px-3 py-2 text-caption text-danger-ink">
				<span>{summaryError}</span>
				<Button size="sm" variant="secondary" onClick={refresh}><RefreshCw className="size-3" aria-hidden="true" /><span>重试</span></Button>
			</section>
		);
	}
	if (!activeReview) return null;

	const actionsDisabled = Boolean(busy) || refreshing || isActiveStale;
	const noCommits = activeReview.commits === 0;
	const mergeDisabled = actionsDisabled || activeReview.dirty || noCommits ||
		activeReview.conflict.state === "conflicted" || activeReview.conflict.state === "blocked";
	const testMeta = TEST_META[activeReview.tests.state], conflictMeta = CONFLICT_META[activeReview.conflict.state] ?? CONFLICT_META.unknown;
	const workspace = activeReview.workspaceTotals;
	const discardBlockedByVisibleChanges = activeReview.dirty &&
		(workspace ? workspace.files > 0 : (activeReview.sensitiveHiddenCount ?? 0) === 0);
	const hasSelectedCode = Boolean(selectedFile && selectedDiffText);
	const activePatch = cachedPatch;
	const activePatchError = patchKey && patchError?.key === patchKey ? patchError.message : null;
	const annotateSelectedCode = () => {
		if (!selectedFile || !selectedDiffText) return;
		const lines = selectedDiffLines(), lineStart = lines?.start, lineEnd = lines?.end;
		setPendingAnnotation({ sourceId: selectedFile.path, title: selectedFile.path, kind: "diff", quote: selectedDiffText, ...(lineStart !== undefined ? { lineStart } : {}), ...(lineEnd !== undefined ? { lineEnd } : {}) });
		clearDiffSelection();
	};
	const saveAnnotation = (annotation: DraftAnnotation) => { addDraftAnnotation(annotationKey, annotation); setPendingAnnotation(null); };
	const deleteAnnotation = (id: string) => { removeDraftAnnotation(annotationKey, id); };
	const selectAnnotation = (id: string) => {
		const item = annotations.find(annotation => annotation.id === id);
		if (!item) return;
		setOpen(true);
		setFocusAnnotation(item);
		const file = activeFiles?.find(candidate => candidate.path === item.sourceId || candidate.oldPath === item.sourceId);
		if (file && file.id !== selectedFileId) handleSelectFile(file);
	};
	const packAnnotations = () => { packDraftAnnotations(draftKeyForIssue(issueId), selectedFile?.path ?? "代码变更", annotations); };
	const clearAnnotations = () => { annotations.forEach(item => removeDraftAnnotation(annotationKey, item.id)); setPendingAnnotation(null); };

	return (
		<div className="my-3 flex min-w-0 items-start [container-type:inline-size] @max-[719px]:flex-col">
		<section ref={layoutRef} aria-label="代码变更验收" aria-busy={refreshing || undefined} data-issue-code-diff={activeReview.id} data-code-diff-refreshing={refreshing ? "true" : undefined} className="min-w-0 flex-1 overflow-hidden rounded-lg border border-card-edge bg-well/40 text-caption @max-[719px]:w-full @max-[719px]:flex-none">
			<div className="flex min-w-0 items-center justify-between gap-2 px-3 py-2">
				<button type="button" data-code-diff-toggle="" aria-expanded={open} onClick={() => { if (open) { abortPatch(); setPendingAnnotation(null); } setOpen((v) => !v); }}
					className="no-scrollbar flex min-w-0 flex-1 items-center gap-x-2 overflow-x-auto whitespace-nowrap text-left text-ink">
					{open ? <ChevronDown className="size-3.5 shrink-0 text-muted" aria-hidden="true" /> : <ChevronRight className="size-3.5 shrink-0 text-muted" aria-hidden="true" />}
					<GitBranch className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
					<span className="font-semibold">代码变更</span>
					<code className="max-w-[180px] truncate rounded bg-sheet px-1.5 py-0.5 font-mono text-[11px] text-ink-2">{activeReview.branch || shortSha(activeReview.head)}</code>
					<span className="text-muted num-tabular">{activeReview.commits} 提交</span>
					{(activeReview.totals.files > 0 || !activeReview.dirty) && <DiffTotals totals={activeReview.totals} />}
					{activeReview.dirty && <Badge tone="warn" data-diff-dirty="">含未提交改动</Badge>}
					{(activeReview.committedSensitiveHiddenCount ?? 0) > 0 && <Badge tone="warn" data-diff-sensitive-hidden="">含 {activeReview.committedSensitiveHiddenCount} 个已隐藏的本地敏感文件</Badge>}
					{workspace && workspace.files > 0 && <DiffTotals totals={workspace} />}
					{activeReview.tests.state !== "unconfigured" && <Badge tone={testMeta.tone} data-diff-tests-state={activeReview.tests.state}>{testMeta.label}</Badge>}
					{!isActiveStale && activeReview.conflict.state !== "unknown" && <Badge tone={conflictMeta.tone} data-diff-conflict-state={activeReview.conflict.state}>{conflictMeta.label}</Badge>}
					{merged ? <Badge tone="info" data-diff-merged="">已合入主干</Badge> : activeReview.worktreeRemoved && <Badge tone="neutral" data-diff-worktree-removed="">工作区已移除</Badge>}
					{activeReview.partial && <Badge tone="warn" data-diff-partial="">部分结果</Badge>}
					{refreshing && <span data-code-diff-refresh-status="" className="text-[11px] text-muted">刷新中…</span>}
				</button>
				<div className="flex shrink-0 items-center gap-1">
					<button type="button" data-code-diff-quote="" onClick={handleQuoteReview}
						title="将提交验收上下文加入工单草稿（不自动发送）"
						className="inline-flex h-6 items-center gap-1 rounded-sm border border-rule bg-sheet px-2 text-[11.5px] font-medium text-ink-2 transition-colors hover:border-edge hover:bg-hover hover:text-ink">
						<MessageSquarePlus className="size-3" aria-hidden="true" /><span>引用验收</span>
					</button>
					<button type="button" data-code-diff-refresh="" disabled={refreshing} aria-label="刷新代码变更" title="刷新代码变更" onClick={refresh}
						className="inline-flex size-6 items-center justify-center rounded-sm text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-60">
						<RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
					</button>
				</div>
			</div>

			{reviews.length > 1 &&
				<div
					ref={reviewTabListRef} role="tablist" aria-label="选择协作者分支"
					onKeyDown={(e) =>
						rovingTabKey(
							e, reviews.findIndex((r) => r.id === activeReview.id), reviews.length, (i) => { abortPatch(); setSelectedReviewId(reviews[i]!.id); setSelection(null); setPatchError(null); })}
					className="flex items-center gap-1 overflow-x-auto border-t border-rule bg-sheet/60 px-3 py-1.5">
					{reviews.map((r) => {
						const active = r.id === activeReview.id;
						const totals = r.dirty && !r.totals.files ? r.workspaceTotals : r.totals;
						return <button key={r.id} type="button" role="tab" tabIndex={active ? 0 : -1} aria-selected={active} data-code-diff-review={r.id}
							onClick={() => { abortPatch(); setSelectedReviewId(r.id); setSelection(null); setPatchError(null); }}
							className={`inline-flex h-6 shrink-0 items-center gap-1.5 rounded-sm border px-2 text-[11.5px] transition-colors ${active ? "border-transparent bg-selected font-medium text-ink" : "border-transparent text-muted hover:bg-hover hover:text-ink"}`}>
							{r.actorId && <span>{actorLabel(r.actorId)}</span>}
							<span className="font-mono text-[11px] opacity-80">{r.state === "merged" ? `已合入 ${shortSha(r.head)}` : r.branch}</span>
							{totals && (totals.files > 0 || !r.dirty) && <span className="font-mono text-[10.5px] num-tabular">({totals.files} 文件 +{totals.added}/-{totals.deleted})</span>}
						</button>;
					})}
				</div>}

			{open && (
				<div data-code-diff-body="" className="space-y-2 border-t border-rule bg-sheet p-3">
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted num-tabular">
						{activeReview.actorId && <span>协作者：<strong className="font-medium text-ink-2">{actorLabel(activeReview.actorId)}</strong></span>}
						<span>基线：<code className="font-mono">{shortSha(activeReview.base)}..{shortSha(activeReview.head)}</code></span>
						{activeReview.target && <span>目标分支：<code className="font-mono">{activeReview.target}</code></span>}
						{!merged && activeReview.tests.state === "unconfigured" && <span data-diff-tests-state="unconfigured">{testMeta.label}</span>}
						{!merged && activeReview.conflict.state === "unknown" && <span data-diff-conflict-state="unknown">{conflictMeta.label}</span>}
					</div>
					{!merged && <div className="flex flex-wrap items-center gap-2">
						<select data-review-merge-mode aria-label="合并改动" value={mergeMode} disabled={mergeDisabled}
							onChange={(event) => setMergeMode(event.target.value === "squash" ? "squash" : "merge")}
							className="h-7 rounded-sm border border-rule bg-sheet px-2 text-[11.5px] text-ink-2 disabled:opacity-60">
							<option value="merge" className="bg-sheet text-ink">保留提交合并</option>
							<option value="squash" className="bg-sheet text-ink">压缩为单次提交（Squash）</option>
						</select>
						{mergeMode === "squash" && <input data-review-commit-message aria-label="可选：自定义提交说明" value={commitMessage} disabled={mergeDisabled}
							onChange={(event) => setCommitMessage(event.target.value)} maxLength={4096}
							placeholder="可选：自定义提交说明"
							className="h-7 min-w-[180px] flex-1 rounded-sm border border-rule bg-sheet px-2 text-[11.5px] text-ink-2 placeholder:text-muted disabled:opacity-60" />}
						<Button size="sm" variant="primary" data-review-action="merge" disabled={mergeDisabled} onClick={() => void runAction(activeReview, "merge")}>
							{busy === activeReview.id ? "正在合并…" : cleanup ? "合并并清理" : "合并改动"}
						</Button>
						{!activeReview.worktreeRemoved && <label className="inline-flex items-center gap-1 text-muted">
							<input type="checkbox" disabled={mergeDisabled} checked={cleanup}
								onChange={(event) => setCleanupId(event.target.checked ? activeReview.id : null)} />合并后清理工作区
						</label>}
						{(["open-in-editor", "apply_local", "prepare_pr", "preflight", "branch", "path", "discard"] as const).map(action => {
							if (action === "prepare_pr") {
								if (!activeReview.githubCompareUrl?.startsWith("https://github.com/")) return null;
								if (preparedPr === activeReview.id) return <a key={action} className="px-2 text-link hover:underline"
									href={activeReview.githubCompareUrl} target="_blank" rel="noopener noreferrer">GitHub PR ↗</a>;
							}
							const needsTree = action === "open-in-editor" || action === "path" || action === "discard";
							const needsCommits = action === "apply_local" || action === "prepare_pr";
							return <Button key={action} ref={action === "discard" ? discardButton : undefined} size="sm" variant="secondary"
								data-review-action={action} onClick={() => void runAction(activeReview, action)}
								disabled={actionsDisabled || (action === "discard" && discardBlockedByVisibleChanges) ||
									(needsTree && activeReview.worktreeRemoved) || (needsCommits && noCommits)}>
								{{ branch: "复制分支", path: "复制工作区路径", "open-in-editor": "在编辑器中打开", apply_local: "应用到本地工作区",
									prepare_pr: "推送并创建 PR", preflight: "模拟合并", discard: "仅移除工作区" }[action]}
							</Button>;
						})}
						{confirmation?.review === activeReview && confirmation.action === "merge" && !mergeDisabled &&
							<MergeConfirmation review={activeReview} cleanup={cleanup} onClose={() => setConfirmation(undefined)}
								onConfirm={() => { setConfirmation(undefined); void runAction(activeReview, "merge", true); }} />}
						{confirmation?.review === activeReview && confirmation.action === "discard" && !actionsDisabled && !activeReview.dirty && !activeReview.worktreeRemoved &&
							<ConfirmPopover anchorRef={discardButton}
								message={`确认移除 ${activeReview.branch} 的工作区？目录将被删除，分支和提交将保留。`}
								label="确认丢弃" onClose={() => setConfirmation(undefined)} onConfirm={() => void runAction(activeReview, "discard", true)} />}
					</div>}
					{activeReview.dirty && <div role="status" data-code-diff-dirty-notice="" className="text-warn-ink">未提交改动仅供预览，刷新可更新。模拟合并仅含已提交改动，清理前请先保存并提交。</div>}
					{!merged && activeReview.conflict.state === "blocked" && <div role="status" data-code-diff-target-blocked-notice="" className="text-warn-ink">主代码仓当前不在目标分支，请先切回目标分支后再合并（仍可使用「应用到本地工作区」）。</div>}
					{(activeReview.sensitiveHiddenCount ?? 0) > 0 && <div role="status" className="text-warn-ink">含 {activeReview.sensitiveHiddenCount} 个已隐藏的本地敏感文件</div>}
					{!merged && activeReview.worktreeRemoved && <div role="status" data-code-diff-worktree-removed-notice="" className="text-muted">本地工作区目录已移除，分支和已提交改动仍保留，可继续查看差异或模拟合并。</div>}
					{activeReview.partial && <div role="status" className="rounded-sm border border-warn-edge bg-warn-surface/70 px-2.5 py-1.5 text-[11.5px] text-warn-ink">
						{merged ? "合入历史或文件清单可能不完整。" : "变更数量或计算耗时达到上限，当前仅展示部分文件清单。"}
					</div>}
					{activeReview.tests.checks.length > 0 && <div data-code-diff-checks="" className="flex flex-wrap items-center gap-1.5">
						{activeReview.tests.checks.map((c, idx) =>
							<Badge key={`${c.label}-${idx}`} tone={c.exitCode === 0 ? "ok" : "danger"}>{c.label} (exit {c.exitCode})</Badge>)}
					</div>}
					{isActiveStale ?
						<DiffAlert tone="warn" attrs={{ "data-code-diff-stale": "" }} message="代码快照已过期（分支可能已有新提交或已回收），请刷新后查看最新差异。" actionLabel={refreshing ? "刷新中…" : "刷新快照"} disabled={refreshing} onAction={refresh} /> :
					activeFilesError ?
						<DiffAlert attrs={{ "data-code-diff-files-error": "" }} btnAttr={{ "data-code-diff-files-retry": "" }} message={activeFilesError} onAction={() => setFilesRetryNonce((n) => n + 1)} /> :
					filesLoading && !activeFiles ?
						<div className="py-3 text-center text-muted">正在加载变更文件清单…</div> :
					!activeFiles || activeFiles.length === 0 ?
						<div className="py-3 text-center text-muted">该分支相对基线暂无已提交文件差异。</div> :
						<div className="space-y-2">
							<ul data-code-diff-files="" className="max-h-[240px] divide-y divide-rule overflow-y-auto rounded-md border border-rule scroll-stable">
								{activeFiles.map((file) => {
									const isSelected = selectedFileId === file.id;
									const conflictFile = activeReview.conflict.conflictFiles?.some((name) => name === file.path || name === file.oldPath) ?? false;
					const stMeta = conflictFile ? FILE_STATUS_META.u! : fileStatusMeta(file.status);
									return <li key={file.id}>
										<button type="button" data-diff-file={file.id} data-diff-file-path={file.path} aria-expanded={isSelected} onClick={() => handleSelectFile(file)}
											className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors ${isSelected ? "bg-active text-ink" : "hover:bg-hover text-ink-2"}`}>
											<FileCode2 className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
											<Badge tone={stMeta.tone} data-diff-file-status={file.status} className="shrink-0">{stMeta.label}</Badge>
											<span className="min-w-0 flex-1 truncate font-mono text-[11.5px]" title={fileDisplayPath(file)}>{fileDisplayPath(file)}</span>
											{file.stage ? <Badge tone="warn">{stageLabels[file.stage]}</Badge> : file.binary ? <span className="shrink-0 text-[11px] text-muted">二进制</span> :
												<span className="shrink-0 font-mono text-[11px] num-tabular"><span className="text-diff-add-ink">+{file.added}</span> <span className="text-diff-del-ink">-{file.deleted}</span></span>}
										</button>
									</li>;
								})}
							</ul>

							{selectedFile && <div ref={patchBoxRef} data-code-diff-patch={selectedFile.id} className="overflow-hidden rounded-md border border-rule">
								<div className="flex items-center justify-between gap-2 border-b border-rule bg-well/60 px-2.5 py-1 text-[11.5px] text-muted">
									<span className="truncate font-mono text-ink" title={fileDisplayPath(selectedFile)}>{fileDisplayPath(selectedFile)}</span>
									<div className="flex min-h-6 shrink-0 items-center gap-2">
										{hasSelectedCode && <>
											<button type="button" data-code-diff-quote-selection="" onMouseDown={(e) => e.preventDefault()} onClick={handleQuoteSelection}
												className="inline-flex h-6 items-center gap-1 rounded-sm border border-accent bg-accent-surface px-2 font-sans text-[11px] font-medium text-ink transition-colors hover:bg-hover">
												<MessageSquarePlus className="size-3 text-accent" aria-hidden="true" /><span>引用选中代码</span>
											</button>
											<button type="button" data-code-diff-annotation="" onMouseDown={(e) => e.preventDefault()} onClick={annotateSelectedCode}
												className="inline-flex h-6 items-center rounded-sm border border-accent bg-accent-surface px-2 font-medium text-accent hover:bg-hover">+ 批注</button>
										</>}
										<span className="font-mono">{selectedFile.stage ? stageLabels[selectedFile.stage] : shortSha(activePatch?.head ?? activeReview.head)}</span>
									</div>
								</div>
								{patchLoading && !activePatch ? <div className="p-3 text-center text-muted">正在加载文件 Diff…</div> : activePatch ?
									<>
										{(activePatch.reason || activePatch.truncated) &&
											<div data-code-diff-patch-reason={activePatch.reason ?? "truncated"} className="border-b border-warn-edge bg-warn-surface/70 px-3 py-1.5 text-[11.5px] text-warn-ink">
												{activePatch.reason ? PATCH_REASON_TEXT[activePatch.reason] : "补丁已截断，仅展示部分差异。"}
											</div>}
										{activePatch.patch ? <div ref={diffCodeRef} onMouseUp={syncDiffSelection} onKeyUp={syncDiffSelection}>
											<CodeDiffView text={activePatch.patch} isDiff className="max-h-[420px]"
												scrollKey={JSON.stringify([issueId, activeReview.id, activeReview.base, activePatch.head, selectedFile.id])} />
										</div> : !activePatch.reason ? <div className="p-3 text-center text-muted">该文件无文本差异内容。</div> : null}
									</> : activePatchError ?
									<DiffAlert attrs={{ "data-code-diff-patch-error": "" }} btnAttr={{ "data-code-diff-patch-retry": "" }} className="p-3 text-danger-ink" message={activePatchError} withIcon onAction={() => loadFilePatch(activeReview.id, selectedFile.id)} /> : null}
							</div>}
						</div>}
				</div>
			)}
		</section>
		{open && (annotations.length > 0 || pendingAnnotation) && <Suspense fallback={null}><ArtifactAnnotationRail annotations={annotations} pending={pendingAnnotation} onSave={saveAnnotation} onCancel={() => setPendingAnnotation(null)} onSelect={selectAnnotation} onDelete={deleteAnnotation} onPack={packAnnotations} onClear={clearAnnotations} /></Suspense>}
		</div>
	);
}

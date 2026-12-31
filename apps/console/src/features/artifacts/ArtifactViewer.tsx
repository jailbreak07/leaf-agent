import { targetArtifactMatch, watchArtifactMatch } from "@/core/state/artifact-search.ts";
import { indexAnnotationText, revealArtifactMatch } from "@leaf/platform/artifact-bridge";
import { useSelectionQuotePosition } from "@/ui/feedback/draft-undo-hooks.ts";
import { previewAttachmentPrefix } from "./preview-draft.ts";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { extractHtmlPlainText } from "@/core/security/artifact-host-inject.ts";
import { normalizeArtifactSourceId, type DraftRequest, type DraftResult } from "@/core/security/frame-bridge.ts";
import { appendDraftAttachments } from "@/core/state/draft-attachments.ts";
import { getActiveComposerDraftKey } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { addDraftAnnotation, packDraftAnnotations, readDraftAnnotations, removeDraftAnnotation, subscribeDraftAnnotations, type DraftAnnotation } from "@/core/state/artifact-annotations.ts";
import { artifactPathToRef, artifactTabVersion, htmlRequestVersion } from "@/core/state/issue-artifacts.ts";
import { createLocalBlobUrl, registerLocalBlob } from "@/core/state/local-blob-cache.ts";
import { readingKey, previewPosition, savePreview } from "@/core/state/reading-memory.ts";
import { errorMessage, isAbortError, isSafeOpenUrl, isTrustedDeliverableUrl, resolveApiFetchCredentials } from "@/core/state/utils.ts";
import { recordRumUx } from "@/core/telemetry/rum.ts";
import { notifyAuthIf401, readResponseText } from "@/data/api.ts";
import { resolveHtmlArtifactUrl } from "@/data/artifact-html-cache.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { downloadText } from "@/data/download.ts";
import { useIssueById, type SyncStore } from "@/data/sync-store.ts";
import { uploadComposerAttachment } from "@/data/upload-attachment.ts";
import { ContextualHint, markHintDone, useHintVisible } from "@/ui/ContextualHint.tsx";
import { showToast, useCopyFeedback, useElementSelection } from "@/ui/index.ts";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { CodeDiffView } from "@/ui/markdown/CodeDiffView.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { AlertCircle, Check, Copy, CornerUpLeft, Download, FileQuestion, FileText, Folder, RefreshCw } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BinaryArtifactView, CsvTableView, ImageArtifactView, PdfArtifactView, RecordArtifactView } from "./ArtifactRenderers.tsx";
import { VideoArtifactView } from "./VideoArtifactView.tsx";
import {
	ARTIFACT_QUOTE_LIMIT, artifactPreviewKeys, csvDelimiter, formatArtifactQuote, isTempFilePath, loadArtifactResult, loadTextArtifact, peekArtifactResult,
	resolveArtifactDownloadName, resolveArtifactDownloadUrl, resolveArtifactRawUrl, resolveImageArtifactUrl,
	type ArtifactLoadResult, type DirectoryEntry,
} from "./artifact-loader.ts";
import { createPortal } from "react-dom";
import { useArtifactHtmlDoc } from "./use-artifact-html-doc.ts";
const ArtifactAnnotationRail = lazy(() => import("@/ui/artifact/ArtifactAnnotationRail.tsx").then(module => ({ default: module.ArtifactAnnotationRail })));
import { useAnnotationHighlights } from "@/ui/artifact/use-annotation-highlights.ts";
import type { PendingArtifactAnnotation } from "@/ui/artifact/ArtifactAnnotationRail.tsx";

export interface ArtifactViewerProps {
	tab: WireArtifactTab; issueId?: string; draftKey?: string; capability?: string;
	toolbarHost?: HTMLElement | null;
	active?: boolean; cache?: ColdCache; fetchImpl?: typeof fetch; store?: SyncStore;
	onRefClick?: (refTarget: string) => void; onHtmlDraft?: (request: DraftRequest) => DraftResult | Promise<DraftResult>;
	onContentReady?: (tab: WireArtifactTab) => void; onFrameShown?: (loaded: boolean) => void;
}

type LoadState = { status: "idle" } | { status: "loading" } | ArtifactLoadResult;

function withFrameQuery(rawUrl: string): string | undefined {
	if (!isSafeOpenUrl(rawUrl)) return undefined;
	try {
		const hashIndex = rawUrl.indexOf("#"), hash = hashIndex >= 0 ? rawUrl.slice(hashIndex) : "", base = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
		const url = new URL(base, typeof location !== "undefined" ? location.href : "http://leaf.invalid");
		url.searchParams.set("frame", "1");
		return /^[a-z][a-z\d+.-]*:\/\//i.test(rawUrl) ? url.href + hash : url.pathname + url.search + hash;
	} catch { return `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}frame=1`; }
}

function ArtifactDirectoryState({ tab, cache, fetchImpl, target, entries: initial, total: count, onRefClick }: Pick<ArtifactViewerProps, "tab" | "cache" | "fetchImpl" | "onRefClick"> & {
	target: string; entries: readonly DirectoryEntry[]; total?: number;
}) {
	const [page, setPage] = useState<{ first: readonly DirectoryEntry[]; entries: readonly DirectoryEntry[] }>();
	const entries = page?.first === initial ? page.entries : initial, total = count ?? initial.length;
	const [loading, setLoading] = useState(false), more = entries.length < total;
	const controller = useRef<AbortController | null>(null);
	useEffect(() => () => controller.current?.abort(), []);
	async function loadMore() {
		controller.current = new AbortController();
		const { signal } = controller.current;
		setLoading(true);
		try {
			const next = await loadTextArtifact(tab, { offset: entries.length, cache, fetchImpl, signal, revalidate: true });
			if (!next.entries?.length || next.total !== total) throw new Error("目录内容已变化，请重新打开");
			setPage({ first: initial, entries: [...entries, ...next.entries] });
		} catch (err) { if (!signal.aborted) showToast({ message: errorMessage(err, "加载失败，请重试"), tone: "warn" }); } finally { setLoading(false); }
	}
	const displayTarget = target.replace(/^[a-z0-9_-]+:~/i, "~/");
	return <div data-artifact-directory="" className="flex h-full min-h-48 flex-col gap-3 overflow-y-auto bg-sheet p-5 scroll-stable">
		<div className="flex items-center gap-2 text-meta font-semibold text-ink">
			<Folder className="size-4 shrink-0 text-accent" aria-hidden="true" />
			<span className="truncate">目录内容</span>
			<span className="ml-auto font-mono text-caption font-normal text-muted num-tabular">{more && `已显示 ${entries.length.toLocaleString("zh-CN")} / `}共 {total.toLocaleString("zh-CN")} 项</span>
		</div>
		<code className="block truncate py-1.5 font-mono text-caption text-ink-2" title={target}>{displayTarget}</code>
		{entries.length === 0 ? <p className="py-6 text-center text-caption text-muted">该路径指向一个目录，暂无可预览的直接文件。</p> :
			<ul className="space-y-1">
				{entries.map((entry) => <li key={entry.path}>
					<button type="button" onClick={() => onRefClick?.(artifactPathToRef(entry.path))} className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-meta text-ink transition-colors hover:bg-hover">
						{entry.kind === "directory" ? <Folder className="size-3.5 shrink-0 text-muted" aria-hidden="true" /> : <FileText className="size-3.5 shrink-0 text-muted" aria-hidden="true" />}
						<span className="min-w-0 flex-1 truncate font-mono text-caption">{entry.name}</span>
						{entry.size !== undefined && <span className="shrink-0 font-mono text-[11px] text-faint num-tabular">{entry.size < 1024 ? `${entry.size} B` : `${(entry.size / 1024).toFixed(1)} KB`}</span>}
					</button>
				</li>)}
			</ul>}
		{more && <Button className="shrink-0 self-center" disabled={loading} onClick={loadMore}>{loading ? "加载中…" : "加载更多"}</Button>}
	</div>;
}

const ArtifactLoadingState = ({ label }: { label: string }) => <div data-artifact-loading="" className="flex h-full min-h-48 items-center justify-center gap-2 bg-sheet p-6 text-meta text-muted">
	<span aria-hidden="true" className="inline-block h-4 w-4 rounded-pill border-2 border-current border-t-transparent animate-spin" />
	<span>正在加载 {label}…</span>
</div>;

const ArtifactErrorState = ({ message, onRetry }: { message: string; onRetry: () => void }) => <div role="alert" data-artifact-error="" className="flex h-full min-h-48 flex-col items-center justify-center gap-3 bg-sheet p-6 text-center">
	<ContextualHint kind="blocked" />
	<AlertCircle className="h-5 w-5 text-danger" aria-hidden="true" />
	<p className="text-meta text-danger-ink">{message}</p>
	<Button size="sm" variant="secondary" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" /><span>重试</span></Button>
</div>;

function ArtifactNotFoundState({ resourceKind, target, isTempFile, onRetry }: { resourceKind: "file" | "record"; target: string; isTempFile: boolean; onRetry: () => void }) {
	const title = resourceKind === "record" ? "该历史记录未归档或已过期" : isTempFile ? "历史临时文件已清理" : "文件不存在或已清理";
	const description = resourceKind === "record"
		? "系统仅保留近期活跃记录，较早的对话记录、工具输出或笔记可能已被归档或过期清理。"
		: isTempFile
			? "该路径指向历史临时目录，文件可能已被系统自动清理或移出当前工作区。"
			: "该文件当前不可访问，可能已被移动、重命名或作为历史临时产物清理。";
	const displayTarget = target ? target.replace(/^[a-z0-9_-]+:~/i, "~/").split("/").filter(Boolean).slice(-2).join("/") || target : "";
	return <div data-artifact-not-found={resourceKind} className="flex h-full min-h-48 flex-col items-center justify-center gap-3 bg-sheet p-6 text-center">
		<div className="flex h-10 w-10 items-center justify-center rounded-pill border border-rule bg-well text-muted"><FileQuestion className="h-5 w-5" aria-hidden="true" /></div>
		<div className="max-w-md space-y-1.5">
			<p className="text-meta font-semibold text-ink">{title}</p>
			<p className="text-caption leading-relaxed text-muted">{description}</p>
		</div>
		{displayTarget && <code data-artifact-not-found-target="" title={target} className="max-w-full break-all rounded-sm border border-rule bg-well/70 px-2.5 py-1 font-mono text-caption text-ink-2">{displayTarget}</code>}
		{resourceKind !== "record" && <Button size="sm" variant="secondary" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /><span>重新检查</span></Button>}
	</div>;
}

const MAX_COPY_CHARS = 2_000_000;
const nextClientMutationId = () => "html-draft-" + crypto.getRandomValues(new Uint32Array(4)).join("-");
function ArtifactQuoteHint({ html }: { html: boolean }) {
	if (!useHintVisible("html")) return null;
	const hint = (html ? "点卡片或划选正文" : "划选正文") + "可引用批注";
	return <span data-artifact-quote-hint="" className="min-w-0 truncate text-muted" title={hint}>{hint}</span>;
}

export function ArtifactViewer({
	tab, issueId, draftKey, capability,
	active = true, cache = coldCache, fetchImpl, store, toolbarHost,
	onRefClick, onHtmlDraft, onContentReady, onFrameShown,
}: ArtifactViewerProps) {
	const [loaded, setLoaded] = useState<{ key: string; tab: WireArtifactTab; result: ArtifactLoadResult }>();
	const [reloadNonce, setReloadNonce] = useState(0), [copyingRaw, setCopyingRaw] = useState(false);
	const [shownFrame, setShownFrame] = useState<{ srcDoc?: string; reloadKey: number }>();
	const contentRef = useRef<HTMLDivElement>(null), copyCtrlRef = useRef<AbortController | null>(null);
	const activeRef = useRef(active);
	activeRef.current = active;
	const htmlReadTextRef = useRef<((signal?: AbortSignal) => Promise<string | null> | null) | null>(null);
	const { copyState, copy, reset: resetCopy } = useCopyFeedback();

	const isImageKind = tab.kind === "image" || tab.kind === "img", isVideoKind = tab.kind === "video", isPdfKind = tab.kind === "pdf", isBinaryKind = tab.kind === "binary";
	const isDirectMediaKind = isImageKind || isVideoKind || isPdfKind || isBinaryKind;
	const directHtmlUrl = tab.kind === "html" ? resolveHtmlArtifactUrl(tab) : null;
	const directImageUrl = isDirectMediaKind ? resolveImageArtifactUrl(tab) : null;
	const needsDirectImageProbe = Boolean(isTrustedDeliverableUrl(directImageUrl) && (typeof fetchImpl === "function" || typeof fetch === "function"));
	const keys = artifactPreviewKeys(tab), { baseTabKey, tabKey } = keys, activeTabKeyRef = useRef(tabKey);
	activeTabKeyRef.current = tabKey;
	const needsAsyncLoad = tab.kind === "md" || tab.kind === "txt" || tab.kind === "csv" || tab.kind === "code" || tab.kind === "diff" || tab.kind === "record" || needsDirectImageProbe;
	const state: LoadState = loaded?.result ?? { status: needsAsyncLoad ? "loading" : "idle" }, displayedTab = loaded?.tab ?? tab;
	const [prevKeys, setPrevKeys] = useState(keys);
	if (prevKeys.tabKey !== tabKey) {
		const sameBase = prevKeys.baseTabKey === baseTabKey && (state.status === "text" || state.status === "record" || state.status === "directory" || state.status === "resolved_url" || state.status === "binary");
		setPrevKeys(keys); setReloadNonce(0);
		const cached = needsAsyncLoad && peekArtifactResult(tab, { cache, directImageUrl, needsDirectImageProbe });
		if (cached) setLoaded({ key: tabKey, tab, result: cached });
		else if (!sameBase) setLoaded(undefined);
		if (prevKeys.baseTabKey !== baseTabKey) setShownFrame(undefined);
	}
	const retry = () => setReloadNonce((n) => n + 1), canQuote = Boolean(onHtmlDraft);
	// Returning to a retained Markdown tab should retry a failed request just
	// like reopening it. A failure while visible still waits for user action.
	const wasActive = useRef(active);
	useEffect(() => {
		if (active && !wasActive.current && tab.kind === "md" && state.status === "error") retry();
		wasActive.current = active;
	}, [active, tab.kind, state.status]);
	const targetKey = draftKey ?? (issueId ? draftKeyForIssue(issueId) : draftKeyForThread());
	const [annotations, setAnnotations] = useState<DraftAnnotation[]>(() => readDraftAnnotations(targetKey));
	const [pendingAnnotation, setPendingAnnotation] = useState<PendingArtifactAnnotation | null>(null);
	const [focusAnnotation, setFocusAnnotation] = useState<DraftAnnotation | null>(null);
	useEffect(() => {
		setAnnotations(readDraftAnnotations(targetKey));
		return subscribeDraftAnnotations(targetKey, setAnnotations);
	}, [targetKey]);
	useEffect(() => { setFocusAnnotation(null); }, [tabKey]);
	const isTextSelectable = state.status === "text" || state.status === "record";
	const { selectedText, syncSelection, clearSelection } = useElementSelection(contentRef, canQuote && isTextSelectable, `${issueId ?? ""}|${tabKey}`);
	const annotationSource = normalizeArtifactSourceId(tab.path ?? tab.recordId ?? tab.url ?? directHtmlUrl ?? tab.id);
	useAnnotationHighlights(contentRef, annotations, isTextSelectable ? annotationSource : undefined);
	const quotePosition = useSelectionQuotePosition(Boolean(selectedText));
	useEffect(() => {
		copyCtrlRef.current?.abort(); copyCtrlRef.current = null; resetCopy(); setCopyingRaw(false);
		return () => { copyCtrlRef.current?.abort(); copyCtrlRef.current = null; };
	}, [tabKey, active, resetCopy]);

	useEffect(() => {
		if (!needsAsyncLoad) return;
		const ctx = { cache, directImageUrl, needsDirectImageProbe };
		const apply = (result: ArtifactLoadResult) => setLoaded({ key: tabKey, tab, result });
		const cached = reloadNonce === 0 && peekArtifactResult(tab, ctx);
		if (cached) { apply(cached); return; }
		const controller = new AbortController();
		// Keep a previous version visible while fetching, without acknowledging the new one.
		setLoaded((prev) => reloadNonce === 0 && prev?.key !== tabKey ? prev : undefined);
		void loadArtifactResult(tab, { ...ctx, signal: controller.signal, fetchImpl, revalidate: reloadNonce > 0 }).then((res) => { if (res && !controller.signal.aborted) apply(res); });
		return () => controller.abort();
	}, [tabKey, needsAsyncLoad, needsDirectImageProbe, directImageUrl, cache, fetchImpl, reloadNonce]);

	const isDocumentText = state.status === "text" && (tab.kind === "md" || tab.kind === "txt");
	const session = readingKey(issueId), previewId = isTextSelectable ? (displayedTab.path ?? displayedTab.id) : null;
	useLayoutEffect(() => {
		const el = isDocumentText ? contentRef.current : contentRef.current?.querySelector<HTMLElement>(".scroll-stable");
		if (!el || !previewId) return;
		const [, top = 0, left = 0] = previewPosition(session, previewId) ?? [];
		const hasLayout = el.scrollHeight > 0 || el.clientHeight > 0 || el.scrollWidth > 0 || el.clientWidth > 0;
		const maxTop = Math.max(0, el.scrollHeight - el.clientHeight), maxLeft = Math.max(0, el.scrollWidth - el.clientWidth);
		el.scrollTop = hasLayout ? Math.min(Math.max(0, top), maxTop) : top;
		el.scrollLeft = hasLayout ? Math.min(Math.max(0, left), maxLeft) : left;
		const save = () => savePreview(session, previewId, el.scrollTop, el.scrollLeft);
		el.addEventListener("scroll", save);
		return () => { el.removeEventListener("scroll", save); if (el.scrollTop > 0 || el.scrollLeft > 0) save(); };
	}, [session, previewId, isDocumentText, loaded]);

	useLayoutEffect(() => {
		const root = contentRef.current, path = tab.path;
		if (!active || !root || !isDocumentText || !path || loaded?.key !== tabKey) return;
		const watch = () => watchArtifactMatch(path, text => revealArtifactMatch(root, text));
		// Large Markdown files append blocks over several frames. Wait for the
		// final batch before consuming a match that may be near the end.
		const loading = root.querySelector("[data-markdown-progressive]");
		if (!loading) return watch();
		let stop: (() => void) | undefined;
		const observer = new MutationObserver(() => {
			if (loading.isConnected) return;
			observer.disconnect();
			stop = watch();
		});
		observer.observe(loading.parentNode!, { childList: true });
		return () => { observer.disconnect(); stop?.(); };
	}, [active, tab.path, isDocumentText, loaded, tabKey]);

	const resolvedReady = state.status === "resolved_url" && (!needsDirectImageProbe || state.url === directImageUrl);
	const htmlDocUrl = directHtmlUrl;
	const htmlIssue = useIssueById(htmlDocUrl && !displayedTab.updatedAt ? issueId : undefined, store);
	const htmlDoc = useArtifactHtmlDoc(htmlDocUrl, { cache, fetchImpl, reloadNonce, version: htmlRequestVersion(displayedTab, htmlIssue?.updatedAt), detectNotFound: isTrustedDeliverableUrl(htmlDocUrl) });
	const lastHtml = useRef<{ url: string; srcDoc?: string; nonce: number } | null>(null);
	useLayoutEffect(() => {
		if (htmlDocUrl && !htmlDoc.pending && !htmlDoc.error && !htmlDoc.notFound) lastHtml.current = { url: htmlDocUrl, srcDoc: htmlDoc.srcDoc, nonce: reloadNonce };
	}, [htmlDocUrl, htmlDoc.pending, htmlDoc.srcDoc, htmlDoc.error, htmlDoc.notFound, reloadNonce]);
	const retained = htmlDoc.pending && lastHtml.current?.url === htmlDocUrl ? lastHtml.current : null;
	const srcDoc = retained?.srcDoc ?? htmlDoc.srcDoc;
	// A metadata refresh can reuse the same iframe without another load event.
	const frameReloadKey = retained?.nonce ?? reloadNonce;
	const frameLoaded = shownFrame?.reloadKey === frameReloadKey && shownFrame.srcDoc === srcDoc;
	const isNotFound = state.status === "not_found" || (tab.kind === "html" && Boolean(htmlDoc.notFound));
	const isDirectory = state.status === "directory" || (tab.kind === "html" && Boolean(htmlDoc.isDirectory));
	const isError = state.status === "error" || (tab.kind === "html" && Boolean(htmlDoc.error));
	const isLoading = state.status === "loading" || (needsDirectImageProbe && !resolvedReady) || (htmlDoc.pending && !srcDoc && !retained);
	const resolvedRawUrl = state.status === "resolved_url" ? (state.rawUrl ?? (tab.kind === "html" ? null : state.url))
		: state.status === "binary" ? (state.rawUrl ?? null) : state.status === "text" ? (state.data.rawUrl ?? null) : null;
	const htmlUrl = directHtmlUrl;
	const imageUrl = isImageKind ? (directImageUrl ?? (state.status === "resolved_url" ? state.url : null)) : null;
	const effectivePdf = isPdfKind || (state.status === "binary" && Boolean(state.isPdf));
	const effectiveVideo = isVideoKind || (state.status === "binary" && Boolean(state.mimeType && /^video\//i.test(state.mimeType)));
	const effectiveBinary = isBinaryKind || (state.status === "binary" && !state.isPdf && !effectiveVideo);
	const videoUrl = effectiveVideo ? (resolvedRawUrl ?? directImageUrl) : null;
	const isContentReady =
		!htmlDoc.pending && (!needsAsyncLoad || loaded?.key === tabKey) && !isNotFound && !isError && !isLoading &&
		(isDirectory ||
			state.status === "too_large" || (tab.kind === "html" && Boolean(htmlUrl)) || (isImageKind && Boolean(imageUrl)) || (effectiveVideo && Boolean(videoUrl)) ||
			(effectivePdf && Boolean(resolvedRawUrl ?? directImageUrl)) || effectiveBinary || state.status === "record" || state.status === "text");
	const reportReady = Boolean(onContentReady), onContentReadyRef = useRef(onContentReady);
	onContentReadyRef.current = onContentReady;
	useEffect(() => { if (activeRef.current && isContentReady) onContentReadyRef.current?.(tab); }, [active, isContentReady, tabKey, reportReady]);

	// Measure user-perceived artifact open latency (tab open/switch/reload -> first frame or content ready).
	const openPerfRef = useRef<{ sig: string; t0: number; done: boolean; wasActive: boolean }>({
		sig: `${tabKey}:${reloadNonce}`,
		t0: typeof performance !== "undefined" ? performance.now() : 0,
		done: false,
		wasActive: active,
	});
	const openPerfSig = `${tabKey}:${reloadNonce}`;
	if (openPerfRef.current.sig !== openPerfSig || (active && !openPerfRef.current.wasActive)) {
		openPerfRef.current = { sig: openPerfSig, t0: typeof performance !== "undefined" ? performance.now() : 0, done: false, wasActive: active };
	} else {
		openPerfRef.current.wasActive = active;
	}
	const isArtifactPerceivedReady = tab.kind === "html" ? (frameLoaded && !htmlDoc.pending && !isNotFound && !isError && !isDirectory) : isContentReady;
	const artifactSizeBytes = tab.kind === "html"
		? (srcDoc ? srcDoc.length : tab.sizeBytes)
		: state.status === "text" ? state.data.text.length
			: state.status === "record" ? (state.data.total ?? state.data.text.length)
				: state.status === "binary" || state.status === "resolved_url" ? (state.sizeBytes ?? tab.sizeBytes)
					: tab.sizeBytes;
	useEffect(() => {
		const perf = openPerfRef.current;
		if (!active || !isArtifactPerceivedReady || perf.done || perf.t0 <= 0) return;
		perf.done = true;
		recordRumUx("artifact.open", performance.now() - perf.t0, tab.kind, artifactSizeBytes);
	}, [active, isArtifactPerceivedReady, openPerfSig, tab.kind, artifactSizeBytes]);

	// Cached tabs can become active again without firing another load. An error
	// surface must dismiss any outgoing document without retaining the error tab itself.
	const hasTerminalNonFrame = isNotFound || isError || isDirectory || !htmlUrl;
	useLayoutEffect(() => {
		if (!activeRef.current) return;
		if (hasTerminalNonFrame) onFrameShown?.(false);
		else if (frameLoaded) onFrameShown?.(true);
	}, [active, frameLoaded, hasTerminalNonFrame, onFrameShown]);
	useEffect(() => {
		const item = focusAnnotation, root = contentRef.current;
		if (!item || item.sourceId !== annotationSource || tab.kind === "html" || !root || (state.status !== "text" && state.status !== "record")) return;
		const code = root.querySelector<HTMLElement>("[data-artifact-code]");
		if (!code) {
			const hit = indexAnnotationText(root).find(item);
			if (!hit) { revealArtifactMatch(root, item.quote); return; }
			hit.startContainer.parentElement?.scrollIntoView?.({ block: "center", inline: "nearest" });
			const rect = hit.getClientRects?.()[0];
			if (rect) root.scrollTop += rect.top - root.getBoundingClientRect().top - (root.clientHeight - rect.height) / 2;
			return;
		}
		if (!item.lineStart) { revealArtifactMatch(code, item.quote); return; }
		let attempts = 0;
		const jump = () => {
			let row: HTMLElement | null = null;
			for (const candidate of code.querySelectorAll<HTMLElement>(`[data-new-line="${item.lineStart}"],[data-old-line="${item.lineStart}"]`)) {
				if (candidate.textContent?.includes(item.quote)) { row = candidate; break; }
			}
			row ??= code.querySelector<HTMLElement>(`[data-line-index="${item.lineStart}"]`);
			if (row) { row.scrollIntoView({ behavior: "smooth", block: "center" }); revealArtifactMatch(row, item.quote); return; }
			if (++attempts >= 4) { revealArtifactMatch(code, item.quote); return; }
			code.scrollTop = Math.max(0, (item.lineStart! - 1) * 20);
			code.dispatchEvent(new Event("scroll", { bubbles: true }));
			if (typeof requestAnimationFrame === "function") requestAnimationFrame(jump); else setTimeout(jump, 0);
		};
		jump();
	}, [focusAnnotation, annotationSource, tab.kind, state.status, loaded, tabKey]);

	const fallbackTarget = tab.path ?? tab.url ?? tab.label;
	if (isNotFound) {
		const target = state.status === "not_found" ? state.target : fallbackTarget;
		return <ArtifactNotFoundState resourceKind={state.status === "not_found" ? state.resourceKind : "file"} target={target} isTempFile={state.status === "not_found" ? state.isTempFile : isTempFilePath(target)} onRetry={retry} />;
	}
	if (isDirectory) return <ArtifactDirectoryState key={loaded?.key ?? tabKey} {...(state.status === "directory" ? state : { target: fallbackTarget, entries: [] })} tab={displayedTab} cache={cache} fetchImpl={fetchImpl} onRefClick={onRefClick} />;
	if (state.status === "too_large") {
		const url = state.downloadable ? resolveArtifactDownloadUrl(tab) : null;
		return <div role="status" className="flex h-full min-h-48 flex-col items-center justify-center gap-3 bg-sheet p-6 text-center text-ink">
			<p>文件超过 2 MiB，无法在线预览。</p>
			{url ? <a href={url} download={resolveArtifactDownloadName(tab)} data-artifact-download="" title="下载" className="inline-flex items-center gap-1 text-ink underline"><Download className="size-4" />下载原文件</a>
				: <p className="break-all text-meta">超过 16 MiB 的文本无法下载。请在主机上打开或拆分文件：{fallbackTarget}</p>}
		</div>;
	}
	if (isError) return <ArtifactErrorState message={state.status === "error" ? state.message : htmlDoc.error!} onRetry={retry} />;
	if (isLoading) return <ArtifactLoadingState label={tab.label} />;

	const sourceLabel = tab.path ? (tab.path.split(/[\\/]/).pop() || tab.label) : tab.label;
	const downloadUrl = resolveArtifactDownloadUrl(tab, resolvedRawUrl);
	const downloadName = resolveArtifactDownloadName(tab), rawTextUrl = resolveArtifactRawUrl(tab, resolvedRawUrl);
	const issueTarget = targetKey.startsWith(draftKeyForIssue(""));
	const quoteSuccess = issueTarget ? "已加入工单草稿" : "已加入当前对话草稿";
	const handleFrameDraft = async (req: DraftRequest): Promise<DraftResult> => {
		if (!activeRef.current || !onHtmlDraft) return { ok: false, status: "rejected", error: "unsupported" };
		const excerpt = req.text.trim();
		const inlineFeedback = tab.kind === "html" && getActiveComposerDraftKey() === targetKey;
		const result = await onHtmlDraft(req.quote ? {
			...req, issueId, sourceId: tab.path ?? tab.recordId ?? tab.url ?? req.sourceId,
			mode: "append", text: formatArtifactQuote(sourceLabel, excerpt),
		} : req);
		if (result.ok) markHintDone("html");
		if (!result.ok || !req.quote) return result;
		if (result.selected === false) showToast({ message: result.status === "removed" ? "已取消批注引用" : "引用已修改，已保留草稿" });
		else if (issueTarget && excerpt.length > ARTIFACT_QUOTE_LIMIT) {
			showToast({ message: "选区过长，引用已截断并加入工单草稿，请核对原文", tone: "warn" });
		} else if (!inlineFeedback) showToast({ message: quoteSuccess, tone: "ok" });
		return result;
	};

	const viewerQuote = (text: string): DraftRequest => ({
		frameId: "artifact-viewer", sourceId: tab.path ?? tab.recordId ?? tab.url ?? tab.id,
		draftId: nextClientMutationId(), text, mode: "append", quote: true, issueId, createdAt: Date.now(),
	});
	const handleQuoteSelection = () => {
		if (selectedText && onHtmlDraft) void handleFrameDraft(viewerQuote(selectedText)).then(clearSelection);
	};
	const createTextAnnotation = (text: string, kind: "text" | "diff" = "text", sourceId = tab.path ?? tab.recordId ?? tab.url ?? tab.id, beforeText?: string, afterText?: string, lineStart?: number, lineEnd?: number) => {
		const quote = text.trim();
		if (!quote) return;
		setPendingAnnotation({ sourceId, title: sourceLabel, kind, quote, ...(beforeText ? { beforeText } : {}), ...(afterText ? { afterText } : {}), ...(lineStart !== undefined ? { lineStart } : {}), ...(lineEnd !== undefined ? { lineEnd } : {}) });
	};
	const handleFrameAnnotation = (req: { text: string; sourceId?: string; beforeText?: string; afterText?: string }) => {
		if (!activeRef.current) return;
		createTextAnnotation(req.text, "text", req.sourceId ?? tab.path ?? tab.recordId ?? tab.url ?? tab.id, req.beforeText, req.afterText);
	};
	const handleAddTextAnnotation = () => {
		const root = contentRef.current, selection = window.getSelection();
		if (!root || !selectedText || !selection?.rangeCount || selection.isCollapsed) return;
		const range = selection.getRangeAt(0);
		if (!root.contains(range.commonAncestorContainer)) return;
		const context = indexAnnotationText(root).context(range);
		createTextAnnotation(selectedText, tab.kind === "diff" || tab.kind === "code" ? "diff" : "text", annotationSource,
			context?.beforeText, context?.afterText, context?.lineStart, context?.lineEnd);
		clearSelection();
	};
	const saveAnnotation = (annotation: DraftAnnotation) => { if (!activeRef.current) return; addDraftAnnotation(targetKey, annotation); setPendingAnnotation(null); };
	const deleteAnnotation = (id: string) => { if (activeRef.current) removeDraftAnnotation(targetKey, id); };
	const selectAnnotation = (id: string) => {
		if (!activeRef.current) return;
		const item = annotations.find(annotation => annotation.id === id);
		if (!item) return;
		const match = item.kind === "text" ? [item.beforeText, item.quote, item.afterText].join("") : item.quote;
		if (item.sourceId === annotationSource || (tab.kind === "html" && item.sourceId === normalizeArtifactSourceId(annotationSource))) {
			setFocusAnnotation({ ...item, quote: tab.kind === "html" ? match : item.quote });
			return;
		}
		if (!onRefClick) return;
		// Each tab owns its viewer. Hand the location to the destination before navigation.
		const target = /\.html?$/i.test(item.sourceId) ? item.sourceId : artifactPathToRef(item.sourceId);
		targetArtifactMatch(item.sourceId, match);
		onRefClick(target);
	};
	const packAnnotations = () => {
		if (!activeRef.current) return;
		packDraftAnnotations(targetKey, sourceLabel, annotations);
	};
	const clearAnnotations = () => { if (!activeRef.current) return; if (annotations.length) annotations.forEach(item => removeDraftAnnotation(targetKey, item.id)); setPendingAnnotation(null); };
	const renderAnnotationSurface = (content: ReactNode) => <div className="flex h-full min-h-0 min-w-0 flex-1 flex-row [container-type:inline-size] @max-[719px]:flex-col">
		<div className="min-h-0 min-w-0 flex-1">{content}</div>
		{active && <Suspense fallback={null}><ArtifactAnnotationRail annotations={annotations} pending={pendingAnnotation}
			onSave={saveAnnotation} onCancel={() => setPendingAnnotation(null)} onDelete={deleteAnnotation}
			onSelect={selectAnnotation} onPack={packAnnotations} onClear={clearAnnotations} /></Suspense>}
	</div>;
	const attachFileToDraft = async (file: File) => {
		const { attachment: up, previewFile } = await uploadComposerAttachment(file, fetchImpl);
		const localBlob = previewFile ? createLocalBlobUrl(previewFile) : null;
		if (localBlob && previewFile) registerLocalBlob(up.url, localBlob, undefined, previewFile.size);
		const id = previewAttachmentPrefix(targetKey === draftKeyForThread() ? issueId : undefined)
			+ nextClientMutationId();
		appendDraftAttachments(targetKey, [{ id, ...up }]);
	};
	const handleQuoteVideoTime = async (timeLabel: string, chapter?: string, frameFile?: File | null, captureFailed?: boolean) => {
		if (!onHtmlDraft) return;
		let frameAttached = false, uploadFailed = false;
		if (frameFile) { try { await attachFileToDraft(frameFile); frameAttached = true; } catch { uploadFailed = true; showToast({ message: "画面截图上传失败，已仅引用时间点", tone: "warn" }); } }
		else if (captureFailed) showToast({ message: "当前视频源不支持截取画面，已仅引用时间点", tone: "warn" });
		const at = timeLabel + (chapter ? `（${chapter}）` : " ");
		const res = await onHtmlDraft(viewerQuote(`关于交付物「${sourceLabel}」${at}处${frameAttached ? "画面" : ""}：\n> `));
		if (res.ok) {
			markHintDone("html");
			if (!captureFailed && !uploadFailed) showToast({ message: quoteSuccess, tone: "ok" });
		}
	};
	const handleAnnotateImageCrop = async (file: File) => {
		if (!onHtmlDraft) return;
		await attachFileToDraft(file);
		const res = await onHtmlDraft(viewerQuote(`关于交付物「${sourceLabel}」框选局部：\n> `));
		if (!res.ok) return;
		markHintDone("html");
		const message = issueTarget ? "已将框选局部图片加入工单草稿" : "已将框选局部图片加入当前对话草稿";
		showToast({ message, tone: "ok" });
	};

	const handleCopyContent = async () => {
		if (!activeRef.current || copyingRaw || isImageKind) return;
		const originTabKey = tabKey, warn = (message: string) => showToast({ message, tone: "warn" });
		let textToCopy: string | null = state.status === "text" || state.status === "record" ? state.data.text : null;
		if (textToCopy === null && tab.kind === "html") {
			const ctrl = new AbortController();
			copyCtrlRef.current?.abort(); copyCtrlRef.current = ctrl; setCopyingRaw(true);
			try {
				const livePending = htmlReadTextRef.current?.(ctrl.signal) ?? null, liveText = livePending ? await livePending : null;
				if (!activeRef.current || ctrl.signal.aborted || copyCtrlRef.current !== ctrl || activeTabKeyRef.current !== originTabKey) return;
				if (liveText !== null) { textToCopy = liveText; } else {
					if (!rawTextUrl) { warn("当前页面无法获取原文，请直接下载保存"); return; }
					const fetcher = fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
					if (!fetcher) { warn("当前环境不支持读取原文，请直接下载保存"); return; }
					const res = await fetcher(rawTextUrl, { method: "GET", credentials: resolveApiFetchCredentials(rawTextUrl), signal: ctrl.signal });
					if (!activeRef.current || ctrl.signal.aborted || copyCtrlRef.current !== ctrl || activeTabKeyRef.current !== originTabKey) return;
					if (!res.ok) {
						notifyAuthIf401(res.status, rawTextUrl);
						showToast({ message: res.status === 404 ? "未找到该交付物文件" : "交付物加载失败，请稍后重试", tone: "danger" });
						return;
					}
					const ct = (res.headers?.get?.("content-type") ?? "").toLowerCase();
					if (ct && !/(?:text\/|html|json|xml|javascript|csv|yaml|markdown)/i.test(ct)) { warn("非文本内容无法复制，请直接下载原文件"); return; }
					const rawText = await readResponseText(res);
					if (!activeRef.current || ctrl.signal.aborted || copyCtrlRef.current !== ctrl || activeTabKeyRef.current !== originTabKey) return;
					textToCopy = extractHtmlPlainText(rawText);
				}
				if (!textToCopy) { warn("当前页面无可复制的正文内容，请直接下载原文件"); return; }
			} catch (err) {
				if (!activeRef.current || ctrl.signal.aborted || isAbortError(err) || activeTabKeyRef.current !== originTabKey) return;
				showToast({ message: "获取原文失败（可能离线），请重试或下载原文件", tone: "danger" });
				return;
			} finally { if (copyCtrlRef.current === ctrl) { copyCtrlRef.current = null; setCopyingRaw(false); } }
		}
		if (!activeRef.current || textToCopy === null || activeTabKeyRef.current !== originTabKey) return;
		if (textToCopy.length > MAX_COPY_CHARS) { warn("内容过大无法复制，请直接下载原文件"); return; }
		const ok = await copy(textToCopy);
		if (!activeRef.current || activeTabKeyRef.current !== originTabKey) { resetCopy(); return; }
		if (ok) showToast({ message: "已复制完整内容", tone: "ok" });
		else warn("剪贴板权限受限，复制失败；可点击下载原文件");
	};

	const handleBlobDownload = async () => {
		if (!activeRef.current) return;
		if (state.status !== "record" && state.status !== "text") return;
		try { await downloadText(downloadName, state.data.text); }
		catch { showToast({ message: "下载失败，请检查保存位置和写入权限后重试", tone: "danger" }); }
	};

	const actionBtnCls = "inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-sm px-2 text-caption font-medium text-muted no-underline transition-colors hover:bg-hover hover:text-ink disabled:opacity-60";
	const floatingQuote = canQuote && isTextSelectable && Boolean(selectedText);
	const floatingQuoteNode = floatingQuote && quotePosition && <div className="fixed z-50 flex h-8 items-center gap-1 rounded-md border border-rule bg-sheet px-1 shadow-soft" style={quotePosition}>
		<button type="button" data-artifact-quote-selection="" title="引用追问" onMouseDown={(e) => e.preventDefault()} onClick={handleQuoteSelection} className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-caption font-medium text-ink hover:bg-hover"><CornerUpLeft className="size-3.5 text-accent" aria-hidden="true" /><span>引用追问</span></button>
		<button type="button" data-artifact-annotation-selection="" title="批注" onMouseDown={(e) => e.preventDefault()} onClick={handleAddTextAnnotation} className="inline-flex h-6 items-center rounded-sm px-1.5 text-caption font-medium text-accent hover:bg-accent-surface">+ 批注</button>
	</div>;
	const actionBar = <div data-artifact-actions="" data-touch-compact="" className={`flex ${toolbarHost ? "h-8" : "h-9 px-3"} shrink-0 items-center gap-2 text-caption whitespace-nowrap`}>
		{!floatingQuote && canQuote && <ArtifactQuoteHint html={tab.kind === "html"} />}
		<div className="ml-auto flex shrink-0 items-center gap-1">
			<button type="button" data-artifact-refresh="" aria-label="刷新预览" title="刷新预览" onClick={retry} className={actionBtnCls}><RefreshCw className="size-3" aria-hidden="true" /><span>刷新</span></button>
			{!isImageKind && <button type="button" data-artifact-copy="" title="复制内容" disabled={copyingRaw} onClick={() => void handleCopyContent()} className={actionBtnCls}>
				{copyState === "copied" ? <Check className="size-3 text-ok" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
				<span>{copyingRaw ? "读取中…" : copyState === "copied" ? "已复制" : "复制内容"}</span>
			</button>}
			{downloadUrl ? <a href={downloadUrl} download={downloadName} data-artifact-download="" title="下载" className={actionBtnCls}><Download className="size-3" aria-hidden="true" /><span>下载</span></a>
				: (state.status === "record" || state.status === "text") ? <button type="button" data-artifact-download="" title="下载" onClick={handleBlobDownload} className={actionBtnCls}><Download className="size-3" aria-hidden="true" /><span>下载</span></button> : null}
		</div>
	</div>;
	const actionBarNode = toolbarHost === undefined ? actionBar : active && toolbarHost ? createPortal(actionBar, toolbarHost) : null;
	const floatingQuotePortal = floatingQuoteNode ? createPortal(floatingQuoteNode, contentRef.current?.closest("dialog") ?? document.body) : null;

	if (tab.kind === "html") {
		if (!htmlUrl) return <div className="h-full bg-sheet p-6 text-meta text-muted">HTML 交付物缺少有效路径。</div>;
		return <div data-artifact-html="" className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-sheet">
			{actionBarNode}
			{renderAnnotationSurface(<FrameHost key={`${session}:${baseTabKey}`} title={tab.label} onFrameLoad={() => setShownFrame({ srcDoc, reloadKey: frameReloadKey })}
				reloadKey={frameReloadKey} src={srcDoc ? undefined : withFrameQuery(htmlUrl)} srcDoc={srcDoc} pageUrl={htmlUrl}
				searchPath={active && !htmlDoc.pending && isTrustedDeliverableUrl(htmlUrl) ? tab.path : undefined}
				issueId={issueId} draftKey={onHtmlDraft ? targetKey : undefined}
				sourceId={annotationSource} capability={capability} fillHeight readTextRef={htmlReadTextRef}
				annotations={annotations} focusAnnotation={focusAnnotation ?? undefined} onAnnotation={canQuote ? handleFrameAnnotation : undefined}
				onDraft={onHtmlDraft ? handleFrameDraft : undefined} onRefClick={onRefClick} />)}
		</div>;
	}
	if (isImageKind) {
		const metaMime = state.status === "resolved_url" ? (state.mimeType ?? tab.mimeType) : tab.mimeType;
		return imageUrl ?
			<ImageArtifactView
				key={loaded?.key ?? tabKey} url={imageUrl} title={tab.label} version={artifactTabVersion(displayedTab)} path={tab.path} mimeType={metaMime} downloadUrl={downloadUrl}
				downloadName={downloadName} onAnnotateCrop={canQuote ? handleAnnotateImageCrop : undefined} />
		: <div className="h-full bg-sheet p-6 text-meta text-muted">图片交付物缺少有效路径。</div>;
	}
	if (effectiveVideo) {
		return videoUrl ?
			<VideoArtifactView
				key={loaded?.key ?? tabKey} url={videoUrl} title={tab.label} version={artifactTabVersion(displayedTab)} path={tab.path} downloadUrl={downloadUrl} downloadName={downloadName} cache={cache}
				sidecars={state.status === "resolved_url" ? state.sidecars : undefined} fetchImpl={fetchImpl} onQuoteTime={canQuote ? handleQuoteVideoTime : undefined} />
		: <div className="h-full bg-sheet p-6 text-meta text-muted">视频交付物缺少有效路径。</div>;
	}
	if (effectivePdf) {
		const pdfUrl = resolvedRawUrl ?? directImageUrl;
		return pdfUrl ? <PdfArtifactView url={pdfUrl} title={tab.label} downloadUrl={downloadUrl} downloadName={downloadName} /> : <div className="h-full bg-sheet p-6 text-meta text-muted">PDF 交付物缺少有效路径。</div>;
	}
	if (effectiveBinary) {
		const metaMime = state.status === "resolved_url" || state.status === "binary" ? (state.mimeType ?? tab.mimeType) : tab.mimeType;
		const metaSize = state.status === "resolved_url" || state.status === "binary" ? (state.sizeBytes ?? tab.sizeBytes) : tab.sizeBytes;
		return <BinaryArtifactView title={tab.label} path={tab.path} mimeType={metaMime} sizeBytes={metaSize} downloadUrl={downloadUrl} downloadName={downloadName} />;
	}

	if (state.status !== "record" && state.status !== "text") return null;
	return renderAnnotationSurface(<div className="flex h-full min-h-0 flex-col overflow-hidden bg-sheet text-ink">
		{actionBarNode}{floatingQuotePortal}
		<div
			ref={contentRef} data-artifact-markdown={isDocumentText && tab.kind === "md" ? "" : undefined}
			onMouseUp={syncSelection} onKeyUp={syncSelection}
			className={isDocumentText ? "min-h-0 flex-1 overflow-y-auto px-5 py-4 leading-relaxed scroll-stable" : "min-h-0 flex-1 overflow-hidden"}
		>
			{state.status === "record" ? <RecordArtifactView data={state.data} />
				: isDocumentText ? (tab.kind === "md" ? <MarkdownView issueId={issueId} source={state.data.text} onRefClick={onRefClick} /> : <pre className="whitespace-pre-wrap break-words font-mono text-caption">{state.data.text}</pre>)
					: tab.kind === "csv" ? <CsvTableView text={state.data.text} delimiter={csvDelimiter(tab, state.data.contentType)} />
						: <CodeDiffView text={state.data.text} isDiff={tab.kind === "diff"} />}
		</div>
	</div>);
}

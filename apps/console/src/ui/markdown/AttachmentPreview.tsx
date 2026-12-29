import { decodeDeliverableApiPath, isForcedAttachmentPath } from "@/core/state/issue-artifacts.ts";
import { registerLocalImageDimensions, resolveLocalBlobUrl, resolveLocalImageDimensions } from "@/core/state/local-blob-cache.ts";
import { isNativeDesktopHost } from "@/core/state/platform.ts";
import { errorMessage, isAbortError, isSafeOpenUrl, isTrustedApiUrl, resolveApiFetchCredentials, resolveApiPathUrl } from "@/core/state/utils.ts";
import { AlertCircle, Code2, Download, ExternalLink, Eye, FileText, Film, Maximize2, Minimize2, RefreshCw } from "lucide-react";
import { createElement, useCallback, useEffect, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactEventHandler, type ReactNode, type WheelEvent as ReactWheelEvent } from "react";
import { createPortal } from "react-dom";
import type { FrameHost } from "../frame/FrameHost.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
type UploadedFilePreviewKind = "md" | "html" | "text" | "image" | "video" | "audio" | "pdf";
const TEXT_PREVIEW_EXTS = new Set([".txt", ".json", ".csv", ".tsv", ".log", ".yml", ".yaml", ".xml", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".css", ".sh", ".sql", ".diff", ".patch", ".ini", ".toml"]);
const IMAGE_PREVIEW_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const VIDEO_PREVIEW_EXTS = new Set([".mp4", ".webm", ".mov"]), AUDIO_PREVIEW_EXTS = new Set([".m4a", ".mp3", ".wav"]);
const ACTION_LINK_CLS = "inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-edge bg-sheet px-3 text-caption font-medium text-ink no-underline transition-colors hover:bg-hover";
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svgz?|bmp|avif|ico)$/i;
const SVG_EXT_RE = /\.svgz?$/i;
const UPLOAD_FILE_PATH_RE = /(?:^|\/)api\/files\/[^/?#]+$/;
const DELIVERABLE_RAW_PATH_RE = /(?:^|\/)api\/deliverables\/([^/?#]+)\/\d+\/raw\/?$/i;
const isDownloadableApiUrl = (url: string): boolean => { try { return isTrustedApiUrl(url) && /(?:^|\/)api\/(?:images|files|deliverables)\//.test(new URL(url, "http://leaf.invalid").pathname); } catch { return false; } };
const withDownloadQuery = (url: string): string => { const [b, h] = url.split("#", 2); return !isDownloadableApiUrl(b!) || /[?&]download=/i.test(b!) ? url : `${b}${b!.includes("?") ? "&" : "?"}download=1${h !== undefined ? `#${h}` : ""}`; };
function decodeApiFilePath(url: string): string {
	try { return decodeDeliverableApiPath(new URL(url, "http://leaf.invalid").pathname); } catch { return ""; }
}
const isSvgTarget = (title: string, url: string): boolean => SVG_EXT_RE.test(title.trim()) || SVG_EXT_RE.test(decodeApiFilePath(url));
const sanitizeDownloadName = (raw: string): string => { const c = raw.trim().replace(/[\r\n\0]/g, ""); return !c || c === "." || c === ".." || /[\\/]/.test(c) ? "" : c.slice(0, 180); };
export function resolveMarkdownDownloadName(resolvedUrl: string, rawLabel: string): string | null {
	if (!isDownloadableApiUrl(resolvedUrl)) return null;
	try {
		const parsed = new URL(resolvedUrl, "http://leaf.invalid"), forceDownload = /^(?:1|true)$/i.test(parsed.searchParams.get("download") ?? ""), safeLabel = sanitizeDownloadName(rawLabel);
		if (UPLOAD_FILE_PATH_RE.test(parsed.pathname)) return safeLabel;
		const deliv = DELIVERABLE_RAW_PATH_RE.exec(parsed.pathname);
		if (deliv) {
			let decoded = deliv[1]!;
			try { decoded = decodeURIComponent(decoded); } catch { /* raw */ }
			if (forceDownload || isForcedAttachmentPath(decoded)) {
				const base = sanitizeDownloadName(decoded.split(/[\\/]/).pop() ?? "");
				return /\.[a-z0-9]{1,10}$/i.test(safeLabel) ? safeLabel : (base || safeLabel);
			}
		}
		if (forceDownload || (/(?:^|\/)api\/images\/[^/?#]+$/.test(parsed.pathname) && SVG_EXT_RE.test(safeLabel))) return safeLabel;
		return null;
	} catch { return null; }
}
const imageDownloadName = (label: string, url: string): string | undefined => {
	const clean = sanitizeDownloadName(label);
	if (IMAGE_EXT_RE.test(clean)) return clean;
	const ext = IMAGE_EXT_RE.exec(decodeApiFilePath(url))?.[0]?.toLowerCase();
	if (ext && clean) return `${clean}${ext}`;
	// Browsers can use Content-Disposition. Desktop intercepts only anchors with a download attribute.
	return !isNativeDesktopHost() && isDownloadableApiUrl(url) && /[?&]download=(?:1|true)(?:&|#|$)/i.test(url) ? undefined : clean;
};
async function readPreviewResponseText(res: Response, kind: UploadedFilePreviewKind): Promise<string | null> {
	// Markdown expands into many DOM nodes. Also count decoded response bytes for compressed or chunked transfers.
	const limit = kind === "md" ? 128 * 1024 : 2 * 1024 * 1024;
	const reader = res.body?.getReader();
	const tooLarge = () => { void reader?.cancel().catch(() => {}); return null; };
	if (Number(res.headers.get("content-length")) > limit) return tooLarge();
	if (!reader) return "";
	const charset = /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(res.headers.get("content-type") ?? "")?.[1];
	const decoder = new TextDecoder(charset);
	let bytes = 0, text = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		bytes += value.byteLength;
		if (bytes > limit) return tooLarge();
		text += decoder.decode(value, { stream: true });
	}
}
export function parseUploadedFileKind(href: string, label: string): UploadedFilePreviewKind | null {
	if (!/^\/api\/files\/[^/?#]+$/.test(href.trim())) return null;
	const clean = sanitizeDownloadName(label);
	if (!clean) return null;
	const dot = clean.lastIndexOf("."), ext = dot > 0 ? clean.slice(dot).toLowerCase() : "";
	if (ext === ".md" || ext === ".markdown") return "md";
	if (ext === ".html" || ext === ".htm") return "html";
	if (ext === ".pdf") return "pdf";
	if (VIDEO_PREVIEW_EXTS.has(ext)) return "video";
	if (AUDIO_PREVIEW_EXTS.has(ext)) return "audio";
	return TEXT_PREVIEW_EXTS.has(ext) ? "text" : IMAGE_PREVIEW_EXTS.has(ext) ? "image" : null;
}
function PreviewDialog({ toggle, actions, ...props }: Pick<ComponentPropsWithoutRef<typeof Dialog>, "onClose" | "title" | "dialogRoleAttr" | "children"> & { toggle: ReactNode; actions: ReactNode }) {
	return createPortal(<Dialog open {...props} className="[--container-dialog:56rem]" bodyClassName="p-0" footer={
		<div className="flex w-full flex-wrap items-center justify-between gap-2"><div>{toggle}</div><div className="flex items-center gap-2">{actions}</div></div>
	} />, document.body);
}
interface ImagePanZoomBindings {
	zoomed: boolean;
	imageStyle: CSSProperties;
	toggleZoom: (event: { detail: number }) => void;
	consumeDragged: () => boolean;
	containerProps: {
		ref: (node: HTMLElement | null) => void;
		onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
		onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
		onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
		onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
		onWheel: (event: ReactWheelEvent<HTMLElement>) => void;
		onDoubleClick: () => void;
		style: CSSProperties;
	};
}

const clampImageScale = (value: number) => Math.max(1, Math.min(5, value));
const PAN_DRAG_THRESHOLD_PX = 4;
const preventModifierWheel = (event: WheelEvent) => {
	if ((event.ctrlKey || event.metaKey) && Math.abs(event.deltaY) >= 1) event.preventDefault();
};
export function useImagePanZoom(): ImagePanZoomBindings {
	// Fit uses CSS constraints. A scale of one removes them and displays native pixels.
	const [zoom, setZoom] = useState<number | null>(null);
	const zoomed = zoom !== null, scale = zoom ?? 1;
	const pointers = useRef(new Map<number, { x: number; y: number }>());
	const dragStart = useRef<{ x: number; y: number; scroller: HTMLElement; left: number; top: number } | null>(null);
	const pinchStart = useRef<{ distance: number; scale: number } | null>(null);
	const draggedRef = useRef(false);
	const containerNodeRef = useRef<HTMLElement | null>(null);
	const containerRef = useCallback((node: HTMLElement | null) => {
		if (containerNodeRef.current === node) return;
		containerNodeRef.current?.removeEventListener("wheel", preventModifierWheel);
		containerNodeRef.current = node;
		node?.addEventListener("wheel", preventModifierWheel, { passive: false });
	}, []);
	useEffect(() => () => {
		containerNodeRef.current?.removeEventListener("wheel", preventModifierWheel);
		containerNodeRef.current = null;
	}, []);
	const toggleZoom = useCallback((event: { detail: number }) => {
		if (event.detail < 2) setZoom(current => current === null ? 1 : null);
	}, []);
	const consumeDragged = useCallback(() => {
		const wasDragged = draggedRef.current;
		draggedRef.current = false;
		return wasDragged;
	}, []);
	const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
		if (event.pointerType === "mouse" && event.button !== 0) return;
		pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		event.currentTarget.setPointerCapture?.(event.pointerId);
		if (pointers.current.size === 1) draggedRef.current = false;
		if (pointers.current.size === 2) {
			draggedRef.current = true;
			const [a, b] = [...pointers.current.values()], distance = Math.hypot(a!.x - b!.x, a!.y - b!.y);
			pinchStart.current = { distance: Math.max(1, distance), scale };
			dragStart.current = null;
		} else if (zoomed) {
			const scroller = event.currentTarget.closest<HTMLElement>(".overflow-auto");
			if (scroller) dragStart.current = { x: event.clientX, y: event.clientY, scroller, left: scroller.scrollLeft, top: scroller.scrollTop };
		}
	}, [zoomed, scale]);
	const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
		if (!pointers.current.has(event.pointerId)) return;
		pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
		if (pointers.current.size >= 2 && pinchStart.current) {
			draggedRef.current = true;
			const [a, b] = [...pointers.current.values()], distance = Math.hypot(a!.x - b!.x, a!.y - b!.y);
			const next = clampImageScale(pinchStart.current.scale * distance / pinchStart.current.distance);
			setZoom(next > 1 ? next : null);
		} else if (dragStart.current && zoomed) {
			const dx = event.clientX - dragStart.current.x, dy = event.clientY - dragStart.current.y;
			if (Math.hypot(dx, dy) > PAN_DRAG_THRESHOLD_PX) draggedRef.current = true;
			const { scroller, left, top } = dragStart.current;
			scroller.scrollLeft = left - dx;
			scroller.scrollTop = top - dy;
		}
	}, [zoomed]);
	const onPointerUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
		pointers.current.delete(event.pointerId);
		event.currentTarget.releasePointerCapture?.(event.pointerId);
		if (pointers.current.size < 2) pinchStart.current = null;
		if (pointers.current.size === 0) dragStart.current = null;
	}, []);
	const onWheel = useCallback((event: ReactWheelEvent<HTMLElement>) => {
		if ((!event.ctrlKey && !event.metaKey) || Math.abs(event.deltaY) < 1) return;
		setZoom(current => {
			const next = clampImageScale((current ?? 1) * (event.deltaY < 0 ? 1.12 : 0.89));
			return next > 1 ? next : null;
		});
	}, []);
	const onDoubleClick = useCallback(() => setZoom(1), []);
	return {
		zoomed, toggleZoom, consumeDragged,
		imageStyle: { transform: `scale(${scale})`, transformOrigin: "top left" },
		containerProps: {
			ref: containerRef, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp, onWheel, onDoubleClick,
			style: { touchAction: zoomed ? "none" : "pan-x pan-y", overscrollBehavior: "contain" },
		},
	};
}

function ImageLightboxDialog({ onClose, src, title, previewSrc = src }: { onClose: () => void; src: string; title: string; previewSrc?: string }) {
	const [broken, setBroken] = useState(false), panZoom = useImagePanZoom();
	const safeSrc = isSafeOpenUrl(previewSrc, true) ? previewSrc : null;
	const original = safeSrc && isSafeOpenUrl(src) ? src : null, downloadUrl = original && withDownloadQuery(original);
	const canOpenOriginal = Boolean(original && !(isDownloadableApiUrl(original) && isSvgTarget(title, original)));
	return <PreviewDialog onClose={onClose} title={title} dialogRoleAttr="image-lightbox"
		toggle={<Button size="sm" variant="secondary" data-lightbox-zoom="" onClick={panZoom.toggleZoom} disabled={broken || !safeSrc}>{panZoom.zoomed ? <Minimize2 className="size-3.5" aria-hidden="true" /> : <Maximize2 className="size-3.5" aria-hidden="true" />}<span>{panZoom.zoomed ? "适应窗口" : "原图比例"}</span></Button>} actions={<>
			{canOpenOriginal && original &&
				<a
					href={original} target="_blank" rel="noopener noreferrer" data-lightbox-original=""
					className="inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-rule bg-sheet px-3 text-caption font-medium text-ink-2 no-underline transition-colors hover:border-edge hover:bg-hover hover:text-ink"
				><ExternalLink className="size-3.5" aria-hidden="true" /><span>查看原图</span></a>}
			{downloadUrl && <a href={downloadUrl} download={imageDownloadName(title, downloadUrl)} data-lightbox-download="" className={ACTION_LINK_CLS}><Download className="size-3.5" aria-hidden="true" /><span>下载图片</span></a>}
		</>}>
		<div data-image-lightbox="" className="flex min-h-[240px] max-h-[75dvh] overflow-auto bg-well/50 p-4 scroll-stable" {...panZoom.containerProps}>
			{!safeSrc || broken
				? <div role="alert" data-lightbox-error="" className="m-auto flex flex-col items-center justify-center gap-2 p-6 text-center text-meta text-danger-ink"><AlertCircle className="size-5" aria-hidden="true" /><p>图片加载失败：{title}</p></div>
				:
					<img
						src={safeSrc} alt={title} data-lightbox-img="" data-lightbox-scale={panZoom.zoomed ? "actual" : "fit"} onError={() => setBroken(true)}
						draggable={false} style={panZoom.imageStyle}
						className={panZoom.zoomed
							? "max-h-none max-w-none shrink-0 self-start rounded-sm bg-sheet shadow-soft"
							: "m-auto max-h-[70dvh] max-w-full rounded-sm border border-card-edge bg-sheet object-contain shadow-soft"} />}
		</div>
	</PreviewDialog>;
}
export function MarkdownImageLightbox({ src, alt, loading = "lazy", decoding = "async", inAnchor, width, height, style, onLoad, ...rest }: ComponentPropsWithoutRef<"img"> & { inAnchor: boolean }) {
	const [open, setOpen] = useState(false), resolved = src && resolveApiPathUrl(resolveLocalBlobUrl(src));
	const cachedDims = src ? resolveLocalImageDimensions(src) : null;
	const imgWidth = width ?? cachedDims?.width, imgHeight = height ?? cachedDims?.height;
	const aspectStyle: CSSProperties | undefined = imgWidth && imgHeight ? { aspectRatio: `${imgWidth} / ${imgHeight}`, height: "auto", ...style }
		: src?.includes("/api/images/") ? { width: "min(100%, 400px)", aspectRatio: "4 / 3", minHeight: "8rem", objectFit: "contain", ...style } : style;
	const handleLoad: ReactEventHandler<HTMLImageElement> | undefined = src ? (e) => {
		const el = e.currentTarget;
		if (el.naturalWidth > 0 && el.naturalHeight > 0) registerLocalImageDimensions(src, { width: el.naturalWidth, height: el.naturalHeight });
		onLoad?.(e);
	} : onLoad;
	if (inAnchor || !src || !resolved) return <img src={resolved} alt={alt} width={imgWidth} height={imgHeight} style={aspectStyle} loading={loading} decoding={decoding} onLoad={handleLoad} {...rest} />;
	const label = (typeof alt === "string" && alt.trim()) || "图片";
	return <>
		<button
			type="button" data-md-image-trigger="" onClick={() => setOpen(true)} title={`点击放大查看 ${label}`} aria-label={`放大查看 ${label}`}
			className="my-1 inline-block max-w-full cursor-zoom-in rounded-sm border-0 bg-transparent p-0 text-left align-middle transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
		><img src={resolved} alt={alt} width={imgWidth} height={imgHeight} style={aspectStyle} loading={loading} decoding={decoding} onLoad={handleLoad} {...rest} /></button>
		{open && <ImageLightboxDialog key={resolved} onClose={() => setOpen(false)} src={resolveApiPathUrl(src)} previewSrc={resolved} title={label} />}
	</>;
}
type OpenRef = (target: string) => void;
const loadHtmlPreview = () => Promise.all([import("../frame/FrameHost.tsx"), import("@/core/security/artifact-host-inject.ts")]);
type PreviewState = { status: "loading" } | { status: "too_large" } | { status: "loaded"; text: string; html?: { FrameHost: typeof FrameHost; srcDoc: string } } | { status: "error"; message: string };
export function UploadedFileLink({ href, label, kind, renderMarkdown, onRefClick }: { href: string; label: string; kind: UploadedFilePreviewKind; onRefClick: OpenRef; renderMarkdown: (source: string, openRef: OpenRef) => ReactNode }) {
	const [open, setOpen] = useState(false), [showSource, setShowSource] = useState(false), [retryNonce, setRetryNonce] = useState(0), [mediaErr, setMediaErr] = useState(false), [state, setState] = useState<PreviewState>({ status: "loading" });
	const isMedia = kind === "video" || kind === "audio", isPdf = kind === "pdf", ChipIcon = kind === "video" ? Film : FileText;
	const resolvedUrl = resolveApiPathUrl(href), mediaUrl = resolveApiPathUrl(resolveLocalBlobUrl(href)), safeMedia = isSafeOpenUrl(mediaUrl, true) ? mediaUrl : null;
	const safePdfUrl = isPdf && isSafeOpenUrl(resolvedUrl) && isTrustedApiUrl(resolvedUrl) ? resolvedUrl : null;
	const downloadUrl = withDownloadQuery(resolvedUrl), safeDownload = isSafeOpenUrl(downloadUrl) ? downloadUrl : null;
	const close = () => { setOpen(false); setMediaErr(false); setState({ status: "loading" }); };
	const openRef = (target: string) => { close(); onRefClick(target); };
	useEffect(() => {
		if (!open || kind === "image" || isMedia || isPdf) return;
		const controller = new AbortController(), { signal } = controller;
		setShowSource(false); setState({ status: "loading" });
		Promise.all([
			fetch(resolvedUrl, { credentials: resolveApiFetchCredentials(resolvedUrl), signal }),
			kind === "html" ? loadHtmlPreview() : null,
		])
			.then(async ([res, preview]) => {
				if (!res.ok) {
					if (res.status === 401 && resolveApiFetchCredentials(resolvedUrl) !== "omit") window.dispatchEvent(new CustomEvent("leaf:auth-required"));
					throw new Error(`加载失败（HTTP ${res.status}）`);
				}
				const text = await readPreviewResponseText(res, kind);
				if (signal.aborted) return;
				if (text === null) { setState({ status: "too_large" }); return; }
				const srcDoc = preview?.[1].injectArtifactHostRuntime(text);
				setState({ status: "loaded", text, html: preview && srcDoc ? { FrameHost: preview[0].FrameHost, srcDoc } : undefined });
			})
			.catch((err: unknown) => { if (!signal.aborted && !isAbortError(err)) setState({ status: "error", message: errorMessage(err, "加载附件预览失败") }); });
		return () => controller.abort();
	}, [open, kind, isMedia, isPdf, retryNonce, resolvedUrl]);
	const action = isMedia ? "播放" : "预览";
	return <span data-upload-attachment={kind} className="my-0.5 inline-flex min-w-0 max-w-full overflow-hidden rounded-md border border-rule bg-well/80 align-middle">
		<button
			type="button" data-upload-preview-trigger={kind} data-upload-href={href} title={`${action} ${label}`} onClick={() => setOpen(true)}
			className="flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden px-2 py-1 text-left text-[0.9em] font-medium leading-[1.35] text-ink transition-colors hover:bg-hover focus-visible:outline-offset-[-2px]"
		>
			<ChipIcon className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
			<span className="min-w-0 flex-1 truncate">{label}</span>
			<span className="flex shrink-0 items-center gap-0.5 text-[11px] font-normal text-muted"><Eye className="size-3" aria-hidden="true" />{action}</span>
		</button>
		{safeDownload &&
			<a
				href={safeDownload} download={sanitizeDownloadName(label)} data-upload-download="" title={`下载 ${label}`} aria-label={`下载 ${label}`}
				className="flex shrink-0 items-center border-l border-rule px-2 text-muted no-underline transition-colors hover:bg-hover hover:text-ink focus-visible:outline-offset-[-2px] max-md:px-3">
				<Download className="size-3.5" aria-hidden="true" />
			</a>}
		{open && kind === "image" && <ImageLightboxDialog key={resolvedUrl} onClose={close} src={resolvedUrl} title={label} />}
		{open && kind !== "image" && <PreviewDialog onClose={close} title={kind === "html" ? `${label}（只读预览）` : label} dialogRoleAttr="attachment-preview"
			toggle={
				!isMedia && !isPdf && state.status === "loaded" &&
				(kind === "md" || state.html) &&
					<Button size="sm" variant="secondary" data-preview-source-toggle="" onClick={() => setShowSource((v) => !v)}>
						{showSource ? <Eye className="size-3.5" aria-hidden="true" /> : <Code2 className="size-3.5" aria-hidden="true" />}<span>{showSource ? "渲染预览" : "查看源码"}</span>
					</Button>}
			actions={<>
				{safePdfUrl && <a href={safePdfUrl} target="_blank" rel="noopener noreferrer" data-preview-open-tab="" className={ACTION_LINK_CLS}><ExternalLink className="size-3.5" aria-hidden="true" /><span>新标签页打开</span></a>}
				{safeDownload && <a href={safeDownload} download={sanitizeDownloadName(label)} data-preview-download="" className={ACTION_LINK_CLS}><Download className="size-3.5" aria-hidden="true" /><span>下载原文件</span></a>}
				<Button size="sm" variant="secondary" onClick={close}>关闭</Button>
			</>}>
			{isPdf ? <div data-upload-preview-body="pdf" className="h-[70dvh] w-full bg-well/50">
				{safePdfUrl
					? createElement("iframe", {
						key: safePdfUrl, src: safePdfUrl, title: label, "aria-label": label, referrerPolicy: "no-referrer",
						"data-upload-preview-pdf": "", className: "block h-full w-full border-0 bg-sheet",
					})
					: <div role="alert" data-upload-preview-error="" className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-meta text-danger-ink"><AlertCircle className="size-5 text-danger" aria-hidden="true" /><p>当前环境无法在线预览该 PDF，请下载原文件查看。</p></div>}
			</div> : isMedia ? <div data-upload-preview-body={kind} className="flex min-h-[200px] items-center justify-center bg-well/50 p-4">
				{!safeMedia || mediaErr
					? <div role="alert" data-upload-preview-error="" className="flex flex-col items-center gap-2 p-4 text-center text-meta text-danger-ink"><AlertCircle className="size-5 text-danger" aria-hidden="true" /><p>当前环境无法在线播放该媒体，请下载原文件查看。</p></div>
					: kind === "video"
						? <video src={safeMedia} controls playsInline preload="metadata" data-upload-preview-video="" onError={() => setMediaErr(true)} className="max-h-[70dvh] max-w-full rounded-sm bg-sheet shadow-soft" />
						: <audio src={safeMedia} controls preload="metadata" data-upload-preview-audio="" onError={() => setMediaErr(true)} className="w-full max-w-md" />}
			</div> : state.status === "loading" ? <div data-upload-preview-loading="" className="flex min-h-[240px] items-center justify-center gap-2 p-6 text-meta text-muted"><span aria-hidden="true" className="inline-block size-4 rounded-pill border-2 border-current border-t-transparent animate-spin" /><span>正在加载预览…</span></div>
				: state.status === "too_large" ? <p role="status" className="p-6 text-center text-meta text-muted">附件过大，无法在线预览。请下载原文件查看。</p>
				: state.status === "error" ?
					<div role="alert" data-upload-preview-error="" className="flex min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-center">
						<AlertCircle className="size-5 text-danger" aria-hidden="true" /><p className="text-meta text-danger-ink">{state.message}</p>
						<Button size="sm" variant="secondary" onClick={() => setRetryNonce((n) => n + 1)}><RefreshCw className="size-3.5" aria-hidden="true" /><span>重试</span></Button>
					</div>
					: kind === "md" && !showSource ? <div data-upload-preview-body="md" className="p-5">{renderMarkdown(state.text, openRef)}</div>
						: kind === "html" && state.html && !showSource ? <div data-upload-preview-body="html" className="h-[70dvh] w-full"><state.html.FrameHost srcDoc={state.html.srcDoc} onRefClick={openRef} onEscape={close} title={label} fillHeight /></div>
							: <pre data-upload-preview-body="text" className="m-0 max-h-[70dvh] overflow-auto bg-code-surface p-4 font-mono text-caption text-code-ink whitespace-pre-wrap break-words scroll-stable">{state.text}</pre>}
		</PreviewDialog>}
	</span>;
}

import { describeCliHistorySource } from "@/core/markdown/ref-core.ts";
import { formatArtifactShortPath, isForcedAttachmentTarget } from "@/core/state/issue-artifacts.ts";
import { isSafeOpenUrl, isTrustedApiUrl } from "@/core/state/utils.ts";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { useImagePanZoom } from "@/ui/markdown/AttachmentPreview.tsx";
import { Badge } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { AlertCircle, Clock, Crop, Download, ExternalLink, File, FileArchive, FileSpreadsheet, FileText, RefreshCw } from "lucide-react";
import { createElement, Suspense, useMemo, useState, type ReactNode } from "react";
import { parseCsv, type CsvDelimiter, type RecordArtifactPayload } from "./artifact-loader.ts";

const MAX_CSV_ROWS = 500;
const RECORD_LINE_WINDOW = 1000, RECORD_CHAR_WINDOW = 128 * 1024;
function scanRecordWindowEnd(text: string, maxLines: number, maxChars: number): { end: number; lineCount: number; truncated: boolean } {
	const len = text.length, charLimit = Math.min(len, maxChars);
	let pos = 0, lines = 0;
	while (pos < charLimit && lines < maxLines) {
		const nl = text.indexOf("\n", pos);
		if (nl === -1 || nl >= charLimit) {
			if (charLimit < len) return { end: charLimit, lineCount: lines + 1, truncated: true };
			return { end: len, lineCount: lines + 1, truncated: false };
		}
		lines++;
		pos = nl + 1;
	}
	return pos < len ? { end: pos, lineCount: lines, truncated: true } : { end: len, lineCount: lines, truncated: false };
}
const ImageCropDialog = lazyWithReload(() => import("@/ui/feedback/ImageCropDialog.tsx").then((m) => ({ default: m.ImageCropDialog })));
export const DOWNLOAD_BTN_CLS = "inline-flex h-6 items-center gap-1 rounded-sm border border-rule bg-sheet px-2 text-[11.5px] font-medium text-ink-2 no-underline transition-colors hover:border-edge hover:bg-hover hover:text-ink";

export const BlockedUrlAlert = ({ message, dataAttr }: { message: string; dataAttr: Record<string, string> }) => (
	<div role="alert" {...dataAttr} className="flex h-full min-h-48 flex-col items-center justify-center gap-2 bg-sheet p-6 text-center text-meta text-danger-ink"><AlertCircle className="h-5 w-5" aria-hidden="true" /><p>{message}</p></div>
);

interface DownloadProps { title: string; downloadUrl?: string | null; downloadName?: string; }
export interface MediaProps extends DownloadProps { url: string; }
export function MediaHeader({ children, title, compactActions, titleCls = "min-w-0 flex-1 basis-32 truncate", openUrl, openLabel, openAttr, downloadUrl, downloadName }: DownloadProps & {
	children?: ReactNode; compactActions?: boolean; titleCls?: string; openUrl?: string | null; openLabel?: string; openAttr?: Record<string, string>;
}) {
	return <div data-touch-compact="" className={`flex shrink-0 items-center justify-between gap-2 border-b border-rule bg-sheet px-3.5 py-1.5 text-caption text-muted ${compactActions ? "@max-[480px]:px-2" : "flex-wrap"}`}>
		<span className={titleCls}>{title}</span>
		<div className={`ml-auto flex items-center justify-end gap-2 ${compactActions ? "@max-[480px]:gap-1" : "flex-wrap"}`}>
			{children}
			{openUrl && isSafeOpenUrl(openUrl) && <a href={openUrl} target="_blank" rel="noopener noreferrer" {...openAttr} className="inline-flex min-h-6 items-center gap-1 px-1 text-link hover:text-link-hover">
				<ExternalLink className="h-3 w-3" aria-hidden="true" /><span>{openLabel}</span>
			</a>}
			{downloadUrl && isSafeOpenUrl(downloadUrl) && <a href={downloadUrl} download={downloadName ?? title} data-artifact-download="" title="下载" className={DOWNLOAD_BTN_CLS + (compactActions ? " @max-[480px]:px-1.5" : "")}><Download className="h-3 w-3" aria-hidden="true" /><span className={compactActions ? "@max-[480px]:sr-only" : undefined}>下载</span></a>}
		</div>
	</div>;
}

export function withImageQuery(url: string, retryCount: number, version?: string | number): string {
	const params: string[] = [];
	if (version !== undefined && version !== "" && version !== 0) params.push(`_v=${encodeURIComponent(String(version))}`);
	if (retryCount > 0) params.push(`_retry=${retryCount}`);
	if (params.length === 0) return url;
	const [base, hash] = url.split("#", 2);
	return `${base}${base!.includes("?") ? "&" : "?"}${params.join("&")}${hash !== undefined ? `#${hash}` : ""}`;
}

export function CsvTableView({ text, delimiter }: { text: string; delimiter?: CsvDelimiter }) {
	const [limitState, setLimitState] = useState(() => ({ text, delimiter, count: MAX_CSV_ROWS }));
	const visibleLimit = limitState.text === text && limitState.delimiter === delimiter ? limitState.count : MAX_CSV_ROWS;
	const rows = useMemo(() => parseCsv(text, delimiter), [text, delimiter]), header = rows[0];
	const columnCount = useMemo(() => rows.reduce((width, row) => Math.max(width, row.length), 0), [rows]);
	const body = rows.slice(1);
	const truncated = body.length > visibleLimit, visibleBody = truncated ? body.slice(0, visibleLimit) : body;
	if (!header || rows.length === 0) return <p className="p-4 text-meta text-muted">表格内容为空。</p>;

	return <div data-artifact-csv="" className="flex h-full min-h-0 flex-col">
		<div data-csv-summary="" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-rule bg-well/60 px-3.5 py-1.5 text-caption text-muted num-tabular">
			<span>共 {body.length} 行 · {columnCount} 列</span>
			{truncated && <div className="flex items-center gap-2">
				<span data-csv-truncated="" className="text-warn-ink">仅展示前 {visibleBody.length} 行（还有 {body.length - visibleBody.length} 行）</span>
				<Button size="sm" variant="secondary" data-csv-load-more="" onClick={() => setLimitState({ text, delimiter, count: visibleLimit + MAX_CSV_ROWS })}>加载更多</Button>
			</div>}
		</div>
		<div className="min-h-0 flex-1 overflow-auto scroll-stable">
			<table className="w-full border-collapse font-mono text-caption num-tabular">
				<thead className="sticky top-0 bg-well text-ink">
					<tr>
						<th className="w-10 border-b border-r border-rule px-2 py-1.5 text-right text-faint">#</th>
						{Array.from({ length: columnCount }, (_, idx) => <th key={`h-${idx}`} className="border-b border-r border-rule px-2.5 py-1.5 text-left font-medium whitespace-nowrap">{header[idx] ?? ""}</th>)}
					</tr>
				</thead>
				<tbody>
					{visibleBody.map((row, rIdx) => <tr key={`r-${rIdx}`} className="hover:bg-hover/60">
						<td className="border-b border-r border-rule px-2 py-1 text-right text-faint">{rIdx + 1}</td>
						{Array.from({ length: columnCount }, (_, cIdx) => <td key={`c-${rIdx}-${cIdx}`} className="border-b border-r border-rule px-2.5 py-1 text-ink whitespace-nowrap">{row[cIdx] ?? ""}</td>)}
					</tr>)}
				</tbody>
			</table>
		</div>
	</div>;
}

export function ImageArtifactView({ url, title, version, path, mimeType, downloadUrl, downloadName, onAnnotateCrop }: MediaProps & { version?: string | number; path?: string; mimeType?: string; onAnnotateCrop?: (file: File) => Promise<void> | void }) {
	const [broken, setBroken] = useState(false), [cropOpen, setCropOpen] = useState(false), panZoom = useImagePanZoom();
	const [retryCount, setRetryCount] = useState(0);
	const safeUrl = isSafeOpenUrl(url) ? url.trim() : null;

	const toggleSize = panZoom.toggleZoom, zoomLabel = panZoom.zoomed ? "适应窗口" : "原图比例";
	if (!safeUrl) return <BlockedUrlAlert dataAttr={{ "data-artifact-image-blocked": "" }} message={`已拦截不安全的图片地址：${title}`} />;

	const imgSrc = withImageQuery(safeUrl, retryCount, version);
	const openUrl = isForcedAttachmentTarget(safeUrl, path ?? downloadName, mimeType) ? null : safeUrl;
	const handleRetry = () => { setBroken(false); setRetryCount((n) => n + 1); };

	return <div data-artifact-image="" className="flex h-full min-h-0 flex-col bg-well/40">
		<MediaHeader title={title} openUrl={openUrl} openLabel="原图" downloadUrl={downloadUrl} downloadName={downloadName}>
			{onAnnotateCrop &&
				<button
					type="button" data-artifact-image-crop="" disabled={broken} onClick={() => setCropOpen(true)}
					className="inline-flex h-6 shrink-0 items-center gap-1 rounded-sm border border-accent/40 bg-accent-surface px-2 text-[11.5px] font-medium text-ink transition-colors hover:border-edge hover:bg-hover disabled:opacity-60"
				><Crop className="size-3 text-accent" aria-hidden="true" /><span>框选批注</span></button>}
			<button type="button" data-artifact-image-zoom="" className={DOWNLOAD_BTN_CLS} disabled={broken} onClick={toggleSize}>{zoomLabel}</button>
			<button type="button" data-artifact-refresh="" aria-label="刷新预览" className={DOWNLOAD_BTN_CLS} onClick={() => { setBroken(false); setRetryCount(Date.now()); }}><RefreshCw className="size-3" aria-hidden="true" />刷新</button>
		</MediaHeader>
		<div className="flex min-h-0 flex-1 overflow-auto p-4 scroll-stable">
			{broken ?
				<div role="alert" data-artifact-image-error="" className="m-auto flex flex-col items-center justify-center gap-3 p-6 text-center text-meta text-danger-ink">
					<AlertCircle className="h-5 w-5" aria-hidden="true" />
					<p>图片加载失败：{title}</p>
					<Button size="sm" variant="secondary" data-artifact-image-retry="" onClick={handleRetry}><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /><span>重试</span></Button>
				</div> :
				<button type="button" aria-label={zoomLabel} onClick={event => { if (!panZoom.consumeDragged()) toggleSize(event); }} className={panZoom.zoomed ? "w-max shrink-0 cursor-zoom-out self-start" : "h-full w-full cursor-zoom-in"} {...panZoom.containerProps}>
					<img key={imgSrc} src={imgSrc} alt={title} onError={() => setBroken(true)}
						className={`${panZoom.zoomed ? "max-w-none" : "mx-auto max-h-full max-w-full object-contain"} rounded-sm bg-sheet shadow-soft`}
						draggable={false} style={panZoom.imageStyle} />
				</button>}
		</div>
		{cropOpen && onAnnotateCrop && <Suspense fallback={null}>
			<ImageCropDialog open src={imgSrc} name={downloadName || title} mime={mimeType}
				title="框选局部批注" description="在图片上拖拽框选要引用的区域" confirmLabel="加入草稿"
				onClose={() => setCropOpen(false)} onConfirm={onAnnotateCrop} />
		</Suspense>}
	</div>;
}

export function RecordArtifactView({ data }: { data: RecordArtifactPayload }) {
	const [windowState, setWindowState] = useState<{ text: string; lines: number; chars: number }>(() => ({ text: data.text, lines: RECORD_LINE_WINDOW, chars: RECORD_CHAR_WINDOW }));
	const limits = windowState.text === data.text ? windowState : { text: data.text, lines: RECORD_LINE_WINDOW, chars: RECORD_CHAR_WINDOW };
	const sliceInfo = useMemo(() => scanRecordWindowEnd(data.text, limits.lines, limits.chars), [data.text, limits.lines, limits.chars]);
	const visibleText = sliceInfo.truncated ? data.text.slice(0, sliceInfo.end) : data.text;
	if (data.expired) {
		return <div data-record-expired="" role="status" className="flex h-full min-h-48 flex-col items-center justify-center gap-3 bg-sheet p-6 text-center">
			<Clock className="h-6 w-6 text-warn" aria-hidden="true" />
			<div className="flex items-center gap-2">
				<span className="font-mono text-meta font-medium text-ink">{data.name}</span>
				<Badge tone="warn">已过期</Badge>
			</div>
			<p className="max-w-md text-meta text-muted">该记录正文已超出保留窗口并自动清理，仅保留元数据占位。</p>
			{data.text && <code className="rounded-sm border border-rule bg-well px-2.5 py-1 font-mono text-caption text-faint">{data.text}</code>}
		</div>;
	}

	const kindLabel = data.kind === "cli_history" || /^cli-history-/i.test(data.name)
		? describeCliHistorySource(data.refs?.source ?? data.author)
		: data.kind === "inbox" || /^inbox:/i.test(data.name)
			? "你的原话"
			: data.kind;

	return <div data-artifact-record="" className="flex h-full min-h-0 flex-col bg-sheet">
		<div className="flex shrink-0 items-center justify-between gap-2 border-b border-rule bg-well/60 px-3.5 py-1.5 text-caption text-muted">
			<div className="flex min-w-0 items-center gap-2">
				<Badge tone="neutral">{kindLabel}</Badge>
				<span className="truncate font-mono font-medium text-ink" title={data.refs?.projectPath || data.name}>
					{data.refs?.projectPath || data.name}
				</span>
			</div>
			{data.total !== undefined && <span className="shrink-0 num-tabular">{data.total} 字节</span>}
		</div>
		<div className="min-h-0 flex-1 overflow-auto bg-code-surface scroll-stable">
			<pre className="m-0 p-3.5 font-mono text-caption text-code-ink whitespace-pre-wrap break-words">{visibleText}</pre>
			{sliceInfo.truncated && <div data-record-truncated="" className="flex items-center justify-between gap-2 border-t border-rule bg-well/60 px-3.5 py-2 text-caption text-muted num-tabular">
				<span>已展示前 {sliceInfo.lineCount} 行（{Math.round(sliceInfo.end / 1024)} KB / {Math.round(data.text.length / 1024)} KB）</span>
				<Button size="sm" variant="secondary" data-record-load-more="" onClick={() => setWindowState({ text: data.text, lines: limits.lines + RECORD_LINE_WINDOW, chars: limits.chars + RECORD_CHAR_WINDOW })}>继续加载更多</Button>
			</div>}
		</div>
	</div>;
}

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function describeBinaryFile(name: string): { label: string; ext?: string; icon: "sheet" | "archive" | "doc" | "file" } {
	const lower = name.toLowerCase(), compound = /\.(tar\.(?:gz|xz|bz2|zst))$/.exec(lower)?.[1];
	const single = /\.([a-z0-9]{1,10})$/.exec(lower)?.[1], ext = (compound ?? single)?.toUpperCase();
	if (/\.(?:xlsx?|xlsm|xlsb|ods|numbers)$/.test(lower)) return { label: "电子表格", ext, icon: "sheet" };
	if (/\.(?:docx?|docm|odt|pages|rtf|epub|pptx?|pptm|odp|key)$/.test(lower)) return { label: "办公文档", ext, icon: "doc" };
	if (/(?:\.tar\.(?:gz|xz|bz2|zst)|\.(?:zip|tgz|7z|rar|tar|gz|bz2|xz|zst))$/.test(lower)) return { label: "压缩包", ext, icon: "archive" };
	if (/\.(?:dmg|exe|msi|deb|rpm|pkg|appimage|apk|ipa|iso)$/.test(lower)) return { label: "安装包 / 镜像", ext, icon: "file" };
	if (/\.(?:mp4|mov|webm|mkv|avi|mp3|wav|ogg|m4a|flac)$/.test(lower)) return { label: "音视频文件", ext, icon: "file" };
	return { label: "二进制文件", ext, icon: "file" };
}

export function PdfArtifactView({ url, title, downloadUrl, downloadName }: MediaProps) {
	const safeUrl = isSafeOpenUrl(url) ? url.trim() : null;
	const safeDownloadUrl = downloadUrl && isSafeOpenUrl(downloadUrl) ? downloadUrl.trim() : safeUrl;
	if (!safeUrl) return <BlockedUrlAlert dataAttr={{ "data-artifact-pdf-blocked": "" }} message={`已拦截不安全的 PDF 地址：${title}`} />;
	const fallbackBtnCls = "inline-flex h-7 items-center gap-1 rounded-sm border border-rule bg-sheet px-2.5 text-caption font-medium text-ink no-underline transition-colors hover:border-edge hover:bg-hover";
	const canEmbedPdfFrame = isTrustedApiUrl(safeUrl);
	return <div data-artifact-pdf="" className="flex h-full min-h-0 flex-col bg-well/40">
		<MediaHeader title={title} titleCls="truncate font-medium text-ink" openUrl={safeUrl} openLabel="新标签页打开" openAttr={{ "data-artifact-pdf-open": "" }} downloadUrl={safeDownloadUrl} downloadName={downloadName} />
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			{canEmbedPdfFrame
				? createElement("iframe", {
					key: safeUrl, src: safeUrl, title, "aria-label": title, referrerPolicy: "no-referrer",
					"data-artifact-pdf-frame": "", className: "block h-full min-h-48 w-full flex-1 border-0 bg-sheet",
				})
				: <div data-artifact-pdf-fallback="" className="flex h-full min-h-48 flex-col items-center justify-center gap-3 p-6 text-center">
					<FileText className="h-6 w-6 text-muted" aria-hidden="true" />
					<p className="text-meta font-medium text-ink">当前地址暂不支持内嵌预览 PDF</p>
					<p className="max-w-md text-caption text-muted">可直接在新标签页打开查看，或下载原文件到本地阅读。</p>
					<div className="flex items-center gap-2">
						<a href={safeUrl} target="_blank" rel="noopener noreferrer" className={fallbackBtnCls}><ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /><span>新标签页打开</span></a>
						{safeDownloadUrl && <a href={safeDownloadUrl} download={downloadName ?? title} className={fallbackBtnCls}><Download className="h-3.5 w-3.5" aria-hidden="true" /><span>下载 PDF</span></a>}
					</div>
				</div>}
		</div>
	</div>;
}

export function BinaryArtifactView({ title, path, mimeType, sizeBytes, downloadUrl, downloadName }: DownloadProps & { path?: string; mimeType?: string; sizeBytes?: number }) {
	const safeDownloadUrl = downloadUrl && isSafeOpenUrl(downloadUrl) ? downloadUrl.trim() : null, fileName = downloadName || title;
	const meta = describeBinaryFile(path || fileName), shortPath = path ? formatArtifactShortPath(path) : "";
	const Icon = meta.icon === "sheet" ? FileSpreadsheet : meta.icon === "archive" ? FileArchive : meta.icon === "doc" ? FileText : File;
	return <div data-artifact-binary="" className="flex h-full min-h-48 flex-col items-center justify-center bg-sheet p-6">
		<div className="flex w-full max-w-md flex-col items-center gap-3 rounded-md border border-card-edge bg-sheet p-6 text-center shadow-soft">
			<div className="flex h-10 w-10 items-center justify-center rounded-pill border border-rule bg-well text-muted"><Icon className="h-5 w-5" aria-hidden="true" /></div>
			<div className="w-full space-y-1.5">
				<p className="break-all text-meta font-semibold text-ink">{title}</p>
				<div className="flex flex-wrap items-center justify-center gap-1.5 text-caption text-muted">
					<Badge tone="neutral">{meta.label}</Badge>
					{meta.ext && <Badge tone="neutral">{meta.ext}</Badge>}
					{sizeBytes !== undefined && <span className="font-mono num-tabular">{formatFileSize(sizeBytes)}</span>}
					{mimeType && mimeType !== "application/octet-stream" && <span className="truncate font-mono text-faint">{mimeType}</span>}
				</div>
			</div>
			{shortPath && <code title={path} className="max-w-full break-all rounded-sm border border-rule bg-well/60 px-2.5 py-1 font-mono text-caption text-ink-2">{shortPath}</code>}
			<p className="text-caption leading-relaxed text-muted">该文件为二进制格式，暂不支持在线预览，请下载原文件到本地使用对应应用打开。</p>
			{safeDownloadUrl ?
				<a href={safeDownloadUrl} download={fileName} data-artifact-download="" className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-rule bg-well px-3.5 text-caption font-medium text-ink no-underline transition-colors hover:border-edge hover:bg-hover">
					<Download className="h-3.5 w-3.5" aria-hidden="true" />
					<span>下载原文件</span>
				</a> : <p className="text-caption text-faint">缺少有效下载地址，请在本地工作区打开该文件。</p>}
		</div>
	</div>;
}

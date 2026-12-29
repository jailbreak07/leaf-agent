import { ApiError } from "@/core/protocol/types.ts";
import { isNativeImageFile, registerLocalImageDimensions, type LocalImageDimensions } from "@/core/state/local-blob-cache.ts";
import { createAbortError, isEditableTarget, raceWithAbort } from "@/core/state/utils.ts";
import { apiFetch, composerRequestError } from "./api.ts";

const UPLOAD_FAILED = "附件上传失败（网络或服务异常），请点击重试";
function mapAttachmentUploadError(err: unknown, isImage: boolean, label: string): Error {
	if (err instanceof ApiError) {
		if (err.status === 507) return new Error("附件存储空间不足，请缩小文件后重试。空间不足时会自动清理超过 30 天未使用的旧附件。");
		if (isImage && err.status === 415) return new Error("无法识别该图片内容，请换一张图片重试");
		const zh = /[\u4e00-\u9fff]/.test(err.message) ? err.message.trim() : "", sec = err.retryAfterMs && err.retryAfterMs > 0 ? Math.max(1, Math.ceil(err.retryAfterMs / 1000)) : 0;
		if (err.status === 408) return new Error(zh || `${label}上传超时，请检查网络后重试`);
		if (err.status === 429) return new Error(sec ? `${(zh || `${label}上传过于频繁`).replace(/，?请稍后重试$/, "")}，请 ${sec} 秒后重试` : (zh || `${label}上传过于频繁，请稍后重试`));
		if (err.status < 500) return new Error(composerRequestError(err, UPLOAD_FAILED));
	}
	return new Error(UPLOAD_FAILED);
}

export const PRECOMPRESS_MAX_BYTES = 512 * 1024;
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 30_000;
const RASTER_MIME = /^image\/(?:p?jpe?g|x-png|apng|heic|heif|avif|bmp|x-(?:ms-)?bmp|tiff?|x-icon|vnd\.microsoft\.icon)(?:;|$)/i;
const RASTER_EXTENSION = /\.(?:png|apng|jpe?g|jfif|webp|gif|heic|heif|avif|bmp|tiff?|ico)$/i;
export const isModelImageFile = (file: File): boolean => isNativeImageFile(file) || RASTER_MIME.test(file.type) ||
	(!/^image\/svg/i.test(file.type) && RASTER_EXTENSION.test(file.name));

// Linux file managers can advertise only a URI list during dragover.
// GTK supplies the files at drop time. Never dereference arbitrary paths
// from a webpage or let a browser navigate to the local file URL.
export function hasDraggedFiles(dt: DataTransfer | null): boolean {
	if (!dt) return false;
	const types = dt.types || [];
	if (types.includes("Files") || extractDataTransferFiles(dt).length) return true;
	if (!types.includes("text/uri-list")) return false;
	const uri = dt.getData?.("text/uri-list");
	return !uri || /^file:\/\//im.test(uri);
}
export const extractDataTransferFiles = (dt: DataTransfer | null): File[] =>
	dt?.files?.length ? Array.from(dt.files) : Array.from(dt?.items || [], item => item.kind === "file" ? item.getAsFile() : null).filter((file): file is File => !!file);

// WebKitGTK can expose an X11 screenshot only through the async clipboard during paste.
export async function readPastedPng(event: Pick<ClipboardEvent, "clipboardData" | "isTrusted" | "defaultPrevented" | "preventDefault">): Promise<File | undefined> {
	const dt = event.clipboardData;
	if (!dt || !event.isTrusted || event.defaultPrevented || dt.types[0] || dt.items[0] || dt.files[0] || !navigator.clipboard?.read) return;
	event.preventDefault();
	try {
		const type = "image/png";
		const item = (await navigator.clipboard.read()).find(entry => entry.types.includes(type));
		const blob = await item?.getType(type);
		if (blob?.size) return new File([blob], "image.png", { type });
	} catch { /* Clipboard access can be denied even during a trusted paste. */ }
}

const SPACER_ATTR_RE = /\s(?:width|height)\s*=\s*["']?\s*0*[01](?:px)?(?=$|[\s"'/>])/i;
const SPACER_STYLE_RE = /(?:^|[;\s])(?:(?:width|height)\s*:\s*0*[01](?:px)?|display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d]))(?=$|[;\s!])/i;
const TINY_PIXEL_SRC_RE = /\bsrc\s*=\s*(?:""|''|["']?\s*data:image\/gif;base64,R0lGODlhAQAB)/i;

function isPseudoSpacerImg(tag: string): boolean {
	if (SPACER_ATTR_RE.test(tag) || TINY_PIXEL_SRC_RE.test(tag)) return true;
	const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
	return Boolean(style && SPACER_STYLE_RE.test(style[1] ?? style[2] ?? ""));
}
function hasRealHtmlImage(html: string): boolean {
	return /<(?:picture|canvas|v:imagedata)\b/i.test(html) || Boolean(html.match(/<img\b[^>]*>/gi)?.some((t) => !isPseudoSpacerImg(t)));
}
export function extractClipboardUploadFiles(dt: DataTransfer | null): File[] {
	const files = extractDataTransferFiles(dt).filter((f) => !(isModelImageFile(f) && f.size === 0));
	if (files.length === 1 && isModelImageFile(files[0]!) && dt?.types && Array.from(dt.types).includes("text/html") && Boolean(dt.getData?.("text/plain")?.trim())) {
		const html = dt.getData?.("text/html")?.trim() ?? "";
		if (html && !hasRealHtmlImage(html)) return [];
	}
	return files;
}
export function insertPastedPlainText(dt: DataTransfer | null, current: string, el: HTMLTextAreaElement | null, focused = true): { value: string; caret: number } | null {
	const raw = dt?.getData?.("text/plain")?.replace(/\r\n?/g, "\n") ?? "";
	if (!raw.trim()) return null;
	if (!focused || !el) { const value = `${current}${current && !/\s$/.test(current) && !/^\s/.test(raw) ? "\n" : ""}${raw}`; return { value, caret: value.length }; }
	const s = Math.min(el.selectionStart ?? current.length, current.length), e = Math.min(Math.max(s, el.selectionEnd ?? s), current.length);
	return { value: `${current.slice(0, s)}${raw}${current.slice(e)}`, caret: s + raw.length };
}
export function toDomElement(node: unknown): Element | null {
	if (!node || typeof node !== "object") return null;
	const n = node as { nodeType?: number; parentElement?: Element | null };
	return n.nodeType === 1 ? (node as Element) : (n.parentElement ?? null);
}
/** WebKit reports the access even when a security exception is caught. */
export function accessibleFrameDocument(frame: HTMLIFrameElement): Document | null {
	if (frame.matches('[sandbox]:not([sandbox~="allow-same-origin" i])')) return null;
	try { return frame.contentDocument; } catch { return null; }
}
function isEditableEl(el: Element | null, own: HTMLElement | null): boolean {
	return !!el && !own?.contains(el) && isEditableTarget(el) && !el.matches("input:is([type=hidden],[type=file],[type=button],[type=checkbox],[type=radio])");
}
export function isOtherEditablePasteTarget(target: EventTarget | null, ownInput: HTMLElement | null): boolean {
	const el = toDomElement(target), active = (el?.ownerDocument ?? globalThis.document)?.activeElement ?? null;
	if (isEditableEl(el, ownInput) || isEditableEl(active, ownInput)) return true;
	return active?.tagName === "IFRAME" && isEditableEl(accessibleFrameDocument(active as HTMLIFrameElement)?.activeElement ?? null, ownInput);
}

function createUploadPool(max: number) {
	let active = 0;
	const waiters = new Set<() => void>();
	return async function run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T | undefined> {
		if (signal.aborted) return;
		if (active < max) active++;
		else {
			const acquired = await new Promise<boolean>(resolve => {
				const cancel = () => { waiters.delete(start); resolve(false); };
				const start = () => { waiters.delete(start); signal.removeEventListener("abort", cancel); resolve(true); };
				waiters.add(start);
				signal.addEventListener("abort", cancel, { once: true });
			});
			if (!acquired) return;
		}
		try { if (!signal.aborted) return await work(); }
		finally { const next = waiters.values().next().value; if (next) next(); else active--; }
	};
}

const uploadPools = { file: createUploadPool(1), image: createUploadPool(3), pdf: createUploadPool(3) };
export function withComposerUploadSlot(signal: AbortSignal, upload: () => Promise<void>, kind: keyof typeof uploadPools = "file") {
	return uploadPools[kind](signal, upload);
}

interface UploadedAttachment {
	kind: "image" | "file";
	url: string;
	name: string;
	mime?: string;
	size: number;
}

export async function uploadComposerFile(file: File, fetchImpl?: typeof fetch, signal?: AbortSignal, timeoutMs = ATTACHMENT_UPLOAD_TIMEOUT_MS) {
	return (await uploadComposerAttachment(file, fetchImpl, signal, timeoutMs)).attachment;
}

const loadUploadTools = () => import("./upload-progress-xhr.ts");
const canUseProgressXhr = (file: File, fetchImpl?: typeof fetch): boolean =>
	!fetchImpl && file.size >= PRECOMPRESS_MAX_BYTES && typeof XMLHttpRequest === "function" && !(typeof fetch === "function" && "mock" in fetch);

export async function uploadComposerAttachment(file: File, fetchImpl?: typeof fetch, signal?: AbortSignal, timeoutMs = ATTACHMENT_UPLOAD_TIMEOUT_MS): Promise<{ attachment: UploadedAttachment; previewFile?: File }> {
	const isImage = isModelImageFile(file), endpoint = isImage ? "/api/images" : "/api/files", label = isImage ? "图片" : "文件";
	const reqCtrl = new AbortController();
	let timedOut = false, raw: unknown, uploadFile = file, imageDims: LocalImageDimensions | undefined;
	const onExternalAbort = () => reqCtrl.abort(signal?.reason ?? createAbortError());
	if (signal?.aborted) reqCtrl.abort(signal.reason ?? createAbortError()); else signal?.addEventListener("abort", onExternalAbort, { once: true });
	let stallTimer: ReturnType<typeof setTimeout> | null = null;
	const resetStallTimer = () => {
		if (stallTimer !== null) clearTimeout(stallTimer);
		const stallMs = timeoutMs > 0 && Number.isFinite(timeoutMs) ? timeoutMs : ATTACHMENT_UPLOAD_TIMEOUT_MS;
		stallTimer = setTimeout(() => { timedOut = true; reqCtrl.abort(new Error(`${label}上传超时，请检查网络后重试`)); }, stallMs);
	};
	try {
		if (reqCtrl.signal.aborted) throw reqCtrl.signal.reason;
		if (isImage && (typeof OffscreenCanvas === "function" || typeof document !== "undefined") && (typeof createImageBitmap === "function" ||
			(typeof URL.createObjectURL === "function" && (typeof HTMLImageElement.prototype.decode === "function" || file.size > PRECOMPRESS_MAX_BYTES)))) {
			const { decodeComposerImage } = await loadUploadTools();
			const pre = await decodeComposerImage(file, reqCtrl.signal);
			if (pre) { uploadFile = pre.file; imageDims = pre.dimensions; }
		}
		if (reqCtrl.signal.aborted) throw reqCtrl.signal.reason;
		const type = uploadFile.type || "application/octet-stream", headers: Record<string, string> = { "Content-Type": type };
		if (!isImage) { headers["X-File-Name"] = encodeURIComponent(file.name || "upload"); headers["X-File-Type"] = type; }
		resetStallTimer();
		if (canUseProgressXhr(uploadFile, fetchImpl)) {
			const { uploadWithProgressXhr } = await loadUploadTools();
			raw = await uploadWithProgressXhr(endpoint, headers, uploadFile, reqCtrl.signal, resetStallTimer);
		} else {
			raw = await raceWithAbort(apiFetch<unknown>(endpoint, { method: "POST", headers, body: uploadFile, fetchImpl, signal: reqCtrl.signal }), reqCtrl.signal);
		}
	} catch (err) {
		if (timedOut) throw new Error(`${label}上传超时，请检查网络后重试`);
		if (signal?.aborted) throw err;
		throw mapAttachmentUploadError(err, isImage, label);
	} finally { if (stallTimer !== null) clearTimeout(stallTimer); signal?.removeEventListener("abort", onExternalAbort); }
	let parsed: unknown = raw;
	if (typeof raw === "string") { try { parsed = JSON.parse(raw); } catch { parsed = null; } }
	const data = (parsed && typeof parsed === "object" ? parsed : {}) as { url?: string; blob?: string; id?: string; name?: string; mime?: string; size?: number };
	const fallbackId = isImage ? data.blob : data.id, url = data.url || (fallbackId ? `${endpoint}/${fallbackId}` : "");
	if (!url) throw new Error(`${label}上传未返回有效地址`);
	const mime = data.mime || uploadFile.type, size = data.size ?? uploadFile.size;
	const name = (isImage ? uploadFile.name : data.name || uploadFile.name) || (isImage ? "image.png" : "file");
	const attachment: UploadedAttachment = { kind: isImage ? "image" : "file", url, name, ...(mime ? { mime } : {}), size };
	if (isImage && imageDims) registerLocalImageDimensions(url, imageDims);
	return isImage && mime === uploadFile.type && size === uploadFile.size && isNativeImageFile(uploadFile)
		? { attachment, previewFile: uploadFile } : { attachment };
}

export function buildSayBody(text: string, clientMutationId: string, attachments: readonly { kind: "image" | "file"; url: string }[]) {
	const images: string[] = [], files: string[] = [];
	for (const { kind, url } of attachments) (kind === "image" ? images : files).push(url);
	return { text, clientMutationId, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
}

// Character references keep even closing brackets out of the link syntax used by
// draft recovery and quote previews. Keep ordinary intraword underscores searchable.
const labelSyntax = /[[\]\\*`~$<&]|(?<![a-z\d])_|_(?![a-z\d])/gi;
export const formatAttachmentsMarkdown = (attachments: readonly { kind: "image" | "file"; name: string; url: string; uploading?: boolean }[]): string =>
	attachments.filter(a => !a.uploading && a.url).map(({ kind, name, url }) =>
		`${kind === "image" ? "!" : ""}[${name.replace(labelSyntax, c => `&#${c.charCodeAt(0)};`)}](${url})`).join("\n");

export const parseAttachmentLabel = (label: string) => label.replace(/&#(\d{2,3});/g, (ref, code) => {
	const c = String.fromCharCode(code);
	return c.match(labelSyntax) ? c : ref;
});

import { ARTIFACT_QUOTE_LIMIT, formatArtifactQuote as formatQuote } from "@leaf/platform/artifact-bridge";
import { ApiError, type WireArtifactTab } from "@/core/protocol/types.ts";
import { artifactTabVersion, isForcedAttachmentTarget, videoSidecars } from "@/core/state/issue-artifacts.ts";
import { asRecord, createAbortError, errorMessage, isAbortError, isSafeOpenUrl, isTrustedDeliverableUrl, pickNumber, pickString, resolveApiFetchCredentials, standaloneDeliverableUrl } from "@/core/state/utils.ts";
import { apiFetch, notifyAuthIf401, resolveApiUrl } from "@/data/api.ts";
import { isNotFoundError, recordCachedArtifactTitle, resolveHtmlArtifactUrl, resolveTabUrl } from "@/data/artifact-html-cache.ts";
import { prefetchArtifactHtmlDoc } from "@/data/artifact-html-fetch.ts";
import { adaptColdRecord, coldCache, fetchColdRecord, type ColdCache, type ColdRecordPayload } from "@/data/cold-cache.ts";

/** The viewer and the read receipt must agree on both the resource and the requested version. */
export function artifactPreviewKeys(tab: WireArtifactTab) {
	const baseTabKey = JSON.stringify([tab.id, tab.kind, tab.path, tab.url, tab.recordId]);
	return { baseTabKey, tabKey: `${baseTabKey}|${artifactTabVersion(tab) ?? ""}` };
}

export interface DirectoryEntry { name: string; path: string; kind: "file" | "directory"; size?: number; }
interface LoadedTextArtifact { text: string; contentType: string; sizeBytes: number; rawUrl?: string; mimeType?: string; isBinary?: boolean; isPdf?: boolean; isDirectory?: boolean; total?: number; entries?: readonly DirectoryEntry[]; }
export type RecordArtifactPayload = ColdRecordPayload;
export type ArtifactLoadResult =
	| { status: "text"; data: LoadedTextArtifact } | { status: "directory"; target: string; entries: readonly DirectoryEntry[]; total?: number }
	| { status: "record"; data: RecordArtifactPayload } | { status: "resolved_url"; url: string; sidecars?: string[]; rawUrl?: string; mimeType?: string; sizeBytes?: number }
	| { status: "binary"; rawUrl?: string; mimeType?: string; sizeBytes?: number; isPdf?: boolean } | { status: "not_found"; resourceKind: "file" | "record"; target: string; isTempFile: boolean }
	| { status: "too_large"; downloadable: boolean } | { status: "error"; message: string };

interface ArtifactLoadOptions { signal?: AbortSignal; cache?: ColdCache; fetchImpl?: typeof fetch; revalidate?: boolean; }
export const isTempFilePath = (target: string): boolean => /(?:^|[:/\\])tmp(?:\/|\\|$)|\/var\/folders\/|\/private\/tmp\//i.test(target);
const isDirectoryError = (err: unknown): boolean => {
	const code = typeof asRecord(err)?.code === "string" ? (asRecord(err)!.code as string) : "";
	return code.toUpperCase() === "NOT_REGULAR_FILE" || (err instanceof Error && /not a regular file|is a directory|eisdir/i.test(err.message));
};
const isBinaryFileError = (err: unknown): boolean => err instanceof ApiError && ((err.status === 400 && /is a binary file/i.test(err.message)) || err.code.toUpperCase() === "BINARY_FILE");

function resolveArtifactFileUrl(tab: WireArtifactTab): string | null {
	if (tab.url) return resolveTabUrl(tab.url);
	return tab.path ? resolveApiUrl(`/api/work-file?path=${encodeURIComponent(tab.path)}`) : null;
}
const isNonDownloadableTab = (tab: WireArtifactTab | null): boolean => !tab || tab.kind === "live_lens" || tab.kind === "worker" || tab.kind === "live" || tab.kind === "record";

function normalizeDeliverableRawUrl(rawUrl: string): string {
	const url = resolveTabUrl(rawUrl).split("#")[0]!;
	if (!isTrustedDeliverableUrl(url)) return url;
	if (/\/page(?:\/[^/?#]+)?\/?(?=\?|$)/.test(url)) return url.replace(/\/page(?:\/[^/?#]+)?\/?(?=\?|$)/, "/raw");
	return /\/api\/deliverables\/[^/?#]+\/\d+\/?(?=\?|$)/.test(url) ? url.replace(/\/?(?=\?|$)/, "/raw") : url;
}

/** Resolves raw image/media URL against Gateway (`GET /api/deliverables/:path/:v/raw`), never `/page`. */
export function resolveImageArtifactUrl(tab: WireArtifactTab): string | null {
	if (tab.url) {
		const url = resolveTabUrl(tab.url).split("#")[0]!;
		return isTrustedDeliverableUrl(url) ? normalizeDeliverableRawUrl(url) : url.replace(/\/page(?:\/[^/?#]+)?\/?(?=\?|$)/, "");
	}
	return tab.path ? resolveApiUrl(`/api/deliverables/${encodeURIComponent(tab.path)}/1/raw`) : null;
}

const DELIVERABLE_PAGE_URL_RE = /\/api\/deliverables\/[^/?#]+\/\d+\/page(?:\/[^/?#]+)?\/?(?:[?#]|$)/;

export function resolveOpenInNewTabUrl(tab: WireArtifactTab | null, issueId?: string): string | null {
	if (isNonDownloadableTab(tab) || tab!.kind === "binary") return null;
	const resolved = tab!.kind === "html" ? resolveHtmlArtifactUrl(tab!) : resolveImageArtifactUrl(tab!);
	if (!resolved || !isSafeOpenUrl(resolved)) return null;
	if (tab!.kind === "html") return !isTrustedDeliverableUrl(resolved) ? resolved : DELIVERABLE_PAGE_URL_RE.test(resolved) ? standaloneDeliverableUrl(resolved, issueId) : null;
	if (tab!.kind === "md" && isTrustedDeliverableUrl(resolved)) return standaloneDeliverableUrl(resolved.replace(/\/raw(?=\?|$)/, "/page"), issueId);
	if (isForcedAttachmentTarget(resolved, tab!.path, tab!.mimeType)) return null;
	return !isTrustedDeliverableUrl(resolved) ? resolved : resolved.replace(/([?&])download=(?:1|true)(?=&|$)/gi, "$1").replace(/\?&+/, "?").replace(/&&+/g, "&").replace(/[?&]$/, "");
}

/** Resolves the current-version raw-bytes URL (never injected `/page`) for copy & download. */
export function resolveArtifactRawUrl(tab: WireArtifactTab | null, resolvedRawUrl?: string | null): string | null {
	if (isNonDownloadableTab(tab)) return null;
	const candidate = resolvedRawUrl ?? tab!.url ?? null;
	const url = candidate ? normalizeDeliverableRawUrl(candidate) : tab!.path ? resolveApiUrl(`/api/deliverables/${encodeURIComponent(tab!.path)}/1/raw`) : null;
	return isSafeOpenUrl(url) ? url : null;
}

/** Resolves attachment download URL (`?download=1` on Gateway deliverables raw endpoint). */
export function resolveArtifactDownloadUrl(tab: WireArtifactTab | null, resolvedRawUrl?: string | null): string | null {
	const rawUrl = resolveArtifactRawUrl(tab, resolvedRawUrl);
	if (!rawUrl || !isTrustedDeliverableUrl(rawUrl) || /[?&]download=1(?:&|$)/.test(rawUrl)) return rawUrl;
	return `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}download=1`;
}

export function resolveArtifactDownloadName(tab: WireArtifactTab): string {
	const raw = (tab.path ?? tab.recordId ?? tab.label ?? "deliverable").trim();
	const base = raw.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || tab.label || "deliverable";
	return tab.kind === "record" && !base.includes(".") ? `${base}.txt` : base;
}

export { ARTIFACT_QUOTE_LIMIT };
export function formatArtifactQuote(sourceLabel: string, excerpt: string) {
	return formatQuote(sourceLabel, excerpt, ARTIFACT_QUOTE_LIMIT);
}

const resolveRecordName = (tab: WireArtifactTab): string => (tab.recordId ?? tab.path ?? tab.id).replace(/^record:/, "").split("#")[0]?.trim() || tab.id;
const textToResult = (tab: WireArtifactTab, data: LoadedTextArtifact): ArtifactLoadResult =>
	data.isDirectory ? { status: "directory", target: tab.path ?? tab.label, entries: data.entries ?? [], total: data.total }
		: data.isBinary ? { status: "binary", rawUrl: data.rawUrl, mimeType: data.mimeType, sizeBytes: data.sizeBytes, isPdf: data.isPdf }
		: { status: "text", data };
const fileNotFound = (tab: WireArtifactTab): ArtifactLoadResult => { const target = tab.path ?? tab.url ?? tab.label; return { status: "not_found", resourceKind: "file", target, isTempFile: isTempFilePath(target) }; };

/** Loads text-based artifacts (md, txt, csv, code, diff) through ColdCache + AbortSignal. */
export async function loadTextArtifact(tab: WireArtifactTab, opts: ArtifactLoadOptions & { offset?: number } = {}): Promise<LoadedTextArtifact> {
	if (opts.signal?.aborted) throw createAbortError();
	let url = resolveArtifactFileUrl(tab);
	if (url && opts.offset) url += `${url.includes("?") ? "&" : "?"}offset=${opts.offset}`;
	if (!url) throw new ApiError("交付物缺少有效的文件路径", { status: 400, code: "missing_path" });

	const cache = opts.cache ?? coldCache, cacheKey = `artifact:text:${url}`, version = artifactTabVersion(tab);
	const versionFresh = version === undefined || cache.getVersion(cacheKey) === version, existing = cache.peek<LoadedTextArtifact>(cacheKey);
	if (existing && versionFresh && !opts.revalidate) return existing;

	const headers: Record<string, string> = { accept: "text/plain, text/markdown, text/csv, application/json;q=0.9, */*;q=0.8" };
	const existingEtag = versionFresh ? cache.getEtag(cacheKey) : undefined;
	if (existingEtag) headers["if-none-match"] = existingEtag;

	let contentType = "text/plain", etag: string | undefined;
	try {
		const parsed = await apiFetch<unknown>(url, {
			method: "GET", headers, signal: opts.signal, fetchImpl: opts.fetchImpl,
			onResponse: (res) => { contentType = res.headers.get("content-type") ?? "text/plain"; etag = res.headers.get("etag") ?? undefined; },
		});
		const obj = /(?:^|\/)api\/(?:work-file|deliverables\/[^/?#]+\/\d+)\/?(?:[?#]|$)/.test(url) ? asRecord(parsed) : null;
		const isDirectory = obj !== null && (obj.kind === "directory" || obj.mime === "inode/directory" || Array.isArray(obj.entries));
		const entries: DirectoryEntry[] | undefined = isDirectory && Array.isArray(obj.entries)
			? obj.entries.flatMap((raw) => {
					const e = asRecord(raw), name = typeof e?.name === "string" ? e.name : "", path = typeof e?.path === "string" ? e.path : "";
					return name && path ? [{ name, path, kind: e?.kind === "directory" ? ("directory" as const) : ("file" as const), ...(typeof e?.size === "number" ? { size: e.size } : {}) }] : [];
				})
			: undefined;
		const rawUrl = typeof obj?.raw === "string" && obj.raw.trim() ? resolveApiUrl(obj.raw.trim()) : undefined;
		const isBinaryMeta = Boolean(obj && !isDirectory && typeof obj.text !== "string" && typeof obj.content !== "string" && typeof obj.body !== "string" && rawUrl);
		const metaMime = isBinaryMeta ? (pickString(obj!.mime, obj!.mimeType) ?? undefined) : undefined;
		const isPdfMeta = isBinaryMeta && (obj!.format === "pdf" || Boolean(metaMime && /^application\/pdf(?:;|$)/i.test(metaMime)) || tab.kind === "pdf");
		const text = isDirectory || isBinaryMeta ? "" : typeof parsed === "string" ? parsed : typeof obj?.text === "string" ? obj.text : typeof obj?.content === "string" ? obj.content : typeof obj?.body === "string" ? obj.body : JSON.stringify(parsed, null, 2);
		const payload: LoadedTextArtifact = {
			text, contentType, sizeBytes: obj && typeof obj.size === "number" ? obj.size : text.length, isDirectory,
			...(rawUrl ? { rawUrl } : {}), ...(metaMime ? { mimeType: metaMime } : {}),
			...(isBinaryMeta ? { isBinary: true, ...(isPdfMeta ? { isPdf: true } : {}) } : {}),
			...(isDirectory ? { entries: entries ?? [], total: pickNumber(obj.total) } : {}),
		};
		cache.set(cacheKey, payload, etag, version);
		if (!isDirectory && !isBinaryMeta && tab.path) recordCachedArtifactTitle(tab.path, text, tab.kind, cache);
		return payload;
	} catch (err) {
		if (err instanceof ApiError && err.status === 304 && existing && versionFresh) { cache.set(cacheKey, existing, existingEtag, version); return existing; }
		throw err;
	}
}

function peekVersioned<T>(cache: ColdCache, key: string, tab: WireArtifactTab): T | undefined {
	const version = artifactTabVersion(tab);
	return version !== undefined && cache.getVersion(key) !== version ? undefined : cache.peek<T>(key);
}
export function peekCachedTextArtifact(tab: WireArtifactTab, cache: ColdCache = coldCache): LoadedTextArtifact | undefined {
	const url = resolveArtifactFileUrl(tab);
	return url ? peekVersioned<LoadedTextArtifact>(cache, `artifact:text:${url}`, tab) : undefined;
}
const peekCachedRecordArtifact = (tab: WireArtifactTab, cache: ColdCache = coldCache): RecordArtifactPayload | undefined => {
	const name = resolveRecordName(tab), raw = peekVersioned<unknown>(cache, `artifact:record:${name}`, tab);
	return raw ? adaptColdRecord(name, raw) : undefined;
};

export function prefetchArtifactTab(tab: WireArtifactTab, opts: { cache?: ColdCache; fetchImpl?: typeof fetch; signal?: AbortSignal } = {}): void {
	const cache = opts.cache ?? coldCache;
	if (tab.kind === "html") {
		void prefetchArtifactHtmlDoc(resolveHtmlArtifactUrl(tab), { cache, fetchImpl: opts.fetchImpl, version: artifactTabVersion(tab), signal: opts.signal });
	} else if (tab.kind === "record") {
		if (!peekCachedRecordArtifact(tab, cache)) void loadRecordArtifact(tab, { cache, fetchImpl: opts.fetchImpl, signal: opts.signal }).catch(() => undefined);
	} else if ((tab.kind === "md" || tab.kind === "txt" || tab.kind === "csv" || tab.kind === "code" || tab.kind === "diff") && !peekCachedTextArtifact(tab, cache)) {
		void loadTextArtifact(tab, { cache, fetchImpl: opts.fetchImpl, signal: opts.signal }).catch(() => undefined);
	}
}

/** Loads record artifacts (`toolN`, `noteN`, `inputN`, `inbox:N`, `body:IN`) from `/api/record/:name`, falling back to `/api/notes/:id` on 404. */
export async function loadRecordArtifact(tab: WireArtifactTab, opts: ArtifactLoadOptions = {}): Promise<RecordArtifactPayload> {
	const name = resolveRecordName(tab);
	return (await fetchColdRecord(name, opts.cache ?? coldCache, { signal: opts.signal, revalidate: opts.revalidate, fetchImpl: opts.fetchImpl, version: artifactTabVersion(tab), noteFallback: true })) ?? adaptColdRecord(name, null);
}

type CachedMediaProbe = "ok" | "not_found" | { status: "ok"; sidecars?: string[]; mimeType?: string; sizeBytes?: number };

/** Synchronously peeks ColdCache for a typed ArtifactLoadResult (0ms tab switch, zero spinner flash). */
export function peekArtifactResult(tab: WireArtifactTab, opts: { cache: ColdCache; directImageUrl?: string | null; needsDirectImageProbe: boolean }): ArtifactLoadResult | null {
	if (opts.needsDirectImageProbe && opts.directImageUrl) {
		const hit = peekVersioned<CachedMediaProbe>(opts.cache, `artifact:probe:${opts.directImageUrl}`, tab);
		return hit === "not_found" ? fileNotFound(tab) : hit === "ok" ? { status: "resolved_url", url: opts.directImageUrl } : hit && hit.status === "ok" ? { status: "resolved_url", url: opts.directImageUrl, mimeType: hit.mimeType, sizeBytes: hit.sizeBytes, sidecars: hit.sidecars } : null;
	}
	if (tab.kind === "record") { const cached = peekCachedRecordArtifact(tab, opts.cache); return cached ? { status: "record", data: cached } : null; }
	const cached = peekCachedTextArtifact(tab, opts.cache);
	return cached ? textToResult(tab, cached) : null;
}

/** Loads any non-HTML-doc artifact (image HEAD probe, record, text, directory) into one typed ArtifactLoadResult. */
export async function loadArtifactResult(tab: WireArtifactTab, opts: ArtifactLoadOptions & { directImageUrl?: string | null; needsDirectImageProbe: boolean }): Promise<ArtifactLoadResult | null> {
	const cache = opts.cache ?? coldCache;
	try {
		if (opts.needsDirectImageProbe && opts.directImageUrl) {
			const probeKey = `artifact:probe:${opts.directImageUrl}`, version = artifactTabVersion(tab);
			try {
				const res = await (opts.fetchImpl ?? fetch)(opts.directImageUrl, { method: "HEAD", credentials: resolveApiFetchCredentials(opts.directImageUrl), signal: opts.signal });
				if (opts.signal?.aborted) return null;
				notifyAuthIf401(res.status, opts.directImageUrl);
				const missing = res.status === 404;
				if (!res.ok && !missing) return { status: "error", message: `无法读取文件信息（HTTP ${res.status}），请重试` };
				const mimeType = res.headers?.get?.("content-type")?.split(";")[0]?.trim() || undefined, rawLen = res.headers?.get?.("content-length");
				const sizeBytes = rawLen && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
				const sidecars = videoSidecars(res.headers);
				cache.set(probeKey, missing ? "not_found" : (mimeType || sidecars || sizeBytes !== undefined ? { status: "ok", mimeType, sizeBytes, sidecars } : "ok"), undefined, version);
				return missing ? fileNotFound(tab) : { status: "resolved_url", url: opts.directImageUrl, sidecars, ...(mimeType ? { mimeType } : {}), ...(sizeBytes !== undefined ? { sizeBytes } : {}) };
			} catch (probeErr) {
				if (opts.signal?.aborted) return null;
				if (probeErr instanceof ApiError && probeErr.status === 404) { cache.set(probeKey, "not_found", undefined, version); return fileNotFound(tab); }
				return { status: "error", message: "网络连接异常，无法读取文件信息，请重试" };
			}
		}
		return tab.kind === "record" ? { status: "record", data: await loadRecordArtifact(tab, opts) } : textToResult(tab, await loadTextArtifact(tab, opts));
	} catch (err) {
		if (opts.signal?.aborted || isAbortError(err)) return null;
		if (err instanceof ApiError && (err.code === "PREVIEW_TOO_LARGE" || err.code === "TEXT_DOWNLOAD_TOO_LARGE")) return { status: "too_large", downloadable: err.code === "PREVIEW_TOO_LARGE" };
		if (isDirectoryError(err)) return { status: "directory", target: tab.path ?? tab.url ?? tab.label, entries: [] };
		if (isBinaryFileError(err)) {
			const isPdf = tab.kind === "pdf" || /\.pdf(?:[?#]|$)/i.test(tab.path ?? tab.url ?? "");
			return { status: "binary", rawUrl: resolveArtifactRawUrl(tab) ?? undefined, mimeType: tab.mimeType, sizeBytes: tab.sizeBytes, ...(isPdf ? { isPdf: true } : {}) };
		}
		if (isNotFoundError(err)) {
			const resourceKind = tab.kind === "record" ? "record" : "file";
			const target = resourceKind === "record" ? (tab.recordId ?? tab.path ?? tab.label) : (tab.path ?? tab.url ?? tab.label);
			return { status: "not_found", resourceKind, target, isTempFile: resourceKind === "file" && isTempFilePath(target) };
		}
		return { status: "error", message: errorMessage(err, "加载交付物失败") };
	}
}

export type CsvDelimiter = "," | "\t" | ";";
export function csvDelimiter(tab: WireArtifactTab, contentType: string): CsvDelimiter | undefined {
	for (const name of [tab.path, tab.url?.split(/[?#]/, 1)[0], tab.label]) {
		if (name && /\.tsv$/i.test(name)) return "\t";
		if (name && /\.csv$/i.test(name)) return undefined;
	}
	for (const mime of [tab.mimeType, contentType]) {
		if (mime && /^text\/tab-separated-values(?:;|$)/i.test(mime)) return "\t";
		if (mime && /^text\/csv(?:;|$)/i.test(mime)) return undefined;
	}
	return undefined;
}

function detectCsvDelimiter(text: string): CsvDelimiter {
	let inQuotes = false, commas = 0, tabs = 0, semis = 0, fieldStart = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"' && text[i + 1] === '"') i++;
			else if (ch === '"') inQuotes = false;
			continue;
		}
		if (ch === '"') {
			let onlySpaces = true;
			for (let j = fieldStart; j < i; j++) {
				if (text[j] !== " " && text[j] !== "\t") { onlySpaces = false; break; }
			}
			if (onlySpaces) inQuotes = true;
		} else if (ch === "\r" || ch === "\n") {
			break;
		} else if (ch === ",") { commas++; fieldStart = i + 1; }
		else if (ch === "\t") { tabs++; fieldStart = i + 1; }
		else if (ch === ";") { semis++; fieldStart = i + 1; }
	}
	if (commas === 0 && tabs === 0 && semis === 0) return ",";
	if (tabs > commas && tabs >= semis) return "\t";
	if (semis > commas && semis > tabs) return ";";
	return commas >= tabs && commas >= semis ? "," : tabs >= semis ? "\t" : ";";
}

function isLeadingFieldSpace(text: string, start: number, end: number, sep: CsvDelimiter): boolean {
	for (let j = start; j < end; j++) {
		const c = text[j];
		if (c !== " " && (sep === "\t" || c !== "\t")) return false;
	}
	return true;
}

/** Without format metadata, detect `,` / `\t` / `;` from the first unquoted record. */
export function parseCsv(input: string, delimiter?: CsvDelimiter): string[][] {
	const text = input.replace(/^\uFEFF/, ""), rows: string[][] = [];
	const sep = delimiter ?? detectCsvDelimiter(text);
	let fieldStart = 0, row: string[] = [], cell = "", inQuotes = false, afterQuote = false;
	const pushRow = () => { row.push(cell); rows.push(row); row = []; cell = ""; afterQuote = false; };
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (inQuotes) {
			if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
			else if (ch === '"') { inQuotes = false; afterQuote = true; }
			else cell += ch;
		} else if (afterQuote && (ch === " " || (sep !== "\t" && ch === "\t"))) {
			continue;
		} else if (ch === '"' && isLeadingFieldSpace(text, fieldStart, i, sep)) {
			cell = "";
			inQuotes = true;
			afterQuote = false;
		} else if (ch === sep) {
			row.push(cell);
			cell = "";
			fieldStart = i + 1;
			afterQuote = false;
		} else if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && text[i + 1] === "\n") i++;
			pushRow();
			fieldStart = i + 1;
		} else {
			afterQuote = false;
			cell += ch;
		}
	}
	if (fieldStart < text.length || row.length > 0) pushRow();
	return rows;
}

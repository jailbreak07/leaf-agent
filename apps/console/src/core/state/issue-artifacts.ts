import { classifyRefKind, extractBareDeliverablePaths, extractRefs, formatRefLabel, stripMarkdown } from "../markdown/ref-core.ts";
import type { ArtifactTabKind, WireArtifactTab, WireIssueDetail, WireIssueSummary } from "../protocol/types.ts";
import { captureOpener, hasLayoutFocus } from "./opener-focus.ts";
import { asRecord, pickString, positiveInt } from "./utils.ts";

const MAX_ISSUE_TABS = 6, ISSUE_REF_RE = /^I\d+$/, DEFAULT_LOCAL_HOST = "local";
const NOTE_REF_RE = /^(?:note:([a-z0-9._-]+)|((?:note|mem)[-_][a-z0-9._-]+))$/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/, HOST_PREFIX_RE = /^([A-Za-z0-9._-]{2,}):(~[\\/]|\/)/;
const LEAF_HOME_PATH_RE = /(?:^|\/)LeafAgent\/([^/]+\/.+)$/;

/** Escape Markdown ref delimiters when passing a filesystem path through onRefClick. */
export const artifactPathToRef = (path: string): string => path.replace(/[%?#|]/g, encodeURIComponent);

export function canonicalizeArtifactPath(rawRef: string): string {
	const trimmed = rawRef.trim(), withoutSuffix = (trimmed.split(/[?#]/)[0] ?? trimmed).trim() || trimmed;
	let decoded = withoutSuffix;
	try { decoded = decodeURIComponent(withoutSuffix); } catch { /* preserve raw */ }
	return normalizeArtifactPath(decoded);
}

/** Tab paths are already decoded. Repeated normalization must preserve literal #, ? and %. */
export function normalizeArtifactPath(rawPath: string): string {
	const stripped = rawPath.trim().replace(/^(?:\.[\\/])+/, "");
	const hostMatch = !URL_SCHEME_RE.test(stripped) && !WINDOWS_DRIVE_PATH_RE.test(stripped) ? HOST_PREFIX_RE.exec(stripped) : null;
	const existingHost = hostMatch?.[1], prefixLen = hostMatch?.[2]?.length ?? 0;
	let inner = hostMatch ? stripped.slice(hostMatch[0].length - prefixLen) : stripped;
	if (!URL_SCHEME_RE.test(inner)) {
		inner = inner.replace(/\\/g, "/");
		if (WINDOWS_DRIVE_PATH_RE.test(inner)) inner = `${inner[0]!.toUpperCase()}${inner.slice(1)}`;
		const homeLeafMatch = LEAF_HOME_PATH_RE.exec(inner);
		if (homeLeafMatch) inner = `~/LeafAgent/${homeLeafMatch[1]}`;
	}
	if (inner.startsWith("~/")) return `${existingHost && existingHost !== "mac" ? existingHost : DEFAULT_LOCAL_HOST}:${inner}`;
	return existingHost ? `${existingHost}:${inner}` : inner;
}

const FILE_ARTIFACT_KINDS: ReadonlySet<ArtifactTabKind> = new Set([
	"html", "md", "txt", "csv", "pdf", "binary", "code", "diff", "img", "image", "video",
]);
const isFileArtifactKind = (kind: unknown): kind is ArtifactTabKind =>
	typeof kind === "string" && FILE_ARTIFACT_KINDS.has(kind as ArtifactTabKind);
export const inferFileArtifactKind = (filePath: string, format?: unknown): ArtifactTabKind => inferPathKind(filePath.split(/[?#]/)[0] ?? filePath, format);
export const resolveFileArtifactKind = (filePath: string, kind?: unknown): ArtifactTabKind =>
	isFileArtifactKind(kind) ? kind : inferFileArtifactKind(filePath);
export const BINARY_ARTIFACT_EXT_RE = /(?:\.tar\.(?:gz|xz|bz2|zst)|\.(?:xlsx?|xlsm|xlsb|ods|numbers|docx?|docm|odt|pages|rtf|pptx?|pptm|odp|key|epub|zip|tgz|7z|rar|tar|gz|bz2|xz|zst|dmg|exe|msi|deb|rpm|pkg|appimage|apk|ipa|iso|bin|wasm|sqlite|db|parquet|woff2?|ttf|otf|eot|mkv|avi|mp3|wav|ogg|m4a|flac))$/i;
const DELIVERABLE_ISSUE_PATH_RE = /(?:^|[\\/])deliverables[\\/](I\d+)(?:[\\/]|$)/i;
export const extractDeliverableIssueId = (path?: string | null): string | undefined => DELIVERABLE_ISSUE_PATH_RE.exec(path?.trim() ?? "")?.[1]?.toUpperCase();
const FORCED_ATTACHMENT_EXT_RE = /\.(?:html?|xhtml|svgz?|xml|[cm]?js)$/i;
const FORCED_ATTACHMENT_MIME_RE = /^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|(?:text|application)\/xml|(?:text|application)\/javascript|application\/octet-stream)$/i;
const DELIVERABLE_ENCODED_PATH_RE = /\/api\/deliverables\/([^/?#]+)\/\d+(?:\/(?:raw|page))?\/?(?:[?#]|$)/i;
export const videoSidecars = (headers?: Headers) => headers?.get?.("X-Leaf-Video-Sidecars")?.split(/,\s*/);
export function decodeDeliverableApiPath(url: string): string {
	const clean = url.split(/[?#]/, 1)[0] ?? "", raw = DELIVERABLE_ENCODED_PATH_RE.exec(clean)?.[1] ?? clean;
	try { return decodeURIComponent(raw); } catch { return raw; }
}
export const isForcedAttachmentPath = (filePath?: string | null): boolean => {
	const clean = filePath?.split(/[?#]/, 1)[0]?.trim() ?? "";
	return Boolean(clean && (FORCED_ATTACHMENT_EXT_RE.test(clean) || BINARY_ARTIFACT_EXT_RE.test(clean)));
};
export const isForcedAttachmentTarget = (url: string, path?: string | null, mimeType?: string | null): boolean => {
	const baseMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
	return Boolean((baseMime && FORCED_ATTACHMENT_MIME_RE.test(baseMime)) || isForcedAttachmentPath(path) || isForcedAttachmentPath(decodeDeliverableApiPath(url)));
};

function inferPathKind(filePath: string, format?: unknown): ArtifactTabKind {
	if (format === "html" || format === "md" || format === "image" || format === "video" || format === "csv" || format === "pdf" || format === "binary") return format;
	const l = filePath.toLowerCase();
	if (/\.html?$/.test(l)) return "html";
	if (/\.(?:md|markdown|mdx)$/.test(l)) return "md";
	if (/\.(?:csv|tsv)$/.test(l)) return "csv";
	if (l.endsWith(".pdf")) return "pdf";
	if (/\.(?:diff|patch)$/.test(l)) return "diff";
	if (/\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico)$/.test(l)) return "image";
	if (/\.(?:mp4|webm|mov)$/.test(l)) return "video";
	return /\.(?:txt|log)$/.test(l) ? "txt" : BINARY_ARTIFACT_EXT_RE.test(l) ? "binary" : "code";
}

export function dedupeArtifactTabs(sources: readonly (readonly WireArtifactTab[])[], max = Number.POSITIVE_INFINITY): WireArtifactTab[] {
	const tabs: WireArtifactTab[] = [], seenId = new Set<string>(), seenPath = new Map<string, number>();
	for (const list of sources) for (const tab of list) {
		const normPath = tab.path ? normalizeArtifactPath(tab.path) : undefined;
		if (normPath) {
			let existingIdx = seenPath.get(normPath);
			if (existingIdx === undefined) { const idx = tabs.findIndex((e) => isSameArtifactTarget(e.path, normPath)); if (idx >= 0) existingIdx = idx; }
			if (existingIdx !== undefined) {
				seenPath.set(normPath, existingIdx);
				const incomingTitle = tab.title?.trim();
				if (incomingTitle && !resolveArtifactTabTitle(tabs[existingIdx]!)) tabs[existingIdx] = { ...tabs[existingIdx]!, label: incomingTitle, title: incomingTitle };
				continue;
			}
			if (tabs.length >= max) return tabs;
			const effectiveId = seenId.has(tab.id) ? `path:${normPath}` : tab.id;
			if (seenId.has(effectiveId)) continue;
			seenPath.set(normPath, tabs.length); seenId.add(effectiveId);
			tabs.push(normPath !== tab.path || effectiveId !== tab.id ? { ...tab, id: effectiveId, path: normPath } : tab);
			continue;
		}
		if (tabs.length >= max) return tabs;
		if (!seenId.has(tab.id)) { seenId.add(tab.id); tabs.push(tab); }
	}
	return tabs;
}

const fileBasename = (p: string): string => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
export function formatArtifactShortPath(rawPath: string): string {
	const clean = rawPath.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^[A-Za-z0-9._-]{2,}:(?=~\/|\/)/, "");
	const delivIdx = clean.search(/(?:^|\/)(?:deliverables|deliver)\//i);
	if (delivIdx >= 0) return clean.slice(delivIdx).replace(/^\/+/, "");
	if (clean.startsWith("~/") || clean.startsWith("/") || WINDOWS_DRIVE_PATH_RE.test(clean)) return clean.split("/").filter(Boolean).slice(-2).join("/") || fileBasename(clean);
	return clean || rawPath.trim();
}
const artifactHost = (norm: string): string | undefined => !URL_SCHEME_RE.test(norm) && !WINDOWS_DRIVE_PATH_RE.test(norm) ? HOST_PREFIX_RE.exec(norm)?.[1] : undefined;

export function isSameArtifactTarget(a: string | null | undefined, b: string | null | undefined): boolean {
	if (!a || !b) return false;
	const ca = normalizeArtifactPath(a), cb = normalizeArtifactPath(b);
	if (ca === cb) return true;
	if (URL_SCHEME_RE.test(ca) || URL_SCHEME_RE.test(cb)) return false;
	const sa = formatArtifactShortPath(ca), sb = formatArtifactShortPath(cb);
	if (sa !== sb || !/^(?:deliverables|deliver)\//i.test(sa)) return false;
	return ca === sa || cb === sb || (artifactHost(ca) ?? DEFAULT_LOCAL_HOST) === (artifactHost(cb) ?? DEFAULT_LOCAL_HOST);
}

export function resolveArtifactTabTitle(tab: Pick<WireArtifactTab, "label" | "title" | "path">): string | undefined {
	const explicit = tab.title?.trim(), label = tab.label?.trim();
	const isPath = (s: string) => Boolean(tab.path && (s === fileBasename(tab.path) || isSameArtifactTarget(s, tab.path) || s === formatArtifactShortPath(tab.path)));
	return explicit && !isPath(explicit) ? explicit : label && !isPath(label) ? label : undefined;
}

interface EmbeddedFileRef { path: string; alias?: string }
export function collectEmbeddedFileRefs(texts: readonly string[]): EmbeddedFileRef[] {
	const out: EmbeddedFileRef[] = [];
	for (const text of texts) {
		if (!text || (!text.includes("![[") && !text.includes("deliverables/"))) continue;
		for (const ref of extractRefs(text)) {
			if (ref.embed && ref.kind === "file" && ref.target && !/[\r\n]/.test(ref.target)) {
				out.push({ path: canonicalizeArtifactPath(ref.target), ...(ref.alias ? { alias: ref.alias } : {}) });
			}
		}
		for (const barePath of extractBareDeliverablePaths(text)) out.push({ path: canonicalizeArtifactPath(barePath) });
	}
	return out;
}
function collectFileTargets(texts: readonly string[], embeddedOnly: boolean): string[] {
	if (embeddedOnly) return collectEmbeddedFileRefs(texts).map((ref) => ref.path);
	const out: string[] = [];
	for (const text of texts) {
		if (!text || (!text.includes("[[") && !text.includes("deliverables/"))) continue;
		for (const ref of extractRefs(text)) if (ref.kind === "file" && ref.target && !/[\r\n]/.test(ref.target)) out.push(canonicalizeArtifactPath(ref.target));
		out.push(...extractBareDeliverablePaths(text).map(canonicalizeArtifactPath));
	}
	return out;
}
export const collectFileRefTargets = (texts: readonly string[]): string[] => collectFileTargets(texts, false);
export const collectEmbeddedFileTargets = (texts: readonly string[]): string[] => collectFileTargets(texts, true);

export function extractArtifactDocTitle(raw: string, kind?: string): string | undefined {
	const text = raw.replace(/^\uFEFF/, "").trimStart();
	if (!text) return undefined;
	if (kind === "html" || /^<(?:!doctype|html)\b/i.test(text)) {
		const clean = (s?: string) => s?.replace(/<[^>]+>/g, " ").replace(/&(?:amp|lt|gt|quot|#39);/gi, (m) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" })[m.toLowerCase()] ?? m).replace(/\s+/g, " ").trim();
		const t = clean(/<title[^>]*>([\s\S]{1,200}?)<\/title>/i.exec(text)?.[1]);
		if (t && !/^(?:document|untitled)$/i.test(t)) return t.slice(0, 120);
		return clean(/<h1[^>]*>([\s\S]{1,240}?)<\/h1>/i.exec(text)?.[1])?.slice(0, 120) || undefined;
	}
	let body = text, fmTitle: string | undefined, inFence = false;
	if (/^---\r?\n/.test(body)) {
		const end = body.indexOf("\n---", 3);
		if (end > 0 && end < 2048) { fmTitle = /^title:[ \t]*(.+)$/im.exec(body.slice(4, end))?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2").trim(); body = body.slice(end + 4); }
	}
	for (const line of body.split(/\r?\n/, 80)) {
		const t = line.trim();
		if (/^(?:`{3,}|~{3,})/.test(t)) { inFence = !inFence; continue; }
		const h1 = !inFence ? /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(t) : null;
		if (h1?.[1]) { const title = stripMarkdown(h1[1]).slice(0, 120); if (title) return title; }
	}
	return fmTitle ? stripMarkdown(fmTitle).slice(0, 120) || undefined : undefined;
}

function buildPathTab(rawPath: string, opts?: { label?: string; title?: string; format?: unknown; mimeType?: string; sizeBytes?: number }): WireArtifactTab {
	const path = normalizeArtifactPath(rawPath), title = opts?.title?.trim() || undefined;
	return { id: `path:${path}`, kind: inferPathKind(path, opts?.format), label: title || opts?.label?.trim() || fileBasename(path), path, ...(title ? { title } : {}), ...(opts?.mimeType ? { mimeType: opts.mimeType } : {}), ...(opts?.sizeBytes !== undefined ? { sizeBytes: opts.sizeBytes } : {}) };
}

/** Extracts deduplicated artifact tabs from a raw GET /api/issues/:id payload (explicit tabs or files/bodies). */
export function extractRawArtifactTabs(raw: unknown, fallback?: WireIssueSummary): WireArtifactTab[] {
	const base = asRecord(raw), nested = asRecord(base?.issue), rawTabs: WireArtifactTab[] = [];
	const explicit = Array.isArray(base?.artifactTabs) ? base.artifactTabs : Array.isArray(nested?.artifactTabs) ? nested.artifactTabs : fallback?.artifactTabs;
	if (Array.isArray(explicit)) {
		for (const rawTab of explicit) {
			const r = asRecord(rawTab);
			if (!r || typeof r.id !== "string" || typeof r.kind !== "string") continue;
			const tab: WireArtifactTab = { id: r.id, kind: r.kind as ArtifactTabKind, label: typeof r.label === "string" && r.label.trim() ? r.label : typeof r.title === "string" && r.title.trim() ? r.title : r.id };
			for (const k of ["title", "path", "url", "recordId", "actorId", "mimeType"] as const) if (typeof r[k] === "string" && r[k].trim()) tab[k] = r[k];
			if (typeof r.sizeBytes === "number") tab.sizeBytes = r.sizeBytes;
			for (const k of ["updatedAt", "fileMtime", "refreshNonce"] as const) { const n = positiveInt(r[k]); if (n !== undefined) tab[k] = n; }
			rawTabs.push(tab);
		}
	}
	if (!Array.isArray(base?.artifactTabs) && !Array.isArray(nested?.artifactTabs)) {
		const lists: unknown[] = [base?.files, nested?.files, ...(Array.isArray(base?.bodies) ? base.bodies.map((b) => asRecord(b)?.files) : [])];
		for (const list of lists) if (Array.isArray(list)) for (const item of list) {
			const r = asRecord(item), deliv = asRecord(r?.deliverable), rawPath = pickString(deliv?.path, r?.target, r?.path);
			if (!r || !rawPath) continue;
			rawTabs.push(buildPathTab(rawPath, { label: typeof r.label === "string" ? r.label : typeof r.name === "string" ? r.name : undefined, title: typeof r.title === "string" ? r.title : undefined, format: r.format, mimeType: typeof r.mime === "string" ? r.mime : undefined, sizeBytes: typeof r.size === "number" ? r.size : undefined }));
		}
	}
	return dedupeArtifactTabs([rawTabs]);
}

type RefOpenAction = { kind: "issue"; issueId: string } | { kind: "artifact"; tab: WireArtifactTab };
export function resolveRefAction(refTarget: string, source: "markdown" | "route" = "markdown"): RefOpenAction | null {
	const trimmed = refTarget.trim();
	if (!trimmed) return null;
	if (ISSUE_REF_RE.test(trimmed)) return { kind: "issue", issueId: trimmed };
	if (source === "route" && /\/api\/deliverables\/[^/?#]+\/\d+\/page(?:\/[^/?#]+)?(?:[?#]|$)/i.test(trimmed)) {
		const path = decodeDeliverableApiPath(trimmed);
		return { kind: "artifact", tab: buildPathTab(path, { format: inferFileArtifactKind(path) }) };
	}
	const noteMatch = NOTE_REF_RE.exec(trimmed), noteId = noteMatch?.[1] ?? noteMatch?.[2];
	if (noteId) return { kind: "artifact", tab: { id: `record:${noteId}`, kind: "record", label: `笔记 ${noteId}`, recordId: noteId } };
	const kind = classifyRefKind(trimmed);
	if (kind === "file") return { kind: "artifact", tab: buildPathTab(source === "route" ? trimmed : canonicalizeArtifactPath(trimmed)) };
	return kind === "record" || kind === "input" ? { kind: "artifact", tab: { id: `record:${trimmed}`, kind: "record", label: formatRefLabel(trimmed), recordId: trimmed } } : null;
}

/** Server tabs precede embedded body/result files. Ignore fenced code and deduplicate in reading order. */
export function collectIssueArtifactTabs(issue: WireIssueSummary | WireIssueDetail | undefined, max = MAX_ISSUE_TABS): WireArtifactTab[] {
	if (!issue) return [];
	const embedded: WireArtifactTab[] = [];
	if ("body" in issue) {
		for (const ref of collectEmbeddedFileRefs([issue.body, issue.result ?? ""])) {
			embedded.push(buildPathTab(ref.path, ref.alias ? { label: ref.alias, title: ref.alias } : undefined));
		}
	}
	return dedupeArtifactTabs([issue.artifactTabs ?? [], embedded], max);
}

export const artifactTabVersion = (tab: Pick<WireArtifactTab, "updatedAt" | "fileMtime" | "refreshNonce"> | null | undefined): string | number | undefined =>
	!tab ? undefined : tab.fileMtime || tab.refreshNonce ? `${tab.updatedAt ?? ""}:${tab.fileMtime ?? ""}${tab.refreshNonce ? `:${tab.refreshNonce}` : ""}` : tab.updatedAt;
// A file timestamp wins. Without one, scope reuse to the issue revision.
export const htmlRequestVersion = (tab: WireArtifactTab, issueUpdatedAt?: number) =>
	tab.updatedAt ? artifactTabVersion(tab) : issueUpdatedAt || tab.fileMtime || tab.refreshNonce
		? `issue:${issueUpdatedAt ?? ""}:${tab.fileMtime ?? ""}:${tab.refreshNonce ?? ""}` : undefined;

export function mergeSyncedArtifactTab(cur: WireArtifactTab | undefined, src: WireArtifactTab, id = cur?.id ?? src.id): WireArtifactTab | null {
	const updatedAt = Math.max(cur?.updatedAt ?? 0, src.updatedAt ?? 0) || undefined;
	const next: WireArtifactTab = { ...cur, ...src, id, ...(cur?.refreshNonce ? { refreshNonce: cur.refreshNonce } : {}), ...(updatedAt ? { updatedAt } : {}) };
	return !cur || cur.path !== next.path || cur.label !== next.label || cur.title !== next.title || cur.kind !== next.kind || cur.url !== next.url || cur.updatedAt !== next.updatedAt || cur.fileMtime !== next.fileMtime ? next : null;
}

export function nextArtifactRefreshNonce(opened: Map<string, number>, trackKey: string, resolvedPath: string | undefined, alreadyOpen: boolean, prevNonce?: number): number | undefined {
	const priorKey = [...opened.keys()].find((k) => k === trackKey || (resolvedPath ? isSameArtifactTarget(k, resolvedPath) : false));
	if (!alreadyOpen && !priorKey) { opened.set(trackKey, 0); return prevNonce; }
	const next = Math.max(prevNonce ?? 0, priorKey ? (opened.get(priorKey) ?? 0) : 0) + 1;
	opened.set(priorKey ?? trackKey, next);
	return next;
}

export function isDeliverableTabNew(tab: Pick<WireArtifactTab, "path" | "updatedAt"> | null | undefined, tabSeenAt: Readonly<Record<string, number>> | null | undefined, unreadCutoverAt = 0): boolean {
	const updatedAt = tab?.path ? positiveInt(tab.updatedAt) : undefined;
	return Boolean(updatedAt && !(unreadCutoverAt > 0 && updatedAt < unreadCutoverAt) && updatedAt > Math.max(tabSeenAt?.[normalizeArtifactPath(tab!.path!)] ?? 0, tabSeenAt?.[tab!.path!] ?? 0));
}

export interface ArtifactOpenerSnapshot { el: HTMLElement | null; target: string | null }
function isVisibleElement(el: HTMLElement | null | undefined): el is HTMLElement {
	if (!el?.isConnected || el.matches(":disabled")) return false;
	for (let cur: HTMLElement | null = el; cur && cur !== document.body; cur = cur.parentElement) {
		if (cur.hidden || cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("inert") || cur.classList.contains("hidden") || cur.classList.contains("invisible")) return false;
		if (typeof getComputedStyle === "function") { const cs = getComputedStyle(cur); if (cs.display === "none" || cs.visibility === "hidden") return false; }
	}
	return true;
}
export function captureArtifactOpener(prev: ArtifactOpenerSnapshot, tab?: WireArtifactTab | null, paneEl?: HTMLElement | null): ArtifactOpenerSnapshot {
	const active = captureOpener();
	const external = active && active.getAttribute("role") !== "dialog" && !paneEl?.contains(active) ? active : null;
	const target = tab?.path ?? tab?.recordId ?? tab?.url ?? null;
	return { el: external ?? prev.el, target: (external || !prev.target ? target : prev.target) ?? prev.target };
}
export function restoreArtifactOpenerFocus(opener: ArtifactOpenerSnapshot, scopes: readonly (HTMLElement | null | undefined)[], paneEl?: HTMLElement | null): void {
	if (typeof document === "undefined") return;
	const active = document.activeElement;
	const outside = active && active !== document.body && active !== document.documentElement && !paneEl?.contains(active);
	if (outside && !hasLayoutFocus(active)) return;
	if (isVisibleElement(opener.el)) { opener.el.focus({ preventScroll: true }); return; }
	if (opener.target) for (const scope of scopes) if (scope) for (const el of scope.querySelectorAll<HTMLElement>('[data-ref-action="open-pane"][data-ref-target], [data-ref], [data-unsynced-artifact]')) {
		const ref = el.dataset.refTarget ?? el.dataset.ref ?? el.dataset.unsyncedArtifact;
		if (ref && isSameArtifactTarget(ref, opener.target) && isVisibleElement(el)) { el.focus({ preventScroll: true }); return; }
	}
	// Preserve an explicit shell fallback when the original trigger is gone.
	if (outside) return;
	for (const scope of scopes) if (isVisibleElement(scope)) {
		([...scope.querySelectorAll<HTMLElement>("textarea:not([disabled]), [data-issue-detail-pane] button:not([disabled]), [data-branch-conversation] button:not([disabled]), button:not([disabled])")].find(isVisibleElement) ?? scope).focus({ preventScroll: true });
		return;
	}
}

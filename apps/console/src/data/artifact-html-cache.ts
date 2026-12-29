import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { normalizeArtifactPath, extractArtifactDocTitle, formatArtifactShortPath, inferFileArtifactKind, resolveArtifactTabTitle } from "@/core/state/issue-artifacts.ts";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { resolveApiUrl } from "./api.ts";
import { getTitleStore, htmlDocCacheKey } from "./artifact-titles.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";
import { shallowEqual, type SyncStore } from "./sync-store.ts";

export { clearCachedArtifactTitles, htmlDocCacheKey, recordCachedArtifactTitle } from "./artifact-titles.ts";
export {
	fetchArtifactHtmlDoc,
	getPendingHtmlDocPromise,
	htmlProbeCacheKey,
	isNotFoundError,
	prefetchArtifactHtmlDoc,
	resolveHtmlArtifactUrl,
	resolveTabUrl,
} from "./artifact-html-fetch.ts";

interface ArtifactMetaEntry { kind: string; updatedAt?: number; fileMtime?: number; title?: string; }
type EmbeddedCatalogItem = { path?: string; rawPath?: string; label?: string; title?: string; kind?: string; updatedAt?: number };
const EMPTY_TABS: readonly WireArtifactTab[] = [], EMPTY_ARTIFACT_META = new Map<string, ArtifactMetaEntry>();
const embeddedIndexByItems = new WeakMap<readonly EmbeddedCatalogItem[], Map<string, ArtifactMetaEntry>>();
const storeTabsIndexCache = new WeakMap<SyncStore, { rev: number; size: number; byTarget: Map<string, WireArtifactTab[]> }>();
const artifactTextKey = (p: string) => `artifact:text:${resolveApiUrl(`/api/work-file?path=${encodeURIComponent(p)}`)}`;
const artifactHtmlUrlForPath = (p: string) => resolveApiUrl(`/api/deliverables/${encodeURIComponent(p)}/1/page`);

function peekCachedTitleForPath(rawPath: string, cache: ColdCache): string | undefined {
	const st = getTitleStore(cache), canon = normalizeArtifactPath(rawPath), short = formatArtifactShortPath(rawPath);
	const hit = st.titles.get(canon) ?? st.titles.get(short);
	if (hit) return hit;
	for (const cand of new Set([rawPath, canon, short])) {
		if (!cand) continue;
		const txt = cache.peek<{ text?: string; title?: string }>(artifactTextKey(cand));
		const t = txt?.title?.trim() || (txt?.text ? extractArtifactDocTitle(txt.text, inferFileArtifactKind(cand)) : undefined);
		if (t) return t;
		const html = cache.peek<string>(htmlDocCacheKey(artifactHtmlUrlForPath(cand)));
		const ht = typeof html === "string" ? extractArtifactDocTitle(html, "html") : undefined;
		if (ht) return ht;
	}
	return undefined;
}

function putArtifactMeta(out: Map<string, ArtifactMetaEntry>, rawPath: string, entry: ArtifactMetaEntry): void {
	const canon = normalizeArtifactPath(rawPath), short = formatArtifactShortPath(rawPath);
	for (const k of short && short !== canon ? [canon, short] : [canon]) {
		const prev = out.get(k);
		out.set(k, { kind: entry.kind || prev?.kind || inferFileArtifactKind(rawPath), updatedAt: entry.updatedAt ?? prev?.updatedAt, fileMtime: entry.fileMtime ?? prev?.fileMtime, title: entry.title ?? prev?.title });
	}
}

function getEmbeddedCatalogIndex(cache: ColdCache): Map<string, ArtifactMetaEntry> | null {
	const items = cache.peek<{ items?: readonly EmbeddedCatalogItem[] }>("artifacts:human-embedded")?.items;
	if (!items || items.length === 0) return null;
	let index = embeddedIndexByItems.get(items);
	if (!index) {
		index = new Map();
		for (const it of items) {
			const p = it.path || it.rawPath;
			if (p) putArtifactMeta(index, p, { kind: it.kind ?? inferFileArtifactKind(p), updatedAt: it.updatedAt, title: resolveArtifactTabTitle({ label: it.label ?? "", title: it.title, path: p }) });
		}
		embeddedIndexByItems.set(items, index);
	}
	return index;
}

function getStoreArtifactTabsIndex(store: SyncStore): Map<string, WireArtifactTab[]> {
	const rev = store.getIssuesRev(), size = store.issues.size, cached = storeTabsIndexCache.get(store);
	if (cached && cached.rev === rev && cached.size === size) return cached.byTarget;
	const byTarget = new Map<string, WireArtifactTab[]>();
	const add = (key: string, tab: WireArtifactTab) => { const list = byTarget.get(key); if (list) list.push(tab); else byTarget.set(key, [tab]); };
	for (const issue of store.issues.values()) for (const tab of issue.artifactTabs ?? []) if (tab.path) {
		const canon = normalizeArtifactPath(tab.path), short = formatArtifactShortPath(tab.path);
		add(canon, tab);
		if (short && short !== canon) add(short, tab);
	}
	storeTabsIndexCache.set(store, { rev, size, byTarget });
	return byTarget;
}

function matchStoreArtifactTabs(store: SyncStore, targets: readonly string[]): WireArtifactTab[] {
	if (targets.length === 0 || store.issues.size === 0) return [];
	const byTarget = getStoreArtifactTabsIndex(store), out: WireArtifactTab[] = [];
	let seen: Set<WireArtifactTab> | undefined;
	const pushAll = (list: readonly WireArtifactTab[] | undefined) => {
		for (const tab of list ?? []) {
			if (out.length === 0) { out.push(tab); continue; }
			seen ??= new Set(out);
			if (!seen.has(tab)) { seen.add(tab); out.push(tab); }
		}
	};
	for (const target of targets) if (target) {
		const canon = normalizeArtifactPath(target), short = formatArtifactShortPath(target), canonHits = byTarget.get(canon);
		if (short && short !== canon && (!canonHits || /^(?:deliverables|deliver)\//i.test(short))) pushAll(byTarget.get(short));
		pushAll(canonHits);
	}
	return out;
}

export function useStoreArtifactTabsForTargets(store: SyncStore, targets: readonly string[]): readonly WireArtifactTab[] {
	const cacheRef = useRef<readonly WireArtifactTab[]>(EMPTY_TABS);
	const getSnapshot = (): readonly WireArtifactTab[] => {
		const next = matchStoreArtifactTabs(store, targets);
		if (next.length === 0) return (cacheRef.current = EMPTY_TABS);
		return shallowEqual(cacheRef.current, next) ? cacheRef.current : (cacheRef.current = next);
	};
	return useSyncExternalStore(store.subscribeIssues, getSnapshot, getSnapshot);
}

function resolveArtifactMetaByTarget(tabs: readonly WireArtifactTab[], extraTargets: readonly string[] = [], cache: ColdCache = coldCache): Map<string, ArtifactMetaEntry> {
	const paths: string[] = [];
	for (const t of tabs) if (t.path) paths.push(t.path);
	for (const p of extraTargets) if (p) paths.push(p);
	if (paths.length === 0) return EMPTY_ARTIFACT_META;
	const out = new Map<string, ArtifactMetaEntry>(), embeddedIndex = getEmbeddedCatalogIndex(cache);
	if (embeddedIndex) for (const p of paths) {
		const canon = normalizeArtifactPath(p), short = formatArtifactShortPath(p), canonHit = embeddedIndex.get(canon);
		if (canonHit) out.set(canon, canonHit);
		if (short && short !== canon) { const shortHit = embeddedIndex.get(short); if (shortHit) out.set(short, shortHit); }
	}
	for (const t of tabs) if (t.path) putArtifactMeta(out, t.path, { kind: t.kind, updatedAt: t.updatedAt, fileMtime: t.fileMtime, title: resolveArtifactTabTitle(t) });
	for (const p of paths) {
		const canon = normalizeArtifactPath(p);
		if (out.get(canon)?.title) continue;
		const cachedTitle = peekCachedTitleForPath(p, cache);
		if (cachedTitle) putArtifactMeta(out, p, { kind: out.get(canon)?.kind ?? inferFileArtifactKind(p), title: cachedTitle });
	}
	return out;
}

export function useArtifactMetaByTarget(tabs: readonly WireArtifactTab[], extraTargets: readonly string[] = [], cache: ColdCache = coldCache): Map<string, ArtifactMetaEntry> {
	const [rev, setRev] = useState(0);
	const hasPaths = tabs.some((t) => Boolean(t.path)) || extraTargets.some(Boolean);
	const keySig = hasPaths ? `${tabs.map((t) => t.path ?? "").join("|")}\0${extraTargets.join("|")}` : "";
	useEffect(() => {
		if (!keySig) return;
		const bump = () => setRev((n) => n + 1), st = getTitleStore(cache), seen = new Set<string>(), unsubs = [cache.subscribe("artifacts:human-embedded", bump)];
		st.listeners.add(bump);
		for (const p of [...tabs.map((t) => t.path ?? ""), ...extraTargets]) {
			for (const cand of p ? [p, normalizeArtifactPath(p), formatArtifactShortPath(p)] : []) {
				if (!cand || seen.has(cand)) continue;
				seen.add(cand);
				unsubs.push(cache.subscribe(artifactTextKey(cand), bump), cache.subscribe(htmlDocCacheKey(artifactHtmlUrlForPath(cand)), bump));
			}
		}
		return () => { st.listeners.delete(bump); for (const u of unsubs) u(); };
	}, [cache, keySig]);
	return useMemo(() => { void rev; return keySig ? resolveArtifactMetaByTarget(tabs, extraTargets, cache) : EMPTY_ARTIFACT_META; }, [tabs, extraTargets, cache, rev, keySig]);
}

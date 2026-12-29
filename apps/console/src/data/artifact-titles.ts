import { BoundedMap } from "../core/state/bounded-map.ts";
import { extractArtifactDocTitle, formatArtifactShortPath, normalizeArtifactPath } from "../core/state/issue-artifacts.ts";
import { coldCache, type ColdCache } from "./cold-cache.ts";

// Workspace changes clear titles synchronously without loading the HTML viewer and its fetch logic.
const stores = new WeakMap<ColdCache, { titles: Map<string, string>; listeners: Set<() => void>; requests: Set<AbortController> }>();

export const htmlDocCacheKey = (url: string) => `artifact:htmldoc:${url}`;

export function getTitleStore(cache: ColdCache) {
	let store = stores.get(cache);
	if (!store) {
		store = { titles: new BoundedMap(512), listeners: new Set(), requests: new Set() };
		stores.set(cache, store);
	}
	return store;
}

export function recordCachedArtifactTitle(rawPath: string | undefined, rawText: string, kind?: string, cache: ColdCache = coldCache): void {
	const title = rawPath && rawText ? extractArtifactDocTitle(rawText, kind) : undefined;
	if (!title || !rawPath) return;
	const st = getTitleStore(cache), canon = normalizeArtifactPath(rawPath), short = formatArtifactShortPath(rawPath);
	if (st.titles.get(canon) === title && st.titles.get(short) === title) return;
	st.titles.set(canon, title);
	if (short) st.titles.set(short, title);
	for (const fn of [...st.listeners]) fn();
}

export function clearCachedArtifactTitles(cache: ColdCache = coldCache): void {
	const store = stores.get(cache);
	if (!store) return;
	for (const ctrl of store.requests) ctrl.abort();
	store.requests.clear(); store.titles.clear();
	for (const fn of [...store.listeners]) fn();
}

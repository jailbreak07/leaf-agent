import type { WireArtifactTab, WireOwnerRailItem } from "../protocol/types.ts";
import { readStorage, writeStorage } from "./drafts.ts";
import { BoundedMap } from "./bounded-map.ts";
import { extractRawArtifactTabs } from "./issue-artifacts.ts";
import { leaves, reconcileWorkspace } from "./workspace-layout.ts";
import { isArtifactPaneMode, type PaneState } from "./multipane-state.ts";

export type PendingVisit = { item: WireOwnerRailItem; seq: number; resume: boolean };
type Reading = {
	pane?: Pick<PaneState, "mode" | "active" | "workspace"> & { tabs: WireArtifactTab[]; explicitFullscreen?: boolean };
	chat?: "bottom" | { id: string; offset: number; top: number };
	body?: number; previews?: [id: string, top: number, left?: number][];
};
const STORAGE = "leaf.reading.v1", LIMIT = 50, MAX_TABS = 32, PERSIST_DEBOUNCE_MS = 350;
const VERSIONED_PREVIEW_ID_RE = /^(.+)\|[^|]*\|\d+:-?[0-9a-z]+$/i;
function normalizePreviewId(id: string): string {
	const m = VERSIONED_PREVIEW_ID_RE.exec(id);
	return m ? m[1]! : id;
}
export const readingSessions = new BoundedMap<string, Reading>(LIMIT);
export const readingKey = (issueId?: string | null) => issueId ? `issue:${issueId}` : "main";

// Only persist view metadata. Reconstruct typed tab descriptors even for stale or malformed storage.
function load(raw: string | null, into = new BoundedMap<string, Reading>(LIMIT)) {
	let rows;
	try { rows = JSON.parse(raw ?? "[]"); } catch { return into; }
	if (!Array.isArray(rows)) return into;
	for (const row of rows.slice(-LIMIT)) {
		if (!Array.isArray(row)) continue;
		const [key, data] = row;
		if (typeof key !== "string" || !data) continue;
		const { pane, chat, body, previews } = data, entry: Reading = {};
		if (pane && Array.isArray(pane.tabs)) {
			const tabs = extractRawArtifactTabs({ artifactTabs: pane.tabs.slice(0, MAX_TABS) });
			if (pane.mode === "workspace" && pane.workspace) {
				const workspace = reconcileWorkspace(pane.workspace, tabs.map(t => t.id));
				entry.pane = { mode: "workspace", active: tabs.some(t => t.id === pane.active) ? pane.active : null, tabs, workspace };
			} else if (isArtifactPaneMode(pane.mode) && tabs.some(t => t.id === pane.active)) {
				// Legacy dominant entries also included automatic narrow-screen fallback.
				const fullscreen = pane.mode === "dominant" && pane.explicitFullscreen === true;
				entry.pane = { mode: fullscreen ? "dominant" : "four_pane", active: pane.active, tabs, explicitFullscreen: fullscreen };
			}
		}
		if (chat === "bottom" || (typeof chat?.id === "string" && Number.isFinite(chat.offset) && Number.isFinite(chat.top))) entry.chat = chat;
		if (Number.isFinite(body)) entry.body = body;
		if (Array.isArray(previews)) {
			const deduped = new Map<string, [id: string, top: number, left?: number]>();
			for (const p of previews) {
				if (!Array.isArray(p) || typeof p[0] !== "string" || !Number.isFinite(p[1])) continue;
				const id = normalizePreviewId(p[0]);
				deduped.delete(id);
				deduped.set(id, Number.isFinite(p[2]) ? [id, p[1], p[2]] : [id, p[1]]);
			}
			entry.previews = [...deduped.values()].slice(-MAX_TABS);
		}
		into.set(key, entry);
	}
	return into;
}
let legacy: string | null = null, persisted = readStorage(STORAGE);
try { legacy = sessionStorage.getItem(STORAGE); } catch { /* Storage may be disabled. */ }
let stored = load(persisted, load(legacy));
for (const [key, view] of stored) readingSessions.set(key, view);
if (legacy) {
	const merged = JSON.stringify([...stored]);
	if (writeStorage(STORAGE, merged)) {
		persisted = merged;
		try { sessionStorage.removeItem(STORAGE); } catch { /* Already migrated. */ }
	}
}

// Merge only local changes. An idle tab closing must not replace newer readings from another tab.
const dirty = new BoundedMap<string, Reading>(LIMIT);
const resetSubs = new Set<(clearStorage: boolean) => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
export const onReadingMemoryReset = (fn: (clearStorage: boolean) => void) => { resetSubs.add(fn); return () => { resetSubs.delete(fn); }; };
export const hasPersistedReadingMemory = (): boolean => {
	if (readingSessions.size) return true;
	const raw = readStorage(STORAGE);
	if (raw && raw !== persisted) syncPersistedIfChanged();
	return Boolean(raw);
};
export function resetReadingMemory(clearStorage: boolean) {
	clearTimeout(timer); timer = undefined; dirty.clear(); stored.clear(); readingSessions.clear(); persisted = null;
	if (clearStorage) writeStorage(STORAGE, "");
	try { sessionStorage.removeItem(STORAGE); } catch { /* Storage may be disabled. */ }
	for (const fn of resetSubs) fn(clearStorage);
}
function syncPersistedIfChanged() {
	const raw = readStorage(STORAGE);
	if (raw === persisted) return;
	persisted = raw; stored = load(raw);
	for (const [k, v] of stored) if (!dirty.has(k)) readingSessions.set(k, v);
	for (const k of [...readingSessions.keys()]) if (!stored.has(k) && !dirty.has(k)) readingSessions.delete(k);
}
function flush() {
	clearTimeout(timer); timer = undefined;
	if (!dirty.size) return;
	const raw = readStorage(STORAGE);
	if (raw !== persisted) stored = load(raw);
	for (const [key, patch] of dirty) {
		if (stored.has(key) || Object.keys(patch).length) stored.set(key, { ...stored.get(key), ...patch });
	}
	const next = JSON.stringify([...stored]);
	if (writeStorage(STORAGE, next)) { persisted = next; dirty.clear(); }
}
export function flushReadingMemory() { flush(); syncPersistedIfChanged(); }
if (typeof window !== "undefined") {
	window.addEventListener("pagehide", flush);
	window.addEventListener("storage", (ev) => { if (ev.key === null || ev.key === STORAGE) syncPersistedIfChanged(); });
}
if (typeof document !== "undefined") {
	document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
}
export function readView(key: string) {
	if (readingSessions.size === 0 && dirty.size === 0) syncPersistedIfChanged();
	const view = readingSessions.get(key);
	if (view) { readingSessions.set(key, view); dirty.set(key, dirty.get(key) ?? {}); }
	return view;
}
export function saveView(key: string, patch: Reading) {
	readingSessions.set(key, { ...readingSessions.get(key), ...patch });
	dirty.set(key, { ...dirty.get(key), ...patch });
	clearTimeout(timer);
	timer = setTimeout(flush, PERSIST_DEBOUNCE_MS);
}
export function savePane<T extends Pick<PaneState, "mode" | "active" | "workspace">>(key: string, { mode, active, workspace }: T, tabs: readonly WireArtifactTab[]) {
	if (workspace) {
		const visible = new Set(leaves(workspace.root).map(p => p.activeTab));
		const recent = tabs.length <= MAX_TABS ? [...tabs] : [
			...tabs.filter(t => !visible.has(t.id)), ...tabs.filter(t => visible.has(t.id)),
		].slice(-MAX_TABS);
		const bounded = tabs.length === recent.length ? workspace : reconcileWorkspace(workspace, recent.map(t => t.id));
		saveView(key, { pane: { mode: "workspace", active, tabs: recent, workspace: bounded } });
		return;
	}
	const recent = tabs.slice(-MAX_TABS);
	if (tabs.length > MAX_TABS && !recent.some(t => t.id === active)) recent[0] = tabs.find(t => t.id === active) ?? recent[0]!;
	saveView(key, { pane: !isArtifactPaneMode(mode) ? undefined : { mode, active, tabs: recent, explicitFullscreen: mode === "dominant" } });
}
export const previewPosition = (key: string, id: string) => {
	const stableId = normalizePreviewId(id);
	return readView(key)?.previews?.find(p => p[0] === stableId);
};
export const previewTop = (key: string, id: string) => previewPosition(key, id)?.[1] ?? 0;
export function savePreview(key: string, id: string, top: number, left = 0) {
	const stableId = normalizePreviewId(id);
	const current = readingSessions.get(key);
	const previews = (current?.previews ?? []).filter(p => p[0] !== stableId).slice(1 - MAX_TABS);
	if (top > 0 || left > 0) previews.push(left ? [stableId, top, left] : [stableId, top]);
	saveView(key, { previews });
}
export function bumpReadingTabs(key: string | null, paths?: readonly string[], match?: (a?: string, b?: string) => boolean) {
	for (const [k, view] of key === null ? [...readingSessions] : [[key, readingSessions.get(key)] as const]) {
		const pane = view?.pane; if (!pane?.tabs.length) continue;
		let changed = false;
		const tabs = pane.tabs.map((t) => (!paths || (t.path && paths.some((p) => match!(t.path, p))) ? (changed = true, { ...t, refreshNonce: (t.refreshNonce ?? 0) + 1 }) : t));
		if (changed) saveView(k, { pane: { ...pane, tabs } });
	}
}

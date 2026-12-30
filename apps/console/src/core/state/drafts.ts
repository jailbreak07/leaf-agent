import { BoundedMap } from "./bounded-map.ts";
import type { DraftQuote } from "./draft-quote.ts";
import { subscribeByKey } from "./utils.ts";
/** Privacy-safe localStorage draft & preference persistence (Layer 0). */
import { artifactDraftTools, type DraftChoice, type DraftState } from "@leaf/platform/artifact-bridge";

export type { DraftAnnotation, DraftChoice, DraftState } from "@leaf/platform/artifact-bridge";
export const { locateUntouchedBlock, shiftChoices, sanitizeQuote } = artifactDraftTools;
const { decodeDraft, encodeDraft, containsSecret } = artifactDraftTools;

export const DRAFT_PREFIX = "leaf:draft:";
export const getStorage = (): Storage | null => { try { return typeof globalThis !== "undefined" && "localStorage" in globalThis ? (globalThis.localStorage ?? null) : null; } catch { return null; } };
export function readStorage(key: string): string | null { try { return getStorage()?.getItem(key) ?? null; } catch { return null; } }
export function writeStorage(key: string, value: string): boolean { const s = getStorage(); if (!s) return false; try { if (value === "") s.removeItem(key); else s.setItem(key, value); return true; } catch { return false; } }
export const draftKeyForThread = (threadId = "main"): string => `${DRAFT_PREFIX}thread:${threadId}`;
export const draftKeyForIssue = (issueId: string): string => `${DRAFT_PREFIX}issue:${issueId}`;

type DraftListener = (value: DraftState) => void;
const draftListeners = new Map<string, Set<DraftListener>>(), memoryScrubbedDrafts = new Map<string, string>(), memoryFallbackDrafts = new Map<string, string>(), draftVersions = new BoundedMap<string, number>(512);
const draftStateCache = new Map<string, { state: DraftState; raw: string; base: string | null; timer: ReturnType<typeof setTimeout> }>();
const DRAFT_PERSIST_DEBOUNCE_MS = 120;
let storageBound = false;

function cancelDraftPersistence(key: string) {
	const pending = draftStateCache.get(key);
	if (pending) { clearTimeout(pending.timer); draftStateCache.delete(key); }
	return pending;
}

export function resetDraftMemory(opts?: { preserveMemoryDrafts?: boolean }) {
	if (!opts?.preserveMemoryDrafts) { memoryScrubbedDrafts.clear(); memoryFallbackDrafts.clear(); }
	for (const key of draftStateCache.keys()) cancelDraftPersistence(key);
	for (const key of new Set([...draftVersions.keys(), ...draftListeners.keys()])) bumpDraftVersion(key);
	for (const key of draftListeners.keys()) notifyDraftListeners(key, readDraftState(key));
}
export const getDraftVersion = (key: string): number => draftVersions.get(key) ?? 0;
export const isDraftMemoryOnly = (key: string): boolean => Boolean(memoryFallbackDrafts.get(key));
function bumpDraftVersion(key: string): number { const next = (draftVersions.get(key) ?? 0) + 1; draftVersions.set(key, next); return next; }
function notifyDraftListeners(key: string, value: DraftState): void { const set = draftListeners.get(key); if (set) for (const fn of set) fn(value); }

function ensureStorageListener(): void {
	if (storageBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
	storageBound = true;
	window.addEventListener("storage", (ev: StorageEvent) => {
		if ((ev.storageArea && ev.storageArea !== getStorage()) || ev.key?.startsWith("leaf:draft:port:")) return;
		// Events are queued. A local edit may already supersede their payload.
		for (const key of ev.key === null ? new Set([...draftListeners.keys(), ...draftStateCache.keys()]) : [ev.key]) {
			if (!key.startsWith(DRAFT_PREFIX) && !draftListeners.has(key)) continue;
			if (ev.key !== null && (readStorage(key) !== ev.newValue || draftStateCache.get(key)?.base === ev.newValue)) continue;
			cancelDraftPersistence(key);
			memoryFallbackDrafts.delete(key);
			bumpDraftVersion(key);
			notifyDraftListeners(key, readDraftState(key));
		}
	});
	const flush = () => { flushDraftPersistence(); };
	window.addEventListener("pagehide", flush);
	if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
}
export const subscribeDraft = (key: string, listener: (text: string) => void): (() => void) => subscribeDraftState(key, state => listener(state.text));
export const subscribeDraftState = (key: string, listener: DraftListener): (() => void) => { ensureStorageListener(); return subscribeByKey(draftListeners, key, listener); };

export function cutDraftBlock(text: string, choices: DraftChoice[], start: number, len: number) {
	const end = start + len, cutStart = text[end] === "\n" ? start : (start > 0 && text[start - 1] === "\n" ? start - 1 : start), cutEnd = text[end] === "\n" ? end + 1 : end;
	return { text: text.slice(0, cutStart) + text.slice(cutEnd), choices: shiftChoices(choices.filter(c => c.start + c.text.length <= cutStart || c.start >= cutEnd), cutEnd, cutStart - cutEnd) };
}

export function readDraftState(key: string): DraftState {
	const cached = draftStateCache.get(key);
	if (cached) return cached.state;
	const stored = readStorage(key), state = stored === null ? null : decodeDraft(key, stored);
	const storedSecret = stored && state && containsSecret(stored, state);
	if (storedSecret) flushPersistedDraft(key, "");
	if (memoryFallbackDrafts.has(key)) return decodeDraft(key, memoryFallbackDrafts.get(key)!);
	if (state) { memoryScrubbedDrafts.delete(key); return storedSecret ? { text: "", choices: [], quote: null } : state; }
	return decodeDraft(key, memoryScrubbedDrafts.get(key) ?? "");
}

export const readDraft = (key: string): string => readDraftState(key).text;
export const readDraftQuote = (key: string) => readDraftState(key).quote;
export const writeDraftQuote = (key: string, quote: DraftQuote | null) => { const s = readDraftState(key); return writeDraftState(key, { text: s.text, choices: s.choices, quote }); };
export const clearDraftQuote = (key: string) => writeDraftQuote(key, null);
export const writeDraft = (key: string, text: string, choices?: DraftChoice[]): boolean => { const s = readDraftState(key); return writeDraftState(key, { text, choices: choices ?? s.choices, quote: s.quote }); };

function flushPersistedDraft(key: string, raw: string) {
	const ok = writeStorage(key, raw);
	if (ok) void artifactDraftTools.backupDraft(getStorage(), key, raw);
	return ok;
}
function persistDraft(key: string, raw: string) {
	const ok = flushPersistedDraft(key, raw);
	if (ok) memoryFallbackDrafts.delete(key);
	else {
		// A reload must not revive a superseded draft after a quota failure.
		flushPersistedDraft(key, "");
		memoryFallbackDrafts.set(key, raw);
	}
	return ok;
}

/** Keep reads hot during a burst, then return to shared storage for cross-tab send checks. */
export function flushDraftPersistence(key?: string): boolean {
	let ok = true;
	for (const current of key === undefined ? [...draftStateCache.keys()] : [key]) {
		const pending = cancelDraftPersistence(current);
		if (!pending) continue;
		// Storage events are asynchronous. Never overwrite a newer edit or a send in another tab.
		if (readStorage(current) !== pending.base) {
			memoryFallbackDrafts.delete(current);
			bumpDraftVersion(current);
			notifyDraftListeners(current, readDraftState(current));
			ok = false;
		} else if (!persistDraft(current, pending.raw)) {
			notifyDraftListeners(current, pending.state);
			ok = false;
		}
	}
	return ok;
}

export function writeDraftState(key: string, state: DraftState): boolean {
	ensureStorageListener();
	const current = readDraftState(key);
	const preserved = state.annotations === undefined && current.annotations?.length ? { ...state, annotations: current.annotations } : state;
	const { raw, nextState } = encodeDraft(key, preserved);
	if (!raw) return clearDraft(key);
	bumpDraftVersion(key);
	const pending = cancelDraftPersistence(key);
	if (containsSecret(raw, nextState)) {
		memoryFallbackDrafts.delete(key); flushPersistedDraft(key, ""); memoryScrubbedDrafts.set(key, raw); notifyDraftListeners(key, nextState); return false;
	}
	memoryScrubbedDrafts.delete(key);
	const base = pending ? pending.base : readStorage(key);
	let ok = true;
	// Make the initial draft durable immediately. Edits of every size share one trailing write.
	if (base === null && !memoryFallbackDrafts.has(key)) ok = persistDraft(key, raw);
	else {
		const timer = setTimeout(() => flushDraftPersistence(key), DRAFT_PERSIST_DEBOUNCE_MS);
		draftStateCache.set(key, { state: nextState, raw, base, timer });
	}
	notifyDraftListeners(key, nextState);
	return ok;
}
export function consumePendingDraftEcho(key: string, cmid: string): string[] | null {
	const state = readDraftState(key), idx = state.pending?.findIndex(p => p.cmid === cmid) ?? -1;
	if (idx < 0) return null;
	const entry = state.pending![idx]!, rest = state.pending!.filter((_, i) => i !== idx), nextPending = rest.length ? { pending: rest } : {};
	if (entry.text === state.text) { if (rest.length) writeDraftState(key, { text: "", choices: [], quote: null, pending: rest }); else clearDraft(key); }
	else if (entry.text) { const at = locateUntouchedBlock(state.text, { start: 0, text: entry.text }); if (at === null) return null; writeDraftState(key, { ...cutDraftBlock(state.text, state.choices, at, entry.text.length), quote: state.quote, ...nextPending }); }
	else writeDraftState(key, { text: state.text, choices: state.choices, quote: state.quote, ...nextPending });
	return entry.attachmentIds ?? [];
}
export function dropPendingDraftCmid(key: string, cmid: string): void { const s = readDraftState(key), rest = s.pending?.filter(p => p.cmid !== cmid); if (s.pending && rest && rest.length !== s.pending.length) writeDraftState(key, { text: s.text, choices: s.choices, quote: s.quote, ...(rest.length ? { pending: rest } : {}) }); }
export function clearDraft(key: string): boolean {
	bumpDraftVersion(key); memoryScrubbedDrafts.delete(key);
	cancelDraftPersistence(key);
	const ok = flushPersistedDraft(key, "");
	if (ok || readStorage(key) === null) memoryFallbackDrafts.delete(key); else memoryFallbackDrafts.set(key, "");
	notifyDraftListeners(key, { text: "", choices: [], quote: null });
	return ok;
}
/** Clears `key` ONLY if the draft has not been edited since `expectedVersion`. */
export const clearDraftIfUnchanged = (key: string, expectedVersion: number): boolean => getDraftVersion(key) === expectedVersion ? clearDraft(key) : false;

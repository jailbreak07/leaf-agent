import { uiDefaults, uiPrefKeys, uiPrefValues, validUiPrefs, type UiPref, type UiPrefs, type UiSnapshot } from "@leaf/platform/ui-prefs";
import { readStorage, writeStorage } from "./drafts.ts";
import { createListeners, getApiBase } from "./utils.ts";

const keys = { theme: "leaf.theme", skin: "leaf.skin", hints: "leaf.hint.disabled.v1" } as Partial<Record<UiPref, string>>;
const key = (k: UiPref) => keys[k] ?? "leaf.pref." + k, dirty = (k: UiPref) => "leaf.dirty." + getApiBase() + "." + k;
const memory = new Map<string, string>();
export const readLocal = (k: string) => memory.get(k) ?? readStorage(k);
export const saveLocal = (k: string, v: string) => writeStorage(k, v) ? memory.delete(k) : memory.set(k, v);
const encode = (k: UiPref, v: UiPrefs[UiPref]) => k === "hints" ? (v ? "" : "1") : k === "railCollapsed" ? (v ? "1" : "") : String(v);
const changes = createListeners(), edits = createListeners();
export const onUiEdit = edits.subscribe, subscribeUi = changes.subscribe;
export function readUi<K extends UiPref>(k: K): UiPrefs[K] {
	const raw = readLocal(key(k));
	return (uiPrefValues[k].find(v => encode(k, v) === raw) ?? uiDefaults[k]) as UiPrefs[K];
}
export function writeUi<K extends UiPref>(k: K, value: UiPrefs[K]) {
	if (k === "theme") saveLocal("leaf.traces.theme", "");
	saveLocal(dirty(k), "1"); saveLocal(key(k), encode(k, value)); changes.emit(); edits.emit();
}
if (typeof window !== "undefined") window.addEventListener("storage", e => { if (!e.key || uiPrefKeys.some(k => key(k) === e.key)) changes.emit(); });

let latest: UiSnapshot = { uiPrefs: {}, uiPrefsUpdatedAt: 0 }, saving = false;
export function hydrateUi({ uiPrefs, uiPrefsUpdatedAt: at }: Partial<UiSnapshot>) {
	if (!validUiPrefs(uiPrefs) || typeof at !== "number" || !Number.isSafeInteger(at) || at < latest.uiPrefsUpdatedAt) return;
	latest = { uiPrefs, uiPrefsUpdatedAt: at };
	for (const k of uiPrefKeys) {
		if (readLocal(dirty(k))) continue;
		if (at || uiPrefs[k] !== undefined) saveLocal(key(k), encode(k, uiPrefs[k] ?? uiDefaults[k]));
		else if (readUi(k) !== uiDefaults[k]) saveLocal(dirty(k), "1");
	}
	changes.emit();
}
export async function flushUi(put: (patch: Partial<UiPrefs>) => Promise<UiSnapshot>) {
	if (saving) return;
	saving = true;
	try {
		for (;;) {
			const pending = uiPrefKeys.filter(k => readLocal(dirty(k)));
			if (!pending.length) break;
			const patch = Object.fromEntries(pending.map(k => [k, readUi(k)])), result = await put(patch);
			if (!validUiPrefs(result?.uiPrefs) || !Number.isSafeInteger(result.uiPrefsUpdatedAt) || pending.some(k => result.uiPrefs[k] !== patch[k])) break;
			for (const k of pending) if (readUi(k) === patch[k]) saveLocal(dirty(k), "");
			hydrateUi(latest.uiPrefsUpdatedAt > result.uiPrefsUpdatedAt ? latest : result);
		}
	} catch { /* Retain dirty keys for reconnect. */ } finally { saving = false; }
}

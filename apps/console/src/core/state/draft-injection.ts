/** Explicit actions may replace intact whole lines only. Preserve edits on both append and deselection. */
import { artifactDraftTools } from "@leaf/platform/artifact-bridge";
import type { DraftInjectMode, SelectedDraftItem } from "../security/frame-bridge.ts";
import type { DraftQuote } from "./draft-quote.ts";
import { writeDraftQuote, locateUntouchedBlock, shiftChoices, readDraftState, readDraft, readStorage, subscribeDraft, writeDraft } from "./drafts.ts";
import { createListeners } from "./utils.ts";

interface InjectedRange { start: number; end: number; text: string; }
type DraftInjectionStatus = "replaced" | "appended" | "appended_after_user_edit" | "removed" | "kept_user_edit";
interface DraftInjectionResult { draft: string; range: InjectedRange; status: DraftInjectionStatus; selected?: boolean; }
const BLOCK_SEPARATOR = "\n\n", DEFAULT_SOURCE = "default";
const pageId = Math.random().toString(36);

function appendBlock(currentDraft: string, text: string, status: DraftInjectionStatus): DraftInjectionResult {
	const sep = currentDraft.endsWith(BLOCK_SEPARATOR) ? "" : currentDraft.endsWith("\n") ? "\n" : BLOCK_SEPARATOR;
	const start = currentDraft.length + sep.length;
	return { draft: `${currentDraft}${sep}${text}`, range: { start, end: start + text.length, text }, status };
}

function replaceBlock(current: string, start: number, length: number, text: string): DraftInjectionResult {
	return { draft: current.slice(0, start) + text + current.slice(start + length), range: { start, end: start + text.length, text }, status: "replaced" };
}

function computeDraftInjection(current: string, text: string, mode: DraftInjectMode, last?: InjectedRange): DraftInjectionResult {
	if (!current.trim()) return { draft: text, range: { start: 0, end: text.length, text }, status: mode === "append" ? "appended" : "replaced" };
	if (mode === "append" || !last) return appendBlock(current, text, "appended");
	const start = locateUntouchedBlock(current, last);
	return start === null ? appendBlock(current, text, "appended_after_user_edit") : replaceBlock(current, start, last.text.length, text);
}

export const { removeBlock } = artifactDraftTools;

const ranges = new Map<string, InjectedRange>(), watched = new Set<string>(), mounts = new Map<string, string>();
const rangeKey = (draftKey: string, sourceId: string) => `${draftKey}::${sourceId}`;
const keysOf = (draftKey: string) => Array.from(ranges.keys()).filter((k) => k.startsWith(`${draftKey}::`));
const forget = (key: string) => { ranges.delete(key); mounts.delete(key); };
const dropDraft = (draftKey: string) => keysOf(draftKey).forEach(forget);
// A different host may have deselected an item without clearing the rest
// of the draft. Its persisted choices supersede our local edit tracking.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("storage", e => {
	if (e.key === null) watched.forEach(dropDraft);
	else if (watched.has(e.key) && readStorage(e.key) === e.newValue) dropDraft(e.key);
});
const shift = (draftKey: string, to: number, delta: number) => {
	for (const key of keysOf(draftKey)) {
		const r = ranges.get(key)!;
		if (r.start >= to) ranges.set(key, { ...r, start: r.start + delta, end: r.end + delta });
	}
};
function currentDraft(draftKey: string): string {
	if (!watched.has(draftKey)) {
		watched.add(draftKey);
		subscribeDraft(draftKey, (value) => { if (!value.trim()) dropDraft(draftKey); });
	}
	const current = readDraft(draftKey);
	if (!current.trim()) dropDraft(draftKey);
	return current;
}

function toggleItem(draftKey: string, itemId: string, text: string, sourceId = DEFAULT_SOURCE, group = "", mountId?: string): DraftInjectionResult {
	const current = currentDraft(draftKey), state = readDraftState(draftKey);
	const mount = mountId && `${pageId}:${mountId}`;
	const key = `${rangeKey(draftKey, sourceId)}::#${itemId}`, prev = !group && ranges.get(key);
	// Persist checkbox identity just like grouped choices. Retain a range locally
	// only to recognize a moved or edited item from the previous click.
	if (prev && !state.choices.some(c => c.sourceId === sourceId && !c.group && c.itemId === itemId)) {
		const at = locateUntouchedBlock(current, prev), lastMount = mounts.get(key);
		if (at === null) {
			const selected = !!mount && lastMount !== mount;
			if (selected) mounts.set(key, mount); else forget(key);
			return { draft: current, range: prev, status: "kept_user_edit", selected };
		}
		state.choices.push({ sourceId, group, itemId, start: at, text: prev.text, mountId: lastMount });
	}
	const { choices, to, ...result } = artifactDraftTools.toggleChoice(state, sourceId, itemId, text, group, mount);
	shift(draftKey, to, result.draft.length - current.length);
	if (!group) {
		forget(key);
		if (result.selected) {
			ranges.set(key, result.range);
			if (mount) mounts.set(key, mount);
		}
	}
	writeDraft(draftKey, result.draft, choices);
	return result;
}

export function readSelectedDraftItems(draftKey: string, sourceId: string): SelectedDraftItem[] {
	return artifactDraftTools.selectedItems(readDraftState(draftKey), sourceId);
}

type DraftInsertion = (DraftInjectionResult & { quote?: boolean }) | { status: "quoted"; quote: true };
const injectionBus = createListeners<[draftKey: string, result: DraftInsertion]>();

export function injectComposerQuote(quote: DraftQuote) {
	writeDraftQuote(quote.scopeKey, quote);
	injectionBus.emit(quote.scopeKey, { status: "quoted", quote: true });
}
const composerKeys: string[] = [];
export function registerComposerDraftKey(draftKey: string): () => void {
	composerKeys.push(draftKey);
	return () => { const idx = composerKeys.lastIndexOf(draftKey); if (idx >= 0) composerKeys.splice(idx, 1); };
}
export const getActiveComposerDraftKey = (): string | null => composerKeys[composerKeys.length - 1] ?? null;
export const subscribeDraftInjection = injectionBus.subscribe;

export function injectComposerDraft(
	draftKey: string,
	text: string,
	mode: DraftInjectMode | "quote" = "replace_block",
	sourceId?: string,
	replaceSourceIds?: readonly string[],
): DraftInjectionResult {
	const current = currentDraft(draftKey), key = rangeKey(draftKey, sourceId ?? DEFAULT_SOURCE);
	const state = readDraftState(draftKey);
	if (replaceSourceIds) {
		const merged = artifactDraftTools.replaceDraftBlocks(state, replaceSourceIds, sourceId ?? DEFAULT_SOURCE, text);
		if (merged) {
			writeDraft(draftKey, merged.draft, merged.choices);
			dropDraft(draftKey);
			ranges.set(key, merged.range);
			injectionBus.emit(draftKey, { ...merged, status: "replaced" });
			return { ...merged, status: "replaced" };
		}
	}
	const lookupSourceId = sourceId;
	const lookupKey = rangeKey(draftKey, lookupSourceId ?? DEFAULT_SOURCE);
	let { choices } = state;
	const block = lookupSourceId ? choices.find(c => c.sourceId === lookupSourceId && !c.group && !c.itemId) : undefined;
	const last = block ? { ...block, end: block.start + block.text.length } : ranges.get(lookupKey);
	const result = computeDraftInjection(current, text, mode === "quote" ? "append" : mode, last), delta = result.draft.length - current.length;
	if (result.status === "replaced") {
		const to = result.range.end - delta;
		shift(draftKey, to, delta);
		choices = shiftChoices(choices.filter(c => c !== block), to, delta);
	} else if (block) {
		choices = choices.filter(c => c !== block);
	}
	if (lookupKey !== key) forget(lookupKey);
	if (sourceId && mode === "replace_block") choices.push({ sourceId, itemId: "", group: "", start: result.range.start, text });
	writeDraft(draftKey, result.draft, choices);
	ranges.set(key, result.range);
	injectionBus.emit(draftKey, mode === "quote" ? { ...result, quote: true } : result);
	return result;
}

export function toggleComposerDraftItem(draftKey: string, itemId: string, text: string, sourceId?: string, group?: string, options?: { mountId?: string; quote?: boolean }): DraftInjectionResult {
	const result = toggleItem(draftKey, itemId, text, sourceId, group, options?.mountId);
	injectionBus.emit(draftKey, options?.quote && result.selected ? { ...result, quote: true } : result);
	return result;
}

import { injectComposerDraft } from "./draft-injection.ts";
import { readDraftState, subscribeDraftState, writeDraftState, type DraftAnnotation } from "./drafts.ts";

export type { DraftAnnotation } from "./drafts.ts";

const ANNOTATION_PACK_PREFIX = "artifact-annotations:";

export const readDraftAnnotations = (key: string): DraftAnnotation[] => [...(readDraftState(key).annotations ?? [])];

function updateDraftAnnotations(key: string, annotations: readonly DraftAnnotation[]): boolean {
	const current = readDraftState(key);
	return writeDraftState(key, { ...current, annotations: [...annotations] });
}

export function addDraftAnnotation(key: string, annotation: DraftAnnotation): boolean {
	const current = readDraftAnnotations(key);
	const existingIndex = current.findIndex(item => item.id === annotation.id);
	const next = existingIndex >= 0
		? current.map((item, idx) => idx === existingIndex ? annotation : item)
		: [...current, annotation];
	return updateDraftAnnotations(key, next);
}

export function removeDraftAnnotation(key: string, id: string): boolean {
	const current = readDraftAnnotations(key), next = current.filter(item => item.id !== id);
	return next.length === current.length ? true : updateDraftAnnotations(key, next);
}

export function compileDraftAnnotations(title: string, annotations: readonly DraftAnnotation[]): string {
	const cleanTitle = title.trim() || "交付物";
	if (!annotations.length) return "";
	const sourceIds = new Set(annotations.map(item => item.sourceId));
	const header = sourceIds.size > 1 ? `关于本单的 ${annotations.length} 条批注：` : `关于「${annotations[0]?.title?.trim() || cleanTitle}」的 ${annotations.length} 条批注：`;
	const lines = [header, ""];
	annotations.forEach((item, index) => {
		const location = item.kind === "diff" && item.lineStart !== undefined
			? `${item.sourceId} L${item.lineStart}${item.lineEnd && item.lineEnd !== item.lineStart ? `-L${item.lineEnd}` : ""}`
			: item.sourceId;
		lines.push(`### ${index + 1}. ${item.title || cleanTitle}`, `- 定位：\`${location}\``, `- 原文摘录：> ${item.quote}`);
		if (item.beforeText || item.afterText) lines.push(`- 前后文锚点：${item.beforeText ? `前「${item.beforeText}」` : ""}${item.afterText ? ` 后「${item.afterText}」` : ""}`);
		lines.push(`- 修改意见：${item.comment}`, "");
	});
	return lines.join("\n").trim();
}

function annotationPackIds(sourceId: string): string[] {
	if (!sourceId.startsWith(ANNOTATION_PACK_PREFIX)) return [];
	return sourceId.slice(ANNOTATION_PACK_PREFIX.length).split(",").filter(Boolean);
}

export function packDraftAnnotations(draftKey: string, title: string, annotations: readonly DraftAnnotation[]) {
	const compiled = compileDraftAnnotations(title, annotations);
	if (!compiled) return null;
	const ids = annotations.map(item => item.id).filter(Boolean);
	const idSet = new Set(ids);
	const nextSourceId = `${ANNOTATION_PACK_PREFIX}${ids.join(",")}`;
	const choices = readDraftState(draftKey).choices;
	let existingSourceId: string | undefined;
	for (let i = choices.length - 1; i >= 0; i -= 1) {
		const choice = choices[i]!;
		if (choice.group || choice.itemId) continue;
		if (annotationPackIds(choice.sourceId).some(id => idSet.has(id))) {
			existingSourceId = choice.sourceId;
			break;
		}
	}
	return injectComposerDraft(draftKey, compiled, "replace_block", nextSourceId, existingSourceId);
}

export function subscribeDraftAnnotations(key: string, listener: (annotations: DraftAnnotation[]) => void): () => void {
	// Reply edits also notify draft subscribers. Avoid rescanning the preview
	// and rebuilding every highlight on each keystroke.
	let previous = JSON.stringify(readDraftAnnotations(key));
	return subscribeDraftState(key, state => {
		const items = state.annotations ?? [];
		const next = JSON.stringify(items);
		if (next === previous) return;
		previous = next;
		listener(items);
	});
}


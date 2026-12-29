import { artifactDraftTools } from "@leaf/platform/artifact-bridge";
import {
	appendDraftAttachments, readDraftAttachments, removeDraftAttachment,
} from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraftState, writeDraftState } from "@/core/state/drafts.ts";

export const previewAttachmentPrefix = (issueId?: string) => issueId ? `art-${issueId}-` : "art-";

// Only intact preview blocks carry choice metadata. A typed issue reference belongs to the user.
export function movePreviewDraftToIssue(issueId: string) {
	const main = draftKeyForThread(), issue = draftKeyForIssue(issueId);
	const prefix = `[[${issueId}]]`;
	const source = readDraftState(main);
	const blocks = source.choices.filter(c => c.text.startsWith(prefix)).sort((a, b) => a.start - b.start);
	if (blocks.length) {
		let target = readDraftState(issue);
		for (const block of blocks) {
			const { sourceId, group } = block;
			const text = block.text.slice(prefix.length).replace(/^ /, "");
			const itemId = block.itemId === block.text ? text : block.itemId;
			if (target.choices.some(c => c.sourceId === sourceId && c.group === group &&
				c.itemId === itemId && c.text === text)) continue;
			const next = artifactDraftTools.toggleChoice(target, sourceId, itemId, text, group);
			target = { ...target, text: next.draft, choices: next.choices };
		}
		writeDraftState(issue, target);

		let { text } = source;
		let choices = source.choices.filter(c => !blocks.includes(c));
		for (const block of blocks.reverse()) {
			const cut = artifactDraftTools.removeBlock(text, block.start, block.text.length);
			choices = artifactDraftTools.shiftChoices(choices, cut.to, cut.from - cut.to);
			text = cut.draft;
		}
		writeDraftState(main, { ...source, text, choices });
	}

	const files = readDraftAttachments(main).filter(file => file.id.startsWith(previewAttachmentPrefix(issueId)));
	if (files.length) {
		appendDraftAttachments(issue, files);
		for (const file of files) removeDraftAttachment(main, file.id);
	}
}

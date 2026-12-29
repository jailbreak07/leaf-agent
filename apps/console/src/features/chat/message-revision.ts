import type { WireMessage } from "@/core/protocol/types.ts";
import { draftResetEpoch, restoreDraftAttachments, sanitizeAttachments } from "@/core/state/draft-attachments.ts";
import { extractCopyText, formatQuotedMessage, parseQuoteAnchor, type DraftQuote } from "@/core/state/draft-quote.ts";
import { readDraftState, writeDraftState } from "@/core/state/drafts.ts";
import { deleteHistory } from "@/data/api.ts";
import { confirmedChatSeq, stopOrInterruptActor, type LiveLaneStore } from "@/data/live-lane.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { parseAttachmentLabel } from "@/data/upload-attachment.ts";
import type { DraftSendSnapshot } from "./chat-helpers.ts";

/** Invert the composer's generated blocks only. Leave ordinary Markdown in the body. */
function readRevision(key: string, body: string): DraftSendSnapshot {
	let draftText = body.replace(/\r\n?/g, "\n"), quote: DraftQuote | null = null;
	const header = /^> \[([^\]\n]+)\]\((#message-[^\n)]+)\)\n((?:>[^\n]*\n)+)\n/.exec(draftText);
	const target = header && parseQuoteAnchor(header[2]!);
	if (target) {
		quote = { scopeKey: key, sourceScopeKey: key, ...target, authorLabel: header[1]!, excerpt: header[3]!.replace(/^> ?/gm, "").trim() };
		draftText = draftText.slice(header[0].length);
	}
	const start = draftText.lastIndexOf("\n\n");
	const lines = draftText.slice(start < 0 ? 0 : start + 2).split("\n");
	const attachments = sanitizeAttachments(lines.map((line, i) => {
		const match = /^(!?)\[([^\]]+)\]\((\/api\/(images|files)\/[^/\s)]+)\)$/.exec(line);
		if (!match || !!match[1] !== (match[4] === "images")) return null;
		return { id: "revision-" + i + "-" + match[3], kind: match[1] ? "image" : "file", name: parseAttachmentLabel(match[2]!), url: match[3] };
	}));
	if (attachments.length !== lines.length) return { draftKey: key, draftText, quote, attachments: [] };
	return { draftKey: key, draftText: start < 0 ? "" : draftText.slice(0, start), quote, attachments };
}

export function appendRevision(key: string, message: Pick<WireMessage, "text">, snapshot?: DraftSendSnapshot) {
	const current = readDraftState(key);
	snapshot ??= readRevision(key, extractCopyText(message));
	const conflict = current.quote && snapshot.quote;
	const raw = snapshot.draftText;
	// The composer holds one quote. Keep a newer one and inline the earlier excerpt on conflict.
	const text = conflict ? formatQuotedMessage(conflict, raw) || message.text : raw;
	const previous = current.text.trim() ? current.text : "";
	const separator = !previous || !text || previous.endsWith("\n\n") ? "" : previous.endsWith("\n") ? "\n" : "\n\n";
	const prefix = previous + separator;
	const choices = snapshot.choices?.map(c => ({ ...c, start: c.start + prefix.length })) ?? [];
	writeDraftState(key, {
		...current, text: prefix + text, quote: current.quote ?? snapshot.quote,
		choices: conflict ? current.choices : [...current.choices, ...choices],
	});
	if (snapshot.attachments.length && !(conflict && !raw.trim())) {
		restoreDraftAttachments(key, snapshot.attachments, snapshot.sendSeq);
	}
}

export async function recallDeliveredMessage(message: WireMessage, options: {
	store: SyncStore; liveLane: LiveLaneStore; actorId: string; issueId: string | null;
	fetchImpl?: typeof fetch; local: boolean; inboxSeq?: number;
}) {
	const { store, liveLane, actorId, issueId, fetchImpl, local } = options;
	const { dbEpoch } = store, epoch = draftResetEpoch;
	const current = () => dbEpoch === store.dbEpoch && epoch === draftResetEpoch;
	const cmid = message.clientMutationId, temporary = message.id.startsWith("opt:");
	const seq = confirmedChatSeq([message], options.inboxSeq);
	// The POST may have succeeded before the synced row replaced the temporary id.
	const id = temporary ? (seq ? `inbox:${seq}` : undefined) : message.id;
	if (!local) {
		const result = await stopOrInterruptActor(actorId, {
			mode: "interrupt", lane: liveLane, issueId, fetchImpl, throughInboxSeq: seq,
			...(!id && cmid ? { clientMutationIds: [cmid], onlyInflight: true } : {}),
		});
		if (!current() || (!id && result === "no_active_turn")) return false;
	}
	if (id) {
		await deleteHistory("message", id, dbEpoch, fetchImpl);
		if (!current()) return false;
		store.removeHistory("message", id);
	}
	if (cmid) {
		store.rollbackOptimistic(cmid);
		store.confirmCancelledMutations([cmid]);
	}
	return true;
}

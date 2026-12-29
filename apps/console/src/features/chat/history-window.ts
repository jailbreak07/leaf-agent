import type { WireFeedItem, WireMessage } from "@/core/protocol/types.ts";
import { matchesMessageId } from "@/core/state/issue-classify.ts";
import { errorMessage } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { feedItemToWireMessage, normalizeIncomingMessage } from "@/data/sync-store-normalizers.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { threadMessages } from "./chat-pane-helpers.ts";

export interface HistoryWindow {
	anchor: { id: string; seq: number };
	messages: WireMessage[];
	older?: () => void;
	newer?: () => void;
}

// Keep this window outside the live store. In particular, loading context
// around a search result must never acknowledge unread messages.
export async function loadHistoryWindow(
	anchor: HistoryWindow["anchor"], store: SyncStore, signal: AbortSignal,
	publish: (view: HistoryWindow) => void, fetchImpl?: typeof fetch,
) {
	const { id, seq } = anchor;
	const page = (forward: boolean, cursor: number) => apiFetch<{ feed: WireFeedItem[]; more?: boolean; at?: number }>(
		`/api/feed?scope=main&${forward ? "after" : "before"}=${cursor}&limit=21&includeSteps=0`, { signal, fetchImpl },
	);
	const ids = new Set<string>();
	const normalize = (rows: WireFeedItem[]) => threadMessages(rows.map(item => normalizeIncomingMessage(feedItemToWireMessage(item, store.actors))), null)
		.filter(m => !ids.has(m.id) && !store.deletedMessages.has(m.id) && ids.add(m.id));
	const [before, after] = await Promise.all([page(false, seq + 1), page(true, seq).catch(() => ({ feed: [], more: true, at: seq }))]);
	if (signal.aborted) return;
	let messages = normalize([...before.feed, ...after.feed.filter(item => item.seq > seq)]);
	if (!messages.some(m => matchesMessageId(m, id) && m.seq === seq)) throw new Error("missing");

	// One in-flight request per edge. The forward cursor can include delayed
	// inbox entries, so use the server's cursor even if all rows are duplicates.
	function edge(forward: boolean, cursor: number) {
		let busy = false;
		return async () => {
			if (busy || signal.aborted) return;
			busy = true;
			try {
				const next = await page(forward, cursor);
				if (signal.aborted) return;
				const batch = normalize(next.feed);
				messages = forward ? [...messages, ...batch] : [...batch, ...messages];
				const nextCursor = forward ? next.at ?? next.feed.at(-1)?.seq : next.feed[0]?.seq;
				if (next.more && nextCursor !== undefined && nextCursor !== cursor) cursor = nextCursor;
				else if (forward) newer = undefined;
				else older = undefined;
				publish({ anchor, messages, older, newer });
			} catch (err) {
				if (!signal.aborted) showToast({ message: `加载历史消息失败：${errorMessage(err, "请检查网络或稍后重试")}`, tone: "danger" });
			} finally { busy = false; }
		};
	}
	let older = before.more ? edge(false, before.feed[0]!.seq) : undefined;
	let newer = after.more ? edge(true, after.at ?? after.feed.at(-1)?.seq ?? seq) : undefined;
	publish({ anchor, messages, older, newer });
}

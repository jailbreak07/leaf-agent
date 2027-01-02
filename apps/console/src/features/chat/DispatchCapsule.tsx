import type { WireActor, WireMessage } from "@/core/protocol/types.ts";
import { resolveRunningIssueWorkers } from "@/core/state/issue-classify.ts";
import { useOwnerRail } from "@/data/owner-rail.ts";
import { useMemo } from "react";
import type { SyncStore } from "@/data/sync-store.ts";
import { useMinuteNow } from "@/ui/view-memory.ts";

function elapsedLabel(start: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ""}` : `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
}

/** Deterministic acknowledgement for a main-chat turn that created a work item. */
export function MainChatDispatchCapsule({ messages, actors, store, onOpenIssue }: {
	messages: readonly WireMessage[]; actors: ReadonlyMap<string, WireActor>; store: SyncStore; onOpenIssue?: (id: string) => void;
}) {
	// Read the workbench projection without starting a second refresh lifecycle in chat.
	const rail = useOwnerRail(store, { enabled: false }), now = useMinuteNow();
	const latestUserAt = [...messages].reverse().find((m) => m.role === "user")?.createdAt ?? 0;
	const item = useMemo(() => {
		const candidates = [...(rail?.pending ?? []), ...(rail?.recent ?? [])].filter((it) => it.createdAt >= latestUserAt - 1_000);
		return candidates.sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0];
	}, [latestUserAt, rail]);
	const workers = useMemo(() => item ? resolveRunningIssueWorkers(item.id, actors).length : 0, [actors, item]);
	if (latestUserAt <= 0) return null;
	if (!item) return null;
	const issueToken = item.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const explicitlyLinked = messages.some((message) => message.createdAt > item.createdAt && new RegExp(`(?:^|[^A-Za-z0-9_])${issueToken}(?:$|[^A-Za-z0-9_])`, "i").test(message.text));
	if (explicitlyLinked) return null;
	const closed = /^(?:done|closed|cancelled|not_planned)$/i.test(item.status);
	const state = closed ? "已交付" : workers > 0 ? `后台任务运行中 · ${workers} 个` : item.openRequestCount > 0 ? "待你拍板" : "处理中";
	return <button type="button" data-main-chat-dispatch-capsule={item.id} onClick={() => onOpenIssue?.(item.id)}
		className="mx-auto mb-2 flex min-h-8 w-full max-w-[768px] items-center gap-2 rounded-md bg-well/80 px-3 text-left text-caption text-muted transition-colors hover:bg-hover hover:text-ink">
		<span className={`size-1.5 shrink-0 rounded-full ${closed ? "bg-state-done" : "bg-state-running"}`} aria-hidden="true" />
		<span className="min-w-0 flex-1 truncate font-medium text-ink" title={item.title}>{item.title}</span>
		<span className="shrink-0 num-tabular">{state}{!closed && ` · ${elapsedLabel(item.createdAt, now)}`}</span>
	</button>;
}

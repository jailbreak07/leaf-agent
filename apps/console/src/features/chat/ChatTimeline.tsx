import { preloadable } from "@/ui/lazy-with-reload.ts";
import { MessagesSquare } from "lucide-react";
import { Suspense, type ComponentProps } from "react";
import type { MessageList } from "./MessageList.tsx";

type Props = ComponentProps<typeof MessageList>;
const [loadTimeline, Timeline] = preloadable(() => import("./MessageList.tsx"), m => m.MessageList);
export { loadTimeline };

export function EmptyMessages({ centered, emptyText = "暂无对话记录，直接输入即可开始。", emptyHint, emptyAction, emptyContent }:
	Pick<Props, "centered" | "emptyText" | "emptyHint" | "emptyAction" | "emptyContent">) {
	return emptyContent ??
		<div data-message-list-empty="" className={`flex flex-col items-center gap-2 px-6 py-6 text-center ${emptyAction ? (centered ? "w-full max-w-[580px]" : "w-full max-w-[340px]") : "max-w-[280px]"}`}>
			<span className="inline-flex size-10 items-center justify-center rounded-pill bg-well text-faint"><MessagesSquare className="size-5" aria-hidden="true" /></span>
			<p className="text-meta font-medium text-ink-2">{emptyText}</p>
			{emptyHint && <p className="max-w-[340px] text-caption text-muted">{emptyHint}</p>}
			{emptyAction}
		</div>;
}

// Only bypass the timeline for a genuinely empty main conversation. A live turn,
// an issue read target or a history window can need it even without messages.
export function ChatTimeline({ hasLiveEvents, ...props }: Props & { hasLiveEvents: boolean }) {
	if (props.scrollKey === "main" && !props.messages.length && !hasLiveEvents && !props.liveActorRunning &&
		!props.streamingText && props.awaitingReplySince == null && !props.hasMoreHistory && !props.loadingOlderHistory && !props.historyError) {
		return <div data-message-list="" data-message-list-centered={props.centered ? "true" : "false"}
			className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto scroll-stable pt-1 pb-4">
			<div className="flex min-h-full flex-col items-center justify-center"><EmptyMessages {...props} /></div>
		</div>;
	}
	return <Suspense fallback={<div aria-busy="true" className="flex min-h-0 flex-1 items-center justify-center">
		<span role="status" className="h-1 w-6 animate-pulse rounded-pill bg-skeleton" />
	</div>}><Timeline {...props} /></Suspense>;
}

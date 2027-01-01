import type { WireActor } from "@/core/protocol/types.ts";

type CollaborationPresence = "idle" | "running" | "waiting";
interface CollaborationSummary { presence: CollaborationPresence; runningCount: number; waitingCount: number; totalCount: number; badge: string; elapsedLabel?: string; }

/** Presence priority (Astra §5.2): Waiting on human > Running > Idle. Background shells remain orthogonal. */
export function summarizeCollaborationPresence(actors: readonly Pick<WireActor, "status" | "delegatedAt" | "activeTurnStartedAt">[], now?: number): CollaborationSummary {
	let runningCount = 0, waitingCount = 0, earliest = Infinity;
	for (const a of actors) {
		if (a.status === "waiting") waitingCount += 1;
		else if (a.status === "running") runningCount += 1;
		else continue;
		const start = a.activeTurnStartedAt ?? a.delegatedAt;
		if (start && start > 0) earliest = Math.min(earliest, start);
	}
	const presence: CollaborationPresence = waitingCount > 0 ? "waiting" : runningCount > 0 ? "running" : "idle";
	const badge = [runningCount && `${runningCount} 路并行中`, waitingCount && `${waitingCount} 待确认`].filter(Boolean).join(" · ");
	const elapsedLabel = now && earliest < Infinity ? formatWorkerElapsed(now - earliest) : undefined;
	return { presence, runningCount, waitingCount, totalCount: actors.length, badge, elapsedLabel };
}

/** Astra §5.1: Three-node asymmetric constellation (18px, stroke-width 1.75, hollow nodes, clipped connectors). */
function CollaborationIcon() {
	return <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-collaboration-icon="" className="size-4 shrink-0">
		<path d="M6.03 14.72 8.97 8.28 M11.77 7.77 17.23 13.23 M16.53 15.35 7.47 16.65" />
		<circle cx="5" cy="17" r="2.5" /><circle cx="10" cy="6" r="2.5" /><circle cx="19" cy="15" r="2.5" />
	</svg>;
}

export function formatWorkerElapsed(ms: number): string {
	const minutes = Math.floor(Math.max(0, ms) / 60_000);
	if (minutes < 1) return "< 1 分钟";
	if (minutes < 60) return `${minutes} 分钟`;
	return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

export function CollaborationTrigger({ ref, summary, scopeLabel = "", open = false, onClick, className = "" }: { ref?: React.Ref<HTMLButtonElement>; summary: CollaborationSummary; scopeLabel?: string; open?: boolean; onClick: () => void; className?: string }) {
	const { runningCount, waitingCount, badge, elapsedLabel } = summary;
	const active = summary.presence !== "idle";
	const text = elapsedLabel ? `${badge} · ${elapsedLabel}` : badge;
	const label = scopeLabel + "后台助手" + (active ? ` · ${text}` : "");
	return <button ref={ref} type="button" data-collaboration-trigger="" data-presence={summary.presence} aria-label={label} aria-expanded={open} title={label} onClick={onClick}
		className={["inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 text-[12px] whitespace-nowrap num-tabular transition-colors hover:bg-hover hover:text-ink", active ? "max-md:h-11" : "max-md:size-11", open ? "bg-active text-ink" : "text-muted", className].join(" ")}>
		{active && <span data-collaboration-dot={summary.presence} aria-hidden="true" className={`size-1.5 rounded-full ${waitingCount ? "bg-warn" : "bg-live animate-heartbeat"}`} />}
		<CollaborationIcon />
		{active && scopeLabel && <span className="max-md:hidden">{scopeLabel}</span>}
		{active && <span data-collaboration-count={runningCount + waitingCount}>{text}</span>}
	</button>;
}

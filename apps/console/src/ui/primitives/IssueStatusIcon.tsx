import type { IssueClass } from "@/core/state/issue-classify.ts";

type Glyph = "todo" | "decision" | "unread" | "running" | "idle" | "done" | "cancelled" | "blocked" | "parked" | "urgent";

// Native 16px grid. Leave a clear gap around the center mark at sidebar size.
export function StatusRing({ glyph, className, unreadId }: { glyph: Glyph; className?: string; unreadId?: string }) {
	return <svg data-issue-glyph={glyph} aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" className={className}
		fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
		{glyph === "cancelled" ? <path d="m4 4 8 8m0-8-8 8" /> : glyph === "unread" ? <>
			<path d="M14.1 6.7A6.25 6.25 0 1 1 9.3 1.9" />
			<path d="M11.69 10.58A4.5 4.5 0 0 1 4.31 5.42Z" fill="currentColor" fillOpacity=".32" stroke="none" />
			<circle data-inbox-unread-dot={unreadId} cx="12.75" cy="3.25" r="2" fill="currentColor" strokeOpacity=".12" />
		</> : <circle cx="8" cy="8" r="6.25" strokeDasharray={glyph === "running" ? "3.5 3.045" : undefined} />}
		{glyph === "decision" && <circle cx="8" cy="8" r="2.75" fill="currentColor" stroke="none" />}
		{glyph === "done" && <path d="M5 8.1 7.1 10.25 11.25 6" />}
		{glyph === "blocked" && <path d="M8 4.5V8l2.5 1.5" />}
		{glyph === "parked" && <path d="M6 6v4m4-4v4" />}
		{glyph === "idle" && <path d="M8 4a4 4 0 0 0 0 8Z" fill="currentColor" stroke="none" />}
		{glyph === "urgent" && <path d="M8 5v3.5m0 2.75v.01" />}
	</svg>;
}

export function IssueStatusIcon({ state }: { state: IssueClass }) {
	const glyph = state.tone === "warn" ? "decision"
		: state.column === "closed" ? state.tone === "ok" ? "done" : "cancelled"
		: state.column === "doing" ? state.tone === "live" ? "running" : "idle" : state.column;
	return <StatusRing glyph={glyph} className="size-3.5 shrink-0" />;
}

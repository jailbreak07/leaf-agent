import { useRef, useState } from "react";
import type { WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { resolveApiUrl } from "@/core/state/utils.ts";
import { PortalPopover } from "@/ui/primitives/Tooltip.tsx";

function runtimeName(model?: string | null) {
	const runtime = model?.replace(/^delegate:/, "").split(/[:/]/)[0];
	return runtime ? runtime.charAt(0).toUpperCase() + runtime.slice(1) : "—";
}

export function withSessionEvents(messages: readonly WireMessage[], issue?: WireIssueSummary | null) {
	if (!issue?.sessionEvents?.length) return messages;
	const dividers: WireMessage[] = issue.sessionEvents.map(event => ({
		id: `transition:${issue.id}:${event.epoch}`, threadId: `issue:${issue.id}`, issueId: issue.id,
		createdAt: event.at, role: "system", kind: "issue_session_transition",
		text: event.kind === "promotion" ? "已切换至该方案的原装会话继续推进" :
			event.kind === "fallback" ? "原会话无法继续恢复，已挂载历史原话与产物转交主控接手" :
			`已带原话与既有产物交接至新会话（${runtimeName(event.model)}）`,
	}));
	return [...dividers, ...messages].sort((a, b) => a.createdAt - b.createdAt);
}

export function IssueSessionPill({ issueId, actorId, model, usedPct, toRoot, onSwitch }: {
	issueId: string; actorId: string; model?: string | null; usedPct?: number; toRoot: boolean; onSwitch: () => void;
}) {
	const anchor = useRef<HTMLButtonElement>(null);
	const [open, setOpen] = useState(false);
	const label = toRoot ? "当前发往主控" : `本单持久会话 · ${runtimeName(model)}`;
	const details = [model?.replace(/^delegate:/, ""), usedPct == null ? null : `上下文 ${usedPct}%`].filter(Boolean).join(" · ");
	return <>
		<button type="button" ref={anchor} title={details} onClick={() => setOpen(!open)} aria-expanded={open}
			className="min-w-0 max-w-44 shrink truncate rounded-full bg-well px-2 py-1 text-caption text-muted hover:bg-hover hover:text-ink">{label}</button>
		<PortalPopover open={open} anchorRef={anchor} placement="bottom-end" role="dialog" ariaLabel={label}
			estWidth={226} estHeight={112} onClose={() => setOpen(false)} className="z-50 flex max-w-60 flex-col gap-2 rounded-lg border border-rule bg-sheet p-3 text-caption shadow-menu">
			{details && <span className="break-words text-muted">{details}</span>}
			<a className="text-muted hover:text-ink" href={resolveApiUrl(`/traces?issue=${encodeURIComponent(issueId)}&actor=${encodeURIComponent(actorId)}`)}
				target="_blank" rel="noreferrer">查看完整轨迹</a>
			<button type="button" className="rounded-md bg-well px-2 py-1.5 text-ink hover:bg-hover" onClick={() => { setOpen(false); onSwitch(); }}>
				{toRoot ? "切回本单持久会话" : "本轮转交主控"}
			</button>
		</PortalPopover>
	</>;
}

import { Check, Play, Square } from "lucide-react";
import { useEffect, useState } from "react";
import type { AutopilotState } from "./AutopilotControl.tsx";

const gears = [
	["2h", "2 小时", "适合专注开发或开会"],
	["8h", "8 小时", "适合下班或夜间挂机"],
	["24h", "24 小时", "全天持续跟进项目"],
	["continuous", "一直推进", "持续运行直到手动停止"],
] as const;

export default function AutopilotPanel({ state, close, stopLabel }: {
	state: AutopilotState; close: () => void; stopLabel: string;
}) {
	const { mode, canStart, selected, change, pending } = state;
	const active = mode !== "daily", busy = !!pending;
	const [tab, setTab] = useState(active ? "active" : "daily"), [draft, setDraft] = useState(false);
	const activeView = tab === "active", discovery = active ? state.allowDiscovery : draft;
	useEffect(() => { if (active) setDraft(false); }, [active]);
	const run = (action: Parameters<typeof change>[0]) => { close(); void change(action, action === "once" || action === "stop" ? undefined : discovery); };
	const segment = (selected: boolean) => `h-7 rounded-[7px] ${selected ? "bg-segment-on text-ink font-medium" : "text-muted hover:text-ink"}`;
	const card = (selected: boolean) => `rounded-md p-2.5 disabled:cursor-not-allowed disabled:opacity-50 text-left font-medium transition-colors focus-visible:bg-hover focus-visible:outline-none ${selected ? "bg-selected text-ink" : "text-ink-2 hover:bg-hover"}`;
	return (
		<>
			<div className="grid grid-cols-2 rounded-[9px] bg-segment-track p-0.5">
				<button type="button" autoFocus data-autopilot-seg="daily" aria-pressed={!activeView} title={active ? "查看日常模式（不会立刻停止推进）" : undefined} disabled={busy} onClick={() => setTab("daily")} className={segment(!activeView)}>日常模式</button>
				<button type="button" data-autopilot-seg="active" disabled={busy} aria-pressed={activeView} title={active ? undefined : "选择主动推进档位（不会立刻启动）"} onClick={() => setTab("active")} className={segment(activeView)}>主动推进</button>
			</div>
			{!activeView ? <div data-autopilot-view="daily" className="mt-2.5">
				<p data-autopilot-desc="" className="text-center text-[12.5px] text-muted">只按你的对话指令执行，做完即停</p>
				{active && <button type="button" disabled={busy} data-autopilot-confirm-daily="" onClick={() => run("stop")} className="mt-3 flex h-8 w-full items-center justify-center gap-2 rounded-[9px] border border-edge font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50">
					<Square className="size-2.5 fill-current" />{mode === "once" ? "停止本次推进，切回日常模式" : "停止主动推进，切回日常模式"}
				</button>}
			</div> :
			<div data-autopilot-view="active" className="mt-2.5">
				{!canStart && <div className="mt-3 space-y-2 text-caption text-warn-ink">
					<p>请先配置可用模型，再开启主动推进</p>
					<button type="button" className="font-medium text-accent hover:underline" onClick={() => {
						close();
						try { window.history.pushState(null, "", "/settings"); window.dispatchEvent(new PopStateEvent("popstate")); } catch { /* test hosts may not expose history */ }
					}}>去配置模型</button>
				</div>}
				<button type="button" disabled={busy || !canStart} data-autopilot-action="once" aria-pressed={mode === "once"} onClick={() => run("once")} className={`w-full ${card(mode === "once")}`}>
					<span className="flex items-center gap-1.5"><Play className="size-3 fill-current text-accent" />推进一轮<span className="ml-auto text-caption text-accent">{mode === "once" ? "进行中" : "单次即停"}</span>{mode === "once" && <Check aria-hidden="true" className="size-3.5 shrink-0 self-center text-muted" strokeWidth={1.5} />}</span>
					<span className="mt-1 block text-[12px] font-normal text-muted">排查当前项目并推进一轮，做完自动回日常模式</span>
				</button>
				<p data-autopilot-timer-label="" className="mt-3 mb-1.5 text-[11.5px] font-medium text-muted">定时或持续运行（到点自动回日常模式）</p>
				<div className="grid grid-cols-2 gap-2">{gears.map(([action, label, hint]) =>
					<button type="button" key={action} disabled={busy || !canStart} data-autopilot-action={action} aria-pressed={selected === action}
						className={card(selected === action)} onClick={() => run(action)}>
						<span className="flex justify-between">{label}{selected === action && <Check aria-hidden="true" className="size-3.5 shrink-0 self-center text-muted" strokeWidth={1.5} />}</span>
						<span className="mt-1 block text-[12px] font-normal text-muted">{hint}</span>
					</button>)}</div>
				{mode !== "once" && <button type="button" data-autopilot-discovery="" role="switch" aria-checked={discovery}
					disabled={busy || (!canStart && !discovery)} onClick={() => active ? void change("discovery", !discovery) : setDraft(!discovery)}
					className="mt-2 flex w-full items-center justify-between border-t border-rule px-2.5 pt-3 pb-1 text-ink-2 disabled:opacity-50">
					待办清空后探索新活
					<span aria-hidden="true" className={`inline-flex h-6 w-11 items-center rounded-pill border transition-colors ${discovery ? "border-transparent bg-accent" : "border-edge bg-well"}`}>
						<span style={{ transform: discovery ? "translateX(22px)" : "translateX(4px)" }} className="size-4 rounded-pill bg-sheet shadow-soft transition-transform" />
					</span>
				</button>}
				{active && <button type="button" disabled={busy} data-autopilot-popover-stop="" className="mt-3 flex h-8 w-full items-center justify-center gap-2 rounded-[9px] border border-edge hover:bg-hover" onClick={() => run("stop")}><Square className="size-2.5 fill-current" />{stopLabel}</button>}
			</div>}
		</>
	);
}

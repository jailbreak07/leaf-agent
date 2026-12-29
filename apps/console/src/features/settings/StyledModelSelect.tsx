import { ChevronDown } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { RuntimeMode } from "@/data/active-runtime.ts";

const CUSTOM_MODEL_SENTINEL = "__leaf_custom_model__";
export const dedupeModels = (candidates: readonly (string | null | undefined)[]) => [...new Set(candidates.map(item => typeof item === "string" ? item.trim() : "").filter(Boolean))];

export function StyledModelSelect({ id, settingKey, value, options, runtimeKey, defaultLabel = "跟随默认", disabled, loading, stale, emptyHint, onChange }: {
	id?: string; settingKey: string; value: string; options: readonly string[]; runtimeKey: RuntimeMode; defaultLabel?: string; disabled?: boolean; loading?: boolean; stale?: boolean; emptyHint?: string | null; onChange: (next: string) => void;
}) {
	const [customMode, setCustomMode] = useState(false);
	useEffect(() => { setCustomMode(false); }, [runtimeKey]);
	const selectOptions = useMemo(() => dedupeModels([...options, value]), [options, value]);
	const labelName = settingKey === "model.root" ? "默认模型" : settingKey === "model.tool" ? "轻量工具模型" : "后台与子任务模型";
	return <div className="w-full space-y-1.5">
		<div className="relative w-full">
			<select id={id} data-setting-select={settingKey} value={customMode ? CUSTOM_MODEL_SENTINEL : value} disabled={disabled}
				onChange={(e) => { const next = e.target.value; if (next === CUSTOM_MODEL_SENTINEL) setCustomMode(true); else { setCustomMode(false); onChange(next); } }}
				className="h-9 w-full appearance-none rounded-lg border border-input-edge bg-input-surface pl-3 pr-9 text-caption text-ink shadow-xs transition-colors hover:border-edge focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-60">
				<option value="" className="bg-sheet text-ink">{defaultLabel}</option>
				{selectOptions.map((m) => <option key={m} value={m} className="bg-sheet text-ink">{m === value && !options.includes(m) ? m + "（当前指定）" : m}</option>)}
				<option value={CUSTOM_MODEL_SENTINEL} className="bg-sheet text-ink">自定义模型…</option>
			</select>
			<ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted" aria-hidden="true" />
		</div>
		{customMode && <div className="flex items-center gap-1.5">
			<input type="text" data-setting-custom-model={settingKey} value={value} disabled={disabled} placeholder="输入模型名，例如 sonnet / gpt-6.2-sol" aria-label={`自定义${labelName}`} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
				className="h-8 min-w-0 flex-1 rounded-lg border border-input-edge bg-input-surface px-2.5 text-caption text-ink shadow-xs transition-colors hover:border-edge focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-60" />
			<button type="button" disabled={disabled} data-setting-custom-reset={settingKey} onClick={() => { setCustomMode(false); onChange(""); }} className="inline-flex h-8 shrink-0 items-center px-2 text-caption text-muted hover:text-ink">恢复默认</button>
		</div>}
		{loading && <p data-setting-models-loading={settingKey} className="text-[11px] text-muted">{options.length ? "正在更新模型列表…" : "正在获取可用模型…"}</p>}
		{!loading && stale && <p className="text-caption text-muted">更新失败，暂时显示上次的列表。</p>}
		{!loading && !options.length && <p data-setting-models-warning={emptyHint ? settingKey : undefined} className={`text-caption ${emptyHint ? "text-warn-ink" : "text-muted"}`}>{emptyHint ? `${emptyHint}（仍可跟随默认或自定义模型）` : "未获取到模型列表，可跟随默认或自定义。"}</p>}
	</div>;
}

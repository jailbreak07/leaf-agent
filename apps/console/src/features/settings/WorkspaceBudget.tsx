import { apiFetch } from "@/data/api.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { useLatest } from "@/ui/use-latest.ts";
import { useEffect, useLayoutEffect, useState } from "react";
import { formatCharge, formatPct, formatUsd, subscriptionTokens, type SpendQuotaPayload } from "./spend-types.ts";

const periods = ["daily", "monthly"] as const;
type Period = typeof periods[number];
type Limits = Partial<Record<`${Period}BudgetCents`, number | null>>;
export type BudgetView = NonNullable<SpendQuotaPayload["budget"]> & { usagePending?: boolean };
const labels = { daily: "每日", monthly: "每月" };

function cents(text: string) {
	const value = text.trim();
	if (!value) return null;
	const amount = Math.round(Number(value) * 100);
	if (!/^(?:\d+|\d*\.\d{1,2})$/.test(value) || amount < 1 || amount > 100_000_000) return NaN;
	return amount;
}

const formatLimit = (limitCents: number | null) => (limitCents === null ? "" : (limitCents / 100).toFixed(2));

export function WorkspaceBudget({ budget, fetchImpl, onSaved, onDirtyChange, readOnly = false }: {
	budget: BudgetView | undefined; fetchImpl?: typeof fetch; onSaved: (next: BudgetView) => void; onDirtyChange?: (dirty: boolean) => void; readOnly?: boolean;
}) {
	const [draft, setDraft] = useState<Partial<Record<Period, { base: number | null; text: string }>>>({});
	const [saving, setSaving] = useState(false), [error, setError] = useState(""), [saved, setSaved] = useState(false);
	const dailyLimit = budget?.daily.limitCents ?? null, monthlyLimit = budget?.monthly.limitCents ?? null;
	const limitOf = (key: Period) => (key === "daily" ? dailyLimit : monthlyLimit);
	const activeDraft = (key: Period) => { const entry = draft[key]; return entry && entry.base === limitOf(key) ? entry.text : undefined; };
	const dirtyPeriods = !readOnly && budget ? periods.filter((key) => { const text = activeDraft(key); return text !== undefined && cents(text) !== limitOf(key); }) : [];
	const isDirty = dirtyPeriods.length > 0, onDirtyRef = useLatest(onDirtyChange);
	useEffect(() => {
		setDraft((prev) => {
			let changed = false; const next = { ...prev };
			for (const key of periods) if (next[key] && next[key]!.base !== (key === "daily" ? dailyLimit : monthlyLimit)) { delete next[key]; changed = true; }
			return changed ? next : prev;
		});
		setError("");
	}, [dailyLimit, monthlyLimit]);
	useLayoutEffect(() => { onDirtyRef.current?.(isDirty); }, [isDirty, onDirtyRef]);
	useLayoutEffect(() => () => { onDirtyRef.current?.(false); }, [onDirtyRef]);
	if (!budget) return null;
	const today = budget.subscriptionToday, tokens = subscriptionTokens(today);

	const save = async () => {
		if (readOnly || !dirtyPeriods.length) return;
		const settings: Limits = {};
		for (const key of dirtyPeriods) {
			const value = cents(activeDraft(key)!);
			if (Number.isNaN(value)) {
				setError(`${labels[key]}上限请填 0.01 至 1,000,000 美元，最多两位小数，或留空。`);
				return;
			}
			settings[`${key}BudgetCents`] = value;
		}
		setSaving(true);
		setError("");
		try {
			const res = await apiFetch<{ ok?: boolean; settings?: Limits }>("/api/settings", { method: "PUT", body: { settings }, fetchImpl });
			if (res?.ok === false) throw new Error();
			// Limits are confirmed now. Only monitor/spend knows the current usage and in-flight reservations.
			const limits = { ...settings, ...res?.settings }, next = { ...budget, usagePending: true };
			for (const key of periods) {
				const limit = limits[`${key}BudgetCents`];
				next[key] = { ...budget[key], limitCents: limit === undefined ? budget[key].limitCents : limit, percent: null, warning: false, exceeded: false };
			}
			setDraft({});
			setSaved(true);
			onSaved(next);
		} catch {
			setError("预算保存失败，请检查权限和连接后重试。");
		} finally {
			setSaving(false);
		}
	};

	const committedExceeded = periods.some((k) => budget[k].exceeded && (budget[k].limitCents === null || budget[k].spentCents >= budget[k].limitCents || !(budget[k].inFlightCents && budget[k].inFlightCents > 0))), reservedOnlyBlock = !committedExceeded && periods.some((k) => budget[k].exceeded && (budget[k].inFlightCents ?? 0) > 0);
	return <div data-budget-readonly={readOnly ? "true" : undefined} className="space-y-3 text-caption text-muted">
		{today && (today.estimatedCents > 0 || tokens) && <div className="space-y-1 rounded-sm bg-sheet p-2">
			<p className="font-medium text-ink num-tabular">今日订阅用量{today.estimatedCents > 0 && ` · 等效估值 ≈ ${formatCharge(today.estimatedCents / 100)}`}</p>
			{tokens && <p className="num-tabular">{tokens}</p>}
			<p>订阅用量不计入 API 账单，也不受下方预算限制。</p>
		</div>}
		<p>{readOnly ? "按北京时间自然日、自然月统计。托管模式下预算上限由平台统一管理，仅支持查看。" : "按北京时间自然日、自然月统计。上限仅适用于工作区实付 API 费用，留空保存可取消。"}</p>
		<div data-budget-periods="" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
			{periods.map((key) => {
				const raw = budget[key];
				const spentCents = typeof raw.spentCents === "number" && Number.isFinite(raw.spentCents) ? Math.max(0, raw.spentCents) : 0;
				const inFlight = typeof raw.inFlightCents === "number" && Number.isFinite(raw.inFlightCents) ? Math.max(0, raw.inFlightCents) : 0;
				const limitCents = typeof raw.limitCents === "number" && Number.isFinite(raw.limitCents) && raw.limitCents > 0 ? raw.limitCents : null;
				const percent = typeof raw.percent === "number" && Number.isFinite(raw.percent) ? raw.percent : null;
				const { exceeded, warning } = raw, reservedFull = exceeded && inFlight > 0 && limitCents !== null && spentCents < limitCents;
				const spentPct = limitCents ? Math.max(0, Math.min(spentCents * 100 / limitCents, 100)) : 0, inFlightPct = limitCents ? Math.max(0, Math.min(inFlight * 100 / limitCents, Math.max(0, 100 - spentPct))) : 0;
				return <div key={key} className="space-y-1.5 rounded-sm border border-rule/80 bg-sheet/60 px-3 py-2.5">
					{readOnly ? (
						<div className="flex flex-wrap items-center justify-between gap-2 font-medium text-ink">
							<span>{labels[key]}上限</span>
							<span className="font-mono text-ink-2 num-tabular">{limitCents === null ? "不限额" : formatUsd(limitCents / 100)}</span>
						</div>
					) : (
						<label className="flex flex-wrap items-center justify-between gap-2 font-medium text-ink">
							{labels[key]}上限（美元）
							<input className="h-8 w-28 rounded-sm border border-input-edge bg-sheet px-2 text-right num-tabular" inputMode="decimal"
								placeholder="不限额" disabled={saving} value={activeDraft(key) ?? formatLimit(limitCents)}
								onChange={(e) => { const text = e.target.value; setDraft((prev) => { const next = { ...prev }; if (text === formatLimit(limitCents)) delete next[key]; else next[key] = { base: limitCents, text }; return next; }); setError(""); setSaved(false); }}
								onBlur={() => { const text = activeDraft(key); if (text !== undefined && cents(text) === limitCents) setDraft((prev) => { const next = { ...prev }; delete next[key]; return next; }); }} />
						</label>
					)}
					<div className={exceeded && !reservedFull ? "text-danger-ink" : reservedFull || warning ? "text-warn-ink" : "text-muted"}>
						{key === "daily" ? "今日" : "本月"} API {inFlight > 0 ? `已花 ${formatCharge(spentCents / 100)} + 在途预留 ${formatCharge(inFlight / 100)}` : `已用 ${formatCharge(spentCents / 100)}`} / {limitCents === null ? "不限额" : formatUsd(limitCents / 100)}
						{percent !== null && ` · ${formatPct(percent)}`}{reservedFull ? " · 在途预留占满" : exceeded ? " · 已达上限" : warning ? " · 接近上限" : ""}
					</div>
					{percent !== null && <div className="flex h-1.5 overflow-hidden rounded-pill bg-well">
						{spentPct > 0 && <div className={`h-full ${exceeded || warning ? "bg-meter-low" : "bg-meter"}`} style={{ width: `${spentPct}%` }} />}
						{inFlightPct > 0 && <div className="h-full bg-warn-ink/50" style={{ width: `${inFlightPct}%` }} />}
					</div>}
				</div>;
			})}
		</div>
		{readOnly ? (
			committedExceeded ? <p role="alert" className="text-danger-ink">已暂停新的付费 API 调用，等待周期重置后恢复。</p>
				: reservedOnlyBlock ? <p role="status" className="text-warn-ink">在途预留已占满剩余额度，暂缓新的付费 API 调用，等待进行中请求结算释放后继续。</p>
				: null
		) : (
			<div className="flex flex-wrap items-center justify-between gap-2">
				{budget.usagePending ? <p role="status" className="text-warn-ink">用量待刷新，更新后可查看预算使用情况。</p>
					: committedExceeded ? <p role="alert" className="text-danger-ink">已暂停新的付费 API 调用。提高或清除上限，或等预算重置后重试。</p>
					: reservedOnlyBlock ? <p role="status" className="text-warn-ink">在途预留已占满剩余额度，暂缓新的付费 API 调用。等待进行中请求结算释放，或提高上限后可继续。</p>
					: <p>任一预算用尽后暂停新的付费 API 调用。并行中的请求仍可能产生额外费用。</p>}
				<div className="flex shrink-0 items-center gap-2">
					<Button variant="primary" size="sm" loading={saving} disabled={!isDirty} onClick={save}>保存预算</Button>
					{saved && <span role="status" className="text-ok-ink">预算已保存</span>}
				</div>
			</div>
		)}
		{!readOnly && error && <p role="alert" className="text-danger-ink">{error}</p>}
	</div>;
}

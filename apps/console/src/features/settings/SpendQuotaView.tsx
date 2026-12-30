import { WorkspaceBudget, type BudgetView } from "./WorkspaceBudget.tsx";
import type { WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { COLLABORATOR_ACTOR_LABEL, displayActorName, findActorPrimaryIssue, formatActorContextLabel, formatActorModelLabel, isRootActor } from "@/core/state/actor-label.ts";
import { formatLocalTime } from "@/core/state/relative-time.ts";
import { asRecord, errorMessage, isAbortError } from "@/core/state/utils.ts";
import { formatActiveRuntimeDisplay, normalizeRuntimeMode } from "@/data/active-runtime.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { useMissingIssueSummaries } from "@/data/issue-feeds.ts";
import { syncStore, useActorsMap, useIssuesVersion, type SyncStore } from "@/data/sync-store.ts";
import { useLocalToday } from "@/ui/view-memory.ts";
import { Button } from "@/ui/primitives/Button.tsx";
import { ChevronDown, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { formatCharge, formatCompactTokens, formatPct, formatPoolAmount, SPEND_TIME_WINDOWS, subscriptionTokens, type QuotaPoolItem, type SpendAttributionBucket, type SpendBillingMode, type SpendBreakdownItem, type SpendIssueAttribution, type SpendModelAttribution, type SpendQuotaPayload, type SpendWindow } from "./spend-types.ts";

interface SpendQuotaViewProps { onOpenIssue?: (id: string) => void; onRefresh?: () => void; onBudgetDirtyChange?: (dirty: boolean) => void; timeWindow: SpendWindow; onWindowChange?: (win: SpendWindow) => void; cache?: ColdCache; store?: SyncStore; fetchImpl?: typeof fetch; refreshSeq?: number; managedRuntime?: boolean; }
const SEG_COLORS = ["bg-seg-1", "bg-seg-2", "bg-seg-3", "bg-seg-4", "bg-seg-5"] as const;
const UNLIMITED_POOL_USD = 10_000, COLLAPSED_ROWS = 10, COLLAPSED_ISSUE_ROWS = 8;
const ROLE_ORDER = ["root", "project", "delegate"] as const;
const ROLE_LABELS = { root: "主对话", project: "项目工作线", delegate: "后台协作者" } as const;
const BILLING_BADGES: Record<SpendBillingMode, { label: string; cls: string }> = {
	billed: { label: "实付", cls: "border-rule bg-sheet text-ink-2" }, subscription_estimated: { label: "订阅估算", cls: "border-warn-edge bg-warn-surface text-warn-ink" },
	local_free: { label: "本地免费", cls: "border-ok-edge bg-ok-surface text-ok-ink" }, mixed: { label: "混合", cls: "border-info-edge bg-info-surface text-info-ink" } };
const RAW_DEFAULT_MODEL_NAMES = new Set(["default", "auto", "none", "(default)", "unknown"]);
const clampPct = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0);
const fin = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const safeNum = (v: unknown): number => fin(v) ?? 0;
const bucketActive = (b: SpendAttributionBucket | undefined): b is SpendAttributionBucket => Boolean(b && (safeNum(b.turnCount) > 0 || safeNum(b.billedCostCents) > 0 || safeNum(b.subscriptionEstimatedCents) > 0 || Math.max(0, safeNum(b.inputTokens)) + Math.max(0, safeNum(b.outputTokens)) > 0));
const bucketWeight = (b: SpendAttributionBucket, byTok: boolean) => {
	const w = byTok
		? (Math.max(0, safeNum(b.inputTokens)) + Math.max(0, safeNum(b.outputTokens))) || Math.max(0, safeNum(b.turnCount))
		: Math.max(0, safeNum(b.billedCostCents)) + Math.max(0, safeNum(b.subscriptionEstimatedCents));
	return Number.isFinite(w) ? w : 0;
};
const isPoolUnlimited = (p: QuotaPoolItem) => p.unlimited === true || !(fin(p.limit) !== undefined && p.limit > 0 && p.limit < UNLIMITED_POOL_USD);
type SpendAttributionBucketWithUnknown = SpendAttributionBucket & { pricingUnknownTurnCount?: number };
type NormalizedSpendQuotaPayload = SpendQuotaPayload & { pricingUnknownTurnCount?: number };
const LATEST_BUDGET_CACHE_KEY = "monitor:spend:latest-budget";
const budgetSignature = (budget: SpendQuotaPayload["budget"]) => JSON.stringify(budget ?? null);

function normalizePayload(raw: unknown, timeWindow: SpendWindow): NormalizedSpendQuotaPayload {
	const obj = (asRecord(raw) ?? {}) as Partial<NormalizedSpendQuotaPayload>, rawBb = asRecord(obj.billingBreakdown), rawApi = asRecord(rawBb?.apiBilled), rawSub = asRecord(rawBb?.subscriptionEstimated), rawLocal = asRecord(rawBb?.localFree), rawTok = asRecord(obj.tokens);
	const totalUsd = fin(obj.totalUsd) ?? 0, apiCentsRaw = fin(rawApi?.costCents) ?? fin(obj.billedCostCents), apiUsd = apiCentsRaw !== undefined ? apiCentsRaw / 100 : (fin(rawApi?.usd) ?? fin(obj.billedUsd) ?? totalUsd), apiCents = apiCentsRaw ?? apiUsd * 100;
	const subCentsRaw = fin(rawSub?.estimatedCents) ?? fin(obj.subscriptionEstimatedCents), subUsd = fin(rawSub?.estimatedUsd) ?? fin(obj.subscriptionEstimatedUsd) ?? (subCentsRaw !== undefined ? subCentsRaw / 100 : 0), subCents = subCentsRaw ?? Math.round(subUsd * 100);
	// Older gateways only split out token counts for local models.
	const subUsage = obj.billingMode === "subscription_estimated" && !rawSub?.inputTokens && !rawSub?.outputTokens ? rawTok : rawSub;
	const localTurns = fin(rawLocal?.turnCount) ?? fin(obj.localFreeTurnCount) ?? 0, localIn = fin(rawLocal?.inputTokens) ?? fin(obj.localFreeInputTokens) ?? 0, localOut = fin(rawLocal?.outputTokens) ?? fin(obj.localFreeOutputTokens) ?? 0;
	const pricingUnknownTurns = fin(obj.pricingUnknownTurnCount) ?? 0;
	return {
		budget: obj.budget, window: obj.window ?? timeWindow, totalUsd, billedUsd: apiUsd, billedCostCents: apiCents, dailyAvgUsd: fin(obj.dailyAvgUsd), currency: typeof obj.currency === "string" ? obj.currency : "USD", updatedAt: fin(obj.updatedAt),
		subscriptionEstimatedCents: subCents, subscriptionEstimatedUsd: subUsd, localFreeTurnCount: localTurns, localFreeInputTokens: localIn, localFreeOutputTokens: localOut,
		...(pricingUnknownTurns > 0 ? { pricingUnknownTurnCount: pricingUnknownTurns } : {}),
		billingMode: obj.billingMode,
		billingBreakdown: {
			apiBilled: { costCents: apiCents, usd: apiUsd, turnCount: fin(rawApi?.turnCount) ?? 0 },
			subscriptionEstimated: {
				estimatedCents: subCents, estimatedUsd: subUsd, turnCount: fin(rawSub?.turnCount) ?? 0, inputTokens: fin(subUsage?.inputTokens), outputTokens: fin(subUsage?.outputTokens) },
			localFree: { costCents: 0, usd: 0, turnCount: localTurns, inputTokens: localIn, outputTokens: localOut } },
		cacheHitRate: fin(obj.cacheHitRate), cacheHitPct: fin(obj.cacheHitPct), promptTokens: fin(obj.promptTokens), cacheReadTokens: fin(obj.cacheReadTokens), unlimitedPoolCount: fin(obj.unlimitedPoolCount),
		tokens: rawTok
			? {
					inputTokens: fin(rawTok.inputTokens) ?? 0, uncachedInputTokens: fin(rawTok.uncachedInputTokens), cacheReadTokens: fin(rawTok.cacheReadTokens) ?? 0,
					cacheWriteTokens: fin(rawTok.cacheWriteTokens), outputTokens: fin(rawTok.outputTokens) ?? 0, weightedCacheHitRate: fin(rawTok.weightedCacheHitRate) ?? 0,
					turnCount: fin(rawTok.turnCount) ?? 0 }
			: undefined,
		pools: Array.isArray(obj.pools) ? obj.pools : [], breakdown: Array.isArray(obj.breakdown) ? obj.breakdown : [], destinations: Array.isArray(obj.destinations) ? obj.destinations : [],
		byActor: Array.isArray(obj.byActor) ? obj.byActor : undefined,
		byIssue: Array.isArray(obj.byIssue) ? (obj.byIssue as SpendIssueAttribution[]) : undefined, byRole: obj.byRole && typeof obj.byRole === "object" ? obj.byRole : undefined, byModel: Array.isArray(obj.byModel) ? (obj.byModel as SpendModelAttribution[]) : undefined,
	};
}

function resolveBreakdownView(data: SpendQuotaPayload | null, store: SyncStore, issueTitles?: ReadonlyMap<string, string>): { rows: readonly SpendBreakdownItem[]; modeLabel: string; unit: string } {
	const raw = data?.breakdown ?? [], totalCents = data?.billedCostCents ?? 0;
	if (!data || raw.length > 1 || totalCents <= 0) return { rows: raw, modeLabel: "按对话汇总", unit: "条对话" };
	const charge = (cents: number) => ({ amountUsd: cents / 100, sharePct: cents / totalCents * 100 });
	// SyncStore balances span all time, even when one project covers the window.
	const actors = data.byActor ?? [];
	if (actors.length > 1) {
		const rows = actors.map(({ actorId, billedCostCents }) => ({ id: actorId, label: actorId, ...charge(billedCostCents) }))
			.sort((a, b) => b.amountUsd - a.amountUsd || a.id.localeCompare(b.id));
		return { rows, modeLabel: "按成员汇总", unit: "位成员" };
	}
	const issues = (data.byIssue ?? []).filter((it) => it.billedCostCents > 0);
	if (issues.length > 0) {
		const rows: SpendBreakdownItem[] = issues.map((it) => {
			const title = it.title?.trim() || issueTitles?.get(it.issueId) || store.getIssueById(it.issueId)?.title || store.getOwnerRailItemById(it.issueId)?.title, tokens = (it.inputTokens ?? 0) + (it.outputTokens ?? 0);
			return { id: `issue:${it.issueId}`, label: title ? `${it.issueId} ${title}` : it.issueId, ...charge(it.billedCostCents), ...(tokens > 0 ? { tokens } : {}) };
		});
		const remaining = totalCents - issues.reduce((sum, it) => sum + it.billedCostCents, 0);
		// The gateway sums to six decimal places in cents. Ignore floating-point residue.
		if (remaining >= 0.5e-6) rows.push({ id: "root:other", label: "主对话 / 其他", ...charge(remaining) });
		return { rows: rows.sort((a, b) => b.amountUsd - a.amountUsd), modeLabel: "按工单汇总", unit: "项任务" };
	}
	const roles = ROLE_ORDER.map((k) => [k, data.byRole?.[k]] as const).filter(([, b]) => (b?.billedCostCents ?? 0) > 0);
	if (roles.length > 1) {
		const rows: SpendBreakdownItem[] = roles.map(([k, b]) => { const tokens = (b!.inputTokens ?? 0) + (b!.outputTokens ?? 0); return { id: `role:${k}`, label: ROLE_LABELS[k], ...charge(b!.billedCostCents), ...(tokens > 0 ? { tokens } : {}) }; }).sort((a, b) => b.amountUsd - a.amountUsd);
		return { rows, modeLabel: "按来源汇总", unit: "类来源" };
	}
	return { rows: raw, modeLabel: "按对话汇总", unit: "条对话" };
}

function spendLabel(label: string, id: string, actors: ReadonlyMap<string, WireActor>, issues: ReadonlyMap<string, WireIssueSummary>): string {
	const bareId = id.replace(/^pool-/, ""), actor = actors.get(bareId);
	if (actor) return formatActorContextLabel(actor, isRootActor(actor) ? null : findActorPrimaryIssue(actor, issues));
	if (/^(?:[a-z][a-z0-9._-]*:)?(?:w-)?del-/i.test(bareId)) return "历史协作任务";
	const base = displayActorName(label || bareId, bareId === "root" ? "root" : bareId);
	if (base === COLLABORATOR_ACTOR_LABEL) { const engine = formatActorModelLabel(undefined, bareId); if (engine) return `${engine} 任务`; }
	return /^agent\d+$/i.test(base) ? `已结束的对话 · ${base}` : base;
}

function formatSpendModelLabel(rawName: string): string {
	const t = rawName.trim(), l = t.toLowerCase();
	if (!t || RAW_DEFAULT_MODEL_NAMES.has(l)) return "默认模型";
	if (l.endsWith("/default") || l.endsWith("/auto") || /^(?:claude|codex|agy|antigravity|opencode|devin|kimi|pi)(?:-cli)?$/.test(l)) return formatActiveRuntimeDisplay({ runtimeMode: normalizeRuntimeMode(l.split("/")[0] ?? l), model: t }).displayLabel;
	return t;
}

function inferBillingMode(b: SpendAttributionBucket): SpendBillingMode {
	if (b.billingMode && b.billingMode in BILLING_BADGES) return b.billingMode;
	const hasB = (b.billedCostCents ?? 0) > 0 || (b.billedTurnCount ?? 0) > 0, hasS = (b.subscriptionEstimatedCents ?? 0) > 0 || (b.subscriptionTurnCount ?? 0) > 0, hasL = (b.localFreeTurnCount ?? 0) > 0;
	return (hasB ? 1 : 0) + (hasS ? 1 : 0) + (hasL ? 1 : 0) > 1 ? "mixed" : hasL ? "local_free" : hasS ? "subscription_estimated" : "billed";
}

function formatBucketCost(b: SpendAttributionBucketWithUnknown): string {
	const billed = Math.max(0, safeNum(b.billedCostCents)), sub = Math.max(0, safeNum(b.subscriptionEstimatedCents)), unknown = Math.max(0, Math.round(safeNum(b.pricingUnknownTurnCount)));
	if (billed > 0 && sub > 0) return `实付 ${formatCharge(billed / 100)} · 订阅 ≈${formatCharge(sub / 100)}`;
	return billed > 0 ? formatCharge(billed / 100) : sub > 0 ? `≈ ${formatCharge(sub / 100)}` : safeNum(b.localFreeTurnCount) > 0 || b.billingMode === "local_free" ? "免费 $0.00" : unknown > 0 ? "未知单价" : "$0.00";
}

function formatBucketSub(b: SpendAttributionBucketWithUnknown): string {
	const inputTok = Math.max(0, safeNum(b.inputTokens)), outputTok = Math.max(0, safeNum(b.outputTokens)), tok = inputTok + outputTok;
	const turns = Math.max(0, Math.round(safeNum(b.turnCount))), unknown = Math.max(0, Math.round(safeNum(b.pricingUnknownTurnCount)));
	const cacheRate = fin(b.weightedCacheHitRate), parts: string[] = [];
	if (turns > 0) parts.push(`${turns.toLocaleString("en-US")} 轮`);
	if (unknown > 0) parts.push(`含 ${unknown.toLocaleString("en-US")} 轮未知单价`);
	if (tok > 0) parts.push(`${formatCompactTokens(tok)} tokens`);
	if (inputTok > 0 && cacheRate !== undefined) parts.push(`缓存 ${formatPct(cacheRate * 100)}`);
	return parts.join(" · ");
}

const MeterBar = ({ pct, barClass, heightClass = "h-1.5" }: { pct: number; barClass: string; heightClass?: string }) => (
	<span className={`block ${heightClass} w-full overflow-hidden rounded-pill bg-sheet`} aria-hidden="true"><span className={`block h-full rounded-pill ${barClass}`} style={{ width: `${Math.max(pct > 0 ? 1.5 : 0, pct)}%` }} /></span>
);
const SummaryTile = ({ id, title, badge, badgeCls, value, sub, valueAttr }: { id: string; title: string; badge?: string; badgeCls?: string; value: string; sub: string; valueAttr?: Record<`data-${string}`, string> }) => (
	<div data-billing-tile={id} className="flex min-w-0 flex-col gap-1 rounded-lg border border-rule bg-well/35 px-3.5 py-3">
		<div className="flex min-w-0 flex-wrap items-center justify-between gap-2"><span className="[overflow-wrap:anywhere] text-caption font-medium text-muted">{title}</span>{badge && <span className={`shrink-0 rounded-pill border px-1.5 py-0.5 text-caption leading-none whitespace-nowrap ${badgeCls ?? "border-rule bg-sheet text-muted"}`}>{badge}</span>}</div>
		<span className="[overflow-wrap:anywhere] font-mono text-title font-semibold text-ink num-tabular" {...valueAttr}>{value}</span>
		<span className="[overflow-wrap:anywhere] text-caption text-faint num-tabular" title={sub}>{sub}</span>
	</div>
);
const SpendSubCard = ({ title, aside, children, className = "", ...rest }: { title: string; aside?: ReactNode; children: ReactNode; className?: string } & Record<`data-${string}`, string>) => (
	<div className={["flex min-w-0 flex-col gap-3 rounded-lg border border-rule bg-well/35 p-4", className].filter(Boolean).join(" ")} {...rest}><div className="flex min-h-6 flex-wrap items-baseline justify-between gap-2"><h3 className="[overflow-wrap:anywhere] text-meta font-semibold text-ink">{title}</h3>{aside}</div>{children}</div>
);
const ExpandToggle = ({ open, label, onClick, dataAttr }: { open: boolean; label: string; onClick: () => void; dataAttr: Record<`data-${string}`, string> }) => (
	<button
		type="button" onClick={onClick}
		className="mt-1 flex h-8 w-full items-center justify-center gap-1 rounded-sm border border-rule bg-sheet text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-ink"
		{...dataAttr}><span>{label}</span><ChevronDown className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
	</button>
);

function SpendRow({ onOpen, children, ...attr }: { onOpen?: () => void; children: ReactNode } & Record<`data-${string}`, string>) {
	return <li className="min-w-0 space-y-1" {...attr}>
		{onOpen ? <button type="button" className="block w-full space-y-1 rounded-sm text-left hover:bg-hover focus-visible:bg-hover" onClick={onOpen}>{children}</button> : children}
	</li>;
}

const AttributionList = ({ rows, onOpenIssue, monoLabel, barHeight = "h-1.5", fixedBarClass }: { rows: readonly { key: string; attr: Record<`data-${string}`, string>; label: string; title?: string; bucket: SpendAttributionBucket }[]; onOpenIssue?: (id: string) => void; monoLabel?: boolean; barHeight?: string; fixedBarClass?: string }) => {
	const byTok = rows.every((r) => Math.max(0, safeNum(r.bucket.billedCostCents)) + Math.max(0, safeNum(r.bucket.subscriptionEstimatedCents)) === 0);
	const maxW = Math.max(1, ...rows.map((r) => bucketWeight(r.bucket, byTok)));
	return <ul className="space-y-2.5">
		{rows.map((r, idx) => {
			const meta = BILLING_BADGES[inferBillingMode(r.bucket)], sub = formatBucketSub(r.bucket);
			return <SpendRow key={r.key} onOpen={onOpenIssue && (() => onOpenIssue(r.key))} {...r.attr}>
				<span className="flex min-w-0 items-start justify-between gap-2 text-caption">
					<span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${monoLabel ? "font-mono text-ink" : "font-medium text-ink"}`} title={r.title ?? r.label}>{r.label}</span>
					<span className="flex max-w-[60%] shrink-0 flex-wrap items-center justify-end gap-1.5 text-right">
						<span className={`shrink-0 rounded-pill border px-1.5 py-0.5 text-caption leading-none font-medium whitespace-nowrap ${meta.cls}`}>{meta.label}</span>
						<span className="[overflow-wrap:anywhere] font-mono text-ink-2 num-tabular">{formatBucketCost(r.bucket)}</span>
					</span>
				</span>
				<MeterBar pct={clampPct((bucketWeight(r.bucket, byTok) / maxW) * 100)} barClass={fixedBarClass ?? SEG_COLORS[idx % SEG_COLORS.length]!} heightClass={barHeight} />
				{sub && <span className="block text-right text-caption text-faint num-tabular">{sub}</span>}
			</SpendRow>;
		})}
	</ul>;
};

export function SpendQuotaView({ onOpenIssue, onRefresh, onBudgetDirtyChange, timeWindow, onWindowChange, cache = coldCache, store = syncStore, fetchImpl, refreshSeq = 0, managedRuntime = false }: SpendQuotaViewProps) {
	const actorsMap = useActorsMap(store);
	useIssuesVersion(store);
	const [entry, setEntry] = useState<{ window: SpendWindow; payload: NormalizedSpendQuotaPayload } | null>(() => { const c = cache.peek<SpendQuotaPayload>(`monitor:spend:${timeWindow}`); return c ? { window: timeWindow, payload: normalizePayload(c, timeWindow) } : null; });
	const [latestBudget, setLatestBudget] = useState<BudgetView | undefined>(() => cache.peek<BudgetView>(LATEST_BUDGET_CACHE_KEY) ?? entry?.payload.budget);
	const [loading, setLoading] = useState(entry === null), [error, setError] = useState<string | null>(null), [reloadSeq, setReloadSeq] = useState(0), [showAllRows, setShowAllRows] = useState(false), [showAllIssues, setShowAllIssues] = useState(false);
	const bypassWindowRef = useRef<SpendWindow | null>(null), revalidateOnMountRef = useRef(true);
	const triggerRefresh = () => { onRefresh?.(); bypassWindowRef.current = timeWindow; setReloadSeq((n) => n + 1); };
	useEffect(() => { if (refreshSeq > 0) { bypassWindowRef.current = timeWindow; setReloadSeq((n) => n + 1); } }, [refreshSeq]);
	useEffect(() => {
		const controller = new AbortController(), key = `monitor:spend:${timeWindow}`, bypass = bypassWindowRef.current === timeWindow, revalidateOnMount = revalidateOnMountRef.current;
		revalidateOnMountRef.current = false;
		if (!bypass) bypassWindowRef.current = null;
		const cached = !bypass ? cache.peek<SpendQuotaPayload>(key) : undefined, sharedBudget = cache.peek<BudgetView>(LATEST_BUDGET_CACHE_KEY);
		const budgetStale = Boolean(cached && sharedBudget && budgetSignature(cached.budget) !== budgetSignature(sharedBudget));
		if (cached && !budgetStale && !revalidateOnMount) {
			const normalized = normalizePayload(cached, timeWindow);
			setEntry({ window: timeWindow, payload: normalized });
			if (sharedBudget ?? normalized.budget) setLatestBudget(sharedBudget ?? normalized.budget);
			setLoading(false); setError(null);
			return () => controller.abort();
		}
		if (cached && !bypass) setEntry({ window: timeWindow, payload: normalizePayload(cached, timeWindow) });
		else if (!bypass) setEntry((prev) => (prev?.window === timeWindow ? prev : null));
		setLoading(true); setError(null);
		cache.fetchJson<SpendQuotaPayload>(key, `/api/monitor/spend?window=${encodeURIComponent(timeWindow)}`, { signal: controller.signal, bypassCache: bypass, revalidate: Boolean(cached && !bypass), fetchImpl })
			.then((res) => {
				if (controller.signal.aborted) return;
				if (bypassWindowRef.current === timeWindow) bypassWindowRef.current = null;
				const normalized = normalizePayload(res, timeWindow);
				if (normalized.budget) {
					const nextSig = budgetSignature(normalized.budget);
					cache.set(LATEST_BUDGET_CACHE_KEY, normalized.budget);
					setLatestBudget(normalized.budget);
					for (const win of SPEND_TIME_WINDOWS) {
						if (win.id === timeWindow) continue;
						const otherKey = `monitor:spend:${win.id}`, other = cache.peek<SpendQuotaPayload>(otherKey);
						if (other && budgetSignature(other.budget) !== nextSig) cache.invalidate(otherKey);
					}
				}
				setEntry({ window: timeWindow, payload: normalized }); setLoading(false);
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted && !isAbortError(err)) {
					if (bypassWindowRef.current === timeWindow) bypassWindowRef.current = null;
					setError(errorMessage(err, "加载额度与花费失败")); setLoading(false);
				}
			});
		return () => controller.abort();
	}, [cache, timeWindow, reloadSeq, fetchImpl]);

	const data = entry?.window === timeWindow ? entry.payload : null, updatedLabel = formatLocalTime(data?.updatedAt, useLocalToday()),
		activeBudget: BudgetView | undefined = latestBudget ?? data?.budget, inFlightCents = activeBudget?.usagePending ? 0 : Math.max(0, activeBudget?.daily.inFlightCents ?? 0),
		winLabel = SPEND_TIME_WINDOWS.find((w) => w.id === timeWindow)?.label ?? timeWindow, breakdownTitle = timeWindow === "all" ? "实付明细 · 全部时间" : `实付明细 · 近 ${winLabel}`;
	const bb = data?.billingBreakdown,
		apiUsd = bb?.apiBilled.usd ?? data?.totalUsd ?? 0, apiTurns = bb?.apiBilled.turnCount ?? 0, pricingUnknownTurns = Math.max(0, Math.round(data?.pricingUnknownTurnCount ?? 0)),
		subUsd = bb?.subscriptionEstimated.estimatedUsd ?? 0, subTurns = bb?.subscriptionEstimated.turnCount ?? 0, localTurns = bb?.localFree.turnCount ?? 0,
		localTokens = (bb?.localFree.inputTokens ?? 0) + (bb?.localFree.outputTokens ?? 0);
	const subTokens = subscriptionTokens(bb?.subscriptionEstimated);
	const subDetail = [subTurns > 0 ? `${subTurns.toLocaleString("en-US")} 轮` : "", subTokens].filter(Boolean).join(" · ");
	const pricingUnknownNote = pricingUnknownTurns > 0 ? `含 ${pricingUnknownTurns.toLocaleString("en-US")} 轮未知单价（未计入金额）` : null;
	const promptTok = Math.max(0, safeNum(data?.promptTokens ?? data?.tokens?.inputTokens)), cacheReadTok = Math.max(0, safeNum(data?.cacheReadTokens ?? data?.tokens?.cacheReadTokens));
	const cachePct = fin(data?.cacheHitPct) ?? (fin(data?.cacheHitRate) !== undefined ? data!.cacheHitRate! * 100 : data?.tokens && safeNum(data.tokens.inputTokens) > 0 && fin(data.tokens.weightedCacheHitRate) !== undefined ? data.tokens.weightedCacheHitRate * 100 : undefined);
	const limitedPools = (data?.pools ?? []).filter((p) => !isPoolUnlimited(p)), unlimitedCount = Math.max((data?.pools.length ?? 0) - limitedPools.length, safeNum(data?.unlimitedPoolCount));
	const issueRows = useMemo(() => (data?.byIssue ?? []).filter(bucketActive), [data?.byIssue]);
	const issueIds = useMemo(() => new Set(issueRows.map((it) => it.issueId)), [issueRows]);
	const payloadIssueIds = useMemo(() => new Set(issueRows.filter((it) => it.title?.trim()).map((it) => it.issueId)), [issueRows]);
	const missingIssueSummaries = useMissingIssueSummaries(issueIds, payloadIssueIds, store, { cache, fetchImpl });
	const issueTitles = useMemo(() => {
		const titles = new Map<string, string>();
		for (const it of issueRows) if (it.title?.trim()) titles.set(it.issueId, it.title.trim());
		for (const it of missingIssueSummaries.items) if (it.title?.trim()) titles.set(it.id, it.title.trim());
		return titles;
	}, [issueRows, missingIssueSummaries.items]);
	const issueTitle = (issueId: string): string | undefined => issueTitles.get(issueId) || store.getIssueById(issueId)?.title || store.getOwnerRailItemById(issueId)?.title;
	const breakdownView = resolveBreakdownView(data, store, issueTitles), allRows = breakdownView.rows, visibleRows = showAllRows ? allRows : allRows.slice(0, COLLAPSED_ROWS), maxRow = Math.max(0, ...allRows.map((r) => Math.max(0, safeNum(r.amountUsd)))) || 1;
	const visibleIssues = showAllIssues ? issueRows : issueRows.slice(0, COLLAPSED_ISSUE_ROWS);
	const roleItems = ROLE_ORDER.map((role) => ({ role, bucket: data?.byRole?.[role] })).filter((r): r is { role: (typeof ROLE_ORDER)[number]; bucket: SpendAttributionBucket } => bucketActive(r.bucket));
	const roleByTok = roleItems.every((r) => (r.bucket.billedCostCents ?? 0) + (r.bucket.subscriptionEstimatedCents ?? 0) === 0);
	const sortedRoles = [...roleItems].sort((a, b) => bucketWeight(b.bucket, roleByTok) - bucketWeight(a.bucket, roleByTok));
	const modelRows = (data?.byModel ?? []).filter(bucketActive);

	return (
		<div data-spend-quota-view="" data-window={timeWindow} className="flex min-w-0 flex-col gap-4">
			<div data-touch-compact="" className="flex flex-wrap items-center justify-between gap-2">
				<div role="group" aria-label="时间范围" className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-sm bg-segment-track p-0.5">
					{SPEND_TIME_WINDOWS.map((win) =>
						<button
							key={win.id} type="button" data-time-window={win.id} aria-pressed={timeWindow === win.id} onClick={() => onWindowChange?.(win.id)}
							className={[
								"inline-flex h-7 shrink-0 items-center rounded-[5px] px-3 text-caption font-medium whitespace-nowrap transition-colors num-tabular max-md:h-9 max-md:px-3.5 max-md:text-meta",
								timeWindow === win.id ? "bg-segment-on text-ink" : "text-muted hover:text-ink"
							].join(" ")}>{win.label}
						</button>)}
				</div>
				<div className="flex items-center gap-2 text-caption text-muted num-tabular">{updatedLabel && <span>更新于 {updatedLabel}</span>}<Button size="sm" variant="ghost" loading={loading} data-monitor-refresh="" onClick={triggerRefresh} className="max-md:h-9"><RefreshCw className="size-3.5" aria-hidden="true" /><span>刷新</span></Button></div>
			</div>
			{error && <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-danger-edge bg-danger-surface px-4 py-3 text-meta text-danger-ink"><span>{latestBudget?.usagePending ? "预算已保存，暂时无法刷新花费明细。" : error}</span><Button size="sm" variant="secondary" onClick={triggerRefresh}>重试</Button></div>}
			<div data-spend-billing-summary="" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
				<SummaryTile
					id="api" title="实付 API 费用" badge="实际账单" value={data ? formatCharge(apiUsd) : "--"}
					sub={
						data
							? [
									apiTurns > 0 ? `${apiTurns.toLocaleString("en-US")} 轮` : null, pricingUnknownNote, inFlightCents > 0 ? `在途预留 ${formatCharge(inFlightCents / 100)}` : null,
									(timeWindow === "7d" || timeWindow === "30d") && data.dailyAvgUsd !== undefined ? `日均 ${formatCharge(data.dailyAvgUsd)}` : null
								].filter(Boolean).join(" · ") || "按 API 实际扣费"
							: "—"} />
				<SummaryTile id="subscription" title="订阅等效估值" badge="不计入 API 账单" badgeCls="border-warn-edge bg-warn-surface text-warn-ink"
					value={data ? (subUsd > 0 ? `≈ ${formatCharge(subUsd)}` : subDetail ? "暂无估值" : "$0.00") : "--"}
					sub={data ? subDetail || (subUsd > 0 ? "固定订阅参考" : "暂无订阅制调用") : "—"} />
				<SummaryTile id="local" title="本地免费模型" badge="零费用" badgeCls="border-ok-edge bg-ok-surface text-ok-ink" value={data ? "$0.00" : "--"} sub={data ? (localTurns > 0 ? `${localTurns.toLocaleString("en-US")} 轮 · ${formatCompactTokens(localTokens)} tokens` : "暂无本地模型调用") : "—"} />
				<SummaryTile id="cache" title="缓存命中率" value={data && cachePct !== undefined ? formatPct(cachePct) : "--"} valueAttr={{ "data-spend-cache-rate": "" }} sub={data && promptTok > 0 ? `命中 ${formatCompactTokens(cacheReadTok)} / ${formatCompactTokens(promptTok)}` : "暂无缓存统计"} />
			</div>
			<div data-spend-grid="" className="grid items-start gap-3.5 grid-cols-[repeat(auto-fit,minmax(min(100%,23rem),1fr))]">
				<SpendSubCard data-spend-breakdown="" title={breakdownTitle} aside={<span data-spend-total="" className="[overflow-wrap:anywhere] font-mono text-title font-semibold text-ink num-tabular">{data ? formatCharge(apiUsd) : "--"}</span>}>
					<div className="flex flex-wrap items-center justify-between gap-2 text-caption text-muted num-tabular">
						{data && allRows.length === 0 ?
							<>{(timeWindow === "7d" || timeWindow === "30d") && data.dailyAvgUsd !== undefined && <span>日均 {formatCharge(data.dailyAvgUsd)}</span>}<span>产生实付费用的对话 0 条</span></>
						:
							<>
								<span>{(timeWindow === "7d" || timeWindow === "30d") && data?.dailyAvgUsd !== undefined ? `日均 ${formatCharge(data.dailyAvgUsd)}` : breakdownView.modeLabel}</span>
								{data && <span>{allRows.length} {breakdownView.unit}</span>}
							</>}
					</div>
					{loading && !data ? <p className="text-caption text-muted">正在加载花费明细…</p> : error && !data ? <p className="text-caption text-faint">暂无法加载花费明细</p> : !data || allRows.length === 0 ? (
						pricingUnknownNote ? <p data-spend-unknown-pricing-note="" className="text-caption text-warn-ink">{pricingUnknownNote}</p>
							: <p className="text-caption text-faint">{subTurns > 0 || localTurns > 0 ? "该时间范围内无实付 API 费用（用量来自订阅或本地免费模型）" : "该时间范围内暂无花费"}</p>
					) : <>
						<ul className="space-y-2.5">
							{visibleRows.map((row) => {
								const issueId = row.id.startsWith("issue:") ? row.id.slice(6) : null;
								const label = issueId || row.id.startsWith("role:") || row.id === "root:other" ? row.label : spendLabel(row.label, row.id, actorsMap, store.issues);
								return <SpendRow key={row.id} data-spend-breakdown-row={row.id} onOpen={issueId && onOpenIssue ? () => onOpenIssue(issueId) : undefined}>
									<span className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 text-caption">
										<span className="min-w-0 flex-1 [overflow-wrap:anywhere] text-ink" title={label}>{label}</span>
										<span className="[overflow-wrap:anywhere] font-mono text-ink-2 num-tabular">
											{formatCharge(row.amountUsd)}{fin(row.tokens) !== undefined && row.tokens! > 0 ? ` · ${formatCompactTokens(row.tokens!)}` : ""}
											{row.sharePct !== undefined ? <span className="text-faint"> · {formatPct(row.sharePct)}</span> : null}
										</span>
									</span>
									<MeterBar pct={clampPct((safeNum(row.amountUsd) / maxRow) * 100)} barClass="bg-accent/70" heightClass="h-1" />
								</SpendRow>;
							})}
						</ul>
						{allRows.length > COLLAPSED_ROWS && <ExpandToggle open={showAllRows} label={showAllRows ? "收起明细" : `展开其余 ${allRows.length - visibleRows.length} 项`} onClick={() => setShowAllRows((v) => !v)} dataAttr={{ "data-spend-expand-rows": "" }} />}
					</>}
				</SpendSubCard>
				<SpendSubCard data-spend-models="" title="按模型" aside={<span className="shrink-0 text-caption text-muted num-tabular">{data ? `${modelRows.length > 0 ? modelRows.length : data.destinations.length} 个模型` : "--"}</span>}>
					{!data || (modelRows.length === 0 && data.destinations.length === 0) ? <p className="text-caption text-faint">{loading ? "正在加载…" : "暂无模型用量"}</p> : modelRows.length > 0 ?
						<AttributionList monoLabel rows={modelRows.map((m) => ({ key: m.id, attr: { "data-spend-destination": m.id }, label: formatSpendModelLabel(m.name), title: m.name, bucket: m }))} /> :
						<ul className="space-y-2.5">
							{data.destinations.map((dest, idx) => <li key={dest.id} data-spend-destination={dest.id} className="min-w-0 space-y-1">
								<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 text-caption">
									<span className="min-w-0 [overflow-wrap:anywhere] font-mono text-ink" title={dest.name}>{formatSpendModelLabel(dest.name)}</span>
									<span className="[overflow-wrap:anywhere] font-mono text-muted num-tabular">{formatCharge(dest.amountUsd)} · {formatPct(dest.sharePct)}</span>
								</div>
								<MeterBar pct={clampPct(dest.sharePct)} barClass={SEG_COLORS[idx % SEG_COLORS.length]!} />
								{fin(dest.runs) !== undefined && dest.runs! > 0 && <div className="text-right text-caption text-faint num-tabular">{Math.round(dest.runs!).toLocaleString("en-US")} 次调用</div>}
							</li>)}
						</ul>}
				</SpendSubCard>
				{issueRows.length > 0 && <SpendSubCard data-spend-by-issue="" className={sortedRoles.length === 0 ? "col-span-full" : ""} title="按工单归因" aside={<span className="shrink-0 text-caption text-muted num-tabular">{issueRows.length} 项工单</span>}>
					<AttributionList onOpenIssue={onOpenIssue} barHeight="h-1" fixedBarClass="bg-seg-1" rows={visibleIssues.map((it) => { const title = issueTitle(it.issueId); return { key: it.issueId, attr: { "data-spend-issue-row": it.issueId }, label: title ? `${it.issueId} ${title}` : it.issueId, bucket: it }; })} />
					{issueRows.length > COLLAPSED_ISSUE_ROWS && <ExpandToggle open={showAllIssues} label={showAllIssues ? "收起工单" : `展开其余 ${issueRows.length - visibleIssues.length} 项`} onClick={() => setShowAllIssues((v) => !v)} dataAttr={{ "data-spend-expand-issues": "" }} />}
				</SpendSubCard>}
				{sortedRoles.length > 0 &&
					<SpendSubCard
						data-spend-by-role="" className={issueRows.length === 0 ? "col-span-full" : ""} title="按角色分布"
						aside={<span className="shrink-0 text-caption text-muted num-tabular">{sortedRoles.length} 类角色</span>}>
						<AttributionList rows={sortedRoles.map(({ role, bucket }) => ({ key: role, attr: { "data-spend-role-row": role }, label: ROLE_LABELS[role], bucket }))} />
					</SpendSubCard>}
				<SpendSubCard data-spend-pools="" className="col-span-full" title="额度与预算上限">
					<WorkspaceBudget budget={activeBudget} readOnly={managedRuntime} fetchImpl={fetchImpl} onDirtyChange={managedRuntime ? undefined : onBudgetDirtyChange} onSaved={(next) => {
						for (const win of SPEND_TIME_WINDOWS) cache.invalidate(`monitor:spend:${win.id}`);
						cache.set(LATEST_BUDGET_CACHE_KEY, next);
						setLatestBudget(next);
						triggerRefresh();
					}} />
					{limitedPools.length === 0 ? <p data-spend-budget-notice="" className="text-caption text-muted">{data ? (unlimitedCount > 0 ? `${unlimitedCount} 个工作线未设置预算上限` : "工作线未设置预算上限") : loading ? "正在加载…" : "暂无额度数据"}</p> :
						<ul className="space-y-3">
							{limitedPools.map((pool) => {
								const used = Math.max(0, safeNum(pool.used)), limit = safeNum(pool.limit), rawPct = limit > 0 ? (used / limit) * 100 : 0, pct = clampPct(rawPct), high = pct >= 90, label = spendLabel(pool.name, pool.id, actorsMap, store.issues);
								return <li key={pool.id} data-quota-pool={pool.id} className="min-w-0 space-y-1">
									<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 text-caption"><span className="[overflow-wrap:anywhere] font-medium text-ink" title={label}>{label}</span><span className={`[overflow-wrap:anywhere] font-mono num-tabular ${high ? "font-semibold text-danger-ink" : "text-muted"}`}>{formatPct(rawPct)}</span></div>
									<MeterBar pct={pct} barClass={high ? "bg-meter-low" : "bg-meter"} />
									<div className="[overflow-wrap:anywhere] font-mono text-caption text-faint num-tabular">{formatPoolAmount(used, pool.unit)} / {formatPoolAmount(limit, pool.unit)}{pool.resetAt ? ` · 重置 ${pool.resetAt}` : ""}</div>
								</li>;
							})}
							{unlimitedCount > 0 && <li className="text-caption text-faint">另有 {unlimitedCount} 个工作线未设置有效上限（只读）</li>}
						</ul>}
				</SpendSubCard>
			</div>
		</div>
	);
}

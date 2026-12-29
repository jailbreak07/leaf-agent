import type { SpendWindow } from "@/core/state/app-route.ts";
export type { SpendWindow };
export type SpendBillingMode = "billed" | "subscription_estimated" | "local_free" | "mixed";
export interface QuotaPoolItem { id: string; name: string; provider?: string; used: number; limit: number; unit?: string; resetAt?: string; unlimited?: boolean; budgetCents?: number | null; }
export interface SpendBreakdownItem { id: string; label: string; amountUsd: number; tokens?: number; sharePct?: number; }
interface SpendDestinationItem { id: string; name: string; amountUsd: number; sharePct: number; runs?: number; }
export interface SpendAttributionBucket {
	billedCostCents: number; subscriptionEstimatedCents?: number; estimatedEquivalentCents?: number; billingMode?: SpendBillingMode;
	billedTurnCount?: number; subscriptionTurnCount?: number; localFreeTurnCount?: number; localFreeInputTokens?: number; localFreeOutputTokens?: number;
	inputTokens?: number; uncachedInputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens?: number; turnCount?: number; weightedCacheHitRate?: number;
}
export interface SpendIssueAttribution extends SpendAttributionBucket { issueId: string; title?: string; }
export interface SpendModelAttribution extends SpendAttributionBucket { id: string; name: string; }
interface SubscriptionUsage { estimatedCents: number; inputTokens?: number; outputTokens?: number; }
interface SpendBillingBreakdown { apiBilled: { costCents: number; usd: number; turnCount: number }; subscriptionEstimated: SubscriptionUsage & { estimatedUsd: number; turnCount: number }; localFree: { costCents: number; usd: number; turnCount: number; inputTokens: number; outputTokens: number }; }
interface SpendTokensSummary { inputTokens: number; uncachedInputTokens?: number; cacheReadTokens: number; cacheWriteTokens?: number; outputTokens: number; weightedCacheHitRate: number; turnCount: number; }
export interface SpendQuotaPayload {
	budget?: Record<"daily" | "monthly", { spentCents: number; inFlightCents?: number; effectiveCents?: number; limitCents: number | null; percent: number | null; exceeded: boolean; warning: boolean }> & { subscriptionToday?: SubscriptionUsage };
	window: SpendWindow; totalUsd: number; billedUsd?: number; billedCostCents?: number; dailyAvgUsd?: number; currency?: string; updatedAt?: number;
	subscriptionEstimatedCents?: number; subscriptionEstimatedUsd?: number; localFreeTurnCount?: number; localFreeInputTokens?: number; localFreeOutputTokens?: number;
	billingMode?: SpendBillingMode; billingBreakdown?: SpendBillingBreakdown; cacheHitRate?: number; cacheHitPct?: number; promptTokens?: number; cacheReadTokens?: number; tokens?: SpendTokensSummary; unlimitedPoolCount?: number;
	byActor?: readonly { actorId: string; billedCostCents: number }[];
	pools: readonly QuotaPoolItem[]; breakdown: readonly SpendBreakdownItem[]; destinations: readonly SpendDestinationItem[];
	byIssue?: readonly SpendIssueAttribution[]; byRole?: Partial<Record<"root" | "project" | "delegate" | "dream", SpendAttributionBucket>>; byModel?: readonly SpendModelAttribution[];
}
export const SPEND_TIME_WINDOWS: readonly { id: SpendWindow; label: string }[] = [{ id: "24h", label: "24 小时" }, { id: "7d", label: "7 天" }, { id: "30d", label: "30 天" }, { id: "all", label: "全部" }];
export const formatUsd = (v: number): string => (Number.isFinite(v) ? `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "$0.00");
export const formatCharge = (usd: number): string => {
	const abs = Number.isFinite(usd) ? Math.abs(usd) : 0, sign = usd < 0 ? "-" : "";
	return abs > 0 && abs < 0.01 ? `${sign}$${abs.toLocaleString("en-US", { maximumFractionDigits: 8 })}` : abs >= 0.01 && abs < 1 && Math.abs(abs * 100 - Math.round(abs * 100)) >= 0.005 ? `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}` : formatUsd(usd);
};
export const formatCompactTokens = (v: number): string => (!Number.isFinite(v) || v <= 0 ? "0" : v >= 1_000_000 ? `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M` : v >= 1_000 ? `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}k` : String(Math.round(v)));
export function formatPoolAmount(v: number, unit?: string): string {
	if (!Number.isFinite(v)) return "0";
	const u = (unit ?? "USD").trim().toUpperCase();
	if (u === "USD" || u === "$") return Math.abs(v) >= 1000 && Number.isInteger(v) ? `$${v.toLocaleString("en-US")}` : formatCharge(v);
	return u === "TOKENS" || u === "TOKEN" ? `${formatCompactTokens(v)} tokens` : `${v.toLocaleString("en-US")} ${unit ?? ""}`.trim();
}
export const formatPct = (v: number): string => (!Number.isFinite(v) || v <= 0 ? "0%" : v < 1 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`);

export function subscriptionTokens(usage?: SubscriptionUsage): string {
	if (!usage || !(usage.inputTokens || usage.outputTokens)) return "";
	return `输入 ${formatCompactTokens(usage.inputTokens ?? 0)} · 输出 ${formatCompactTokens(usage.outputTokens ?? 0)} Token`;
}

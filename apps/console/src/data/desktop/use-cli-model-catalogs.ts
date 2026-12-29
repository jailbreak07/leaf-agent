import { cliSubscriptionBlock, formatCliUsage } from "@leaf/platform/onboarding-concurrency";
import { useEffect, useRef, useState } from "react";
import type { CliModelOption, CliModelsProbeResult } from "./contracts.ts";
import { fetchCliModelsFromGateway } from "./gateway-onboarding-client.ts";

export interface CliCatalogState {
	status?: "订阅已过期" | "当前额度已用尽" | "已就绪" | "需登录" | "未安装" | "不支持";
	checkedAt?: number;
	usage?: string;
	detail?: string;
	models: string[];
	entries: CliModelOption[];
	defaultModel: string | null;
	loading: boolean;
	stale?: boolean;
}

const empty: CliCatalogState = { models: [], entries: [], defaultModel: null, loading: false };
const fetcherIds = new WeakMap<object, number>();
let nextFetcherId = 1;
const fetcherId = (fetchImpl: typeof fetch): number => {
	const key = fetchImpl as unknown as object;
	let id = fetcherIds.get(key);
	if (!id) { id = nextFetcherId++; fetcherIds.set(key, id); }
	return id;
};
const warmCatalogs = new Map<string, CliCatalogState>();
const warmKey = (fetchImpl: typeof fetch, urlFor: (path: string) => string, workspaceDir: string, cliId: string): string =>
	`${fetcherId(fetchImpl)}|${urlFor("/api/onboarding/cli-models")}|${workspaceDir}|${cliId}`;
function readWarmCatalogs(ids: readonly string[], fetchImpl: typeof fetch, urlFor: (path: string) => string, workspaceDir: string): Record<string, CliCatalogState> {
	const out: Record<string, CliCatalogState> = {};
	for (const cliId of ids) {
		const cached = warmCatalogs.get(warmKey(fetchImpl, urlFor, workspaceDir, cliId));
		if (cached) out[cliId] = { ...cached, models: [...cached.models], entries: [...cached.entries] };
	}
	return out;
}

function catalog(result: CliModelsProbeResult | null, previous: CliCatalogState, preview: boolean): CliCatalogState {
	const status = result?.installationState === "not_found" ? "未安装" : result?.installationState === "unsupported" ? "不支持"
		: result?.authState === "unauthenticated" ? "需登录" : result?.authState === "authenticated" ? cliSubscriptionBlock(result) ?? "已就绪" : undefined;
	if (status === "未安装" || status === "不支持" || status === "需登录") return { ...empty, status, checkedAt: Date.now() };
	// A failed refresh must not erase the last menu. A definitive live list
	// (including one with only disabled choices) always supersedes it.
	if (!result || result.timedOut || (!preview && result.authState === "unknown" && result.source !== "live")) {
		return { ...previous, loading: false, stale: previous.models.length > 0 };
	}
	const entries = result.models.filter(m => !m.disabledReason && (
		(result.source === "live" && m.source === "live") || (preview && result.source === "local_config" && m.source === "local_config")
	));
	const defaultModel = entries.find(m => m.id === result.defaultModel || m.isDefault)?.id ?? null;
	const models = [...new Set([...(defaultModel ? [defaultModel] : []), ...entries.map(m => m.id)])];
	const detail = [result.subscriptionType, result.subscriptionExpiresAt?.slice(0, 10) && result.subscriptionExpiresAt.slice(0, 10) + " 到期", formatCliUsage(result, true)].filter(Boolean).join(" · ");
	return { status, checkedAt: Date.now(), usage: formatCliUsage(result), detail, models, entries, defaultModel, loading: preview };
}

function sameCatalog(a: CliCatalogState | undefined, b: CliCatalogState): boolean {
	return Boolean(a && a.status === b.status && a.checkedAt === b.checkedAt && a.usage === b.usage && a.detail === b.detail && a.defaultModel === b.defaultModel
		&& a.loading === b.loading && a.stale === b.stale && a.models.length === b.models.length
		&& a.models.every((model, index) => model === b.models[index]) && a.entries.length === b.entries.length
		&& a.entries.every((entry, index) => entry === b.entries[index]));
}

/** Keep probes alive across picker edits. Only a workspace/host change or an explicit refresh replaces the batch. */
export function useCliModelCatalogs(ids: string[], workspaceDir: string, refreshSeq: number, fetchImpl: typeof fetch, urlFor: (path: string) => string, activeIds: string[] = ids) {
	const idsKey = ids.join("\0"), activeKey = activeIds.join("\0");
	const [catalogs, setCatalogs] = useState<Record<string, CliCatalogState>>(() => readWarmCatalogs(ids, fetchImpl, urlFor, workspaceDir));
	const batch = useRef<{ signal: AbortSignal; requested: Map<string, "pending" | "preview" | "full">; active: Set<string>; refresh: boolean } | null>(null);
	const lastRefresh = useRef(refreshSeq);
	useEffect(() => setCatalogs(readWarmCatalogs(ids, fetchImpl, urlFor, workspaceDir)), [idsKey, fetchImpl, urlFor, workspaceDir]);
	useEffect(() => {
		const controller = new AbortController();
		const refresh = lastRefresh.current !== refreshSeq;
		lastRefresh.current = refreshSeq;
		batch.current = { signal: controller.signal, requested: new Map(), active: new Set(), refresh };
		return () => controller.abort();
	}, [fetchImpl, urlFor, workspaceDir, refreshSeq]);

	useEffect(() => {
		if (!batch.current) return;
		batch.current.active = new Set(activeIds);
		const { signal, requested, refresh } = batch.current;
		batch.current.refresh = false;
		for (const cliId of ids) {
			const status = requested.get(cliId);
			if (status && (status !== "preview" || !batch.current.active.has(cliId))) continue;
			requested.set(cliId, "pending");
			setCatalogs(prev => {
				const nextEntry = { ...(prev[cliId] ?? empty), loading: true };
				if (sameCatalog(prev[cliId], nextEntry)) return prev;
				const next = { ...prev, [cliId]: nextEntry };
				warmCatalogs.set(warmKey(fetchImpl, urlFor, workspaceDir, cliId), nextEntry);
				return next;
			});
			const load = async (mode: "preview" | "revalidate"): Promise<void> => {
				const res = await fetchCliModelsFromGateway({
					cliId, workspaceDir, refresh, signal, catalogMode: refresh ? undefined : mode,
				}, { fetchImpl, urlFor }).catch(() => null);
				if (signal.aborted) return;
				const result = res?.cliId === cliId ? res : null;
				const preview = mode === "preview" && !refresh && result?.preview === true;
				const revalidate = preview && batch.current?.active.has(cliId);
				requested.set(cliId, revalidate ? "pending" : preview ? "preview" : "full");
				setCatalogs(prev => {
					const previous = prev[cliId] ?? empty;
					const nextEntry = catalog(result, previous, preview);
					if (preview && !revalidate) nextEntry.loading = false;
					if (sameCatalog(prev[cliId], nextEntry)) return prev;
					const next = { ...prev, [cliId]: nextEntry };
					warmCatalogs.set(warmKey(fetchImpl, urlFor, workspaceDir, cliId), nextEntry);
					return next;
				});
				if (revalidate) await load("revalidate");
			};
			void load(status === "preview" ? "revalidate" : "preview");
		}
	}, [idsKey, activeKey, workspaceDir, fetchImpl, urlFor, refreshSeq]);
	return catalogs;
}

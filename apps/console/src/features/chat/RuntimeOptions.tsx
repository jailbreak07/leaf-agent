import { apiEffortLevels, clampEffort, cliEffortLevels } from "@leaf/platform/model-effort";
import { useCliModelCatalogs } from "@/data/desktop/use-cli-model-catalogs.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { apiFetch, resolveApiUrl } from "@/data/api.ts";
import { notifySettingsUpdated, publishActiveRuntimeConfig, RUNTIME_TO_CLI_ID, type ActiveRuntimeDisplay } from "@/data/active-runtime.ts";
import { onWorkspaceDraftsReset } from "@/core/state/draft-attachments.ts";
import { Check } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

type RuntimeSettings = {
	ok?: boolean;
	settings?: Record<string, string>;
	fields?: { key: string; value?: string }[];
	models?: string[];
};
const effortNames: Record<string, string> = {
	none: "关闭", minimal: "极低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大", persistent: "持久",
};

const runtimeWarmCache = new Map<string, { config?: RuntimeSettings; models?: string[] }>();
const RUNTIME_WARM_CACHE_MAX = 24;
function setRuntimeWarmCache(key: string, value: { config?: RuntimeSettings; models?: string[] }): void {
	if (runtimeWarmCache.has(key)) runtimeWarmCache.delete(key);
	runtimeWarmCache.set(key, value);
	while (runtimeWarmCache.size > RUNTIME_WARM_CACHE_MAX) runtimeWarmCache.delete(runtimeWarmCache.keys().next().value!);
}
export function clearRuntimeWarmCache(): void { runtimeWarmCache.clear(); }
onWorkspaceDraftsReset(clearRuntimeWarmCache);
const fetcherIds = new WeakMap<object, number>();
let nextFetcherId = 1;
function runtimeWarmKey(runtime: ActiveRuntimeDisplay, cliId: string | undefined, fetchImpl: typeof fetch): string {
	const key = fetchImpl as unknown as object;
	let id = fetcherIds.get(key);
	if (!id) { id = nextFetcherId++; fetcherIds.set(key, id); }
	return `${id}|${runtime.runtimeMode}|${cliId ?? "api"}|${runtime.workspaceDir ?? ""}`;
}

export default function RuntimeOptions({ runtime, fetchImpl = fetch }: { runtime: ActiveRuntimeDisplay; fetchImpl?: typeof fetch }) {
	const cliId = RUNTIME_TO_CLI_ID[runtime.runtimeMode];
	const cacheKey = runtimeWarmKey(runtime, cliId, fetchImpl), warm = runtimeWarmCache.get(cacheKey);
	const [config, setConfig] = useState<RuntimeSettings | undefined>(() => warm?.config);
	const [models, setModels] = useState<string[] | undefined>(() => warm?.models);
	const [busy, setBusy] = useState(false);
	const [optimisticModel, setOptimisticModel] = useState<string>();
	const [optimisticEffort, setOptimisticEffort] = useState<string>();
	const catalogIds = useMemo(() => cliId ? [cliId] : [], [cliId]);
	const catalogs = useCliModelCatalogs(catalogIds, runtime.workspaceDir ?? "", 0, fetchImpl, resolveApiUrl);
	const catalog = cliId ? catalogs[cliId] : undefined;
	useEffect(() => {
		const clear = () => clearRuntimeWarmCache();
		window.addEventListener("leaf:auth-required", clear);
		window.addEventListener("leaf:logout", clear);
		return () => { window.removeEventListener("leaf:auth-required", clear); window.removeEventListener("leaf:logout", clear); };
	}, []);
	useEffect(() => {
		const next = runtimeWarmCache.get(cacheKey);
		setConfig(next?.config);
		setModels(next?.models);
		setOptimisticModel(undefined);
		setOptimisticEffort(undefined);
	}, [cacheKey]);
	useEffect(() => {
		const controller = new AbortController(), { signal } = controller;
		void apiFetch<RuntimeSettings>("/api/settings", { fetchImpl, signal })
			.then(data => { if (!signal.aborted) { setRuntimeWarmCache(cacheKey, { ...runtimeWarmCache.get(cacheKey), config: data }); setConfig(data); } })
			.catch(() => { if (!signal.aborted && !runtimeWarmCache.get(cacheKey)?.config) setConfig((current) => current ?? { ok: false }); });
		if (!cliId) void apiFetch<{ models?: string[] }>("/api/settings/provider-models", { method: "POST", body: {}, fetchImpl, signal })
			.then(data => { if (!signal.aborted) { const next = data.models ?? []; setRuntimeWarmCache(cacheKey, { ...runtimeWarmCache.get(cacheKey), models: next }); setModels(next); } })
			.catch(() => { if (!signal.aborted && !runtimeWarmCache.get(cacheKey)?.models) setModels((current) => current ?? []); });
		return () => controller.abort();
	}, [cacheKey, cliId, fetchImpl]);
	if (config?.ok === false) return <p role="alert" className="p-2.5 text-warn-ink">加载模型设置失败</p>;
	const read = (key: string) => config?.settings?.[key] || config?.fields?.find(f => f.key === key)?.value;
	const active = optimisticModel || read("model.root") || read("defaultModel") || catalog?.defaultModel || runtime.modelLabel;
	const available = cliId ? catalog?.models : models ?? config?.models;
	const choices = available?.length ? available : active ? [active] : [];
	const levels = cliId ? cliEffortLevels(cliId, active, catalog?.entries) : apiEffortLevels(active, read("activeProviderKind") || read("providerKind"));
	const effort = clampEffort(optimisticEffort || read("reasoningEffort") || "medium", levels);
	const save = async (key: "model.root" | "reasoningEffort", value: string) => {
		if (busy) return;
		if (key === "model.root") setOptimisticModel(value); else setOptimisticEffort(value);
		setBusy(true);
		try {
			const result = await apiFetch<RuntimeSettings>("/api/settings", { method: "PUT", body: { settings: { [key]: value } }, fetchImpl });
			if (result.ok === false || !result.settings?.[key]) throw new Error();
			const nextConfig = { ...config, ...result, settings: { ...config?.settings, ...result.settings } };
			setRuntimeWarmCache(cacheKey, { ...runtimeWarmCache.get(cacheKey), config: nextConfig });
			setConfig(nextConfig);
			publishActiveRuntimeConfig(result);
			notifySettingsUpdated();
		} catch {
			showToast({ message: "保存失败，请稍后重试", tone: "danger" });
		} finally { setBusy(false); }
	};
	return <div className="space-y-2 border-b border-rule p-2" aria-busy={busy || !config}>
		<div role="group" aria-label="默认模型" className="max-h-[min(25dvh,168px)] overflow-y-auto">
			{choices.map(model => {
				const selected = model === active || active === runtime.modelLabel && model === runtime.modelLabel;
				return <button key={model} type="button" data-quick-model={model} aria-pressed={selected} disabled={busy || !config}
					onClick={() => { if (!selected) void save("model.root", model); }}
					className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-2 text-left hover:bg-hover aria-pressed:bg-active aria-pressed:text-accent disabled:opacity-60">
					<span className="break-all">{model}</span>{selected && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
				</button>;
			})}
			{(cliId ? catalog?.loading && choices.length === 0 : !models && choices.length === 0) && <p className="p-2 text-muted">正在读取配置…</p>}
		</div>
		<p className="text-muted">思考深度</p>
		{levels.length ? <div role="group" aria-label="思考深度" className="flex flex-wrap gap-1">
			{levels.map(level => <button key={level} type="button" data-quick-effort={level} aria-pressed={effort === level} disabled={busy || !config}
				onClick={() => { if (effort !== level) void save("reasoningEffort", level); }}
				className="min-h-8 min-w-14 flex-none rounded-md border border-rule px-2 whitespace-nowrap hover:bg-hover aria-pressed:border-accent/50 aria-pressed:bg-selected aria-pressed:text-accent disabled:opacity-60">
				{effortNames[level] ?? level}
			</button>)}
		</div> : <p className="min-h-8">当前模型不支持调节思考深度或能力未知</p>}
	</div>;
}

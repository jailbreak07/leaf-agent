import { createListeners, getApiBase, pickString } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import { syncStore, useSyncSlice } from "@/data/sync-store.ts";
import { defaultModelForOfficialProvider } from "@leaf/platform/desktop-contracts/official-provider-defaults";
import { useEffect, useState } from "react";

export type RuntimeMode =
	| "api" | "agy-cli" | "codex-cli" | "claude-cli" | "opencode" | "devin" | "kimi" | "pi" | "harness";

interface ActiveRuntimeSnapshot {
	workspaceDir?: string;
	rootRuntime: RuntimeMode;
	projectRuntime: RuntimeMode;
	rootModel: string;
	workerModel: string;
	providerKind: string | null;
	configured: boolean | null;
	envOnlyReady?: boolean;
	loaded: boolean;
	managedRuntime?: boolean;
	managedQuota?: { dailyLimitTokens: number | null; hourlyLimitTokens: number | null; dailyUsedTokens: number; hourlyUsedTokens: number; dayResetTz?: string } | null;
}

interface WireCredentialLike {
	provider?: string;
	configured?: boolean;
	source?: string;
	baseUrl?: string;
}

interface WireSettingsLike {
	file?: { rootModel?: string };
	models?: string[];
	settings?: Record<string, unknown>;
	fields?: Array<{ key?: string; value?: unknown }>;
	credentials?: WireCredentialLike[];
	managedRuntime?: boolean;
	managedQuota?: ActiveRuntimeSnapshot["managedQuota"];
	/** Optional `/api/onboarding/status` fields attached by the caller. */
	onboardingStatus?: WireOnboardingStatusLike;
}

interface WireOnboardingStatusLike {
	managedRuntime?: boolean;
	managedQuota?: ActiveRuntimeSnapshot["managedQuota"];
	onboardingCompleted?: boolean;
	configured?: boolean;
	configuredRuntimeCount?: number;
	configuredModels?: string[];
	rootRuntime?: string;
	workspaceExists?: boolean;
	workspaceValid?: boolean;
}

export function normalizeRuntimeMode(raw: string | null): RuntimeMode {
	const n = raw?.trim().toLowerCase() ?? "";
	if (n === "agy-cli" || n === "agy" || n === "antigravity" || n === "antigravity-cli") return "agy-cli";
	if (n === "codex-cli" || n === "codex") return "codex-cli";
	if (n === "claude-cli" || n === "claude" || n === "claude-code") return "claude-cli";
	if (n === "opencode" || n === "opencode-cli" || n === "opencode-acp") return "opencode";
	if (n === "devin" || n === "devin-cli" || n === "devin-acp" || n === "oar-devin") return "devin";
	if (n === "kimi" || n === "kimi-cli" || n === "kimi-acp" || n === "kimi-code" || n === "oar-kimi") return "kimi";
	if (n === "pi" || n === "pi-cli" || n === "pi-rpc" || n === "oar-pi") return "pi";
	return n === "harness" ? "harness" : "api";
}

const DEFAULT_SNAPSHOT: ActiveRuntimeSnapshot = {
	rootRuntime: "api", projectRuntime: "api", rootModel: "", workerModel: "",
	providerKind: null, configured: null, loaded: false,
};
let cachedSnapshot: ActiveRuntimeSnapshot = DEFAULT_SNAPSHOT;
let inflightFetch: Promise<WireSettingsLike["settings"]> | null = null;
let refreshQueued = false;
const runtimeListeners = createListeners();

function wireStr(p: WireSettingsLike | null | undefined, keys: readonly string[]): string | null {
	if (!p) return null;
	for (const k of keys) {
		const v = pickString(p.settings?.[k]);
		if (v) return v;
	}
	if (Array.isArray(p.fields)) {
		for (const k of keys) {
			const v = pickString(p.fields.find((e) => e.key === k)?.value);
			if (v) return v;
		}
	}
	return null;
}

const WORKER_KEYS = ["worker", "model.worker", "model.project"] as const;
function wireWorker(p: WireSettingsLike | null | undefined, projectRuntime: RuntimeMode): string | null {
	const s = p?.settings;
	const k = s && WORKER_KEYS.find((x) => s[x] !== undefined);
	if (k !== undefined && s) return pickString(s[k]) ?? null;
	if (!s || projectRuntime === "api") return wireStr({ fields: p?.fields }, WORKER_KEYS);
	return null;
}

function defaultVendorModel(provider: string | null, baseUrl?: string): string {
	const p = provider?.trim().toLowerCase() ?? "";
	const protocol = p === "openai" || p === "anthropic" || p === "gemini" ? p : undefined;
	if (!protocol) return "";
	return defaultModelForOfficialProvider(protocol, baseUrl) ?? "";
}

function parsePayload(
	p: WireSettingsLike | null | undefined,
	prev: ActiveRuntimeSnapshot = DEFAULT_SNAPSHOT,
): ActiveRuntimeSnapshot {
	// The hosted runtime is selected by the bootstrap response and must survive
	// later settings/onboarding payloads that do not repeat the hosted fields.
	// Once selected, keep the managed boundary immutable for this page lifetime.
	const managedRuntime = p?.managedRuntime === true || p?.onboardingStatus?.managedRuntime === true || prev.managedRuntime === true;
	const managedQuota = p?.managedQuota !== undefined
		? p.managedQuota
		: p?.onboardingStatus?.managedQuota !== undefined ? p.onboardingStatus.managedQuota : prev.managedQuota;
	const fileRoot = typeof p?.file?.rootModel === "string" ? p.file.rootModel.trim() : "";
	const rawRootRt = wireStr(p, ["rootRuntime", "runtime.root", "runtimeMode"]);
	const rawProjRt = wireStr(p, ["projectRuntime", "runtime.project", "runtimeMode"]);
	const rootRuntime = rawRootRt ? normalizeRuntimeMode(rawRootRt) : prev.loaded ? prev.rootRuntime : "api";
	const projectRuntime = rawProjRt ? normalizeRuntimeMode(rawProjRt) : prev.loaded ? prev.projectRuntime : "api";
	const explicitProvider = wireStr(p, ["activeProviderKind", "providerKind"]);
	const creds = Array.isArray(p?.credentials) ? p.credentials.filter((c) => c?.configured === true) : [];
	const matchedCred = explicitProvider
		? creds.find((c) => pickString(c.provider)?.toLowerCase() === explicitProvider.toLowerCase())
		: undefined;
	const activeCred = matchedCred ?? creds.find((c) => c.source !== "env") ?? creds[0];
	const credProvider = pickString(activeCred?.provider) ?? null;
	const providerKind =
		explicitProvider ?? (rootRuntime === "api" ? credProvider : null) ?? (prev.loaded ? prev.providerKind : null);
	const baseUrl = wireStr(p, ["providerBaseUrl"]) ?? pickString(activeCred?.baseUrl);
	const vendorModel = activeCred ? defaultVendorModel(credProvider ?? providerKind, baseUrl) : "";
	const explicitWorker = wireWorker(p, projectRuntime);
	const hasNonEnvCred = creds.some((c) => c.source !== "env");
	const explicitlyConfigured =
		p?.settings?.onboardingCompleted === true ||
		Boolean(rawRootRt && rootRuntime !== "api") ||
		Boolean(fileRoot || explicitWorker) ||
		Boolean(wireStr(p, ["model.root", "defaultModel", "providerKind", "activeProviderKind", "providerBaseUrl"])) ||
		hasNonEnvCred;
	const envOnlyReady =
		!explicitlyConfigured &&
		p?.settings?.onboardingCompleted !== false &&
		creds.some((c) => c.source === "env") &&
		Boolean(vendorModel || (Array.isArray(p?.models) && p.models.some((m) => Boolean(pickString(m)))));
	const allowEnvDefaults = explicitlyConfigured || (envOnlyReady && syncStore.onboardingDone !== false);
	const apiFallbackModel = fileRoot || (allowEnvDefaults ? vendorModel : "");
	const rootModel = wireStr(p, ["model.root", "defaultModel"]) ?? (rootRuntime === "api" ? apiFallbackModel : "");
	const workerModel =
		explicitWorker ?? (projectRuntime === rootRuntime ? rootModel : projectRuntime === "api" ? apiFallbackModel : "");
	const status = p?.onboardingStatus;
	const statusReady = status && typeof status === "object"
		? status.onboardingCompleted === true &&
			(status.configuredRuntimeCount === undefined || status.configuredRuntimeCount > 0) &&
			(status.configuredModels === undefined || status.configuredModels.some((m) => Boolean(pickString(m))) ||
				(typeof status.rootRuntime === "string" && status.rootRuntime.trim().toLowerCase() !== "api")) &&
			status.workspaceValid !== false && status.workspaceExists !== false
		: undefined;
	const statusIncomplete = status && typeof status === "object" && (
		status.onboardingCompleted === false || status.configured === false ||
		status.workspaceValid === false || status.workspaceExists === false ||
		(status.configuredRuntimeCount !== undefined && status.configuredRuntimeCount <= 0)
	);
	const configured = managedRuntime
		? true
		: statusReady === true
		? true
		: p?.settings?.onboardingCompleted === false || statusIncomplete
			? false
			: explicitlyConfigured || (envOnlyReady && syncStore.onboardingDone !== false);
	return {
		rootRuntime, projectRuntime, rootModel, workerModel, providerKind,
		configured, envOnlyReady, workspaceDir: managedRuntime ? undefined : wireStr(p, ["workspaceDir"]) ?? undefined,
		loaded: true, managedRuntime, managedQuota,
	};
}

export function publishActiveRuntimeConfig(next: Partial<ActiveRuntimeSnapshot> | WireSettingsLike): void {
	if ("settings" in next || "fields" in next || "file" in next || "credentials" in next) {
		cachedSnapshot = parsePayload(next as WireSettingsLike, cachedSnapshot);
	} else {
		const partial = next as Partial<ActiveRuntimeSnapshot>;
		const managedRuntime = ("managedRuntime" in partial ? partial.managedRuntime : cachedSnapshot.managedRuntime) === true;
		cachedSnapshot = {
			...cachedSnapshot, envOnlyReady: false, ...partial, loaded: true, managedRuntime,
			...(managedRuntime && { configured: true, workspaceDir: undefined }),
		};
	}
	runtimeListeners.emit();
}

export function publishOnboardingRuntime({
	rootRuntime, configuredModels, providerKind, workspaceDir,
}: {
	workspaceDir?: string | null;
	rootRuntime?: string;
	configuredModels: readonly string[];
	providerKind: string | null;
}) {
	const runtime = normalizeRuntimeMode(rootRuntime ?? null);
	const model = configuredModels[0] ?? "";
	publishActiveRuntimeConfig({
		rootRuntime: runtime, projectRuntime: runtime, rootModel: model, workerModel: model,
		providerKind, workspaceDir: workspaceDir ?? undefined, configured: true,
	});
}

export function resetActiveRuntimeCacheForTest(): void { cachedSnapshot = DEFAULT_SNAPSHOT; inflightFetch = null; refreshQueued = false; }

const settingsSyncScope = () => { const b = getApiBase(); return { channelName: b ? `leaf:settings-updated:${b}` : "leaf:settings-updated", storageKey: b ? `leaf.settings.updated:${b}` : "leaf.settings.updated" }; };
export function notifySettingsUpdated(localOnly = false): void {
	if (typeof window === "undefined") return;
	const token = `${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, { channelName, storageKey } = settingsSyncScope();
	try { window.dispatchEvent(new CustomEvent("leaf:settings-updated", { detail: { token } })); } catch { /* ignore */ }
	if (localOnly) return;
	if (typeof BroadcastChannel === "function") try { const ch = new BroadcastChannel(channelName); ch.postMessage({ type: "settings-updated", token }); ch.close(); } catch { /* ignore */ }
	try { window.localStorage?.setItem(storageKey, token); } catch { /* ignore */ }
}
export function subscribeSettingsUpdated(onUpdate: () => void): () => void {
	if (typeof window === "undefined") return () => undefined;
	const { channelName, storageKey } = settingsSyncScope();
	let lastToken = "";
	const trigger = (token?: unknown) => { const t = typeof token === "string" && token ? token : undefined; if (t && t === lastToken) return; if (t) lastToken = t; onUpdate(); };
	const onEv = (ev: Event) => trigger((ev as CustomEvent<{ token?: unknown }>).detail?.token);
	const onStorage = (ev: StorageEvent) => { if (ev.key === storageKey && ev.newValue) trigger(ev.newValue); };
	const onMsg = (ev: MessageEvent) => { const d = ev.data as { type?: unknown; token?: unknown } | null; if (d?.type === "settings-updated") trigger(d.token); };
	let ch: BroadcastChannel | null = null;
	if (typeof BroadcastChannel === "function") try { ch = new BroadcastChannel(channelName); ch.addEventListener("message", onMsg); } catch { ch = null; }
	window.addEventListener("leaf:settings-updated", onEv);
	window.addEventListener("storage", onStorage);
	return () => { window.removeEventListener("leaf:settings-updated", onEv); window.removeEventListener("storage", onStorage); if (ch) { ch.removeEventListener("message", onMsg); try { ch.close(); } catch { /* ignore */ } } };
}

const hasRuntimeSettings = (res: WireSettingsLike) =>
	res && typeof res === "object" && (res.settings || res.fields || res.file || res.credentials);
export async function refreshActiveRuntimeConfig(force = false): Promise<WireSettingsLike["settings"]> {
	if (inflightFetch) { if (force) refreshQueued = true; return inflightFetch; }
	inflightFetch = apiFetch<WireSettingsLike>("/api/settings", { method: "GET" })
		.then((res) => {
			if (hasRuntimeSettings(res)) publishActiveRuntimeConfig(res);
			const s = res?.settings;
			return s && Object.fromEntries(["desktop.imports", "onboardingCompleted", "cliMaxConcurrent", "rootRuntime", "runtime.root", "model.root", "defaultModel", "providerKind", "activeProviderKind", "providerBaseUrl"].filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));
		})
		.catch(() => undefined).finally(() => { inflightFetch = null; if (refreshQueued) { refreshQueued = false; void refreshActiveRuntimeConfig(); } });
	return inflightFetch;
}

function reconcileSnapshotWithOnboarding(
	snap: ActiveRuntimeSnapshot,
	onboardingDone: boolean | null,
): ActiveRuntimeSnapshot {
	if (!snap.envOnlyReady) return snap;
	const configured = onboardingDone !== false;
	if (snap.configured === configured) return snap;
	const vendor = configured ? defaultVendorModel(snap.providerKind) : "";
	return {
		...snap,
		configured,
		rootModel: snap.rootRuntime === "api" ? vendor : snap.rootModel,
		workerModel: snap.projectRuntime === "api" ? vendor : snap.workerModel,
	};
}

function useSharedRuntimeSnapshot(enabled = true): ActiveRuntimeSnapshot {
	const [snap, setSnap] = useState<ActiveRuntimeSnapshot>(() => cachedSnapshot);
	const onboardingDone = useSyncSlice((s) => s.onboardingDone);
	useEffect(() => {
		if (!enabled) return;
		setSnap(cachedSnapshot);
		return runtimeListeners.subscribe(() => setSnap(cachedSnapshot));
	}, [enabled]);
	return reconcileSnapshotWithOnboarding(snap, onboardingDone);
}

export function useActiveRuntimeConfigured() {
	return useSharedRuntimeSnapshot().configured;
}

export function useRuntimeSnapshot(fetchImpl?: typeof fetch) {
	const [localSnap, setLocalSnap] = useState<ActiveRuntimeSnapshot | null>(null);
	const sharedSnap = useSharedRuntimeSnapshot(!fetchImpl);
	useEffect(() => {
		if (!fetchImpl) return;
		const c = new AbortController();
		void Promise.all([
			apiFetch<WireSettingsLike>("/api/settings", { method: "GET", signal: c.signal, fetchImpl }),
			apiFetch<WireOnboardingStatusLike>("/api/onboarding/status", { method: "GET", signal: c.signal, fetchImpl }).catch(() => undefined),
		])
			.then(([res, status]) => {
				if (!c.signal.aborted && hasRuntimeSettings(res)) setLocalSnap(parsePayload(status ? { ...res, onboardingStatus: status } : res));
			})
			.catch(() => undefined);
		return () => c.abort();
	}, [fetchImpl]);
	return fetchImpl ? localSnap : sharedSnap.loaded ? sharedSnap : null;
}

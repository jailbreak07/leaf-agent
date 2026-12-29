import { BoundedMap } from "@/core/state/bounded-map.ts";
import { asRecord, definedFields, pickNumber, pickString, raceWithAbort } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import type { ApiProviderSlot, OnboardingStatus } from "@/data/desktop/contracts.ts";

function isApiSlot(value: unknown): value is ApiProviderSlot {
	return value === "custom" || value === "openai" || value === "anthropic" || value === "gemini";
}

function normalizeProviderKind(raw: unknown): OnboardingStatus["providerKind"] {
	const norm = pickString(raw)?.toLowerCase();
	if (!norm) return null;
	if (norm === "local_cli" || norm === "ollama" || norm === "lmstudio" || isApiSlot(norm)) return norm;
	if (norm === "lm_studio" || norm === "lm-studio") return "lmstudio";
	if (norm === "google") return "gemini";
	return null;
}

const POOL_ENV_VAR_RE = /^LEAF_[A-Z0-9_]+_KEYS$/;

function normalizeSavedProviders(
	raw: unknown,
	active: string | null,
	rawMode?: unknown,
	opts?: { allowEnv?: boolean },
): Pick<OnboardingStatus, "providers" | "providerApiMode" | "activeProviderKind"> {
	const allowEnv = opts?.allowEnv !== false;
	const providers: { provider: ApiProviderSlot; configured: boolean; baseUrl?: string; source?: "file" | "env"; apiKeyEnv?: string }[] = [];
	let mode = rawMode;
	for (const item of Array.isArray(raw) ? raw : []) {
		const rec = asRecord(item);
		if (!rec || rec.keyless === true || !isApiSlot(rec.provider)) continue;
		const isEnv = rec.source === "env";
		const apiKeyEnv = pickString(rec.apiKeyEnv);
		if (isEnv && (!allowEnv || (apiKeyEnv && POOL_ENV_VAR_RE.test(apiKeyEnv)))) continue;
		if (rec.provider === active) mode ??= rec.apiMode;
		const baseUrl = pickString(rec.baseUrl);
		providers.push({
			provider: rec.provider,
			configured: rec.configured === true || Boolean(pickString(rec.keyFingerprint)),
			...(baseUrl ? { baseUrl } : {}),
			...(isEnv ? { source: "env" as const } : {}),
			...(apiKeyEnv ? { apiKeyEnv } : {}),
		});
	}
	return {
		...(isApiSlot(active) ? { activeProviderKind: active } : {}),
		...(providers.length ? { providers } : {}),
		...(mode === "chat" || mode === "responses" || mode === "anthropic" ? { providerApiMode: mode } : {}),
	};
}

function normalizeProbe(raw: unknown) {
	const rec = asRecord(raw);
	if (!rec || (typeof rec.configured !== "boolean" && typeof rec.onboardingCompleted !== "boolean" && typeof rec.suggestedWorkspaceDir !== "string")) return null;
	const active = normalizeProviderKind(rec.activeProviderKind);
	const providerKind = normalizeProviderKind(rec.providerKind) ?? active;
	const configuredModels = Array.isArray(rec.configuredModels) ? rec.configuredModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0) : [];
	const defaultModel = pickString(rec.defaultModel);
	if (defaultModel && !configuredModels.includes(defaultModel)) configuredModels.unshift(defaultModel);
	const workspaceQuickPaths = Array.isArray(rec.workspaceQuickPaths) ? rec.workspaceQuickPaths.map((x) => { const r = asRecord(x), label = pickString(r?.label), path = pickString(r?.path); return label && path ? { label, path } : null; }).filter((x): x is { label: string; path: string } => x !== null) : [];
	const rawPlat = pickString(rec.platform)?.toLowerCase(), platform: OnboardingStatus["platform"] = rawPlat === "macos" || rawPlat === "darwin" ? "macos" : rawPlat === "windows" || rawPlat === "win32" ? "windows" : "linux";
	const workspaceError = pickString(rec.workspaceError) ?? (rec.workspaceError === null ? null : undefined);
	return {
		containerIsolated: rec.containerIsolated === true,
		...(rec.managedRuntime === true ? { managedRuntime: true } : {}),
		configured: rec.configured === true, onboardingCompleted: rec.onboardingCompleted === true, configuredRuntimeCount: pickNumber(rec.configuredRuntimeCount) ?? 0, configuredModels,
		workspaceDir: pickString(rec.workspaceDir) ?? null, providerBaseUrl: pickString(rec.providerBaseUrl) ?? null, platform, providerKind,
		...normalizeSavedProviders(rec.providers, active ?? providerKind, rec.providerApiMode, { allowEnv: rec.managedRuntime !== true }),
		...definedFields({
			rootRuntime: pickString(rec.rootRuntime),
			suggestedWorkspaceDir: pickString(rec.suggestedWorkspaceDir), defaultWorkspaceDir: pickString(rec.defaultWorkspaceDir), launchWorkspaceDir: pickString(rec.launchWorkspaceDir),
			workspaceQuickPaths: workspaceQuickPaths.length ? workspaceQuickPaths : undefined,
			workspaceExists: typeof rec.workspaceExists === "boolean" ? rec.workspaceExists : undefined,
			workspaceValid: typeof rec.workspaceValid === "boolean" ? rec.workspaceValid : undefined,
			workspaceError,
		}),
	};
}
export function isOnboardingReady(raw: unknown): boolean {
	const rec = asRecord(raw);
	return Boolean(rec && (rec.configured === true || rec.onboardingCompleted === true || (pickNumber(rec.configuredRuntimeCount) ?? 0) > 0));
}

// Keep the wizard off the configured startup path, including when native IPC fails.
export async function probeOnboardingStatusRaw(): Promise<unknown> {
	const bridge = (globalThis as { __LEAF_DESKTOP_BRIDGE__?: { getOnboardingStatus?: () => Promise<unknown> } }).__LEAF_DESKTOP_BRIDGE__;
	try { const raw = await bridge?.getOnboardingStatus?.(); if (asRecord(raw)) return raw; } catch { /* fall back to HTTP */ }
	return apiFetch("/api/onboarding/status").catch(() => null);
}

export async function probeOnboardingStatusLight() {
	return normalizeProbe(await probeOnboardingStatusRaw());
}

const PROBES = "onboarding:probes";
type Probe = { source: typeof fetch; result: Promise<Response>; expires: number };
// Settings mounts automatically. The wizard starts quick, while the Manage drawer is opened explicitly.
export const onboardingFetch = (source = fetch, caller: "settings" | "wizard" | "manage" = "settings"): typeof fetch => async (input, init) => {
	const url = String(input), full = url.endsWith("/api/onboarding/local-tools"), quick = url.endsWith("/api/onboarding/local-tools?quick=1");
	const models = url.endsWith("/api/onboarding/cli-models") && typeof init?.body === "string" ? JSON.parse(init.body) : null;
	if (!models && !full && !quick) return source(input, init);
	if ((full && caller !== "settings") || (quick && caller === "manage") || models?.refresh || models?.preflight) {
		coldCache.invalidate(PROBES); return source(full ? url + "?refresh=1" : quick ? url + "&refresh=1" : input, init);
	}
	const key = url + (init?.body ?? "");
	let probes = coldCache.peek<BoundedMap<string, Probe>>(PROBES);
	if (!probes) coldCache.set(PROBES, probes = new BoundedMap(24));
	let hit = probes.get(key);
	if (!hit || hit.source !== source || hit.expires <= Date.now()) {
		const result = source(input, { ...init, signal: AbortSignal.timeout(models?.timeoutMs ? models.timeoutMs + 2_000 : 30_000) }), entry = { source, result, expires: Infinity };
		result.then(res => { entry.expires = res.ok ? Date.now() + 15_000 : 0; }, () => { entry.expires = 0; });
		probes.set(key, entry); hit = entry;
	}
	return (await (init?.signal ? raceWithAbort(hit.result, init.signal) : hit.result)).clone();
};

import { createImeGuard } from "@/core/state/ime-composition.ts";
import { ApiError } from "@/core/protocol/types.ts";
import { errorMessage, isAbortError } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import { Badge } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { useLatest } from "@/ui/use-latest.ts";
import { isKeylessLocalProviderBaseUrl as isKeylessLocalUrl } from "@leaf/platform/desktop-contracts/onboarding-probe";
import { Check, KeyRound, Pencil, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";

type CanonicalProvider = "openai" | "anthropic" | "gemini" | "custom";
type ProviderApiMode = "chat" | "responses" | "anthropic";
type VendorPresetId = "deepseek" | "dashscope" | "zhipu" | "moonshot" | "volcengine" | "ollama" | "lmstudio";
export interface ProviderCredentialSummary {
	provider: CanonicalProvider; profileId?: string; isDefaultProfile?: boolean; configured: boolean; source: "provider-keys.json" | "env";
	keyless?: boolean; keyFingerprint?: string; apiKeyEnv?: string; baseUrl?: string; apiMode?: ProviderApiMode; model?: string; slotCount?: number;
}
interface ProviderKeysResponse { ok?: boolean; error?: string; message?: string; providers?: ProviderCredentialSummary[]; credential?: ProviderCredentialSummary; }
interface VerifyProviderResponse { ok?: boolean; error?: string; detail?: string; latencyMs?: number; models?: string[]; verifiedBaseUrl?: string; }
type VendorPreset = readonly [id: VendorPresetId, label: string, baseUrl: string, verifyKind: "openai" | "ollama" | "lmstudio", models: readonly string[]];
const PROVIDER_OPTIONS: readonly { id: CanonicalProvider; label: string; urlHint: string; defaultBaseUrl?: string }[] = [
	{ id: "openai", label: "OpenAI", urlHint: "可选，默认 https://api.openai.com/v1", defaultBaseUrl: "https://api.openai.com/v1" },
	{ id: "anthropic", label: "Anthropic", urlHint: "可选，默认 https://api.anthropic.com", defaultBaseUrl: "https://api.anthropic.com" },
	{ id: "gemini", label: "Google Gemini", urlHint: "可选，默认 Google 官方地址" },
	{ id: "custom", label: "自定义兼容中转", urlHint: "例如 https://your-gateway.example/v1" },
];
const VENDOR_PRESETS: readonly VendorPreset[] = [
	["deepseek", "DeepSeek", "https://api.deepseek.com/v1", "openai", ["deepseek-flash", "deepseek-v4-pro"]],
	["dashscope", "通义千问 / 百炼", "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai", ["qwen-plus", "qwen3.8-max", "qwen3-coder-plus"]],
	["zhipu", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4", "openai", ["glm-5.4", "glm-5.3-flash"]],
	["moonshot", "月之暗面 Kimi", "https://api.moonshot.cn/v1", "openai", ["kimi-k3.1-pro", "kimi-k3.2-flash"]],
	["volcengine", "火山方舟", "https://ark.cn-beijing.volces.com/api/v3", "openai", ["doubao-seed-2.1-pro", "doubao-seed-2.1-turbo"]],
	["ollama", "Ollama 本地", "http://127.0.0.1:11434/v1", "ollama", []],
	["lmstudio", "LM Studio 本地", "http://127.0.0.1:1234/v1", "lmstudio", []],
];
const API_MODE_OPTIONS: readonly { id: "" | ProviderApiMode; label: string }[] = [
	{ id: "", label: "自动识别协议" }, { id: "chat", label: "OpenAI 兼容" },
	{ id: "responses", label: "Responses API" }, { id: "anthropic", label: "Anthropic 兼容" },
];
const matchVendorPreset = (raw = "", mode?: "" | ProviderApiMode): VendorPreset | undefined => {
	try {
		const u = new URL(raw.trim()), h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
		const port = u.port || (u.protocol === "https:" ? "443" : "80"), p = u.pathname.replace(/\/+$/, "").toLowerCase();
		if (mode === "anthropic" || /(?:^|\/)anthropic(?:\/|$)/.test(p)) return undefined;
		return VENDOR_PRESETS.find(([, , url, kind]) => {
			const pu = new URL(url), pp = pu.pathname.replace(/\/+$/, "").toLowerCase();
			if (kind === "ollama" || kind === "lmstudio") return u.protocol === "http:" && isKeylessLocalUrl(raw) && port === pu.port && (!p || p === "/v1" || p === "/api");
			return u.protocol === "https:" && port === "443" && h === pu.hostname.toLowerCase() && (!p || p === pp || p.startsWith(`${pp}/`));
		});
	} catch { return undefined; }
};
const providerLabel = (id: string) => PROVIDER_OPTIONS.find((p) => p.id === id)?.label ?? id;
const apiModeLabel = (id: string) => API_MODE_OPTIONS.find((m) => m.id === id)?.label ?? id;
const itemKey = (p: ProviderCredentialSummary): string => (p.provider === "custom" && p.profileId && p.profileId !== "custom" ? p.profileId : p.provider);
const itemLabel = (p: ProviderCredentialSummary): string => {
	if (p.provider !== "custom") return providerLabel(p.provider);
	const preset = VENDOR_PRESETS.find((v) => v[0] === p.profileId) ?? matchVendorPreset(p.baseUrl, p.apiMode);
	if (preset) return preset[1];
	try { const h = p.baseUrl ? new URL(p.baseUrl.trim()).host : ""; return h ? `自定义兼容中转（${h}）` : "自定义兼容中转"; } catch { return "自定义兼容中转"; }
};
const deriveCustomProfileId = (rawUrl: string, presetId: VendorPresetId | null, mode?: "" | ProviderApiMode): string | undefined => {
	if (presetId) return presetId;
	const matched = matchVendorPreset(rawUrl, mode);
	if (matched) return matched[0];
	try { const h = new URL(rawUrl.trim()).host.toLowerCase().replace(/[^a-z0-9._:-]/g, "-"); return h ? `custom:${h.slice(0, 110)}` : undefined; } catch { return undefined; }
};
const endpoint = (url = "") => { const trimmed = url.trim().replace(/\/+$/, ""); try { return new URL(trimmed).href; } catch { return trimmed; } };
const originOf = (raw = ""): string => { try { return new URL(raw.trim()).origin.toLowerCase(); } catch { return ""; } };
const isOfficialOrigin = (p: CanonicalProvider, raw: string): boolean => {
	try {
		const u = new URL(raw.trim()), h = u.hostname.toLowerCase();
		if (u.protocol !== "https:" || (u.port && u.port !== "443")) return false;
		if (p === "openai") return h === "openai.com" || h.endsWith(".openai.com");
		if (p === "anthropic") return h === "anthropic.com" || h.endsWith(".anthropic.com");
		return p === "gemini" && h === "generativelanguage.googleapis.com";
	} catch { return false; }
};
const normalizeProviderId = (raw: string | null | undefined): CanonicalProvider | null => {
	const lower = raw?.trim().toLowerCase() ?? "";
	if (lower === "google") return "gemini";
	if (lower === "ollama" || lower === "lmstudio" || lower === "lm_studio" || lower === "openai-compatible") return "custom";
	return PROVIDER_OPTIONS.find((p) => p.id === lower)?.id ?? null;
};
const compatibleActiveModel = (p: CanonicalProvider, raw?: string | null): string => {
	const m = raw?.trim() ?? "", l = m.toLowerCase();
	if (!m || l === "mock" || /^(?:delegate:|mock\/|(?:claude|codex|agy|antigravity|opencode|devin|kimi|pi|oar-[a-z]+)(?:-[a-z]+)*\/)/i.test(m)) return "";
	if ((p === "openai" && /^(?:claude-|gemini-)/.test(l)) || (p === "anthropic" && /^(?:gpt-|o[134](?:-|$)|gemini-)/.test(l)) || (p === "gemini" && /^(?:gpt-|o[134](?:-|$)|claude-)/.test(l))) return "";
	return m;
};
const inputCls = "h-9 w-full rounded-lg border border-input-edge bg-input-surface px-3 text-caption text-ink shadow-xs transition-colors hover:border-edge focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-60";
const EMPTY_PROVIDERS: readonly ProviderCredentialSummary[] = [];
interface ProviderKeysChangeEvent { forceRuntime?: boolean; providers?: readonly ProviderCredentialSummary[]; }

export function ProviderKeysSection({ fetchImpl, onChanged, onDirtyChange, cardCls, defaultExpanded = true, expandSeq = 0, initialProviders: suppliedProviders, activeProviderKind = null, activeModel = null }: {
	fetchImpl?: typeof fetch; onChanged?: (opts?: ProviderKeysChangeEvent) => void; onDirtyChange?: (dirty: boolean) => void; cardCls: string; defaultExpanded?: boolean; expandSeq?: number; initialProviders?: readonly ProviderCredentialSummary[] | null; activeProviderKind?: string | null; activeModel?: string | null;
}) {
	// null waits for the parent settings request. Only a missing list needs a separate read.
	const initialProviders = suppliedProviders ?? EMPTY_PROVIDERS;
	const [expanded, setExpanded] = useState(defaultExpanded);
	const [providers, setProviders] = useState<readonly ProviderCredentialSummary[] | null>(null), [loading, setLoading] = useState(defaultExpanded && !suppliedProviders);
	const [loadAttempt, setLoadAttempt] = useState(0), [loadFailed, setLoadFailed] = useState(false), [ownerBlocked, setOwnerBlocked] = useState(false);
	const [provider, setProvider] = useState<CanonicalProvider>("openai"), [selectedPreset, setSelectedPreset] = useState<VendorPresetId | null>(null), [apiKey, setApiKey] = useState(""), [draftUrl, setBaseUrl] = useState<string>(), [model, setModel] = useState("");
	const [draftApiMode, setDraftApiMode] = useState<"" | ProviderApiMode>(), [setAsRuntimeOverride, setSetAsRuntimeOverride] = useState<boolean | null>(null), [editingKey, setEditingKey] = useState<string | null>(null), [confirmDelete, setConfirmDelete] = useState<ProviderCredentialSummary | null>(null);
	const [saving, setSaving] = useState(false),
		[testing, setTesting] = useState(false), [testStatus, setTestStatus] = useState<{ ok: boolean; text: string } | null>(null),
		[fetchedModels, setFetchedModels] = useState<readonly string[]>([]), [deletingKey, setDeletingKey] = useState<string | null>(null),
		[activatingKey, setActivatingKey] = useState<string | null>(null), [localActiveOverride, setLocalActiveOverride] = useState<string | null | undefined>(undefined);
	const [error, setError] = useState<string | null>(null), [savedMsg, setSavedMsg] = useState<string | null>(null);
	const [formIme] = useState(createImeGuard);
	const formImeProps = { ...formIme.props, onKeyDown: (e: ReactKeyboardEvent) => { if (formIme.guard(e) && e.key === "Enter") e.preventDefault(); } };
	const mountedRef = useRef(true), prevInitialRef = useRef(initialProviders), visibleProviders = providers ?? initialProviders;
	const resetForm = () => { setEditingKey(null); setSelectedPreset(null); setApiKey(""); setModel(""); setBaseUrl(undefined); setDraftApiMode(undefined); setSetAsRuntimeOverride(null); setTestStatus(null); setFetchedModels([]); setError(null); };
	const activeProvider = localActiveOverride !== undefined ? (localActiveOverride ? (normalizeProviderId(localActiveOverride) ?? "custom") : null) : normalizeProviderId(activeProviderKind);
	const hasExplicitCustomDefault = visibleProviders.some((p) => p.provider === "custom" && p.isDefaultProfile !== undefined);
	const isRowActive = (item: ProviderCredentialSummary): boolean => {
		if (localActiveOverride !== undefined) return localActiveOverride === itemKey(item);
		if (activeProvider !== item.provider) return false;
		if (item.provider !== "custom") return true;
		return hasExplicitCustomDefault ? Boolean(item.isDefaultProfile) : visibleProviders.find((p) => p.provider === "custom") === item;
	};
	const candidateCustomProfile = provider === "custom" && !editingKey ? deriveCustomProfileId(draftUrl ?? "", selectedPreset, draftApiMode) : undefined;
	const current = provider !== "custom"
		? visibleProviders.find((p) => p.provider === provider)
		: editingKey
			? visibleProviders.find((p) => p.provider === "custom" && itemKey(p) === editingKey)
			: candidateCustomProfile
				? visibleProviders.find((p) => p.provider === "custom" && (p.profileId === candidateCustomProfile || ((!p.profileId || p.profileId === "custom") && matchVendorPreset(p.baseUrl, p.apiMode)?.[0] === candidateCustomProfile)))
				: undefined;
	const stateRef = useRef({ visible: visibleProviders, provider, editingKey, currentKey: current ? itemKey(current) : null });
	useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
	useEffect(() => { if (defaultExpanded || expandSeq > 0) setExpanded(true); }, [defaultExpanded, expandSeq]);
	useEffect(() => { setLocalActiveOverride(undefined); }, [activeProviderKind]);
	useEffect(() => {
		if (prevInitialRef.current === initialProviders) return;
		prevInitialRef.current = initialProviders;
		const { visible, provider: curProvider, editingKey: curEditingKey, currentKey } = stateRef.current;
		setProviders(null); setConfirmDelete(null); setLocalActiveOverride(undefined);
		if (curEditingKey && !initialProviders.some((p) => itemKey(p) === curEditingKey)) return resetForm();
		const findMatch = (list: readonly ProviderCredentialSummary[]) => (curProvider === "custom" ? (currentKey ? list.find((p) => p.provider === "custom" && itemKey(p) === currentKey) : undefined) : list.find((p) => p.provider === curProvider));
		const prevItem = findMatch(visible), nextItem = findMatch(initialProviders), presenceChanged = Boolean(prevItem) !== Boolean(nextItem);
		if (presenceChanged || (prevItem?.baseUrl ?? "") !== (nextItem?.baseUrl ?? "")) setBaseUrl(undefined);
		if (presenceChanged || (prevItem?.apiMode ?? "") !== (nextItem?.apiMode ?? "")) setDraftApiMode(undefined);
		if (presenceChanged) setSetAsRuntimeOverride(null);
	}, [initialProviders]);
	useEffect(() => { stateRef.current = { visible: visibleProviders, provider, editingKey, currentKey: current ? itemKey(current) : null }; });
	useEffect(() => {
		if (!expanded) return;
		if (suppliedProviders !== undefined) { setLoading(suppliedProviders === null); return; }
		const controller = new AbortController();
		setLoading(true); setError(null); setLoadFailed(false); setOwnerBlocked(false);
		apiFetch<ProviderKeysResponse>("/api/settings/provider-keys", { method: "GET", signal: controller.signal, fetchImpl })
			.then((res) => { if (!controller.signal.aborted && mountedRef.current && Array.isArray(res?.providers)) setProviders(res.providers); })
			.catch((err: unknown) => {
				if (controller.signal.aborted || !mountedRef.current || isAbortError(err)) return;
				if (err instanceof ApiError && err.status === 403) { setOwnerBlocked(true); setError("仅当前工作区管理员可查看或修改接口密钥"); return; }
				setLoadFailed(true); setError(`读取 API Key 状态失败：${errorMessage(err, "请稍后重试")}`);
			})
			.finally(() => { if (!controller.signal.aborted && mountedRef.current) setLoading(false); });
		return () => controller.abort();
	}, [expanded, fetchImpl, loadAttempt, suppliedProviders]);

	const keylessLabel = "免密连接（未设置密钥）";
	const credentialCount = visibleProviders.filter(item => !item.keyless).length;
	const isLocalCliActive = localActiveOverride === undefined && activeProviderKind?.trim().toLowerCase() === "local_cli";
	const baseUrl = draftUrl ?? current?.baseUrl ?? "";
	const existingSaved = current?.source === "provider-keys.json";
	const sameOriginSaved = Boolean(existingSaved && (provider !== "custom" ? (!baseUrl.trim() || (current?.baseUrl ? originOf(baseUrl) === originOf(current.baseUrl) : isOfficialOrigin(provider, baseUrl))) : Boolean(current?.baseUrl && baseUrl.trim() && originOf(baseUrl) === originOf(current.baseUrl))));
	const hasSavedKey = sameOriginSaved && !current?.keyless;
	const defaultSetAsRuntime = suppliedProviders !== null && !loadFailed && !isLocalCliActive && !activeProvider && !existingSaved && !visibleProviders.some((p) => p.configured);
	const setAsRuntime = setAsRuntimeOverride ?? defaultSetAsRuntime;
	const currentIsActive = Boolean(current && isRowActive(current));
	const urlChanged = endpoint(baseUrl) !== endpoint(current?.baseUrl);
	const changingActiveUrl = currentIsActive && urlChanged;
	const apiMode = draftApiMode ?? (urlChanged ? "" : current?.apiMode ?? "");
	const keylessLocal = isKeylessLocalUrl(baseUrl);
	const activePreset = selectedPreset ? VENDOR_PRESETS.find((p) => p[0] === selectedPreset) : undefined;
	const crossVendorChange = urlChanged && !sameOriginSaved && Boolean(matchVendorPreset(current?.baseUrl, current?.apiMode) || activePreset || matchVendorPreset(baseUrl, apiMode));
	const candidateSavedModel = current ? compatibleActiveModel(provider, current.model || (currentIsActive ? activeModel : "")) : "";
	const preservedModel = sameOriginSaved || (changingActiveUrl && !keylessLocal && !crossVendorChange) ? candidateSavedModel : "";
	const submitSetAsRuntime = setAsRuntime || changingActiveUrl;
	const showModelField = submitSetAsRuntime || provider === "custom";
	const isDirty = Boolean(apiKey.trim() || urlChanged || (draftApiMode !== undefined && draftApiMode !== (current?.apiMode ?? "")) || (showModelField && model.trim()) || (setAsRuntimeOverride !== null && setAsRuntimeOverride !== defaultSetAsRuntime));
	const onDirtyRef = useLatest(onDirtyChange);
	useLayoutEffect(() => { onDirtyRef.current?.(isDirty); }, [isDirty, onDirtyRef]);
	useLayoutEffect(() => () => { onDirtyRef.current?.(false); }, [onDirtyRef]);
	const saveDisabled = loading && !(suppliedProviders === null && apiKey.trim()), formDisabled = saving || testing || deletingKey !== null || activatingKey !== null || ownerBlocked;
	const selectProvider = (next: CanonicalProvider, item?: ProviderCredentialSummary) => {
		const hit = item ?? (next === "custom" ? undefined : visibleProviders.find((p) => p.provider === next));
		const matched = hit?.provider === "custom" ? (VENDOR_PRESETS.find((v) => v[0] === hit.profileId) ?? matchVendorPreset(hit.baseUrl, hit.apiMode)) : undefined;
		setConfirmDelete(null); setProvider(next); setSelectedPreset(matched?.[0] ?? null); setBaseUrl(undefined); setDraftApiMode(undefined); setApiKey(""); setModel("");
		setSetAsRuntimeOverride(null); setEditingKey(hit ? itemKey(hit) : null); setTestStatus(null); setFetchedModels([]); setError(null); setSavedMsg(null);
	};
	const applyPreset = ([id, , presetUrl]: VendorPreset) => {
		const hit = visibleProviders.find((p) => p.provider === "custom" && (p.profileId === id || ((!p.profileId || p.profileId === "custom") && matchVendorPreset(p.baseUrl, p.apiMode)?.[0] === id)));
		setConfirmDelete(null); setProvider("custom"); setSelectedPreset(id); setBaseUrl(presetUrl); setDraftApiMode("chat");
		setApiKey(""); setModel(""); setSetAsRuntimeOverride(null); setEditingKey(hit ? itemKey(hit) : null); setTestStatus(null); setFetchedModels([]); setError(null); setSavedMsg(null);
	};
	const handleTestConnectivity = async () => {
		if (formDisabled || saveDisabled) return;
		const trimmedKey = apiKey.trim(), trimmedUrl = baseUrl.trim() || PROVIDER_OPTIONS.find((p) => p.id === provider)?.defaultBaseUrl || "";
		if ((trimmedUrl && !/^https?:\/\//i.test(trimmedUrl)) || (!trimmedUrl && provider === "custom")) return setError("请先填写合法的 http:// 或 https:// Base URL");
		setError(null); setSavedMsg(null); setTestStatus(null); setTesting(true);
		try {
			const res = await apiFetch<VerifyProviderResponse>("/api/onboarding/verify-provider", {
				method: "POST", body: { provider, providerKind: activePreset?.[3] ?? (apiMode === "anthropic" ? "anthropic" : provider), baseUrl: trimmedUrl, ...(!trimmedKey && sameOriginSaved && current?.profileId ? { profileId: current.profileId } : {}), ...(trimmedKey ? { apiKey: trimmedKey } : {}), ...(model.trim() ? { model: model.trim() } : {}) }, fetchImpl,
			});
			if (!mountedRef.current) return;
			const models = Array.isArray(res?.models) ? res.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0) : [];
			setFetchedModels(models);
			if (res?.ok) {
				if (res.verifiedBaseUrl && res.verifiedBaseUrl !== trimmedUrl && baseUrl.trim()) setBaseUrl(res.verifiedBaseUrl);
				if (!model.trim() && models[0]) setModel(models[0]);
				setTestStatus({ ok: true, text: `已连通${typeof res.latencyMs === "number" ? `（${res.latencyMs} ms）` : ""}${models.length ? `，获取到 ${models.length} 个可用模型` : ""}` });
			} else setTestStatus({ ok: false, text: res?.detail || res?.error || "连通性校验未通过，请检查地址与密钥" });
		} catch (err: unknown) { if (mountedRef.current) setTestStatus({ ok: false, text: errorMessage(err, "测试连通性失败，请稍后重试") }); }
		finally { if (mountedRef.current) setTesting(false); }
	};
	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		if (formDisabled || saveDisabled) return;
		const trimmedKey = apiKey.trim(), trimmedUrl = baseUrl.trim();
		if (!trimmedUrl && provider === "custom") return setError("请填写自定义服务的 Base URL");
		if (trimmedUrl && !/^https?:\/\//i.test(trimmedUrl)) return setError("Base URL 需以 http:// 或 https:// 开头");
		if (!trimmedKey && !sameOriginSaved && !keylessLocal) return setError(existingSaved ? "已更换服务地址，请填写新服务商的 API Key" : "请输入 API Key（或填写本机/局域网免密服务 Base URL）");
		setError(null); setSavedMsg(null); setSaving(true);
		const effectiveModel = model.trim() || (submitSetAsRuntime || sameOriginSaved ? preservedModel : "");
		const targetProfileId = provider === "custom" ? (current?.profileId ?? (editingKey && editingKey !== "custom" ? editingKey : deriveCustomProfileId(trimmedUrl, selectedPreset, apiMode))) : undefined;
		const shouldClearModel = provider === "custom" && existingSaved && crossVendorChange && !effectiveModel;
		const body: Record<string, unknown> = {
			provider, setAsRuntime: submitSetAsRuntime,
			...(targetProfileId ? { profileId: targetProfileId } : {}),
			...(activePreset && (activePreset[3] === "ollama" || activePreset[3] === "lmstudio") ? { providerKind: activePreset[3] } : {}),
			...(showModelField && effectiveModel ? { model: effectiveModel } : shouldClearModel ? { clearModel: true } : {}),
			...(trimmedKey ? { apiKey: trimmedKey } : {}),
			...(trimmedUrl ? { baseUrl: trimmedUrl } : existingSaved && current?.baseUrl ? { baseUrl: "" } : {}),
			...(draftApiMode === undefined ? {} : draftApiMode ? { apiMode: draftApiMode } : { apiMode: "", clearApiMode: true }),
		};
		const draftDisplayLabel = activePreset?.[1] ?? (provider === "custom" ? itemLabel({ provider: "custom", profileId: targetProfileId, configured: true, source: "provider-keys.json", baseUrl: trimmedUrl, apiMode: apiMode || undefined }) : providerLabel(provider));
		try {
			const res = await apiFetch<ProviderKeysResponse>("/api/settings/provider-keys", { method: existingSaved ? "PUT" : "POST", body, fetchImpl });
			if (!mountedRef.current) return;
			if (res && res.ok === false) return setError(res.error || res.message || "保存 API Key 失败");
			resetForm();
			const saved = res?.credential;
			const nextProviders = Array.isArray(res?.providers) ? res.providers : saved ? [...visibleProviders.filter((p) => itemKey(p) !== itemKey(saved)), saved] : visibleProviders;
			setProviders(nextProviders);
			if (submitSetAsRuntime) setLocalActiveOverride(saved ? itemKey(saved) : targetProfileId && targetProfileId !== "custom" ? targetProfileId : provider);
			setSavedMsg(changingActiveUrl ? `已切换 ${draftDisplayLabel} 的默认地址` : `${existingSaved ? "已更新" : "已保存"} ${draftDisplayLabel} 配置`);
			onChanged?.({ forceRuntime: submitSetAsRuntime, providers: nextProviders });
		} catch (err: unknown) { if (mountedRef.current) setError(`保存失败：${errorMessage(err, "请检查 API Key 或 Base URL")}`); }
		finally { if (mountedRef.current) setSaving(false); }
	};
	const handleActivate = async (target: ProviderCredentialSummary) => {
		if (formDisabled) return;
		const rowKey = itemKey(target);
		setConfirmDelete(null); setError(null); setSavedMsg(null); setActivatingKey(rowKey);
		try {
			const settings: Record<string, unknown> = { activeProviderKind: target.provider, providerKind: target.provider, ...(target.provider === "custom" && target.profileId ? { customProfileId: target.profileId } : {}), rootRuntime: "api", projectRuntime: "api" };
			const res = await apiFetch<ProviderKeysResponse>("/api/settings", { method: "PUT", body: { settings }, fetchImpl });
			if (!mountedRef.current) return;
			if (res && res.ok === false) return setError(res.error || res.message || "切换默认服务失败");
			const updatedProviders = target.provider === "custom" ? [{ ...target, isDefaultProfile: true }, ...visibleProviders.filter((p) => p !== target).map((p) => (p.provider === "custom" ? { ...p, isDefaultProfile: false } : p))] : visibleProviders;
			if (target.provider === "custom") setProviders(updatedProviders);
			setLocalActiveOverride(rowKey);
			setSavedMsg(`已将 ${itemLabel(target)} 设为当前默认 API 服务，并将主对话与后台任务切换为 API`);
			onChanged?.({ forceRuntime: true, providers: updatedProviders });
		} catch (err: unknown) { if (mountedRef.current) setError(`切换失败：${errorMessage(err, "请稍后重试")}`); }
		finally { if (mountedRef.current) setActivatingKey(null); }
	};
	const handleDelete = async (target: ProviderCredentialSummary) => {
		if (formDisabled) return;
		const rowKey = itemKey(target), wasActive = isRowActive(target);
		setError(null); setSavedMsg(null); setDeletingKey(rowKey);
		try {
			const delUrl = target.provider === "custom" && target.profileId ? `/api/settings/provider-keys/custom?profileId=${encodeURIComponent(target.profileId)}` : `/api/settings/provider-keys/${encodeURIComponent(target.provider)}`;
			const res = await apiFetch<ProviderKeysResponse>(delUrl, { method: "DELETE", fetchImpl });
			if (!mountedRef.current) return;
			if (res && res.ok === false) return setError(res.error || res.message || "删除 API Key 失败");
			const nextProviders = Array.isArray(res?.providers) ? res.providers : visibleProviders.filter((p) => itemKey(p) !== rowKey);
			setProviders(nextProviders);
			if (wasActive) {
				const promoted = target.provider === "custom" ? (nextProviders.find((p) => p.provider === "custom" && p.configured && p.isDefaultProfile) ?? nextProviders.find((p) => p.provider === "custom" && p.configured)) : undefined;
				setLocalActiveOverride(promoted ? itemKey(promoted) : null);
			}
			if (editingKey === rowKey) resetForm();
			setSavedMsg(`已删除 ${itemLabel(target)} 配置`);
			onChanged?.({ forceRuntime: wasActive, providers: nextProviders });
		} catch (err: unknown) { if (mountedRef.current) setError(`删除失败：${errorMessage(err, "请稍后重试")}`); }
		finally { if (mountedRef.current) setDeletingKey(null); }
	};
	const activeItem = visibleProviders.find((p) => isRowActive(p));
	const activeSummaryLabel = activeItem ? itemLabel(activeItem) : activeProvider ? providerLabel(activeProvider) : "";
	const urlHint = PROVIDER_OPTIONS.find((p) => p.id === provider)?.urlHint ?? "可选自定义 Base URL";
	const suggestedModels = fetchedModels.length > 0 ? fetchedModels.slice(0, 8) : (activePreset?.[4] ?? []);
	return (
		<section data-settings-provider-keys="" aria-labelledby="settings-provider-keys-heading" className={cardCls}>
			<div className={`flex flex-wrap items-center justify-between gap-2 px-5 py-4 max-md:px-4 ${expanded ? "border-b border-rule" : ""}`}>
				<div className="min-w-0">
					<div className="flex items-center gap-2"><KeyRound className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-provider-keys-heading" className="text-meta font-semibold text-ink">模型服务与 API Key</h2></div>
					{!expanded && <p className="mt-0.5 text-caption text-muted">{visibleProviders.length > 0 ? `${activeSummaryLabel ? `当前默认：${activeSummaryLabel} · ` : ""}${credentialCount ? `已配置 ${credentialCount} 项服务凭证，可在此切换默认服务或管理 API Key` : keylessLabel}` : "配置模型服务商密钥与接口地址"}</p>}
				</div>
				<div className="flex items-center gap-2">
					{expanded && <span className="text-caption text-muted">{loading ? "正在读取…" : visibleProviders.length > 0 ? `已配置 ${visibleProviders.length} 项` : "未配置"}</span>}
					{!defaultExpanded && <Button type="button" size="sm" variant={expanded ? "primary" : "secondary"} data-provider-keys-toggle="" onClick={() => { setConfirmDelete(null); setExpanded(!expanded); }} className="rounded-lg"><KeyRound className="size-3.5" aria-hidden="true" /><span>{expanded ? "收起" : "管理"}</span></Button>}
				</div>
			</div>
			{expanded && <div className="divide-y divide-rule">
				<div className="px-5 py-4 max-md:px-4">
					{visibleProviders.length === 0 ?
						<p data-provider-keys-empty="" className="text-caption text-muted">{loading ? "正在读取已保存的 Provider 凭证…" : "密钥保存后仅显示首尾字符，不回显完整明文"}</p> :
						<ul className="space-y-2.5" data-provider-keys-list="">
							{visibleProviders.map((item) => {
								const rowKey = itemKey(item), isActive = isRowActive(item);
								return (
									<li key={rowKey} data-provider-key-row={rowKey} data-provider-key-kind={item.provider} data-provider-key-is-active={isActive ? "true" : undefined} className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 ${isActive ? "border-accent/45 bg-selected/35" : "border-rule bg-well/35"}`}>
										<div className="min-w-0 space-y-1">
											<div className="flex flex-wrap items-center gap-1.5">
												<span data-provider-key-label={rowKey} className="text-meta font-medium text-ink">{itemLabel(item)}</span>
												{isActive && <Badge tone="ok" data-provider-key-active={rowKey}>当前默认</Badge>}
												<Badge tone={item.configured ? "ok" : "warn"}>{item.configured ? "已配置" : "未就绪"}</Badge>
												<Badge tone={item.source === "env" ? "neutral" : "info"}>{item.keyless ? keylessLabel : item.source === "env" ? "环境变量" : "已保存"}</Badge>
												{item.apiMode && <Badge tone="neutral">{apiModeLabel(item.apiMode)}</Badge>}
											</div>
											<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-caption text-muted">
												{(item.keyFingerprint || item.apiKeyEnv) && <span data-provider-key-fingerprint={rowKey}>{item.keyFingerprint ? `${item.keyFingerprint}${item.apiKeyEnv ? ` (${item.apiKeyEnv})` : ""}` : item.apiKeyEnv}</span>}
												<span data-provider-key-baseurl={rowKey} className="truncate">{item.baseUrl || "默认官方地址"}</span>
												{item.model && <span data-provider-key-model={rowKey} className="text-ink-2">模型：{item.model}</span>}
											</div>
										</div>
										<div className="flex shrink-0 items-center gap-1.5">
											{confirmDelete === item ? <>
												<Button size="sm" variant="ghost" className="text-danger" disabled={formDisabled} onClick={() => { setConfirmDelete(null); void handleDelete(item); }}>确认删除</Button>
												<Button size="sm" variant="secondary" onClick={() => setConfirmDelete(null)}>取消</Button>
											</> : <>
												{item.configured && !isActive && <Button type="button" size="sm" variant="secondary" disabled={formDisabled} loading={activatingKey === rowKey} data-provider-key-activate={rowKey} title="将主对话与后台任务切换为 API，并设为当前默认服务" onClick={() => void handleActivate(item)} className="rounded-lg">设为默认</Button>}
												<Button type="button" size="sm" variant="secondary" disabled={formDisabled} data-provider-key-edit={rowKey} onClick={() => selectProvider(item.provider, item)} className="rounded-lg"><Pencil className="size-3" aria-hidden="true" /><span>编辑</span></Button>
												{item.source === "provider-keys.json" && <Button type="button" size="sm" variant="ghost" disabled={formDisabled} loading={deletingKey === rowKey} data-provider-key-delete={rowKey} onClick={() => setConfirmDelete(item)} className="rounded-lg text-danger hover:text-danger"><Trash2 className="size-3" aria-hidden="true" /><span>删除</span></Button>}
											</>}
										</div>
									</li>
								);
							})}
						</ul>}
				</div>
				<form data-provider-key-form="" {...formImeProps} onSubmit={handleSubmit} noValidate className="space-y-3.5 px-5 py-4 max-md:px-4">
					<div className="flex flex-wrap gap-1.5" role="group" aria-label="常用模型服务预设" data-provider-presets="">
						{VENDOR_PRESETS.map((p) =>
							<button
								key={p[0]} type="button" disabled={formDisabled} data-provider-preset={p[0]} aria-pressed={selectedPreset === p[0]} onClick={() => applyPreset(p)}
								className={`rounded-md border px-2.5 py-1 text-caption transition-colors ${selectedPreset === p[0] ? "border-accent bg-selected font-medium text-ink" : "border-rule bg-well/40 text-ink-2 hover:border-edge hover:text-ink"}`}
							>{p[1]}</button>)}
					</div>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<label className="space-y-1">
							<span className="block text-caption font-medium text-ink">服务提供商</span>
							<select data-provider-key-input="provider" value={provider} disabled={formDisabled} onChange={(e) => selectProvider(e.target.value as CanonicalProvider)} className={inputCls}
							>{PROVIDER_OPTIONS.map((opt) => <option key={opt.id} value={opt.id} className="bg-sheet text-ink">{opt.label}</option>)}</select>
						</label>
						<label className="space-y-1">
							<span className="block text-caption font-medium text-ink">
								API Key{hasSavedKey ? "（留空保留同源现有 Key）" : existingSaved && !keylessLocal ? "（更换地址需填写新服务商 Key）" : keylessLocal ? "（本地/局域网服务可留空）" : ""}
							</span>
							<input
								type="password" autoComplete="off" spellCheck={false} data-provider-key-input="apiKey" value={apiKey} disabled={formDisabled}
								placeholder={hasSavedKey ? "输入新 API Key 以更新" : existingSaved && !keylessLocal ? "已更换地址，请输入新服务商 API Key" : keylessLocal ? "无需密钥可留空" : "sk-... / AIza..."}
								onChange={(e) => { setApiKey(e.target.value); setSavedMsg(null); setTestStatus(null); }} className={`${inputCls} font-mono`} />
						</label>
					</div>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
						<label className="space-y-1"><span className="block text-caption font-medium text-ink">自定义 Base URL</span><input type="url" data-provider-key-input="baseUrl" value={baseUrl} disabled={formDisabled} placeholder={urlHint} onChange={(e) => {
							const nextUrl = e.target.value;
							setBaseUrl(nextUrl); setSavedMsg(null); setTestStatus(null);
							if (originOf(nextUrl) !== originOf(baseUrl)) setFetchedModels([]);
							if (provider === "custom") {
								const matched = matchVendorPreset(nextUrl, draftApiMode);
								if (matched && matched[0] !== selectedPreset) { if (activePreset?.[4].includes(model.trim())) setModel(""); setSelectedPreset(matched[0]); }
								else if (!matched && activePreset && (activePreset[3] === "openai" || !isKeylessLocalUrl(nextUrl))) { if (activePreset[4].includes(model.trim())) setModel(""); setSelectedPreset(null); }
							}
						}} className={`${inputCls} font-mono`} /></label>
						<label className="space-y-1">
							<span className="block text-caption font-medium text-ink">接口协议</span>
							<select
								data-provider-key-input="apiMode" value={apiMode} disabled={formDisabled}
								onChange={(e) => { setDraftApiMode(e.target.value as "" | ProviderApiMode); setSavedMsg(null); setTestStatus(null); }} className={inputCls}>
								{API_MODE_OPTIONS.map((opt) => <option key={opt.id || "auto"} value={opt.id} className="bg-sheet text-ink">{opt.label}</option>)}
							</select>
						</label>
					</div>
					{testStatus && <p role={testStatus.ok ? "status" : "alert"} data-provider-key-test-status={testStatus.ok ? "ok" : "error"} className={`text-caption ${testStatus.ok ? "text-ok-ink" : "text-danger-ink"}`}>{testStatus.text}</p>}
					{changingActiveUrl && <p role="alert" className="text-caption text-danger-ink">切换地址后，历史对话和图片可能会发送到新地址。</p>}
					{!changingActiveUrl &&
						<label className="flex min-h-6 items-center gap-2 py-0.5 text-caption text-muted">
							<input
								type="checkbox" data-provider-key-input="setAsRuntime" checked={setAsRuntime} disabled={formDisabled} onChange={(e) => setSetAsRuntimeOverride(e.target.checked)}
								className="size-4 rounded accent-accent" />
							<span>保存后立即设为当前默认 API 服务（同时将主对话与后台任务切换为 API）</span>
						</label>}
					{showModelField && <div className="space-y-1.5">
						<label className="block space-y-1">
							<span className="block text-caption font-medium text-ink">默认模型{provider === "custom" ? "" : "（可选）"}</span>
							<input
								data-provider-key-input="model" value={model} disabled={formDisabled} placeholder={preservedModel ? `留空则保留当前模型（${preservedModel}）` : "填写服务商提供的模型 ID"}
								onChange={(e) => setModel(e.target.value)} className={inputCls} />
							<span className="block text-caption text-muted">
								{preservedModel
									? "留空时保留当前默认模型；若新地址模型名不同可直接修改。" : provider === "custom" ? (submitSetAsRuntime ? "建议填写该服务支持的模型。留空且无法确定模型时，会清除之前的默认模型。" : "建议选择或填写该服务支持的模型，保存后点击「设为默认」即可直接启用。") : "留空时使用服务商的默认模型。"}
							</span>
						</label>
						{suggestedModels.length > 0 &&
							<div className="flex flex-wrap gap-1.5" data-provider-key-model-suggestions="">
								{suggestedModels.map((m) =>
									<button
										key={m} type="button" disabled={formDisabled} data-provider-key-model-option={m} onClick={() => setModel(m)}
										className={`rounded border px-2 py-0.5 font-mono text-caption ${model.trim() === m ? "border-accent bg-selected text-ink" : "border-rule bg-well/40 text-ink-2 hover:border-edge"}`}>
										{m}
									</button>)}
							</div>}
					</div>}
					{error &&
						<div
							role="alert" data-provider-key-error=""
							className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-edge bg-danger-surface px-3.5 py-2 text-caption text-danger-ink"><span>{error}</span>
							{loadFailed && !ownerBlocked && <Button type="button" size="sm" variant="secondary" data-provider-key-retry="" onClick={() => setLoadAttempt((n) => n + 1)}>重试</Button>}
						</div>}
					<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
						<div className="min-w-0 text-caption text-muted">{savedMsg && <span role="status" data-provider-key-saved="" className="inline-flex items-center gap-1.5 font-medium text-ok-ink"><Check className="size-3.5 shrink-0" aria-hidden="true" /><span>{savedMsg}</span></span>}</div>
						<div className="flex items-center gap-2">
							{editingKey && <Button type="button" size="sm" variant="ghost" disabled={saving || testing} data-provider-key-cancel="" onClick={resetForm}>取消</Button>}
							<Button
								type="button" size="sm" variant="secondary" disabled={formDisabled || saveDisabled} loading={testing} data-provider-key-test="" onClick={() => void handleTestConnectivity()}
								className="rounded-lg">{testing ? "检测中…" : "测试并拉取模型"}
							</Button>
							<Button type="submit" size="sm" variant="primary" disabled={formDisabled || saveDisabled} loading={saving} data-provider-key-save="" className="rounded-lg px-4">
								{changingActiveUrl ? "保存并切换地址" : existingSaved ? "更新配置" : "保存配置"}
							</Button>
						</div>
					</div>
				</form>
			</div>}
		</section>
	);
}

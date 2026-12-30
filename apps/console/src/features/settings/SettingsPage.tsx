import "@/styles/components.css";
import { createImeGuard } from "@/core/state/ime-composition.ts";
import { StyledModelSelect, dedupeModels } from "./StyledModelSelect.tsx";
import { useLatest } from "@/ui/use-latest.ts";
import { apiEffortLevels, clampEffort, cliEffortLevels } from "@leaf/platform/model-effort";
import type { SkinId, ThemeMode } from "@/core/protocol/types.ts";
import { registerRouteLeaveGuard, type SpendWindow } from "@/core/state/app-route.ts";
import { writeUi } from "@/core/state/ui-prefs.ts";
import { setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { isLocalHostAccess, isNativeDesktopHost, modKeyLabel, writeSendShortcut, type SendShortcutMode } from "@/core/state/platform.ts";
import { asRecord, errorMessage, pickString } from "@/core/state/utils.ts";
import {
	formatActiveRuntimeDisplay, getRuntimeModeMeta, normalizeRuntimeMode, notifySettingsUpdated,
	publishActiveRuntimeConfig, RUNTIME_TO_CLI_ID, RUNTIME_MODE_OPTIONS, subscribeSettingsUpdated, type RuntimeMode,
} from "@/data/active-runtime.ts";
import { useRuntimeSnapshot } from "@/data/runtime-config.ts";
import { isRootActor } from "@/core/state/actor-label.ts";
import { useActors } from "@/data/sync-store.ts";
import { apiFetch, resolveApiUrl } from "@/data/api.ts";
import { coldCache, type ColdCache } from "@/data/cold-cache.ts";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { getDesktopNotifyPermission, requestDesktopNotifyPermission, sendDesktopNotification, type DesktopNotifyPermission } from "@/data/desktop-notify.ts";
import { checkDesktopUpdate, desktopUpdateLabel, useDesktopUpdateState } from "@/data/desktop-update.ts";
import { Badge } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { CliConcurrency, readCliConcurrency } from "@/features/settings/onboarding/CliConcurrency.tsx";
import type { ImportReadiness } from "@/data/desktop/contracts.ts";
import { detectHostPlatform } from "@/data/desktop/workspace-path.ts";
import { detectNativeDesktopHostBridge } from "@/data/desktop/native-bridge-detect.ts";
import { useCliModelCatalogs, type CliCatalogState } from "@/data/desktop/use-cli-model-catalogs.ts";
import { formatDisplayVersion } from "@/core/desktop-format.ts";
import { DesktopSettings } from "./DesktopSettings.tsx";
import { Activity, ArrowLeft, Bell, Check, ChevronRight, Coins, Cpu, ExternalLink, FolderOpen, Info, LogOut, Palette, RefreshCw, SlidersHorizontal, Terminal, Wrench } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useAppearance, useUi, FONT_SIZE_OPTIONS, SKIN_OPTIONS, THEME_OPTIONS, type FontSizeScale } from "./skin-storage.ts";
import { ProviderKeysSection, type ProviderCredentialSummary } from "./ProviderKeysSection.tsx";
import { WorkspaceBackupSection } from "./WorkspaceBackupSection.tsx";
import { CliHistoryImportCard } from "./onboarding/CliHistoryImportCard.tsx";
import { DiagnosticsSection } from "./DiagnosticsSection.tsx";
import { MemoryAndTimers } from "./MemoryAndTimers.tsx";
import { RuntimePoolsSection } from "./RuntimePoolsSection.tsx";
import { SpendQuotaView } from "./SpendQuotaView.tsx";
import { onboardingFetch } from "./onboarding-status.ts";
import { useSettingsToc } from "./use-settings-toc.ts";
const ChannelsSection = lazy(() => import("./ChannelsSection.tsx"));
type CliStatus = NonNullable<CliCatalogState["status"]> | "待确认" | "未配置";
interface SettingsPageProps {
	skin?: SkinId; theme?: ThemeMode; fontSize?: FontSizeScale; spendWindow?: SpendWindow;
	onSkinChange?: (skin: SkinId) => void; onThemeChange?: (theme: ThemeMode) => void; onFontSizeChange?: (size: FontSizeScale) => void; onSpendWindowChange?: (win: SpendWindow) => void;
	onOpenIssue?: (id: string) => void; onBack?: () => void; onOpenSetup?: () => void; onOpenDiscovery?: () => void; onOpenResources?: () => void; onOpenConversations?: () => void; onSignOut?: () => void | Promise<void>;
	showDesktopCapabilities?: boolean; showDesktopUpdateCheck?: boolean; fetchImpl?: typeof fetch; spendCache?: ColdCache;
}
interface ModelSnapshot<T extends string | number> { root: string; worker: string; tool: string; projRt: RuntimeMode; rootRt: RuntimeMode; effort: string; compact: T; }
interface WireSettingsResponse {
	managedRuntime?: boolean;
	ok?: boolean; error?: string; message?: string; workspaceError?: string; workspaceSyncOk?: boolean;
	models?: unknown[]; file?: { rootModel?: string }; settings?: Record<string, unknown>;
	fields?: Array<{ key?: string; value?: unknown; changed?: unknown }>; credentials?: ProviderCredentialSummary[]; appVersion?: string; about?: { build?: string };
}
const NUMERIC_VERSION = /^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, DEFAULT_COMPACT_AT_TOKENS = 300_000, MIN_COMPACT_TOKENS = 4_000, MAX_COMPACT_TOKENS = 2_000_000;
const COMPACT_PRESETS = [{ id: "light", tokens: 100_000 }, { id: "balanced", tokens: 200_000 }, { id: "long", tokens: DEFAULT_COMPACT_AT_TOKENS }, { id: "max", tokens: 500_000 }];
const THINKING_META: Readonly<Record<string, readonly [string, string]>> = {
	none: ["关闭", "最快响应，不做额外推理展开"], minimal: ["极低", "极简思考，尽量降低延迟与消耗"], low: ["低", "轻量推理，适合常规问答与简单改动"],
	medium: ["中 · 推荐", "速度与推理深度均衡"], high: ["高", "深度推演，适合复杂架构与排障"], xhigh: ["极高", "超深度推演，适合复杂推理与长链路任务"],
	max: ["最大", "模型最高思考上限，最大化推理深度"], persistent: ["持久", "持续深度推理模式"],
};
const cliFor = (runtimeMode: RuntimeMode, model: string) => RUNTIME_TO_CLI_ID[formatActiveRuntimeDisplay({ runtimeMode, model }).runtimeMode];
const CLI_ID_TO_RUNTIME = Object.fromEntries(Object.entries(RUNTIME_TO_CLI_ID).filter((e): e is [RuntimeMode, string] => Boolean(e[1])).map(([rt, cli]) => [cli, rt])) as Record<string, RuntimeMode>;
const hasExplicitRuntime = (res: WireSettingsResponse, keys: readonly string[]) => keys.some((k) => res.settings?.[k] !== undefined)
	|| (Array.isArray(res.fields) && keys.some((k) => { const f = res.fields!.find((e) => e.key === k); return Boolean(f && (f.changed !== undefined || (typeof f.value === "string" && f.value.trim() && f.value.trim() !== "api"))); }));
const formatThinkingOption = (id: string) => ({ id, label: THINKING_META[id]?.[0] ?? id, hint: THINKING_META[id]?.[1] ?? `模型思考深度：${id}` });
const fmtManagedTokens = (n: number) => n >= 1e8 ? `${(n / 1e8).toFixed(n % 1e8 === 0 ? 1 : 2)} 亿` : n >= 1e4 ? `${Math.round(n / 1e4)} 万` : n.toLocaleString();
function inferBareApiVendor(rawModel: string): "openai" | "anthropic" | "gemini" | null {
	const lower = rawModel.trim().toLowerCase();
	if (/[/:]/.test(lower)) return null;
	return /^(gpt-|gpt5|codex|o[1-9](?:$|[-._]))/.test(lower) ? "openai" : lower.startsWith("claude") ? "anthropic" : lower.startsWith("gemini") ? "gemini" : null;
}
function extractRawSetting(payload: WireSettingsResponse, keys: readonly string[]): unknown {
	for (const key of keys) if (payload.settings?.[key] !== undefined) return payload.settings[key];
	if (Array.isArray(payload.fields)) return keys.map(key => payload.fields!.find(f => f.key === key)?.value).find(v => v !== undefined);
}
const extractStringSetting = (payload: WireSettingsResponse, keys: readonly string[]) => pickString(extractRawSetting(payload, keys)) ?? null;
function extractNumericSetting(payload: WireSettingsResponse, keys: readonly string[]): number | null {
	const raw = extractRawSetting(payload, keys), num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
	return Number.isFinite(num) && num > 0 ? Math.round(num) : null;
}
const readConcurrency = (res: WireSettingsResponse) => readCliConcurrency({ ...res.settings, maxConcurrent: extractNumericSetting(res, ["maxConcurrent"]) });
const normalizeThinkingLevel = (raw: string | null): string => raw?.trim().toLowerCase() || "medium";
const parseIntegerInput = (raw: string): number => { const c = raw.replace(/[,\s_]/g, "").trim(); return c ? Number(c) : NaN; };
const defaultModelTarget = (rt: RuntimeMode, cat: CliCatalogState | undefined, fileRoot: string, actorCliModel?: string | null) =>
	rt !== "api" ? ((cat?.defaultModel || actorCliModel) ? `${getRuntimeModeMeta(rt).shortLabel} 默认（${cat?.defaultModel || actorCliModel}）` : `${getRuntimeModeMeta(rt).shortLabel} 内置默认`) : fileRoot || "当前服务默认模型";
function SegmentedGroup<T extends string>({ label, options, value, onChange, disabled, dataAttr, compactPad }: {
	label: string; options: readonly { id: T; label: string }[]; value: T; onChange: (next: T) => void; disabled?: boolean; dataAttr: (id: T) => Record<string, string>; compactPad?: boolean;
}) {
	return <div role="group" aria-label={label} data-touch-compact="" className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-rule/80 bg-segment-track p-0.5">
		{options.map((opt) => <button key={opt.id} type="button" disabled={disabled} aria-pressed={value === opt.id} onClick={() => onChange(opt.id)} {...dataAttr(opt.id)}
			className={[compactPad ? "rounded-[6px] px-2.5 py-1 text-caption font-medium transition-all max-md:px-3 max-md:py-1.5" : "rounded-[6px] px-3 py-1 text-caption font-medium whitespace-nowrap transition-all max-md:py-1.5", value === opt.id ? "bg-segment-on text-ink" : "text-muted hover:text-ink"].join(" ")}>{opt.label}</button>)}
	</div>;
}
function RuntimePillGroup({ label, value, onChange, disabled, keyPrefix, statuses, options }: {
	options: readonly { id: RuntimeMode; label: string; shortLabel: string; hint: string }[];
	statuses: Partial<Record<RuntimeMode, CliStatus>>; label: string; value: RuntimeMode; onChange: (next: RuntimeMode) => void; disabled?: boolean; keyPrefix: "rootRuntime" | "projectRuntime";
}) {
	return <div role="group" aria-label={label} data-touch-compact="" className="flex flex-wrap items-center gap-1.5">
		{options.map((opt) => <button key={opt.id} type="button" disabled={disabled} aria-pressed={value === opt.id} title={opt.hint} onClick={() => onChange(opt.id)} data-runtime-option={`${keyPrefix}:${opt.id}`}
			className={`inline-flex h-8 items-center rounded-lg border px-3 text-caption font-medium whitespace-nowrap transition-all ${value === opt.id ? "border-transparent bg-selected text-ink" : "border-rule bg-well/40 text-muted hover:border-card-edge hover:bg-hover hover:text-ink"} ${disabled ? "opacity-60" : ""}`}
			>{opt.shortLabel}{(RUNTIME_TO_CLI_ID[opt.id] || opt.id === "api") && statuses[opt.id] &&
				<span className="shrink-0 truncate text-left" title={statuses[opt.id]}>{` · ${statuses[opt.id]}`}</span>}</button>)}
	</div>;
}
function ToggleSwitch({ checked, disabled, ariaLabel, prefKey, onClick }: { checked: boolean; disabled?: boolean; ariaLabel: string; prefKey: string; onClick: () => void }) {
	return <button type="button" role="switch" aria-label={ariaLabel} aria-checked={checked} disabled={disabled} data-pref-switch={prefKey} onClick={onClick}
		className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-pill border transition-colors disabled:opacity-50 ${checked ? "border-transparent bg-accent" : "border-edge bg-well"}`}>
		<span aria-hidden="true" style={{ transform: checked ? "translateX(22px)" : "translateX(4px)" }} className="inline-block size-4 rounded-pill bg-sheet shadow-soft transition-transform" />
	</button>;
}
function parseWireSettings(res: WireSettingsResponse, actorCli: RuntimeMode | null, prevImports: Record<string, unknown> | null, fallbacks?: ModelSnapshot<number>) {
	const fileRoot = pickString(res?.file?.rootModel) ?? "", rawModels = Array.isArray(res?.models) ? res.models.filter((m): m is string => typeof m === "string") : [];
	const settings = asRecord(res.settings), imports = settings ? asRecord(settings["desktop.imports"]) : prevImports;
	const nextRoot = (settings ? pickString(settings["model.root"]) : extractStringSetting(res, ["model.root"]) ?? fallbacks?.root) ?? "";
	const rawWorker = settings ? (settings.worker !== undefined ? settings.worker : settings["model.worker"] !== undefined ? settings["model.worker"] : settings["model.project"]) : extractRawSetting(res, ["worker", "model.worker", "model.project"]);
	const nextWorker = pickString(rawWorker) ?? (settings ? "" : fallbacks?.worker ?? ""), nextTool = (settings ? pickString(settings["model.tool"]) : extractStringSetting(res, ["model.tool"]) ?? fallbacks?.tool) ?? "";
	const credentials = Array.isArray(res.credentials) ? res.credentials.filter((c): c is ProviderCredentialSummary => Boolean(c && typeof c.provider === "string")) : null;
	const nextProvider = extractStringSetting(res, ["activeProviderKind", "providerKind"]) ?? res.credentials?.find((c) => c?.configured && c.provider)?.provider ?? null;
	const explicitRootRt = Boolean(fallbacks?.rootRt) || hasExplicitRuntime(res, ["rootRuntime", "runtime.root", "runtimeMode"]);
	const explicitProjRt = Boolean(fallbacks?.projRt) || hasExplicitRuntime(res, ["projectRuntime", "runtime.project", "runtimeMode"]);
	const importPrimaryCli = typeof imports?.primaryCodingCliId === "string" ? CLI_ID_TO_RUNTIME[imports.primaryCodingCliId] : undefined;
	const hasConfiguredCred = Array.isArray(res.credentials) && res.credentials.some((c) => c?.configured);
	const inferredCliRt = actorCli ?? (!hasConfiguredCred && (nextProvider?.toLowerCase() === "local_cli" || Array.isArray(res.credentials)) && importPrimaryCli ? importPrimaryCli : null);
	const nextProjRt = !explicitProjRt && inferredCliRt ? inferredCliRt : normalizeRuntimeMode(extractStringSetting(res, ["projectRuntime", "runtime.project", "runtimeMode"]) ?? fallbacks?.projRt ?? null);
	const nextRootRt = !explicitRootRt && inferredCliRt ? inferredCliRt : normalizeRuntimeMode(extractStringSetting(res, ["rootRuntime", "runtime.root", "runtimeMode"]) ?? fallbacks?.rootRt ?? null);
	const nextEffort = normalizeThinkingLevel(extractStringSetting(res, ["reasoningEffort"]) ?? fallbacks?.effort ?? null), nextCompact = extractNumericSetting(res, ["compactAtTokens", "compactTrigger"]) ?? fallbacks?.compact ?? null;
	const rawVer = pickString(res.appVersion, extractStringSetting(res, ["appVersion"]), res.about?.build);
	return {
		fileRoot, rawModels, credentials, providerKind: nextProvider ? nextProvider.toLowerCase() : null, hasEmptyCredentials: Boolean(credentials && credentials.length === 0),
		concurrency: settings ? readConcurrency(res) : null, imports, explicitRootRt, explicitProjRt, hasCompact: nextCompact !== null,
		snap: { root: nextRoot, worker: nextWorker, tool: nextTool, projRt: nextProjRt, rootRt: nextRootRt, effort: nextEffort, compact: String(nextCompact ?? DEFAULT_COMPACT_AT_TOKENS) },
		workspace: extractStringSetting(res, ["workspaceDir"]), ver: rawVer && NUMERIC_VERSION.test(rawVer) ? rawVer : null,
	};
}
export function SettingsPage({
	skin: controlledSkin, theme: controlledTheme, fontSize: controlledFontSize, spendWindow: controlledSpendWindow,
	onSkinChange, onThemeChange, onFontSizeChange, onSpendWindowChange, onOpenIssue, onBack, onOpenSetup, onOpenDiscovery, onOpenResources, onOpenConversations, onSignOut, showDesktopCapabilities, showDesktopUpdateCheck, fetchImpl, spendCache,
}: SettingsPageProps) {
	const appearance = useAppearance(), skin = controlledSkin ?? appearance.skin, theme = controlledTheme ?? appearance.theme, fontSize = controlledFontSize ?? appearance.fontSize;
	const [innerSpendWindow, setInnerSpendWindow] = useState<SpendWindow>(controlledSpendWindow ?? "24h"), spendWindow = controlledSpendWindow ?? innerSpendWindow;
	const desktopNotifyEnabled = useUi("desktopNotify"), sendShortcut = useUi("sendShortcut"), hintsEnabled = useUi("hints");
	const [desktopNotifyPerm, setDesktopNotifyPerm] = useState<DesktopNotifyPermission>(() => getDesktopNotifyPermission()), [desktopNotifyBusy, setDesktopNotifyBusy] = useState(false);
	const prefs = { toastNotify: useUi("toastNotify"), cmdKShortcut: useUi("cmdKShortcut") };
	const activeFetch = fetchImpl ?? fetch, settingsKey = resolveApiUrl("/api/settings"), toolKey = resolveApiUrl("/api/onboarding/local-tools");
	const runtimeSnapshot = useRuntimeSnapshot(), managedRuntime = runtimeSnapshot?.managedRuntime === true;
	const rootActor = useActors().find(isRootActor), rootWorkDir = rootActor?.workDir?.trim();
	const rootActorDisplay = useMemo(() => formatActiveRuntimeDisplay({ runtimeMode: "harness", model: rootActor?.model }), [rootActor?.model]);
	const readCachedSettings = () => { const hit = coldCache.peek<{ source: typeof fetch; res: WireSettingsResponse }>(settingsKey); return hit?.source === activeFetch ? hit.res : null; };
	const cacheSettings = (res: WireSettingsResponse, mergePrev = false) => {
		const prev = mergePrev ? readCachedSettings() : null;
		const next: WireSettingsResponse = prev ? {
			...prev, ...res, settings: { ...prev.settings, ...res.settings },
			models: res.models ?? prev.models, credentials: res.credentials ?? prev.credentials, file: res.file ?? prev.file,
		} : res;
		coldCache.set(settingsKey, { source: activeFetch, res: next });
	};
	const [initCached] = useState(() => { const res = readCachedSettings(); return res ? parseWireSettings(res, rootActorDisplay.isLocalCli ? rootActorDisplay.runtimeMode : null, null) : null; });
	const [availableModels, setAvailableModels] = useState<string[]>(() => initCached ? dedupeModels([...initCached.rawModels, initCached.fileRoot]) : []), [fileRootModel, setFileRootModel] = useState(() => initCached?.fileRoot ?? "");
	const [providerKind, setProviderKind] = useState<string | null>(() => initCached?.providerKind ?? null), [serverCredentials, setServerCredentials] = useState<ProviderCredentialSummary[] | null>(() => initCached?.credentials ?? null);
	const [cliConcurrency, setCliConcurrency] = useState(() => initCached?.concurrency ?? readCliConcurrency({})), [inventory, setInventory] = useState(() => coldCache.peek<{ source: typeof fetch; statuses: Record<string, CliStatus>; key: string; scannedAt?: number }>(toolKey));
	const localTools = inventory?.key === toolKey && inventory.source === activeFetch ? inventory.statuses : null;
	const scanSeq = useRef(0);
	const updateInventory = (codingClis: readonly { id: string; readiness: string }[]) => {
		const statuses = Object.fromEntries<CliStatus>(codingClis.map(({ id, readiness }) => [id, readiness === "ready" ? "已就绪" : readiness === "needs_sign_in" ? "需登录" : readiness === "unknown" ? "待确认" : "不支持"]));
		const next = { source: activeFetch, statuses, key: toolKey, scannedAt: Date.now() };
		coldCache.set(toolKey, next); setInventory(next);
	};
	const [signingOut, setSigningOut] = useState(false), [cliLoginReq, setCliLoginReq] = useState<{ cli: string; seq: number } | null>(null);
	const requestCliLogin = (cli: string) => setCliLoginReq((p) => ({ cli, seq: (p?.seq ?? 0) + 1 }));
	const [usageRefresh, setUsageRefresh] = useState(0), [spendRefresh, setSpendRefresh] = useState(0);
	const [form, setForm] = useState<ModelSnapshot<string>>(() => initCached?.snap ?? { root: "", worker: "", tool: "", projRt: "api", rootRt: "api", effort: "medium", compact: String(DEFAULT_COMPACT_AT_TOKENS) });
	const { root: rootModel, worker: workerModel, tool: toolModel, projRt: projectRuntime, rootRt: rootRuntime, effort: thinkingLevel, compact: compactTokensInput } = form;
	const patchForm = (patch: Partial<ModelSnapshot<string>>, clearErr = false) => { setForm((p) => ({ ...p, ...patch })); setModelSavedMsg(null); if (clearErr) setModelError(null); };
	const [savedWorkspace, setSavedWorkspace] = useState(() => initCached?.workspace ?? ""), [workspaceDraft, setWorkspaceDraft] = useState<string | null>(null);
	const currentWorkspace = savedWorkspace || rootWorkDir || "";
	const rootActorCliRef = useLatest(rootActorDisplay.isLocalCli ? rootActorDisplay.runtimeMode : null), explicitRtRef = useRef({ root: initCached?.explicitRootRt ?? true, proj: initCached?.explicitProjRt ?? true });
	const platform = detectHostPlatform();
	const nativeBridge = useMemo(() => detectNativeDesktopHostBridge(), []);
	const [quickHotkeyOn, setQuickHotkeyOn] = useState(() => { try { return localStorage.getItem("leaf.ui.quickDispatchHotkey") === "true"; } catch { return false; } }), [quickHotkeyBusy, setQuickHotkeyBusy] = useState(false);
	const [pickingWorkspace, setPickingWorkspace] = useState(false), [pickerError, setPickerError] = useState(false);
	const [version, setVersion] = useState(() => initCached?.ver ?? ""), [advancedOpen, setAdvancedOpen] = useState(false), [providerKeysExpandSeq, setProviderKeysExpandSeq] = useState(0);
	const openProviderKeys = () => { setProviderKeysExpandSeq((n) => n + 1); document.querySelector<HTMLElement>("[data-settings-provider-keys]")?.scrollIntoView?.({ behavior: "smooth", block: "start" }); };
	const localAccess = showDesktopCapabilities ?? isLocalHostAccess(), canShowDesktopCapabilities = !managedRuntime && localAccess, canShowDesktopUpdateCheck = showDesktopUpdateCheck ?? isNativeDesktopHost();
	const updateState = useDesktopUpdateState();
	const [loadingModelConfig, setLoadingModelConfig] = useState(() => !initCached), [hydratedModelConfig, setHydratedModelConfig] = useState(() => Boolean(initCached)), [savingModelConfig, setSavingModelConfig] = useState(false);
	const [modelConfigLoadAttempt, setModelConfigLoadAttempt] = useState(0), [modelError, setModelError] = useState<string | null>(null), [modelSavedMsg, setModelSavedMsg] = useState<string | null>(null);
	const [savedSnapshot, setSavedSnapshot] = useState<ModelSnapshot<string> | null>(() => initCached?.snap ?? null);
	const mountedRef = useRef(true), modelConfigRequestIdRef = useRef(0), appliedConfigReqIdRef = useRef(0), savedImportsRef = useRef<Record<string, unknown> | null>(initCached?.imports ?? null);
	const loadSeqRef = useRef(0), saveSeqRef = useRef(0), syncInFlightRef = useRef(false), pendingSyncForceRef = useRef<boolean | null>(null);
	const [formIme] = useState(createImeGuard);
	const formImeProps = { ...formIme.props, onKeyDown: (e: ReactKeyboardEvent) => { if (formIme.guard(e) && e.key === "Enter") e.preventDefault(); } };
	const formRef = useLatest({ ...form, snap: savedSnapshot });
	const syncFromServerRef = useRef<(forceRuntime?: boolean, broadcast?: boolean) => void>(() => undefined), selfNotifyRef = useRef(false);
	const emitSettingsUpdated = () => { selfNotifyRef.current = true; try { notifySettingsUpdated(); } finally { selfNotifyRef.current = false; } };
	const readQuickHotkeyEnabled = (c: unknown): { enabled: boolean; conflict: boolean } => {
		const dc = (c as { desktopControl?: { quickDispatchHotkeyEnabled?: boolean; quickDispatchHotkeyRegistered?: boolean }; quickDispatchHotkeyRegistered?: boolean } | null | undefined)?.desktopControl;
		const reg = dc?.quickDispatchHotkeyRegistered ?? (c as { quickDispatchHotkeyRegistered?: boolean } | null | undefined)?.quickDispatchHotkeyRegistered;
		const want = dc?.quickDispatchHotkeyEnabled === true;
		return { enabled: want && reg !== false, conflict: want && reg === false };
	};
	useEffect(() => {
		const g = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>) : {};
		const hasHostEvents = Boolean((g.__TAURI__ as { event?: { listen?: unknown } } | undefined)?.event?.listen || (g.__LEAF_DESKTOP_BRIDGE__ as { subscribe?: unknown; listen?: unknown } | undefined)?.subscribe || (g.__LEAF_DESKTOP_BRIDGE__ as { listen?: unknown } | undefined)?.listen);
		if (!nativeBridge?.getCapabilityConfig || !hasHostEvents) return;
		let alive = true;
		const sync = (on: boolean) => { setQuickHotkeyOn(on); try { localStorage.setItem("leaf.ui.quickDispatchHotkey", String(on)); } catch { /* ignore */ } };
		void Promise.resolve(nativeBridge.getCapabilityConfig()).then((c) => { if (alive && c) sync(readQuickHotkeyEnabled(c).enabled); }).catch(() => undefined);
		const off = nativeBridge.subscribe?.((ev) => { if (alive && ev.type === "config") sync(readQuickHotkeyEnabled(ev.config).enabled); });
		return () => { alive = false; off?.(); };
	}, [nativeBridge]);
	useEffect(() => subscribeSettingsUpdated(() => { if (!selfNotifyRef.current) { syncFromServerRef.current(false, false); setSpendRefresh(n => n + 1); } }), []);
	useEffect(() => {
		mountedRef.current = true;
		const syncPerm = () => setDesktopNotifyPerm(getDesktopNotifyPermission());
		if (typeof window !== "undefined") { window.addEventListener("focus", syncPerm); document.addEventListener("visibilitychange", syncPerm); }
		return () => { mountedRef.current = false; if (typeof window !== "undefined") { window.removeEventListener("focus", syncPerm); document.removeEventListener("visibilitychange", syncPerm); } };
	}, []);
	const applySettingsPayload = (res: WireSettingsResponse, fallbacks?: ModelSnapshot<number>, syncOpts?: { preserveDirty?: boolean; forceRuntime?: boolean }) => {
		const p = parseWireSettings(res, rootActorCliRef.current, savedImportsRef.current, fallbacks), cur = formRef.current, prevSnap = syncOpts?.preserveDirty ? cur.snap : null, forceRt = Boolean(syncOpts?.forceRuntime);
		if (p.fileRoot || forceRt) setFileRootModel(p.fileRoot);
		if (p.concurrency) setCliConcurrency(p.concurrency);
		savedImportsRef.current = p.imports;
		if (p.credentials) setServerCredentials(p.credentials);
		if (p.providerKind) setProviderKind(p.providerKind); else if (p.hasEmptyCredentials) setProviderKind(null);
		explicitRtRef.current = { root: p.explicitRootRt, proj: p.explicitProjRt };
		const pick = <T,>(curVal: T, prevVal: T, nextVal: T, force = false): T => (!prevSnap || force || curVal === prevVal || nextVal !== prevVal ? nextVal : curVal);
		setAvailableModels((prev) => dedupeModels([...p.rawModels, ...(forceRt ? [p.fileRoot] : fallbacks || prevSnap ? prev : [p.fileRoot])]));
		setForm({
			root: pick(cur.root, prevSnap?.root ?? p.snap.root, p.snap.root, forceRt), worker: pick(cur.worker, prevSnap?.worker ?? p.snap.worker, p.snap.worker),
			tool: pick(cur.tool, prevSnap?.tool ?? p.snap.tool, p.snap.tool), projRt: pick(cur.projRt, prevSnap?.projRt ?? p.snap.projRt, p.snap.projRt, forceRt),
			rootRt: pick(cur.rootRt, prevSnap?.rootRt ?? p.snap.rootRt, p.snap.rootRt, forceRt), effort: pick(cur.effort, prevSnap?.effort ?? p.snap.effort, p.snap.effort),
			compact: p.hasCompact ? (prevSnap && cur.compact.trim() !== prevSnap.compact && p.snap.compact === prevSnap.compact ? cur.compact : p.snap.compact) : cur.compact,
		});
		setSavedSnapshot(p.snap);
		if (p.workspace) setSavedWorkspace(p.workspace);
		if (p.ver) setVersion(p.ver);
		const effRoot = p.snap.root || (p.snap.rootRt === "api" ? (p.fileRoot || fileRootModel) : "");
		const effWorker = p.snap.worker || (p.snap.projRt === p.snap.rootRt ? effRoot : p.snap.projRt === "api" ? (p.fileRoot || fileRootModel) : "");
		// The settings route can resolve before the app's initial runtime request.
		publishActiveRuntimeConfig({ rootRuntime: p.snap.rootRt, projectRuntime: p.snap.projRt, rootModel: effRoot, workerModel: effWorker, providerKind: p.providerKind, loaded: true,
			...(res.managedRuntime && { managedRuntime: true }) });
	};
	syncFromServerRef.current = (forceRuntime = false, broadcast = true) => {
		if (syncInFlightRef.current) { pendingSyncForceRef.current = pendingSyncForceRef.current === true || forceRuntime; return; }
		syncInFlightRef.current = true;
		const reqId = ++modelConfigRequestIdRef.current;
		void apiFetch<WireSettingsResponse>("/api/settings", { method: "GET", fetchImpl }).then((res) => {
			if (!mountedRef.current || reqId <= appliedConfigReqIdRef.current || pendingSyncForceRef.current !== null) return;
			appliedConfigReqIdRef.current = reqId; cacheSettings(res); applySettingsPayload(res, undefined, { preserveDirty: true, forceRuntime });
			setHydratedModelConfig((wasHydrated) => { if (!wasHydrated || forceRuntime) setModelError(null); return true; });
			setLoadingModelConfig(false); if (forceRuntime) setModelSavedMsg(null); if (broadcast) emitSettingsUpdated();
		}).catch(() => undefined).finally(() => {
			syncInFlightRef.current = false;
			const nextForce = pendingSyncForceRef.current; pendingSyncForceRef.current = null;
			if (nextForce !== null && mountedRef.current) syncFromServerRef.current(nextForce, broadcast);
		});
	};
	const fetchProbe = useMemo(() => onboardingFetch(fetchImpl), [fetchImpl]);
	useEffect(() => {
		const controller = new AbortController(), loadSeq = ++loadSeqRef.current, reqId = ++modelConfigRequestIdRef.current;
		const current = () => !controller.signal.aborted && mountedRef.current && loadSeqRef.current === loadSeq;
		appliedConfigReqIdRef.current = reqId - 1;
		const cached = modelConfigLoadAttempt === 0 ? readCachedSettings() : null;
		if (cached) { applySettingsPayload(cached, undefined, { preserveDirty: true }); setLoadingModelConfig(false); setHydratedModelConfig(true); }
		else { setLoadingModelConfig(true); setHydratedModelConfig(false); setSavedSnapshot(null); }
		setSavingModelConfig(false); setModelError(null); setModelSavedMsg(null);
		apiFetch<WireSettingsResponse>("/api/settings", { method: "GET", signal: controller.signal, fetchImpl })
			.then((res) => { if (current() && reqId > appliedConfigReqIdRef.current) { appliedConfigReqIdRef.current = reqId; cacheSettings(res); applySettingsPayload(res, undefined, cached ? { preserveDirty: true } : undefined); setHydratedModelConfig(true); setModelError(null); } })
			.catch((err: unknown) => { if (current() && reqId > appliedConfigReqIdRef.current && !cached) { setHydratedModelConfig(false); setModelError(`加载设置失败：${errorMessage(err, "加载模型设置失败")}`); } })
			.finally(() => { if (current()) setLoadingModelConfig(false); });
		if (managedRuntime) return () => controller.abort();
		const scanId = ++scanSeq.current;
		apiFetch<{ ok: boolean; codingClis: { id: string; readiness: string }[] }>(modelConfigLoadAttempt ? "/api/onboarding/local-tools" : "/api/onboarding/local-tools?quick=1", { signal: controller.signal, fetchImpl: fetchProbe }).then((scan) => {
			if (current() && scanId === scanSeq.current && scan?.ok && Array.isArray(scan.codingClis)) updateInventory(scan.codingClis);
		}).catch(() => undefined);
		return () => controller.abort();
	}, [fetchImpl, fetchProbe, modelConfigLoadAttempt, toolKey, settingsKey, activeFetch, managedRuntime]);
	const configuredApi = serverCredentials?.filter((c) => c.configured) ?? [];
	const activeApiCred = configuredApi.find(c => c.provider === providerKind && c.isDefaultProfile) ?? configuredApi.find(c => c.provider === providerKind) ?? configuredApi[0];
	const apiDefault = activeApiCred?.model?.trim() || fileRootModel;
	const rootTarget = rootModel.trim() || (RUNTIME_TO_CLI_ID[rootRuntime] ? "" : apiDefault), workerTarget = workerModel.trim() || (projectRuntime === rootRuntime ? rootTarget : RUNTIME_TO_CLI_ID[projectRuntime] ? "" : apiDefault);
	const rootLoginCli = cliFor(rootRuntime, rootTarget), workerCli = cliFor(projectRuntime, workerTarget);
	const cliCatalogs = useCliModelCatalogs(!managedRuntime && hydratedModelConfig ? dedupeModels([rootLoginCli, workerCli, ...cliConcurrency.tools.map(t => t.id)]) : [], savedWorkspace, usageRefresh, fetchProbe, resolveApiUrl,
		dedupeModels([rootLoginCli, savedSnapshot && projectRuntime !== savedSnapshot.projRt ? workerCli : undefined]));
	const [providerRefresh, setProviderRefresh] = useState(0);
	const needsApi = !managedRuntime && hydratedModelConfig && Boolean((providerKind && providerKind !== "local_cli") || activeApiCred || serverCredentials?.some(c => c.baseUrl)) && [rootRuntime, projectRuntime].some(rt => rt === "api" || rt === "harness");
	const apiModelsKey = `${resolveApiUrl("/api/settings/provider-models")}|${providerKind ?? ""}|${activeApiCred?.provider ?? ""}|${activeApiCred?.baseUrl ?? ""}`;
	const readCachedApiModels = () => { const hit = coldCache.peek<{ source: typeof fetch; models: string[]; warning: string | null }>(apiModelsKey); return hit?.source === activeFetch ? hit : null; };
	const [apiModels, setApiModels] = useState<string[] | null>(() => (needsApi ? readCachedApiModels()?.models ?? null : null)), [apiModelsWarning, setApiModelsWarning] = useState<string | null>(() => (needsApi ? readCachedApiModels()?.warning ?? null : null));
	useEffect(() => {
		if (!needsApi) { setApiModels(null); setApiModelsWarning(null); return; }
		const cached = usageRefresh === 0 && modelConfigLoadAttempt === 0 ? readCachedApiModels() : null;
		setApiModels(cached ? cached.models : null); setApiModelsWarning(cached ? cached.warning : null);
		const controller = new AbortController(), signal = controller.signal;
		void apiFetch<{ models?: string[]; warning?: string }>("/api/settings/provider-models", { method: "POST", body: { refresh: usageRefresh > 0 || providerRefresh > 0 }, signal, fetchImpl }).then(res => {
			if (signal.aborted) return;
			const list = Array.isArray(res?.models) ? dedupeModels(res.models) : [], warning = !list.length && typeof res?.warning === "string" ? res.warning.trim() || null : null;
			coldCache.set(apiModelsKey, { source: activeFetch, models: list, warning }); setApiModels(list); setApiModelsWarning(warning);
		}).catch(err => { if (!signal.aborted && !cached) { setApiModels([]); setApiModelsWarning(`获取模型列表失败：${errorMessage(err, "请稍后重试")}`); } });
		return () => controller.abort();
	}, [needsApi, providerRefresh, usageRefresh, fetchImpl, modelConfigLoadAttempt, apiModelsKey, activeFetch]);
	const modelsForRuntime = (rt: RuntimeMode) => {
		const cliId = RUNTIME_TO_CLI_ID[rt]; if (cliId) return cliCatalogs[cliId]?.models ?? [];
		return rt === "harness" ? dedupeModels([...availableModels, ...(apiModels ?? []), ...Object.values(cliCatalogs).flatMap(c => c.models)]) : needsApi ? apiModels ?? [] : availableModels;
	};
	const rootModelOptions = modelsForRuntime(rootRuntime), projectModelOptions = modelsForRuntime(projectRuntime), toolModelOptions = dedupeModels([...rootModelOptions, ...projectModelOptions]);
	const rootCliCatalog = RUNTIME_TO_CLI_ID[rootRuntime] ? cliCatalogs[RUNTIME_TO_CLI_ID[rootRuntime]!] : undefined, projCliCatalog = RUNTIME_TO_CLI_ID[projectRuntime] ? cliCatalogs[RUNTIME_TO_CLI_ID[projectRuntime]!] : undefined;
	const apiLoading = needsApi && apiModels === null, rootLoading = rootRuntime === "api" ? apiLoading : rootCliCatalog?.loading, projectLoading = projectRuntime === "api" ? apiLoading : projCliCatalog?.loading;
	const levelsFor = (rt: RuntimeMode, model: string) => { const cli = cliFor(rt, model); if (!cli) return apiEffortLevels(model, providerKind); const cat = cliCatalogs[cli]; return cliEffortLevels(cli, model || cat?.defaultModel || "", cat?.entries); };
	const effortRows = [{ role: "root", label: "主对话", levels: levelsFor(rootRuntime, rootTarget) }, { role: "worker", label: "后台与子任务", levels: levelsFor(projectRuntime, workerTarget) }];
	const available = new Set(effortRows.flatMap(({ levels }) => levels)), effortOptions = [...new Set([...Object.keys(THINKING_META), ...available])].filter(id => available.has(id)).map(formatThinkingOption);
	const workspaceChanged = workspaceDraft !== null && workspaceDraft.trim() !== currentWorkspace, modelConfigDisabled = loadingModelConfig || !hydratedModelConfig || savingModelConfig || pickingWorkspace;
	const editWorkspace = (path: string) => { setWorkspaceDraft(path); setModelSavedMsg(null); setPickerError(false); };
	async function pickWorkspace() {
		if (modelConfigDisabled || !nativeBridge?.pickWorkspaceDirectory) return;
		setPickingWorkspace(true); setPickerError(false);
		try { const path = await nativeBridge.pickWorkspaceDirectory(); if (path) editWorkspace(path); } catch { setPickerError(true); } finally { setPickingWorkspace(false); }
	}
	const actorInferredCli = rootActorDisplay.isLocalCli ? rootActorDisplay.runtimeMode : null;
	useEffect(() => {
		if (!hydratedModelConfig || !actorInferredCli || explicitRtRef.current.root || !savedSnapshot || savedSnapshot.rootRt !== "api" || rootRuntime !== "api") return;
		const nextProj = !explicitRtRef.current.proj && savedSnapshot.projRt === "api" && projectRuntime === "api" ? actorInferredCli : projectRuntime;
		setForm((p) => ({ ...p, rootRt: actorInferredCli, projRt: nextProj }));
		setSavedSnapshot((s) => (s ? { ...s, rootRt: actorInferredCli, projRt: !explicitRtRef.current.proj && s.projRt === "api" ? actorInferredCli : s.projRt } : s));
		const effWorker = workerModel || (nextProj === actorInferredCli ? rootModel : nextProj === "api" ? fileRootModel : "");
		publishActiveRuntimeConfig({ rootRuntime: actorInferredCli, projectRuntime: nextProj, rootModel, workerModel: effWorker, providerKind, loaded: true });
	}, [actorInferredCli, fileRootModel, hydratedModelConfig, projectRuntime, providerKind, rootModel, rootRuntime, savedSnapshot, workerModel]);
	const [subDirty, setSubDirty] = useState({ provider: false, concurrency: false, budget: false, memory: false });
	const dirtyHandlers = useMemo(() => {
		const set = (key: "provider" | "concurrency" | "budget" | "memory") => (dirty: boolean) => setSubDirty((prev) => (prev[key] === dirty ? prev : { ...prev, [key]: dirty }));
		return { provider: set("provider"), concurrency: set("concurrency"), budget: set("budget"), memory: set("memory") };
	}, []);
	const isModelConfigDirty = savedSnapshot !== null && (
		rootModel.trim() !== savedSnapshot.root || workerModel.trim() !== savedSnapshot.worker || toolModel.trim() !== savedSnapshot.tool ||
		projectRuntime !== savedSnapshot.projRt || rootRuntime !== savedSnapshot.rootRt || thinkingLevel !== savedSnapshot.effort || compactTokensInput.trim() !== savedSnapshot.compact || workspaceChanged
	);
	const hasUnsavedChanges = isModelConfigDirty || subDirty.provider || subDirty.concurrency || subDirty.budget || subDirty.memory;
	const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
	const hasUnsavedRef = useLatest(hasUnsavedChanges), bypassLeaveGuardRef = useRef(false);
	useLayoutEffect(() => registerRouteLeaveGuard((next, _c, proceed) => (
		!hasUnsavedRef.current || bypassLeaveGuardRef.current || next?.tab === "settings" ? null : (setPendingLeave(() => proceed ?? (() => {})), false)
	)), [hasUnsavedRef]);
	useEffect(() => {
		if (!hasUnsavedChanges) { setPendingLeave(null); return; }
		const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [hasUnsavedChanges]);
	const confirmLeave = () => {
		const go = pendingLeave; setPendingLeave(null);
		if (!go) return;
		bypassLeaveGuardRef.current = true;
		try { go(); } finally { queueMicrotask(() => { bypassLeaveGuardRef.current = false; }); }
	};
	const guardLeave = (fn?: () => void) => (fn ? () => { if (!hasUnsavedRef.current || bypassLeaveGuardRef.current) fn(); else setPendingLeave(() => fn); } : undefined);
	const guardedOpenIssue = onOpenIssue ? (id: string) => { if (!hasUnsavedRef.current || bypassLeaveGuardRef.current) onOpenIssue(id); else setPendingLeave(() => () => onOpenIssue(id)); } : undefined;
	const activeRuntimeDisplay = useMemo(() => formatActiveRuntimeDisplay({ runtimeMode: rootRuntime, model: rootModel, providerKind }), [rootRuntime, rootModel, providerKind]);
	const actorCliModelFor = (rt: RuntimeMode) => (rootActorDisplay.isLocalCli && rootActorDisplay.runtimeMode === rt && rootActorDisplay.modelLabel !== "默认模型" ? rootActorDisplay.modelLabel : null);
	const rootDefaultTarget = defaultModelTarget(rootRuntime, rootCliCatalog, apiDefault, actorCliModelFor(rootRuntime)), workerDefaultTarget = projectRuntime === rootRuntime && rootModel ? rootModel : defaultModelTarget(projectRuntime, projCliCatalog, apiDefault, actorCliModelFor(projectRuntime));
	const apiUnconfigured = serverCredentials !== null && !activeApiCred;
	const compactAtTokens = parseIntegerInput(compactTokensInput), statuses: Partial<Record<RuntimeMode, CliStatus>> = {};
	const readiness: Record<string, ImportReadiness> = {};
	for (const { id } of RUNTIME_MODE_OPTIONS) {
		const cli = RUNTIME_TO_CLI_ID[id];
		if (!cli) continue;
		const catalog = cliCatalogs[cli], scanned = localTools ? localTools[cli] ?? "未安装" : undefined;
		const status = statuses[id] = (catalog?.checkedAt ?? 0) >= (inventory?.scannedAt ?? 0) ? catalog?.status ?? scanned : scanned && scanned !== "待确认" ? scanned : catalog?.status ?? scanned;
		if (status === "需登录") readiness[cli] = "needs_sign_in";
		else if (status === "已就绪") readiness[cli] = "ready";
		else if (status === "不支持") readiness[cli] = "unsupported";
	}
	if (apiUnconfigured) statuses.api = "未配置";
	const formatRuntimeOption = (opt: (typeof RUNTIME_MODE_OPTIONS)[number]) =>
		localAccess || !RUNTIME_TO_CLI_ID[opt.id] ? opt : { ...opt, hint: opt.hint.replaceAll("本机", "服务端") };
	const runtimeHint = (mode: RuntimeMode) => {
		const hint = getRuntimeModeMeta(mode).hint;
		return localAccess || !RUNTIME_TO_CLI_ID[mode] ? hint : hint.replaceAll("本机", "服务端");
	};
	// On remote browsers, hide unready local CLI choices while keeping ready or already-selected server CLIs accessible.
	const runtimeOptionsFor = (current: RuntimeMode, saved?: RuntimeMode) => (localAccess
		? RUNTIME_MODE_OPTIONS
		: RUNTIME_MODE_OPTIONS.filter((opt) => !RUNTIME_TO_CLI_ID[opt.id] || statuses[opt.id] === "已就绪" || opt.id === current || opt.id === saved)
	).map(formatRuntimeOption);
	const rootRuntimeOptions = runtimeOptionsFor(rootRuntime, savedSnapshot?.rootRt);
	const projectRuntimeOptions = runtimeOptionsFor(projectRuntime, savedSnapshot?.projRt);
	const hasVisibleRemoteCli = !localAccess && rootRuntimeOptions.some((opt) => Boolean(RUNTIME_TO_CLI_ID[opt.id]));
	const runtimeWarning = (id: RuntimeMode, explicitModel?: string) => {
		if (id === "api" && serverCredentials !== null) {
			if (!activeApiCred) return localAccess
				? "API 未配置可用凭证，请先在下方「模型服务与 API Key」添加并保存服务商配置，或选择已就绪的本机工具。"
				: hasVisibleRemoteCli
					? "API 未配置可用凭证，请先在下方「模型服务与 API Key」添加并保存服务商配置，或选择服务端已就绪的工具。"
					: "API 未配置可用凭证，请先在下方「模型服务与 API Key」添加并保存服务商配置。";
			if (!explicitModel && !apiDefault && activeApiCred.provider === "custom") return "API 尚未设置默认模型，请先选择或自定义默认模型后再保存。";
		}
		const state = statuses[id];
		if (!state || state === "已就绪" || state === "待确认") return null;
		const action = state === "需登录" ? "登录" : state === "未安装" ? "安装并登录" : state === "不支持" ? "改用受支持的工具" : "检查订阅和额度";
		return `${getRuntimeModeMeta(id).shortLabel} ${state}，请先在运行 Leaf 的电脑上${action}，或选择已就绪的引擎。`;
	};
	const rootApiModel = rootModel.trim(), projApiModel = workerModel.trim() || (projectRuntime === "api" && rootRuntime === "api" ? rootApiModel : "");
	const effectiveRootRt = activeRuntimeDisplay.runtimeMode;
	const activeCliHealthy = Boolean(RUNTIME_TO_CLI_ID[effectiveRootRt]) && !runtimeWarning(effectiveRootRt, rootApiModel);
	const projCliHealthy = Boolean(RUNTIME_TO_CLI_ID[projectRuntime]) && !runtimeWarning(projectRuntime, projApiModel);
	const rootPillStatuses = activeCliHealthy && apiUnconfigured ? { ...statuses, api: undefined } : statuses;
	const projPillStatuses = projCliHealthy && apiUnconfigured ? { ...statuses, api: undefined } : statuses;
	const checkProjWarning = !activeCliHealthy || advancedOpen || Boolean(savedSnapshot && projectRuntime !== savedSnapshot.projRt);
	const warningTargets = checkProjWarning ? ([[rootRuntime, rootApiModel], [projectRuntime, projApiModel]] as const) : ([[rootRuntime, rootApiModel]] as const);
	const warnings = warningTargets.reduce<{ id: RuntimeMode; text: string }[]>((acc, [id, m]) => { const text = runtimeWarning(id, m); if (text && !acc.some((w) => w.text === text)) acc.push({ id, text }); return acc; }, []);
	const rootApiUnconfigured = hydratedModelConfig && rootRuntime === "api" && apiUnconfigured;
	const blockedRuntimeWarning = warnings[0]?.text;
	const switchRoot = (next: RuntimeMode) => {
		if (next === rootRuntime) return;
		const root = next === savedSnapshot?.rootRt ? savedSnapshot.root : next === "api" ? apiDefault : "";
		patchForm({ rootRt: next, root }, true);
	};
	const canLoginRootCli = Boolean(hydratedModelConfig && rootLoginCli && statuses[rootRuntime] !== "未安装" && statuses[rootRuntime] !== "不支持");
	const handleSaveModelConfig = async (e: FormEvent) => {
		e.preventDefault();
		if (modelConfigDisabled || !isModelConfigDirty || !savedSnapshot) return;
		if (blockedRuntimeWarning) return setModelError(blockedRuntimeWarning);
		setModelSavedMsg(null);
		const compactDirty = compactTokensInput.trim() !== savedSnapshot.compact;
		if (compactDirty && (!Number.isInteger(compactAtTokens) || compactAtTokens < MIN_COMPACT_TOKENS || compactAtTokens > MAX_COMPACT_TOKENS)) {
			setAdvancedOpen(true); setModelError(`上下文窗口上限需为 ${MIN_COMPACT_TOKENS.toLocaleString("en-US")} 至 ${MAX_COMPACT_TOKENS.toLocaleString("en-US")} 之间的整数（tokens）`); return;
		}
		const trimmedWorkspace = workspaceChanged ? workspaceDraft.trim() : "";
		if (currentWorkspace && workspaceChanged && !trimmedWorkspace) return setModelError("请填写目录，或恢复原路径");
		setModelError(null); setSavingModelConfig(true);
		const loadSeqAtSave = loadSeqRef.current, saveSeq = ++saveSeqRef.current, saveReqId = ++modelConfigRequestIdRef.current;
		const trimmedRoot = rootModel.trim(), trimmedWorker = workerModel.trim(), trimmedTool = toolModel.trim();
		const rootModelDirty = trimmedRoot !== savedSnapshot.root, workerModelDirty = trimmedWorker !== savedSnapshot.worker, toolModelDirty = trimmedTool !== savedSnapshot.tool;
		const projectRuntimeDirty = projectRuntime !== savedSnapshot.projRt, rootRuntimeDirty = rootRuntime !== savedSnapshot.rootRt, effortDirty = thinkingLevel !== savedSnapshot.effort;
		const inferredRootVendor = (rootModelDirty || rootRuntimeDirty) && rootRuntime === "api" ? inferBareApiVendor(trimmedRoot) : null;
		const autoSwitchProvider = (!apiModels?.includes(trimmedRoot) && inferredRootVendor && providerKind !== "custom" && inferredRootVendor !== providerKind && configuredApi.some((c) => c.provider === inferredRootVendor) ? inferredRootVendor : null)
			?? ((rootRuntimeDirty || projectRuntimeDirty) && (rootRuntime === "api" || projectRuntime === "api") && activeApiCred && (!providerKind || providerKind === "local_cli") ? activeApiCred.provider : null);
		const savedImports = savedImportsRef.current, addedClis = [rootRuntimeDirty ? RUNTIME_TO_CLI_ID[rootRuntime] : null, projectRuntimeDirty ? RUNTIME_TO_CLI_ID[projectRuntime] : null].filter((id): id is string => Boolean(id));
		const nextImports = Array.isArray(savedImports?.codingCliIds) && addedClis.some((id) => !(savedImports.codingCliIds as unknown[]).includes(id))
			? { ...savedImports, codingCliIds: [...new Set([...(savedImports.codingCliIds as string[]), ...addedClis])], ...(rootRuntimeDirty && RUNTIME_TO_CLI_ID[rootRuntime] ? { primaryCodingCliId: RUNTIME_TO_CLI_ID[rootRuntime] } : {}) } : null;
		const settingsPatch: Record<string, unknown> = {
			...(rootModelDirty ? { "model.root": trimmedRoot, ...(!trimmedRoot ? { clearDefaultModel: true } : {}) } : {}),
			...(workerModelDirty ? { worker: trimmedWorker } : {}),
			...(toolModelDirty ? { "model.tool": trimmedTool } : {}),
			...(autoSwitchProvider ? { activeProviderKind: autoSwitchProvider, providerKind: autoSwitchProvider } : {}),
			...(workspaceChanged && trimmedWorkspace ? { workspaceDir: trimmedWorkspace } : {}),
			...(projectRuntimeDirty ? { projectRuntime } : {}), ...(rootRuntimeDirty ? { rootRuntime } : {}),
			...(nextImports ? { "desktop.imports": nextImports } : {}),
			...(effortDirty ? { reasoningEffort: thinkingLevel } : {}), ...(compactDirty ? { compactAtTokens } : {}),
		};
		try {
			const res = await apiFetch<WireSettingsResponse>("/api/settings", { method: "PUT", body: { settings: settingsPatch }, fetchImpl });
			if (!mountedRef.current || loadSeqRef.current !== loadSeqAtSave || saveSeqRef.current !== saveSeq) return;
			if (res && res.ok === false) return setModelError(`保存失败：${res.workspaceError || res.error || res.message || "服务端拒绝了此次修改"}`);
			if (typeof res?.workspaceError === "string" && res.workspaceError.trim()) return setModelError(`工作目录保存失败：${res.workspaceError.trim()}`);
			if (res?.workspaceSyncOk === false) return setModelError("主对话还没用上这个目录，请检查路径和权限后重试");
			const droppedModel = res?.settings && typeof res.settings === "object"
				? (rootModelDirty && trimmedRoot && !extractStringSetting(res, ["model.root"]) ? trimmedRoot : workerModelDirty && trimmedWorker && !extractStringSetting(res, ["worker", "model.worker"]) ? trimmedWorker : null) : null;
			if (saveReqId > appliedConfigReqIdRef.current) {
				appliedConfigReqIdRef.current = saveReqId;
				cacheSettings(res, true);
				if (workspaceChanged && trimmedWorkspace) setSavedWorkspace(trimmedWorkspace);
				setWorkspaceDraft(null);
				applySettingsPayload(res, { root: trimmedRoot, worker: trimmedWorker, tool: trimmedTool, projRt: projectRuntime, rootRt: rootRuntime, effort: thinkingLevel, compact: Number.isFinite(compactAtTokens) ? compactAtTokens : DEFAULT_COMPACT_AT_TOKENS });
			}
			emitSettingsUpdated();
			if (droppedModel) return setModelError(`模型「${droppedModel}」与当前服务商或引擎不兼容，未保存；请先在「模型服务与 API Key」切换默认服务商或选择匹配模型`);
			setModelSavedMsg("配置已保存");
		} catch (err: unknown) {
			if (mountedRef.current && loadSeqRef.current === loadSeqAtSave && saveSeqRef.current === saveSeq) setModelError(`保存失败：${errorMessage(err, "保存失败，请稍后重试")}`);
		} finally { if (mountedRef.current && loadSeqRef.current === loadSeqAtSave && saveSeqRef.current === saveSeq) setSavingModelConfig(false); }
	};
	const mod = modKeyLabel(), RuntimeIcon = activeRuntimeDisplay.isLocalCli ? Terminal : Cpu, canNotify = desktopNotifyPerm === "native" || desktopNotifyPerm === "granted", desktopNotifyOn = canNotify && desktopNotifyEnabled;
	const desktopNotifyMeta = desktopNotifyPerm === "unsupported" ? { label: "当前环境不支持", tone: "neutral" as const, hint: "当前浏览器或窗口暂不支持系统桌面通知" }
		: desktopNotifyPerm === "denied" ? { label: "已被浏览器拦截", tone: "warn" as const, hint: "通知权限已被浏览器拦截，请在浏览器站点设置中允许通知" }
		: desktopNotifyPerm === "default" ? { label: "未授权", tone: "neutral" as const, hint: "开启时将申请浏览器权限；仅在后台待拍板、审批、异常或主对话交付时提醒" }
		: desktopNotifyEnabled ? { label: "已开启", tone: "ok" as const, hint: "窗口失焦或隐藏时，仅提醒待拍板事项、异常和主对话新回复" } : { label: "已关闭", tone: "neutral" as const, hint: "随时可重新开启" };
	const toggleDesktopNotify = async () => {
		if (desktopNotifyPerm === "unsupported" || desktopNotifyPerm === "denied" || desktopNotifyBusy) return;
		if (canNotify) { writeUi("desktopNotify", !desktopNotifyEnabled); return; }
		setDesktopNotifyBusy(true);
		try { const p = await requestDesktopNotifyPermission(); if (!mountedRef.current) return; setDesktopNotifyPerm(p); writeUi("desktopNotify", p === "granted" || p === "native"); }
		finally { if (mountedRef.current) setDesktopNotifyBusy(false); }
	};
	const prefSwitchSpecs: readonly { key: keyof typeof prefs; label: string; description?: string }[] = [{ key: "toastNotify", label: "页内提示", description: "错误提示始终显示" }, { key: "cmdKShortcut", label: `${mod}K 命令面板` }];
	const quickHotkeyLabel = `${mod === "⌘" ? "⌘ Option Space" : "Ctrl+Alt+Space"} 全局快速派发`;
	const toggleQuickHotkey = async () => {
		if (!nativeBridge?.saveCapabilityConfig || quickHotkeyBusy) return;
		const next = !quickHotkeyOn; setQuickHotkeyBusy(true); setQuickHotkeyOn(next);
		try {
			const c = await nativeBridge.saveCapabilityConfig({ desktopControl: { quickDispatchHotkeyEnabled: next } });
			const { enabled, conflict } = c ? readQuickHotkeyEnabled(c) : { enabled: next, conflict: false };
			if (mountedRef.current) {
				setQuickHotkeyOn(enabled);
				if (next && conflict) {
					const example = platform === "macos" ? "（如 macOS 访达或聚焦搜索）" : "（如系统或桌面快捷键）";
					showToast({ message: `全局快捷键被系统或其他应用占用${example}，注册失败`, tone: "warn" });
				}
			}
			try { localStorage.setItem("leaf.ui.quickDispatchHotkey", String(enabled)); } catch { /* ignore */ }
		} catch (err) { if (mountedRef.current) { setQuickHotkeyOn(!next); showToast({ message: errorMessage(err, "全局热键设置保存失败"), tone: "danger" }); } }
		finally { if (mountedRef.current) setQuickHotkeyBusy(false); }
	};
	const pageRef = useRef<HTMLElement>(null), { activeToc, setActiveToc, tocRef, bottomRef, tocClickLockRef, hasIO, handleScroll, tocItems } = useSettingsToc(pageRef, managedRuntime);
	const cardCls = "scroll-mt-17 overflow-hidden rounded-xl border border-card-edge bg-sheet shadow-none", readyCliIds = localAccess ? Object.keys(localTools ?? {}).filter(id => localTools?.[id] === "已就绪") : [];

	return (
		<section ref={pageRef} data-settings-page="" onScroll={hasIO ? undefined : handleScroll} className="h-full min-h-0 flex-1 overflow-y-auto overscroll-contain bg-bg px-4 text-ink scroll-stable sm:px-8">
			<div className="mx-auto max-w-5xl space-y-6 pt-6 pb-16 sm:pt-8 sm:pb-18">
				<header className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex items-center gap-2.5">
						{onBack && <Button variant="ghost" size="sm" data-settings-back="" onClick={guardLeave(onBack)} aria-label="返回" className="-ml-2 text-muted hover:text-ink"><ArrowLeft className="size-4" aria-hidden="true" /><span>返回</span></Button>}
						<h1 className="[[data-tauri-drag-region]_&]:pointer-events-none text-[20px] leading-7 font-semibold tracking-[-0.02em] text-ink">设置</h1>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{onOpenResources && <Button size="sm" variant="secondary" data-open-resources="" onClick={guardLeave(onOpenResources)} className="rounded-lg"><Activity className="size-3.5" aria-hidden="true" /><span>资源监控</span></Button>}
						{canShowDesktopCapabilities && onOpenDiscovery && <Button size="sm" variant="secondary" data-open-discovery="" onClick={guardLeave(onOpenDiscovery)} className="rounded-lg"><FolderOpen className="size-3.5" aria-hidden="true" /><span>盘点本机项目</span></Button>}
						{!managedRuntime && onOpenSetup && <Button size="sm" variant="secondary" data-open-onboarding="" onClick={guardLeave(onOpenSetup)} className="rounded-lg"><Wrench className="size-3.5" aria-hidden="true" /><span>重新配置</span></Button>}
					</div>
				</header>

				{onOpenConversations && <div className={`${cardCls} flex items-center justify-between gap-3 px-4 py-3`}>
					<div className="min-w-0">
						<h2 className="text-meta font-semibold text-ink">后台对话记录</h2>
						<p className="mt-0.5 text-caption text-muted">查看后台子任务的历史对话</p>
					</div>
					<Button size="sm" variant="secondary" data-open-conversations="" onClick={guardLeave(onOpenConversations)} className="shrink-0 rounded-lg">打开列表</Button>
				</div>}

				<nav ref={tocRef} aria-label="设置目录" data-settings-toc="" data-touch-compact="" className="sticky top-0 z-10 -mx-2 flex items-center gap-1.5 overflow-x-auto bg-bg px-2 py-2 no-scrollbar">
					{tocItems.map((item) => <a key={item.id} href={`#${item.id}`} data-settings-toc-item={item.id} aria-current={activeToc === item.id ? "location" : undefined}
						onClick={(e) => {
							e.preventDefault();
							setActiveToc(item.id);
							tocClickLockRef.current = { id: item.id, until: Date.now() + 1_500 };
							if (!managedRuntime && item.id === "settings-sec-model") setProviderKeysExpandSeq((n) => n + 1);
							const el = document.getElementById(item.id);
							const details = el instanceof HTMLDetailsElement
								? [el]
								: Array.from(el?.querySelectorAll<HTMLDetailsElement>("details") ?? []);
							for (const detail of details) {
								if (!detail.open) { detail.open = true; detail.dispatchEvent(new Event("toggle")); }
							}
							if (el) { el.scrollIntoView?.({ behavior: "smooth", block: "start" }); if (!el.hasAttribute("tabindex")) el.tabIndex = -1; el.focus({ preventScroll: true }); } }}
						className={`inline-flex h-9 shrink-0 items-center rounded-md px-3 text-caption font-medium whitespace-nowrap transition-colors ${activeToc === item.id ? "bg-selected text-ink" : "text-muted hover:bg-hover hover:text-ink"}`}>
						{item.label}
					</a>)}
				</nav>

				<section id="settings-sec-model" data-settings-model-group="" className="scroll-mt-17 space-y-6">
				{!managedRuntime && <section data-settings-model-section="" aria-labelledby="settings-model-heading" className={cardCls}>
					<div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-4 max-md:px-4">
						<div className="flex items-center gap-2"><Cpu className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-model-heading" className="text-meta font-semibold text-ink">模型与思考深度</h2>
							<Button type="button" size="sm" variant="secondary" data-refresh-models="" disabled={modelConfigDisabled} onClick={() => setUsageRefresh(n => n + 1)}>刷新模型</Button>
						</div>
						{loadingModelConfig ? <span className="text-caption text-muted">正在读取配置…</span> :
							<span data-settings-active-runtime="" className="inline-flex items-center gap-1.5 rounded-pill border border-rule bg-well/60 px-2.5 py-0.5 text-caption font-medium text-ink-2">
								<RuntimeIcon className={activeRuntimeDisplay.isLocalCli ? "size-3 text-accent" : "size-3 text-muted"} aria-hidden="true" /><span>{[rootApiUnconfigured ? "API · 未配置密钥" : activeRuntimeDisplay.displayLabel, rootCliCatalog?.usage].filter(Boolean).join(" · ")}</span>
							</span>}
					</div>
					<form onSubmit={handleSaveModelConfig} noValidate>
						<div className="divide-y divide-rule">
							<div data-settings-runtime-group="" className="space-y-3 px-5 py-4 max-md:px-4">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div><div className="flex items-center gap-2"><p className="text-meta font-medium text-ink">主对话使用</p><Badge tone={rootRuntime !== "api" ? "info" : "neutral"} data-runtime-badge="rootRuntime">{getRuntimeModeMeta(rootRuntime).shortLabel}</Badge></div><p className="mt-0.5 text-caption text-muted">{runtimeHint(rootRuntime)}</p></div>
									{canLoginRootCli && rootLoginCli && <Button type="button" size="sm" variant={statuses[rootRuntime] === "需登录" ? "primary" : "secondary"} data-settings-cli-login={rootRuntime} onClick={() => requestCliLogin(rootLoginCli)} className="rounded-lg">{statuses[rootRuntime] === "需登录" ? "立即登录" : "重新登录"}</Button>}
								</div>
								<RuntimePillGroup options={rootRuntimeOptions} statuses={rootPillStatuses} label="主对话使用" value={rootRuntime} disabled={modelConfigDisabled} keyPrefix="rootRuntime" onChange={switchRoot} />
								{hydratedModelConfig && activeCliHealthy && apiUnconfigured && <p data-settings-api-optional-hint="" className="text-caption text-muted">{localAccess ? "API 密钥未配置（当前使用本地 CLI）" : "API 密钥未配置（当前使用服务端 CLI）"}</p>}
							</div>
							{warnings.map(({ id, text }) => <div key={id} role="alert" className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-caption text-warn-ink max-md:px-4">
								<span>{text}</span>
								{id === "api" && !activeApiCred ? <Button type="button" size="sm" variant="primary" data-settings-warning-provider-keys="" onClick={openProviderKeys} className="rounded-lg">去添加 API Key</Button>
									: statuses[id] === "需登录" && RUNTIME_TO_CLI_ID[id] && <Button type="button" size="sm" variant="primary" data-settings-warning-login={id} onClick={() => requestCliLogin(RUNTIME_TO_CLI_ID[id]!)} className="rounded-lg">立即登录</Button>}
							</div>)}
							<div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between max-md:px-4">
								<div className="min-w-0">
									<label htmlFor="settings-root-model" className="block text-meta font-medium text-ink">默认模型</label>
									<p data-default-model-hint="root" className="mt-0.5 break-all text-caption text-muted">{rootApiUnconfigured ? (rootModel ? `配置 API 密钥后将使用 ${rootModel}` : `跟随默认（配置 API 密钥后将使用 ${rootDefaultTarget}）`) : rootModel ? `主对话将使用 ${rootModel}` : `跟随默认：当前实际使用 ${rootDefaultTarget}`}</p>
								</div>
								<div className="w-full sm:w-64 sm:shrink-0"><StyledModelSelect id="settings-root-model" settingKey="model.root" value={rootModel} options={rootModelOptions} runtimeKey={rootRuntime}
									loading={rootLoading} stale={rootCliCatalog?.stale} emptyHint={rootRuntime === "api" || rootRuntime === "harness" ? apiModelsWarning : null} disabled={modelConfigDisabled} onChange={(next) => patchForm({ root: next }, true)} /></div>
							</div>
							<div className="flex flex-wrap items-center gap-3 px-5 py-4 max-md:px-4">
								<div className="min-w-0 flex-auto basis-56"><label htmlFor="settings-workspace-dir" className="inline-flex items-center gap-1.5 text-meta font-medium text-ink"><FolderOpen className="size-3.5 text-muted" aria-hidden="true" /><span>工作目录</span></label><p className="mt-0.5 text-caption text-muted">默认读写该目录下的项目代码；若目录不存在，保存时会自动创建。</p></div>
								<div className="min-w-0 flex-auto basis-96">
									<div className="flex flex-wrap items-center gap-2">
										<input id="settings-workspace-dir" type="text" data-setting-input="workspaceDir" value={workspaceDraft ?? currentWorkspace} disabled={modelConfigDisabled} placeholder={platform === "windows" ? "例如 C:\\Users\\你的用户名\\my-project" : "例如 ~/my-project"} onChange={(e) => editWorkspace(e.target.value)} {...formImeProps}
											className="h-9 min-w-[min(260px,100%)] flex-1 rounded-lg border border-input-edge bg-input-surface px-3 font-mono text-caption text-ink shadow-xs transition-colors hover:border-edge focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-60" />
										{typeof nativeBridge?.pickWorkspaceDirectory === "function" && <Button type="button" size="sm" disabled={modelConfigDisabled} onClick={pickWorkspace} className="shrink-0">选择文件夹</Button>}
									</div>
									{pickerError && <p role="alert" className="mt-1 text-caption text-danger-ink">选择文件夹失败，请重试或手动输入路径。</p>}
								</div>
							</div>
							<div className="space-y-3 px-5 py-4 max-md:px-4">
								<p className="text-meta font-medium text-ink">思考深度</p><p className="text-caption text-muted">主对话与后台子任务共用此偏好，单次指定和角色策略优先。</p>
								{!effortOptions.length ? <button type="button" disabled data-thinking-unsupported="" className="text-caption text-muted">不可调节</button> :
									<SegmentedGroup label="思考深度" options={effortOptions} value={thinkingLevel} disabled={modelConfigDisabled} onChange={(next) => patchForm({ effort: next })} dataAttr={(id) => ({ "data-thinking-option": id })} />}
								<p data-thinking-hint="" className="text-caption text-muted">{!effortOptions.length ? "当前模型不支持调节思考深度或能力未知" : available.has(thinkingLevel) ? formatThinkingOption(thinkingLevel).hint : `当前偏好「${thinkingLevel}」不在当前模型的可选范围内`}</p>
								{effortOptions.length > 0 && effortRows.map(({ role, label, levels }) => {
									const effective = clampEffort(thinkingLevel, levels);
									return effective !== thinkingLevel && <p key={role} data-thinking-role={role} className="text-caption text-muted">{label}：{!levels.length ? "不可调节或能力未知" : effective ? `按模型能力调整为 ${formatThinkingOption(effective).label}` : "使用模型默认值"}</p>;
								})}
							</div>
							<details data-settings-advanced="" open={advancedOpen} onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)} className="group">
								<summary data-settings-advanced-toggle="" className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors select-none hover:bg-hover/50 max-md:px-4 [&::-webkit-details-marker]:hidden">
									<span className="flex min-w-0 items-center gap-2"><SlidersHorizontal className="size-3.5 shrink-0 text-muted" aria-hidden="true" /><span className="text-meta font-medium text-ink">高级设置</span></span>
									<ChevronRight className="size-4 shrink-0 text-muted transition-transform duration-150 group-open:rotate-90" aria-hidden="true" />
								</summary>
								<div className="space-y-5 border-t border-rule bg-well/25 px-5 py-4 max-md:px-4">
									<div className="space-y-2.5">
										<div className="flex flex-wrap items-center gap-2"><p className="text-meta font-medium text-ink">后台任务工具</p><Badge tone={projectRuntime !== "api" ? "info" : "neutral"} data-runtime-badge="projectRuntime">{getRuntimeModeMeta(projectRuntime).label}</Badge></div>
										<p className="text-caption text-muted">并行推进工单与后台任务时使用的执行工具（{runtimeHint(projectRuntime)}）</p>
										<RuntimePillGroup options={projectRuntimeOptions} statuses={projPillStatuses} label="后台任务工具" value={projectRuntime} disabled={modelConfigDisabled} keyPrefix="projectRuntime" onChange={(next) => { if (next !== projectRuntime) patchForm({ projRt: next, worker: next === savedSnapshot?.projRt ? savedSnapshot.worker : "" }, true); }} />
									</div>
									<label className="block min-w-0 space-y-1.5 border-t border-rule/80 pt-4 sm:max-w-md">
										<span className="block text-meta font-medium text-ink">后台与子任务模型</span>
										<span className="block text-caption text-muted">并行推进工单与派发子任务时的默认模型，单次指定优先。</span>
										<StyledModelSelect
											settingKey="worker" value={workerModel} options={projectModelOptions} runtimeKey={projectRuntime} defaultLabel={`跟随默认（${workerDefaultTarget}）`} loading={projectLoading}
											stale={projCliCatalog?.stale} emptyHint={projectRuntime === "api" || projectRuntime === "harness" ? apiModelsWarning : null} disabled={modelConfigDisabled}
											onChange={(next) => patchForm({ worker: next }, true)} />
										<span data-default-model-hint="worker" className="block break-all text-caption text-muted">{workerModel ? `已单独指定：${workerModel}` : `跟随默认 → 实际生效：${workerDefaultTarget}`}</span>
									</label>
									<label className="block min-w-0 space-y-1.5 border-t border-rule/80 pt-4 sm:max-w-md">
										<span className="block text-meta font-medium text-ink">轻量工具模型</span>
										<span className="block text-caption text-muted">用于后台记忆整理、上下文压缩与高频轻量辅助，默认优先选用低成本快模型以节省主力额度。</span>
										<StyledModelSelect settingKey="model.tool" value={toolModel} options={toolModelOptions} runtimeKey={rootRuntime} defaultLabel="自动匹配低成本快模型（推荐）" loading={rootLoading || projectLoading}
											stale={rootCliCatalog?.stale ?? projCliCatalog?.stale} emptyHint={rootRuntime === "api" || rootRuntime === "harness" ? apiModelsWarning : null} disabled={modelConfigDisabled} onChange={(next) => patchForm({ tool: next })} />
									</label>
									<div className="space-y-2.5 border-t border-rule/80 pt-4">
										<div><p className="text-meta font-medium text-ink">上下文窗口上限</p><p data-compact-hint="" className="mt-0.5 text-caption text-muted">达到上限前系统会自动压缩整理上下文。</p></div>
										<div role="group" aria-label="上下文窗口上限" data-touch-compact="" className="flex flex-wrap items-center gap-1.5">
											{COMPACT_PRESETS.map((p) => <button key={p.id} type="button" disabled={modelConfigDisabled} aria-pressed={compactAtTokens === p.tokens} data-compact-preset={p.id} onClick={() => patchForm({ compact: String(p.tokens) })}
												className={`inline-flex h-8 items-center rounded-lg border px-3 text-caption font-medium whitespace-nowrap transition-all ${compactAtTokens === p.tokens ? "border-transparent bg-selected text-ink" : "border-rule bg-sheet text-muted hover:border-card-edge hover:text-ink"} ${modelConfigDisabled ? "opacity-60" : ""}`}
												>{p.tokens / 1000}K{p.tokens === DEFAULT_COMPACT_AT_TOKENS && " · 推荐"}</button>)}
										</div>
										<label className="flex flex-wrap items-center gap-2 text-caption text-muted">
											<span>自定义上限（tokens）</span>
											<input type="text" inputMode="numeric" data-setting-input="compactAtTokens" value={compactTokensInput} disabled={modelConfigDisabled} onChange={(e) => patchForm({ compact: e.target.value })} {...formImeProps}
												className="h-8 w-36 rounded-lg border border-input-edge bg-input-surface px-2.5 text-caption text-ink shadow-xs num-tabular transition-colors hover:border-edge focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus" />
											<span className="text-faint">4,000 – 2,000,000</span>
										</label>
									</div>
								</div>
							</details>
						</div>
						{modelError && <div role="alert" data-settings-error="" className="mx-5 my-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger-edge bg-danger-surface px-3.5 py-2.5 text-caption text-danger-ink max-md:mx-4">
							<span>{modelError}</span>
							{!hydratedModelConfig && !loadingModelConfig ?
								<Button type="button" size="sm" variant="secondary" data-settings-retry="" onClick={() => setModelConfigLoadAttempt((n) => n + 1)}>重试</Button>
							: hydratedModelConfig && modelError.includes("模型服务与 API Key") ?
								<Button type="button" size="sm" variant="secondary" data-settings-error-provider-keys="" onClick={openProviderKeys}>前往配置</Button>
							: null}
						</div>}
						<div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule bg-well/30 px-5 py-3 max-md:px-4">
							<div className="min-w-0 text-caption text-muted">
								{modelSavedMsg && !isModelConfigDirty ? <span role="status" data-settings-saved="" className="inline-flex items-center gap-1.5 font-medium text-ok-ink"><Check className="size-3.5 shrink-0" aria-hidden="true" /><span>{modelSavedMsg}</span></span>
									: isModelConfigDirty ? <span data-settings-dirty="true" data-settings-save-blocked={blockedRuntimeWarning ? "true" : undefined} className="font-medium text-warn-ink">{blockedRuntimeWarning ? "所选引擎尚未就绪，暂不可保存" : "有未保存的更改"}</span>
									: hydratedModelConfig ? <span data-settings-dirty="false" className="text-muted">当前无未保存改动</span> : null}
							</div>
							<Button type="submit" size="sm" variant="primary" disabled={modelConfigDisabled || !isModelConfigDirty || Boolean(blockedRuntimeWarning)} title={blockedRuntimeWarning ?? undefined} data-settings-save="" className="rounded-lg px-4">{savingModelConfig ? "保存中…" : "保存更改"}</Button>
						</div>
					</form>
				</section>}

				{managedRuntime && (
					<section data-settings-managed-runtime="" className={cardCls + " px-5 py-4 max-md:px-4"}>
						<h2 className="text-meta font-semibold text-ink">托管模型与共享额度</h2>
						<p className="mt-1 text-caption text-muted">
							已预置多模型自动调度与共享算力额度，开箱即用，无需配置密钥或本地工具。
						</p>
						{runtimeSnapshot?.managedQuota && (
							<div className="mt-3 grid gap-1 text-caption text-ink-2">
								<span>
									今日已用：{fmtManagedTokens(runtimeSnapshot.managedQuota.dailyUsedTokens)} /{" "}
									{runtimeSnapshot.managedQuota.dailyLimitTokens != null
										? fmtManagedTokens(runtimeSnapshot.managedQuota.dailyLimitTokens)
										: "不限"}{" "}
									tokens
								</span>
								<span>
									近 1 小时已用：{fmtManagedTokens(runtimeSnapshot.managedQuota.hourlyUsedTokens)} /{" "}
									{runtimeSnapshot.managedQuota.hourlyLimitTokens != null
										? fmtManagedTokens(runtimeSnapshot.managedQuota.hourlyLimitTokens)
										: "不限"}{" "}
									tokens
								</span>
							</div>
						)}
					</section>
				)}
				{!managedRuntime && <ProviderKeysSection
					fetchImpl={fetchImpl} defaultExpanded={!localAccess} expandSeq={providerKeysExpandSeq} initialProviders={serverCredentials ?? (loadingModelConfig ? null : undefined)} activeProviderKind={providerKind}
					activeModel={savedSnapshot?.root || fileRootModel} onDirtyChange={dirtyHandlers.provider}
					onChanged={(opts) => { if (opts?.providers) setServerCredentials([...opts.providers]); setProviderRefresh(n => n + 1); syncFromServerRef.current(opts?.forceRuntime ?? false); }} cardCls={cardCls} />}
				</section>
				<Suspense fallback={<section id="settings-sec-channels" className="h-32 animate-pulse rounded-lg bg-well/30" data-settings-channels-loading="" />}><ChannelsSection cardCls={cardCls} fetchImpl={fetchImpl} /></Suspense>
				<section id="settings-sec-memory" data-settings-memory-group="" className="scroll-mt-17 space-y-6">
				<MemoryAndTimers fetchImpl={fetchImpl} cardCls={cardCls} onDirtyChange={dirtyHandlers.memory} />
				{!managedRuntime && <RuntimePoolsSection
					fetchImpl={fetchImpl} cardCls={cardCls} concurrencyTitle={cliConcurrency.tools.length > 0 || (cliConcurrency.discover && readyCliIds.length > 0) ? "CLI 并发上限" : "并发上限"}
					loginRequest={cliLoginReq} onAuthRecovered={() => { setUsageRefresh((n) => n + 1); syncFromServerRef.current(false, false); }} onRefresh={() => syncFromServerRef.current(false, false)}>
					{hydratedModelConfig && <CliConcurrency {...cliConcurrency} readyIds={readyCliIds} onDirtyChange={dirtyHandlers.concurrency} onSave={async settings => {
						const res = await apiFetch<WireSettingsResponse>("/api/settings", { method: "PUT", body: { settings }, fetchImpl });
						if (!res.ok || !res.settings) throw new Error(res.error || "并发设置未保存");
						cacheSettings(res, true); setCliConcurrency(readConcurrency(res)); emitSettingsUpdated();
					}} />}
				</RuntimePoolsSection>}
				</section>
				<section id="settings-sec-spend" data-settings-spend-section="" aria-labelledby="settings-spend-heading" className={cardCls}>
					<div className="flex items-center gap-2 border-b border-rule px-5 py-4 max-md:px-4"><Coins className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-spend-heading" className="text-meta font-semibold text-ink">额度与花费</h2></div>
					{!managedRuntime && cliConcurrency.tools.map(({ id, label }) => cliCatalogs[id]?.detail && <p key={id} className="px-5 pt-3 text-caption text-ink-2 num-tabular">{label} · {cliCatalogs[id]?.detail}</p>)}
					<div className="p-5 max-md:p-4">
						<SpendQuotaView
							managedRuntime={managedRuntime}
							onOpenIssue={guardedOpenIssue}
							onRefresh={() => { if (!managedRuntime) setUsageRefresh(n => n + 1); }}
							onBudgetDirtyChange={managedRuntime ? undefined : dirtyHandlers.budget}
							timeWindow={spendWindow}
							onWindowChange={(next) => { setInnerSpendWindow(next); onSpendWindowChange?.(next); }}
							cache={spendCache}
							fetchImpl={fetchImpl}
							refreshSeq={spendRefresh}
						/>
					</div>
				</section>

				<section id="settings-sec-appearance" data-settings-appearance-section="" aria-labelledby="settings-appearance-heading" className={cardCls}>
					<div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-rule px-5 py-4 max-md:px-4">
						<div className="flex items-center gap-2"><Palette className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-appearance-heading" className="text-meta font-semibold text-ink">外观与字号</h2><span className="text-caption text-faint">同一工作区内同步</span></div>
						<SegmentedGroup label="明暗模式切换" options={THEME_OPTIONS} value={theme} compactPad onChange={(next) => { writeUi("theme", next); onThemeChange?.(next); }} dataAttr={(id) => ({ "data-theme-option": id })} />
					</div>
					<div className="divide-y divide-rule">
						<div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 max-md:px-4">
							<div><p className="text-meta font-medium text-ink">字号</p><p className="mt-0.5 text-caption text-muted">调节工作台正文、对话与列表阅读大小</p></div>
							<SegmentedGroup label="字号选择" options={FONT_SIZE_OPTIONS} value={fontSize} compactPad onChange={(next) => { writeUi("fontSize", next); onFontSizeChange?.(next); }} dataAttr={(id) => ({ "data-font-size-option": id })} />
						</div>
						<div className="px-5 py-4 max-md:px-4">
							<div role="group" aria-label="配色主题" data-skin-swatch-strip="" data-touch-compact="" className="flex flex-wrap items-center gap-2">
								{SKIN_OPTIONS.map((item) => <button key={item.id} type="button" data-skin-option={item.id} aria-pressed={skin === item.id} onClick={() => { writeUi("skin", item.id); onSkinChange?.(item.id); }}
									className={`inline-flex h-8 items-center gap-2 rounded-md px-2.5 text-caption transition-colors ${skin === item.id ? "bg-selected font-medium text-ink" : "bg-well text-muted hover:bg-hover hover:text-ink"}`}>
									<span data-skin-swatch={item.id} aria-hidden="true" className="flex items-center gap-0.5 rounded-pill border border-card-edge bg-bg px-1 py-0.5"><span className="size-2 rounded-pill border border-rule bg-sheet" /><span className="size-2 rounded-pill bg-accent" /><span className="size-2 rounded-pill bg-ink" /></span>
									<span className="whitespace-nowrap">{item.label}</span>
								</button>)}
							</div>
						</div>
					</div>
				</section>

				{!managedRuntime && <section id="settings-sec-nodes" data-settings-nodes-group="" className="scroll-mt-17 space-y-6">
				<DesktopSettings cardCls={cardCls} canShowDesktopCapabilities={canShowDesktopCapabilities}
					fetchImpl={fetchImpl} onConfig={() => syncFromServerRef.current(false)}
					readiness={readiness} onSnapshot={scan => { ++scanSeq.current; updateInventory(scan.codingClis); }}
					onImported={(sel) => {
						if (sel.codingCliIds.length > 0) { syncFromServerRef.current(true); return; }
						const cur = formRef.current, needRoot = Boolean(RUNTIME_TO_CLI_ID[cur.rootRt]), needProj = Boolean(RUNTIME_TO_CLI_ID[cur.projRt]);
						if (!needRoot && !needProj) { syncFromServerRef.current(true); return; }
						const fallbackDraft = () => { patchForm({ ...(needRoot ? { rootRt: "api" as const, root: "" } : {}), ...(needProj ? { projRt: "api" as const, worker: "" } : {}) }); syncFromServerRef.current(false); if (!activeApiCred) openProviderKeys(); };
						if (!activeApiCred) { fallbackDraft(); return; }
						void apiFetch<WireSettingsResponse>("/api/settings", { method: "PUT", body: { settings: { ...(needRoot ? { rootRuntime: "api" } : {}), ...(needProj ? { projectRuntime: "api" } : {}), activeProviderKind: activeApiCred.provider, providerKind: activeApiCred.provider } }, fetchImpl })
							.then((res) => { if (!mountedRef.current) return; if (res?.ok === false) fallbackDraft(); else syncFromServerRef.current(true); }).catch(() => { if (mountedRef.current) fallbackDraft(); });
					}} />
				</section>}

				<section id="settings-sec-system" data-settings-system-group="" className="scroll-mt-17 space-y-6">
				<section data-settings-notify-section="" aria-labelledby="settings-notify-heading" className={cardCls}>
					<div className="flex items-center gap-2 border-b border-rule px-5 py-4 max-md:px-4"><Bell className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-notify-heading" className="text-meta font-semibold text-ink">通知与快捷键</h2><span className="text-caption text-faint">同一工作区内同步</span></div>
					<ul className="divide-y divide-rule px-5 max-md:px-4">
						<li className="flex flex-wrap items-center justify-between gap-3 py-3.5">
							<div className="min-w-0"><p className="text-meta font-medium text-ink">发送快捷键</p><p className="mt-0.5 text-caption text-muted">{sendShortcut === "enter" ? "Enter 发送（Shift+Enter 换行，输入法选词不误发）" : `${mod}Enter 发送（Enter 换行）`}</p></div>
							<SegmentedGroup<SendShortcutMode> label="发送快捷键" options={[{ id: "enter", label: "Enter 发送" }, { id: "mod-enter", label: `${mod}Enter 发送` }]} value={sendShortcut} compactPad onChange={writeSendShortcut} dataAttr={(id) => ({ "data-send-shortcut-option": id })} />
						</li>
						<li className="flex flex-wrap items-center justify-between gap-3 py-3.5">
							<span className="text-meta font-medium text-ink">新手场景提示</span>
							<div className="flex items-center gap-2"><Button size="sm" onClick={() => { setHintsEnabled("reset"); showToast({ message: "已恢复新手场景提示" }); }}>重新显示</Button>
								<ToggleSwitch checked={hintsEnabled} ariaLabel="新手场景提示" prefKey="contextualHints" onClick={() => setHintsEnabled(!hintsEnabled)} /></div>
						</li>
						<li className="flex flex-wrap items-center justify-between gap-3 py-3.5" data-desktop-notify-row="">
							<div className="min-w-0 flex-1">
								<div className="flex flex-wrap items-center gap-2"><p className="text-meta font-medium text-ink">桌面系统通知</p><Badge tone={desktopNotifyMeta.tone} data-desktop-notify-status={desktopNotifyPerm}>{desktopNotifyMeta.label}</Badge></div>
								<p className="mt-0.5 text-caption text-muted">{desktopNotifyMeta.hint}</p>
							</div>
							<div className="flex shrink-0 items-center gap-2">
								{desktopNotifyOn && <Button type="button" size="sm" variant="secondary" data-desktop-notify-test="" onClick={() => sendDesktopNotification("Leaf 桌面通知已就绪", "仅在后台待拍板、待审批、异常或主对话交付时提醒", {
									tag: "leaf:test", onError: () => { const perm = getDesktopNotifyPermission(); if (mountedRef.current) setDesktopNotifyPerm(perm); showToast({ message: perm === "native" ? "测试通知发送失败，请检查系统通知设置" : "测试通知发送失败，请检查浏览器或系统通知设置", tone: "danger" }); },
								})}>测试通知</Button>}
								<ToggleSwitch checked={desktopNotifyOn} disabled={desktopNotifyPerm === "unsupported" || desktopNotifyPerm === "denied" || desktopNotifyBusy} ariaLabel="桌面系统通知" prefKey="desktopNotify" onClick={() => void toggleDesktopNotify()} />
							</div>
						</li>
						{prefSwitchSpecs.map((spec) => <li key={spec.key} className="flex items-center justify-between gap-4 py-3.5">
							<div className="min-w-0"><p className="text-meta font-medium text-ink">{spec.label}</p>{spec.description && <p className="mt-0.5 text-caption text-muted">{spec.description}</p>}</div>
							<ToggleSwitch checked={prefs[spec.key]} ariaLabel={spec.label} prefKey={spec.key} onClick={() => writeUi(spec.key, !prefs[spec.key])} />
						</li>)}
						{Boolean(nativeBridge?.saveCapabilityConfig) && <li data-quick-dispatch-hotkey-row="" className="flex items-center justify-between gap-4 py-3.5">
							<div className="min-w-0"><p className="text-meta font-medium text-ink">{quickHotkeyLabel}</p><p className="mt-0.5 text-caption text-muted">默认关闭，不占用编辑器快捷键；开启后可在任意应用一键唤起快速派发</p></div>
							<ToggleSwitch checked={quickHotkeyOn} disabled={quickHotkeyBusy} ariaLabel={quickHotkeyLabel} prefKey="quickDispatchHotkey" onClick={() => void toggleQuickHotkey()} />
						</li>}
					</ul>
				</section>

				<WorkspaceBackupSection className={cardCls} fetchImpl={fetchImpl} managedRuntime={managedRuntime} />
				{runtimeSnapshot?.loaded && canShowDesktopCapabilities && <div data-settings-cli-history-card="" className={`${cardCls} px-5 py-4 max-md:px-4`}><CliHistoryImportCard /></div>}
				{!managedRuntime && <DiagnosticsSection className={cardCls} fetchImpl={fetchImpl} />}
				<section data-settings-about="" aria-labelledby="settings-about-heading" className={cardCls}>
					<div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 max-md:px-4">
						<div className="flex items-center gap-2"><Info className="size-4 text-muted" aria-hidden="true" /><h2 id="settings-about-heading" className="text-meta font-semibold text-ink">关于 Leaf Agent</h2></div>
						<div className="flex flex-wrap items-center gap-2.5">
							<span data-settings-version="" className="font-mono text-caption text-muted num-tabular">{formatDisplayVersion(version || updateState.currentVersion) ?? (managedRuntime ? "云端托管版" : "本地运行版")}</span>
							{canShowDesktopUpdateCheck && <Button type="button" size="sm" variant="secondary" data-settings-check-update="" loading={updateState.checking} onClick={() => void checkDesktopUpdate({ force: true, fetchImpl })}><RefreshCw className="size-3.5" aria-hidden="true" /><span>{updateState.checking ? "检查中…" : "检查更新"}</span></Button>}
						</div>
					</div>
					{canShowDesktopUpdateCheck && updateState.status !== "idle" && updateState.status !== "checking" && <div data-settings-update-status={updateState.status} role="status" className="border-t border-rule px-5 py-3.5 text-caption max-md:px-4">
						{updateState.status === "update_available" && updateState.latestVersion ? <div className="flex flex-wrap items-center justify-between gap-3">
							<div className="min-w-0 flex-1 space-y-1"><p className="font-medium text-ink">{desktopUpdateLabel(updateState)}</p>{updateState.releaseNotes && <p data-settings-update-notes="" className="whitespace-pre-line text-muted">{updateState.releaseNotes}</p>}</div>
							{updateState.downloadUrl && <a href={updateState.downloadUrl} target="_blank" rel="noopener noreferrer" data-settings-update-download=""
								className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-sig px-3 text-caption font-medium text-sig-ink transition-opacity hover:opacity-90"><span>下载新版本</span><ExternalLink className="size-3.5" aria-hidden="true" /></a>}
						</div> : updateState.status === "up_to_date" ? <p className="text-muted">已是最新版本（{formatDisplayVersion(updateState.latestVersion || version || updateState.currentVersion) ?? ""}）</p>
							: <p className="text-muted">{updateState.message || (updateState.status === "offline" ? "当前处于离线或受限网络环境，暂无法检查更新" : updateState.status === "disabled" ? "已通过环境配置禁用自动更新检查" : "更新清单暂时不可用，请稍后重试")}</p>}
					</div>}
				</section>
				</section>
				{onSignOut && <footer className="flex justify-end border-t border-rule pt-4">
					<Button size="sm" variant="secondary" data-sign-out="" loading={signingOut} onClick={() => { setSigningOut(true); Promise.resolve(onSignOut()).finally(() => { if (mountedRef.current) setSigningOut(false); }); }} className="rounded-lg"><LogOut className="size-3.5" aria-hidden="true" /><span>退出登录</span></Button>
				</footer>}
				<div ref={bottomRef} aria-hidden="true" className="h-px w-full" />
			</div>
			{pendingLeave && <Dialog open onClose={() => setPendingLeave(null)} title="放弃未保存的设置？" description="当前页面还有未保存的设置更改，离开后这些修改将会丢失。" className="[--container-dialog:420px]"
				footer={<div className="flex justify-end gap-2"><Button type="button" size="sm" variant="secondary" data-settings-leave-cancel="" onClick={() => setPendingLeave(null)}>继续编辑</Button><Button type="button" size="sm" variant="primary" data-settings-leave-confirm="" onClick={confirmLeave}>放弃并离开</Button></div>}>
				<div data-settings-leave-dialog="" className="text-caption text-muted">如需保留修改，请先点击对应区域的保存按钮。</div>
			</Dialog>}
		</section>
	);
}

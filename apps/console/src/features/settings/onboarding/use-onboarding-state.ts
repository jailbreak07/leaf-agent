import { useEffect, useId, useMemo, useRef, useState } from "react";
import { validLimit } from "./CliConcurrency.tsx";
import { isSubscriptionCli, onboardingDefaultLimit } from "@leaf/platform/onboarding-concurrency";
import {
	type CliModelOption,
	type CliModelsProbeResult,
	type CustomProviderProtocol,
	type NodeScanSnapshot,
	type ReferenceImportSelection,
} from "@/data/desktop/contracts.ts";
import {
	filterChatModels,
	selectVerifiedModel,
	cliUsageAvailable,
	hasCliSubscription,
	isSupportedPrimaryCliId,
	normalizeSavedPrimaryCliId,
	type ExtendedConnectivityCheckResult,
} from "@/data/desktop/gateway-onboarding-client.ts";
import { type ExtendedOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import {
	defaultWorkspaceExample,
	detectHostPlatform,
	platformQuickWorkspacePresets,
	validateCustomBaseUrl,
	validateWorkspacePath,
} from "@/data/desktop/workspace-path.ts";

import {
	type ColdStartOnboardingWizardProps,
	type ConnectionMode,
	type CustomApiPresetId,
	type CliProbeState,
	type CliActionUiState,
	MAIN_CLIS,
	cliScanRank,
	toolNames,
	type LocalModelRuntimeId,
	type PrimaryEngineChoice,
	inferLocalModelRuntimeId,
	resolveSavedCustomApiConfig,
	preferredWorkspace,
	checkedWorkspaceFromStatus,
	cliNeedsLogin,
	cliUnavailable,
	cliReady,
} from "./onboarding-model.ts";
import { scheduleRefresh } from "@/data/desktop/schedule-refresh.ts";

export function useOnboardingState({
	bridge,
	platform: explicitPlatform,
	initialWorkspaceDir,
	initialStatus,
	initialSettings,
	onComplete,
	onDismiss,
	embeddedInDialog = false,
	sendAfterSetup = false,
}: ColdStartOnboardingWizardProps) {
	const hostPlatform = explicitPlatform ?? detectHostPlatform();
	const syncInitialStatus = initialStatus && !(initialStatus instanceof Promise) ? initialStatus : undefined;
	const syncInitialSettings = initialSettings && !(initialSettings instanceof Promise) ? initialSettings : undefined;
	const initialSavedCustomApi = resolveSavedCustomApiConfig(syncInitialStatus, syncInitialSettings);
	const [workspaceDefault, setWorkspaceDefault] = useState(
		initialWorkspaceDir?.trim() || preferredWorkspace(syncInitialStatus) || defaultWorkspaceExample(hostPlatform),
	);
	const [workspaceDir, setWorkspaceDir] = useState(workspaceDefault);
	const [checkedWorkspace, setCheckedWorkspace] = useState(() => initialWorkspaceDir ? null : checkedWorkspaceFromStatus(syncInitialStatus));
	const [pickingDir, setPickingDir] = useState(false);
	const [workspaceEditorOpen, setWorkspaceEditorOpen] = useState(false);

	// Mode & local scan state
	const [mode, setMode] = useState<ConnectionMode>(() => (initialSavedCustomApi ? "custom_api" : "local_tools"));
	const [scanning, setScanning] = useState(false);
	const [scanSnapshot, setScanSnapshot] = useState<NodeScanSnapshot | null>(null);
	const [scanError, setScanError] = useState<string | null>(null);

	// Single-select primary engine + per-engine model choice
	const [primaryEngine, setPrimaryEngine] = useState<PrimaryEngineChoice | null>(null);
	const [selectedCliModelsById, setSelectedCliModelsById] = useState<Readonly<Record<string, string>>>({});
	const [selectedLocalModelsById, setSelectedLocalModelsById] = useState<Readonly<Record<string, string>>>({});
	const [cliProbes, setCliProbes] = useState<Readonly<Record<string, CliProbeState>>>({});
	const [probeTickNow, setProbeTickNow] = useState<number>(() => Date.now());
	const [cliActions, setCliActions] = useState<Readonly<Record<string, CliActionUiState>>>({});

	// Scans supply defaults. Explicit choices belong to the user for this wizard session.
	const [savedClis, setSavedClis] = useState<{ ids: readonly string[]; primary: string | null; model?: string }>();
	const [savedLocalModel, setSavedLocalModel] = useState<{ id: LocalModelRuntimeId; model?: string } | null>(null);
	const [onboardingStatus, setOnboardingStatus] = useState<ExtendedOnboardingStatus | undefined>(syncInitialStatus);
	const [resolvedSettings, setResolvedSettings] = useState<Record<string, unknown> | undefined>(syncInitialSettings);
	const [initialSettingsReady, setInitialSettingsReady] = useState(!(initialSettings instanceof Promise));
	// Until the first toggle, show the sole signed-out CLI's guide automatically.
	// An explicit null keeps that guide closed even when there is only one tool.
	const [loginPanelChoice, setLoginPanel] = useState<string | null>();
	const [cliChoices, setCliChoices] = useState<ReadonlyMap<string, boolean>>(new Map());
	const [extrasExpanded, setExtrasExpanded] = useState(false);
	const [guideCopyState, setGuideCopyState] = useState<{ cliId: string; status: "copied" | "failed" } | null>(null);

	// Custom API state (with in-place test & fetch models)
	const [apiPreset, setApiPreset] = useState<CustomApiPresetId>(() => initialSavedCustomApi?.preset ?? "openai");
	const [protocol, setProtocol] = useState<CustomProviderProtocol>(() => initialSavedCustomApi?.protocol ?? "openai");
	const [baseUrl, setBaseUrl] = useState(() => initialSavedCustomApi?.baseUrl ?? "https://api.openai.com/v1");
	const [apiKey, setApiKey] = useState("");
	const [apiKeyError, setApiKeyError] = useState<string | null>(null);
	const [showApiKey, setShowApiKey] = useState(false);
	const [{ value: customModel, automatic }, setCustomModel] = useState(() => ({
		value: initialSavedCustomApi?.model ?? "",
		automatic: false,
	}));
	const [customModelInputActive, setCustomModelInputActive] = useState(false);
	const [testingApi, setTestingApi] = useState(false);
	const [apiTestResult, setApiTestResult] = useState<ExtendedConnectivityCheckResult | null>(null);
	const [fetchedApiModels, setFetchedApiModels] = useState<readonly CliModelOption[]>([]);

	// Launch verification state
	const [verifying, setVerifying] = useState(false);
	const [verifyResult, setVerifyResult] = useState<ExtendedConnectivityCheckResult | null>(null);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const [errorRevealRevision, setErrorRevealRevision] = useState(0);
	const [confirmSkipProbe, setConfirmSkipProbe] = useState(false);

	const headingId = useId();
	const workspaceInputId = useId();
	const baseUrlInputId = useId();
	const apiKeyInputId = useId();
	const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
	const onboardScrollRef = useRef<HTMLDivElement | null>(null);
	const workspaceExtraRef = useRef<HTMLDivElement | null>(null);
	const alive = useRef(true);
	const workspaceDirtyRef = useRef(false);
	const userTouchedModeRef = useRef(false);
	const userTouchedCustomApiRef = useRef(false);
	const autoScannedRef = useRef(false);
	const apiPresetGenRef = useRef(0);
	const apiTestAbortRef = useRef<AbortController | null>(null);
	const launchGenRef = useRef(0);
	const launchAbortRef = useRef<AbortController | null>(null);
	const probeAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
	const probeGenRef = useRef<Map<string, number>>(new Map());
	const actionPollTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
	const actionGenRef = useRef<Map<string, number>>(new Map());

	const reportSubmitError = (message: string) => {
		setSubmitError(message);
		setErrorRevealRevision((revision) => revision + 1);
	};

	const reportVerifyFailure = (result: ExtendedConnectivityCheckResult) => {
		setVerifyResult(result);
		setErrorRevealRevision((revision) => revision + 1);
	};

	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
			apiPresetGenRef.current += 1;
			apiTestAbortRef.current?.abort();
			apiTestAbortRef.current = null;
			launchGenRef.current += 1;
			launchAbortRef.current?.abort();
			launchAbortRef.current = null;
			for (const controller of probeAbortControllersRef.current.values()) {
				controller.abort();
			}
			probeAbortControllersRef.current.clear();
			for (const timer of actionPollTimersRef.current.values()) {
				clearTimeout(timer);
			}
			actionPollTimersRef.current.clear();
		};
	}, []);

	const hasLoadingCliProbe = useMemo(
		() => Object.values(cliProbes).some((p) => p.loading && p.startedAt !== null),
		[cliProbes],
	);

	useEffect(() => {
		if (!hasLoadingCliProbe) return;
		setProbeTickNow(Date.now());
		const cancel = scheduleRefresh(() => {
			if (alive.current) setProbeTickNow(Date.now());
		}, 1_000);
		return cancel;
	}, [hasLoadingCliProbe]);

	// Keep onboarding failures visible in the scrollable card. The revision also
	// re-runs this effect when a retry produces the same error text.
	useEffect(() => {
		if ((!submitError && verifyResult?.ok !== false) || errorRevealRevision === 0) return;
		const reveal = () => {
			if (!alive.current) return;
			const scrollEl = onboardScrollRef.current;
			const alert = scrollEl?.querySelector<HTMLElement>(
				"[data-onboarding-submit-error], [data-onboarding-verify-error]",
			);
			if (!scrollEl || !alert) return;
			const reducedMotion =
				typeof window !== "undefined" &&
				typeof window.matchMedia === "function" &&
				window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			const behavior: ScrollBehavior = reducedMotion ? "auto" : "smooth";
			const scrollRect = scrollEl.getBoundingClientRect();
			const alertRect = alert.getBoundingClientRect();
			const overflowBottom = alertRect.bottom - scrollRect.bottom;
			const overflowTop = scrollRect.top - alertRect.top;
			if (scrollEl.scrollHeight > scrollEl.clientHeight && (overflowBottom > 0 || overflowTop > 0)) {
				const delta = overflowBottom > 0 ? overflowBottom + 16 : -(overflowTop + 16);
				const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
				const nextTop = Math.min(maxTop, Math.max(0, scrollEl.scrollTop + delta));
				if (typeof scrollEl.scrollTo === "function") {
					scrollEl.scrollTo({ top: nextTop, behavior });
				} else {
					scrollEl.scrollTop = nextTop;
				}
				return;
			}
			if (typeof alert.scrollIntoView === "function") {
				alert.scrollIntoView({ block: "nearest", behavior });
			}
		};
		if (typeof requestAnimationFrame === "function") {
			const rafId = requestAnimationFrame(reveal);
			return () => cancelAnimationFrame(rafId);
		}
		reveal();
	}, [errorRevealRevision, submitError, verifyResult]);

	// Sync initial workspace directory & live onboarding status (supports both sync object and Promise)
	useEffect(() => {
		let cancelled = false;
		const applyStatus = (status: ExtendedOnboardingStatus | null | undefined) => {
			if (cancelled || !alive.current || !status) return;
			setOnboardingStatus(status);
			if (!initialWorkspaceDir) {
				const preferred = preferredWorkspace(status);
				if (preferred) {
					setWorkspaceDefault(preferred);
					if (!workspaceDirtyRef.current) setWorkspaceDir(preferred);
				}
				const checked = checkedWorkspaceFromStatus(status);
				if (checked) setCheckedWorkspace(checked);
			}
		};
		if (syncInitialStatus) {
			applyStatus(syncInitialStatus);
			const kind = syncInitialStatus.activeProviderKind ?? syncInitialStatus.providerKind;
			const hasApiHint =
				kind === "openai" || kind === "anthropic" || kind === "gemini" || kind === "custom";
			if (syncInitialStatus.providers === undefined && hasApiHint && bridge.getOnboardingStatus) {
				void bridge.getOnboardingStatus().then((live) => {
					if (cancelled || !alive.current || !live?.providers?.length) return;
					setOnboardingStatus((prev) =>
						prev
							? {
									...prev,
									providers: live.providers,
									...(prev.activeProviderKind === undefined && live.activeProviderKind
										? { activeProviderKind: live.activeProviderKind }
										: {}),
									...(prev.providerApiMode === undefined && live.providerApiMode
										? { providerApiMode: live.providerApiMode }
										: {}),
								}
							: live,
					);
				}).catch(() => {});
			}
			return () => { cancelled = true; };
		}
		const pending = initialStatus instanceof Promise ? initialStatus : null;
		void (async () => {
			const resolved = pending ? await pending.catch(() => null) : null;
			if (resolved) {
				applyStatus(resolved);
				return;
			}
			if (cancelled || !alive.current || !bridge.getOnboardingStatus) return;
			const live = await bridge.getOnboardingStatus().catch(() => null);
			applyStatus(live);
		})();
		return () => { cancelled = true; };
	}, [bridge, initialWorkspaceDir, initialStatus, syncInitialStatus]);

	// On first run the Gateway suggests <home>/LeafAgent (or the current project directory alongside defaultWorkspaceDir).
	// A configured workspace may be anywhere, so never treat its parent as the user's home.
	const suggestedHome = (
		onboardingStatus?.defaultWorkspaceDir?.trim() ||
		(!onboardingStatus?.workspaceDir ? onboardingStatus?.suggestedWorkspaceDir?.trim() : undefined)
	)?.match(/^(.+)[\\/]LeafAgent$/)?.[1];
	const pathValidation = useMemo(() => validateWorkspacePath(workspaceDir, {
		home: suggestedHome,
		dataDir: onboardingStatus?.dataDir ?? undefined,
		containerIsolated: onboardingStatus?.containerIsolated,
		caseInsensitive: hostPlatform === "macos" || hostPlatform === "windows",
		platform: hostPlatform,
	}), [workspaceDir, suggestedHome, hostPlatform, onboardingStatus?.dataDir, onboardingStatus?.containerIsolated]);
	const matchingCheckedWorkspace =
		pathValidation.valid && checkedWorkspace && checkedWorkspace.path === pathValidation.normalized
			? checkedWorkspace
			: null;
	const serverWorkspaceError =
		matchingCheckedWorkspace && !matchingCheckedWorkspace.valid
			? (matchingCheckedWorkspace.error || "该目录不可用作工作目录，请更换其他路径")
			: null;
	const effectiveWorkspaceValid = pathValidation.valid && !serverWorkspaceError;
	const effectiveWorkspaceError = !pathValidation.valid ? pathValidation.error : serverWorkspaceError;

	useEffect(() => {
		// A server-side path check can invalidate the suggested directory after
		// the CLI scan has already filled the cards above this section. Keep an
		// invalid workspace visible in that case, while leaving the normal first
		// screen at its current scroll position.
		if (!workspaceEditorOpen && effectiveWorkspaceValid) return;
		const extra = workspaceExtraRef.current;
		if (!extra) return;
		const reveal = () => {
			if (!alive.current || !extra.isConnected) return;
			const reducedMotion =
				typeof window !== "undefined" &&
				typeof window.matchMedia === "function" &&
				window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			const behavior: ScrollBehavior = reducedMotion ? "auto" : "smooth";
			const scrollEl = onboardScrollRef.current;
			if (scrollEl && scrollEl.scrollHeight > scrollEl.clientHeight) {
				const extraRect = extra.getBoundingClientRect();
				const scrollRect = scrollEl.getBoundingClientRect();
				const overflowBottom = extraRect.bottom - scrollRect.bottom;
				if (overflowBottom > 0) {
					const nextTop = scrollEl.scrollTop + overflowBottom + 16;
					if (typeof scrollEl.scrollTo === "function") {
						scrollEl.scrollTo({ top: nextTop, behavior });
					} else {
						scrollEl.scrollTop = nextTop;
					}
					return;
				}
			}
			if (typeof extra.scrollIntoView === "function") {
				extra.scrollIntoView({ block: "nearest", behavior });
			}
		};
		if (typeof requestAnimationFrame === "function") {
			const rafId = requestAnimationFrame(reveal);
			return () => cancelAnimationFrame(rafId);
		}
		reveal();
	}, [workspaceEditorOpen, effectiveWorkspaceValid, scanSnapshot]);

	const urlValidation = useMemo(() => validateCustomBaseUrl(baseUrl), [baseUrl]);
	const quickWorkspaceCandidates = useMemo(() => {
		if (onboardingStatus?.workspaceQuickPaths && onboardingStatus.workspaceQuickPaths.length > 0) {
			return onboardingStatus.workspaceQuickPaths;
		}
		const fallbackDefault = onboardingStatus?.defaultWorkspaceDir?.trim();
		if (fallbackDefault && fallbackDefault !== workspaceDefault) {
			return [
				{ label: onboardingStatus?.workspaceDir ? "当前工作目录" : "当前项目目录", path: workspaceDefault },
				{ label: "默认工作目录", path: fallbackDefault },
			];
		}
		return undefined;
	}, [onboardingStatus?.workspaceQuickPaths, onboardingStatus?.defaultWorkspaceDir, onboardingStatus?.workspaceDir, workspaceDefault]);
	const presets = platformQuickWorkspacePresets(hostPlatform, workspaceDefault, quickWorkspaceCandidates);

	const visibleCodingClis = useMemo(
		() => (scanSnapshot ? scanSnapshot.codingClis.filter((c) => isSupportedPrimaryCliId(c.id)).map(c => ({ ...c, name: toolNames[c.id] ?? c.name })) : []),
		[scanSnapshot],
	);
	const selectableCodingClis = useMemo(
		() => visibleCodingClis.filter((c) => c.readiness !== "unsupported").sort((a, b) => cliScanRank(a) - cliScanRank(b)),
		[visibleCodingClis],
	);
	const missingClis = MAIN_CLIS.filter(id => !visibleCodingClis.some(cli => cli.id === id));
	const unsupportedCodingClis = useMemo(
		() => visibleCodingClis.filter((c) => c.readiness === "unsupported"),
		[visibleCodingClis],
	);
	const selectableLocalModels = useMemo(
		() =>
			scanSnapshot
				? scanSnapshot.localModels.filter(
						(m) => m.reachable && filterChatModels(m.models.map((item) => item.name)).length > 0,
					)
				: [],
		[scanSnapshot],
	);
	// Wait for both the status and the inventory. A late scan must respect a manual tab choice.
	const containerWithoutCli = onboardingStatus?.containerIsolated === true && scanSnapshot !== null && visibleCodingClis.length === 0;
	const preferContainerApi = containerWithoutCli && selectableLocalModels.length === 0;
	useEffect(() => {
		if (preferContainerApi && !userTouchedModeRef.current) setMode("custom_api");
	}, [preferContainerApi]);

	const unavailableLocalModels = useMemo(
		() =>
			scanSnapshot
				? scanSnapshot.localModels.filter(
						(m) => !m.reachable || filterChatModels(m.models.map((item) => item.name)).length === 0,
					)
				: [],
		[scanSnapshot],
	);

	const getCliLiveState = (cliId: string) => {
		const liveResult = cliProbes[cliId]?.result ?? null;
		const isLiveUnsupported = liveResult?.installationState === "unsupported";
		const isLiveNotFound = liveResult?.installationState === "not_found";
		const isLiveUnavailable = cliUnavailable(liveResult);
		const isLiveUnauthenticated = !isLiveUnavailable && liveResult?.authState === "unauthenticated";
		return {
			liveResult,
			isLiveUnsupported,
			isLiveNotFound,
			isLiveUnavailable,
			isLiveUnauthenticated,
		};
	};

	const allPrimaryChoices = useMemo<PrimaryEngineChoice[]>(
		() => [
			...selectableCodingClis.map((c): PrimaryEngineChoice => ({ kind: "cli", id: c.id })),
			...selectableLocalModels.map((m): PrimaryEngineChoice => ({ kind: "local_model", id: m.id })),
		],
		[selectableCodingClis, selectableLocalModels],
	);

	const interactiveCodingClis = useMemo(
		() => selectableCodingClis.filter(c => !cliUnavailable(cliProbes[c.id]?.result ?? null)),
		[selectableCodingClis, cliProbes],
	);
	const interactivePrimaryChoices = useMemo<PrimaryEngineChoice[]>(
		() => [
			...interactiveCodingClis.map((c): PrimaryEngineChoice => ({ kind: "cli", id: c.id })),
			...selectableLocalModels.map((m): PrimaryEngineChoice => ({ kind: "local_model", id: m.id })),
		],
		[interactiveCodingClis, selectableLocalModels],
	);

	const statusSavedLocalModel = useMemo<{ id: LocalModelRuntimeId; model?: string } | null>(() => {
		if (!onboardingStatus) return null;
		if (onboardingStatus.rootRuntime && normalizeSavedPrimaryCliId(onboardingStatus.rootRuntime)) return null;
		const id = inferLocalModelRuntimeId({
			providerKind: onboardingStatus.providerKind,
			providerBaseUrl: onboardingStatus.providerBaseUrl,
			apiMode: onboardingStatus.providerApiMode,
			localModels: selectableLocalModels,
		});
		if (!id) return null;
		const model = onboardingStatus.configuredModels[0]?.trim() || undefined;
		return { id, model };
	}, [onboardingStatus, selectableLocalModels]);

	const activeSavedLocalModel = useMemo<{ id: LocalModelRuntimeId; model?: string } | null>(() => {
		if (savedClis?.primary) return null;
		if (!onboardingStatus) return savedLocalModel ?? statusSavedLocalModel;
		if (savedLocalModel) {
			if (savedLocalModel.model) return savedLocalModel;
			if (statusSavedLocalModel?.id === savedLocalModel.id && statusSavedLocalModel.model) {
				return { id: savedLocalModel.id, model: statusSavedLocalModel.model };
			}
			if (
				(!onboardingStatus.rootRuntime || !normalizeSavedPrimaryCliId(onboardingStatus.rootRuntime)) &&
				(!statusSavedLocalModel || statusSavedLocalModel.id === savedLocalModel.id) &&
				onboardingStatus.configuredModels[0]?.trim()
			) {
				return { id: savedLocalModel.id, model: onboardingStatus.configuredModels[0].trim() };
			}
			return savedLocalModel;
		}
		return statusSavedLocalModel;
	}, [savedClis, savedLocalModel, statusSavedLocalModel, onboardingStatus]);

	const readyCliIds = new Set(interactiveCodingClis
		.filter(cli => cliReady(cli, cliProbes[cli.id]?.result ?? null)).map(cli => cli.id));
	const probingAuthIds = new Set(interactiveCodingClis
		.filter(cli => cliProbes[cli.id]?.loading && !readyCliIds.has(cli.id)).map(cli => cli.id));
	// Arrow keys move between radio options. Login and manual probe actions use Tab.
	const keyboardChoices = interactivePrimaryChoices.filter(c => c.kind === "local_model" || readyCliIds.has(c.id));
	const selected = primaryEngine && interactivePrimaryChoices.find(c => c.id === primaryEngine.id);
	// A PATH scan may provide an explicit `ready` signal before the live probe
	// returns. Keep that first-screen default while the probe is pending, then
	// require an authenticated result once one exists. Unknown, expired,
	// rate-limited, and otherwise unusable probe results therefore cannot be
	// auto-connected.
	const autoSelectableCli = (cli: NodeScanSnapshot["codingClis"][number], result: CliModelsProbeResult | null) => {
		if (cliChoices.get(cli.id) === false || !readyCliIds.has(cli.id) || cliUsageAvailable(result) === false) return false;
		if (result) return result.authState === "authenticated";
		return cli.readiness === "ready";
	};
	// One ready tool can be the primary even when its subscription is unknown.
	// Keep the stricter subscription check for automatically adding other CLIs.
	const defaultCli = selectableCodingClis.find(cli => {
		// Verification and model edits pin a choice even if an earlier probe finishes late.
		if (selected && selected.id !== cli.id) return false;
		const result = cliProbes[cli.id]?.result ?? null;
		return autoSelectableCli(cli, result);
	});
	const connectedClis = interactiveCodingClis.filter(cli => {
		const result = cliProbes[cli.id]?.result ?? null;
		if (cliNeedsLogin(cli, result)) return false;
		const explicit = cliChoices.get(cli.id);
		if (explicit !== undefined) return explicit;
		// An initialized import with no selected CLIs must not suppress a ready,
		// authenticated coding CLI discovered during this scan.
		if (savedClis && savedClis.ids.length > 0) return savedClis.ids.includes(cli.id) && readyCliIds.has(cli.id);
		// An explicit empty codingCliIds import still needs to discover an
		// authenticated coding CLI. Only an older status without imports should
		// keep a saved local runtime from auto-adding CLIs.
		if (activeSavedLocalModel && !savedClis) return false;
		if (cli === defaultCli) return true;
		if (isSubscriptionCli(cli.id)) return hasCliSubscription(result);
		return autoSelectableCli(cli, result);
	});
	const connectedIds = connectedClis.map(cli => cli.id);
	const preferred = selected && (selected.kind === "local_model" || connectedIds.includes(selected.id)) ? selected : null;
	const savedPrimaryLocalModel = activeSavedLocalModel && connectedClis.length === 0
		? interactivePrimaryChoices.find(c => c.kind === "local_model" && c.id === activeSavedLocalModel.id) ?? null
		: null;
	// Only a connected CLI or a usable local model can be the primary engine.
	const effectivePrimaryEngine = preferred
		?? savedPrimaryLocalModel
		?? interactivePrimaryChoices.find(c => connectedIds.includes(c.id))
		?? interactivePrimaryChoices.find(c => c.kind === "local_model")
		?? null;

	const tabStop = keyboardChoices.find(c => c.id === effectivePrimaryEngine?.id) ?? keyboardChoices[0];
	const loginPanel = loginPanelChoice === undefined && !effectivePrimaryEngine && interactiveCodingClis.length === 1
		? interactiveCodingClis[0]?.id : loginPanelChoice;

	const primaryCliEntry = connectedClis.find(cli => cli.id === effectivePrimaryEngine?.id) ?? null;

	const primaryLocalModelEntry = useMemo(
		() =>
			effectivePrimaryEngine?.kind === "local_model"
				? selectableLocalModels.find((m) => m.id === effectivePrimaryEngine.id) ?? null
				: null,
		[effectivePrimaryEngine, selectableLocalModels],
	);

	const [savedLimits, setSavedLimits] = useState<Record<string, number>>({});
	useEffect(() => {
		let current = true;
		void Promise.resolve(initialSettings).then(settings => {
			if (!current) return;
			if (settings) setResolvedSettings(settings);
			if (!settings) return;
			const imports = settings["desktop.imports"] as Partial<ReferenceImportSelection> | undefined;
			const runtime = settings.rootRuntime ?? settings["runtime.root"];
			const runtimeCliId = normalizeSavedPrimaryCliId(runtime);
			const runtimeIsApi = typeof runtime === "string" && runtime.trim().toLowerCase() === "api";
			const rawModel = settings["model.root"] ?? settings.defaultModel;
			const trimmedLocalModel = typeof rawModel === "string" ? rawModel.trim() : undefined;
			if (Array.isArray(imports?.codingCliIds)) {
				const id = runtimeIsApi ? null : normalizeSavedPrimaryCliId(imports.primaryCodingCliId ?? runtime);
				const model = settings["model.root"];
				setSavedClis({
					ids: imports.codingCliIds, primary: id,
					model: runtime && runtimeCliId !== id ? ""
						: typeof model === "string" ? model.trim() : undefined,
				});
				if (id) setPrimaryEngine(prev => prev ?? { kind: "cli", id });
			}
			const localRtId = runtimeCliId
				? null
				: inferLocalModelRuntimeId({
					modelRuntimeIds: Array.isArray(imports?.modelRuntimeIds) ? imports.modelRuntimeIds : undefined,
					providerKind: settings.providerKind,
					providerBaseUrl: settings.providerBaseUrl,
					apiMode: settings.providerApiMode,
				});
			if (localRtId) {
				setSavedLocalModel({ id: localRtId, model: trimmedLocalModel || undefined });
				// An empty codingCliIds array means imports were initialized, so let a
				// ready authenticated coding CLI win the first-run default. The local
				// model remains available as the fallback when no CLI is connected.
				if (!Array.isArray(imports?.codingCliIds)) {
					setPrimaryEngine(prev => prev ?? { kind: "local_model", id: localRtId });
				}
			} else {
				setSavedLocalModel(null);
			}
			const saved = settings.cliMaxConcurrent;
			if (saved && typeof saved === "object") {
				const entries = Object.entries(saved).filter(([, n]) => typeof n === "number" && validLimit(n));
				setSavedLimits(Object.fromEntries(entries));
			}
		}).catch(() => {}).finally(() => {
			if (current) setInitialSettingsReady(true);
		});
		return () => { current = false; };
	}, [initialSettings]);
	const savedCustomApi = useMemo(
		() => resolveSavedCustomApiConfig(onboardingStatus, resolvedSettings),
		[onboardingStatus, resolvedSettings],
	);
	useEffect(() => {
		if (!savedCustomApi) return;
		if (!userTouchedModeRef.current) setMode("custom_api");
		if (!userTouchedCustomApiRef.current) {
			setApiPreset(savedCustomApi.preset);
			setProtocol(savedCustomApi.protocol);
			setBaseUrl(savedCustomApi.baseUrl);
			setCustomModel({ value: savedCustomApi.model, automatic: false });
		}
	}, [savedCustomApi]);
	// Console forwards saved runtime/model/imports. When initialSettings omits
	// model.root, onboarding status still carries it. An explicit "" means follow CLI.
	const cliModel = (id: string) => {
		const edited = selectedCliModelsById[id];
		if (edited !== undefined) return edited;
		if (savedClis?.primary !== id || !savedClis.ids.includes(id)) return "";
		if (savedClis.model !== undefined) return savedClis.model;
		if (!onboardingStatus) return "";
		if (onboardingStatus.providerKind !== "local_cli") return "";
		if (onboardingStatus.rootRuntime && normalizeSavedPrimaryCliId(onboardingStatus.rootRuntime) !== id) return "";
		return onboardingStatus.configuredModels[0] ?? "";
	};

	const resolveLocalModelName = (rt: NodeScanSnapshot["localModels"][number]): string => {
		const chatModelNames = filterChatModels(rt.models.map((m) => m.name));
		const edited = selectedLocalModelsById[rt.id]?.trim();
		if (edited && chatModelNames.includes(edited)) return edited;
		const savedName = activeSavedLocalModel?.id === rt.id ? activeSavedLocalModel.model?.trim() : undefined;
		if (savedName && chatModelNames.includes(savedName)) return savedName;
		return selectVerifiedModel(chatModelNames) ?? chatModelNames[0] ?? "";
	};

	const cliPlan = (cli: NodeScanSnapshot["codingClis"][number]) =>
		cliProbes[cli.id]?.result?.subscriptionType || cli.subscriptionType;
	const plan = mode === "local_tools" && primaryCliEntry ? cliPlan(primaryCliEntry) : undefined;
	const cliLimit = (cli: NodeScanSnapshot["codingClis"][number]) =>
		savedLimits[cli.id] ?? onboardingDefaultLimit({ cliId: cli.id, plan: cliPlan(cli) });
	const cliMaxConcurrent = Object.fromEntries(connectedClis.map(cli => [cli.id, cliLimit(cli)]));
	// A secondary probe may finish during primary verification. Never save a tool
	// that lost authorization, or add one the user had not selected at launch.
	const latestCliLimits = useRef(cliMaxConcurrent);
	useEffect(() => { latestCliLimits.current = cliMaxConcurrent; }, [cliMaxConcurrent]);
	const apiLimitValue = mode === "custom_api"
		? onboardingDefaultLimit({ apiBaseUrl: urlValidation.valid ? urlValidation.normalized : baseUrl })
		: 1;
	const hasResolvedWorkspace = Boolean(
		initialWorkspaceDir?.trim() || preferredWorkspace(onboardingStatus) || workspaceDirtyRef.current,
	);
	const probeWorkspaceDirRef = useRef<string | undefined>(undefined);
	probeWorkspaceDirRef.current = hasResolvedWorkspace && pathValidation.valid ? pathValidation.normalized : undefined;

	const invalidateCustomApiTest = () => {
		apiPresetGenRef.current += 1;
		apiTestAbortRef.current?.abort();
		apiTestAbortRef.current = null;
		setTestingApi(false);
	};

	const invalidateLaunch = () => {
		launchGenRef.current += 1;
		launchAbortRef.current?.abort();
		launchAbortRef.current = null;
		setVerifying(false);
	};

	return {
		hostPlatform, workspaceDir, setWorkspaceDir, setCheckedWorkspace, pickingDir, setPickingDir,
		workspaceEditorOpen, setWorkspaceEditorOpen, mode, setMode, scanning, setScanning, scanSnapshot,
		setScanSnapshot, scanError, setScanError, setPrimaryEngine, setSelectedCliModelsById,
		setSelectedLocalModelsById, cliProbes, setCliProbes, probeTickNow, cliActions, setCliActions, savedClis,
		onboardingStatus,
		loginPanel, setLoginPanel, setCliChoices, extrasExpanded, setExtrasExpanded, guideCopyState,
		setGuideCopyState, apiPreset, setApiPreset, protocol, setProtocol, baseUrl, setBaseUrl, apiKey, setApiKey,
		apiKeyError, setApiKeyError, showApiKey, setShowApiKey, customModel, automatic, setCustomModel, customModelInputActive, setCustomModelInputActive, testingApi, setTestingApi,
		apiTestResult, setApiTestResult, fetchedApiModels, setFetchedApiModels, verifying, setVerifying,
		verifyResult, setVerifyResult, submitError, setSubmitError, confirmSkipProbe, setConfirmSkipProbe,
		headingId, workspaceInputId, baseUrlInputId, apiKeyInputId, apiKeyInputRef, onboardScrollRef,
		workspaceExtraRef, alive, workspaceDirtyRef, userTouchedModeRef, userTouchedCustomApiRef, autoScannedRef,
		apiPresetGenRef, apiTestAbortRef, launchGenRef, launchAbortRef, probeAbortControllersRef, probeGenRef,
		actionPollTimersRef, actionGenRef, reportSubmitError, reportVerifyFailure, pathValidation,
		matchingCheckedWorkspace, effectiveWorkspaceValid, effectiveWorkspaceError, urlValidation, presets,
		containerWithoutCli, preferContainerApi, selectableCodingClis, missingClis, unsupportedCodingClis, selectableLocalModels, unavailableLocalModels,
		getCliLiveState, allPrimaryChoices, interactiveCodingClis, activeSavedLocalModel, probingAuthIds, readyCliIds,
		keyboardChoices, selected, connectedIds, effectivePrimaryEngine, tabStop, primaryCliEntry,
		primaryLocalModelEntry, savedCustomApi, cliModel, resolveLocalModelName, cliPlan, plan, cliMaxConcurrent,
		latestCliLimits, apiLimitValue, probeWorkspaceDirRef, invalidateCustomApiTest, invalidateLaunch, bridge,
		initialSettings, initialSettingsReady, onComplete, onDismiss, embeddedInDialog, sendAfterSetup,
	};
}

import { useMemo } from "react";
import { type CliModelOption, type ConnectivityCheckResult, type ReferenceImportSelection } from "@/data/desktop/contracts.ts";
import { errorMessage } from "@/data/desktop/hooks.ts";
import {
	filterChatModels,
	isNonChatModelId,
	selectVerifiedModel,
	normalizeLocalModelEndpoint,
	resolvePrimaryCodingCliRuntime,
	type ExtendedConnectivityCheckResult,
} from "@/data/desktop/gateway-onboarding-client.ts";
import { isKeylessLocalProviderBaseUrl } from "@leaf/platform/desktop-contracts/onboarding-probe";
import { type ExtendedOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import { defaultWorkspaceExample } from "@/data/desktop/workspace-path.ts";
import { localModelByRuntimeId } from "@leaf/platform/provider-descriptors";

import {
	type ConnectionMode,
	type CustomApiPresetId,
	CUSTOM_API_PRESETS,
	type PrimaryEngineChoice,
	apiOrigin,
	cliNeedsLogin,
} from "./onboarding-model.ts";
import type { useOnboardingState } from "./use-onboarding-state.ts";

export function useOnboardingLaunch(state: ReturnType<typeof useOnboardingState>) {
	const {
		hostPlatform, setWorkspaceDir, setCheckedWorkspace, pickingDir, setPickingDir,
		setWorkspaceEditorOpen, mode, setMode, setPrimaryEngine, cliProbes, setLoginPanel, setCliChoices,
		customModel, automatic, apiPreset, setApiPreset, protocol, setProtocol, baseUrl, setBaseUrl, apiKey, setApiKey,
		setApiKeyError, setShowApiKey, setCustomModel, setTestingApi, setApiTestResult, fetchedApiModels,
		setFetchedApiModels, customModelInputActive, verifying, setVerifying, setVerifyResult, setSubmitError, setConfirmSkipProbe,
		apiKeyInputRef, alive, workspaceDirtyRef, userTouchedModeRef, userTouchedCustomApiRef, apiPresetGenRef,
		apiTestAbortRef, launchGenRef, launchAbortRef, reportSubmitError, reportVerifyFailure, pathValidation,
		matchingCheckedWorkspace, effectiveWorkspaceValid, urlValidation, selectableCodingClis,
		interactiveCodingClis, probingAuthIds, keyboardChoices, connectedIds, effectivePrimaryEngine,
		primaryCliEntry, primaryLocalModelEntry, savedCustomApi, cliModel, resolveLocalModelName, plan,
		latestCliLimits, apiLimitValue, invalidateCustomApiTest, invalidateLaunch, bridge,
		onComplete, onDismiss,
	} = state;
	const pickDirectory = async () => {
		if (!bridge.pickWorkspaceDirectory) return;
		setPickingDir(true);
		setSubmitError(null);
		try {
			const picked = await bridge.pickWorkspaceDirectory();
			if (alive.current && picked) {
				workspaceDirtyRef.current = true;
				setWorkspaceDir(picked);
			}
		} catch (err) {
			if (alive.current) reportSubmitError(errorMessage(err));
		} finally {
			if (alive.current) setPickingDir(false);
		}
	};

	const selectPrimaryEngine = (next: PrimaryEngineChoice) => {
		userTouchedModeRef.current = true;
		const cli = next.kind === "cli" && selectableCodingClis.find(c => c.id === next.id);
		if (cli && cliNeedsLogin(cli, cliProbes[cli.id]?.result ?? null)) {
			setLoginPanel(prev => prev === cli.id ? null : cli.id);
			if (effectivePrimaryEngine) setPrimaryEngine(effectivePrimaryEngine);
			return;
		}
		setLoginPanel(null);
		const isSame = effectivePrimaryEngine?.kind === next.kind && effectivePrimaryEngine.id === next.id;
		if (!isSame) {
			invalidateLaunch();
			setVerifyResult(null);
			setSubmitError(null);
		}
		if (next.kind === "cli") setCliChoices(prev => new Map(prev).set(next.id, true));
		setPrimaryEngine(next);
	};

	const handleEngineRadioKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentId: string) => {
		if (keyboardChoices.length <= 1) return;
		const currentIndex = keyboardChoices.findIndex((c) => c.id === currentId);
		if (currentIndex < 0) return;
		let nextIndex: number | null = null;
		if (e.key === "ArrowDown" || e.key === "ArrowRight")
			nextIndex = (currentIndex + 1) % keyboardChoices.length;
		else if (e.key === "ArrowUp" || e.key === "ArrowLeft")
			nextIndex = (currentIndex - 1 + keyboardChoices.length) % keyboardChoices.length;
		if (nextIndex === null) return;
		e.preventDefault();
		const target = keyboardChoices[nextIndex];
		if (!target) return;
		selectPrimaryEngine(target);
		const group = e.currentTarget.closest('[role="radiogroup"]');
		group?.querySelector<HTMLButtonElement>(`[data-primary-engine-btn="${target.id}"]`)?.focus();
	};

	const toggleCli = (id: string, checked: boolean) => {
		if (checked && !primaryCliEntry) {
			selectPrimaryEngine({ kind: "cli", id });
			return;
		}
		if (!checked && primaryCliEntry?.id === id) {
			const next = connectedIds[(connectedIds.indexOf(id) + 1) % connectedIds.length];
			if (!next || next === id) return;
			selectPrimaryEngine({ kind: "cli", id: next });
		}
		setCliChoices(prev => new Map(prev).set(id, checked));
	};

	const handleDismiss = () => {
		invalidateCustomApiTest();
		invalidateLaunch();
		onDismiss?.();
	};

	const switchMode = (nextMode: ConnectionMode) => {
		userTouchedModeRef.current = true;
		if (nextMode === mode) return;
		invalidateCustomApiTest();
		invalidateLaunch();
		setApiKeyError(null);
		setApiTestResult(null);
		setVerifyResult(null);
		setSubmitError(null);
		setConfirmSkipProbe(false);
		setMode(nextMode);
	};

	const selectApiPreset = (presetId: CustomApiPresetId) => {
		userTouchedCustomApiRef.current = true;
		if (presetId === apiPreset) return;
		const spec = CUSTOM_API_PRESETS.find((p) => p.id === presetId);
		if (!spec) return;
		invalidateCustomApiTest();
		invalidateLaunch();
		setApiPreset(spec.id);
		setProtocol(spec.protocol);
		setBaseUrl(spec.baseUrl);
		setApiKey("");
		setShowApiKey(false);
		setCustomModel({ value: "", automatic: false });
		setApiKeyError(null);
		setApiTestResult(null);
		setFetchedApiModels([]);
		setVerifyResult(null);
		setSubmitError(null);
		setConfirmSkipProbe(false);
	};

	const handleBaseUrlChange = (nextBaseUrl: string) => {
		userTouchedCustomApiRef.current = true;
		invalidateCustomApiTest();
		invalidateLaunch();
		setBaseUrl(nextBaseUrl);
		setApiKeyError(null);
		setApiTestResult(null);
		setVerifyResult(null);
		setSubmitError(null);
		setConfirmSkipProbe(false);
		const trimmedModel = customModel.trim();
		const presetSpec = CUSTOM_API_PRESETS.find((p) => p.id === apiPreset) ?? CUSTOM_API_PRESETS[0]!;
		const cameFromFetched = fetchedApiModels.some((m) => m.id === trimmedModel);
		const cameFromPreset = presetSpec.recommendedModels.some((m) => m.id === trimmedModel);
		if (fetchedApiModels.length > 0) {
			setFetchedApiModels([]);
		}
		if (trimmedModel && (automatic || cameFromFetched || cameFromPreset)) {
			setCustomModel({ value: "", automatic: false });
		}
	};

	const handleApiKeyChange = (nextApiKey: string) => {
		userTouchedCustomApiRef.current = true;
		invalidateCustomApiTest();
		invalidateLaunch();
		setApiKey(nextApiKey);
		if (fetchedApiModels.length) setFetchedApiModels([]);
		if (automatic) setCustomModel({ value: "", automatic: false });
		setApiKeyError(null);
		setApiTestResult(null);
		setVerifyResult(null);
		setSubmitError(null);
		setConfirmSkipProbe(false);
	};

	const savedKey = savedCustomApi?.savedKey;
	const savedProvider = savedKey && urlValidation.valid && savedKey.origin === apiOrigin(urlValidation.normalized) ? savedKey.provider : undefined;
	const savedKeySource = savedProvider ? savedKey?.source : undefined;
	const savedApiKeyEnv =
		savedProvider && savedKey?.source === "env"
			? savedKey.apiKeyEnv ??
				(savedProvider === "openai"
					? "OPENAI_API_KEY"
					: savedProvider === "anthropic"
						? "ANTHROPIC_API_KEY"
						: savedProvider === "gemini"
							? "GEMINI_API_KEY"
							: undefined)
			: undefined;
	const customApiRequiresKey = !savedProvider && !isKeylessLocalProviderBaseUrl(urlValidation.valid ? urlValidation.normalized : baseUrl);
	const missingApiKey = customApiRequiresKey && !apiKey.trim();

	const validateCustomApiKey = (): boolean => {
		if (missingApiKey) {
			setApiKeyError("请先填写 API Key");
			apiKeyInputRef.current?.focus();
			return false;
		}
		setApiKeyError(null);
		return true;
	};

	const handleCustomModelChange = (nextModel: string) => {
		userTouchedCustomApiRef.current = true;
		invalidateLaunch();
		invalidateCustomApiTest();
		setCustomModel({ value: nextModel, automatic: false });
		setVerifyResult(null);
		setSubmitError(null);
		setConfirmSkipProbe(false);
	};

	const canBypassProbeFailure = (res: ExtendedConnectivityCheckResult | null): boolean => {
		if (mode !== "custom_api" || !res || res.ok) return false;
		if (!urlValidation.valid || !effectiveWorkspaceValid) return false;
		if (missingApiKey) return false;
		if (res.gatewayOk === false || res.workspaceValid === false || Boolean(res.workspaceError)) return false;
		if (res.statusCode === 401 || res.statusCode === 403) return false;
		if (customModel.trim() && isNonChatModelId(customModel.trim())) return false;
		const detail = res.detail ?? "";
		if (/(?:HTTP\s*(?:401|403)\b|鉴权失败|未授权|unauthorized|forbidden)/i.test(detail)) return false;
		if (/(?:SSRF|重定向|Base URL 无效|属于非对话模型|仅为非对话模型|均为非对话模型)/i.test(detail)) return false;
		return true;
	};

	const runCustomApiModelFetch = async () => {
		if (!urlValidation.valid || !bridge.verifyConnectivity) return;
		if (!validateCustomApiKey()) return;
		apiTestAbortRef.current?.abort();
		const controller = new AbortController();
		apiTestAbortRef.current = controller;
		const requestGen = ++apiPresetGenRef.current;
		const requestedBaseUrl = urlValidation.normalized;
		const explicitModel = customModel.trim();
		setTestingApi(true);
		setApiTestResult(null);
		setFetchedApiModels([]);
		setVerifyResult(null);
		setSubmitError(null);
		setConfirmSkipProbe(false);
		try {
			const normalizedPath = pathValidation.valid ? pathValidation.normalized : defaultWorkspaceExample(hostPlatform);
			const res = (await bridge.verifyConnectivity({
				workspaceDir: normalizedPath,
				mode: "custom_api",
				provider: savedProvider,
				protocol,
				baseUrl: requestedBaseUrl,
				apiKey: apiKey.trim() || undefined,
				...(!apiKey.trim() && savedApiKeyEnv ? { apiKeyEnv: savedApiKeyEnv } : {}),
				...(explicitModel ? { model: explicitModel } : {}),
				signal: controller.signal,
			})) as ExtendedConnectivityCheckResult;
			if (!alive.current || controller.signal.aborted || apiPresetGenRef.current !== requestGen) return;
			const ok = res.ok && res.gatewayOk !== false && res.providerOk !== false;
			const verifiedUrl =
				ok && typeof res.verifiedBaseUrl === "string" && res.verifiedBaseUrl.trim()
					? res.verifiedBaseUrl.trim()
					: requestedBaseUrl;
			if (ok && verifiedUrl !== baseUrl.trim()) {
				setBaseUrl(verifiedUrl);
			}
			const rawModels = Array.isArray(res.models) ? res.models : [];
			const chatModels = filterChatModels(rawModels);
			const preferredModel = selectVerifiedModel(chatModels, protocol, verifiedUrl);
			if (ok && rawModels.length > 0 && chatModels.length === 0) {
				setFetchedApiModels([]);
				setApiTestResult({
					...res,
					ok: false,
					models: [],
					detail: "已连通端点，但返回的模型均为非对话模型（如向量/语音/图像模型），当前尚不可用于对话，请先加载或开通对话模型",
				});
			} else {
				setApiTestResult(
					ok ? { ...res, ...(rawModels.length > 0 ? { models: chatModels } : {}) } : { ...res, ok: false },
				);
				if (ok && chatModels.length > 0) {
					const defaultId = preferredModel ?? chatModels[0]!;
					const liveOptions: CliModelOption[] = chatModels.map((id) => ({
						id,
						source: "live",
						...(id === defaultId ? { isDefault: true } : {}),
					}));
					setFetchedApiModels(liveOptions);
					if (!explicitModel || (automatic && !chatModels.includes(explicitModel))) {
						setCustomModel({ value: defaultId, automatic: true });
					}
				} else {
					setFetchedApiModels([]);
				}
			}
		} catch (err) {
			if (!alive.current || controller.signal.aborted || apiPresetGenRef.current !== requestGen) return;
			setFetchedApiModels([]);
			setApiTestResult({
				ok: false,
				latencyMs: 1,
				gatewayOk: false,
				providerOk: false,
				endpointChecked: requestedBaseUrl,
				detail: errorMessage(err),
			});
		} finally {
			if (apiTestAbortRef.current === controller) {
				apiTestAbortRef.current = null;
			}
			if (alive.current && !controller.signal.aborted && apiPresetGenRef.current === requestGen) {
				setTestingApi(false);
			}
		}
	};

	const engineNotice = useMemo(() => {
		if (mode !== "local_tools" || effectivePrimaryEngine || probingAuthIds.size || !selectableCodingClis.length) return null;
		if (!interactiveCodingClis.length) {
			const missing = selectableCodingClis.every(cli => cliProbes[cli.id]?.result?.installationState === "not_found");
			return {
				kind: missing ? "not_found" : "unsupported",
				title: missing ? "未检测到可用 CLI 可执行文件" : "暂时没有可用的编程工具",
				detail: "请按上方工具卡片中的提示处理后重新检测，或改用自定义 API。",
			};
		}
		if (interactiveCodingClis.every(cli => cliNeedsLogin(cli, cliProbes[cli.id]?.result ?? null))) {
			const signedOut = interactiveCodingClis.every(cli => cliProbes[cli.id]?.result?.authState === "unauthenticated");
			return {
				kind: signedOut ? "unauthenticated" : "unknown",
				title: signedOut ? "尚未登录编程工具" : "暂未确认工具登录状态",
				detail: "请选择一个工具，打开「登录设置」完成登录。已登录可直接重新检测。",
			};
		}
		return {
			kind: "unselected",
			title: "请选择主对话引擎",
			detail: "点击要使用的工具旁的「设为默认」，或改用自定义 API。",
		};
	}, [mode, effectivePrimaryEngine, probingAuthIds.size, selectableCodingClis, interactiveCodingClis, cliProbes]);

	const runVerifyAndLaunch = async (options?: { skipProbe?: boolean }) => {
		const skipProbe = options?.skipProbe === true && mode === "custom_api";
		if (!pathValidation.valid || !effectiveWorkspaceValid) {
			setWorkspaceEditorOpen(true);
			return;
		}
		if (mode === "custom_api" && !urlValidation.valid) return;
		if (mode === "custom_api" && !validateCustomApiKey()) return;
		if (mode === "custom_api" && customModelInputActive && !customModel.trim()) return;
		if (mode === "local_tools" && !effectivePrimaryEngine) return;

		if (pickingDir || verifying) return;
		// A late status prefill must not replace the path being verified.
		workspaceDirtyRef.current = true;
		// Pin the active primary engine so late background pre-probes cannot hijack selection mid-verification.
		if (mode === "local_tools" && effectivePrimaryEngine) {
			setPrimaryEngine(effectivePrimaryEngine);
		}
		setSubmitError(null);
		setVerifyResult(null);
		setConfirmSkipProbe(false);

		const normalizedPath = pathValidation.normalized;
		const effectiveCustomBaseUrl = urlValidation.valid ? urlValidation.normalized : baseUrl;
		const explicitCustomModel = customModel.trim();
		const isCliPrimary = mode === "local_tools" && primaryCliEntry !== null;
		const isLocalModelPrimary = mode === "local_tools" && !isCliPrimary && primaryLocalModelEntry !== null;

		if (mode === "custom_api" && explicitCustomModel && isNonChatModelId(explicitCustomModel)) {
			reportVerifyFailure({
				ok: false,
				latencyMs: 1,
				gatewayOk: true,
				providerOk: false,
				endpointChecked: effectiveCustomBaseUrl,
				detail: `所选模型「${explicitCustomModel}」属于非对话模型（如向量/语音/图像模型），无法用于对话，请改选对话模型`,
			});
			setVerifying(false);
			return;
		}

		const secondaryCliIds = isCliPrimary ? connectedIds.filter(id => id !== primaryCliEntry.id) : [];

		const imports: ReferenceImportSelection = {
			codingCliIds: isCliPrimary ? [primaryCliEntry.id, ...secondaryCliIds] : [],
			...(isCliPrimary ? { primaryCodingCliId: primaryCliEntry.id } : {}),
			modelRuntimeIds: isLocalModelPrimary ? [primaryLocalModelEntry.id] : [],
		};

		const localModelDescriptor = isLocalModelPrimary ? localModelByRuntimeId(primaryLocalModelEntry.runtime) : undefined;
		const localModelBaseUrl = isLocalModelPrimary && localModelDescriptor
			? normalizeLocalModelEndpoint(
					primaryLocalModelEntry.endpoint,
					localModelDescriptor.verifyKind as "ollama" | "lmstudio",
				)
			: undefined;
		const effectiveLocalModel = isCliPrimary
			? cliModel(primaryCliEntry.id).trim() || undefined
			: isLocalModelPrimary
				? resolveLocalModelName(primaryLocalModelEntry).trim() || undefined
				: undefined;

		if (isLocalModelPrimary && !effectiveLocalModel) {
			reportVerifyFailure({
				ok: false,
				latencyMs: 1,
				gatewayOk: true,
				providerOk: false,
				endpointChecked: localModelBaseUrl ?? primaryLocalModelEntry.endpoint,
				detail: "当前本地模型服务仅检测到非对话模型（如向量模型），无法用于对话，请先拉取对话模型后再试",
			});
			setVerifying(false);
			return;
		}

		launchAbortRef.current?.abort();
		const launchController = new AbortController();
		launchAbortRef.current = launchController;
		const launchGen = ++launchGenRef.current;
		const isLaunchStale = () =>
			!alive.current || launchController.signal.aborted || launchGenRef.current !== launchGen;
		setVerifying(true);

		try {
			const check: ConnectivityCheckResult = skipProbe
				? {
						ok: true,
						latencyMs: 1,
						gatewayOk: true,
						endpointChecked: effectiveCustomBaseUrl,
						detail: "已按确认跳过连通校验直接保存",
					}
				: bridge.verifyConnectivity
				? await bridge.verifyConnectivity({
						workspaceDir: normalizedPath,
						mode,
						selectedCliIds: imports.codingCliIds,
						selectedModelRuntimeIds: imports.modelRuntimeIds,
						...(mode === "custom_api"
							? {
									provider: savedProvider,
									protocol,
									baseUrl: effectiveCustomBaseUrl,
									apiKey: apiKey.trim() || undefined,
									...(!apiKey.trim() && savedApiKeyEnv ? { apiKeyEnv: savedApiKeyEnv } : {}),
									model: explicitCustomModel || undefined,
									verifyInference: true,
								}
							: isLocalModelPrimary
								? {
										baseUrl: localModelBaseUrl,
										model: effectiveLocalModel,
									}
								: {}),
						signal: launchController.signal,
					})
				: await (async () => {
						const started = Date.now();
						await bridge.getNodeStatus();
						return {
							ok: true,
							latencyMs: Math.max(1, Date.now() - started),
							gatewayOk: true,
							endpointChecked: "host-bridge",
							detail: "连接验证通过",
						};
					})();

			if (isLaunchStale()) return;
			const extCheck = check as ExtendedConnectivityCheckResult;
			const workspaceError = extCheck.workspaceError ||
				(extCheck.workspaceValid === false ? "该目录不可用作工作目录，请更换其他路径" : null);
			const verifyPassed = check.ok && check.gatewayOk !== false && extCheck.providerOk !== false && !workspaceError;
			const verifyFeedback = verifyPassed
				? extCheck
				: {
						...extCheck,
						ok: false,
						detail: workspaceError || (check.ok && check.gatewayOk === false
							? "本地 Leaf 服务尚未就绪，请等待服务启动完成后重试。"
							: extCheck.detail || "连通验证未通过，请检查配置后重试。"),
					};
			if (verifyPassed) setVerifyResult(verifyFeedback);
			else reportVerifyFailure(verifyFeedback);
			if (workspaceError) {
				setCheckedWorkspace({
					path: normalizedPath,
					exists: false,
					valid: false,
					error: workspaceError,
				});
			} else if (typeof extCheck.workspaceExists === "boolean") {
				setCheckedWorkspace({ path: normalizedPath, exists: extCheck.workspaceExists, valid: true, error: null });
			}
			if (!verifyPassed) {
				if (mode === "custom_api" && Array.isArray(extCheck.models) && extCheck.models.length > 0) {
					const chatModels = filterChatModels(extCheck.models);
					if (chatModels.length > 0) {
						setFetchedApiModels(chatModels.map((id) => ({ id, source: "live" as const })));
					}
				}
				setVerifying(false);
				return;
			}

			const resolvedCustomBaseUrl =
				mode === "custom_api" && typeof extCheck.verifiedBaseUrl === "string" && extCheck.verifiedBaseUrl.trim()
					? extCheck.verifiedBaseUrl.trim()
					: effectiveCustomBaseUrl;
			if (mode === "custom_api" && resolvedCustomBaseUrl !== baseUrl.trim()) {
				setBaseUrl(resolvedCustomBaseUrl);
			}

			const rawExtModels = Array.isArray(extCheck.models) ? extCheck.models : [];
			const chatExtModels = filterChatModels(rawExtModels);
			if (mode === "custom_api" && rawExtModels.length > 0 && chatExtModels.length === 0) {
				reportVerifyFailure({
					...extCheck,
					ok: false,
					models: [],
					detail: "已连通端点，但返回的模型均为非对话模型（如向量/语音/图像模型），当前尚不可用于对话，请先加载或开通对话模型",
				});
				setVerifying(false);
				return;
			}
			const discoveredCustomModel =
				mode === "custom_api" && !explicitCustomModel
					? selectVerifiedModel(chatExtModels, protocol, resolvedCustomBaseUrl)
					: undefined;
			const resolvedCustomModel = explicitCustomModel || discoveredCustomModel;
			if (mode === "custom_api" && discoveredCustomModel) {
				setCustomModel({ value: discoveredCustomModel, automatic: true });
				if (chatExtModels.length > 0) {
					setFetchedApiModels(
						chatExtModels.map((id) => ({
							id,
							source: "live",
							...(id === discoveredCustomModel ? { isDefault: true } : {}),
						})),
					);
				}
			}

			if (isCliPrimary) {
				const latest = latestCliLimits.current;
				if (!latest[primaryCliEntry.id]) {
					reportSubmitError("默认主对话已不可用，请重新选择。");
					return;
				}
				imports.codingCliIds = imports.codingCliIds.filter(id => latest[id]);
			}
			if (isLaunchStale()) return;
			let completedStatus: ExtendedOnboardingStatus;
			if (bridge.completeOnboarding) {
				const res = await bridge.completeOnboarding({
					...(plan ? { plan } : {}),
					...(isCliPrimary ? {
						cliMaxConcurrent: Object.fromEntries(imports.codingCliIds.map(id => [id, latestCliLimits.current[id]!])),
					} : { maxConcurrent: apiLimitValue }),
					workspaceDir: normalizedPath,
					mode,
					...(mode === "local_tools"
						? {
								imports,
								...(localModelBaseUrl ? { baseUrl: localModelBaseUrl } : {}),
								...(effectiveLocalModel ? { model: effectiveLocalModel } : {}),
							}
						: {
								provider: savedProvider,
								protocol,
								baseUrl: resolvedCustomBaseUrl,
								model: resolvedCustomModel,
								hasLocalApiKey: apiKey.trim().length > 0,
								apiKey: apiKey.trim() || undefined,
								...(!apiKey.trim() && savedApiKeyEnv ? { apiKeyEnv: savedApiKeyEnv } : {}),
								...(skipProbe ? { saveOnProbeFailure: true } : {}),
							}),
					signal: launchController.signal,
				});
				if (isLaunchStale()) return;
				completedStatus = res.status;
			} else {
				if (mode === "local_tools") {
					if (isLaunchStale()) return;
					await bridge.saveCapabilityConfig({ imports });
					if (isLaunchStale()) return;
				}
				completedStatus = {
					configured: true,
					workspaceDir: normalizedPath,
					configuredRuntimeCount: Math.max(1, imports.codingCliIds.length + imports.modelRuntimeIds.length),
					configuredModels:
						mode === "custom_api"
							? resolvedCustomModel
								? [resolvedCustomModel]
								: []
							: effectiveLocalModel
								? [effectiveLocalModel]
								: [],
					providerKind:
						mode === "custom_api"
							? protocol
							: isLocalModelPrimary
								? (localModelDescriptor?.id ?? "custom")
								: "local_cli",
					providerBaseUrl:
						mode === "custom_api" && urlValidation.valid
							? resolvedCustomBaseUrl
							: localModelBaseUrl ?? null,
					onboardingCompleted: true,
					platform: hostPlatform,
				};
			}

			if (isLaunchStale()) return;
			if (typeof window !== "undefined") {
				try {
					window.dispatchEvent(new CustomEvent("leaf:settings-updated"));
				} catch {
					// ignore in non-DOM test runtimes
				}
			}

			onComplete?.({
				workspaceDir: normalizedPath,
				mode,
				jumpToChat: true,
				latencyMs: check.latencyMs,
				status: { ...completedStatus, rootRuntime: completedStatus.rootRuntime ?? resolvePrimaryCodingCliRuntime(imports) ?? "api" },
			});
		} catch (err) {
			if (isLaunchStale()) return;
			reportSubmitError(errorMessage(err));
		} finally {
			if (launchAbortRef.current === launchController) {
				launchAbortRef.current = null;
			}
			if (!isLaunchStale()) setVerifying(false);
		}
	};

	const activePresetSpec = CUSTOM_API_PRESETS.find((p) => p.id === apiPreset) ?? CUSTOM_API_PRESETS[0]!;
	const workspaceExistsState =
		effectiveWorkspaceValid && matchingCheckedWorkspace
			? matchingCheckedWorkspace.exists
			: null;

	const canLaunch = effectiveWorkspaceValid &&
		(mode === "local_tools"
			? !!effectivePrimaryEngine
			: urlValidation.valid && !missingApiKey && !(customModelInputActive && !customModel.trim()));

	const activeApiModelOptions = fetchedApiModels.length > 0 ? fetchedApiModels : activePresetSpec.recommendedModels;

	return {
		pickDirectory, selectPrimaryEngine, handleEngineRadioKeyDown, toggleCli, handleDismiss,
		switchMode, selectApiPreset, handleBaseUrlChange, handleApiKeyChange, savedProvider, savedKeySource, savedApiKeyEnv, customApiRequiresKey,
		handleCustomModelChange, canBypassProbeFailure, runCustomApiModelFetch, engineNotice, runVerifyAndLaunch,
		activePresetSpec, workspaceExistsState, canLaunch, activeApiModelOptions,
	};
}

import { cliSubscriptionBlock } from "@leaf/platform/onboarding-concurrency";
import { HostBridgeError, type ConnectivityCheckRequest, type OnboardingCompleteRequest } from "./contracts.ts";
import { probeGatewayProvider, type ExtendedConnectivityCheckResult } from "@leaf/platform/desktop-contracts/gateway-provider-probe";
import { notifyAuthIf401 } from "../api.ts";
import { redactSecretLike } from "./secrets.ts";
import { validateCustomBaseUrl, validateWorkspacePath } from "./workspace-path.ts";
import {
	buildProviderKeyPayload,
	cliImportRuntimePatch,
	defaultModelForOfficialProvider,
	filterChatModels,
	hasLocalCliRoot,
	inferVerifyProviderKind,
	isNonChatModelId,
	selectVerifiedModel,
	resolvePrimaryCodingCliRuntime,
	type VerifyProviderKind,
} from "@leaf/platform/desktop-contracts/onboarding-probe";

import {
	getDefaultCliProbeTimeoutMs,
	fetchCliModelsFromGateway,
	CLI_LOGIN_COMMANDS,
	CLI_DISPLAY_NAMES,
	isSupportedPrimaryCliId,
	normalizeLocalModelEndpoint,
	sanitizeLocalToolImports,
	resolveLocalToolsChatTarget,
} from "./gateway-cli.ts";
export * from "./gateway-cli.ts";
export * from "./gateway-scan.ts";
export {
	type ExtendedConnectivityCheckResult,
	cliImportRuntimePatch,
	filterChatModels,
	hasLocalCliRoot,
	isNonChatModelId,
	selectVerifiedModel,
	resolvePrimaryCodingCliRuntime,
};

export function buildOnboardingSettingsPatch(req: OnboardingCompleteRequest): Record<string, unknown> {
	const pathCheck = validateWorkspacePath(req.workspaceDir);
	if (!pathCheck.valid) throw new HostBridgeError("fail_closed", pathCheck.error);

	// Strictly non-secret settings patch: NEVER persist raw API keys or secrets to /api/settings!
	const settingsPatch: Record<string, unknown> = {
		workspaceDir: pathCheck.normalized,
		onboardingCompleted: true,
		...(req.maxConcurrent !== undefined ? { maxConcurrent: req.maxConcurrent } : {}),
		...(req.mode !== "custom_api" && req.cliMaxConcurrent ? { cliMaxConcurrent: req.cliMaxConcurrent } : {}),
	};

	if (req.mode === "custom_api") {
		const urlCheck = validateCustomBaseUrl(req.baseUrl ?? "");
		if (!urlCheck.valid) throw new HostBridgeError("fail_closed", urlCheck.error);
		const verifyKind = inferVerifyProviderKind(req.protocol, urlCheck.normalized);
		const keyProtocol = verifyKind === "gemini" ? "gemini" : (req.protocol ?? "openai");
		const keyPayload = buildProviderKeyPayload({
			provider: req.provider,
			protocol: keyProtocol,
			baseUrl: urlCheck.normalized,
		});
		settingsPatch.providerKind = verifyKind === "custom" ? (req.protocol ?? "openai") : verifyKind;
		settingsPatch.activeProviderKind = keyPayload.provider;
		settingsPatch.providerBaseUrl = urlCheck.normalized;
		settingsPatch.rootRuntime = "api";
		settingsPatch.projectRuntime = "api";
		settingsPatch["desktop.imports"] = { codingCliIds: [], modelRuntimeIds: [] };
		if (req.imports) settingsPatch["desktop.tier2Enabled"] = false;
		const effectiveModel =
			req.model?.trim() ||
			defaultModelForOfficialProvider(keyProtocol, urlCheck.normalized);
		if (effectiveModel) {
			settingsPatch["model.root"] = effectiveModel;
			settingsPatch.defaultModel = effectiveModel;
		} else {
			// Explicitly clear stale model override when switching to a non-official endpoint without an explicit model
			settingsPatch["model.root"] = "";
			settingsPatch.defaultModel = "";
			settingsPatch.clearDefaultModel = true;
		}
	} else {
		const trimmedModel = req.model?.trim() ?? "";
		const cleanImports = sanitizeLocalToolImports(req.imports, trimmedModel.length > 0);
		const target = resolveLocalToolsChatTarget({ imports: cleanImports, model: req.model, baseUrl: req.baseUrl });
		if (!target) {
			throw new HostBridgeError(
				"fail_closed",
				"未选择可用的主对话通道：请至少选择一个本机编程 CLI，或一个运行中且已加载模型的本地模型服务（Ollama / LM Studio）。",
			);
		}
		settingsPatch["desktop.imports"] = cleanImports;
		settingsPatch["desktop.tier2Enabled"] =
			cleanImports.codingCliIds.length > 0 || cleanImports.modelRuntimeIds.length > 0;
		if (target.kind === "local_cli") {
			settingsPatch.providerKind = "local_cli";
			settingsPatch.activeProviderKind = "local_cli";
			settingsPatch.rootRuntime = target.runtime;
			settingsPatch.projectRuntime = target.runtime;
			// Explicitly clear stale model override when user leaves model blank ("使用该 CLI 默认模型")
			settingsPatch["model.root"] = trimmedModel;
			settingsPatch.defaultModel = trimmedModel;
			if (!trimmedModel) {
				settingsPatch.clearDefaultModel = true;
			}
		} else {
			settingsPatch.providerKind = target.providerKind;
			settingsPatch.activeProviderKind = "custom";
			settingsPatch.providerBaseUrl = target.baseUrl;
			settingsPatch.rootRuntime = "api";
			settingsPatch.projectRuntime = "api";
			settingsPatch["model.root"] = target.model;
			settingsPatch.defaultModel = target.model;
		}
	}

	return settingsPatch;
}

interface PersistCustomApiCredentialResult {
	supported: boolean;
	persisted: boolean;
	stagingId?: string;
}

/**
 * Stages a user-supplied custom API credential or local-model slot strictly through the
 * dedicated write-only backend credential endpoint (`/api/settings/provider-keys` with
 * `stage: true`) — NEVER through `/api/settings`.
 *
 * Fails closed with `HostBridgeError` on 404/405/501, malformed 2xx payloads, 4xx/5xx errors,
 * or network failures (strictly redacting the raw API key from every error message).
 */
export async function persistCustomApiCredential(
	req: OnboardingCompleteRequest,
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (p: string) => string;
		signal?: AbortSignal;
	},
): Promise<PersistCustomApiCredentialResult> {
	const signal = deps.signal ?? req.signal;
	const assertNotAborted = () => {
		if (signal?.aborted) {
			throw new HostBridgeError("unavailable", "请求已取消");
		}
	};
	assertNotAborted();

	const apiKey = req.apiKey?.trim() ?? "";
	const localTarget = req.mode === "local_tools" ? resolveLocalToolsChatTarget(req) : null;
	const isLocalModel = localTarget?.kind === "local_model";
	const effectiveBaseUrl = isLocalModel ? (localTarget.baseUrl ?? "http://127.0.0.1:11434/v1") : (req.baseUrl ?? "");
	if (req.mode !== "custom_api" && !isLocalModel) {
		return { supported: true, persisted: false };
	}

	const urlCheck = validateCustomBaseUrl(effectiveBaseUrl);
	if (!urlCheck.valid) {
		throw new HostBridgeError("fail_closed", urlCheck.error);
	}

	const sanitize = (raw: string): string => {
		const stripped = apiKey ? raw.split(apiKey).join("[已隐藏]") : raw;
		return redactSecretLike(stripped);
	};

	const inferredKind = inferVerifyProviderKind(req.protocol, urlCheck.normalized);
	const effectiveProtocol = isLocalModel
		? "openai"
		: inferredKind === "gemini"
			? "gemini"
			: (req.protocol ?? "openai");
	const effectiveModel =
		req.model?.trim() ||
		(!isLocalModel
			? defaultModelForOfficialProvider(effectiveProtocol, urlCheck.normalized)
			: undefined);

	const apiKeyEnv = req.apiKeyEnv?.trim() ?? "";
	const providerPayload = buildProviderKeyPayload({
		provider: req.provider,
		protocol: effectiveProtocol,
		baseUrl: urlCheck.normalized,
		...(apiKey ? { apiKey } : apiKeyEnv ? { apiKeyEnv } : {}),
		...(effectiveModel ? { model: effectiveModel } : {}),
		...(req.saveOnProbeFailure === true ? { saveOnProbeFailure: true } : {}),
	});

	assertNotAborted();
	const providerKeysUrl = deps.urlFor("/api/settings/provider-keys");
	let res: Response;
	try {
		res = await deps.fetchImpl.call(globalThis, providerKeysUrl, {
			method: "POST",
			credentials: "include",
			signal,
			headers: {
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify(providerPayload),
		});
	} catch (err) {
		assertNotAborted();
		throw new HostBridgeError(
			"unavailable",
			`无法调用安全凭证保存接口：${sanitize(err instanceof Error ? err.message : "网络不可达")}`,
		);
	}
	assertNotAborted();

	if (res.status === 404 || res.status === 405 || res.status === 501) {
		throw new HostBridgeError(
			"unavailable",
			connectionError,
		);
	}

	const contentType = res.headers?.get?.("content-type") ?? "";
	const payload = contentType.toLowerCase().includes("application/json")
		? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
		: null;
	assertNotAborted();

	if (!res.ok) {
		const msg =
			typeof payload?.error === "string"
				? payload.error
				: typeof payload?.message === "string"
					? payload.message
					: connectionError;
		notifyAuthIf401(res.status, providerKeysUrl, sanitize(msg));
		throw new HostBridgeError(res.status >= 400 && res.status < 500 ? "fail_closed" : "unavailable", sanitize(msg));
	}

	if (!payload || typeof payload !== "object" || payload.ok !== true) {
		throw new HostBridgeError("fail_closed", connectionError);
	}

	const stagingId =
		typeof payload.stagingId === "string" && payload.stagingId.trim()
			? payload.stagingId.trim()
			: undefined;
	if (payload.staged === true && !stagingId) {
		throw new HostBridgeError("fail_closed", "安全凭证暂存接口未返回有效的 stagingId，无法原子激活配置");
	}

	return { supported: true, persisted: true, ...(stagingId ? { stagingId } : {}) };
}

const connectionError = "服务连接暂时异常，请确认本地服务正在运行后重试";

export async function runGatewayConnectivityCheck(
	req: ConnectivityCheckRequest,
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (p: string) => string;
		connectivityTimeoutMs: number;
		endpointsByRuntimeId?: Partial<Record<"rt-ollama" | "rt-lmstudio", string>>;
	},
): Promise<ExtendedConnectivityCheckResult> {
	const started = Date.now();
	const pathCheck = validateWorkspacePath(req.workspaceDir);
	if (!pathCheck.valid) {
		return {
			ok: false,
			latencyMs: Math.max(1, Date.now() - started),
			gatewayOk: false,
			endpointChecked: req.workspaceDir,
			detail: pathCheck.error,
		};
	}

	const rawKey = req.apiKey?.trim() ?? "";
	const sanitize = (raw: string): string => {
		const stripped = rawKey ? raw.split(rawKey).join("[已隐藏]") : raw;
		return redactSecretLike(stripped);
	};

	const externalSignal = req.signal;
	const defaultEndpoint =
		req.mode === "custom_api" ? deps.urlFor("/api/onboarding/verify-provider") : deps.urlFor("/healthz");
	const cancelledResult = (endpointChecked = defaultEndpoint): ExtendedConnectivityCheckResult => ({
		ok: false,
		latencyMs: Math.max(1, Date.now() - started),
		gatewayOk: false,
		endpointChecked,
		detail: "请求已取消",
	});
	if (externalSignal?.aborted) {
		return cancelledResult();
	}

	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
	const serverTimeoutMs = Math.max(300, Math.min(5000, deps.connectivityTimeoutMs));
	// Give the outer browser request a response margin over the server probe deadline so structured server errors arrive intact
	const clientTimeoutMs = serverTimeoutMs + 1500;
	const timer = setTimeout(() => controller.abort(), clientTimeoutMs);
	try {
		if (req.mode === "custom_api") {
			const res = await probeGatewayProvider({ ...req, workspaceDir: pathCheck.normalized }, {
				fetchImpl: deps.fetchImpl,
				verifyEndpoint: deps.urlFor("/api/onboarding/verify-provider"),
				serverTimeoutMs,
				signal: controller.signal,
			});
			if (externalSignal?.aborted) return cancelledResult(deps.urlFor("/api/onboarding/verify-provider"));
			return res;
		}

		const healthUrl = deps.urlFor("/healthz");
		const healthRes = await deps.fetchImpl.call(globalThis, healthUrl, {
			method: "GET",
			credentials: "include",
			headers: { accept: "application/json" },
			signal: controller.signal,
		});
		if (externalSignal?.aborted) return cancelledResult();
		if (!healthRes.ok) {
			notifyAuthIf401(healthRes.status, healthUrl);
			return {
				ok: false,
				latencyMs: Math.max(1, Date.now() - started),
				gatewayOk: false,
				endpointChecked: healthUrl,
				detail: connectionError,
			};
		}
		const contentType = healthRes.headers?.get?.("content-type") ?? "";
		const healthBody = contentType.toLowerCase().includes("application/json")
			? ((await healthRes.json().catch(() => null)) as Record<string, unknown> | null)
			: null;
		if (externalSignal?.aborted) return cancelledResult();
		if (!healthBody || typeof healthBody !== "object" || healthBody.ok !== true) {
			return {
				ok: false,
				latencyMs: Math.max(1, Date.now() - started),
				gatewayOk: false,
				endpointChecked: deps.urlFor("/healthz"),
				detail: connectionError,
			};
		}

		if (req.selectedCliIds !== undefined || req.selectedModelRuntimeIds !== undefined) {
			const selectedClis = (req.selectedCliIds ?? []).filter((id) => isSupportedPrimaryCliId(id));
			const selectedLocalModels = (req.selectedModelRuntimeIds ?? []).filter(
				(id): id is "rt-ollama" | "rt-lmstudio" => id === "rt-ollama" || id === "rt-lmstudio",
			);
			if (selectedClis.length === 0 && selectedLocalModels.length === 0) {
				return {
					ok: false,
					latencyMs: Math.max(1, Date.now() - started),
					gatewayOk: true,
					providerOk: false,
					endpointChecked: deps.urlFor("/healthz"),
					detail: "请至少选择一个可用的本机编程 CLI 或运行中的本地模型通道后再验证",
				};
			}
			// Browser/Gateway mode must run real primary CLI preflight via `/api/onboarding/cli-models`
			// instead of returning ok=true solely from `/healthz`, so unauthenticated / unsupported / missing CLIs
			// fail closed with actionable guidance before onboarding writes them as default runtime.
			if (selectedClis.length > 0) {
				const primaryCliId = selectedClis[0]!;
				const preflightEndpoint = deps.urlFor("/api/onboarding/cli-models");
				if (externalSignal?.aborted) return cancelledResult(preflightEndpoint);
				const cliName = CLI_DISPLAY_NAMES[primaryCliId] ?? primaryCliId;
				const loginCmd = CLI_LOGIN_COMMANDS[primaryCliId] ?? "";
				const probe = await fetchCliModelsFromGateway({
					cliId: primaryCliId,
					workspaceDir: pathCheck.normalized,
					refresh: true,
					preflight: true,
					timeoutMs: getDefaultCliProbeTimeoutMs(primaryCliId),
					signal: externalSignal,
				}, deps);
				if (externalSignal?.aborted) return cancelledResult(preflightEndpoint);
				const result = (ok: boolean, detail: string): ExtendedConnectivityCheckResult => ({
					ok,
					latencyMs: Math.max(1, Date.now() - started),
					gatewayOk: true,
					providerOk: ok,
					endpointChecked: preflightEndpoint,
					detail,
				});
				const unconfirmed = `暂未确认 ${cliName} 登录态，请检查网络和代理设置后重新检测`;
				if (!probe || probe.cliId !== primaryCliId || (probe.cached &&
					(probe.cacheSource !== "memory" || probe.timedOut || probe.authState !== "authenticated"))) {
					return result(false, unconfirmed);
				}
				const note = probe.note ? sanitize(probe.note) : "";
				if (probe.installationState === "not_found") {
					return result(false, `未找到 ${cliName} 可执行文件，请确认安装路径或重新扫描后再试`);
				}
				if (probe.installationState === "unsupported") {
					return result(false, note || `${cliName} 版本过旧或不兼容，请先升级官方 CLI 后再试`);
				}
				if (probe.authState === "unauthenticated") {
					const loginHint = loginCmd ? `运行 \`${loginCmd}\` ` : "";
					return result(false, `${cliName} 尚未登录，请先在终端${loginHint}完成登录后再试`);
				}
				if (probe.authState !== "authenticated") return result(false, note || unconfirmed);
				const blocked = cliSubscriptionBlock(probe);
				if (blocked) return result(false, cliName + " " + blocked);
				return result(true, `${cliName} 已就绪`);
			}
			// P1-08 / P1-12: Revalidate selected local model runtime live against /api/onboarding/verify-provider
			if (selectedClis.length === 0 && selectedLocalModels.length > 0) {
				const verifyEndpoint = deps.urlFor("/api/onboarding/verify-provider");
				let lastFailure: ExtendedConnectivityCheckResult | null = null;
				for (const rtId of selectedLocalModels) {
					if (externalSignal?.aborted) return cancelledResult(verifyEndpoint);
					if (controller.signal.aborted) {
						return {
							ok: false,
							latencyMs: Math.max(1, Date.now() - started),
							gatewayOk: false,
							endpointChecked: verifyEndpoint,
							detail: connectionError,
						};
					}
					const isLm = rtId === "rt-lmstudio";
					const kind: VerifyProviderKind = isLm ? "lmstudio" : "ollama";
					const candidateBase =
						deps.endpointsByRuntimeId?.[rtId] ?? (selectedLocalModels.length === 1 ? req.baseUrl : undefined);
					const targetBaseUrl = normalizeLocalModelEndpoint(candidateBase, kind);
					const probeRes = await deps.fetchImpl.call(globalThis, verifyEndpoint, {
						method: "POST",
						credentials: "include",
						headers: {
							accept: "application/json",
							"content-type": "application/json",
						},
						body: JSON.stringify({
							providerKind: kind,
							baseUrl: targetBaseUrl,
							...(req.model?.trim() ? { model: req.model.trim() } : {}),
							workspaceDir: pathCheck.normalized,
							timeoutMs: serverTimeoutMs,
						}),
						signal: controller.signal,
					});
					if (externalSignal?.aborted) return cancelledResult(verifyEndpoint);
					if (!probeRes.ok) notifyAuthIf401(probeRes.status, verifyEndpoint);
					const elapsed = Math.max(1, Date.now() - started);
					const probeCt = probeRes.headers?.get?.("content-type") ?? "";
					const probeBody = probeCt.toLowerCase().includes("application/json")
						? ((await probeRes.json().catch(() => null)) as Record<string, unknown> | null)
						: null;
					if (externalSignal?.aborted) return cancelledResult(verifyEndpoint);
					const rawModels = Array.isArray(probeBody?.models)
						? probeBody.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
						: [];
					const models = filterChatModels(rawModels);
					if (probeRes.ok && probeBody?.ok === true && models.length > 0) {
						return {
							ok: true,
							latencyMs: elapsed,
							gatewayOk: true,
							providerOk: true,
							endpointChecked:
								typeof probeBody.endpointChecked === "string" && probeBody.endpointChecked.trim()
									? probeBody.endpointChecked.trim()
									: targetBaseUrl,
							models,
							verifiedModelRuntimeId: rtId,
							verifiedBaseUrl: targetBaseUrl,
							detail:
								typeof probeBody.detail === "string" && probeBody.detail.trim()
									? sanitize(probeBody.detail.trim())
									: `${isLm ? "LM Studio" : "Ollama"} 已就绪（检测到 ${models.length} 个可用模型）`,
						};
					}
					lastFailure = {
						ok: false,
						latencyMs: elapsed,
						gatewayOk: true,
						providerOk: false,
						endpointChecked:
							typeof probeBody?.endpointChecked === "string" && probeBody.endpointChecked.trim()
								? probeBody.endpointChecked.trim()
								: targetBaseUrl,
						statusCode:
							typeof probeBody?.statusCode === "number" ? probeBody.statusCode : probeRes.status,
						models,
						detail: sanitize(
							probeRes.ok && probeBody?.ok === true && rawModels.length > 0 && models.length === 0
								? `已连通 ${isLm ? "LM Studio" : "Ollama"}，但仅检测到非对话模型（如向量模型），请先拉取对话模型后再试`
								: (typeof probeBody?.detail === "string" && probeBody.detail.trim()) ||
									(typeof probeBody?.error === "string" && probeBody.error.trim()) ||
									connectionError,
						),
					};
				}
				if (lastFailure) return lastFailure;
			}
		}

		return {
			ok: true,
			latencyMs: Math.max(1, Date.now() - started),
			gatewayOk: true,
			endpointChecked: deps.urlFor("/healthz"),
			detail: "本机工具配置就绪",
		};
	} catch {
		return {
			ok: false,
			latencyMs: Math.max(1, Date.now() - started),
			gatewayOk: false,
			endpointChecked: defaultEndpoint,
			detail: externalSignal?.aborted ? "请求已取消" : connectionError,
		};
	} finally {
		clearTimeout(timer);
		externalSignal?.removeEventListener("abort", onExternalAbort);
	}
}

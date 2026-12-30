/** Browser and native clients share the Gateway provider verification contract. */
import type { LocalModelRuntimeId } from "../provider-descriptors.ts";
import type { ConnectivityCheckRequest, ConnectivityCheckResult } from "./contracts.ts";
import { inferVerifyProviderKind } from "./onboarding-probe.ts";
import { redactSecretLike } from "./secrets.ts";
import { validateCustomBaseUrl } from "./workspace-path.ts";

export interface ExtendedConnectivityCheckResult extends ConnectivityCheckResult {
	providerOk?: boolean;
	statusCode?: number;
	models?: readonly string[];
	workspaceExists?: boolean;
	workspaceValid?: boolean;
	workspaceError?: string | null;
	verifiedModelRuntimeId?: LocalModelRuntimeId;
	verifiedBaseUrl?: string;
}

export async function probeGatewayProvider(
	req: ConnectivityCheckRequest,
	deps: {
		fetchImpl: typeof fetch;
		verifyEndpoint: string;
		headers?: Record<string, string>;
		serverTimeoutMs: number;
		signal: AbortSignal;
	},
): Promise<ExtendedConnectivityCheckResult> {
	const { verifyEndpoint, serverTimeoutMs } = deps;
	const started = Date.now();
	const rawKey = req.apiKey?.trim() ?? "";
	const urlCheck = validateCustomBaseUrl(req.baseUrl ?? "");
	if (!urlCheck.valid) {
		return {
			ok: false,
			latencyMs: Math.max(1, Date.now() - started),
			gatewayOk: true,
			providerOk: false,
			endpointChecked: req.baseUrl ?? "",
			detail: urlCheck.error,
		};
	}

	if (deps.signal.aborted) {
		return {
			ok: false,
			latencyMs: Math.max(1, Date.now() - started),
			gatewayOk: false,
			providerOk: false,
			endpointChecked: verifyEndpoint,
			detail: "请求已取消",
		};
	}

	const providerKind = inferVerifyProviderKind(req.protocol, urlCheck.normalized);
	const rawKeyEnv = req.apiKeyEnv?.trim() ?? "";
	const res = await deps.fetchImpl(verifyEndpoint, {
		method: "POST",
		credentials: "include",
		redirect: "manual",
		headers: {
			accept: "application/json",
			"content-type": "application/json",
			...deps.headers,
		},
		body: JSON.stringify({
			providerKind,
			baseUrl: urlCheck.normalized,
			provider: req.provider,
			...(rawKey ? { apiKey: rawKey } : rawKeyEnv ? { apiKeyEnv: rawKeyEnv } : {}),
			...(req.model?.trim() ? { model: req.model.trim() } : {}),
			...(req.verifyInference === true ? { verifyInference: true } : {}),
			workspaceDir: req.workspaceDir,
			timeoutMs: serverTimeoutMs,
		}),
		signal: deps.signal,
	});
	const elapsed = Math.max(1, Date.now() - started);

	if (res.status === 404 || res.status === 405 || res.status === 501) {
		return {
			ok: false,
			latencyMs: elapsed,
			gatewayOk: true,
			providerOk: false,
			endpointChecked: verifyEndpoint,
			statusCode: res.status,
			detail: "当前本地 Leaf Gateway 版本暂不支持后端连通性验证接口（/api/onboarding/verify-provider），请更新至最新版本后重试",
		};
	}

	const contentType = res.headers?.get?.("content-type") ?? "";
	const body = contentType.toLowerCase().includes("application/json")
		? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
		: null;

	if (!body || typeof body !== "object") {
		return {
			ok: false,
			latencyMs: elapsed,
			gatewayOk: res.ok,
			providerOk: false,
			endpointChecked: verifyEndpoint,
			statusCode: res.status,
			detail: res.ok
				? "本地验证接口返回了无效响应格式，请重试"
				: `本地验证接口请求失败（HTTP ${res.status}）`,
		};
	}

	const latencyMs =
		typeof body.latencyMs === "number" && Number.isFinite(body.latencyMs) && body.latencyMs >= 0
			? Math.max(1, Math.round(body.latencyMs))
			: elapsed;
	const ok = res.ok && body.ok === true && body.gatewayOk !== false && body.providerOk !== false;
	const gatewayOk = typeof body.gatewayOk === "boolean" ? body.gatewayOk : res.status < 500;
	const providerOk = typeof body.providerOk === "boolean" ? body.providerOk : ok;
	const endpointChecked =
		typeof body.endpointChecked === "string" && body.endpointChecked.trim()
			? body.endpointChecked.trim()
			: urlCheck.normalized;
	const verifiedBaseUrl =
		typeof body.verifiedBaseUrl === "string" && body.verifiedBaseUrl.trim()
			? body.verifiedBaseUrl.trim()
			: undefined;
	const statusCode =
		typeof body.statusCode === "number" && Number.isFinite(body.statusCode)
			? body.statusCode
			: !res.ok
				? res.status
				: undefined;
	const models = Array.isArray(body.models)
		? body.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
		: undefined;
	const workspaceExists = typeof body.workspaceExists === "boolean" ? body.workspaceExists : undefined;
	const workspaceValid = typeof body.workspaceValid === "boolean" ? body.workspaceValid : undefined;
	const workspaceError =
		typeof body.workspaceError === "string" && body.workspaceError.trim()
			? body.workspaceError.trim()
			: body.workspaceError === null
				? null
				: undefined;
	const rawDetail =
		typeof body.detail === "string" && body.detail.trim()
			? body.detail.trim()
			: typeof body.error === "string" && body.error.trim()
				? body.error.trim()
				: typeof body.message === "string" && body.message.trim()
					? body.message.trim()
					: ok
						? "Gateway 与模型接口均已连通"
						: `连通验证未通过${statusCode ? `（HTTP ${statusCode}）` : ""}`;

	return {
		ok,
		latencyMs,
		gatewayOk,
		providerOk,
		endpointChecked,
		...(verifiedBaseUrl ? { verifiedBaseUrl } : {}),
		...(statusCode !== undefined ? { statusCode } : {}),
		...(models ? { models } : {}),
		...(workspaceExists !== undefined ? { workspaceExists } : {}),
		...(workspaceValid !== undefined ? { workspaceValid } : {}),
		...(workspaceError !== undefined ? { workspaceError } : {}),
		detail: redactSecretLike(rawKey ? rawDetail.split(rawKey).join("[已隐藏]") : rawDetail),
	};
}

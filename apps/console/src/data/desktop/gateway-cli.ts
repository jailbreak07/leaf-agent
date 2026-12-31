import { cliSubscriptionBlock, projectCliAccountUsage } from "@leaf/platform/onboarding-concurrency";
import {
	HostBridgeError,
	type CliModelOption,
	type CliModelsProbeRequest,
	type CliModelsProbeResult,
	type CliOnboardingActionJob,
	type CliOnboardingActionRequest,
	type CodingCliEntry,
	type HostPlatform,
	type OnboardingCompleteRequest,
} from "./contracts.ts";
import { notifyAuthIf401 } from "../api.ts";
import { redactSecretLike } from "./secrets.ts";
import { CURATED_CLI_MODELS, mapCodingCliIdToRuntime, resolvePrimaryCodingCliRuntime } from "@leaf/platform/desktop-contracts/onboarding-probe";
import { localModelByRuntimeId } from "@leaf/platform/provider-descriptors";

export const CLIENT_CURATED_CLI_MODELS: Readonly<Record<string, readonly CliModelOption[]>> = CURATED_CLI_MODELS;

export function getClientFallbackCliModels(cli: Pick<CodingCliEntry, "id" | "configuredModel" | "suggestedModels">): CliModelOption[] {
	const out: CliModelOption[] = [];
	const seen = new Set<string>();
	const push = (opt: CliModelOption) => {
		const id = opt.id.trim();
		if (!id) return;
		const key = id.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ ...opt, id });
	};
	if (cli.configuredModel?.trim()) {
		const curated = (CLIENT_CURATED_CLI_MODELS[cli.id] ?? []).find(
			(m) => m.id.toLowerCase() === cli.configuredModel!.trim().toLowerCase(),
		);
		push({
			id: cli.configuredModel.trim(),
			...(curated?.label ? { label: curated.label } : {}),
			isDefault: true,
			source: "local_config",
		});
	}
	for (const m of cli.suggestedModels ?? []) push(m);
	for (const m of CLIENT_CURATED_CLI_MODELS[cli.id] ?? []) push(m);
	return out;
}

const DEFAULT_CLI_PROBE_TIMEOUT_MS = 10_000;
export const SLOW_CLI_PROBE_TIMEOUT_MS = 90_000;
const MAX_CLI_PROBE_TIMEOUT_MS = 90_000;
const CLI_PROBE_SLOW_UNPACK_HINT_MS = 15_000;
const CLI_PROBE_IPV6_HINT_MS = 30_000;

export function getDefaultCliProbeTimeoutMs(cliId: string): number {
	return cliId === "cli-antigravity" ? SLOW_CLI_PROBE_TIMEOUT_MS : DEFAULT_CLI_PROBE_TIMEOUT_MS;
}

export function getSlowCliProbePhaseHint(cliId: string, elapsedMs: number): string | null {
	if (!Number.isFinite(elapsedMs) || elapsedMs < CLI_PROBE_SLOW_UNPACK_HINT_MS) return null;
	if (cliId === "cli-antigravity") {
		if (elapsedMs >= CLI_PROBE_IPV6_HINT_MS) {
			return "仍在等待 Antigravity（agy）响应：首次解压约 1 GB 运行时组件可能耗时 30–60 秒；若长时间无响应，请排查本机异常 IPv6 导致 Google 连接卡死（可尝试关闭或修复 IPv6 后重试）。";
		}
		return "Antigravity（agy）首次运行正在解压约 1 GB 运行时组件（Windows 首次约需 30–60 秒），请耐心等待，无需关闭窗口…";
	}
	return "本机 CLI 首次初始化耗时较长，正在等待模型列表返回，请稍候…";
}

export function getCliInstallCommand(cliId: string, platform: HostPlatform): string | null {
	const isWin = platform === "windows";
	switch (cliId) {
		case "cli-antigravity":
			return isWin
				? "irm https://antigravity.google/cli/install.ps1 | iex"
				: "curl -fsSL https://antigravity.google/cli/install.sh | bash";
		case "cli-claude-code":
			return isWin
				? "irm https://claude.ai/install.ps1 | iex"
				: "curl -fsSL https://claude.ai/install.sh | bash";
		case "cli-codex":
			return "npm install -g @openai/codex";
		case "cli-opencode":
			return isWin ? "npm install -g opencode-ai" : "curl -fsSL https://opencode.ai/install | bash";
		case "cli-devin":
			return "npm install -g devin";
		case "cli-kimi":
			return isWin
				? "irm https://code.kimi.com/kimi-code/install.ps1 | iex"
				: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash";
		case "cli-pi":
			return "npm install -g @earendil-works/pi-coding-agent";
		default:
			return null;
	}
}

export function hasCliSubscription(result: CliModelsProbeResult | null): boolean {
	if (!result || result.authState !== "authenticated" || cliSubscriptionBlock(result)) return false;
	const plan = result.subscriptionType?.trim();
	if (!plan || /\b(free|unknown|expired|inactive|none|unsubscribed)\b/i.test(plan.replaceAll("_", " "))) return false;
	return cliUsageAvailable(result) === true;
}

// Missing usage data can still allow a ready primary, but never grants a secondary tool.
export function cliUsageAvailable(result: CliModelsProbeResult | null): boolean | undefined {
	const usage = result?.accountUsage;
	if (!result || !usage) return undefined;
	if (usage.rateLimited) return false;
	if (usage.credits?.available) return true;
	if (!usage.windows.length) return usage.credits?.available;
	// An unused weekly allowance cannot compensate for an exhausted 5h
	// window. Antigravity applies those limits separately per model group.
	if (result.cliId === "cli-antigravity") {
		const groups = new Map<string, boolean>();
		for (const { scope, usedRatio } of usage.windows) {
			const group = scope?.name ?? "";
			groups.set(group, groups.get(group) !== false && usedRatio < 1);
		}
		return [...groups.values()].some(Boolean);
	}
	if (result.cliId === "cli-codex") {
		const account = usage.windows.filter(w => !w.scope || w.scope.kind === "account");
		return account.length > 0 && account.every(w => w.usedRatio < 1);
	}
	// Claude reports account-wide exhaustion after considering extra usage.
	return usage.windows.some(w => w.usedRatio < 1 && w.scope?.kind !== "model");
}

export async function fetchCliModelsFromGateway(
	req: CliModelsProbeRequest & { preflight?: boolean; catalogMode?: "preview" | "revalidate" },
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (path: string) => string;
	},
): Promise<(CliModelsProbeResult & { preview?: boolean }) | null> {
	const started = Date.now();
	const defaultTimeoutMs = getDefaultCliProbeTimeoutMs(req.cliId);
	const timeoutMs = Math.min(MAX_CLI_PROBE_TIMEOUT_MS, Math.max(500, Math.floor(req.timeoutMs ?? defaultTimeoutMs)));
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	if (req.signal) {
		if (req.signal.aborted) return null;
		req.signal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const timer = setTimeout(() => controller.abort(), timeoutMs + 2_000);
	const url = deps.urlFor("/api/onboarding/cli-models");
	try {
		const res = await deps.fetchImpl.call(globalThis, url, {
			method: "POST",
			credentials: "include",
			headers: {
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				cliId: req.cliId,
				...(req.workspaceDir?.trim() ? { workspaceDir: req.workspaceDir.trim() } : {}),
				...(req.refresh ? { refresh: true } : {}),
				...(req.preflight ? { preflight: true } : {}),
				...(req.catalogMode ? { catalogMode: req.catalogMode } : {}),
				timeoutMs,
			}),
			signal: controller.signal,
		});
		if (!res.ok) {
			notifyAuthIf401(res.status, url);
			return null;
		}
		const ct = res.headers?.get?.("content-type") ?? "";
		if (!ct.toLowerCase().includes("application/json")) return null;
		const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
		if (!body || typeof body !== "object" || body.ok !== true) return null;
		const rawModels = Array.isArray(body.models) ? body.models : [];
		const models: CliModelOption[] = [];
		for (const item of rawModels) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const id = typeof rec.id === "string" ? rec.id.trim() : "";
			if (!id) continue;
			const src = rec.source === "live" || rec.source === "local_config" || rec.source === "curated" ? rec.source : "live";
			models.push({
				id,
				...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
				...(rec.isDefault === true ? { isDefault: true } : {}),
				source: src,
				...(Array.isArray(rec.effortLevels)
					? { effortLevels: rec.effortLevels.filter((v): v is string => typeof v === "string" && v.trim().length > 0) }
					: {}),
				...(typeof rec.disabledReason === "string" && rec.disabledReason.trim()
					? { disabledReason: rec.disabledReason.trim() }
					: {}),
			});
		}
		const source =
			body.source === "live" || body.source === "local_config" || body.source === "curated" ? body.source : "curated";
		const authState =
			body.authState === "authenticated" || body.authState === "unauthenticated" || body.authState === "unknown"
				? body.authState
				: "unknown";
		const installationState =
			body.installationState === "available" ||
			body.installationState === "unsupported" ||
			body.installationState === "not_found"
				? body.installationState
				: undefined;
		const installationCode =
			typeof body.installationCode === "string" && body.installationCode.trim()
				? body.installationCode.trim()
				: undefined;
		const version =
			typeof body.version === "string" && body.version.trim()
				? body.version.trim()
				: body.version === null
					? null
					: undefined;
		const binaryPath =
			typeof body.binaryPath === "string" && body.binaryPath.trim()
				? body.binaryPath.trim()
				: body.binaryPath === null
					? null
					: undefined;
		const cacheSource =
			body.cacheSource === "memory" || body.cacheSource === "disk" || body.cacheSource === "none"
				? body.cacheSource
				: undefined;
		const diagnosticHints = Array.isArray(body.diagnosticHints)
			? body.diagnosticHints
					.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
					.map((v) => redactSecretLike(v.trim()))
			: undefined;
		return {
			ok: true,
			accountUsage: authState === "authenticated" ? projectCliAccountUsage(body.accountUsage) : undefined,
			...(authState === "authenticated" && typeof body.subscriptionType === "string" ? { subscriptionType: body.subscriptionType.trim() } : {}),
			...(authState === "authenticated" && typeof body.subscriptionExpiresAt === "string" ? { subscriptionExpiresAt: body.subscriptionExpiresAt } : {}),
			cliId: typeof body.cliId === "string" && body.cliId.trim() ? body.cliId.trim() : req.cliId,
			source,
			authState,
			...(installationState ? { installationState } : {}),
			...(installationCode ? { installationCode } : {}),
			...(version !== undefined ? { version } : {}),
			...(binaryPath !== undefined ? { binaryPath } : {}),
			defaultModel: typeof body.defaultModel === "string" && body.defaultModel.trim() ? body.defaultModel.trim() : null,
			models,
			cached: body.cached === true,
			...(req.catalogMode === "preview" && body.preview === true ? { preview: true } : {}),
			...(cacheSource ? { cacheSource } : {}),
			...(body.timedOut === true ? { timedOut: true } : {}),
			...(diagnosticHints && diagnosticHints.length > 0 ? { diagnosticHints } : {}),
			latencyMs:
				typeof body.latencyMs === "number" && Number.isFinite(body.latencyMs)
					? Math.max(1, Math.round(body.latencyMs))
					: Math.max(1, Date.now() - started),
			...(typeof body.note === "string" && body.note.trim() ? { note: redactSecretLike(body.note.trim()) } : {}),
		};
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		req.signal?.removeEventListener("abort", onExternalAbort);
	}
}

function parseCliOnboardingActionJob(raw: unknown): CliOnboardingActionJob | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const jobId = typeof rec.jobId === "string" ? rec.jobId.trim() : "";
	const cliId = typeof rec.cliId === "string" ? rec.cliId.trim() : "";
	const action = rec.action === "install" || rec.action === "login" ? rec.action : null;
	const status =
		rec.status === "running" ||
		rec.status === "succeeded" ||
		rec.status === "failed" ||
		rec.status === "cancelled"
			? rec.status
			: null;
	if (!jobId || !cliId || !action || !status) return null;
	const outputTail = Array.isArray(rec.outputTail)
		? rec.outputTail
				.filter((line): line is string => typeof line === "string" && line.trim().length > 0)
				.map((line) => redactSecretLike(line.trim()))
		: [];
	const authUrl =
		typeof rec.authUrl === "string" && /^https:\/\//i.test(rec.authUrl.trim()) ? rec.authUrl.trim() : null;
	const rawDeviceCode = typeof rec.deviceCode === "string" ? rec.deviceCode.trim() : "";
	const deviceCode = rawDeviceCode && rawDeviceCode.length <= 32 ? redactSecretLike(rawDeviceCode) : null;
	const awaitingInput = rec.awaitingInput === true;
	return {
		jobId,
		cliId,
		action,
		status,
		startedAt: typeof rec.startedAt === "string" ? rec.startedAt : new Date().toISOString(),
		updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
		finishedAt: typeof rec.finishedAt === "string" ? rec.finishedAt : null,
		exitCode: typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode) ? rec.exitCode : null,
		message: typeof rec.message === "string" && rec.message.trim() ? redactSecretLike(rec.message.trim()) : "",
		outputTail,
		fallbackCommand: typeof rec.fallbackCommand === "string" ? rec.fallbackCommand.trim() : "",
		authUrl,
		deviceCode,
		...(awaitingInput ? { awaitingInput: true } : {}),
	};
}

export async function startCliActionOnGateway(
	req: CliOnboardingActionRequest,
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (path: string) => string;
	},
): Promise<CliOnboardingActionJob> {
	const url = deps.urlFor("/api/onboarding/cli-action");
	const res = await deps.fetchImpl.call(globalThis, url, {
		method: "POST",
		credentials: "include",
		headers: {
			accept: "application/json",
			"content-type": "application/json",
		},
		body: JSON.stringify({
			cliId: req.cliId,
			action: req.action,
			...(req.workspaceDir?.trim() ? { workspaceDir: req.workspaceDir.trim() } : {}),
		}),
	});
	const ct = res.headers?.get?.("content-type") ?? "";
	const body = ct.toLowerCase().includes("application/json")
		? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
		: null;
	if (!res.ok) {
		const msg =
			typeof body?.error === "string"
				? body.error
				: typeof body?.message === "string"
					? body.message
					: `启动应用内操作失败（HTTP ${res.status}）`;
		notifyAuthIf401(res.status, url, redactSecretLike(msg));
		throw new HostBridgeError(res.status === 404 ? "not_found" : "unavailable", redactSecretLike(msg));
	}
	const job = parseCliOnboardingActionJob(body?.job);
	if (!job) {
		throw new HostBridgeError("fail_closed", "本地引导接口返回了无效的任务状态");
	}
	return job;
}

export async function getCliActionStatusFromGateway(
	jobId: string,
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (path: string) => string;
	},
): Promise<CliOnboardingActionJob> {
	const url = deps.urlFor(`/api/onboarding/cli-action/${encodeURIComponent(jobId)}`);
	const res = await deps.fetchImpl.call(globalThis, url, {
		method: "GET",
		credentials: "include",
		headers: { accept: "application/json" },
	});
	const ct = res.headers?.get?.("content-type") ?? "";
	const body = ct.toLowerCase().includes("application/json")
		? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
		: null;
	if (!res.ok) {
		const msg =
			typeof body?.error === "string"
				? body.error
				: typeof body?.message === "string"
					? body.message
					: `读取任务状态失败（HTTP ${res.status}）`;
		notifyAuthIf401(res.status, url, redactSecretLike(msg));
		throw new HostBridgeError(res.status === 404 ? "not_found" : "unavailable", redactSecretLike(msg));
	}
	const job = parseCliOnboardingActionJob(body?.job);
	if (!job) {
		throw new HostBridgeError("fail_closed", "本地引导接口返回了无效的任务状态");
	}
	return job;
}

export async function submitCliActionInputOnGateway(
	jobId: string,
	input: string,
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (path: string) => string;
	},
): Promise<CliOnboardingActionJob> {
	const trimmed = input.trim();
	if (!trimmed) {
		throw new HostBridgeError("fail_closed", "请先粘贴授权码或登录跳转后的完整链接");
	}
	const url = deps.urlFor(`/api/onboarding/cli-action/${encodeURIComponent(jobId)}/input`);
	const res = await deps.fetchImpl.call(globalThis, url, {
		method: "POST",
		credentials: "include",
		headers: {
			accept: "application/json",
			"content-type": "application/json",
		},
		body: JSON.stringify({ input: trimmed }),
	});
	const ct = res.headers?.get?.("content-type") ?? "";
	const body = ct.toLowerCase().includes("application/json")
		? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
		: null;
	if (!res.ok) {
		const msg =
			typeof body?.error === "string"
				? body.error
				: typeof body?.message === "string"
					? body.message
					: `提交授权码失败（HTTP ${res.status}）`;
		notifyAuthIf401(res.status, url, redactSecretLike(msg));
		throw new HostBridgeError(res.status === 404 ? "not_found" : "unavailable", redactSecretLike(msg));
	}
	const job = parseCliOnboardingActionJob(body?.job);
	if (!job) {
		throw new HostBridgeError("fail_closed", "本地引导接口返回了无效的任务状态");
	}
	return job;
}

export async function cancelCliActionOnGateway(
	jobId: string,
	deps: {
		fetchImpl: typeof fetch;
		urlFor: (path: string) => string;
	},
): Promise<CliOnboardingActionJob> {
	const url = deps.urlFor(`/api/onboarding/cli-action/${encodeURIComponent(jobId)}/cancel`);
	const res = await deps.fetchImpl.call(globalThis, url, {
		method: "POST",
		credentials: "include",
		headers: { accept: "application/json" },
	});
	const ct = res.headers?.get?.("content-type") ?? "";
	const body = ct.toLowerCase().includes("application/json")
		? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
		: null;
	if (!res.ok) {
		const msg =
			typeof body?.error === "string"
				? body.error
				: typeof body?.message === "string"
					? body.message
					: `取消任务失败（HTTP ${res.status}）`;
		notifyAuthIf401(res.status, url, redactSecretLike(msg));
		throw new HostBridgeError(res.status === 404 ? "not_found" : "unavailable", redactSecretLike(msg));
	}
	const job = parseCliOnboardingActionJob(body?.job);
	if (!job) {
		throw new HostBridgeError("fail_closed", "本地引导接口返回了无效的任务状态");
	}
	return job;
}

export const CLI_LOGIN_COMMANDS: Readonly<Record<string, string>> = {
	"cli-claude-code": "claude auth login",
	"cli-codex": "codex login",
	"cli-antigravity": "agy acp --login",
	"cli-opencode": "opencode auth login",
	"cli-devin": "devin auth login",
	"cli-kimi": "kimi login",
	"cli-pi": "pi auth login <provider>",
};

export const CLI_DISPLAY_NAMES: Readonly<Record<string, string>> = {
	"cli-claude-code": "Claude Code",
	"cli-codex": "Codex CLI",
	"cli-antigravity": "Antigravity CLI",
	"cli-opencode": "OpenCode",
	"cli-devin": "Devin CLI",
	"cli-kimi": "Kimi Code",
	"cli-pi": "Pi CLI",
};

export function isSupportedPrimaryCliId(cliId: string | null | undefined): boolean {
	return mapCodingCliIdToRuntime(cliId) !== null;
}

export function normalizeLocalModelEndpoint(raw: string | undefined | null, kind: "ollama" | "lmstudio"): string {
	const descriptor = localModelByRuntimeId(kind);
	const fallback = descriptor?.baseUrl ?? "";
	const trimmed = raw?.trim().replace(/\/+$/, "") ?? "";
	if (!trimmed) return fallback;
	return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

interface ResolvedLocalChatTarget {
	kind: "local_cli" | "local_model";
	runtime: string;
	primaryCliId?: string;
	modelRuntimeId?: "rt-ollama" | "rt-lmstudio";
	providerKind: "local_cli" | "ollama" | "lmstudio";
	activeProviderKind: "local_cli" | "custom";
	baseUrl?: string;
	model?: string;
}

export function sanitizeLocalToolImports(
	imports: OnboardingCompleteRequest["imports"],
	hasUsableModel = false,
): {
	codingCliIds: string[];
	primaryCodingCliId?: string;
	modelRuntimeIds: string[];
} {
	const rawClis = Array.isArray(imports?.codingCliIds) ? imports.codingCliIds : [];
	const rawModels = Array.isArray(imports?.modelRuntimeIds) ? imports.modelRuntimeIds : [];
	const codingCliIds: string[] = [];
	const modelRuntimeIds: string[] = [];
	let migratedLegacyOllama = false;

	for (const id of rawClis) {
		if (id === "cli-ollama") {
			migratedLegacyOllama = true;
			continue;
		}
		if (isSupportedPrimaryCliId(id) && !codingCliIds.includes(id)) {
			codingCliIds.push(id);
		}
	}
	for (const id of rawModels) {
		if ((id === "rt-ollama" || id === "rt-lmstudio") && !modelRuntimeIds.includes(id)) {
			modelRuntimeIds.push(id);
		}
	}
	// Migrate legacy cli-ollama ONLY when accompanied by a usable model (never a stopped/empty daemon)
	if (migratedLegacyOllama && hasUsableModel && !modelRuntimeIds.includes("rt-ollama")) {
		modelRuntimeIds.push("rt-ollama");
	}
	const rawPrimary = typeof imports?.primaryCodingCliId === "string" ? imports.primaryCodingCliId.trim() : "";
	const primaryCodingCliId =
		rawPrimary && isSupportedPrimaryCliId(rawPrimary) && codingCliIds.includes(rawPrimary)
			? rawPrimary
			: codingCliIds[0];

	return {
		codingCliIds,
		...(primaryCodingCliId ? { primaryCodingCliId } : {}),
		modelRuntimeIds,
	};
}

export function resolveLocalToolsChatTarget(req: {
	imports?: OnboardingCompleteRequest["imports"];
	model?: string;
	baseUrl?: string;
}): ResolvedLocalChatTarget | null {
	const trimmedModel = req.model?.trim() ?? "";
	const clean = sanitizeLocalToolImports(req.imports, trimmedModel.length > 0);
	const primaryRuntime = resolvePrimaryCodingCliRuntime(clean);
	if (primaryRuntime && clean.primaryCodingCliId) {
		return {
			kind: "local_cli",
			runtime: primaryRuntime,
			primaryCliId: clean.primaryCodingCliId,
			providerKind: "local_cli",
			activeProviderKind: "local_cli",
			...(trimmedModel ? { model: trimmedModel } : {}),
		};
	}
	const localModelId = clean.modelRuntimeIds.find((id): id is "rt-ollama" | "rt-lmstudio" => id === "rt-ollama" || id === "rt-lmstudio");
	if (localModelId && trimmedModel) {
		const isLmStudio = localModelId === "rt-lmstudio";
		return {
			kind: "local_model",
			runtime: "api",
			modelRuntimeId: localModelId,
			providerKind: isLmStudio ? "lmstudio" : "ollama",
			activeProviderKind: "custom",
			baseUrl: normalizeLocalModelEndpoint(req.baseUrl, isLmStudio ? "lmstudio" : "ollama"),
			model: trimmedModel,
		};
	}
	return null;
}

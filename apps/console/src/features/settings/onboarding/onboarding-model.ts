import { cliSubscriptionBlock } from "@leaf/platform/onboarding-concurrency";
import {
	type ApiProviderSlot,
	type CliModelOption,
	type CliModelsProbeResult,
	type CliOnboardingActionJob,
	type CustomProviderProtocol,
	type HostPlatform,
	type LeafDesktopHostBridge,
	type NodeScanSnapshot,
	type ScanSettings,
	type ReferenceImportSelection,
} from "@/data/desktop/contracts.ts";
import { normalizeLocalModelEndpoint, normalizeSavedPrimaryCliId } from "@/data/desktop/gateway-onboarding-client.ts";
import { type ExtendedOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import { validateWorkspacePath } from "@/data/desktop/workspace-path.ts";
import { listApiPresets, localModelByPort, localModelByRuntimeId, localModelRuntimeId } from "@leaf/platform/provider-descriptors";

export interface OnboardingCompletedEvent {
	workspaceDir: string;
	mode: "local_tools" | "custom_api";
	jumpToChat: boolean;
	latencyMs: number;
	status: ExtendedOnboardingStatus;
}

export interface ColdStartOnboardingWizardProps {
	bridge: LeafDesktopHostBridge;
	/** Optional platform override (useful for tests & native shells). */
	platform?: HostPlatform;
	/** Optional initial workspace directory prefill. */
	initialWorkspaceDir?: string | null;
	initialStatus?: ExtendedOnboardingStatus | Promise<ExtendedOnboardingStatus | null | undefined>;
	initialSettings?: ScanSettings;
	/** Called when connectivity verification and onboarding completion succeed. */
	onComplete?: (event: OnboardingCompletedEvent) => void;
	/** Optional skip / close handler (e.g. when opened as a modal in Console). */
	onDismiss?: () => void;
	/** Hide the duplicate top header/dismiss button when mounted inside an outer Dialog shell. */
	embeddedInDialog?: boolean;
	/** Reflect the host's pending send in all actions that complete setup. */
	sendAfterSetup?: boolean;
}

export type ConnectionMode = "local_tools" | "custom_api";
export type CustomApiPresetId =
	| "openai"
	| "anthropic"
	| "gemini"
	| "deepseek"
	| "dashscope"
	| "zhipu"
	| "moonshot"
	| "volcengine"
	| "ollama"
	| "lmstudio";

interface CustomApiPresetSpec {
	id: CustomApiPresetId;
	label: string;
	protocol: CustomProviderProtocol;
	baseUrl: string;
	apiKeyPlaceholder: string;
	modelPlaceholder: string;
	recommendedModels: readonly CliModelOption[];
}

const CUSTOM_API_PRESET_COPY: readonly CustomApiPresetSpec[] = [
	{
		id: "openai",
		label: "OpenAI 兼容协议",
		protocol: "openai",
		baseUrl: "https://api.openai.com/v1",
		apiKeyPlaceholder: "sk-...",
		modelPlaceholder: "gpt-6.2-sol / gpt-6.3-astra",
		recommendedModels: [
			{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", source: "curated" },
			{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", source: "curated" },
			{ id: "gpt-6-luna", label: "GPT-6 Luna", source: "curated" },
		],
	},
	{
		id: "anthropic",
		label: "Anthropic 兼容协议",
		protocol: "anthropic",
		baseUrl: "https://api.anthropic.com",
		apiKeyPlaceholder: "sk-ant-...",
		modelPlaceholder: "claude-sonnet-5-6",
		recommendedModels: [
			{ id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", source: "curated" },
			{ id: "claude-opus-5-6", label: "Claude Opus 5.6", source: "curated" },
			{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5", source: "curated" },
		],
	},
	{
		id: "gemini",
		label: "Google Gemini",
		protocol: "openai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
		apiKeyPlaceholder: "AIza...（Google AI Studio Key）",
		modelPlaceholder: "gemini-3.8-flash / gemini-4-neon",
		recommendedModels: [
			{ id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", source: "curated" },
			{ id: "gemini-4-neon", label: "Gemini 4 Neon", source: "curated" },
			{ id: "gemini-4-carbon", label: "Gemini 4 Carbon", source: "curated" },
		],
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		protocol: "openai",
		baseUrl: "https://api.deepseek.com/v1",
		apiKeyPlaceholder: "sk-...（DeepSeek API Key）",
		modelPlaceholder: "deepseek-flash / deepseek-v4-pro",
		recommendedModels: [
			{ id: "deepseek-flash", label: "DeepSeek Flash", source: "curated" },
			{ id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", source: "curated" },
		],
	},
	{
		id: "dashscope",
		label: "通义千问 / 百炼",
		protocol: "openai",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		apiKeyPlaceholder: "sk-...（阿里云百炼 API Key）",
		modelPlaceholder: "qwen-plus / qwen3.8-max / qwen3-coder-plus",
		recommendedModels: [
			{ id: "qwen-plus", label: "Qwen Plus", source: "curated" },
			{ id: "qwen3.8-max", label: "Qwen3.8 Max", source: "curated" },
			{ id: "qwen3-coder-plus", label: "Qwen3 Coder Plus", source: "curated" },
		],
	},
	{
		id: "zhipu",
		label: "智谱 GLM",
		protocol: "openai",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		apiKeyPlaceholder: "智谱开放平台 API Key",
		modelPlaceholder: "glm-5.4 / glm-5.3-flash",
		recommendedModels: [
			{ id: "glm-5.4", label: "GLM-5.4", source: "curated" },
			{ id: "glm-5.3-flash", label: "GLM-5.3 Flash", source: "curated" },
		],
	},
	{
		id: "moonshot",
		label: "月之暗面 Kimi",
		protocol: "openai",
		baseUrl: "https://api.moonshot.cn/v1",
		apiKeyPlaceholder: "sk-...（Moonshot / Kimi API Key）",
		modelPlaceholder: "kimi-k3.1-pro / kimi-k3.2-flash",
		recommendedModels: [
			{ id: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", source: "curated" },
			{ id: "kimi-k3.2-flash", label: "Kimi K3.2 Flash", source: "curated" },
		],
	},
	{
		id: "volcengine",
		label: "火山方舟",
		protocol: "openai",
		baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
		apiKeyPlaceholder: "火山方舟 API Key",
		modelPlaceholder: "ep-xxxxxxxx（推理接入点 ID）或 doubao-seed-2.1-pro",
		recommendedModels: [
			{ id: "doubao-seed-2.1-pro", label: "豆包 Seed 2.1 Pro", source: "curated" },
			{ id: "doubao-seed-2.1-turbo", label: "豆包 Seed 2.1 Turbo", source: "curated" },
		],
	},
	{
		id: "ollama",
		label: "Ollama 本地",
		protocol: "openai",
		baseUrl: "http://127.0.0.1:11434/v1",
		apiKeyPlaceholder: "API Key",
		modelPlaceholder: "qwen3:14b / llama3.3",
		recommendedModels: [],
	},
	{
		id: "lmstudio",
		label: "LM Studio 本地",
		protocol: "openai",
		baseUrl: "http://127.0.0.1:1234/v1",
		apiKeyPlaceholder: "API Key",
		modelPlaceholder: "local-model",
		recommendedModels: [],
	},
];

const API_PRESET_BASE_URLS = new Map(listApiPresets("onboarding").map((preset) => [preset.id, preset.baseUrl] as const));
/** Keep the established onboarding copy while sourcing preset endpoints from the platform catalog. */
export const CUSTOM_API_PRESETS: readonly CustomApiPresetSpec[] = CUSTOM_API_PRESET_COPY.map((preset) => ({
	...preset,
	baseUrl: API_PRESET_BASE_URLS.get(preset.id) ?? preset.baseUrl,
}));

export const ANTIGRAVITY_IDE_ONLY_EXPLANATION =
	"仅检测到 Antigravity 桌面端，缺少独立的 agy 命令行工具。请安装并登录 agy CLI，或直接选用其他已就绪的 CLI。";

export function getAntigravityInstallCommand(platform: HostPlatform): string {
	return platform === "windows"
		? "irm https://antigravity.google/cli/install.ps1 | iex"
		: "curl -fsSL https://antigravity.google/cli/install.sh | bash";
}

export function buildAntigravityCliGuideCopy(platform: HostPlatform): string {
	const shellLabel = platform === "windows" ? "PowerShell" : "终端";
	const installCmd = getAntigravityInstallCommand(platform);
	return `1. 在${shellLabel}安装 Antigravity CLI（agy）：${installCmd}\n2. 在${shellLabel}运行登录命令：agy acp --login\n3. 回到 Leaf 点击「重新扫描」`;
}

const ZERO_CLI_FALLBACK_GUIDANCE =
	"当前未检测到可直接调用的对话引擎。请先在终端登录已安装的编程 CLI（如 Antigravity、Claude Code 或 Codex）后点击「重新扫描」，或直接切换到「自定义 API 接口」。";

export function formatScanWarnings(warnings?: readonly string[] | null): string {
	if (!warnings || warnings.length === 0) return ZERO_CLI_FALLBACK_GUIDANCE;
	const cleaned: string[] = [];
	for (const raw of warnings) {
		const trimmed = raw?.trim() ?? "";
		if (!trimmed || /leaf\s+node\s+scan/i.test(trimmed)) continue;
		const normalized = trimmed.replace(/`/g, "");
		if (!cleaned.includes(normalized)) cleaned.push(normalized);
	}
	return cleaned.length > 0 ? cleaned.join("；") : ZERO_CLI_FALLBACK_GUIDANCE;
}

export interface CliProbeState {
	loading: boolean;
	startedAt: number | null;
	result: CliModelsProbeResult | null;
}

export interface CliActionUiState {
	job: CliOnboardingActionJob | null;
	starting: boolean;
	polling: boolean;
	pollInterrupted?: boolean;
	submittingInput?: boolean;
	inputDraft?: string;
	inputError?: string | null;
	error: string | null;
}

export const MAIN_CLIS = ["cli-antigravity", "cli-claude-code", "cli-codex", "cli-kimi", "cli-opencode", "cli-pi"];
// Keep scan-ready tools first. Pending cards use the same order as the install
// list so parallel auth responses can change their badges without moving rows.
export function cliScanRank(cli: NodeScanSnapshot["codingClis"][number]) {
	if (cli.readiness === "ready") return -1;
	if (cli.readiness === "needs_sign_in") return MAIN_CLIS.length + 1;
	const index = MAIN_CLIS.indexOf(cli.id);
	return index < 0 ? MAIN_CLIS.length : index;
}

export const toolNames: Record<string, string> = {
	"cli-antigravity": "Antigravity（反重力）", "cli-claude-code": "Claude Code", "cli-codex": "Codex",
	"cli-kimi": "Kimi Code", "cli-opencode": "OpenCode", "cli-devin": "Devin", "cli-pi": "Pi CLI",
};

export const CLI_ACTION_POLL_INTERVAL_MS = 600;
export const CLI_ACTION_POLL_RETRY_DELAYS_MS = [600, 1_200, 2_400, 4_800, 6_000] as const;
export const CLI_ACTION_POLL_MAX_RETRIES = CLI_ACTION_POLL_RETRY_DELAYS_MS.length;

export type LocalModelRuntimeId = "rt-ollama" | "rt-lmstudio";

export type PrimaryEngineChoice =
	| { kind: "cli"; id: string }
	| { kind: "local_model"; id: string };

function normalizeLocalModelRuntimeId(raw: unknown): LocalModelRuntimeId | null {
	return localModelRuntimeId(raw) ?? null;
}

function isLoopbackPresetHost(host: string): boolean {
	return (
		host === "127.0.0.1" ||
		/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(host) ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "::1"
	);
}

export function inferLocalModelRuntimeId(opts: {
	modelRuntimeIds?: readonly string[];
	providerKind?: unknown;
	providerBaseUrl?: unknown;
	apiMode?: unknown;
	localModels?: readonly NodeScanSnapshot["localModels"][number][];
}): LocalModelRuntimeId | null {
	if (typeof opts.apiMode === "string" && opts.apiMode.trim().toLowerCase() === "anthropic") {
		return null;
	}
	if (typeof opts.providerKind === "string" && opts.providerKind.trim().toLowerCase() === "anthropic") {
		return null;
	}
	if (Array.isArray(opts.modelRuntimeIds)) {
		for (const raw of opts.modelRuntimeIds) {
			const id = normalizeLocalModelRuntimeId(raw);
			if (id) return id;
		}
	}
	const byKind = normalizeLocalModelRuntimeId(opts.providerKind);
	if (byKind) return byKind;
	if (typeof opts.providerBaseUrl === "string" && opts.providerBaseUrl.trim()) {
		const rawUrl = opts.providerBaseUrl.trim();
		if (opts.localModels && opts.localModels.length > 0) {
			for (const rt of opts.localModels) {
				const rtId = normalizeLocalModelRuntimeId(rt.id);
				if (!rtId) continue;
		const descriptor = localModelByRuntimeId(rtId);
		if (!descriptor) continue;
		const kind = descriptor.verifyKind as "ollama" | "lmstudio";
				if (normalizeLocalModelEndpoint(rt.endpoint, kind) === normalizeLocalModelEndpoint(rawUrl, kind)) {
					return rtId;
				}
			}
		}
		try {
			const parsed = new URL(rawUrl);
			const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
			const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
			if (
				parsed.protocol === "http:" &&
				isLoopbackPresetHost(host) &&
				!/(?:^|\/)anthropic(?:\/|$)/i.test(pathname) &&
				/^\/(?:v1)?$/i.test(pathname)
			) {
			const byPort = localModelByPort(parsed.port)?.runtimeId as LocalModelRuntimeId | undefined;
			if (byPort) return byPort;
			}
		} catch {
			// ignore malformed URL
		}
	}
	return null;
}

interface SavedCustomApiConfig {
	preset: CustomApiPresetId;
	protocol: CustomProviderProtocol;
	baseUrl: string;
	model: string;
	savedKey?: { provider: ApiProviderSlot; origin: string; source?: "file" | "env"; apiKeyEnv?: string };
}

export function apiOrigin(url: string): string | undefined {
	try { return new URL(url).origin; } catch { return undefined; }
}

export function matchCustomApiPresetFromUrl(
	rawUrl: string,
	apiMode?: string | null,
): CustomApiPresetSpec | null {
	if (!rawUrl) return null;
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
		if (!host) return null;
		const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
		const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
		const normalizedMode = apiMode?.trim().toLowerCase() ?? "";
		const isAnthropic =
			normalizedMode === "anthropic" || /(?:^|\/)anthropic(?:\/|$)/i.test(pathname);

		if (isLoopbackPresetHost(host)) {
			if (isAnthropic) return null;
			if (parsed.protocol === "http:" && /^\/(?:v1)?$/i.test(pathname)) {
				if (port === "11434") return CUSTOM_API_PRESETS.find((p) => p.id === "ollama") ?? null;
				if (port === "1234") return CUSTOM_API_PRESETS.find((p) => p.id === "lmstudio") ?? null;
			}
			return null;
		}

		if (isAnthropic) {
			if (
				parsed.protocol === "https:" &&
				port === "443" &&
				(host === "api.anthropic.com" || host.endsWith(".anthropic.com"))
			) {
				return CUSTOM_API_PRESETS.find((p) => p.id === "anthropic") ?? null;
			}
			return null;
		}

		for (const spec of CUSTOM_API_PRESETS) {
			const specUrl = new URL(spec.baseUrl);
			const specHost = specUrl.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
			if (isLoopbackPresetHost(specHost)) continue;
			const specPort = specUrl.port || (specUrl.protocol === "https:" ? "443" : "80");
			if (parsed.protocol === specUrl.protocol && host === specHost && port === specPort) {
				return spec;
			}
		}
		if (parsed.protocol !== "https:" || port !== "443") return null;
		if (host.endsWith(".openai.com")) return CUSTOM_API_PRESETS.find((p) => p.id === "openai") ?? null;
		if (host.endsWith(".anthropic.com")) return CUSTOM_API_PRESETS.find((p) => p.id === "anthropic") ?? null;
		if (host.endsWith(".deepseek.com")) return CUSTOM_API_PRESETS.find((p) => p.id === "deepseek") ?? null;
		if (host.endsWith(".aliyuncs.com")) return CUSTOM_API_PRESETS.find((p) => p.id === "dashscope") ?? null;
		if (host.endsWith(".bigmodel.cn")) return CUSTOM_API_PRESETS.find((p) => p.id === "zhipu") ?? null;
		if (host.endsWith(".moonshot.cn") || host.endsWith(".moonshot.ai")) return CUSTOM_API_PRESETS.find((p) => p.id === "moonshot") ?? null;
		if (host.endsWith(".volces.com")) return CUSTOM_API_PRESETS.find((p) => p.id === "volcengine") ?? null;
	} catch {
		// ignore malformed URL
	}
	return null;
}

export function resolveSavedCustomApiConfig(
	status?: ExtendedOnboardingStatus | null,
	settings?: Record<string, unknown> | null,
): SavedCustomApiConfig | null {
	const rawRuntime =
		(typeof settings?.rootRuntime === "string" && settings.rootRuntime.trim() ? settings.rootRuntime.trim() : undefined) ??
		(typeof settings?.["runtime.root"] === "string" && settings["runtime.root"].trim() ? settings["runtime.root"].trim() : undefined) ??
		status?.rootRuntime;
	if (normalizeSavedPrimaryCliId(rawRuntime)) return null;
	const imports = settings?.["desktop.imports"] as Partial<ReferenceImportSelection> | undefined;
	const runtimeIsApi = typeof rawRuntime === "string" && rawRuntime.trim().toLowerCase() === "api";
	if (!runtimeIsApi && normalizeSavedPrimaryCliId(imports?.primaryCodingCliId)) return null;

	const rawSettingsKind =
		(typeof settings?.providerKind === "string" && settings.providerKind.trim() ? settings.providerKind.trim() : undefined) ??
		(typeof settings?.activeProviderKind === "string" && settings.activeProviderKind.trim() ? settings.activeProviderKind.trim() : undefined);
	const effectiveKind = (
		(typeof settings?.activeProviderKind === "string" && settings.activeProviderKind.trim() ? settings.activeProviderKind.trim() : undefined) ??
		rawSettingsKind ??
		status?.activeProviderKind ??
		status?.providerKind ??
		""
	).toLowerCase();
	if (effectiveKind === "local_cli") return null;

	const providerBaseUrl =
		(typeof settings?.providerBaseUrl === "string" && settings.providerBaseUrl.trim() ? settings.providerBaseUrl.trim() : undefined) ??
		(status?.providerBaseUrl?.trim() || undefined) ??
		"";
	// Match the URL bound to this credential, never an editable settings override.
	const credentialProvider = effectiveKind === "google" ? "gemini" : effectiveKind;
	const credential = status?.providers?.find(p => p.provider === credentialProvider && p.configured);
	const effectiveApiMode = status?.providerApiMode;
	const localModelId = inferLocalModelRuntimeId({
		modelRuntimeIds: Array.isArray(imports?.modelRuntimeIds) ? imports.modelRuntimeIds : undefined,
		providerKind: rawSettingsKind ?? status?.providerKind,
		providerBaseUrl,
		apiMode: effectiveApiMode,
	});
	if (localModelId) return null;

	const isApiProvider =
		effectiveKind === "openai" ||
		effectiveKind === "anthropic" ||
		effectiveKind === "gemini" ||
		effectiveKind === "google" ||
		effectiveKind === "custom" ||
		Boolean(providerBaseUrl);
	if (!isApiProvider) return null;

	const hasAnthropicPath = (() => {
		if (!providerBaseUrl) return false;
		try {
			return /(?:^|\/)anthropic(?:\/|$)/i.test(new URL(providerBaseUrl).pathname);
		} catch {
			return false;
		}
	})();
	const anthropicMode =
		effectiveKind === "anthropic" ||
		effectiveApiMode === "anthropic" ||
		hasAnthropicPath;
	const matchedPreset =
		matchCustomApiPresetFromUrl(providerBaseUrl, anthropicMode ? "anthropic" : effectiveApiMode) ??
		CUSTOM_API_PRESETS.find((p) =>
			p.id === (anthropicMode ? "anthropic" : effectiveKind === "gemini" || effectiveKind === "google" ? "gemini" : "openai"),
		) ??
		CUSTOM_API_PRESETS[0]!;
	const protocol: CustomProviderProtocol = anthropicMode ? "anthropic" : matchedPreset.protocol;
	const baseUrl = providerBaseUrl || matchedPreset.baseUrl;
	const keyUrl = credential?.baseUrl ?? (
		credentialProvider === "openai" || credentialProvider === "anthropic" || credentialProvider === "gemini"
			? CUSTOM_API_PRESETS.find(p => p.id === credentialProvider)?.baseUrl
			: undefined
	);
	const origin = keyUrl && apiOrigin(keyUrl);
	const rawModel =
		(typeof settings?.["model.root"] === "string" && settings["model.root"].trim() ? settings["model.root"].trim() : undefined) ??
		(typeof settings?.defaultModel === "string" && settings.defaultModel.trim() ? settings.defaultModel.trim() : undefined) ??
		status?.configuredModels[0]?.trim() ??
		"";
	const cleanedModel = rawModel.replace(/^api:/i, "").trim();
	const model = /^(?:delegate:|mock(?:\/|$)|(?:claude|codex|agy|antigravity|opencode|devin|kimi|pi|oar-[a-z]+)(?:-[a-z]+)*\/)/i.test(cleanedModel)
		? ""
		: cleanedModel;
	return {
		preset: matchedPreset.id,
		protocol,
		baseUrl,
		savedKey: credential && origin
			? {
					provider: credential.provider,
					origin,
					...(credential.source === "env" ? { source: "env" as const } : {}),
					...(credential.apiKeyEnv ? { apiKeyEnv: credential.apiKeyEnv } : {}),
				}
			: undefined,
		model,
	};
}

interface CheckedWorkspaceState {
	path: string;
	exists: boolean;
	valid: boolean;
	error?: string | null;
}

export function preferredWorkspace(status?: ExtendedOnboardingStatus) {
	return status?.workspaceDir?.trim() || status?.suggestedWorkspaceDir?.trim();
}

export function checkedWorkspaceFromStatus(status?: ExtendedOnboardingStatus): CheckedWorkspaceState | null {
	const preferred = preferredWorkspace(status);
	if (!preferred) return null;
	const check = validateWorkspacePath(preferred);
	if (!check.valid) return null;
	const explicitInvalid = status?.workspaceValid === false || Boolean(status?.workspaceError?.trim());
	if (explicitInvalid) {
		return {
			path: check.normalized,
			exists: false,
			valid: false,
			error: status?.workspaceError?.trim() || "该目录不可用作工作目录，请更换其他路径",
		};
	}
	if (typeof status?.workspaceExists !== "boolean") return null;
	return { path: check.normalized, exists: status.workspaceExists, valid: true, error: null };
}

export function cliNeedsLogin(cli: NodeScanSnapshot["codingClis"][number], result: CliModelsProbeResult | null) {
	return result?.authState === "unauthenticated" ||
		(cli.readiness === "needs_sign_in" && result?.authState !== "authenticated");
}

export function cliUnavailable(result: CliModelsProbeResult | null) {
	return result?.installationState === "unsupported" || result?.installationState === "not_found" ||
		!!(result && cliSubscriptionBlock(result)) ||
		!!(result?.models.length && result.models.every(model => model.disabledReason));
}

export function cliReady(cli: NodeScanSnapshot["codingClis"][number], result: CliModelsProbeResult | null) {
	if (cliUnavailable(result)) return false;
	return result?.authState === "authenticated" ||
		(cli.readiness === "ready" && result?.authState !== "unauthenticated");
}

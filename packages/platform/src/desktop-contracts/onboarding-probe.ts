/** Browser-safe provider and CLI settings helpers. */
import type { ApiProviderSlot, CliModelOption, CustomProviderProtocol, OnboardingStatus } from "./contracts.ts";
import { defaultModelForOfficialProvider, OFFICIAL_PROVIDER_DEFAULT_MODELS, type OfficialProviderProtocol } from './official-provider-defaults.ts';
export { defaultModelForOfficialProvider, OFFICIAL_PROVIDER_DEFAULT_MODELS };
export type CanonicalCliCatalogId =
	| "cli-claude-code"
	| "cli-codex"
	| "cli-antigravity"
	| "cli-opencode"
	| "cli-devin"
	| "cli-kimi"
	| "cli-pi";

export const CURATED_CLI_MODELS: Readonly<Record<CanonicalCliCatalogId, readonly CliModelOption[]>> = {
	"cli-claude-code": [
		{ id: "sonnet", label: "Claude Sonnet", source: "curated" },
		{ id: "opus", label: "Claude Opus", source: "curated" },
		{ id: "haiku", label: "Claude Haiku", source: "curated" },
	],
	"cli-codex": [
		{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", source: "curated" },
		{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", source: "curated" },
		{ id: "gpt-6-luna", label: "GPT-6 Luna", source: "curated" },
	],
	"cli-antigravity": [],
	"cli-opencode": [],
	"cli-devin": [
		{ id: "swe-2.1", label: "SWE-2.1", source: "curated" },
		{ id: "swe-2", label: "SWE-2", source: "curated" },
		{ id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", source: "curated" },
	],
	"cli-kimi": [],
	"cli-pi": [],
};

export type ProviderKeyProtocol = CustomProviderProtocol | "gemini";

function isApiProviderSlot(value: unknown): value is ApiProviderSlot {
	return value === "custom" || value === "openai" || value === "anthropic" || value === "gemini";
}

const POOL_ENV_VAR_RE = /^LEAF_[A-Z0-9_]+_KEYS$/;

/** Project the Gateway's redacted summaries identically for browser and native clients.
 * Local SDK placeholders are not saved credentials to inherit; host env keys are allowed
 * only in non-managed local mode and bound to their matching origin. */
export function onboardingProviderFields(
	raw: unknown,
	active: string | null,
	mode?: unknown,
	opts?: { allowEnv?: boolean },
): Pick<OnboardingStatus, "providers" | "providerApiMode" | "activeProviderKind"> {
	const allowEnv = opts?.allowEnv !== false;
	const providers: { provider: ApiProviderSlot; configured: boolean; baseUrl?: string; source?: "file" | "env"; apiKeyEnv?: string }[] = [];
	for (const item of Array.isArray(raw) ? raw : []) {
		if (!item || typeof item !== "object" || item.keyless === true || !isApiProviderSlot(item.provider)) continue;
		const isEnv = item.source === "env";
		const apiKeyEnv = typeof item.apiKeyEnv === "string" && item.apiKeyEnv.trim() ? item.apiKeyEnv.trim() : undefined;
		if (isEnv && (!allowEnv || (apiKeyEnv && POOL_ENV_VAR_RE.test(apiKeyEnv)))) continue;
		if (item.provider === active) mode ??= item.apiMode;
		providers.push({
			provider: item.provider,
			configured: item.configured === true || Boolean(typeof item.keyFingerprint === "string" && item.keyFingerprint.trim()),
			...(typeof item.baseUrl === "string" && item.baseUrl.trim() ? { baseUrl: item.baseUrl.trim() } : {}),
			...(isEnv ? { source: "env" as const } : {}),
			...(apiKeyEnv ? { apiKeyEnv } : {}),
		});
	}
	return {
		...(isApiSlotOrNull(active) ? { activeProviderKind: active } : {}),
		...(providers.length ? { providers } : {}),
		...(mode === "chat" || mode === "responses" || mode === "anthropic" ? { providerApiMode: mode } : {}),
	};
}

function isApiSlotOrNull(value: unknown): value is ApiProviderSlot {
	return isApiProviderSlot(value);
}

export interface ProviderKeyPersistPayload {
	provider: ApiProviderSlot;
	protocol: ProviderKeyProtocol;
	apiMode?: "chat" | "anthropic";
	baseUrl: string;
	apiKey?: string;
	apiKeyEnv?: string;
	model?: string;
	saveOnProbeFailure?: true;
	setAsRuntime: false;
	stage: true;
}

export function isLoopbackProviderBaseUrl(raw: string | undefined | null): boolean {
	if (!raw) return false;
	try {
		const parsed = new URL(raw.trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
		return host === "localhost" || host === "127.0.0.1" || host === "::1";
	} catch {
		return false;
	}
}

export function isKeylessLocalProviderBaseUrl(
	raw: string | undefined | null,
): boolean {
	if (!raw) return false;
	try {
		const parsed = new URL(raw.trim());
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
		if (
			!host ||
			host === "metadata.google.internal" ||
			host.endsWith(".metadata.google.internal") ||
			host === "metadata.goog" ||
			host === "instance-data" ||
			host === "instance-data.ec2.internal" ||
			host === "metadata.azure.internal" ||
			host === "metadata.tencentyun.com" ||
			host === "metadata.aliyuncs.com" ||
			host === "100.100.100.200" ||
			host === "fd00:ec2::254"
		) {
			return false;
		}
		if (
			host === "localhost" ||
			host.endsWith(".localhost") ||
			host === "::1" ||
			host === "0:0:0:0:0:0:0:1" ||
			host === "host.docker.internal" ||
			host === "gateway.docker.internal" ||
			host === "host.containers.internal" ||
			host.endsWith(".local") ||
			host.endsWith(".lan") ||
			host.endsWith(".home.arpa") ||
			host.endsWith(".internal") ||
			(!host.includes(".") && !host.includes(":"))
		) {
			return true;
		}
		const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
		if (v4) {
			const a = Number(v4[1]);
			const b = Number(v4[2]);
			const c = Number(v4[3]);
			const d = Number(v4[4]);
			if (a > 255 || b > 255 || c > 255 || d > 255) return false;
			if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
				return true;
			}
			return false;
		}
		if (host.includes(":") && /^f[cd][0-9a-f]{0,2}:/i.test(host)) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

const NON_CHAT_MODEL_PATTERNS: readonly RegExp[] = [
	/embed/i,
	/(?:^|[/:])bge[-_]/i,
	/rerank/i,
	/(?:^|[/:_-])whisper(?:$|[/:_.-]|\d)/i,
	/(?:^|[/:_-])tts(?:$|[/:_.-]|\d)/i,
	/(?:^|[/:_-])dall-?e(?:$|[/:_.-]|\d)/i,
	/(?:^|[/:_-])gpt-image(?:$|[/:_.-]|\d)/i,
	/(?:^|[/:_-])imagen(?:$|[/:_.-]|\d)/i,
	/(?:^|[/:_-])moderation(?:$|[/:_.-]|\d)/i,
	/(?:^|[/:_-])transcribe(?:$|[/:_.-]|\d)/i,
];

export function isNonChatModelId(modelId: string | null | undefined): boolean {
	const trimmed = modelId?.trim() ?? "";
	if (!trimmed) return false;
	const normalized = trimmed.toLowerCase().replace(/^models\//, "");
	return NON_CHAT_MODEL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function filterChatModels(models: readonly string[] | undefined): string[] {
	if (!Array.isArray(models)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of models) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (!trimmed || isNonChatModelId(trimmed)) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

function preferredModelsForOfficialProvider(
	protocol?: ProviderKeyProtocol,
	baseUrl?: string | null,
): readonly string[] {
	const primary = defaultModelForOfficialProvider(protocol, baseUrl);
	if (!primary) return [];
	if (primary === OFFICIAL_PROVIDER_DEFAULT_MODELS.openai) {
		return [
			"gpt-6.2-sol",
			"gpt-6.3-astra",
			"gpt-6.1-terra",
			"gpt-6-luna",
			"gpt-5.4",
			"gpt-5.4-mini",
			"gpt-5",
			"gpt-4.1",
			"gpt-4o",
			"gpt-4.1-mini",
			"gpt-4o-mini",
		];
	}
	if (primary === OFFICIAL_PROVIDER_DEFAULT_MODELS.anthropic) {
		return [
			"claude-sonnet-5-6",
			"claude-opus-5-6",
			"claude-haiku-5-5",
			"claude-sonnet-4-6",
			"claude-opus-4-6",
			"claude-sonnet-4-5",
			"claude-opus-4-1",
			"claude-haiku-4-5",
		];
	}
	if (primary === OFFICIAL_PROVIDER_DEFAULT_MODELS.gemini) {
		return [
			"gemini-3.8-flash",
			"gemini-4-neon",
			"gemini-4-carbon",
			"gemini-helium",
			"gemini-3-flash-preview",
			"gemini-2.5-flash",
			"gemini-2.5-pro",
		];
	}
	return [primary];
}

export function selectVerifiedModel(
	models: readonly string[] | undefined,
	protocol?: ProviderKeyProtocol,
	baseUrl?: string | null,
): string | undefined {
	const chatModels = filterChatModels(models);
	if (chatModels.length === 0) return undefined;
	for (const preferred of preferredModelsForOfficialProvider(protocol, baseUrl)) {
		const matched = chatModels.find((m) => catalogContainsModel([m], preferred));
		if (matched) return matched;
	}
	return chatModels[0];
}

export function mapCodingCliIdToRuntime(cliId: string | null | undefined): string | null {
	const norm = cliId?.trim().toLowerCase() ?? "";
	if (norm === "cli-claude-code" || norm === "cli-claude" || norm === "claude") return "claude-cli";
	if (norm === "cli-codex" || norm === "codex") return "codex-cli";
	if (norm === "cli-antigravity" || norm === "cli-agy" || norm === "agy" || norm === "antigravity") return "agy-cli";
	if (norm === "cli-opencode" || norm === "opencode") return "opencode";
	if (norm === "cli-devin" || norm === "devin") return "devin";
	if (norm === "cli-kimi" || norm === "kimi" || norm === "kimi-cli" || norm === "kimi-code") return "kimi";
	if (norm === "cli-pi" || norm === "pi" || norm === "pi-cli") return "pi";
	return null;
}

export function isSupportedCodingCliImportId(cliId: string | null | undefined): boolean {
	const norm = cliId?.trim().toLowerCase() ?? "";
	if (!norm) return false;
	return mapCodingCliIdToRuntime(norm) !== null;
}

export function migrateLegacyCodingCliImports<
	T extends {
		codingCliIds?: readonly string[];
		primaryCodingCliId?: string | null;
		modelRuntimeIds?: readonly string[];
	},
>(imports: T): {
	codingCliIds: string[];
	primaryCodingCliId?: string;
	modelRuntimeIds: string[];
	migratedLegacyOllamaCli: boolean;
} {
	const rawClis = Array.isArray(imports.codingCliIds) ? imports.codingCliIds : [];
	const rawModels = Array.isArray(imports.modelRuntimeIds) ? imports.modelRuntimeIds : [];
	const codingCliIds: string[] = [];
	const modelRuntimeIds: string[] = [];
	let migratedLegacyOllamaCli = false;

	for (const raw of rawClis) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (!trimmed) continue;
		if (trimmed.toLowerCase() === "cli-ollama") {
			migratedLegacyOllamaCli = true;
			continue;
		}
		if (isSupportedCodingCliImportId(trimmed) && !codingCliIds.includes(trimmed)) {
			codingCliIds.push(trimmed);
		}
	}
	for (const raw of rawModels) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (trimmed && !modelRuntimeIds.includes(trimmed)) {
			modelRuntimeIds.push(trimmed);
		}
	}
	if (migratedLegacyOllamaCli && !modelRuntimeIds.includes("rt-ollama")) {
		modelRuntimeIds.push("rt-ollama");
	}
	const rawPrimary = typeof imports.primaryCodingCliId === "string" ? imports.primaryCodingCliId.trim() : "";
	const primaryCodingCliId =
		rawPrimary && isSupportedCodingCliImportId(rawPrimary) && codingCliIds.includes(rawPrimary)
			? rawPrimary
			: undefined;

	return {
		codingCliIds,
		...(primaryCodingCliId ? { primaryCodingCliId } : {}),
		modelRuntimeIds,
		migratedLegacyOllamaCli,
	};
}

export function normalizeLocalModelOpenAiBaseUrl(endpoint: string, runtime: "ollama" | "lm_studio"): string {
	const trimmed = endpoint.trim().replace(/\/+$/, "");
	if (!trimmed) {
		return runtime === "lm_studio" ? "http://127.0.0.1:1234/v1" : "http://127.0.0.1:11434/v1";
	}
	return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

export function catalogContainsModel(models: readonly string[], requestedModel: string): boolean {
	const target = requestedModel.trim().toLowerCase();
	if (!target) return false;
	const targetShort = target.startsWith("models/") ? target.slice("models/".length) : target;
	for (const raw of models) {
		const m = raw.trim().toLowerCase();
		if (!m) continue;
		const mShort = m.startsWith("models/") ? m.slice("models/".length) : m;
		if (m === target || mShort === targetShort) return true;
		if (!targetShort.includes(":") && mShort === `${targetShort}:latest`) return true;
		if (!mShort.includes(":") && targetShort === `${mShort}:latest`) return true;
	}
	return false;
}

export function resolvePrimaryCodingCliRuntime(imports?: {
	codingCliIds?: readonly string[];
	primaryCodingCliId?: string | null;
} | null): string | null {
	if (!imports) return null;
	const ids = Array.isArray(imports.codingCliIds) ? imports.codingCliIds : [];
	const explicitPrimary = typeof imports.primaryCodingCliId === "string" ? imports.primaryCodingCliId.trim() : "";
	if (explicitPrimary && (ids.length === 0 || ids.includes(explicitPrimary))) {
		if (explicitPrimary.toLowerCase() === "cli-ollama") return null;
		const mapped = mapCodingCliIdToRuntime(explicitPrimary);
		if (mapped) return mapped;
	}
	if (ids.includes("cli-claude-code") || ids.includes("cli-claude")) return "claude-cli";
	if (ids.includes("cli-codex")) return "codex-cli";
	if (ids.includes("cli-antigravity") || ids.includes("cli-agy")) return "agy-cli";
	if (ids.includes("cli-opencode")) return "opencode";
	if (ids.includes("cli-devin")) return "devin";
	if (ids.includes("cli-kimi")) return "kimi";
	if (ids.includes("cli-pi")) return "pi";
	return null;
}

export function importRuntimeSettings(settings?: Record<string, unknown> | null) {
	const read = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
	const rootRuntime = read(settings?.rootRuntime) || read(settings?.["runtime.root"]) || read(settings?.runtimeMode);
	const providerKind = read(settings?.activeProviderKind) || read(settings?.providerKind);
	return { rootRuntime, providerKind };
}

export function hasLocalCliRoot({ rootRuntime, providerKind }: { rootRuntime?: string; providerKind?: string }): boolean {
	if (providerKind && providerKind !== "local_cli") return false;
	// Older settings only stored the runtime. A concrete non-CLI root always takes precedence.
	return rootRuntime ? Boolean(mapCodingCliIdToRuntime(rootRuntime.replace(/-cli$/, ""))) : providerKind === "local_cli";
}

/** Keep the runtime patch identical across native and browser saves. Recheck the live
 * engine even if the drawer was opened while a CLI was active. */
export function cliImportRuntimePatch(primaryRuntime: string, settings?: Record<string, unknown> | null, explicitSwitch = false) {
	const current = importRuntimeSettings(settings);
	if (!explicitSwitch && !hasLocalCliRoot(current)) return {};
	return {
		providerKind: "local_cli",
		activeProviderKind: "local_cli",
		rootRuntime: primaryRuntime,
		projectRuntime: primaryRuntime,
		...(current.rootRuntime !== primaryRuntime ? { clearDefaultModel: true, "model.root": "", defaultModel: "" } : {}),
	};
}

/**
 * Builds the canonical `POST /api/settings/provider-keys` payload matching D2 Gateway contract.
 * Non-official hosts map to `provider: "custom"` + `apiMode`; official hosts map directly to `protocol`.
 */
export function buildProviderKeyPayload(params: {
	provider?: ApiProviderSlot;
	protocol?: ProviderKeyProtocol;
	baseUrl: string;
	apiKey?: string;
	apiKeyEnv?: string;
	model?: string;
	saveOnProbeFailure?: boolean;
}): ProviderKeyPersistPayload {
	const protocol: ProviderKeyProtocol = params.protocol ?? "openai";
	const normalizedBaseUrl = params.baseUrl.trim();
	const trimmedKey = params.apiKey?.trim() ?? "";
	const trimmedKeyEnv = params.apiKeyEnv?.trim() ?? "";
	let officialProvider: "openai" | "anthropic" | "gemini" | null = null;
	if (normalizedBaseUrl) {
		try {
			const parsed = new URL(normalizedBaseUrl);
			const host = parsed.hostname.toLowerCase();
			const pathname = parsed.pathname.replace(/\/+$/, "");
			if (host === "api.openai.com") officialProvider = "openai";
			else if (host === "api.anthropic.com") officialProvider = "anthropic";
			else if (host === "generativelanguage.googleapis.com") {
				// Gemini OpenAI-compatibility base (`/v1beta/openai`) must stay on openai-completions (`provider: "openai"`).
				officialProvider = /\/v1(?:alpha|beta)?\/openai$/i.test(pathname) ? "openai" : "gemini";
			}
		} catch {
			officialProvider = null;
		}
	}

	const model = params.model?.trim();
	const provider = isApiProviderSlot(params.provider) ? params.provider : officialProvider ?? "custom";
	return {
		provider,
		protocol,
		...(provider === "custom" ? { apiMode: protocol === "anthropic" ? "anthropic" : "chat" } : {}),
		baseUrl: normalizedBaseUrl,
		...(trimmedKey ? { apiKey: trimmedKey } : trimmedKeyEnv ? { apiKeyEnv: trimmedKeyEnv } : {}),
		...(model ? { model } : {}),
		...(params.saveOnProbeFailure === true ? { saveOnProbeFailure: true } : {}),
		setAsRuntime: false,
		stage: true,
	};
}

export type VerifyProviderKind = "openai" | "anthropic" | "gemini" | "ollama" | "lmstudio" | "custom";

export function isGeminiOpenAiCompatUrl(baseUrl?: string | null): boolean {
	if (!baseUrl) return false;
	try {
		const parsed = new URL(baseUrl.trim());
		return (
			parsed.hostname.toLowerCase() === "generativelanguage.googleapis.com" &&
			parsed.pathname.replace(/\/+$/, "").toLowerCase().endsWith("/openai")
		);
	} catch {
		return false;
	}
}

export function inferVerifyProviderKind(
	protocol?: string | null,
	baseUrl?: string | null,
): VerifyProviderKind {
	const rawProto = protocol?.trim().toLowerCase() ?? "";
	if (rawProto === "anthropic") return "anthropic";
	if (rawProto === "gemini") return isGeminiOpenAiCompatUrl(baseUrl) ? "openai" : "gemini";
	if (rawProto === "ollama") return "ollama";
	if (rawProto === "lmstudio") return "lmstudio";
	if (baseUrl) {
		try {
			const parsed = new URL(baseUrl.trim());
			const host = parsed.hostname.toLowerCase();
			const port = parsed.port;
			if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic";
			if (host === "generativelanguage.googleapis.com") {
				// Preserve OpenAI-compatible Gemini endpoint (/v1beta/openai) on OpenAI probe so Gateway probes /models (not /v1beta/models)
				return isGeminiOpenAiCompatUrl(baseUrl) ? "openai" : "gemini";
			}
			if (host === "api.openai.com" || host.endsWith(".openai.com")) return "openai";
			if (isLoopbackProviderBaseUrl(baseUrl) || isKeylessLocalProviderBaseUrl(baseUrl)) {
				if (port === "11434") return "ollama";
				if (port === "1234") return "lmstudio";
			}
		} catch {
			// validated separately
		}
	}
	return "custom";
}

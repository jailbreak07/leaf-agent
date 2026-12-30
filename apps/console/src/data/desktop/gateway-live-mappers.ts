/**
 * Pure wire-response mappers shared by GatewayHostBridge and Console ResourcesPane:
 * - Gateway base URL resolution
 * - Live CapabilityConfig & OnboardingStatus projection
 */
import { type CapabilityConfig, type OnboardingStatus } from "./contracts.ts";
import { onboardingProviderFields } from "@leaf/platform/desktop-contracts/onboarding-probe";
import { platformPanicHotkeyLabel } from "./platform-ui.ts";
import { detectHostPlatform } from "./workspace-path.ts";
import { localModelByRuntimeId, type LocalModelRuntimeId } from "@leaf/platform/provider-descriptors";

export interface WorkspaceQuickPathOption {
	label: string;
	path: string;
}

export interface ExtendedOnboardingStatus extends OnboardingStatus {
	containerIsolated?: boolean;
	suggestedWorkspaceDir?: string | null;
	defaultWorkspaceDir?: string | null;
	launchWorkspaceDir?: string | null;
	workspaceQuickPaths?: readonly WorkspaceQuickPathOption[];
	workspaceExists?: boolean;
	workspaceValid?: boolean;
	workspaceError?: string | null;
	appVersion?: string | null;
	buildCommit?: string | null;
}

function parseWorkspaceQuickPathsWire(raw: unknown): WorkspaceQuickPathOption[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: WorkspaceQuickPathOption[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const label = typeof rec.label === "string" ? rec.label.trim() : "";
		const path = typeof rec.path === "string" ? rec.path.trim() : "";
		if (label && path) out.push({ label, path });
	}
	return out.length > 0 ? out : undefined;
}

export interface WireNode {
	nodeId?: string;
	deviceLabel?: string | null;
	os?: string | null;
	arch?: string | null;
	appVersion?: string | null;
	nodeSha?: string | null;
	status?: string | null;
	desktopBuildStatus?: string;
	credentialStatus?: string | null;
	connected?: boolean;
	capabilities?: unknown;
	runtimes?: unknown;
	lastHeartbeatAt?: string | number | null;
	connectedAt?: string | number | null;
	revokedAt?: string | number | null;
}

export interface WireNodeNetwork {
	publicOrigin?: string;
	bindHost?: string;
	port?: number | null;
	isLoopback?: boolean;
	requireAuth?: boolean;
	lanAddresses?: unknown;
	persistedLanEnabled?: boolean;
	hasPersistedPassphrase?: boolean;
	restartRequired?: boolean;
}

export interface WireRemoteNodeIdentitySummary {
	nodeId?: string;
	baseUrl?: string;
	wsUrl?: string;
	deviceLabel?: string | null;
	pairedAt?: number;
	connection?: {
		state?: string;
		owner?: string;
		reason?: string | null;
	} | null;
}

export interface WireNodesResponse {
	ok?: boolean;
	appVersion?: string | null;
	buildCommit?: string | null;
	nodes?: WireNode[];
	network?: WireNodeNetwork | null;
	remoteNode?: WireRemoteNodeIdentitySummary | null;
}

export interface WireSettingsCredential {
	provider?: string;
	configured?: boolean;
	source?: string;
	baseUrl?: string;
}

export interface WireSettingsResponse {
	ok?: boolean;
	models?: unknown[];
	credentials?: WireSettingsCredential[];
	file?: { rootModel?: string };
	settings?: Record<string, unknown>;
}

export interface WireResourcesResponse {
	blocks?: {
		projects?: {
			runningWorkers?: { value?: number | null };
		};
	};
}

interface WireNodeRuntimeCapability {
	agentType?: string;
	maxConcurrency?: number;
	availableConcurrency?: number;
	health?: string;
	models?: unknown;
	driverVersion?: string;
}

interface NormalizedNodeDiscovery {
	clis: Array<{
		id: string;
		name: string;
		binaryPath: string;
		version: string | null;
		readiness: "ready" | "needs_sign_in";
	}>;
	localModels: Array<{
		id: "rt-ollama" | "rt-lmstudio";
		runtime: "ollama" | "lm_studio";
		endpoint: string;
		reachable: boolean;
		models: string[];
	}>;
	runtimeTokens: string[];
}

export const OAR_CLI_DISPLAY: Readonly<Record<string, { id: string; name: string; defaultBin: string }>> = {
	claude: { id: "cli-claude-code", name: "Claude Code", defaultBin: "claude" },
	"claude-cli": { id: "cli-claude-code", name: "Claude Code", defaultBin: "claude" },
	"claude-code": { id: "cli-claude-code", name: "Claude Code", defaultBin: "claude" },
	"cli-claude": { id: "cli-claude-code", name: "Claude Code", defaultBin: "claude" },
	"cli-claude-code": { id: "cli-claude-code", name: "Claude Code", defaultBin: "claude" },
	codex: { id: "cli-codex", name: "Codex", defaultBin: "codex" },
	"codex-cli": { id: "cli-codex", name: "Codex", defaultBin: "codex" },
	"cli-codex": { id: "cli-codex", name: "Codex", defaultBin: "codex" },
	agy: { id: "cli-antigravity", name: "Antigravity", defaultBin: "agy" },
	"agy-cli": { id: "cli-antigravity", name: "Antigravity", defaultBin: "agy" },
	antigravity: { id: "cli-antigravity", name: "Antigravity", defaultBin: "agy" },
	"cli-agy": { id: "cli-antigravity", name: "Antigravity", defaultBin: "agy" },
	"cli-antigravity": { id: "cli-antigravity", name: "Antigravity", defaultBin: "agy" },
	opencode: { id: "cli-opencode", name: "OpenCode", defaultBin: "opencode" },
	"cli-opencode": { id: "cli-opencode", name: "OpenCode", defaultBin: "opencode" },
	devin: { id: "cli-devin", name: "Devin", defaultBin: "devin" },
	"devin-cli": { id: "cli-devin", name: "Devin", defaultBin: "devin" },
	"cli-devin": { id: "cli-devin", name: "Devin", defaultBin: "devin" },
	kimi: { id: "cli-kimi", name: "Kimi Code", defaultBin: "kimi" },
	"kimi-cli": { id: "cli-kimi", name: "Kimi Code", defaultBin: "kimi" },
	"kimi-code": { id: "cli-kimi", name: "Kimi Code", defaultBin: "kimi" },
	"cli-kimi": { id: "cli-kimi", name: "Kimi Code", defaultBin: "kimi" },
	pi: { id: "cli-pi", name: "Pi CLI", defaultBin: "pi" },
	"pi-cli": { id: "cli-pi", name: "Pi CLI", defaultBin: "pi" },
	"cli-pi": { id: "cli-pi", name: "Pi CLI", defaultBin: "pi" },
};

export function normalizeWireNodeDiscovery(node: WireNode): NormalizedNodeDiscovery {
	const caps = asStringArray(node.capabilities);
	const authedCliIds = new Set<string>();
	const runtimeTokens = new Set<string>();
	const cliMap = new Map<string, NormalizedNodeDiscovery["clis"][number]>();
	const localModelMap = new Map<LocalModelRuntimeId, NormalizedNodeDiscovery["localModels"][number]>();
	let hasExplicitCliCaps = false;

	const upsertLocalModel = (
		kind: "ollama" | "lm_studio",
		reachable: boolean,
		modelNames: readonly string[],
		customEndpoint?: string | null,
	) => {
		const descriptor = localModelByRuntimeId(kind);
		if (!descriptor) return;
		const id = descriptor.runtimeId as LocalModelRuntimeId;
		const endpoint = customEndpoint?.trim() || descriptor.defaultOrigin;
		const existing = localModelMap.get(id);
		if (existing) {
			existing.reachable = existing.reachable || reachable;
			if (customEndpoint?.trim()) existing.endpoint = customEndpoint.trim();
			for (const m of modelNames) {
				if (m && !existing.models.includes(m)) existing.models.push(m);
			}
		} else {
			localModelMap.set(id, { id, runtime: kind, endpoint, reachable, models: [...new Set(modelNames.filter(Boolean))] });
		}
		runtimeTokens.add(id);
	};

	const parseCliAuthCap = (raw: string): { cliKey: string; authed: boolean } | null => {
		const body = raw.slice("cli-auth:".length).trim();
		if (!body) return null;
		const colonIdx = body.indexOf(":");
		if (colonIdx === -1) {
			return { cliKey: body.toLowerCase(), authed: true };
		}
		const cliKey = body.slice(0, colonIdx).trim().toLowerCase();
		const state = body.slice(colonIdx + 1).trim().toLowerCase();
		const authed = state === "authenticated" || state === "ready" || state === "ok" || state === "true";
		return { cliKey, authed };
	};

	const parseLocalModelCap = (
		raw: string,
	): { kind: "ollama" | "lm_studio"; endpoint?: string; models: string[] } | null => {
		const body = raw.slice("local-model:".length).trim();
		if (!body) return null;
		const colonIdx = body.indexOf(":");
		const provider = (colonIdx === -1 ? body : body.slice(0, colonIdx)).trim().toLowerCase();
		const descriptor = localModelByRuntimeId(provider);
		if (!descriptor) return null;
		const kind = descriptor.desktopRuntime;
		if (colonIdx === -1) return { kind, models: [] };
		const rest = body.slice(colonIdx + 1).trim();
		if (!rest) return { kind, models: [] };
		const urlMatch = /^(https?:\/\/[^/]+(?:\/[^:]*)?)(?::(.+))?$/i.exec(rest);
		if (urlMatch) {
			const endpoint = urlMatch[1]?.trim();
			const model = urlMatch[2]?.trim();
			return { kind, ...(endpoint ? { endpoint } : {}), models: model ? [model] : [] };
		}
		return { kind, models: [rest] };
	};

	for (const cap of caps) {
		const lower = cap.toLowerCase();
		if (lower.startsWith("cli-auth:")) {
			hasExplicitCliCaps = true;
			const parsed = parseCliAuthCap(cap);
			if (parsed) {
				const spec = OAR_CLI_DISPLAY[parsed.cliKey];
				if (spec && parsed.authed) authedCliIds.add(spec.id);
			}
		} else if (lower.startsWith("cli:")) {
			hasExplicitCliCaps = true;
		} else if (lower.startsWith("local-model:")) {
			const parsed = parseLocalModelCap(cap);
			if (parsed) upsertLocalModel(parsed.kind, Boolean(node.connected), parsed.models, parsed.endpoint);
		}
	}

	const upsertCli = (rawKey: string, opts?: { version?: string | null; health?: string; fromCapTag?: boolean }) => {
		const spec = OAR_CLI_DISPLAY[rawKey.trim().toLowerCase()];
		if (!spec) return;
		runtimeTokens.add(spec.id);
		const isReady = authedCliIds.has(spec.id)
			? true
			: hasExplicitCliCaps
				? false
				: Boolean(node.connected) && opts?.health !== "unavailable";
		const readiness: "ready" | "needs_sign_in" = isReady ? "ready" : "needs_sign_in";
		const prev = cliMap.get(spec.id);
		if (!prev) {
			cliMap.set(spec.id, {
				id: spec.id,
				name: spec.name,
				binaryPath: spec.defaultBin,
				version: opts?.version ?? null,
				readiness,
			});
		} else {
			if (readiness === "ready") prev.readiness = "ready";
			if (!prev.version && opts?.version) prev.version = opts.version;
		}
	};

	const rawRuntimes = Array.isArray(node.runtimes) ? node.runtimes : [];
	for (const item of rawRuntimes) {
		if (typeof item === "string") {
			const trimmed = item.trim();
			if (!trimmed) continue;
			const lower = trimmed.toLowerCase();
			if (lower === "ollama" || lower.startsWith("ollama:")) {
				const modelName = lower.includes(":") ? trimmed.slice(trimmed.indexOf(":") + 1).trim() : "";
				upsertLocalModel("ollama", Boolean(node.connected), modelName ? [modelName] : []);
			} else if (lower === "lmstudio" || lower === "lm_studio" || lower.startsWith("lmstudio:") || lower.startsWith("lm_studio:")) {
				const modelName = lower.includes(":") ? trimmed.slice(trimmed.indexOf(":") + 1).trim() : "";
				upsertLocalModel("lm_studio", Boolean(node.connected), modelName ? [modelName] : []);
			} else {
				upsertCli(lower);
			}
			continue;
		}
		if (item && typeof item === "object") {
			const rec = item as WireNodeRuntimeCapability;
			const agentType = typeof rec.agentType === "string" ? rec.agentType.trim().toLowerCase() : "";
			if (!agentType) continue;
			const models = asStringArray(rec.models);
			const health = typeof rec.health === "string" ? rec.health.toLowerCase() : undefined;
			const version = typeof rec.driverVersion === "string" && rec.driverVersion.trim() ? rec.driverVersion.trim() : null;
			if (agentType === "ollama") {
				upsertLocalModel("ollama", Boolean(node.connected) && health !== "unavailable", models);
			} else if (agentType === "lmstudio" || agentType === "lm_studio") {
				upsertLocalModel("lm_studio", Boolean(node.connected) && health !== "unavailable", models);
			} else if (agentType !== "default" && agentType !== "api") {
				upsertCli(agentType, { version, health });
			}
		}
	}

	for (const cap of caps) {
		const lower = cap.toLowerCase();
		if (lower.startsWith("cli:")) {
			upsertCli(lower.slice("cli:".length), { fromCapTag: true });
		} else if (lower.startsWith("cli-auth:")) {
			const parsed = parseCliAuthCap(cap);
			if (parsed) upsertCli(parsed.cliKey, { fromCapTag: true });
		}
	}

	return {
		clis: [...cliMap.values()],
		localModels: [...localModelMap.values()],
		runtimeTokens: [...runtimeTokens],
	};
}

export function resolveGatewayApiBase(explicitBase?: string): string {
	if (typeof explicitBase === "string") return explicitBase.trim().replace(/\/+$/, "");
	if (typeof document !== "undefined") {
		const meta = document.querySelector<HTMLMetaElement>('meta[name="leaf-api-base"]');
		const fromMeta = meta?.content?.trim();
		if (fromMeta) return fromMeta.replace(/\/+$/, "");
	}
	return "";
}

export function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
}

export function primaryNode(nodesRes: WireNodesResponse | null | undefined): WireNode | null {
	const list = nodesRes?.nodes ?? [];
	return list.find((n) => n.connected) ?? list[0] ?? null;
}

export function buildConfigFromLive(
	settingsRes: WireSettingsResponse,
	nodesRes: WireNodesResponse | null,
): CapabilityConfig {
	const s = settingsRes?.settings ?? {};
	const node = primaryNode(nodesRes);
	const nowIso = new Date().toISOString();
	const paused = s["desktop.paused"] === true;
	const hostPlatform = detectHostPlatform();
	const panicHotkey =
		typeof s["desktop.panicHotkey"] === "string" && s["desktop.panicHotkey"].trim()
			? platformPanicHotkeyLabel(hostPlatform, s["desktop.panicHotkey"].trim())
			: platformPanicHotkeyLabel(hostPlatform);
	const panicEngaged = s["desktop.panicEngaged"] === true;

	return {
		nodeId: node?.nodeId ?? "gateway-local",
		desktopControl: {
			panicHotkey,
		},
		panic: {
			engaged: panicEngaged,
			engagedAt: typeof s["desktop.panicEngagedAt"] === "string" ? s["desktop.panicEngagedAt"] : null,
			source: null,
		},
		paused,
		updatedAt: nowIso,
	};
}

function normalizeOnboardingProviderKind(v: unknown): OnboardingStatus["providerKind"] {
	if (typeof v !== "string") return null;
	const norm = v.trim().toLowerCase();
	if (
		norm === "local_cli" ||
		norm === "ollama" ||
		norm === "lmstudio" ||
		norm === "openai" ||
		norm === "anthropic" ||
		norm === "gemini" ||
		norm === "custom"
	) {
		return norm;
	}
	if (norm === "lm_studio" || norm === "lm-studio") return "lmstudio";
	if (norm === "google") return "gemini";
	return null;
}

export function computeOnboardingStatus(
	settingsRes: WireSettingsResponse,
	nodesRes: WireNodesResponse | null,
): ExtendedOnboardingStatus {
	const s = settingsRes?.settings ?? {};
	const rootModel =
		typeof s["model.root"] === "string" && s["model.root"].trim() ? s["model.root"].trim() : null;
	const configuredModels = rootModel ? [rootModel] : [];

	const nodeRuntimes = new Set<string>();
	for (const n of nodesRes?.nodes ?? []) {
		for (const token of normalizeWireNodeDiscovery(n).runtimeTokens) nodeRuntimes.add(token);
	}
	const savedImports =
		s["desktop.imports"] && typeof s["desktop.imports"] === "object"
			? (s["desktop.imports"] as Record<string, unknown>)
			: null;
	const importedCliCount = asStringArray(savedImports?.codingCliIds).length;
	const importedModelCount = asStringArray(savedImports?.modelRuntimeIds).length;

	const configuredCredentialsCount = Array.isArray(settingsRes?.credentials)
		? settingsRes.credentials.filter((c) => c && typeof c === "object" && c.configured === true && c.source !== "env").length
		: 0;
	const rawRootRuntime =
		typeof s["rootRuntime"] === "string" && s["rootRuntime"].trim()
			? s["rootRuntime"].trim().toLowerCase()
			: typeof s["runtime.root"] === "string" && s["runtime.root"].trim()
				? s["runtime.root"].trim().toLowerCase()
				: null;
	const hasExplicitNativeRuntime = Boolean(rawRootRuntime && rawRootRuntime !== "api");

	const active = normalizeOnboardingProviderKind(s.activeProviderKind);
	const providerKind = normalizeOnboardingProviderKind(s.providerKind) ?? active;
	const hasValidProvider = providerKind !== null;
	const providerBaseUrl =
		typeof s["providerBaseUrl"] === "string" && s["providerBaseUrl"].trim() ? s["providerBaseUrl"].trim() : null;
	const workspaceDir =
		typeof s["workspaceDir"] === "string" && s["workspaceDir"].trim() ? s["workspaceDir"].trim() : null;
	const onboardingCompleted = s["onboardingCompleted"] === true;

	// Match /api/onboarding/status after a save. A primary CLI can already be
	// imported, and a credential, provider URL and model can describe one API.
	// Older Gateways may only return provider metadata or local model imports.
	const localCount = Math.max(importedCliCount, hasExplicitNativeRuntime ? 1 : 0)
		+ Math.max(importedModelCount, configuredCredentialsCount);
	const configuredRuntimeCount = nodeRuntimes.size + Math.max(
		localCount, onboardingCompleted || hasValidProvider || providerBaseUrl || rootModel ? 1 : 0,
	);

	const suggestedWorkspaceDir =
		typeof s["suggestedWorkspaceDir"] === "string" && s["suggestedWorkspaceDir"].trim()
			? s["suggestedWorkspaceDir"].trim()
			: undefined;
	const defaultWorkspaceDir =
		typeof s["defaultWorkspaceDir"] === "string" && s["defaultWorkspaceDir"].trim()
			? s["defaultWorkspaceDir"].trim()
			: undefined;
	const launchWorkspaceDir =
		typeof s["launchWorkspaceDir"] === "string" && s["launchWorkspaceDir"].trim()
			? s["launchWorkspaceDir"].trim()
			: undefined;
	const workspaceQuickPaths = parseWorkspaceQuickPathsWire(s["workspaceQuickPaths"]);
	const workspaceExists = typeof s["workspaceExists"] === "boolean" ? s["workspaceExists"] : undefined;
	const workspaceValid = typeof s["workspaceValid"] === "boolean" ? s["workspaceValid"] : undefined;
	const workspaceError =
		typeof s["workspaceError"] === "string" && s["workspaceError"].trim()
			? s["workspaceError"].trim()
			: s["workspaceError"] === null
				? null
				: undefined;

	const managedRuntime = s["managedRuntime"] === true;
	return {
		configured: onboardingCompleted || configuredRuntimeCount > 0,
		...(managedRuntime ? { managedRuntime: true } : {}),
		...onboardingProviderFields(settingsRes?.credentials, active ?? providerKind, undefined, { allowEnv: !managedRuntime }),
		...(rawRootRuntime ? { rootRuntime: rawRootRuntime } : {}),
		workspaceDir,
		configuredRuntimeCount,
		configuredModels,
		providerKind,
		providerBaseUrl,
		onboardingCompleted,
		platform: detectHostPlatform(),
		...(suggestedWorkspaceDir ? { suggestedWorkspaceDir } : {}),
		...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
		...(launchWorkspaceDir ? { launchWorkspaceDir } : {}),
		...(workspaceQuickPaths ? { workspaceQuickPaths } : {}),
		...(workspaceExists !== undefined ? { workspaceExists } : {}),
		...(workspaceValid !== undefined ? { workspaceValid } : {}),
		...(workspaceError !== undefined ? { workspaceError } : {}),
	};
}

export function parseOnboardingStatusWire(raw: unknown): ExtendedOnboardingStatus | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const hasCoreShape =
		typeof rec.configured === "boolean" ||
		typeof rec.onboardingCompleted === "boolean" ||
		typeof rec.suggestedWorkspaceDir === "string";
	if (!hasCoreShape) return null;

	const active = normalizeOnboardingProviderKind(rec.activeProviderKind);
	const providerKind = normalizeOnboardingProviderKind(rec.providerKind) ?? active;
	const rawDefaultModel =
		typeof rec.defaultModel === "string" && rec.defaultModel.trim() ? rec.defaultModel.trim() : null;
	const configuredModels = Array.isArray(rec.configuredModels)
		? rec.configuredModels.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
		: [];
	if (rawDefaultModel && !configuredModels.includes(rawDefaultModel)) {
		configuredModels.unshift(rawDefaultModel);
	}
	const workspaceDir =
		typeof rec.workspaceDir === "string" && rec.workspaceDir.trim() ? rec.workspaceDir.trim() : null;
	const dataDir =
		typeof rec.dataDir === "string" && rec.dataDir.trim() ? rec.dataDir.trim() : undefined;
	const suggestedWorkspaceDir =
		typeof rec.suggestedWorkspaceDir === "string" && rec.suggestedWorkspaceDir.trim()
			? rec.suggestedWorkspaceDir.trim()
			: undefined;
	const defaultWorkspaceDir =
		typeof rec.defaultWorkspaceDir === "string" && rec.defaultWorkspaceDir.trim()
			? rec.defaultWorkspaceDir.trim()
			: undefined;
	const launchWorkspaceDir =
		typeof rec.launchWorkspaceDir === "string" && rec.launchWorkspaceDir.trim()
			? rec.launchWorkspaceDir.trim()
			: undefined;
	const workspaceQuickPaths = parseWorkspaceQuickPathsWire(rec.workspaceQuickPaths);
	const workspaceExists = typeof rec.workspaceExists === "boolean" ? rec.workspaceExists : undefined;
	const workspaceValid = typeof rec.workspaceValid === "boolean" ? rec.workspaceValid : undefined;
	const workspaceError =
		typeof rec.workspaceError === "string" && rec.workspaceError.trim()
			? rec.workspaceError.trim()
			: rec.workspaceError === null
				? null
				: undefined;
	const appVersion =
		typeof rec.appVersion === "string" && rec.appVersion.trim() ? rec.appVersion.trim() : undefined;
	const buildCommit =
		typeof rec.buildCommit === "string" && rec.buildCommit.trim() ? rec.buildCommit.trim() : undefined;
	const rawPlatform = rec.platform;
	const platform =
		rawPlatform === "macos" || rawPlatform === "linux" || rawPlatform === "windows" || rawPlatform === "browser"
			? rawPlatform
			: detectHostPlatform();
	const configuredRuntimeCount =
		typeof rec.configuredRuntimeCount === "number" && Number.isFinite(rec.configuredRuntimeCount)
			? Math.max(0, Math.round(rec.configuredRuntimeCount))
			: 0;
	const onboardingCompleted = rec.onboardingCompleted === true;
	const configured = typeof rec.configured === "boolean" ? rec.configured : onboardingCompleted || configuredRuntimeCount > 0;

	return {
		configured,
		...(rec.managedRuntime === true ? { managedRuntime: true } : {}),
		...(typeof rec.containerIsolated === "boolean" ? { containerIsolated: rec.containerIsolated } : {}),
		...(typeof rec.rootRuntime === "string" ? { rootRuntime: rec.rootRuntime } : {}),
		workspaceDir,
		...(dataDir ? { dataDir } : {}),
		configuredRuntimeCount,
		configuredModels,
		providerKind,
		...onboardingProviderFields(rec.providers, active ?? providerKind, rec.providerApiMode, { allowEnv: rec.managedRuntime !== true }),
		providerBaseUrl:
			typeof rec.providerBaseUrl === "string" && rec.providerBaseUrl.trim() ? rec.providerBaseUrl.trim() : null,
		onboardingCompleted,
		platform,
		...(suggestedWorkspaceDir ? { suggestedWorkspaceDir } : {}),
		...(defaultWorkspaceDir ? { defaultWorkspaceDir } : {}),
		...(launchWorkspaceDir ? { launchWorkspaceDir } : {}),
		...(workspaceQuickPaths ? { workspaceQuickPaths } : {}),
		...(workspaceExists !== undefined ? { workspaceExists } : {}),
		...(workspaceValid !== undefined ? { workspaceValid } : {}),
		...(workspaceError !== undefined ? { workspaceError } : {}),
		...(appVersion ? { appVersion } : {}),
		...(buildCommit ? { buildCommit } : {}),
	};
}

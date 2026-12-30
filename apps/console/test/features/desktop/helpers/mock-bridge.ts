/**
 * Deterministic in-memory LeafDesktopHostBridge used by desktop tests.
 */
import {
	DESKTOP_UI_CONTRACT_VERSION,
	HostBridgeError,
	PANIC_HOTKEY_LABEL,
	type AuditKind,
	type AuditOutcome,
	type CapabilityConfig,
	type CapabilityConfigPatch,
	type CodingCliEntry,
	type ConnectivityCheckRequest,
	type ConnectivityCheckResult,
	type HostBridgeEvent,
	type HostPlatform,
	type JoinHostAsNodeRequest,
	type JoinHostAsNodeResult,
	type LanPairingConfigRequest,
	type LanPairingConfigResult,
	type LeafDesktopHostBridge,
	type LocalModelRuntime,
	type NodeAuditEntry,
	type NodePairCodeResult,
	type NodeRuntimeStatus,
	type NodeScanSnapshot,
	type OnboardingCompleteRequest,
	type OnboardingStatus,
	type PairedNodeInfo,
	type PairedNodesSnapshot,
	type PanicSource,
	type ReferenceImportSelection,
	type WindowCloseEffect,
	type WindowCraftState,
} from "@/data/desktop/contracts.ts";
import { validateCustomBaseUrl, validateWorkspacePath } from "@/data/desktop/workspace-path.ts";
import { buildProviderKeyPayload, onboardingProviderFields } from "@leaf/platform/desktop-contracts/onboarding-probe";

export const MOCK_EPOCH_ISO = "2026-12-12T09:00:00.000Z";

function createMockCodingClis(platform: HostPlatform): readonly CodingCliEntry[] {
	const claudeModels = [
		{ id: "sonnet", label: "Claude Sonnet 4.5", isDefault: true, source: "local_config" as const },
		{ id: "opus", label: "Claude Opus 4.1", source: "curated" as const },
		{ id: "haiku", label: "Claude Haiku 4.5", source: "curated" as const },
	];
	const codexModels = [
		{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", isDefault: true, source: "local_config" as const },
		{ id: "gpt-5.2-codex", label: "GPT-5.2 Codex", source: "curated" as const },
		{ id: "o3", label: "o3", source: "curated" as const },
	];
	if (platform === "windows") {
		return [
			{ id: "cli-claude-code", name: "Claude Code", binaryPath: "C:\\Users\\owner\\AppData\\Roaming\\npm\\claude.cmd", version: "2.4.1", readiness: "ready", credential: { kind: "keychain", locator: "Claude Code-credentials", uploaded: false }, alreadyImported: false, configuredModel: "sonnet", suggestedModels: claudeModels },
			{ id: "cli-codex", name: "Codex CLI", binaryPath: "C:\\Users\\owner\\AppData\\Roaming\\npm\\codex.cmd", version: "0.98.0", readiness: "ready", credential: { kind: "file", locator: "~\\.codex\\auth.json", uploaded: false }, alreadyImported: false, configuredModel: "gpt-5.3-codex", suggestedModels: codexModels },
		];
	}
	if (platform === "linux") {
		return [
			{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/local/bin/claude", version: "2.4.1", readiness: "ready", credential: { kind: "keychain", locator: "Claude Code-credentials", uploaded: false }, alreadyImported: false, configuredModel: "sonnet", suggestedModels: claudeModels },
			{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/local/bin/codex", version: "0.98.0", readiness: "ready", credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false }, alreadyImported: false, configuredModel: "gpt-5.3-codex", suggestedModels: codexModels },
		];
	}
	return [
		{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/opt/homebrew/bin/claude", version: "2.4.1", readiness: "ready", credential: { kind: "keychain", locator: "Claude Code-credentials", uploaded: false }, alreadyImported: false, configuredModel: "sonnet", suggestedModels: claudeModels },
		{ id: "cli-codex", name: "Codex CLI", binaryPath: "/opt/homebrew/bin/codex", version: "0.98.0", readiness: "ready", credential: { kind: "file", locator: "~/.codex/auth.json", uploaded: false }, alreadyImported: false, configuredModel: "gpt-5.3-codex", suggestedModels: codexModels },
	];
}

const LOCAL_MODELS: readonly LocalModelRuntime[] = [
	{
		id: "rt-ollama",
		runtime: "ollama",
		endpoint: "http://127.0.0.1:11434",
		reachable: true,
		models: [
			{ name: "qwen3:14b", sizeBytes: 9_276_000_000, quantization: "Q4_K_M", contextLength: 40_960 },
			{ name: "gemma3:12b", sizeBytes: 8_149_000_000, quantization: "Q4_K_M", contextLength: 131_072 },
		],
	},
	{ id: "rt-lmstudio", runtime: "lm_studio", endpoint: "http://127.0.0.1:1234", reachable: false, models: [] },
];

export interface MockHostBridgeOptions {
	/** Artificial async latency for every call (ms). 0 → resolve on the next microtask. */
	latencyMs?: number;
	/** Reported scan latency in the snapshot. */
	scanLatencyMs?: number;
	window?: Partial<WindowCraftState>;
	nodeName?: string;
	/** Previously saved reference imports to surface on scan snapshots. */
	savedImports?: ReferenceImportSelection;
}

export interface MockHostBridgeControls {
	readonly calls: readonly string[];
	setWindowState(patch: Partial<WindowCraftState>): void;
}

export interface MockHostBridge extends LeafDesktopHostBridge {
	readonly controls: MockHostBridgeControls;
}

export function createMockHostBridge(options: MockHostBridgeOptions = {}): MockHostBridge {
	const latencyMs = options.latencyMs ?? 0;
	const clock = Date.parse(MOCK_EPOCH_ISO);
	let seq = 0;
	const nextId = (prefix: string) => `${prefix}-${String(++seq).padStart(4, "0")}`;
	const iso = () => MOCK_EPOCH_ISO;
	const calls: string[] = [];
	const listeners = new Set<(e: HostBridgeEvent) => void>();
	const emit = (e: HostBridgeEvent) => {
		for (const l of [...listeners]) l(e);
	};

	const initialPlatform: HostPlatform = options.window?.platform ?? "macos";
	let paused = false;
	let mockPairSeq = 0;
	let savedImports: ReferenceImportSelection | undefined = options.savedImports
		? {
				codingCliIds: [...options.savedImports.codingCliIds],
				...(options.savedImports.primaryCodingCliId ? { primaryCodingCliId: options.savedImports.primaryCodingCliId } : {}),
				modelRuntimeIds: [...options.savedImports.modelRuntimeIds],
			}
		: undefined;
	let mockRemote: JoinHostAsNodeResult | null = null;
	const mockPairedNodes: PairedNodeInfo[] = [];

	const defaultCloseEffectFor = (platform: HostPlatform, hideOnClose = true): WindowCloseEffect => {
		if (platform === "browser") return "unknown";
		if (!hideOnClose) return "quit";
		return "hide";
	};

	const initialHideOnClose = options.window?.hideOnClose ?? true;
	let windowState: WindowCraftState = {
		platform: "macos",
		fullscreen: false,
		focused: true,
		vibrancySupported: true,
		prefersReducedTransparency: false,
		prefersReducedMotion: false,
		appearance: "light",
		titlebarHeight: 48,
		trafficLightSafeZone: 84,
		hideOnClose: initialHideOnClose,
		closeEffect: options.window?.closeEffect ?? defaultCloseEffectFor(initialPlatform, initialHideOnClose),
		...options.window,
	};

	let panic: CapabilityConfig["panic"] = { engaged: false, engagedAt: null, source: null };
	let desktopControl: CapabilityConfig["desktopControl"] = { panicHotkey: PANIC_HOTKEY_LABEL };
	let updatedAt = iso();
	let onboardingState: OnboardingStatus = {
		configured: false,
		workspaceDir: null,
		configuredRuntimeCount: 0,
		configuredModels: [],
		providerKind: null,
		providerBaseUrl: null,
		onboardingCompleted: false,
		platform: windowState.platform,
	};
	const record = (kind: AuditKind, outcome: AuditOutcome, summary: string) => {
		const entry: NodeAuditEntry = { id: nextId("audit"), at: iso(), actor: "owner", kind, outcome, summary };
		emit({ type: "audit", entry });
	};
	const config = (): CapabilityConfig => ({
		nodeId: "node-mac-01",
		desktopControl: { ...desktopControl },
		panic: { ...panic },
		paused,
		updatedAt,
	});

	const nodeStatus = (): NodeRuntimeStatus => ({
		nodeId: "node-mac-01",
		nodeName: options.nodeName ?? (windowState.platform === "macos" ? "Ada 的 MacBook Pro" : "本机节点"),
		paused,
		online: true,
		activeTaskCount: paused ? 0 : 1,
	});

	const settle = async <T>(name: string, fn: () => T): Promise<T> => {
		calls.push(name);
		if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
		else await Promise.resolve();
		return fn();
	};

	const publishConfig = () => {
		updatedAt = iso();
		const c = config();
		emit({ type: "config", config: c });
		return c;
	};

	const doPanic = (source: PanicSource) => {
		panic = { engaged: true, engagedAt: iso(), source, localAbort: "confirmed" };
		return publishConfig();
	};

	const bridge: MockHostBridge = {
		kind: "mock",

		scanLocalTools: (opts) =>
			settle("scanLocalTools", () => {
				if (opts?.signal?.aborted) throw new HostBridgeError("unavailable", "扫描已取消");
				const snapshot: NodeScanSnapshot = {
					contractVersion: DESKTOP_UI_CONTRACT_VERSION,
					nodeId: "node-mac-01",
					nodeName: nodeStatus().nodeName,
					platform: windowState.platform,
					scannedAt: iso(),
					scanLatencyMs: options.scanLatencyMs ?? 1240,
					codingClis: createMockCodingClis(windowState.platform).map((cli) =>
						savedImports ? { ...cli, alreadyImported: savedImports.codingCliIds.includes(cli.id) } : cli,
					),
					...(savedImports?.primaryCodingCliId ? { primaryCodingCliId: savedImports.primaryCodingCliId } : {}),
					...(savedImports ? { savedImports: { ...savedImports } } : {}),
					localModels: LOCAL_MODELS,
					secretsUploaded: 0,
					warnings: [],
				};
				record("scan", "info", `扫描本机工具，用时 ${(snapshot.scanLatencyMs / 1000).toFixed(1)} 秒`);
				emit({ type: "scan", snapshot });
				return snapshot;
			}),

		getCapabilityConfig: () => settle("getCapabilityConfig", config),

		saveCapabilityConfig: (patch: CapabilityConfigPatch) =>
			settle("saveCapabilityConfig", () => {
				if (patch.desktopControl) desktopControl = { ...desktopControl, ...patch.desktopControl };
				if (patch.imports) {
					const s = patch.imports;
					savedImports = {
						codingCliIds: [...s.codingCliIds],
						...(s.primaryCodingCliId ? { primaryCodingCliId: s.primaryCodingCliId } : {}),
						modelRuntimeIds: [...s.modelRuntimeIds],
					};
				}
				return publishConfig();
			}),

		pauseNode: (req) =>
			settle(`pauseNode:${req.paused}`, () => {
				paused = req.paused;
				if (!paused) panic = { engaged: false, engagedAt: null, source: null };
				const nodeLabel = windowState.platform === "macos" ? "这台 Mac 节点" : "本机节点";
				record(paused ? "node_paused" : "node_resumed", "info", paused ? `暂停了${nodeLabel}` : `恢复了${nodeLabel}`);
				const s = nodeStatus();
				emit({ type: "runtime", status: s });
				publishConfig();
				return s;
			}),

		panicStop: (req) => settle(`panicStop:${req.source}`, () => doPanic(req.source)),

		getNodeStatus: () => settle("getNodeStatus", nodeStatus),

		openQuickDispatch: (req) =>
			settle("openQuickDispatch", () => {
				emit({ type: "quick_dispatch_requested", request: req });
				return { opened: true };
			}),

		getOnboardingStatus: () => settle("getOnboardingStatus", () => ({ ...onboardingState })),

		fetchCliModels: (req) =>
			settle(`fetchCliModels:${req.cliId}`, () => {
				if (req.cliId === "cli-claude-code") {
					return {
						ok: true,
						cliId: req.cliId,
						source: "live" as const,
						authState: "authenticated" as const,
						subscriptionType: "pro",
						accountUsage: { rateLimited: false, windows: [{ label: "5h", usedRatio: 0.25 }] },
						defaultModel: "sonnet",
						models: [
							{ id: "sonnet", label: "Claude Sonnet 4.5", isDefault: true, source: "live" as const },
							{ id: "opus", label: "Claude Opus 4.1", source: "live" as const },
							{ id: "haiku", label: "Claude Haiku 4.5", source: "live" as const },
						],
						cached: false,
						latencyMs: 48,
					};
				}
				if (req.cliId === "cli-codex") {
					return {
						ok: true,
						cliId: req.cliId,
						source: "live" as const,
						authState: "authenticated" as const,
						subscriptionType: "plus",
						accountUsage: { rateLimited: false, windows: [{ label: "5h", usedRatio: 0.25 }] },
						defaultModel: "gpt-5.3-codex",
						models: [
							{ id: "gpt-5.3-codex", label: "GPT-5.3 Codex", isDefault: true, source: "live" as const, effortLevels: ["low", "medium", "high"] },
							{ id: "gpt-5.2-codex", label: "GPT-5.2 Codex", source: "live" as const },
							{ id: "o3", label: "o3", source: "live" as const },
						],
						cached: false,
						latencyMs: 62,
					};
				}
				return {
					ok: true,
					cliId: req.cliId,
					source: "curated" as const,
					authState: "unknown" as const,
					defaultModel: null,
					models: [],
					cached: false,
					latencyMs: 20,
				};
			}),

		verifyConnectivity: (req: ConnectivityCheckRequest) =>
			settle("verifyConnectivity", (): ConnectivityCheckResult => {
				if (req.signal?.aborted) {
					return { ok: false, latencyMs: 1, gatewayOk: false, endpointChecked: "local-host", detail: "请求已取消" };
				}
				const p = validateWorkspacePath(req.workspaceDir);
				if (!p.valid) return { ok: false, latencyMs: 12, gatewayOk: false, endpointChecked: req.workspaceDir, detail: p.error };
				if (req.mode === "custom_api") {
					const u = validateCustomBaseUrl(req.baseUrl ?? "");
					if (!u.valid) return { ok: false, latencyMs: 18, gatewayOk: true, endpointChecked: req.baseUrl ?? "", detail: u.error };
					const mockModels =
						req.protocol === "anthropic"
							? ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5"]
							: ["gpt-4.1", "gpt-4o", "o3"];
					return Object.assign(
						{
							ok: true,
							latencyMs: 145,
							gatewayOk: true,
							endpointChecked: u.normalized,
							detail: `演示模式：${req.protocol === "anthropic" ? "Anthropic" : "OpenAI"} 兼容端点验证通过`,
						},
						{ models: mockModels, providerOk: true },
					);
				}
				return { ok: true, latencyMs: 92, gatewayOk: true, endpointChecked: "local-host", detail: "演示模式：本机宿主与已选工具验证通过" };
			}),

		completeOnboarding: (req: OnboardingCompleteRequest) =>
			settle("completeOnboarding", () => {
				if (req.signal?.aborted) throw new HostBridgeError("unavailable", "请求已取消");
				const p = validateWorkspacePath(req.workspaceDir);
				if (!p.valid) throw new HostBridgeError("fail_closed", p.error);
				const api = req.mode === "custom_api" ? buildProviderKeyPayload({
					provider: req.provider, protocol: req.protocol, baseUrl: req.baseUrl ?? "",
				}) : null;
				onboardingState = {
					configured: true,
					workspaceDir: p.normalized,
					configuredRuntimeCount: Math.max(1, (req.imports?.codingCliIds.length ?? 0) + (req.imports?.modelRuntimeIds.length ?? 0)),
					configuredModels: req.model ? [req.model] : ["qwen3:14b"],
					providerKind: req.mode === "custom_api" ? (req.protocol ?? "openai") : "local_cli",
					providerBaseUrl: req.mode === "custom_api" ? (req.baseUrl ?? null) : null,
					...(api && {
						rootRuntime: "api",
						...onboardingProviderFields(
							req.apiKey || req.apiKeyEnv ? [{ ...api, configured: true, apiKeyEnv: req.apiKeyEnv }] : [],
							api.provider, api.apiMode,
						),
					}),
					onboardingCompleted: true,
					platform: windowState.platform,
				};
				return { ok: true, status: { ...onboardingState } };
			}),

		listPairedNodes: () =>
			settle("listPairedNodes", (): PairedNodesSnapshot => ({
				nodes: [...mockPairedNodes],
				network: {
					bindHost: "127.0.0.1",
					port: 17820,
					isLoopback: true,
					requireAuth: false,
					lanAddresses: ["192.168.1.20"],
					persistedLanEnabled: false,
					hasPersistedPassphrase: false,
					restartRequired: false,
				},
				remoteNode: mockRemote,
			})),

		updateNodeLanConfig: (req: LanPairingConfigRequest) =>
			settle("updateNodeLanConfig", (): LanPairingConfigResult => ({
				ok: true,
				enabled: req.enabled,
				hasPassphrase: Boolean(req.passphrase && req.passphrase.trim().length >= 16),
				restartRequired: req.enabled,
				effectiveIsLoopback: true,
				port: 17820,
				lanAddresses: ["192.168.1.20"],
			})),

		joinHostAsNode: (req: JoinHostAsNodeRequest) =>
			settle("joinHostAsNode", (): JoinHostAsNodeResult => {
				mockRemote = {
					ok: true,
					nodeId: req.nodeId?.trim() || "node-desktop-mock",
					credentialId: "cred-mock-1",
					baseUrl: req.url.trim(),
					wsUrl: `${req.url.trim().replace(/^http/, "ws")}/ws/node`,
					deviceLabel: req.deviceLabel?.trim() || null,
					pairedAt: clock,
					identitySaved: true,
				};
				return mockRemote;
			}),

		leaveHostAsNode: () =>
			settle("leaveHostAsNode", () => {
				mockRemote = null;
			}),

		createNodePairCode: (req) =>
			settle("createNodePairCode", (): NodePairCodeResult => {
				mockPairSeq += 1;
				const createdAt = clock;
				const ttlMs = req?.ttlMs && req.ttlMs > 0 ? req.ttlMs : 300_000;
				return {
					pairId: `pair-mock-${mockPairSeq}`,
					code: `LEAF-MOCK-${String(mockPairSeq).padStart(4, "0")}`,
					createdAt,
					expiresAt: createdAt + ttlMs,
					deviceLabel: req?.deviceLabel?.trim() || null,
				};
			}),

		revokePairedNode: (nodeId, _reason) =>
			settle("revokePairedNode", () => {
				const idx = mockPairedNodes.findIndex((n) => n.nodeId === nodeId);
				if (idx >= 0) {
					const existing = mockPairedNodes[idx]!;
					mockPairedNodes[idx] = {
						...existing,
						connected: false,
						status: "offline",
						credentialStatus: "revoked",
						revokedAt: iso(),
					};
				}
				return { ok: true, nodeId, revoked: idx >= 0 };
			}),

		removePairedNode: (nodeId) =>
			settle("removePairedNode", () => {
				const idx = mockPairedNodes.findIndex((n) => n.nodeId === nodeId);
				if (idx >= 0) {
					const existing = mockPairedNodes[idx]!;
					mockPairedNodes.splice(idx, 1);
					return { ok: true, nodeId, deletedNode: true, deletedCredential: existing.credentialStatus === "revoked" };
				}
				return { ok: true, nodeId, deletedNode: false, deletedCredential: false };
			}),

		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		controls: {
			get calls() {
				return calls;
			},
			setWindowState(patch) {
				if (patch.platform && patch.platform !== windowState.platform) {
					onboardingState = { ...onboardingState, platform: patch.platform };
				}
				const nextPlatform = patch.platform ?? windowState.platform;
				const nextHideOnClose = patch.hideOnClose ?? windowState.hideOnClose ?? true;
				const recomputedCloseEffect =
					patch.closeEffect !== undefined
						? patch.closeEffect
						: patch.platform !== undefined || patch.hideOnClose !== undefined
							? defaultCloseEffectFor(nextPlatform, nextHideOnClose)
							: windowState.closeEffect;
				windowState = { ...windowState, ...patch, closeEffect: recomputedCloseEffect };
				emit({ type: "window", state: { ...windowState } });
			},
		},
	};
	return bridge;
}

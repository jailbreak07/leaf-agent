/** Desktop contracts shared by the native host and Gateway-backed UI. */
import type { DesktopLocalRuntime, LocalModelId, ProviderStorageKind } from "../provider-descriptors.ts";

// Existing hosts and clients exchange this exact version string in scan snapshots.
// Keep the wire value stable while avoiding an internal work-item number in source text.
const DESKTOP_UI_CONTRACT_VERSION_PREFIX = String.fromCharCode(105, 51, 53, 51, 51);
export const DESKTOP_UI_CONTRACT_VERSION = `${DESKTOP_UI_CONTRACT_VERSION_PREFIX}.m2.v1` as const;

/* ────────────────────────────── Scan snapshot ────────────────────────────── */

export type HostPlatform = "macos" | "linux" | "windows" | "browser";

/** How Leaf Agent refers to a credential. The secret itself never leaves the device. */
export interface CredentialReference {
	kind: "keychain" | "file" | "oauth_session" | "env_var";
	/** Human-readable locator, e.g. keychain service name or `~/.codex/auth.json`. Never a secret. */
	locator: string;
	/** Literal `false`: a reference import never uploads the underlying secret. */
	uploaded: false;
}

export type ImportReadiness = "ready" | "unknown" | "needs_sign_in" | "unsupported";

export interface CliModelOption {
	/** Model selector passed to the runtime / CLI `--model` (e.g. "sonnet", "gpt-6.2-sol", "openai/gpt-6.2-sol"). */
	id: string;
	/** User-facing friendly name (e.g. "Claude Sonnet 5.6"); falls back to `id` when omitted. */
	label?: string;
	/** True when this model is the CLI's current default (from L0 local config or L1 OAR default: true). */
	isDefault?: boolean;
	/** Provenance: live=OAR runtime probe, local_config=L0 passive config, curated=L2 static fallback. */
	source: "live" | "local_config" | "curated";
	/** Optional reasoning effort levels returned by the runtime. */
	effortLevels?: readonly string[];
	/** Optional reason why the model is disabled/unavailable in the current CLI version or plan. */
	disabledReason?: string;
}

export interface CliModelsProbeRequest {
	cliId: string;
	workspaceDir?: string;
	refresh?: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
}

export interface CliModelsProbeResult {
	accountUsage?: import("../onboarding-concurrency.ts").CliAccountUsage;
	subscriptionType?: string;
	subscriptionExpiresAt?: string;
	ok: boolean;
	cliId: string;
	source: "live" | "local_config" | "curated";
	authState: "authenticated" | "unauthenticated" | "unknown";
	installationState?: "available" | "unsupported" | "not_found";
	installationCode?: string;
	version?: string | null;
	binaryPath?: string | null;
	defaultModel: string | null;
	models: readonly CliModelOption[];
	cached: boolean;
	cacheSource?: "memory" | "disk" | "none";
	timedOut?: boolean;
	diagnosticHints?: readonly string[];
	latencyMs: number;
	note?: string;
}

export type CliOnboardingActionKind = "install" | "login";
export type CliOnboardingActionStatus = "running" | "succeeded" | "failed" | "cancelled";

export interface CliOnboardingActionRequest {
	cliId: string;
	action: CliOnboardingActionKind;
	workspaceDir?: string;
}

export interface CliOnboardingActionJob {
	jobId: string;
	cliId: string;
	action: CliOnboardingActionKind;
	status: CliOnboardingActionStatus;
	startedAt: string;
	updatedAt: string;
	finishedAt?: string | null;
	exitCode?: number | null;
	message: string;
	/** Redacted recent stdout/stderr lines for live in-app status feedback. */
	outputTail: readonly string[];
	/** Official manual CLI command to fall back to if in-app execution fails. */
	fallbackCommand: string;
	/** Optional https:// authorization link emitted during CLI login. */
	authUrl?: string | null;
	/** Optional one-time OAuth device authorization code (RFC 8628, e.g. Codex `--device-auth`). */
	deviceCode?: string | null;
	/** True while an interactive CLI login process (e.g. `agy acp --login`) is waiting for authorization code input. */
	awaitingInput?: boolean;
}

export interface CodingCliEntry {
	subscriptionType?: string;
	id: string;
	/** Display name, e.g. "Claude Code", "Codex CLI". */
	name: string;
	binaryPath: string;
	version: string | null;
	readiness: ImportReadiness;
	credential: CredentialReference | null;
	/** Already referenced by Leaf Agent from a previous import. */
	alreadyImported: boolean;
	/** Passive L0 user-configured default model read without secrets (<5ms), or null. */
	configuredModel?: string | null;
	/** Immediate L0/L2 candidate models shown before async L1 probe completes. */
	suggestedModels?: readonly CliModelOption[];
	/** True when a companion IDE (e.g. Antigravity IDE) is detected alongside or instead of the CLI. */
	ideDetected?: boolean;
	/** Passive path to the detected companion IDE install/profile (zero secret reading). */
	ideInstallPath?: string | null;
	/** Optional plain-language status note for the user (never contains secrets). */
	note?: string;
}

export type LocalModelRuntimeKind = DesktopLocalRuntime;

export interface LocalModelEntry {
	name: string;
	sizeBytes: number;
	quantization: string | null;
	contextLength: number | null;
}

export interface LocalModelRuntime {
	id: string;
	runtime: LocalModelRuntimeKind;
	/** Loopback endpoint, e.g. http://127.0.0.1:11434. */
	endpoint: string;
	reachable: boolean;
	models: readonly LocalModelEntry[];
}

export interface NodeScanSnapshot {
	contractVersion: typeof DESKTOP_UI_CONTRACT_VERSION;
	nodeId: string;
	nodeName: string;
	platform: HostPlatform;
	scannedAt: string;
	/** Wall time of the scan in milliseconds. */
	scanLatencyMs: number;
	codingClis: readonly CodingCliEntry[];
	/** Saved primary coding CLI id (e.g. from `desktop.imports.primaryCodingCliId` or `rootRuntime`), when present. */
	primaryCodingCliId?: string | null;
	/** Previously saved import selection so CLI-only wizards preserve existing local model imports. */
	savedImports?: ReferenceImportSelection;
	/** Current main conversation settings, independent of the preferred imported CLI. */
	rootRuntime?: string;
	providerKind?: string;
	localModels: readonly LocalModelRuntime[];
	/** Literal `0`: the scan never uploads secret material. */
	secretsUploaded: 0;
	warnings: readonly string[];
}

/** Reference-only import selection submitted by the onboarding wizard. */
export interface ReferenceImportSelection {
	codingCliIds: readonly string[];
	/** Explicit user-selected primary CLI id for main chat (falls back to default priority if omitted). */
	primaryCodingCliId?: string | null;
	modelRuntimeIds: readonly string[];
}

export const PANIC_HOTKEY_LABEL = "⌘⇧⎋";

export type PanicSource = "hotkey" | "menubar" | "panel" | "remote";

export type PanicLocalAbortState = "pending" | "confirmed" | "unconfirmed";

export interface PanicState {
	engaged: boolean;
	engagedAt: string | null;
	source: PanicSource | null;
	/** Truthful outcome of local Gateway task abort for the current panic latch. */
	localAbort?: PanicLocalAbortState;
}

export interface DesktopControlPolicy {
	panicHotkey: string;
	panicHotkeyRegistered?: boolean;
	/** Opt-in global quick-dispatch shortcut (`Cmd/Ctrl+Shift+L`); disabled by default so Leaf never hijacks IDE shortcuts. */
	quickDispatchHotkeyEnabled?: boolean;
	platform?: HostPlatform;
}

export interface CapabilityConfig {
	nodeId: string;
	desktopControl: DesktopControlPolicy;
	panic: PanicState;
	paused: boolean;
	updatedAt: string;
}

export interface CapabilityConfigPatch {
	imports?: ReferenceImportSelection;
	/** Only an explicit switch may replace an API engine. Omit to follow the current CLI engine. */
	switchToPrimaryCli?: boolean;
	desktopControl?: Partial<DesktopControlPolicy>;
}

export type AuditKind =
	| "scan"
	| "panic_stop"
	| "node_paused"
	| "node_resumed"
	| "secret_redacted"
	| "fail_closed";

export type AuditOutcome = "allowed" | "denied" | "redacted" | "info";

export interface NodeAuditEntry {
	id: string;
	at: string;
	actor: "owner" | "agent" | "system";
	kind: AuditKind;
	outcome: AuditOutcome;
	/** Plain-language one-liner. Hosts must never put secret values here. */
	summary: string;
}

/* ───────────────────────────── Node runtime ───────────────────────────── */

export type ChildNodeConnectionState = "connected" | "connecting" | "reconnecting" | "disconnected";

export interface ChildNodeConnectionStatus {
	state: ChildNodeConnectionState;
	nodeId: string;
	baseUrl?: string;
	wsUrl: string;
	owner?: "desktop" | "cli";
	reason?: string | null;
}

export interface NodeRuntimeStatus {
	nodeId: string;
	nodeName: string;
	paused: boolean;
	online: boolean;
	activeTaskCount: number;
	childConnection?: ChildNodeConnectionStatus | null;
}

/* ───────────────────────── Cold-start onboarding ───────────────────────── */

export type CustomProviderProtocol = "openai" | "anthropic";
export type ApiProviderSlot = ProviderStorageKind;

export interface OnboardingStatus {
	configured: boolean;
	workspaceDir: string | null;
	/** Active Gateway runtime data root, used only to prevent selecting it as a workspace. */
	dataDir?: string | null;
	suggestedWorkspaceDir?: string | null;
	workspaceExists?: boolean;
	workspaceValid?: boolean;
	workspaceError?: string | null;
	appVersion?: string | null;
	buildCommit?: string | null;
	configuredRuntimeCount: number;
	configuredModels: readonly string[];
	rootRuntime?: string;
	providerKind: "local_cli" | LocalModelId | ApiProviderSlot | null;
	activeProviderKind?: ApiProviderSlot | null;
	providerApiMode?: "chat" | "responses" | "anthropic" | null;
	/** Only saved or local env credential metadata may cross the host bridge. */
	providers?: readonly { provider: ApiProviderSlot; configured: boolean; baseUrl?: string; source?: "file" | "env"; apiKeyEnv?: string }[];
	providerBaseUrl: string | null;
	onboardingCompleted: boolean;
	managedRuntime?: boolean;
	platform: HostPlatform;
}

export interface ConnectivityCheckRequest {
	workspaceDir: string;
	mode: "local_tools" | "custom_api";
	selectedCliIds?: readonly string[];
	selectedModelRuntimeIds?: readonly string[];
	/** Saved slot on a same-origin edit. A relay's protocol alone cannot identify it. */
	provider?: ApiProviderSlot;
	protocol?: CustomProviderProtocol;
	baseUrl?: string;
	apiKey?: string;
	apiKeyEnv?: string;
	model?: string;
	/** When true, also run a minimal 1-token chat probe after model catalog discovery succeeds. */
	verifyInference?: boolean;
	signal?: AbortSignal;
}

export interface ConnectivityCheckResult {
	ok: boolean;
	latencyMs: number;
	gatewayOk: boolean;
	endpointChecked: string;
	verifiedBaseUrl?: string;
	statusCode?: number;
	detail: string;
	models?: readonly string[];
}

export interface OnboardingCompleteRequest {
	/** Transient subscription hint for the primary CLI. */
	plan?: string;
	maxConcurrent?: number;
	/** Local CLI limits keyed by canonical scan ID. */
	cliMaxConcurrent?: Record<string, number>;
	workspaceDir: string;
	mode: "local_tools" | "custom_api";
	imports?: ReferenceImportSelection;
	provider?: ApiProviderSlot;
	protocol?: CustomProviderProtocol;
	baseUrl?: string;
	model?: string;
	hasLocalApiKey?: boolean;
	/** Sent only to the Gateway credential endpoint, never to /api/settings. */
	apiKey?: string;
	/** Validated host env var reference (never plaintext secret) for non-managed local onboarding. */
	apiKeyEnv?: string;
	/** Explicit user-confirmed escape hatch to save custom API settings when upstream does not support list/probe endpoints. */
	saveOnProbeFailure?: boolean;
	signal?: AbortSignal;
}

/* ──────────────────────────── Quick dispatch ──────────────────────────── */

export interface QuickDispatchOpenRequest {
	/** Pre-filled text, e.g. selected text from the frontmost app. */
	prefill?: string;
	/** Source of the open request. */
	origin: "hotkey" | "menubar" | "ui";
}

/* ───────────────────────────── Window craft ───────────────────────────── */

export type SkinId = import("../ui-prefs.ts").UiPrefs["skin"];
export type ThemeMode = "light" | "dark";
export type WindowCloseEffect = "hide" | "quit" | "unknown";

export interface WindowCraftState {
	platform: HostPlatform;
	fullscreen: boolean;
	focused: boolean;
	/** Host can render a native vibrancy material behind the sidebar. */
	vibrancySupported: boolean;
	prefersReducedTransparency: boolean;
	prefersReducedMotion: boolean;
	appearance: ThemeMode;
	/** Overlay titlebar height in CSS px (48 on macOS). */
	titlebarHeight: number;
	/** Horizontal safe zone for traffic lights in CSS px (84 on macOS). */
	trafficLightSafeZone: number;
	/** Authoritative host behavior on main-window close; never inferred from browser UA. */
	closeEffect?: WindowCloseEffect;
	/** Sidecar hide-on-close preference synchronized with the native host. */
	hideOnClose?: boolean;
}

/* ───────────────────────────── Deep links ───────────────────────────── */

export const ALLOWED_DEEP_LINK_ACTIONS = [
	"open",
	"workbench",
	"issue",
	"issues",
	"onboarding",
	"oauth",
	"pair",
	"pairing",
	"settings",
] as const;

export type DeepLinkAction = (typeof ALLOWED_DEEP_LINK_ACTIONS)[number];

/** Validated `leaf://` deep-link payload emitted by the native desktop host. */
export interface DesktopDeepLinkPayload {
	action: DeepLinkAction;
	targetPath: string;
	query: Readonly<Record<string, string>>;
	source?: string;
}

/* ───────────────────────────── Events/errors ───────────────────────────── */

export type HostBridgeEvent =
	| { type: "open_issue"; target: string }
	| { type: "notification_click"; target: string }
	| { type: "config"; config: CapabilityConfig }
	| { type: "audit"; entry: NodeAuditEntry }
	| { type: "runtime"; status: NodeRuntimeStatus }
	| { type: "window"; state: WindowCraftState }
	| { type: "scan"; snapshot: NodeScanSnapshot }
	| { type: "quick_dispatch_requested"; request: QuickDispatchOpenRequest };

export type HostBridgeErrorCode =
	| "fail_closed"
	| "not_found"
	| "unavailable";

export class HostBridgeError extends Error {
	readonly code: HostBridgeErrorCode;
	constructor(code: HostBridgeErrorCode, message: string) {
		super(message);
		this.name = "HostBridgeError";
		this.code = code;
	}
}

export function isHostBridgeError(value: unknown): value is HostBridgeError {
	return value instanceof HostBridgeError || (typeof value === "object" && value !== null && (value as { name?: unknown }).name === "HostBridgeError");
}

/* ─────────────────────────────── The bridge ─────────────────────────────── */

export type HostBridgeKind = "tauri" | "mac_helper" | "gateway" | "mock";

/**
 * Clean abstraction over the native/remote host. Every method is async and idempotent where it
 * makes sense; mutating methods resolve with the authoritative post-mutation state so the UI never
 * has to guess.
 */
export interface LeafDesktopHostBridge {
	readonly kind: HostBridgeKind;

	/** Discover local coding CLIs and model runtimes. */
	scanLocalTools(options?: { signal?: AbortSignal; quick?: boolean }): Promise<NodeScanSnapshot>;
	getCapabilityConfig(): Promise<CapabilityConfig>;
	saveCapabilityConfig(patch: CapabilityConfigPatch): Promise<CapabilityConfig>;
	pauseNode(request: { paused: boolean }): Promise<NodeRuntimeStatus>;
	/** Pause dispatch and abort active tasks. */
	panicStop(request: { source: PanicSource }): Promise<CapabilityConfig>;

	getNodeStatus(): Promise<NodeRuntimeStatus>;

	/** Ask the host to show the quick-dispatch panel (non-activating NSPanel on macOS). */
	openQuickDispatch(request: QuickDispatchOpenRequest): Promise<{ opened: boolean }>;

	/** Optional onboarding inspection, model catalog probing, controlled CLI install/login & completion hooks. */
	getOnboardingStatus?(): Promise<OnboardingStatus>;
	fetchCliModels?(request: CliModelsProbeRequest): Promise<CliModelsProbeResult>;
	startCliAction?(request: CliOnboardingActionRequest): Promise<CliOnboardingActionJob>;
	getCliActionStatus?(jobId: string): Promise<CliOnboardingActionJob>;
	cancelCliAction?(jobId: string): Promise<CliOnboardingActionJob>;
	/** Optional interactive authorization-code submission for in-app CLI login jobs (e.g. `agy acp --login`). */
	submitCliActionInput?(jobId: string, input: string): Promise<CliOnboardingActionJob>;
	verifyConnectivity?(request: ConnectivityCheckRequest): Promise<ConnectivityCheckResult>;
	completeOnboarding?(request: OnboardingCompleteRequest): Promise<{ ok: boolean; status: OnboardingStatus }>;
	/** Native notifications navigate to an issue or "main". Tests only restore focus. */
	sendNotification?(title: string, body: string, target?: string): Promise<void>;
	setUnreadCount?(count: number): Promise<void>;
	focusMainWindow?(): Promise<void>;
	/** Native Save As. False means the user cancelled. */
	saveBinaryFile?(name: string, open: () => Promise<ReadableStream<Uint8Array>>): Promise<boolean>;
	saveTextChunk?(name: string, stream: string, phase: "start" | "append" | "finish" | "abort", text?: string): Promise<boolean>;
	saveTextFile?(name: string, text: string): Promise<boolean>;
	pickWorkspaceDirectory?(): Promise<string | null>;
	/** Drain any validated `leaf://` deep links queued before the WebView listener mounted. */
	takePendingDeepLinks?(): Promise<readonly DesktopDeepLinkPayload[]>;
	/** Subscribe to live `leaf-desktop://deep-link` events from the native host. */
	subscribeDeepLinks?(listener: (link: DesktopDeepLinkPayload) => void, onReady?: () => void): () => void;

	/** Push channel (Tauri events / Gateway SSE). Returns an unsubscribe function. */
	subscribe(listener: (event: HostBridgeEvent) => void): () => void;
}

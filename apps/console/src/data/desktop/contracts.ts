/**
 * Thin browser-safe re-export of shared desktop host contracts owned by `@leaf/platform/desktop-contracts`.
 * Preserves 100% compatibility for `desktop/contracts` consumers while extending
 * `CliOnboardingActionJob` with Gateway-provided `deviceCode` and interactive `awaitingInput` fields.
 */
import type {
	NodeScanSnapshot as BaseNodeScanSnapshot,
	CliOnboardingActionJob as BaseCliOnboardingActionJob,
	ChildNodeConnectionState,
	LeafDesktopHostBridge as BaseLeafDesktopHostBridge,
} from "@leaf/platform/desktop-contracts";

export * from "@leaf/platform/desktop-contracts";

export interface NodeScanSnapshot extends BaseNodeScanSnapshot {
	/** Saved primary coding CLI id (e.g. from `desktop.imports.primaryCodingCliId` or `rootRuntime`), when present. */
	primaryCodingCliId?: string | null;
}

export interface CliOnboardingActionJob extends BaseCliOnboardingActionJob {
	/** Optional one-time OAuth device authorization code (RFC 8628, e.g. Codex `--device-auth`). */
	deviceCode?: string | null;
	/** True while an interactive CLI login process (e.g. `agy acp --login`) is waiting for authorization code input. */
	awaitingInput?: boolean;
}

export interface PairedNodeInfo {
	nodeId: string;
	deviceLabel: string | null;
	os: string | null;
	arch: string | null;
	appVersion?: string | null;
	nodeSha?: string | null;
	status: string;
	connected: boolean;
	desktopBuildStatus?: string;
	credentialStatus: string | null;
	capabilities: readonly string[];
	runtimes: readonly string[];
	lastHeartbeatAt: string | number | null;
	connectedAt: string | number | null;
	revokedAt: string | number | null;
}

export interface NodeNetworkExposureInfo {
	publicOrigin?: string;
	bindHost: string;
	port: number | null;
	isLoopback: boolean;
	requireAuth: boolean;
	lanAddresses: readonly string[];
	persistedLanEnabled?: boolean;
	hasPersistedPassphrase?: boolean;
	restartRequired?: boolean;
}

export interface RemoteNodeIdentitySummary {
	nodeId: string;
	baseUrl: string;
	wsUrl: string;
	deviceLabel: string | null;
	pairedAt: number;
	connection?: {
		state: ChildNodeConnectionState;
		owner?: "desktop" | "cli";
		reason?: string | null;
	} | null;
}

export interface PairedNodesSnapshot {
	nodes: readonly PairedNodeInfo[];
	network: NodeNetworkExposureInfo | null;
	remoteNode?: RemoteNodeIdentitySummary | null;
	appVersion?: string | null;
	buildCommit?: string | null;
}

export interface NodePairCodeResult {
	pairId: string;
	code: string;
	expiresAt: number;
	createdAt: number;
	deviceLabel: string | null;
}

export interface LanPairingConfigRequest {
	enabled: boolean;
	passphrase?: string;
}

export interface LanPairingConfigResult {
	ok: boolean;
	enabled: boolean;
	hasPassphrase: boolean;
	restartRequired: boolean;
	effectiveIsLoopback: boolean;
	port: number | null;
	lanAddresses: readonly string[];
}

export interface JoinHostAsNodeRequest {
	url: string;
	code: string;
	deviceLabel?: string;
	nodeId?: string;
}

export interface JoinHostAsNodeResult {
	ok: boolean;
	nodeId: string;
	credentialId: string;
	baseUrl: string;
	wsUrl: string;
	deviceLabel: string | null;
	pairedAt: number;
	identitySaved: boolean;
}

export type ScanSettings = Record<string, unknown> | Promise<Record<string, unknown> | undefined>;

export interface LeafDesktopHostBridge extends BaseLeafDesktopHostBridge {
	scanLocalTools(options?: { signal?: AbortSignal; initialSettings?: ScanSettings; quick?: boolean }): Promise<NodeScanSnapshot>;
	/** Optional interactive authorization-code submission for in-app CLI login jobs (e.g. `agy acp --login`). */
	submitCliActionInput?: (jobId: string, input: string) => Promise<CliOnboardingActionJob>;
	/** List paired execution nodes and current Gateway bind/LAN exposure metadata (`GET /api/nodes`). */
	listPairedNodes?: () => Promise<PairedNodesSnapshot>;
	/** Mint a single-use pairing code for onboarding another machine (`POST /api/nodes/pair/start`). */
	createNodePairCode?: (req?: { deviceLabel?: string; ttlMs?: number }) => Promise<NodePairCodeResult>;
	/** Revoke a paired node credential and disconnect its live session (`POST /api/nodes/:nodeId/revoke`). */
	revokePairedNode?: (nodeId: string, reason?: string) => Promise<{ ok: boolean; nodeId: string; revoked: boolean }>;
	/** Safely remove an offline or revoked node record (`DELETE /api/nodes/:nodeId`). */
	removePairedNode?: (nodeId: string) => Promise<{ ok: boolean; nodeId: string; deletedNode: boolean; deletedCredential: boolean }>;
	/** Toggle persisted desktop LAN pairing mode & 0600 auth passphrase (`POST /api/nodes/lan-config`). */
	updateNodeLanConfig?: (req: LanPairingConfigRequest) => Promise<LanPairingConfigResult>;
	/** Pair this desktop machine as a child node to another host (`POST /api/nodes/pair/join`). */
	joinHostAsNode?: (req: JoinHostAsNodeRequest) => Promise<JoinHostAsNodeResult>;
	leaveHostAsNode?: (identity: Pick<RemoteNodeIdentitySummary, "nodeId" | "pairedAt">) => Promise<void>;
}

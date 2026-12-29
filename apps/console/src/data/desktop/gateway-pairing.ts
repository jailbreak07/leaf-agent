import {
	HostBridgeError,
	type JoinHostAsNodeRequest,
	type JoinHostAsNodeResult,
	type LanPairingConfigRequest,
	type LanPairingConfigResult,
	type LeafDesktopHostBridge,
	type NodeNetworkExposureInfo,
	type NodePairCodeResult,
	type PairedNodeInfo,
	type PairedNodesSnapshot,
	type RemoteNodeIdentitySummary,
} from "./contracts.ts";
import { type WireNodesResponse } from "./gateway-live-mappers.ts";

function extractPairedNodeRuntimes(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const names: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		let name = "";
		if (typeof entry === "string") {
			name = entry.trim();
		} else if (entry && typeof entry === "object") {
			const agentType = (entry as { agentType?: unknown }).agentType;
			if (typeof agentType === "string") name = agentType.trim();
		}
		if (name && !seen.has(name)) {
			seen.add(name);
			names.push(name);
		}
	}
	return names;
}

type PairingMethods = Pick<LeafDesktopHostBridge,
	"listPairedNodes" | "createNodePairCode" | "revokePairedNode" | "removePairedNode" |
	"updateNodeLanConfig" | "leaveHostAsNode" | "joinHostAsNode"
>;

export function createPairingMethods(requestJson: <T>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>): PairingMethods {
	return {
		async listPairedNodes(): Promise<PairedNodesSnapshot> {
			const res = await requestJson<WireNodesResponse>("/api/nodes");
			const nodes: PairedNodeInfo[] = (Array.isArray(res.nodes) ? res.nodes : [])
				.filter((n): n is NonNullable<typeof n> & { nodeId: string } => typeof n?.nodeId === "string" && n.nodeId.trim().length > 0)
				.map((n) => ({
					nodeId: n.nodeId.trim(),
					deviceLabel: typeof n.deviceLabel === "string" && n.deviceLabel.trim() ? n.deviceLabel.trim() : null,
					os: typeof n.os === "string" && n.os.trim() ? n.os.trim() : null,
					arch: typeof n.arch === "string" && n.arch.trim() ? n.arch.trim() : null,
					appVersion: typeof n.appVersion === "string" && n.appVersion.trim() ? n.appVersion.trim() : null,
					nodeSha: typeof n.nodeSha === "string" && n.nodeSha.trim() ? n.nodeSha.trim() : null,
					status: typeof n.status === "string" && n.status.trim() ? n.status.trim() : n.connected ? "online" : "offline",
					connected: Boolean(n.connected),
					...(typeof n.desktopBuildStatus === "string" ? { desktopBuildStatus: n.desktopBuildStatus } : {}),
					credentialStatus: typeof n.credentialStatus === "string" ? n.credentialStatus : null,
					capabilities: Array.isArray(n.capabilities) ? n.capabilities.filter((c): c is string => typeof c === "string") : [],
					runtimes: extractPairedNodeRuntimes(n.runtimes),
					lastHeartbeatAt: n.lastHeartbeatAt ?? null,
					connectedAt: n.connectedAt ?? null,
					revokedAt: n.revokedAt ?? null,
				}));
			const rawNet = res.network;
			const network: NodeNetworkExposureInfo | null =
				rawNet && typeof rawNet.bindHost === "string"
					? {
							bindHost: rawNet.bindHost,
							...(typeof rawNet.publicOrigin === "string" ? { publicOrigin: rawNet.publicOrigin } : {}),
							port: typeof rawNet.port === "number" && Number.isFinite(rawNet.port) ? rawNet.port : null,
							isLoopback: Boolean(rawNet.isLoopback),
							requireAuth: Boolean(rawNet.requireAuth),
							lanAddresses: Array.isArray(rawNet.lanAddresses)
								? rawNet.lanAddresses.filter((ip): ip is string => typeof ip === "string" && ip.trim().length > 0)
								: [],
							...(typeof rawNet.persistedLanEnabled === "boolean"
								? { persistedLanEnabled: rawNet.persistedLanEnabled }
								: {}),
							...(typeof rawNet.hasPersistedPassphrase === "boolean"
								? { hasPersistedPassphrase: rawNet.hasPersistedPassphrase }
								: {}),
							...(typeof rawNet.restartRequired === "boolean" ? { restartRequired: rawNet.restartRequired } : {}),
						}
					: null;
			const rawRemote = res.remoteNode;
			const rawConn = rawRemote?.connection;
			const validConnState =
				rawConn &&
				(rawConn.state === "connected" ||
					rawConn.state === "connecting" ||
					rawConn.state === "reconnecting" ||
					rawConn.state === "disconnected")
					? rawConn.state
					: null;
			const remoteNode: RemoteNodeIdentitySummary | null =
				rawRemote &&
				typeof rawRemote.nodeId === "string" &&
				rawRemote.nodeId.trim().length > 0 &&
				typeof rawRemote.baseUrl === "string" &&
				rawRemote.baseUrl.trim().length > 0
					? {
							nodeId: rawRemote.nodeId.trim(),
							baseUrl: rawRemote.baseUrl.trim(),
							wsUrl: typeof rawRemote.wsUrl === "string" ? rawRemote.wsUrl.trim() : "",
							deviceLabel:
								typeof rawRemote.deviceLabel === "string" && rawRemote.deviceLabel.trim()
									? rawRemote.deviceLabel.trim()
									: null,
							pairedAt: typeof rawRemote.pairedAt === "number" && Number.isFinite(rawRemote.pairedAt) ? rawRemote.pairedAt : 0,
							...(validConnState
								? {
										connection: {
											state: validConnState,
											...(rawConn?.owner === "cli" || rawConn?.owner === "desktop" ? { owner: rawConn.owner } : {}),
											...(typeof rawConn?.reason === "string" && rawConn.reason.trim()
												? { reason: rawConn.reason.trim() }
												: {}),
										},
									}
								: {}),
						}
					: null;
			const appVersion = typeof res.appVersion === "string" && res.appVersion.trim() ? res.appVersion.trim() : null;
			const buildCommit = typeof res.buildCommit === "string" && res.buildCommit.trim() ? res.buildCommit.trim() : null;
			return {
				nodes,
				network,
				remoteNode,
				...(appVersion !== null ? { appVersion } : {}),
				...(buildCommit !== null ? { buildCommit } : {}),
			};
		},

		async createNodePairCode(req?: { deviceLabel?: string; ttlMs?: number }): Promise<NodePairCodeResult> {
			const body: Record<string, unknown> = {};
			if (req?.deviceLabel?.trim()) body.deviceLabel = req.deviceLabel.trim();
			if (typeof req?.ttlMs === "number" && Number.isFinite(req.ttlMs) && req.ttlMs > 0) body.ttlMs = req.ttlMs;
			const res = await requestJson<{
				ok?: boolean;
				pairId?: string;
				code?: string;
				expiresAt?: number;
				createdAt?: number;
				deviceLabel?: string | null;
			}>("/api/nodes/pair/start", { method: "POST", body });
			if (typeof res.code !== "string" || !res.code.trim()) {
				throw new HostBridgeError("fail_closed", "Gateway 未返回有效的配对码");
			}
			const now = Date.now();
			return {
				pairId: typeof res.pairId === "string" ? res.pairId : "",
				code: res.code.trim(),
				expiresAt: typeof res.expiresAt === "number" && Number.isFinite(res.expiresAt) ? res.expiresAt : now + 300_000,
				createdAt: typeof res.createdAt === "number" && Number.isFinite(res.createdAt) ? res.createdAt : now,
				deviceLabel: typeof res.deviceLabel === "string" && res.deviceLabel.trim() ? res.deviceLabel.trim() : null,
			};
		},

		async revokePairedNode(nodeId: string, reason?: string): Promise<{ ok: boolean; nodeId: string; revoked: boolean }> {
			const cleanId = nodeId.trim();
			if (!cleanId) throw new HostBridgeError("fail_closed", "节点 ID 不能为空");
			const res = await requestJson<{ ok?: boolean; nodeId?: string; revoked?: boolean }>(
				`/api/nodes/${encodeURIComponent(cleanId)}/revoke`,
				{ method: "POST", body: reason?.trim() ? { reason: reason.trim() } : {} },
			);
			return { ok: Boolean(res.ok ?? true), nodeId: res.nodeId ?? cleanId, revoked: Boolean(res.revoked ?? true) };
		},

		async removePairedNode(nodeId: string): Promise<{ ok: boolean; nodeId: string; deletedNode: boolean; deletedCredential: boolean }> {
			const cleanId = nodeId.trim();
			if (!cleanId) throw new HostBridgeError("fail_closed", "节点 ID 不能为空");
			const res = await requestJson<{ ok?: boolean; nodeId?: string; deletedNode?: boolean; deletedCredential?: boolean }>(
				`/api/nodes/${encodeURIComponent(cleanId)}`,
				{ method: "DELETE" },
			);
			return {
				ok: Boolean(res.ok ?? true),
				nodeId: res.nodeId ?? cleanId,
				deletedNode: Boolean(res.deletedNode),
				deletedCredential: Boolean(res.deletedCredential),
			};
		},

		async updateNodeLanConfig(req: LanPairingConfigRequest): Promise<LanPairingConfigResult> {
			const body: Record<string, unknown> = { enabled: Boolean(req.enabled) };
			if (typeof req.passphrase === "string" && req.passphrase.trim().length > 0) {
				body.passphrase = req.passphrase.trim();
			}
			const res = await requestJson<Partial<LanPairingConfigResult>>("/api/nodes/lan-config", {
				method: "POST",
				body,
			});
			return {
				ok: Boolean(res.ok ?? true),
				enabled: Boolean(res.enabled ?? req.enabled),
				hasPassphrase: Boolean(res.hasPassphrase),
				restartRequired: Boolean(res.restartRequired),
				effectiveIsLoopback: Boolean(res.effectiveIsLoopback),
				port: typeof res.port === "number" && Number.isFinite(res.port) ? res.port : null,
				lanAddresses: Array.isArray(res.lanAddresses)
					? res.lanAddresses.filter((ip): ip is string => typeof ip === "string" && ip.trim().length > 0)
					: [],
			};
		},

		async leaveHostAsNode({ nodeId, pairedAt }) {
			const res = await requestJson<{ ok: boolean }>("/api/nodes/pair/leave", {
				method: "POST",
				body: { nodeId, pairedAt },
			});
			if (!res.ok) throw new HostBridgeError("fail_closed", "退出主机失败");
		},

		async joinHostAsNode(req: JoinHostAsNodeRequest): Promise<JoinHostAsNodeResult> {
			const url = req.url.trim();
			const code = req.code.trim();
			if (!url) throw new HostBridgeError("fail_closed", "请输入主机地址");
			if (!code) throw new HostBridgeError("fail_closed", "请输入一次性配对码");
			const body: Record<string, unknown> = { url, code };
			if (req.deviceLabel?.trim()) body.deviceLabel = req.deviceLabel.trim();
			if (req.nodeId?.trim()) body.nodeId = req.nodeId.trim();
			const res = await requestJson<Partial<JoinHostAsNodeResult>>("/api/nodes/pair/join", {
				method: "POST",
				body,
			});
			if (typeof res.nodeId !== "string" || !res.nodeId.trim()) {
				throw new HostBridgeError("fail_closed", "配对响应缺少有效的节点 ID");
			}
			return {
				ok: Boolean(res.ok ?? true),
				nodeId: res.nodeId.trim(),
				credentialId: typeof res.credentialId === "string" ? res.credentialId : "",
				baseUrl: typeof res.baseUrl === "string" && res.baseUrl.trim() ? res.baseUrl.trim() : url,
				wsUrl: typeof res.wsUrl === "string" ? res.wsUrl : "",
				deviceLabel: typeof res.deviceLabel === "string" && res.deviceLabel.trim() ? res.deviceLabel.trim() : null,
				pairedAt: typeof res.pairedAt === "number" && Number.isFinite(res.pairedAt) ? res.pairedAt : Date.now(),
				identitySaved: Boolean(res.identitySaved ?? true),
			};
		},
	};
}

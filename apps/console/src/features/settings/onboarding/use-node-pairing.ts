import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
	ChildNodeConnectionStatus,
	NodeNetworkExposureInfo,
	NodePairCodeResult,
	PairedNodeInfo,
	RemoteNodeIdentitySummary,
} from "@/data/desktop/contracts.ts";
import { errorMessage } from "@/data/desktop/hooks.ts";
import { detectHostPlatform } from "@/data/desktop/workspace-path.ts";
import { copyTextWithFallback } from "@/data/desktop/platform-ui.ts";
import {
	type CopyKind as PairCopyKind,
	MIN_LAN_PASSPHRASE_LENGTH,
	COPY_FAILED_LABEL,
	type NodePairingSectionProps,
	resolvePairTargetUrl,
} from "./node-pairing-model.ts";
import { scheduleRefresh } from "@/data/desktop/schedule-refresh.ts";

type CopyKind = PairCopyKind | "setup";

export function useNodePairing({
	bridge,
	timeZone,
	now,
	hostAppVersion: hostAppVersionProp,
	hostBuildCommit: hostBuildCommitProp,
	embedded = false,
}: NodePairingSectionProps) {
	const headingId = useId();
	const listId = useId();
	const labelInputId = useId();
	const lanPassphraseId = useId();
	const joinHeadingId = useId();
	const joinUrlId = useId();
	const joinCodeId = useId();
	const joinLabelId = useId();

	const [nodes, setNodes] = useState<readonly PairedNodeInfo[] | null>(null);
	const [network, setNetwork] = useState<NodeNetworkExposureInfo | null>(null);
	const [remoteNode, setRemoteNode] = useState<RemoteNodeIdentitySummary | null>(null);
	const [hostBuild, setHostBuild] = useState<{ appVersion: string | null; buildCommit: string | null }>({
		appVersion: null,
		buildCommit: null,
	});
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);

	// Host LAN pairing toggle state
	const [lanPassphrase, setLanPassphrase] = useState("");
	const [lanSaving, setLanSaving] = useState(false);
	const [lanError, setLanError] = useState<string | null>(null);

	// Host pairing code minting state
	const [deviceLabel, setDeviceLabel] = useState("");
	const [minting, setMinting] = useState(false);
	const [pairResult, setPairResult] = useState<NodePairCodeResult | null>(null);
	const [pairRedeemed, setPairRedeemed] = useState(false);
	const clientOs = detectHostPlatform();
	const [targetPlatform, setTargetPlatform] = useState<"unix" | "windows">(clientOs === "windows" ? "windows" : "unix");
	const [pairError, setPairError] = useState<string | null>(null);
	const [confirmAction, setConfirmAction] = useState<{ nodeId: string; action: "revoke" | "remove" } | null>(null);
	const [revokingId, setRevokingId] = useState<string | null>(null);
	const [removingId, setRemovingId] = useState<string | null>(null);
	const [selectedIp, setSelectedIp] = useState("");
	const [copyFeedback, setCopyFeedback] = useState<{ kind: CopyKind; status: "copied" | "failed" } | null>(null);
	const [tickNow, setTickNow] = useState(() => (now ? now() : Date.now()));
	const aliveRef = useRef(true);

	// Child node join state
	const [joinUrl, setJoinUrl] = useState("");
	const [joinCode, setJoinCode] = useState("");
	const [joinLabel, setJoinLabel] = useState("");
	const [joining, setJoining] = useState(false);
	const [joinError, setJoinError] = useState<string | null>(null);
	const [confirmLeave, setConfirmLeave] = useState<RemoteNodeIdentitySummary | null>(null);
	const [leaving, setLeaving] = useState(false);
	const [repairFormOpen, setRepairFormOpen] = useState(false);
	const [liveChildConn, setLiveChildConn] = useState<ChildNodeConnectionStatus | null | undefined>(undefined);

	const supported =
		typeof bridge.listPairedNodes === "function" ||
		typeof bridge.createNodePairCode === "function" ||
		typeof bridge.joinHostAsNode === "function";

	const refreshChildStatus = useCallback(async () => {
		if (bridge.kind === "gateway" || typeof bridge.getNodeStatus !== "function") return;
		try {
			const status = await bridge.getNodeStatus();
			if (status.childConnection !== undefined) {
				setLiveChildConn(status.childConnection);
			}
		} catch {
			// Ignore unavailable/mock IPC errors so pairing UI stays interactive.
		}
	}, [bridge]);

	const requestId = useRef(0);
	const pending = useRef(false);
	const nodesRef = useRef<typeof nodes>(nodes);
	nodesRef.current = nodes;
	const bgPollFailuresRef = useRef(0);
	const [pollWarning, setPollWarning] = useState<string | null>(null);
	const refreshNodes = useCallback(async (background = false) => {
		if (bridge.kind !== "gateway") void refreshChildStatus();
		if (!bridge.listPairedNodes || (background && pending.current)) return;
		const id = ++requestId.current;
		pending.current = true;
		if (!background) setLoading(true);
		try {
			const snap = await bridge.listPairedNodes();
			if (id !== requestId.current) return;
			bgPollFailuresRef.current = 0;
			setLoadError(null);
			setPollWarning(null);
			setNodes(snap.nodes);
			setNetwork(snap.network);
			setRemoteNode(snap.remoteNode ?? null);
			setHostBuild({
				appVersion: snap.appVersion ?? null,
				buildCommit: snap.buildCommit ?? null,
			});
			if (!snap.remoteNode) setRepairFormOpen(false);
		} catch (err) {
			if (id === requestId.current) {
				if (!background || nodesRef.current === null) {
					setLoadError(errorMessage(err));
				} else {
					bgPollFailuresRef.current += 1;
					if (bgPollFailuresRef.current >= 2) {
						setPollWarning(`设备状态后台刷新暂时异常（${errorMessage(err)}），当前保留已加载的设备列表。`);
					}
				}
			}
		} finally {
			if (id === requestId.current) {
				pending.current = false;
				setLoading(false);
			}
		}
	}, [bridge, refreshChildStatus]);

	useEffect(() => {
		if (bridge.kind === "gateway") {
			setLiveChildConn(undefined);
			return;
		}
		void refreshChildStatus();
		if (typeof bridge.subscribe !== "function") return;
		return bridge.subscribe((ev) => {
			if (ev.type === "runtime" && ev.status.childConnection !== undefined) {
				setLiveChildConn(ev.status.childConnection);
			}
		});
	}, [bridge, refreshChildStatus]);

	useEffect(() => {
		if (!bridge.listPairedNodes) return;
		void refreshNodes();
		const poll = () => {
			if (!document.hidden) void refreshNodes(true);
		};
		const cancel = scheduleRefresh(poll, 5000);
		document.addEventListener("visibilitychange", poll);
		return () => {
			cancel();
			document.removeEventListener("visibilitychange", poll);
			requestId.current++;
			pending.current = false;
		};
	}, [bridge, refreshNodes]);

	const remainingMs = pairResult ? pairResult.expiresAt - tickNow : 0;
	const pairExpired = pairResult !== null && remainingMs <= 0;

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (!pairResult || pairExpired || pairRedeemed) return;
		const update = () => setTickNow(now ? now() : Date.now());
		update();
		const cancel = scheduleRefresh(update, 1000);
		return () => cancel();
	}, [pairResult, pairExpired, pairRedeemed, now]);

	useEffect(() => {
		if (copyFeedback?.status !== "copied") return;
		const timer = setTimeout(() => setCopyFeedback(null), 2000);
		return () => clearTimeout(timer);
	}, [copyFeedback]);

	useEffect(() => {
		if (!pairExpired && !pairRedeemed) return;
		setCopyFeedback((prev) => (prev && (prev.kind === "code" || prev.kind === "command") ? null : prev));
	}, [pairExpired, pairRedeemed]);

	if (!supported) return null;

	const isPublic = Boolean(network?.publicOrigin);
	const isDesktop = bridge.kind !== "gateway" && !isPublic;
	const restartTarget = isDesktop ? "桌面端" : "服务";
	const isLoopback = !isPublic && Boolean(network?.isLoopback || (network?.persistedLanEnabled && network.restartRequired));
	const canJoinHostAsNode = (isDesktop || isLoopback) && Boolean(network) && typeof bridge.joinHostAsNode === "function";
	const persistedLanEnabled = Boolean(network?.persistedLanEnabled);
	const hasPersistedPassphrase = Boolean(network?.hasPersistedPassphrase);
	const pendingLanDisable =
		!isLoopback && !isPublic && network?.persistedLanEnabled === false && network?.restartRequired === true;

	const handleEnableLan = async () => {
		if (typeof bridge.updateNodeLanConfig !== "function") return;
		const trimmedPass = lanPassphrase.trim();
		if (trimmedPass.length > 0 && trimmedPass.length < MIN_LAN_PASSPHRASE_LENGTH) {
			setLanError(`局域网访问口令至少需要 ${MIN_LAN_PASSPHRASE_LENGTH} 位字符`);
			return;
		}
		if (!trimmedPass && !hasPersistedPassphrase) {
			setLanError(`请先设置至少 ${MIN_LAN_PASSPHRASE_LENGTH} 位的局域网访问口令`);
			return;
		}
		await saveLanConfig(true, trimmedPass);
	};

	const handleDisableLan = () => saveLanConfig(false);

	async function saveLanConfig(enabled: boolean, passphrase?: string) {
		if (!bridge.updateNodeLanConfig) return;
		setLanSaving(true);
		setLanError(null);
		try {
			const res = await bridge.updateNodeLanConfig({ enabled, ...(passphrase ? { passphrase } : {}) });
			setLanPassphrase("");
			// Keep a single network snapshot. A later refresh can already reflect a new listener.
			setNetwork(prev => prev && ({
				...prev,
				isLoopback: res.effectiveIsLoopback,
				persistedLanEnabled: res.enabled,
				hasPersistedPassphrase: res.hasPassphrase,
				restartRequired: res.restartRequired,
				lanAddresses: res.lanAddresses.length ? res.lanAddresses : prev.lanAddresses,
				port: res.port ?? prev.port,
			}));
			await refreshNodes();
		} catch (err) {
			setLanError(errorMessage(err));
		} finally {
			setLanSaving(false);
		}
	}

	const handleMintPairCode = async () => {
		if (!network || lanSaving || typeof bridge.createNodePairCode !== "function") return;
		if (isLoopback) {
			setPairError(`当前仅允许本机访问，请先开启局域网配对并重启${restartTarget}后再生成跨机配对码。`);
			return;
		}
		setMinting(true);
		setPairError(null);
		setCopyFeedback(null);
		try {
			const res = await bridge.createNodePairCode(deviceLabel.trim() ? { deviceLabel: deviceLabel.trim() } : undefined);
			setPairResult({ ...res, code: res.code.trim() });
			setPairRedeemed(Boolean((res as NodePairCodeResult & { consumedAt?: unknown }).consumedAt));
			setTickNow(now ? now() : Date.now());
		} catch (err) {
			setPairError(errorMessage(err));
		} finally {
			setMinting(false);
		}
	};

	const handleRevoke = async (nodeId: string) => {
		if (typeof bridge.revokePairedNode !== "function") return;
		setRevokingId(nodeId);
		setPairError(null);
		try {
			await bridge.revokePairedNode(nodeId, "revoked_from_desktop_ui");
			await refreshNodes();
		} catch (err) {
			setPairError(errorMessage(err));
		} finally {
			setRevokingId(null);
		}
	};

	const handleRemove = async (nodeId: string) => {
		if (typeof bridge.removePairedNode !== "function") return;
		setRemovingId(nodeId);
		setPairError(null);
		try {
			await bridge.removePairedNode(nodeId);
			await refreshNodes();
		} catch (err) {
			setPairError(errorMessage(err));
		} finally {
			setRemovingId(null);
		}
	};

	const handleLeaveHost = async () => {
		if (!bridge.leaveHostAsNode || !confirmLeave) return;
		setLeaving(true);
		setJoinError(null);
		try {
			await bridge.leaveHostAsNode(confirmLeave);
			setRemoteNode(null);
			setConfirmLeave(null);
			setRepairFormOpen(false);
			await refreshNodes();
		} catch (err) {
			setJoinError(errorMessage(err));
		} finally {
			setLeaving(false);
		}
	};

	const handleJoinHost = async () => {
		if (typeof bridge.joinHostAsNode !== "function") return;
		const cleanUrl = joinUrl.trim();
		const cleanCode = joinCode.trim();
		if (!cleanUrl) {
			setJoinError("请粘贴主机地址（例如 http://192.168.1.88:17820）");
			return;
		}
		if (!cleanCode) {
			setJoinError("请粘贴主机生成的一次性配对码");
			return;
		}
		if (/\s/.test(cleanCode)) {
			setJoinError("配对码中间不能有空白。请在主机上点击「仅复制配对码」，再粘贴到这里。");
			return;
		}
		setJoining(true);
		setJoinError(null);
		setConfirmLeave(null);
		try {
			const res = await bridge.joinHostAsNode({
				url: cleanUrl,
				code: cleanCode,
				...(joinLabel.trim() ? { deviceLabel: joinLabel.trim() } : {}),
			});
			setJoinCode("");
			setRepairFormOpen(false);
			setLiveChildConn(null);
			setRemoteNode({
				nodeId: res.nodeId,
				baseUrl: res.baseUrl,
				wsUrl: res.wsUrl,
				deviceLabel: res.deviceLabel,
				pairedAt: res.pairedAt,
			});
			await refreshNodes();
		} catch (err) {
			setJoinError(errorMessage(err));
		} finally {
			setJoining(false);
		}
	};

	const handleCopy = async (kind: CopyKind, value: string) => {
		if (kind === "code" || kind === "command") {
			const currentNow = now ? now() : Date.now();
			if (!pairResult || pairRedeemed || pairResult.expiresAt <= currentNow) {
				setTickNow(currentNow);
				setCopyFeedback((prev) => (prev && (prev.kind === "code" || prev.kind === "command") ? null : prev));
				return;
			}
		}
		const ok = await copyTextWithFallback(value);
		if (!aliveRef.current) return;
		setCopyFeedback({ kind, status: ok ? "copied" : "failed" });
	};

	const copyButtonState = (kind: CopyKind): "idle" | "copied" | "failed" => {
		if ((pairExpired || pairRedeemed) && (kind === "code" || kind === "command")) return "idle";
		return copyFeedback?.kind === kind ? copyFeedback.status : "idle";
	};
	const copyButtonLabel = (kind: CopyKind, idleLabel: string, copiedLabel: string): string => {
		const state = copyButtonState(kind);
		return state === "copied" ? copiedLabel : state === "failed" ? COPY_FAILED_LABEL : idleLabel;
	};

	const addresses = network?.lanAddresses ?? [];
	const lanIp = addresses.includes(selectedIp) ? selectedIp : addresses[0];
	const targetUrl = resolvePairTargetUrl(network, lanIp);
	const expectedLanUrl = lanIp && network?.port ? `http://${lanIp}:${network.port}` : null;
	const pairCommand = !isLoopback && pairResult && targetUrl
		? targetPlatform === "windows"
			? `leaf node pair --url ${targetUrl} --code ${pairResult.code}; if ($?) { leaf node connect }`
			: `if leaf node pair --url ${targetUrl} --code ${pairResult.code}; then leaf node connect; fi`
		: "";
	// A stale IPC snapshot for the previous pairing also means we are waiting for the new connection.
	const effectiveChildConn =
		remoteNode &&
		liveChildConn &&
		liveChildConn.nodeId === remoteNode.nodeId &&
		(!remoteNode.wsUrl || !liveChildConn.wsUrl || liveChildConn.wsUrl === remoteNode.wsUrl)
			? liveChildConn
			: remoteNode?.connection
				? remoteNode.connection
				: remoteNode && isDesktop && liveChildConn !== undefined
					? ({ state: "connecting", owner: "desktop" } as const)
					: null;
	const showJoinForm = !remoteNode || repairFormOpen;
	return {
		headingId, listId, labelInputId, lanPassphraseId, joinHeadingId, joinUrlId, joinCodeId, joinLabelId,
		nodes, network, remoteNode, hostBuild, loading, loadError, lanPassphrase, setLanPassphrase, lanSaving,
		lanError, clientOs, deviceLabel, setDeviceLabel, minting, pairResult, pairError, confirmAction,
		setConfirmAction, revokingId, removingId, setSelectedIp, copyFeedback, setCopyFeedback, joinUrl,
		setJoinUrl, joinCode, setJoinCode, joinLabel, setJoinLabel, joining, joinError, setJoinError,
		confirmLeave, setConfirmLeave, leaving, repairFormOpen, setRepairFormOpen, pollWarning, refreshNodes,
		remainingMs, pairExpired, pairRedeemed, targetPlatform, setTargetPlatform, isPublic, isDesktop, restartTarget, isLoopback, canJoinHostAsNode,
		persistedLanEnabled, hasPersistedPassphrase, pendingLanDisable, handleEnableLan, handleDisableLan,
		handleMintPairCode, handleRevoke, handleRemove, handleLeaveHost, handleJoinHost, handleCopy,
		copyButtonState, copyButtonLabel, addresses, lanIp, targetUrl, expectedLanUrl, pairCommand,
		effectiveChildConn, showJoinForm, bridge, timeZone, hostAppVersionProp, hostBuildCommitProp, embedded,
	};
}

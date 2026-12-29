import type { LeafDesktopHostBridge, NodeNetworkExposureInfo, PairedNodeInfo } from "@/data/desktop/contracts.ts";
import { formatClock, formatDisplayVersion } from "@/core/desktop-format.ts";

export type CopyKind = "cli" | "url" | "code" | "command" | "connect";

export const MAC_CLI = 'leaf() { local rt="/Applications/Leaf Agent.app/Contents/Resources/resources/runtime"; local bin="$rt/node/bin/node"; [[ -x "$bin" ]] || bin=node; "$bin" "$rt/bin/leaf.mjs" "$@"; }';
export const NODE_CONNECT_COMMAND = "leaf node connect";
export const MIN_LAN_PASSPHRASE_LENGTH = 16;
export const COPY_FAILED_LABEL = "复制失败，请手动复制";
export const COPY_FAILED_NOTICE = "无法写入剪贴板，请手动选中复制。";

export interface NodePairingSectionProps {
	bridge: LeafDesktopHostBridge;
	timeZone?: string;
	/** Optional clock override for deterministic countdown tests. */
	now?: () => number;
	hostAppVersion?: string | null;
	hostBuildCommit?: string | null;
	/** Omit duplicate section heading & outer card shadow when rendered inside a host card drawer. */
	embedded?: boolean;
}

const PLACEHOLDER_VERSION_RE = /^(?:dev|vnext|leaf\s+vnext|unknown|0\.0\.0)$/i;
const PLACEHOLDER_SHA_RE = /^(?:dev|leaf-agent|unknown|local)$/i;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function isConcreteVersion(raw?: string | null): raw is string {
	const v = typeof raw === "string" ? raw.trim() : "";
	return Boolean(v && !PLACEHOLDER_VERSION_RE.test(v));
}

function isConcreteSha(raw?: string | null): raw is string {
	const s = typeof raw === "string" ? raw.trim() : "";
	return Boolean(s && !PLACEHOLDER_SHA_RE.test(s));
}

function normalizeComparableVersion(raw: string): string {
	return raw.trim().replace(/^[vV](?=\d)/, "").split("+", 1)[0]!.trim();
}

function shasMatch(a: string, b: string): boolean {
	const la = a.trim().toLowerCase();
	const lb = b.trim().toLowerCase();
	if (la === lb) return true;
	if (HEX_SHA_RE.test(la) && HEX_SHA_RE.test(lb)) {
		return la.startsWith(lb) || lb.startsWith(la);
	}
	return false;
}

export function formatNodeVersionLabel(appVersion?: string | null, nodeSha?: string | null): string | null {
	const ver = formatDisplayVersion(appVersion);
	const rawSha = typeof nodeSha === "string" ? nodeSha.trim() : "";
	const sha = isConcreteSha(rawSha) ? rawSha : "";
	if (ver && sha && !ver.includes(sha)) return `${ver} (${sha})`;
	return ver || sha || (rawSha || null);
}

export function describeNodeVersionMismatch(
	node: PairedNodeInfo,
	hostAppVersion: string | null,
	hostBuildCommit: string | null,
	isActiveOnline: boolean,
	isRevoked = false,
): string | null {
	if (isRevoked) return null;
	const hostHasVer = isConcreteVersion(hostAppVersion);
	const hostHasSha = isConcreteSha(hostBuildCommit);
	const hostLabel = formatNodeVersionLabel(hostAppVersion, hostHasSha ? hostBuildCommit : null);
	const hasExplicitProtocolMismatch =
		typeof node.status === "string" && /unsupported_(?:protocol_)?version|version_mismatch/i.test(node.status);
	if (hasExplicitProtocolMismatch) {
		return hostLabel ? `版本不一致，请升级后重连（主机 ${hostLabel}）` : "版本不一致，请升级后重连";
	}
	if (!hostHasVer && !hostHasSha) return null;
	const nodeHasAny = Boolean(
		(typeof node.appVersion === "string" && node.appVersion.trim()) ||
			(typeof node.nodeSha === "string" && node.nodeSha.trim()),
	);
	if (!nodeHasAny) {
		// Newly paired nodes that have never connected yet should not warn before their first handshake.
		if (!isActiveOnline && !node.lastHeartbeatAt && !node.connectedAt) return null;
		return hostLabel ? `旧版未上报版本（主机 ${hostLabel}）` : "旧版未上报版本";
	}
	const verMismatch =
		hostHasVer &&
		isConcreteVersion(node.appVersion) &&
		normalizeComparableVersion(hostAppVersion) !== normalizeComparableVersion(node.appVersion);
	const shaMismatch = hostHasSha && isConcreteSha(node.nodeSha) && !shasMatch(hostBuildCommit, node.nodeSha);
	if (verMismatch || shaMismatch) {
		if (!isActiveOnline) {
			return hostLabel ? `版本不一致，请升级后重连（主机 ${hostLabel}）` : "版本不一致，请升级后重连";
		}
		return hostLabel ? `版本不一致（主机 ${hostLabel}）` : "版本不一致";
	}
	return null;
}

export function formatCountdown(remainingMs: number): string {
	if (remainingMs <= 0) return "已过期，请重新生成";
	const totalSec = Math.ceil(remainingMs / 1000);
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	return mins > 0 ? `剩余 ${mins} 分 ${String(secs).padStart(2, "0")} 秒` : `剩余 ${secs} 秒`;
}

export function formatHeartbeat(raw: string | number | null, timeZone?: string, now?: number): string {
	if (raw === null || raw === undefined || raw === "") return "暂无心跳";
	return formatClock(raw, timeZone, now);
}

export function formatChildDisconnectReason(reason: string | null | undefined): string {
	const clean = reason?.trim() ?? "";
	if (!clean) return "当前未与主机建立连接。";
	const lower = clean.toLowerCase();
	if (lower.includes("credential_revoked")) {
		return "配对凭据已被主机吊销或失效，请点击「重新配对」使用新的配对码接入。";
	}
	if (
		lower.includes("unsupported_protocol_version") ||
		lower.includes("unsupported_version") ||
		lower.includes("version_mismatch")
	) {
		return "节点版本与主机不兼容，请升级 Leaf 后重连。";
	}
	if (lower.includes("signature_mismatch") || lower.includes("clock_skew") || lower.includes("timestamp")) {
		return "签名校验未通过（请检查本机系统时间是否准确）。";
	}
	if (lower.includes("proxy_auth_required")) {
		return "主机网关或反向代理需要额外认证（HTTP 401）。";
	}
	if (clean === "ECONNREFUSED") {
		return "主机拒绝连接（ECONNREFUSED，请确认主机服务已启动且端口可达）。";
	}
	if (clean === "ENOTFOUND" || clean === "EAI_AGAIN") {
		return `无法解析主机域名（${clean}，请检查网络或主机地址）。`;
	}
	if (
		clean === "ETIMEDOUT" ||
		clean === "EHOSTUNREACH" ||
		clean === "ENETUNREACH" ||
		lower === "handshake_timeout" ||
		lower === "hello_ack_timeout"
	) {
		return `连接主机超时（${clean}）。`;
	}
	if (clean === "ECONNRESET" || lower === "transport_closed" || lower === "heartbeat_timeout") {
		return `与主机的网络连接中断（${clean}）。`;
	}
	if (
		clean === "CERT_HAS_EXPIRED" ||
		clean === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
		clean === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
		clean.startsWith("ERR_TLS_")
	) {
		return `主机 TLS 证书校验失败（${clean}）。`;
	}
	const httpMatch = /^http_(\d{3})$/i.exec(clean);
	if (httpMatch) {
		return httpMatch[1] === "404"
			? "主机未开放节点接入端点（HTTP 404）。"
			: `主机网关暂时不可用（HTTP ${httpMatch[1]}）。`;
	}
	if (lower === "other_desktop_active") {
		return "本机已有另一个 Leaf 桌面端进程占用该节点连接。";
	}
	if (lower === "identity_mismatch") {
		return "本机节点配置与当前固定节点参数不一致。";
	}
	if (lower === "identity_lock_failed") {
		return "无法获取本机节点身份锁。";
	}
	return `原因：${clean}`;
}

function isLoopbackHostname(hostname: string): boolean {
	const clean = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase();
	return clean === "127.0.0.1" || clean === "::1" || clean === "localhost" || clean.startsWith("127.");
}

export function resolvePairTargetUrl(network: NodeNetworkExposureInfo | null, ip: string | undefined): string | null {
	if (network?.publicOrigin?.trim()) return network.publicOrigin.trim();
	if (!network || network.isLoopback) return null;
	const port = network.port ?? null;
	if (ip) {
		return port ? `http://${ip}:${port}` : `http://${ip}`;
	}
	if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
		try {
			const parsed = new URL(window.location.origin);
			if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !isLoopbackHostname(parsed.hostname)) {
				return parsed.origin.replace(/\/+$/, "");
			}
		} catch {
			// Ignore malformed origin
		}
	}
	return null;
}

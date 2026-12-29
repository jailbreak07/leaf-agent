/**
 * Structural guards for payloads that cross the host bridge. Anything that fails these checks is
 * dropped (events) or rejected as `fail_closed` (command results) — the UI never trusts shape blindly.
 */
import {
	ALLOWED_DEEP_LINK_ACTIONS,
	type CapabilityConfig,
	type ChildNodeConnectionStatus,
	type DeepLinkAction,
	type DesktopDeepLinkPayload,
	type HostBridgeEvent,
	type NodeAuditEntry,
	type NodeRuntimeStatus,
	type NodeScanSnapshot,
	type QuickDispatchOpenRequest,
	type WindowCraftState,
} from "./contracts.ts";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStrOrNull = (v: unknown): v is string | null => v === null || isStr(v);
const isStrArray = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every(isStr);

export function isCapabilityConfig(v: unknown): v is CapabilityConfig {
	if (!isObj(v) || !isStr(v.nodeId) || !isBool(v.paused) || !isStr(v.updatedAt)) return false;
	const { panic, desktopControl } = v;
	if (!isObj(panic) || !isBool(panic.engaged) || !isStrOrNull(panic.engagedAt)) return false;
	if (
		panic.localAbort !== undefined &&
		panic.localAbort !== "pending" &&
		panic.localAbort !== "confirmed" &&
		panic.localAbort !== "unconfirmed"
	) {
		return false;
	}
	if (
		!isObj(desktopControl) ||
		!isStr(desktopControl.panicHotkey) ||
		(desktopControl.quickDispatchHotkeyEnabled !== undefined && !isBool(desktopControl.quickDispatchHotkeyEnabled))
	)
		return false;
	return true;
}

const AUDIT_ACTOR = new Set(["owner", "agent", "system"]);
const AUDIT_OUTCOME = new Set(["allowed", "denied", "redacted", "info"]);

export function isAuditEntry(v: unknown): v is NodeAuditEntry {
	return (
		isObj(v) &&
		isStr(v.id) &&
		isStr(v.at) &&
		isStr(v.actor) &&
		AUDIT_ACTOR.has(v.actor) &&
		isStr(v.kind) &&
		isStr(v.outcome) &&
		AUDIT_OUTCOME.has(v.outcome) &&
		isStr(v.summary)
	);
}

const CHILD_CONN_STATE = new Set(["connected", "connecting", "reconnecting", "disconnected"]);
const CHILD_CONN_OWNER = new Set(["desktop", "cli"]);

export function isChildNodeConnectionStatus(v: unknown): v is ChildNodeConnectionStatus {
	return (
		isObj(v) &&
		isStr(v.state) &&
		CHILD_CONN_STATE.has(v.state) &&
		isStr(v.nodeId) &&
		isStr(v.wsUrl) &&
		(v.baseUrl === undefined || isStr(v.baseUrl)) &&
		(v.owner === undefined || (isStr(v.owner) && CHILD_CONN_OWNER.has(v.owner))) &&
		(v.reason === undefined || v.reason === null || isStr(v.reason))
	);
}

export function isNodeRuntimeStatus(v: unknown): v is NodeRuntimeStatus {
	return (
		isObj(v) &&
		isStr(v.nodeId) &&
		isStr(v.nodeName) &&
		isBool(v.paused) &&
		isBool(v.online) &&
		isNum(v.activeTaskCount) &&
		(v.childConnection === undefined || v.childConnection === null || isChildNodeConnectionStatus(v.childConnection))
	);
}

const WINDOW_CLOSE_EFFECT = new Set(["hide", "quit", "unknown"]);

export function isWindowCraftState(v: unknown): v is WindowCraftState {
	return (
		isObj(v) &&
		isStr(v.platform) &&
		isBool(v.fullscreen) &&
		isBool(v.focused) &&
		isBool(v.vibrancySupported) &&
		isBool(v.prefersReducedTransparency) &&
		isBool(v.prefersReducedMotion) &&
		isStr(v.appearance) &&
		isNum(v.titlebarHeight) &&
		isNum(v.trafficLightSafeZone) &&
		(v.closeEffect === undefined || (isStr(v.closeEffect) && WINDOW_CLOSE_EFFECT.has(v.closeEffect))) &&
		(v.hideOnClose === undefined || isBool(v.hideOnClose))
	);
}

export function isScanSnapshot(v: unknown): v is NodeScanSnapshot {
	return (
		isObj(v) &&
		v.secretsUploaded === 0 &&
		isStr(v.nodeId) &&
		isNum(v.scanLatencyMs) &&
		Array.isArray(v.codingClis) &&
		Array.isArray(v.localModels) &&
		isStrArray(v.warnings)
	);
}

function isQuickDispatchOpenRequest(v: unknown): v is QuickDispatchOpenRequest {
	return isObj(v) && (v.origin === "hotkey" || v.origin === "menubar" || v.origin === "ui") && (v.prefill === undefined || isStr(v.prefill));
}

export function isHostBridgeEvent(v: unknown): v is HostBridgeEvent {
	if (!isObj(v) || !isStr(v.type)) return false;
	switch (v.type) {
		case "open_issue":
			return isStr(v.target) && /^I[0-9]{1,12}$/.test(v.target);
		case "notification_click":
			return v.target === "main" || (isStr(v.target) && /^I[0-9]+$/.test(v.target));
		case "config":
			return isCapabilityConfig(v.config);
		case "audit":
			return isAuditEntry(v.entry);
		case "runtime":
			return isNodeRuntimeStatus(v.status);
		case "window":
			return isWindowCraftState(v.state);
		case "scan":
			return isScanSnapshot(v.snapshot);
		case "quick_dispatch_requested":
			return isQuickDispatchOpenRequest(v.request);
		default:
			return false;
	}
}

const DEEP_LINK_ACTIONS = new Set<string>(ALLOWED_DEEP_LINK_ACTIONS);
const DEEP_LINK_SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEEP_LINK_QUERY_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_DEEP_LINK_REDIRECT_KEYS = new Set([
	"url",
	"redirect",
	"redirect_uri",
	"redirect_url",
	"next",
	"return_to",
	"returnto",
	"target",
	"href",
	"src",
	"callback",
	"callback_url",
]);
const FORBIDDEN_DEEP_LINK_VALUE_PREFIXES = [
	"http://",
	"https://",
	"javascript:",
	"data:",
	"file:",
	"vbscript:",
	"blob:",
	"//",
] as const;

export function isDesktopDeepLinkPayload(v: unknown): v is DesktopDeepLinkPayload {
	if (!isObj(v)) return false;
	if (!isStr(v.action) || !DEEP_LINK_ACTIONS.has(v.action)) return false;
	if (!isStr(v.targetPath) || v.targetPath.length > 512 || CONTROL_CHAR_RE.test(v.targetPath)) return false;
	if (v.targetPath.length > 0) {
		const segs = v.targetPath.split("/");
		if (segs.length > 4 || !segs.every((s) => DEEP_LINK_SEGMENT_RE.test(s))) return false;
	}
	if (!isObj(v.query)) return false;
	const entries = Object.entries(v.query);
	if (entries.length > 16) return false;
	for (const [key, val] of entries) {
		if (!DEEP_LINK_QUERY_KEY_RE.test(key)) return false;
		if (FORBIDDEN_DEEP_LINK_REDIRECT_KEYS.has(key.toLowerCase())) return false;
		if (!isStr(val) || val.length > 512 || CONTROL_CHAR_RE.test(val)) return false;
		const lower = val.trimStart().toLowerCase();
		if (FORBIDDEN_DEEP_LINK_VALUE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return false;
	}
	if (v.source !== undefined && (!isStr(v.source) || v.source.length > 64 || CONTROL_CHAR_RE.test(v.source))) {
		return false;
	}
	return (v.action as DeepLinkAction).length > 0;
}

export function isDesktopDeepLinkList(v: unknown): v is readonly DesktopDeepLinkPayload[] {
	return Array.isArray(v) && v.length <= 32 && v.every(isDesktopDeepLinkPayload);
}

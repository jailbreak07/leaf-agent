/**
 * Safe desktop `leaf://` deep-link consumer, route resolver, and Console/Shell dispatcher.
 *
 * Defense-in-depth: even though the Rust Tauri boundary already validates every `leaf://` URL
 * against `ALLOWED_DEEP_LINK_ACTIONS` and blocks traversal/redirects, this module re-validates
 * every payload fail-closed and guarantees that navigation only ever targets whitelisted
 * same-origin relative routes (never external URLs, never leaking OAuth codes into history/DOM).
 */
import type { DesktopDeepLinkPayload, LeafDesktopHostBridge } from "./contracts.ts";
import { DEEP_LINK_COMMANDS, DEEP_LINK_EVENT_CHANNEL } from "./invoke-bridge.ts";
import { isDesktopDeepLinkPayload } from "./validate.ts";

export const DEEP_LINK_DOM_EVENT = "leaf-desktop:deep-link";

export type DesktopDeepLinkPreviewView = "onboarding" | "import" | "services";

export interface ResolvedDesktopDeepLink {
	payload: DesktopDeepLinkPayload;
	/** Canonical same-origin relative Console path (always starts with `/`, never `//`). */
	consolePath: string;
	/** Matching view inside the standalone/fallback desktop UI shell. */
	previewView: DesktopDeepLinkPreviewView;
	/** Normalized issue ID (e.g. ``) when the deep link targets a specific issue. */
	issueId: string | null;
	/** Short Chinese heading suitable for status notices. */
	noticeTitle: string;
	/** Secret-safe Chinese summary suitable for status notices (never echoes OAuth codes/tokens). */
	noticeMessage: string;
}

type TauriInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
type TauriListen = (channel: string, handler: (payload: unknown) => void) => Promise<() => void>;

interface SubscribeDesktopDeepLinksOptions {
	bridge?: Pick<LeafDesktopHostBridge, "subscribeDeepLinks" | "takePendingDeepLinks"> | null;
	invoke?: TauriInvoke | null;
	listen?: TauriListen | null;
	onDeepLink: (resolved: ResolvedDesktopDeepLink) => void;
}

const ISSUE_ID_RE = /^I[0-9]{1,12}$/;
const SPEND_WINDOWS = new Set(["24h", "7d", "30d", "all"]);

function getDefaultTauriInvoke(): TauriInvoke | null {
	if (typeof globalThis === "undefined") return null;
	const g = globalThis as Record<string, unknown>;
	const tauri = g.__TAURI__ as { core?: { invoke?: TauriInvoke } } | undefined;
	const internals = g.__TAURI_INTERNALS__ as { invoke?: TauriInvoke } | undefined;
	const fn = tauri?.core?.invoke ?? internals?.invoke;
	return typeof fn === "function" ? fn : null;
}

function getDefaultTauriListen(): TauriListen | null {
	if (typeof globalThis === "undefined") return null;
	const g = globalThis as Record<string, unknown>;
	const tauri = g.__TAURI__ as
		| { event?: { listen?: (ch: string, cb: (ev: { payload: unknown }) => void) => Promise<() => void> } }
		| undefined;
	const listenFn = tauri?.event?.listen;
	if (typeof listenFn !== "function") return null;
	return (channel, handler) => listenFn(channel, (ev) => handler(ev.payload));
}

/** Fail-closed payload normalizer matching Rust `QueuedLeafDeepLink` / `ValidatedLeafDeepLink`. */
export function normalizeDesktopDeepLink(raw: unknown): DesktopDeepLinkPayload | null {
	if (!isDesktopDeepLinkPayload(raw)) return null;
	const safeQuery: Record<string, string> = Object.create(null) as Record<string, string>;
	for (const [key, value] of Object.entries(raw.query)) {
		if (key === "__proto__" || key === "constructor" || key === "prototype") return null;
		safeQuery[key] = value;
	}
	return {
		action: raw.action,
		targetPath: raw.targetPath,
		query: { ...safeQuery },
		...(raw.source !== undefined ? { source: raw.source } : {}),
	};
}

function normalizeIssueId(candidate: string | undefined): string | null {
	if (!candidate) return null;
	const upper = candidate.trim().toUpperCase();
	return ISSUE_ID_RE.test(upper) ? upper : null;
}

function resolveSubRoute(
	rawSub: string | undefined,
	secondSegment: string | undefined,
): { consolePath: string; previewView: DesktopDeepLinkPreviewView; issueId: string | null; label: string } {
	const key = (rawSub ?? "").trim().toLowerCase();
	switch (key) {
		case "issue":
		case "issues": {
			const issueId = normalizeIssueId(secondSegment);
			if (issueId) {
				return { consolePath: `/issue/${issueId}`, previewView: "import", issueId, label: `工单 ${issueId}` };
			}
			return { consolePath: "/board", previewView: "import", issueId: null, label: "工单看板" };
		}
		case "board":
		case "kanban":
			return { consolePath: "/board", previewView: "import", issueId: null, label: "工单看板" };
		case "chat":
		case "main":
			return { consolePath: "/chat", previewView: "import", issueId: null, label: "主对话" };
		case "conversations":
			return { consolePath: "/conversations", previewView: "import", issueId: null, label: "后台助手" };
		case "artifacts":
		case "deliverables":
			return { consolePath: "/artifacts", previewView: "import", issueId: null, label: "交付物" };
		case "resources":
		case "services":
			return { consolePath: "/resources", previewView: "services", issueId: null, label: "托管服务" };
		case "settings":
			return { consolePath: "/settings", previewView: "import", issueId: null, label: "设置" };
		case "onboarding":
			return { consolePath: "/settings", previewView: "onboarding", issueId: null, label: "快速配置" };
		case "pair":
		case "pairing":
		case "nodes":
			return { consolePath: "/settings#settings-sec-nodes", previewView: "import", issueId: null, label: "节点配对" };
		default:
			return { consolePath: "/", previewView: "import", issueId: null, label: "工作台" };
	}
}

/** Resolves a validated `leaf://` deep link into safe Console & desktop-shell navigation targets. */
export function resolveDesktopDeepLink(payload: DesktopDeepLinkPayload): ResolvedDesktopDeepLink {
	const segments = payload.targetPath ? payload.targetPath.split("/").filter(Boolean) : [];
	const [first, second] = segments;

	switch (payload.action) {
		case "issue":
		case "issues": {
			const issueId =
				normalizeIssueId(first) ??
				normalizeIssueId(payload.query.id) ??
				normalizeIssueId(payload.query.issue) ??
				normalizeIssueId(payload.query.issueId);
			if (issueId) {
				return {
					payload,
					consolePath: `/issue/${issueId}`,
					previewView: "import",
					issueId,
					noticeTitle: "已打开工单链接",
					noticeMessage: `已定位到工单 ${issueId}。`,
				};
			}
			return {
				payload,
				consolePath: "/board",
				previewView: "import",
				issueId: null,
				noticeTitle: "已打开工单列表",
				noticeMessage: "已跳转到工单看板。",
			};
		}
		case "workbench": {
			const panelKey = first && first.toLowerCase() !== "active" && first.toLowerCase() !== "overview"
				? first
				: (payload.query.panel ?? payload.query.tab ?? first);
			const sub = resolveSubRoute(panelKey, second);
			return {
				payload,
				consolePath: sub.consolePath,
				previewView: sub.previewView,
				issueId: sub.issueId,
				noticeTitle: "已切换工作台视图",
				noticeMessage: `已定位到${sub.label}。`,
			};
		}
		case "onboarding":
			return {
				payload,
				consolePath: "/settings",
				previewView: "onboarding",
				issueId: null,
				noticeTitle: "已打开快速配置",
				noticeMessage: "已切换到 30 秒快速配置向导。",
			};
		case "pair":
		case "pairing":
			return {
				payload,
				consolePath: "/settings#settings-sec-nodes",
				previewView: "import",
				issueId: null,
				noticeTitle: "已打开节点配对",
				noticeMessage: "已定位到节点配对设置区域。",
			};
		case "settings": {
			const firstLower = (first ?? "").toLowerCase();
			if (firstLower === "nodes" || firstLower === "pair" || firstLower === "pairing") {
				return {
					payload,
					consolePath: "/settings#settings-sec-nodes",
					previewView: "import",
					issueId: null,
					noticeTitle: "已打开节点配对",
					noticeMessage: "已定位到节点配对设置区域。",
				};
			}
			if (firstLower === "services" || firstLower === "resources") {
				return {
					payload,
					consolePath: "/resources",
					previewView: "services",
					issueId: null,
					noticeTitle: "已打开托管服务",
					noticeMessage: "已切换到托管服务视图。",
				};
			}
			if (firstLower === "onboarding") {
				return {
					payload,
					consolePath: "/settings",
					previewView: "onboarding",
					issueId: null,
					noticeTitle: "已打开快速配置",
					noticeMessage: "已切换到 30 秒快速配置向导。",
				};
			}
			const win = payload.query.window?.trim().toLowerCase();
			const consolePath = win && SPEND_WINDOWS.has(win) && win !== "24h" ? `/settings?window=${encodeURIComponent(win)}` : "/settings";
			return {
				payload,
				consolePath,
				previewView: "import",
				issueId: null,
				noticeTitle: "已打开设置",
				noticeMessage: "已跳转到设置视图。",
			};
		}
		case "oauth":
			// Never copy OAuth codes, tokens, or state into browser history URLs or visible notices.
			return {
				payload,
				consolePath: "/settings",
				previewView: "onboarding",
				issueId: null,
				noticeTitle: "已接收授权回调",
				noticeMessage: "已收到 OAuth 授权回调，请在配置流程中继续。",
			};
		case "open": {
			const sub = resolveSubRoute(first, second);
			return {
				payload,
				consolePath: sub.consolePath,
				previewView: sub.previewView,
				issueId: sub.issueId,
				noticeTitle: "已打开 Leaf Agent",
				noticeMessage: `已定位到${sub.label}。`,
			};
		}
	}
}

function isSafeRelativeConsolePath(path: string): boolean {
	return path.startsWith("/") && !path.startsWith("//") && !path.includes("\\") && !/[\u0000-\u001f\u007f]/.test(path);
}

/**
 * Applies a resolved deep link to the running Console WebView using SPA history + `popstate`
 * (matching `apps/console/src/app/use-app-router.ts`) and dispatches a typed DOM CustomEvent.
 */
export function applyConsoleDeepLinkNavigation(resolved: ResolvedDesktopDeepLink): boolean {
	if (typeof window === "undefined" || !isSafeRelativeConsolePath(resolved.consolePath)) {
		return false;
	}
	const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
	if (resolved.consolePath !== current) {
		window.history.pushState(null, "", resolved.consolePath);
		const popEvent = typeof PopStateEvent === "function" ? new PopStateEvent("popstate") : new Event("popstate");
		window.dispatchEvent(popEvent);
	}
	const hashIdx = resolved.consolePath.indexOf("#");
	if (hashIdx >= 0 && typeof document !== "undefined") {
		const targetId = resolved.consolePath.slice(hashIdx + 1);
		if (targetId) {
			const targetEl = document.getElementById(targetId);
			targetEl?.scrollIntoView?.();
		}
	}
	if (typeof CustomEvent === "function") {
		window.dispatchEvent(new CustomEvent<ResolvedDesktopDeepLink>(DEEP_LINK_DOM_EVENT, { detail: resolved }));
	}
	return true;
}

type DeepLinkEnvelope = {
	raw: unknown;
	sequence: number | null;
	order: number;
};

function getDeepLinkSequence(raw: unknown): number | null {
	if (typeof raw !== "object" || raw === null) return null;
	const candidate = (raw as { sequence?: unknown }).sequence;
	return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : null;
}

function getDeepLinkIdentity(payload: DesktopDeepLinkPayload): string {
	const query = Object.entries(payload.query).sort(([left], [right]) => left.localeCompare(right));
	return JSON.stringify([payload.action, payload.targetPath, query]);
}

function compareDeepLinkEnvelopes(left: DeepLinkEnvelope, right: DeepLinkEnvelope): number {
	if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) {
		return left.sequence - right.sequence;
	}
	if (left.sequence !== null && right.sequence === null) return -1;
	if (left.sequence === null && right.sequence !== null) return 1;
	return left.order - right.order;
}

/**
 * Subscribes to live `leaf-desktop://deep-link` events first and then drains any queued links
 * from `leaf_desktop_take_pending_deep_links`. Live events are held behind the initial pull so
 * an event that arrives while IPC is pending cannot be overwritten by the older cold-start batch.
 */
export function subscribeDesktopDeepLinks(options: SubscribeDesktopDeepLinksOptions): () => void {
	let cancelled = false;
	let unlisten: (() => void) | null = null;
	let pulled = false;
	let initialDrainPending = false;
	let envelopeOrder = 0;
	let lastDeliveredSequence: number | null = null;
	let bufferedLive: DeepLinkEnvelope[] = [];
	const initialIdentities = new Map<string, number | null>();

	const makeEnvelope = (raw: unknown): DeepLinkEnvelope => ({
		raw,
		sequence: getDeepLinkSequence(raw),
		order: envelopeOrder++,
	});

	const deliverEnvelope = (envelope: DeepLinkEnvelope, deduplicateInitial: boolean) => {
		if (cancelled) return;
		const normalized = normalizeDesktopDeepLink(envelope.raw);
		if (!normalized) return;
		if (envelope.sequence !== null) {
			// Host sequences are process-local and monotonic. This drops duplicate events and
			// protects a newer live navigation from a stale cold-start replay.
			if (lastDeliveredSequence !== null && envelope.sequence <= lastDeliveredSequence) return;
			lastDeliveredSequence = envelope.sequence;
		}
		if (deduplicateInitial) {
			const identity = getDeepLinkIdentity(normalized);
			const previousSequence = initialIdentities.get(identity);
			if (previousSequence !== undefined && (previousSequence === null || envelope.sequence === null || previousSequence === envelope.sequence)) {
				return;
			}
			initialIdentities.set(identity, envelope.sequence);
		}
		options.onDeepLink(resolveDesktopDeepLink(normalized));
	};

	const deliverLive = (raw: unknown) => {
		const envelope = makeEnvelope(raw);
		if (initialDrainPending) {
			bufferedLive.push(envelope);
			return;
		}
		deliverEnvelope(envelope, false);
	};

	const finishInitialDrain = (rawBatch: unknown) => {
		if (cancelled) return;
		const initialBatch = Array.isArray(rawBatch)
			? rawBatch.map((raw) => makeEnvelope(raw)).sort(compareDeepLinkEnvelopes)
			: [];
		for (const envelope of initialBatch) {
			deliverEnvelope(envelope, true);
		}
		// Keep the barrier up while callbacks run. A callback may synchronously emit another
		// event, and that event still belongs after the initial batch.
		for (;;) {
			const liveBatch = bufferedLive.splice(0).sort(compareDeepLinkEnvelopes);
			if (liveBatch.length === 0) break;
			for (const envelope of liveBatch) {
				deliverEnvelope(envelope, true);
			}
		}
		initialDrainPending = false;
		initialIdentities.clear();
	};

	const bridge = options.bridge;
	if (bridge && (bridge.subscribeDeepLinks || bridge.takePendingDeepLinks)) {
		const pullFromBridge = () => {
			if (cancelled || pulled || !bridge.takePendingDeepLinks) return;
			pulled = true;
			initialDrainPending = true;
			void bridge.takePendingDeepLinks().then(finishInitialDrain).catch(() => {
				finishInitialDrain([]);
			});
		};
		if (bridge.subscribeDeepLinks) {
			// Set the barrier before registration. Some bridge implementations call onReady
			// synchronously, and live callbacks can otherwise race the first pull.
			if (bridge.takePendingDeepLinks) initialDrainPending = true;
			unlisten = bridge.subscribeDeepLinks(deliverLive, pullFromBridge);
		} else {
			pullFromBridge();
		}
		return () => {
			cancelled = true;
			const off = unlisten;
			unlisten = null;
			off?.();
		};
	}

	const invokeFn = options.invoke === undefined ? getDefaultTauriInvoke() : options.invoke;
	const listenFn = options.listen === undefined ? getDefaultTauriListen() : options.listen;

	const pullFromInvoke = () => {
		if (cancelled || pulled || !invokeFn) return;
		pulled = true;
		initialDrainPending = true;
		void invokeFn(DEEP_LINK_COMMANDS.takePending).then(finishInitialDrain).catch(() => {
			finishInitialDrain([]);
		});
	};

	if (listenFn) {
		// The listener is installed before the pull, so mark the pending-drain barrier now.
		// This also covers a transport that invokes its callback during registration.
		if (invokeFn) initialDrainPending = true;
		void listenFn(DEEP_LINK_EVENT_CHANNEL, deliverLive)
			.then((off) => {
				if (cancelled) {
					off();
					return;
				}
				unlisten = off;
				pullFromInvoke();
			})
			.catch(() => {
				pullFromInvoke();
			});
	} else {
		pullFromInvoke();
	}

	return () => {
		cancelled = true;
		const off = unlisten;
		unlisten = null;
		off?.();
	};
}

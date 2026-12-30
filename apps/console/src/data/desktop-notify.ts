import { detectNativeDesktopHostBridge } from "@/data/desktop/native-bridge-detect.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { stripMarkdown } from "../core/markdown/ref-core.ts";
import type { WireMessage, WireOwnerRailItem } from "../core/protocol/types.ts";
import { readUi } from "../core/state/ui-prefs.ts";
import { isTurnTerminalAlert } from "./sync-store-normalizers.ts";
import { useOwnerRail } from "./owner-rail.ts";
import { classifyMessageSource, shallowEqual, syncStore, useSyncSlice, type SyncStore } from "./sync-store.ts";

export type DesktopNotifyPermission = "native" | "granted" | "denied" | "default" | "unsupported";
export type DesktopNotifyTarget = { kind: "issue"; issueId: string } | { kind: "main" };

const normPerm = (p: string | undefined): DesktopNotifyPermission => (p === "granted" || p === "denied" || p === "default" ? p : "default");

export const getDesktopNotifyPermission = (): DesktopNotifyPermission => detectNativeDesktopHostBridge()?.sendNotification ? "native" : typeof Notification === "function" ? normPerm(Notification.permission) : "unsupported";
export async function requestDesktopNotifyPermission(): Promise<DesktopNotifyPermission> {
	const current = getDesktopNotifyPermission();
	if (current !== "default") return current;
	try { return normPerm(await Notification.requestPermission()); } catch { return getDesktopNotifyPermission(); }
}
export function sendDesktopNotification(title: string, body: string, opts: { decisionCount?: number; tag?: string; target?: DesktopNotifyTarget; onClick?: () => void; onError?: () => void } = {}): Notification | null {
	if (readUi("desktopNotifyHidePreview")) {
		title = "Leaf Agent";
		body = opts.decisionCount ? `有 ${opts.decisionCount} 项待你拍板的事项` : "后台任务有新进展";
	}
	const send = detectNativeDesktopHostBridge()?.sendNotification, { target } = opts;
	if (send) {
		void send(title, body, target?.kind === "issue" ? target.issueId : target?.kind).catch(() => opts.onError?.());
		return null;
	}
	if (typeof Notification !== "function" || Notification.permission !== "granted") { opts.onError?.(); return null; }
	try {
		const n = new Notification(title, { body, ...(opts.tag ? { tag: opts.tag } : {}) });
		n.onclick = () => { try { window.focus(); } catch { /* ignore */ } opts.onClick?.(); try { n.close(); } catch { /* ignore */ } };
		if (opts.onError) n.onerror = () => opts.onError?.();
		return n;
	} catch { opts.onError?.(); return null; }
}

function isSevereAlert(msg: WireMessage): boolean {
	if (msg.seenAt || msg.pending) return false;
	if (isTurnTerminalAlert(msg)) return true;
	const src = classifyMessageSource(msg);
	return src.isSystemNotice && (src.tone === "danger" || msg.kind === "alert" || msg.kind === "system_alert" || msg.meta?.alert === true);
}
const isMainDelivery = (msg: WireMessage): boolean =>
	!msg.issueId && (!msg.threadId || msg.threadId === "main") && msg.role !== "user" && msg.role !== "system" &&
	!msg.pending && msg.signal !== "quiet" && !msg.seenAt && !classifyMessageSource(msg).isSystemNotice;
const previewOf = (text: string | undefined, fallback: string): string => {
	const p = text ? stripMarkdown(text).replace(/\s+/g, " ").trim() : "";
	return p ? (p.length > 80 ? `${p.slice(0, 79)}…` : p) : fallback;
};

type Candidate = { title: string; body: string; tag: string; target: DesktopNotifyTarget };
type Snapshot = { dbEpoch?: string; pending?: Map<string, WireOwnerRailItem>; errors: Set<string>; arrivalSeq: number };
function syncNativeBadge(count: number) {
	void detectNativeDesktopHostBridge()?.setUnreadCount?.(count).catch(() => {});
}
function isNewDelivery(item: WireOwnerRailItem, previous?: WireOwnerRailItem) {
	if (item.attentionKind !== "unread" || (!previous && item.manualUnread)) return false;
	return item.latestVisibleSeq > Math.max(previous?.latestVisibleSeq ?? 0, item.lastReadSeq)
		|| (item.hasUnreadDeliverable && !previous?.hasUnreadDeliverable);
}
const inBackground = () => typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden" || !document.hasFocus());

export function useDesktopAlerts({ enabled = true, store = syncStore, onNavigate }: { enabled?: boolean; store?: SyncStore; onNavigate?: (target: DesktopNotifyTarget) => void } = {}): void {
	const errorActors = useSyncSlice((s) => s.getActors().filter((a) => a.kind !== "user" && a.kind !== "system" && a.status === "error"), shallowEqual, store, store.subscribeActors);
	const arrivalSeq = useSyncSlice((s) => s.getArrivalSeq(), Object.is, store, store.subscribeMessages);
	const ownerRail = useOwnerRail(store, { enabled });
	const pending = useMemo(() => ownerRail ? new Map(ownerRail.pending.map(it => [it.id, it])) : undefined, [ownerRail]);
	const hydrateGen = useSyncSlice((s) => s.getHydrateGen(), Object.is, store), [unseenBgCount, setUnseenBgCount] = useState(0);
	const onNavigateRef = useRef(onNavigate); onNavigateRef.current = onNavigate;
	const baseTitleRef = useRef<string | null>(null), snapRef = useRef<Snapshot | null>(null);
	const badgeCount = (ownerRail?.counts.pending ?? 0) + errorActors.length + unseenBgCount;

	useEffect(() => {
		if (typeof document === "undefined") return;
		if (baseTitleRef.current === null) baseTitleRef.current = document.title;
		const base = baseTitleRef.current, display = base.replace(/^\(\d+\+?\)\s*/, "").trim() || "Leaf";
		document.title = enabled && badgeCount > 0 ? `(${badgeCount > 99 ? "99+" : badgeCount}) ${display}` : base;
		syncNativeBadge(enabled ? badgeCount : 0);
	}, [enabled, badgeCount]);
	useEffect(() => () => {
		if (typeof document !== "undefined" && baseTitleRef.current !== null) document.title = baseTitleRef.current;
		syncNativeBadge(0);
	}, []);
	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVis = () => { if (!inBackground()) setUnseenBgCount(0); }, bridge = detectNativeDesktopHostBridge();
		const unsubscribe = bridge?.subscribe?.((event) => {
			if (event.type !== "notification_click" && event.type !== "open_issue") return;
			if (!document.hasFocus()) void bridge.focusMainWindow?.().catch(() => {});
			onNavigateRef.current?.(event.target === "main" ? { kind: "main" } : { kind: "issue", issueId: event.target });
		});
		document.addEventListener("visibilitychange", onVis); window.addEventListener("focus", onVis);
		return () => { unsubscribe?.(); document.removeEventListener("visibilitychange", onVis); window.removeEventListener("focus", onVis); };
	}, []);

	useEffect(() => {
		const prev = snapRef.current;
		if (!enabled || !store.epoch) { snapRef.current = null; setUnseenBgCount(0); return; }
		const changed = prev?.dbEpoch && store.dbEpoch && prev.dbEpoch !== store.dbEpoch;
		snapRef.current = { dbEpoch: store.dbEpoch, pending: pending ?? (changed ? undefined : prev?.pending), errors: new Set(errorActors.map((a) => a.id)), arrivalSeq };
		if (changed) setUnseenBgCount(0);
		if (!prev || changed || !inBackground()) return;
		const arrived = store.readArrivalsSince(prev.arrivalSeq).filter((m) => !store.isHistoryMessage(m.id));
		const newAlerts = arrived.filter(isSevereAlert), newDeliveries = arrived.filter(isMainDelivery);
		if (newAlerts.length + newDeliveries.length > 0) setUnseenBgCount((c) => c + newAlerts.length + newDeliveries.length);
		// Always advance the baseline and passive counts, even when banners are off.
		if (!readUi("desktopNotify")) return;
		const all = readUi("desktopNotifyLevel") === "all";
		const decisions: WireOwnerRailItem[] = [], deliveries: WireOwnerRailItem[] = [];
		if (pending && prev.pending && pending !== prev.pending) {
			for (const item of pending.values()) {
				const before = prev.pending.get(item.id);
				if (item.attentionKind === "needs_reply" && before?.attentionKind !== "needs_reply") decisions.push(item);
				else if (all && isNewDelivery(item, before)) deliveries.push(item);
			}
		}
		const list: Candidate[] = [], seenIssues = new Set<string>();
		function push(title: string, body: string, tag: string, issueId?: string | null) {
			if (issueId && seenIssues.has(issueId)) return;
			if (issueId) seenIssues.add(issueId);
			list.push({ title, body, tag, target: issueId ? { kind: "issue", issueId } : { kind: "main" } });
		}
		// A masked decision summary must open a decision, even in a mixed batch.
		for (const i of decisions) push(`需要你拍板 · ${i.id}`, previewOf(i.title, "有新的工单等待拍板"), `leaf:issue:${i.id}`, i.id);
		for (const a of errorActors) {
			if (prev.errors.has(a.id)) continue;
			const text = a.statusLine ? `${a.name}：${a.statusLine}` : `${a.name} 遇到异常已停止`;
			push("后台任务异常停摆", previewOf(text, "后台任务遇到异常"), `leaf:error:${a.id}`, a.issueId ?? a.issue_id);
		}
		for (const m of newAlerts) push("后台任务异常告警", previewOf(m.text, "后台任务出现异常，请查看"), `leaf:alert:${m.issueId || "main"}`, m.issueId);
		for (const i of deliveries) push("Leaf 有新回复", previewOf(i.title, "后台任务有新进展"), `leaf:issue:${i.id}`, i.id);
		const latestReply = all && newDeliveries.at(-1);
		if (latestReply) push("Leaf 有新回复", previewOf(latestReply.text, "主对话收到新的结果交付"), "leaf:main");
		const top = list[0];
		if (!top) return;
		sendDesktopNotification(top.title, list.length > 1 ? `${top.body}（另有 ${list.length - 1} 项待处理）` : top.body, {
			decisionCount: decisions.length, tag: top.tag, target: top.target, onClick: () => onNavigateRef.current?.(top.target),
		});
	}, [enabled, hydrateGen, pending, errorActors, arrivalSeq, store]);
}

export function DesktopAlertsMount({ onNavigate }: { onNavigate?: (target: DesktopNotifyTarget) => void }) {
	useDesktopAlerts({ enabled: true, onNavigate });
	return null;
}

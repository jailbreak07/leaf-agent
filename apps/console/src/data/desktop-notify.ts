import { detectNativeDesktopHostBridge } from "@/data/desktop/native-bridge-detect.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { stripMarkdown } from "../core/markdown/ref-core.ts";
import type { WireMessage } from "../core/protocol/types.ts";
import { readUi } from "../core/state/ui-prefs.ts";
import { useOwnerRail } from "./owner-rail.ts";
import { classifyMessageSource, shallowEqual, syncStore, useSyncSlice, type SyncStore } from "./sync-store.ts";

export type DesktopNotifyPermission = "native" | "granted" | "denied" | "default" | "unsupported";
export type DesktopNotifyTarget = { kind: "issue"; issueId: string } | { kind: "main" };

const SEVERE_EVENTS = new Set(["runner.runtime.halted_fatal", "runner.engine.halted_fatal", "runner.runtime.auth_required", "turn.retry_exhausted"]);
const normPerm = (p: string | undefined): DesktopNotifyPermission => (p === "granted" || p === "denied" || p === "default" ? p : "default");

export const getDesktopNotifyPermission = (): DesktopNotifyPermission => detectNativeDesktopHostBridge()?.sendNotification ? "native" : typeof Notification === "function" ? normPerm(Notification.permission) : "unsupported";
export async function requestDesktopNotifyPermission(): Promise<DesktopNotifyPermission> {
	const current = getDesktopNotifyPermission();
	if (current !== "default") return current;
	try { return normPerm(await Notification.requestPermission()); } catch { return getDesktopNotifyPermission(); }
}
export function sendDesktopNotification(title: string, body: string, opts: { tag?: string; target?: DesktopNotifyTarget; onClick?: () => void; onError?: () => void } = {}): Notification | null {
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
	const ev = typeof msg.meta?.event === "string" ? msg.meta.event.trim().toLowerCase() : "";
	const kind = typeof msg.kind === "string" ? msg.kind.trim().toLowerCase() : "";
	if (kind === "engine_halt_alert" || SEVERE_EVENTS.has(ev)) return true;
	const src = classifyMessageSource(msg);
	return src.isSystemNotice && src.tone === "danger";
}
const isMainDelivery = (msg: WireMessage): boolean =>
	!msg.issueId && (!msg.threadId || msg.threadId === "main") && msg.role !== "user" && msg.role !== "system" &&
	!msg.pending && msg.signal !== "quiet" && !msg.seenAt && !classifyMessageSource(msg).isSystemNotice;
const previewOf = (text: string | undefined, fallback: string): string => {
	const p = text ? stripMarkdown(text).replace(/\s+/g, " ").trim() : "";
	return p ? (p.length > 80 ? `${p.slice(0, 79)}…` : p) : fallback;
};

type Candidate = { title: string; body: string; tag: string; target: DesktopNotifyTarget };
type Snapshot = { dbEpoch?: string; decisionsReady: boolean; decisions: Set<string>; errors: Set<string>; arrivalSeq: number };
const inBackground = () => typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden" || !document.hasFocus());

export function useDesktopAlerts({ enabled = true, store = syncStore, onNavigate }: { enabled?: boolean; store?: SyncStore; onNavigate?: (target: DesktopNotifyTarget) => void } = {}): void {
	const errorActors = useSyncSlice((s) => s.getActors().filter((a) => a.kind !== "user" && a.kind !== "system" && a.status === "error"), shallowEqual, store, store.subscribeActors);
	const arrivalSeq = useSyncSlice((s) => s.getArrivalSeq(), Object.is, store, store.subscribeMessages);
	const ownerRail = useOwnerRail(store, { enabled }), railReady = ownerRail !== null;
	const actionIssues = useMemo(() => (ownerRail ? ownerRail.pending.filter((it) => it.attentionKind === "needs_reply").map((it) => ({ id: it.id, title: it.title })) : []), [ownerRail]);
	const hydrateGen = useSyncSlice((s) => s.getHydrateGen(), Object.is, store), [unseenBgCount, setUnseenBgCount] = useState(0);
	const onNavigateRef = useRef(onNavigate); onNavigateRef.current = onNavigate;
	const baseTitleRef = useRef<string | null>(null), snapRef = useRef<Snapshot | null>(null);
	const badgeCount = (ownerRail?.counts.pending ?? 0) + errorActors.length + unseenBgCount;

	useEffect(() => {
		if (typeof document === "undefined") return;
		if (baseTitleRef.current === null) baseTitleRef.current = document.title;
		const base = baseTitleRef.current, display = base.replace(/^\(\d+\+?\)\s*/, "").trim() || "Leaf";
		document.title = enabled && badgeCount > 0 ? `(${badgeCount > 99 ? "99+" : badgeCount}) ${display}` : base;
	}, [enabled, badgeCount]);
	useEffect(() => () => { if (typeof document !== "undefined" && baseTitleRef.current !== null) document.title = baseTitleRef.current; }, []);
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
		const nextDecisions = railReady || !prev ? new Set(actionIssues.map((i) => i.id)) : prev.decisions;
		snapRef.current = { dbEpoch: store.dbEpoch, decisionsReady: railReady || !!prev?.decisionsReady, decisions: nextDecisions, errors: new Set(errorActors.map((a) => a.id)), arrivalSeq };
		if (!prev || (prev.dbEpoch && store.dbEpoch && prev.dbEpoch !== store.dbEpoch) || !inBackground()) return;
		const arrived = store.readArrivalsSince(prev.arrivalSeq).filter((m) => !store.isHistoryMessage(m.id));
		const newErrors = errorActors.filter((a) => !prev.errors.has(a.id)), newAlerts = arrived.filter(isSevereAlert);
		const newDecisions = railReady && prev.decisionsReady ? actionIssues.filter((i) => !prev.decisions.has(i.id)) : [], newDeliveries = arrived.filter(isMainDelivery);
		if (newAlerts.length + newDeliveries.length > 0) setUnseenBgCount((c) => c + newAlerts.length + newDeliveries.length);
		const list: Candidate[] = [], seenIssues = new Set<string>(), push = (c: Candidate, issueId?: string | null) => { if (issueId) seenIssues.add(issueId); list.push(c); };
		for (const a of newErrors) { const iid = a.issueId ?? a.issue_id ?? undefined; push({ title: "后台任务异常停摆", body: previewOf(a.statusLine ? `${a.name}：${a.statusLine}` : `${a.name} 遇到异常已停止`, "后台任务遇到异常"), tag: `leaf:error:${a.id}`, target: iid ? { kind: "issue", issueId: iid } : { kind: "main" } }, iid); }
		for (const m of newAlerts) push({ title: "后台任务异常告警", body: previewOf(m.text, "后台任务出现异常，请查看"), tag: `leaf:alert:${m.issueId || "main"}`, target: m.issueId ? { kind: "issue", issueId: m.issueId } : { kind: "main" } }, m.issueId);
		for (const i of newDecisions) if (!seenIssues.has(i.id)) push({ title: `需要你拍板 · ${i.id}`, body: previewOf(i.title, "有新的工单等待拍板"), tag: `leaf:issue:${i.id}`, target: { kind: "issue", issueId: i.id } }, i.id);
		if (newDeliveries.length > 0) push({ title: "Leaf 有新回复", body: previewOf(newDeliveries[newDeliveries.length - 1]!.text, "主对话收到新的结果交付"), tag: "leaf:main", target: { kind: "main" } });
		if (list.length === 0 || !readUi("desktopNotify")) return;
		const top = list[0]!;
		sendDesktopNotification(top.title, list.length > 1 ? `${top.body}（另有 ${list.length - 1} 项待处理）` : top.body, { tag: top.tag, target: top.target, onClick: () => onNavigateRef.current?.(top.target) });
	}, [enabled, hydrateGen, railReady, actionIssues, errorActors, arrivalSeq, store]);
}

export function DesktopAlertsMount({ onNavigate }: { onNavigate?: (target: DesktopNotifyTarget) => void }) {
	useDesktopAlerts({ enabled: true, onNavigate });
	return null;
}

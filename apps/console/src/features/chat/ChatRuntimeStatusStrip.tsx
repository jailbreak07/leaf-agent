import type { WireActor, WireActorRuntimeState, WireMessage } from "@/core/protocol/types.ts";
import { isAuthRequiredHoldReason, isInternalActorId, isTransientRuntimeReason, resolveActorPauseState, runtimeReasonCopy } from "@/core/state/actor-label.ts";
import { isTurnTerminalAlert } from "@/data/sync-store-normalizers.ts";
import { PortalPopover } from "@/ui/primitives/Tooltip.tsx";
import { ContextualHint } from "@/ui/ContextualHint.tsx";
import { showToast } from "@/ui/feedback/Toast.tsx";
import { lazyWithReload } from "@/ui/lazy-with-reload.ts";
import { AlertTriangle, Clock, KeyRound, PauseCircle, RefreshCw, Settings, ShieldCheck } from "lucide-react";
import { Suspense, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

export const ChatRuntimeReauth = lazyWithReload(() => import("./ChatRuntimeReauth.tsx"));

export interface ChatRuntimeStatusStripProps {
	disconnected?: boolean; blockHints?: boolean; offline?: ReactNode; slow?: ReactNode[]; worker?: ReactNode;
	undo?: ReactNode; queued?: ReactNode; suggestion?: ReactNode; hints?: ReactNode;
	actor: WireActor | null; allActors: readonly WireActor[]; activeIssueId: string | null; issueWorkerRunning?: boolean;
	messages: readonly WireMessage[]; awaitingReplySince: number | null; centered?: boolean; runtimeMode?: string | null;
	suppressQueued?: boolean;
	fetchImpl?: typeof fetch; onOpenSettings?: () => void; onAuthRecovered?: () => void;
}
const TERMINAL_ACTOR_STATUS = new Set(["exited", "killed", "closed"]), EXPIRED_GRACE_MS = 5_000;
const AUTH_CLI_MAP: Record<string, string> = { agy: "Antigravity", antigravity: "Antigravity", codex: "Codex", claude: "Claude", devin: "Devin", opencode: "OpenCode", kimi: "Kimi Code", pi: "Pi CLI" };
const formatCountdown = (retryAt: number, now: number): string => { const r = Math.ceil((retryAt - now) / 1000); return r <= 0 ? "即将重试" : r < 60 ? `${r}s 后自动重试` : `${Math.floor(r / 60)}m${r % 60 ? `${r % 60}s` : ""} 后自动重试`; };
const summarizeReason = (reason: string | null | undefined): string | null => {
	const clean = reason?.replace(/^\[[^\]]+\]\s*/, "").replace(/^provider_error:\s*/i, "").trim();
	if (!clean || isInternalActorId(clean) || /^(?:user|all_cooldown|all_at_capacity|retrying|cooldown|at_capacity)$/i.test(clean) || /all api key slots exhausted/i.test(clean)) return null;
	return clean.length > 72 ? `${clean.slice(0, 71)}…` : clean;
};
const classifyUpstreamTransient = (raw: string | null | undefined): { transient: boolean; detail: string | null } => {
	const clean = raw?.trim().replace(/^\[[^\]]+\]\s*/, "").trim();
	if (!clean || /\b(?:429|rate[_ -]?limit(?:ed)?|quota|too[_ -]?many[_ -]?requests|all_cooldown|resource[_ -]?exhausted)\b/i.test(clean)) return { transient: false, detail: null };
	const http5xx = /(?:upstream_http_|HTTP\s+|\bstatus[=:\s]+)(5\d\d)\b/i.exec(clean);
	if (http5xx) return { transient: true, detail: `HTTP ${http5xx[1]}` };
	if (/upstream_network_error|stream\s+truncated|socket\s+hang\s+up|econn(?:reset|refused|aborted)|etimedout|fetch\s+failed|network\s+error|premature\s+close|broken\s+pipe/i.test(clean)) return { transient: true, detail: "连接中断" };
	return isTransientRuntimeReason(clean) ? { transient: true, detail: null } : { transient: false, detail: null };
};
const isActionableCooldownReason = (raw: string | null | undefined): boolean => {
	const clean = raw?.trim().replace(/^\[[^\]]+\]\s*/, "").trim();
	if (!clean) return true;
	if (classifyUpstreamTransient(clean).transient) return false;
	if (runtimeReasonCopy(clean)) return true;
	return /\b(?:too[_ -]?many[_ -]?requests|resource[_ -]?exhausted|overloaded|permission[_ -]?denied|forbidden)\b/i.test(clean);
};
const isUndrainedOwner = (m: WireMessage): boolean => m.role === "user" && !m.pending && Boolean(m.receipt?.deliveredAt && !m.receipt.failed && !m.receipt.readAt && !m.receipt.repliedAt);
const countQueuedRunningOwner = (messages: readonly WireMessage[]): number => {
	let n = 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const m = messages[i]!; if (isTurnTerminalAlert(m)) break; if (m.role === "system") continue; if (m.role !== "user") break;
		if (isUndrainedOwner(m) && !m.receipt?.wokenAt) n += 1;
	}
	return n;
};

function StatusSlot({ entries, hints, blocked }: { entries: ReactNode[]; hints?: ReactNode; blocked?: boolean }) {
	const anchor = useRef<HTMLButtonElement>(null), [open, setOpen] = useState(false);
	const [first, ...more] = entries.filter(Boolean);
	useEffect(() => { if (!more.length) setOpen(false); }, [more.length]);
	return <>
		{blocked ? <ContextualHint kind="blocked" /> : !first && hints}
		{first && <div data-chat-status-slot="" className="mb-1.5 flex min-h-7 shrink-0 items-center gap-1">
			<div className="min-w-0 flex-1">{first}</div>
			{more.length > 0 && <>
				<button type="button" ref={anchor} aria-expanded={open} aria-haspopup="dialog" data-chat-status-more="" onClick={() => setOpen(!open)}
					className="h-7 shrink-0 rounded-pill bg-well px-2 text-caption text-muted hover:bg-hover hover:text-ink">+{more.length}</button>
				<PortalPopover open={open} anchorRef={anchor} placement="top-start" estWidth={400} onClose={() => setOpen(false)}
					className="z-50 grid max-h-[50dvh] w-[400px] max-w-[calc(100vw-16px)] grid-cols-1 gap-2 overflow-auto rounded-lg border border-rule bg-sheet p-2 shadow-menu">
					{more.map((item, i) => <div key={i}>{item}</div>)}
				</PortalPopover>
			</>}
		</div>}
	</>;
}

export function ChatRuntimeStatusStrip({ disconnected, blockHints, offline, undo, queued, suggestion, hints, slow = [], worker,
	actor, allActors, activeIssueId, issueWorkerRunning = false, messages, awaitingReplySince, centered = false, runtimeMode, suppressQueued = false, fetchImpl, onOpenSettings, onAuthRecovered }: ChatRuntimeStatusStripProps) {
	const [now, setNow] = useState(() => Date.now()), [login, setLogin] = useState<{ actor: WireActor; reason?: string | null; runtimeMode?: string | null; fallbackModel?: string | null } | null>(null);
	const [inlineErr, setInlineErr] = useState<{ msg: string; n: number } | null>(null), [recovered, setRecovered] = useState<"pending" | "visible" | null>(null), pauseState = useMemo(() => resolveActorPauseState(actor), [actor]);
	const relevantWorker = (candidate: WireActor): boolean => {
		if (candidate.kind !== "worker") return false;
		if (!activeIssueId) return true;
		if ((candidate.issueId ?? candidate.issue_id) === activeIssueId) return true;
		let parentId = candidate.parentId ?? null;
		for (let depth = 0; parentId && depth < 32; depth++) {
			const parent = allActors.find((a) => a.id === parentId);
			if (!parent) break;
			if ((parent.issueId ?? parent.issue_id) === activeIssueId) return true;
			parentId = parent.parentId ?? null;
		}
		return false;
	};
	const blockedWorker = useMemo(() => allActors.find((a) => a.id !== actor?.id && relevantWorker(a) && resolveActorPauseState(a).authRequired), [activeIssueId, actor, allActors]);
	const isVisibleCooldownOrQueue = (rt: WireActorRuntimeState | null | undefined): rt is WireActorRuntimeState =>
		Boolean(rt && (rt.kind === "at_capacity" || (rt.kind === "cooldown" && isActionableCooldownReason(rt.reason))));
	const cooldownWorker = useMemo(() => {
		if (!activeIssueId || pauseState.paused || actor?.status === "running") return null;
		return allActors.find((a) => a.id !== actor?.id && relevantWorker(a) && isVisibleCooldownOrQueue(a.runtimeState));
	}, [activeIssueId, actor, allActors, pauseState.paused]);
	const liveState = useMemo<WireActorRuntimeState | null>(() => {
		if (blockedWorker) return { kind: "held", reason: resolveActorPauseState(blockedWorker).reason, updatedAt: blockedWorker.updatedAt ?? now };
		if (actor && TERMINAL_ACTOR_STATUS.has(actor.status)) return null;
		if (actor?.status === "running") {
			// A shared coordinator's inbox can also contain unrelated issues.
			const rt = actor.runtimeState, ownQueue = !activeIssueId || (actor.issueId ?? actor.issue_id) === activeIssueId;
			const queuedCount = countQueuedRunningOwner(messages) || (ownQueue && rt?.kind === "queued" ? (rt.pendingInboxCount ?? 0) : 0);
			return queuedCount > 0 ? { kind: "queued", pendingInboxCount: queuedCount, updatedAt: rt?.updatedAt ?? now } : null;
		}
		if (pauseState.paused) return actor?.runtimeState?.kind === "held" ? actor.runtimeState : { kind: "held", reason: pauseState.reason, updatedAt: actor?.updatedAt ?? now };
		if (cooldownWorker?.runtimeState) return cooldownWorker.runtimeState;
		// The live row shows delegated work. Hide the idle coordinator's unrelated cooldown.
		if (issueWorkerRunning && awaitingReplySince === null) return null;
		const rt = actor?.runtimeState ?? null;
		return isVisibleCooldownOrQueue(rt) && (!rt.retryAt || rt.retryAt + EXPIRED_GRACE_MS > now || (rt.pendingInboxCount ?? 0) > 0 || awaitingReplySince !== null) ? rt : null;
	}, [actor, activeIssueId, blockedWorker, cooldownWorker, issueWorkerRunning, messages, awaitingReplySince, now, pauseState]);
	const retryAt = liveState?.retryAt ?? null;
	useEffect(() => {
		if (!retryAt || retryAt <= Date.now()) return;
		let t: ReturnType<typeof setTimeout> | null = null;
		const tick = () => { const n = Date.now(); setNow(n); if (n <= retryAt + EXPIRED_GRACE_MS) t = setTimeout(tick, 1_000); };
		setNow(Date.now()); t = setTimeout(tick, 1_000);
		return () => { if (t) clearTimeout(t); };
	}, [retryAt]);
	const heldActor = pauseState.paused ? actor : blockedWorker;
	useEffect(() => { setRecovered(null); setInlineErr(null); setLogin(null); }, [activeIssueId, actor?.id]);
	useEffect(() => {
		if (recovered !== "visible") return;
		const timer = setTimeout(() => setRecovered(null), 4_000);
		return () => clearTimeout(timer);
	}, [recovered]);
	const handleInlineReauth = () => {
		if (heldActor) setLogin({ actor: heldActor, reason: liveState?.reason, runtimeMode, fallbackModel: actor?.model });
	};
	const visibleLiveState = disconnected || suppressQueued && liveState?.kind === "queued" ? null : liveState;
	const boxWidth = centered ? "mx-auto w-full max-w-[768px]" : "w-full", isWarn = liveState ? (liveState.kind === "cooldown" || liveState.kind === "at_capacity" || liveState.kind === "retrying" || liveState.kind === "held") : false;
	const countdown = liveState?.retryAt ? formatCountdown(liveState.retryAt, now) : null, attemptTag = liveState?.attempt ? `(${liveState.attempt}${liveState.maxAttempts ? `/${liveState.maxAttempts}` : ""})` : "";
	const denied = liveState?.kind === "held" && /^cli_not_authorized(?::([a-z-]+))?$/.exec(liveState.reason ?? "");
	const isAuthHeld = Boolean(!denied && liveState?.kind === "held" && (pauseState.authRequired || blockedWorker || isAuthRequiredHoldReason(liveState.reason)));
	const upstream = liveState && (liveState.kind === "cooldown" || liveState.kind === "retrying") ? classifyUpstreamTransient(liveState.reason) : { transient: false, detail: null };
	const failure = !denied && !isAuthHeld && !upstream.transient ? runtimeReasonCopy(visibleLiveState?.reason) : null;
	const reason = denied ? "请在设置中勾选工具并保存，消息会自动继续处理" : visibleLiveState ? (isAuthHeld ? null : upstream.transient ? upstream.detail : failure?.reason ?? summarizeReason(visibleLiveState.reason)) : null;
	const label = !visibleLiveState ? "" : denied ? `未授权使用 ${(denied[1] === "claude" ? "Claude Code" : AUTH_CLI_MAP[denied[1] ?? ""]) ?? "本机编码工具"}` : upstream.transient ? `上游服务暂时异常，正在重试${attemptTag}${countdown ? ` · ${countdown}` : "…"}`
		: visibleLiveState.kind === "cooldown" ? `限流冷却中${attemptTag}${countdown ? ` · ${countdown}` : ""}`
		: visibleLiveState.kind === "at_capacity" ? `正在排队${countdown ? ` · ${countdown}` : "…"}`
		: visibleLiveState.kind === "retrying" ? `正在重试${attemptTag}${countdown ? ` · ${countdown}` : "…"}`
		: visibleLiveState.kind === "held" ? (isAuthHeld ? "当前命令行工具登录已过期，重新登录后将自动继续刚才的对话。" : "会话已暂停")
		: ((visibleLiveState.pendingInboxCount ?? 1) > 1 ? `${visibleLiveState.pendingInboxCount} 条消息已排队，当前回合结束后处理` : "已排队，当前回合结束后处理");
	const Icon = upstream.transient ? RefreshCw : visibleLiveState?.kind === "cooldown" ? AlertTriangle : visibleLiveState?.kind === "retrying" ? RefreshCw : visibleLiveState?.kind === "held" ? PauseCircle : Clock;
	const showSettings = Boolean(onOpenSettings && visibleLiveState && (visibleLiveState.kind === "cooldown" || visibleLiveState.kind === "at_capacity" || upstream.transient || isAuthHeld || denied || failure));
	const runtime = !disconnected && (recovered ?
			<div role="status" data-chat-auth-recovered="" className={`${boxWidth} flex h-7 items-center gap-2 rounded-md border border-ok-edge bg-ok-surface/80 px-3 text-caption text-ok-ink`}>
				<ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
				<span className="min-w-0 flex-1 truncate font-medium">登录已恢复，正在继续刚才的任务</span>
			</div> : visibleLiveState &&
			<div role="status" data-chat-runtime-status={visibleLiveState.kind} data-chat-auth-recovery={isAuthHeld ? "true" : undefined} data-chat-runtime-centered={centered ? "true" : "false"} data-retry-at={visibleLiveState.retryAt ? String(visibleLiveState.retryAt) : undefined}
				className={`${boxWidth} flex h-7 min-w-0 items-center gap-1.5 overflow-hidden rounded-md border px-2 text-caption ${isWarn ? "border-warn-edge bg-warn-surface/70 text-warn-ink" : "border-card-edge bg-well/80 text-muted"}`}>
				<Icon className="size-3.5 shrink-0" aria-hidden="true" />
				<span title={[label, reason].filter(Boolean).join(" · ")} className="min-w-0 flex-1 truncate num-tabular"><span className="font-medium">{label}</span>{reason && <span className="opacity-80"> · {reason}</span>}</span>
				{isAuthHeld &&
					<button
						type="button" data-chat-inline-reauth="" disabled={Boolean(login)} onClick={() => void handleInlineReauth()}
						className="inline-flex shrink-0 items-center gap-1 rounded-[6px] bg-sig px-2.5 py-0.5 text-[11.5px] font-medium text-sig-ink transition-opacity hover:opacity-90 disabled:opacity-60">
						<KeyRound className="size-3" aria-hidden="true" /><span>{login ? "正在准备…" : "重新登录"}</span>
					</button>}
				{showSettings &&
					<button
						type="button" data-runtime-open-settings="" onClick={onOpenSettings}
						className="inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-warn-edge bg-sheet px-2 py-0.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-hover">
						<Settings className="size-3" aria-hidden="true" /><span>{denied ? "前往设置" : isAuthHeld ? "更换工具" : failure?.action ?? "更换工具"}</span>
					</button>}
				{inlineErr && <p key={inlineErr.n} role="alert" data-chat-auth-recovery-error="" data-error-attempt={inlineErr.n} className="sr-only">{inlineErr.msg}{inlineErr.n > 1 ? `（第 ${inlineErr.n} 次）` : ""}</p>}
			</div>);
	return <>
		<StatusSlot key={activeIssueId} entries={[offline, runtime, undo, ...slow, queued, worker, suggestion]} hints={hints}
			blocked={Boolean(blockHints || disconnected || slow.length || recovered || isWarn)} />
		{login && <Suspense fallback={null}>
			<ChatRuntimeReauth {...login} fetchImpl={fetchImpl} onClose={() => { setLogin(null); setRecovered((state) => state === "pending" ? "visible" : state); }}
				onRecovered={() => { setInlineErr(null); setRecovered("pending"); onAuthRecovered?.(); }}
				onError={(msg) => {
					setLogin(null);
					setInlineErr((prev) => ({ msg, n: prev?.msg === msg ? prev.n + 1 : 1 }));
					showToast({ message: msg, tone: "danger" });
				}} />
		</Suspense>}
	</>;
}

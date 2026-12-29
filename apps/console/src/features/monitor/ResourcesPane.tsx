import type { WireActor } from "@/core/protocol/types.ts";
import { formatLocalTime } from "@/core/state/relative-time.ts";
import { BG_LIFECYCLE_ITEMS, collaborationStatus, needsActorAttention, describeActorContext, findActorPrimaryIssue, formatActorStatus, isRootActor } from "@/core/state/actor-label.ts";
import { errorMessage, isAbortError, toggleSetItem } from "@/core/state/utils.ts";
import { apiFetch } from "@/data/api.ts";
import { stopOrInterruptActor } from "@/data/live-lane.ts";
import { syncStore, useActorsMap, useIssuesVersion, type SyncStore } from "@/data/sync-store.ts";
import { Badge, type BadgeTone } from "@/ui/primitives/Badge.tsx";
import { Button } from "@/ui/primitives/Button.tsx";
import { useLocalToday } from "@/ui/view-memory.ts";
import { ChevronRight, Cpu, RefreshCw, Server, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

interface Metric<T = number> { value: T | null; unit: string; source: string; window: string; limit: number | null; }
interface ResourcesPayload {
	sampledAt: number; cached?: boolean;
	verdict: { level: "ok" | "busy" | "lagging"; label: "正常" | "偏忙" | "卡顿"; culprit: string | null };
	blocks: {
		host: { hostname: string; cpuCores: number; cpuLoad1m: Metric; cpuPct: Metric; ramUsedGb: Metric; ramPct: Metric; diskUsedGb: Metric; diskPct: Metric; diskDailyNetGrowthGb: Metric; diskEstDaysRemaining: Metric; stateDbMb: Metric };
		services: { totalRssMb: Metric; totalCpuPct: Metric; totalPids: Metric; items: Array<{ name: string; rssMb: Metric; cpuPct: Metric; pidCount: Metric }> };
		ci: { mainSha: Metric<string>; mainCommitAgeMin: Metric; openWorktrees: Metric; mergesPerHour: Metric; queueDepth: Metric };
		eventLoop: { gatewayP95Ms: Metric; gatewayMaxMs: Metric; gatewayStallCount: Metric; kernelP95Ms: Metric; kernelMaxMs: Metric; kernelStallCount: Metric };
		projects: { activeWorkers: Metric; runningWorkers: Metric; items: Array<{ id: string; name: string; kind?: string; projectId?: string | null; status: string; runningDurationSec: Metric; tokensPerMin: Metric; rssMb: Metric; cpuPct: Metric }> };
	};
}

const POLL_MS = 10_000;
const TONE: Record<ResourcesPayload["verdict"]["level"], BadgeTone> = { ok: "ok", busy: "warn", lagging: "danger" };
const BOX: Record<ResourcesPayload["verdict"]["level"], string> = { ok: "border-ok-edge bg-ok-surface/70 text-ok-ink", busy: "border-warn-edge bg-warn-surface/80 text-warn-ink", lagging: "border-danger-edge bg-danger-surface/80 text-danger-ink" };
const finNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const fmt = (m: Metric<number | string> | undefined, suffix?: string) => {
	if (!m || m.value === null || m.value === undefined) return "—";
	if (typeof m.value === "number" && !Number.isFinite(m.value)) return "—";
	if (typeof m.value === "string" && !m.value.trim()) return "—";
	return `${m.value}${suffix ?? (m.unit && m.unit !== "sha" ? ` ${m.unit}` : "")}`;
};
const fmtDuration = (m: Metric | undefined) => { const s = finNum(m?.value) ? Math.max(0, Math.round(m.value)) : -1; return s < 0 ? "—" : s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分钟` : `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`; };
const StopBtn = ({ stopping, onClick, attr }: { stopping: boolean; onClick: () => void; attr: Record<string, string> }) => (
	<button
		type="button" {...attr} disabled={stopping} aria-busy={stopping || undefined} onClick={onClick}
		className={
			"inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-sm border border-input-edge bg-sheet px-2.5 " +
			"text-caption font-medium whitespace-nowrap text-ink-2 shadow-xs transition-colors select-none hover:border-danger-edge " +
			"hover:bg-danger-surface hover:text-danger-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"}>
		<Square className="size-2.5 fill-current" aria-hidden="true" /><span>{stopping ? "停止中…" : "停止"}</span>
	</button>
);
const Card = ({ id, title, icon, aside, children }: { id: string; title: string; icon?: ReactNode; aside?: ReactNode; children: ReactNode }) => (
	<section data-resources-block={id} className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-card-edge bg-sheet p-3.5 sm:p-4">
		<header className="flex flex-wrap items-center justify-between gap-2">
			<div className="flex min-w-0 items-center gap-1.5 text-meta font-semibold text-ink">{icon}<h2 className="min-w-0 break-words text-meta leading-snug">{title}</h2></div>
			{aside ? <div className="min-w-0 max-w-full shrink-0 truncate">{aside}</div> : null}
		</header>
		{children}
	</section>
);

export function ResourcesPane({ onBack, backLabel, onOpenIssue, onSelectActor, fetchImpl, store = syncStore }: { onBack?: () => void; backLabel?: string; onOpenIssue?: (issueId: string) => void; onSelectActor?: (actorId: string) => void; fetchImpl?: typeof fetch; store?: SyncStore }) {
	const actorsMap = useActorsMap(store);
	useIssuesVersion(store);
	const [data, setData] = useState<ResourcesPayload | null>(null), [loading, setLoading] = useState(true), [error, setError] = useState<string | null>(null);
	const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set()), [stoppedMap, setStoppedMap] = useState<ReadonlyMap<string, { seq: number; sampledAt: number }>>(() => new Map()), [diagOpen, setDiagOpen] = useState(false);
	const loadAcRef = useRef<AbortController | null>(null), loadSeqRef = useRef(0), opSeqRef = useRef(0), lastSampledAtRef = useRef(0), failedRef = useRef(false);

	const load = useCallback(async (): Promise<"ok" | "err" | "abort"> => {
		loadAcRef.current?.abort();
		const ac = new AbortController(), seq = ++opSeqRef.current;
		loadAcRef.current = ac; loadSeqRef.current = seq; setLoading(true);
		try {
			const res = await apiFetch<ResourcesPayload>("/api/resources", { signal: ac.signal, fetchImpl });
			if (ac.signal.aborted || seq !== loadSeqRef.current) return "abort";
			if (!res?.blocks) { failedRef.current = true; setError("资源响应格式异常"); return "err"; }
			if (typeof res.sampledAt === "number" && Number.isFinite(res.sampledAt)) lastSampledAtRef.current = res.sampledAt;
			failedRef.current = false; setData(res); setError(null);
			const nextProjects = new Map((res.blocks.projects.items ?? []).map((w) => [w.id, w.status]));
			setStoppedMap((prev) => {
				if (prev.size === 0) return prev;
				let changed = false; const next = new Map(prev);
				for (const [id, stop] of prev) {
					if (seq <= stop.seq) continue;
					const s = nextProjects.get(id), stillActive = Boolean(s && !["stopped", "exited", "killed", "closed", "idle"].includes(s));
					if (stillActive && (res.cached === true || (typeof res.sampledAt === "number" && res.sampledAt < stop.sampledAt))) continue;
					if (s !== "stopping") { next.delete(id); changed = true; }
				}
				return changed ? next : prev;
			});
			return "ok";
		} catch (err) {
			if (ac.signal.aborted || seq !== loadSeqRef.current || isAbortError(err)) return "abort";
			failedRef.current = true; setError(errorMessage(err, "加载资源监控失败")); return "err";
		} finally {
			if (loadAcRef.current === ac) loadAcRef.current = null;
			if (!ac.signal.aborted && seq === loadSeqRef.current) setLoading(false);
		}
	}, [fetchImpl]);

	useEffect(() => {
		let active = true, timer: ReturnType<typeof setTimeout> | null = null, lastConn = store.getConnectionStatus(), failStreak = 0, lastRecoverAt = 0, recoverPending = false;
		const visible = () => typeof document === "undefined" || document.visibilityState === "visible";
		const clear = () => { if (timer) { clearTimeout(timer); timer = null; } recoverPending = false; };
		const schedule = (ms: number, recover = false) => { clear(); if (active && visible()) { recoverPending = recover; timer = setTimeout(() => tick(recover), ms); } };
		const tick = (fromRecover = false) => {
			if (!active) return;
			clear(); if (fromRecover) lastRecoverAt = Date.now();
			void load().then((st) => {
				if (!active) return;
				if (st === "ok") { failStreak = 0; lastRecoverAt = 0; } else if (st === "err") failStreak = Math.min(failStreak + 1, 5);
				schedule(POLL_MS);
			});
		};
		const onVis = () => { clear(); if (document.visibilityState === "visible") tick(); };
		const unsubConn = store.subscribe(() => {
			const conn = store.getConnectionStatus(), wasDown = lastConn !== "open"; lastConn = conn;
			if (!wasDown || conn !== "open" || !failedRef.current || loadAcRef.current || recoverPending || !visible()) return;
			const delay = lastRecoverAt ? Math.max(0, lastRecoverAt + Math.min(1_000 * 2 ** Math.max(0, failStreak - 1), POLL_MS) - Date.now()) : 0;
			if (delay === 0) tick(true); else schedule(delay, true);
		});
		tick(); if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
		return () => { active = false; clear(); unsubConn(); loadAcRef.current?.abort(); if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis); };
	}, [load, store]);

	const stopActor = async (actorId: string, reason: string) => {
		setStoppingIds((prev) => (prev.has(actorId) ? prev : toggleSetItem(prev, actorId)));
		try {
			await stopOrInterruptActor(actorId, { mode: "stop", reason, fetchImpl });
			setStoppedMap((prev) => new Map(prev).set(actorId, { seq: ++opSeqRef.current, sampledAt: lastSampledAtRef.current }));
		} catch (err) { setError(errorMessage(err, "停止任务失败")); }
		finally { setStoppingIds((prev) => (prev.has(actorId) ? toggleSetItem(prev, actorId) : prev)); }
	};

	const b = data?.blocks, v = data?.verdict, coldError = !v && !loading && Boolean(error), workers = (b?.projects.items ?? []).map(w => {
		const actor = actorsMap.get(w.id);
		return actor && w.status === "idle" && needsActorAttention(collaborationStatus(actor)) ? { ...w, status: collaborationStatus(actor) } : w;
	});
	const isActiveWorker = (w: ResourcesPayload["blocks"]["projects"]["items"][number]) => w.status === "running" || w.status === "waiting";
	const activeWorkers = workers.filter(isActiveWorker), attentionWorkers = workers.filter(w => needsActorAttention(w.status)),
		idleWorkers = workers.filter(w => !isActiveWorker(w) && !needsActorAttention(w.status)), liveActive = activeWorkers.filter((w) => !stoppedMap.has(w.id));
	const runningCount = liveActive.filter((w) => w.status === "running").length, waitingCount = liveActive.length - runningCount;
	const taskBadge = runningCount > 0 && waitingCount > 0 ? `${runningCount} 路运行中 · ${waitingCount} 路等待中` : runningCount > 0 ? `${runningCount} 路运行中` : waitingCount > 0 ? `${waitingCount} 路等待中` : "0 路运行中";
	const engineCircuitHalted = Boolean(v?.culprit && /(?:engine|circuit).*(?:halt|stop|trip)/i.test(v.culprit));
	const idleWorkspace = Boolean(b && activeWorkers.length === 0 && attentionWorkers.length === 0 && !engineCircuitHalted);
	const verdictLevel = idleWorkspace ? "idle" : v?.level ?? (coldError ? "error" : "loading");
	const verdictLabel = idleWorkspace ? "空闲" : v?.label ?? (coldError ? "获取失败" : "检测中");
	const verdictCulprit = idleWorkspace ? null : v?.culprit;
	const verdictTone = idleWorkspace ? "neutral" : v ? TONE[v.level] : coldError ? "danger" : "neutral";
	const verdictBox = idleWorkspace ? "border-card-edge bg-sheet text-ink" : v ? BOX[v.level] : coldError ? BOX.lagging : "border-card-edge bg-sheet text-ink";
	const cpuCoresLabel = b && finNum(b.host.cpuCores) && b.host.cpuCores > 0 ? `${b.host.cpuCores} 核` : "— 核";
	const sampleTime = formatLocalTime(data?.sampledAt, useLocalToday(), { seconds: true });
	const cpuLoadSub = b && finNum(b.host.cpuLoad1m.value) ? ` · 1m 负载 ${b.host.cpuLoad1m.value}` : "";
	const cpuTile = !b ? null
		: finNum(b.host.cpuPct.value) ? { label: "处理器", val: fmt(b.host.cpuPct, "%"), sub: `共 ${cpuCoresLabel}${cpuLoadSub}` }
		: finNum(b.services.totalCpuPct.value) ? { label: "处理器", val: fmt(b.services.totalCpuPct, "%"), sub: `核心进程合计 · 共 ${cpuCoresLabel}${cpuLoadSub}` }
		: finNum(b.host.cpuLoad1m.value) ? { label: "处理器", val: `负载 ${b.host.cpuLoad1m.value}`, sub: `共 ${cpuCoresLabel}` }
		: { label: "处理器", val: "—", sub: `共 ${cpuCoresLabel}` };

	const renderWorkerRow = (w: ResourcesPayload["blocks"]["projects"]["items"][number], active: boolean) => {
		const effStatus = stoppedMap.has(w.id) ? "stopped" : w.status, canStop = effStatus === "running" || effStatus === "waiting", stopping = stoppingIds.has(w.id);
		const actorForCtx: WireActor = actorsMap.get(w.id) ?? { id: w.id, name: w.name, kind: (w.kind as WireActor["kind"]) || "worker", status: (w.status as WireActor["status"]) || "idle", projectId: w.projectId ?? null, updatedAt: 0 };
		const ctx = describeActorContext(actorForCtx, isRootActor(actorForCtx) ? null : findActorPrimaryIssue(actorForCtx, store.issues));
		const showModelTag = Boolean(ctx.modelLabel && !isRootActor(actorForCtx) && !ctx.title.includes(ctx.modelLabel));
		const showSummary = Boolean(ctx.summary && ctx.summary !== ctx.title && ctx.summary !== ctx.issueTitle);
		const onTitleClick = onSelectActor ? () => onSelectActor(w.id) : ctx.issueId && onOpenIssue ? () => onOpenIssue(ctx.issueId!) : undefined;
		const parts = [finNum(w.runningDurationSec.value) && `已运行 ${fmtDuration(w.runningDurationSec)}`, finNum(w.rssMb.value) && `内存 ${fmt(w.rssMb)}`, finNum(w.cpuPct.value) && `处理器 ${fmt(w.cpuPct, "%")}`].filter(Boolean) as string[];
		return <div key={w.id} data-resource-worker={w.id} className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
			<div className="min-w-0 flex-1 space-y-1">
				<div className="flex min-w-0 items-center justify-between gap-2 sm:justify-start">
					<div className="flex min-w-0 items-center gap-1.5">
						{onTitleClick ?
							<button
								type="button" data-resource-worker-title="" onClick={onTitleClick}
								className="min-w-0 cursor-pointer truncate text-left font-medium text-ink hover:text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
								title={ctx.title}>{ctx.title}
							</button>
						: <span data-resource-worker-title="" className="min-w-0 truncate font-medium text-ink" title={ctx.title}>{ctx.title}</span>}
					</div>
					<Badge tone={effStatus === "running" ? "live" : effStatus === "error" || effStatus === "failed" ? "danger" : effStatus === "waiting" || needsActorAttention(effStatus) ? "warn" : "neutral"} className="shrink-0 whitespace-nowrap">{formatActorStatus(effStatus)}</Badge>
				</div>
				{(showModelTag || showSummary) && <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
					{showModelTag && <span data-resource-worker-model={ctx.modelLabel} className="max-w-full truncate rounded-[4px] bg-well px-1 text-[10.5px] text-muted">{ctx.modelLabel}</span>}
					{showSummary && <p data-resource-worker-summary="" className="min-w-0 max-w-full truncate" title={ctx.summary}>{ctx.summary}</p>}
				</div>}
			</div>
			{(parts.length > 0 || active || canStop) && <div data-resource-worker-actions="" className="flex min-w-0 max-w-full shrink-0 items-center justify-between gap-3 text-muted sm:justify-end">
				{parts.length > 0 ? <span className="min-w-0 truncate">{parts.join(" · ")}</span> : active ? <span className="text-faint">指标 —</span> : <span />}
				{canStop && <StopBtn attr={{ "data-stop-worker": w.id }} stopping={stopping} onClick={() => void stopActor(w.id, "owner_stop_worker")} />}
			</div>}
		</div>;
	};

	return (
		<main data-resources-pane="" className="h-full min-h-0 flex-1 overflow-y-auto overscroll-contain bg-bg px-4 py-4 sm:px-6">
			<div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
				<header className="flex items-center justify-between gap-3">
					<h1 className="[[data-tauri-drag-region]_&]:pointer-events-none text-title font-semibold text-ink">资源监控</h1>
					{onBack && <Button size="sm" variant="secondary" data-resources-back="" onClick={onBack}>{backLabel ? `返回${backLabel === "上一张工单" ? "工单" : backLabel}` : "返回"}</Button>}
				</header>
				<div role={coldError ? "alert" : undefined} data-resources-verdict={verdictLevel} className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 ${verdictBox}`}>
					<div className="flex min-w-0 flex-wrap items-center gap-2.5">
						<Badge tone={verdictTone} pulse={v?.level === "lagging" && !idleWorkspace}>{verdictLabel}</Badge>
						<span className="text-meta font-semibold">本机与任务状态</span>
						<span className="break-words text-caption opacity-90">{v ? (verdictCulprit ?? (idleWorkspace ? "当前没有运行中的后台任务" : "电脑与后台任务运行平稳")) : coldError ? error : "正在读取本机与任务状态…"}</span>
					</div>
					<div data-touch-compact="" className="flex flex-wrap items-center gap-2 text-caption num-tabular">
						{sampleTime && <span className="opacity-80">{sampleTime}</span>}
						<Button size="sm" variant="secondary" loading={loading} data-resources-refresh="" onClick={() => void load()}><RefreshCw className="size-3.5" aria-hidden="true" /><span>{coldError ? "重试" : "刷新"}</span></Button>
					</div>
				</div>
				{error && !coldError && !(loading && !v) ? <div role="alert" className="rounded-md border border-danger-edge bg-danger-surface px-4 py-2.5 text-caption text-danger-ink">{error}</div> : null}
				{b ? (
					<>
						<Card id="host" title="本机资源概览" icon={<Server className="size-4 text-muted" />} aside={<span className="text-caption text-muted">{b.host.hostname} · {cpuCoresLabel}</span>}>
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
								{[
									cpuTile!,
									{ label: "内存占用", val: fmt(b.host.ramPct, "%"), sub: `已用 ${fmt(b.host.ramUsedGb)}${finNum(b.host.ramUsedGb.limit) ? ` / ${b.host.ramUsedGb.limit} GB` : ""}` },
									{ label: "磁盘空间", val: fmt(b.host.diskPct, "%"), sub: `已用 ${fmt(b.host.diskUsedGb)}${finNum(b.host.diskEstDaysRemaining.value) ? ` · 预计可用 ${b.host.diskEstDaysRemaining.value} 天` : ""}` },
								].map((t) => <div key={t.label} className="rounded-lg border border-rule bg-well/40 px-3.5 py-2.5 num-tabular"><div className="text-caption text-muted">{t.label}</div><div className="mt-0.5 text-[18px] font-semibold text-ink">{t.val}</div><div className="mt-0.5 text-[11.5px] text-faint">{t.sub}</div></div>)}
							</div>
						</Card>
						<Card id="projects" title="后台任务" icon={<Cpu className="size-4 shrink-0 text-muted" />} aside={<Badge data-resources-active-badge="" tone={runningCount > 0 ? "live" : waitingCount > 0 ? "warn" : "neutral"}>{taskBadge}</Badge>}>
							{activeWorkers.length > 0 && <details data-resources-bg-lifecycle="" className="rounded-lg border border-rule bg-well/50 px-3 py-2 text-caption text-muted">
								<summary className="cursor-pointer list-none font-medium text-ink-2 select-none hover:text-ink [&::-webkit-details-marker]:hidden">本机后台说明：关窗口继续跑 · 退出应用会中止 · 合盖休眠暂停（查看恢复详情）</summary>
								<ul className="mt-1.5 space-y-1 text-[11.5px] leading-relaxed">{BG_LIFECYCLE_ITEMS.map((item) => <li key={item.label}><span className="font-medium text-ink">{item.label}：</span>{item.text}</li>)}</ul>
							</details>}
							{attentionWorkers.length > 0 && <div className="divide-y divide-rule text-caption num-tabular">{attentionWorkers.map(w => renderWorkerRow(w, false))}</div>}
							{activeWorkers.length === 0 && !attentionWorkers.length ? <p className="text-caption text-faint">当前没有运行中的后台任务</p> :
								<div className="divide-y divide-rule text-caption num-tabular">{activeWorkers.map((w) => renderWorkerRow(w, true))}</div>}
							{idleWorkers.length > 0 && <details data-resources-idle-workers="" className="border-t border-rule pt-2 text-caption">
								<summary className="cursor-pointer list-none text-muted select-none hover:text-ink [&::-webkit-details-marker]:hidden">其他空闲/已结束成员（{idleWorkers.length}）</summary>
								<div className="mt-2 divide-y divide-rule num-tabular">{idleWorkers.map((w) => renderWorkerRow(w, false))}</div>
							</details>}
						</Card>
						<details data-resources-diagnostics="" open={diagOpen} onToggle={(e) => setDiagOpen((e.currentTarget as HTMLDetailsElement).open)} className="group rounded-xl border border-card-edge bg-sheet">
							<summary data-resources-diagnostics-toggle="" className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-meta font-medium text-muted select-none hover:text-ink [&::-webkit-details-marker]:hidden">
								<span>高级诊断（进程、响应延迟与工作区指标）</span><ChevronRight className="size-4 transition-transform duration-150 group-open:rotate-90" aria-hidden="true" />
							</summary>
							{diagOpen && <div className="grid grid-cols-1 gap-4 border-t border-rule p-4 lg:grid-cols-2">
								<Card id="services" title="核心服务进程" aside={<span className="font-mono text-caption text-muted num-tabular">{fmt(b.services.totalRssMb)} · {fmt(b.services.totalCpuPct, "%")}</span>}>
									<div className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-x-3 gap-y-1.5 text-caption num-tabular">
										<span className="text-faint">进程</span><span className="text-right text-faint">内存</span><span className="text-right text-faint">处理器</span><span className="text-right text-faint">数量</span>
										{b.services.items.map((s) =>
											<div key={s.name} data-service-slice={s.name} className="contents">
												<span className="truncate font-mono text-ink">{s.name}</span><span className="text-right font-mono text-ink-2">{fmt(s.rssMb)}</span>
												<span className="text-right font-mono text-ink-2">{fmt(s.cpuPct, "%")}</span><span className="text-right font-mono text-muted">{fmt(s.pidCount, "")}</span>
											</div>)}
									</div>
								</Card>
								<div className="flex flex-col gap-4">
									<Card id="eventLoop" title="服务响应延迟">
										<div className="space-y-1.5 text-caption num-tabular">
											<div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5"><span className="text-muted">网关延迟 p95</span><span className="min-w-0 break-words font-mono text-ink">{fmt(b.eventLoop.gatewayP95Ms)} · max {fmt(b.eventLoop.gatewayMaxMs)} · 卡顿 {fmt(b.eventLoop.gatewayStallCount, "")}</span></div>
											<div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5"><span className="text-muted">内核延迟 p95</span><span className="min-w-0 break-words font-mono text-ink">{fmt(b.eventLoop.kernelP95Ms)} · max {fmt(b.eventLoop.kernelMaxMs)} · 卡顿 {fmt(b.eventLoop.kernelStallCount, "")}</span></div>
										</div>
									</Card>
									<Card id="ci" title="代码与存储状态" aside={<span className="font-mono text-caption text-muted">{fmt(b.ci.mainSha, "")}</span>}>
										<div className="space-y-1 text-caption text-muted num-tabular">
											<div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5"><span>最近提交 / 活跃工作区</span><span className="min-w-0 break-words font-mono text-ink">{fmt(b.ci.mainCommitAgeMin)} · {fmt(b.ci.openWorktrees)}</span></div>
											<div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5"><span>队列深度</span><span className="min-w-0 break-words font-mono text-ink">{fmt(b.ci.queueDepth, "")}</span></div>
											<div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5"><span>本地数据库 / 磁盘日净增</span><span className="min-w-0 break-words font-mono text-ink">{fmt(b.host.stateDbMb)} · {fmt(b.host.diskDailyNetGrowthGb)}</span></div>
										</div>
									</Card>
								</div>
							</div>}
						</details>
					</>
				) : null}
			</div>
		</main>
	);
}

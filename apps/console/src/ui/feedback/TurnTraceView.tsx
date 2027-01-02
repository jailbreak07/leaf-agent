import { buildTurnPresentation, formatTurnHeader } from "@/core/state/turn-presentation.ts";
import type { TurnTrace, TurnTraceStep } from "@/core/state/turn-trace.ts";
import { toggleSetItem } from "@/core/state/utils.ts";
import { preloadable } from "@/ui/lazy-with-reload.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

const [loadTurnTrace, TurnTraceBlock] = preloadable(() => import("./TurnTraceBlock.tsx"), m => m.TurnTraceBlock);
export { loadTurnTrace };

interface TurnTraceProps {
	trace?: TurnTrace | null; live?: boolean; actorId?: string; actorName?: string; statusLine?: string;
	fallbackTs?: number; hasAnswer?: boolean; rowKey?: string; open?: boolean; onToggle?: () => void;
	openGroups?: ReadonlySet<string>; onToggleGroup?: (id: string) => void;
	openSteps?: ReadonlySet<string>; onToggleStep?: (id: string) => void; className?: string;
	/** Load the omitted raw step payload after the user expands a historical trace. */
	loadSteps?: () => Promise<TurnTraceStep[]>;
}

export const TurnTraceView = memo(function TurnTraceView({
	trace = null, live = false, actorId, statusLine, fallbackTs = 0, hasAnswer, rowKey,
	open: controlledOpen, onToggle,
	openGroups: controlledOpenGroups, onToggleGroup: controlledOnToggleGroup,
	openSteps: controlledOpenSteps, onToggleStep: controlledOnToggleStep,
	className = "", loadSteps,
}: TurnTraceProps) {
	const [localOpen, setLocalOpen] = useState(false);
	const [localOpenGroups, setLocalOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
	const [localOpenSteps, setLocalOpenSteps] = useState<ReadonlySet<string>>(() => new Set());
	const [dismissedAuto, setDismissedAuto] = useState<ReadonlySet<string>>(() => new Set());
	const [details, setDetails] = useState<{ key: string; steps?: TurnTraceStep[] }>();
	const loader = useLatest(loadSteps);
	const [now, setNow] = useState(() => Date.now());
	const observedStartRef = useRef<number>(Date.now());
	const observedActivityRef = useRef<{ identity: string; sig: string; at: number; anchored: boolean } | null>(null);
	const stableIdentity = rowKey ?? trace?.turnId ?? trace?.id ?? actorId ?? "turn";
	const prevIdentityRef = useRef(stableIdentity);
	useEffect(() => {
		if (prevIdentityRef.current !== stableIdentity) {
			prevIdentityRef.current = stableIdentity;
			observedStartRef.current = Date.now();
			observedActivityRef.current = null;
			setLocalOpenSteps(new Set()); setLocalOpenGroups(new Set()); setDismissedAuto(new Set());
			if (controlledOpen === undefined) setLocalOpen(false);
		}
	}, [stableIdentity, controlledOpen]);

	const summary = !live && loadSteps ? trace?.stepSummary : undefined;
	const detailsKey = summary && JSON.stringify([stableIdentity, actorId, summary.ref, summary.count, summary.lastTs]);
	const result = details?.key === detailsKey ? details : undefined;
	const renderTrace = trace && result?.steps ? { ...trace, steps: result.steps } : trace;

	useEffect(() => {
		if (!live) return;
		const tick = () => setNow(Date.now());
		const timer = setInterval(tick, 1_000);
		const onVis = () => { if (document.visibilityState === "visible") tick(); };
		document.addEventListener("visibilitychange", onVis);
		return () => { clearInterval(timer); document.removeEventListener("visibilitychange", onVis); };
	}, [live]);

	const presentation = useMemo(
		() => buildTurnPresentation({ rowKey: stableIdentity, scopeKey: actorId ?? "main", trace: renderTrace, narrations: renderTrace?.narrations, live, statusLine, hasAnswer, fallbackTs: fallbackTs > 0 ? fallbackTs : observedStartRef.current }),
		// Answer chunks and the elapsed-time timer do not change the timeline.
		[stableIdentity, actorId, renderTrace?.stepsRevision, renderTrace?.steps, renderTrace?.stepSummary, renderTrace?.narrations, renderTrace?.status, renderTrace?.startedAt,
			renderTrace?.latestSummary, live ? null : renderTrace?.updatedAt, renderTrace?.turnDurationMs, live, statusLine, hasAnswer, fallbackTs],
	);
	const lastError = useMemo(() => {
		for (let i = presentation.middle.length - 1; i >= 0; i -= 1) {
			const e = presentation.middle[i]!;
			if (e.kind === "step" && e.step.status === "error") return { groupId: null, stepId: e.step.id };
			if (e.kind === "group") for (let j = e.steps.length - 1; j >= 0; j -= 1) if (e.steps[j]!.status === "error") return { groupId: e.id, stepId: e.steps[j]!.id };
		}
		return null;
	}, [presentation.middle]);
	const renderNow = Math.max(now, Date.now());
	const activitySig = `${trace?.stepsRevision ?? 0}:${trace?.steps.length ?? 0}:${trace?.updatedAt ?? 0}:${trace?.latestSummary ?? ""}`;
	const hasServerTs = Boolean((trace?.startedAt && trace.startedAt > 0) || fallbackTs > 0);
	if (live) {
		const prev = observedActivityRef.current;
		const age = presentation.lastActivityAt > 0 ? renderNow - presentation.lastActivityAt : -1;
		const initialAt = age >= 0 && age < 24 * 3_600_000 ? presentation.lastActivityAt : renderNow;
		if (!prev || prev.identity !== stableIdentity || (!prev.anchored && hasServerTs && prev.sig === activitySig)) {
			observedActivityRef.current = { identity: stableIdentity, sig: activitySig, at: initialAt, anchored: hasServerTs };
		} else if (prev.sig !== activitySig) {
			observedActivityRef.current = { identity: stableIdentity, sig: activitySig, at: renderNow, anchored: true };
		}
	}
	const effectivePresentation = live && observedActivityRef.current
		? { ...presentation, lastActivityAt: Math.max(presentation.lastActivityAt, observedActivityRef.current.at) }
		: presentation;
	const header = formatTurnHeader(effectivePresentation, renderNow), canExpand = presentation.middle.length > 0 || Boolean(detailsKey);
	const isFailedPhase = presentation.phase === "failed";
	const baseOpen = Boolean(controlledOpen ?? localOpen), autoOpen = isFailedPhase && !dismissedAuto.has("open");
	const expanded = baseOpen || autoOpen;
	// Controlled expansion survives virtual row remounts. Ignore responses
	// from a previous delivery even if two reports share the same turn ID.
	useEffect(() => {
		if (!expanded || !detailsKey || result?.steps || !loader.current) return;
		let active = true;
		setDetails(undefined);
		void loader.current().then(
			steps => { if (active) setDetails({ key: detailsKey, steps }); },
			() => { if (active) setDetails({ key: detailsKey }); },
		);
		return () => { active = false; };
	}, [expanded, detailsKey, result?.steps, loader]);
	const baseGroups = controlledOpenGroups ?? localOpenGroups, autoGroupId = isFailedPhase && lastError?.groupId && !dismissedAuto.has(`g:${lastError.groupId}`) ? lastError.groupId : null;
	const openGroups = useMemo(() => (autoGroupId && !baseGroups.has(autoGroupId) ? new Set([...baseGroups, autoGroupId]) : baseGroups), [baseGroups, autoGroupId]);
	const baseSteps = controlledOpenSteps ?? localOpenSteps, autoStepId = isFailedPhase && lastError && !dismissedAuto.has(`s:${lastError.stepId}`) ? lastError.stepId : null;
	const openSteps = useMemo(() => (autoStepId && !baseSteps.has(autoStepId) ? new Set([...baseSteps, autoStepId]) : baseSteps), [baseSteps, autoStepId]);
	const dismissKey = useCallback((k: string) => setDismissedAuto((prev) => (prev.has(k) ? prev : new Set(prev).add(k))), []);
	const handleToggle = () => {
		if (autoOpen) dismissKey("open");
		if (!autoOpen || baseOpen) (onToggle ? onToggle() : setLocalOpen((v) => !v));
	};
	const stepHandler = useLatest((id: string) => {
		const isAuto = isFailedPhase && lastError?.stepId === id && !dismissedAuto.has(`s:${id}`);
		if (isAuto) dismissKey(`s:${id}`);
		if (!isAuto || baseSteps.has(id)) (controlledOnToggleStep ? controlledOnToggleStep(id) : setLocalOpenSteps((p) => toggleSetItem(p, id)));
	});
	const toggleStep = useCallback((id: string) => stepHandler.current(id), [stepHandler]);
	const groupHandler = useLatest((id: string) => {
		const isAuto = isFailedPhase && lastError?.groupId === id && !dismissedAuto.has(`g:${id}`);
		if (isAuto) dismissKey(`g:${id}`);
		if (!isAuto || baseGroups.has(id)) (controlledOnToggleGroup ? controlledOnToggleGroup(id) : setLocalOpenGroups((p) => toggleSetItem(p, id)));
	});
	const toggleGroup = useCallback((id: string) => groupHandler.current(id), [groupHandler]);

	if ((!live && presentation.stepCount === 0 && presentation.phase !== "failed") || (header.silent && !expanded && !presentation.liftedNarration)) return null;
	const headerToneClass = header.tone === "danger" ? "text-danger-ink" : header.tone === "warn" ? "text-warn-ink" : "text-muted";
	const headerInner = <>
		{presentation.phase === "running" ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-pill bg-live animate-heartbeat" />
		: header.tone === "danger" ? <TriangleAlert className="size-3.5 shrink-0 text-danger-ink" aria-hidden="true" />
		: canExpand ? <ChevronDown className={`size-3.5 shrink-0 transition-transform ${expanded ? "" : "-rotate-90"}`} aria-hidden="true" /> : null}
		<span data-turn-trace-summary="" className={`min-w-0 flex-1 truncate font-medium ${presentation.phase === "running" ? "text-shimmer" : ""}`}>{header.text}</span>
		{header.clockLabel && <span data-turn-trace-time="" className="turn-process-duration">{header.clockLabel}</span>}
		{canExpand && presentation.phase === "running" && <ChevronRight className={`size-3.5 shrink-0 text-faint transition-transform ${expanded ? "rotate-90" : ""}`} aria-hidden="true" />}
	</>;

	return <div
			data-touch-compact="" data-turn-trace={live ? "live" : "history"} data-turn-phase={presentation.phase} data-turn-trace-id={trace?.id} data-turn-trace-actor={actorId}
			data-turn-trace-steps-count={presentation.stepCount} data-turn-trace-expanded={expanded && canExpand ? "true" : "false"} className={["turn-process", className].filter(Boolean).join(" ")}>
		<span className="sr-only" role={presentation.phase === "failed" ? "alert" : "status"}>{(presentation.phase === "failed" || presentation.phase === "waiting") ? header.text : ""}</span>
		{canExpand ?
			<button type="button" aria-expanded={expanded} data-turn-trace-toggle="" onClick={handleToggle} className={`turn-process-trigger transition-colors hover:bg-hover ${headerToneClass}`}>{headerInner}</button> :
			<div className={`turn-process-trigger ${headerToneClass}`}>{headerInner}</div>}
		{expanded && canExpand && <div data-turn-trace-steps="" className="turn-process-timeline">
			{detailsKey && !result?.steps && <div role="status" data-turn-trace-loading="" className="px-1 py-1 text-[12px] text-muted">
				{result ? "步骤详情加载失败，收起后重新展开可重试" : "正在载入步骤详情…"}
			</div>}
			{presentation.middle.length > 0 && <Suspense fallback={<div role="status">正在载入步骤详情…</div>}>
				<TurnTraceBlock middle={presentation.middle} live={live} now={now} openGroups={openGroups} openSteps={openSteps}
					toggleGroup={toggleGroup} toggleStep={toggleStep} />
			</Suspense>}
		</div>}
		{presentation.liftedNarration && <div data-turn-lifted-narration="" className="whitespace-pre-wrap [overflow-wrap:anywhere] mt-1.5 text-[14px] leading-[24px] text-ink">{presentation.liftedNarration.text}</div>}
	</div>;
});

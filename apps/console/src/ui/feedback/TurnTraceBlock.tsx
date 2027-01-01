import { getActiveComposerDraftKey, injectComposerDraft } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import type { TurnTrace, TurnTraceStep } from "@/core/state/turn-trace.ts";
import { buildTurnPresentation, formatProcessDuration, formatTurnHeader, truncateByLines, type ProcessView } from "@/core/state/turn-presentation.ts";
import { formatToolDetail, formatToolTarget, humanizeToolName, normalizeToolKey } from "@/core/state/turn-trace-format.ts";
import { resolveApiUrl, toggleSetItem } from "@/core/state/utils.ts";
import { useLatest } from "@/ui/use-latest.ts";
import { useCopyFeedback } from "./draft-undo-hooks.ts";
import { showToast } from "./Toast.tsx";
import { CodeDiffView } from "@/ui/markdown/CodeDiffView.tsx";
import { Brain, Check, ChevronDown, ChevronRight, Copy, CornerUpLeft, Loader2, Terminal, TriangleAlert } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

interface TurnTraceBlockProps {
	trace?: TurnTrace | null; live?: boolean; actorId?: string; actorName?: string; statusLine?: string;
	fallbackTs?: number; hasAnswer?: boolean; rowKey?: string; open?: boolean; onToggle?: () => void;
	openGroups?: ReadonlySet<string>; onToggleGroup?: (id: string) => void;
	openSteps?: ReadonlySet<string>; onToggleStep?: (id: string) => void; className?: string; showTraceLink?: boolean;
	/** Load the omitted raw step payload after the user expands a historical trace. */
	loadSteps?: () => Promise<TurnTraceStep[]>;
}

const LEVEL2_PREVIEW_LINES = 16, LEVEL2_PREVIEW_CHARS = 1_600;

function isUnifiedDiffText(text: string | undefined): boolean {
	return Boolean(text && /^(?:diff --git |---\s+a?\/|\+\+\+\s+b?\/|@@\s)/m.test(text));
}

function StepIcon({ step, live }: { step: TurnTraceStep; live: boolean }) {
	if (step.status === "error") return <TriangleAlert className="size-3.5 shrink-0 text-danger-ink" aria-hidden="true" />;
	if (step.kind === "tool") {
		if (live && step.status === "running") return <Loader2 className="size-3 shrink-0 animate-spin text-muted" aria-hidden="true" />;
		return step.status === "done" ? <Check className="size-3 shrink-0 text-muted" aria-hidden="true" /> : <Terminal className="size-3 shrink-0 text-muted" aria-hidden="true" />;
	}
	return <Brain className="mt-0.5 size-3 shrink-0 text-faint" aria-hidden="true" />;
}

function TruncatedCodeSection({ content, dataAttr, toneClass, borderedTop = false, tail = false }: { content: string; tail?: boolean; dataAttr: "detail" | "output"; toneClass: string; borderedTop?: boolean }) {
	const [showAll, setShowAll] = useState(false);
	const { text: previewText, totalLines, truncated } = truncateByLines(content, LEVEL2_PREVIEW_LINES, LEVEL2_PREVIEW_CHARS, tail);
	return <div className={borderedTop ? "border-t border-rule" : ""}>
		<pre {...(dataAttr === "detail" ? { "data-turn-trace-tool-detail": "block" } : { "data-turn-trace-output": "" })} className={`whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12px] leading-[19px] ${toneClass}`}>{showAll || !truncated ? content : previewText}</pre>
		{truncated && <div className="border-t border-rule px-3 py-1">
			<button type="button" data-turn-trace-expand-lines={dataAttr} onClick={() => setShowAll((v) => !v)} className="inline-flex min-h-7 items-center text-[11.5px] font-medium text-muted transition-colors hover:text-ink">
				{showAll ? "收起" : `展开全部 (共 ${totalLines} 行)`}
			</button>
		</div>}
	</div>;
}

const ToolStepDetailCard = memo(function ToolStepDetailCard({ step }: { step: TurnTraceStep }) {
	const { copyState, copy } = useCopyFeedback();
	const rawDetail = step.detail?.trim() ? step.detail : undefined, detail = formatToolDetail(rawDetail), output = step.output?.trim() ? step.output : undefined, name = step.toolName?.trim() || "tool";
	const handleQuote = (event: React.MouseEvent<HTMLButtonElement>) => {
		const raw = (output ?? detail ?? "").trim();
		if (!raw) return;
		const lines = raw.split("\n"), tail0 = (lines.length > 30 ? lines.slice(-30) : lines).join("\n");
		const tail = tail0.length > 2_000 ? `…${tail0.slice(-1_999)}` : lines.length > 30 ? `…(末尾 30/${lines.length} 行)\n${tail0}` : tail0;
		const fence = "`".repeat(Math.max(3, ...Array.from(tail.matchAll(/`+/g), (m) => m[0].length + 1))), target = formatToolTarget(step);
		const head = `关于工具步骤 \`${name}\`${target ? `（\`${target.replace(/`/g, "'")}\`）` : ""}${step.status === "error" ? " 报错" : ""}：`;
		const issueId = event.currentTarget.closest<HTMLElement>("[data-issue-detail-pane]")?.dataset.issueDetailPane;
		const draftKey = issueId ? draftKeyForIssue(issueId) : getActiveComposerDraftKey() ?? draftKeyForThread();
		injectComposerDraft(draftKey, [head, fence, tail, fence].join("\n"), "quote", `trace-step:${step.id}`);
		queueMicrotask(() => {
			const composers = Array.from(document.querySelectorAll<HTMLTextAreaElement>('[data-chat-composer-bar] textarea:not([disabled])'));
			composers.filter(el => !el.closest('[inert], [aria-hidden="true"], [hidden]')).at(-1)?.focus({ preventScroll: true });
		});
		showToast({ message: "已将步骤输出加入草稿", tone: "ok" });
	};
	const isCommand = new Set(["run_command", "bash", "shell", "exec", "execute", "terminal"]).has(normalizeToolKey(name));
	const detailIsDiff = isUnifiedDiffText(detail);
	const hasOutput = Boolean(output);
	return <div data-turn-trace-step-card="" className="turn-process-detail text-[12px]">
		<div className="flex items-center justify-between gap-2 border-b border-rule px-3 py-1 text-[11.5px] text-muted">
			<div className="flex min-w-0 items-center gap-2">
				<span className="min-w-0 truncate font-mono">{humanizeToolName(name)}</span>
				{step.exitCode !== undefined && <span data-turn-trace-exit-code="" className={`shrink-0 rounded-sm px-1.5 py-0.5 font-medium ${step.exitCode === 0 ? "text-muted" : "bg-danger-surface text-danger-ink"}`}>退出码 {step.exitCode}</span>}
			</div>
			<div className="flex shrink-0 items-center gap-1">
				<button type="button" data-turn-trace-quote="" onClick={handleQuote} className="inline-flex min-h-7 items-center gap-1 rounded-sm px-1.5 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"><CornerUpLeft className="size-3" aria-hidden="true" /><span>引用追问</span></button>
				<button
					type="button" data-turn-trace-copy="" onClick={() => void copy([detail, output].filter(Boolean).join("\n\n"))}
					className="inline-flex min-h-7 items-center gap-1 rounded-sm px-1.5 text-[11.5px] text-muted transition-colors hover:bg-hover hover:text-ink"><Copy className="size-3" aria-hidden="true" />
					<span>{copyState === "copied" ? "已复制" : copyState === "error" ? "复制失败" : "复制"}</span>
				</button>
			</div>
		</div>
		{detail && (detailIsDiff ? <div data-turn-trace-tool-diff="" className="max-h-[420px] border-b border-rule"><CodeDiffView text={detail} isDiff className="max-h-[420px]" /></div> : <TruncatedCodeSection content={isCommand ? `$ ${detail}` : detail} dataAttr="detail" toneClass="text-ink-2" />)}
		{isCommand && !hasOutput && <div data-turn-trace-output="" className="border-t border-rule px-3 py-2 font-mono text-[12px] leading-[19px] text-faint">无终端输出</div>}
		{output && <TruncatedCodeSection content={output} dataAttr="output" tail={step.status === "error"} toneClass={step.status === "error" ? "text-danger-ink" : "text-muted"} borderedTop={Boolean(detail)} />}
	</div>;
});

// Replayed or persisted steps may be structurally identical across snapshots.
const sameStep = (a: TurnTraceStep, b: TurnTraceStep) => a === b || (
	a.id === b.id && a.kind === b.kind && a.status === b.status && a.ts === b.ts && a.endTs === b.endTs &&
	a.toolName === b.toolName && a.exitCode === b.exitCode && a.text === b.text && a.summary === b.summary &&
	a.detail === b.detail && a.output === b.output && a.callId === b.callId
);

const ToolStepRow = memo(function ToolStepRow({ step, label, target, live, open, liveDurationLabel, onToggle }: {
	step: TurnTraceStep; label: string; target: string; live: boolean; open: boolean; liveDurationLabel: string | null; onToggle: (id: string) => void;
}) {
	const hasDetail = Boolean(step.detail?.trim() || step.output?.trim() || (step.kind === "tool" && normalizeToolKey(step.toolName) && step.exitCode !== undefined));
	const durationLabel = (step.endTs && step.ts > 0 && step.endTs > step.ts ? formatProcessDuration(step.endTs - step.ts) : null) ?? liveDurationLabel;
	const rowInner = <>
		<StepIcon step={step} live={live} />
		<span data-turn-trace-tool-name="" className={`shrink-0 font-medium ${step.status === "error" ? "text-danger-ink" : "text-ink-2"}`}>{label}</span>
		{target ? <span data-turn-trace-tool-target="" className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted">{target}</span> : <span className="min-w-0 flex-1" />}
		{step.exitCode !== undefined && step.exitCode !== 0 && <span data-turn-trace-exit-code="" className="shrink-0 rounded-sm bg-danger-surface px-1.5 py-0.5 text-[11px] font-medium text-danger-ink">退出码 {step.exitCode}</span>}
		{durationLabel && <span data-turn-trace-step-duration="" className="turn-process-duration">{durationLabel}</span>}
		{hasDetail && <ChevronRight className={`size-3 shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />}
	</>;
	return <li data-turn-trace-step="tool" data-step-error={step.status === "error" ? "true" : undefined} className="text-[12.5px] leading-[19px]">
		{hasDetail ? (
			<button type="button" aria-expanded={open} data-turn-trace-step-toggle="" onClick={() => onToggle(step.id)} className="turn-process-step w-full rounded-[6px] px-1 text-left transition-colors hover:bg-hover max-md:min-h-11">{rowInner}</button>
		) : <div className="turn-process-step w-full px-1 max-md:min-h-11">{rowInner}</div>}
		{open && hasDetail && <ToolStepDetailCard step={step} />}
	</li>;
}, (a, b) => a.live === b.live && a.open === b.open && a.label === b.label && a.target === b.target &&
	a.liveDurationLabel === b.liveDurationLabel && a.onToggle === b.onToggle && sameStep(a.step, b.step));

const GroupedStepsRow = memo(function GroupedStepsRow({ group, openGroups, openSteps, onToggleGroup, onToggleStep }: {
	group: Extract<ProcessView, { kind: "group" }>; openGroups: ReadonlySet<string>; openSteps: ReadonlySet<string>; onToggleGroup: (id: string) => void; onToggleStep: (id: string) => void;
}) {
	const expanded = openGroups.has(group.id), durLabel = formatProcessDuration(group.durationMs);
	return <li data-turn-trace-group={group.category} className="text-[12.5px] leading-[19px]">
		<button type="button" aria-expanded={expanded} data-turn-trace-group-toggle="" onClick={() => onToggleGroup(group.id)} className="turn-process-step w-full rounded-[6px] px-1 text-left transition-colors hover:bg-hover max-md:min-h-11">
			<ChevronRight className={`size-3 shrink-0 text-muted transition-transform ${expanded ? "rotate-90" : ""}`} aria-hidden="true" />
			<span data-turn-trace-group-label="" className="min-w-0 flex-1 truncate font-medium text-ink-2">{group.label}</span>
			{durLabel && <span className="turn-process-duration">{durLabel}</span>}
		</button>
		{expanded && <ol className="turn-process-timeline space-y-0.5">
			{group.steps.map((step) => <ToolStepRow key={step.id} step={step} label={humanizeToolName(step.toolName)} target={formatToolTarget(step)} live={false} open={openSteps.has(step.id)} liveDurationLabel={null} onToggle={onToggleStep} />)}
		</ol>}
	</li>;
}, (a, b) => {
	if (a.group.id !== b.group.id || a.group.category !== b.group.category || a.group.label !== b.group.label ||
		a.group.durationMs !== b.group.durationMs || a.onToggleGroup !== b.onToggleGroup) return false;
	const expanded = a.openGroups.has(a.group.id);
	if (expanded !== b.openGroups.has(b.group.id)) return false;
	return !expanded || (a.onToggleStep === b.onToggleStep && a.group.steps.length === b.group.steps.length &&
		a.group.steps.every((step, i) => sameStep(step, b.group.steps[i]!) && a.openSteps.has(step.id) === b.openSteps.has(step.id)));
});

const ThinkingStepRow = memo(function ThinkingStepRow({ step, live }: { step: TurnTraceStep; live: boolean }) {
	const [expanded, setExpanded] = useState(false), isLong = truncateByLines(step.text, 3, 200).truncated;
	return <li data-turn-trace-step="thinking" className="flex items-start gap-1.5 px-1 py-1 text-[12px] leading-[19px] text-muted">
		<StepIcon step={step} live={live} />
		<div className="min-w-0 flex-1">
			<div data-turn-trace-thinking-body="" className={["break-words whitespace-pre-wrap", step.status === "error" ? "text-danger-ink" : "", isLong && !expanded ? "line-clamp-3" : ""].filter(Boolean).join(" ")}>{step.text}</div>
			{isLong && <button type="button" data-turn-trace-thinking-toggle="" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className="mt-0.5 inline-flex min-h-7 items-center text-[11.5px] font-medium text-muted transition-colors hover:text-ink">{expanded ? "收起" : "展开思考"}</button>}
		</div>
	</li>;
}, (a, b) => a.live === b.live && sameStep(a.step, b.step));

/** Unified single-header TurnPresentation process fold (Astra §4). */
export const TurnTraceBlock = memo(function TurnTraceBlock({
	trace = null, live = false, actorId, statusLine, fallbackTs = 0, hasAnswer, rowKey,
	open: controlledOpen, onToggle,
	openGroups: controlledOpenGroups, onToggleGroup: controlledOnToggleGroup,
	openSteps: controlledOpenSteps, onToggleStep: controlledOnToggleStep,
	className = "", showTraceLink = true, loadSteps,
}: TurnTraceBlockProps) {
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

	const tracesHref = actorId ? (() => {
		const params = new URLSearchParams({ actor: actorId });
		const normalizeTurn = (value: string) => value.replace(/^(?:turn:){2,}/, "turn:");
		const rawTurnId = trace?.turnId?.trim();
		const rawId = trace?.id?.trim();
		if (rawTurnId) {
			const turnId = normalizeTurn(rawTurnId);
			if (!turnId.startsWith("live:")) params.set("turn", turnId);
		} else if (rawId) {
			if (rawId.startsWith("msg-trace:")) {
				const messageId = rawId.slice("msg-trace:".length).trim();
				if (messageId) params.set("messageId", messageId);
			} else if (!rawId.startsWith("live:")) {
				params.set("turn", normalizeTurn(rawId));
			}
		}
		return resolveApiUrl(`/traces?${params.toString()}`);
	})() : null;

	return <div
			data-touch-compact="" data-turn-trace={live ? "live" : "history"} data-turn-phase={presentation.phase} data-turn-trace-id={trace?.id} data-turn-trace-actor={actorId}
			data-turn-trace-steps-count={presentation.stepCount} data-turn-trace-expanded={expanded && canExpand ? "true" : "false"} className={["turn-process", className].filter(Boolean).join(" ")}>
		<span className="sr-only" role={presentation.phase === "failed" ? "alert" : "status"}>{(presentation.phase === "failed" || presentation.phase === "waiting") ? header.text : ""}</span>
		{canExpand ?
			<button type="button" aria-expanded={expanded} data-turn-trace-toggle="" onClick={handleToggle} className={`turn-process-trigger transition-colors hover:bg-hover ${headerToneClass}`}>{headerInner}</button> :
			<div className={`turn-process-trigger ${headerToneClass}`}>{headerInner}</div>}
		{showTraceLink && tracesHref && <a href={tracesHref} target="_blank" rel="noreferrer" className="ml-1 inline-flex items-center rounded px-1 text-[11px] text-muted hover:bg-hover hover:text-ink">查 Context</a>}
		{expanded && canExpand && <div data-turn-trace-steps="" className="turn-process-timeline">
			{detailsKey && !result?.steps && <div role="status" data-turn-trace-loading="" className="px-1 py-1 text-[12px] text-muted">
				{result ? "步骤详情加载失败，收起后重新展开可重试" : "正在载入步骤详情…"}
			</div>}
			<ol className="space-y-0.5">
				{presentation.middle.map((entry) =>
					entry.kind === "group" ? <GroupedStepsRow key={entry.id} group={entry} openGroups={openGroups} openSteps={openSteps} onToggleGroup={toggleGroup} onToggleStep={toggleStep} />
						: entry.kind === "step" ? <ToolStepRow key={entry.id} step={entry.step} label={entry.label} target={entry.target} live={live} open={openSteps.has(entry.step.id)} liveDurationLabel={live && entry.step.status === "running" && entry.step.ts > 0 ? formatProcessDuration(Math.max(100, now - entry.step.ts)) : null} onToggle={toggleStep} />
						: entry.kind === "thinking" ? <ThinkingStepRow key={entry.id} step={entry.step} live={live} />
						: <li key={entry.id} data-turn-trace-narration="" className="whitespace-pre-wrap [overflow-wrap:anywhere] px-1 py-1 text-[12.5px] leading-[19px] text-ink-2">{entry.narration.text}</li>,
				)}
			</ol>
		</div>}
		{presentation.liftedNarration && <div data-turn-lifted-narration="" className="whitespace-pre-wrap [overflow-wrap:anywhere] mt-1.5 text-[14px] leading-[24px] text-ink">{presentation.liftedNarration.text}</div>}
	</div>;
});

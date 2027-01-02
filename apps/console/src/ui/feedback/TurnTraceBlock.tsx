import { getActiveComposerDraftKey, injectComposerDraft } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import type { TurnTraceStep } from "@/core/state/turn-trace.ts";
import { formatProcessDuration, truncateByLines, type ProcessView } from "@/core/state/turn-presentation.ts";
import { formatToolDetail, formatToolTarget, humanizeToolName, normalizeToolKey } from "@/core/state/turn-trace-format.ts";
import { useCopyFeedback } from "./draft-undo-hooks.ts";
import { showToast } from "./Toast.tsx";
import { CodeDiffView } from "@/ui/markdown/CodeDiffView.tsx";
import { Brain, Check, ChevronRight, Copy, CornerUpLeft, Loader2, Terminal, TriangleAlert } from "lucide-react";
import { memo, useState } from "react";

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
export function TurnTraceBlock({ middle, live, now, openGroups, openSteps, toggleGroup, toggleStep }: {
	middle: readonly ProcessView[]; live: boolean; now: number;
	openGroups: ReadonlySet<string>; openSteps: ReadonlySet<string>;
	toggleGroup: (id: string) => void; toggleStep: (id: string) => void;
}) {
	return <ol className="space-y-0.5">
		{middle.map((entry) =>
			entry.kind === "group" ? <GroupedStepsRow key={entry.id} group={entry} openGroups={openGroups} openSteps={openSteps} onToggleGroup={toggleGroup} onToggleStep={toggleStep} />
			: entry.kind === "step" ? <ToolStepRow key={entry.id} step={entry.step} label={entry.label} target={entry.target} live={live} open={openSteps.has(entry.step.id)} liveDurationLabel={live && entry.step.status === "running" && entry.step.ts > 0 ? formatProcessDuration(Math.max(100, now - entry.step.ts)) : null} onToggle={toggleStep} />
			: entry.kind === "thinking" ? <ThinkingStepRow key={entry.id} step={entry.step} live={live} />
			: <li key={entry.id} data-turn-trace-narration="" className="whitespace-pre-wrap [overflow-wrap:anywhere] px-1 py-1 text-[12.5px] leading-[19px] text-ink-2">{entry.narration.text}</li>,
		)}
	</ol>;
}

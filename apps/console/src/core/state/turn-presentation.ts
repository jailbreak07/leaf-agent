/** Unified TurnPresentation & Semantic Process Step Coalescing (Layer 0, pure TS, Astra §4). */
import { isTransientRuntimeReason } from "./actor-label.ts";
import type { NarrationView, TurnTrace, TurnTraceStep } from "./turn-trace.ts";
import { READ_TOOLS, SEARCH_TOOLS, EDIT_TOOLS, CMD_TOOLS, USER_POST_RE, isUserPostCommand, normalizeToolKey, formatToolTarget, humanizeToolName } from "./turn-trace-format.ts";

type TurnPhase = "pending" | "running" | "waiting" | "paused" | "settled" | "failed" | "cancelled";
export type ProcessView =
	| { kind: "group"; id: string; category: "read" | "search"; label: string; durationMs: number; steps: readonly TurnTraceStep[] }
	| { kind: "step"; id: string; label: string; target: string; durationMs: number; step: TurnTraceStep }
	| { kind: "thinking"; id: string; step: TurnTraceStep }
	| { kind: "narration"; id: string; narration: NarrationView };

interface TurnPresentation {
	rowKey: string; scopeKey: string; phase: TurnPhase; preface: readonly NarrationView[];
	middle: readonly ProcessView[]; liftedNarration: NarrationView | null; answer: string;
	startedAt: number; lastActivityAt: number; elapsedMs: number | null; stepCount: number; failedCount: number;
	failedLabel: string | null; activeVerb: string;
}

const QUIET_WAIT_THRESHOLD_MS = 180_000, LONG_QUIET_WAIT_THRESHOLD_MS = 600_000;

const basenameOf = (target: string): string => target.trim().replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? target;

function extractPassedTestCount(output?: string): number | null {
	if (!output) return null;
	const m = /(\d+)\s+(?:tests?\s+)?passed\b/i.exec(output) ?? /(\d+)\s*项通过/.exec(output);
	const n = m ? Number.parseInt(m[1]!, 10) : NaN;
	return Number.isFinite(n) && n > 0 ? n : null;
}

const TEST_COMMAND = /(?:^|[;&|]\s*)(?:[\w.-]+=\S+\s+)*(?:(?:npx|bunx|uv run|python3? -m)\s+)?(?:vitest|jest|pytest|mocha|playwright test|node --test|(?:npm|pnpm|yarn|bun|cargo|go|deno) (?:run )?test)\b/i;

function formatSingleToolLabel(step: TurnTraceStep): { label: string; target: string } {
	const key = normalizeToolKey(step.toolName), target = formatToolTarget(step);
	if (EDIT_TOOLS.has(key) && target) return { label: `更新 ${basenameOf(target)}`, target: "" };
	if (CMD_TOOLS.has(key) && TEST_COMMAND.test(step.detail ?? target)) {
		const passed = step.status === "done" ? extractPassedTestCount(step.output) : null;
		if (passed !== null) return { label: `运行测试 · ${passed} 项通过`, target: "" };
	}
	return { label: humanizeToolName(step.toolName), target };
}

function coalesceCategory(step: TurnTraceStep): "read" | "search" | null {
	if (step.kind !== "tool" || step.status !== "done") return null;
	const key = normalizeToolKey(step.toolName);
	return READ_TOOLS.has(key) ? "read" : SEARCH_TOOLS.has(key) ? "search" : null;
}

function formatGroupLabel(category: "read" | "search", steps: readonly TurnTraceStep[]): string {
	if (category === "search") return `搜索 ${steps.length} 次`;
	const targets = new Set(steps.map((s) => formatToolTarget(s) || s.id));
	return targets.size === 1 && steps.length > 1 ? `读取 1 个文件 · ${steps.length} 次` : `读取 ${targets.size} 个文件`;
}

/** Chronological interleaving + semantic adjacent step coalescing (Astra §4.4): narrations break runs by ts. */
function buildChronologicalMiddle(steps: readonly TurnTraceStep[], narrations: readonly NarrationView[]): ProcessView[] {
	type Entry =
		| { kind: "step"; ts: number; order: number; step: TurnTraceStep }
		| { kind: "narration"; ts: number; order: number; narration: NarrationView };
	const timeline: Entry[] = [
		...steps.map((step, idx) => ({ kind: "step" as const, ts: step.ts || 0, order: idx, step })),
		...narrations.map((narration, idx) => ({ kind: "narration" as const, ts: narration.ts || 0, order: steps.length + idx, narration })),
	];
	if (narrations.length > 0) timeline.sort((a, b) => a.ts - b.ts || a.order - b.order);
	const out: ProcessView[] = [];
	for (let i = 0; i < timeline.length; ) {
		const cur = timeline[i]!;
		if (cur.kind === "narration") { out.push({ kind: "narration", id: `nar:${cur.narration.id}`, narration: cur.narration }); i += 1; continue; }
		const step = cur.step;
		if (step.kind === "thinking") { if (step.text.trim()) out.push({ kind: "thinking", id: step.id, step }); i += 1; continue; }
		const cat = coalesceCategory(step);
		if (cat) {
			const group: TurnTraceStep[] = [step], pending: TurnTraceStep[] = [], between: TurnTraceStep[] = [];
			let last = i;
			for (let j = i + 1; j < timeline.length; j += 1) {
				const next = timeline[j]!;
				if (next.kind !== "step") break;
				if (next.step.kind === "thinking") { if (next.step.text.trim()) pending.push(next.step); continue; }
				if (coalesceCategory(next.step) !== cat) break;
				group.push(next.step);
				if (pending.length) { between.push(...pending); pending.length = 0; }
				last = j;
			}
			if (group.length > 1) {
				out.push({ kind: "group", id: `grp:${cat}:${group[0]!.id}`, category: cat, label: formatGroupLabel(cat, group), durationMs: computeToolExecMs(group), steps: group }, ...between.map((th) => ({ kind: "thinking" as const, id: th.id, step: th })));
				i = last + 1; continue;
			}
		}
		const { label, target } = formatSingleToolLabel(step);
		out.push({ kind: "step", id: step.id, label, target, durationMs: step.endTs && step.ts > 0 && step.endTs > step.ts ? step.endTs - step.ts : 0, step });
		i += 1;
	}
	return out;
}

/** Protocol-grounded narration lift (Astra §4.3): only explicit non-thinking narration items, never thinking or regex. */
function liftLatestNarration(middle: readonly ProcessView[], isLive: boolean): { middle: readonly ProcessView[]; liftedNarration: NarrationView | null } {
	if (!isLive) return { middle, liftedNarration: null };
	for (let i = middle.length - 1; i >= 0; i -= 1) {
		const item = middle[i]!;
		if (item.kind === "narration") return { middle: [...middle.slice(0, i), ...middle.slice(i + 1)], liftedNarration: item.narration };
	}
	return { middle, liftedNarration: null };
}

function resolveTurnPhase(trace: TurnTrace | null | undefined, live: boolean, tailFailed: boolean, hasAnswer: boolean): TurnPhase {
	const raw = (trace?.status ?? "").trim().toLowerCase(), isErr = raw === "error" || raw === "failed" || raw === "timeout" || raw === "timed_out";
	if (raw === "held" || raw === "paused") return "paused";
	if (raw === "waiting" || raw === "needs_approval") return "waiting";
	if (!hasAnswer && (raw === "cancelled" || raw === "canceled" || raw === "aborted" || raw === "interrupted" || raw === "stopped")) return "cancelled";
	if (live) return isErr ? "failed" : "running";
	return (isErr || tailFailed) && !hasAnswer ? "failed" : "settled";
}

const INTERNAL_STATUS = /^\s*\[(?:turn_failed(?:_exhausted)?|circuit_open|fatal_4xx|model_404|retrying|cooldown|at_capacity)\b/i;

export function sanitizeLiveTurnStatusLine(raw: string | null | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed || INTERNAL_STATUS.test(trimmed) || USER_POST_RE.test(trimmed) || isTransientRuntimeReason(trimmed)) return undefined;
	return trimmed;
}

function resolveActiveVerb(steps: readonly TurnTraceStep[], trace: TurnTrace | null | undefined, statusLine?: string): string {
	for (let i = steps.length - 1; i >= 0; i -= 1) {
		const s = steps[i]!;
		if (s.kind === "tool" && s.status === "running") {
			const verb = humanizeToolName(s.toolName), target = formatToolTarget(s);
			return target ? `${verb} · ${target}` : `正在${verb}`;
		}
	}
	if (steps.length > 0) return "正在思考…";
	const raw = sanitizeLiveTurnStatusLine(trace?.latestSummary);
	if (raw && !/^思考[:：]/.test(raw) && !/^正在思考/.test(raw)) return raw.startsWith("正在") ? raw : `正在${raw}`;
	return sanitizeLiveTurnStatusLine(statusLine) ?? "正在思考…";
}

export function buildTurnPresentation(opts: {
	rowKey: string; scopeKey: string; trace?: TurnTrace | null; live?: boolean; statusLine?: string;
	fallbackTs?: number; answer?: string; hasAnswer?: boolean; preface?: readonly NarrationView[]; narrations?: readonly NarrationView[];
}): TurnPresentation {
	const { rowKey, scopeKey, trace = null, live = false, statusLine, fallbackTs = 0, answer = "", hasAnswer, preface = [], narrations = [] } = opts;
	const steps = (trace?.steps ?? []).map(step => step.kind === "tool" && isUserPostCommand(step.toolName, step.detail, step.summary, step.text)
		? { ...step, toolName: "发送回复", text: "发送回复", summary: undefined, detail: undefined, output: undefined } : step);
	let failedCount = 0, failedLabel: string | null = null, tailFailed = false;
	let minTs = trace?.startedAt && trace.startedAt > 0 ? trace.startedAt : fallbackTs;
	let maxTs = trace?.updatedAt ?? 0;
	for (const s of steps) {
		if (s.status === "error") { failedCount += 1; failedLabel = humanizeToolName(s.toolName); tailFailed = true; }
		else if (s.kind === "tool") { tailFailed = false; failedLabel = null; }
		if (s.ts > 0 && (minTs === 0 || s.ts < minTs)) minTs = s.ts;
		if ((s.endTs ?? s.ts) > maxTs) maxTs = s.endTs ?? s.ts;
	}
	const summary = !live && trace?.stepSummary;
	if (summary && !steps.length) {
		failedCount = summary.failedCount;
		tailFailed = Boolean(summary.failedTool);
		failedLabel = summary.failedTool ? humanizeToolName(summary.failedTool) : null;
	}
	const hasAnswerText = hasAnswer ?? Boolean(answer.trim());
	const rawMiddle = buildChronologicalMiddle(steps, narrations);
	const { middle, liftedNarration } = liftLatestNarration(rawMiddle, live && !hasAnswerText);
	const phase = resolveTurnPhase(trace, live, tailFailed, hasAnswerText);
	const spanMs = minTs > 0 && maxTs > minTs ? maxTs - minTs : 0;
	const lastActivityAt = Math.max(minTs, maxTs);
	const elapsedMs = live ? null : trace?.turnDurationMs && trace.turnDurationMs > 0 ? Math.max(trace.turnDurationMs, spanMs) : spanMs > 0 ? spanMs : null;
	return { rowKey, scopeKey, phase, preface, middle, liftedNarration, answer, startedAt: minTs, lastActivityAt, elapsedMs, stepCount: summary ? summary.count : steps.length, failedCount, failedLabel, activeVerb: resolveActiveVerb(steps, trace, statusLine) };
}

/** 3-tier timer & single-header copy (Astra §4.6–§4.7): <1s silent, 1–9.9s verb, >=10s clock; errors immediate. */
export function formatTurnHeader(p: TurnPresentation, now: number): { silent: boolean; text: string; clockLabel: string | null; tone: "normal" | "live" | "warn" | "danger" } {
	if (p.phase === "paused") return { silent: false, text: "会话已暂停", clockLabel: null, tone: "warn" };
	if (p.phase === "waiting") return { silent: false, text: "等待你的确认", clockLabel: null, tone: "warn" };
	if (p.phase === "failed") return { silent: false, text: p.failedLabel ? `执行失败 · ${p.failedLabel}` : "执行失败", clockLabel: null, tone: "danger" };
	if (p.phase === "cancelled") return { silent: false, text: p.stepCount > 0 ? `已停止 · ${p.stepCount} 步` : "已停止", clockLabel: null, tone: "normal" };
	if (p.phase === "running" || p.phase === "pending") {
		const liveMs = p.startedAt > 0 ? Math.max(0, now - p.startedAt) : 1_000;
		const clockLabel = liveMs >= 10_000 ? formatWholeSeconds(Math.floor(liveMs / 1000)) : null;
		if (p.lastActivityAt > 0) {
			const quietMs = now - p.lastActivityAt;
			if (quietMs >= LONG_QUIET_WAIT_THRESHOLD_MS) return { silent: false, text: "长时间无新输出，正在等待模型或工具响应…", clockLabel, tone: "warn" };
			if (quietMs >= QUIET_WAIT_THRESHOLD_MS) return { silent: false, text: "思考时间较长，仍在处理中…", clockLabel, tone: "live" };
		}
		if (liveMs < 1_000 && p.stepCount === 0) return { silent: true, text: p.activeVerb, clockLabel: null, tone: "live" };
		return { silent: false, text: p.activeVerb, clockLabel, tone: "live" };
	}
	const durLabel = p.elapsedMs && p.elapsedMs >= 1_000 ? formatWholeSeconds(Math.round(p.elapsedMs / 1000)) : null;
	const parts = [...(durLabel ? [`已工作 ${durLabel}`] : []), ...(p.stepCount > 0 ? [`${p.stepCount} 步`] : [])];
	return { silent: parts.length === 0, text: parts.join(" · ") || "已完成", clockLabel: null, tone: "normal" };
}

function formatWholeSeconds(totalSec: number): string {
	if (totalSec < 60) return `${totalSec}s`;
	const mins = Math.floor(totalSec / 60);
	return mins < 60 ? `${mins}m ${String(totalSec % 60).padStart(2, "0")}s` : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
}
/** Compact step duration (`0.4s`, `3.2s`, `14s`, `1m 05s`); returns `null` if unknown/<=0. */
export const formatProcessDuration = (ms: number | undefined | null): string | null =>
	typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 ? null : ms < 10_000 ? `${(Math.max(1, Math.round(ms / 100)) / 10).toFixed(1)}s` : formatWholeSeconds(Math.round(ms / 1000));

/** Merged interval union of `[ts, endTs ?? now]` across tool steps (excludes LLM gaps & parallel double-counting). */
export function computeToolExecMs(steps: readonly TurnTraceStep[], now?: number): number {
	const intervals: [number, number][] = [], liveNow = typeof now === "number" && Number.isFinite(now) ? now : undefined;
	for (const s of steps) {
		if (s.kind !== "tool" || !(s.ts > 0)) continue;
		const end = s.endTs !== undefined && Number.isFinite(s.endTs) ? s.endTs : s.status === "running" ? liveNow : undefined;
		if (end !== undefined && end > s.ts) intervals.push([s.ts, end]);
	}
	if (intervals.length === 0) return 0;
	intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let total = 0, [curStart, curEnd] = intervals[0]!;
	for (let i = 1; i < intervals.length; i += 1) {
		const [start, end] = intervals[i]!;
		if (start <= curEnd) curEnd = Math.max(curEnd, end);
		else { total += curEnd - curStart; curStart = start; curEnd = end; }
	}
	return total + (curEnd - curStart);
}

export function truncateByLines(raw: string, maxLines: number, maxChars?: number, tail = false): { text: string; totalLines: number; truncated: boolean } {
	const lines = raw.split(/\r?\n/), linesTrunc = lines.length > maxLines, byLines = linesTrunc ? (tail ? lines.slice(-maxLines) : lines.slice(0, maxLines)).join("\n") : raw;
	const charTrunc = maxChars !== undefined && byLines.length > maxChars;
	return { text: charTrunc ? tail ? `…${byLines.slice(-maxChars)}` : `${byLines.slice(0, maxChars)}…` : byLines, totalLines: lines.length, truncated: linesTrunc || charTrunc };
}

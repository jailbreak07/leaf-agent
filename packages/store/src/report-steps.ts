/** One delivered report can cover only part of its turn. Always summarize after
 * partitioning, and identify the report rather than the whole turn on expand. */
export interface ReportStepSummary {
  ref: string;
  count: number;
  failedCount: number;
  failedTool?: string;
  firstTs?: number;
  lastTs?: number;
}

// Keep tiny traces inline. Avoid serializing entire tool outputs to check size.
function fitsInline(steps: readonly unknown[]): boolean {
  let remaining = 640;
  if (steps.length > 8) return false;
  for (const step of steps) {
    if (!step || typeof step !== 'object') return false;
    for (const [key, value] of Object.entries(step)) {
      if (value && typeof value === 'object') return false;
      remaining -= key.length + 6 + (typeof value === 'string' ? Buffer.byteLength(value) : 8);
      if (remaining < 0) return false;
    }
  }
  return true;
}

const text = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && !!v.trim());
const time = (...values: unknown[]) => values.find((v): v is number => typeof v === 'number' && Number.isFinite(v));

export function summarizeReportSteps(ref: string, steps: readonly unknown[]): ReportStepSummary | undefined {
  if (!ref || fitsInline(steps)) return;
  const out: ReportStepSummary = { ref, count: 0, failedCount: 0 };
  for (const raw of steps) {
    if (typeof raw === 'string') {
      if (raw.trim()) out.count++;
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const s = raw as Record<string, unknown>;
    const thinking = /^(thinking|reasoning|thought)$/i.test(text(s.kind, s.type)?.trim() ?? '');
    const tool = text(s.toolName, s.tool_name, s.tool, s.name);
    const args = s.args ?? s.arguments ?? s.input;
    if (thinking ? !text(s.text, s.content, s.thinking, s.summary)
      : !tool && !text(s.detail, s.gist, s.text, s.summary, s.toolSummary, args) && !(args && typeof args === 'object')) continue;
    out.count++;
    const ts = time(s.ts, s.at, s.timestamp), end = time(s.endTs, s.end_ts) ?? ts;
    if (ts !== undefined && ts > 0) out.firstTs = Math.min(out.firstTs ?? ts, ts);
    if (end !== undefined) out.lastTs = Math.max(out.lastTs ?? end, end);
    if (s.ok === false || s.isError === true || s.status === 'error' || s.status === 'failed' ||
        (typeof s.exitCode === 'number' && s.exitCode !== 0)) {
      out.failedCount++;
      out.failedTool = tool?.trim().slice(0, 100) || '工具';
    } else if (!thinking) delete out.failedTool;
  }
  return out;
}

export function compactReportSteps(target: { steps?: unknown; stepSummary?: unknown }, ref: string): void {
  if (!Array.isArray(target.steps)) return;
  const summary = summarizeReportSteps(ref, target.steps);
  if (summary) {
    delete target.steps;
    if (summary.count) target.stepSummary = summary;
  }
}

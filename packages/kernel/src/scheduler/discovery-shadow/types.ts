import type { StatementSync } from "node:sqlite";
import { tryPrepareStmt } from "../../store/schema.ts";
import type { KernelDb } from "../../store/db.ts";
import { autopilotDirection } from "../../../../store/src/index.ts";
export const DISCOVERY_TRIGGER_SHADOW_META_KEY = "discovery_trigger_shadow";
export const DISCOVERY_HINT_INBOX_KIND = "discovery_hint";
export const DEFAULT_DISCOVERY_PEAK_WINDOW_MS = 30 * 60_000;
export const DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS = 10 * 60_000;
export const DEFAULT_DISCOVERY_RUNNING_DURATION_MS = 5 * 60_000;
export const DEFAULT_DISCOVERY_SHADOW_MAX_PERSISTED = 200;
export type DiscoveryShadowRule = "A" | "B";
export interface DiscoveryShadowEvent {
  rootId?: string;
  event: "discovery_trigger_shadow";
  ts: number;
  rule: DiscoveryShadowRule;
  active: number;
  peakActive30m: number;
  readyTodoCount: number;
  recentDispatch10m: number;
  running5mCount: number;
  halfRunning5m: boolean;
  reviewActiveCount: number;
  halfReviewOrRework: boolean;
}
export interface DiscoveryHintPayload {
  event: "discovery_hint";
  ts: number;
  rules: DiscoveryShadowRule[];
  triggerReason: string;
  activeWorkers: number;
  peakWorkers30m: number;
  effectiveCapacity?: number | null;
  readyTodoCount: number;
  recentDispatch10m: number;
  running5mCount: number;
  reviewActiveCount: number;
  text: string;
}
export interface BuildDiscoveryHintOptions {
  effectiveCapacity?: number | null;
  mode?: "timed" | "continuous";
  triggerReason?:
    "drained_to_zero" | "autopilot_activation" | "silence_fallback";
}
export interface DiscoveryShadowOptions {
  peakWindowMs?: number;
  dispatchWindowMs?: number;
  runningDurationMs?: number;
  liveHintEnabled?: boolean;
  maxPersistedEvents?: number;
  logStream?: { write: (chunk: string) => unknown };
}
export interface ActiveDirectWorkerSample {
  id: string;
  status: string;
  updated_at: number;
}
export interface Wave {
  peak: number;
  phase: "armed" | "drained";
  baselineMaxIssueNum?: number;
  consecutiveEmptyDiscoveryRounds?: number;
}
export function observeWave(
  prior: Wave | undefined,
  active: number,
  observed: number,
): Wave {
  if (!prior || prior.phase !== "drained")
    return { phase: "armed", peak: Math.max(prior?.peak ?? 0, observed) };
  return active > 0
    ? { phase: "armed", peak: active }
    : { phase: "drained", peak: prior.peak };
}
export function buildDiscoveryHint(
  events: ReadonlyArray<DiscoveryShadowEvent>,
  opts: BuildDiscoveryHintOptions = {},
): DiscoveryHintPayload | null {
  const triggerReason = opts.triggerReason ?? "drained_to_zero";
  const rawCap = opts.effectiveCapacity;
  const effectiveCapacity =
    typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap > 0
      ? Math.floor(rawCap)
      : null;
  const sample = events.find(
    (ev) =>
      ev.rule === "A" &&
      ev.readyTodoCount === 0 &&
      (triggerReason === "autopilot_activation"
        ? effectiveCapacity === null || ev.active < effectiveCapacity
        : ev.active === 0),
  );
  if (!sample) return null;
  const summary = `Autopilot idle check (${triggerReason}): active=${sample.active} workers, ready_todo=${sample.readyTodoCount}.`;
  const text = opts.mode
    ? `${summary} ${autopilotDirection(opts.mode, true)}`
    : summary;
  return {
    event: "discovery_hint",
    ts: sample.ts,
    rules: ["A"],
    triggerReason,
    activeWorkers: sample.active,
    peakWorkers30m: sample.peakActive30m,
    ...(effectiveCapacity !== null ? { effectiveCapacity } : {}),
    readyTodoCount: sample.readyTodoCount,
    recentDispatch10m: sample.recentDispatch10m,
    running5mCount: sample.running5mCount,
    reviewActiveCount: sample.reviewActiveCount,
    text,
  };
}
export const BRIEF_EXCERPT_MAX_CHARS = 200;
const REVIEW_OR_REWORK_RE =
  /冷审|审阅|审查|修订|返修|独立[\s\S]*审|no[\s_-]?go|复审|盲审|adversarial|review|(?:^|[^a-z0-9])r[1-9]\b|打回|修净/i;
export function isReviewOrReworkBrief(
  text: string | null | undefined,
): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return REVIEW_OR_REWORK_RE.test(text.slice(0, BRIEF_EXCERPT_MAX_CHARS));
}
export function tryPrepare(db: KernelDb, sql: string): StatementSync | null {
  return tryPrepareStmt(db.raw, sql);
}
export function normalizeNonNegativeMs(
  raw: number | undefined,
  fallback: number,
): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : fallback;
}
export function normalizePositiveInt(
  raw: number | undefined,
  fallback: number,
): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1
    ? raw
    : fallback;
}
export const BRIEF_EXCERPT_SQL = `
  substr(
    CASE
      WHEN json_valid(ib.payload) THEN COALESCE(
        json_extract(ib.payload, '$.goal'),
        json_extract(ib.payload, '$.body'),
        json_extract(ib.payload, '$.text'),
        json_extract(ib.payload, '$.message'),
        ''
      )
      ELSE ib.payload
    END,
    1,
    ${BRIEF_EXCERPT_MAX_CHARS}
  )
`;

// Layered guaranteed-preservation context compaction.
// Reserves task goal first (up to 6k tokens), then recent Owner user inputs (from 20k budget),
// then up to two other-agent reports (4k each, 8k total) from leftover budget — all emitted in view order.
import { randomUUID } from 'node:crypto';
import {
  AUTO_COMPACT_RATIO,
  COMPACT_HINT_65_RATIO,
  COMPACT_HINT_80_RATIO,
  COMPACT_HINT_90_RATIO,
  DEFAULT_COMPACT_AT_TOKENS,
  MAX_POLICY_CONTEXT_WINDOW_CAP,
  POLICY_CONTEXT_WINDOW_CAP,
  readRuntimeCompactAtTokens,
  resolveCompactThresholds,
  resolveRuntimeCompactAtTokens,
  type CompactThresholds,
  type ResolveCompactAtTokensOptions,
} from '../../../platform/src/compact-policy.ts';
import { isOwnerInboxMessage } from '../../../platform/src/owner-inbox.ts';
import { estimateTokens } from '../../../platform/src/token-estimate.ts';
import { truncateUtf8Middle } from '../../../platform/src/tool-output.ts';
import {
  COMPACT_HANDOFF_LLM_PROMPT,
  extractFactualAnchors,
  formatFactualAnchorDigest,
} from '../compact-handoff-anchors.ts';
import type { ReadOnlyLocalStore } from '../store-ro.ts';
import { formatInlineMessageHeader } from './f3-view-hydration.ts';
import { resolveModelDefaultContextWindow } from './model-capabilities.ts';

export {
  AUTO_COMPACT_RATIO,
  COMPACT_HINT_65_RATIO,
  COMPACT_HINT_80_RATIO,
  COMPACT_HINT_90_RATIO,
  DEFAULT_COMPACT_AT_TOKENS,
  MAX_POLICY_CONTEXT_WINDOW_CAP,
  POLICY_CONTEXT_WINDOW_CAP,
  readRuntimeCompactAtTokens,
  resolveCompactThresholds,
  resolveRuntimeCompactAtTokens,
  type CompactThresholds,
  type ResolveCompactAtTokensOptions,
};

export const COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000;
export const COMPACT_GOAL_MAX_TOKENS = COMPACT_USER_MESSAGE_MAX_TOKENS * 0.3; // 6_000
export const COMPACT_AGENT_MESSAGE_MAX_TOKENS = COMPACT_USER_MESSAGE_MAX_TOKENS / 5; // 4_000

export type CompactHintLevel = 'none' | 'hint_65' | 'hint_80' | 'hint_90' | 'auto_100';
export type EmittableCompactHintLevel = 'hint_65' | 'hint_80' | 'hint_90';
export type CompactWireLevel = '65%' | '80%' | '90%';

export interface ContextPressureEvaluation {
  level: CompactHintLevel;
  wireLevel?: CompactWireLevel;
  ratio: number;
  percent: number;
  hintText?: string;
}

export function formatUtcTimestamp(ms?: number | null): string {
  const safeMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  const d = new Date(safeMs);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}Z`;
}

export function formatCompactTokenCount(tokens: number): string {
  const n = Math.max(0, Math.floor(Number.isFinite(tokens) ? tokens : 0));
  return n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n);
}

export function formatCompactHintEnvelope(opts: {
  level: EmittableCompactHintLevel;
  usedTokens: number;
  capTokens: number;
  tsMs?: number;
}): string {
  const used = formatCompactTokenCount(opts.usedTokens);
  const cap = formatCompactTokenCount(opts.capTokens);
  const ts = formatUtcTimestamp(opts.tsMs);
  if (opts.level === 'hint_90') {
    return [
      `<sys kind="compact_hint" level="90%" used="${used}" cap="${cap}" ts="${ts}">`,
      `Context usage is at ${used}/${cap} (90%). Finish your current atomic step without starting new work and run \`ctx compact\` now with full evidence fidelity (save \`ctx note\` checkpoints, verify \`--keep\` IDs, and check anti-omission items). Preserve the handoff before the harness compacts the session.`,
      '</sys>',
    ].join('\n');
  }
  if (opts.level === 'hint_80') {
    return [
      `<sys kind="compact_hint" level="80%" used="${used}" cap="${cap}" ts="${ts}">`,
      `Context usage is at ${used}/${cap} (80%). Run \`ctx compact\` now while ample headroom remains, preserving decisions, exact anchors, ruled-out paths, and next steps.`,
      '</sys>',
    ].join('\n');
  }
  return [
    `<sys kind="compact_hint" level="65%" used="${used}" cap="${cap}" ts="${ts}">`,
    `Context usage is at ${used}/${cap} (65%). Plan a clean \`ctx compact\` at your next natural breakpoint.`,
    '</sys>',
  ].join('\n');
}

export const SUMMARY_PREFIX =
  'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';

export const KEPT_EMBEDS_LINE =
  'User inputs and messages the context before this summary showed inside its notes:';

export interface CompactEntry {
  id: string;
  kind: 'input' | 'message' | 'assistant' | 'tool' | 'note' | string;
  /** Origin actor/sender: 'user' / 'owner' for user inputs, actorId for agent messages, 'harness' for system facts. */
  from: string;
  text: string;
  /** Exact input for summary requests. Keep directive checks on the body alone. */
  renderedEnvelope?: string;
  active: boolean;
  isGoal?: boolean;
  hasImages?: boolean;
  /** Optional expanded token count for messages with embeds; defaults to approxTokenCount(text). */
  expandedTokens?: number;
  /** Nested inputs/messages that were shown via embeds inside an earlier compact note. */
  embeddedInputs?: ReadonlyArray<{
    id: string;
    ref: string;
    kind: 'input' | 'message';
    from: string;
    text: string;
    lines?: [number, number];
  }>;
}

export interface KeptInput {
  entryId: string;
  display?: { mode: 'middle'; tokens: number };
}

export interface KeptEmbed {
  id: string;
  ref: string;
}

export interface CompactionPlan {
  kept: KeptInput[];
  embedded: KeptEmbed[];
  dropped: string[];
  usedTokens: number;
}

export function approxTokenCount(text: string): number {
  return estimateTokens(text);
}

export function evaluateContextPressure(
  currentTokens: number,
  contextWindowTokens: number,
  thresholds?: CompactThresholds,
  opts?: { tsMs?: number; externalCli?: boolean },
): ContextPressureEvaluation {
  const t100 =
    thresholds?.auto100Tokens ??
    thresholds?.triggerTokens ??
    (contextWindowTokens > 0 ? Math.floor(contextWindowTokens * AUTO_COMPACT_RATIO) : 0);
  if (t100 <= 0) {
    return { level: 'none', ratio: 0, percent: 0 };
  }
  const warn65 = thresholds?.warn65Tokens ?? Math.floor(t100 * COMPACT_HINT_65_RATIO);
  const warn80 = thresholds?.warn80Tokens ?? Math.floor(t100 * COMPACT_HINT_80_RATIO);
  const urgent90 = thresholds?.urgent90Tokens ?? Math.floor(t100 * COMPACT_HINT_90_RATIO);
  const ratio = currentTokens / t100;
  const percent = Math.round(ratio * 100);
  if (!opts?.externalCli && currentTokens >= t100) {
    return { level: 'auto_100', ratio, percent };
  }
  if (urgent90 > 0 && currentTokens >= urgent90) {
    return {
      level: 'hint_90',
      wireLevel: '90%',
      ratio,
      percent,
      hintText: formatCompactHintEnvelope({
        level: 'hint_90',
        usedTokens: currentTokens,
        capTokens: t100,
        tsMs: opts?.tsMs,
      }),
    };
  }
  if (warn80 > 0 && currentTokens >= warn80) {
    return {
      level: 'hint_80',
      wireLevel: '80%',
      ratio,
      percent,
      hintText: formatCompactHintEnvelope({
        level: 'hint_80',
        usedTokens: currentTokens,
        capTokens: t100,
        tsMs: opts?.tsMs,
      }),
    };
  }
  if (warn65 > 0 && currentTokens >= warn65) {
    return {
      level: 'hint_65',
      wireLevel: '65%',
      ratio,
      percent,
      hintText: formatCompactHintEnvelope({
        level: 'hint_65',
        usedTokens: currentTokens,
        capTokens: t100,
        tsMs: opts?.tsMs,
      }),
    };
  }
  return { level: 'none', ratio, percent };
}

export const MAX_EMITTED_COMPACT_HINT_ENTRIES = 4096;

interface HintState {
  boundary: string;
  level?: EmittableCompactHintLevel;
  // A completion invalidates the previous occupancy until the CLI reports a new one.
  awaitingOccupancy?: boolean;
  pending?: { level: EmittableCompactHintLevel; usedTokens: number; capTokens: number };
  // The input ID survives a restore. Only the runner that sent it owns the RPC.
  inputId?: string;
  accepted?: Promise<boolean>;
}

const emittedCompactHintsByActor = new Map<string, HintState>();

function setEmittedCompactHintEntry(
  scopeKey: string,
  entry: HintState,
): void {
  if (emittedCompactHintsByActor.has(scopeKey)) {
    emittedCompactHintsByActor.delete(scopeKey);
  } else if (emittedCompactHintsByActor.size >= MAX_EMITTED_COMPACT_HINT_ENTRIES) {
    const oldestKey = emittedCompactHintsByActor.keys().next().value;
    if (oldestKey !== undefined) {
      emittedCompactHintsByActor.delete(oldestKey);
    }
  }
  emittedCompactHintsByActor.set(scopeKey, entry);
}

export function getEmittedCompactHintEntryCount(): number {
  return emittedCompactHintsByActor.size;
}

const softLevels = ['hint_65', 'hint_80', 'hint_90'] as const;

const hintRank: Record<EmittableCompactHintLevel, number> = {
  hint_65: 65, hint_80: 80, hint_90: 90,
};

// Each assistant/delegate row carries the highest soft hint for its original boundary,
// even after context usage falls. Never infer delivery from token counts alone.
export function restoreCompactHints(
  store: ReadOnlyLocalStore, actorId: string, scopeKey: string, boundary: string,
): void {
  const meta = store.messages.listRecentByActor(actorId, {
    kinds: ['assistant', 'delegate'], limit: 1,
  })[0]?.meta;
  if (meta?.compactHintBoundary !== boundary) return;
  const level = softLevels.find((value) => value === meta.compactHintLevel);
  const unconfirmed = meta.pendingCompactHint as (Partial<NonNullable<HintState['pending']>> & { inputId?: string }) | undefined;
  // During a late ACK or its durable update only the exact same reservation
  // may outrank the committed snapshot. Native resets can reuse a Leaf boundary.
  const inputId = typeof unconfirmed?.inputId === 'string' ? unconfirmed.inputId : undefined;
  const live = emittedCompactHintsByActor.get(scopeKey);
  if (inputId && live?.boundary === boundary && live.inputId === inputId) return;
  const pendingLevel = softLevels.find(value => value === unconfirmed?.level);
  const pending = pendingLevel && unconfirmed?.usedTokens && unconfirmed.capTokens
    ? { level: pendingLevel, usedTokens: unconfirmed.usedTokens, capTokens: unconfirmed.capTokens } : undefined;
  if (level || pending || meta.awaitingCompactOccupancy === true) {
    setEmittedCompactHintEntry(scopeKey, { boundary, level, pending, inputId, awaitingOccupancy: meta.awaitingCompactOccupancy === true });
  }
}

export function compactHintMetadata(scopeKey: string, boundary: string) {
  const state = emittedCompactHintsByActor.get(scopeKey);
  if (state?.boundary !== boundary) return {};
  return {
    compactHintBoundary: boundary,
    ...(state.level && { compactHintLevel: state.level }),
    ...(state.pending && { pendingCompactHint: {
      ...state.pending, ...(state.inputId && { inputId: state.inputId }),
    } }),
    ...(state.awaitingOccupancy && { awaitingCompactOccupancy: true }),
  };
}

export function pendingCompactHintSteer(scopeKey: string, boundary: string) {
  const state = emittedCompactHintsByActor.get(scopeKey);
  if (state?.boundary === boundary && state.pending && state.inputId && state.accepted) {
    return { inputId: state.inputId, accepted: state.accepted };
  }
}

export function resetNativeCompactHints(scopeKey: string, boundary: string): void {
  setEmittedCompactHintEntry(scopeKey, { boundary, awaitingOccupancy: true });
}

export function observeCliOccupancy(scopeKey: string, boundary: string): void {
  const state = emittedCompactHintsByActor.get(scopeKey);
  if (state?.boundary === boundary) state.awaitingOccupancy = false;
}

// Reserve the highest crossing synchronously. Failed or unsupported steers remain
// eligible for the next normal prompt. An old acknowledgement cannot revive a reset.
export function sendLiveCompactHint(
  scopeKey: string, boundary: string, pending: NonNullable<HintState['pending']>,
  send?: (inputId: string) => Promise<{ ok: boolean }>,
): Promise<boolean> | undefined {
  const prev = emittedCompactHintsByActor.get(scopeKey);
  const state = prev?.boundary === boundary ? prev : { boundary };
  if (state.level && hintRank[state.level] >= hintRank[pending.level]) return;
  if (state.pending && hintRank[state.pending.level] >= hintRank[pending.level]) return;
  state.pending = pending;
  state.inputId = undefined;
  state.accepted = undefined;
  setEmittedCompactHintEntry(scopeKey, state);
  if (!send) return;
  const inputId = randomUUID();
  state.inputId = inputId;
  const deliver = async () => {
    try {
      if (!(await send(inputId)).ok) return false;
    } catch {
      return false;
    }
    // The original attempt and its store may already be closed. A cold restore
    // can replace the object while retaining the same pending input ID.
    const current = emittedCompactHintsByActor.get(scopeKey);
    if (current === state || (current?.boundary === boundary && current.inputId === inputId)) {
      if (!current.level || hintRank[current.level] < hintRank[pending.level]) current.level = pending.level;
      if (current.inputId === inputId) current.pending = undefined;
    }
    return true;
  };
  const accepted = deliver();
  if (state.inputId === inputId) state.accepted = accepted;
  return accepted;
}

export function clearEmittedCompactHints(scopeKey?: string): void {
  if (!scopeKey) {
    emittedCompactHintsByActor.clear();
    return;
  }
  emittedCompactHintsByActor.delete(scopeKey);
  if (!scopeKey.includes('::')) {
    const suffix = `::${scopeKey}`;
    for (const key of [...emittedCompactHintsByActor.keys()]) {
      if (key.endsWith(suffix)) {
        emittedCompactHintsByActor.delete(key);
      }
    }
  }
}

export function hasEmittedCompactHint(
  scopeKey: string,
  compactBoundary: string,
  level: EmittableCompactHintLevel,
): boolean {
  const entry = emittedCompactHintsByActor.get(scopeKey);
  if (!entry) return false;
  emittedCompactHintsByActor.delete(scopeKey);
  emittedCompactHintsByActor.set(scopeKey, entry);
  if (entry.boundary !== compactBoundary || !entry.level) return false;
  return hintRank[entry.level] >= hintRank[level];
}

// API turns request auto-compaction at T100. CLI turns cap the notice at 90%.
export function consumeOneShotCompactHint(opts: {
  scopeKey: string;
  compactBoundary: string;
  currentTokens: number;
  contextWindowTokens?: number | null;
  compactAtTokens?: number;
  thresholds?: CompactThresholds;
  tsMs?: number;
  externalCli?: boolean;
}): {
  level: CompactHintLevel;
  wireLevel?: CompactWireLevel;
  hintText?: string;
  evaluation: ContextPressureEvaluation;
} {
  const thresholds =
    opts.thresholds ??
    resolveCompactThresholds({
      contextWindowTokens: opts.contextWindowTokens,
      compactAtTokens: opts.compactAtTokens,
    });
  const evaluation = evaluateContextPressure(
    opts.currentTokens,
    opts.contextWindowTokens ?? thresholds.policyWindow,
    thresholds,
    { tsMs: opts.tsMs, externalCli: opts.externalCli },
  );
  const state = opts.externalCli ? emittedCompactHintsByActor.get(opts.scopeKey) : undefined;
  if (state?.boundary === opts.compactBoundary) {
    if (state.awaitingOccupancy) return { level: 'none', evaluation };
    const pending = state.pending;
    if (pending && (evaluation.level === 'none' || evaluation.level === 'auto_100' ||
        hintRank[pending.level] > hintRank[evaluation.level])) {
      setEmittedCompactHintEntry(opts.scopeKey, { boundary: opts.compactBoundary, level: pending.level });
      return { level: pending.level, wireLevel: (hintRank[pending.level] + '%') as CompactWireLevel,
        hintText: formatCompactHintEnvelope({ ...pending, tsMs: opts.tsMs }), evaluation };
    }
  }
  const trackedLevel = evaluation.level;
  if (trackedLevel === 'none' || trackedLevel === 'auto_100') {
    return { level: evaluation.level, evaluation };
  }
  if (hasEmittedCompactHint(opts.scopeKey, opts.compactBoundary, trackedLevel)) {
    return { level: 'none', evaluation };
  }
  setEmittedCompactHintEntry(opts.scopeKey, { boundary: opts.compactBoundary, level: trackedLevel });
  return {
    level: evaluation.level,
    wireLevel: evaluation.wireLevel,
    hintText: evaluation.hintText,
    evaluation,
  };
}

/**
 * Deterministic middle truncation keeping head and tail within `maxTokens` (4 bytes/token).
 */
export function truncateMiddle(text: string, maxTokens: number): string {
  return truncateUtf8Middle(text, maxTokens * 4, '\n… [middle truncated for compaction] …\n');
}

const PRIORITY_OWNER_DIRECTIVE_RE =
  /\b(?:stop|abort|halt|cancel|pause|freeze|emergency|urgent|do\s+not|don't)\b|停止|暂停|取消|终止|别动|不要|立刻停|马上停/i;

/**
 * Returns true when an Owner-authored message is a compact control/stop directive
 * that must never be starved or dropped by compaction or truncation.
 */
export function isPriorityOwnerDirectiveText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 2_000) return false;
  return PRIORITY_OWNER_DIRECTIVE_RE.test(trimmed);
}

function isUserInputEntry(kind: string, from: string): boolean {
  return kind === 'input' && isOwnerInboxMessage({ senderId: from, kind });
}

function isOtherAgentMessage(kind: string, from: string, selfActorId?: string): boolean {
  return kind === 'message' && from !== 'harness' && from !== selfActorId;
}

interface Candidate {
  id: string;
  kind: string;
  from: string;
  text: string;
  position: number;
  hasImages: boolean;
  expandedTokens?: number;
  embedRef?: string;
}

/**
 * Compute layered compaction plan:
 * 1. Reserve visible task goal first (up to 6k tokens, leaving >= 14k for Owner inputs).
 * 2. Walk visible entries newest-first, reserving Owner user inputs from remaining 20k window.
 * 3. From remaining budget (capped at 8k total, 4k per report), reserve other agents' messages.
 * 4. Emit kept entries and re-embedded note references in original view order.
 */
export function planCompaction(
  entries: readonly CompactEntry[],
  opts: { selfActorId?: string; maxTokens?: number } = {},
): CompactionPlan {
  const visible = entries.filter((e) => e.active);
  const maxTokens = opts.maxTokens ?? COMPACT_USER_MESSAGE_MAX_TOKENS;
  const goalCap = Math.floor(maxTokens * 0.3);
  const agentMsgCap = Math.floor(maxTokens / 5);
  const agentTotalCap = 2 * agentMsgCap;

  const claims: Array<{ position: number; value: KeptInput | KeptEmbed }> = [];
  const reports: Candidate[] = [];
  const seen = new Set<string>();
  let remaining = maxTokens;

  const take = (cand: Candidate, allowance: number): number => {
    if (allowance <= 0) return 0;
    const raw = approxTokenCount(cand.text);
    const tokens =
      cand.kind === 'message' && cand.expandedTokens !== undefined
        ? Math.max(raw, cand.expandedTokens)
        : raw;
    const cost = tokens > allowance ? Math.min(raw, allowance) : tokens;

    if (cand.embedRef && tokens <= allowance) {
      claims.push({ position: cand.position, value: { id: cand.id, ref: cand.embedRef } });
    } else {
      const kept: KeptInput = { entryId: cand.id };
      if (tokens > allowance || cand.hasImages) {
        kept.display = { mode: 'middle', tokens: Math.min(raw, allowance) };
      }
      claims.push({ position: cand.position, value: kept });
    }
    return cost;
  };

  // Layer 1: Task goal (first visible entry marked isGoal)
  const goalIdx = visible.findIndex((e) => e.isGoal === true);
  if (goalIdx !== -1) {
    const g = visible[goalIdx];
    remaining -= take(
      {
        id: g.id,
        kind: g.kind,
        from: g.from,
        text: g.text,
        position: goalIdx,
        hasImages: g.hasImages === true,
        expandedTokens: g.expandedTokens,
      },
      Math.min(remaining, goalCap),
    );
    seen.add(g.id);
  }

  const consider = (cand: Candidate) => {
    if (seen.has(cand.id)) return;
    seen.add(cand.id);
    if (isUserInputEntry(cand.kind, cand.from)) {
      remaining -= take(cand, remaining);
    } else if (isOtherAgentMessage(cand.kind, cand.from, opts.selfActorId)) {
      reports.push(cand);
    }
  };

  // Layer 1.5: Priority Owner directives (e.g. standalone STOP / abort / cancel) MUST be
  // reserved before Layer 2 so a large newer message can never starve an Owner STOP in the middle.
  let directiveRoom = Math.min(remaining, Math.max(64, Math.floor(maxTokens * 0.35)));
  for (let i = visible.length - 1; i >= 0 && remaining > 0 && directiveRoom > 0; i -= 1) {
    const entry = visible[i];
    if (seen.has(entry.id)) continue;
    if (!isUserInputEntry(entry.kind, entry.from) || !isPriorityOwnerDirectiveText(entry.text)) continue;
    seen.add(entry.id);
    const used = take(
      {
        id: entry.id,
        kind: entry.kind,
        from: entry.from,
        text: entry.text,
        position: i,
        hasImages: entry.hasImages === true,
        expandedTokens: entry.expandedTokens,
      },
      Math.min(remaining, directiveRoom),
    );
    remaining -= used;
    directiveRoom -= used;
  }

  // Layer 1.75: Reserve the latest active prior compact handoff note so fallback
  // compaction on summary-model failure never discards unfinished tasks, non-repeatable actions,
  // or scheduled timers carried over from the previous valid handoff.
  for (let i = visible.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const entry = visible[i];
    if (seen.has(entry.id)) continue;
    if (entry.kind !== 'compact' || entry.text.trim().length === 0) continue;
    seen.add(entry.id);
    const priorCompactCap = Math.min(remaining, Math.max(128, Math.floor(maxTokens * 0.45)));
    remaining -= take(
      {
        id: entry.id,
        kind: entry.kind,
        from: entry.from,
        text: entry.text,
        position: i,
        hasImages: entry.hasImages === true,
        expandedTokens: entry.expandedTokens,
      },
      priorCompactCap,
    );
    break;
  }

  // Layer 2: Newest-first scan of visible entries and embedded inputs inside notes
  for (let i = visible.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const entry = visible[i];
    if (seen.has(entry.id)) continue;

    if (
      isUserInputEntry(entry.kind, entry.from) ||
      isOtherAgentMessage(entry.kind, entry.from, opts.selfActorId)
    ) {
      consider({
        id: entry.id,
        kind: entry.kind,
        from: entry.from,
        text: entry.text,
        position: i,
        hasImages: entry.hasImages === true,
        expandedTokens: entry.expandedTokens,
      });
      continue;
    }

    if (entry.embeddedInputs && entry.embeddedInputs.length > 0) {
      const list = entry.embeddedInputs;
      for (let j = list.length - 1; j >= 0 && remaining > 0; j -= 1) {
        const emb = list[j];
        consider({
          id: emb.id,
          kind: emb.kind,
          from: emb.from,
          text: emb.text,
          position: i + (j + 1) / (list.length + 1),
          hasImages: false,
          embedRef: emb.ref,
        });
      }
    }
  }

  // Layer 3: Other agents' reports from leftover budget (capped at 8k total, 4k per report)
  let reportRoom = Math.min(remaining, agentTotalCap);
  for (const report of reports) {
    if (reportRoom <= 0) break;
    const used = take(report, Math.min(reportRoom, agentMsgCap));
    reportRoom -= used;
    remaining -= used;
  }

  const kept: KeptInput[] = [];
  const embedded: KeptEmbed[] = [];
  for (const { value } of claims.sort((a, b) => a.position - b.position)) {
    if ('entryId' in value) kept.push(value);
    else embedded.push(value);
  }

  const keptIds = new Set(kept.map((k) => k.entryId));
  const dropped = visible.filter((e) => !keptIds.has(e.id)).map((e) => e.id);

  return {
    kept,
    embedded,
    dropped,
    usedTokens: maxTokens - remaining,
  };
}

export function buildHandoffNoteBody(
  summary: string,
  embedded: readonly KeptEmbed[] = [],
  firstLine?: string,
): string {
  const base = `${firstLine ?? SUMMARY_PREFIX}\n${summary}`;
  if (embedded.length === 0) return base;
  return `${base}\n\n${KEPT_EMBEDS_LINE}\n${embedded.map((e) => `![[${e.ref}]]`).join('\n')}`;
}

export interface AutoCompactHandoff {
  plan: CompactionPlan;
  handoffBody: string;
  sources: string[];
}

export const AUTO_COMPACT_LLM_PROMPT = COMPACT_HANDOFF_LLM_PROMPT;

/**
 * Build a deterministic auto-compaction handoff note using `planCompaction` and `buildHandoffNoteBody`.
 * Preserves goal, recent Owner inputs (including `im:*`), agent reports, deterministic factual anchors
 * extracted from dropped entries (paths, SHAs, workers, errors, constraints, verification counts),
 * and falls back to recent active turns if layered selection is empty.
 */
export function buildAutoCompactHandoff(
  entries: readonly CompactEntry[],
  opts: { selfActorId?: string; maxTokens?: number; maxSummaryTokens?: number } = {},
): AutoCompactHandoff {
  const maxSummaryTokens = Math.max(64, opts.maxSummaryTokens ?? 8_192);
  const plan = planCompaction(entries, {
    selfActorId: opts.selfActorId,
    maxTokens: Math.min(opts.maxTokens ?? COMPACT_USER_MESSAGE_MAX_TOKENS, maxSummaryTokens),
  });
  const byId = new Map(entries.map((e) => [e.id, e]));
  const sections: string[] = [];
  const sources: string[] = [];
  const priorityDirectiveSections: Array<{ text: string; section: string }> = [];

  for (const kept of plan.kept) {
    const entry = byId.get(kept.entryId);
    if (!entry) continue;
    sources.push(entry.id);
    const trimmedText = entry.text.trim();
    const normalizedText =
      entry.kind === 'compact' && trimmedText.startsWith(`${SUMMARY_PREFIX}\n`)
        ? trimmedText.slice(SUMMARY_PREFIX.length + 1).trim()
        : trimmedText;
    const maxTok =
      kept.display?.tokens ??
      Math.max(approxTokenCount(normalizedText), Math.floor(maxSummaryTokens / Math.max(1, plan.kept.length)));
    const body = truncateMiddle(normalizedText, maxTok);
    const section = `${formatInlineMessageHeader({ kind: entry.kind, id: entry.id, from: entry.from })}\n${body}`;
    sections.push(section);
    if (isUserInputEntry(entry.kind, entry.from) && isPriorityOwnerDirectiveText(trimmedText)) {
      priorityDirectiveSections.push({ text: trimmedText, section });
    }
  }

  // Fallback rescue: if layered selection kept nothing (e.g. long assistant/tool run), preserve recent non-empty entries.
  if (sections.length === 0) {
    const recent = entries.filter((e) => e.active && e.text.trim().length > 0).slice(-8);
    const perEntry = Math.max(64, Math.floor(maxSummaryTokens / Math.max(1, recent.length)));
    for (const entry of recent) {
      sources.push(entry.id);
      sections.push(`${formatInlineMessageHeader({ kind: entry.kind, id: entry.id, from: entry.from })}\n${truncateMiddle(entry.text.trim(), perEntry)}`);
    }
  }

  const droppedCount = plan.dropped.length;
  if (droppedCount > 0) {
    const droppedEntries = plan.dropped
      .map((id) => byId.get(id))
      .filter((e): e is CompactEntry => Boolean(e && e.text.trim().length > 0));
    const anchorBudgetChars = Math.min(3_200, Math.max(128, Math.floor(maxSummaryTokens * 4 * 0.25)));
    const anchorDigest = formatFactualAnchorDigest(extractFactualAnchors(droppedEntries), {
      existingText: sections.join('\n\n'),
      maxChars: anchorBudgetChars,
    });
    if (anchorDigest) {
      sections.push(anchorDigest);
    }
    const tailDropped = plan.dropped.slice(-6);
    sections.push(
      `[compacted-history] ${droppedCount} earlier entries compacted (latest IDs: ${tailDropped.join(', ')}). Use \`ctx show <ID>\` if full detail is needed.`,
    );
  }

  const rawSummary =
    sections.length > 0
      ? sections.join('\n\n')
      : 'Prior context compacted automatically to stay within context window limits.';
  let boundedSummary = truncateMiddle(rawSummary, maxSummaryTokens);
  if (priorityDirectiveSections.length > 0) {
    const missingDirectives = priorityDirectiveSections.filter((d) => !boundedSummary.includes(d.text));
    if (missingDirectives.length > 0) {
      const directiveBlock = missingDirectives.map((d) => d.section).join('\n\n');
      const directiveTokens = approxTokenCount(directiveBlock);
      const prefixBudget = Math.max(32, maxSummaryTokens - directiveTokens - 8);
      boundedSummary =
        directiveTokens + 16 < maxSummaryTokens
          ? `${truncateMiddle(boundedSummary, prefixBudget)}\n\n${directiveBlock}`
          : truncateMiddle(directiveBlock, maxSummaryTokens);
    }
  }
  const handoffBody = buildHandoffNoteBody(boundedSummary, plan.embedded);

  return { plan, handoffBody, sources };
}

export function resolveContextWindowTokens(opts: {
  explicit?: number;
  env?: NodeJS.ProcessEnv;
  providerKind: string;
  model: string;
  defaultAiStudioWindow: number;
  baseUrl?: string;
}): number {
  if (opts.explicit && opts.explicit > 0) return opts.explicit;
  const envVal = Number((opts.env ?? process.env).LEAF_CONTEXT_WINDOW);
  if (Number.isFinite(envVal) && envVal > 0) return Math.floor(envVal);
  return resolveModelDefaultContextWindow(opts.providerKind, opts.model, {
    baseUrl: opts.baseUrl,
    defaultAiStudioWindow: opts.defaultAiStudioWindow,
  });
}

export interface CompactableModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: Array<{ callId: string; tool: string; args: Record<string, unknown> }>;
}

/**
 * Extract the most recent complete `(assistant + tool_results)` pair from the tail of `messages`
 * so mid-turn auto-compaction never wipes tool results the model just received.
 */
export function extractRecentToolTurnTail<T extends CompactableModelMessage>(
  messages: readonly T[],
  maxTotalTokens = 2_048,
): T[] {
  let end = messages.length - 1;
  while (
    end >= 0 &&
    messages[end].role === 'user' &&
    (messages[end].content.includes('<sys kind="compact_hint"') ||
      messages[end].content.includes('<harness-compact-hint'))
  ) {
    end -= 1;
  }
  const toolEnd = end;
  while (end >= 0 && messages[end].role === 'tool') {
    end -= 1;
  }
  if (end === toolEnd || end < 0) return [];
  const assistant = messages[end];
  if (assistant.role !== 'assistant' || !assistant.toolCalls || assistant.toolCalls.length === 0) {
    return [];
  }
  const toolMsgs = messages.slice(end + 1, toolEnd + 1);
  const resultIds = new Set(toolMsgs.map((m) => m.toolCallId).filter((id): id is string => Boolean(id)));
  if (!assistant.toolCalls.every((tc) => resultIds.has(tc.callId))) {
    return [];
  }
  const tail = [assistant, ...toolMsgs];
  const toolCallsTokens = approxTokenCount(JSON.stringify(assistant.toolCalls));
  const contentBudget = maxTotalTokens - toolCallsTokens;
  if (contentBudget <= 0) {
    return [];
  }
  const perMsgBudget = Math.floor(contentBudget / tail.length);
  if (perMsgBudget <= 0) {
    return [];
  }
  return tail.map((m) =>
    approxTokenCount(m.content) <= perMsgBudget ? m : { ...m, content: truncateMiddle(m.content, perMsgBudget) },
  );
}

export interface AutoCompactStoreAdapter {
  getActiveViewEntries: (actorId: string) => ReadonlyArray<{ entryId: string; entryKind: string; position: number }>;
  getMessage: (entryId: string) => { role: string; summary: string; meta?: Record<string, unknown> } | undefined;
  /** Optional MVCC read transaction wrapper so view + messages + contextGeneration are read atomically. */
  withReadSnapshot?: <T>(fn: () => T) => T;
  /** Optional atomic contextGeneration / watermark reader (called inside `withReadSnapshot`). */
  readActorContextSnapshot?: (actorId: string) => { contextGeneration: number; viewWatermarkPos: number };
}

export interface AutoCompactPendingInboxItem {
  id: string;
  senderId: string;
  text: string;
  inboxKind?: string;
  renderedEnvelope?: string;
}

export function isCompactOwnerInput(item: Pick<AutoCompactPendingInboxItem, 'senderId' | 'inboxKind' | 'renderedEnvelope'>): boolean {
  return isOwnerInboxMessage({ senderId: item.senderId, kind: item.inboxKind }) &&
    (!item.renderedEnvelope || /^<ch:owner[\s>]/.test(item.renderedEnvelope));
}

export interface AutoCompactResult {
  watermarkPos: number;
  activeWatermarkPos?: number;
  compactNoteId: string;
  seq: number;
  contextGeneration?: number;
  handoffBody: string;
  nextViewPos: number;
}

/**
 * Collect active view + pending/in-memory entries under an atomic MVCC read snapshot,
 * plan layered compaction, and commit the handoff note atomically via kernel `compact.commit`
 * fenced by `(turnId, leaseEpoch)` and `expectedContextGeneration` CAS.
 * Retries once from a fresh MVCC snapshot if an external compaction raced during summarization.
 */
function detectNonOwnerEnvelopeSource(text: string): { kind: string; from: string } | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<')) return null;
  const openMatch = trimmed.match(
    /^<(ch:(?:worker|parent|dream|external)|sys|fyi|recovery-notice|compact-handoff|world)\b([^>]*)>/i,
  );
  if (!openMatch) return null;
  const tag = openMatch[1]!.toLowerCase();
  const attrs = openMatch[2] ?? '';
  if (tag === 'sys' || tag === 'recovery-notice' || tag === 'compact-handoff' || tag === 'world') {
    return { kind: 'system', from: 'system' };
  }
  const attrMatch =
    tag === 'ch:external'
      ? attrs.match(/\bsrc="([^"]+)"/i)
      : attrs.match(/\bfrom="([^"]+)"/i);
  const attrVal = attrMatch?.[1]?.trim();
  const fallbackFrom = tag.startsWith('ch:') ? tag.slice(3) : tag;
  return { kind: 'message', from: attrVal || fallbackFrom };
}

export async function executeAutoCompact(opts: {
  actorId: string;
  sessionId: string;
  step: number;
  attempt: number;
  contextWindowTokens: number;
  /** Optional upper bound for handoff summary tokens (e.g. when unsampled inbox claims are budgeted first). */
  maxSummaryTokens?: number;
  /** When true, exclude `pendingInbox` from compacted summary entries so verbatim replayed claims are not duplicated into the handoff note. */
  excludePendingFromSummary?: boolean;
  /** A later Owner message will be replayed separately from the compacted history. */
  replayingOwnerInput?: boolean;
  turnId?: string;
  leaseEpoch?: number;
  store: AutoCompactStoreAdapter;
  pendingInbox: readonly AutoCompactPendingInboxItem[];
  modelMessages: ReadonlyArray<{ role: string; content: string }>;
  fallbackNextViewPos: number;
  commitCompact: (compact: {
    actorId: string;
    notes: Array<{ content: string; sources: string[] }>;
    watermarkPos?: number;
    idempotencyKey: string;
    turnId?: string;
    leaseEpoch?: number;
    expectedContextGeneration?: number;
  }) => Promise<{
    watermarkPos: number;
    activeWatermarkPos?: number;
    compactNoteId: string;
    seq: number;
    contextGeneration?: number;
  }>;
  /** Optional hot-cache LLM summarizer bound to the exact MVCC snapshot being compacted; falls back cleanly to deterministic layered handoff on null/error (rethrows fatal spend-checkpoint errors). */
  summarizeWithLlm?: (
    prompt: string,
    snapshot?: {
      readonly entries: readonly CompactEntry[];
      readonly expectedContextGeneration?: number;
      readonly watermarkPos?: number;
      readonly casAttempt: number;
    },
  ) => Promise<string | null>;
}): Promise<AutoCompactResult> {
  const runInSnapshot = opts.store.withReadSnapshot
    ? <T>(fn: () => T) => opts.store.withReadSnapshot!(fn)
    : <T>(fn: () => T) => fn();

  for (let casAttempt = 0; casAttempt < 2; casAttempt += 1) {
    const snapRead = runInSnapshot(() => {
      const activeView = opts.store.getActiveViewEntries(opts.actorId);
      const snap = opts.store.readActorContextSnapshot?.(opts.actorId);
      const watermarkPos = snap?.viewWatermarkPos ?? activeView.at(-1)?.position;
      const expectedContextGeneration = snap?.contextGeneration;
      const entries: CompactEntry[] = activeView.map((ve, idx) => {
        const msg = opts.store.getMessage(ve.entryId);
        const text = (typeof msg?.meta?.content === 'string' && msg.meta.content) || msg?.summary || '';
        const isCompact = ve.entryKind === 'compact' || msg?.meta?.compact === true;
        if (isCompact) {
          return {
            id: ve.entryId,
            kind: 'compact',
            from: opts.actorId,
            text,
            active: true,
            isGoal: false,
          };
        }
        const isUser = msg?.role === 'user' || ve.entryKind === 'user' || ve.entryKind === 'input';
        const rawMetaSender = typeof msg?.meta?.senderId === 'string' && msg.meta.senderId.trim()
          ? msg.meta.senderId.trim()
          : undefined;
        const inboxKind = typeof msg?.meta?.inboxKind === 'string' ? msg.meta.inboxKind : undefined;
        if (isUser) {
          const detectedNonOwner = !rawMetaSender ? detectNonOwnerEnvelopeSource(text) : null;
          if (detectedNonOwner) {
            return {
              id: ve.entryId,
              kind: detectedNonOwner.kind,
              from: detectedNonOwner.from,
              text,
              renderedEnvelope: text,
              active: true,
              isGoal: false,
            };
          }
          const senderId = rawMetaSender ?? 'user';
          const renderedEnvelope = typeof msg?.meta?.renderedEnvelope === 'string' && msg.meta.renderedEnvelope
            ? msg.meta.renderedEnvelope : undefined;
          const owner = isCompactOwnerInput({ senderId, inboxKind, renderedEnvelope });
          return {
            id: ve.entryId,
            kind: owner ? 'input' : 'message',
            from: senderId,
            // Preserve worker receipts, including their ctx show pointers, in
            // both the deterministic handoff and the summary request.
            text: owner ? text : renderedEnvelope ?? text,
            renderedEnvelope,
            active: true,
            isGoal: idx === 0,
          };
        }
        const senderId = msg?.role === 'assistant' ? opts.actorId : 'harness';
        return {
          id: ve.entryId,
          kind: ve.entryKind,
          from: senderId,
          text,
          active: true,
          isGoal: false,
        };
      });
      return { entries, watermarkPos, expectedContextGeneration };
    });

    const { entries, watermarkPos, expectedContextGeneration } = snapRead;

    if (!opts.excludePendingFromSummary) {
      for (const u of opts.pendingInbox) {
        const senderId = u.senderId || 'user';
        const owner = isCompactOwnerInput({ ...u, senderId });
        entries.push({
          id: u.id,
          kind: owner ? 'input' : 'message',
          from: senderId,
          text: owner ? u.text : u.renderedEnvelope ?? u.text,
          renderedEnvelope: u.renderedEnvelope,
          active: true,
          isGoal: entries.length === 0,
        });
      }
    }

    if (entries.length === 0 && !opts.excludePendingFromSummary) {
      for (let i = 0; i < opts.modelMessages.length; i += 1) {
        const m = opts.modelMessages[i];
        const detectedNonOwner = m.role === 'user' ? detectNonOwnerEnvelopeSource(m.content) : null;
        entries.push({
          id: `mem-${opts.step}-${i + 1}`,
          kind: detectedNonOwner ? detectedNonOwner.kind : m.role === 'user' ? 'input' : m.role,
          from: detectedNonOwner
            ? detectedNonOwner.from
            : m.role === 'user'
              ? 'user'
              : m.role === 'assistant'
                ? opts.actorId
                : 'harness',
          text: m.content,
          active: true,
          isGoal: i === 0 && m.role === 'user' && !detectedNonOwner,
        });
      }
    }

    const defaultFallbackBudget = Math.max(512, Math.min(12_000, Math.floor(opts.contextWindowTokens * 0.25)));
    const fallbackBudget =
      typeof opts.maxSummaryTokens === 'number' && Number.isFinite(opts.maxSummaryTokens)
        ? Math.max(64, Math.min(defaultFallbackBudget, Math.floor(opts.maxSummaryTokens)))
        : defaultFallbackBudget;
    // The summarizer needs the original chronology, but only the most recent
    // Owner input can still need automatic directive recovery.
    const latestOwner = opts.replayingOwnerInput ? undefined :
      entries.findLast(e => e.active && isUserInputEntry(e.kind, e.from));
    const handoffEntries = entries.filter(e => e === latestOwner ||
      !isUserInputEntry(e.kind, e.from) || !isPriorityOwnerDirectiveText(e.text));
    const handoff = buildAutoCompactHandoff(handoffEntries, {
      selfActorId: opts.actorId,
      maxSummaryTokens: fallbackBudget,
    });

    let finalHandoffBody = handoff.handoffBody;
    if (opts.summarizeWithLlm) {
      try {
        const llmText =
          (
            await opts.summarizeWithLlm(AUTO_COMPACT_LLM_PROMPT, {
              entries,
              ...(expectedContextGeneration !== undefined ? { expectedContextGeneration } : {}),
              ...(watermarkPos !== undefined ? { watermarkPos } : {}),
              casAttempt,
            })
          )?.trim() ?? '';
        if (llmText.length >= 40) {
          // Match whole IDs, so an acknowledgement of inbox:root:10 never
          // counts as a disposition of inbox:root:1. Exclude resolved text
          // from both rescue paths, including the factual anchor digest.
          const citedIds = new Set(llmText.match(/[\w-]+(?:[.:][\w-]+)*/g));
          const recoverable = handoffEntries.filter(e => e !== latestOwner ||
            !isPriorityOwnerDirectiveText(e.text) || !citedIds.has(e.id));
          const missingDigest = formatFactualAnchorDigest(extractFactualAnchors(recoverable), {
            existingText: llmText,
            maxChars: Math.min(1_600, Math.floor(fallbackBudget * 4 * 0.2)),
            header: '[compacted-anchors] Auto-preserved anchors omitted from LLM summary:',
          });
          const missingDirectives = recoverable
            .filter((e) =>
              e.active &&
              isUserInputEntry(e.kind, e.from) &&
              isPriorityOwnerDirectiveText(e.text) &&
              !llmText.includes(e.text.trim()),
            )
            .map(
              (e) =>
                `${formatInlineMessageHeader({ kind: e.kind, id: e.id, from: e.from })}\n${e.text.trim()}`,
            );
          const mergedBase = missingDigest ? `${llmText}\n\n${missingDigest}` : llmText;
          let finalSummary: string;
          if (missingDirectives.length > 0) {
            const directiveBlock = `[compacted-directives] Auto-preserved Owner directives omitted from LLM summary:\n${missingDirectives.join('\n\n')}`;
            const directiveTokens = approxTokenCount(directiveBlock);
            const prefixBudget = Math.max(32, fallbackBudget - directiveTokens - 8);
            finalSummary =
              directiveTokens + 16 < fallbackBudget
                ? `${truncateMiddle(mergedBase, prefixBudget)}\n\n${directiveBlock}`
                : truncateMiddle(directiveBlock, fallbackBudget);
          } else {
            finalSummary = truncateMiddle(mergedBase, fallbackBudget);
          }
          finalHandoffBody = buildHandoffNoteBody(finalSummary, handoff.plan.embedded);
        }
      } catch (sumErr) {
        if (
          sumErr &&
          typeof sumErr === 'object' &&
          (sumErr as { code?: unknown }).code === 'SPEND_CHECKPOINT_FAILED'
        ) {
          throw sumErr;
        }
        // Fallback to deterministic layered handoff when LLM summary fails (e.g. context already exceeded)
      }
    }

    const compactSources =
      handoff.sources.length > 0
        ? handoff.sources
        : entries.map((e) => e.id).filter((id) => typeof id === 'string' && id.trim().length > 0);
    const genSuffix = expectedContextGeneration !== undefined ? `:g${expectedContextGeneration}` : '';
    try {
      const reply = await opts.commitCompact({
        actorId: opts.actorId,
        notes: [
          {
            content: finalHandoffBody,
            sources: compactSources.length > 0 ? compactSources : [opts.sessionId || opts.actorId],
          },
        ],
        ...(watermarkPos !== undefined ? { watermarkPos } : {}),
        ...(opts.turnId !== undefined ? { turnId: opts.turnId } : {}),
        ...(opts.leaseEpoch !== undefined ? { leaseEpoch: opts.leaseEpoch } : {}),
        ...(expectedContextGeneration !== undefined ? { expectedContextGeneration } : {}),
        idempotencyKey: `auto-compact:${opts.sessionId}:${opts.step}:${opts.attempt}${genSuffix}`,
      });
      const authoritativePos =
        typeof reply.activeWatermarkPos === 'number' && Number.isFinite(reply.activeWatermarkPos)
          ? reply.activeWatermarkPos
          : opts.store.getActiveViewEntries(opts.actorId).at(-1)?.position;
      return {
        ...reply,
        handoffBody: finalHandoffBody,
        nextViewPos: (authoritativePos ?? opts.fallbackNextViewPos) + 1,
      };
    } catch (err) {
      const isStale =
        err instanceof Error &&
        ((err as { code?: unknown }).code === 'STALE' || err.name === 'BoundaryStale');
      if (isStale && casAttempt === 0) {
        // External compact landed during summarization: recompute once from fresh MVCC snapshot.
        continue;
      }
      throw err;
    }
  }
  throw new Error(`executeAutoCompact failed after generation CAS retry for actor ${opts.actorId}`);
}

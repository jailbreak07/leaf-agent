export type FeishuInboundSource = 'webhook' | 'poll' | 'ws';

export interface LatencyPercentiles {
  p50: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
}

export interface OptionalLatencyPercentiles extends LatencyPercentiles {
  count: number;
}

export interface FeishuFirstReplyLatencySample {
  inboundExternalMessageId: string;
  outboundExternalMessageId: string | null;
  conversationId: string;
  source: FeishuInboundSource;
  matchedBy: 'replyToExternalId' | 'conversationFifo';
  feishuCreatedAtMs: number | null;
  acceptedAtMs: number;
  dispatchedAtMs: number;
  sendStartedAtMs: number;
  deliveredAtMs: number;
  ingressMs: number;
  adapterIngressMs: number;
  turnWaitMs: number;
  feishuWriteMs: number;
  totalMs: number;
  serverTotalMs: number;
  ackReactionMs: number | null;
}

export interface FeishuFirstReplyLatencySummary {
  sampleCount: number;
  pendingCount: number;
  windowStartedAt: number | null;
  lastSampleAt: number | null;
  totalMs: LatencyPercentiles;
  serverTotalMs: LatencyPercentiles;
  ingressMs: LatencyPercentiles;
  adapterIngressMs: LatencyPercentiles;
  turnWaitMs: LatencyPercentiles;
  feishuWriteMs: LatencyPercentiles;
  ackReactionMs: OptionalLatencyPercentiles;
  recentSamples: FeishuFirstReplyLatencySample[];
}

export interface RecordInboundAcceptedInput {
  externalMessageId: string;
  conversationId: string;
  source: FeishuInboundSource;
  feishuCreatedAtMs?: number | null;
  acceptedAtMs?: number;
}

export interface RecordOutboundDeliveredInput {
  conversationId: string;
  replyToExternalId?: string | null;
  outboundExternalMessageId?: string | null;
  sendStartedAtMs: number;
  deliveredAtMs?: number;
  isBackgroundNotification?: boolean;
}

export interface FeishuLatencyTrackerOptions {
  maxPending?: number;
  pendingTtlMs?: number;
  maxSamples?: number;
  recentLimit?: number;
  now?: () => number;
}

interface PendingInboundEntry {
  externalMessageId: string;
  conversationId: string;
  source: FeishuInboundSource;
  feishuCreatedAtMs: number | null;
  acceptedAtMs: number;
  dispatchedAtMs: number | null;
  ackReactionMs: number | null;
}

export const DEFAULT_LATENCY_MAX_PENDING = 256;
export const DEFAULT_LATENCY_PENDING_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_LATENCY_MAX_SAMPLES = 128;
export const DEFAULT_LATENCY_RECENT_LIMIT = 20;

function computeNearestRankPercentile(sorted: readonly number[], percentile: number): number {
  const n = sorted.length;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil((percentile / 100) * n) - 1));
  return sorted[idx]!;
}

export function computeLatencyPercentiles(values: readonly number[]): LatencyPercentiles {
  if (values.length === 0) {
    return { p50: null, p90: null, min: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: computeNearestRankPercentile(sorted, 50),
    p90: computeNearestRankPercentile(sorted, 90),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
  };
}

function normalizeValidTimestamp(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.round(value);
}

function clampDurationMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/**
 * Tracks 3-segment first-reply latency for Owner Feishu messages:
 * - Segment 1 (`ingressMs`): Feishu `create_time` (with skew-immune `adapterIngressMs`) -> `onInbound` dispatch completion
 * - Segment 2 (`turnWaitMs`): `onInbound` dispatch completion -> outbound first-reply transmission start
 * - Segment 3 (`feishuWriteMs`): outbound transmission start -> Feishu Open API delivery completion
 */
export class FeishuFirstReplyLatencyTracker {
  private readonly maxPending: number;
  private readonly pendingTtlMs: number;
  private readonly maxSamples: number;
  private readonly recentLimit: number;
  private readonly now: () => number;

  private readonly pending = new Map<string, PendingInboundEntry>();
  private readonly matchedInboundIds = new Set<string>();
  private readonly samples: FeishuFirstReplyLatencySample[] = [];

  constructor(opts: FeishuLatencyTrackerOptions = {}) {
    this.maxPending = Math.max(1, Math.floor(opts.maxPending ?? DEFAULT_LATENCY_MAX_PENDING));
    this.pendingTtlMs = Math.max(1, Math.floor(opts.pendingTtlMs ?? DEFAULT_LATENCY_PENDING_TTL_MS));
    this.maxSamples = Math.max(1, Math.floor(opts.maxSamples ?? DEFAULT_LATENCY_MAX_SAMPLES));
    this.recentLimit = Math.max(1, Math.floor(opts.recentLimit ?? DEFAULT_LATENCY_RECENT_LIMIT));
    this.now = opts.now ?? (() => Date.now());
  }

  private evictExpiredPending(nowMs: number): void {
    const cutoff = nowMs - this.pendingTtlMs;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.acceptedAtMs < cutoff) {
        this.pending.delete(id);
      }
    }
  }

  private trimPendingCapacity(): void {
    while (this.pending.size > this.maxPending) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
    }
  }

  private rememberMatchedInbound(externalMessageId: string): void {
    this.matchedInboundIds.delete(externalMessageId);
    this.matchedInboundIds.add(externalMessageId);
    const maxMatched = Math.max(this.maxPending, this.maxSamples * 2);
    while (this.matchedInboundIds.size > maxMatched) {
      const oldestKey = this.matchedInboundIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.matchedInboundIds.delete(oldestKey);
    }
  }

  recordInboundAccepted(input: RecordInboundAcceptedInput): void {
    const id = input.externalMessageId?.trim();
    const conversationId = input.conversationId?.trim();
    if (!id || !conversationId) return;

    const acceptedAtMs = Math.round(input.acceptedAtMs ?? this.now());
    this.evictExpiredPending(acceptedAtMs);

    const feishuCreatedAtMs = normalizeValidTimestamp(input.feishuCreatedAtMs);
    const existing = this.pending.get(id);
    if (existing) {
      existing.conversationId = conversationId;
      if (feishuCreatedAtMs !== null) {
        existing.feishuCreatedAtMs = feishuCreatedAtMs;
      }
      return;
    }

    this.pending.set(id, {
      externalMessageId: id,
      conversationId,
      source: input.source,
      feishuCreatedAtMs,
      acceptedAtMs,
      dispatchedAtMs: null,
      ackReactionMs: null,
    });
    this.trimPendingCapacity();
  }

  recordInboundDispatched(externalMessageId: string, dispatchedAtMs?: number): void {
    const id = externalMessageId?.trim();
    if (!id) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    const ts = Math.round(dispatchedAtMs ?? this.now());
    entry.dispatchedAtMs = Math.max(entry.acceptedAtMs, ts);
  }

  recordAckReactionCompleted(externalMessageId: string, ackCompletedAtMs?: number): void {
    const id = externalMessageId?.trim();
    if (!id) return;
    const ts = Math.round(ackCompletedAtMs ?? this.now());
    const entry = this.pending.get(id);
    if (entry) {
      if (entry.ackReactionMs === null) {
        entry.ackReactionMs = clampDurationMs(ts - entry.acceptedAtMs);
      }
      return;
    }
    // Handle rare race where first reply completed before reaction HTTP response returned
    for (let i = this.samples.length - 1; i >= 0; i -= 1) {
      const sample = this.samples[i]!;
      if (sample.inboundExternalMessageId === id) {
        if (sample.ackReactionMs === null) {
          sample.ackReactionMs = clampDurationMs(ts - sample.acceptedAtMs);
        }
        return;
      }
    }
  }

  cancelInbound(externalMessageId: string): void {
    const id = externalMessageId?.trim();
    if (!id) return;
    this.pending.delete(id);
  }

  recordOutboundDelivered(input: RecordOutboundDeliveredInput): FeishuFirstReplyLatencySample | null {
    if (input.isBackgroundNotification) {
      return null;
    }
    const conversationId = input.conversationId?.trim();
    if (!conversationId) return null;

    const deliveredAtMs = Math.round(input.deliveredAtMs ?? this.now());
    const sendStartedAtMs = Math.round(input.sendStartedAtMs);
    this.evictExpiredPending(deliveredAtMs);

    const replyId = input.replyToExternalId?.trim() || null;
    let matched: PendingInboundEntry | null = null;
    let matchedBy: 'replyToExternalId' | 'conversationFifo' = 'conversationFifo';

    if (replyId) {
      const exact = this.pending.get(replyId);
      if (exact) {
        matched = exact;
        matchedBy = 'replyToExternalId';
      } else if (this.matchedInboundIds.has(replyId)) {
        // Follow-up reply to an already-measured inbound message; do not steal another pending inbound's slot.
        return null;
      }
    }

    if (!matched) {
      for (const entry of this.pending.values()) {
        if (entry.conversationId === conversationId) {
          matched = entry;
          matchedBy = 'conversationFifo';
          break;
        }
      }
    }

    if (!matched) {
      return null;
    }

    this.pending.delete(matched.externalMessageId);
    this.rememberMatchedInbound(matched.externalMessageId);

    const effectiveDeliveredAtMs = Math.max(matched.acceptedAtMs, sendStartedAtMs, deliveredAtMs);
    const effectiveSendStartedAtMs = Math.min(
      effectiveDeliveredAtMs,
      Math.max(matched.acceptedAtMs, sendStartedAtMs),
    );
    const dispatchedAtMs =
      matched.dispatchedAtMs !== null
        ? Math.max(matched.acceptedAtMs, Math.min(effectiveDeliveredAtMs, matched.dispatchedAtMs))
        : effectiveSendStartedAtMs;

    const adapterIngressMs = clampDurationMs(dispatchedAtMs - matched.acceptedAtMs);
    const turnWaitMs = clampDurationMs(effectiveSendStartedAtMs - dispatchedAtMs);
    const feishuWriteMs = clampDurationMs(effectiveDeliveredAtMs - effectiveSendStartedAtMs);
    const serverTotalMs = clampDurationMs(effectiveDeliveredAtMs - matched.acceptedAtMs);

    const hasValidFeishuCreated =
      matched.feishuCreatedAtMs !== null && matched.feishuCreatedAtMs <= dispatchedAtMs;
    const ingressMs = hasValidFeishuCreated
      ? Math.max(adapterIngressMs, clampDurationMs(dispatchedAtMs - matched.feishuCreatedAtMs!))
      : adapterIngressMs;
    const totalMs = hasValidFeishuCreated
      ? Math.max(serverTotalMs, clampDurationMs(effectiveDeliveredAtMs - matched.feishuCreatedAtMs!))
      : serverTotalMs;

    const sample: FeishuFirstReplyLatencySample = {
      inboundExternalMessageId: matched.externalMessageId,
      outboundExternalMessageId: input.outboundExternalMessageId?.trim() || null,
      conversationId: matched.conversationId,
      source: matched.source,
      matchedBy,
      feishuCreatedAtMs: matched.feishuCreatedAtMs,
      acceptedAtMs: matched.acceptedAtMs,
      dispatchedAtMs,
      sendStartedAtMs: effectiveSendStartedAtMs,
      deliveredAtMs: effectiveDeliveredAtMs,
      ingressMs,
      adapterIngressMs,
      turnWaitMs,
      feishuWriteMs,
      totalMs,
      serverTotalMs,
      ackReactionMs: matched.ackReactionMs,
    };

    this.samples.push(sample);
    while (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }

    return sample;
  }

  getSummary(opts?: { recentLimit?: number }): FeishuFirstReplyLatencySummary {
    this.evictExpiredPending(Math.round(this.now()));

    const totals = this.samples.map((s) => s.totalMs);
    const serverTotals = this.samples.map((s) => s.serverTotalMs);
    const ingresses = this.samples.map((s) => s.ingressMs);
    const adapterIngresses = this.samples.map((s) => s.adapterIngressMs);
    const turnWaits = this.samples.map((s) => s.turnWaitMs);
    const feishuWrites = this.samples.map((s) => s.feishuWriteMs);
    const ackReactions = this.samples
      .map((s) => s.ackReactionMs)
      .filter((v): v is number => v !== null);

    const limit = Math.max(0, Math.floor(opts?.recentLimit ?? this.recentLimit));
    const recentSamples = limit > 0 ? this.samples.slice(-limit).map((s) => ({ ...s })) : [];

    return {
      sampleCount: this.samples.length,
      pendingCount: this.pending.size,
      windowStartedAt: this.samples.length > 0 ? this.samples[0]!.deliveredAtMs : null,
      lastSampleAt: this.samples.length > 0 ? this.samples[this.samples.length - 1]!.deliveredAtMs : null,
      totalMs: computeLatencyPercentiles(totals),
      serverTotalMs: computeLatencyPercentiles(serverTotals),
      ingressMs: computeLatencyPercentiles(ingresses),
      adapterIngressMs: computeLatencyPercentiles(adapterIngresses),
      turnWaitMs: computeLatencyPercentiles(turnWaits),
      feishuWriteMs: computeLatencyPercentiles(feishuWrites),
      ackReactionMs: {
        ...computeLatencyPercentiles(ackReactions),
        count: ackReactions.length,
      },
      recentSamples,
    };
  }
}

function fmtPair(stats: LatencyPercentiles): string {
  if (stats.p50 === null || stats.p90 === null) return 'n/a';
  return `${stats.p50}/${stats.p90}ms`;
}

export function formatLatencySummaryLine(summary: FeishuFirstReplyLatencySummary): string {
  if (summary.sampleCount === 0) {
    return `first-reply latency: no samples (pending=${summary.pendingCount})`;
  }
  const ackPart =
    summary.ackReactionMs.count > 0 ? ` ack=${fmtPair(summary.ackReactionMs)}` : '';
  return (
    `first-reply p50/p90 (n=${summary.sampleCount}): ` +
    `total=${fmtPair(summary.totalMs)} ` +
    `ingress=${fmtPair(summary.ingressMs)} ` +
    `turn=${fmtPair(summary.turnWaitMs)} ` +
    `write=${fmtPair(summary.feishuWriteMs)}` +
    ackPart
  );
}

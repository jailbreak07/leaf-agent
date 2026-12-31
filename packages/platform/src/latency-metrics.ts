import { createHistogram, performance, type RecordableHistogram } from 'node:perf_hooks';
import { formatSystemdDriftSummaryLine } from './systemd-drift.ts';

export const LATENCY_BUCKET_BOUNDS_MS = [10, 50, 100, 300, 1000, 5000] as const;

export const LATENCY_BUCKET_LABELS = [
  '<=10ms',
  '<=50ms',
  '<=100ms',
  '<=300ms',
  '<=1s',
  '<=5s',
  '>5s',
] as const;

export type LatencyBucketLabel = (typeof LATENCY_BUCKET_LABELS)[number];
export type LatencyBucketsRecord = Record<LatencyBucketLabel, number>;

export interface LatencyHistogramSnapshot {
  count: number;
  sumMs: number;
  meanMs: number;
  maxMs: number;
  p50: number;
  p95: number;
  p99: number;
  buckets: LatencyBucketsRecord;
}

export interface PersistedLatencyHistogramSnapshot extends LatencyHistogramSnapshot {
  samples?: number[];
}

export interface KeyedLatencyEntry extends LatencyHistogramSnapshot {
  key: string;
}

export interface PersistedKeyedLatencyEntry extends PersistedLatencyHistogramSnapshot {
  key: string;
}

export interface KeyedLatencySnapshot {
  global: LatencyHistogramSnapshot;
  totalKeys: number;
  overflowCount: number;
  top: KeyedLatencyEntry[];
}

export interface PersistedKeyedLatencySnapshot {
  global: PersistedLatencyHistogramSnapshot;
  totalKeys: number;
  overflowCount: number;
  top: PersistedKeyedLatencyEntry[];
}

export interface KeyedLatencyTrackerOptions {
  maxKeys?: number;
  overflowKey?: string;
}

export interface EventLoopDelaySnapshot {
  enabled: boolean;
  resolutionMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
  exceeds: number;
  /** Overlapping recent window for live status. The top-level fields remain cumulative. */
  recent: { p95Ms: number; maxMs: number } | null;
}

export interface EventLoopDelayTrackerOptions {
  resolutionMs?: number;
  /** Delay threshold used for the exported exceeds counter. Defaults to 100ms. */
  lagThresholdMs?: number;
}

export const DEFAULT_KEYED_LATENCY_MAX_KEYS = 64;
export const DEFAULT_KEYED_LATENCY_TOP_N = 32;
export const DEFAULT_KEYED_LATENCY_OVERFLOW_KEY = '_other';
export const DEFAULT_EVENT_LOOP_RESOLUTION_MS = 20;

const IDLE_EVENT_LOOP_RESOLUTION_MS = 2_500;
const EVENT_LOOP_ACTIVE_COOLDOWN_MS = 1_500;
const EVENT_LOOP_PROMOTE_LAG_NS = 25_000_000;
const EVENT_LOOP_PROMOTE_ELU_UTIL = 0.03;
const EVENT_LOOP_RECENT_ROTATION_MS = 5_000;
const MIN_RECORDED_EVENT_LOOP_DELAY_NS = 10_000;
const MAX_RECORDED_EVENT_LOOP_DELAY_NS = 3_600_000_000_000;

const MAX_EVENT_LOOP_RESOLUTION_MS = 2_147_483_647;
const MAX_SAFE_DATE_MS = 8.64e15;
const REGRESSION_MIN_DELTA_PCT = 20;
const REGRESSION_MIN_DELTA_MS = 2;
const MAX_PULL_SUMMARY_LINES = 30;

function roundMs(ms: number): number {
  return !Number.isFinite(ms) || ms <= 0 ? 0 : Math.round(ms * 100) / 100;
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return roundMs(ns / 1_000_000);
}

function safeNonNegInt(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function bucketIndexForMs(ms: number): number {
  for (let i = 0; i < LATENCY_BUCKET_BOUNDS_MS.length; i += 1) {
    if (ms <= LATENCY_BUCKET_BOUNDS_MS[i]!) return i;
  }
  return LATENCY_BUCKET_BOUNDS_MS.length;
}

function interpolatePercentile(
  counts: readonly number[],
  total: number,
  maxMs: number,
  quantile: number,
): number {
  if (total <= 0 || maxMs <= 0) return 0;
  const target = quantile * total;
  let cumulative = 0;
  for (let i = 0; i < counts.length; i += 1) {
    const bucketCount = counts[i]!;
    if (bucketCount <= 0) continue;
    const prevCumulative = cumulative;
    cumulative += bucketCount;
    if (cumulative >= target) {
      const lo = i === 0 ? 0 : LATENCY_BUCKET_BOUNDS_MS[i - 1]!;
      const hi =
        i < LATENCY_BUCKET_BOUNDS_MS.length
          ? Math.min(LATENCY_BUCKET_BOUNDS_MS[i]!, maxMs)
          : Math.max(LATENCY_BUCKET_BOUNDS_MS[LATENCY_BUCKET_BOUNDS_MS.length - 1]!, maxMs);
      const span = Math.max(0, hi - lo);
      const frac = Math.min(1, Math.max(0, (target - prevCumulative) / bucketCount));
      return Math.min(roundMs(maxMs), roundMs(lo + frac * span));
    }
  }
  return roundMs(maxMs);
}

const EXACT_SAMPLE_WINDOW = 512;

function exactRankPercentile(samples: readonly number[], quantile: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  // Use the nearest-rank definition. It returns an observed value and cannot
  // manufacture a latency between two coarse cumulative buckets.
  const rank = Math.max(1, Math.ceil(quantile * sorted.length));
  return roundMs(sorted[Math.min(sorted.length, rank) - 1]!);
}

function buildEmptyBucketsRecord(): LatencyBucketsRecord {
  return {
    '<=10ms': 0,
    '<=50ms': 0,
    '<=100ms': 0,
    '<=300ms': 0,
    '<=1s': 0,
    '<=5s': 0,
    '>5s': 0,
  };
}

export class LatencyHistogram {
  private sampleCount = 0;
  private totalMs = 0;
  private maxSampleMs = 0;
  private readonly counts: number[] = [0, 0, 0, 0, 0, 0, 0];
  private readonly exactSamples: number[] = [];

  get count(): number {
    return this.sampleCount;
  }

  record(ms: number): void {
    if (!Number.isFinite(ms)) return;
    const clamped = ms < 0 ? 0 : ms;
    this.sampleCount += 1;
    this.totalMs += clamped;
    if (clamped > this.maxSampleMs) this.maxSampleMs = clamped;
    const idx = bucketIndexForMs(clamped);
    this.counts[idx] = (this.counts[idx] ?? 0) + 1;
    if (this.exactSamples.length < EXACT_SAMPLE_WINDOW) this.exactSamples.push(clamped);
    else this.exactSamples[(this.sampleCount - 1) % EXACT_SAMPLE_WINDOW] = clamped;
  }

  reset(): void {
    this.sampleCount = 0;
    this.totalMs = 0;
    this.maxSampleMs = 0;
    for (let i = 0; i < this.counts.length; i += 1) this.counts[i] = 0;
    this.exactSamples.length = 0;
  }

  /** Restore an aggregate or exact-sample snapshot loaded from a diagnostic ring. */
  restore(snapshot: PersistedLatencyHistogramSnapshot): void {
    this.reset();
    const count = Number.isFinite(snapshot?.count)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(snapshot.count)))
      : 0;
    if (count === 0) return;
    const p50 = Number.isFinite(snapshot.p50) ? Math.max(0, snapshot.p50) : 0;
    const p95 = Number.isFinite(snapshot.p95) ? Math.max(p50, snapshot.p95) : p50;
    const p99 = Number.isFinite(snapshot.p99) ? Math.max(p95, snapshot.p99) : p95;
    const max = Number.isFinite(snapshot.maxMs) ? Math.max(p99, snapshot.maxMs) : p99;
    this.sampleCount = count;
    this.totalMs = Number.isFinite(snapshot.sumMs) ? Math.max(0, snapshot.sumMs) : count * p50;
    this.maxSampleMs = max;
    const buckets = snapshot.buckets;
    for (let i = 0; i < LATENCY_BUCKET_LABELS.length; i += 1) {
      const value = buckets?.[LATENCY_BUCKET_LABELS[i]!];
      this.counts[i] = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    }
    const maxRing = Math.min(count, EXACT_SAMPLE_WINDOW);
    if (Array.isArray(snapshot.samples) && snapshot.samples.length > 0) {
      const start = Math.max(0, snapshot.samples.length - maxRing);
      for (let i = start; i < snapshot.samples.length; i += 1) {
        const value = snapshot.samples[i];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          const rounded = roundMs(value);
          this.exactSamples.push(rounded);
          if (rounded > this.maxSampleMs) this.maxSampleMs = rounded;
        }
      }
      if (this.exactSamples.length > 0) return;
    }
    // Legacy aggregate-only snapshots lack the recent exact ring. Reconstruct a
    // bounded representative ring aligned to exactRankPercentile's nearest-rank
    // ceil boundaries so snapshot -> restore is idempotent across restarts.
    const r50 = Math.max(1, Math.ceil(0.5 * maxRing));
    const r95 = Math.max(1, Math.ceil(0.95 * maxRing));
    const r99 = Math.max(1, Math.ceil(0.99 * maxRing));
    for (let rank = 1; rank <= maxRing; rank += 1) {
      this.exactSamples.push(rank <= r50 ? p50 : rank <= r95 ? p95 : rank <= r99 ? p99 : max);
    }
  }

  /** Export snapshot together with the bounded exact sample ring for lossless restart persistence. */
  exportState(): PersistedLatencyHistogramSnapshot {
    const snap = this.snapshot();
    if (this.exactSamples.length === 0) return snap;
    return {
      ...snap,
      samples: this.exactSamples.map(roundMs),
    };
  }

  snapshot(): LatencyHistogramSnapshot {
    const buckets = buildEmptyBucketsRecord();
    for (let i = 0; i < LATENCY_BUCKET_LABELS.length; i += 1) {
      buckets[LATENCY_BUCKET_LABELS[i]!] = this.counts[i] ?? 0;
    }
    if (this.sampleCount === 0) {
      return {
        count: 0,
        sumMs: 0,
        meanMs: 0,
        maxMs: 0,
        p50: 0,
        p95: 0,
        p99: 0,
        buckets,
      };
    }
    const maxMs = roundMs(this.maxSampleMs);
    return {
      count: this.sampleCount,
      sumMs: roundMs(this.totalMs),
      meanMs: roundMs(this.totalMs / this.sampleCount),
      maxMs,
      p50: this.exactSamples.length > 0 ? exactRankPercentile(this.exactSamples, 0.5) : interpolatePercentile(this.counts, this.sampleCount, this.maxSampleMs, 0.5),
      p95: this.exactSamples.length > 0 ? exactRankPercentile(this.exactSamples, 0.95) : interpolatePercentile(this.counts, this.sampleCount, this.maxSampleMs, 0.95),
      p99: this.exactSamples.length > 0 ? exactRankPercentile(this.exactSamples, 0.99) : interpolatePercentile(this.counts, this.sampleCount, this.maxSampleMs, 0.99),
      buckets,
    };
  }
}

function compareKeyedEntries(a: KeyedLatencyEntry, b: KeyedLatencyEntry): number {
  if (b.p95 !== a.p95) return b.p95 - a.p95;
  if (b.p99 !== a.p99) return b.p99 - a.p99;
  if (b.maxMs !== a.maxMs) return b.maxMs - a.maxMs;
  if (b.count !== a.count) return b.count - a.count;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export class KeyedLatencyTracker {
  readonly maxKeys: number;
  readonly overflowKey: string;
  private readonly global = new LatencyHistogram();
  private readonly byKey = new Map<string, LatencyHistogram>();
  private readonly overflow = new LatencyHistogram();

  constructor(opts: KeyedLatencyTrackerOptions = {}) {
    const rawMaxKeys = opts.maxKeys;
    this.maxKeys =
      typeof rawMaxKeys === 'number' && Number.isFinite(rawMaxKeys)
        ? Math.max(1, Math.floor(rawMaxKeys))
        : DEFAULT_KEYED_LATENCY_MAX_KEYS;
    this.overflowKey = opts.overflowKey?.trim() || DEFAULT_KEYED_LATENCY_OVERFLOW_KEY;
  }

  record(rawKey: string, ms: number): void {
    if (!Number.isFinite(ms)) return;
    markEventLoopActive();
    this.global.record(ms);
    const key = typeof rawKey === 'string' && rawKey.trim().length > 0 ? rawKey.trim() : this.overflowKey;
    if (key === this.overflowKey) {
      this.overflow.record(ms);
      return;
    }
    let hist = this.byKey.get(key);
    if (!hist) {
      if (this.byKey.size < this.maxKeys) {
        hist = new LatencyHistogram();
        this.byKey.set(key, hist);
      } else {
        this.overflow.record(ms);
        return;
      }
    }
    hist.record(ms);
  }

  reset(): void {
    this.global.reset();
    this.byKey.clear();
    this.overflow.reset();
  }

  restore(snapshot: KeyedLatencySnapshot | PersistedKeyedLatencySnapshot): void {
    this.reset();
    this.global.restore(snapshot.global);
    for (const entry of snapshot.top) {
      if (entry.key === this.overflowKey) this.overflow.restore(entry);
      else if (this.byKey.size < this.maxKeys) {
        const hist = new LatencyHistogram();
        hist.restore(entry);
        this.byKey.set(entry.key, hist);
      }
    }
  }

  exportState(topN = DEFAULT_KEYED_LATENCY_TOP_N): PersistedKeyedLatencySnapshot {
    const limit =
      typeof topN === 'number' && Number.isFinite(topN)
        ? Math.max(1, Math.floor(topN))
        : DEFAULT_KEYED_LATENCY_TOP_N;
    const entries: PersistedKeyedLatencyEntry[] = [];
    for (const [key, hist] of this.byKey.entries()) {
      entries.push({ key, ...hist.exportState() });
    }
    if (this.overflow.count > 0) {
      entries.push({ key: this.overflowKey, ...this.overflow.exportState() });
    }
    entries.sort(compareKeyedEntries);
    return {
      global: this.global.exportState(),
      totalKeys: this.byKey.size + (this.overflow.count > 0 ? 1 : 0),
      overflowCount: this.overflow.count,
      top: entries.slice(0, limit),
    };
  }

  snapshot(topN = DEFAULT_KEYED_LATENCY_TOP_N): KeyedLatencySnapshot {
    const limit =
      typeof topN === 'number' && Number.isFinite(topN)
        ? Math.max(1, Math.floor(topN))
        : DEFAULT_KEYED_LATENCY_TOP_N;
    const entries: KeyedLatencyEntry[] = [];
    for (const [key, hist] of this.byKey.entries()) {
      entries.push({ key, ...hist.snapshot() });
    }
    if (this.overflow.count > 0) {
      entries.push({ key: this.overflowKey, ...this.overflow.snapshot() });
    }
    entries.sort(compareKeyedEntries);
    return {
      global: this.global.snapshot(),
      totalKeys: this.byKey.size + (this.overflow.count > 0 ? 1 : 0),
      overflowCount: this.overflow.count,
      top: entries.slice(0, limit),
    };
  }
}

interface EventLoopSampleSink {
  recordSample(delayNs: number): void;
  rotateRecent(): void;
}

function createDelayHistogram(): RecordableHistogram {
  return createHistogram({ lowest: 1, highest: MAX_RECORDED_EVENT_LOOP_DELAY_NS, figures: 3 });
}

function closeIntervalHandle(handle: NodeJS.Timeout): void {
  clearInterval(handle);
  if (typeof handle.close === 'function') {
    try {
      handle.close();
    } catch {
      /* ignore */
    }
  }
}

class SharedEventLoopSampler {
  private readonly sinks = new Set<EventLoopSampleSink>();
  private sampleTimer?: ReturnType<typeof setTimeout>;
  private expectedAtNs = 0n;
  private highRes = false;
  private lastActiveAtMs = 0;
  private lastRotateAtMs = 0;
  private lastElu = performance.eventLoopUtilization();
  private generation = 0;

  subscribe(sink: EventLoopSampleSink): void {
    this.sinks.add(sink);
    if (this.sinks.size === 1) {
      this.startLoop();
    }
  }

  unsubscribe(sink: EventLoopSampleSink): void {
    this.sinks.delete(sink);
    if (this.sinks.size === 0) {
      this.stopLoop();
    }
  }

  markActive(): void {
    this.lastActiveAtMs = Date.now();
    this.lastElu = performance.eventLoopUtilization();
    if (this.sinks.size > 0 && !this.highRes) {
      this.highRes = true;
      this.scheduleNextTick(DEFAULT_EVENT_LOOP_RESOLUTION_MS);
    }
  }

  get activeSubscriberCount(): number {
    return this.sinks.size;
  }

  private startLoop(): void {
    this.generation += 1;
    const nowMs = Date.now();
    this.highRes = nowMs - this.lastActiveAtMs < EVENT_LOOP_ACTIVE_COOLDOWN_MS;
    this.lastRotateAtMs = nowMs;
    this.lastElu = performance.eventLoopUtilization();
    const intervalMs = this.highRes ? DEFAULT_EVENT_LOOP_RESOLUTION_MS : IDLE_EVENT_LOOP_RESOLUTION_MS;
    this.scheduleNextTick(intervalMs);
  }

  private stopLoop(): void {
    this.generation += 1;
    if (this.sampleTimer !== undefined) {
      clearTimeout(this.sampleTimer);
      this.sampleTimer = undefined;
    }
    this.highRes = false;
  }

  private scheduleNextTick(intervalMs: number): void {
    if (this.sampleTimer !== undefined) {
      clearTimeout(this.sampleTimer);
      this.sampleTimer = undefined;
    }
    if (this.sinks.size === 0) return;
    const gen = this.generation;
    const clampedMs = Math.max(1, Math.floor(intervalMs));
    this.expectedAtNs = process.hrtime.bigint() + BigInt(clampedMs) * 1_000_000n;
    const timer = setTimeout(() => {
      if (this.generation !== gen || this.sinks.size === 0) return;
      this.sampleTimer = undefined;
      const nowNs = process.hrtime.bigint();
      const rawDelayNs = Number(nowNs - this.expectedAtNs);
      const delayNs = Math.max(
        MIN_RECORDED_EVENT_LOOP_DELAY_NS,
        Math.min(MAX_RECORDED_EVENT_LOOP_DELAY_NS, Number.isFinite(rawDelayNs) ? Math.round(rawDelayNs) : MIN_RECORDED_EVENT_LOOP_DELAY_NS),
      );
      for (const sink of this.sinks) {
        sink.recordSample(delayNs);
      }
      const nowMs = Date.now();
      if (nowMs - this.lastRotateAtMs >= EVENT_LOOP_RECENT_ROTATION_MS) {
        this.lastRotateAtMs = nowMs;
        for (const sink of this.sinks) {
          sink.rotateRecent();
        }
      }
      if (delayNs >= EVENT_LOOP_PROMOTE_LAG_NS) {
        this.lastActiveAtMs = nowMs;
        this.lastElu = performance.eventLoopUtilization();
        this.highRes = true;
      } else if (!this.highRes) {
        const currentElu = performance.eventLoopUtilization();
        const deltaElu = performance.eventLoopUtilization(currentElu, this.lastElu);
        this.lastElu = currentElu;
        if (deltaElu.utilization >= EVENT_LOOP_PROMOTE_ELU_UTIL) {
          this.lastActiveAtMs = nowMs;
          this.highRes = true;
        }
      } else if (nowMs - this.lastActiveAtMs >= EVENT_LOOP_ACTIVE_COOLDOWN_MS) {
        const currentElu = performance.eventLoopUtilization();
        const deltaElu = performance.eventLoopUtilization(currentElu, this.lastElu);
        this.lastElu = currentElu;
        if (deltaElu.utilization >= EVENT_LOOP_PROMOTE_ELU_UTIL) {
          this.lastActiveAtMs = nowMs;
        } else {
          this.highRes = false;
        }
      }
      this.scheduleNextTick(this.highRes ? DEFAULT_EVENT_LOOP_RESOLUTION_MS : IDLE_EVENT_LOOP_RESOLUTION_MS);
    }, clampedMs);
    timer.unref?.();
    this.sampleTimer = timer;
  }
}

let sharedEventLoopSampler: SharedEventLoopSampler | null = null;

function getSharedEventLoopSampler(): SharedEventLoopSampler {
  sharedEventLoopSampler ??= new SharedEventLoopSampler();
  return sharedEventLoopSampler;
}

/**
 * Signal that the current OS process is actively handling work so the shared
 * process-wide event-loop tracker promotes immediately to high-resolution sampling.
 */
export function markEventLoopActive(): void {
  sharedEventLoopSampler?.markActive();
}

/** Diagnostic hook for verifying single-process EventLoopDelayTracker deduplication. */
export function getSharedEventLoopSamplerSubscriberCount(): number {
  return sharedEventLoopSampler?.activeSubscriberCount ?? 0;
}

export class EventLoopDelayTracker {
  readonly resolutionMs: number;
  readonly lagThresholdMs: number;
  private readonly useSharedSampler: boolean;
  private histogram: RecordableHistogram | null = null;
  private recent: RecordableHistogram[] = [];
  private sampleTimer?: ReturnType<typeof setTimeout>;
  private expectedAtNs = 0n;
  private sampleGeneration = 0;
  private rotation?: NodeJS.Timeout;
  private active = false;
  private observedExceeds = 0;
  private readonly sharedSink: EventLoopSampleSink;

  constructor(opts: EventLoopDelayTrackerOptions = {}) {
    const raw = opts.resolutionMs;
    this.useSharedSampler = raw === undefined;
    this.resolutionMs =
      typeof raw === 'number' && Number.isFinite(raw)
        ? Math.min(MAX_EVENT_LOOP_RESOLUTION_MS, Math.max(1, Math.floor(raw)))
        : DEFAULT_EVENT_LOOP_RESOLUTION_MS;
    const threshold = opts.lagThresholdMs;
    this.lagThresholdMs = typeof threshold === 'number' && Number.isFinite(threshold)
      ? Math.max(this.resolutionMs, threshold)
      : 100;
    this.sharedSink = {
      recordSample: (delayNs) => this.recordSample(delayNs),
      rotateRecent: () => this.rotateRecentWindow(),
    };
  }

  get enabled(): boolean {
    return this.active;
  }

  markActive(): void {
    if (this.active && this.useSharedSampler) {
      sharedEventLoopSampler?.markActive();
    }
  }

  private recordSample(delayNs: number): void {
    if (!this.active || !this.histogram) return;
    const clamped = Math.max(1, Math.min(MAX_RECORDED_EVENT_LOOP_DELAY_NS, Math.round(delayNs)));
    this.histogram.record(clamped);
    for (const h of this.recent) h.record(clamped);
    if (clamped > this.lagThresholdMs * 1_000_000) {
      this.observedExceeds += 1;
    }
  }

  private rotateRecentWindow(): void {
    if (!this.active || this.recent.length === 0) return;
    const oldest = this.recent.shift();
    if (!oldest) return;
    try {
      oldest.reset();
    } catch {
      /* ignore */
    }
    if (this.active) {
      this.recent.push(oldest);
    }
  }

  private schedulePrivateTick(): void {
    if (!this.active) return;
    const gen = this.sampleGeneration;
    const intervalMs = this.resolutionMs;
    this.expectedAtNs = process.hrtime.bigint() + BigInt(intervalMs) * 1_000_000n;
    const timer = setTimeout(() => {
      if (!this.active || this.sampleGeneration !== gen) return;
      this.sampleTimer = undefined;
      const nowNs = process.hrtime.bigint();
      const rawDelayNs = Number(nowNs - this.expectedAtNs);
      const delayNs = Math.max(
        MIN_RECORDED_EVENT_LOOP_DELAY_NS,
        Math.min(MAX_RECORDED_EVENT_LOOP_DELAY_NS, Number.isFinite(rawDelayNs) ? Math.round(rawDelayNs) : MIN_RECORDED_EVENT_LOOP_DELAY_NS),
      );
      this.recordSample(delayNs);
      this.schedulePrivateTick();
    }, intervalMs);
    timer.unref?.();
    this.sampleTimer = timer;
  }

  start(): void {
    if (this.active) return;
    try {
      this.observedExceeds = 0;
      if (!this.histogram) {
        this.histogram = createDelayHistogram();
      }
      // Stagger two resets so the older histogram always covers 5–10 seconds
      // after warm-up. A boundary or another reader cannot erase a fresh stall.
      this.recent = [createDelayHistogram(), createDelayHistogram()];
      this.active = true;
      if (this.useSharedSampler) {
        getSharedEventLoopSampler().subscribe(this.sharedSink);
      } else {
        this.sampleGeneration += 1;
        this.schedulePrivateTick();
        const rotation = setInterval(() => {
          if (!this.active || this.rotation !== rotation || this.recent.length === 0) {
            closeIntervalHandle(rotation);
            return;
          }
          const oldest = this.recent.shift();
          if (!oldest) return;
          try {
            oldest.reset();
          } catch {
            /* ignore */
          }
          if (this.active && this.rotation === rotation) {
            this.recent.push(oldest);
          }
        }, EVENT_LOOP_RECENT_ROTATION_MS);
        this.rotation = rotation;
        if (typeof rotation.unref === 'function') {
          rotation.unref();
        }
      }
    } catch {
      this.stop();
    }
  }

  stop(): void {
    const wasActive = this.active;
    this.active = false;
    this.sampleGeneration += 1;
    if (wasActive && this.useSharedSampler) {
      sharedEventLoopSampler?.unsubscribe(this.sharedSink);
    }
    if (this.sampleTimer !== undefined) {
      clearTimeout(this.sampleTimer);
      this.sampleTimer = undefined;
    }
    const rotation = this.rotation;
    this.rotation = undefined;
    if (rotation !== undefined) {
      closeIntervalHandle(rotation);
    }
    this.recent = [];
  }

  reset(): void {
    try {
      this.histogram?.reset();
      for (const h of this.recent) h.reset();
      this.observedExceeds = 0;
    } catch {
      /* ignore */
    }
  }

  snapshot(): EventLoopDelaySnapshot {
    const h = this.histogram;
    const window = this.recent[0];
    const recent = window?.count ? { p95Ms: nsToMs(window.percentile(95)), maxMs: nsToMs(window.max) } : null;
    if (!h || h.count === 0) {
      return {
        enabled: this.active,
        recent,
        resolutionMs: this.resolutionMs,
        p50Ms: 0,
        p95Ms: 0,
        p99Ms: 0,
        maxMs: 0,
        meanMs: 0,
        exceeds: h ? Math.max(safeNonNegInt(h.exceeds), this.observedExceeds) : 0,
      };
    }
    return {
      enabled: this.active,
      recent,
      resolutionMs: this.resolutionMs,
      p50Ms: nsToMs(h.percentile(50)),
      p95Ms: nsToMs(h.percentile(95)),
      p99Ms: nsToMs(h.percentile(99)),
      maxMs: nsToMs(h.max),
      meanMs: nsToMs(h.mean),
      exceeds: Math.max(safeNonNegInt(h.exceeds), this.observedExceeds),
    };
  }
}

interface ExtractedObservabilityView {
  ts: number | null;
  gatewayLatency: KeyedLatencySnapshot | null;
  gatewayEventLoop: EventLoopDelaySnapshot | null;
  kernelLatency: KeyedLatencySnapshot | null;
  kernelEventLoop: EventLoopDelaySnapshot | null;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function formatIsoTs(ts: number | null): string | null {
  if (ts === null || !Number.isFinite(ts) || Math.abs(ts) > MAX_SAFE_DATE_MS) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sanitizeSummaryKey(rawKey: string): string {
  const cleaned = rawKey.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  return cleaned.length > 0 ? cleaned : DEFAULT_KEYED_LATENCY_OVERFLOW_KEY;
}

function isLatencySnapshot(val: unknown): val is LatencyHistogramSnapshot {
  const rec = asRecord(val);
  return Boolean(
    rec &&
      isFiniteNumber(rec.count) &&
      isFiniteNumber(rec.p50) &&
      isFiniteNumber(rec.p95) &&
      isFiniteNumber(rec.p99) &&
      isFiniteNumber(rec.maxMs) &&
      isFiniteNumber(rec.meanMs) &&
      asRecord(rec.buckets),
  );
}

function isKeyedLatencyEntry(val: unknown): val is KeyedLatencyEntry {
  const rec = asRecord(val);
  return Boolean(rec && typeof rec.key === 'string' && isLatencySnapshot(rec));
}

function isKeyedLatencySnapshot(val: unknown): val is KeyedLatencySnapshot {
  const rec = asRecord(val);
  return Boolean(rec && isLatencySnapshot(rec.global) && Array.isArray(rec.top));
}

function sanitizeKeyedLatencySnapshot(val: unknown): KeyedLatencySnapshot | null {
  if (!isKeyedLatencySnapshot(val)) return null;
  return {
    ...val,
    top: val.top.filter((item): item is KeyedLatencyEntry => isKeyedLatencyEntry(item)),
  };
}

function isEventLoopSnapshot(val: unknown): val is EventLoopDelaySnapshot {
  const rec = asRecord(val);
  return Boolean(
    rec &&
      isFiniteNumber(rec.p95Ms) &&
      isFiniteNumber(rec.p99Ms) &&
      isFiniteNumber(rec.maxMs) &&
      isFiniteNumber(rec.exceeds),
  );
}

function extractObservabilityView(diag: unknown): ExtractedObservabilityView {
  const root = asRecord(diag);
  if (!root) {
    return { ts: null, gatewayLatency: null, gatewayEventLoop: null, kernelLatency: null, kernelEventLoop: null };
  }
  const ts =
    typeof root.ts === 'number' && Number.isFinite(root.ts) && Math.abs(root.ts) <= MAX_SAFE_DATE_MS
      ? root.ts
      : null;

  // Support both direct GET /api/diagnostics shape AND `ctx diag` wrapper shape
  const rawGateway = asRecord(root.gateway);
  const nestedGatewayData = asRecord(rawGateway?.data);
  const gwObj = asRecord(nestedGatewayData?.gateway) ?? rawGateway;

  const gatewayLatency = sanitizeKeyedLatencySnapshot(gwObj?.latency);
  const gatewayEventLoop = isEventLoopSnapshot(gwObj?.eventLoopDelay) ? gwObj.eventLoopDelay : null;

  const rawKernel = asRecord(root.kernel);
  const nestedKernel = asRecord(nestedGatewayData?.kernel);
  const kernelMetrics = asRecord(rawKernel?.metrics) ?? asRecord(nestedKernel?.metrics);

  const kernelLatency = sanitizeKeyedLatencySnapshot(kernelMetrics?.rpcLatency);
  const kernelEventLoop = isEventLoopSnapshot(kernelMetrics?.eventLoopDelay) ? kernelMetrics.eventLoopDelay : null;

  return { ts, gatewayLatency, gatewayEventLoop, kernelLatency, kernelEventLoop };
}

function formatBucketLine(buckets: LatencyBucketsRecord): string {
  const rec = buckets as Record<string, unknown>;
  const vals = LATENCY_BUCKET_LABELS.map((label) => {
    const v = rec[label];
    return isFiniteNumber(v) ? String(v) : '0';
  });
  return `  buckets(<=10/<=50/<=100/<=300/<=1s/<=5s/>5s): ${vals.join('/')}`;
}

function formatEventLoopLine(el: EventLoopDelaySnapshot | null): string {
  if (!el) return '  eventloop: unavailable';
  return `  eventloop: p95=${el.p95Ms}ms p99=${el.p99Ms}ms max=${el.maxMs}ms exceeds=${el.exceeds}`;
}

function formatPctDelta(pct: number): string {
  const rounded = Math.round(pct * 10) / 10;
  return `${rounded >= 0 ? '+' : ''}${rounded.toFixed(1)}%`;
}

function computeDeltaPct(current: number, baseline: number): number {
  if (baseline > 0) return ((current - baseline) / baseline) * 100;
  return current > 0 ? 100 : 0;
}

interface ScopedLatencyEntry {
  scope: 'gw' | 'kernel';
  label: string;
  entry: LatencyHistogramSnapshot;
}

function collectScopedEntries(view: ExtractedObservabilityView): ScopedLatencyEntry[] {
  const out: ScopedLatencyEntry[] = [];
  if (view.gatewayLatency) {
    for (const item of view.gatewayLatency.top) {
      if (isKeyedLatencyEntry(item) && item.count > 0) {
        out.push({ scope: 'gw', label: `[gw] ${sanitizeSummaryKey(item.key)}`, entry: item });
      }
    }
  }
  if (view.kernelLatency) {
    for (const item of view.kernelLatency.top) {
      if (isKeyedLatencyEntry(item) && item.count > 0) {
        out.push({ scope: 'kernel', label: `[kernel] ${sanitizeSummaryKey(item.key)}`, entry: item });
      }
    }
  }
  out.sort((a, b) => {
    if (b.entry.p95 !== a.entry.p95) return b.entry.p95 - a.entry.p95;
    if (b.entry.p99 !== a.entry.p99) return b.entry.p99 - a.entry.p99;
    if (b.entry.maxMs !== a.entry.maxMs) return b.entry.maxMs - a.entry.maxMs;
    if (b.entry.count !== a.entry.count) return b.entry.count - a.entry.count;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });
  return out;
}

interface RegressionRow {
  label: string;
  baseP95: number;
  currP95: number;
  p95DeltaPct: number;
  baseP99: number;
  currP99: number;
  p99DeltaPct: number;
  maxDeltaPct: number;
  maxAbsDeltaMs: number;
  isRegression: boolean;
}

function computeRegressions(
  current: ExtractedObservabilityView,
  baseline: ExtractedObservabilityView,
): RegressionRow[] {
  const baseMap = new Map<string, LatencyHistogramSnapshot>();
  for (const item of collectScopedEntries(baseline)) {
    baseMap.set(item.label, item.entry);
  }
  const rows: RegressionRow[] = [];
  const pushComparison = (label: string, curr: LatencyHistogramSnapshot, base: LatencyHistogramSnapshot) => {
    if (curr.count <= 0 || base.count <= 0) return;
    const p95DeltaPct = computeDeltaPct(curr.p95, base.p95);
    const p99DeltaPct = computeDeltaPct(curr.p99, base.p99);
    const p95DiffMs = curr.p95 - base.p95;
    const p99DiffMs = curr.p99 - base.p99;
    const isRegression =
      (p95DeltaPct >= REGRESSION_MIN_DELTA_PCT && p95DiffMs >= REGRESSION_MIN_DELTA_MS) ||
      (p99DeltaPct >= REGRESSION_MIN_DELTA_PCT && p99DiffMs >= REGRESSION_MIN_DELTA_MS);
    rows.push({
      label,
      baseP95: base.p95,
      currP95: curr.p95,
      p95DeltaPct,
      baseP99: base.p99,
      currP99: curr.p99,
      p99DeltaPct,
      maxDeltaPct: Math.max(p95DeltaPct, p99DeltaPct),
      maxAbsDeltaMs: Math.max(p95DiffMs, p99DiffMs),
      isRegression,
    });
  };

  for (const item of collectScopedEntries(current)) {
    const base = baseMap.get(item.label);
    if (base) pushComparison(item.label, item.entry, base);
  }

  if (rows.length === 0) {
    if (current.gatewayLatency && baseline.gatewayLatency) {
      pushComparison('[gw] *', current.gatewayLatency.global, baseline.gatewayLatency.global);
    }
    if (current.kernelLatency && baseline.kernelLatency) {
      pushComparison('[kernel] *', current.kernelLatency.global, baseline.kernelLatency.global);
    }
  }

  rows.sort((a, b) => {
    if (a.isRegression !== b.isRegression) return a.isRegression ? -1 : 1;
    if (b.maxDeltaPct !== a.maxDeltaPct) return b.maxDeltaPct - a.maxDeltaPct;
    if (b.maxAbsDeltaMs !== a.maxAbsDeltaMs) return b.maxAbsDeltaMs - a.maxAbsDeltaMs;
    return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
  });
  return rows;
}

export function buildObservabilityPullSummary(
  currentDiag: unknown,
  baselineDiag?: unknown,
): string {
  const current = extractObservabilityView(currentDiag);
  const baseline = baselineDiag !== undefined && baselineDiag !== null ? extractObservabilityView(baselineDiag) : null;

  const tsLabel = formatIsoTs(current.ts) ?? 'unknown';
  const baseIso = baseline ? formatIsoTs(baseline.ts) : null;
  const baseLabel = baseIso ? ` vs ${baseIso}` : '';
  const lines: string[] = [`Observability Pull Summary (${tsLabel}${baseLabel})`];

  if (current.gatewayLatency) {
    const g = current.gatewayLatency.global;
    lines.push(
      `gateway /api/*: n=${g.count} p50=${g.p50}ms p95=${g.p95}ms p99=${g.p99}ms max=${g.maxMs}ms mean=${g.meanMs}ms`,
    );
    lines.push(formatBucketLine(g.buckets));
    lines.push(formatEventLoopLine(current.gatewayEventLoop));
  } else {
    lines.push('gateway /api/*: unavailable');
    if (current.gatewayEventLoop) lines.push(formatEventLoopLine(current.gatewayEventLoop));
  }

  if (current.kernelLatency) {
    const k = current.kernelLatency.global;
    lines.push(
      `kernel rpc: n=${k.count} p50=${k.p50}ms p95=${k.p95}ms p99=${k.p99}ms max=${k.maxMs}ms mean=${k.meanMs}ms`,
    );
    lines.push(formatBucketLine(k.buckets));
    lines.push(formatEventLoopLine(current.kernelEventLoop));
  } else {
    lines.push('kernel rpc: unavailable');
    if (current.kernelEventLoop) lines.push(formatEventLoopLine(current.kernelEventLoop));
  }

  const topSlow = collectScopedEntries(current).slice(0, 5);
  lines.push('top-5 slow routes/ops:');
  if (topSlow.length === 0) {
    lines.push('  (none)');
  } else {
    for (let i = 0; i < topSlow.length; i += 1) {
      const item = topSlow[i]!;
      const e = item.entry;
      lines.push(`  ${i + 1}. ${item.label} n=${e.count} p50=${e.p50}ms p95=${e.p95}ms p99=${e.p99}ms max=${e.maxMs}ms`);
    }
  }

  if (baseline) {
    const regressions = computeRegressions(current, baseline).slice(0, 5);
    lines.push('top-5 regressions (vs baseline):');
    if (regressions.length === 0) {
      lines.push('  (none)');
    } else {
      for (let i = 0; i < regressions.length; i += 1) {
        const r = regressions[i]!;
        const flag = r.isRegression ? ' REGRESSION' : ' OK';
        lines.push(
          `  ${i + 1}. ${r.label} p95:${r.baseP95}->${r.currP95}ms(${formatPctDelta(r.p95DeltaPct)}) p99:${r.baseP99}->${r.currP99}ms(${formatPctDelta(r.p99DeltaPct)})${flag}`,
        );
      }
    }
  }

  const driftAlert = formatSystemdDriftSummaryLine(asRecord(currentDiag)?.systemdDrift);
  if (driftAlert) {
    lines.push(driftAlert);
  }

  return lines.join('\n').split('\n').slice(0, MAX_PULL_SUMMARY_LINES).join('\n');
}

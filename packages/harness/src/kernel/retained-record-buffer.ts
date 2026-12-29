// Bounded byte + entry-count ring buffer and zero-stringify byte estimator for RawRecord retention.

import type { FrameRecord, RawRecord } from '../contracts/records.ts';
import type { ReplayGapInfo } from '../contracts/session.ts';

export const DEFAULT_RETAINED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_RETAINED_ENTRIES = 4_096;

const RECORD_BASE_OVERHEAD_BYTES = 12;
const MAX_WALK_NODES = 1_024;
const MAX_WALK_DEPTH = 16;
const MAX_ARRAY_SAMPLE = 64;
const MAX_COLLECTION_SAMPLE = 64;
const MAX_LEAF_FALLBACK_KEYS = 64;
const FALLBACK_FIELD_BYTES = 24;
const INITIAL_RING_CAPACITY = 16;
// Per-value byte estimate ceiling so sampled sums (<= 64x) and baseBytes + nativeBytes
// stay strictly inside IEEE-754 exact safe integer precision without float drift or Infinity.
const MAX_SAFE_BYTE_ESTIMATE = Math.floor(Number.MAX_SAFE_INTEGER / 1024);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

interface RawRecordByteSize {
  readonly baseBytes: number;
  readonly nativeBytes: number;
  readonly totalBytes: number;
}

interface RetainedRecordBufferOptions {
  readonly maxBytes?: number;
  readonly maxEntries?: number;
}

export interface RetainedWindowStats {
  readonly retainedEntries: number;
  readonly retainedBytes: number;
  readonly maxRetainedEntries: number;
  readonly maxRetainedBytes: number;
  readonly evictedEntries: number;
  readonly evictedThroughSeq: number;
  readonly earliestRetainedSeq: number | null;
  readonly highWaterSeq: number;
}

interface RetainedEntry {
  record: RawRecord;
  readonly baseBytes: number;
  nativeBytes: number;
  approxBytes: number;
}

interface WalkBudget {
  remaining: number;
  seen: WeakSet<object> | null;
}

function sanitizeNonNegInt(value: number | undefined, fallback: number): number {
  if (value === undefined || typeof value !== 'number' || Number.isNaN(value)) return fallback;
  if (!Number.isFinite(value)) return value > 0 ? Number.MAX_SAFE_INTEGER : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
}

function normalizeEstimatedBytes(value: number, fallback = 64): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return fallback;
  if (!Number.isFinite(value)) return value > 0 ? MAX_SAFE_BYTE_ESTIMATE : 0;
  if (value <= 0) return 0;
  return Math.min(MAX_SAFE_BYTE_ESTIMATE, Math.ceil(value));
}

function normalizeByteLength(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 64;
  return Math.min(MAX_SAFE_BYTE_ESTIMATE, Math.ceil(value));
}

function safeStringBytes(value: unknown): number {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
}

function estimatePrimitiveOrLeafBytes(value: unknown): number | null {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'string':
      return Buffer.byteLength(value, 'utf8');
    case 'number':
      return 8;
    case 'boolean':
      return 4;
    case 'bigint':
      return Math.max(8, Math.ceil(value.toString(16).length / 2));
    case 'symbol':
      return 16;
    case 'function':
      return 32;
    case 'object': {
      const obj = value as object;
      try {
        if (ArrayBuffer.isView(obj)) return normalizeByteLength(obj.byteLength);
        if (obj instanceof ArrayBuffer) return normalizeByteLength(obj.byteLength);
        if (typeof SharedArrayBuffer !== 'undefined' && obj instanceof SharedArrayBuffer) {
          return normalizeByteLength(obj.byteLength);
        }
        if (obj instanceof Date) return 16;
        if (obj instanceof RegExp) return 16 + safeStringBytes(obj.source);
      } catch {
        return 64;
      }
      return null;
    }
    default:
      return 8;
  }
}

/**
 * Outlier-trimmed per-item estimate for strided/sampled homogeneous collections.
 * Prevents 1-2 giant elements (e.g. head/tail outliers) from inflating unsampled items.
 */
function computeTrimmedPerItemBytes(
  sampleCount: number,
  sampledSum: number,
  max1: number,
  max2: number,
): number {
  if (sampleCount <= 0) return 0;
  if (sampleCount >= 8) {
    const rest2Count = sampleCount - 2;
    const rest2Sum = Math.max(0, sampledSum - max1 - max2);
    const rest2Avg = rest2Sum / rest2Count;
    if (rest2Avg === 0 || max2 > 4 * rest2Avg) return rest2Avg;
  }
  if (sampleCount >= 4) {
    const rest1Count = sampleCount - 1;
    const rest1Sum = Math.max(0, sampledSum - max1);
    const rest1Avg = rest1Sum / rest1Count;
    if (rest1Avg === 0 || max1 > 4 * rest1Avg) return rest1Avg;
  }
  return sampledSum / sampleCount;
}

function walkOwnKeysBytes(obj: object, depth: number, budget: WalkBudget): number {
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return 64;
  }
  const len = keys.length;
  if (len === 0) return 0;
  if (budget.remaining <= 0 && len > MAX_LEAF_FALLBACK_KEYS) {
    return normalizeEstimatedBytes(len * FALLBACK_FIELD_BYTES);
  }

  let total = 0;
  const rec = obj as Record<string, unknown>;
  for (let i = 0; i < len; i += 1) {
    const key = keys[i]!;
    if (budget.remaining > 0) {
      budget.remaining -= 1;
      let fieldVal: unknown;
      try {
        fieldVal = rec[key];
      } catch {
        total += Buffer.byteLength(key, 'utf8') + 3 + 16;
        if (total >= MAX_SAFE_BYTE_ESTIMATE) return MAX_SAFE_BYTE_ESTIMATE;
        continue;
      }
      total += Buffer.byteLength(key, 'utf8') + 3 + walkValueBytes(fieldVal, depth + 1, budget);
    } else if (len <= MAX_LEAF_FALLBACK_KEYS) {
      let fieldVal: unknown;
      try {
        fieldVal = rec[key];
      } catch {
        total += Buffer.byteLength(key, 'utf8') + 3 + 16;
        if (total >= MAX_SAFE_BYTE_ESTIMATE) return MAX_SAFE_BYTE_ESTIMATE;
        continue;
      }
      const leaf = estimatePrimitiveOrLeafBytes(fieldVal);
      total += Buffer.byteLength(key, 'utf8') + 3 + (leaf ?? FALLBACK_FIELD_BYTES);
    } else {
      // Never extrapolate heterogeneous plain-object siblings by visitedBytes / visited.
      total += (len - i) * FALLBACK_FIELD_BYTES;
      break;
    }
    if (total >= MAX_SAFE_BYTE_ESTIMATE) return MAX_SAFE_BYTE_ESTIMATE;
  }
  return normalizeEstimatedBytes(total);
}

function walkValueWithCap(value: unknown, depth: number, budget: WalkBudget, cap: number): number {
  const leaf = estimatePrimitiveOrLeafBytes(value);
  if (leaf !== null) return leaf;
  const avail = Math.min(budget.remaining, cap);
  if (avail <= 0) return FALLBACK_FIELD_BYTES;
  const childBudget: WalkBudget = { remaining: avail - 1, seen: budget.seen };
  const bytes = walkValueBytes(value, depth, childBudget);
  budget.seen = childBudget.seen;
  const spent = avail - childBudget.remaining;
  budget.remaining = Math.max(0, budget.remaining - spent);
  return bytes;
}

function computePerSampleCap(remaining: number, itemCount: number): number {
  if (itemCount <= 1) return remaining;
  const divisor = Math.min(itemCount, 4);
  return Math.min(remaining, Math.max(16, Math.floor(remaining / divisor)));
}

function walkArrayBytes(arr: readonly unknown[], depth: number, budget: WalkBudget): number {
  let rawLen: unknown;
  try {
    rawLen = arr.length;
  } catch {
    return 64;
  }
  if (typeof rawLen !== 'number' || !Number.isFinite(rawLen)) return 64;
  if (rawLen <= 0) return 2;
  const len = Math.min(MAX_SAFE_BYTE_ESTIMATE, Math.ceil(rawLen));

  const isSmall = len <= MAX_ARRAY_SAMPLE;
  const sampleCount = isSmall ? len : MAX_ARRAY_SAMPLE;
  const perSampleCap = computePerSampleCap(budget.remaining, sampleCount);

  let sampledSum = 0;
  let measuredCount = 0;
  let populatedCount = 0;
  let walkedNonLeaf = false;
  let max1 = 0;
  let max2 = 0;

  const recordSample = (itemBytes: number): void => {
    measuredCount += 1;
    populatedCount += 1;
    sampledSum += itemBytes;
    if (itemBytes >= max1) {
      max2 = max1;
      max1 = itemBytes;
    } else if (itemBytes > max2) {
      max2 = itemBytes;
    }
  };

  for (let k = 0; k < sampleCount; k += 1) {
    const idx = isSmall
      ? k
      : (k === sampleCount - 1 ? len - 1 : Math.floor((k * (len - 1)) / (sampleCount - 1)));
    let hasIndex = false;
    try {
      hasIndex = idx in arr;
    } catch {
      recordSample(16);
      continue;
    }
    if (!hasIndex) {
      measuredCount += 1;
      continue;
    }

    let elem: unknown;
    try {
      elem = arr[idx];
    } catch {
      recordSample(16);
      continue;
    }

    let itemBytes: number;
    const leaf = estimatePrimitiveOrLeafBytes(elem);
    if (leaf !== null) {
      itemBytes = leaf;
    } else if (budget.remaining <= 0) {
      if (walkedNonLeaf) {
        // Stop instead of polluting real walked non-leaf samples with fake 24-byte fallbacks.
        break;
      }
      itemBytes = FALLBACK_FIELD_BYTES;
    } else {
      walkedNonLeaf = true;
      itemBytes = walkValueWithCap(elem, depth + 1, budget, perSampleCap);
    }

    recordSample(itemBytes);
  }

  if (populatedCount === 0) return 16;
  if (measuredCount >= len) return normalizeEstimatedBytes(2 + sampledSum);
  const perUnsampled = computeTrimmedPerItemBytes(measuredCount, sampledSum, max1, max2);
  return normalizeEstimatedBytes(2 + sampledSum + Math.ceil((len - measuredCount) * perUnsampled));
}

function walkErrorBytes(err: Error, depth: number, budget: WalkBudget): number {
  let total = 32;
  try { total += safeStringBytes((err as { name?: unknown }).name); } catch { total += 16; }
  try { total += safeStringBytes((err as { message?: unknown }).message); } catch { total += 16; }
  try { total += safeStringBytes((err as { stack?: unknown }).stack); } catch { total += 16; }
  try {
    const cause = (err as { cause?: unknown }).cause;
    if (cause !== undefined) {
      if (budget.remaining > 0) {
        budget.remaining -= 1;
        total += walkValueBytes(cause, depth + 1, budget);
      } else {
        total += estimatePrimitiveOrLeafBytes(cause) ?? FALLBACK_FIELD_BYTES;
      }
    }
  } catch {
    total += 16;
  }
  total += walkOwnKeysBytes(err, depth, budget);
  return normalizeEstimatedBytes(total);
}

function walkCollectionBytes<T>(
  collection: { readonly size: number } & Iterable<T>,
  fallbackItemBytes: number,
  budget: WalkBudget,
  estimateEntry: (item: T, perSampleCap: number) => number | null,
): number {
  let rawSize: unknown;
  try {
    rawSize = collection.size;
  } catch {
    return 64;
  }
  let size: number | null = null;
  if (typeof rawSize === 'number' && Number.isFinite(rawSize)) {
    if (rawSize <= 0) return 16;
    size = Math.min(MAX_SAFE_BYTE_ESTIMATE, Math.ceil(rawSize));
  }

  const limit = size !== null ? Math.min(size, MAX_COLLECTION_SAMPLE) : MAX_COLLECTION_SAMPLE;
  const perSampleCap = computePerSampleCap(budget.remaining, limit);
  let sampledSum = 0;
  let visited = 0;
  let max1 = 0;
  let max2 = 0;
  try {
    for (const item of collection) {
      if (visited >= limit) break;
      const entryBytes = estimateEntry(item, perSampleCap);
      if (entryBytes === null) break;
      sampledSum += entryBytes;
      visited += 1;
      if (entryBytes >= max1) {
        max2 = max1;
        max1 = entryBytes;
      } else if (entryBytes > max2) {
        max2 = entryBytes;
      }
    }
  } catch {
    if (size === null) return normalizeEstimatedBytes(16 + sampledSum + 64);
    return normalizeEstimatedBytes(16 + sampledSum + Math.max(0, size - visited) * fallbackItemBytes);
  }

  if (size === null) {
    return visited === 0 ? 64 : normalizeEstimatedBytes(16 + sampledSum);
  }
  if (visited === 0) return normalizeEstimatedBytes(16 + size * fallbackItemBytes);
  let total = 16 + sampledSum;
  if (visited < size) {
    const perUnsampled = computeTrimmedPerItemBytes(visited, sampledSum, max1, max2);
    total += Math.ceil((size - visited) * perUnsampled);
  }
  return normalizeEstimatedBytes(total);
}

function walkMapBytes(map: Map<unknown, unknown>, depth: number, budget: WalkBudget): number {
  return walkCollectionBytes(map, FALLBACK_FIELD_BYTES, budget, ([k, v], perSampleCap) => {
    const kLeaf = estimatePrimitiveOrLeafBytes(k);
    const vLeaf = estimatePrimitiveOrLeafBytes(v);
    if ((kLeaf === null || vLeaf === null) && budget.remaining <= 0) return null;
    const keyBytes = kLeaf ?? walkValueWithCap(k, depth + 1, budget, Math.max(8, Math.floor(perSampleCap / 2)));
    const valBytes = vLeaf ?? walkValueWithCap(v, depth + 1, budget, perSampleCap);
    return keyBytes + valBytes + 4;
  });
}

function walkSetBytes(set: Set<unknown>, depth: number, budget: WalkBudget): number {
  return walkCollectionBytes(set, 16, budget, (item, perSampleCap) => {
    const leaf = estimatePrimitiveOrLeafBytes(item);
    if (leaf === null && budget.remaining <= 0) return null;
    return (leaf ?? walkValueWithCap(item, depth + 1, budget, perSampleCap)) + 4;
  });
}

function walkValueBytes(value: unknown, depth: number, budget: WalkBudget): number {
  const leaf = estimatePrimitiveOrLeafBytes(value);
  if (leaf !== null) return leaf;

  const obj = value as object;
  if (budget.seen === null) budget.seen = new WeakSet<object>();
  if (budget.seen.has(obj)) return 8;
  budget.seen.add(obj);

  if (depth >= MAX_WALK_DEPTH) return 64;

  try {
    if (Array.isArray(obj)) return walkArrayBytes(obj, depth, budget);
    if (obj instanceof Error) return walkErrorBytes(obj, depth, budget);
    if (obj instanceof Map) return walkMapBytes(obj, depth, budget);
    if (obj instanceof Set) return walkSetBytes(obj, depth, budget);
    return normalizeEstimatedBytes(4 + walkOwnKeysBytes(obj, depth, budget));
  } catch {
    return 64;
  }
}

/** Bounded-cost, zero-stringify approximate byte footprint estimator for arbitrary JS values. */
export function estimateValueBytes(value: unknown): number {
  try {
    return walkValueBytes(value, 0, { remaining: MAX_WALK_NODES, seen: null });
  } catch {
    return 64;
  }
}

/** Measures non-elidable base bytes (envelope + events/body) and elidable native bytes separately. */
export function measureRawRecordBytes(record: RawRecord): RawRecordByteSize {
  let baseBytes =
    RECORD_BASE_OVERHEAD_BYTES +
    safeStringBytes(record.sessionId) +
    (record.spanId !== undefined ? safeStringBytes(record.spanId) : 0);

  if (record.agentPath.length > 0) {
    for (let i = 0; i < record.agentPath.length; i += 1) {
      baseBytes += safeStringBytes(record.agentPath[i]) + 4;
    }
  }

  if (record.kind === 'frame') {
    baseBytes = normalizeEstimatedBytes(baseBytes + safeStringBytes(record.frameType) + estimateValueBytes(record.events));
    const nativeBytes =
      record.elided || record.native === null || record.native === undefined
        ? 0
        : estimateValueBytes(record.native);
    return { baseBytes, nativeBytes, totalBytes: baseBytes + nativeBytes };
  }

  if (record.kind === 'request') {
    baseBytes = normalizeEstimatedBytes(
      baseBytes +
      safeStringBytes(record.id) +
      safeStringBytes(record.direction) +
      estimateValueBytes(record.body),
    );
    return { baseBytes, nativeBytes: 0, totalBytes: baseBytes };
  }

  baseBytes = normalizeEstimatedBytes(baseBytes + safeStringBytes(record.requestId) + estimateValueBytes(record.body));
  return { baseBytes, nativeBytes: 0, totalBytes: baseBytes };
}

export function estimateRawRecordBytes(record: RawRecord): number {
  return measureRawRecordBytes(record).totalBytes;
}

/**
 * True bounded byte + entry-count circular ring buffer for monotonically sequenced RawRecords.
 *
 * Invariants maintained after every `push()`:
 * - `retainedEntries <= maxRetainedEntries`
 * - `retainedBytes <= maxRetainedBytes`
 * - `retainedBytes === sum(entry.approxBytes)` (exact accounting, zero drift)
 * - Retained records form a contiguous suffix of the sequence stream `(evictedThroughSeq, highWaterSeq]`.
 */
export class RetainedRecordBuffer {
  readonly maxBytes: number;
  readonly maxEntries: number;

  private slots: Array<RetainedEntry | undefined> = [];
  private head = 0;
  private count = 0;
  private totalBytes = 0n;
  private readonly maxBytesBig: bigint;
  private elideOffset = 0;
  private evictedCount = 0;
  private evictedThroughSeq = 0;
  private highWaterSeq = 0;

  constructor(opts: RetainedRecordBufferOptions = {}) {
    this.maxBytes = sanitizeNonNegInt(opts.maxBytes, DEFAULT_RETAINED_BYTES);
    this.maxBytesBig = BigInt(this.maxBytes);
    this.maxEntries = sanitizeNonNegInt(opts.maxEntries, DEFAULT_MAX_RETAINED_ENTRIES);
  }

  get length(): number { return this.count; }
  get bytes(): number {
    return this.totalBytes >= MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(this.totalBytes);
  }

  earliestSeq(): number | null {
    return this.count > 0 ? this.slots[this.head]!.record.seq : null;
  }

  stats(highWaterSeq: number = this.highWaterSeq): RetainedWindowStats {
    return {
      retainedEntries: this.count,
      retainedBytes: this.bytes,
      maxRetainedEntries: this.maxEntries,
      maxRetainedBytes: this.maxBytes,
      evictedEntries: this.evictedCount,
      evictedThroughSeq: this.evictedThroughSeq,
      earliestRetainedSeq: this.earliestSeq(),
      highWaterSeq,
    };
  }

  push(record: RawRecord): void {
    if (record.seq > this.highWaterSeq) {
      this.highWaterSeq = record.seq;
    }

    if (this.maxBytes === 0 || this.maxEntries === 0) {
      this.evictAllThrough(record.seq);
      return;
    }

    const sizing = measureRawRecordBytes(record);
    // Single entry whose non-elidable base footprint exceeds maxBytes cannot fit even after
    // native elision: clear prior entries and mark through record.seq as evicted so the buffer
    // remains a strictly bounded contiguous suffix with zero infinite loops.
    if (sizing.baseBytes > this.maxBytes) {
      this.evictAllThrough(record.seq);
      return;
    }

    if (this.count >= this.maxEntries) {
      this.popOldest();
    }

    this.appendEntry({
      record,
      baseBytes: sizing.baseBytes,
      nativeBytes: sizing.nativeBytes,
      approxBytes: sizing.totalBytes,
    });

    // Phase 1: Elide native payloads from oldest unelided frame forward (O(1) per frame).
    while (this.totalBytes > this.maxBytesBig && this.elideOffset < this.count) {
      const idx = this.slotIndex(this.elideOffset);
      this.elideOffset += 1;
      const item = this.slots[idx]!;
      if (item.record.kind === 'frame' && !item.record.elided && item.nativeBytes > 0) {
        item.record = { ...item.record, native: null, elided: true };
        const delta = BigInt(Math.max(0, item.approxBytes - item.baseBytes));
        this.totalBytes = this.totalBytes > delta ? this.totalBytes - delta : 0n;
        item.approxBytes = item.baseBytes;
        item.nativeBytes = 0;
      }
    }

    // Phase 2: Evict oldest entries from the head until byte budget is satisfied.
    while (this.count > 0 && this.totalBytes > this.maxBytesBig) {
      this.popOldest();
    }
  }

  checkReplayGap(afterSeq: number, highWaterSeq: number = this.highWaterSeq): ReplayGapInfo | null {
    if (Number.isNaN(afterSeq)) return null;
    if (this.evictedThroughSeq > 0 && afterSeq < this.evictedThroughSeq) {
      return {
        requestedAfterSeq: afterSeq,
        evictedThroughSeq: this.evictedThroughSeq,
        firstRetainedSeq: this.earliestSeq(),
        highWaterSeq,
      };
    }
    return null;
  }

  /** Returns a re-entrancy-safe snapshot of retained records with `afterSeq < seq <= maxSeq`. */
  sliceAfter(afterSeq: number, maxSeq: number): RawRecord[] {
    if (this.count === 0 || Number.isNaN(afterSeq) || afterSeq >= maxSeq) return [];
    const last = this.slots[this.slotIndex(this.count - 1)]!.record;
    if (last.seq <= afterSeq) return [];
    const first = this.slots[this.head]!.record;
    if (first.seq > maxSeq) return [];

    // O(log N) lower-bound search for first entry with seq > afterSeq.
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.slots[this.slotIndex(mid)]!.record.seq <= afterSeq) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    const out: RawRecord[] = [];
    for (let i = lo; i < this.count; i += 1) {
      const rec = this.slots[this.slotIndex(i)]!.record;
      if (rec.seq > maxSeq) break;
      out.push(rec);
    }
    return out;
  }

  records(): readonly RawRecord[] {
    if (this.count === 0) return [];
    const out = new Array<RawRecord>(this.count);
    const cap = this.slots.length;
    for (let i = 0; i < this.count; i += 1) {
      out[i] = this.slots[(this.head + i) % cap]!.record;
    }
    return out;
  }

  private slotIndex(logicalIndex: number): number {
    return (this.head + logicalIndex) % this.slots.length;
  }

  private ensureCapacity(minCapacity: number): void {
    const oldCap = this.slots.length;
    if (oldCap >= minCapacity) return;
    let nextCap = oldCap > 0 ? oldCap * 2 : Math.min(this.maxEntries, INITIAL_RING_CAPACITY);
    if (nextCap < minCapacity) nextCap = minCapacity;
    if (nextCap > this.maxEntries) nextCap = this.maxEntries;

    const next = new Array<RetainedEntry | undefined>(nextCap);
    for (let i = 0; i < this.count; i += 1) {
      next[i] = this.slots[(this.head + i) % oldCap];
    }
    this.slots = next;
    this.head = 0;
  }

  private appendEntry(entry: RetainedEntry): void {
    this.ensureCapacity(this.count + 1);
    const tail = (this.head + this.count) % this.slots.length;
    this.slots[tail] = entry;
    this.count += 1;
    this.totalBytes += BigInt(Math.max(0, entry.approxBytes));
  }

  private popOldest(): RetainedEntry | undefined {
    if (this.count === 0) return undefined;
    const entry = this.slots[this.head]!;
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.slots.length;
    this.count -= 1;
    const delta = BigInt(Math.max(0, entry.approxBytes));
    this.totalBytes = this.totalBytes > delta ? this.totalBytes - delta : 0n;
    if (this.count === 0) {
      this.head = 0;
      this.totalBytes = 0n;
      this.elideOffset = 0;
    } else if (this.elideOffset > 0) {
      this.elideOffset -= 1;
    }
    this.evictedCount += 1;
    if (entry.record.seq > this.evictedThroughSeq) {
      this.evictedThroughSeq = entry.record.seq;
    }
    return entry;
  }

  private evictAllThrough(seq: number): void {
    if (this.count > 0) {
      const cap = this.slots.length;
      for (let i = 0; i < this.count; i += 1) {
        const idx = (this.head + i) % cap;
        const entry = this.slots[idx];
        if (entry && entry.record.seq > this.evictedThroughSeq) {
          this.evictedThroughSeq = entry.record.seq;
        }
        this.slots[idx] = undefined;
      }
      this.evictedCount += this.count;
      this.head = 0;
      this.count = 0;
      this.totalBytes = 0n;
      this.elideOffset = 0;
    }
    this.evictedCount += 1;
    if (seq > this.evictedThroughSeq) {
      this.evictedThroughSeq = seq;
    }
  }
}

// Bounded RawRecord retention ring buffer and bounded ModelMessage history utilities for @leaf/runner.

import {
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_RETAINED_BYTES,
  estimateRawRecordBytes,
  type FrameRecord,
  type RawRecord,
  type ReplayGapInfo,
  type RetainedWindowStats,
} from '../../harness/src/index.ts';
import type { ModelImageAttachment, ModelMessage } from './pi-core/provider.ts';

export { DEFAULT_MAX_RETAINED_ENTRIES, DEFAULT_RETAINED_BYTES };

export const DEFAULT_MAX_HISTORY_MESSAGES = 256;
export const DEFAULT_MAX_HISTORY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_CACHED_HISTORY_BYTES = 32 * 1024 * 1024;

const INITIAL_RING_CAPACITY = 16;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MESSAGE_BASE_OVERHEAD_BYTES = 64;
const ATTACHMENT_BASE_OVERHEAD_BYTES = 32;
const TOOL_CALL_BASE_OVERHEAD_BYTES = 32;
const TRUNCATION_SUFFIX = '\n...[truncated]';
const TRUNCATION_SUFFIX_BYTES = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8');
const MAX_ARGS_WALK_NODES = 256;
const MAX_ARGS_WALK_DEPTH = 8;

export interface BoundedRawRecordBufferOptions {
  readonly maxBytes?: number;
  readonly maxEntries?: number;
}

export interface HistoryBudgetLimits {
  readonly maxMessages: number;
  readonly maxBytes: number;
}

interface RetainedEntry {
  record: RawRecord;
  approxBytes: number;
  canElide: boolean;
}

export function sanitizeNonNegInt(value: number | undefined, fallback: number): number {
  if (value === undefined || typeof value !== 'number' || Number.isNaN(value)) return fallback;
  if (!Number.isFinite(value)) return value > 0 ? Number.MAX_SAFE_INTEGER : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
}

function elideFrameRecord(record: FrameRecord): FrameRecord {
  return {
    seq: record.seq,
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    ...(record.spanId !== undefined ? { spanId: record.spanId } : {}),
    receivedAt: record.receivedAt,
    kind: 'frame',
    frameType: record.frameType,
    native: undefined,
    events: record.events,
    elided: true,
  };
}

/**
 * Bounded entry-count + byte-budget circular ring buffer for RawRecord retention.
 * Evicts via Phase 1 (eliding oldest frame `native` payloads) then Phase 2 (FIFO head eviction),
 * and supports explicit `clear()` to release all retained references on session disposal.
 */
export class BoundedRawRecordBuffer {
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

  constructor(opts: BoundedRawRecordBufferOptions = {}) {
    this.maxBytes = sanitizeNonNegInt(opts.maxBytes, DEFAULT_RETAINED_BYTES);
    this.maxBytesBig = BigInt(this.maxBytes);
    this.maxEntries = sanitizeNonNegInt(opts.maxEntries, DEFAULT_MAX_RETAINED_ENTRIES);
  }

  get length(): number {
    return this.count;
  }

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

    let storedRecord: RawRecord = record;
    let canElide = record.kind === 'frame' && !record.elided && record.native !== undefined;
    let approxBytes = Math.max(0, estimateRawRecordBytes(record));

    if (approxBytes > this.maxBytes) {
      if (canElide && storedRecord.kind === 'frame') {
        const elided = elideFrameRecord(storedRecord);
        const elidedBytes = Math.max(0, estimateRawRecordBytes(elided));
        if (elidedBytes > this.maxBytes) {
          this.evictAllThrough(record.seq);
          return;
        }
        storedRecord = elided;
        approxBytes = elidedBytes;
        canElide = false;
      } else {
        this.evictAllThrough(record.seq);
        return;
      }
    }

    while (this.count >= this.maxEntries) {
      this.popOldest();
    }

    this.appendEntry({
      record: storedRecord,
      approxBytes,
      canElide,
    });

    // Phase 1: Elide native payloads from oldest unelided frame forward.
    while (this.totalBytes > this.maxBytesBig && this.elideOffset < this.count) {
      const idx = this.slotIndex(this.elideOffset);
      this.elideOffset += 1;
      const item = this.slots[idx]!;
      if (item.canElide && item.record.kind === 'frame' && !item.record.elided) {
        const elided = elideFrameRecord(item.record);
        const elidedBytes = Math.max(0, estimateRawRecordBytes(elided));
        const delta = BigInt(Math.max(0, item.approxBytes - elidedBytes));
        this.totalBytes = this.totalBytes > delta ? this.totalBytes - delta : 0n;
        item.record = elided;
        item.approxBytes = Math.min(item.approxBytes, elidedBytes);
        item.canElide = false;
      }
    }

    // Phase 2: Evict oldest entries from head until byte budget is satisfied.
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

  sliceAfter(afterSeq: number, maxSeq: number): RawRecord[] {
    if (this.count === 0 || Number.isNaN(afterSeq) || afterSeq >= maxSeq) return [];
    const last = this.slots[this.slotIndex(this.count - 1)]!.record;
    if (last.seq <= afterSeq) return [];
    const first = this.slots[this.head]!.record;
    if (first.seq > maxSeq) return [];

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

  /** Releases all retained record references and shrinks backing storage immediately (e.g. on dispose). */
  clear(): void {
    if (this.count > 0) {
      this.evictedCount += this.count;
    }
    if (this.highWaterSeq > this.evictedThroughSeq) {
      this.evictedThroughSeq = this.highWaterSeq;
    }
    this.slots = [];
    this.head = 0;
    this.count = 0;
    this.totalBytes = 0n;
    this.elideOffset = 0;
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

function safeUtf8Bytes(value: unknown): number {
  return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
}

function estimateUnknownBytes(
  value: unknown,
  depth: number,
  budget: { remaining: number; seen: WeakSet<object> | null },
): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case 'string':
      return Buffer.byteLength(value, 'utf8');
    case 'number':
      return 8;
    case 'boolean':
      return 4;
    case 'bigint':
      return 16;
    case 'object': {
      const obj = value as object;
      if (ArrayBuffer.isView(obj)) return obj.byteLength;
      if (obj instanceof ArrayBuffer) return obj.byteLength;
      if (depth >= MAX_ARGS_WALK_DEPTH || budget.remaining <= 0) return 24;
      if (!budget.seen) budget.seen = new WeakSet();
      if (budget.seen.has(obj)) return 8;
      budget.seen.add(obj);
      if (Array.isArray(obj)) {
        let total = 2;
        for (let i = 0; i < obj.length; i += 1) {
          if (budget.remaining <= 0) {
            total += (obj.length - i) * 16;
            break;
          }
          budget.remaining -= 1;
          total += estimateUnknownBytes(obj[i], depth + 1, budget);
        }
        return total;
      }
      let keys: string[];
      try {
        keys = Object.keys(obj);
      } catch {
        return 32;
      }
      let total = 2;
      const rec = obj as Record<string, unknown>;
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i]!;
        if (budget.remaining <= 0) {
          total += (keys.length - i) * 24;
          break;
        }
        budget.remaining -= 1;
        let v: unknown;
        try {
          v = rec[k];
        } catch {
          v = undefined;
        }
        total += Buffer.byteLength(k, 'utf8') + 3 + estimateUnknownBytes(v, depth + 1, budget);
      }
      return total;
    }
    default:
      return 8;
  }
}

function estimateAttachmentBytes(att: ModelImageAttachment): number {
  return (
    ATTACHMENT_BASE_OVERHEAD_BYTES +
    safeUtf8Bytes(att.type) +
    safeUtf8Bytes(att.kind) +
    safeUtf8Bytes(att.mimeType) +
    safeUtf8Bytes(att.mime) +
    safeUtf8Bytes(att.dataUrl) +
    safeUtf8Bytes(att.base64) +
    safeUtf8Bytes(att.url) +
    safeUtf8Bytes(att.localPath) +
    safeUtf8Bytes(att.fileKey) +
    safeUtf8Bytes(att.name) +
    safeUtf8Bytes(att.detail)
  );
}

/** Fast, zero-JSON.stringify UTF-8 byte estimate for a single `ModelMessage`. */
export function estimateModelMessageBytes(msg: ModelMessage): number {
  let total =
    MESSAGE_BASE_OVERHEAD_BYTES +
    safeUtf8Bytes(msg.content) +
    safeUtf8Bytes(msg.toolCallId) +
    safeUtf8Bytes(msg.toolName);
  if (msg.images) {
    for (const img of msg.images) total += estimateAttachmentBytes(img);
  }
  if (msg.attachments) {
    for (const att of msg.attachments) total += estimateAttachmentBytes(att);
  }
  if (msg.replay) {
    total += safeUtf8Bytes(msg.replay.scope);
    for (const p of msg.replay.parts) {
      total += MESSAGE_BASE_OVERHEAD_BYTES + (p.type === 'thinking'
        ? safeUtf8Bytes(p.thinking) + safeUtf8Bytes(p.thinkingSignature)
        : p.type === 'text' ? safeUtf8Bytes(p.textSignature) : safeUtf8Bytes(p.id));
    }
  }
  if (msg.toolCalls) {
    const budget = { remaining: MAX_ARGS_WALK_NODES, seen: null as WeakSet<object> | null };
    for (const call of msg.toolCalls) {
      total +=
        TOOL_CALL_BASE_OVERHEAD_BYTES +
        safeUtf8Bytes(call.callId) +
        safeUtf8Bytes(call.tool) +
        estimateUnknownBytes(call.args, 0, budget);
    }
  }
  return total;
}

export function estimateHistoryBytes(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const msg of messages) total += estimateModelMessageBytes(msg);
  return total;
}

/** Slices a UTF-8 string cleanly at code-point boundaries so its byte length is `<= maxBytes`. */
export function truncateUtf8ToMaxBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;

  const useSuffix = maxBytes > TRUNCATION_SUFFIX_BYTES;
  const bodyLimit = useSuffix ? maxBytes - TRUNCATION_SUFFIX_BYTES : maxBytes;
  const buf = Buffer.from(text, 'utf8');

  let end = bodyLimit;
  if (end > 0 && end < buf.length) {
    let leadIdx = end - 1;
    while (leadIdx >= 0 && (buf[leadIdx]! & 0xc0) === 0x80) {
      leadIdx -= 1;
    }
    if (leadIdx >= 0) {
      const lead = buf[leadIdx]!;
      let charLen = 1;
      if ((lead & 0x80) === 0) charLen = 1;
      else if ((lead & 0xe0) === 0xc0) charLen = 2;
      else if ((lead & 0xf0) === 0xe0) charLen = 3;
      else if ((lead & 0xf8) === 0xf0) charLen = 4;
      if (leadIdx + charLen > bodyLimit) {
        end = leadIdx;
      }
    }
  }
  const head = buf.subarray(0, end).toString('utf8');
  return useSuffix ? `${head}${TRUNCATION_SUFFIX}` : head;
}

function stripInlineAttachmentPayloads(
  list: readonly ModelImageAttachment[] | undefined,
): ModelImageAttachment[] | undefined {
  if (!list || list.length === 0) return list ? [] : undefined;
  return list.map((att) => {
    const { dataUrl: _dataUrl, base64: _base64, ...rest } = att;
    return rest;
  });
}

/**
 * Produces a message guaranteed to fit within `maxBytes` (without mutating the input),
 * stripping oversized inline base64/dataUrl attachments and truncating `content` on UTF-8 boundaries.
 * Returns `null` if non-truncatable structural overhead alone exceeds `maxBytes`.
 */
export function boundSingleModelMessage(msg: ModelMessage, maxBytes: number): ModelMessage | null {
  if (maxBytes <= 0) return null;
  if (estimateModelMessageBytes(msg) <= maxBytes) return msg;

  let candidate: ModelMessage = { ...msg };

  if (candidate.images && candidate.images.length > 0) {
    const stripped = stripInlineAttachmentPayloads(candidate.images);
    candidate = { ...candidate, images: stripped };
  }
  if (candidate.attachments && candidate.attachments.length > 0) {
    const stripped = stripInlineAttachmentPayloads(candidate.attachments);
    candidate = { ...candidate, attachments: stripped };
  }
  if (estimateModelMessageBytes(candidate) <= maxBytes) return candidate;

  let overhead = estimateModelMessageBytes({ ...candidate, content: '' });
  if (overhead > maxBytes && (candidate.images || candidate.attachments)) {
    const { images: _img, attachments: _att, ...withoutAttachments } = candidate;
    candidate = withoutAttachments;
    overhead = estimateModelMessageBytes({ ...candidate, content: '' });
  }
  if (overhead > maxBytes) return null;

  const availContentBytes = maxBytes - overhead;
  candidate = { ...candidate, content: truncateUtf8ToMaxBytes(candidate.content, availContentBytes) };
  return estimateModelMessageBytes(candidate) <= maxBytes ? candidate : null;
}

function computeActiveToolMessageBudget(
  history: readonly ModelMessage[],
  rawToolBytes: number,
  maxBytes: number,
): number {
  if (maxBytes <= 0) return 0;
  let idx = history.length - 1;
  let siblingToolBytes = 0;
  let siblingToolCount = 0;
  while (idx >= 0 && history[idx]!.role === 'tool') {
    siblingToolBytes += estimateModelMessageBytes(history[idx]!);
    siblingToolCount += 1;
    idx -= 1;
  }
  if (idx < 0) return maxBytes;
  const prev = history[idx]!;
  if (prev.role !== 'assistant' || !prev.toolCalls || prev.toolCalls.length === 0) {
    return maxBytes;
  }
  const assistantBytes = estimateModelMessageBytes(prev);
  const groupBytes = assistantBytes + siblingToolBytes;
  if (groupBytes + rawToolBytes <= maxBytes) return maxBytes;
  if (groupBytes >= maxBytes) return Math.max(0, maxBytes - assistantBytes);

  const remainingSlots = Math.max(1, prev.toolCalls.length - siblingToolCount);
  const remainingBytes = maxBytes - groupBytes;
  return Math.max(1, Math.floor(remainingBytes / remainingSlots));
}

function evictHistoryToLimits(history: ModelMessage[], limits: HistoryBudgetLimits): number {
  const maxMessages = sanitizeNonNegInt(limits.maxMessages, DEFAULT_MAX_HISTORY_MESSAGES);
  const maxBytes = sanitizeNonNegInt(limits.maxBytes, DEFAULT_MAX_HISTORY_BYTES);
  if (maxMessages === 0 || maxBytes === 0) {
    history.length = 0;
    return 0;
  }

  const sizes = history.map(estimateModelMessageBytes);
  let totalBytes = 0;
  for (const s of sizes) totalBytes += s;

  while (history.length > maxMessages || totalBytes > maxBytes) {
    const removedBytes = sizes.shift() ?? 0;
    history.shift();
    totalBytes = Math.max(0, totalBytes - removedBytes);
    // Preserve assistant(toolCalls) <-> tool pairing: never leave orphaned leading tool results.
    while (history.length > 0 && history[0]!.role === 'tool') {
      const orphanBytes = sizes.shift() ?? 0;
      history.shift();
      totalBytes = Math.max(0, totalBytes - orphanBytes);
    }
  }
  return totalBytes;
}

/**
 * Appends a single message to `history` under `limits`, bounding oversized single payloads
 * (preserving active multi-tool-call step budgets) and evicting oldest messages/tool-pairs.
 * Returns the resulting total estimated byte footprint of `history`.
 */
export function appendBoundedHistoryMessage(
  history: ModelMessage[],
  msg: ModelMessage,
  limits: HistoryBudgetLimits,
): number {
  const maxMessages = sanitizeNonNegInt(limits.maxMessages, DEFAULT_MAX_HISTORY_MESSAGES);
  const maxBytes = sanitizeNonNegInt(limits.maxBytes, DEFAULT_MAX_HISTORY_BYTES);
  if (maxMessages === 0 || maxBytes === 0) {
    history.length = 0;
    return 0;
  }

  const rawBytes = estimateModelMessageBytes(msg);
  const singleCap =
    msg.role === 'tool' ? computeActiveToolMessageBudget(history, rawBytes, maxBytes) : maxBytes;
  const bounded = boundSingleModelMessage(msg, singleCap);
  if (bounded) {
    history.push(bounded);
  }
  return evictHistoryToLimits(history, { maxMessages, maxBytes });
}

/**
 * Enforces `limits` across an entire `ModelMessage[]` array in-place (e.g. on open/resume),
 * bounding any oversized single entries and evicting oldest entries/tool-pairs as needed.
 * Returns the resulting total estimated byte footprint of `history`.
 */
export function enforceBoundedHistory(
  history: ModelMessage[],
  limits: HistoryBudgetLimits,
): number {
  const maxMessages = sanitizeNonNegInt(limits.maxMessages, DEFAULT_MAX_HISTORY_MESSAGES);
  const maxBytes = sanitizeNonNegInt(limits.maxBytes, DEFAULT_MAX_HISTORY_BYTES);
  if (maxMessages === 0 || maxBytes === 0) {
    history.length = 0;
    return 0;
  }

  const rebuilt: ModelMessage[] = [];
  for (let i = 0; i < history.length; i += 1) {
    const msg = history[i]!;
    const rawBytes = estimateModelMessageBytes(msg);
    const singleCap =
      msg.role === 'tool' ? computeActiveToolMessageBudget(rebuilt, rawBytes, maxBytes) : maxBytes;
    const bounded = boundSingleModelMessage(msg, singleCap);
    if (!bounded) {
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        while (i + 1 < history.length && history[i + 1]!.role === 'tool') {
          i += 1;
        }
      }
      continue;
    }
    rebuilt.push(bounded);
  }

  history.splice(0, history.length, ...rebuilt);
  return evictHistoryToLimits(history, { maxMessages, maxBytes });
}

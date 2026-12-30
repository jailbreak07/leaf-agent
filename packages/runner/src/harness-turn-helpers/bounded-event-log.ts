export const DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES = 1024;
export const DEFAULT_TURN_EVENT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TURN_EVENT_MAX_FIELD_CHARS = 64 * 1024;
export const DEFAULT_TURN_ERROR_MESSAGES_MAX = 64;

const PINNED_CONTROL_EVENT_TYPES = new Set([
  'account_fatal',
  'error',
  'turn_ended',
  'ctx_op',
  'ctx_post',
  'session_opened',
]);

export interface BoundedEventLog {
  push(ev: Record<string, unknown>): void;
  toArray(): readonly Record<string, unknown>[];
  readonly totalEntries: number;
  readonly retainedEntries: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
}

export function resolveTurnEventLogLimits(env?: NodeJS.ProcessEnv): {
  maxEntries: number;
  maxBytes: number;
} {
  const rawEntries = env?.LEAF_RUNNER_EVENT_LOG_MAX_ENTRIES?.trim();
  const parsedEntries = rawEntries ? Number.parseInt(rawEntries, 10) : NaN;
  const maxEntries = Number.isFinite(parsedEntries) && parsedEntries > 0
    ? Math.max(8, parsedEntries)
    : DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES;
  const rawBytes = env?.LEAF_RUNNER_EVENT_LOG_MAX_BYTES?.trim();
  const parsedBytes = rawBytes ? Number.parseInt(rawBytes, 10) : NaN;
  const maxBytes = Number.isFinite(parsedBytes) && parsedBytes > 0
    ? Math.max(4096, parsedBytes)
    : DEFAULT_TURN_EVENT_LOG_MAX_BYTES;
  return { maxEntries, maxBytes };
}

function clampEventPayloadAndEstimateBytes(
  value: unknown,
  maxFieldChars: number,
  depth = 0,
): { value: unknown; bytes: number; cloned: boolean } {
  if (typeof value === 'string') {
    if (value.length > maxFieldChars) {
      const clamped = `${value.slice(0, maxFieldChars)}...[truncated ${value.length - maxFieldChars} chars]`;
      return { value: clamped, bytes: Buffer.byteLength(clamped, 'utf8') + 2, cloned: true };
    }
    return { value, bytes: Buffer.byteLength(value, 'utf8') + 2, cloned: false };
  }
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return { value, bytes: 8, cloned: false };
  }
  if (depth >= 4) {
    return { value: '[depth_capped]', bytes: 16, cloned: true };
  }
  if (Array.isArray(value)) {
    let bytes = 2;
    let anyCloned = false;
    const capLen = Math.min(value.length, 256);
    const out: unknown[] = capLen < value.length ? new Array(capLen) : [];
    if (capLen < value.length) anyCloned = true;
    for (let i = 0; i < capLen; i++) {
      const sub = clampEventPayloadAndEstimateBytes(value[i], maxFieldChars, depth + 1);
      bytes += sub.bytes + 1;
      if (sub.cloned && !anyCloned) {
        anyCloned = true;
        for (let j = 0; j < i; j++) out[j] = value[j];
      }
      if (anyCloned) out[i] = sub.value;
    }
    return { value: anyCloned ? out : value, bytes, cloned: anyCloned };
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    let bytes = 2;
    let copy: Record<string, unknown> | null = null;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const sub = clampEventPayloadAndEstimateBytes(rec[k], maxFieldChars, depth + 1);
      bytes += Buffer.byteLength(k, 'utf8') + sub.bytes + 4;
      if (sub.cloned && !copy) {
        copy = {};
        for (let j = 0; j < i; j++) {
          const pk = keys[j]!;
          copy[pk] = rec[pk];
        }
      }
      if (copy) copy[k] = sub.value;
    }
    return { value: copy ?? rec, bytes, cloned: copy !== null };
  }
  return { value: String(value), bytes: 16, cloned: true };
}

export function createBoundedEventLog(opts?: {
  maxEntries?: number;
  maxBytes?: number;
  maxFieldChars?: number;
}): BoundedEventLog {
  const maxEntries = Math.max(8, Math.floor(opts?.maxEntries ?? DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES));
  const maxBytes = Math.max(4096, Math.floor(opts?.maxBytes ?? DEFAULT_TURN_EVENT_LOG_MAX_BYTES));
  const maxFieldChars = Math.max(256, Math.floor(opts?.maxFieldChars ?? DEFAULT_TURN_EVENT_MAX_FIELD_CHARS));
  const maxPinnedControls = Math.min(64, Math.max(1, Math.floor(maxEntries / 4)));

  interface StoredEvent {
    readonly ev: Record<string, unknown>;
    readonly bytes: number;
    readonly isControl: boolean;
  }

  let ring: StoredEvent[] = [];
  let ringStartIdx = 0;
  let ringBytes = 0;
  const pinnedEvictedControls: StoredEvent[] = [];
  let pinnedBytes = 0;
  let totalEntries = 0;
  let truncated = false;

  const activeRingCount = () => ring.length - ringStartIdx;

  return {
    push(rawEv: Record<string, unknown>): void {
      totalEntries += 1;
      const clamped = clampEventPayloadAndEstimateBytes(rawEv, maxFieldChars, 0);
      const ev = clamped.value as Record<string, unknown>;
      const bytes = Math.max(16, clamped.bytes);
      const evType = typeof ev.type === 'string' ? ev.type : typeof ev.kind === 'string' ? ev.kind : '';
      const isControl = PINNED_CONTROL_EVENT_TYPES.has(evType);
      if (clamped.cloned) truncated = true;

      ring.push({ ev, bytes, isControl });
      ringBytes += bytes;

      while (
        activeRingCount() > 1 &&
        (activeRingCount() + pinnedEvictedControls.length > maxEntries || ringBytes + pinnedBytes > maxBytes)
      ) {
        const evicted = ring[ringStartIdx]!;
        ring[ringStartIdx] = undefined as unknown as StoredEvent;
        ringStartIdx += 1;
        ringBytes -= evicted.bytes;
        truncated = true;
        if (evicted.isControl) {
          pinnedEvictedControls.push(evicted);
          pinnedBytes += evicted.bytes;
          while (
            pinnedEvictedControls.length > maxPinnedControls ||
            (pinnedEvictedControls.length > 1 && pinnedBytes > Math.floor(maxBytes / 2))
          ) {
            const dropped = pinnedEvictedControls.shift()!;
            pinnedBytes -= dropped.bytes;
          }
        }
      }

      if (ringStartIdx > 128 && ringStartIdx * 2 >= ring.length) {
        ring = ring.slice(ringStartIdx);
        ringStartIdx = 0;
      }
    },
    toArray(): readonly Record<string, unknown>[] {
      if (pinnedEvictedControls.length === 0 && ringStartIdx === 0) {
        return ring.map((item) => item.ev);
      }
      const out: Record<string, unknown>[] = [];
      for (const item of pinnedEvictedControls) out.push(item.ev);
      for (let i = ringStartIdx; i < ring.length; i++) out.push(ring[i]!.ev);
      return out;
    },
    get totalEntries() { return totalEntries; },
    get retainedEntries() { return pinnedEvictedControls.length + activeRingCount(); },
    get retainedBytes() { return pinnedBytes + ringBytes; },
    get truncated() { return truncated; },
  };
}

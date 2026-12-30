// Race-free subscribe-then-replay observer hub for RawRecord and flattened HarnessEvent streams,
// including optional text_delta coalescing and stream_reset retraction accounting.

import type { HarnessEvent, RawRecord } from '../../contracts/records.ts';
import type { EventSubscribeOptions, RawSubscribeOptions } from '../../contracts/session.ts';
import type { RetainedRecordBuffer } from '../retained-record-buffer.ts';

interface RawObserverEntry {
  readonly fn: (record: RawRecord) => void;
  readonly highWater: number;
  replaying: boolean;
  pendingLive: RawRecord[] | null;
}

interface EventObserverEntry {
  readonly fn: (event: HarnessEvent) => void;
  readonly highWater: number;
  readonly coalesceTextMs: number;
  pendingText: HarnessEvent | null;
  timer: ReturnType<typeof setTimeout> | null;
  replaying: boolean;
  pendingLive: HarnessEvent[] | null;
}

export function expandFrameEvents(record: RawRecord): HarnessEvent[] {
  if (record.kind !== 'frame' || record.events.length === 0) return [];
  return record.events.map((body) => ({
    ...body,
    sessionId: record.sessionId,
    agentPath: record.agentPath,
    ...(record.spanId !== undefined ? { spanId: record.spanId } : {}),
    seq: record.seq,
    receivedAt: record.receivedAt,
    ...(record.elided ? { elided: true } : {}),
  }));
}

export class SessionObserverHub {
  private readonly rawObservers = new Set<RawObserverEntry>();
  private readonly eventObservers = new Set<EventObserverEntry>();
  private readonly notifyQueue: RawRecord[] = [];
  private publishing = false;

  /** Race-free subscribe-then-replay over RawRecords. */
  subscribeRaw(
    observer: (record: RawRecord) => void,
    opts: RawSubscribeOptions | undefined,
    highWater: number,
    retained: RetainedRecordBuffer,
  ): () => void {
    const afterSeq = opts?.afterSeq;
    const hasReplay = afterSeq !== undefined && !Number.isNaN(afterSeq);
    const gap = hasReplay && opts?.onGap ? retained.checkReplayGap(afterSeq, highWater) : null;
    const replay = hasReplay ? retained.sliceAfter(afterSeq, highWater) : [];
    const entry: RawObserverEntry = {
      fn: observer,
      highWater,
      replaying: hasReplay,
      pendingLive: hasReplay ? [] : null,
    };
    this.rawObservers.add(entry);
    if (hasReplay) {
      try {
        if (gap && opts?.onGap && this.rawObservers.has(entry)) {
          this.safeInvoke(opts.onGap, gap);
        }
        for (const rec of replay) {
          if (!this.rawObservers.has(entry)) break;
          this.safeInvoke(observer, rec);
        }
        while (this.rawObservers.has(entry) && entry.pendingLive !== null && entry.pendingLive.length > 0) {
          const liveRec = entry.pendingLive.shift()!;
          this.safeInvoke(observer, liveRec);
        }
      } finally {
        entry.replaying = false;
        entry.pendingLive = null;
      }
    }
    return () => {
      entry.pendingLive = null;
      this.rawObservers.delete(entry);
    };
  }

  /** Race-free subscribe-then-replay over flattened HarnessEvents with optional text coalescing. */
  subscribeEvents(
    observer: (event: HarnessEvent) => void,
    opts: EventSubscribeOptions | undefined,
    highWater: number,
    retained: RetainedRecordBuffer,
  ): () => void {
    const afterSeq = opts?.afterSeq;
    const hasReplay = afterSeq !== undefined && !Number.isNaN(afterSeq);
    const gap = hasReplay && opts?.onGap ? retained.checkReplayGap(afterSeq, highWater) : null;
    const replay = hasReplay ? retained.sliceAfter(afterSeq, highWater) : [];
    const entry: EventObserverEntry = {
      fn: observer,
      highWater,
      coalesceTextMs: Math.max(0, opts?.coalesceTextMs ?? 0),
      pendingText: null,
      timer: null,
      replaying: hasReplay,
      pendingLive: hasReplay ? [] : null,
    };
    this.eventObservers.add(entry);
    if (hasReplay) {
      try {
        if (gap && opts?.onGap && this.eventObservers.has(entry)) {
          this.safeInvoke(opts.onGap, gap);
        }
        for (const rec of replay) {
          if (!this.eventObservers.has(entry)) break;
          for (const ev of expandFrameEvents(rec)) {
            if (!this.eventObservers.has(entry)) break;
            this.deliverEventToObserver(entry, ev);
          }
        }
        if (this.eventObservers.has(entry)) {
          this.flushCoalesced(entry);
        } else {
          this.discardCoalesced(entry);
        }
        while (this.eventObservers.has(entry) && entry.pendingLive !== null && entry.pendingLive.length > 0) {
          const liveEv = entry.pendingLive.shift()!;
          this.deliverEventToObserver(entry, liveEv);
        }
      } finally {
        if (!this.eventObservers.has(entry)) {
          this.discardCoalesced(entry);
        }
        entry.replaying = false;
        entry.pendingLive = null;
      }
    }
    return () => {
      entry.pendingLive = null;
      const wasActive = this.eventObservers.delete(entry);
      if (wasActive && !entry.replaying) this.flushCoalesced(entry);
      else this.discardCoalesced(entry);
    };
  }

  enqueueAndDrain(record: RawRecord): void {
    this.notifyQueue.push(record);
    this.drainNotifications();
  }

  closeAll(): void {
    const closingEventObservers = [...this.eventObservers];
    this.rawObservers.clear();
    this.eventObservers.clear();
    this.notifyQueue.length = 0;
    for (const obs of closingEventObservers) {
      obs.pendingLive = null;
      if (obs.replaying) this.discardCoalesced(obs);
      else this.flushCoalesced(obs);
    }
  }

  private drainNotifications(): void {
    if (this.publishing) return;
    this.publishing = true;
    try {
      while (this.notifyQueue.length > 0) {
        const record = this.notifyQueue.shift()!;
        for (const obs of [...this.rawObservers]) {
          if (!this.rawObservers.has(obs) || record.seq <= obs.highWater) continue;
          if (obs.replaying) {
            obs.pendingLive?.push(record);
          } else {
            this.safeInvoke(obs.fn, record);
          }
        }
        const events = expandFrameEvents(record);
        if (events.length > 0) {
          for (const obs of [...this.eventObservers]) {
            if (!this.eventObservers.has(obs) || record.seq <= obs.highWater) continue;
            if (obs.replaying) {
              if (obs.pendingLive) {
                for (const ev of events) obs.pendingLive.push(ev);
              }
            } else {
              for (const ev of events) {
                if (!this.eventObservers.has(obs)) break;
                this.deliverEventToObserver(obs, ev);
              }
            }
          }
        }
      }
    } finally {
      this.publishing = false;
    }
  }

  private safeInvoke<T>(fn: (arg: T) => void, arg: T): void {
    try { fn(arg); } catch { /* isolate observer errors */ }
  }

  private deliverEventToObserver(obs: EventObserverEntry, ev: HarnessEvent): void {
    if (!this.eventObservers.has(obs)) return;
    if (obs.coalesceTextMs <= 0) { this.safeInvoke(obs.fn, ev); return; }
    const prev = obs.pendingText;
    const sameStream = prev?.type === 'text_delta' && prev.sessionId === ev.sessionId &&
      prev.agentPath.length === ev.agentPath.length && prev.agentPath.every((p, i) => p === ev.agentPath[i]);
    if (ev.type === 'stream_reset' && sameStream) {
      // Pending text was never delivered, so the observer must retract only the published prefix.
      this.discardCoalesced(obs);
      this.safeInvoke(obs.fn, { ...ev, textLength: Math.max(0, ev.textLength - prev.text.length) });
      return;
    }
    if (ev.type === 'text_delta' && !ev.provisional) {
      if (sameStream) {
        obs.pendingText = { ...ev, text: prev.text + ev.text };
      } else {
        this.flushCoalesced(obs);
        if (!this.eventObservers.has(obs)) return;
        obs.pendingText = ev;
        obs.timer = setTimeout(() => {
          if (this.eventObservers.has(obs)) this.flushCoalesced(obs);
          else this.discardCoalesced(obs);
        }, obs.coalesceTextMs);
        obs.timer.unref();
      }
      return;
    }
    this.flushCoalesced(obs);
    if (!this.eventObservers.has(obs)) return;
    this.safeInvoke(obs.fn, ev);
  }

  private flushCoalesced(obs: EventObserverEntry): void {
    if (obs.timer) { clearTimeout(obs.timer); obs.timer = null; }
    if (obs.pendingText) {
      const pending = obs.pendingText;
      obs.pendingText = null;
      this.safeInvoke(obs.fn, pending);
    }
  }

  private discardCoalesced(obs: EventObserverEntry): void {
    if (obs.timer) { clearTimeout(obs.timer); obs.timer = null; }
    obs.pendingText = null;
  }
}

import type { KernelWriteBridge } from '../kernel-bridge.ts';
import type { PendingUserInboxRow } from '../ro-store.ts';
import type {
  RetryState,
  SendSystemAlertOptions,
  SystemAlertInput,
  SystemAlertResult,
} from './payload.ts';
import {
  clearChannelRetryStates,
  computeEarliestRetryDelayMs,
  pruneRetryStatesInRange,
  recordRetryFailure,
} from './retry-and-ordering.ts';

export interface OutboundSettlementOptions {
  bridge: KernelWriteBridge;
  baseBackoffMs: number;
  maxBackoffMs: number;
  maxPermanentAttempts: number;
  maxRetryStates: number;
  log: (entry: Record<string, unknown>) => void;
  now: () => number;
  sendSystemAlert: (alert: SystemAlertInput, opts?: SendSystemAlertOptions) => Promise<SystemAlertResult>;
}

/**
 * Manages outbound row settlement: retry backoff state, Kernel inbox draining,
 * permanent failure dead-lettering, and delivery health counters.
 */
export class OutboundSettlement {
  readonly retryStates = new Map<number, RetryState>();
  private readonly bridge: KernelWriteBridge;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxPermanentAttempts: number;
  private readonly maxRetryStates: number;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly sendSystemAlert: (alert: SystemAlertInput, opts?: SendSystemAlertOptions) => Promise<SystemAlertResult>;

  private sentCount = 0;
  private failedCount = 0;
  private deadLetterCount = 0;
  private lastSentAt: number | null = null;
  private lastError: string | null = null;

  constructor(opts: OutboundSettlementOptions) {
    this.bridge = opts.bridge;
    this.baseBackoffMs = opts.baseBackoffMs;
    this.maxBackoffMs = opts.maxBackoffMs;
    this.maxPermanentAttempts = opts.maxPermanentAttempts;
    this.maxRetryStates = opts.maxRetryStates;
    this.log = opts.log;
    this.now = opts.now;
    this.sendSystemAlert = opts.sendSystemAlert;
  }

  recordSent(sentAt: number): void {
    this.sentCount += 1;
    this.lastSentAt = sentAt;
    this.lastError = null;
  }

  recordPollError(msg: string): void {
    this.lastError = msg;
    this.log({ event: 'gateway.outbound.poll_error', ts: this.now(), error: msg });
  }

  clearLastError(): void {
    this.lastError = null;
  }

  clearChannelRetries(cleanChannel: string): void {
    clearChannelRetryStates(this.retryStates, cleanChannel);
  }

  clearAllRetries(): void {
    this.retryStates.clear();
  }

  computeEarliestRetryDelayMs(): number {
    return computeEarliestRetryDelayMs(this.retryStates, this.now());
  }

  pruneRetryStates(startExclusive: number, endInclusive: number, seenPendingSeqs: ReadonlySet<number>): void {
    pruneRetryStatesInRange(this.retryStates, startExclusive, endInclusive, seenPendingSeqs, this.maxRetryStates);
  }

  private async drainRow(seq: number): Promise<void> {
    if (!this.bridge.drainInbox) throw new Error('KernelWriteBridge.drainInbox is not implemented');
    await this.bridge.drainInbox([seq]);
  }

  failRow(
    seq: number,
    senderId: string,
    channel: string,
    code: string,
    error: string,
    retryable: boolean,
    opts?: {
      conversationId?: string | null;
      retryAfterMs?: number;
      alert?: SystemAlertInput;
      orderingKeys?: string[];
      waitingForConversation?: boolean;
    },
  ): number {
    const { attempts, delayMs } = recordRetryFailure(this.retryStates, seq, this.now(), {
      baseBackoffMs: this.baseBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
      maxRetryStates: this.maxRetryStates,
      retryable,
      retryAfterMs: opts?.retryAfterMs,
      orderingKeys: opts?.orderingKeys,
      waitingForConversation: opts?.waitingForConversation,
    });
    this.failedCount += 1;
    this.lastError = error;
    if (opts?.alert) void this.sendSystemAlert(opts.alert, { channel });
    this.log({
      event: 'gateway.outbound.failed',
      ts: this.now(),
      seq,
      senderId,
      channel,
      ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
      code,
      error,
      retryable,
      attempts,
      nextRetryMs: delayMs,
    });
    return attempts;
  }

  async maybeDeadLetterPermanentRow(
    seq: number,
    senderId: string,
    channel: string,
    code: string,
    error: string,
    attempts: number,
    opts?: { conversationId?: string | null; immediate?: boolean },
  ): Promise<boolean> {
    if (!opts?.immediate && attempts < this.maxPermanentAttempts) return false;
    try {
      await this.drainRow(seq);
      this.retryStates.delete(seq);
      this.deadLetterCount += 1;
      this.log({
        event: 'gateway.outbound.dead_lettered',
        ts: this.now(),
        seq,
        senderId,
        channel,
        ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
        code,
        error,
        attempts,
        maxPermanentAttempts: this.maxPermanentAttempts,
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.log({
        event: 'gateway.outbound.dead_letter_drain_failed',
        ts: this.now(),
        seq,
        senderId,
        channel,
        code,
        error: msg,
        attempts,
      });
      return false;
    }
  }

  async tryDrainRow(
    row: PendingUserInboxRow,
    targetChannel: string,
    seenPendingSeqs: Set<number>,
    errPrefix: string,
    opts?: { conversationId?: string; emitAlert?: boolean },
  ): Promise<boolean> {
    try {
      await this.drainRow(row.seq);
      this.retryStates.delete(row.seq);
      seenPendingSeqs.delete(row.seq);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failRow(row.seq, row.senderId, targetChannel, 'KERNEL_DRAIN_ERROR', `${errPrefix}: ${msg}`, true, {
        ...(opts?.conversationId ? { conversationId: opts.conversationId } : {}),
        ...(opts?.emitAlert !== false
          ? {
              alert: {
                severity: 'error',
                source: 'outbound-dispatcher',
                title: 'Kernel UDS drain failed',
                detail: `${msg} (channel=${targetChannel}, seq=${row.seq})`,
                dedupKey: `outbound-kernel-drain:${targetChannel}`,
              },
            }
          : {}),
      });
      return false;
    }
  }

  async handleSendFailure(
    row: PendingUserInboxRow,
    targetChannel: string,
    adapter: { criticalErrorCodes?: ReadonlySet<string> },
    conversationId: string,
    seenPendingSeqs: Set<number>,
    errCode: string,
    errMsg: string,
    retryable: boolean,
    retryAfterMs: number | undefined,
    orderingKeys?: string[],
  ): Promise<boolean> {
    const attempts = this.failRow(row.seq, row.senderId, targetChannel, errCode, errMsg, retryable, {
      conversationId,
      retryAfterMs,
      orderingKeys,
      alert: adapter.criticalErrorCodes?.has(errCode)
        ? {
            severity: 'critical',
            source: 'outbound-dispatcher',
            title: `Outbound IM critical error (${errCode})`,
            detail: `${errMsg} (channel=${targetChannel}, seq=${row.seq}, conversationId=${conversationId})`,
            dedupKey: `outbound-critical:${targetChannel}:${errCode}`,
          }
        : undefined,
    });
    if (!retryable) {
      if (await this.maybeDeadLetterPermanentRow(row.seq, row.senderId, targetChannel, errCode, errMsg, attempts, { conversationId })) {
        seenPendingSeqs.delete(row.seq);
        return true;
      }
    }
    return false;
  }

  getMetrics(): {
    sentCount: number;
    failedCount: number;
    deadLetterCount: number;
    retryStateCount: number;
    lastSentAt: number | null;
    lastError: string | null;
  } {
    return {
      sentCount: this.sentCount,
      failedCount: this.failedCount,
      deadLetterCount: this.deadLetterCount,
      retryStateCount: this.retryStates.size,
      lastSentAt: this.lastSentAt,
      lastError: this.lastError,
    };
  }
}

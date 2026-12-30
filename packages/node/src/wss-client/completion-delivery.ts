import { BlobIntegrityError } from '../blob-store.ts';
import { formatRemoteCasUploadError, isLocalDiskFullError } from '../cas-http-client.ts';
import {
  TURN_BUSY_FEATURE,
  TURN_BUSY_REASON,
  encodeFrame,
  type TurnAssignFrame,
  type TurnCompleteFrame,
} from '../protocol.ts';
import { buildSafeTurnCompleteFrame } from '../wss-client-protocol.ts';
import { INITIAL_UPLOAD_BACKOFF_MS, MAX_TIMER_MS, MAX_UPLOAD_BACKOFF_MS } from './constants.ts';
import type { CompletionRecovery } from './completion-recovery.ts';
import type { ClientHost, TurnExecutionOutcome } from './contracts.ts';

export class CompletionDelivery {
  private readonly host: ClientHost;
  private readonly recovery: CompletionRecovery;

  constructor(host: ClientHost, recovery: CompletionRecovery) {
    this.host = host;
    this.recovery = recovery;
  }

  private readonly uploading = new Set<TurnCompleteFrame>();
  private uploadRetryTimer?: ReturnType<typeof setTimeout>;
  private uploadBackoffMs = INITIAL_UPLOAD_BACKOFF_MS;

  stopRetry(): void {
    clearTimeout(this.uploadRetryTimer);
    this.uploadRetryTimer = undefined;
  }

  buildCompletionFrame(assign: TurnAssignFrame, res: TurnExecutionOutcome): TurnCompleteFrame {
    const { frame: complete } = buildSafeTurnCompleteFrame(assign, res);
    if (this.recovery.uploadOutput && complete.outputSha256) {
      const seen = new Set<string>();
      const digests: string[] = [];
      for (const sha of res.artifactDigests ?? []) {
        if (sha !== complete.outputSha256 && !seen.has(sha)) {
          seen.add(sha);
          digests.push(sha);
        }
      }
      digests.push(complete.outputSha256);
      this.recovery.uploads.set(complete, {
        digests,
        next: 0,
        ...(res.artifactPaths ? { artifactPaths: res.artifactPaths } : {}),
      });
    }
    return complete;
  }

  enqueue(assign: TurnAssignFrame, complete: TurnCompleteFrame): void {
    this.recovery.pendingCompletions.set(assign.turnId, complete);
    if (this.recovery.completionDir) {
      this.recovery.pendingCheckpointFrames.add(complete);
      void this.persistInitialCompletionAndDeliver(assign, complete);
      return;
    }
    void this.deliverCompletion(complete);
  }

  async persistInitialCompletionAndDeliver(
    assign: TurnAssignFrame,
    initial: TurnCompleteFrame,
  ): Promise<void> {
    let frame = initial;
    try {
      await this.recovery.checkpointAsync(frame, { durable: true });
    } catch {
      this.recovery.uploads.delete(frame);
      if (this.recovery.pendingCompletions.get(assign.turnId) !== frame) return;
      frame = buildSafeTurnCompleteFrame(assign, {
        outcome: 'error',
        error: 'completion_checkpoint_failed',
      }).frame;
      this.recovery.pendingCompletions.set(assign.turnId, frame);
    } finally {
      this.recovery.pendingCheckpointFrames.delete(initial);
    }
    if (this.recovery.pendingCompletions.get(assign.turnId) !== frame) return;
    void this.deliverCompletion(frame);
  }

  // The Gateway charges PUTs per node, including the final result. Pause all
  // batches together without blocking heartbeat, reconciliation or cancellation.
  deferUploads(retryAfterMs?: number): boolean {
    const now = this.host.now();
    if (retryAfterMs !== undefined) {
      // Concurrent responses can extend the deadline, but only advance the
      // fallback backoff once per window, regardless of the number of turns.
      if (this.recovery.uploadRetryAt <= now) {
        this.recovery.uploadRetryAt = now + this.uploadBackoffMs;
        this.uploadBackoffMs = Math.min(MAX_UPLOAD_BACKOFF_MS, this.uploadBackoffMs * 2);
      }
      if (Number.isSafeInteger(retryAfterMs) && retryAfterMs <= MAX_TIMER_MS) {
        this.recovery.uploadRetryAt = Math.max(this.recovery.uploadRetryAt, now + retryAfterMs);
      }
    }
    const delay = this.recovery.uploadRetryAt - now;
    if (delay <= 0) return false;
    if (!this.uploadRetryTimer) {
      this.uploadRetryTimer = setTimeout(() => {
        this.uploadRetryTimer = undefined;
        for (const frame of this.recovery.pendingCompletions.values()) {
          if (this.recovery.uploads.has(frame)) void this.deliverCompletion(frame);
        }
      }, Math.min(delay, MAX_TIMER_MS)).unref();
    }
    return true;
  }

  async emitCompletionUploadFailure(frame: TurnCompleteFrame, sha: string, cause?: unknown): Promise<void> {
    const kind = sha === frame.outputSha256 ? 'output' : 'artifact';
    const artifactPath = kind === 'artifact' ? this.recovery.uploads.get(frame)?.artifactPaths?.[sha] : undefined;
    const failure: TurnCompleteFrame = {
      type: 'turn.complete', turnId: frame.turnId, leaseEpoch: frame.leaseEpoch,
      outcome: 'error', error: formatRemoteCasUploadError(kind, sha, cause, artifactPath), ts: Date.now(),
    };
    this.recovery.pendingCompletions.set(frame.turnId, failure);
    this.recovery.pendingCheckpointFrames.add(failure);
    try {
      await this.recovery.checkpointAsync(failure, { durable: true });
    } catch {
      process.emitWarning('Completion checkpoint failed');
    } finally {
      this.recovery.pendingCheckpointFrames.delete(failure);
    }
    if (this.recovery.pendingCompletions.get(frame.turnId) !== failure) return;
    void this.deliverCompletion(failure);
  }

  async uploadSingleDigest(
    frame: TurnCompleteFrame,
    sha: string,
    skipHead: boolean,
    current: () => boolean,
  ): Promise<{ outcome: 'ok' | 'deferred' | 'aborted' } | { outcome: 'failed'; error?: unknown }> {
    let lastError: unknown;
    for (let attempt = 0; ; attempt++) {
      if (!current() || !this.host.isConnected()) return { outcome: 'aborted' };
      if (this.deferUploads()) return { outcome: 'deferred' };
      let permanent = !this.recovery.uploadOutput;
      if (!this.recovery.uploadOutput) {
        lastError = new Error('remote_sync_unavailable');
      }
      try {
        if (await this.recovery.uploadOutput?.(sha, skipHead ? { skipHead: true } : undefined)) {
          this.uploadBackoffMs = INITIAL_UPLOAD_BACKOFF_MS;
          return { outcome: 'ok' };
        }
        if (this.recovery.uploadOutput) {
          lastError = new Error('remote_sync_unavailable');
          permanent = true;
        }
      } catch (err) {
        lastError = err;
        if (!current()) return { outcome: 'aborted' };
        const { status, retryAfterMs, code } = (err ?? {}) as {
          status?: number;
          retryAfterMs?: number;
          code?: string;
        };
        if (status === 429 || (status === 503 && retryAfterMs !== undefined)) {
          // Flow control doesn't consume the upload failure budget. Keep
          // the original outcome and resume at this digest even on restart.
          this.deferUploads(retryAfterMs ?? 0);
          return { outcome: 'deferred' };
        }
        permanent =
          err instanceof BlobIntegrityError ||
          code === 'ERR_BUFFER_TOO_LARGE' ||
          isLocalDiskFullError(err) ||
          (status !== undefined && ((status >= 400 && status < 500 && status !== 408) || status === 501 || status === 507));
      }
      if (!current() || !this.host.isConnected()) return { outcome: 'aborted' };
      if (permanent || attempt === 5) return { outcome: 'failed', error: lastError };
      await new Promise<void>((resolve) => setTimeout(resolve, INITIAL_UPLOAD_BACKOFF_MS * 2 ** attempt).unref());
    }
  }

  async deliverCompletion(frame: TurnCompleteFrame): Promise<void> {
    if (!this.host.isConnected() || this.uploading.has(frame) || this.recovery.pendingCheckpointFrames.has(frame)) return;
    const current = () => this.recovery.pendingCompletions.get(frame.turnId) === frame;
    const batch = this.recovery.uploads.get(frame);
    if (batch) {
      this.uploading.add(frame);
      let deferred = false;
      try {
        let probedByBatch = false;
        let skipHeadOnFallback = false;
        if (batch.next < batch.digests.length && this.recovery.probeMissingOutputs) {
          if (!current() || !this.host.isConnected()) return;
          if (this.deferUploads()) return;
          const pendingAll = batch.digests.slice(batch.next);
          try {
            const missingList = await this.recovery.probeMissingOutputs(pendingAll);
            if (!current() || !this.host.isConnected()) return;
            const missingSet = new Set(missingList);
            const hasTrailingOutput = Boolean(
              frame.outputSha256 && batch.digests[batch.digests.length - 1] === frame.outputSha256,
            );
            const artifactEnd = hasTrailingOutput ? batch.digests.length - 1 : batch.digests.length;
            const donePrefix = batch.digests.slice(0, batch.next);
            const alreadyPresent: string[] = [];
            const missingArtifacts: string[] = [];
            for (let i = batch.next; i < artifactEnd; i++) {
              const sha = batch.digests[i]!;
              if (missingSet.has(sha)) missingArtifacts.push(sha);
              else alreadyPresent.push(sha);
            }
            let outputStillMissing = false;
            if (hasTrailingOutput && batch.next <= artifactEnd) {
              const outSha = batch.digests[artifactEnd]!;
              if (missingSet.has(outSha)) outputStillMissing = true;
              else alreadyPresent.push(outSha);
            }
            batch.digests = [
              ...donePrefix,
              ...alreadyPresent,
              ...missingArtifacts,
              ...(outputStillMissing ? [frame.outputSha256!] : []),
            ];
            batch.next = donePrefix.length + alreadyPresent.length;
            probedByBatch = true;
          } catch (err) {
            if (!current() || !this.host.isConnected()) return;
            const { status, retryAfterMs } = (err ?? {}) as { status?: number; retryAfterMs?: number };
            if (status === 429 || (status === 503 && retryAfterMs !== undefined)) {
              deferred = this.deferUploads(retryAfterMs ?? 0);
              return;
            }
            // Do not fail the completed turn solely on a probe error (including proxy 401/403 on `/missing`
            // or `HEAD`): proceed to direct per-digest PUT so proxies restricting probe methods still succeed,
            // while genuinely unauthorized credentials fail fast (0 retries) on PUT with full error detail.
            if (status === 401 || status === 403 || status === 405 || status === 501) {
              skipHeadOnFallback = true;
            }
          }
        }

        const skipHead = probedByBatch || skipHeadOnFallback;
        // Phase A: upload pending artifact digests with bounded concurrency, preserving outputSha256 last.
        const hasTrailingOutput = Boolean(
          frame.outputSha256 &&
          batch.next < batch.digests.length &&
          batch.digests[batch.digests.length - 1] === frame.outputSha256,
        );
        const artifactEnd = hasTrailingOutput ? batch.digests.length - 1 : batch.digests.length;
        if (batch.next < artifactEnd) {
          const pendingArtifacts = batch.digests.slice(batch.next, artifactEnd);
          const completed = new Set<string>();
          let cursor = 0;
          let stop = false;
          let failedSha: string | null = null;
          let failedError: unknown;
          const workerCount = Math.min(pendingArtifacts.length, this.recovery.uploadConcurrency);
          const worker = async (): Promise<void> => {
            while (!stop && current() && this.host.isConnected()) {
              const idx = cursor++;
              if (idx >= pendingArtifacts.length) return;
              const sha = pendingArtifacts[idx]!;
              const res = await this.uploadSingleDigest(frame, sha, skipHead, current);
              if (res.outcome === 'ok') {
                completed.add(sha);
              } else if (res.outcome === 'deferred') {
                deferred = true;
                stop = true;
                return;
              } else if (res.outcome === 'failed') {
                if (failedSha === null) {
                  failedSha = sha;
                  failedError = res.error;
                }
                stop = true;
                return;
              } else {
                stop = true;
                return;
              }
            }
          };
          await Promise.all(Array.from({ length: workerCount }, () => worker()));

          const donePrefix = batch.digests.slice(0, batch.next);
          const completedList: string[] = [];
          const remainingList: string[] = [];
          for (const sha of pendingArtifacts) {
            if (completed.has(sha)) completedList.push(sha);
            else remainingList.push(sha);
          }
          const trailing = batch.digests.slice(artifactEnd);
          batch.digests = [...donePrefix, ...completedList, ...remainingList, ...trailing];
          batch.next = donePrefix.length + completedList.length;

          if (deferred || !current() || !this.host.isConnected()) return;
          if (failedSha !== null) {
            void this.emitCompletionUploadFailure(frame, failedSha, failedError);
            return;
          }
        }

        // Phase B: upload final outputSha256 after all artifact digests are safely present on Gateway.
        while (batch.next < batch.digests.length) {
          const sha = batch.digests[batch.next]!;
          const res = await this.uploadSingleDigest(frame, sha, skipHead, current);
          if (res.outcome === 'ok') {
            batch.next++;
            continue;
          }
          if (!current() || !this.host.isConnected()) return;
          if (res.outcome === 'deferred') {
            deferred = true;
            return;
          }
          if (res.outcome === 'failed') {
            void this.emitCompletionUploadFailure(frame, sha, res.error);
            return;
          }
          return;
        }

        if (!current()) return;
        this.recovery.uploads.delete(frame);
        try {
          await this.recovery.checkpointAsync(frame, { durable: false });
        } catch {
          process.emitWarning('Will repeat CAS uploads on restart');
        }
      } finally {
        this.uploading.delete(frame);
        if (deferred && current() && this.host.isConnected()) {
          void this.recovery.checkpointAsync(frame, { durable: false }).catch(() => {
            process.emitWarning('Will repeat CAS uploads on restart');
          });
          // The shared timer may have fired while another PUT held this lock.
          // Re-arm it for an extended deadline, or resume the remaining batch now.
          if (!this.deferUploads()) {
            queueMicrotask(() => { void this.deliverCompletion(frame); });
          }
        }
      }
    }
    if (!current() || !this.host.isConnected()) return;
    const conn = this.host.conn!;
    try {
      if (frame.outcome === 'cancelled' && frame.error === TURN_BUSY_REASON &&
          !this.host.lastHelloAck?.features?.includes(TURN_BUSY_FEATURE)) {
        // Older gateways accept a capacity NACK even after the initial ACK.
        const { turnId, leaseEpoch } = frame;
        conn.send(encodeFrame({ type: 'turn.ack', turnId, leaseEpoch, accepted: false, reason: 'no_capacity', ts: Date.now() }));
        // A NACK has no receipt. Confirm its cancelled lease idempotently so the
        // checkpoint survives a disconnect until the matching complete_ack.
        conn.send(encodeFrame({ type: 'turn.complete', turnId, leaseEpoch, outcome: 'cancelled', ts: Date.now() }));
        return;
      }
      conn.send(encodeFrame(frame));
    } catch { this.host.forceReconnect('completion_send_error'); }
  }
}

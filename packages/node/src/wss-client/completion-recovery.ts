import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decodeFrame, encodeFrame, type TurnCompleteFrame } from '../protocol.ts';
import { DEFAULT_COMPLETION_UPLOAD_CONCURRENCY, MAX_TIMER_MS } from './constants.ts';
import type { ClientHost, CompletionUploadOptions } from './contracts.ts';

export class CompletionRecovery {
  private readonly host: ClientHost;

  constructor(host: ClientHost) {
    this.host = host;
  }

  readonly pendingCompletions = new Map<string, TurnCompleteFrame>();
  completionDir?: string;
  uploadOutput?: (sha: string, opts?: { skipHead?: boolean }) => Promise<boolean>;
  probeMissingOutputs?: (digests: readonly string[]) => Promise<readonly string[]>;
  uploadConcurrency = DEFAULT_COMPLETION_UPLOAD_CONCURRENCY;
  readonly uploads = new WeakMap<
    TurnCompleteFrame,
    { digests: string[]; next: number; artifactPaths?: Readonly<Record<string, string>> }
  >();
  private readonly checkpointGen = new Map<string, number>();
  readonly checkpointQueues = new Map<string, Promise<void>>();
  private readonly lastCheckpointPayload = new Map<string, string>();
  readonly pendingCheckpointFrames = new WeakSet<TurnCompleteFrame>();
  uploadRetryAt = 0;

  completionPath(turnId: string): string {
    return path.join(this.completionDir!, crypto.createHash('sha256').update(turnId).digest('hex') + '.json');
  }

  /** Restore before hello so the server reconciles ownership before any CAS writes. */
  enableCompletionRecovery(
    root: string,
    upload?: (sha: string, opts?: { skipHead?: boolean }) => Promise<boolean>,
    opts?: CompletionUploadOptions,
  ): void {
    if (this.host.conn || this.host.connecting || this.completionDir) throw new Error('completion_recovery_already_started');
    const scope = crypto.createHash('sha256').update(JSON.stringify([this.host.opts.url, this.host.nodeId])).digest('hex');
    // Keep the namespace prefix for every read, rename and removal below this directory.
    const dir = path.toNamespacedPath(path.join(root, 'pending-turns', scope));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.completionDir = dir;
    this.uploadOutput = upload;
    this.probeMissingOutputs = opts?.probeMissing;
    this.uploadConcurrency = opts?.concurrency !== undefined && Number.isFinite(opts.concurrency)
      ? Math.max(1, Math.trunc(opts.concurrency))
      : DEFAULT_COMPLETION_UPLOAD_CONCURRENCY;
    for (const name of fs.readdirSync(dir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const { encoded, uploads, nextUpload, retryAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
        const frame = decodeFrame(encoded);
        if (!Array.isArray(uploads) || !uploads.every((sha) => typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha))) throw new Error();
        if (frame.type !== 'turn.complete' || file !== this.completionPath(frame.turnId)) throw new Error();
        if (uploads.length) {
          // Old checkpoints and invalid cursors safely replay from the start.
          const next = Number.isInteger(nextUpload) && nextUpload >= 0 && nextUpload < uploads.length ? nextUpload : 0;
          this.uploads.set(frame, { digests: uploads, next });
          if (Number.isSafeInteger(retryAt) && retryAt - this.host.now() <= MAX_TIMER_MS) {
            this.uploadRetryAt = Math.max(this.uploadRetryAt, retryAt);
          }
        }
        this.pendingCompletions.set(frame.turnId, frame);
      } catch {
        // Omit the damaged token from hello so its lease can be reclaimed.
        process.emitWarning('Invalid pending completion ' + name);
      }
    }
  }

  buildCheckpointPayload(frame: TurnCompleteFrame): string {
    const batch = this.uploads.get(frame);
    // Keep every digest pinned for local GC while the batch is pending.
    return JSON.stringify({
      encoded: encodeFrame(frame),
      uploads: batch?.digests ?? [],
      ...(batch && this.uploadRetryAt > this.host.now() ? { nextUpload: batch.next, retryAt: this.uploadRetryAt } : {}),
    });
  }

  checkpointAsync(frame: TurnCompleteFrame, opts: { durable: boolean }): Promise<void> {
    if (!this.completionDir) return Promise.resolve();
    const data = this.buildCheckpointPayload(frame);
    if (!opts.durable && this.lastCheckpointPayload.get(frame.turnId) === data) {
      return this.checkpointQueues.get(frame.turnId) ?? Promise.resolve();
    }
    const gen = this.checkpointGen.get(frame.turnId) ?? 0;
    const dest = this.completionPath(frame.turnId);
    const prev = this.checkpointQueues.get(frame.turnId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        if ((this.checkpointGen.get(frame.turnId) ?? 0) !== gen) return;
        const temp = path.join(path.dirname(dest), `.tmp-${crypto.randomBytes(8).toString('hex')}`);
        const fh = await fs.promises.open(temp, 'wx', 0o600);
        try {
          await fh.writeFile(data, 'utf8');
          if (opts.durable) {
            await fh.datasync();
          }
          await fh.close();
          if ((this.checkpointGen.get(frame.turnId) ?? 0) !== gen) {
            await fs.promises.unlink(temp).catch(() => undefined);
            return;
          }
          await fs.promises.rename(temp, dest);
          this.lastCheckpointPayload.set(frame.turnId, data);
        } catch (error) {
          await fh.close().catch(() => undefined);
          await fs.promises.unlink(temp).catch(() => undefined);
          throw error;
        }
      });
    const tracked = run
      .catch(() => undefined)
      .finally(() => {
        if (this.checkpointQueues.get(frame.turnId) === tracked) {
          this.checkpointQueues.delete(frame.turnId);
        }
      });
    this.checkpointQueues.set(frame.turnId, tracked);
    return run;
  }

  forgetCompletion(turnId: string): void {
    this.pendingCompletions.delete(turnId);
    this.lastCheckpointPayload.delete(turnId);
    const nextGen = (this.checkpointGen.get(turnId) ?? 0) + 1;
    this.checkpointGen.set(turnId, nextGen);
    if (!this.completionDir) {
      this.checkpointGen.delete(turnId);
      return;
    }
    const dest = this.completionPath(turnId);
    const inflight = this.checkpointQueues.get(turnId);
    if (!inflight) {
      this.checkpointGen.delete(turnId);
      try { fs.rmSync(dest, { force: true }); }
      catch { process.emitWarning('Failed to remove acknowledged completion'); }
      return;
    }
    try { fs.rmSync(dest, { force: true }); } catch { /* may not exist yet */ }
    const cleanup = inflight
      .catch(() => undefined)
      .then(async () => {
        if ((this.checkpointGen.get(turnId) ?? 0) !== nextGen) return;
        try { await fs.promises.rm(dest, { force: true }); }
        catch { process.emitWarning('Failed to remove acknowledged completion'); }
      })
      .finally(() => {
        if (this.checkpointQueues.get(turnId) === cleanup) {
          this.checkpointQueues.delete(turnId);
        }
        if ((this.checkpointGen.get(turnId) ?? 0) === nextGen && !this.pendingCompletions.has(turnId)) {
          this.checkpointGen.delete(turnId);
        }
      });
    this.checkpointQueues.set(turnId, cleanup);
  }

  evictPendingCompletion(turnId: string, leaseEpoch?: number, allowTerminal = false): void {
    const pending = this.pendingCompletions.get(turnId);
    if (!pending || !allowTerminal) return;
    if (leaseEpoch !== undefined) {
      if (pending.leaseEpoch <= leaseEpoch) {
        this.forgetCompletion(turnId);
      }
      return;
    }
    this.forgetCompletion(turnId);
  }
}

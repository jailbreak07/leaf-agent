import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRuntimeResource } from '../../../platform/src/index.ts';
import { Worker } from 'node:worker_threads';

const idleCheckpointersByPath = new Map<string, Set<WalCheckpointer>>();

export function normalizeWalDbPath(dbPath: string): string | null {
  if (!dbPath || dbPath === ':memory:') return null;
  let target = dbPath;
  if (dbPath.startsWith('file:')) {
    if (/(?:^|[?&])mode=memory(?:&|$)/i.test(dbPath)) return null;
    try {
      target = dbPath.startsWith('file:/')
        ? fileURLToPath(dbPath.split(/[?#]/, 1)[0]!)
        : decodeURIComponent(dbPath.slice(5).split(/[?#]/, 1)[0]!);
    } catch {
      target = dbPath.slice(5).split(/[?#]/, 1)[0]!;
    }
    if (!target || target === ':memory:') return null;
  }
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

/**
 * Wake any idle `WalCheckpointer` registered for `normalizedDbPath`.
 * Hot-path cost when no checkpointer is idle is a single `Map.size === 0` check.
 */
export function notifyWalWriteForDbPath(normalizedDbPath: string | null): void {
  if (idleCheckpointersByPath.size === 0 || !normalizedDbPath) return;
  const set = idleCheckpointersByPath.get(normalizedDbPath);
  if (!set || set.size === 0) return;
  for (const cp of [...set]) {
    cp.notifyWrite();
  }
}

export const DEFAULT_WAL_TRUNCATE_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WAL_TRUNCATE_THRESHOLD_FRAMES = 2000;
export const DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Hard ceiling used when PASSIVE cannot catch up because a reader pins WAL frames. */
export const DEFAULT_WAL_HARD_CEILING_BYTES = 128 * 1024 * 1024;
export const DEFAULT_WAL_HARD_CEILING_FRAMES = 32_000;
export const DEFAULT_WAL_IDLE_TICKS_FOR_TRUNCATE = 5;
export const DEFAULT_WAL_TRUNCATE_BUSY_TIMEOUT_MS = 20;
export const DEFAULT_WAL_TRUNCATE_MAX_UNCHECKPOINTED_FRAMES = 256;
export const DEFAULT_WAL_IDLE_MAX_INTERVAL_MS = 30_000;
export const DEFAULT_WAL_WORKER_RESTART_DELAY_MS = 1000;
export const DEFAULT_WAL_WORKER_MAX_RESTART_DELAY_MS = 30_000;

export interface WalCheckpointerOptions {
  intervalMs?: number;
  /** Maximum backoff interval (ms) when .db-wal is absent or 0 bytes. Default min(30000, max(intervalMs, intervalMs * 30)). */
  idleMaxIntervalMs?: number;
  busyTimeoutMs?: number;
  /** Escalate to TRUNCATE when .db-wal file size >= this threshold (bytes). Set 0 to disable. */
  truncateThresholdBytes?: number;
  /** Escalate to TRUNCATE when WAL frame count >= this threshold. Set 0 to disable. */
  truncateThresholdFrames?: number;
  /** Hard ceiling that attempts a bounded TRUNCATE even when PASSIVE leaves trailing frames. */
  hardCeilingBytes?: number;
  /** Hard frame ceiling that attempts a bounded TRUNCATE even when PASSIVE leaves trailing frames. */
  hardCeilingFrames?: number;
  /** SQLite journal_size_limit applied to writer/checkpointer connections. */
  journalSizeLimitBytes?: number;
  /** Escalate to TRUNCATE after this many consecutive quiet ticks with walBytes > 0 and checkpointed === log. Set 0 to disable. */
  idleTicksForTruncate?: number;
  /** Temporary PRAGMA busy_timeout (ms) during TRUNCATE attempts. Default 20ms. */
  truncateBusyTimeoutMs?: number;
  /** Max remaining uncheckpointed frames (`log - checkpointed`) allowed when escalating `overSizeThreshold` to TRUNCATE. Default 256. */
  maxUncheckpointedFramesForTruncate?: number;
  /** Base backoff delay (ms) before restarting an unexpectedly exited worker. Default 1000ms (0 disables auto-restart). */
  restartDelayMs?: number;
  /** Maximum backoff delay (ms) between automatic worker restarts. Default 30000ms. */
  maxRestartDelayMs?: number;
  /** Optional error callback invoked on worker errors or unexpected worker exit. */
  onError?: (err: Error) => void;
}

export interface WalCheckpointStats {
  runs: number;
  lastBusy: number;
  lastLogPages: number;
  lastCheckpointedPages: number;
  totalCheckpointedPages: number;
  lastWalBytes: number;
  truncateRuns: number;
  truncateSucceeded: number;
  truncateBusy: number;
  lastTruncateAt: number | null;
  errors: number;
  restarts: number;
}

interface WorkerMessage {
  type: string;
  busy?: number;
  log?: number;
  checkpointed?: number;
  checkpointedDelta?: number;
  walBytes?: number;
  truncateAttempted?: boolean;
  truncated?: boolean;
  truncateBusy?: boolean;
  message?: string;
  delayMs?: number;
  timerId?: number;
}

function sanitizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

const WORKER_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { workerData, parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

function resolveWalPath(rawDbPath) {
  let target = rawDbPath;
  if (typeof rawDbPath === 'string' && rawDbPath.startsWith('file:')) {
    try {
      target = rawDbPath.startsWith('file:/')
        ? fileURLToPath(rawDbPath.split(/[?#]/, 1)[0])
        : decodeURIComponent(rawDbPath.slice(5).split(/[?#]/, 1)[0]);
    } catch {
      target = rawDbPath.slice(5).split(/[?#]/, 1)[0];
    }
  }
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs) + '-wal';
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)) + '-wal';
    } catch {
      return abs + '-wal';
    }
  }
}

const db = new DatabaseSync(workerData.dbPath, { timeout: workerData.busyTimeoutMs });
db.exec('PRAGMA busy_timeout = ' + workerData.busyTimeoutMs + ';');
db.exec('PRAGMA journal_size_limit = ' + workerData.journalSizeLimitBytes + ';');
const passiveStmt = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
const truncateStmt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)');
let walPath = resolveWalPath(workerData.dbPath);

let timer = null;
let timerId = 0;
let stopped = false;
let prevWalBytes = 0;
let prevLog = 0;
let idleTicks = 0;
let hasCompletedInitialRun = false;
let consecutiveEmptyWalTicks = 0;

function getWalBytes() {
  try {
    return fs.statSync(walPath).size;
  } catch {
    try {
      walPath = resolveWalPath(workerData.dbPath);
      return fs.statSync(walPath).size;
    } catch {
      return 0;
    }
  }
}

function isBusyError(err) {
  const msg = String((err && err.message) || err || '');
  return (
    msg.includes('SQLITE_BUSY') ||
    msg.includes('SQLITE_LOCKED') ||
    msg.includes('database is locked')
  );
}

function nextDelayMs() {
  if (consecutiveEmptyWalTicks <= 0) return workerData.intervalMs;
  const shift = Math.min(consecutiveEmptyWalTicks, 10);
  return Math.min(workerData.idleMaxIntervalMs, workerData.intervalMs * (1 << shift));
}

function tick() {
  if (stopped) return;
  try {
    const preWalBytes = getWalBytes();
    if (hasCompletedInitialRun && preWalBytes === 0) {
      idleTicks = 0;
      prevWalBytes = 0;
      prevLog = 0;
      consecutiveEmptyWalTicks += 1;
      if (consecutiveEmptyWalTicks === 1) {
        parentPort.postMessage({ type: 'idle' });
      }
      return;
    }

    consecutiveEmptyWalTicks = 0;
    hasCompletedInitialRun = true;

    const passive = passiveStmt.get();
    const busy = Number(passive.busy);
    const log = Number(passive.log);
    const checkpointed = Number(passive.checkpointed);
    let walBytes = getWalBytes();

    let finalBusy = busy;
    let finalLog = log;
    let finalCheckpointed = checkpointed;
    let checkpointedDelta = Math.max(0, checkpointed);
    let truncateAttempted = false;
    let truncated = false;
    let truncateBusy = false;

    if (walBytes === 0) {
      idleTicks = 0;
      prevWalBytes = 0;
      prevLog = log;
    } else {
      const fullyCheckpointed = busy === 0 && log >= 0 && checkpointed === log;
      if (fullyCheckpointed) {
        if (walBytes === prevWalBytes && log === prevLog) {
          idleTicks += 1;
        } else {
          idleTicks = 0;
        }
      } else {
        idleTicks = 0;
      }

      const overSizeThreshold =
        (workerData.truncateThresholdBytes > 0 && walBytes >= workerData.truncateThresholdBytes) ||
        (workerData.truncateThresholdFrames > 0 && log >= workerData.truncateThresholdFrames);
      const hardCeilingExceeded =
        (workerData.hardCeilingBytes > 0 && walBytes >= workerData.hardCeilingBytes) ||
        (workerData.hardCeilingFrames > 0 && log >= workerData.hardCeilingFrames);
      const uncheckpointedFrames =
        log >= 0 && checkpointed >= 0 ? Math.max(0, log - checkpointed) : 0;
      const passiveCaughtUp =
        log >= 0 && uncheckpointedFrames <= workerData.maxUncheckpointedFramesForTruncate;
      const idleReady =
        fullyCheckpointed &&
        workerData.idleTicksForTruncate > 0 &&
        idleTicks >= workerData.idleTicksForTruncate;

      if ((overSizeThreshold && passiveCaughtUp) || idleReady || hardCeilingExceeded) {
        truncateAttempted = true;
        try {
          db.exec('PRAGMA busy_timeout = ' + workerData.truncateBusyTimeoutMs + ';');
          const tr = truncateStmt.get();
          const trBusy = Number(tr.busy);
          const trLog = Number(tr.log);
          const trCheckpointed = Number(tr.checkpointed);
          walBytes = getWalBytes();
          checkpointedDelta = Math.max(checkpointedDelta, trCheckpointed);
          if (trBusy > 0) {
            truncateBusy = true;
          } else {
            truncated = true;
            idleTicks = 0;
            finalBusy = trBusy;
            finalLog = trLog;
            finalCheckpointed = trCheckpointed;
          }
        } catch (err) {
          if (isBusyError(err)) {
            truncateBusy = true;
            walBytes = getWalBytes();
          } else {
            throw err;
          }
        } finally {
          try {
            db.exec('PRAGMA busy_timeout = ' + workerData.busyTimeoutMs + ';');
          } catch {}
        }
      }

      prevWalBytes = walBytes;
      prevLog = finalLog;
    }

    parentPort.postMessage({
      type: 'checkpoint',
      busy: finalBusy,
      log: finalLog,
      checkpointed: finalCheckpointed,
      checkpointedDelta,
      walBytes,
      truncateAttempted,
      truncated,
      truncateBusy,
    });
  } catch (err) {
    parentPort.postMessage({ type: 'error', message: String((err && err.message) || err) });
  }
}

function scheduleNext() {
  if (stopped) return;
  if (workerData.externalTimer) {
    timer = ++timerId;
    parentPort.postMessage({ type: 'schedule', delayMs: nextDelayMs(), timerId });
  } else {
    timer = setTimeout(onTimer, nextDelayMs());
  }
}

function onTimer() {
  timer = null;
  tick();
  scheduleNext();
}

scheduleNext();

parentPort.on('message', (msg) => {
  if (workerData.externalTimer && msg?.type === 'tick') {
    // A wake may have superseded a timer while its tick was in transit.
    if (msg.timerId === timer) onTimer();
    return;
  }
  if (msg && msg.type === 'wake') {
    consecutiveEmptyWalTicks = 0;
    if (!stopped && timer) {
      if (!workerData.externalTimer) clearTimeout(timer);
      timer = null;
      scheduleNext();
    }
    return;
  }
  if (msg && msg.type === 'stop') {
    stopped = true;
    if (timer) {
      if (!workerData.externalTimer) clearTimeout(timer);
      timer = null;
    }
    try { db.close(); } catch {}
    parentPort.postMessage({ type: 'stopped' });
    process.exit(0);
  }
});
`;

/**
 * Offloads SQLite WAL checkpointing to a background `worker_threads` thread.
 * Uses lightweight `PRAGMA wal_checkpoint(PASSIVE)` on routine ticks and escalates
 * to non-blocking `PRAGMA wal_checkpoint(TRUNCATE)` when `.db-wal` exceeds the size/frame
 * threshold or after an idle window with all frames checkpointed, preventing unbounded
 * WAL file growth without blocking active writers or readers.
 */
export class WalCheckpointer {
  private readonly dbPath: string;
  private readonly normalizedDbPath: string | null;
  private readonly intervalMs: number;
  private readonly idleMaxIntervalMs: number;
  private readonly busyTimeoutMs: number;
  private readonly truncateThresholdBytes: number;
  private readonly truncateThresholdFrames: number;
  private readonly hardCeilingBytes: number;
  private readonly hardCeilingFrames: number;
  private readonly journalSizeLimitBytes: number;
  private readonly idleTicksForTruncate: number;
  private readonly truncateBusyTimeoutMs: number;
  private readonly maxUncheckpointedFramesForTruncate: number;
  private readonly restartDelayMs: number;
  private readonly maxRestartDelayMs: number;
  private readonly onError?: (err: Error) => void;
  /** Optional scheduler for a controlled clock. Set before start. Returns a cancellation function. */
  setTimer?: (callback: () => void, delayMs: number) => () => void;
  private worker: Worker | null = null;
  private workerIdle = false;
  private stopPromise: Promise<void> | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private consecutiveUnexpectedExits = 0;
  private stats: WalCheckpointStats = {
    runs: 0,
    lastBusy: 0,
    lastLogPages: 0,
    lastCheckpointedPages: 0,
    totalCheckpointedPages: 0,
    lastWalBytes: 0,
    truncateRuns: 0,
    truncateSucceeded: 0,
    truncateBusy: 0,
    lastTruncateAt: null,
    errors: 0,
    restarts: 0,
  };

  constructor(dbPath: string, opts: WalCheckpointerOptions = {}) {
    assertRuntimeResource(dbPath, 'db', 'server');
    this.dbPath = dbPath;
    this.normalizedDbPath = normalizeWalDbPath(dbPath);
    this.intervalMs = opts.intervalMs ?? 1000;
    const defaultIdleMax = Math.max(
      this.intervalMs,
      Math.min(DEFAULT_WAL_IDLE_MAX_INTERVAL_MS, this.intervalMs * 30),
    );
    this.idleMaxIntervalMs = Math.max(
      this.intervalMs,
      sanitizeNonNegativeInt(opts.idleMaxIntervalMs, defaultIdleMax),
    );
    this.busyTimeoutMs = sanitizeNonNegativeInt(opts.busyTimeoutMs, 5000);
    this.truncateThresholdBytes = sanitizeNonNegativeInt(
      opts.truncateThresholdBytes,
      DEFAULT_WAL_TRUNCATE_THRESHOLD_BYTES,
    );
    this.truncateThresholdFrames = sanitizeNonNegativeInt(
      opts.truncateThresholdFrames,
      DEFAULT_WAL_TRUNCATE_THRESHOLD_FRAMES,
    );
    this.hardCeilingBytes = sanitizeNonNegativeInt(opts.hardCeilingBytes, DEFAULT_WAL_HARD_CEILING_BYTES);
    this.hardCeilingFrames = sanitizeNonNegativeInt(opts.hardCeilingFrames, DEFAULT_WAL_HARD_CEILING_FRAMES);
    this.journalSizeLimitBytes = sanitizeNonNegativeInt(
      opts.journalSizeLimitBytes,
      DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES,
    );
    this.idleTicksForTruncate = sanitizeNonNegativeInt(
      opts.idleTicksForTruncate,
      DEFAULT_WAL_IDLE_TICKS_FOR_TRUNCATE,
    );
    this.truncateBusyTimeoutMs = sanitizeNonNegativeInt(
      opts.truncateBusyTimeoutMs,
      DEFAULT_WAL_TRUNCATE_BUSY_TIMEOUT_MS,
    );
    this.maxUncheckpointedFramesForTruncate = sanitizeNonNegativeInt(
      opts.maxUncheckpointedFramesForTruncate,
      DEFAULT_WAL_TRUNCATE_MAX_UNCHECKPOINTED_FRAMES,
    );
    this.restartDelayMs = sanitizeNonNegativeInt(
      opts.restartDelayMs,
      DEFAULT_WAL_WORKER_RESTART_DELAY_MS,
    );
    this.maxRestartDelayMs = Math.max(
      this.restartDelayMs,
      sanitizeNonNegativeInt(opts.maxRestartDelayMs, DEFAULT_WAL_WORKER_MAX_RESTART_DELAY_MS),
    );
    this.onError = opts.onError;
  }

  start(): void {
    if (this.dbPath === ':memory:' || this.intervalMs <= 0) return;
    this.stopped = false;
    if (this.worker || this.restartTimer) return;
    this.spawnWorker();
  }

  private spawnWorker(): void {
    if (this.stopped || this.worker || this.dbPath === ':memory:' || this.intervalMs <= 0) return;
    let workerErrored = false;
    const setTimer = this.setTimer;
    let cancelTimer: (() => void) | undefined;
    const worker = new Worker(WORKER_SCRIPT, {
      eval: true,
      execArgv: [],
      workerData: {
        externalTimer: !!setTimer,
        dbPath: this.dbPath,
        intervalMs: this.intervalMs,
        idleMaxIntervalMs: this.idleMaxIntervalMs,
        busyTimeoutMs: this.busyTimeoutMs,
        truncateThresholdBytes: this.truncateThresholdBytes,
        truncateThresholdFrames: this.truncateThresholdFrames,
        hardCeilingBytes: this.hardCeilingBytes,
        hardCeilingFrames: this.hardCeilingFrames,
        journalSizeLimitBytes: this.journalSizeLimitBytes,
        idleTicksForTruncate: this.idleTicksForTruncate,
        truncateBusyTimeoutMs: this.truncateBusyTimeoutMs,
        maxUncheckpointedFramesForTruncate: this.maxUncheckpointedFramesForTruncate,
      },
    });
    this.clearIdle();
    worker.unref();
    worker.on('message', (msg: WorkerMessage) => {
      if (msg.type === 'schedule' && setTimer && msg.delayMs !== undefined) {
        if (this.worker !== worker || this.stopped) return;
        cancelTimer?.();
        cancelTimer = setTimer(() => {
          if (this.worker === worker && !this.stopped) worker.postMessage({ type: 'tick', timerId: msg.timerId });
        }, msg.delayMs);
      } else if (msg.type === 'idle') {
        if (this.worker === worker && !this.stopped) {
          this.markIdle();
        }
      } else if (msg.type === 'checkpoint') {
        this.clearIdle();
        this.consecutiveUnexpectedExits = 0;
        this.stats.runs += 1;
        this.stats.lastBusy = msg.busy ?? 0;
        this.stats.lastLogPages = msg.log ?? 0;
        this.stats.lastCheckpointedPages = msg.checkpointed ?? 0;
        this.stats.totalCheckpointedPages += msg.checkpointedDelta ?? msg.checkpointed ?? 0;
        this.stats.lastWalBytes = msg.walBytes ?? 0;
        if (msg.truncateAttempted) {
          this.stats.truncateRuns += 1;
        }
        if (msg.truncated) {
          this.stats.truncateSucceeded += 1;
          this.stats.lastTruncateAt = Date.now();
        }
        if (msg.truncateBusy) {
          this.stats.truncateBusy += 1;
        }
      } else if (msg.type === 'error') {
        this.stats.errors += 1;
        if (msg.message) {
          this.onError?.(new Error(`WAL checkpointer tick error: ${msg.message}`));
        }
      }
    });
    worker.on('error', (err: Error) => {
      workerErrored = true;
      this.stats.errors += 1;
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
    worker.on('exit', (code: number) => {
      cancelTimer?.();
      if (this.worker === worker) {
        this.worker = null;
        this.clearIdle();
      }
      if (this.stopped) return;
      if (!workerErrored) {
        this.stats.errors += 1;
        this.onError?.(new Error(`WAL checkpointer worker exited unexpectedly with code ${code}`));
      }
      if (this.restartDelayMs <= 0 || this.restartTimer) return;
      this.consecutiveUnexpectedExits += 1;
      const delay = Math.min(
        this.maxRestartDelayMs,
        this.restartDelayMs * Math.pow(2, Math.min(this.consecutiveUnexpectedExits - 1, 10)),
      );
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.stopped || this.worker) return;
        this.stats.restarts += 1;
        this.spawnWorker();
      }, delay);
      this.restartTimer.unref();
    });
    this.worker = worker;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearIdle();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stopPromise) return this.stopPromise;
    const worker = this.worker;
    this.worker = null;
    if (!worker) return;

    this.stopPromise = new Promise<void>((resolve) => {
      worker.ref();
      const timeout = setTimeout(() => {
        void worker.terminate().finally(() => resolve());
      }, 2000);

      worker.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      try {
        worker.postMessage({ type: 'stop' });
      } catch {
        clearTimeout(timeout);
        void worker.terminate().finally(() => resolve());
      }
    }).finally(() => {
      this.stopPromise = null;
    });

    await this.stopPromise;
  }

  private markIdle(): void {
    this.workerIdle = true;
    if (!this.normalizedDbPath) return;
    let set = idleCheckpointersByPath.get(this.normalizedDbPath);
    if (!set) {
      set = new Set();
      idleCheckpointersByPath.set(this.normalizedDbPath, set);
    }
    set.add(this);
  }

  private clearIdle(): void {
    this.workerIdle = false;
    if (!this.normalizedDbPath) return;
    const set = idleCheckpointersByPath.get(this.normalizedDbPath);
    if (!set) return;
    set.delete(this);
    if (set.size === 0) {
      idleCheckpointersByPath.delete(this.normalizedDbPath);
    }
  }

  /**
   * Wake an idle checkpointer worker back to its base `intervalMs` after new writes occur.
   * Zero-cost no-op when the worker is already active on the hot path.
   */
  notifyWrite(): void {
    if (!this.workerIdle || !this.worker || this.stopped) return;
    this.clearIdle();
    try {
      this.worker.postMessage({ type: 'wake' });
    } catch {
      // Ignore if worker is exiting
    }
  }

  getStats(): WalCheckpointStats {
    return { ...this.stats };
  }
}

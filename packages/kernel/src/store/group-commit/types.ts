export interface GroupCommitTx {
  onCommit(hook: () => void): void;
  onRollback?(hook: () => void): void;
}

export interface GroupCommitOptions {
  windowMs?: number;
  maxBatchSize?: number;
  /**
   * Soft wall-clock budget (ms) for a single synchronous SQLite transaction batch.
   * Once at least one op commits in the current batch and elapsed time reaches this budget,
   * remaining ops stay at the head of the queue (exact FIFO) and resume after yielding
   * to the Node.js event loop. Set <= 0 or Infinity to disable time slicing.
   * Defaults to 12ms.
   */
  maxBatchDurationMs?: number;
  onHookError?: (err: unknown) => void;
}

export interface GroupCommitMetrics {
  totalBatches: number;
  totalOps: number;
  totalCommitMs: number;
  avgBatchSize: number;
  maxBatchSize: number;
  lastBatchSize: number;
  fallbackRetries: number;
  timeSliceSplits: number;
  pendingOps: number;
}

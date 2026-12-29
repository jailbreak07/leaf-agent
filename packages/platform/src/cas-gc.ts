import { isProcessAlive } from './file-lock.ts';

// A slow upload/download can pause writes for longer than one HTTP timeout.
export const DEFAULT_CAS_STALE_TMP_GRACE_MS = 10 * 60_000;

/** CAS writers share shards across processes. Legacy files without a PID age out normally. */
export function hasLiveCasTmpWriter(fileName: string): boolean {
  const match = /\.tmp\.(\d+)\./.exec(fileName);
  if (!match) return false;
  const pid = Number(match[1]);
  return pid === process.pid || isProcessAlive(pid);
}

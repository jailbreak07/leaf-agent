import { createHash } from 'node:crypto';

// Supervisor numbers runners from 1. Prefer a stable slot, then its successor,
// then allow any runner. Kernel turn.acquire remains the only lock.
export function createRunnerAffinity(slot: number, size: number, pollMs: number) {
  if (!Number.isSafeInteger(size) || size < 2 || !Number.isSafeInteger(slot) || slot < 1 || slot > size) {
    return undefined;
  }
  const graceMs = Math.min(1000, Math.max(300, pollMs * 6));
  let deadlines = new Map<string, number>();

  // Measure continuous eligibility, not inbox age. Mail may already be old
  // when a long turn releases the actor. Forget absent actors on each scan.
  return function beginScan(now: number) {
    const previous = deadlines;
    deadlines = new Map();
    return function shouldDefer(actorId: string): boolean {
      let deadline = previous.get(actorId);
      if (deadline === undefined) {
        const owner = createHash('sha256').update(actorId).digest().readUInt32LE() % size + 1;
        if (owner === slot) return false;
        deadline = now + (slot === owner % size + 1 ? graceMs : 2 * graceMs);
      }
      deadlines.set(actorId, deadline);
      return now < deadline;
    };
  };
}

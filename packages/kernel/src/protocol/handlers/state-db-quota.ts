import { measureStateDbUsage, resolveStateDbMaxBytes } from '../../store/retention-gc.ts';
import { makeCodedError, type KernelHandlerContext } from './handler-context.ts';
import type { IssueUpdateInput } from '../types.ts';

function issueGrowth(ctx: KernelHandlerContext, issue: IssueUpdateInput): number {
  if (typeof issue.id !== 'string' || (issue.body === undefined && issue.title === undefined)) return 0;
  const prev = ctx.stmts.stmtSelectIssue.get(issue.id) as { body: string; title: string } | undefined;
  if (!prev) return 0;
  const delta = (next: unknown, old: string) =>
    typeof next === 'string' ? Buffer.byteLength(next) - Buffer.byteLength(old) : 0;
  return delta(issue.body, prev.body) + delta(issue.title, prev.title);
}

// Only external content writes opt in. Settlement, close, recovery and cleanup
// must still run when full, including their internal issue and inbox writes.
export function prepareContentWrite(
  ctx: KernelHandlerContext,
  input: { create: unknown } | { update: IssueUpdateInput },
): () => void {
  const maxBytes = resolveStateDbMaxBytes({ env: ctx.runtimeEnv });
  if (!maxBytes) return () => {};
  const newBytes = 'create' in input ? Buffer.byteLength(JSON.stringify(input.create) ?? '') : 0;
  // Free pages are reusable and WAL frames can overwrite already-counted pages.
  const liveBytes = () => {
    const { effectivePageBytes, physicalDbBytes } = measureStateDbUsage(ctx.db);
    return effectivePageBytes > 0 ? effectivePageBytes : physicalDbBytes;
  };
  const check = () => {
    const incomingBytes = 'update' in input ? issueGrowth(ctx, input.update) : newBytes;
    if (incomingBytes <= 0) return;
    let used = liveBytes();
    if (used + incomingBytes <= maxBytes) return;
    ctx.timers.pruneExpiredForContentWrite(Date.now());
    if (!ctx.db.isInTransaction) ctx.db.reclaimStateDbSpace();
    used = liveBytes();
    if (used + incomingBytes > maxBytes) {
      throw makeCodedError(
        'STATE_DB_QUOTA_EXCEEDED',
        `state.db quota exceeded (${used} used + ${incomingBytes} incoming > ${maxBytes} bytes). Free history space or increase LEAF_STATE_DB_MAX_BYTES.`,
        { used, incomingBytes, maxBytes },
      );
    }
  };
  // Reclaim before BEGIN (and before creating any note blob), then check
  // again inside the serialized write to account for earlier queued edits.
  check();
  return check;
}

// Shared runtime context, prepared cascade statements, and transactional cleanup helpers
// used across all Kernel RetentionGc layers.

import type { StatementSync } from 'node:sqlite';
import type { KernelDb } from '../db.ts';
import {
  prepareRetentionGcStatements,
  resolveRetentionGcOptions,
  type ResolvedRetentionGcOptions,
  type RetentionGcOptions,
  type RetentionGcStatements,
} from '../retention-gc-config.ts';

// Released leases can arrive much faster than the other ledgers. Yield the
// writer between batches and limit synchronous admission to a single batch.
export const RELEASED_ATTEMPTS_BATCH_LIMIT = 2_000;
export const RELEASED_ATTEMPTS_BATCHES_PER_CYCLE = 32;

export interface RetentionGcContext {
  readonly db: KernelDb;
  readonly opts: ResolvedRetentionGcOptions;
  readonly stmts: RetentionGcStatements;
  readonly stmtDeleteConsumedInboxReturning: StatementSync;
  readonly stmtDeleteActorDrainedInboxReturning: StatementSync;
  readonly stmtDeleteDeliverablesForInboxSeqs: StatementSync | null;
  readonly stmtDeleteIssueCloseEventsForInboxSeqs: StatementSync | null;
}

export function createRetentionGcContext(db: KernelDb, opts: RetentionGcOptions = {}): RetentionGcContext {
  const resolvedOpts = resolveRetentionGcOptions(opts);
  const stmts = prepareRetentionGcStatements(db);
  const appendReturningSeq = (stmt: StatementSync): StatementSync => {
    const sql = stmt.sourceSQL.trim().replace(/;+$/, '');
    return db.raw.prepare(/\bRETURNING\b/i.test(sql) ? sql : `${sql} RETURNING seq`);
  };
  const tableExists = (name: string): boolean =>
    Boolean(db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name));
  const stmtDeleteConsumedInboxReturning = appendReturningSeq(stmts.stmtDeleteConsumedInbox);
  const stmtDeleteActorDrainedInboxReturning = appendReturningSeq(stmts.stmtDeleteActorDrainedInbox);
  const stmtDeleteDeliverablesForInboxSeqs = tableExists('deliverables')
    ? db.raw.prepare(`
        DELETE FROM deliverables
        WHERE message_id IN (SELECT 'inbox:' || CAST(value AS TEXT) FROM json_each(?))
           OR (source_kind = 'inbox' AND source_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
      `)
    : null;
  const stmtDeleteIssueCloseEventsForInboxSeqs = tableExists('issue_close_events')
    ? db.raw.prepare(`
        DELETE FROM issue_close_events
        WHERE inbox_seq IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
      `)
    : null;

  return {
    db,
    opts: resolvedOpts,
    stmts,
    stmtDeleteConsumedInboxReturning,
    stmtDeleteActorDrainedInboxReturning,
    stmtDeleteDeliverablesForInboxSeqs,
    stmtDeleteIssueCloseEventsForInboxSeqs,
  };
}

export function cleanupOrphanInboxRefsInTx(
  ctx: RetentionGcContext,
  deletedRows: ReadonlyArray<{ seq?: number }>,
): void {
  if (deletedRows.length === 0) return;
  const seqs: number[] = [];
  for (const row of deletedRows) {
    const seq = Number(row.seq);
    if (Number.isSafeInteger(seq)) seqs.push(seq);
  }
  if (seqs.length === 0) return;
  const seqsJson = JSON.stringify(seqs);
  ctx.stmtDeleteDeliverablesForInboxSeqs?.run(seqsJson, seqsJson);
  ctx.stmtDeleteIssueCloseEventsForInboxSeqs?.run(seqsJson);
}

export function cleanupDeletedWorkerMessagesInTx(
  ctx: RetentionGcContext,
  deletedMsgs: ReadonlyArray<{ id?: string; trace_id?: string | null }>,
): Array<{ trace_id: string }> {
  if (deletedMsgs.length === 0) return [];
  const messageIds: string[] = [];
  const traceRows: Array<{ trace_id: string }> = [];
  const seenTraceIds = new Set<string>();
  for (const row of deletedMsgs) {
    if (typeof row.id === 'string' && row.id.length > 0) {
      messageIds.push(row.id);
      const stepsTraceId = `steps:${row.id}`;
      if (!seenTraceIds.has(stepsTraceId)) {
        seenTraceIds.add(stepsTraceId);
        traceRows.push({ trace_id: stepsTraceId });
      }
    }
    if (typeof row.trace_id === 'string' && row.trace_id.length > 0 && !seenTraceIds.has(row.trace_id)) {
      seenTraceIds.add(row.trace_id);
      traceRows.push({ trace_id: row.trace_id });
    }
  }
  if (messageIds.length > 0 && ctx.stmts.stmtDeleteMessageSearchEdges) {
    const idsJson = JSON.stringify(messageIds);
    ctx.stmts.stmtDeleteMessageSearchEdges.run(idsJson, idsJson);
  }
  return traceRows;
}

export function unpinTracesInTx(
  ctx: RetentionGcContext,
  traceRows: ReadonlyArray<{ trace_id: string }>,
): void {
  for (const tr of traceRows) {
    ctx.stmts.stmtUnpinTraceIfUnreferenced.run(
      ctx.opts.traceRetentionMs,
      tr.trace_id,
      tr.trace_id,
      tr.trace_id,
    );
  }
}

export function pruneWithStmt(
  stmt: { run: (...args: number[]) => { changes?: number | bigint } } | null | undefined,
  retentionMs: number,
  batchLimit: number,
  now: number,
): { pruned: number } {
  if (!stmt) return { pruned: 0 };
  return { pruned: Number(stmt.run(now - retentionMs, batchLimit).changes ?? 0) };
}

export function getAttemptPolicy(ctx: RetentionGcContext, scope: 'released' | 'other') {
  return scope === 'released'
    ? {
        statements: ctx.stmts.releasedAttempts,
        retentionMs: ctx.opts.releasedTurnAttemptsRetentionMs,
        limit: RELEASED_ATTEMPTS_BATCH_LIMIT,
        batches: RELEASED_ATTEMPTS_BATCHES_PER_CYCLE,
      }
    : {
        statements: ctx.stmts.otherAttempts,
        retentionMs: ctx.opts.ledgerRetentionMs,
        limit: ctx.opts.ledgerBatchLimit,
        batches: ctx.opts.ledgerMaxBatchesPerCycle,
      };
}

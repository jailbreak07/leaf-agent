import { createHash, randomUUID } from 'node:crypto';
import { MESSAGE_SPEND_SQL, validApiSpendUsage, type ApiSpendUsage } from '../../../../store/src/index.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { BoundarySpendAccountingItem } from '../types.ts';
import { makeInvalidParams } from './handler-context.ts';

// Keep the same turn/step lookup for late reconciliation without retaining
// message IDs, reply text or arbitrary metadata in the permanent ledger.
function deletedReplyPrefix(actor: string, turn: string) {
  return 'deleted-reply:' + createHash('sha256').update(JSON.stringify([actor, turn])).digest('hex') + ':';
}

export function preserveMessageSpend(db: DatabaseSync, id: string) {
  const row = db.prepare(`SELECT actor_id, turn_id, kind, cost_cents, created_at FROM messages_meta
    WHERE id=? AND kind IN ('assistant','delegate') AND cost_cents > 0 AND ${MESSAGE_SPEND_SQL}`).get(id);
  if (!row) return;
  const actor = String(row.actor_id);
  const step = /:a(\d+)$/i.exec(id)?.[1] ?? '';
  const prefix = row.kind === 'assistant' && typeof row.turn_id === 'string'
    ? deletedReplyPrefix(actor, row.turn_id) + step + ':' : 'deleted-message:';
  // Already debited in whole cents. Carry forward the actor's fractional balance unchanged.
  db.prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
    VALUES (?, ?, ? * 1000000, ?, coalesce((SELECT remainder FROM api_spend
      WHERE actor_id=? ORDER BY rowid DESC LIMIT 1), 0), ?, '{"billingMode":"billed"}')`)
    .run(prefix + randomUUID(), actor, row.cost_cents!, row.cost_cents!, actor, row.created_at!);
}

// A pre-upgrade checkpoint may already have been included in the assistant
// reply for this step. That reply can aggregate several calls, so do not add
// the old accounting table wholesale or infer duplicates by matching amounts.
function legacyCheckpoint(db: DatabaseSync, actor: string, id: string) {
  const checkpoint = db.prepare(`SELECT turn_id, created_at FROM provider_spend_accounting
    WHERE accounting_id = ? AND actor_id = ?`).get(id, actor);
  if (!checkpoint) return undefined;
  const step = /:s(\d+):(?:call\d+|cmp\d+:c\d+)$/.exec(id)?.[1];
  const reply = db.prepare(`SELECT 1 FROM messages_meta WHERE actor_id = ? AND turn_id = ?
    AND kind = 'assistant' AND id LIKE ? LIMIT 1`).get(actor, checkpoint.turn_id, step ? `%:a${step}` : '%');
  const covered = reply || db.prepare('SELECT 1 FROM api_spend WHERE accounting_id GLOB ? LIMIT 1')
    .get(deletedReplyPrefix(actor, String(checkpoint.turn_id)) + (step ? step + ':*' : '*'));
  return { covered: Boolean(covered), at: Number(checkpoint.created_at) };
}

function validTime(time: number | undefined, now: number): time is number {
  return typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time <= now;
}

// Called in the same write transaction as the provider checkpoint and actor debit.
// The balance stays within half a cent, even after replay-cache GC or a restart.
export function recordApiSpend(
  db: DatabaseSync, actor: string, item: BoundarySpendAccountingItem, now: number,
  inputTokens: number, outputTokens: number, recordedAt?: number,
) {
  const id = item.accountingId.trim();
  const legacy = item.apiUsage === undefined;
  const checkpoint = legacy ? legacyCheckpoint(db, actor, id) : undefined;
  const usage: ApiSpendUsage = item.apiUsage ?? {
    costMicrocents: item.costCents * 1e6, model: 'unknown', cacheReadTokens: 0, cacheWriteTokens: 0,
  };
  if (!validApiSpendUsage(usage, item.costCents)) {
    throw makeInvalidParams('Invalid API spend item');
  }
  if (checkpoint?.covered) return { cents: item.costCents, replay: true };
  const { costMicrocents, model, issueId, cacheReadTokens, cacheWriteTokens } = usage;
  const meta = JSON.stringify({
    model, issueId,
    billingMode: usage.localFree ? 'local_free' : usage.subscriptionEstimatedCents !== undefined ? 'subscription_estimated' : 'billed',
    subscriptionEstimatedCents: usage.subscriptionEstimatedCents,
    ...(usage.pricingUnknown ? { pricingUnknown: true } : {}),
    inputTokens, outputTokens,
    cacheReadTokens, cacheWriteTokens, inputTokensIncludesCache: usage.inputTokensIncludesCache ?? true,
  });
  const existing = db.prepare('SELECT actor_id, cost_microcents, cost_cents, meta FROM api_spend WHERE accounting_id = ?').get(id);
  if (existing) {
    if (existing.actor_id !== actor || existing.cost_microcents !== costMicrocents || existing.meta !== meta) {
      throw Object.assign(new Error(`Conflicting API spend for ${id}`), { code: 'ACCOUNTING_ID_CONFLICT' });
    }
    return { cents: Number(existing.cost_cents), replay: true };
  }
  // The first successful write fixes the date. An invalid or future clock
  // value must never hide a charge from all budget windows.
  const at = checkpoint?.at ?? item.apiUsage?.occurredAt;
  const createdAt = validTime(at, now) ? at : validTime(recordedAt, now) ? recordedAt : now;
  const last = db.prepare('SELECT remainder FROM api_spend WHERE actor_id = ? ORDER BY rowid DESC LIMIT 1').get(actor);
  const balance = Number(last?.remainder ?? 0) + costMicrocents;
  const cents = Math.floor((balance + 500000) / 1e6);
  db.prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, actor, costMicrocents, cents, balance - cents * 1e6, createdAt, meta);
  return { cents, replay: Boolean(checkpoint) };
}

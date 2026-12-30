import { createProviderSpendSupersessionLookup } from '../../../../store/src/index.ts';
import { PRUNABLE_INBOX_WHERE } from '../schema.ts';
import type { KernelDb } from '../db.ts';
import { prepareWorkerStatements } from './worker-statements.ts';

export type RetentionGcStatements = ReturnType<typeof prepareRetentionGcStatements>;

export function prepareRetentionGcStatements(db: KernelDb) {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS kernel_meta (
      key TEXT PRIMARY KEY,
      val TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  // Retention deletes worker rows physically. Preserve their project and
  // lifetime debit before the DELETE so historical ledger rows remain
  // attributable after the actor is gone.
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS actor_spend_tombstones (
      actor_id TEXT PRIMARY KEY,
      project_id TEXT,
      spent_cents INTEGER NOT NULL CHECK(spent_cents >= 0),
      deleted_at INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS actors_capture_spend_tombstone
    BEFORE DELETE ON actors
    WHEN OLD.kind = 'worker'
    BEGIN
      INSERT INTO actor_spend_tombstones(actor_id, project_id, spent_cents, deleted_at)
      VALUES (OLD.id, OLD.project_id, MAX(0, OLD.spent_cents), CAST(strftime('%s','now') AS INTEGER) * 1000)
      ON CONFLICT(actor_id) DO UPDATE SET
        project_id = excluded.project_id,
        spent_cents = excluded.spent_cents,
        deleted_at = excluded.deleted_at;
    END;
  `);

  const tableExists = (name: string): boolean =>
    Boolean(
      db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name),
    );
  const hasTurnAttemptsTable = tableExists('turn_attempts');
  const hasTurnAttemptInboxTable = tableExists('turn_attempt_inbox');
  const protectRunningTakes = tableExists('turn_attempt_takes')
    ? `AND NOT EXISTS (
        SELECT 1 FROM turn_attempts a JOIN turn_attempt_takes t USING (actor_id, attempt_id)
        WHERE a.actor_id = inbox.target_actor_id AND a.status = 'running' AND t.inbox_seq = inbox.seq
      )` : '';
  const hasReleaseTurnOutcomesTable = tableExists('release_turn_outcomes');
  const hasProviderSpendAccountingTable = tableExists('provider_spend_accounting');
  const hasApiSpendTable = tableExists('api_spend');
  const hasSearchEdgesTable = tableExists('search_edges');
  const hasWorktreeLeasesTable = tableExists('worktree_leases');
  const hasNodePairingTokensTable = tableExists('node_pairing_tokens');

  // Keep the settled_at range directly searchable by idx_turn_attempts_settled_gc
  // for both TTLs. The highest epoch seeds the scheduler after restart.
  const prepareAttemptPrune = (condition: string) => {
    if (!hasTurnAttemptsTable) return null;
    const candidates = `SELECT ta.actor_id, ta.attempt_id FROM turn_attempts ta
      WHERE ta.status != 'running' AND ta.settled_at IS NOT NULL AND ta.settled_at < ?
        AND ${condition}
        AND ta.lease_epoch < (SELECT COALESCE(MAX(lease_epoch), 0) FROM turn_attempts)
        ${hasTurnAttemptInboxTable ? `AND NOT EXISTS (
          SELECT 1 FROM turn_attempt_inbox tai JOIN inbox ib ON ib.seq = tai.inbox_seq
          WHERE tai.actor_id = ta.actor_id AND tai.attempt_id = ta.attempt_id AND ib.drained_at IS NULL
        )` : ''}
      ORDER BY ta.settled_at, ta.lease_epoch`;
    // Both turn_attempt_inbox and turn_attempt_takes cascade on the composite key.
    return {
      probe: db.raw.prepare(`${candidates} LIMIT 1`),
      prune: db.raw.prepare(`DELETE FROM turn_attempts WHERE (actor_id, attempt_id) IN (${candidates} LIMIT ?)`),
    };
  };
  const released = "ta.status = 'released' AND ta.had_progress = 0";
  const stmtHasOldReleaseTurnOutcomes = hasReleaseTurnOutcomesTable
    ? db.raw.prepare(`SELECT 1 AS ok FROM release_turn_outcomes WHERE settled_at < ? LIMIT 1`)
    : null;
  const stmtDeleteOldReleaseTurnOutcomes = hasReleaseTurnOutcomesTable
    ? db.raw.prepare(`
        DELETE FROM release_turn_outcomes
        WHERE id IN (
          SELECT id FROM release_turn_outcomes
          WHERE settled_at < ?
          ORDER BY settled_at ASC LIMIT ?
        )
      `)
    : null;
  const stmtHasOldProviderSpendAccounting = hasProviderSpendAccountingTable
    ? db.raw.prepare(`SELECT 1 AS ok FROM provider_spend_accounting WHERE created_at < ? LIMIT 1`)
    : null;
  const hasProviderInputTokens =
    hasProviderSpendAccountingTable &&
    (db.raw.prepare(`PRAGMA table_info(provider_spend_accounting)`).all() as Array<{ name?: string }>).some(
      (c) => c.name === 'input_tokens',
    );
  const hasProviderOutputTokens =
    hasProviderSpendAccountingTable &&
    (db.raw.prepare(`PRAGMA table_info(provider_spend_accounting)`).all() as Array<{ name?: string }>).some(
      (c) => c.name === 'output_tokens',
    );
  const hasApiSpendMicrocents =
    hasApiSpendTable &&
    (db.raw.prepare(`PRAGMA table_info(api_spend)`).all() as Array<{ name?: string }>).some(
      (c) => c.name === 'cost_microcents',
    );
  const stmtSelectOldProviderSpendAccounting = hasProviderSpendAccountingTable
    ? db.raw.prepare(
        hasTurnAttemptsTable
          ? `SELECT p.accounting_id, p.actor_id, p.turn_id, p.cost_cents,
                    ${hasProviderInputTokens ? 'p.input_tokens' : '0 AS input_tokens'},
                    ${hasProviderOutputTokens ? 'p.output_tokens' : '0 AS output_tokens'},
                    p.created_at
             FROM provider_spend_accounting p
             WHERE p.created_at < ?
               AND NOT EXISTS (
                 SELECT 1 FROM turn_attempts ta
                 WHERE ta.actor_id = p.actor_id
                   AND ta.turn_id = p.turn_id
                   AND ta.status = 'running'
               )
             ORDER BY p.created_at ASC LIMIT ?`
          : `SELECT p.accounting_id, p.actor_id, p.turn_id, p.cost_cents,
                    ${hasProviderInputTokens ? 'p.input_tokens' : '0 AS input_tokens'},
                    ${hasProviderOutputTokens ? 'p.output_tokens' : '0 AS output_tokens'},
                    p.created_at
             FROM provider_spend_accounting p
             WHERE p.created_at < ?
             ORDER BY p.created_at ASC LIMIT ?`,
      )
    : null;
  const stmtHasApiSpendByAccountingId = hasApiSpendMicrocents
    ? db.raw.prepare(`SELECT 1 AS ok FROM api_spend WHERE accounting_id = ? LIMIT 1`)
    : null;
  const stmtArchiveProviderSpendToApiSpend = hasApiSpendMicrocents
    ? db.raw.prepare(`
        INSERT OR IGNORE INTO api_spend (
          accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta
        ) VALUES (
          ?, ?, ?, ?,
          COALESCE((SELECT remainder FROM api_spend WHERE actor_id = ? ORDER BY rowid DESC LIMIT 1), 0),
          ?, ?
        )
      `)
    : null;
  const stmtDeleteProviderSpendAccountingById = hasProviderSpendAccountingTable
    ? db.raw.prepare(`DELETE FROM provider_spend_accounting WHERE accounting_id = ?`)
    : null;
  const providerSpendSupersession = hasProviderSpendAccountingTable
    ? createProviderSpendSupersessionLookup(db.raw)
    : null;

  const stmtHasOldWorktreeLeases = hasWorktreeLeasesTable
    ? db.raw.prepare(`
        SELECT 1 AS ok FROM worktree_leases
        WHERE status IN ('released', 'expired')
          AND COALESCE(released_at, expires_at) < ?
        LIMIT 1
      `)
    : null;
  const stmtDeleteOldWorktreeLeases = hasWorktreeLeasesTable
    ? db.raw.prepare(`
        DELETE FROM worktree_leases
        WHERE lease_id IN (
          SELECT lease_id FROM worktree_leases
          WHERE status IN ('released', 'expired')
            AND COALESCE(released_at, expires_at) < ?
          ORDER BY COALESCE(released_at, expires_at) ASC LIMIT ?
        )
      `)
    : null;
  const stmtHasOldNodePairingTokens = hasNodePairingTokensTable
    ? db.raw.prepare(`SELECT 1 AS ok FROM node_pairing_tokens WHERE expires_at < ? LIMIT 1`)
    : null;
  const stmtDeleteOldNodePairingTokens = hasNodePairingTokensTable
    ? db.raw.prepare(`
        DELETE FROM node_pairing_tokens
        WHERE pair_id IN (
          SELECT pair_id FROM node_pairing_tokens
          WHERE expires_at < ?
          ORDER BY expires_at ASC LIMIT ?
        )
      `)
    : null;

  const hasOwnerRequestsTable = Boolean(
    db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'owner_requests' LIMIT 1`).get(),
  );
  const openOwnerRequestProtectionSql = hasOwnerRequestsTable
    ? `AND NOT EXISTS (
            SELECT 1 FROM owner_requests r
            WHERE r.inbox_seq = inbox.seq
              AND r.resolved_at IS NULL
          )`
    : '';
  // Each cmid: row is a permanent delivery receipt, including every member
  // of a fan-out. Ordinary --key rows only supersede pending messages.
  const prunableInbox = `${PRUNABLE_INBOX_WHERE} AND (dedup_key IS NULL OR dedup_key NOT GLOB 'cmid:*')`;

  return {
    stmtGetMeta: db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`),
    stmtUpsertMeta: db.raw.prepare(`
      INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at
    `),
    stmtDeleteMeta: db.raw.prepare(`DELETE FROM kernel_meta WHERE key = ?`),
    stmtCountSyncActions: db.raw.prepare(`SELECT COUNT(*) AS cnt FROM sync_actions`),
    // `+ 0` disables SQLite's rowid MIN() full-table-prefix scan so planner uses covering index idx_sync_actions_ts(ts).
    stmtMinSeqAtOrAfterTs: db.raw.prepare(`SELECT MIN(seq + 0) AS min_seq FROM sync_actions WHERE ts >= ?`),
    stmtMaxSyncSeq: db.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions`),
    stmtKeepFromSeq: db.raw.prepare(`SELECT seq FROM sync_actions ORDER BY seq DESC LIMIT 1 OFFSET ?`),
    stmtSelectSyncPruneBatch: db.raw.prepare(`
      SELECT MAX(seq) AS max_seq, COUNT(*) AS cnt
      FROM (SELECT seq FROM sync_actions WHERE seq < ? ORDER BY seq ASC LIMIT ?)
    `),
    stmtDeleteSyncUpTo: db.raw.prepare(`DELETE FROM sync_actions WHERE seq <= ?`),
    // F09 & F17: Exempt `issue.closed` timeline events AND any inbox row referenced by an
    // unresolved `owner_requests` row so GC never deletes close history or turns unanswered asks obsolete.
    stmtDeleteConsumedInbox: db.raw.prepare(`
      DELETE FROM inbox
      WHERE seq IN (
        SELECT seq FROM inbox INDEXED BY idx_inbox_gc_due
        WHERE drained_at IS NOT NULL AND drained_at < ?
          AND ${prunableInbox}
          ${openOwnerRequestProtectionSql}
          ${protectRunningTakes}
          AND NOT EXISTS (
            SELECT 1 FROM view_entries v WHERE v.active = 1
              AND v.entry_id = 'inbox:' || inbox.target_actor_id || ':' || inbox.seq
          )
        ORDER BY drained_at, seq LIMIT ?
      )
    `),
    stmtDeleteExpiredBoundaryBatches: db.raw.prepare(`
      DELETE FROM boundary_batches
      WHERE rowid IN (
        SELECT b.rowid FROM boundary_batches b
        WHERE b.committed_at < ?
          AND EXISTS (
            SELECT 1 FROM boundary_batches newer
            WHERE newer.actor_id = b.actor_id AND newer.committed_at >= b.committed_at
              AND (newer.committed_at > b.committed_at OR (newer.committed_at = b.committed_at AND newer.rowid > b.rowid))
          )
        ORDER BY b.committed_at ASC, b.rowid ASC LIMIT ?
      )
    `),
    stmtDeleteInactiveViewEntries: db.raw.prepare(`
      DELETE FROM view_entries
      WHERE id IN (SELECT id FROM view_entries WHERE active = 0 AND updated_at < ? ORDER BY updated_at ASC, id ASC LIMIT ?)
        AND active = 0
    `),
    ...prepareWorkerStatements(db, {
      hasProviderSpendAccountingTable,
      hasApiSpendTable,
      hasSearchEdgesTable,
      prunableInbox,
    }),
    stmtAnalyzeAttemptInbox: hasTurnAttemptInboxTable ? db.raw.prepare('ANALYZE turn_attempt_inbox') : null,
    releasedAttempts: prepareAttemptPrune(released),
    otherAttempts: prepareAttemptPrune(`NOT (${released})`),
    stmtHasOldReleaseTurnOutcomes,
    stmtDeleteOldReleaseTurnOutcomes,
    stmtHasOldProviderSpendAccounting,
    stmtSelectOldProviderSpendAccounting,
    stmtHasApiSpendByAccountingId,
    stmtArchiveProviderSpendToApiSpend,
    stmtDeleteProviderSpendAccountingById,
    providerSpendSupersession,
    stmtHasOldSettledActorWaits: db.raw.prepare(`
      SELECT 1 AS ok FROM actor_waits
      WHERE status IN ('fired', 'cancelled')
        AND COALESCE(fired_at, created_at) < ?
      LIMIT 1
    `),
    stmtDeleteOldSettledActorWaits: db.raw.prepare(`
      DELETE FROM actor_waits
      WHERE id IN (
        SELECT id FROM actor_waits
        WHERE status IN ('fired', 'cancelled')
          AND COALESCE(fired_at, created_at) < ?
        ORDER BY COALESCE(fired_at, created_at) ASC LIMIT ?
      )
    `),
    stmtHasOldWorktreeLeases,
    stmtDeleteOldWorktreeLeases,
    stmtHasOldNodePairingTokens,
    stmtDeleteOldNodePairingTokens,
  };
}

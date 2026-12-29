import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { turnBillingMode } from '../../platform/src/index.ts';
import {
  budgetBlock,
  budgetLimits,
  getWorkspaceBudgetInFlightCents,
  releaseWorkspaceBudgetReservation,
  reserveWorkspaceBudget,
  workspaceBudget,
  workspaceBudgetBlockDetail,
} from '../src/workspace-budget.ts';

const MINIMAL_SPEND_DDL = `
  CREATE TABLE messages_meta(kind TEXT, cost_cents INTEGER, created_at INTEGER, meta TEXT DEFAULT '{}');
  CREATE TABLE api_spend(cost_microcents INTEGER, created_at INTEGER);
`;

it('skips the spend query without a valid cap and checks both periods independently', () => {
  const db = new DatabaseSync(':memory:');
  try {
    // No schema yet. A spend query would throw.
    assert.equal(budgetBlock(db, {}), null);
    assert.equal(budgetBlock(db, { dailyBudgetCents: null, monthlyBudgetCents: null }), null);
    assert.equal(budgetBlock(db, { dailyBudgetCents: -1, monthlyBudgetCents: '1' }), null);
    db.exec(MINIMAL_SPEND_DDL);
    const add = db.prepare('INSERT INTO messages_meta(kind, cost_cents, created_at) VALUES (?, ?, ?)');
    add.run('assistant', 4, Date.now());
    add.run('delegate', 6, Date.now());
    const settings = { dailyBudgetCents: 10, monthlyBudgetCents: 10 };
    assert.match(budgetBlock(db, settings)!, /每日/);
    assert.match(budgetBlock(db, { ...settings, dailyBudgetCents: 11 })!, /每月/);
    assert.equal(budgetBlock(db, { dailyBudgetCents: 11, monthlyBudgetCents: null }), null);
  } finally {
    db.close();
  }
});

it('4 exempts subscription CLIs (agy/gemini-cli/kimi/devin/opencode/pi) when API budget is exhausted', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(MINIMAL_SPEND_DDL);
    db.prepare('INSERT INTO messages_meta(kind, cost_cents, created_at) VALUES (?, ?, ?)').run('assistant', 25, Date.now());
    const settings = { dailyBudgetCents: 10 };

    for (const cli of ['agy-cli', 'gemini-cli', 'kimi', 'devin', 'opencode', 'pi']) {
      assert.equal(
        budgetBlock(db, settings, turnBillingMode(cli, {})),
        null,
        `${cli} without API key must bypass API budget block`,
      );
    }

    assert.match(budgetBlock(db, settings, turnBillingMode('agy-cli', { GEMINI_API_KEY: 'AI' + 'za-key' }))!, /每日/);
    assert.match(budgetBlock(db, settings, turnBillingMode('kimi', { KIMI_API_KEY: 'sk-kimi' }))!, /每日/);
    assert.match(budgetBlock(db, settings, turnBillingMode('devin', { DEVIN_API_KEY: 'devin-key' }))!, /每日/);
    assert.match(budgetBlock(db, settings, turnBillingMode('opencode', { OPENCODE_API_KEY: 'oc-key' }))!, /每日/);
    assert.match(budgetBlock(db, settings, turnBillingMode('pi', { OPENAI_API_KEY: 'sk-openai' }))!, /每日/);
    assert.match(budgetBlock(db, settings, turnBillingMode('gemini/gemini-2.5-pro', {}))!, /每日/);
  } finally {
    db.close();
  }
});

it('5 prevents concurrent in-flight API turns from bypassing daily/monthly caps and releases cleanly', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(MINIMAL_SPEND_DDL);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    db.prepare('INSERT INTO messages_meta(kind, cost_cents, created_at) VALUES (?, ?, ?)').run('assistant', 60, now);
    const settings = { dailyBudgetCents: 100, monthlyBudgetCents: 110 };

    // First concurrent turn reserves 25c (effective daily = 85 <= 100).
    const r1 = reserveWorkspaceBudget(db, settings, {
      reservationId: 'turn-1',
      reserveCents: 25,
      billingMode: 'billed',
      actorId: 'w1',
      now,
    });
    assert.equal(r1.ok, true);
    if (r1.ok) {
      assert.equal(r1.reservedCents, 25);
      assert.equal(r1.inFlightCents, 25);
    }

    // Re-reserving the same reservationId is idempotent and does not double-count.
    const r1Dup = reserveWorkspaceBudget(db, settings, {
      reservationId: 'turn-1',
      reserveCents: 25,
      billingMode: 'billed',
      actorId: 'w1',
      now,
    });
    assert.equal(r1Dup.ok, true);
    assert.equal(getWorkspaceBudgetInFlightCents(db, now), 25);

    // Second concurrent turn requesting 25c would push effective daily to 110 > 100 -> blocked.
    const r2 = reserveWorkspaceBudget(db, settings, {
      reservationId: 'turn-2',
      reserveCents: 25,
      billingMode: 'billed',
      actorId: 'w2',
      now,
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) {
      assert.equal(r2.detail.period, 'daily');
      assert.equal(r2.detail.inFlightCents, 25);
      assert.match(r2.detail.reason, /每日/);
    }

    // A smaller concurrent turn (15c) fits inside remaining 15c headroom -> allowed, filling to 100.
    const r3 = reserveWorkspaceBudget(db, settings, {
      reservationId: 'turn-3',
      reserveCents: 15,
      billingMode: 'billed',
      actorId: 'w3',
      now,
    });
    assert.equal(r3.ok, true);
    assert.equal(getWorkspaceBudgetInFlightCents(db, now), 40);

    // Now committed (60) + inFlight (40) == 100 -> budgetBlock & workspaceBudget reflect exceeded!
    const snap = workspaceBudget(db, budgetLimits(settings), now);
    assert.equal(snap.daily.spentCents, 60);
    assert.equal(snap.daily.inFlightCents, 40);
    assert.equal(snap.daily.effectiveCents, 100);
    assert.equal(snap.daily.exceeded, true);
    assert.match(budgetBlock(db, settings, 'billed', now)!, /每日/);
    const detail = workspaceBudgetBlockDetail(db, settings, 'billed', now);
    assert.equal(detail?.inFlightCents, 40);

    // Local-free and subscription-estimated turns still bypass the API budget reservation.
    const localRes = reserveWorkspaceBudget(db, settings, {
      reservationId: 'turn-local',
      reserveCents: 25,
      billingMode: 'local_free',
      now,
    });
    assert.equal(localRes.ok, true);
    if (localRes.ok) assert.equal(localRes.reservedCents, 0);

    // Releasing reservations restores headroom.
    assert.equal(releaseWorkspaceBudgetReservation(db, 'turn-1'), true);
    assert.equal(releaseWorkspaceBudgetReservation(db, 'turn-3'), true);
    assert.equal(getWorkspaceBudgetInFlightCents(db, now), 0);
    assert.equal(budgetBlock(db, settings, 'billed', now), null);
  } finally {
    db.close();
  }
});

it('5 clamps first reservation on small caps, blocks concurrent second turn, and prunes expired TTLs', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(MINIMAL_SPEND_DDL);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const settings = { dailyBudgetCents: 10 };

    // First turn with cap=10 and reserveCents=25 is allowed and clamps reservation to 10.
    const first = reserveWorkspaceBudget(db, settings, {
      reservationId: 'small-1',
      reserveCents: 25,
      billingMode: 'billed',
      now,
      ttlMs: 5_000,
    });
    assert.equal(first.ok, true);
    if (first.ok) assert.equal(first.reservedCents, 10);

    // Concurrent second turn is blocked because 0 + 10 >= 10.
    const second = reserveWorkspaceBudget(db, settings, {
      reservationId: 'small-2',
      reserveCents: 25,
      billingMode: 'billed',
      now: now + 1_000,
    });
    assert.equal(second.ok, false);

    // After TTL expiry, stale reservation is pruned automatically so workspace never deadlocks.
    const afterExpiry = reserveWorkspaceBudget(db, settings, {
      reservationId: 'small-3',
      reserveCents: 25,
      billingMode: 'billed',
      now: now + 6_000,
    });
    assert.equal(afterExpiry.ok, true);
  } finally {
    db.close();
  }
});

it('5 shares in-flight reservations across handles to the same SQLite file while isolating:memory: DBs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r65-budget-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const db1 = new DatabaseSync(dbPath);
  const db2 = new DatabaseSync(dbPath);
  const memDb = new DatabaseSync(':memory:');
  try {
    db1.exec(MINIMAL_SPEND_DDL);
    memDb.exec(MINIMAL_SPEND_DDL);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const settings = { dailyBudgetCents: 20 };

    const r1 = reserveWorkspaceBudget(db1, settings, {
      reservationId: 'shared-1',
      reserveCents: 20,
      billingMode: 'billed',
      now,
    });
    assert.equal(r1.ok, true);
    // Second handle to the same file sees the reservation immediately.
    assert.equal(getWorkspaceBudgetInFlightCents(db2, now), 20);
    assert.match(budgetBlock(db2, settings, 'billed', now)!, /每日/);
    // Unrelated :memory: DB is completely isolated.
    assert.equal(getWorkspaceBudgetInFlightCents(memDb, now), 0);
    assert.equal(budgetBlock(memDb, settings, 'billed', now), null);
  } finally {
    db1.close();
    db2.close();
    memDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it('caches committed spend per DB version and invalidates immediately on new spend, cross-connection commits, future rows, and day rollover', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'i5022-budget-cache-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const writer = new DatabaseSync(dbPath);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    writer.exec(`
      CREATE TABLE messages_meta (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        cost_cents INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}'
      ) STRICT;
      CREATE TABLE api_spend (
        accounting_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        cost_microcents INTEGER NOT NULL,
        cost_cents INTEGER NOT NULL,
        remainder INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        meta TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_api_spend_created_cost ON api_spend(created_at, cost_microcents);
    `);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    writer.prepare(
      `INSERT INTO api_spend VALUES ('a1', 'w1', 50000000, 50, 0, ?, '{"billingMode":"billed"}')`,
    ).run(now - 5_000);

    let spendExecutions = 0;
    const origPrepare = reader.prepare.bind(reader);
    reader.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes('FROM api_spend')) {
        const origGet = stmt.get.bind(stmt);
        stmt.get = ((...args: unknown[]) => {
          spendExecutions += 1;
          return origGet(...(args as Parameters<typeof origGet>));
        }) as typeof stmt.get;
      }
      return stmt;
    }) as typeof reader.prepare;

    const limits = budgetLimits({ dailyBudgetCents: 100, monthlyBudgetCents: 100 });
    // First read queries api_spend once.
    const first = workspaceBudget(reader, limits, now);
    assert.equal(first.daily.spentCents, 50);
    assert.equal(first.monthly.spentCents, 50);
    assert.equal(spendExecutions, 1);

    // Repeated reads on unchanged DB (same timestamp or slightly later within same day) hit cache with 0 queries.
    for (let i = 0; i < 10; i += 1) {
      const cached = workspaceBudget(reader, limits, now + i * 250);
      assert.equal(cached.daily.spentCents, 50);
      assert.equal(cached.monthly.spentCents, 50);
    }
    assert.equal(spendExecutions, 1);

    // Cross-connection write bumps PRAGMA data_version -> immediately invalidates cache.
    writer.prepare(
      `INSERT INTO api_spend VALUES ('a2', 'w2', 60000000, 60, 0, ?, '{"billingMode":"billed"}')`,
    ).run(now + 1_000);
    const afterCrossWrite = workspaceBudget(reader, limits, now + 2_000);
    assert.equal(afterCrossWrite.daily.spentCents, 110);
    assert.equal(afterCrossWrite.daily.exceeded, true);
    assert.equal(spendExecutions, 2);

    // Future-timestamped spend entry must become visible once clock reaches it without any DB write.
    const futureTs = now + 60_000;
    writer.prepare(
      `INSERT INTO api_spend VALUES ('a-future', 'w3', 20000000, 20, 0, ?, '{"billingMode":"billed"}')`,
    ).run(futureTs);
    const beforeFuture = workspaceBudget(reader, limits, futureTs - 1);
    assert.equal(beforeFuture.daily.spentCents, 110);
    assert.equal(spendExecutions, 3);
    // Still before futureTs -> cache hit.
    assert.equal(workspaceBudget(reader, limits, futureTs - 1).daily.spentCents, 110);
    assert.equal(spendExecutions, 3);
    // At futureTs -> cache misses automatically and includes the future row.
    const atFuture = workspaceBudget(reader, limits, futureTs);
    assert.equal(atFuture.daily.spentCents, 130);
    assert.equal(spendExecutions, 4);

    // Next UTC+8 calendar day -> cache misses automatically so daily resets while monthly retains spend.
    const nextDay = now + 24 * 3600_000;
    const rolled = workspaceBudget(reader, limits, nextDay);
    assert.equal(rolled.daily.spentCents, 0);
    assert.equal(rolled.monthly.spentCents, 130);
    assert.equal(spendExecutions, 5);
  } finally {
    reader.close();
    writer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it('keeps fractional effectiveCents exact and distinguishes in-flight-only blocks from committed exhaustion', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE messages_meta (kind TEXT, cost_cents INTEGER, created_at INTEGER, meta TEXT DEFAULT '{}');
      CREATE TABLE api_spend (
        accounting_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        cost_microcents INTEGER NOT NULL,
        cost_cents INTEGER NOT NULL,
        remainder INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        meta TEXT NOT NULL
      ) STRICT;
    `);
    const now = Date.UTC(2026, 11, 22, 6, 0, 0);

    // 1. $0 spent + $0.25 in-flight against $0.25 daily cap -> block reason explicitly notes in-flight reservation.
    const cap25 = { dailyBudgetCents: 25 };
    const r0 = reserveWorkspaceBudget(db, cap25, {
      reservationId: 'i5061-zero-spent',
      reserveCents: 25,
      billingMode: 'billed',
      now,
    });
    assert.equal(r0.ok, true);
    const snap0 = workspaceBudget(db, budgetLimits(cap25), now);
    assert.equal(snap0.daily.spentCents, 0);
    assert.equal(snap0.daily.inFlightCents, 25);
    assert.equal(snap0.daily.effectiveCents, 25);
    assert.equal(snap0.daily.percent, 100);
    assert.equal(snap0.daily.exceeded, true);
    const detail0 = workspaceBudgetBlockDetail(db, cap25, 'billed', now);
    assert.ok(detail0);
    assert.match(detail0.reason, /每日 API 预算上限/);
    assert.match(detail0.reason, /在途预留/);
    assert.equal(releaseWorkspaceBudgetReservation(db, 'i5061-zero-spent'), true);

    // 2. Sub-cent committed (0.3c) + fractional in-flight (0.6c) = 0.9c exact -> 90% warning without float drift.
    db.prepare(`INSERT INTO api_spend VALUES ('sub1', 'root', 300000, 0, 300000, ?, '{"billingMode":"billed"}')`).run(now - 1_000);
    const cap1 = { dailyBudgetCents: 1 };
    const rFrac = reserveWorkspaceBudget(db, cap1, {
      reservationId: 'i5061-frac',
      reserveCents: 0.6,
      billingMode: 'billed',
      now,
    });
    assert.equal(rFrac.ok, true);
    const snapFrac = workspaceBudget(db, budgetLimits(cap1), now);
    assert.equal(snapFrac.daily.spentCents, 0.3);
    assert.equal(snapFrac.daily.inFlightCents, 0.6);
    assert.equal(snapFrac.daily.effectiveCents, 0.9);
    assert.equal(snapFrac.daily.percent, 90);
    assert.equal(snapFrac.daily.warning, true);
    assert.equal(snapFrac.daily.exceeded, false);

    // 3. Committed exhaustion does not mislabel the block as in-flight-only.
    db.prepare(`INSERT INTO api_spend VALUES ('sub2', 'root', 700000, 1, 0, ?, '{"billingMode":"billed"}')`).run(now - 500);
    const detailCommitted = workspaceBudgetBlockDetail(db, cap1, 'billed', now);
    assert.ok(detailCommitted);
    assert.match(detailCommitted.reason, /每日 API 预算上限/);
    assert.doesNotMatch(detailCommitted.reason, /在途预留/);
  } finally {
    db.close();
  }
});

it('authorizes unclaimed reservation release by its issuing connection', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(MINIMAL_SPEND_DDL);
    const now = Date.UTC(2026, 11, 22, 6, 0, 0);
    const settings = { dailyBudgetCents: 25 };
    const reserved = reserveWorkspaceBudget(db, settings, {
      reservationId: 'i5479-victim',
      actorId: 'victim',
      reserveCents: 25,
      billingMode: 'billed',
      ownerId: 'conn:a',
      now,
    });
    assert.equal(reserved.ok, true);
    assert.equal(releaseWorkspaceBudgetReservation(db, 'i5479-victim', 'conn:b'), false);
    assert.equal(getWorkspaceBudgetInFlightCents(db, now), 25);
    // Omitting the issuer is also rejected once the RPC path has bound one.
    assert.equal(releaseWorkspaceBudgetReservation(db, 'i5479-victim'), false);
    assert.equal(releaseWorkspaceBudgetReservation(db, 'i5479-victim', 'conn:a'), true);
    assert.equal(getWorkspaceBudgetInFlightCents(db, now), 0);

    const claimed = reserveWorkspaceBudget(db, settings, {
      reservationId: 'i5479-claimed',
      actorId: 'victim',
      leaseEpoch: 1,
      reserveCents: 25,
      billingMode: 'billed',
      ownerId: 'conn:a',
      now,
    });
    assert.equal(claimed.ok, true);
    assert.equal(releaseWorkspaceBudgetReservation(db, 'i5479-claimed', 'conn:a'), false);
    assert.equal(getWorkspaceBudgetInFlightCents(db, now), 25);
  } finally {
    db.close();
  }
});

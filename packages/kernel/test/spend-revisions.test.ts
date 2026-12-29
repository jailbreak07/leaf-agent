import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openKernelDb, SWEEP_EXPIRED_TRACE_INDEX_SQL } from '../src/index.ts';
import { openTempKernelDb } from './helpers.ts';

test('schema upgrades remove redundant indexes, replace old spend guards and preserve revision counters', t => {
  const { db, dbPath, cleanup } = openTempKernelDb();
  t.after(cleanup);
  const retired = {
    idx_search_edges_type: 'search_edges(edge_type, src_kind, src_id)',
    idx_provider_spend_accounting_actor_turn: 'provider_spend_accounting(actor_id, turn_id, lease_epoch)',
    idx_actor_spend_tombstones_project: 'actor_spend_tombstones(project_id)',
    idx_node_pairing_tokens_unused: 'node_pairing_tokens(used_at, revoked_at, expires_at)',
    idx_owner_requests_issue_all: 'owner_requests(issue_id, request_num ASC)',
    idx_inbox_sender_created: 'inbox(sender_id, created_at DESC)',
  };
  const checkIndexes = (conn: typeof db) => {
    const names = new Set(conn.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(r => r.name));
    for (const name of Object.keys(retired)) assert.ok(!names.has(name), name);
    for (const name of ['idx_inbox_sender_created_seq_desc', 'idx_api_spend_created', 'idx_api_spend_created_cost',
      'idx_messages_actor_rowid', 'idx_actor_issues_issue']) assert.ok(names.has(name), name);
  };
  checkIndexes(db);
  for (const [name, definition] of Object.entries(retired)) db.raw.exec(`CREATE INDEX ${name} ON ${definition}`);
  db.raw.exec(`
    DROP INDEX idx_trace_index_expires;
    CREATE INDEX idx_trace_index_expires ON trace_index(expires_at) WHERE pinned = 0 AND expires_at IS NOT NULL;
    INSERT INTO messages_meta(id, actor_id, role, kind, created_at) VALUES ('note', 'a', 'user', 'note', 1);
    UPDATE spend_revisions SET messages = 12;
    DROP TRIGGER spend_messages_update;
    CREATE TRIGGER spend_messages_update AFTER UPDATE ON messages_meta BEGIN
      UPDATE spend_revisions SET messages = messages + 1 WHERE id = 1;
    END;
  `);
  db.close();
  const upgraded = openKernelDb(dbPath);
  try {
    checkIndexes(upgraded);
    const plan = upgraded.raw.prepare(`EXPLAIN QUERY PLAN ${SWEEP_EXPIRED_TRACE_INDEX_SQL}`).all(Date.now(), 50);
    assert.ok(plan.some(row => String(row.detail).includes('SEARCH t USING INDEX idx_trace_index_expires')));
    upgraded.raw.exec("UPDATE messages_meta SET meta = '{\"changed\":true}'");
    assert.equal(upgraded.raw.prepare('SELECT messages FROM spend_revisions').get()?.messages, 12);
  } finally {
    upgraded.close();
  }
});

test('spend revisions ignore non-billable edits and still invalidate zero-cost usage and attribution changes', t => {
  const { db, cleanup } = openTempKernelDb();
  t.after(cleanup);
  const raw = db.raw;
  raw.exec(`
    INSERT INTO messages_meta(id, actor_id, role, kind, created_at) VALUES ('note', 'a', 'user', 'note', 1);
    INSERT INTO api_spend VALUES ('api', 'a', 1, 0, 1, 1, '{}');
    INSERT INTO provider_spend_accounting VALUES ('call', 'a', 'turn', 1, 'main', 0, 0, 0, 1);
    INSERT INTO actor_spend_tombstones VALUES ('a', NULL, 0, 1);
  `);
  const read = () => raw.prepare('SELECT messages, api, provider, tombstones FROM spend_revisions').get()!;
  const before = read();
  raw.exec(`
    UPDATE messages_meta SET summary = 'new', meta = '{"note":true}', created_at = 2;
    UPDATE api_spend SET cost_cents = cost_cents;
    UPDATE provider_spend_accounting SET cost_cents = cost_cents;
    UPDATE actor_spend_tombstones SET project_id = NULL;
  `);
  assert.deepEqual(read(), before);
  raw.exec(`
    UPDATE messages_meta SET kind = 'assistant';
    UPDATE messages_meta SET meta = '{"inputTokens":33}';
    UPDATE messages_meta SET turn_id = 'turn';
    UPDATE messages_meta SET cost_cents = 2;
    UPDATE messages_meta SET rowid = 7;
    UPDATE messages_meta SET kind = 'note', cost_cents = 0;
    UPDATE api_spend SET cost_microcents = 5;
    UPDATE provider_spend_accounting SET input_tokens = 3;
    UPDATE actor_spend_tombstones SET project_id = 'project';
  `);
  assert.deepEqual({ ...read() }, { messages: 6, api: 1, provider: 1, tombstones: 1 });
});

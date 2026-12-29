import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { traceFilePath } from '../../src/index.ts';

export function explainPlan(db: DatabaseSync, sql: string, params: readonly unknown[] = []): string[] {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{ detail: string }>;
  return rows.map((r) => r.detail);
}

export function basisVec(dims: number, activeIndex: number, noiseSeed = 0): Float32Array {
  const out = new Float32Array(dims);
  out[activeIndex % dims] = 1.0;
  if (noiseSeed > 0) {
    out[(activeIndex + 1) % dims] = 0.05 * (noiseSeed % 3);
  }
  return out;
}

export function createTelemetryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE actors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'worker'
    ) STRICT;

    CREATE TABLE messages_meta (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      trace_id TEXT,
      token_count INTEGER NOT NULL DEFAULT 0,
      cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}'
    ) STRICT;
    CREATE INDEX idx_messages_kind_created ON messages_meta(kind, created_at);
  `);
  return db;
}

export function createFullStoreFixture(
  prefix = 'leaf-store-fixture-',
  opts: {
    withIssuesFts?: boolean;
    env?: { dir: string; dbPath: string; tracesDir: string };
  } = {},
): {
  dir: string;
  dbPath: string;
  tracesDir: string;
  rw: DatabaseSync;
} {
  const dir = opts.env?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = opts.env?.dbPath ?? path.join(dir, 'state.db');
  const tracesDir = opts.env?.tracesDir ?? path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const rw = new DatabaseSync(dbPath);
  rw.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE actors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_id TEXT,
      project_id TEXT,
      issue_id TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      status_line TEXT,
      model TEXT,
      work_dir TEXT,
      budget_cents INTEGER NOT NULL DEFAULT -1,
      spent_cents INTEGER NOT NULL DEFAULT 0,
      read_only INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      target_actor_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      read_urgency TEXT NOT NULL DEFAULT 'normal',
      deliver_at INTEGER NOT NULL DEFAULT 0,
      delivered_at INTEGER,
      dedup_key TEXT,
      drained_at INTEGER,
      console_seen_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_inbox_console_unseen ON inbox(target_actor_id, console_seen_at, seq);
    CREATE INDEX idx_inbox_ref_id ON inbox(ref_id) WHERE ref_id IS NOT NULL;
    CREATE TABLE messages_meta (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      trace_id TEXT,
      token_count INTEGER NOT NULL DEFAULT 0,
      cost_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX idx_messages_note_issue ON messages_meta(json_extract(meta, '$.issue'), created_at)
      WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL;
    CREATE INDEX idx_messages_note_about ON messages_meta(json_extract(meta, '$.about'), created_at)
      WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL;
    CREATE INDEX idx_messages_system_pin ON messages_meta(kind, json_extract(meta, '$.systemPin'), created_at DESC)
      WHERE kind = 'note' AND json_extract(meta, '$.systemPin') = 1;
    CREATE TABLE view_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      entry_kind TEXT NOT NULL,
      position INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      token_count INTEGER NOT NULL DEFAULT 0,
      trace_id TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE trace_index (
      id TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      compressed_bytes INTEGER NOT NULL,
      codec TEXT NOT NULL DEFAULT 'zstd',
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      pinned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE issues (
      id TEXT PRIMARY KEY,
      num INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo',
      priority INTEGER NOT NULL DEFAULT 2,
      project_id TEXT,
      assignee_id TEXT,
      parent_id TEXT,
      created_by TEXT NOT NULL DEFAULT 'root',
      participants TEXT NOT NULL DEFAULT '[]',
      need_approval INTEGER NOT NULL DEFAULT 0,
      defer_until INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      meta TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE issue_deps (
      issue_id TEXT NOT NULL,
      blocked_by_id TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (issue_id, blocked_by_id)
    );
    CREATE TABLE deliverables (
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      file_n INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_format TEXT NOT NULL,
      file_role TEXT NOT NULL DEFAULT 'link',
      message_id TEXT NOT NULL DEFAULT '',
      from_actor TEXT NOT NULL DEFAULT 'root',
      at INTEGER NOT NULL DEFAULT 0,
      from_feed INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL DEFAULT '',
      human_exposed_at INTEGER,
      removed_from_source INTEGER NOT NULL DEFAULT 0,
      content_mtime INTEGER,
      content_excerpt TEXT,
      PRIMARY KEY (source_kind, source_id, file_n)
    );
    CREATE TABLE actor_waits (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      wait_kind TEXT NOT NULL DEFAULT 'until',
      until_at INTEGER,
      next_hint TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'waiting',
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sync_actions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL DEFAULT 0,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      op TEXT NOT NULL DEFAULT 'upsert',
      payload TEXT NOT NULL DEFAULT '{}'
    );
  `);
  if (opts.withIssuesFts) {
    rw.exec(`
      CREATE VIRTUAL TABLE issues_fts USING fts5(title, body, content='issues', content_rowid='rowid', tokenize='trigram');
      CREATE TRIGGER trg_issues_ai AFTER INSERT ON issues BEGIN
        INSERT INTO issues_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
    `);
  }
  return { dir, dbPath, tracesDir, rw };
}

export function writeZstTrace(
  rw: DatabaseSync,
  tracesDir: string,
  id: string,
  content: string,
  opts: { expiresAt?: number | null; pinned?: number; createdAt?: number } = {},
): string {
  const buf = Buffer.from(content, 'utf8');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const compressed = zstdCompressSync(buf);
  const filePath = traceFilePath(tracesDir, sha, 'zstd');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, compressed);
  rw.prepare(
    `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
     VALUES (?, ?, ?, ?, 'zstd', ?, ?, ?)`,
  ).run(
    id,
    sha,
    buf.byteLength,
    compressed.byteLength,
    opts.createdAt ?? 1_776_000_000_000,
    opts.expiresAt ?? null,
    opts.pinned ?? 0,
  );
  return sha;
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { readOpenCodeSqliteHistory } from '../src/index.ts';

describe('readOpenCodeSqliteHistory (read-only defensive SQLite scanner)', () => {
  it('reads OpenCode v2 session_v2 + session_message + project/project_directory/workspace/worktree tables without mutating the DB', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-opencode-v2-ro-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const dbPath = path.join(tmp, 'opencode.db');
    const nowMs = Date.parse('2026-12-30T12:00:00Z');
    const cutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
        CREATE TABLE project_directory (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT);
        CREATE TABLE workspace (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT);
        CREATE TABLE worktree (id TEXT PRIMARY KEY, project_id TEXT, path TEXT);
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          project_id TEXT,
          project_directory_id TEXT,
          workspace_id TEXT,
          worktree_id TEXT,
          directory TEXT
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          role TEXT,
          time_created INTEGER,
          content TEXT,
          data TEXT
        );
      `);
      db.prepare(`INSERT INTO project (id, worktree) VALUES (?, ?)`).run('proj-1', '/work/alpha');
      db.prepare(`INSERT INTO project (id, worktree) VALUES (?, ?)`).run('proj-2', null);
      db.prepare(`INSERT INTO project_directory (id, project_id, directory) VALUES (?, ?, ?)`).run(
        'pd-2',
        'proj-2',
        '/work/beta',
      );
      db.prepare(`INSERT INTO worktree (id, project_id, path) VALUES (?, ?, ?)`).run(
        'wt-3',
        'proj-1',
        '/work/gamma',
      );

      db.prepare(
        `INSERT INTO session_v2 (id, project_id, project_directory_id, workspace_id, worktree_id, directory) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('ses-direct', 'proj-1', null, null, null, '/work/direct');
      db.prepare(
        `INSERT INTO session_v2 (id, project_id, project_directory_id, workspace_id, worktree_id, directory) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('ses-pd', 'proj-2', 'pd-2', null, null, null);
      db.prepare(
        `INSERT INTO session_v2 (id, project_id, project_directory_id, workspace_id, worktree_id, directory) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('ses-wt', 'proj-1', null, null, 'wt-3', null);

      const insMsg = db.prepare(
        `INSERT INTO session_message (id, session_id, role, time_created, content, data) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      // Plain text user message
      insMsg.run('m1', 'ses-direct', 'user', nowMs - 60_000, 'Profile OpenCode v2 startup latency', null);
      // Structured parts JSON in data column with synthetic/tool parts that must be skipped
      insMsg.run(
        'm2',
        'ses-pd',
        'user',
        nowMs - 120_000,
        null,
        JSON.stringify({
          parts: [
            { type: 'text', text: 'Migrate SQLite history reader to strict read-only mode' },
            { type: 'text', text: 'SYNTHETIC_NOISE', synthetic: true },
            { type: 'tool', text: 'TOOL_NOISE' },
          ],
        }),
      );
      // Message linked via worktree table
      insMsg.run(
        'm3',
        'ses-wt',
        'user',
        nowMs - 180_000,
        JSON.stringify([{ type: 'input_text', text: 'Check worktree directory resolution' }]),
        null,
      );
      // Assistant message must be ignored
      insMsg.run('m-asst', 'ses-direct', 'assistant', nowMs - 50_000, 'ASSISTANT_OUTPUT_NOISE', null);
      // Message with only LLM summary.title must be ignored
      insMsg.run(
        'm-title-only',
        'ses-direct',
        'user',
        nowMs - 40_000,
        null,
        JSON.stringify({ summary: { title: 'LLM_GENERATED_TITLE_ONLY' } }),
      );
      // Expired message older than cutoff must be ignored
      insMsg.run('m-old', 'ses-direct', 'user', cutoffMs - 60_000, 'EXPIRED_OLD_MESSAGE', null);
    } finally {
      db.close();
    }

    const beforeBytes = fs.readFileSync(dbPath);
    const result = readOpenCodeSqliteHistory(dbPath, { cutoffMs });
    const afterBytes = fs.readFileSync(dbPath);

    assert.equal(Buffer.compare(beforeBytes, afterBytes), 0, 'Read-only scan must never mutate opencode.db');
    assert.deepEqual(result.warnings, []);
    assert.equal(result.messages.length, 3);

    const byId = new Map(result.messages.map((m) => [m.id, m]));
    assert.deepEqual(byId.get('m1')?.textBlocks, ['Profile OpenCode v2 startup latency']);
    assert.equal(byId.get('m1')?.cwd, '/work/direct');
    assert.deepEqual(byId.get('m2')?.textBlocks, ['Migrate SQLite history reader to strict read-only mode']);
    assert.equal(byId.get('m2')?.cwd, '/work/beta');
    assert.deepEqual(byId.get('m3')?.textBlocks, ['Check worktree directory resolution']);
    assert.equal(byId.get('m3')?.cwd, '/work/gamma');

    const serialized = JSON.stringify(result);
    for (const forbidden of [
      'SYNTHETIC_NOISE',
      'TOOL_NOISE',
      'ASSISTANT_OUTPUT_NOISE',
      'LLM_GENERATED_TITLE_ONLY',
      'EXPIRED_OLD_MESSAGE',
    ]) {
      assert.equal(serialized.includes(forbidden), false, `Must not include ${forbidden}`);
    }
  });

  it('supports OpenCode v1 SQLite schema (session + message + part) and handles corrupt/unknown schemas gracefully', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-opencode-v1-ro-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const v1Path = path.join(tmp, 'v1.db');
    const nowSec = Math.floor(Date.parse('2026-12-30T12:00:00Z') / 1000);
    const cutoffMs = (nowSec - 3600) * 1000;

    const db = new DatabaseSync(v1Path);
    try {
      db.exec(`
        CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT);
        CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
        CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
      `);
      db.prepare(`INSERT INTO session (id, directory) VALUES (?, ?)`).run('s-v1', '/work/legacy-sql');
      db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`).run(
        'msg-v1',
        's-v1',
        nowSec - 100,
        JSON.stringify({ role: 'user', summary: { title: 'NEVER_USE_SUMMARY_TITLE' } }),
      );
      db.prepare(`INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)`).run(
        'p1',
        'msg-v1',
        nowSec - 100,
        JSON.stringify({ type: 'text', text: 'Real v1 part text from SQLite' }),
      );
      db.prepare(`INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)`).run(
        'p2',
        'msg-v1',
        nowSec - 99,
        JSON.stringify({ type: 'text', ignored: true, text: 'IGNORED_PART_NOISE' }),
      );
    } finally {
      db.close();
    }

    const v1Res = readOpenCodeSqliteHistory(v1Path, { cutoffMs });
    assert.deepEqual(v1Res.warnings, []);
    assert.equal(v1Res.messages.length, 1);
    assert.equal(v1Res.messages[0]?.cwd, '/work/legacy-sql');
    assert.deepEqual(v1Res.messages[0]?.textBlocks, ['Real v1 part text from SQLite']);

    // Corrupt non-SQLite file must fail softly with warning and zero uncaught errors
    const corruptPath = path.join(tmp, 'corrupt.db');
    fs.writeFileSync(corruptPath, 'not a valid sqlite database');
    const corruptRes = readOpenCodeSqliteHistory(corruptPath, { cutoffMs });
    assert.equal(corruptRes.messages.length, 0);
    assert.ok(corruptRes.warnings.some((w) => w.includes('unreadable OpenCode SQLite')));

    // Unknown schema (no session_message or message table) returns empty cleanly without throwing
    const emptySchemaPath = path.join(tmp, 'empty.db');
    const emptyDb = new DatabaseSync(emptySchemaPath);
    try {
      emptyDb.exec(`CREATE TABLE future_unrelated (k TEXT, v TEXT);`);
    } finally {
      emptyDb.close();
    }
    const emptyRes = readOpenCodeSqliteHistory(emptySchemaPath, { cutoffMs });
    assert.deepEqual(emptyRes.messages, []);
    assert.deepEqual(emptyRes.warnings, []);
  });
});

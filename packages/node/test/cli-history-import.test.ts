import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { normalizeSearchIndexText } from '../../platform/src/index.ts';
import { importCliHistory, scanCliHistoryImport } from '../src/scan/cli-history-import.ts';

describe('CLI history import', () => {
  it('scans Claude and Codex JSONL without touching source files', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const claude = path.join(home, '.claude/projects/demo');
    const codex = path.join(home, '.codex/sessions');
    fs.mkdirSync(claude, { recursive: true });
    fs.mkdirSync(codex, { recursive: true });
    const claudeFile = path.join(claude, 'session.jsonl');
    const codexFile = path.join(codex, 'session.jsonl');
    fs.writeFileSync(claudeFile, `${JSON.stringify({ type: 'user', cwd: home, message: { role: 'user', content: 'continue the demo' } })}\n`);
    fs.writeFileSync(codexFile, `${JSON.stringify({ type: 'response_item', cwd: home, payload: { type: 'message', role: 'user', content: 'review the tests' } })}\n`);
    const before = fs.readFileSync(claudeFile, 'utf8');
    const preview = await scanCliHistoryImport({ homeDir: home, env: { HOME: home }, platform: 'linux' });
    assert.equal(preview.projects[0]?.segmentCount, 2);
    assert.equal(fs.readFileSync(claudeFile, 'utf8'), before);
  });

  it('imports as inert cli_history rows and deduplicates', () => {
    const rows = new Map<string, unknown[]>();
    const db = { prepare: (sql: string) => ({ run: (...args: unknown[]) => {
      if (sql.includes('INSERT INTO messages_meta')) {
        const id = String(args[0]);
        if (rows.has(id)) return { changes: 0 };
        rows.set(id, args); return { changes: 1 };
      }
      return { changes: 0 };
    } }) };
    const preview = { scannedAt: new Date().toISOString(), warnings: [], projects: [{
      projectPath: '/work/demo', projectName: 'demo', sources: ['claude'], sessionCount: 1, segmentCount: 1,
      lastActiveAt: new Date().toISOString(), segments: [{ source: 'claude' as const, timestamp: new Date().toISOString(), text: `token ${['sk', 'live', 'x'.repeat(20)].join('_')}` }],
    }] };
    const first = importCliHistory(db, preview, ['/work/demo']);
    const second = importCliHistory(db, preview, ['/work/demo']);
    assert.equal(first.imported, 1);
    assert.equal(second.skipped, 1);
    assert.match(String(rows.values().next().value?.[1]), /\[REDACTED\]/);
  });

  it('normalizes pure-CJK imported history for lexical FTS queries', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-cjk-fts-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const preview = {
        scannedAt: new Date().toISOString(),
        warnings: [],
        projects: [{
          projectPath: '/work/cjk', projectName: 'cjk', sources: ['claude', 'codex'], sessionCount: 2, segmentCount: 2,
          lastActiveAt: new Date().toISOString(),
          segments: [
            { source: 'claude' as const, sessionId: 'claude-cjk', timestamp: new Date().toISOString(), text: '请继续处理限流器和重试逻辑' },
            { source: 'codex' as const, sessionId: 'codex-cjk', timestamp: new Date().toISOString(), text: '请检查限流器配置和超时策略' },
          ],
        }],
      };
      const result = importCliHistory(db.raw, preview, ['/work/cjk']);
      assert.equal(result.imported, 2);
      const query = normalizeSearchIndexText('限流器');
      const count = db.raw.prepare(
        `SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`,
      ).get(query) as { count: number };
      assert.equal(Number(count.count), 2);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repairs pre-existing raw cli_history FTS rows on Kernel startup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-cjk-backfill-'));
    const dbPath = path.join(dir, 'state.db');
    const first = openKernelDb(dbPath);
    try {
      const row = first.raw.prepare(`
        INSERT INTO messages_meta
          (id, actor_id, turn_id, role, kind, summary, created_at, meta)
        VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)
      `).run('legacy-cli-history', '历史限流器会话', Date.now(), JSON.stringify({ content: '请继续限流器修复' }));
      first.raw.prepare(`
        INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text)
        VALUES (?, ?, ?, ?, ?)
      `).run(Number(row.lastInsertRowid), 'legacy-cli-history', 'cli_history', 'root', '历史限流器会话 请继续限流器修复');
    } finally {
      first.close();
    }
    const repaired = openKernelDb(dbPath);
    try {
      const count = repaired.raw.prepare(
        `SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`,
      ).get(normalizeSearchIndexText('限流器')) as { count: number };
      assert.equal(Number(count.count), 1);
    } finally {
      repaired.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports segmentCount equal to the actual importable segment count when capped', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-cap-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const claudeDir = path.join(home, '.claude/projects/demo');
    fs.mkdirSync(claudeDir, { recursive: true });
    const now = Date.now();
    const lines = Array.from({ length: 65 }, (_, i) => JSON.stringify({
      type: 'user',
      cwd: home,
      timestamp: new Date(now - (65 - i) * 1000).toISOString(),
      message: { role: 'user', content: `message number ${i + 1}` },
    }));
    fs.writeFileSync(path.join(claudeDir, 'session.jsonl'), `${lines.join('\n')}\n`);
    const preview = await scanCliHistoryImport({ homeDir: home, env: { HOME: home }, platform: 'linux' });
    assert.equal(preview.projects.length, 1);
    assert.equal(preview.projects[0]?.segments.length, 50);
    assert.equal(preview.projects[0]?.segmentCount, preview.projects[0]?.segments.length);
  });

  it('retains explicitly included projects ranked beyond the top-32 preview cap', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-overflow-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const realHome = fs.realpathSync(home);
    const claudeDir = path.join(realHome, '.claude/projects/many');
    fs.mkdirSync(claudeDir, { recursive: true });
    const now = Date.now();
    const projectDirs: string[] = [];
    const records: string[] = [];
    for (let i = 0; i < 36; i += 1) {
      const dir = path.join(realHome, `team-${String(i).padStart(2, '0')}`, 'web');
      fs.mkdirSync(dir, { recursive: true });
      projectDirs.push(dir);
      records.push(JSON.stringify({
        type: 'user',
        cwd: dir,
        // team-00/web is oldest (rank 36), team-35/web is newest (rank 1)
        timestamp: new Date(now - (36 - i) * 60_000).toISOString(),
        message: { role: 'user', content: `continue work on project-${i}` },
      }));
    }
    fs.writeFileSync(path.join(claudeDir, 'session.jsonl'), `${records.join('\n')}\n`);

    const defaultPreview = await scanCliHistoryImport({ homeDir: realHome, env: { HOME: realHome }, platform: 'linux' });
    assert.equal(defaultPreview.projects.length, 32);
    assert.equal(defaultPreview.projects.some(p => p.projectPath === projectDirs[0]), false);

    const included = await scanCliHistoryImport({
      homeDir: realHome,
      env: { HOME: realHome },
      platform: 'linux',
      includeProjects: [projectDirs[0]!],
    });
    assert.equal(included.projects.length, 1);
    assert.equal(included.projects[0]?.projectPath, projectDirs[0]);
    assert.equal(included.projects[0]?.segmentCount, 1);
    assert.equal(included.projects[0]?.segments[0]?.text, 'continue work on project-0');
  });
});

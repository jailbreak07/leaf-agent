import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { normalizeSearchIndexText } from '../../platform/src/index.ts';
import { deleteImportedCliHistory, importCliHistory, scanCliHistoryImport } from '../src/scan/cli-history-import.ts';
import { scanLocalHistoryTakeover } from '../src/scan/history-takeover.ts';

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

  it('preserves prompts up to 4000 chars and retains assistant closing summary and touched files for Claude and Codex', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-rich-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const realHome = fs.realpathSync(home);
    const repoClaude = path.join(realHome, 'repo-claude');
    const repoCodex = path.join(realHome, 'repo-codex');
    fs.mkdirSync(repoClaude, { recursive: true });
    fs.mkdirSync(repoCodex, { recursive: true });

    const claudeDir = path.join(realHome, '.claude/projects/repo-claude');
    const codexDir = path.join(realHome, '.codex/sessions/2026/12/28');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const now = Date.now();
    const longPrompt = `Detailed migration checklist: ${'step-detail '.repeat(120)}END_MARKER`;
    assert.ok(longPrompt.length > 1200 && longPrompt.length < 4000);
    const fakeSecret = ['sk', 'live', 'SecretToken1234567890'].join('_');

    fs.writeFileSync(
      path.join(claudeDir, 'session-rich.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          cwd: repoClaude,
          sessionId: 'claude-rich-1',
          timestamp: new Date(now - 5000).toISOString(),
          message: { role: 'user', content: longPrompt },
        }),
        JSON.stringify({
          type: 'assistant',
          cwd: repoClaude,
          sessionId: 'claude-rich-1',
          timestamp: new Date(now - 4000).toISOString(),
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Inspecting files first...' },
              { type: 'tool_use', name: 'Edit', input: { file_path: path.join(repoClaude, 'src/retry.ts') } },
              { type: 'tool_use', name: 'Write', input: { file_path: path.join(repoClaude, '.env') } },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          cwd: repoClaude,
          sessionId: 'claude-rich-1',
          timestamp: new Date(now - 3000).toISOString(),
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', name: 'Write', input: { file_path: path.join(repoClaude, 'src/backoff.ts') } },
              { type: 'text', text: `Switched retry loop to exponential backoff and rotated ${fakeSecret}.` },
            ],
          },
        }),
      ].join('\n') + '\n',
    );

    fs.writeFileSync(
      path.join(codexDir, 'rollout-rich.jsonl'),
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: new Date(now - 6000).toISOString(),
          payload: { id: 'codex-rich-1', cwd: repoCodex },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(now - 2000).toISOString(),
          payload: { type: 'user_message', message: `Codex refactor plan: ${'module-note '.repeat(90)}CODEX_TAIL` },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: new Date(now - 2000).toISOString(),
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `Codex refactor plan: ${'module-note '.repeat(90)}CODEX_TAIL` }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: new Date(now - 1500).toISOString(),
          payload: {
            type: 'custom_tool_call',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** Update File: packages/core/limiter.ts\n*** End Patch',
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: new Date(now - 1000).toISOString(),
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Completed token bucket limiter cleanup and verified unit tests.' }],
          },
        }),
      ].join('\n') + '\n',
    );

    // Lightweight takeover scan must keep default 400-char cap and omit assistant output.
    const lightweight = await scanLocalHistoryTakeover({
      homeDir: realHome,
      env: { HOME: realHome },
      platform: 'linux',
      sources: ['claude', 'codex'],
    });
    const lightClaude = lightweight.projects.find(p => p.path === repoClaude);
    assert.ok(lightClaude);
    assert.ok((lightClaude.recentUserMessages[0]?.text.length ?? 0) <= 400);
    assert.equal(lightClaude.recentUserMessages[0]?.assistantSummary, undefined);
    assert.equal(lightClaude.recentUserMessages[0]?.touchedFiles, undefined);

    // Full CLI history import preserves >400 char prompts and appends closing conclusions + touched files.
    const preview = await scanCliHistoryImport({ homeDir: realHome, env: { HOME: realHome }, platform: 'linux' });
    const claudeProject = preview.projects.find(p => p.projectPath === repoClaude);
    const codexProject = preview.projects.find(p => p.projectPath === repoCodex);
    assert.ok(claudeProject);
    assert.ok(codexProject);

    const claudeSeg = claudeProject.segments[0]!;
    assert.ok(claudeSeg.text.includes('END_MARKER'), 'Claude prompt >400 chars must not be truncated');
    assert.ok(claudeSeg.assistantSummary?.includes('exponential backoff'));
    assert.ok(!claudeSeg.assistantSummary?.includes(fakeSecret), 'secret in assistant summary must be redacted');
    assert.deepEqual(claudeSeg.touchedFiles, ['src/retry.ts', 'src/backoff.ts']);
    assert.ok(claudeSeg.text.includes('助手结论：'));
    assert.ok(claudeSeg.text.includes('涉及文件：src/retry.ts, src/backoff.ts'));

    const codexSeg = codexProject.segments[0]!;
    assert.ok(codexSeg.text.includes('CODEX_TAIL'), 'Codex prompt >400 chars must not be truncated');
    assert.ok(codexSeg.assistantSummary?.includes('token bucket limiter cleanup'));
    assert.deepEqual(codexSeg.touchedFiles, ['packages/core/limiter.ts']);
    assert.ok(codexSeg.text.includes('涉及文件：packages/core/limiter.ts'));

    // Imported FTS index makes assistant summary & touched file searchable.
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-rich-db-'));
    t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));
    const db = openKernelDb(path.join(dbDir, 'state.db'));
    try {
      const imported = importCliHistory(db.raw, preview, [repoClaude, repoCodex]);
      assert.equal(imported.imported, 2);
      const count = db.raw.prepare(
        `SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`,
      ).get(normalizeSearchIndexText('limiter')) as { count: number };
      assert.equal(Number(count.count), 1);

      // Verify deleteImportedCliHistory filters cleanly by projectPath and source through @leaf/store.
      assert.equal(deleteImportedCliHistory(db.raw, { projectPath: repoCodex }), 1);
      const afterCodexDelete = db.raw.prepare(
        `SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`,
      ).get(normalizeSearchIndexText('limiter')) as { count: number };
      assert.equal(Number(afterCodexDelete.count), 0);
      assert.equal(deleteImportedCliHistory(db.raw, { source: 'claude' }), 1);
      assert.equal(deleteImportedCliHistory(db.raw), 0);
    } finally {
      db.close();
    }
  });

  it('pre-filters large unselected project JSONL files before tail-sampling when includeProjects is set', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-prefilter-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const realHome = fs.realpathSync(home);

    const selectedProj = path.join(realHome, 'selected-repo');
    const nestedChildProj = path.join(selectedProj, 'nested-child');
    fs.mkdirSync(path.join(selectedProj, '.git'), { recursive: true });
    fs.writeFileSync(path.join(selectedProj, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(nestedChildProj, '.git'), { recursive: true });
    fs.writeFileSync(path.join(nestedChildProj, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    const now = Date.now();
    // Create 6 unselected projects with >8 MiB Claude & Codex JSONL logs (which would trigger tail-sampling if opened fully)
    const bigPad = 'x'.repeat(32 * 1024);
    const bigTailChunk = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: bigPad } })}\n`.repeat(260);
    for (let i = 0; i < 6; i += 1) {
      const otherProj = path.join(realHome, `unselected-${i}`);
      fs.mkdirSync(otherProj, { recursive: true });
      const claudeDir = path.join(realHome, '.claude/projects', `-unselected-${i}`);
      const codexDir = path.join(realHome, '.codex/sessions/2026/12/30');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });
      const claudeHead = `${JSON.stringify({
        type: 'user',
        cwd: otherProj,
        timestamp: new Date(now - i * 1000).toISOString(),
        message: { role: 'user', content: `unselected claude work ${i}` },
      })}\n`;
      fs.writeFileSync(path.join(claudeDir, `big-${i}.jsonl`), claudeHead + bigTailChunk);

      const codexHead = [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: `codex-unsel-${i}`, cwd: otherProj },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(now - i * 1000).toISOString(),
          payload: { type: 'user_message', message: `unselected codex work ${i}` },
        }),
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(codexDir, `big-codex-${i}.jsonl`), codexHead + bigTailChunk);
    }

    // Selected project + unselected nested child repo files (older mtime than unselected files)
    const selClaudeDir = path.join(realHome, '.claude/projects', '-selected-repo');
    const selCodexDir = path.join(realHome, '.codex/sessions/2026/12/29');
    fs.mkdirSync(selClaudeDir, { recursive: true });
    fs.mkdirSync(selCodexDir, { recursive: true });
    fs.writeFileSync(
      path.join(selClaudeDir, 'selected.jsonl'),
      `${JSON.stringify({
        type: 'user',
        cwd: selectedProj,
        timestamp: new Date(now - 60_000).toISOString(),
        message: { role: 'user', content: 'selected claude task' },
      })}\n`,
    );
    fs.writeFileSync(
      path.join(selClaudeDir, 'nested.jsonl'),
      `${JSON.stringify({
        type: 'user',
        cwd: nestedChildProj,
        timestamp: new Date(now - 55_000).toISOString(),
        message: { role: 'user', content: 'nested child task must stay excluded' },
      })}\n`,
    );
    fs.writeFileSync(
      path.join(selCodexDir, 'selected-codex.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sel-1', cwd: selectedProj } }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: new Date(now - 50_000).toISOString(),
          payload: { type: 'user_message', message: 'selected codex task' },
        }),
      ].join('\n') + '\n',
    );

    const takeover = await scanLocalHistoryTakeover({
      homeDir: realHome,
      env: { HOME: realHome },
      platform: 'linux',
      sources: ['claude', 'codex'],
      includeProjects: [selectedProj],
    });

    assert.equal(takeover.projects.length, 1);
    assert.equal(takeover.projects[0]?.path, selectedProj);
    assert.equal(takeover.projects[0]?.recentUserMessages.length, 2);
    assert.ok(
      !takeover.projects[0]!.recentUserMessages.some((m) => m.text.includes('nested child task')),
      'nested child repo must remain isolated from selected parent',
    );
    // Unselected >8 MiB files must be skipped before tail-sampling
    assert.equal(
      takeover.meta.warnings.some((w) => w.includes('Tail-sampled large log')),
      false,
      `unselected >8 MiB files should never be tail-sampled, got warnings: ${JSON.stringify(takeover.meta.warnings)}`,
    );
    const claudeStats = takeover.meta.sources.find((s) => s.source === 'claude')!;
    const codexStats = takeover.meta.sources.find((s) => s.source === 'codex')!;
    assert.equal(claudeStats.scannedFiles, 2, 'only selected + nested-child Claude files should be scanned');
    assert.equal(codexStats.scannedFiles, 1, 'only selected Codex file should be scanned');

    // Explicit source narrowing in scanCliHistoryImport skips the unselected CLI store completely
    const claudeOnly = await scanCliHistoryImport({
      homeDir: realHome,
      env: { HOME: realHome },
      platform: 'linux',
      sources: ['claude'],
      includeProjects: [selectedProj],
    });
    assert.equal(claudeOnly.projects.length, 1);
    assert.deepEqual(claudeOnly.projects[0]?.sources, ['claude']);
    assert.equal(claudeOnly.projects[0]?.segmentCount, 1);
  });

  it('excludes Claude Desktop scratch-workspaces, Leaf remote-workspaces/worktrees, and task-notification XML from CLI history import preview', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-scratch-filter-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const realHome = fs.realpathSync(home);

    const realProj = path.join(realHome, 'dev', 'customer-app');
    const claudeScratch = path.join(realHome, 'Library', 'Application Support', 'Claude', 'scratch-workspaces', 'w1');
    const linuxClaudeScratch = path.join(realHome, '.config', 'Claude', 'scratch-workspaces', 'w2');
    const leafRemote = path.join(realHome, '.leaf', 'remote-workspaces', 'worker-remote-123', 'workspace');
    const leafWt = path.join(realHome, 'leaf-worktrees', 'worker-1');
    for (const dir of [realProj, claudeScratch, linuxClaudeScratch, leafRemote, leafWt]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const claudeDir = path.join(realHome, '.claude', 'projects', 'mixed');
    fs.mkdirSync(claudeDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(claudeDir, 'sessions.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          cwd: claudeScratch,
          timestamp: new Date(now - 5000).toISOString(),
          message: { role: 'user', content: 'Draft inside macOS Claude scratch workspace' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: linuxClaudeScratch,
          timestamp: new Date(now - 4000).toISOString(),
          message: { role: 'user', content: 'Draft inside Linux Claude scratch workspace' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: leafRemote,
          timestamp: new Date(now - 3000).toISOString(),
          message: { role: 'user', content: 'Worker run inside Leaf remote workspace' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: leafWt,
          timestamp: new Date(now - 2500).toISOString(),
          message: { role: 'user', content: 'Worker run inside Leaf worktree' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: realProj,
          timestamp: new Date(now - 2000).toISOString(),
          message: {
            role: 'user',
            content: '<task-notification><status>completed</status><summary>done</summary></task-notification>',
          },
        }),
        JSON.stringify({
          type: 'user',
          cwd: realProj,
          timestamp: new Date(now - 1000).toISOString(),
          message: { role: 'user', content: 'Refactor checkout tax calculation' },
        }),
      ].join('\n') + '\n',
    );

    const preview = await scanCliHistoryImport({
      homeDir: realHome,
      env: { HOME: realHome },
      platform: 'linux',
    });

    assert.equal(preview.projects.length, 1);
    assert.equal(preview.projects[0]?.projectPath, realProj);
    assert.equal(preview.projects[0]?.segmentCount, 1);
    assert.equal(preview.projects[0]?.segments[0]?.text, 'Refactor checkout tax calculation');
  });
});

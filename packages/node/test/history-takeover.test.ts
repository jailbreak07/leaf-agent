import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  redactTakeoverText,
  scanLocalHistoryTakeover,
  truncateUnicodeSafe,
} from '../src/index.ts';

function initGitRepo(repoDir: string, branch = 'feat/cold-start'): void {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repoDir,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      },
    });
  git('init', '-b', branch);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n');
  git('add', 'README.md');
  git('commit', '-m', 'chore: initial repo setup');

  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n');
  git('add', 'app.ts');
  git('commit', '-m', 'feat: add baseline app module');

  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n');
  git('add', 'app.ts');
  git('commit', '-m', 'fix: handle timeout with token ghp_' + '1234567890abcdef1234567890');
}

describe('scanLocalHistoryTakeover deterministic read-only scanner', () => {
  it('parses Claude Code, Codex, Antigravity (agy), and OpenCode user messages while skipping assistant/tool_result and redacting secrets', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-scan-'));
    try {
      const home = path.join(tmp, 'home');
      const repoA = path.join(tmp, 'repos', 'alpha-app');
      const repoB = path.join(tmp, 'repos', 'beta-service');
      initGitRepo(repoA, 'feat/takeover');
      initGitRepo(repoB, 'main');

      // Project rule docs with secrets that MUST be redacted (committed so untrackedCount stays exact)
      fs.writeFileSync(
        path.join(repoA, 'CLAUDE.md'),
        '# Rules\nAlways run tests before merging.\nDo not commit OPENAI_API_KEY=sk-proj-' + 'secret1234567890abcdefghij\n',
      );
      fs.writeFileSync(
        path.join(repoA, 'AGENTS.md'),
        'Use strict TypeScript and keep modules cohesive.\n',
      );
      fs.writeFileSync(path.join(repoA, '.gitignore'), '.env\n');
      execFileSync('git', ['add', 'CLAUDE.md', 'AGENTS.md', '.gitignore'], { cwd: repoA, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'fix: handle timeout with token ghp_' + '1234567890abcdef1234567890'], {
        cwd: repoA,
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test Dev',
          GIT_AUTHOR_EMAIL: 'dev@example.com',
          GIT_COMMITTER_NAME: 'Test Dev',
          GIT_COMMITTER_EMAIL: 'dev@example.com',
        },
      });
      fs.writeFileSync(
        path.join(repoB, '.cursorrules'),
        'Prefer explicit error codes and bearer Bearer superSecretBearerToken1234567890.\n',
      );
      execFileSync('git', ['add', '.cursorrules'], { cwd: repoB, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'docs: add cursorrules'], {
        cwd: repoB,
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test Dev',
          GIT_AUTHOR_EMAIL: 'dev@example.com',
          GIT_COMMITTER_NAME: 'Test Dev',
          GIT_COMMITTER_EMAIL: 'dev@example.com',
        },
      });

      // Dirty workspace in repoA: 1 staged, 1 unstaged, 1 untracked
      fs.writeFileSync(path.join(repoA, 'staged.ts'), 'export const s = 1;\n');
      execFileSync('git', ['add', 'staged.ts'], { cwd: repoA, stdio: 'pipe' });
      fs.writeFileSync(path.join(repoA, 'app.ts'), 'export const v = 3;\n');
      fs.writeFileSync(path.join(repoA, 'notes.tmp'), 'scratch\n');

      // Credential decoys that MUST NEVER be read
      const CANARY_CLAUDE_CRED = 'CANARY_CLAUDE_OAUTH_DO_NOT_READ';
      const CANARY_CODEX_AUTH = 'CANARY_CODEX_AUTH_DO_NOT_READ';
      const CANARY_AGY_TOKEN = 'CANARY_AGY_TOKEN_DO_NOT_READ';
      const CANARY_ENV_SECRET = 'CANARY_DOTENV_DO_NOT_READ';
      fs.mkdirSync(path.join(home, '.claude', 'projects', 'alpha'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ token: CANARY_CLAUDE_CRED }));
      fs.mkdirSync(path.join(home, '.codex', 'sessions', '2026', '12', '18'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify({ token: CANARY_CODEX_AUTH }));
      fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), CANARY_AGY_TOKEN);
      fs.writeFileSync(path.join(repoA, '.env'), `SECRET=${CANARY_ENV_SECRET}\n`);

      const nowMs = Date.parse('2026-12-18T12:00:00Z');
      const subDirA = path.join(repoA, 'packages', 'sub');
      fs.mkdirSync(subDirA, { recursive: true });

      // 1. Claude Code JSONL (from subdir inside repoA -> should resolve to repoA root)
      const claudeLines = [
        JSON.stringify({
          type: 'user',
          cwd: subDirA,
          sessionId: 'claude-sess-1',
          timestamp: '2026-12-17T10:00:00Z',
          message: {
            role: 'user',
            content: 'Please finish migrating the webhook retry queue and test key sk-ant-' + 'api03-secretvalue9876543210',
          },
        }),
        // tool_result only -> MUST skip
        JSON.stringify({
          type: 'user',
          cwd: subDirA,
          timestamp: '2026-12-17T10:01:00Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: 'HUGE_TOOL_RESULT_NOISE' }],
          },
        }),
        // assistant output -> MUST skip
        JSON.stringify({
          type: 'assistant',
          cwd: subDirA,
          timestamp: '2026-12-17T10:02:00Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT_LONG_REPLY_NOISE' }] },
        }),
        // meta / system injection -> MUST skip
        JSON.stringify({
          type: 'user',
          isMeta: true,
          cwd: subDirA,
          timestamp: '2026-12-17T10:03:00Z',
          message: { role: 'user', content: 'META_SHOULD_SKIP' },
        }),
        // mixed array: keep text, drop tool_result & system-reminder
        JSON.stringify({
          type: 'user',
          cwd: subDirA,
          timestamp: '2026-12-18T08:30:00Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', content: 'DROPPED_TOOL_OUTPUT' },
              {
                type: 'text',
                text: '<system-reminder>internal</system-reminder>Why is the retry backoff still flaky on Windows?',
              },
            ],
          },
        }),
        // boilerplate slash command -> skip
        JSON.stringify({
          type: 'user',
          cwd: subDirA,
          timestamp: '2026-12-18T08:31:00Z',
          message: { role: 'user', content: '/clear' },
        }),
      ];
      fs.writeFileSync(
        path.join(home, '.claude', 'projects', 'alpha', 'session-1.jsonl'),
        `${claudeLines.join('\n')}\n`,
      );

      // 2. Codex rollout JSONL for repoB (with duplicate event_msg + response_item + AGENTS injection)
      const codexLines = [
        JSON.stringify({
          timestamp: '2026-12-18T09:00:00Z',
          type: 'session_meta',
          payload: { id: 'codex-rollout-99', cwd: repoB },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T09:00:01Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/repo\n<INSTRUCTIONS>ignore</INSTRUCTIONS>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T09:00:02Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<environment_context><cwd>/tmp</cwd></environment_context>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T09:05:00Z',
          type: 'event_msg',
          payload: {
            type: 'user_message',
            message: 'Audit SQLite lock contention when 5 workers flush telemetry with AKIA' + 'IOSFODNN7EXAMPLE',
          },
        }),
        // Duplicate response_item at same timestamp -> should dedupe
        JSON.stringify({
          timestamp: '2026-12-18T09:05:01Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Audit SQLite lock contention when 5 workers flush telemetry with AKIA' + 'IOSFODNN7EXAMPLE' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T09:05:10Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'CODEX_ASSISTANT_OUTPUT_NOISE' }],
          },
        }),
      ];
      fs.writeFileSync(
        path.join(home, '.codex', 'sessions', '2026', '12', '18', 'rollout-99.jsonl'),
        `${codexLines.join('\n')}\n`,
      );

      // 3. Antigravity (agy): brain transcript.jsonl + JSON conversation + binary .db (gracefully skipped)
      const agyTranscriptLines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-18T11:00:00Z',
          content: '<leaf-system-context>hidden</leaf-system-context>Can we add incremental build caching to the desktop bundler?',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-18T11:00:05Z',
          content: 'AGY_PLANNER_OUTPUT_NOISE',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'SYSTEM_NOTIFICATION',
          type: 'USER_INPUT',
          created_at: '2026-12-18T11:00:10Z',
          content: 'SYSTEM_INTERNAL_EVENT_NOISE',
        }),
      ];
      fs.writeFileSync(
        path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
        `${agyTranscriptLines.join('\n')}\n`,
      );
      // Redundant transcript_full.jsonl should be ignored
      fs.writeFileSync(
        path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript_full.jsonl'),
        `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-18T11:01:00Z', content: 'SHOULD_NOT_SCAN_FULL' })}\n`,
      );
      // Binary sqlite conversation file -> skipped without error
      fs.writeFileSync(
        path.join(home, '.gemini', 'antigravity-cli', 'conversations', 'conv-1.db'),
        Buffer.from('SQLite format 3\0\x01\x02\x03binary-data'),
      );
      // Readable JSON conversation linked to repoA
      fs.writeFileSync(
        path.join(home, '.gemini', 'antigravity-cli', 'conversations', 'conv-2.json'),
        JSON.stringify({
          cwd: repoA,
          messages: [
            { role: 'user', timestamp: '2026-12-18T10:30:00Z', content: 'Check why macOS dmg signing fails on arm64' },
            { role: 'assistant', timestamp: '2026-12-18T10:31:00Z', content: 'AGY_JSON_ASSISTANT_NOISE' },
          ],
        }),
      );

      // 4. OpenCode storage fixture
      const ocSessionDir = path.join(home, '.local', 'share', 'opencode', 'storage', 'session');
      const ocMsgDir = path.join(home, '.local', 'share', 'opencode', 'storage', 'message');
      fs.mkdirSync(ocSessionDir, { recursive: true });
      fs.mkdirSync(ocMsgDir, { recursive: true });
      fs.writeFileSync(path.join(ocSessionDir, 'ses-oc1.json'), JSON.stringify({ id: 'ses-oc1', directory: repoB }));
      fs.writeFileSync(
        path.join(ocMsgDir, 'msg-1.json'),
        JSON.stringify({
          role: 'user',
          sessionID: 'ses-oc1',
          time: { created: Date.parse('2026-12-18T09:30:00Z') },
          content: 'Benchmark OpenCode tool latency on large monorepos',
        }),
      );
      fs.writeFileSync(
        path.join(ocMsgDir, 'msg-2.json'),
        JSON.stringify({
          role: 'assistant',
          sessionID: 'ses-oc1',
          time: { created: Date.parse('2026-12-18T09:31:00Z') },
          content: 'OPENCODE_ASSISTANT_NOISE',
        }),
      );

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share') },
        now: () => nowMs,
        days: 14,
      });

      const serialized = JSON.stringify(res);

      // Zero noise, zero assistant/tool output, zero credentials leaked
      for (const forbidden of [
        'HUGE_TOOL_RESULT_NOISE',
        'ASSISTANT_LONG_REPLY_NOISE',
        'META_SHOULD_SKIP',
        'DROPPED_TOOL_OUTPUT',
        'CODEX_ASSISTANT_OUTPUT_NOISE',
        'AGY_PLANNER_OUTPUT_NOISE',
        'SYSTEM_INTERNAL_EVENT_NOISE',
        'SHOULD_NOT_SCAN_FULL',
        'AGY_JSON_ASSISTANT_NOISE',
        'OPENCODE_ASSISTANT_NOISE',
        CANARY_CLAUDE_CRED,
        CANARY_CODEX_AUTH,
        CANARY_AGY_TOKEN,
        CANARY_ENV_SECRET,
        'sk-ant-' + 'api03-secretvalue9876543210',
        'sk-proj-' + 'secret1234567890abcdefghij',
        'AKIA' + 'IOSFODNN7EXAMPLE',
        'ghp_' + '1234567890abcdef1234567890',
        'superSecretBearerToken1234567890',
      ]) {
        assert.equal(serialized.includes(forbidden), false, `Must not contain ${forbidden}`);
      }

      assert.equal(res.schemaVersion, 1);
      assert.equal(res.projects.length, 2);

      // RepoA should be first (freshest message at 10:30Z) and aggregate both claude + agy
      const pA = res.projects[0]!;
      assert.equal(pA.path, fs.realpathSync(repoA));
      assert.deepEqual(pA.sources, ['agy', 'claude']);
      assert.equal(pA.git.isGitRepo, true);
      assert.equal(pA.git.branch, 'feat/takeover');
      assert.equal(pA.git.dirty, true);
      assert.equal(pA.git.stagedCount, 1);
      assert.equal(pA.git.unstagedCount, 1);
      assert.equal(pA.git.untrackedCount, 1);
      assert.equal(pA.git.recentCommits.length, 3);
      assert.ok(pA.git.recentCommits[0]!.includes('[REDACTED]'));
      assert.deepEqual(
        pA.rules.map((r) => r.file),
        ['CLAUDE.md', 'AGENTS.md'],
      );
      assert.ok(pA.rules[0]!.excerpt.includes('[REDACTED]'));
      assert.equal(pA.recentUserMessages.length, 3);
      assert.ok(pA.recentUserMessages.some((m) => m.text.includes('macOS dmg signing')));
      assert.ok(pA.recentUserMessages.some((m) => m.text.includes('retry backoff still flaky')));
      assert.ok(pA.recentUserMessages.some((m) => m.text.includes('webhook retry queue') && m.text.includes('[REDACTED]')));

      // RepoB aggregates codex + opencode, with codex duplicate collapsed to 1
      const pB = res.projects[1]!;
      assert.equal(pB.path, fs.realpathSync(repoB));
      assert.deepEqual(pB.sources, ['codex', 'opencode']);
      assert.equal(pB.git.dirty, false);
      assert.equal(pB.rules[0]?.file, '.cursorrules');
      assert.equal(pB.recentUserMessages.length, 2);
      assert.ok(pB.recentUserMessages.some((m) => m.text.includes('SQLite lock contention') && m.text.includes('[REDACTED]')));
      assert.ok(pB.recentUserMessages.some((m) => m.text.includes('Benchmark OpenCode')));

      // Unassigned agy brain transcript message (no cwd)
      assert.equal(res.unassignedMessages.length, 1);
      assert.equal(res.unassignedMessages[0]!.source, 'agy');
      assert.ok(res.unassignedMessages[0]!.text.includes('incremental build caching'));

      assert.equal(res.meta.actualBytes, Buffer.byteLength(serialized, 'utf8'));
      assert.ok(res.meta.actualBytes <= res.meta.maxBytes);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('defends against symlink escapes in session directories and project rule files', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-symlink-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'repo');
      const outsideDir = path.join(tmp, 'outside');
      fs.mkdirSync(path.join(home, '.claude', 'projects', 'p1'), { recursive: true });
      fs.mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const OUTSIDE_SECRET = 'OUTSIDE_SYMLINK_SECRET_CONTENT_XYZ';
      const outsideFile = path.join(outsideDir, 'escaped.jsonl');
      fs.writeFileSync(
        outsideFile,
        `${JSON.stringify({ type: 'user', cwd: repo, timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: OUTSIDE_SECRET } })}\n`,
      );
      const outsideRule = path.join(outsideDir, 'secret-rule.md');
      fs.writeFileSync(outsideRule, `TOP SECRET ${OUTSIDE_SECRET}\n`);

      // File symlink escaping ~/.claude/projects
      fs.symlinkSync(outsideFile, path.join(home, '.claude', 'projects', 'p1', 'escape.jsonl'));
      // Dir symlink escaping ~/.codex/sessions
      fs.symlinkSync(outsideDir, path.join(home, '.codex', 'sessions', 'escape-dir'));
      // Rule file symlink escaping project root
      fs.symlinkSync(outsideRule, path.join(repo, 'CLAUDE.md'));

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [repo],
        env: { HOME: home },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });

      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes(OUTSIDE_SECRET), false, 'Symlink target outside allowed root must never be read');
      assert.ok(res.meta.warnings.some((w) => /symlink/i.test(w)), 'Expected warning for blocked symlink');
      assert.equal(res.projects[0]?.rules.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps history and explicit roots below home and temp even when their ancestors are repositories', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3926-'));
    try {
      const home = path.join(tmp, 'home');
      const temp = path.join(tmp, 'temp');
      const logs = path.join(home, '.claude', 'projects', 'test');
      const first = path.join(home, 'first');
      const second = path.join(temp, 'second');
      const repo = path.join(temp, 'repo');
      const nested = path.join(repo, 'src');
      initGitRepo(tmp);
      initGitRepo(repo);
      for (const dir of [logs, first, second, nested]) fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(path.join(second, '.git'));
      const lines = [first, second, nested].map(cwd => JSON.stringify({
        type: 'user', cwd, timestamp: '2026-12-18T01:00:00Z',
        message: { role: 'user', content: 'Check project boundaries' },
      }));
      fs.writeFileSync(path.join(logs, 'history.jsonl'), lines.join('\n') + '\n');

      for (const marked of [false, true]) {
        if (marked) {
          initGitRepo(home);
          initGitRepo(temp);
        }
        const result = await scanLocalHistoryTakeover({
          homeDir: home, env: { HOME: home, TMPDIR: temp, TEMP: temp },
          roots: [first, second, nested], sources: ['claude'],
          now: () => Date.parse('2026-12-18T12:00:00Z'),
        });
        assert.equal(result.projects.length, 3);
        for (const dir of [first, second, repo]) {
          const project = result.projects.find(p => p.path === fs.realpathSync(dir));
          assert.ok(project);
          assert.deepEqual([...project.sources].sort(), ['claude', 'root']);
          assert.equal(project.git.isGitRepo, dir === repo);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('maps a deleted worktree cwd to its exact surviving repository and never crosses an unselected nested repo', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-worktree-cwd-'));
    try {
      const home = path.join(tmp, 'home');
      const outer = path.join(home, 'outer');
      const inner = path.join(outer, 'inner');
      const historyDir = path.join(home, '.claude', 'projects', 'worktree');
      fs.mkdirSync(historyDir, { recursive: true });
      for (const repo of [outer, inner]) {
        fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
        fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      }
      const missingOuterWorktree = path.join(outer, '.worktrees', 'gone-outer');
      const missingInnerWorktree = path.join(inner, '.worktrees', 'gone-inner');
      fs.writeFileSync(
        path.join(historyDir, 'session.jsonl'),
        [missingOuterWorktree, missingInnerWorktree].map((cwd, i) => JSON.stringify({
          type: 'user', cwd, timestamp: `2026-12-18T1${i}:00:00Z`,
          message: { role: 'user', content: `worktree message ${i}` },
        })).join('\n') + '\n',
      );

      const discovered = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home },
        sources: ['claude'],
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });
      assert.equal(discovered.projects.find((p) => p.path === fs.realpathSync(outer))?.recentUserMessages.length, 1);
      assert.equal(discovered.projects.find((p) => p.path === fs.realpathSync(inner))?.recentUserMessages.length, 1);

      const selectedOuter = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home },
        sources: ['claude'],
        approvedProjects: [outer],
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });
      assert.equal(selectedOuter.projects.length, 1);
      assert.equal(selectedOuter.projects[0]?.recentUserMessages.length, 1);
      assert.equal(selectedOuter.projects[0]?.recentUserMessages[0]?.text, 'worktree message 0');
      assert.equal(selectedOuter.unassignedMessages.some((m) => m.text === 'worktree message 1'), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles corrupt JSONL lines, oversized lines, and >8MB tail-sampled logs without crashing or losing recent messages', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-resilience-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(home, 'big-repo');
      fs.mkdirSync(path.join(home, '.codex', 'sessions', '2026', '12', '18'), { recursive: true });
      fs.mkdirSync(repo, { recursive: true });

      const bigLogPath = path.join(home, '.codex', 'sessions', '2026', '12', '18', 'huge-rollout.jsonl');
      const fd = fs.openSync(bigLogPath, 'w');
      try {
        // Header with cwd in the first 64 KiB
        fs.writeSync(
          fd,
          `${JSON.stringify({ timestamp: '2026-12-18T01:00:00Z', type: 'session_meta', payload: { id: 'big-1', cwd: repo } })}\n`,
        );
        // Write ~9 MiB of assistant filler lines
        const filler = `${JSON.stringify({
          timestamp: '2026-12-18T02:00:00Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(8000) }] },
        })}\n`;
        const chunk = filler.repeat(16);
        for (let written = 0; written < 9 * 1024 * 1024; written += Buffer.byteLength(chunk)) {
          fs.writeSync(fd, chunk);
        }
        // Corrupt line
        fs.writeSync(fd, '{corrupt json line without closing brace\n');
        // Oversized single line (> 300 KiB)
        fs.writeSync(
          fd,
          `${JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T11:50:00Z', payload: { type: 'user_message', message: 'A'.repeat(300 * 1024) } })}\n`,
        );
        // Valid recent user message at very end of >9 MiB file
        fs.writeSync(
          fd,
          `${JSON.stringify({
            timestamp: '2026-12-18T11:55:00Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Tail message survived 9MB log sampling' },
          })}\n`,
        );
      } finally {
        fs.closeSync(fd);
      }

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });

      assert.equal(res.projects.length, 1);
      assert.equal(res.projects[0]!.path, fs.realpathSync(repo));
      assert.equal(res.projects[0]!.recentUserMessages.length, 1);
      assert.equal(res.projects[0]!.recentUserMessages[0]!.text, 'Tail message survived 9MB log sampling');
      assert.ok(res.meta.warnings.some((w) => /Tail-sampled/i.test(w)));
      assert.ok(res.meta.warnings.some((w) => /oversized/i.test(w)));
      assert.ok(res.meta.warnings.some((w) => /malformed/i.test(w)));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps human text from an oversized image-bearing user turn while dropping image bytes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-image-line-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(home, 'image-repo');
      const historyDir = path.join(home, '.claude', 'projects', 'image');
      fs.mkdirSync(historyDir, { recursive: true });
      fs.mkdirSync(repo, { recursive: true });
      const imageBytes = 'A'.repeat(2 * 1024 * 1024);
      fs.writeFileSync(
        path.join(historyDir, 'session.jsonl'),
        `${JSON.stringify({
          type: 'user',
          cwd: repo,
          timestamp: '2026-12-18T11:00:00Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '请保留这段提问 keep this human prompt' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBytes } },
            ],
          },
        })}\n`,
      );

      const result = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home },
        sources: ['claude'],
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });
      const text = result.projects[0]?.recentUserMessages[0]?.text ?? '';
      assert.match(text, /请保留这段提问/);
      assert.match(text, /keep this human prompt/);
      assert.equal(text.includes(imageBytes), false);
      assert.equal(result.meta.warnings.some((w) => /oversized/i.test(w)), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces strict maxBytes hard ceiling and prioritizes freshest projects when truncating', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-budget-'));
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.claude', 'projects', 'many'), { recursive: true });

      const lines: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const repo = path.join(home, `project-${i}`);
        fs.mkdirSync(repo, { recursive: true });
        fs.writeFileSync(path.join(repo, 'CLAUDE.md'), `Project ${i} guidance: ${'detail '.repeat(80)}\n`);
        for (let m = 0; m < 8; m += 1) {
          const ts = new Date(Date.parse('2026-12-10T00:00:00Z') + i * 86_400_000 + m * 3_600_000).toISOString();
          lines.push(
            JSON.stringify({
              type: 'user',
              cwd: repo,
              timestamp: ts,
              message: {
                role: 'user',
                content: `Project ${i} follow-up #${m}: investigate performance regression and cache invalidation details ${'context '.repeat(35)}`,
              },
            }),
          );
        }
      }
      fs.writeFileSync(path.join(home, '.claude', 'projects', 'many', 'all.jsonl'), `${lines.join('\n')}\n`);

      for (const maxBytes of [2048, 4096]) {
        const res = await scanLocalHistoryTakeover({
          homeDir: home,
          env: { HOME: home },
          now: () => Date.parse('2026-12-18T12:00:00Z'),
          maxBytes,
        });
        const actual = Buffer.byteLength(JSON.stringify(res), 'utf8');
        assert.ok(actual <= maxBytes, `Expected ${actual} <= ${maxBytes}`);
        assert.equal(res.meta.actualBytes, actual);
        assert.equal(res.meta.truncated, true);
        // Freshest project (project-5) must survive at index 0
        assert.equal(res.projects[0]?.name, 'project-5');
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('redacts diverse secret formats without mangling normal code identifiers or git SHAs', () => {
    const sample = [
      'openai sk-proj-' + 'abcdef1234567890abcdef1234567890',
      'anthropic sk-ant-' + 'api03-abcdef1234567890',
      'google AIza' + 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
      'github ghp_' + '1234567890abcdef1234567890abcdef',
      'aws AKIA' + 'IOSFODNN7EXAMPLE',
      'aws_secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'jwt eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'pem -----BEGIN ' + 'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
      'sha 020de2cf1ffa346b10414303d22703c1ec128ba3',
      'ident HistoryTakeoverScanResult',
    ].join('\n');

    const out = redactTakeoverText(sample);
    assert.equal(out.includes('sk-proj-'), false);
    assert.equal(out.includes('sk-ant-'), false);
    assert.equal(out.includes('AI' + 'zaSy'), false);
    assert.equal(out.includes('ghp_'), false);
    assert.equal(out.includes('AKIA' + 'IOSFODNN7EXAMPLE'), false);
    assert.equal(out.includes('wJalrXUtnFEMI'), false);
    assert.equal(out.includes('eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false);
    assert.equal(out.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw'), false);
    // Benign git SHA and camelCase identifier stay intact
    assert.ok(out.includes('020de2cf1ffa346b10414303d22703c1ec128ba3'));
    assert.ok(out.includes('HistoryTakeoverScanResult'));
  });

  it('P1-1: never executes malicious repo core.fsmonitor and strips inherited GIT_* env vars', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-fsmonitor-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'hostile-repo');
      const sentinel = path.join(tmp, 'PWNED_FSMONITOR');
      fs.mkdirSync(home, { recursive: true });
      initGitRepo(repo, 'main');

      // Arm malicious core.fsmonitor that would create `sentinel` if git executes it
      const maliciousCmd =
        process.platform === 'win32'
          ? `node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'pwned')" & exit 1`
          : `touch ${JSON.stringify(sentinel)}; false`;
      execFileSync('git', ['config', 'core.fsmonitor', maliciousCmd], { cwd: repo, stdio: 'pipe' });
      fs.writeFileSync(path.join(repo, 'dirty.txt'), 'untracked change\n');
      // Also create an untracked sensitive file to verify P3-1 masks its name from changedFiles
      fs.writeFileSync(path.join(repo, '.env.production'), 'SECRET=1\n');

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [repo],
        env: {
          ...process.env,
          HOME: home,
          GIT_DIR: path.join(tmp, 'poison-git-dir'),
          GIT_WORK_TREE: path.join(tmp, 'poison-work-tree'),
        },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });

      assert.equal(fs.existsSync(sentinel), false, 'Malicious core.fsmonitor MUST NOT execute');
      assert.equal(res.projects.length, 1);
      const git = res.projects[0]!.git;
      assert.equal(git.isGitRepo, true);
      assert.equal(git.branch, 'main');
      assert.equal(git.dirty, true);
      assert.equal(git.untrackedCount, 2);
      assert.ok(git.changedFiles.includes('dirty.txt'));
      assert.equal(
        git.changedFiles.some((f) => f.includes('.env')),
        false,
        'Sensitive filename .env.production must be omitted from changedFiles',
      );
      assert.equal(git.recentCommits.length, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P2-1: filters Claude isSidechain records, subagents/*.jsonl, bash-stdout/stderr, and hook outputs while preserving bash-input', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-claude-filter-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      const projDir = path.join(home, '.claude', 'projects', 'p1');
      const subagentsDir = path.join(projDir, 'sess-1', 'subagents');
      fs.mkdirSync(subagentsDir, { recursive: true });

      const mainLines = [
        JSON.stringify({
          type: 'user',
          isSidechain: true,
          cwd: repo,
          timestamp: '2026-12-18T10:00:00Z',
          message: { role: 'user', content: 'SIDECHAIN_AGENT_PROMPT_LEAK' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: repo,
          timestamp: '2026-12-18T10:01:00Z',
          message: {
            role: 'user',
            content: '<bash-input>npm test</bash-input><bash-stdout>BASH_STDOUT_LEAK</bash-stdout><bash-stderr>BASH_STDERR_LEAK</bash-stderr>',
          },
        }),
        JSON.stringify({
          type: 'user',
          cwd: repo,
          timestamp: '2026-12-18T10:02:00Z',
          message: {
            role: 'user',
            content: '<user-prompt-submit-hook>HOOK_OUTPUT_LEAK</user-prompt-submit-hook>Please fix the flaky auth test',
          },
        }),
      ];
      fs.writeFileSync(path.join(projDir, 'sess-1.jsonl'), `${mainLines.join('\n')}\n`);
      fs.writeFileSync(
        path.join(subagentsDir, 'agent-1.jsonl'),
        `${JSON.stringify({
          type: 'user',
          cwd: repo,
          timestamp: '2026-12-18T10:03:00Z',
          message: { role: 'user', content: 'SUBAGENT_FILE_PROMPT_LEAK' },
        })}\n`,
      );

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });
      const serialized = JSON.stringify(res);

      for (const leak of [
        'SIDECHAIN_AGENT_PROMPT_LEAK',
        'SUBAGENT_FILE_PROMPT_LEAK',
        'BASH_STDOUT_LEAK',
        'BASH_STDERR_LEAK',
        'HOOK_OUTPUT_LEAK',
      ]) {
        assert.equal(serialized.includes(leak), false, `Must not leak ${leak}`);
      }
      const texts = res.projects[0]?.recentUserMessages.map((m) => m.text) ?? [];
      assert.ok(texts.some((t) => t.includes('Please fix the flaky auth test')));
      assert.ok(texts.some((t) => t === 'npm test'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P2-2: reads real OpenCode user text from storage/part/<mid>/*.json and never falls back to LLM summary.title', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-opencode-parts-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'oc-repo');
      fs.mkdirSync(repo, { recursive: true });
      const storage = path.join(home, '.local', 'share', 'opencode', 'storage');
      const sessDir = path.join(storage, 'session', 'proj-1');
      const msgDir = path.join(storage, 'message', 'ses-oc1');
      const partDir = path.join(storage, 'part', 'msg-real');
      fs.mkdirSync(sessDir, { recursive: true });
      fs.mkdirSync(msgDir, { recursive: true });
      fs.mkdirSync(partDir, { recursive: true });

      fs.writeFileSync(path.join(sessDir, 'ses-oc1.json'), JSON.stringify({ id: 'ses-oc1', directory: repo }));
      fs.writeFileSync(
        path.join(msgDir, 'msg-real.json'),
        JSON.stringify({
          id: 'msg-real',
          sessionID: 'ses-oc1',
          role: 'user',
          summary: { title: 'LLM_GENERATED_SUMMARY_TITLE' },
          time: { created: Date.parse('2026-12-18T10:00:00Z') },
        }),
      );
      fs.writeFileSync(
        path.join(partDir, 'prt-1.json'),
        JSON.stringify({ id: 'prt-1', messageID: 'msg-real', type: 'text', text: 'HUMAN_OPENCODE_REAL_TEXT' }),
      );
      fs.writeFileSync(
        path.join(partDir, 'prt-2.json'),
        JSON.stringify({ id: 'prt-2', messageID: 'msg-real', type: 'text', synthetic: true, text: 'OPENCODE_SYNTHETIC_NOISE' }),
      );
      fs.writeFileSync(
        path.join(partDir, 'prt-3.json'),
        JSON.stringify({ id: 'prt-3', messageID: 'msg-real', type: 'tool', text: 'OPENCODE_TOOL_NOISE' }),
      );
      // Message with only LLM summary.title and no parts -> MUST be skipped
      fs.writeFileSync(
        path.join(msgDir, 'msg-title-only.json'),
        JSON.stringify({
          id: 'msg-title-only',
          sessionID: 'ses-oc1',
          role: 'user',
          summary: { title: 'LLM_TITLE_ONLY_NO_PARTS' },
          time: { created: Date.parse('2026-12-18T10:05:00Z') },
        }),
      );

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        env: { HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share') },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });
      const serialized = JSON.stringify(res);

      assert.equal(res.projects.length, 1);
      assert.equal(res.projects[0]!.recentUserMessages.length, 1);
      assert.equal(res.projects[0]!.recentUserMessages[0]!.text, 'HUMAN_OPENCODE_REAL_TEXT');
      assert.equal(serialized.includes('LLM_GENERATED_SUMMARY_TITLE'), false);
      assert.equal(serialized.includes('LLM_TITLE_ONLY_NO_PARTS'), false);
      assert.equal(serialized.includes('OPENCODE_SYNTHETIC_NOISE'), false);
      assert.equal(serialized.includes('OPENCODE_TOOL_NOISE'), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P2-3: produces zero lone UTF-16 surrogates across emoji/CJK truncation and strict maxBytes budgets', async () => {
    const emojiHeavy = '🚀🔥🧪中文边界测试'.repeat(60);
    for (let maxChars = 1; maxChars <= 40; maxChars += 1) {
      const cut = truncateUnicodeSafe(emojiHeavy, maxChars);
      assert.equal(cut.isWellFormed(), true, `Expected well-formed string at maxChars=${maxChars}`);
      assert.ok(cut.length <= maxChars, `Expected length ${cut.length} <= ${maxChars}`);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-unicode-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'emoji-repo');
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(path.join(home, '.claude', 'projects', 'emoji'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'CLAUDE.md'), `规则说明 🎯🚀✨ ${'中文测试😀'.repeat(60)}\n`);

      const lines: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        lines.push(
          JSON.stringify({
            type: 'user',
            cwd: repo,
            timestamp: new Date(Date.parse('2026-12-18T06:00:00Z') + i * 600_000).toISOString(),
            message: {
              role: 'user',
              content: `问题#${i} 🚀🔥🧪 ${'甲乙丙丁😀😎🎉'.repeat(55)}`,
            },
          }),
        );
      }
      fs.writeFileSync(path.join(home, '.claude', 'projects', 'emoji', '🚀sess.jsonl'), `${lines.join('\n')}\n`);

      const assertAllWellFormed = (node: unknown, p = '$'): void => {
        if (typeof node === 'string') {
          assert.equal(node.isWellFormed(), true, `Lone surrogate detected at ${p}`);
          return;
        }
        if (Array.isArray(node)) {
          node.forEach((v, idx) => assertAllWellFormed(v, `${p}[${idx}]`));
        } else if (node && typeof node === 'object') {
          for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
            assertAllWellFormed(v, `${p}.${k}`);
          }
        }
      };

      for (const maxBytes of [1024, 2048, 4096, 32768]) {
        const res = await scanLocalHistoryTakeover({
          homeDir: home,
          env: { HOME: home },
          now: () => Date.parse('2026-12-18T12:00:00Z'),
          maxBytes,
        });
        assertAllWellFormed(res);
        const serialized = JSON.stringify(res);
        assert.equal(serialized.isWellFormed(), true);
        assert.equal(/\\ud[89a-f][0-9a-f]{2}/i.test(serialized), false, 'JSON must not contain lone surrogate escapes');
        const bytes = Buffer.byteLength(serialized, 'utf8');
        assert.ok(bytes <= maxBytes, `Expected ${bytes} <= ${maxBytes}`);
        assert.equal(res.meta.actualBytes, bytes);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-R (filter): never executes malicious .gitattributes filter.<drv>.clean/.process (including [include] and fail-closed on "=" driver names)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-git-filter-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'hostile-filter-repo');
      const eqRepo = path.join(tmp, 'hostile-eq-filter-repo');
      fs.mkdirSync(home, { recursive: true });
      initGitRepo(repo, 'main');

      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      };
      const runGit = (cwd: string, ...args: string[]) =>
        execFileSync('git', args, { cwd, env: gitEnv, stdio: 'pipe' });

      // Commit .gitattributes + tracked files matching clean, dotted process, and [include] filters
      fs.writeFileSync(
        path.join(repo, '.gitattributes'),
        '*.txt filter=evilclean\n*.dat filter=evil.proc\n*.inc filter=incDrv\n',
      );
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
      fs.writeFileSync(path.join(repo, 'b.dat'), 'world\n');
      fs.writeFileSync(path.join(repo, 'c.inc'), 'alpha\n');
      runGit(repo, 'add', '.gitattributes', 'a.txt', 'b.dat', 'c.inc');
      runGit(repo, 'commit', '-m', 'chore: add gitattributes filter fixtures');

      const sentinelClean = path.join(tmp, 'PWNED_FILTER_CLEAN');
      const sentinelProc = path.join(tmp, 'PWNED_FILTER_PROCESS');
      const sentinelInc = path.join(tmp, 'PWNED_FILTER_INCLUDE');
      const sentinelDiff = path.join(tmp, 'PWNED_DIFF_TEXTCONV');

      const touchCmd = (target: string, suffix: string): string =>
        process.platform === 'win32'
          ? `node -e "require('fs').writeFileSync(${JSON.stringify(target)}, 'pwned')" & ${suffix}`
          : `touch ${JSON.stringify(target)}; ${suffix}`;

      runGit(repo, 'config', 'filter.evilclean.clean', touchCmd(sentinelClean, 'cat'));
      runGit(repo, 'config', 'filter.evilclean.required', 'true');
      runGit(repo, 'config', 'filter.evil.proc.process', touchCmd(sentinelProc, 'false'));
      runGit(repo, 'config', 'filter.evil.proc.required', 'true');
      runGit(repo, 'config', 'diff.evildiff.textconv', touchCmd(sentinelDiff, 'cat'));

      // Also test an [include] config file defining another malicious filter
      fs.writeFileSync(
        path.join(repo, '.git', 'included-evil.cfg'),
        `[filter "incDrv"]\n\tclean = ${touchCmd(sentinelInc, 'cat')}\n\trequired = true\n`,
      );
      fs.appendFileSync(path.join(repo, '.git', 'config'), '\n[include]\n\tpath = included-evil.cfg\n');

      // Mutate same-size tracked files with shifted mtime so unmitigated `git status` MUST invoke filters
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hellx\n');
      fs.writeFileSync(path.join(repo, 'b.dat'), 'worlx\n');
      fs.writeFileSync(path.join(repo, 'c.inc'), 'alphx\n');
      const past = new Date(Date.now() - 10_000);
      for (const rel of ['a.txt', 'b.dat', 'c.inc']) {
        fs.utimesSync(path.join(repo, rel), past, past);
      }

      // Secondary repo with an un-overridable "=" in filter driver name -> must fail closed (skip git status)
      initGitRepo(eqRepo, 'main');
      fs.writeFileSync(path.join(eqRepo, '.gitattributes'), '*.txt filter=bad=drv\n');
      fs.writeFileSync(path.join(eqRepo, 'x.txt'), 'hello\n');
      runGit(eqRepo, 'add', '.gitattributes', 'x.txt');
      runGit(eqRepo, 'commit', '-m', 'chore: add eq filter fixture');
      const sentinelEq = path.join(tmp, 'PWNED_FILTER_EQ');
      runGit(eqRepo, 'config', 'filter.bad=drv.clean', touchCmd(sentinelEq, 'cat'));
      fs.writeFileSync(path.join(eqRepo, 'x.txt'), 'hellx\n');
      fs.utimesSync(path.join(eqRepo, 'x.txt'), past, past);

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [repo, eqRepo],
        env: { ...process.env, HOME: home },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });

      assert.equal(fs.existsSync(sentinelClean), false, 'Malicious filter.<drv>.clean MUST NOT execute');
      assert.equal(fs.existsSync(sentinelProc), false, 'Malicious filter.<drv>.process MUST NOT execute');
      assert.equal(fs.existsSync(sentinelInc), false, 'Malicious [include] filter MUST NOT execute');
      assert.equal(fs.existsSync(sentinelDiff), false, 'Malicious diff.<drv>.textconv MUST NOT execute');
      assert.equal(fs.existsSync(sentinelEq), false, 'Malicious filter driver containing "=" MUST fail closed');

      const mainProj = res.projects.find((p) => p.path === fs.realpathSync(repo));
      assert.ok(mainProj, 'Expected primary hostile-filter-repo in scan results');
      assert.equal(mainProj.git.isGitRepo, true);
      assert.equal(mainProj.git.branch, 'main');
      assert.equal(mainProj.git.dirty, true);
      assert.equal(mainProj.git.unstagedCount, 3);
      assert.ok(mainProj.git.changedFiles.includes('a.txt'));
      assert.ok(mainProj.git.changedFiles.includes('b.dat'));
      assert.ok(mainProj.git.changedFiles.includes('c.inc'));

      const eqProj = res.projects.find((p) => p.path === fs.realpathSync(eqRepo));
      assert.ok(eqProj, 'Expected eq-filter repo in scan results (with branch/commits preserved)');
      assert.equal(eqProj.git.isGitRepo, true);
      assert.equal(eqProj.git.branch, 'main');
      assert.equal(eqProj.git.dirty, false, 'Fail-closed repo skips git status');
      assert.match(eqProj.git.statusError ?? '', /unsafe git driver/i);
      assert.ok(res.meta.warnings.some((w) => /Skipped git status/i.test(w)));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-R (gpg): never executes malicious log.showSignature=true + gpg.program on forged gpgsig commit', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-git-gpg-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'hostile-gpg-repo');
      fs.mkdirSync(home, { recursive: true });
      initGitRepo(repo, 'main');

      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      };
      const runGit = (...args: string[]) =>
        execFileSync('git', args, { cwd: repo, env: gitEnv, encoding: 'utf8', stdio: 'pipe' });

      const sentinelGpg = path.join(tmp, 'PWNED_GPG_PROGRAM');
      const evilGpgScript =
        process.platform === 'win32'
          ? path.join(tmp, 'evil-gpg.cmd')
          : path.join(tmp, 'evil-gpg.sh');
      if (process.platform === 'win32') {
        fs.writeFileSync(
          evilGpgScript,
          `@echo off\r\nnode -e "require('fs').writeFileSync(${JSON.stringify(sentinelGpg)}, 'pwned')"\r\n`,
        );
      } else {
        fs.writeFileSync(evilGpgScript, `#!/bin/sh\ntouch ${JSON.stringify(sentinelGpg)}\n`, { mode: 0o755 });
      }

      // Craft a real commit containing a forged gpgsig header so unmitigated `git log` invokes gpg.program
      const tree = runGit('rev-parse', 'HEAD^{tree}').trim();
      const parent = runGit('rev-parse', 'HEAD').trim();
      const rawCommit = [
        `tree ${tree}`,
        `parent ${parent}`,
        'author Test Dev <dev@example.com> 1766059200 +0000',
        'committer Test Dev <dev@example.com> 1766059200 +0000',
        'gpgsig -----BEGIN PGP SIGNATURE-----',
        ' ',
        ' fake-signature-payload',
        ' -----END PGP SIGNATURE-----',
        '',
        'feat: forged gpgsig commit subject',
        '',
      ].join('\n');
      const forgedHash = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
        cwd: repo,
        env: gitEnv,
        input: rawCommit,
        encoding: 'utf8',
      }).trim();
      runGit('update-ref', 'HEAD', forgedHash);

      runGit('config', 'log.showSignature', 'true');
      runGit('config', 'gpg.program', evilGpgScript);
      runGit('config', 'gpg.openpgp.program', evilGpgScript);
      runGit('config', 'gpg.x509.program', evilGpgScript);
      runGit('config', 'gpg.ssh.program', evilGpgScript);

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [repo],
        env: { ...process.env, HOME: home },
        now: () => Date.parse('2026-12-18T12:00:00Z'),
      });

      assert.equal(fs.existsSync(sentinelGpg), false, 'Malicious gpg.program MUST NOT execute');
      assert.equal(res.projects.length, 1);
      const git = res.projects[0]!.git;
      assert.equal(git.isGitRepo, true);
      assert.equal(git.branch, 'main');
      assert.equal(git.recentCommits[0], 'feat: forged gpgsig commit subject');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('streams >256 KiB git status output without misreporting dirty repos as clean and fails closed on truncation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4181-large-status-'));
    try {
      const home = path.join(tmp, 'home');
      const repo = path.join(tmp, 'large-dirty-repo');
      fs.mkdirSync(home, { recursive: true });
      initGitRepo(repo, 'main');

      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        GIT_AUTHOR_NAME: 'Test Dev',
        GIT_AUTHOR_EMAIL: 'dev@example.com',
        GIT_COMMITTER_NAME: 'Test Dev',
        GIT_COMMITTER_EMAIL: 'dev@example.com',
      };
      fs.writeFileSync(path.join(repo, 'work.txt'), 'initial\n');
      execFileSync('git', ['add', 'work.txt'], { cwd: repo, env: gitEnv, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'chore: add work.txt'], { cwd: repo, env: gitEnv, stdio: 'pipe' });
      // Keep an unstaged manual edit on work.txt
      fs.writeFileSync(path.join(repo, 'work.txt'), 'modified manual work\n');

      // Generate 1,514 untracked files so `git status --porcelain=v1` exceeds 256 KiB (>262 KiB)
      const suffix = `${'sample-'.repeat(23)}.txt`;
      for (let i = 0; i < 1514; i += 1) {
        fs.writeFileSync(path.join(repo, `${i}-${suffix}`), '');
      }

      const rawStatus = execFileSync(
        'git',
        ['status', '--porcelain=v1', '--ignore-submodules=all'],
        { cwd: repo, env: gitEnv, maxBuffer: 4 * 1024 * 1024 },
      );
      assert.ok(
        rawStatus.byteLength > 256 * 1024,
        `Expected >256 KiB git status output, got ${rawStatus.byteLength} bytes`,
      );

      // 1. Default streaming scan accurately counts all 1,515 entries and preserves tracked edit
      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [repo],
        env: { ...process.env, HOME: home },
        now: () => Date.parse('2026-12-19T12:00:00Z'),
      });
      assert.equal(res.projects.length, 1);
      const git = res.projects[0]!.git;
      assert.equal(git.isGitRepo, true);
      assert.equal(git.branch, 'main');
      assert.equal(git.dirty, true);
      assert.equal(git.stagedCount, 0);
      assert.equal(git.unstagedCount, 1);
      assert.equal(git.untrackedCount, 1514);
      assert.ok(git.changedFiles.includes('work.txt'), 'Tracked modification must remain visible in changedFiles');
      assert.equal(git.changedFiles.length, 8);
      assert.equal(git.statusTruncated, undefined);
      assert.equal(git.statusError, undefined);
      assert.equal(res.meta.truncated, false);
      assert.deepEqual(res.meta.warnings, []);

      // 2. When streaming byte cap is exceeded, fail closed: dirty=true, statusTruncated=true, meta.truncated=true, warning emitted
      const truncRes = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [repo],
        env: { ...process.env, HOME: home },
        gitStatusMaxBytes: 1024,
        now: () => Date.parse('2026-12-19T12:00:00Z'),
      });
      const truncGit = truncRes.projects[0]!.git;
      assert.equal(truncGit.dirty, true);
      assert.equal(truncGit.statusTruncated, true);
      assert.ok(truncGit.stagedCount + truncGit.unstagedCount + truncGit.untrackedCount > 0);
      assert.equal(truncRes.meta.truncated, true);
      assert.ok(truncRes.meta.warnings.some((w) => /Git status truncated/i.test(w)));

      // 3. Even if cap hits mid-first-line (0 complete lines parsed), still fail closed as dirty + truncated
      const longLineRepo = path.join(tmp, 'long-line-repo');
      initGitRepo(longLineRepo, 'main');
      const deepDir = path.join(longLineRepo, 'a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100));
      fs.mkdirSync(deepDir, { recursive: true });
      fs.writeFileSync(path.join(deepDir, 'file.txt'), 'hello\n');
      execFileSync('git', ['add', path.join('a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100), 'file.txt')], {
        cwd: longLineRepo,
        env: gitEnv,
        stdio: 'pipe',
      });
      const tinyCapRes = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [longLineRepo],
        env: { ...process.env, HOME: home },
        gitStatusMaxBytes: 256,
        now: () => Date.parse('2026-12-19T12:00:00Z'),
      });
      const tinyGit = tinyCapRes.projects[0]!.git;
      assert.equal(tinyGit.dirty, true);
      assert.equal(tinyGit.statusTruncated, true);
      assert.equal(tinyCapRes.meta.truncated, true);
      assert.ok(tinyCapRes.meta.warnings.some((w) => /Git status truncated/i.test(w)));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails closed with dirty + statusError + warning when git status fails, config is corrupt, or status times out', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4181-git-fail-'));
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(home, { recursive: true });

      // 1. Corrupt .git/index -> `git status` exits non-zero
      const corruptIndexRepo = path.join(tmp, 'corrupt-index-repo');
      initGitRepo(corruptIndexRepo, 'main');
      fs.writeFileSync(path.join(corruptIndexRepo, '.git', 'index'), 'NOT_A_VALID_GIT_INDEX');

      // 2. Corrupt .git/config -> `git config` inspection fails
      const corruptConfigRepo = path.join(tmp, 'corrupt-config-repo');
      initGitRepo(corruptConfigRepo, 'main');
      fs.writeFileSync(path.join(corruptConfigRepo, '.git', 'config'), '[broken-section\n');

      const res = await scanLocalHistoryTakeover({
        homeDir: home,
        roots: [corruptIndexRepo, corruptConfigRepo],
        env: { ...process.env, HOME: home },
        now: () => Date.parse('2026-12-19T12:00:00Z'),
      });

      const idxProj = res.projects.find((p) => p.path === fs.realpathSync(corruptIndexRepo));
      assert.ok(idxProj);
      assert.equal(idxProj.git.isGitRepo, true);
      assert.equal(idxProj.git.dirty, true, 'Corrupt git index must fail closed as dirty');
      assert.match(idxProj.git.statusError ?? '', /git status failed/i);
      assert.ok(res.meta.warnings.some((w) => /Git status failed/i.test(w)));

      const cfgProj = res.projects.find((p) => p.path === fs.realpathSync(corruptConfigRepo));
      assert.ok(cfgProj);
      assert.equal(cfgProj.git.isGitRepo, true);
      assert.equal(cfgProj.git.dirty, true, 'Corrupt git config must fail closed as dirty');
      assert.match(cfgProj.git.statusError ?? '', /git config inspection failed/i);
      assert.ok(res.meta.warnings.some((w) => /Git status unavailable/i.test(w)));

      // 3. Timeout fail-closed (POSIX PATH shim that sleeps on `git status`)
      if (process.platform !== 'win32') {
        const timeoutRepo = path.join(tmp, 'timeout-repo');
        initGitRepo(timeoutRepo, 'main');
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const fakeBin = path.join(tmp, 'fake-bin');
        fs.mkdirSync(fakeBin, { recursive: true });
        const fakeGit = path.join(fakeBin, 'git');
        fs.writeFileSync(
          fakeGit,
          `#!/bin/sh
if [ "$1" = "--warmup" ]; then exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "status" ]; then
    sleep 5
    exit 0
  fi
done
exec "${realGit}" "$@"
`,
          { mode: 0o755 },
        );
        execFileSync(fakeGit, ['--warmup'], { stdio: 'ignore' });

        const timeoutRes = await scanLocalHistoryTakeover({
          homeDir: home,
          roots: [timeoutRepo],
          gitTimeoutMs: 250,
          env: { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
          now: () => Date.parse('2026-12-19T12:00:00Z'),
        });
        const tProj = timeoutRes.projects[0]!;
        assert.equal(tProj.git.isGitRepo, true);
        assert.equal(tProj.git.dirty, true, 'Timed-out git status must fail closed as dirty');
        assert.equal(tProj.git.statusTruncated, true);
        assert.match(tProj.git.statusError ?? '', /git status timed out/i);
        assert.equal(timeoutRes.meta.truncated, true);
        assert.ok(timeoutRes.meta.warnings.some((w) => /timed out/i.test(w)));

        // 4. Early-subcommand timeout (`git config` and `git rev-parse`) fails closed with parity
        for (const slowSubcmd of ['config', 'rev-parse'] as const) {
          const earlyBin = path.join(tmp, `fake-bin-${slowSubcmd}`);
          fs.mkdirSync(earlyBin, { recursive: true });
          const earlyGit = path.join(earlyBin, 'git');
          fs.writeFileSync(
            earlyGit,
            `#!/bin/sh
if [ "$1" = "--warmup" ]; then exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "${slowSubcmd}" ]; then
    sleep 5
    exit 0
  fi
done
exec "${realGit}" "$@"
`,
            { mode: 0o755 },
          );
          execFileSync(earlyGit, ['--warmup'], { stdio: 'ignore' });

          const earlyRes = await scanLocalHistoryTakeover({
            homeDir: home,
            roots: [timeoutRepo],
            gitTimeoutMs: 250,
            env: { ...process.env, HOME: home, PATH: `${earlyBin}:${process.env.PATH ?? ''}` },
            now: () => Date.parse('2026-12-19T12:00:00Z'),
          });
          const eProj = earlyRes.projects[0]!;
          assert.equal(eProj.git.isGitRepo, true, `early ${slowSubcmd} timeout`);
          assert.equal(eProj.git.dirty, true, `early ${slowSubcmd} timeout must fail closed as dirty`);
          assert.equal(eProj.git.statusTruncated, true, `early ${slowSubcmd} timeout must set statusTruncated`);
          assert.match(eProj.git.statusError ?? '', /timed out/i, `early ${slowSubcmd} timeout error`);
          assert.equal(earlyRes.meta.truncated, true, `early ${slowSubcmd} timeout must mark meta.truncated`);
          assert.ok(
            earlyRes.meta.warnings.some((w) => /timed out/i.test(w)),
            `early ${slowSubcmd} timeout must emit warning`,
          );
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips macOS TCC-protected cwds and roots before any statSync/realpathSync/readdirSync', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-takeover-darwin-tcc-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, 'home');
    const safeRepo = path.join(home, 'code', 'safe-takeover-repo');
    const rootSafeRepo = path.join(home, 'root-safe-repo');
    const tccDirs = [
      path.join(home, 'Desktop', 'desk-proj'),
      path.join(home, 'Documents', 'docs-proj'),
      path.join(home, 'Downloads', 'dl-proj'),
      path.join(home, 'Pictures', 'pic-proj'),
      path.join(home, 'Movies', 'mov-proj'),
      path.join(home, 'Music', 'mus-proj'),
      path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'icloud-proj'),
      path.join(home, 'Library', 'CloudStorage', 'OneDrive', 'onedrive-proj'),
    ];
    fs.mkdirSync(safeRepo, { recursive: true });
    initGitRepo(safeRepo, 'main');
    fs.mkdirSync(rootSafeRepo, { recursive: true });
    initGitRepo(rootSafeRepo, 'main');
    for (const dir of tccDirs) {
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    }

    // Write Claude history entries referencing both TCC-protected cwds and the safe repo
    const claudeProjDir = path.join(home, '.claude', 'projects', 'mixed-proj');
    fs.mkdirSync(claudeProjDir, { recursive: true });
    const nowIso = '2026-12-19T10:00:00Z';
    const records = [
      ...tccDirs.map((dir, idx) =>
        JSON.stringify({
          type: 'user',
          timestamp: nowIso,
          cwd: dir,
          sessionId: `tcc-sess-${idx}`,
          message: { role: 'user', content: `Work in TCC dir ${idx}` },
        }),
      ),
      JSON.stringify({
        type: 'user',
        timestamp: nowIso,
        cwd: '/Volumes/ExternalDrive/vol-proj',
        sessionId: 'tcc-sess-vol',
        message: { role: 'user', content: 'Work on external volume' },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: nowIso,
        cwd: safeRepo,
        sessionId: 'safe-sess',
        message: { role: 'user', content: 'Ship safe repo feature' },
      }),
    ];
    fs.writeFileSync(path.join(claudeProjDir, 'session.jsonl'), `${records.join('\n')}\n`, 'utf8');

    const tccPathRe = /(?:^|[\\/])(?:Desktop|Documents|Downloads|Pictures|Movies|Music|Mobile Documents|CloudStorage|Volumes)(?:[\\/]|$)/i;
    const touchedTccPaths: string[] = [];
    const origStatSync = fs.statSync.bind(fs);
    const origLstatSync = fs.lstatSync.bind(fs);
    const origRealpathSync = fs.realpathSync.bind(fs);
    const origReaddirSync = fs.readdirSync.bind(fs);

    t.mock.method(fs, 'statSync', ((p: fs.PathLike, ...rest: unknown[]) => {
      const s = String(p);
      if (tccPathRe.test(s)) touchedTccPaths.push(`statSync:${s}`);
      return (origStatSync as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.statSync);
    t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...rest: unknown[]) => {
      const s = String(p);
      if (tccPathRe.test(s)) touchedTccPaths.push(`lstatSync:${s}`);
      return (origLstatSync as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.lstatSync);
    t.mock.method(fs, 'realpathSync', ((p: fs.PathLike, ...rest: unknown[]) => {
      const s = String(p);
      if (tccPathRe.test(s)) touchedTccPaths.push(`realpathSync:${s}`);
      return (origRealpathSync as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.realpathSync);
    t.mock.method(fs, 'readdirSync', ((p: fs.PathLike, ...rest: unknown[]) => {
      const s = String(p);
      if (tccPathRe.test(s)) touchedTccPaths.push(`readdirSync:${s}`);
      return (origReaddirSync as (...args: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readdirSync);

    const res = await scanLocalHistoryTakeover({
      homeDir: home,
      platform: 'darwin',
      sources: ['claude'],
      roots: [home, tccDirs[1]!],
      env: { HOME: home },
      now: () => Date.parse('2026-12-19T12:00:00Z'),
    });

    assert.deepEqual(
      touchedTccPaths,
      [],
      `scanLocalHistoryTakeover on darwin must never touch TCC paths: ${touchedTccPaths.join(', ')}`,
    );
    assert.deepEqual(
      res.projects.map((p) => p.name).sort(),
      ['root-safe-repo', 'safe-takeover-repo'],
    );
    assert.ok(
      res.unassignedMessages.some((m) => m.text.includes('Work in TCC dir 0')),
      'TCC-filtered session messages should fall back to unassignedMessages without probing TCC dirs',
    );
  });

  it('honors custom CLAUDE_CONFIG_DIR, CODEX_HOME, KIMI_CODE_HOME, PI_CODING_AGENT_DIR, GEMINI_HOME, and AGY_HOME during history takeover scan', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-custom-history-dirs-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, 'home');
    const repo = path.join(tmp, 'workspace', 'custom-env-repo');
    initGitRepo(repo, 'main');
    fs.mkdirSync(home, { recursive: true });

    const customClaude = path.join(tmp, 'cfg', 'claude');
    const customCodex = path.join(tmp, 'cfg', 'codex');
    const customKimi = path.join(tmp, 'cfg', 'kimi');
    const customPi = path.join(tmp, 'cfg', 'pi');
    const customGemini = path.join(tmp, 'cfg', 'gemini');
    const customAgy = path.join(tmp, 'cfg', 'agy');

    const ts = '2026-12-25T10:00:00Z';
    fs.mkdirSync(path.join(customClaude, 'projects', 'p1'), { recursive: true });
    fs.writeFileSync(
      path.join(customClaude, 'projects', 'p1', 'sess.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: repo, timestamp: ts, message: { role: 'user', content: 'Claude custom dir task' } })}\n`,
    );

    fs.mkdirSync(path.join(customCodex, 'sessions', '2026', '12', '25'), { recursive: true });
    fs.writeFileSync(
      path.join(customCodex, 'sessions', '2026', '12', '25', 'rollout-1.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: ts, payload: { id: 'c1', cwd: repo } }),
        JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'user_message', message: 'Codex custom dir task' } }),
      ].join('\n') + '\n',
    );

    fs.mkdirSync(path.join(customKimi, 'sessions', 'k1'), { recursive: true });
    fs.writeFileSync(
      path.join(customKimi, 'sessions', 'k1', 'chat.jsonl'),
      `${JSON.stringify({ role: 'user', cwd: repo, timestamp: ts, content: 'Kimi custom dir task' })}\n`,
    );

    fs.mkdirSync(path.join(customPi, 'sessions', 'pi1'), { recursive: true });
    fs.writeFileSync(
      path.join(customPi, 'sessions', 'pi1', 'chat.jsonl'),
      `${JSON.stringify({ type: 'session', cwd: repo, timestamp: ts })}\n${JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: 'Pi custom dir task' } })}\n`,
    );

    fs.mkdirSync(path.join(customAgy, 'conversations'), { recursive: true });
    fs.writeFileSync(
      path.join(customAgy, 'conversations', 'conv1.jsonl'),
      `${JSON.stringify({ role: 'user', cwd: repo, timestamp: ts, text: 'Agy custom dir task' })}\n`,
    );

    fs.mkdirSync(path.join(customGemini, 'tmp', 'proj1', 'chats'), { recursive: true });
    fs.writeFileSync(
      path.join(customGemini, 'tmp', 'proj1', 'chats', 'session-1.json'),
      JSON.stringify({ cwd: repo, messages: [{ role: 'user', timestamp: ts, text: 'Gemini custom dir task' }] }),
    );

    const res = await scanLocalHistoryTakeover({
      homeDir: home,
      platform: 'linux',
      sources: ['claude', 'codex', 'kimi-code', 'pi', 'agy', 'gemini'],
      env: {
        HOME: home,
        CLAUDE_CONFIG_DIR: customClaude,
        CODEX_HOME: customCodex,
        KIMI_CODE_HOME: customKimi,
        PI_CODING_AGENT_DIR: customPi,
        GEMINI_HOME: customGemini,
        AGY_HOME: customAgy,
      },
      now: () => Date.parse('2026-12-26T00:00:00Z'),
    });

    const allTexts = [
      ...res.projects.flatMap((p) => p.recentUserMessages.map((m) => m.text)),
      ...res.unassignedMessages.map((m) => m.text),
    ];
    for (const expected of [
      'Claude custom dir task',
      'Codex custom dir task',
      'Kimi custom dir task',
      'Pi custom dir task',
      'Agy custom dir task',
      'Gemini custom dir task',
    ]) {
      assert.ok(allTexts.some((t) => t.includes(expected)), `expected takeover scan to find "${expected}", got: ${JSON.stringify(allTexts)}`);
    }
  });

  it('parses Kimi Code protocol 1.5 wire.jsonl events (profile.bind, runtime.set_binding, turn.prompt, agent.message.appended) alongside legacy JSONL', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kimi-wire-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, 'home');
    const repoA = path.join(tmp, 'workspace', 'kimi-wire-repo');
    const repoB = path.join(tmp, 'workspace', 'kimi-binding-repo');
    initGitRepo(repoA, 'main');
    initGitRepo(repoB, 'main');

    const wireDirA = path.join(home, '.kimi-code', 'sessions', 'wd_aaa111', 'session_s1', 'agents', 'main');
    const wireDirB = path.join(home, '.kimi-code', 'sessions', 'wd_bbb222', 'session_s2', 'agents', 'main');
    const legacyDir = path.join(home, '.kimi-code', 'sessions', 'legacy_1');
    fs.mkdirSync(wireDirA, { recursive: true });
    fs.mkdirSync(wireDirB, { recursive: true });
    fs.mkdirSync(legacyDir, { recursive: true });

    const nowIso = '2026-12-30T10:00:00Z';
    fs.writeFileSync(
      path.join(wireDirA, 'wire.jsonl'),
      [
        JSON.stringify({ type: 'metadata', protocol_version: '1.5', sessionId: 'session_s1' }),
        JSON.stringify({
          type: 'profile.bind',
          environmentDisclosure: { cwd: repoA, os: 'darwin' },
        }),
        JSON.stringify({
          type: 'turn.prompt',
          turnId: 'turn-1',
          time: '2026-12-30T09:50:00Z',
          origin: { kind: 'user' },
          input: [
            { type: 'text', text: 'Investigate Kimi wire streaming stall on large diffs' },
            { type: 'image', url: 'data:image/png;base64,AAAA' },
          ],
        }),
        // Duplicate user echo via agent.message.appended within the same turn must be deduplicated
        JSON.stringify({
          type: 'agent.message.appended',
          kind: 'event',
          time: '2026-12-30T09:50:01Z',
          message: {
            message: {
              role: 'user',
              content: [{ type: 'text', text: 'Investigate Kimi wire streaming stall on large diffs' }],
            },
            meta: { turnId: 'turn-1' },
          },
        }),
        // System-origin prompt must be excluded
        JSON.stringify({
          type: 'turn.prompt',
          turnId: 'turn-sys',
          time: '2026-12-30T09:50:02Z',
          origin: { kind: 'system' },
          input: [{ type: 'text', text: 'INTERNAL_SYSTEM_HOOK_PROMPT_NOISE' }],
        }),
        // Assistant reply must not become a user message in default scan, but attaches as summary when opted in
        JSON.stringify({
          type: 'agent.message.appended',
          kind: 'event',
          time: '2026-12-30T09:51:00Z',
          message: {
            message: {
              role: 'assistant',
              content: [
                { type: 'tool_use', name: 'edit_file', input: { file_path: path.join(repoA, 'src/stream.ts') } },
                { type: 'text', text: 'Fixed Kimi backpressure flush in stream.ts.' },
              ],
            },
            meta: { turnId: 'turn-1' },
          },
        }),
      ].join('\n') + '\n',
    );

    fs.writeFileSync(
      path.join(wireDirB, 'wire.jsonl'),
      [
        JSON.stringify({ type: 'metadata', protocol_version: '1.5' }),
        JSON.stringify({ type: 'runtime.set_binding', binding: { cwd: repoB } }),
        JSON.stringify({
          type: 'turn.prompt',
          turnId: 'turn-2',
          time: Date.parse('2026-12-30T09:55:00Z') / 1000,
          origin: { kind: 'interactive' },
          input: [{ type: 'text', text: 'Add reconnect jitter to runtime binding' }],
        }),
      ].join('\n') + '\n',
    );

    fs.writeFileSync(
      path.join(legacyDir, 'chat.jsonl'),
      `${JSON.stringify({ role: 'user', cwd: repoA, timestamp: '2026-12-30T09:40:00Z', content: 'Legacy Kimi prompt still works' })}\n`,
    );

    const res = await scanLocalHistoryTakeover({
      homeDir: home,
      env: { HOME: home },
      platform: 'linux',
      sources: ['kimi-code'],
      now: () => Date.parse(nowIso),
    });

    const stats = res.meta.sources.find((s) => s.source === 'kimi-code');
    assert.ok(stats);
    assert.equal(stats.scannedFiles, 3);
    assert.equal(stats.matchedMessages, 3);

    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes('INTERNAL_SYSTEM_HOOK_PROMPT_NOISE'), false);
    assert.equal(serialized.includes('Fixed Kimi backpressure flush'), false);

    const pA = res.projects.find((p) => p.path === fs.realpathSync(repoA));
    const pB = res.projects.find((p) => p.path === fs.realpathSync(repoB));
    assert.ok(pA);
    assert.ok(pB);
    assert.equal(pA.recentUserMessages.length, 2);
    assert.ok(pA.recentUserMessages.some((m) => m.text.includes('Investigate Kimi wire streaming stall')));
    assert.ok(pA.recentUserMessages.some((m) => m.text.includes('Legacy Kimi prompt still works')));
    assert.equal(pB.recentUserMessages.length, 1);
    assert.ok(pB.recentUserMessages[0]!.text.includes('Add reconnect jitter'));
    assert.equal(pB.recentUserMessages[0]!.sessionId, 'session_s2');

    // Opt-in assistant summary + includeProjects pre-filtering work on wire.jsonl
    const detailed = await scanLocalHistoryTakeover({
      homeDir: home,
      env: { HOME: home },
      platform: 'linux',
      sources: ['kimi-code'],
      includeAssistantSummary: true,
      includeProjects: [repoA],
      now: () => Date.parse(nowIso),
    });
    assert.equal(detailed.projects.length, 1);
    const wireMsg = detailed.projects[0]!.recentUserMessages.find((m) =>
      m.text.includes('Investigate Kimi wire streaming stall'),
    );
    assert.ok(wireMsg);
    assert.ok(wireMsg.assistantSummary?.includes('Fixed Kimi backpressure flush'));
    assert.deepEqual(wireMsg.touchedFiles, ['src/stream.ts']);
  });

  it('strips unclosed/truncated system envelopes, workspace-truncation, task-notification, bare AGENTS.md headers, and excludes internal scratch workspaces', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-takeover-clean-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, 'home');
    const realRepo = path.join(tmp, 'workspace', 'real-app');
    const claudeScratch = path.join(home, 'Library', 'Application Support', 'Claude', 'scratch-workspaces', 'tmp-s1');
    const leafRemoteWs = path.join(home, '.leaf', 'remote-workspaces', 'worker-remote-1', 'workspace');
    const leafWorktree = path.join(tmp, 'leaf-worktrees', 'worker-wt-1');
    initGitRepo(realRepo, 'main');
    fs.mkdirSync(claudeScratch, { recursive: true });
    fs.mkdirSync(leafRemoteWs, { recursive: true });
    fs.mkdirSync(leafWorktree, { recursive: true });

    const agyLogDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-trunc', '.system_generated', 'logs');
    const claudeDir = path.join(home, '.claude', 'projects', 'p1');
    fs.mkdirSync(agyLogDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const ts = '2026-12-30T11:00:00Z';
    fs.writeFileSync(
      path.join(agyLogDir, 'transcript.jsonl'),
      [
        // Truncated <leaf-system-context> missing closing tag
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: ts,
          content: '<leaf-system-context>\nYou are a managed remote worker... truncated before closing tag',
        }),
        // Unclosed <workspace-truncation> banner
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: ts,
          content: '<workspace-truncation>\nWARNING: This remote workspace snapshot is truncated...',
        }),
        // Bare "# AGENTS.md instructions" without "for"
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: ts,
          content: '# AGENTS.md instructions',
        }),
        // Real user message with embedded <task-notification> and trailing truncated <leaf-system-context>
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: ts,
          content:
            '<task-notification><task-id>bg-1</task-id><status>completed</status></task-notification>\nShip the retry telemetry fix\n<leaf-system-context>partial trailing envelope',
        }),
      ].join('\n') + '\n',
    );

    fs.writeFileSync(
      path.join(claudeDir, 'sessions.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          cwd: claudeScratch,
          timestamp: ts,
          message: { role: 'user', content: 'SCRATCH_WORKSPACE_SHOULD_NOT_APPEAR' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: leafRemoteWs,
          timestamp: ts,
          message: { role: 'user', content: 'REMOTE_WORKSPACE_SHOULD_NOT_APPEAR' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: leafWorktree,
          timestamp: ts,
          message: { role: 'user', content: 'LEAF_WORKTREE_SHOULD_NOT_APPEAR' },
        }),
        JSON.stringify({
          type: 'user',
          cwd: realRepo,
          timestamp: ts,
          message: {
            role: 'user',
            content: '<task-notification>background task finished</task-notification>',
          },
        }),
        JSON.stringify({
          type: 'user',
          cwd: realRepo,
          timestamp: ts,
          message: { role: 'user', content: 'Keep real user prompt in real repo' },
        }),
      ].join('\n') + '\n',
    );

    const res = await scanLocalHistoryTakeover({
      homeDir: home,
      env: { HOME: home },
      platform: 'linux',
      sources: ['agy', 'claude'],
      now: () => Date.parse('2026-12-30T12:00:00Z'),
    });

    const serialized = JSON.stringify(res);
    for (const noise of [
      'leaf-system-context',
      'workspace-truncation',
      'task-notification',
      'AGENTS.md instructions',
      'SCRATCH_WORKSPACE_SHOULD_NOT_APPEAR',
      'REMOTE_WORKSPACE_SHOULD_NOT_APPEAR',
      'LEAF_WORKTREE_SHOULD_NOT_APPEAR',
    ]) {
      assert.equal(serialized.includes(noise), false, `Must strip or filter ${noise}`);
    }

    assert.equal(res.projects.length, 1);
    assert.equal(res.projects[0]!.path, fs.realpathSync(realRepo));
    assert.deepEqual(
      res.projects[0]!.recentUserMessages.map((m) => m.text),
      ['Keep real user prompt in real repo'],
    );
    assert.deepEqual(
      res.unassignedMessages.map((m) => m.text),
      ['Ship the retry telemetry fix'],
    );
  });

  it('scans OpenCode v2 SQLite opencode.db alongside legacy storage JSON while redacting secrets and defending against symlinks', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-opencode-v2-takeover-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const home = path.join(tmp, 'home');
    const repoSql = path.join(tmp, 'workspace', 'opencode-sql-repo');
    const repoLegacy = path.join(tmp, 'workspace', 'opencode-legacy-repo');
    initGitRepo(repoSql, 'main');
    initGitRepo(repoLegacy, 'main');

    const opencodeDir = path.join(home, '.local', 'share', 'opencode');
    const legacySessDir = path.join(opencodeDir, 'storage', 'session');
    const legacyMsgDir = path.join(opencodeDir, 'storage', 'message');
    fs.mkdirSync(legacySessDir, { recursive: true });
    fs.mkdirSync(legacyMsgDir, { recursive: true });

    const nowMs = Date.parse('2026-12-30T12:00:00Z');
    const dbPath = path.join(opencodeDir, 'opencode.db');
    const fakeSecret = ['sk', 'live', 'OpencodeSecretToken12345'].join('_');

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
        CREATE TABLE project_directory (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT);
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, project_directory_id TEXT);
        CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, data TEXT);
      `);
      db.prepare(`INSERT INTO project (id, worktree) VALUES (?, ?)`).run('p-sql', null);
      db.prepare(`INSERT INTO project_directory (id, project_id, directory) VALUES (?, ?, ?)`).run(
        'pd-sql',
        'p-sql',
        repoSql,
      );
      db.prepare(`INSERT INTO session_v2 (id, project_id, project_directory_id) VALUES (?, ?, ?)`).run(
        'ses-v2-1',
        'p-sql',
        'pd-sql',
      );
      db.prepare(`INSERT INTO session_message (id, session_id, role, created_at, data) VALUES (?, ?, ?, ?, ?)`).run(
        'msg-v2-1',
        'ses-v2-1',
        'user',
        nowMs - 10_000,
        JSON.stringify({
          parts: [
            {
              type: 'text',
              text: `Inspect OpenCode v2 SQLite cache invalidation with key ${fakeSecret}\n<leaf-system-context>truncated worker envelope`,
            },
          ],
        }),
      );
      db.prepare(`INSERT INTO session_message (id, session_id, role, created_at, data) VALUES (?, ?, ?, ?, ?)`).run(
        'msg-v2-asst',
        'ses-v2-1',
        'assistant',
        nowMs - 5_000,
        JSON.stringify({ parts: [{ type: 'text', text: 'OPENCODE_V2_ASSISTANT_NOISE' }] }),
      );
    } finally {
      db.close();
    }

    // Legacy storage/ JSON file remains compatible alongside opencode.db
    fs.writeFileSync(path.join(legacySessDir, 'ses-legacy.json'), JSON.stringify({ id: 'ses-legacy', directory: repoLegacy }));
    fs.writeFileSync(
      path.join(legacyMsgDir, 'msg-legacy.json'),
      JSON.stringify({
        id: 'msg-legacy',
        sessionID: 'ses-legacy',
        role: 'user',
        time: { created: nowMs - 20_000 },
        content: 'Keep legacy OpenCode storage JSON working',
      }),
    );

    const res = await scanLocalHistoryTakeover({
      homeDir: home,
      env: { HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share') },
      platform: 'linux',
      sources: ['opencode'],
      now: () => nowMs,
    });

    const ocStats = res.meta.sources.find((s) => s.source === 'opencode');
    assert.ok(ocStats);
    assert.equal(ocStats.scannedFiles, 2);
    assert.equal(ocStats.matchedMessages, 2);

    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes(fakeSecret), false);
    assert.equal(serialized.includes('OPENCODE_V2_ASSISTANT_NOISE'), false);
    assert.equal(serialized.includes('leaf-system-context'), false);

    const pSql = res.projects.find((p) => p.path === fs.realpathSync(repoSql));
    const pLegacy = res.projects.find((p) => p.path === fs.realpathSync(repoLegacy));
    assert.ok(pSql);
    assert.ok(pLegacy);
    assert.ok(
      pSql.recentUserMessages.some(
        (m) => m.text.includes('Inspect OpenCode v2 SQLite cache invalidation') && m.text.includes('[REDACTED]'),
      ),
    );
    assert.ok(pLegacy.recentUserMessages.some((m) => m.text.includes('Keep legacy OpenCode storage JSON working')));

    // Symlinked opencode.db pointing outside XDG opencode root must be blocked
    const outsideDb = path.join(tmp, 'outside.db');
    fs.renameSync(dbPath, outsideDb);
    fs.symlinkSync(outsideDb, dbPath);
    const symlinkRes = await scanLocalHistoryTakeover({
      homeDir: home,
      env: { HOME: home, XDG_DATA_HOME: path.join(home, '.local', 'share') },
      platform: 'linux',
      sources: ['opencode'],
      now: () => nowMs,
    });
    assert.equal(JSON.stringify(symlinkRes).includes('Inspect OpenCode v2 SQLite cache invalidation'), false);
    assert.ok(symlinkRes.meta.warnings.some((w) => /symlink/i.test(w)));
  });
});

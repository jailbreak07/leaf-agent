import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { seedDefaultActors } from './helpers/fixtures.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import {
  ISSUE_DIFF_MAX_PATCH_BYTES,
  parseGitDiffRawZ,
} from '../src/routes/issue-diff.ts';
import {
  readObjectBackedFilePatch,
  redactDiffPatch,
} from '../src/routes/issue-diff-git.ts';

const tmpDirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: '/nonexistent',
      LANG: 'C.UTF-8',
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Diff Test',
      GIT_AUTHOR_EMAIL: 'diff-test@example.org',
      GIT_COMMITTER_NAME: 'Diff Test',
      GIT_COMMITTER_EMAIL: 'diff-test@example.org',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-semantic-'));
  tmpDirs.push(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Diff Test');
  git(repo, 'config', 'user.email', 'diff-test@example.org');
  return repo;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

describe('issue diff binary, empty-file, gitlink, and CRLF semantics', () => {
  it('keeps NUL detection ahead of truncated-line removal', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'binary.bin'), Buffer.concat([
      Buffer.from('HEADER\n'),
      Buffer.alloc(ISSUE_DIFF_MAX_PATCH_BYTES, 0),
    ]));
    const sha = git(repo, 'hash-object', '-w', 'binary.bin');
    const result = await readObjectBackedFilePatch(repo, {
      oldMode: '000000',
      newMode: '100644',
      oldSha: '0'.repeat(40),
      newSha: sha,
      status: 'added',
      oldPath: null,
      path: 'binary.bin',
    });
    assert.equal(result.reasonOverride, 'binary');

    fs.writeFileSync(path.join(repo, 'nul.bin'), Buffer.alloc(32, 0));
    const nulSha = git(repo, 'hash-object', '-w', 'nul.bin');
    const nulResult = await readObjectBackedFilePatch(repo, {
      oldMode: '000000',
      newMode: '100644',
      oldSha: '0'.repeat(40),
      newSha: nulSha,
      status: 'added',
      oldPath: null,
      path: 'nul.bin',
    });
    assert.equal(nulResult.reasonOverride, 'binary');
  });

  it('does not manufacture a plus line for a zero-byte untracked preview', async () => {
    const authPassphrase = 'diff-semantic-test';
    const stack = await startGatewayStack({
      prefix: 'leaf-diff-semantic-',
      createWorkDir: true,
      gatewayOptions: { requireAuth: true, authPassphrase },
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec("INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES ('I609', 609, 'Issue diff semantics', '', 'doing', 1, 1)");
      },
    });
    try {
      const repo = stack.workDir;
      const worktree = path.join(repo, '.worktrees', 'review');
      git(repo, 'init', '-b', 'main');
      fs.writeFileSync(path.join(repo, 'README.md'), 'baseline\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'baseline');
      git(repo, 'worktree', 'add', '-b', 'leaf/review', worktree, 'main');
      stack.db.raw.prepare("UPDATE actors SET issue_id='I609', workspace_json=? WHERE id='del-sim-w1'").run(
        JSON.stringify({ kind: 'worktree', id: 'review', root: worktree, repo, branch: 'leaf/review', writeScope: ['.'] }),
      );
      fs.writeFileSync(path.join(worktree, 'empty.txt'), '');
      const headers = { Authorization: `Bearer ${authPassphrase}` };
      const list = await fetchJson<{ reviews: Array<{ id: string }> }>(`${stack.baseUrl}/api/issues/I609/diff`, { headers });
      assert.equal(list.status, 200);
      const detail = await fetchJson<{ workspaceFiles: Array<{ id: string; stage?: string }> }>(
        `${stack.baseUrl}/api/issues/I609/diff?review=${list.body.reviews[0]!.id}`,
        { headers },
      );
      const file = detail.body.workspaceFiles.find((item) => item.stage === 'untracked');
      assert.ok(file);
      const patch = await fetchJson<{ patch: string }>(
        `${stack.baseUrl}/api/issues/I609/diff?review=${list.body.reviews[0]!.id}&file=${file.id}`,
        { headers },
      );
      assert.equal(patch.body.patch, '');
    } finally {
      await stack.cleanup();
    }
  });

  it('preserves one trailing CR on a redacted final line', () => {
    const result = redactDiffPatch('+SECRET_TOKEN=\r\n+APP_NAME=public-demo\r', []);
    assert.equal(result, '+SECRET_TOKEN=\r\n+APP_NAME=public-demo\r');
    assert.equal(result.includes('\r\r'), false);
  });

  it('parses deleted gitlinks from raw unstaged diff data', () => {
    const raw = Buffer.concat([
      Buffer.from(':160000 000000 1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 D\0'),
      Buffer.from('library\0'),
    ]);
    const [entry] = parseGitDiffRawZ(raw);
    assert.ok(entry);
    assert.equal(entry.status, 'deleted');
    assert.equal(entry.oldMode, '160000');
    assert.equal(entry.newMode, '000000');
  });
});

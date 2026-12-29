import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { findSecretViolation, redactSecrets } from '../../platform/src/index.ts';
import { enforcePatchLimits, readObjectBackedFilePatch, runSafeGit } from '../src/routes/issue-diff-git.ts';
import { isDiffPathBytesSensitive, isDiffPathSensitive, ISSUE_DIFF_MAX_PATCH_BYTES, ISSUE_DIFF_MAX_PATCH_LINES, type IssueDiffFileEntry, type IssueDiffPatchResult, type IssueDiffReviewSummary, parseGitDiffRawZ, redactDiffPatch } from '../src/routes/issue-diff.ts';
import { seedDefaultActors } from './helpers/fixtures.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("URL credential and unified-diff secret redaction", () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', [
      '-c', 'user.name=Diff Test', '-c', 'user.email=diff@example.org', '-c', 'core.autocrlf=false', ...args,
    ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }

  async function createReview(t: TestContext, baseline: Record<string, string>) {
    const authPassphrase = 'test-owner-i510';
    const stack = await startGatewayStack({
      prefix: 'leaf-i510-',
      createWorkDir: true,
      gatewayOptions: { requireAuth: true, authPassphrase },
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(`INSERT INTO issues (id, num, title, body, status, created_at, updated_at)
                     VALUES ('I510', 510, 'Diff review', '', 'doing', 1, 1)`);
      },
    });
    t.after(stack.cleanup);
    const repo = stack.workDir;
    const wt = path.join(repo, '.worktrees', 'review');
    const branch = 'leaf/review';
    git(repo, 'init', '-b', 'main');
    for (const [name, contents] of Object.entries(baseline)) fs.writeFileSync(path.join(repo, name), contents);
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'baseline');
    git(repo, 'worktree', 'add', '-b', branch, wt, 'main');
    stack.db.raw.prepare("UPDATE actors SET issue_id='I510', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'review', root: wt, repo, branch, writeScope: ['.'] }),
    );

    async function get<T>(query: string): Promise<T> {
      const response = await fetchJson<T>(`${stack.baseUrl}/api/issues/I510/diff${query}`, {
        headers: { Authorization: `Bearer ${authPassphrase}` },
      });
      assert.equal(response.status, 200);
      return response.body;
    }
    async function review() {
      const { reviews } = await get<{ reviews: IssueDiffReviewSummary[] }>('');
      assert.equal(reviews.length, 1);
      const query = `?review=${reviews[0]!.id}`;
      const { files, workspaceFiles } = await get<{ files: IssueDiffFileEntry[]; workspaceFiles: IssueDiffFileEntry[] }>(query);
      const patch = (file: IssueDiffFileEntry) => get<IssueDiffPatchResult>(`${query}&file=${file.id}`);
      return { files, workspaceFiles, patch };
    }
    return { wt, review };
  }

  const credentials = [
    ':test_pat_1234567890', '0123456789abcdef0123456789abcdef01234567:', 'oauth2%3Atest_token',
    ':pat', 'token:', 'oauth2%3atiny',
  ];
  const publicUrl = 'https://git.example.org/home/team/public.git';
  const email = 'reviewer+sample@example.org';

  it('detects and removes empty-sided and percent-encoded URL credentials without masking ordinary URLs or mail', () => {
    for (const userinfo of credentials) {
      const url = `https://${userinfo}@git.example.org/team/repo.git`;
      assert.match(findSecretViolation(url) ?? '', /credentialed_url/);
      assert.equal(redactSecrets(url), 'https://[REDACTED]@git.example.org/team/repo.git');
    }
    for (const text of [publicUrl, email, 'ssh://git@example.org', 'https://git.example.org:8443/people/me%3Atest', `${publicUrl}?contact=${email}`]) {
      assert.equal(findSecretViolation(text), null);
      assert.equal(redactSecrets(text), text);
    }
  });

  it('keeps .gitmodules source mappings visible while removing each credential over HTTP', async (t) => {
    const { wt, review } = await createReview(t, { 'README.md': 'base\n' });
    const urls = credentials.map((cred, i) => `https://${cred}@git.example.org/team/${i}.git`);
    const config = [...urls, publicUrl].map((url, i) => `[submodule "lib${i}"]\n\tpath = lib${i}\n\turl = ${url}\n`).join('');
    fs.writeFileSync(path.join(wt, '.gitmodules'), config);
    git(wt, 'add', '.gitmodules');
    git(wt, 'commit', '-m', 'module URLs');
    const { files, patch } = await review();
    assert.deepEqual(files.map(f => f.path), ['.gitmodules']);
    const result = await patch(files[0]!);
    assert.equal(result.reason, null);
    for (const [i, cred] of credentials.entries()) {
      assert.ok(!result.patch.includes(cred));
      assert.ok(result.patch.includes(`+\turl = https://[REDACTED]@git.example.org/team/${i}.git`));
    }
    assert.ok(result.patch.includes(`+\turl = ${publicUrl}`));
  });

  it('masks column-zero additions, deletions and context, retaining unified headers and untracked previews', async (t) => {
    const lines = (side: string) => [
      `https://reviewer:${side}pass@git.example.org/private.git`,
      `SECRET_TOKEN=${side}_value_999`,
      `Authorization: Basic ${side}QUJDREVGRw==`,
      `${'eyJ' + 'hbGciOiJIUzI1NiJ9'}.eyJpZCI6MX0.${side}signature`,
      `/Users/alice/${side}/config`,
      `--token ${side}_flag_value`,
      'https://reviewer:contextpass@git.example.org/context.git',
      email,
    ].join('\n') + '\n';
    const { wt, review } = await createReview(t, { 'sample.txt': lines('before') });
    fs.writeFileSync(path.join(wt, 'sample.txt'), lines('after'));
    git(wt, 'add', 'sample.txt');
    fs.writeFileSync(path.join(wt, 'new.txt'), lines('untracked'));
    const { workspaceFiles, patch } = await review();
    const staged = await patch(workspaceFiles.find(f => f.stage === 'staged')!);
    assert.equal(staged.reason, null);
    assert.ok(staged.patch.startsWith('diff --git a/sample.txt b/sample.txt\n'));
    assert.match(staged.patch, /--- a\/sample.txt\n\+\+\+ b\/sample.txt\n@@ -1,8 \+1,8 @@\n/);
    assert.doesNotMatch(staged.patch, /before|after|contextpass|\/Users\/alice|eyJhbGci/);
    const untracked = await patch(workspaceFiles.find(f => f.stage === 'untracked')!);
    assert.equal(untracked.reason, null);
    for (const line of [
      'https://[REDACTED]@git.example.org/private.git', 'SECRET_TOKEN=[REDACTED]',
      'Authorization: Basic [REDACTED]', '[REDACTED]', '[REDACTED_PATH]', '--token [REDACTED]',
    ]) {
      assert.ok(staged.patch.includes(`\n-${line}\n`), line);
      assert.ok(staged.patch.includes(`\n+${line}\n`), line);
      assert.ok(untracked.patch.split('\n').includes(`+${line}`), line);
    }
    assert.ok(staged.patch.includes(`\n https://[REDACTED]@git.example.org/context.git\n ${email}\n`));
  });

  it('preserves hunk markers across empty assignments and multi-line private keys', async (t) => {
    const { wt, review } = await createReview(t, { 'sample.txt': 'SECRET_TOKEN=\nold line\n' });
    fs.writeFileSync(path.join(wt, 'sample.txt'), '-----BEGIN ' + 'PRIVATE KEY-----\nprivate-body\n-----END PRIVATE KEY-----\nvisible\n');
    const { workspaceFiles, patch } = await review();
    const result = await patch(workspaceFiles[0]!);
    assert.doesNotMatch(result.patch, /private-body|BEGIN PRIVATE KEY/);
    assert.match(result.patch, /-SECRET_TOKEN=\n-old line\n(\+\[REDACTED_PRIVATE_KEY\]\n){3}\+visible/);
  });

  it('omits a byte-truncated credential line and keeps binary previews empty', async (t) => {
    const { wt, review } = await createReview(t, { 'sample.txt': 'base\n', 'image.bin': 'base\n' });
    const longUrl = `https://:truncated_pat_${'x'.repeat(ISSUE_DIFF_MAX_PATCH_BYTES)}@git.example.org/team/repo.git`;
    fs.writeFileSync(path.join(wt, 'sample.txt'), `visible\n${longUrl}\n`);
    fs.writeFileSync(path.join(wt, 'image.bin'), Buffer.from([1, 0, 2]));
    const { workspaceFiles, patch } = await review();
    const text = await patch(workspaceFiles.find(f => f.path === 'sample.txt')!);
    assert.equal(text.reason, 'size_limit');
    assert.equal(text.truncated, true);
    assert.match(text.patch, /\+visible\n$/);
    assert.doesNotMatch(text.patch, /truncated_pat_/);
    const binary = await patch(workspaceFiles.find(f => f.path === 'image.bin')!);
    assert.equal(binary.reason, 'binary');
    assert.equal(binary.patch, '');
  });

  for (const stage of ['unstaged', 'staged'] as const) {
    it(`blocks ${stage} regular-file to symlink changes even when the second section is truncated`, async (t) => {
      const { wt, review } = await createReview(t, {
        'link.txt': 'original\n',
        'large.txt': 'original\n'.repeat(ISSUE_DIFF_MAX_PATCH_LINES + 1),
      });
      for (const name of ['link.txt', 'large.txt']) {
        fs.unlinkSync(path.join(wt, name));
        fs.symlinkSync('../../../outside.txt', path.join(wt, name));
      }
      if (stage === 'staged') git(wt, 'add', 'link.txt', 'large.txt');
      const { workspaceFiles, patch } = await review();
      assert.equal(workspaceFiles.length, 2);
      for (const file of workspaceFiles) {
        assert.equal(file.stage, stage);
        assert.equal(file.status, 'typechange');
        const result = await patch(file);
        assert.equal(result.reason, 'symlink', file.path);
        assert.equal(result.patch, '');
        assert.equal(result.truncated, false);
      }
    });

    it(`recognizes ${stage} gitlinks after the deleted file hunk and redacts old contents`, async (t) => {
      const { wt, review } = await createReview(t, { library: 'SECRET_TOKEN=removed_value_999\n' });
      const sub = path.join(wt, 'library');
      fs.unlinkSync(sub);
      git(wt, 'init', '-b', 'main', 'library');
      git(sub, 'commit', '--allow-empty', '-m', 'pointer');
      const sha = git(sub, 'rev-parse', 'HEAD');
      if (stage === 'staged') git(wt, 'update-index', '--cacheinfo', `160000,${sha},library`);
      const { workspaceFiles, patch } = await review();
      assert.equal(workspaceFiles.length, 1);
      const file = workspaceFiles[0]!;
      assert.equal(file.stage, stage);
      assert.equal(file.status, 'typechange');
      const result = await patch(file);
      assert.equal(result.reason, 'submodule');
      assert.ok(result.patch.includes(`+Subproject commit ${sha}`));
      assert.ok(result.patch.includes('-SECRET_TOKEN=[REDACTED]'));
      assert.doesNotMatch(result.patch, /removed_value_999/);
    });
  }

  it('hides whitespace-decorated dotfiles and directories from both review lists', async (t) => {
    const { wt, review } = await createReview(t, { 'README.md': 'base\n' });
    const hidden = [' .bashrc', ' .claude/settings.json', 'docs/ .bashrc', 'docs/ .claude/settings.json', ' .gitmodules'];
    for (const name of [...hidden, '.gitignore', 'ordinary file.txt']) {
      fs.mkdirSync(path.dirname(path.join(wt, name)), { recursive: true });
      fs.writeFileSync(path.join(wt, name), 'initial\n');
    }
    git(wt, 'add', '.');
    git(wt, 'commit', '-m', 'paths');
    for (const name of [...hidden, 'ordinary file.txt']) fs.appendFileSync(path.join(wt, name), 'changed\n');
    const { files, workspaceFiles } = await review();
    assert.deepEqual(files.map(f => f.path), ['.gitignore', 'ordinary file.txt']);
    assert.deepEqual(workspaceFiles.map(f => f.path), ['ordinary file.txt']);
    for (const name of [...hidden, 'docs/\t.bashrc', ' .github/workflows/build.yml', '.gitignore ']) {
      assert.equal(isDiffPathSensitive(name), true, name);
      assert.equal(isDiffPathBytesSensitive(Buffer.from(name)), true, name);
    }
    assert.equal(isDiffPathBytesSensitive(Buffer.concat([Buffer.from([0xff]), Buffer.from('/ .bashrc')])), true);
  });
});

describe("CRLF, gitlink-to-file mode change, and byte-capped object truncation", () => {
  const tmpDirs: string[] = [];

  function isolatedGit(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/nonexistent',
        LANG: 'C.UTF-8',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'Diff Followup Test',
        GIT_AUTHOR_EMAIL: 'diff-followup@example.org',
        GIT_COMMITTER_NAME: 'Diff Followup Test',
        GIT_COMMITTER_EMAIL: 'diff-followup@example.org',
      },
      encoding: 'utf8',
    }).trim();
  }

  function makeRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5542-'));
    tmpDirs.push(dir);
    isolatedGit(dir, 'init', '-b', 'main');
    isolatedGit(dir, 'config', 'user.name', 'Diff Followup Test');
    isolatedGit(dir, 'config', 'user.email', 'diff-followup@example.org');
    return dir;
  }

  async function makeGatewayReview(issueId: string) {
    const authPassphrase = `test-${issueId.toLowerCase()}`;
    const stack = await startGatewayStack({
      prefix: `leaf-${issueId.toLowerCase()}-`,
      createWorkDir: true,
      gatewayOptions: { requireAuth: true, authPassphrase },
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(`INSERT INTO issues (id, num, title, body, status, created_at, updated_at)
                     VALUES ('${issueId}', ${Number(issueId.slice(1))}, 'Diff follow-up', '', 'doing', 1, 1)`);
      },
    });
    const repo = stack.workDir;
    const wt = path.join(repo, '.worktrees', 'review');
    isolatedGit(repo, 'init', '-b', 'main');
    isolatedGit(repo, 'config', 'user.name', 'Diff Followup Test');
    isolatedGit(repo, 'config', 'user.email', 'diff-followup@example.org');
    fs.writeFileSync(path.join(repo, 'README.md'), 'baseline\n');
    isolatedGit(repo, 'add', '.');
    isolatedGit(repo, 'commit', '-m', 'baseline');
    isolatedGit(repo, 'worktree', 'add', '-b', 'leaf/review', wt, 'main');
    stack.db.raw.prepare("UPDATE actors SET issue_id=?, workspace_json=? WHERE id='del-sim-w1'").run(
      issueId,
      JSON.stringify({ kind: 'worktree', id: 'review', root: wt, repo, branch: 'leaf/review', writeScope: ['.'] }),
    );
    async function get<T>(query: string): Promise<T> {
      const response = await fetchJson<T>(`${stack.baseUrl}/api/issues/${issueId}/diff${query}`, {
        headers: { Authorization: `Bearer ${authPassphrase}` },
      });
      assert.equal(response.status, 200);
      return response.body;
    }
    return { stack, repo, wt, get };
  }

  afterEach(() => {
    while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  describe('issue diff follow-ups', () => {
    it('keeps empty secret assignments line-local and prefixes CRLF once', () => {
      const patch = redactDiffPatch(
        '+SECRET_TOKEN=\r\n+APP_NAME=public-demo\r\n+second public line',
        [],
      );
      assert.match(patch, /\+SECRET_TOKEN=\r\n\+APP_NAME=public-demo\r\n\+second public line/);
      assert.doesNotMatch(patch, /\+APP_NAME=\[REDACTED\]/);
      assert.doesNotMatch(patch, /\r\+\n/);
    });

    it('reports a gitlink-to-file mode change from raw worktree diff data', () => {
      const repo = makeRepo();
      const sub = path.join(repo, 'sub-src');
      fs.mkdirSync(sub);
      isolatedGit(sub, 'init', '-b', 'main');
      isolatedGit(sub, 'config', 'user.name', 'Diff Followup Test');
      isolatedGit(sub, 'config', 'user.email', 'diff-followup@example.org');
      fs.writeFileSync(path.join(sub, 'README'), 'submodule\n');
      isolatedGit(sub, 'add', '.');
      isolatedGit(sub, 'commit', '-m', 'submodule');
      const sha = isolatedGit(sub, 'rev-parse', 'HEAD');
      isolatedGit(repo, 'update-index', '--add', '--cacheinfo', `160000,${sha},library`);
      isolatedGit(repo, 'commit', '-m', 'baseline');
      fs.writeFileSync(path.join(repo, 'library'), 'replacement\n');
      const raw = execFileSync('git', ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--submodule=short'], {
        cwd: repo,
        env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C.UTF-8', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      });
      const entries = parseGitDiffRawZ(raw);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.status, 'typechange');
      assert.equal(entries[0]!.oldMode, '160000');
      assert.equal(entries[0]!.newMode, '100644');
    });

    it('drops the incomplete final line for byte-capped object reads', async () => {
      const repo = makeRepo();
      const content = 'ordinaryText '.repeat(Math.ceil(ISSUE_DIFF_MAX_PATCH_BYTES / 8)) + '\nEND\n';
      fs.writeFileSync(path.join(repo, 'large.txt'), content);
      isolatedGit(repo, 'add', 'large.txt');
      const sha = isolatedGit(repo, 'hash-object', 'large.txt');
      const result = await readObjectBackedFilePatch(repo, {
        oldMode: '000000',
        newMode: '100644',
        oldSha: '0'.repeat(40),
        newSha: sha,
        status: 'added',
        oldPath: null,
        path: 'large.txt',
      });
      assert.equal(result.truncatedBytes, true);
      assert.equal(result.truncatedLines, false);
      assert.doesNotMatch(result.rawText, /ordinaryText/);
      assert.doesNotMatch(result.rawText, /END/);
    });

    it('serves the CRLF untracked fix through Gateway', async () => {
      const { stack, wt, get } = await makeGatewayReview('I5543');
      try {
        fs.writeFileSync(path.join(wt, 'preview.txt'), 'SECRET_TOKEN=\r\nAPP_NAME=public-demo\r\nsecond public line\r\n');
        const summary = await get<{ reviews: Array<{ id: string; dirty: boolean }> }>('');
        assert.ok(summary.reviews[0], JSON.stringify(summary));
        const review = summary.reviews[0]!;
        const detail = await get<{ workspaceFiles: Array<{ id: string; stage?: string }> }>(`?review=${review.id}`);
        const file = detail.workspaceFiles.find((item) => item.stage === 'untracked')!;
        const patch = await get<{ patch: string; reason: string | null }>(`?review=${review.id}&file=${file.id}`);
        assert.equal(patch.reason, null);
        assert.match(patch.patch, /\+SECRET_TOKEN=\r\n\+APP_NAME=public-demo\r\n\+second public line/);
        assert.doesNotMatch(patch.patch, /\r\+\n/);
      } finally {
        await stack.cleanup();
      }
    });

    it('lists an unstaged gitlink-to-file replacement as dirty typechange through Gateway', async () => {
      const { stack, repo, wt, get } = await makeGatewayReview('I5542');
      try {
        const sub = path.join(repo, 'sub-source');
        fs.mkdirSync(sub);
        isolatedGit(sub, 'init', '-b', 'main');
        isolatedGit(sub, 'config', 'user.name', 'Diff Followup Test');
        isolatedGit(sub, 'config', 'user.email', 'diff-followup@example.org');
        fs.writeFileSync(path.join(sub, 'README'), 'submodule\n');
        isolatedGit(sub, 'add', '.');
        isolatedGit(sub, 'commit', '-m', 'submodule');
        const sha = isolatedGit(sub, 'rev-parse', 'HEAD');
        isolatedGit(repo, 'update-index', '--add', '--cacheinfo', `160000,${sha},library`);
        isolatedGit(repo, 'commit', '-m', 'add gitlink');
        isolatedGit(wt, 'merge', '--ff-only', 'main');
        // The actor worktree is intentionally replaced in place after its branch
        // was created, matching the reported live workspace failure.
        fs.rmSync(path.join(wt, 'library'), { recursive: true, force: true });
        fs.writeFileSync(path.join(wt, 'library'), 'replacement\n');
        const summary = await get<{ reviews: Array<{ id: string; dirty: boolean }> }>('');
        assert.equal(summary.reviews[0]!.dirty, true);
        const detail = await get<{ workspaceFiles: Array<{ path: string; stage?: string; status: string }> }>(`?review=${summary.reviews[0]!.id}`);
        assert.deepEqual(detail.workspaceFiles.filter((item) => item.path === 'library').map((item) => [item.stage, item.status]), [['unstaged', 'typechange']]);
      } finally {
        await stack.cleanup();
      }
    });
  });
});

describe("Git filter neutralization and non-UTF-8 byte-split redaction", () => {
  const tmpDirs: string[] = [];

  function isolatedGit(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      env: {
        PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        HOME: '/nonexistent',
        LANG: 'C.UTF-8',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_AUTHOR_NAME: 'I608 Diff Test',
        GIT_AUTHOR_EMAIL: 'i608@example.org',
        GIT_COMMITTER_NAME: 'I608 Diff Test',
        GIT_COMMITTER_EMAIL: 'i608@example.org',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  function makeRepo(): string {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i608-'));
    tmpDirs.push(repo);
    isolatedGit(repo, 'init', '-b', 'main');
    isolatedGit(repo, 'config', 'user.name', 'I608 Diff Test');
    isolatedGit(repo, 'config', 'user.email', 'i608@example.org');
    return repo;
  }

  afterEach(() => {
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('blocks repository filter commands during the issue diff summary scan', async (t) => {
    const authPassphrase = 'test-owner-i608-filter';
    const marker = path.join(os.tmpdir(), `leaf-i608-filter-${process.pid}-${Date.now()}`);
    const stack = await startGatewayStack({
      prefix: 'leaf-i608-filter-',
      createWorkDir: true,
      gatewayOptions: { requireAuth: true, authPassphrase },
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(`INSERT INTO issues (id, num, title, body, status, created_at, updated_at)
                     VALUES ('I608', 608, 'Diff filter hardening', '', 'doing', 1, 1)`);
      },
    });
    t.after(async () => {
      fs.rmSync(marker, { force: true });
      await stack.cleanup();
    });

    const repo = stack.workDir;
    const worktree = path.join(repo, '.worktrees', 'review');
    isolatedGit(repo, 'init', '-b', 'main');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n');
    fs.writeFileSync(path.join(repo, 'sample.txt'), 'baseline\n');
    isolatedGit(repo, 'add', '.');
    isolatedGit(repo, 'commit', '-m', 'baseline');
    isolatedGit(repo, 'config', 'filter.evil.clean', `touch ${marker} && cat`);
    isolatedGit(repo, 'worktree', 'add', '-b', 'leaf/i608-filter', worktree, 'main');
    stack.db.raw.prepare("UPDATE actors SET issue_id='I608', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({
        kind: 'worktree',
        id: 'i608-filter',
        root: worktree,
        repo,
        branch: 'leaf/i608-filter',
        writeScope: ['.'],
      }),
    );
    fs.writeFileSync(path.join(worktree, 'sample.txt'), 'changed\n');

    // Prove the fixture would execute its command without the hardening, then reset
    // the marker before exercising the owner-facing summary route.
    isolatedGit(worktree, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv');
    assert.equal(fs.existsSync(marker), true, 'fixture filter must be executable without neutralization');
    fs.rmSync(marker, { force: true });

    const response = await fetchJson<{ reviews: Array<{ id: string }> }>(
      `${stack.baseUrl}/api/issues/I608/diff`,
      { headers: { Authorization: `Bearer ${authPassphrase}` } },
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.reviews.length, 1);
    assert.equal(fs.existsSync(marker), false, 'issue diff summary must not execute filter.*.clean');
  });

  it('drops a byte-split credential line from a non-UTF-8 object patch before redaction', async () => {
    const repo = makeRepo();
    const rawName = Buffer.from([0x70, 0xff, 0x61, 0x74, 0x68, 0x2e, 0x74, 0x78, 0x74]);
    const rawPath = Buffer.concat([Buffer.from(repo), Buffer.from(path.sep), rawName]);
    const baseline = Buffer.from('old\n', 'utf8');
    fs.writeFileSync(rawPath, baseline);
    isolatedGit(repo, 'add', '-A');
    isolatedGit(repo, 'commit', '-m', 'baseline');

    const newContent = Buffer.from(
      `/tmp/${'a'.repeat(261_865)}\nhttps://alice:SuperSecretPass999@evil.example/private.git\n`,
      'utf8',
    );
    fs.writeFileSync(rawPath, newContent);
    isolatedGit(repo, 'add', '-A');
    const raw = execFileSync('git', [
      'diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv',
    ], {
      cwd: repo,
      env: {
        PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        HOME: '/nonexistent',
        LANG: 'C.UTF-8',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [target] = parseGitDiffRawZ(raw);
    assert.ok(target);
    assert.equal(target.nonUtf8Path, true);
    assert.equal(target.path, 'p\\xffath.txt');

    const result = await readObjectBackedFilePatch(repo, target);
    assert.equal(result.truncatedBytes, true);
    assert.equal(result.truncatedLines, false);
    assert.doesNotMatch(result.rawText, /SuperSecretPass999/);

    const redacted = redactDiffPatch(result.rawText, [repo]);
    const bounded = enforcePatchLimits(redacted, result.truncatedBytes, 'size_limit');
    assert.equal(bounded.reason, 'size_limit');
    assert.ok(Buffer.byteLength(bounded.patch, 'utf8') <= ISSUE_DIFF_MAX_PATCH_BYTES);
    assert.doesNotMatch(bounded.patch, /https:\/\/alice:SuperSecretPass999/);
  });

  it('auto-neutralizes a diff command even when the caller omits the option', async () => {
    const repo = makeRepo();
    const marker = path.join(repo, 'filter-marker');
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n');
    fs.writeFileSync(path.join(repo, 'sample.txt'), 'baseline\n');
    isolatedGit(repo, 'add', '.');
    isolatedGit(repo, 'commit', '-m', 'baseline');
    isolatedGit(repo, 'config', 'filter.evil.clean', `touch ${marker} && cat`);
    fs.writeFileSync(path.join(repo, 'sample.txt'), 'changed\n');

    const result = await runSafeGit(repo, [
      'diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv',
    ]);
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(marker), false);
  });
});

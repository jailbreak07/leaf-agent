import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GIT_SYNC_MAX_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_CHUNKS,
  assertSafeGitPatch,
  assertSafeGitRelPath,
  execGitAsync,
  execGitBufferAsync,
  parseGitStatusPorcelainZ,
  parseGitSyncManifest,
  readGitCheckoutEol,
} from '../src/index.ts';

describe('@leaf/node git-sync security validators & async git runner', () => {
  it('validates relative paths and rejects traversal, absolute, .git, and control characters', () => {
    assert.equal(assertSafeGitRelPath('src/index.ts'), 'src/index.ts');
    assert.equal(assertSafeGitRelPath('packages/cli/test/a.test.ts'), 'packages/cli/test/a.test.ts');

    for (const bad of [
      '',
      '/etc/passwd',
      '~/secret',
      'C:/Windows/System32',
      '../escape.txt',
      'src/../../escape.txt',
      'src/./file.ts',
      '.git/config',
      'sub/.GIT/hooks/pre-commit',
      'a\\b.ts',
      'a\0b.ts',
      'a\nb.ts',
    ]) {
      assert.throws(() => assertSafeGitRelPath(bad), /remote_cas_git_sync_unsafe_path/, `expected reject: ${bad}`);
    }
  });

  it('validates safe patches and rejects traversal, .git edits, symlink mode 120000, and submodule mode 160000', () => {
    const validPatch = Buffer.from(
      [
        'diff --git a/src/app.ts b/src/app.ts',
        'index 1111111..2222222 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1 +1 @@',
        '-export const v = 1;',
        '+export const v = 2;',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.doesNotThrow(() => assertSafeGitPatch(validPatch, '/tmp/ws'));

    const traversalPatch = Buffer.from(
      [
        'diff --git a/../pwn.txt b/../pwn.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/../pwn.txt',
        '@@ -0,0 +1 @@',
        '+pwned',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.throws(() => assertSafeGitPatch(traversalPatch, '/tmp/ws'), /remote_cas_git_sync_unsafe_path/);

    const dotGitPatch = Buffer.from(
      [
        'diff --git a/.git/config b/.git/config',
        '--- a/.git/config',
        '+++ b/.git/config',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.throws(() => assertSafeGitPatch(dotGitPatch, '/tmp/ws'), /remote_cas_git_sync_unsafe_path/);

    const symlinkPatch = Buffer.from(
      [
        'diff --git a/evil-link b/evil-link',
        'new file mode 120000',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/evil-link',
        '@@ -0,0 +1 @@',
        '+/etc/passwd',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.throws(() => assertSafeGitPatch(symlinkPatch, '/tmp/ws'), /forbidden file mode/);

    const submodulePatch = Buffer.from(
      [
        'diff --git a/submod b/submod',
        'new file mode 160000',
        'index 0000000..1111111',
        '--- /dev/null',
        '+++ b/submod',
        '@@ -0,0 +1 @@',
        '+Subproject commit 1111111111111111111111111111111111111111',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.throws(() => assertSafeGitPatch(submodulePatch, '/tmp/ws'), /forbidden file mode/);
  });

  it('accepts safe relative symlink patches while rejecting escaping targets and allowing removal/conversion', t => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-safe-link-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'src', 'app.ts'), 'export const ok = true;\n');

    const safeAdded = Buffer.from([
      'diff --git a/bin/app b/bin/app',
      'new file mode 120000',
      'index 0000000..1111111',
      '--- /dev/null',
      '+++ b/bin/app',
      '@@ -0,0 +1 @@',
      '+src/app.ts',
      '',
    ].join('\n'));
    assert.doesNotThrow(() => assertSafeGitPatch(safeAdded, workspace, { allowRelativeSymlinks: true }));

    const safeRetarget = Buffer.from([
      'diff --git a/bin/app b/bin/app',
      'index 1111111..2222222 120000',
      '--- a/bin/app',
      '+++ b/bin/app',
      '@@ -1 +1 @@',
      '-src/old.ts',
      '+src/app.ts',
      '',
    ].join('\n'));
    assert.doesNotThrow(() => assertSafeGitPatch(safeRetarget, workspace, { allowRelativeSymlinks: true }));

    const escaped = Buffer.from(safeAdded.toString().replace('+src/app.ts', '+../../outside'), 'utf8');
    assert.throws(
      () => assertSafeGitPatch(escaped, workspace, { allowRelativeSymlinks: true }),
      /symlink target escapes workspace/,
    );

    const deleted = Buffer.from([
      'diff --git a/bin/app b/bin/app',
      'deleted file mode 120000',
      'index 1111111..0000000',
      '--- a/bin/app',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-src/app.ts',
      '',
    ].join('\n'));
    assert.doesNotThrow(() => assertSafeGitPatch(deleted, workspace, { allowRelativeSymlinks: true }));

    const converted = Buffer.from([
      'diff --git a/bin/app b/bin/app',
      'old mode 120000',
      'new mode 100644',
      'index 1111111..2222222',
      '--- a/bin/app',
      '+++ b/bin/app',
      '@@ -1 +1 @@',
      '-src/app.ts',
      '+regular file',
      '',
    ].join('\n'));
    assert.doesNotThrow(() => assertSafeGitPatch(converted, workspace, { allowRelativeSymlinks: true }));

    // Also verify symlinked workspace roots (e.g. macOS /var -> /private/var) accept safe relative symlinks and still block escapes.
    const linkedParent = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-link-root-'));
    t.after(() => fs.rmSync(linkedParent, { recursive: true, force: true }));
    const linkedWorkspace = path.join(linkedParent, 'ws-link');
    fs.symlinkSync(workspace, linkedWorkspace);
    assert.doesNotThrow(() => assertSafeGitPatch(safeAdded, linkedWorkspace, { allowRelativeSymlinks: true }));
    assert.throws(
      () => assertSafeGitPatch(escaped, linkedWorkspace, { allowRelativeSymlinks: true }),
      /symlink target escapes workspace/,
    );
  });

  it('strictly parses GitSyncManifest and rejects invalid SHAs or unsafe untracked paths', () => {
    const sha40 = 'a'.repeat(40);
    const sha64 = 'b'.repeat(64);
    const parsed = parseGitSyncManifest({
      mode: 'bundle',
      baseCommit: sha40,
      shallow: true,
      incremental: true,
      parentCommit: 'c'.repeat(40),
      bundleSha256: sha64,
      patchSha256: 'd'.repeat(64),
      untrackedFiles: [{ path: 'src/new.ts', sha256: sha64, executable: false }],
    });
    assert.ok(parsed);
    assert.equal(parsed.baseCommit, sha40);
    assert.equal(parsed.shallow, true);
    assert.equal(parsed.incremental, true);

    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, shallow: 'yes' }), null);
    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, checkoutEol: 'unknown' }), null);
    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: '--upload-pack=evil' }), null);
    assert.equal(
      parseGitSyncManifest({
        mode: 'bundle',
        baseCommit: sha40,
        untrackedFiles: [{ path: '../escape.txt', sha256: sha64 }],
      }),
      null,
    );

    // chunked bundle manifest validation
    const chunked = parseGitSyncManifest({
      mode: 'bundle',
      baseCommit: sha40,
      shallow: true,
      bundleChunks: ['1'.repeat(64), '2'.repeat(64)],
      bundleBytes: 40 * 1024 * 1024,
    });
    assert.ok(chunked);
    assert.deepEqual(chunked.bundleChunks, ['1'.repeat(64), '2'.repeat(64)]);
    assert.equal(chunked.bundleBytes, 40 * 1024 * 1024);

    // Reject ambiguous manifest with both bundleSha256 and bundleChunks
    assert.equal(
      parseGitSyncManifest({
        mode: 'bundle',
        baseCommit: sha40,
        bundleSha256: sha64,
        bundleChunks: ['1'.repeat(64)],
      }),
      null,
    );
    // Reject empty, oversized, or malformed bundleChunks
    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, bundleChunks: [] }), null);
    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, bundleChunks: ['not-a-sha'] }), null);
    assert.equal(
      parseGitSyncManifest({
        mode: 'bundle',
        baseCommit: sha40,
        bundleChunks: Array.from({ length: GIT_SYNC_MAX_BUNDLE_CHUNKS + 1 }, () => sha64),
      }),
      null,
    );
    // Reject invalid bundleBytes
    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, bundleBytes: 0 }), null);
    assert.equal(parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, bundleBytes: -1 }), null);
    assert.equal(
      parseGitSyncManifest({ mode: 'bundle', baseCommit: sha40, bundleBytes: GIT_SYNC_MAX_BUNDLE_BYTES + 1 }),
      null,
    );
  });

  it('parses git status --porcelain=v1 -z output including renames', () => {
    const raw = Buffer.from(' M src/a.ts\0?? src/new.ts\0R  src/renamed.ts\0src/old.ts\0', 'utf8');
    const entries = parseGitStatusPorcelainZ(raw);
    assert.deepEqual(entries, [
      { status: ' M', path: 'src/a.ts' },
      { status: '??', path: 'src/new.ts' },
      { status: 'R ', path: 'src/renamed.ts', origPath: 'src/old.ts' },
    ]);
  });

  it('selects NUL for native Windows Git even when tested on Unix', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-win-hooks-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    let git;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      git = await import(import.meta.resolve('../src/git-sync.ts') + '?win32');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    assert.equal((await git.execGitAsync(['config', '--get', 'core.hooksPath'], { cwd: dir })).trim(), 'NUL');
  });

  it('execGitAsync disables repository git hooks via the platform null device', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-hooks-'));
    try {
      execFileSync('git', ['init'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@leaf.local'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Leaf Test'], { cwd: dir });
      fs.writeFileSync(path.join(dir, 'a.txt'), 'v1\n');
      execFileSync('git', ['add', 'a.txt'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

      const marker = path.join(dir, 'hook-ran.marker');
      const hookPath = path.join(dir, '.git', 'hooks', 'post-checkout');
      fs.writeFileSync(hookPath, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });

      assert.equal((await execGitAsync(['config', '--get', 'core.hooksPath'], { cwd: dir })).trim(),
        process.platform === 'win32' ? 'NUL' : '/dev/null');
      const head = (await execGitAsync(['rev-parse', 'HEAD'], { cwd: dir })).trim();
      await execGitAsync(['checkout', '-f', head], { cwd: dir });
      assert.equal(fs.existsSync(marker), false, 'post-checkout hook MUST NOT execute');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves host EOL from system and local config without importing other system settings', async t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-eol-config-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const env = { ...process.env, GIT_CONFIG_SYSTEM: path.join(cwd, 'system.config'), GIT_CONFIG_GLOBAL: path.join(cwd, 'global.config') };
    delete env.GIT_CONFIG_NOSYSTEM;
    fs.writeFileSync(env.GIT_CONFIG_SYSTEM, '[core]\n autocrlf = on\n fsmonitor = true\n[leaf]\n marker = system\n');
    await execGitAsync(['init'], { cwd, env });
    assert.equal(await readGitCheckoutEol({ cwd, env }), 'autocrlf');
    assert.equal((await execGitAsync(['config', '--get', '--default', 'absent', 'leaf.marker'], { cwd, env })).trim(), 'absent');
    fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[core]\n autocrlf = input\n');
    assert.equal(await readGitCheckoutEol({ cwd, env }), 'input');
    await execGitAsync(['config', 'core.autocrlf', 'false'], { cwd, env });
    await execGitAsync(['config', 'core.eol', 'crlf'], { cwd, env });
    assert.equal(await readGitCheckoutEol({ cwd, env }), 'crlf');
    await execGitAsync(['config', 'core.eol', 'lf'], { cwd, env });
    assert.equal(await readGitCheckoutEol({ cwd, env }), undefined);
  });

  it('pins core.eol=lf for text=auto even under core.eol=crlf global config while honoring explicit eol=crlf', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-eol-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-home-'));
    try {
      fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[core]\n\teol = crlf\n', 'utf8');
      const crlfEnv: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, GIT_CONFIG_GLOBAL: path.join(fakeHome, '.gitconfig') };

      execFileSync('git', ['init'], { cwd: dir, env: crlfEnv });
      execFileSync('git', ['config', 'user.email', 'test@leaf.local'], { cwd: dir, env: crlfEnv });
      execFileSync('git', ['config', 'user.name', 'Leaf Test'], { cwd: dir, env: crlfEnv });
      fs.writeFileSync(path.join(dir, '.gitattributes'), '* text=auto\n*.cmd text eol=crlf\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'run.cmd'), '@echo off\r\necho v1\r\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: dir, env: crlfEnv });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: crlfEnv });

      const appBlob = (await execGitAsync(['rev-parse', 'HEAD:app.ts'], { cwd: dir, env: crlfEnv })).trim();
      const cmdBlob = (await execGitAsync(['rev-parse', 'HEAD:run.cmd'], { cwd: dir, env: crlfEnv })).trim();

      const appFiltered = await execGitBufferAsync(['cat-file', '--filters', '--path=app.ts', appBlob], { cwd: dir, env: crlfEnv });
      const cmdFiltered = await execGitBufferAsync(['cat-file', '--filters', '--path=run.cmd', cmdBlob], { cwd: dir, env: crlfEnv });

      assert.equal(appFiltered.toString('utf8'), 'export const v = 1;\n', 'text=auto must use LF baseline');
      assert.equal(cmdFiltered.toString('utf8'), '@echo off\r\necho v1\r\n', 'explicit eol=crlf must preserve CRLF');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

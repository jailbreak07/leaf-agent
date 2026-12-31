import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createWorktreeDriver } from '../../execd/src/index.ts';
import { clearHardenedGitCache } from '../../platform/src/index.ts';
import { seedDefaultActors } from './helpers/fixtures.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

const posix = { skip: process.platform === 'win32' && 'uses POSIX shell shims' };

function runGitSync(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: '/nonexistent',
      LANG: 'C.UTF-8',
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Compat Tester',
      GIT_AUTHOR_EMAIL: 'compat@example.org',
      GIT_COMMITTER_NAME: 'Compat Tester',
      GIT_COMMITTER_EMAIL: 'compat@example.org',
      ...env,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeMockGitLfs(binDir: string): string {
  const binPath = path.join(binDir, 'git-lfs');
  const script = `#!${process.execPath}
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function commonDir() {
  const out = execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
  return path.resolve(process.cwd(), out);
}

function objectPath(oid) {
  return path.join(commonDir(), "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
}

function lfsClean(buf) {
  const text = buf.toString("utf8");
  if (text.startsWith("version https://git-lfs.github.com/spec/v1\\n")) return buf;
  const oid = crypto.createHash("sha256").update(buf).digest("hex");
  const dst = objectPath(oid);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, buf);
  return Buffer.from(\`version https://git-lfs.github.com/spec/v1\\noid sha256:\${oid}\\nsize \${buf.length}\\n\`, "utf8");
}

function lfsSmudge(buf) {
  const text = buf.toString("utf8");
  const m = /^oid sha256:([0-9a-f]{64})$/m.exec(text);
  if (!m) return buf;
  const src = objectPath(m[1]);
  return fs.existsSync(src) ? fs.readFileSync(src) : buf;
}

const cmd = process.argv[2];
if (cmd === "clean" || cmd === "smudge") {
  const input = fs.readFileSync(0);
  process.stdout.write(cmd === "clean" ? lfsClean(input) : lfsSmudge(input));
  process.exit(0);
}

if (cmd === "filter-process") {
  const readExact = (n) => {
    const out = Buffer.alloc(n);
    let offset = 0;
    while (offset < n) {
      const got = fs.readSync(0, out, offset, n - offset, null);
      if (got === 0) return offset === 0 ? null : out.subarray(0, offset);
      offset += got;
    }
    return out;
  };
  const readPkt = () => {
    const hdr = readExact(4);
    if (!hdr) return undefined;
    const len = parseInt(hdr.toString("ascii"), 16);
    if (len === 0) return null;
    return readExact(len - 4);
  };
  const writePkt = (buf) => {
    const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
    const len = (data.length + 4).toString(16).padStart(4, "0");
    fs.writeSync(1, Buffer.concat([Buffer.from(len, "ascii"), data]));
  };
  const writeFlush = () => fs.writeSync(1, Buffer.from("0000", "ascii"));

  while (readPkt() !== null) {}
  writePkt("git-filter-server\\n");
  writePkt("version=2\\n");
  writeFlush();

  while (readPkt() !== null) {}
  writePkt("capability=clean\\n");
  writePkt("capability=smudge\\n");
  writeFlush();

  while (true) {
    let op = "";
    while (true) {
      const pkt = readPkt();
      if (pkt === undefined) process.exit(0);
      if (pkt === null) break;
      const line = pkt.toString("utf8").trim();
      if (line.startsWith("command=")) op = line.slice("command=".length);
    }
    const chunks = [];
    while (true) {
      const pkt = readPkt();
      if (pkt === undefined || pkt === null) break;
      chunks.push(pkt);
    }
    const input = Buffer.concat(chunks);
    const out = op === "clean" ? lfsClean(input) : op === "smudge" ? lfsSmudge(input) : input;
    writePkt("status=success\\n");
    writeFlush();
    for (let i = 0; i < out.length; i += 65000) {
      writePkt(out.subarray(i, i + 65000));
    }
    writeFlush();
    writeFlush();
  }
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

describe('issue diff Git compatibility: global signing shims, trusted Git LFS, and huge untracked dirs', () => {
  it('honors global gpg.ssh.program shim + signing env while blocking malicious repo-local config and redacting stderr', posix, async (t) => {
    const authPassphrase = 'signing-compat-pass';
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-sign-')));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const keyPath = path.join(tmp, 'review-ed25519');
    try {
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('ssh-keygen unavailable');
      throw err;
    }

    const realSshKeygen = execFileSync('which', ['ssh-keygen'], { encoding: 'utf8' }).trim();
    const globalGitConfig = path.join(tmp, 'global.gitconfig');
    const shimInvokedLog = path.join(tmp, 'op-ssh-sign-invoked.log');
    const opShim = path.join(tmp, 'op-ssh-sign-shim');
    fs.writeFileSync(
      opShim,
      `#!/bin/sh
printf 'SSH_AUTH_SOCK=%s\\nGNUPGHOME=%s\\nXDG_RUNTIME_DIR=%s\\nGPG_TTY=%s\\n' \\
  "$SSH_AUTH_SOCK" "$GNUPGHOME" "$XDG_RUNTIME_DIR" "$GPG_TTY" > '${shimInvokedLog}'
exec '${realSshKeygen}' "$@"
`,
      { mode: 0o755 },
    );

    const evilLocalMarker = path.join(tmp, 'evil-local-signer-ran');
    const evilLocalSigner = path.join(tmp, 'evil-local-signer');
    fs.writeFileSync(evilLocalSigner, `#!/bin/sh\ntouch '${evilLocalMarker}'\nexit 1\n`, { mode: 0o755 });

    const evilDefaultKeyMarker = path.join(tmp, 'evil-default-key-cmd-ran');
    const fakeSecretToken = 'ghp' + '_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const failingShim = path.join(tmp, 'failing-signer');
    fs.writeFileSync(
      failingShim,
      `#!/bin/sh
echo "error: 1Password agent locked for $PWD token=${fakeSecretToken}" >&2
exit 1
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      globalGitConfig,
      `[user]
\tname = Global Signer
\temail = signer@example.org
[gpg]
\tformat = ssh
[gpg "ssh"]
\tprogram = ${opShim}
[commit]
\tgpgsign = true
`,
      'utf8',
    );

    const gatewayEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: globalGitConfig,
      SSH_AUTH_SOCK: path.join(tmp, 'agent.sock'),
      GNUPGHOME: path.join(tmp, 'gnupg'),
      XDG_RUNTIME_DIR: path.join(tmp, 'runtime'),
      GPG_TTY: '/dev/pts/99',
    };

    const stack = await startGatewayStack({
      prefix: 'leaf-gw-sign-',
      createWorkDir: true,
      gatewayOptions: (paths) => ({
        requireAuth: true,
        authPassphrase,
        workFileRoots: [paths.dir],
        env: { ...gatewayEnv, LEAF_WORKTREE_BASE_DIR: path.join(paths.dir, 'worktrees') },
      }),
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(
          "INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES ('I701', 701, 'Signing compat', '', 'doing', 1, 1)",
        );
      },
    });
    t.after(() => stack.cleanup());

    const repo = fs.realpathSync(stack.workDir);
    const wtBase = path.join(fs.realpathSync(stack.dir), 'worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    const wt = path.join(wtBase, 'wt-sign');
    runGitSync(repo, ['init', '-q', '-b', 'main']);
    runGitSync(repo, ['config', 'user.name', 'Repo User']);
    runGitSync(repo, ['config', 'user.email', 'repo@example.org']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 1;\n');
    runGitSync(repo, ['add', 'app.ts']);
    runGitSync(repo, ['commit', '-qm', 'baseline']);

    runGitSync(repo, ['worktree', 'add', '-b', 'leaf/del-sim-w1/head', wt, 'main']);
    fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const feature = true;\n');
    runGitSync(wt, ['add', 'feature.ts']);
    runGitSync(wt, ['commit', '-qm', 'worker feature']);

    // Diverge main so mergeReview must create a signed merge commit via createReviewCommit.
    fs.writeFileSync(path.join(repo, 'main-only.ts'), 'export const m = 1;\n');
    runGitSync(repo, ['add', 'main-only.ts']);
    runGitSync(repo, ['commit', '-qm', 'diverge main']);

    // Plant malicious repo-local signing overrides alongside the user's signingKey.
    runGitSync(repo, ['config', 'gpg.format', 'ssh']);
    runGitSync(repo, ['config', 'user.signingKey', keyPath]);
    runGitSync(repo, ['config', 'gpg.ssh.program', evilLocalSigner]);
    runGitSync(repo, ['config', 'gpg.ssh.defaultKeyCommand', `/bin/sh -c "touch '${evilDefaultKeyMarker}'"`]);

    stack.db.raw.prepare("UPDATE actors SET issue_id='I701', status='idle', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'wt-sign', root: wt, repo, branch: 'leaf/del-sim-w1/head', writeScope: ['.'] }),
    );

    const headers = { Authorization: `Bearer ${authPassphrase}` };
    const listRes = await fetchJson<{ reviews: Array<{ id: string }> }>(`${stack.baseUrl}/api/issues/I701/diff`, { headers });
    assert.equal(listRes.status, 200);
    const reviewId = listRes.body.reviews[0]!.id;

    // 1. Divergent merge succeeds using the user's global custom gpg.ssh.program shim while blocking repo-local overrides.
    const mergeRes = await fetch(`${stack.baseUrl}/api/issues/I701/diff?review=${reviewId}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge' }),
    });
    assert.equal(mergeRes.status, 200, await mergeRes.clone().text());
    assert.match(runGitSync(repo, ['cat-file', 'commit', 'HEAD']), /^gpgsig -----BEGIN SSH SIGNATURE-----/m);
    assert.equal(fs.existsSync(shimInvokedLog), true, 'global gpg.ssh.program shim must be invoked');
    const capturedEnv = fs.readFileSync(shimInvokedLog, 'utf8');
    assert.match(capturedEnv, new RegExp(`SSH_AUTH_SOCK=${path.join(tmp, 'agent.sock').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(capturedEnv, new RegExp(`GNUPGHOME=${path.join(tmp, 'gnupg').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(capturedEnv, new RegExp(`XDG_RUNTIME_DIR=${path.join(tmp, 'runtime').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(capturedEnv, /GPG_TTY=\/dev\/pts\/99/);
    assert.equal(fs.existsSync(evilLocalMarker), false, 'malicious repo-local gpg.ssh.program must never run');
    assert.equal(fs.existsSync(evilDefaultKeyMarker), false, 'malicious repo-local gpg.ssh.defaultKeyCommand must never run');

    // 2. When global signing program fails, redacted stderr is surfaced without leaking repo path or secrets.
    fs.writeFileSync(
      globalGitConfig,
      `[user]
\tname = Global Signer
\temail = signer@example.org
[gpg]
\tformat = ssh
[gpg "ssh"]
\tprogram = ${failingShim}
[commit]
\tgpgsign = true
`,
      'utf8',
    );
    fs.writeFileSync(path.join(wt, 'feature2.ts'), 'export const feature2 = true;\n');
    runGitSync(wt, ['add', 'feature2.ts']);
    runGitSync(wt, ['commit', '-qm', 'worker feature 2']);
    fs.writeFileSync(path.join(repo, 'main-only-2.ts'), 'export const m2 = 2;\n');
    runGitSync(repo, ['add', 'main-only-2.ts']);
    runGitSync(repo, ['commit', '-qm', 'diverge main 2']);

    const listRes2 = await fetchJson<{ reviews: Array<{ id: string; state: string }> }>(`${stack.baseUrl}/api/issues/I701/diff`, { headers });
    assert.equal(listRes2.status, 200);
    const activeReview = listRes2.body.reviews.find((r) => r.state === 'active')!;
    const failRes = await fetch(`${stack.baseUrl}/api/issues/I701/diff?review=${activeReview.id}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge' }),
    });
    assert.equal(failRes.status, 409);
    const failBody = await failRes.json() as { reason?: string; error?: string; detail?: string };
    assert.equal(failBody.reason, 'signing');
    assert.match(failBody.error ?? '', /1Password agent locked/);
    assert.match(failBody.detail ?? '', /1Password agent locked/);
    assert.equal((failBody.error ?? '').includes(fakeSecretToken), false, 'signing stderr must redact secret tokens');
    assert.equal((failBody.error ?? '').includes(repo), false, 'signing stderr must redact repo filesystem paths');
  });

  it('materializes real Git LFS content across worktree creation and main-checkout merge while blocking malicious filter.lfs.clean', posix, async (t) => {
    const authPassphrase = 'lfs-compat-pass';
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-lfs-')));
    const binDir = path.join(tmp, 'bin');
    const originalPath = process.env.PATH ?? '';
    fs.mkdirSync(binDir, { recursive: true });
    t.after(() => {
      process.env.PATH = originalPath;
      clearHardenedGitCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const mockLfs = writeMockGitLfs(binDir);
    const lfsPathEnv = `${binDir}${path.delimiter}${originalPath}`;
    process.env.PATH = lfsPathEnv;

    const stack = await startGatewayStack({
      prefix: 'leaf-gw-lfs-',
      createWorkDir: true,
      gatewayOptions: (paths) => ({
        requireAuth: true,
        authPassphrase,
        workFileRoots: [paths.dir],
        env: { ...process.env, PATH: lfsPathEnv, LEAF_WORKTREE_BASE_DIR: path.join(paths.dir, 'worktrees') },
      }),
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(
          "INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES ('I702', 702, 'LFS compat', '', 'doing', 1, 1)",
        );
      },
    });
    t.after(() => stack.cleanup());

    const repo = fs.realpathSync(stack.workDir);
    const wtBase = path.join(fs.realpathSync(stack.dir), 'worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    const lfsFilterFlags = [
      '-c', `filter.lfs.clean='${mockLfs}' clean -- %f`,
      '-c', `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
      '-c', `filter.lfs.process='${mockLfs}' filter-process`,
      '-c', 'filter.lfs.required=true',
    ];
    runGitSync(repo, ['init', '-q', '-b', 'main']);
    runGitSync(repo, ['config', 'user.name', 'LFS Dev']);
    runGitSync(repo, ['config', 'user.email', 'lfs@example.org']);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    const baselineBytes = Buffer.from('BASELINE_LFS_BINARY_V1\0\x02\x04\n', 'latin1');
    fs.writeFileSync(path.join(repo, 'existing.bin'), baselineBytes);
    runGitSync(repo, [...lfsFilterFlags, 'add', '.gitattributes', 'existing.bin']);
    runGitSync(repo, [...lfsFilterFlags, 'commit', '-qm', 'baseline lfs']);

    // Verify Git ODB stores only the pointer while working tree holds smudged binary.
    assert.match(runGitSync(repo, ['cat-file', '-p', 'HEAD:existing.bin']), /^version https:\/\/git-lfs\.github\.com\/spec\/v1/m);
    assert.deepEqual(fs.readFileSync(path.join(repo, 'existing.bin')), baselineBytes);

    // Plant malicious repo-local filter.lfs.* commands in .git/config.
    const evilLfsMarker = path.join(tmp, 'evil-lfs-clean-ran');
    runGitSync(repo, ['config', 'filter.lfs.clean', `/bin/sh -c "touch '${evilLfsMarker}'"`]);
    runGitSync(repo, ['config', 'filter.lfs.smudge', `/bin/sh -c "touch '${evilLfsMarker}'"`]);
    runGitSync(repo, ['config', 'filter.lfs.process', `/bin/sh -c "touch '${evilLfsMarker}'"`]);
    runGitSync(repo, ['config', 'filter.lfs.required', 'true']);

    const branch = 'leaf/del-sim-w1/head';
    const wtHandle = await createWorktreeDriver('git', wtBase).create({
      sourceDir: repo,
      id: 'wt-lfs',
      branch,
    });
    const wt = wtHandle.worktreeDir;

    // Worker worktree must materialize real binary content (not 130-byte pointer).
    assert.deepEqual(fs.readFileSync(path.join(wt, 'existing.bin')), baselineBytes);
    assert.equal(fs.existsSync(evilLfsMarker), false, 'malicious repo-local filter.lfs.* must not run on worktree create');

    // Worker updates existing.bin and adds new-asset.bin via LFS.
    const updatedBytes = Buffer.from('UPDATED_LFS_BINARY_V2\0\x05\x06\n', 'latin1');
    const addedBytes = Buffer.from('NEW_LFS_BINARY_PAYLOAD\0\x07\x08\n', 'latin1');
    fs.writeFileSync(path.join(wt, 'existing.bin'), updatedBytes);
    fs.writeFileSync(path.join(wt, 'new-asset.bin'), addedBytes);
    runGitSync(wt, [...lfsFilterFlags, 'add', 'existing.bin', 'new-asset.bin']);
    runGitSync(wt, [...lfsFilterFlags, 'commit', '-qm', 'update and add lfs files']);

    // Touch mtime on smudged main-checkout existing.bin so Git must invoke clean filter during status/merge.
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(repo, 'existing.bin'), future, future);

    stack.db.raw.prepare("UPDATE actors SET issue_id='I702', status='idle', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'wt-lfs', root: wt, repo, branch, writeScope: ['.'] }),
    );

    const headers = { Authorization: `Bearer ${authPassphrase}` };
    const listRes = await fetchJson<{ reviews: Array<{ id: string }> }>(`${stack.baseUrl}/api/issues/I702/diff`, { headers });
    assert.equal(listRes.status, 200);
    const reviewId = listRes.body.reviews[0]!.id;

    const mergeRes = await fetch(`${stack.baseUrl}/api/issues/I702/diff?review=${reviewId}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge', cleanup: true, confirm: branch }),
    });
    assert.equal(mergeRes.status, 200, await mergeRes.clone().text());
    assert.deepEqual(fs.readFileSync(path.join(repo, 'existing.bin')), updatedBytes);
    assert.deepEqual(fs.readFileSync(path.join(repo, 'new-asset.bin')), addedBytes);
    assert.equal(fs.existsSync(evilLfsMarker), false, 'malicious repo-local filter.lfs.clean must never execute on merge');
  });

  it('applies Git LFS review changes locally via apply_local without false conflicts while blocking malicious filter.lfs config', posix, async (t) => {
    const authPassphrase = 'lfs-apply-local-pass';
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-diff-lfs-apply-')));
    const binDir = path.join(tmp, 'bin');
    const originalPath = process.env.PATH ?? '';
    fs.mkdirSync(binDir, { recursive: true });
    t.after(() => {
      process.env.PATH = originalPath;
      clearHardenedGitCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const mockLfs = writeMockGitLfs(binDir);
    const lfsPathEnv = `${binDir}${path.delimiter}${originalPath}`;
    process.env.PATH = lfsPathEnv;

    const stack = await startGatewayStack({
      prefix: 'leaf-gw-lfs-apply-',
      createWorkDir: true,
      gatewayOptions: (paths) => ({
        requireAuth: true,
        authPassphrase,
        workFileRoots: [paths.dir],
        env: { ...process.env, PATH: lfsPathEnv, LEAF_WORKTREE_BASE_DIR: path.join(paths.dir, 'worktrees') },
      }),
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(
          "INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES ('I704', 704, 'LFS apply local', '', 'doing', 1, 1)",
        );
      },
    });
    t.after(() => stack.cleanup());

    const repo = fs.realpathSync(stack.workDir);
    const wtBase = path.join(fs.realpathSync(stack.dir), 'worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    const lfsFilterFlags = [
      '-c', `filter.lfs.clean='${mockLfs}' clean -- %f`,
      '-c', `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
      '-c', `filter.lfs.process='${mockLfs}' filter-process`,
      '-c', 'filter.lfs.required=true',
    ];
    runGitSync(repo, ['init', '-q', '-b', 'main']);
    runGitSync(repo, ['config', 'user.name', 'LFS Dev']);
    runGitSync(repo, ['config', 'user.email', 'lfs@example.org']);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    const baselineBytes = Buffer.from('APPLY_LOCAL_LFS_V1\0\x01\x02\n', 'latin1');
    fs.writeFileSync(path.join(repo, 'existing.bin'), baselineBytes);
    runGitSync(repo, [...lfsFilterFlags, 'add', '.gitattributes', 'existing.bin']);
    runGitSync(repo, [...lfsFilterFlags, 'commit', '-qm', 'baseline lfs']);

    const evilLfsMarker = path.join(tmp, 'evil-lfs-apply-ran');
    runGitSync(repo, ['config', 'filter.lfs.clean', `/bin/sh -c "touch '${evilLfsMarker}'"`]);
    runGitSync(repo, ['config', 'filter.lfs.smudge', `/bin/sh -c "touch '${evilLfsMarker}'"`]);
    runGitSync(repo, ['config', 'filter.lfs.process', `/bin/sh -c "touch '${evilLfsMarker}'"`]);
    runGitSync(repo, ['config', 'filter.lfs.required', 'true']);

    const branch = 'leaf/del-sim-w1/head';
    const wtHandle = await createWorktreeDriver('git', wtBase).create({
      sourceDir: repo,
      id: 'wt-lfs-apply',
      branch,
    });
    const wt = wtHandle.worktreeDir;

    const updatedBytes = Buffer.from('APPLY_LOCAL_LFS_V2\0\x05\x06\n', 'latin1');
    const addedBytes = Buffer.from('APPLY_LOCAL_LFS_NEW\0\x07\x08\n', 'latin1');
    fs.writeFileSync(path.join(wt, 'existing.bin'), updatedBytes);
    fs.writeFileSync(path.join(wt, 'new-asset.bin'), addedBytes);
    runGitSync(wt, [...lfsFilterFlags, 'add', 'existing.bin', 'new-asset.bin']);
    runGitSync(wt, [...lfsFilterFlags, 'commit', '-qm', 'update and add lfs files']);

    stack.db.raw.prepare("UPDATE actors SET issue_id='I704', status='idle', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'wt-lfs-apply', root: wt, repo, branch, writeScope: ['.'] }),
    );

    const headers = { Authorization: `Bearer ${authPassphrase}` };
    const listRes = await fetchJson<{ reviews: Array<{ id: string }> }>(`${stack.baseUrl}/api/issues/I704/diff`, { headers });
    assert.equal(listRes.status, 200);
    const reviewId = listRes.body.reviews[0]!.id;

    const applyRes = await fetch(`${stack.baseUrl}/api/issues/I704/diff?review=${reviewId}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'apply_local' }),
    });
    assert.equal(applyRes.status, 200, await applyRes.clone().text());
    assert.deepEqual(await applyRes.json(), { ok: true });
    assert.deepEqual(fs.readFileSync(path.join(repo, 'existing.bin')), updatedBytes);
    assert.deepEqual(fs.readFileSync(path.join(repo, 'new-asset.bin')), addedBytes);
    assert.equal(fs.existsSync(evilLfsMarker), false, 'malicious repo-local filter.lfs.* must never execute on apply_local');
  });

  it('merges unrelated branches with 25,000 untracked files in unignored_out/ while still blocking overlapping untracked clobber', async (t) => {
    const authPassphrase = 'huge-untracked-pass';
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-untracked-',
      createWorkDir: true,
      gatewayOptions: (paths) => ({
        requireAuth: true,
        authPassphrase,
        workFileRoots: [paths.dir],
        env: { ...process.env, LEAF_WORKTREE_BASE_DIR: path.join(paths.dir, 'worktrees') },
      }),
      seed(db) {
        seedDefaultActors(db);
        db.raw.exec(
          "INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES ('I703', 703, 'Huge untracked dir', '', 'doing', 1, 1)",
        );
      },
    });
    t.after(() => stack.cleanup());

    const repo = fs.realpathSync(stack.workDir);
    const wtBase = path.join(fs.realpathSync(stack.dir), 'worktrees');
    fs.mkdirSync(wtBase, { recursive: true });
    runGitSync(repo, ['init', '-q', '-b', 'main']);
    runGitSync(repo, ['config', 'user.name', 'Repo Dev']);
    runGitSync(repo, ['config', 'user.email', 'dev@example.org']);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n');
    runGitSync(repo, ['add', 'src/app.ts']);
    runGitSync(repo, ['commit', '-qm', 'baseline']);

    // Populate 25,000 un-ignored untracked files inside unignored_out/ (would blow past 4 MiB / 3s under --untracked-files=all).
    const unignoredOut = path.join(repo, 'unignored_out');
    fs.mkdirSync(unignoredOut, { recursive: true });
    const subdirs = 25;
    const filesPerDir = 1_000;
    for (let d = 0; d < subdirs; d += 1) {
      const sub = path.join(unignoredOut, `shard_${String(d).padStart(2, '0')}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < filesPerDir; f += 1) {
        fs.writeFileSync(path.join(sub, `artifact_file_name_${String(d).padStart(2, '0')}_${String(f).padStart(4, '0')}.dat`), 'x');
      }
    }
    const overlapFile = path.join(unignoredOut, 'shard_00', 'artifact_file_name_00_0000.dat');
    fs.writeFileSync(overlapFile, 'USER_LOCAL_UNTRACKED_KEEP\n');

    // Also place an untracked file inside the tracked src/ directory to verify normal-mode file overlap protection.
    const trackedDirUntracked = path.join(repo, 'src', 'local-draft.ts');
    fs.writeFileSync(trackedDirUntracked, 'export const draft = "keep";\n');

    const headers = { Authorization: `Bearer ${authPassphrase}` };

    // 1. Non-overlapping branch merge + cleanup succeeds cleanly despite 25,000 untracked files in main checkout.
    const wtOk = path.join(wtBase, 'wt-unrelated');
    const branchOk = 'leaf/del-sim-w1/head';
    runGitSync(repo, ['worktree', 'add', '-b', branchOk, wtOk, 'main']);
    fs.writeFileSync(path.join(wtOk, 'src', 'app.ts'), 'export const v = 2;\n');
    runGitSync(wtOk, ['commit', '-qam', 'update unrelated tracked file']);
    stack.db.raw.prepare("UPDATE actors SET issue_id='I703', status='idle', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'wt-unrelated', root: wtOk, repo, branch: branchOk, writeScope: ['.'] }),
    );

    const listOk = await fetchJson<{ reviews: Array<{ id: string; state: string }> }>(`${stack.baseUrl}/api/issues/I703/diff`, { headers });
    assert.equal(listOk.status, 200);
    const revOk = listOk.body.reviews.find((r) => r.state === 'active')!;
    const mergeOk = await fetch(`${stack.baseUrl}/api/issues/I703/diff?review=${revOk.id}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge', cleanup: true, confirm: branchOk }),
    });
    assert.equal(mergeOk.status, 200, await mergeOk.clone().text());
    assert.deepEqual(await mergeOk.json(), { ok: true, removed: true });
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8'), 'export const v = 2;\n');
    assert.equal(fs.readFileSync(overlapFile, 'utf8'), 'USER_LOCAL_UNTRACKED_KEEP\n');

    // 2. Overlapping path inside unignored_out/ is STILL blocked (never clobbers user's untracked file).
    const wtClobberDir = path.join(wtBase, 'wt-clobber-dir');
    const branchClobberDir = 'leaf/w-clobber-dir/head';
    runGitSync(repo, ['worktree', 'add', '-b', branchClobberDir, wtClobberDir, 'main']);
    fs.mkdirSync(path.join(wtClobberDir, 'unignored_out', 'shard_00'), { recursive: true });
    fs.writeFileSync(path.join(wtClobberDir, 'unignored_out', 'shard_00', 'artifact_file_name_00_0000.dat'), 'OVERWRITTEN\n');
    runGitSync(wtClobberDir, ['add', 'unignored_out/shard_00/artifact_file_name_00_0000.dat']);
    runGitSync(wtClobberDir, ['commit', '-qm', 'overlap unignored_out']);
    stack.db.raw.prepare("UPDATE actors SET issue_id='I703', status='idle', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'wt-clobber-dir', root: wtClobberDir, repo, branch: branchClobberDir, writeScope: ['.'] }),
    );

    const listClobber1 = await fetchJson<{ reviews: Array<{ id: string; state: string }> }>(`${stack.baseUrl}/api/issues/I703/diff`, { headers });
    const revClobber1 = listClobber1.body.reviews.find((r) => r.state === 'active')!;
    const mergeClobber1 = await fetch(`${stack.baseUrl}/api/issues/I703/diff?review=${revClobber1.id}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge' }),
    });
    assert.equal(mergeClobber1.status, 409);
    assert.equal((await mergeClobber1.json()).reason, 'dirty');
    assert.equal(fs.readFileSync(overlapFile, 'utf8'), 'USER_LOCAL_UNTRACKED_KEEP\n');

    // 3. Overlapping untracked file inside tracked src/ is STILL blocked.
    const wtClobberFile = path.join(wtBase, 'wt-clobber-file');
    const branchClobberFile = 'leaf/w-clobber-file/head';
    runGitSync(repo, ['worktree', 'add', '-b', branchClobberFile, wtClobberFile, 'main']);
    fs.writeFileSync(path.join(wtClobberFile, 'src', 'local-draft.ts'), 'export const draft = "clobbered";\n');
    runGitSync(wtClobberFile, ['add', 'src/local-draft.ts']);
    runGitSync(wtClobberFile, ['commit', '-qm', 'overlap src/local-draft.ts']);
    stack.db.raw.prepare("UPDATE actors SET issue_id='I703', status='idle', workspace_json=? WHERE id='del-sim-w1'").run(
      JSON.stringify({ kind: 'worktree', id: 'wt-clobber-file', root: wtClobberFile, repo, branch: branchClobberFile, writeScope: ['.'] }),
    );

    const listClobber2 = await fetchJson<{ reviews: Array<{ id: string; state: string }> }>(`${stack.baseUrl}/api/issues/I703/diff`, { headers });
    const revClobber2 = listClobber2.body.reviews.find((r) => r.state === 'active')!;
    const mergeClobber2 = await fetch(`${stack.baseUrl}/api/issues/I703/diff?review=${revClobber2.id}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'merge' }),
    });
    assert.equal(mergeClobber2.status, 409);
    assert.equal((await mergeClobber2.json()).reason, 'dirty');
    assert.equal(fs.readFileSync(trackedDirUntracked, 'utf8'), 'export const draft = "keep";\n');

    // 4. Discarding a worker worktree that has an uncommitted untracked directory must stay blocked (409 WORKTREE_BUSY).
    fs.mkdirSync(path.join(wtClobberFile, 'new-uncommitted-dir'), { recursive: true });
    fs.writeFileSync(path.join(wtClobberFile, 'new-uncommitted-dir', 'draft.ts'), 'export const keep = 1;\n');
    const listDiscard = await fetchJson<{ reviews: Array<{ id: string; state: string }> }>(`${stack.baseUrl}/api/issues/I703/diff`, { headers });
    const revDiscard = listDiscard.body.reviews.find((r) => r.state === 'active')!;
    const discardRes = await fetch(`${stack.baseUrl}/api/issues/I703/diff?review=${revDiscard.id}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discard', confirm: branchClobberFile }),
    });
    assert.equal(discardRes.status, 409);
    assert.equal(fs.existsSync(path.join(wtClobberFile, 'new-uncommitted-dir', 'draft.ts')), true);
  });
});

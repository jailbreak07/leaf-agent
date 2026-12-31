import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildCleanGitEnv, createWorktreeDriver } from '../../execd/src/index.ts';
import { clearHardenedGitCache } from '../../platform/src/index.ts';
import { provisionActorWorktree } from '../src/ctx/worktree-lifecycle.ts';
import { inspectWorktreeChanges } from '../src/local-worktree-gc.ts';

const posix = { skip: process.platform === 'win32' && 'uses POSIX shell shims' };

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

describe('CLI worktree provisioning and GC inspection Git LFS parity', () => {
  it('treats clean Git LFS repos as clean during inspectDirtySourceRepos and inspectWorktreeChanges while blocking malicious filter.lfs config', posix, async (t) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-lfs-')));
    const binDir = path.join(tmp, 'bin');
    const repoDir = path.join(tmp, 'repo');
    const wtBase = path.join(tmp, 'worktrees');
    const originalPath = process.env.PATH ?? '';
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(wtBase, { recursive: true });
    t.after(() => {
      process.env.PATH = originalPath;
      clearHardenedGitCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const mockLfs = writeMockGitLfs(binDir);
    const lfsPathEnv = `${binDir}${path.delimiter}${originalPath}`;
    const gitEnv = buildCleanGitEnv(process.env, {
      PATH: lfsPathEnv,
      GIT_AUTHOR_NAME: 'Leaf Agent',
      GIT_AUTHOR_EMAIL: 'noreply@leafagent.app',
      GIT_COMMITTER_NAME: 'Leaf Agent',
      GIT_COMMITTER_EMAIL: 'noreply@leafagent.app',
    });
    const lfsFlags = [
      '-c', `filter.lfs.clean='${mockLfs}' clean -- %f`,
      '-c', `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
      '-c', `filter.lfs.process='${mockLfs}' filter-process`,
      '-c', 'filter.lfs.required=true',
    ];
    const runGitSync = (cwd: string, args: string[]) =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });

    runGitSync(repoDir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    const payload = Buffer.from('SMUDGED_CLI_LFS_ASSET_V1\0\x03\x04\n', 'latin1');
    fs.writeFileSync(path.join(repoDir, 'asset.bin'), payload);
    runGitSync(repoDir, [...lfsFlags, 'add', '.gitattributes', 'asset.bin']);
    runGitSync(repoDir, [...lfsFlags, 'commit', '-qm', 'baseline lfs']);

    const hostileMarker = path.join(tmp, 'evil-cli-lfs-ran');
    runGitSync(repoDir, ['config', 'filter.lfs.clean', `/bin/sh -c "touch '${hostileMarker}'"`]);
    runGitSync(repoDir, ['config', 'filter.lfs.smudge', `/bin/sh -c "touch '${hostileMarker}'"`]);
    runGitSync(repoDir, ['config', 'filter.lfs.process', `/bin/sh -c "touch '${hostileMarker}'"`]);
    runGitSync(repoDir, ['config', 'filter.lfs.required', 'true']);

    // Touch mtime so git status must run the clean filter instead of trusting stat cache.
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(repoDir, 'asset.bin'), future, future);

    process.env.PATH = lfsPathEnv;

    // 1. provisionActorWorktree -> inspectDirtySourceRepos must NOT report clean LFS repo as dirty.
    let capturedStderr = '';
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write;
    let provisioned: Awaited<ReturnType<typeof provisionActorWorktree>>;
    try {
      provisioned = await provisionActorWorktree({
        actorId: 'del-lfs-worker',
        sourceDir: repoDir,
        rawWorktreeFlag: true,
        worktreeBaseDir: wtBase,
        env: { ...process.env, PATH: lfsPathEnv },
      });
    } finally {
      process.stderr.write = origStderrWrite;
    }

    assert.ok(provisioned);
    assert.equal(provisioned.sourceDirty, undefined, 'clean LFS source repo must not report sourceDirty');
    assert.equal(capturedStderr.includes('uncommitted or untracked changes'), false);
    assert.deepEqual(fs.readFileSync(path.join(provisioned.worktreePath, 'asset.bin')), payload);

    // 2. inspectWorktreeChanges on the clean LFS worktree (with touched mtime) must report clean.
    fs.utimesSync(path.join(provisioned.worktreePath, 'asset.bin'), future, future);
    const cleanGcInspect = await inspectWorktreeChanges(provisioned.worktreePath, {
      ...process.env,
      PATH: lfsPathEnv,
    });
    assert.equal(cleanGcInspect.isGitWorktree, true);
    assert.equal(cleanGcInspect.hasDirtyChanges, false);
    assert.equal(cleanGcInspect.hasUnmergedCommits, false);
    assert.equal(cleanGcInspect.hasUnmergedChanges, false);

    // 3. Modifying the LFS asset must still be detected as dirty by inspectWorktreeChanges.
    fs.writeFileSync(path.join(provisioned.worktreePath, 'asset.bin'), Buffer.from('MODIFIED_CLI_LFS_ASSET_V2\n', 'latin1'));
    const dirtyGcInspect = await inspectWorktreeChanges(provisioned.worktreePath, {
      ...process.env,
      PATH: lfsPathEnv,
    });
    assert.equal(dirtyGcInspect.hasDirtyChanges, true);
    assert.equal(dirtyGcInspect.hasUnmergedChanges, true);
    assert.equal(fs.existsSync(hostileMarker), false, 'malicious repo-local filter.lfs.* must never run');

    await createWorktreeDriver('git', wtBase).cleanup(provisioned.worktreePath, { skipArchive: true });
  });
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { buildSafeGitEnv, clearHardenedGitCache } from '../../platform/src/index.ts';
import { probeWorkspaceGitState, probeWorkspaceGitStateAsync } from '../src/index.ts';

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

for (const probe of [probeWorkspaceGitState, probeWorkspaceGitStateAsync]) {
  it(`${probe.name} counts changes without running repository monitors or filters`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-observation-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: buildSafeGitEnv() });
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=fixture\n');
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'before\n');
    git('add', '.');
    git('-c', 'user.name=Leaf Agent', '-c', 'user.email=noreply@leafagent.app', 'commit', '-m', 'initial');
    git('config', 'core.fsmonitor', "sh -c 'touch .git/monitor-ran'");
    git('config', 'filter.fixture.clean', "sh -c 'touch .git/filter-ran && cat'");
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'after\n');
    const result = await probe(dir);
    assert.equal(fs.existsSync(path.join(dir, '.git/monitor-ran')), false);
    assert.equal(fs.existsSync(path.join(dir, '.git/filter-ran')), false);
    assert.deepEqual(result, { exists: true, branch: 'main', gitStatus: 'dirty', dirtyFiles: 1 });
  });

  it(`${probe.name} reports unknown when a driver cannot be neutralized`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-unsafe-driver-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const opts = { cwd: dir, env: buildSafeGitEnv() };
    execFileSync('git', ['init', '-b', 'main'], opts);
    execFileSync('git', ['config', 'filter.bad=name.clean', 'false'], opts);
    assert.deepEqual(await probe(dir), { exists: true, branch: 'main', gitStatus: 'unknown', dirtyFiles: null });
  });

  it(`${probe.name} reports clean Git LFS repos as clean using trusted git-lfs while blocking malicious filter.lfs config`, posix, async (t) => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-observation-lfs-')));
    const binDir = path.join(tmp, 'bin');
    const repoDir = path.join(tmp, 'repo');
    const dirtyRepoDir = path.join(tmp, 'repo-dirty');
    const origPath = process.env.PATH ?? '';
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(dirtyRepoDir, { recursive: true });
    t.after(() => {
      process.env.PATH = origPath;
      clearHardenedGitCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const mockLfs = writeMockGitLfs(binDir);
    const lfsPathEnv = `${binDir}${path.delimiter}${origPath}`;
    const lfsFlags = [
      '-c', `filter.lfs.clean='${mockLfs}' clean -- %f`,
      '-c', `filter.lfs.smudge='${mockLfs}' smudge -- %f`,
      '-c', `filter.lfs.process='${mockLfs}' filter-process`,
      '-c', 'filter.lfs.required=true',
    ];
    const initLfsRepo = (dir: string) => {
      const env = { ...buildSafeGitEnv(), PATH: lfsPathEnv };
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env });
      git('init', '-b', 'main');
      fs.writeFileSync(path.join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      fs.writeFileSync(path.join(dir, 'asset.bin'), Buffer.from('SMUDGED_LFS_ASSET_V1\0\x01\n', 'latin1'));
      git(...lfsFlags, 'add', '.gitattributes', 'asset.bin');
      git(...lfsFlags, '-c', 'user.name=Leaf Agent', '-c', 'user.email=noreply@leafagent.app', 'commit', '-m', 'init lfs');
      const evilMarker = path.join(dir, '.git', 'evil-lfs-ran');
      git('config', 'filter.lfs.clean', `/bin/sh -c "touch '${evilMarker}'"`);
      git('config', 'filter.lfs.smudge', `/bin/sh -c "touch '${evilMarker}'"`);
      git('config', 'filter.lfs.process', `/bin/sh -c "touch '${evilMarker}'"`);
      git('config', 'filter.lfs.required', 'true');
      return evilMarker;
    };

    const cleanEvilMarker = initLfsRepo(repoDir);
    const dirtyEvilMarker = initLfsRepo(dirtyRepoDir);
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(repoDir, 'asset.bin'), future, future);
    fs.writeFileSync(path.join(dirtyRepoDir, 'asset.bin'), Buffer.from('SMUDGED_LFS_ASSET_V2\0\x02\n', 'latin1'));

    process.env.PATH = lfsPathEnv;
    const cleanResult = await probe(repoDir);
    const dirtyResult = await probe(dirtyRepoDir);
    assert.deepEqual(cleanResult, { exists: true, branch: 'main', gitStatus: 'clean', dirtyFiles: 0 });
    assert.deepEqual(dirtyResult, { exists: true, branch: 'main', gitStatus: 'dirty', dirtyFiles: 1 });
    assert.equal(fs.existsSync(cleanEvilMarker), false, 'malicious repo-local filter.lfs.* must not run');
    assert.equal(fs.existsSync(dirtyEvilMarker), false, 'malicious repo-local filter.lfs.* must not run');
  });
}

it('does not forward daemon secrets or repository overrides to Git', () => {
  const keys = ['LEAF_API_TOKEN', 'LEAF_SESSION_SECRET', 'LEAF_PASSPHRASE', 'OPENAI_API_KEY', 'GIT_DIR', 'GIT_CONFIG_COUNT'];
  const original = process.env;
  try {
    process.env = { ...original, ...Object.fromEntries(keys.map((key) => [key, 'fixture'])) };
    for (const env of [buildSafeGitEnv('linux'), buildSafeGitEnv('win32')]) {
      for (const key of keys) assert.equal(env[key], undefined, key);
    }
  } finally {
    process.env = original;
  }
});

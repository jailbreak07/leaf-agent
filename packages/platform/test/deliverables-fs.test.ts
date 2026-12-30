import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  BRIDGE_RUNTIME,
  DELIVERABLE_ARTIFACT_BASE_CSS,
  DELIVERABLE_BASE_RULES,
  DELIVERABLE_FALLBACK_TOKENS,
  buildRelativeDeliverableCandidates,
  collectEnvDeliverableRoots,
  createDeliverablesTurnTracker,
  isDeliverablesDirOrDescendant,
  isDeliverablesPath,
  isDeliverablesWithinRoot,
  isRelativeDeliverablePath,
  normalizeDeliverablesFilePath,
  normalizeOwnedDeliverablesTree,
  resolveRelativeDeliverablePath,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

const skipPosix = process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX file permissions';

function aclSkipReason(): string | false {
  if (process.platform !== 'linux') return '[PLATFORM_ONLY] requires Linux POSIX ACLs';
  const setRes = spawnSync('setfacl', ['--version'], { stdio: 'ignore' });
  const getRes = spawnSync('getfacl', ['--version'], { stdio: 'ignore' });
  return setRes.status === 0 && getRes.status === 0
    ? false
    : '[CAPABILITY_SKIP] requires setfacl and getfacl';
}

const modeOf = (p: string) => fs.lstatSync(p).mode & 0o7777;

describe('deliverables-fs (@leaf/platform): relative path resolution & O_NOFOLLOW ACL mask normalization', () => {
  const { makeTempDir } = useTempDirs('leaf-deliv-');

  it('classifies deliverables paths and relative deliverable paths without false positives', () => {
    for (const p of ['/work/deliverables/out.html', '/work/team/deliverables/I201/sub/out.html']) {
      assert.equal(isDeliverablesPath(p), true);
    }
    for (const p of ['/work/deliverables', '/work/src/deliverables-perms.ts']) {
      assert.equal(isDeliverablesPath(p), false);
    }
    assert.equal(isDeliverablesDirOrDescendant('/work/deliverables'), true);
    assert.equal(isDeliverablesDirOrDescendant('/work/deliverables/I201'), true);
    assert.equal(isDeliverablesDirOrDescendant('/work/src/deliverables-perms'), false);

    for (const ok of [
      'deliverables/I123/report.md',
      'deliverables/I123/sub/chart.png',
      'deliverables\\I123\\report.html',
      'deliverables/I123/diff-a..b.md',
      'deliverables/summary.md',
    ]) {
      assert.equal(isRelativeDeliverablePath(ok), true, `expected valid: ${ok}`);
    }
    for (const bad of [
      '../../etc/passwd',
      'deliverables/../../etc/passwd',
      'deliverables/I123/../../../etc/passwd',
      'deliverables/I123/./report.md',
      'deliverables/I123/.env',
      'deliverables/I123/.ssh/id_rsa',
      'other/I123/report.md',
      '/abs/deliverables/I123/report.md',
      'deliverables/',
      'deliverables/I123/',
      'deliverables/I123/bad\0name.md',
      'https://example.com/deliverables/I123/report.md',
    ]) {
      assert.equal(isRelativeDeliverablePath(bad), false, `expected invalid: ${bad}`);
    }
  });

  it('resolveRelativeDeliverablePath resolves direct, Master, and sibling workspace deliverables while blocking escapes and env roots filter forbidden dirs', () => {
    const base = makeTempDir('leaf-deliv-rel-');
    const workRoot = path.join(base, 'projects');
    const masterDir = path.join(workRoot, 'Master');
    const projDir = path.join(workRoot, 'ProjectAlpha');
    const outsideFile = path.join(base, 'outside-secret.md');
    fs.mkdirSync(path.join(masterDir, 'deliverables', 'I123'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'deliverables', 'I456'), { recursive: true });
    fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');

    const masterReport = path.join(masterDir, 'deliverables', 'I123', 'report.md');
    const projReport = path.join(projDir, 'deliverables', 'I456', 'spec.md');
    fs.writeFileSync(masterReport, '# Master Report\n', 'utf8');
    fs.writeFileSync(projReport, '# Project Report\n', 'utf8');

    assert.equal(resolveRelativeDeliverablePath('deliverables/I123/report.md', { roots: [masterDir] })?.realPath, fs.realpathSync(masterReport));
    assert.equal(resolveRelativeDeliverablePath('deliverables/I123/report.md', { roots: [workRoot] })?.realPath, fs.realpathSync(masterReport));
    assert.equal(resolveRelativeDeliverablePath('deliverables/I456/spec.md', { roots: [workRoot] })?.realPath, fs.realpathSync(projReport));

    assert.equal(resolveRelativeDeliverablePath('../../etc/passwd', { roots: [workRoot] }), null);
    assert.equal(resolveRelativeDeliverablePath('deliverables/../../outside-secret.md', { roots: [masterDir] }), null);
    assert.equal(resolveRelativeDeliverablePath('deliverables/I123/report.md', { roots: [] }), null);

    if (process.platform !== 'win32') {
      const escapeLink = path.join(masterDir, 'deliverables', 'I123', 'escape.md');
      fs.symlinkSync(outsideFile, escapeLink);
      assert.equal(resolveRelativeDeliverablePath('deliverables/I123/escape.md', { roots: [masterDir, workRoot] }), null);

      const inRootLink = path.join(masterDir, 'deliverables', 'I123', 'alias.md');
      fs.symlinkSync(masterReport, inRootLink);
      assert.ok(resolveRelativeDeliverablePath('deliverables/I123/alias.md', { roots: [masterDir], allowSymlinks: true }));
      assert.equal(resolveRelativeDeliverablePath('deliverables/I123/alias.md', { roots: [masterDir], allowSymlinks: false }), null);
    }

    assert.ok(buildRelativeDeliverableCandidates('deliverables/I456/spec.md', [workRoot]).includes(path.resolve(projReport)));

    const wsA = path.join(base, 'ws-a');
    const wsB = path.join(base, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const roots = collectEnvDeliverableRoots({
      extraRoots: [masterDir],
      env: { NODE_TEST_CONTEXT: 'child-v8', LEAF_HOME: base, LEAF_WORKSPACE_DIR: projDir, LEAF_WORK_FILE_ROOTS: `${wsA}${path.delimiter}/etc${path.delimiter}${wsB}` },
    });
    assert.deepEqual(roots, [path.resolve(wsA), path.resolve(wsB)]);
  });

  it('normalizeDeliverablesFilePath fixes nested dirs and files, preserves other bits, stays scoped, and is idempotent', { skip: skipPosix }, async () => {
    const root = makeTempDir();
    fs.chmodSync(root, 0o755);

    const teamDir = path.join(root, 'team');
    const delivDir = path.join(teamDir, 'deliverables');
    const issueDir = path.join(delivDir, 'I201');
    const subDir = path.join(issueDir, 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    fs.chmodSync(teamDir, 0o755);
    fs.chmodSync(delivDir, 0o750);
    fs.chmodSync(issueDir, 0o755);
    fs.chmodSync(subDir, 0o750);

    const htmlFile = path.join(subDir, 'report.html');
    const privateFile = path.join(subDir, 'private.html');
    const scriptFile = path.join(subDir, 'run.sh');
    fs.writeFileSync(htmlFile, '<h1>hi</h1>\n');
    fs.writeFileSync(privateFile, '<p>p</p>\n');
    fs.writeFileSync(scriptFile, '#!/bin/sh\n');
    fs.chmodSync(htmlFile, 0o644);
    fs.chmodSync(privateFile, 0o640);
    fs.chmodSync(scriptFile, 0o750);

    assert.equal(await normalizeDeliverablesFilePath(htmlFile, root), true);
    assert.equal(modeOf(teamDir), 0o755);
    assert.equal(modeOf(delivDir), 0o2770);
    assert.equal(modeOf(issueDir), 0o2775);
    assert.equal(modeOf(subDir), 0o2770);
    assert.equal(modeOf(htmlFile), 0o664);
    assert.equal(await normalizeDeliverablesFilePath(htmlFile, root), false);

    assert.equal(await normalizeDeliverablesFilePath(privateFile, root), true);
    assert.equal(modeOf(privateFile), 0o660);

    assert.equal(await normalizeDeliverablesFilePath(scriptFile, root), true);
    assert.equal(modeOf(scriptFile), 0o770);

    const projectUnderDeliv = path.join(delivDir, 'project');
    const srcDir = path.join(projectUnderDeliv, 'src');
    const srcFile = path.join(srcDir, 'app.ts');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.chmodSync(srcDir, 0o755);
    fs.writeFileSync(srcFile, 'export {};\n');
    fs.chmodSync(srcFile, 0o644);
    assert.equal(await normalizeDeliverablesFilePath(srcFile, projectUnderDeliv), false);
    assert.equal(modeOf(srcFile), 0o644);
  });

  it('rejects symlinks via O_NOFOLLOW, skips hardlinks and other-UID entries, and blocks intermediate symlink escapes', { skip: skipPosix }, async () => {
    const root = makeTempDir();
    const outside = makeTempDir('leaf-deliv-out-');
    const outsideFile = path.join(outside, 'secret.txt');
    const outsideDir = path.join(outside, 'dir');
    const outsideNestedFile = path.join(outsideDir, 'nested.txt');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.chmodSync(outsideDir, 0o700);
    fs.writeFileSync(outsideFile, 'secret');
    fs.writeFileSync(outsideNestedFile, 'nested-secret');
    fs.chmodSync(outsideFile, 0o600);
    fs.chmodSync(outsideNestedFile, 0o600);

    const delivDir = path.join(root, 'deliverables');
    fs.mkdirSync(delivDir, { recursive: true });
    fs.chmodSync(delivDir, 0o2770);

    const leafLink = path.join(delivDir, 'link.html');
    fs.symlinkSync(outsideFile, leafLink);
    assert.equal(await normalizeDeliverablesFilePath(leafLink, root), false);
    assert.equal(modeOf(outsideFile), 0o600);

    const dirLink = path.join(delivDir, 'escape-dir');
    fs.symlinkSync(outsideDir, dirLink);
    assert.equal(await normalizeDeliverablesFilePath(path.join(dirLink, 'nested.txt'), root), false);
    assert.equal(modeOf(outsideDir), 0o700);
    assert.equal(modeOf(outsideNestedFile), 0o600);

    const root2 = makeTempDir();
    const delivLink = path.join(root2, 'deliverables');
    fs.symlinkSync(outsideDir, delivLink);
    const linkTreeRes = await normalizeOwnedDeliverablesTree(delivLink);
    assert.equal(linkTreeRes.visited, 0);
    assert.equal(linkTreeRes.normalized, 0);
    assert.equal(modeOf(outsideDir), 0o700);
    assert.equal(modeOf(outsideNestedFile), 0o600);

    const otherUidDir = path.join(delivDir, 'other-uid');
    const otherUidFile = path.join(otherUidDir, 'file.html');
    fs.mkdirSync(otherUidDir, { recursive: true });
    fs.chmodSync(otherUidDir, 0o750);
    fs.writeFileSync(otherUidFile, 'owned-by-someone-else');
    fs.chmodSync(otherUidFile, 0o640);
    const fakeOtherUid = (process.geteuid?.() ?? 1000) + 12345;
    assert.equal(await normalizeDeliverablesFilePath(otherUidFile, root, { ownerUid: fakeOtherUid }), false);
    assert.equal(modeOf(otherUidDir), 0o750);
    assert.equal(modeOf(otherUidFile), 0o640);
    assert.equal((await normalizeOwnedDeliverablesTree(delivDir, { ownerUid: fakeOtherUid })).normalized, 0);
    assert.equal(modeOf(otherUidDir), 0o750);
    assert.equal(modeOf(otherUidFile), 0o640);

    // Hardlink inside deliverables/ pointing to external 0600 file must never widen permissions
    const hardlinkRoot = makeTempDir('leaf-deliv-hl-');
    const hardlinkDeliv = path.join(hardlinkRoot, 'deliverables');
    fs.mkdirSync(hardlinkDeliv, { recursive: true });
    fs.chmodSync(hardlinkDeliv, 0o2770);
    const externalSecret = path.join(outside, 'secret-hardlink.txt');
    fs.writeFileSync(externalSecret, 'top-secret');
    fs.chmodSync(externalSecret, 0o600);
    const hardlinkInDeliv = path.join(hardlinkDeliv, 'hardlinked.html');
    fs.linkSync(externalSecret, hardlinkInDeliv);
    assert.equal(fs.lstatSync(hardlinkInDeliv).nlink, 2);
    assert.equal(await normalizeDeliverablesFilePath(hardlinkInDeliv, hardlinkRoot), false);
    assert.equal(modeOf(externalSecret), 0o600);
    assert.equal((await normalizeOwnedDeliverablesTree(hardlinkDeliv, { allowedRoot: hardlinkRoot })).normalized, 0);
    assert.equal(modeOf(externalSecret), 0o600);

    // Intermediate symlinked ancestor before deliverables/
    const outsideTeam = path.join(outside, 'team');
    const outsideDeliv = path.join(outsideTeam, 'deliverables');
    const outsideNested = path.join(outsideDeliv, 'nested.html');
    fs.mkdirSync(outsideDeliv, { recursive: true });
    fs.chmodSync(outsideDeliv, 0o700);
    fs.writeFileSync(outsideNested, 'outside');
    fs.chmodSync(outsideNested, 0o600);
    fs.symlinkSync(outsideTeam, path.join(root, 'team'));

    assert.equal(await normalizeDeliverablesFilePath(path.join(root, 'team', 'deliverables', 'nested.html'), root), false);
    assert.equal(modeOf(outsideDeliv), 0o700);
    assert.equal(modeOf(outsideNested), 0o600);
    assert.deepEqual(
      await normalizeOwnedDeliverablesTree(path.join(root, 'team', 'deliverables'), { allowedRoot: root }),
      { visited: 0, normalized: 0, truncated: false },
    );
    assert.equal(modeOf(outsideDeliv), 0o700);
    assert.equal(modeOf(outsideNested), 0o600);
  });

  it('normalizeOwnedDeliverablesTree handles missing root, bounds, non-finite clamping, gid inheritance, and idempotency', { skip: skipPosix }, async () => {
    const root = makeTempDir();
    assert.deepEqual(await normalizeOwnedDeliverablesTree(path.join(root, 'deliverables')), { visited: 0, normalized: 0, truncated: false });

    const delivDir = path.join(root, 'deliverables');
    const subA = path.join(delivDir, 'I1', 'a');
    const subB = path.join(delivDir, 'I2');
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    fs.chmodSync(delivDir, 0o750);
    fs.chmodSync(path.join(delivDir, 'I1'), 0o755);
    fs.chmodSync(subA, 0o750);
    fs.chmodSync(subB, 0o750);

    const f1 = path.join(subA, 'doc.html');
    const f2 = path.join(subB, 'note.md');
    fs.writeFileSync(f1, '<html/>');
    fs.writeFileSync(f2, '# note');
    fs.chmodSync(f1, 0o640);
    fs.chmodSync(f2, 0o644);

    const outside = makeTempDir('leaf-deliv-tree-out-');
    const outsideFile = path.join(outside, 'ext.txt');
    fs.writeFileSync(outsideFile, 'keep-600');
    fs.chmodSync(outsideFile, 0o600);
    fs.symlinkSync(outsideFile, path.join(subB, 'ext-link.txt'));
    fs.symlinkSync(outside, path.join(delivDir, 'ext-dir-link'));

    const bounded = await normalizeOwnedDeliverablesTree(delivDir, { maxEntries: 2 });
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.visited, 2);

    const first = await normalizeOwnedDeliverablesTree(delivDir);
    assert.equal(first.truncated, false);
    assert.ok(first.normalized > 0);
    assert.equal(modeOf(delivDir), 0o2770);
    assert.equal(modeOf(path.join(delivDir, 'I1')), 0o2775);
    assert.equal(modeOf(subA), 0o2770);
    assert.equal(modeOf(subB), 0o2770);
    assert.equal(modeOf(f1), 0o660);
    assert.equal(modeOf(f2), 0o664);
    assert.equal(modeOf(outsideFile), 0o600);

    assert.equal((await normalizeOwnedDeliverablesTree(delivDir)).normalized, 0);

    // Ancestor gid walk + non-finite/fractional bounds clamping + isDeliverablesWithinRoot boundary
    const root2 = makeTempDir('leaf-deliv-p2-');
    const deliv2 = path.join(root2, 'deliverables');
    const midDir = path.join(deliv2, 'I201');
    const subDir = path.join(midDir, 'sub');
    const deepFile = path.join(subDir, 'deep.html');
    fs.mkdirSync(subDir, { recursive: true });
    fs.chmodSync(deliv2, 0o2770);
    fs.chmodSync(midDir, 0o750);
    fs.chmodSync(subDir, 0o750);
    fs.writeFileSync(deepFile, '<p>deep</p>');
    fs.chmodSync(deepFile, 0o640);

    const groups = typeof process.getgroups === 'function' ? [...new Set(process.getgroups())] : [];
    const curGid = fs.lstatSync(subDir).gid;
    const altGid = groups.find((g) => g !== curGid);
    if (altGid !== undefined) {
      fs.chownSync(deliv2, -1, altGid);
      fs.chmodSync(deliv2, 0o2770);
      for (const p of [midDir, subDir, deepFile]) fs.chownSync(p, -1, curGid);
    }

    const res = await normalizeOwnedDeliverablesTree(subDir, { allowedRoot: root2, maxEntries: 0.5, maxDepth: Number.POSITIVE_INFINITY });
    assert.equal(res.truncated, false);
    assert.ok(res.normalized >= 2);
    assert.equal(modeOf(subDir), 0o2770);
    assert.equal(modeOf(deepFile), 0o660);
    assert.equal(modeOf(midDir), 0o750);
    if (altGid !== undefined) {
      assert.equal(fs.lstatSync(subDir).gid, altGid);
      assert.equal(fs.lstatSync(deepFile).gid, altGid);
    }

    const resNaN = await normalizeOwnedDeliverablesTree(subDir, { allowedRoot: root2, maxEntries: Number.NaN, maxDepth: Number.NaN });
    assert.equal(resNaN.normalized, 0);
    assert.equal(resNaN.truncated, false);

    const repoUnderDeliv = path.join(deliv2, 'project-repo');
    assert.equal(isDeliverablesWithinRoot(path.join(repoUnderDeliv, 'src'), repoUnderDeliv), false);
    assert.equal(isDeliverablesWithinRoot(path.join(repoUnderDeliv, 'deliverables'), repoUnderDeliv), true);
    assert.equal(isDeliverablesWithinRoot(path.join(repoUnderDeliv, 'deliverables', 'I1'), repoUnderDeliv), true);
  });

  it(
    'restores collapsed POSIX.1e ACL mask::r-x / mask::r-- to rwx / rw- while preserving other::--- on ext4',
    { skip: process.platform !== 'linux' ? '[PLATFORM_ONLY] requires Linux POSIX ACLs' : aclSkipReason() },
    async (t) => {
    const root = makeTempDir();
    const delivDir = path.join(root, 'deliverables');
    fs.mkdirSync(delivDir, { mode: 0o770 });
    fs.chmodSync(delivDir, 0o2770);
    try {
      execFileSync('setfacl', ['-m', 'g::rwx,m::rwx', '-d', '-m', 'u::rwx,g::rwx,m::rwx,o::---', delivDir], { stdio: 'pipe' });
    } catch {
      t.skip('[CAPABILITY_SKIP] filesystem does not support POSIX.1e ACLs');
      return;
    }

    const getAcl = (p: string) => execFileSync('getfacl', ['-p', '--', p], { encoding: 'utf8' });
    const dirA = path.join(delivDir, 'I201-file');
    const fileA = path.join(dirA, 'report.html');
    fs.mkdirSync(dirA, { mode: 0o755 });
    fs.writeFileSync(fileA, '<h1>collapsed</h1>\n', { mode: 0o644 });
    assert.match(getAcl(dirA), /^mask::r-x$/m);
    assert.match(getAcl(fileA), /^mask::r--$/m);

    assert.equal(await normalizeDeliverablesFilePath(fileA, root), true);
    assert.match(getAcl(dirA), /^mask::rwx$/m);
    assert.match(getAcl(dirA), /^other::---$/m);
    assert.match(getAcl(fileA), /^mask::rw-$/m);
    assert.match(getAcl(fileA), /^other::---$/m);
    assert.equal(await normalizeDeliverablesFilePath(fileA, root), false);

    const dirB = path.join(delivDir, 'I201-tree', 'nested');
    const fileB = path.join(dirB, 'summary.html');
    fs.mkdirSync(dirB, { recursive: true, mode: 0o755 });
    fs.writeFileSync(fileB, '<p>tree</p>\n', { mode: 0o640 });
    assert.match(getAcl(dirB), /^mask::r-x$/m);
    assert.match(getAcl(fileB), /^mask::r--$/m);

    assert.ok((await normalizeOwnedDeliverablesTree(delivDir)).normalized >= 2);
    assert.match(getAcl(dirB), /^mask::rwx$/m);
    assert.match(getAcl(dirB), /^other::---$/m);
    assert.match(getAcl(fileB), /^mask::rw-$/m);
    assert.match(getAcl(fileB), /^other::---$/m);
    assert.equal((await normalizeOwnedDeliverablesTree(delivDir)).normalized, 0);
  });

  it('createDeliverablesTurnTracker normalizes OAR writing:undefined tools mid-turn while ignoring OAR read-only tools', { skip: skipPosix }, async () => {
    const root = makeTempDir('leaf-deliv-oar-');
    const delivDir = path.join(root, 'deliverables');
    fs.mkdirSync(delivDir, { recursive: true });
    fs.chmodSync(delivDir, 0o2770);

    const driftedRead = path.join(delivDir, 'read-only.html');
    fs.writeFileSync(driftedRead, 'ro');
    fs.chmodSync(driftedRead, 0o640);

    const tracker = createDeliverablesTurnTracker({ cwd: root, allowedRoot: root, writableDeliverablesRoots: [delivDir] });
    tracker.onToolStarted({ callId: 'ro-1', toolName: 'read_file' });
    tracker.onToolUpdated({ callId: 'ro-1', input: { raw: { file_path: 'deliverables/read-only.html' } } });
    tracker.onToolEnded({ callId: 'ro-1' });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(modeOf(driftedRead), 0o640);
    assert.equal(tracker.sawWritingTool(), false);

    const oarShellFile = path.join(delivDir, 'I201', 'oar.html');
    tracker.onToolStarted({ callId: 'oar-1', toolName: 'shell' });
    fs.mkdirSync(path.dirname(oarShellFile), { recursive: true, mode: 0o755 });
    fs.writeFileSync(oarShellFile, '<h1>oar</h1>', { mode: 0o640 });
    tracker.onToolEnded({ callId: 'oar-1' });
    for (let i = 0; i < 40; i += 1) {
      if ((fs.lstatSync(oarShellFile).mode & 0o0060) === 0o0060) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.lstatSync(oarShellFile).mode & 0o0060, 0o0060);
    assert.equal(fs.lstatSync(path.dirname(oarShellFile)).mode & 0o2070, 0o2070);
    await tracker.flush();
  });

  it('exports byte-exact deliverable artifact-base-css fallback tokens, :where rules, zero hex literals, and ./artifact-base-css entrypoint', () => {
    assert.ok(DELIVERABLE_FALLBACK_TOKENS.includes(':root{color-scheme:light dark;'));
    assert.ok(DELIVERABLE_FALLBACK_TOKENS.includes(':root[data-theme="light"]{color-scheme:light}'));
    assert.ok(DELIVERABLE_FALLBACK_TOKENS.includes(':root[data-theme="dark"]{color-scheme:dark;'));
    assert.match(DELIVERABLE_FALLBACK_TOKENS, /@media \(prefers-color-scheme:dark\)\{\s*:root:not\(\[data-theme="light"\]\)\{color-scheme:dark;/);
    assert.equal(DELIVERABLE_FALLBACK_TOKENS.includes(':not([data-leaf-embedded])'), false);
    assert.ok(DELIVERABLE_BASE_RULES.includes(':where(*,*::before,*::after){box-sizing:border-box}'));
    const headingRule = /:where\(h1,h2,h3\)\{([^}]*)\}/.exec(DELIVERABLE_BASE_RULES);
    assert.ok(headingRule, 'missing zero-specificity heading rule');
    assert.equal(/(?:^|;)\s*color\s*:/.test(headingRule[1]!), false, 'headings must inherit parent color');
    assert.ok(DELIVERABLE_BASE_RULES.includes(':where(html[data-leaf-embedded="1"] body){background:var(--sheet);box-shadow:none}'));
    for (const cls of [
      ':where(.leaf-svg-neutral){',
      ':where(.leaf-svg-accent){',
      ':where(.leaf-svg-ok){',
      ':where(.leaf-svg-info){',
      ':where(.leaf-svg-warn){',
      ':where(.leaf-svg-danger){',
      ':where(.leaf-svg-title){',
      ':where(.leaf-svg-sub){',
      ':where(.leaf-svg-edge){',
      ':where(.leaf-metrics){',
      ':where(.leaf-metric){',
      ':where(.leaf-metric-label){',
      ':where(.leaf-metric-value){',
      ':where(.leaf-metric-sub){',
    ]) {
      assert.ok(DELIVERABLE_BASE_RULES.includes(cls), `missing zero-specificity base rule ${cls}`);
    }
    assert.equal(
      DELIVERABLE_ARTIFACT_BASE_CSS,
      `\n@layer leaf-base {\n${DELIVERABLE_FALLBACK_TOKENS}\n${DELIVERABLE_BASE_RULES}\n}\n`,
    );
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(DELIVERABLE_ARTIFACT_BASE_CSS), false);
    for (const skin of ['linen', 'slate', 'iris']) {
      assert.ok(DELIVERABLE_FALLBACK_TOKENS.includes(`:where([data-skin="${skin}"]):root{`), `missing light tokens for ${skin}`);
      assert.ok(DELIVERABLE_FALLBACK_TOKENS.includes(`:where([data-skin="${skin}"]):root[data-theme="dark"]{`), `missing dark tokens for ${skin}`);
      assert.ok(DELIVERABLE_FALLBACK_TOKENS.includes(`:where([data-skin="${skin}"]):root:not([data-theme="light"]){`), `missing system-dark tokens for ${skin}`);
    }

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const platformPkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'packages/platform/package.json'), 'utf8'),
    ) as { exports?: Record<string, string | Record<string, string>> };
    assert.deepEqual(platformPkg.exports?.['./artifact-base-css'], {
      '@leaf/source': './src/artifact-base-css.ts',
      default: './dist/artifact-base-css.js',
    });
  });

  it('BRIDGE_RUNTIME preserves prefers-color-scheme dark fallback when challenge omits theme and locks once host sends theme', () => {
    const attrs = new Map<string, string>();
    const style: Record<string, unknown> = {
      colorScheme: 'light dark',
      setProperty(k: string, v: string) { style[k] = v; },
    };
    const rootEl = {
      style,
      setAttribute: (k: string, v: string) => { attrs.set(k, v); },
      getAttribute: (k: string) => attrs.get(k) ?? null,
      removeAttribute: (k: string) => { attrs.delete(k); },
    };
    const mediaListeners: Array<() => void> = [];
    const mq = {
      matches: true,
      addEventListener: (_ev: string, fn: () => void) => { mediaListeners.push(fn); },
    };
    const winListeners = new Map<string, Array<(ev: unknown) => void>>();
    const posted: Array<Record<string, unknown>> = [];
    const parent = { postMessage(msg: Record<string, unknown>) { posted.push(msg); } };
    const win: Record<string, unknown> = {
      parent,
      matchMedia: (query: string) => (query === '(prefers-color-scheme: dark)' ? mq : { matches: false }),
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = winListeners.get(ev) ?? [];
        list.push(fn);
        winListeners.set(ev, list);
      },
    };
    vm.runInNewContext(BRIDGE_RUNTIME, {
      window: win,
      navigator: {},
      setTimeout,
      clearTimeout,
      document: { documentElement: rootEl, addEventListener() {} },
    });
    const send = (data: Record<string, unknown>) => {
      for (const fn of winListeners.get('message') ?? []) fn({ source: parent, data });
    };

    // Before challenge (or legacy piplus-only envelope), root attributes are untouched.
    assert.equal(attrs.get('data-theme'), undefined);
    send({ piplus: 'challenge', key: 'k-legacy' });
    assert.equal(attrs.get('data-leaf-embedded'), undefined);
    assert.equal(posted.length, 0);

    // Challenge without theme under prefers-color-scheme: dark auto-applies dark theme.
    send({ leaf: 'challenge', key: 'k-5274' });
    assert.equal(posted[0]?.leaf, 'ready');
    assert.equal('piplus' in (posted[0] ?? {}), false);
    assert.equal(attrs.get('data-leaf-embedded'), '1');
    assert.equal(attrs.get('data-theme'), 'dark');

    // System flips to light -> removes fallback dark attribute cleanly.
    mq.matches = false;
    for (const fn of mediaListeners) fn();
    assert.equal(attrs.get('data-theme'), undefined);

    // System flips back to dark -> restores dark attribute.
    mq.matches = true;
    for (const fn of mediaListeners) fn();
    assert.equal(attrs.get('data-theme'), 'dark');

    // Explicit host theme locks theme regardless of subsequent prefers-color-scheme flips or quote-only updates.
    send({ leaf: 'theme', key: 'k-5274', theme: 'light' });
    assert.equal(attrs.get('data-theme'), 'light');
    send({ leaf: 'theme', key: 'k-5274', quote: false });
    mq.matches = true;
    for (const fn of mediaListeners) fn();
    assert.equal(attrs.get('data-theme'), 'light');
    assert.equal(style.colorScheme, 'light dark');
  });
});

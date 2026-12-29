import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib, { gzipSync } from 'node:zlib';
import { DesktopBuildGuardrailError, assertSafeTarArchiveSync } from '../src/index.ts';
import { assertSafeTarArchiveAsync } from '../src/tar-archive-validator.ts';
import { buildTarCommand } from '../src/tar-command.ts';
import { buildRawTarHeaderBlock, buildTarArchive, buildTarEntry, createPaxRecord } from './helpers/tar.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function tarVersionOutput(): string | null {
  try {
    return execFileSync('tar', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
}

const tarVersion = tarVersionOutput();
const hasSystemTar = tarVersion !== null;
const hasGnuTar = tarVersion?.includes('GNU tar') ?? false;

const fileEntry = (name: string, content = 'x', prefix?: string) =>
  buildTarEntry(name, { typeflag: '0', content: Buffer.from(content), prefix });
const dirEntry = (name: string) => buildTarEntry(name, { typeflag: '5' });
const symlinkEntry = (name: string, linkname: string, prefix?: string) =>
  buildTarEntry(name, { typeflag: '2', linkname, prefix });
const hardlinkEntry = (name: string, linkname: string) => buildTarEntry(name, { typeflag: '1', linkname });
const paxEntry = (name: string, typeflag: 'g' | 'x', key: string, value: string) =>
  buildTarEntry(name, { typeflag, content: createPaxRecord(key, value) });
const gnuEntry = (typeflag: 'L' | 'K', value: string) =>
  buildTarEntry('././@LongLink', { typeflag, content: Buffer.from(`${value}\0`, 'utf8') });

function assertRejectsTarAndGz(
  tmpRoot: string,
  stagingDir: string,
  name: string,
  rawTarBytes: Buffer,
  alsoGz = true,
): void {
  const tarPath = path.join(tmpRoot, `${name}.tar`);
  fs.writeFileSync(tarPath, rawTarBytes);
  const paths = [tarPath];
  if (alsoGz) {
    const gzPath = `${tarPath}.gz`;
    fs.writeFileSync(gzPath, gzipSync(rawTarBytes));
    paths.push(gzPath);
  }
  for (const p of paths) {
    assert.throws(
      () => assertSafeTarArchiveSync(p, stagingDir),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
      `Expected UNSAFE_WORKSPACE_ARCHIVE for ${path.basename(p)}`,
    );
  }
}

describe('Node tar command building & archive safety validation', () => {
  it('builds cross-platform tar commands without Windows drive letters in -f and round-trips spaces with host tar', (t) => {
    const cwd = 'C:\\Leaf Cache';
    const dir = 'D:\\Work Space';
    for (const [mode, flag, name] of [
      ['extract', '-xof', 'workspace.tar'],
      ['extract-gzip', '-xzof', 'workspace.tar.gz'],
      ['create-gzip', '-czf', 'artifacts.tar.gz'],
    ] as const) {
      assert.deepEqual(buildTarCommand(mode, path.win32.join(cwd, name), dir, 'win32'), {
        cwd,
        args: [flag, `./${name}`, '-C', dir, mode === 'create-gzip' ? '.' : '--no-same-permissions'],
      });
    }

    for (const mode of ['extract', 'extract-gzip'] as const) {
      const gzip = mode === 'extract-gzip';
      const file = gzip ? '/a.tar.gz' : '/a.tar';
      assert.deepEqual(
        buildTarCommand(mode, file, '/work', 'darwin').args,
        [gzip ? '-xzof' : '-xof', file, '-C', '/work', '--no-same-permissions'],
      );
      assert.deepEqual(
        buildTarCommand(mode, file, '/work', 'linux').args,
        [gzip ? '-xzf' : '-xf', file, '-C', '/work', '--no-same-owner', '--no-same-permissions'],
      );
    }

    const root = makeTmpDir('leaf tar ');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'source tree');
    const dest = path.join(root, 'target tree');
    const archive = path.join(root, 'workspace.tar.gz');
    fs.mkdirSync(source);
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(source, 'file.txt'), 'ok');
    const pack = buildTarCommand('create-gzip', archive, source);
    execFileSync('tar', pack.args, { cwd: pack.cwd });
    assert.equal(assertSafeTarArchiveSync(archive, dest).isGzip, true);
    const extract = buildTarCommand('extract-gzip', archive, dest);
    execFileSync('tar', extract.args, { cwd: extract.cwd });
    assert.equal(fs.readFileSync(path.join(dest, 'file.txt'), 'utf8'), 'ok');
  });

  it('blocks PAX global/extended vs GNU LongLink priority escapes, header conflicts, and bare PAX g escapes while accepting safe archives', (t) => {
    const tmpRoot = makeTmpDir('leaf-tar-pax-gnu-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const stagingDir = path.join(tmpRoot, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    const poc1Bytes = buildTarArchive([
      paxEntry('GlobalPax', 'g', 'path', '../escaped.txt'),
      gnuEntry('L', 'safe.txt'),
      fileEntry('fallback.txt', 'pwned'),
    ]);
    const poc2Bytes = buildTarArchive([
      paxEntry('GlobalPax', 'g', 'linkpath', '../../../../etc/passwd'),
      gnuEntry('K', 'safe_target'),
      symlinkEntry('escape_link', 'safe_ustar_target'),
    ]);
    const poc1Path = path.join(tmpRoot, 'poc1-pax-g-path-vs-gnu-L.tar');
    const poc2Path = path.join(tmpRoot, 'poc2-pax-g-linkpath-vs-gnu-K.tar');
    fs.writeFileSync(poc1Path, poc1Bytes);
    fs.writeFileSync(poc2Path, poc2Bytes);

    if (hasGnuTar) {
      const tvf1 = execFileSync('tar', ['-tvf', poc1Path], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.match(tvf1, /\.\.\/escaped\.txt/, 'Real GNU tar resolves PAX g path over GNU L');

      const probeDir = path.join(tmpRoot, 'real-tar-probe');
      fs.mkdirSync(probeDir, { recursive: true });
      execFileSync('tar', ['-xf', poc2Path, '-C', probeDir], { stdio: 'pipe' });
      assert.equal(
        fs.readlinkSync(path.join(probeDir, 'escape_link')),
        '../../../../etc/passwd',
        'Real GNU tar extracts escaping symlink from PAX g linkpath over GNU K',
      );
    }

    assertRejectsTarAndGz(tmpRoot, stagingDir, 'poc1-pax-g-path-vs-gnu-L', poc1Bytes);
    assertRejectsTarAndGz(tmpRoot, stagingDir, 'poc2-pax-g-linkpath-vs-gnu-K', poc2Bytes);

    const conflictMatrix: Array<[string, Buffer[]]> = [
      ['reverse-pax-g-safe-path-vs-gnu-L-escape', [paxEntry('GlobalPax', 'g', 'path', 'safe.txt'), gnuEntry('L', '../escaped.txt'), fileEntry('placeholder.txt')]],
      ['reverse-pax-g-safe-linkpath-vs-gnu-K-escape', [paxEntry('GlobalPax', 'g', 'linkpath', 'safe_target'), gnuEntry('K', '../../../../etc/passwd'), symlinkEntry('escape_link', 'safe_target')]],
      ['mixed-pax-x-before-gnu-L', [paxEntry('PaxHeader/f', 'x', 'path', 'safe.txt'), gnuEntry('L', '../escaped.txt'), fileEntry('placeholder.txt')]],
      ['mixed-gnu-K-before-pax-x', [gnuEntry('K', '../../../../etc/passwd'), paxEntry('PaxHeader/l', 'x', 'linkpath', 'safe_target'), symlinkEntry('escape_link', 'safe_target')]],
      ['conflicting-duplicate-gnu-L', [gnuEntry('L', '../escaped.txt'), gnuEntry('L', 'safe.txt'), fileEntry('placeholder.txt')]],
      ['conflicting-duplicate-gnu-K', [gnuEntry('K', '../../../../etc/passwd'), gnuEntry('K', 'safe_target'), symlinkEntry('escape_link', 'safe_target')]],
      ['bare-pax-g-escaping-linkpath', [paxEntry('GlobalPax', 'g', 'linkpath', '../../../../etc/passwd'), symlinkEntry('escape_link', 'safe_target')]],
    ];
    for (const [name, entries] of conflictMatrix) {
      assertRejectsTarAndGz(tmpRoot, stagingDir, name, buildTarArchive(entries), false);
    }

    // Legitimate PAX g non-path comment + GNU L long safe path
    const longSafeName = `${'nested/'.repeat(16)}safe-file.txt`;
    const safeCommentPath = path.join(tmpRoot, 'safe-pax-g-comment-gnu-L.tar');
    fs.writeFileSync(
      safeCommentPath,
      buildTarArchive([
        paxEntry('GlobalPax', 'g', 'comment', 'build-metadata'),
        gnuEntry('L', longSafeName),
        fileEntry(longSafeName.slice(0, 99), 'ok'),
      ]),
    );
    assert.doesNotThrow(() => assertSafeTarArchiveSync(safeCommentPath, stagingDir));

    if (hasSystemTar) {
      const srcDir = path.join(tmpRoot, 'src-ws');
      const deepDir = path.join(srcDir, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40));
      fs.mkdirSync(deepDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, 'root.txt'), 'hello\n', 'utf8');
      fs.writeFileSync(path.join(deepDir, 'deep.txt'), 'deep\n', 'utf8');
      fs.symlinkSync('../../../root.txt', path.join(deepDir, 'link-to-root.txt'));
      const realTarGz = path.join(tmpRoot, 'real-safe.tar.gz');
      execFileSync('tar', ['-czf', realTarGz, '-C', srcDir, '.'], { stdio: 'pipe' });
      assert.doesNotThrow(() => assertSafeTarArchiveSync(realTarGz, stagingDir));
    }
  });

  it('rejects backslash depth-inflation, backslash paths/targets, drive paths, and parent traversals fail-closed', (t) => {
    const tmpRoot = makeTmpDir('leaf-tar-backslash-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const stagingDir = path.join(tmpRoot, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    const entryInflationTar = buildTarArchive([symlinkEntry('a\\b\\c\\d\\e\\f\\escape', '../../../../../../etc/passwd')]);
    if (process.platform !== 'win32' && hasGnuTar) {
      const probeTar = path.join(tmpRoot, 'probe-entry-inflation.tar');
      const probeDir = path.join(tmpRoot, 'probe-extract');
      fs.mkdirSync(probeDir, { recursive: true });
      fs.writeFileSync(probeTar, entryInflationTar);
      execFileSync('tar', ['-xf', probeTar, '-C', probeDir], { stdio: 'pipe' });
      assert.equal(
        fs.readlinkSync(path.join(probeDir, 'a\\b\\c\\d\\e\\f\\escape')),
        '../../../../../../etc/passwd',
        'Real POSIX tar extracts backslash entry at depth 0 with escaping symlink target',
      );
    }

    const cases: Array<[string, Buffer[]]> = [
      ['entry-backslash-depth-inflation', [symlinkEntry('a\\b\\c\\d\\e\\f\\escape', '../../../../../../etc/passwd')]],
      ['target-backslash-depth-inflation-with-dir', [dirEntry('a\\b\\c\\d\\e\\f/'), symlinkEntry('escape', 'a\\b\\c\\d\\e\\f/../../../../../../etc/passwd')]],
      ['target-backslash-depth-inflation-only', [symlinkEntry('escape', 'a\\b\\c\\d\\e\\f/../../../../../../etc/passwd')]],
      ['regular-file-with-backslash', [fileEntry('dir\\file.txt')]],
      ['directory-with-backslash', [dirEntry('dir\\sub/')]],
      ['hardlink-target-with-backslash', [fileEntry('ok.txt', 'ok'), hardlinkEntry('hl', 'sub\\ok.txt')]],
      ['ustar-prefix-with-backslash', [symlinkEntry('escape', '../../../../../../etc/passwd', 'a\\b\\c\\d\\e\\f')]],
      ['pax-path-with-backslash', [paxEntry('PaxHeader/p', 'x', 'path', 'a\\b\\c\\d\\e\\f\\escape'), symlinkEntry('safe', '../../../../../../etc/passwd')]],
      ['pax-linkpath-with-backslash', [paxEntry('PaxHeader/l', 'x', 'linkpath', 'a\\b\\c\\d\\e\\f/../../../../../../etc/passwd'), symlinkEntry('escape', 'safe.txt')]],
      ['gnu-longname-with-backslash', [gnuEntry('L', 'a\\b\\c\\d\\e\\f\\escape'), symlinkEntry('safe', '../../../../../../etc/passwd')]],
      ['gnu-longlink-with-backslash', [gnuEntry('K', 'a\\b\\c\\d\\e\\f/../../../../../../etc/passwd'), symlinkEntry('escape', 'safe.txt')]],
      ['drive-entry', [buildTarEntry('C:/outside')]],
      ['parent-entry', [buildTarEntry('../outside')]],
      ['drive-symlink', [symlinkEntry('link', 'D:/outside')]],
      ['parent-symlink', [symlinkEntry('link', '../outside')]],
    ];
    for (const [name, entries] of cases) {
      assertRejectsTarAndGz(tmpRoot, stagingDir, name, buildTarArchive(entries));
    }
    assert.deepEqual(fs.readdirSync(stagingDir), []);
  });

  it('enforces Unicode NFC/NFD normalization and case folding on APFS while allowing safe Unicode archives', (t) => {
    const tmpRoot = makeTmpDir('leaf-tar-unicode-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const stagingDir = path.join(tmpRoot, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    const nfcCafe = 'caf\u00e9';
    const nfdCafe = 'cafe\u0301';
    const nfdCafeUpper = 'CAFE\u0301';
    assert.notEqual(nfcCafe, nfdCafe);
    assert.equal(nfcCafe.normalize('NFC'), nfdCafe.normalize('NFC'));

    const attackCases: Array<[string, Buffer[]]> = [
      ['nfc-symlink-then-nfd-child-symlink-escape', [symlinkEntry(`dir1/${nfcCafe}`, '..'), symlinkEntry(`dir1/${nfdCafe}/escape`, '../..')]],
      ['nfd-symlink-then-nfc-child-symlink-escape', [symlinkEntry(`dir1/${nfdCafe}`, '..'), symlinkEntry(`dir1/${nfcCafe}/escape`, '../..')]],
      ['nfc-symlink-then-nfd-child-file-bypass', [symlinkEntry(`dir1/${nfcCafe}`, '..'), fileEntry(`dir1/${nfdCafe}/pwn.txt`, 'pwned')]],
      ['out-of-order-nfd-file-before-nfc-symlink', [fileEntry(`dir1/${nfdCafe}/pwn.txt`, 'pwned'), symlinkEntry(`dir1/${nfcCafe}`, '..')]],
      ['nfc-lower-symlink-vs-nfd-upper-child-symlink', [symlinkEntry(`dir1/${nfcCafe}`, '..'), symlinkEntry(`dir1/${nfdCafeUpper}/escape`, '../..')]],
      ['nfc-symlink-colliding-with-nfd-dir', [symlinkEntry(`dir1/${nfcCafe}`, '..'), dirEntry(`dir1/${nfdCafe}/`)]],
      ['duplicate-symlink-nfc-vs-nfd', [fileEntry('ok.txt', 'ok'), symlinkEntry(`dir1/${nfcCafe}`, '../ok.txt'), symlinkEntry(`dir1/${nfdCafe}`, '../ok.txt')]],
      ['vfs-target-walk-nfd-over-nfc-symlink', [symlinkEntry(`a/b/${nfcCafe}`, '../..'), symlinkEntry('a/b/escape', `${nfdCafe}/..`)]],
      ['vfs-target-walk-nfd-upper-over-nfc-symlink', [symlinkEntry(`a/b/${nfcCafe}`, '../..'), symlinkEntry('a/b/escape', `${nfdCafeUpper}/..`)]],
      ['hardlink-nfd-targeting-nfc-symlink', [fileEntry('ok.txt', 'ok'), symlinkEntry(`dir1/${nfcCafe}`, '../ok.txt'), hardlinkEntry('hl', `dir1/${nfdCafe}`)]],
      ['hardlink-nfd-traversing-nfc-symlink-ancestor', [symlinkEntry(`dir1/${nfcCafe}`, '..'), hardlinkEntry('hl', `dir1/${nfdCafe}/victim.txt`)]],
      ['hangul-nfc-symlink-vs-nfd-child-file', [symlinkEntry('dir1/\uD55C', '..'), fileEntry('dir1/\u1112\u1161\u11AB/pwn.txt', 'pwned')]],
      ['greek-final-sigma-symlink-vs-sigma-child-file', [symlinkEntry('dir1/\u03C2', '..'), fileEntry('dir1/\u03C3/pwn.txt', 'pwned')]],
      ['capital-sharp-s-vs-ss-symlink-collision', [symlinkEntry('dir1/\u1e9e', '..'), fileEntry('dir1/ss/pwn.txt', 'pwned')]],
      ['gnu-sparse-name-is-rejected', [paxEntry('PaxHeader/sparse', 'x', 'GNU.sparse.name', '../outside.txt'), fileEntry('benign.txt', 'pwned')]],
      [
        'pax-nfc-symlink-then-nfd-child-symlink-escape',
        [
          paxEntry('PaxHeader/1', 'x', 'path', `dir1/${nfcCafe}`),
          symlinkEntry('placeholder1', '..'),
          paxEntry('PaxHeader/2', 'x', 'path', `dir1/${nfdCafe}/escape`),
          symlinkEntry('placeholder2', '../..'),
        ],
      ],
    ];
    for (const [name, entries] of attackCases) {
      assertRejectsTarAndGz(tmpRoot, stagingDir, name, buildTarArchive(entries));
    }

    const safeUnicodeTar = buildTarArchive([
      fileEntry('ok.txt', 'hello'),
      dirEntry(`dir1/${nfcCafe}/`),
      fileEntry(`dir1/${nfcCafe}/notes.txt`, 'notes'),
      symlinkEntry(`dir1/${nfcCafe}/ref-ok.txt`, '../../ok.txt'),
      fileEntry('dir2/\uD55C/readme.txt', 'ok'),
    ]);
    const safeTarPath = path.join(tmpRoot, 'safe-unicode.tar');
    const safeGzPath = path.join(tmpRoot, 'safe-unicode.tar.gz');
    fs.writeFileSync(safeTarPath, safeUnicodeTar);
    fs.writeFileSync(safeGzPath, gzipSync(safeUnicodeTar));
    assert.doesNotThrow(() => assertSafeTarArchiveSync(safeTarPath, stagingDir));
    assert.doesNotThrow(() => assertSafeTarArchiveSync(safeGzPath, stagingDir));
  });

  it('assertSafeTarArchiveAsync streams multi-chunk .tar & .tar.gz with 0 readFileSync/gunzipSync calls and aborts gzip bombs mid-stream', async (t) => {
    const tmpRoot = makeTmpDir('leaf-streaming-tar-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const stagingDir = path.join(tmpRoot, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    assert.equal(assertSafeTarArchiveSync.async, assertSafeTarArchiveAsync);

    // 1. Multi-chunk archive (>256 KiB payload + PAX + GNU LongLink + valid relative symlink)
    const bigContent = Buffer.alloc(300 * 1024, 0x61); // 300 KiB > 4x 64 KiB stream chunks
    const longPath = `${'sub/'.repeat(30)}large-payload.txt`;
    const validRawTar = buildTarArchive([
      buildTarEntry('GlobalPax', { typeflag: 'g', content: createPaxRecord('comment', 'streaming-ok') }),
      buildTarEntry('././@LongLink', { typeflag: 'L', content: Buffer.from(`${longPath}\0`, 'utf8') }),
      buildTarEntry(longPath.slice(0, 99), { typeflag: '0', content: bigContent }),
      buildTarEntry('sub/readme.txt', { typeflag: '0', content: Buffer.from('hello\n', 'utf8') }),
      buildTarEntry('sub/link-readme.txt', { typeflag: '2', linkname: 'readme.txt' }),
    ]);

    const plainTarPath = path.join(tmpRoot, 'valid.tar');
    const gzipTarPath = path.join(tmpRoot, 'valid.tar.gz');
    fs.writeFileSync(plainTarPath, validRawTar);
    fs.writeFileSync(gzipTarPath, zlib.gzipSync(validRawTar));

    let syncReads = 0;
    let syncGunzips = 0;
    const origReadFileSync = fs.readFileSync;
    const origGunzipSync = zlib.gunzipSync;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      syncReads += 1;
      return origReadFileSync(...args);
    }) as typeof fs.readFileSync;
    zlib.gunzipSync = ((...args: Parameters<typeof zlib.gunzipSync>) => {
      syncGunzips += 1;
      return origGunzipSync(...args);
    }) as typeof zlib.gunzipSync;

    try {
      const plainInfo = await assertSafeTarArchiveSync.async(plainTarPath, stagingDir);
      assert.deepEqual(plainInfo, { uncompressedBytes: validRawTar.byteLength, isGzip: false });

      const gzInfo = await assertSafeTarArchiveAsync(gzipTarPath, stagingDir);
      assert.deepEqual(gzInfo, { uncompressedBytes: validRawTar.byteLength, isGzip: true });

      assert.equal(syncReads, 0, 'streaming validator must perform 0 fs.readFileSync calls');
      assert.equal(syncGunzips, 0, 'streaming validator must perform 0 zlib.gunzipSync calls');
    } finally {
      fs.readFileSync = origReadFileSync;
      zlib.gunzipSync = origGunzipSync;
    }

    // 2. Streaming gzip bomb (> maxUncompressedBytes) aborts mid-stream and releases FD cleanly
    const bombPayload = Buffer.alloc(4 * 1024 * 1024, 0);
    const bombRawTar = buildTarArchive([
      buildTarEntry('bomb.bin', { typeflag: '0', content: bombPayload }),
    ]);
    const bombGzPath = path.join(tmpRoot, 'bomb.tar.gz');
    fs.writeFileSync(bombGzPath, zlib.gzipSync(bombRawTar, { level: 9 }));
    assert.ok(fs.statSync(bombGzPath).size < 32 * 1024, 'compressed gzip bomb is tiny on disk');

    await assert.rejects(
      assertSafeTarArchiveAsync(bombGzPath, stagingDir, { maxUncompressedBytes: 256 * 1024 }),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
    );
    // File handle MUST already be closed upon rejection so immediate deletion succeeds cross-platform
    fs.unlinkSync(bombGzPath);
    assert.equal(fs.existsSync(bombGzPath), false);

    // 3. Fail-closed parity across tar-slip, symlink chain, non-zero trailing data, and truncated payload
    const slipGz = path.join(tmpRoot, 'slip.tar.gz');
    fs.writeFileSync(slipGz, zlib.gzipSync(buildTarArchive([buildTarEntry('../escape.txt', { content: Buffer.from('x') })])));
    await assert.rejects(
      assertSafeTarArchiveAsync(slipGz, stagingDir),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
    );

    const symlinkChainGz = path.join(tmpRoot, 'chain.tar.gz');
    fs.writeFileSync(
      symlinkChainGz,
      zlib.gzipSync(
        buildTarArchive([
          buildTarEntry('a/hop', { typeflag: '2', linkname: '..' }),
          buildTarEntry('a/hop/escape.txt', { typeflag: '0', content: Buffer.from('pwn') }),
        ]),
      ),
    );
    await assert.rejects(
      assertSafeTarArchiveAsync(symlinkChainGz, stagingDir),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
    );

    const smugglingTar = Buffer.concat([validRawTar, Buffer.alloc(512, 1)]);
    const smugglingPath = path.join(tmpRoot, 'smuggling.tar');
    fs.writeFileSync(smugglingPath, smugglingTar);
    await assert.rejects(
      assertSafeTarArchiveAsync(smugglingPath, stagingDir),
      (err: unknown) =>
        err instanceof DesktopBuildGuardrailError &&
        err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
        /trailing data/i.test(err.message),
    );

    const truncatedHeaderOnly = buildRawTarHeaderBlock('trunc.bin', { typeflag: '0', size: 2048 });
    const truncatedPath = path.join(tmpRoot, 'truncated.tar');
    fs.writeFileSync(truncatedPath, Buffer.concat([truncatedHeaderOnly, Buffer.alloc(512, 0)]));
    await assert.rejects(
      assertSafeTarArchiveAsync(truncatedPath, stagingDir),
      (err: unknown) =>
        err instanceof DesktopBuildGuardrailError &&
        err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
        /Truncated/i.test(err.message),
    );

    // 4. Pre-aborted signal rejects immediately
    const ac = new AbortController();
    ac.abort(new Error('turn_aborted'));
    await assert.rejects(assertSafeTarArchiveAsync(plainTarPath, stagingDir, { signal: ac.signal }), /turn_aborted/);
  });
});

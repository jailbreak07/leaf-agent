import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib, { gzipSync } from 'node:zlib';
import {
  DEFAULT_MAX_TAR_ENTRIES,
  DesktopBuildGuardrailError,
  assertSafeTarArchiveSync,
  normalizeExtractedTreePermissionsSync,
} from '../src/index.ts';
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

  it('enforces maxEntries cap in both sync and async validators and rejects invalid budgets', async (t) => {
    const tmpRoot = makeTmpDir('leaf-tar-max-entries-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const stagingDir = path.join(tmpRoot, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    assert.ok(DEFAULT_MAX_TAR_ENTRIES >= 10_000 && DEFAULT_MAX_TAR_ENTRIES <= 131_072);

    const makeZeroByteEntriesTar = (count: number): Buffer => {
      const entries: Buffer[] = [];
      for (let i = 0; i < count; i += 1) {
        entries.push(buildTarEntry(`f/e-${i}.txt`, { typeflag: '0' }));
      }
      return buildTarArchive(entries);
    };

    const atLimitTar = makeZeroByteEntriesTar(12);
    const overLimitTar = makeZeroByteEntriesTar(13);
    const atLimitPath = path.join(tmpRoot, 'at-limit.tar');
    const atLimitGzPath = path.join(tmpRoot, 'at-limit.tar.gz');
    const overLimitPath = path.join(tmpRoot, 'over-limit.tar');
    const overLimitGzPath = path.join(tmpRoot, 'over-limit.tar.gz');
    fs.writeFileSync(atLimitPath, atLimitTar);
    fs.writeFileSync(atLimitGzPath, zlib.gzipSync(atLimitTar));
    fs.writeFileSync(overLimitPath, overLimitTar);
    fs.writeFileSync(overLimitGzPath, zlib.gzipSync(overLimitTar));

    assert.doesNotThrow(() => assertSafeTarArchiveSync(atLimitPath, stagingDir, { maxEntries: 12 }));
    assert.doesNotThrow(() => assertSafeTarArchiveSync(atLimitGzPath, stagingDir, { maxEntries: 12 }));
    await assert.doesNotReject(assertSafeTarArchiveAsync(atLimitPath, stagingDir, { maxEntries: 12 }));
    await assert.doesNotReject(assertSafeTarArchiveAsync(atLimitGzPath, stagingDir, { maxEntries: 12 }));

    for (const p of [overLimitPath, overLimitGzPath]) {
      assert.throws(
        () => assertSafeTarArchiveSync(p, stagingDir, { maxEntries: 12 }),
        (err: unknown) =>
          err instanceof DesktopBuildGuardrailError &&
          err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
          /entry count/i.test(err.message),
      );
      await assert.rejects(
        assertSafeTarArchiveAsync(p, stagingDir, { maxEntries: 12 }),
        (err: unknown) =>
          err instanceof DesktopBuildGuardrailError &&
          err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
          /entry count/i.test(err.message),
      );
    }

    for (const invalid of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => assertSafeTarArchiveSync(atLimitPath, stagingDir, { maxEntries: invalid }),
        (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
      );
      await assert.rejects(
        assertSafeTarArchiveAsync(atLimitPath, stagingDir, { maxEntries: invalid }),
        (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
      );
    }

    // Metadata header flood (empty global PAX headers) must also fail closed under maxEntries
    const floodEntries: Buffer[] = [];
    for (let i = 0; i < 65; i += 1) {
      floodEntries.push(buildTarEntry('GlobalPax', { typeflag: 'g' }));
    }
    floodEntries.push(fileEntry('ok.txt', 'ok'));
    const floodPath = path.join(tmpRoot, 'pax-flood.tar');
    fs.writeFileSync(floodPath, buildTarArchive(floodEntries));
    assert.throws(
      () => assertSafeTarArchiveSync(floodPath, stagingDir, { maxEntries: 10 }),
      (err: unknown) =>
        err instanceof DesktopBuildGuardrailError &&
        err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
        /metadata header count/i.test(err.message),
    );
  });

  it('assertSafeTarArchiveSync streams .tar.gz in bounded chunks (0 gunzipSync/readFileSync calls) and rejects sync gzip bombs, corrupt, truncated, and trailing-garbage gzip', (t) => {
    const tmpRoot = makeTmpDir('leaf-sync-stream-gz-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const stagingDir = path.join(tmpRoot, 'staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    const validRawTar = buildTarArchive([
      buildTarEntry('big.bin', { typeflag: '0', content: Buffer.alloc(300 * 1024, 0x62) }),
      fileEntry('note.txt', 'ok\n'),
    ]);
    const validGzPath = path.join(tmpRoot, 'valid.tar.gz');
    const validGzBuf = zlib.gzipSync(validRawTar);
    fs.writeFileSync(validGzPath, validGzBuf);

    // Multi-member gzip concatenation of two valid halves of a tar archive
    const splitAt = Math.floor(validRawTar.byteLength / 2);
    const multiMemberGzPath = path.join(tmpRoot, 'multi-member.tar.gz');
    fs.writeFileSync(
      multiMemberGzPath,
      Buffer.concat([
        zlib.gzipSync(validRawTar.subarray(0, splitAt)),
        zlib.gzipSync(validRawTar.subarray(splitAt)),
      ]),
    );

    // High-ratio gzip bomb (16 MiB zeros -> ~16 KiB compressed)
    const bombTar = buildTarArchive([
      buildTarEntry('bomb.zero', { typeflag: '0', content: Buffer.alloc(16 * 1024 * 1024, 0) }),
    ]);
    const bombGzPath = path.join(tmpRoot, 'sync-bomb.tar.gz');
    fs.writeFileSync(bombGzPath, zlib.gzipSync(bombTar, { level: 9 }));
    assert.ok(fs.statSync(bombGzPath).size < 64 * 1024);

    let gunzipSyncCalls = 0;
    let readFileSyncCalls = 0;
    const origGunzipSync = zlib.gunzipSync;
    const origReadFileSync = fs.readFileSync;
    zlib.gunzipSync = ((...args: Parameters<typeof zlib.gunzipSync>) => {
      gunzipSyncCalls += 1;
      return origGunzipSync(...args);
    }) as typeof zlib.gunzipSync;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      readFileSyncCalls += 1;
      return origReadFileSync(...args);
    }) as typeof fs.readFileSync;

    try {
      const info = assertSafeTarArchiveSync(validGzPath, stagingDir);
      assert.deepEqual(info, { uncompressedBytes: validRawTar.byteLength, isGzip: true });

      const multiInfo = assertSafeTarArchiveSync(multiMemberGzPath, stagingDir);
      assert.deepEqual(multiInfo, { uncompressedBytes: validRawTar.byteLength, isGzip: true });

      assert.throws(
        () => assertSafeTarArchiveSync(bombGzPath, stagingDir, { maxUncompressedBytes: 256 * 1024 }),
        (err: unknown) =>
          err instanceof DesktopBuildGuardrailError &&
          err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
          /limit|exceeds/i.test(err.message),
      );

      assert.equal(gunzipSyncCalls, 0, 'sync gzip validator must stream chunks instead of calling gunzipSync');
      assert.equal(readFileSyncCalls, 0, 'sync gzip validator must not buffer full file via readFileSync');
    } finally {
      zlib.gunzipSync = origGunzipSync;
      fs.readFileSync = origReadFileSync;
    }

    // Corrupt CRC, truncated gzip, and trailing garbage must all fail closed
    const badCrc = Buffer.from(validGzBuf);
    badCrc[badCrc.byteLength - 5]! ^= 0xff;
    const badCrcPath = path.join(tmpRoot, 'bad-crc.tar.gz');
    fs.writeFileSync(badCrcPath, badCrc);

    const truncPath = path.join(tmpRoot, 'trunc.tar.gz');
    fs.writeFileSync(truncPath, validGzBuf.subarray(0, validGzBuf.byteLength - 8));

    const trailingPath = path.join(tmpRoot, 'trailing.tar.gz');
    fs.writeFileSync(trailingPath, Buffer.concat([validGzBuf, Buffer.from('TRAILING_NON_GZIP')]));

    for (const p of [badCrcPath, truncPath, trailingPath]) {
      assert.throws(
        () => assertSafeTarArchiveSync(p, stagingDir),
        (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
        `Expected UNSAFE_WORKSPACE_ARCHIVE for ${path.basename(p)}`,
      );
    }
  });

  it('rejects pre-existing on-disk symlinks along traversed destination paths in both sync and async validators', async (t) => {
    const tmpRoot = makeTmpDir('leaf-tar-disk-symlink-');
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const outsideDir = path.join(tmpRoot, 'outside');
    const wsDir = path.join(tmpRoot, 'ws');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'safe'), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'victim.txt'), 'original', 'utf8');
    fs.symlinkSync('../outside', path.join(wsDir, 'sub'));
    fs.symlinkSync('../outside', path.join(wsDir, 'unrelated_link'));

    const writeTar = (name: string, entries: Buffer[]): string => {
      const p = path.join(tmpRoot, `${name}.tar.gz`);
      fs.writeFileSync(p, zlib.gzipSync(buildTarArchive(entries)));
      return p;
    };

    const traverseFileTar = writeTar('traverse-file', [fileEntry('sub/pwn.txt', 'owned')]);
    const collideDirTar = writeTar('collide-dir', [dirEntry('sub/')]);
    const hardlinkThroughDiskSymlinkTar = writeTar('hl-disk-symlink', [
      hardlinkEntry('safe/hl.txt', 'sub/victim.txt'),
    ]);
    const symlinkThroughDiskSymlinkTar = writeTar('sym-disk-symlink', [
      symlinkEntry('safe/chain', '../sub/..'),
    ]);
    const safeUnrelatedTar = writeTar('safe-unrelated', [fileEntry('safe/ok.txt', 'ok')]);

    for (const p of [traverseFileTar, collideDirTar, hardlinkThroughDiskSymlinkTar, symlinkThroughDiskSymlinkTar]) {
      assert.throws(
        () => assertSafeTarArchiveSync(p, wsDir),
        (err: unknown) =>
          err instanceof DesktopBuildGuardrailError &&
          err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
          /pre-existing symlink/i.test(err.message),
        `Expected sync rejection for ${path.basename(p)}`,
      );
      await assert.rejects(
        assertSafeTarArchiveAsync(p, wsDir),
        (err: unknown) =>
          err instanceof DesktopBuildGuardrailError &&
          err.code === 'UNSAFE_WORKSPACE_ARCHIVE' &&
          /pre-existing symlink/i.test(err.message),
        `Expected async rejection for ${path.basename(p)}`,
      );
    }

    // Symlink stagingDir itself must be rejected
    const symlinkStaging = path.join(tmpRoot, 'ws-link');
    fs.symlinkSync(wsDir, symlinkStaging);
    assert.throws(
      () => assertSafeTarArchiveSync(safeUnrelatedTar, symlinkStaging),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
    );
    await assert.rejects(
      assertSafeTarArchiveAsync(safeUnrelatedTar, symlinkStaging),
      (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
    );

    // Unrelated pre-existing symlink not touched by archive entries stays allowed
    assert.doesNotThrow(() => assertSafeTarArchiveSync(safeUnrelatedTar, wsDir));
    await assert.doesNotReject(assertSafeTarArchiveAsync(safeUnrelatedTar, wsDir));

    // Non-existent stagingDir (ENOENT) remains allowed
    const freshStaging = path.join(tmpRoot, 'not-created-yet');
    assert.doesNotThrow(() => assertSafeTarArchiveSync(safeUnrelatedTar, freshStaging));
    await assert.doesNotReject(assertSafeTarArchiveAsync(safeUnrelatedTar, freshStaging));
  });

  it('normalizes extracted 0555/0444/0000 modes to owner rwx/rw without following symlinks so cleanup never fails with EACCES', (t) => {
    if (!hasSystemTar) {
      t.skip('[PLATFORM_ONLY] requires system tar binary');
      return;
    }
    const tmpRoot = makeTmpDir('leaf-tar-ro-modes-');
    t.after(() => {
      normalizeExtractedTreePermissionsSync(tmpRoot);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const outsideDir = path.join(tmpRoot, 'outside');
    const wsDir = path.join(tmpRoot, 'ws');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'keep-ro.txt');
    fs.writeFileSync(outsideFile, 'do-not-chmod', 'utf8');
    if (process.platform !== 'win32') {
      fs.chmodSync(outsideFile, 0o444);
    }

    const roArchive = buildTarArchive([
      buildTarEntry('ro_dir/', { typeflag: '5', mode: 0o555 }),
      buildTarEntry('ro_dir/inner.txt', { typeflag: '0', mode: 0o444, content: Buffer.from('inner\n') }),
      buildTarEntry('zero_dir/', { typeflag: '5', mode: 0o000 }),
      buildTarEntry('zero_dir/nested.txt', { typeflag: '0', mode: 0o000, content: Buffer.from('nested\n') }),
      buildTarEntry('exec.sh', { typeflag: '0', mode: 0o555, content: Buffer.from('#!/bin/sh\necho ok\n') }),
    ]);
    const tarPath = path.join(tmpRoot, 'ro-modes.tar.gz');
    fs.writeFileSync(tarPath, zlib.gzipSync(roArchive));

    assert.doesNotThrow(() => assertSafeTarArchiveSync(tarPath, wsDir));
    const extract = buildTarCommand('extract-gzip', tarPath, wsDir);
    execFileSync('tar', extract.args, { cwd: extract.cwd });

    // Place a symlink pointing to the outside 0444 file before normalizing to verify lstat safety
    if (process.platform !== 'win32') {
      fs.symlinkSync(outsideFile, path.join(wsDir, 'ext-link.txt'));
    }

    normalizeExtractedTreePermissionsSync(wsDir);

    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(path.join(wsDir, 'ro_dir')).mode & 0o700, 0o700);
      assert.equal(fs.lstatSync(path.join(wsDir, 'ro_dir/inner.txt')).mode & 0o600, 0o600);
      assert.equal(fs.lstatSync(path.join(wsDir, 'zero_dir')).mode & 0o700, 0o700);
      assert.equal(fs.lstatSync(path.join(wsDir, 'zero_dir/nested.txt')).mode & 0o600, 0o600);
      assert.equal(fs.lstatSync(path.join(wsDir, 'exec.sh')).mode & 0o700, 0o700, 'must preserve +x on 0555 script');
      assert.equal(fs.lstatSync(outsideFile).mode & 0o777, 0o444, 'must never follow symlinks to chmod external targets');
    }

    // Subsequent recursive removal must succeed cleanly with zero EACCES
    fs.rmSync(wsDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(wsDir), false);
  });
});

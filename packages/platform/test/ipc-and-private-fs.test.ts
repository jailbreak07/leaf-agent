import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { assertWithinWriteScope as kernelAssertWithinWriteScope } from '../../kernel/src/scheduler/command-executors.ts';
import {
  POSIX_FALLBACK_TMP_DIR,
  POSIX_SUN_PATH_MAX_DARWIN,
  POSIX_SUN_PATH_MAX_LINUX,
  POSIX_SUN_PATH_SAFE_DARWIN,
  POSIX_SUN_PATH_SAFE_LINUX,
  PolicyStore,
  PrivateFileError,
  bindIpcServer,
  ensureShortPrivateSocketDir,
  getPosixSunPathMaxBytes,
  getPosixSunPathSafeBytes,
  isWindowsNamedPipe,
  probeKernelSocketCached,
  readEnvVar,
  readRegularFileStrictSync,
  removeDirViaAtomicTrash,
  resolveDefaultLocalDataDir,
  resolveDesktopIpcEndpoint,
  resolveIpcEndpoint,
  resolveRealPathWithMissingLeaf,
  resolveShellEnvProbeTmpBase,
  resolveShortPosixSocketPath,
  resolveShortPrivateSocketDir,
  rmWithRetry,
  writeAtomicPrivateFileSync,
} from '../src/index.ts';
import { probeKernelSocket } from '../src/ipc-bind.ts';
import { makeErrno } from './helpers/process.ts';
import { useTempDirs } from './helpers/tmp.ts';

const skipPosix = process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX permissions/UDS';
const permOf = (p: string) => fs.lstatSync(p).mode & 0o777;

describe('ipc-and-private-fs (@leaf/platform): IPC bind, sun_path budget, realpath, atomic private FS, and dir-perm preservation', () => {
  const { makeTempDir, track } = useTempDirs('leaf-ipc-fs-');

  it('tightens UID-owned private parent dirs (excluding os.tmpdir() root) to 0700 and binds UDS with 0600, preserving server mode 0750/0660', { skip: skipPosix }, async () => {
    const tmpRoot = os.tmpdir();
    const tmpRootModeBefore = permOf(tmpRoot);
    // This test needs the actual nested directories to be tightened by the low-level binder.
    const sandboxDir = track(fs.mkdtempSync(path.join(POSIX_FALLBACK_TMP_DIR, 'leaf-ipc-bind-s2-')));
    const fakeHome = path.join(sandboxDir, 'home');
    const dotLeaf = path.join(fakeHome, '.leaf');
    const runDir = path.join(dotLeaf, 'run');
    fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
    for (const d of [sandboxDir, fakeHome, dotLeaf, runDir]) fs.chmodSync(d, 0o755);
    assert.equal(permOf(runDir), 0o755);

    const sockPath = path.join(runDir, 'desktop-sidecar.sock');
    const umaskBefore = process.umask();
    const bound = await bindIpcServer(net.createServer(), { address: sockPath, runtimeMode: 'local', socketMode: 0o600 });

    const directTmpSock = path.join(tmpRoot, `leaf-direct-${process.pid}-${Date.now()}.sock`);
    const boundDirect = await bindIpcServer(net.createServer(), { address: directTmpSock, runtimeMode: 'local', socketMode: 0o600 });

    const serverModeDir = path.join(sandboxDir, 'systemd-group-dir');
    fs.mkdirSync(serverModeDir, { recursive: true, mode: 0o750 });
    fs.chmodSync(serverModeDir, 0o750);
    const boundSrv = await bindIpcServer(net.createServer(), {
      address: path.join(serverModeDir, 'service.sock'),
      runtimeMode: 'server',
      socketMode: 0o660,
    });

    try {
      assert.equal(process.umask(), umaskBefore);
      assert.equal(permOf(runDir), 0o700);
      assert.equal(permOf(dotLeaf), 0o700);
      assert.equal(permOf(sockPath), 0o600);
      assert.equal(permOf(tmpRoot), tmpRootModeBefore);
      assert.equal(permOf(directTmpSock), 0o600);
      assert.equal(permOf(serverModeDir), 0o750);
      assert.equal(permOf(path.join(serverModeDir, 'service.sock')), 0o660);
    } finally {
      await bound.close();
      await boundDirect.close();
      await boundSrv.close();
      assert.equal(fs.existsSync(sockPath), false);
      assert.equal(fs.existsSync(directTmpSock), false);
    }
  });

  it('enforces POSIX sun_path hard/safe budgets and falls back to /tmp/leaf-<uid> when TMPDIR is long', () => {
    assert.equal(POSIX_SUN_PATH_MAX_DARWIN, 103);
    assert.equal(POSIX_SUN_PATH_MAX_LINUX, 107);
    assert.equal(POSIX_SUN_PATH_SAFE_DARWIN, 88);
    assert.equal(POSIX_SUN_PATH_SAFE_LINUX, 92);
    assert.equal(getPosixSunPathMaxBytes('darwin'), 103);
    assert.equal(getPosixSunPathMaxBytes('linux'), 107);
    assert.equal(getPosixSunPathSafeBytes('darwin', true), 88);
    assert.equal(getPosixSunPathSafeBytes('linux', true), 92);
    assert.equal(getPosixSunPathSafeBytes('darwin', false), 103);
    assert.equal(getPosixSunPathSafeBytes('linux', false), 107);

    const macTmp = '/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T';
    const linuxSandboxTmp = '/tmp/leaf-workers/worker-agent208/nested-sandbox-dir-extra-long';

    const macShort = resolveShortPrivateSocketDir({ tmpDir: macTmp, platform: 'darwin', uid: 501, suffixBytes: 40, reserveSiblingTemp: true });
    assert.equal(macShort.usedFallbackTmp, true);
    assert.equal(macShort.dir, path.join(POSIX_FALLBACK_TMP_DIR, 'leaf-501'));
    assert.ok(Buffer.byteLength(macShort.dir, 'utf8') + 1 + 40 <= POSIX_SUN_PATH_SAFE_DARWIN);

    const linuxShort = resolveShortPrivateSocketDir({ tmpDir: linuxSandboxTmp, platform: 'linux', uid: 1002, suffixBytes: 24, reserveSiblingTemp: true });
    assert.equal(linuxShort.usedFallbackTmp, true);
    assert.equal(linuxShort.dir, path.join(POSIX_FALLBACK_TMP_DIR, 'leaf-1002'));
    assert.ok(Buffer.byteLength(linuxShort.dir, 'utf8') + 1 + 24 <= POSIX_SUN_PATH_SAFE_LINUX);

    const longDataDir = '/Users/example/Library/Application Support/LeafDesktopVeryLongWorkspaceNameForTestingSunPath/data';
    const epMac = resolveIpcEndpoint({ dataDir: longDataDir, role: 'kernel', platform: 'darwin', tmpDir: `${macTmp}/extra-long-sub` });
    assert.equal(epMac.kind, 'unix-socket');
    assert.ok(epMac.shortenedFrom && epMac.address.startsWith('/tmp/leaf-'));
    assert.ok(Buffer.byteLength(epMac.address, 'utf8') <= POSIX_SUN_PATH_SAFE_DARWIN);

    const epLinux = resolveIpcEndpoint({ dataDir: longDataDir, role: 'execd', platform: 'linux', tmpDir: linuxSandboxTmp });
    assert.equal(epLinux.kind, 'unix-socket');
    assert.ok(epLinux.shortenedFrom && epLinux.address.startsWith('/tmp/leaf-'));
    assert.ok(Buffer.byteLength(epLinux.address, 'utf8') <= POSIX_SUN_PATH_SAFE_LINUX);

    const relResolved = resolveShortPrivateSocketDir({ tmpDir: '.', platform: 'darwin', uid: 501, suffixBytes: 40, reserveSiblingTemp: true });
    const absCandidate = path.join(path.resolve('.'), 'leaf-501');
    if (Buffer.byteLength(absCandidate, 'utf8') + 1 + 40 > POSIX_SUN_PATH_SAFE_DARWIN) {
      assert.equal(relResolved.usedFallbackTmp, true);
      assert.equal(relResolved.dir, path.join(POSIX_FALLBACK_TMP_DIR, 'leaf-501'));
    } else {
      assert.equal(relResolved.dir, absCandidate);
    }

    // Login-shell env probe UDS (`<base>/leaf-se-XXXXXX/s`) falls back to `/tmp` when TMPDIR exceeds Darwin sun_path budget.
    const longMacContainerTmp = '/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T/app-container-sandbox/nested-temp';
    const probeBaseDarwin = resolveShellEnvProbeTmpBase(longMacContainerTmp, 'darwin');
    assert.equal(probeBaseDarwin, POSIX_FALLBACK_TMP_DIR);
    assert.ok(
      Buffer.byteLength(path.posix.join(probeBaseDarwin, 'leaf-se-XXXXXX', 's'), 'utf8') <= POSIX_SUN_PATH_MAX_DARWIN,
    );
    assert.equal(resolveShellEnvProbeTmpBase(macTmp, 'darwin'), macTmp);
  });

  it('ensureShortPrivateSocketDir and bindIpcServer reject symlinked parent/fallback dirs fail-closed and tighten real fallback dirs to 0700', { skip: skipPosix }, async () => {
    fs.mkdirSync(os.tmpdir(), { recursive: true });
    const base = makeTempDir('leaf-sunpath-dir-');
    const priv700 = ensureShortPrivateSocketDir(path.join(base, 'priv-700'), 0o700);
    assert.equal(permOf(priv700), 0o700);
    assert.equal(fs.lstatSync(priv700).uid, process.getuid!());
    assert.equal(permOf(ensureShortPrivateSocketDir(path.join(base, 'priv-710'), 0o710)), 0o710);

    const linkPath = path.join(base, 'symlink-dir');
    fs.symlinkSync(priv700, linkPath);
    assert.throws(() => ensureShortPrivateSocketDir(linkPath, 0o700), /symlink/i);

    const ep = resolveShortPosixSocketPath({
      canonical: '/very/long/path/'.repeat(8) + 'kernel.sock',
      shortPrefix: 'k',
      tmpDir: '/tmp/leaf-workers/worker-agent208/nested-sandbox-dir-extra-long',
    });
    assert.ok(Buffer.byteLength(ep.address, 'utf8') <= getPosixSunPathSafeBytes());
    ensureShortPrivateSocketDir(path.dirname(ep.address), 0o700);
    const srv = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(ep.address, () => resolve());
      });
      assert.equal(fs.lstatSync(ep.address).isSocket(), true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      try { fs.unlinkSync(ep.address); } catch { /* already unlinked */ }
    }

    const tmpBase = track(fs.mkdtempSync(path.join('/tmp', 'leaf-ipc-b3-')));
    const attackerDir = path.join(tmpBase, 'attacker');
    fs.mkdirSync(attackerDir, { recursive: true, mode: 0o777 });
    const symlinkParent = path.join(tmpBase, 'symlink-parent');
    fs.symlinkSync(attackerDir, symlinkParent);

    const symlinkFallbackDir = path.join('/tmp', `leaf-${process.pid}99`);
    try { fs.rmSync(symlinkFallbackDir, { recursive: true, force: true }); } catch { /* ignore */ }
    fs.symlinkSync(attackerDir, symlinkFallbackDir);

    const realFallbackDir = track(path.join('/tmp', `leaf-real-${process.pid}`));
    try { fs.rmSync(realFallbackDir, { recursive: true, force: true }); } catch { /* ignore */ }
    fs.mkdirSync(realFallbackDir, { mode: 0o755 });
    fs.chmodSync(realFallbackDir, 0o755);

    try {
      for (const runtimeMode of ['local', 'server'] as const) {
        await assert.rejects(() => bindIpcServer(net.createServer(), { address: path.join(symlinkParent, 'kernel.sock'), runtimeMode }), /symlink/i);
        await assert.rejects(() => bindIpcServer(net.createServer(), { address: path.join(symlinkFallbackDir, 'k-0123456789abcdef.sock'), runtimeMode }), /symlink/i);
      }
      assert.deepEqual(fs.readdirSync(attackerDir), []);

      const bound = await bindIpcServer(net.createServer(), { address: path.join(realFallbackDir, 'k-0123456789abcdef.sock'), runtimeMode: 'server' });
      try {
        assert.equal(permOf(realFallbackDir), 0o700);
        assert.equal(fs.lstatSync(bound.address).isSocket(), true);
      } finally {
        await bound.close();
      }
    } finally {
      try { fs.unlinkSync(symlinkFallbackDir); } catch { /* ignore */ }
    }
  });

  it('resolveRealPathWithMissingLeaf enforces ENOTDIR, ELOOP, EINVAL, prevents <symlink>/.. collapse, and integrates with Kernel assertWithinWriteScope', async () => {
    const tmp = makeTempDir('leaf-realpath-');
    const wt = path.join(tmp, 'wt');
    const outsideDeepSub = path.join(tmp, 'outside', 'deep', 'sub');
    for (const d of ['src', 'dir', 'allowed', 'restricted']) await fsp.mkdir(path.join(wt, d), { recursive: true });
    await fsp.mkdir(outsideDeepSub, { recursive: true });
    const pkgJson = path.join(wt, 'package.json');
    await fsp.writeFile(pkgJson, '{"name":"test"}\n');
    const realWt = fs.realpathSync(wt);
    const realPkgJson = fs.realpathSync(pkgJson);
    const realOutsideDeep = fs.realpathSync(path.join(tmp, 'outside', 'deep'));

    await fsp.symlink('package.json', path.join(wt, 'link-to-file'));
    await fsp.symlink('package.json/', path.join(wt, 'link-to-file-trailing-sep'));
    await fsp.symlink('src/', path.join(wt, 'link-to-dir-trailing-sep'));
    await fsp.symlink(outsideDeepSub, path.join(wt, 'dir', 'out-link'));
    await fsp.symlink(path.join(wt, 'restricted', 'sub'), path.join(wt, 'allowed', 'in-link'));
    await fsp.symlink('cycle-b', path.join(wt, 'cycle-a'));
    await fsp.symlink('cycle-a', path.join(wt, 'cycle-b'));

    assert.equal(resolveRealPathWithMissingLeaf(pkgJson), realPkgJson);
    assert.equal(resolveRealPathWithMissingLeaf(path.join(wt, 'link-to-file')), realPkgJson);
    assert.equal(resolveRealPathWithMissingLeaf(`${path.join(wt, 'src')}${path.sep}`), path.join(realWt, 'src'));
    assert.equal(resolveRealPathWithMissingLeaf(`${path.join(wt, 'src', 'new-dir')}${path.sep}`), path.join(realWt, 'src', 'new-dir'));
    assert.equal(resolveRealPathWithMissingLeaf(path.join(wt, 'link-to-dir-trailing-sep')), path.join(realWt, 'src'));

    for (const badPath of [
      `${pkgJson}/`, `${pkgJson}${path.sep}`, `${pkgJson}/..`, `${pkgJson}/..${path.sep}secret.txt`,
      `${pkgJson}/.`, `${pkgJson}/missing`, `${pkgJson}/missing/leaf.ts`,
      `${path.join(wt, 'link-to-file')}/`, `${path.join(wt, 'link-to-file')}/..`,
      `${path.join(wt, 'link-to-file')}/missing/leaf.ts`, path.join(wt, 'link-to-file-trailing-sep'),
    ]) {
      assert.throws(() => resolveRealPathWithMissingLeaf(badPath), (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOTDIR');
    }

    assert.equal(resolveRealPathWithMissingLeaf(`${realWt}/dir/out-link/../secret.txt`), path.join(realOutsideDeep, 'secret.txt'));
    assert.throws(() => resolveRealPathWithMissingLeaf(`${realWt}/cycle-a/leaf.ts`), (err: unknown) => (err as NodeJS.ErrnoException).code === 'ELOOP');
    assert.throws(() => resolveRealPathWithMissingLeaf(`${realWt}/bad\0leaf.ts`), (err: unknown) => (err as NodeJS.ErrnoException).code === 'EINVAL');

    assert.throws(() => kernelAssertWithinWriteScope(wt, 'dir/out-link/../secret.txt', ['.']));
    assert.throws(() => kernelAssertWithinWriteScope(wt, 'allowed/in-link/../target.ts', ['allowed']));
    assert.equal(kernelAssertWithinWriteScope(wt, 'allowed/in-link/../target.ts', ['restricted']), path.join(realWt, 'restricted', 'target.ts'));
    for (const [rel, scope] of [
      ['package.json/', ['.']], ['package.json/..', ['.']], ['package.json/missing/leaf.ts', ['.']],
      ['cycle-a/leaf.ts', ['.']], ['allowed/ok.ts', ['package.json/sub']], ['allowed/ok.ts', ['cycle-a']],
    ] as const) {
      assert.throws(() => kernelAssertWithinWriteScope(wt, rel, [...scope]));
    }
  });

  it('writeAtomicPrivateFileSync & readRegularFileStrictSync enforce 0600, O_EXCL collision safety, symlink/hardlink/mode/bounds/TOCTOU checks, and PolicyStore errno unwrapping', () => {
    const tmp = makeTempDir('leaf-privfs-');
    const target = path.join(tmp, 'nested', 'secret.json');
    writeAtomicPrivateFileSync(target, '{"v":1}\n');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}\n');
    if (process.platform !== 'win32') {
      assert.equal(permOf(target), 0o600);
      assert.equal(permOf(path.dirname(target)), 0o700);
    }

    writeAtomicPrivateFileSync(target, Buffer.from('{"v":2}\n', 'utf8'), { mode: 0o640 });
    assert.equal(readRegularFileStrictSync(target), '{"v":2}\n');
    if (process.platform !== 'win32') assert.equal(permOf(target), 0o640);

    const dirTarget = path.join(tmp, 'nested', 'a-dir');
    fs.mkdirSync(dirTarget);
    assert.throws(() => writeAtomicPrivateFileSync(dirTarget, 'nope'), (e: unknown) => e instanceof PrivateFileError && e.code === 'NON_REGULAR');

    const realTarget = path.join(tmp, 'real.txt');
    fs.writeFileSync(realTarget, 'untouched', 'utf8');
    const symTarget = path.join(tmp, 'nested', 'sym.json');
    const danglingSym = path.join(tmp, 'nested', 'dangling.json');
    fs.symlinkSync(realTarget, symTarget);
    fs.symlinkSync(path.join(tmp, 'missing.txt'), danglingSym);
    assert.throws(() => writeAtomicPrivateFileSync(symTarget, 'evil'), (e: unknown) => e instanceof PrivateFileError && e.code === 'SYMLINK');
    assert.throws(() => writeAtomicPrivateFileSync(danglingSym, 'evil'), (e: unknown) => e instanceof PrivateFileError && e.code === 'SYMLINK');
    assert.equal(fs.readFileSync(realTarget, 'utf8'), 'untouched');

    const realDir = path.join(tmp, 'real-dir');
    fs.mkdirSync(realDir);
    const symDir = path.join(tmp, 'sym-dir');
    fs.symlinkSync(realDir, symDir);
    assert.throws(() => writeAtomicPrivateFileSync(path.join(symDir, 'id.json'), '{}', { verifyParentStrict: true }), (e: unknown) => e instanceof PrivateFileError && e.code === 'PARENT_INVALID');
    assert.equal(fs.readdirSync(path.join(tmp, 'nested')).some((e) => e.includes('.tmp-')), false);

    // readRegularFileStrictSync checks
    assert.throws(() => readRegularFileStrictSync(path.join(tmp, 'missing.json')), (e: unknown) => e instanceof PrivateFileError && e.code === 'ENOENT');
    assert.throws(() => readRegularFileStrictSync(realDir), (e: unknown) => e instanceof PrivateFileError && e.code === 'NON_REGULAR');

    const regular = path.join(tmp, 'identity.json');
    fs.writeFileSync(regular, '{"ok":true}', { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(regular, 0o600);
    assert.equal(readRegularFileStrictSync(regular, { forbiddenModeMask: 0o077, forbidHardlinks: true }), '{"ok":true}');

    const sym = path.join(tmp, 'sym.json');
    fs.symlinkSync(regular, sym);
    assert.throws(() => readRegularFileStrictSync(sym), (e: unknown) => e instanceof PrivateFileError && e.code === 'SYMLINK');

    if (process.platform !== 'win32') {
      const hardlink = path.join(tmp, 'hardlink.json');
      fs.linkSync(regular, hardlink);
      assert.throws(() => readRegularFileStrictSync(regular, { forbidHardlinks: true, platform: 'linux' }), (e: unknown) => e instanceof PrivateFileError && e.code === 'HARDLINK' && e.nlink === 2);
      assert.equal(readRegularFileStrictSync(regular, { forbidHardlinks: true, platform: 'win32' }), '{"ok":true}');
      assert.equal(readRegularFileStrictSync(regular, { forbidHardlinks: false, platform: 'linux' }), '{"ok":true}');
      fs.unlinkSync(hardlink);

      fs.chmodSync(regular, 0o640);
      assert.throws(() => readRegularFileStrictSync(regular, { forbiddenModeMask: 0o077, platform: 'linux' }), (e: unknown) => e instanceof PrivateFileError && e.code === 'INSECURE_MODE' && e.mode === 0o640);
      assert.equal(readRegularFileStrictSync(regular, { forbiddenModeMask: 0o077, platform: 'win32' }), '{"ok":true}');
      assert.equal(readRegularFileStrictSync(regular, { forbiddenModeMask: 0o022, platform: 'linux' }), '{"ok":true}');
      fs.chmodSync(regular, 0o664);
      assert.throws(() => readRegularFileStrictSync(regular, { forbiddenModeMask: 0o022, platform: 'linux' }), (e: unknown) => e instanceof PrivateFileError && e.code === 'INSECURE_MODE' && e.mode === 0o664);
    }

    // maxBytes, minBytes, expectedStat TOCTOU, /proc/version size-0 overflow
    const exactFile = path.join(tmp, 'exact.txt');
    fs.writeFileSync(exactFile, '1234567890', 'utf8');
    assert.equal(readRegularFileStrictSync(exactFile, { maxBytes: 10 }), '1234567890');
    assert.throws(() => readRegularFileStrictSync(exactFile, { maxBytes: 9 }), (e: unknown) => e instanceof PrivateFileError && e.code === 'TOO_LARGE');

    const emptyFile = path.join(tmp, 'empty.txt');
    fs.writeFileSync(emptyFile, '', 'utf8');
    assert.equal(readRegularFileStrictSync(emptyFile), '');
    assert.throws(() => readRegularFileStrictSync(emptyFile, { minBytes: 1 }), (e: unknown) => e instanceof PrivateFileError && e.code === 'EMPTY');

    const st = fs.lstatSync(exactFile);
    assert.equal(readRegularFileStrictSync(exactFile, { expectedStat: { dev: st.dev, ino: st.ino } }), '1234567890');
    assert.throws(() => readRegularFileStrictSync(exactFile, { expectedStat: { dev: st.dev, ino: st.ino + 1 } }), (e: unknown) => e instanceof PrivateFileError && e.code === 'CONCURRENT_SWAP');

    if (process.platform === 'linux' && fs.existsSync('/proc/version')) {
      const procStat = fs.lstatSync('/proc/version');
      if (procStat.isFile() && procStat.size === 0) {
        assert.throws(() => readRegularFileStrictSync('/proc/version', { maxBytes: 8, forbidHardlinks: false }), (e: unknown) => e instanceof PrivateFileError && e.code === 'TOO_LARGE');
      }
    }

    // O_EXCL colliding tmp file must not be unlinked on EEXIST
    const fixedHex = 'a1b2c3d4e5f6';
    const collidingTmp = path.join(tmp, `.colliding.json.tmp-${process.pid}-${fixedHex}`);
    fs.writeFileSync(collidingTmp, 'pre-existing-owner-data', 'utf8');
    const randStub = mock.method(crypto, 'randomBytes', () => Buffer.from(fixedHex, 'hex'));
    try {
      assert.throws(() => writeAtomicPrivateFileSync(path.join(tmp, 'colliding.json'), '{"v":1}\n'), (e: unknown) => e instanceof PrivateFileError && e.code === 'IO_ERROR' && e.errnoCode === 'EEXIST');
    } finally {
      randStub.mock.restore();
    }
    assert.equal(fs.readFileSync(collidingTmp, 'utf8'), 'pre-existing-owner-data');

    // PolicyStore errno unwrapping (EACCES + ENOSPC)
    const policyPath = path.join(tmp, 'policy.json');
    fs.writeFileSync(policyPath, '{"schemaVersion":1,"revision":1}\n', 'utf8');
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(policyPath, 0o000);
      try {
        const warnings: Array<{ code?: string }> = [];
        const store = new PolicyStore({
          policyPath,
          statCacheTtlMs: 0,
          warnStream: { write: (chunk: string) => { warnings.push(JSON.parse(chunk) as { code?: string }); return true; } },
        });
        assert.equal(store.getSnapshot({ force: true }).stale, true);
        assert.ok(warnings.some((w) => w.code === 'EACCES'));
      } finally {
        fs.chmodSync(policyPath, 0o600);
      }
    }

    const store = new PolicyStore({ policyPath, statCacheTtlMs: 0 });
    const origWriteSync = fs.writeSync;
    const enospc = makeErrno('ENOSPC', 'no space left on device');
    const writeStub = mock.method(fs, 'writeSync', (...args: Parameters<typeof fs.writeSync>) => {
      const data: unknown = args[1];
      if (Buffer.isBuffer(data) && data.toString('utf8').includes('"schemaVersion"')) throw enospc;
      return origWriteSync(...args);
    });
    try {
      assert.throws(() => store.update({}, { actorId: 'test-actor' }), (e: unknown) => !(e instanceof PrivateFileError) && (e as NodeJS.ErrnoException)?.code === 'ENOSPC');
    } finally {
      writeStub.mock.restore();
    }
  });

  it('readEnvVar enforces win32 case-insensitivity vs POSIX case-sensitivity and avoids prototype leakage', () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows\\System32', Leaf_Data_Dir: 'C:\\LeafData', EXACT_KEY: 'exact-val', exact_key: 'lower-val' };
    assert.equal(readEnvVar(env, 'EXACT_KEY', 'linux'), 'exact-val');
    assert.equal(readEnvVar(env, 'EXACT_KEY', 'win32'), 'exact-val');
    assert.equal(readEnvVar(env, 'exact_key', 'win32'), 'lower-val');
    assert.equal(readEnvVar(env, 'PATH', 'win32'), 'C:\\Windows\\System32');
    assert.equal(readEnvVar(env, 'LEAF_DATA_DIR', 'win32'), 'C:\\LeafData');
    assert.equal(readEnvVar(env, 'PATH', 'linux'), undefined);
    assert.equal(readEnvVar(env, 'LEAF_DATA_DIR', 'darwin'), undefined);
    assert.equal(readEnvVar(env, 'toString', 'linux'), undefined);
    assert.equal(readEnvVar(env, 'constructor', 'win32'), undefined);

    const headers: Record<string, string | string[] | undefined> = { 'X-Lark-Signature': 'abc123', 'X-Multi': ['first', 'second'] };
    assert.equal(readEnvVar(headers, 'x-lark-signature', 'win32'), 'abc123');
    assert.deepEqual(readEnvVar(headers, 'x-multi', 'win32'), ['first', 'second']);
  });

  it('fs-retry and ipc-bind preserve shared directory group/other traversal bits (0o551->0o751, LEAF_DATA_DIR 0o751/0o750)', { skip: skipPosix }, async () => {
    const tmpBase = makeTempDir('leaf-dirperm-');

    const target1 = path.join(tmpBase, 'ro-551-tree');
    const dir551 = path.join(target1, 'shared-551');
    fs.mkdirSync(dir551, { recursive: true });
    fs.writeFileSync(path.join(dir551, 'item.txt'), 'payload', 'utf8');
    fs.chmodSync(dir551, 0o551);
    const chmodModes1: Array<{ base: string; mode: number }> = [];
    const res1 = await removeDirViaAtomicTrash(target1, {
      backgroundDrain: false,
      baseDelayMs: 5,
      fsOps: { chmod: async (p, mode) => { chmodModes1.push({ base: path.basename(fs.realpathSync(p)), mode }); await fsp.chmod(p, mode); } },
    });
    assert.equal((await res1.drainPromise).completed, true);
    assert.equal(fs.existsSync(target1), false);
    const dir551Chmods = chmodModes1.filter((c) => c.base === 'shared-551');
    assert.ok(dir551Chmods.length > 0 && dir551Chmods.every((c) => (c.mode & 0o777) === 0o751));

    const target2 = path.join(tmpBase, 'shared-751-tree');
    const dir751 = path.join(target2, 'parent-751');
    fs.mkdirSync(dir751, { recursive: true });
    fs.writeFileSync(path.join(dir751, 'child.txt'), 'data', 'utf8');
    fs.chmodSync(dir751, 0o751);
    let firstUnlinkFailed = false;
    const chmodCalls2: Array<{ base: string; mode: number }> = [];
    const res2 = await removeDirViaAtomicTrash(target2, {
      backgroundDrain: false,
      baseDelayMs: 5,
      maxDrainPasses: 2,
      fsOps: {
        chmod: async (p, mode) => { chmodCalls2.push({ base: path.basename(fs.realpathSync(p)), mode }); await fsp.chmod(p, mode); },
        unlink: async (p) => {
          if (!firstUnlinkFailed && path.basename(p) === 'child.txt') {
            firstUnlinkFailed = true;
            throw makeErrno('EACCES', 'Simulated transient EACCES on child unlink');
          }
          await fsp.unlink(p);
        },
      },
    });
    assert.equal((await res2.drainPromise).completed, true);
    assert.equal(chmodCalls2.some((c) => c.base === 'parent-751' && (c.mode & 0o777) === 0o700), false);

    // ipc-bind must never tighten LEAF_DATA_DIR or its ancestors in local mode
    const sandbox = track(fs.mkdtempSync(path.join('/tmp', 'leaf-shared-ipc-bind-')));
    const parentContainer = path.join(sandbox, 'shared-parent');
    const dataRoot = path.join(parentContainer, 'data-root');
    const runSubdir = path.join(dataRoot, 'run');
    const nestedSubdir = path.join(dataRoot, 'nested', 'sockdir');
    fs.mkdirSync(runSubdir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(nestedSubdir, { recursive: true, mode: 0o755 });
    for (const [d, m] of [[parentContainer, 0o755], [dataRoot, 0o751], [runSubdir, 0o755], [path.join(dataRoot, 'nested'), 0o755], [nestedSubdir, 0o755]] as const) {
      fs.chmodSync(d, m);
    }
    const customEnv: NodeJS.ProcessEnv = { ...process.env, LEAF_DATA_DIR: dataRoot };
    const h1 = await bindIpcServer(net.createServer(), { address: path.join(runSubdir, 'kernel.sock'), runtimeMode: 'local', socketMode: 0o600, env: customEnv });
    const h2 = await bindIpcServer(net.createServer(), { address: path.join(dataRoot, 'direct.sock'), runtimeMode: 'local', socketMode: 0o600, env: customEnv });
    const h3 = await bindIpcServer(net.createServer(), { address: path.join(nestedSubdir, 'nested.sock'), runtimeMode: 'local', socketMode: 0o600, env: customEnv });
    try {
      assert.equal(permOf(runSubdir), 0o700);
      assert.equal(permOf(nestedSubdir), 0o700);
      assert.equal(permOf(path.join(dataRoot, 'nested')), 0o700);
      assert.equal(permOf(dataRoot), 0o751);
      assert.equal(permOf(parentContainer), 0o755);
      for (const h of [h1, h2, h3]) assert.equal(permOf(h.address), 0o600);

      fs.chmodSync(dataRoot, 0o750);
      const prev = process.env.LEAF_DATA_DIR;
      process.env.LEAF_DATA_DIR = dataRoot;
      let h4: Awaited<ReturnType<typeof bindIpcServer>> | null = null;
      try {
        h4 = await bindIpcServer(net.createServer(), { address: path.join(runSubdir, 'env-fallback.sock'), runtimeMode: 'local', socketMode: 0o600 });
        assert.equal(permOf(dataRoot), 0o750);
      } finally {
        if (prev === undefined) delete process.env.LEAF_DATA_DIR;
        else process.env.LEAF_DATA_DIR = prev;
        if (h4) await h4.close();
      }
    } finally {
      await h1.close();
      await h2.close();
      await h3.close();
    }
  });

  it('resolves OS-standard local data directories for macOS, Linux, and Windows', () => {
    assert.equal(
      resolveDefaultLocalDataDir({ platform: 'darwin', env: {}, homeDir: '/Users/dev' }),
      '/Users/dev/.leaf',
    );
    // macOS respects absolute XDG_DATA_HOME when $XDG_DATA_HOME/leaf exists or ~/.leaf does not
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'darwin',
        env: { XDG_DATA_HOME: '/Users/dev/.local/share' },
        homeDir: '/Users/dev',
      }),
      '/Users/dev/.local/share/leaf',
    );
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'darwin',
        env: { XDG_DATA_HOME: 'relative/xdg' },
        homeDir: '/Users/dev',
      }),
      '/Users/dev/.leaf',
    );
    const macCompatRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-macos-xdg-compat-'));
    try {
      const macHome = path.join(macCompatRoot, 'home');
      const macXdg = path.join(macCompatRoot, 'xdg');
      const macLegacyLeaf = path.join(macHome, '.leaf');
      const macXdgLeaf = path.join(macXdg, 'leaf');
      fs.mkdirSync(macHome, { recursive: true });
      // Neither exists yet -> use $XDG_DATA_HOME/leaf
      assert.equal(
        resolveDefaultLocalDataDir({
          platform: 'darwin',
          env: { XDG_DATA_HOME: macXdg },
          homeDir: macHome,
        }),
        macXdgLeaf,
      );
      // Only ~/.leaf exists -> preserve existing ~/.leaf (zero silent data migration)
      fs.mkdirSync(macLegacyLeaf, { recursive: true });
      assert.equal(
        resolveDefaultLocalDataDir({
          platform: 'darwin',
          env: { XDG_DATA_HOME: macXdg },
          homeDir: macHome,
        }),
        macLegacyLeaf,
      );
      // Both exist -> prefer $XDG_DATA_HOME/leaf
      fs.mkdirSync(macXdgLeaf, { recursive: true });
      assert.equal(
        resolveDefaultLocalDataDir({
          platform: 'darwin',
          env: { XDG_DATA_HOME: macXdg },
          homeDir: macHome,
        }),
        macXdgLeaf,
      );
    } finally {
      fs.rmSync(macCompatRoot, { recursive: true, force: true });
    }
    // Linux respects non-empty absolute XDG_DATA_HOME, ignores relative XDG_DATA_HOME
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'linux',
        env: { XDG_DATA_HOME: '/home/dev/.local/share' },
        homeDir: '/home/dev',
      }),
      '/home/dev/.local/share/leaf',
    );
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'linux',
        env: { XDG_DATA_HOME: 'relative/xdg' },
        homeDir: '/home/dev',
      }),
      '/home/dev/.leaf',
    );
    // Windows respects LOCALAPPDATA (case-insensitively), fallback %USERPROFILE%\AppData\Local\leaf
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'win32',
        env: { LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local' },
        homeDir: 'C:\\Users\\Dev',
      }),
      'C:\\Users\\Dev\\AppData\\Local\\leaf',
    );
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'win32',
        env: { LocalAppData: 'D:\\LocalData', XDG_DATA_HOME: '/ignored/xdg' },
        homeDir: 'C:\\Users\\Dev',
      }),
      'D:\\LocalData\\leaf',
    );
    assert.equal(
      resolveDefaultLocalDataDir({ platform: 'win32', env: {}, homeDir: 'C:\\Users\\Dev' }),
      'C:\\Users\\Dev\\AppData\\Local\\leaf',
    );
    // Explicit LEAF_DATA_DIR always takes precedence across all platforms
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'linux',
        env: { LEAF_DATA_DIR: '/custom/leaf', XDG_DATA_HOME: '/home/dev/.local/share' },
        homeDir: '/home/dev',
      }),
      '/custom/leaf',
    );
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'darwin',
        env: { LEAF_DATA_DIR: '/custom/mac-leaf' },
        homeDir: '/Users/dev',
      }),
      '/custom/mac-leaf',
    );
    assert.equal(
      resolveDefaultLocalDataDir({
        platform: 'win32',
        env: { LEAF_DATA_DIR: 'D:\\LeafCustom', LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local' },
        homeDir: 'C:\\Users\\Dev',
      }),
      'D:\\LeafCustom',
    );
    if (process.platform !== 'win32') {
      assert.equal(
        resolveDefaultLocalDataDir({ platform: 'win32', env: {}, homeDir: '/tmp/sim-win-home' }),
        '/tmp/sim-win-home/AppData/Local/leaf',
      );
      assert.equal(
        resolveDefaultLocalDataDir({
          platform: 'win32',
          env: { LEAF_DATA_DIR: '/tmp/sim-win-leaf' },
          homeDir: '/tmp/sim-win-home',
        }),
        '/tmp/sim-win-leaf',
      );
    }
    // Explicit homeDir with inherited process.env does not escape into ambient XDG_DATA_HOME/LOCALAPPDATA
    const prevLeafDataDir = process.env.LEAF_DATA_DIR;
    const prevXdg = process.env.XDG_DATA_HOME;
    const prevLocalAppData = process.env.LOCALAPPDATA;
    try {
      delete process.env.LEAF_DATA_DIR;
      process.env.XDG_DATA_HOME = '/ambient/real-user/.local/share';
      process.env.LOCALAPPDATA = 'C:\\Users\\RealUser\\AppData\\Local';
      assert.equal(
        resolveDefaultLocalDataDir({ platform: 'linux', homeDir: '/tmp/isolated-test-home' }),
        '/tmp/isolated-test-home/.leaf',
      );
      assert.equal(
        resolveDefaultLocalDataDir({ platform: 'win32', homeDir: 'C:\\Users\\Isolated' }),
        'C:\\Users\\Isolated\\AppData\\Local\\leaf',
      );
      // Without homeDir override, ambient XDG_DATA_HOME / LOCALAPPDATA are respected
      assert.equal(
        resolveDefaultLocalDataDir({ platform: 'linux' }),
        '/ambient/real-user/.local/share/leaf',
      );
      assert.equal(
        resolveDefaultLocalDataDir({ platform: 'win32' }),
        'C:\\Users\\RealUser\\AppData\\Local\\leaf',
      );
      // Explicit LEAF_DATA_DIR in process.env always wins even with homeDir override
      process.env.LEAF_DATA_DIR = '/opt/forced-leaf';
      assert.equal(
        resolveDefaultLocalDataDir({ platform: 'linux', homeDir: '/tmp/isolated-test-home' }),
        '/opt/forced-leaf',
      );
    } finally {
      if (prevLeafDataDir === undefined) delete process.env.LEAF_DATA_DIR;
      else process.env.LEAF_DATA_DIR = prevLeafDataDir;
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
    }
  });

  it('resolves desktop IPC endpoints consistently via resolveDefaultLocalDataDir (LEAF_DATA_DIR, LOCALAPPDATA, XDG_DATA_HOME)', () => {
    assert.equal(
      resolveDesktopIpcEndpoint({
        platform: 'linux',
        env: { XDG_DATA_HOME: '/home/dev/.local/share' },
        homeDir: '/home/dev',
        role: 'browser-bridge',
      }).address,
      '/home/dev/.local/share/leaf/run/browser-bridge.sock',
    );
    assert.equal(
      resolveDesktopIpcEndpoint({
        platform: 'linux',
        env: { LEAF_DATA_DIR: '/opt/leaf-data', XDG_DATA_HOME: '/home/dev/.local/share' },
        homeDir: '/home/dev',
        role: 'sidecar',
      }).address,
      '/opt/leaf-data/run/desktop-sidecar.sock',
    );
    assert.equal(
      resolveDesktopIpcEndpoint({
        platform: 'darwin',
        env: { XDG_DATA_HOME: '/Users/dev/.local/share' },
        homeDir: '/Users/dev',
        role: 'sidecar',
      }).address,
      '/Users/dev/.local/share/leaf/run/desktop-sidecar.sock',
    );
    const winLocal = resolveDesktopIpcEndpoint({
      platform: 'win32',
      env: { LOCALAPPDATA: 'D:\\LocalData' },
      homeDir: 'C:\\Users\\Dev',
      role: 'sidecar',
    });
    const winOverride = resolveDesktopIpcEndpoint({
      platform: 'win32',
      env: { LEAF_DATA_DIR: 'D:\\CustomLeaf', LOCALAPPDATA: 'D:\\LocalData' },
      homeDir: 'C:\\Users\\Dev',
      role: 'sidecar',
    });
    assert.equal(winLocal.kind, 'windows-pipe');
    assert.equal(winOverride.kind, 'windows-pipe');
    assert.notEqual(winLocal.address, winOverride.address);
  });

  it('resolves cross-platform IPC endpoints (POSIX normal, macOS < 104B short fallback, Windows Named Pipe)', () => {
    const winEp = resolveIpcEndpoint({ dataDir: 'C:\\Users\\Dev\\AppData\\Local\\leaf', role: 'kernel', platform: 'win32' });
    assert.equal(winEp.kind, 'windows-pipe');
    assert.match(winEp.address, /^\\\\\.\\pipe\\leaf-kernel-[a-f0-9]{16}$/);
    assert.equal(isWindowsNamedPipe(winEp.address), true);

    const explicitPipe = resolveIpcEndpoint({ explicit: '//./pipe/custom-leaf', dataDir: 'C:\\tmp', role: 'kernel', platform: 'win32' });
    assert.equal(explicitPipe.address, '\\\\.\\pipe\\custom-leaf');

    const deepDir = `/var/folders/xx/${'nested-worktree-segment/'.repeat(5)}data`;
    const macShort = resolveIpcEndpoint({ dataDir: deepDir, role: 'kernel', platform: 'darwin', tmpDir: '/tmp' });
    assert.equal(macShort.kind, 'unix-socket');
    assert.ok(Buffer.byteLength(macShort.address, 'utf8') < 88, `expected short path < 88B, got ${macShort.address}`);
    assert.equal(macShort.shortenedFrom, path.join(path.resolve(deepDir), 'kernel.sock'));
  });

  it('bindIpcServer publishes atomically, rejects live EADDRINUSE, reclaims stale sockets, and refuses non-sockets', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX bindIpcServer atomic UDS publish test requires POSIX');
      return;
    }
    const tmp = makeTempDir('leaf-ipc-bind-');
    const sockPath = path.join(tmp, 'kernel.sock');
    // 1. Live server binds cleanly
    const srv1 = net.createServer();
    const handle1 = await bindIpcServer(srv1, { address: sockPath, runtimeMode: 'local', socketMode: 0o600 });
    const mode = fs.statSync(sockPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // 2. Second server on same live path MUST fail with EADDRINUSE and MUST NOT unlink srv1
    const srv2 = net.createServer();
    await assert.rejects(
      () => bindIpcServer(srv2, { address: sockPath, runtimeMode: 'local' }),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
    );
    assert.equal(fs.existsSync(sockPath), true, 'live socket must remain intact after rejected second bind');

    // 3. Verify srv1 still accepts connections
    await new Promise<void>((resolve, reject) => {
      const c = net.createConnection(sockPath);
      c.once('connect', () => { c.destroy(); resolve(); });
      c.once('error', reject);
    });
    await handle1.close();
    assert.equal(fs.existsSync(sockPath), false, 'owned socket cleaned up on close');

    // 4. Stale socket (closed server that left an orphan socket inode) is atomically reclaimed
    const orphanSock = path.join(tmp, 'stale.sock');
    const tmpSrv = net.createServer();
    await new Promise<void>((resolve) => tmpSrv.listen(orphanSock, resolve));
    // Hard-link to simulate a crashed process leaving a dead socket inode after server.close()
    const deadCopy = path.join(tmp, 'dead-copy.sock');
    fs.linkSync(orphanSock, deadCopy);
    await new Promise<void>((resolve) => tmpSrv.close(() => resolve()));

    const srv3 = net.createServer();
    const handle3 = await bindIpcServer(srv3, { address: deadCopy, runtimeMode: 'server', socketMode: 0o660 });
    assert.equal(fs.statSync(deadCopy).mode & 0o777, 0o660);
    await handle3.close();

    // 5. Regular file at socket path MUST fail-closed
    const regFile = path.join(tmp, 'regular.sock');
    fs.writeFileSync(regFile, 'do not overwrite');
    const srv4 = net.createServer();
    await assert.rejects(
      () => bindIpcServer(srv4, { address: regFile, runtimeMode: 'local' }),
      /Refusing to unlink non-socket path/,
    );
    assert.equal(fs.readFileSync(regFile, 'utf8'), 'do not overwrite');
  });

  it('rmWithRetry relaxes nested 0555/0444 permissions on EACCES/EPERM while strictly skipping symlinks (R62-1)', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] POSIX non-root 0555 permission relaxation test requires non-root POSIX environment');
      return;
    }
    const base = makeTempDir('leaf-r62-rm-retry-');
    const outsideDir = path.join(base, 'outside-ro-dir');
    const outsideFile = path.join(base, 'outside-ro-file.txt');
    const targetDir = path.join(base, 'trash-target');
    const nestedDir = path.join(targetDir, 'overlay', 'diff');
    const nestedFile = path.join(nestedDir, 'readonly.txt');
    try {
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(outsideFile, 'keep-me', 'utf8');
      fs.chmodSync(outsideFile, 0o444);
      fs.chmodSync(outsideDir, 0o555);

      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(nestedFile, 'locked-content', 'utf8');
      fs.symlinkSync(outsideFile, path.join(targetDir, 'link-to-outside-file'));
      fs.symlinkSync(outsideDir, path.join(targetDir, 'link-to-outside-dir'));

      fs.chmodSync(nestedFile, 0o444);
      fs.chmodSync(nestedDir, 0o555);
      fs.chmodSync(path.join(targetDir, 'overlay'), 0o555);
      fs.chmodSync(targetDir, 0o555);

      await rmWithRetry(targetDir, { recursive: true, force: true });
      assert.equal(fs.existsSync(targetDir), false);

      // External symlink targets must remain completely untouched with original read-only modes.
      assert.equal(fs.existsSync(outsideFile), true);
      assert.equal(fs.statSync(outsideFile).mode & 0o777, 0o444);
      assert.equal(fs.existsSync(outsideDir), true);
      assert.equal(fs.statSync(outsideDir).mode & 0o777, 0o555);
    } finally {
      try { fs.chmodSync(outsideDir, 0o700); } catch { /* ignore */ }
      try { fs.chmodSync(outsideFile, 0o600); } catch { /* ignore */ }
    }
  });

  it('probeKernelSocketCached never fakes healthy=true on missing socket under LEAF_TEST_FAST_SQLITE=1 or NODE_TEST_CONTEXT=1', { skip: skipPosix }, async () => {
    const dir = makeTempDir('leaf-missing-sock-probe-');
    const missingSock = path.join(dir, 'missing-kernel.sock');
    const fastTestHealth = await probeKernelSocketCached(missingSock, {
      timeoutMs: 200,
      ttlMs: 0,
      env: { NODE_TEST_CONTEXT: '1', LEAF_TEST_FAST_SQLITE: '1' },
    });
    assert.deepEqual(fastTestHealth, {
      ok: false,
      outcome: 'missing',
      healthy: false,
    });

    const srv = net.createServer((sock) => {
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id?: string; op?: string };
        if (req.op === 'ping') {
          sock.write(`${JSON.stringify({ id: req.id ?? '', ok: true, data: { ts: Date.now(), seq: 0 } })}\n`);
        }
      });
    });
    const liveSock = path.join(dir, 'live-kernel.sock');
    const bound = await bindIpcServer(srv, { address: liveSock, runtimeMode: 'local' });
    try {
      const connectedHealth = await probeKernelSocketCached(liveSock, {
        timeoutMs: 200,
        ttlMs: 0,
        env: { NODE_TEST_CONTEXT: '1', LEAF_TEST_FAST_SQLITE: '1' },
      });
      assert.deepEqual(connectedHealth, {
        ok: true,
        outcome: 'connected',
        healthy: true,
      });
    } finally {
      await bound.close();
    }
  });

  it('probeKernelSocket and probeKernelSocketCached verify bounded Kernel RPC ping round-trip, detect silent/wedged listeners, and coalesce/cache probes without socket pile-up', { skip: skipPosix }, async () => {
    const dir = makeTempDir('leaf-rpc-ping-probe-');

    // 1. Silent/wedged listener (accepts UDS connect() from OS backlog but never responds to RPC ping, matching SIGSTOP / wedged event loop)
    let wedgedAcceptCount = 0;
    const wedgedSrv = net.createServer((sock) => {
      wedgedAcceptCount += 1;
      sock.on('error', () => {});
    });
    const wedgedSock = path.join(dir, 'wedged-kernel.sock');
    const wedgedBound = await bindIpcServer(wedgedSrv, { address: wedgedSock, runtimeMode: 'local' });
    try {
      assert.equal(await probeKernelSocket(wedgedSock, 80), 'timeout');

      // 8 concurrent probes coalesce into a single dial, and subsequent probe within TTL reuses cached degraded outcome
      const beforeAccepts = wedgedAcceptCount;
      const concurrent = await Promise.all(
        Array.from({ length: 8 }, () => probeKernelSocketCached(wedgedSock, { timeoutMs: 80, ttlMs: 400 })),
      );
      for (const res of concurrent) {
        assert.deepEqual(res, { ok: false, outcome: 'timeout', healthy: false });
      }
      assert.equal(wedgedAcceptCount - beforeAccepts, 1, 'Concurrent probes must coalesce into 1 in-flight socket');

      const cachedFastT0 = Date.now();
      const cachedHit = await probeKernelSocketCached(wedgedSock, { timeoutMs: 80, ttlMs: 400 });
      assert.deepEqual(cachedHit, { ok: false, outcome: 'timeout', healthy: false });
      assert.ok(Date.now() - cachedFastT0 < 40, 'Cached degraded probe must return immediately without re-stalling');
      assert.equal(wedgedAcceptCount - beforeAccepts, 1, 'Cached probe must not open additional sockets');
    } finally {
      await wedgedBound.close();
    }

    // 2. Immediate EOF / error response -> `unresponsive`
    const eofSrv = net.createServer((sock) => {
      sock.end();
    });
    const eofSock = path.join(dir, 'eof-kernel.sock');
    const eofBound = await bindIpcServer(eofSrv, { address: eofSock, runtimeMode: 'local' });
    try {
      const eofHealth = await probeKernelSocketCached(eofSock, { timeoutMs: 200, ttlMs: 0 });
      assert.deepEqual(eofHealth, { ok: false, outcome: 'unresponsive', healthy: false });
    } finally {
      await eofBound.close();
    }

    const errRpcSrv = net.createServer((sock) => {
      sock.setEncoding('utf8');
      sock.once('data', (chunk: string) => {
        const req = JSON.parse(chunk.trim()) as { id?: string };
        sock.write(`${JSON.stringify({ id: req.id ?? '', ok: false, error: { code: 'UPSTREAM_UNAVAILABLE', message: 'frozen' } })}\n`);
      });
    });
    const errRpcSock = path.join(dir, 'err-kernel.sock');
    const errRpcBound = await bindIpcServer(errRpcSrv, { address: errRpcSock, runtimeMode: 'local' });
    try {
      const errHealth = await probeKernelSocketCached(errRpcSock, { timeoutMs: 200, ttlMs: 0 });
      assert.deepEqual(errHealth, { ok: false, outcome: 'unresponsive', healthy: false });
    } finally {
      await errRpcBound.close();
    }

    // 3. Unsolicited broadcast notify frame arriving before ping response is ignored cleanly
    const notifyThenPongSrv = net.createServer((sock) => {
      sock.setEncoding('utf8');
      sock.write(`${JSON.stringify({ event: 'inbox.wakeup', actorId: 'agent1' })}\n`);
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const req = JSON.parse(buf.slice(0, nl)) as { id?: string; op?: string };
        if (req.op === 'ping') {
          sock.write(`${JSON.stringify({ id: req.id ?? '', ok: true, data: { ts: Date.now(), seq: 42 } })}\n`);
        }
      });
    });
    const notifySock = path.join(dir, 'notify-kernel.sock');
    const notifyBound = await bindIpcServer(notifyThenPongSrv, { address: notifySock, runtimeMode: 'local' });
    try {
      const notifyHealth = await probeKernelSocketCached(notifySock, { timeoutMs: 200, ttlMs: 0 });
      assert.deepEqual(notifyHealth, { ok: true, outcome: 'connected', healthy: true });
    } finally {
      await notifyBound.close();
    }
  });
});

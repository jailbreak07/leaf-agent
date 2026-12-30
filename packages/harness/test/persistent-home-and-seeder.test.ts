import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  acquirePersistentHomeLease,
  DEFAULT_PERSISTENT_DELEGATE_HOME_MAX_BYTES,
  DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS,
  DEFAULT_SEED_REFRESH_CONFIG_PATTERNS,
  DEFAULT_SEED_SKIP_DIRS,
  DEFAULT_SEED_SKIP_FILE_PATTERNS,
  evictActorPersistentHomes,
  hasLiveActiveLease,
  PERSISTENT_HOME_LOCK_FILE_NAME,
  PERSISTENT_LEASES_ROOT_DIR_NAME,
  prepareSeededHome,
  purgeDisposableHomeCaches,
  releasePersistentHomeLease,
  resolveEphemeralHomeRoot,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentDelegateHomeTtlMs,
  resolvePersistentHomePath,
  sanitizePersistentHomeSegment,
  SeedHomeError,
  seedHomeDirectory,
  sweepStaleEphemeralHomes,
  sweepStalePersistentHomes,
  withPersistentHomeRootLock,
  type SeedHomeFsOps,
} from '../src/index.ts';
import { withPersistentHomeLock } from '../src/spawner/persistent-home-leases.ts';
import { createTempDirTracker, isPidAlive } from './_test-helpers.ts';

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function hasWritableLinuxDevShm(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    fs.accessSync('/dev/shm', fs.constants.W_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

describe('Home-seeder I/O hemostasis, config refresh & ephemeral root', () => {
  const tracker = createTempDirTracker();
  afterEach(() => tracker.cleanup());

  it('skips conversations/brain/implicit/annotations/crashes/presence/bin/builtin dirs and large history/db files while preserving credentials', async () => {
    const seed = tracker.mkTmp('leaf-seed-src-');
    const dst = tracker.mkTmp('leaf-seed-dst-');

    fs.mkdirSync(path.join(seed, '.config', 'agy'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.config', 'agy', 'credentials.json'), '{"ok":true}');
    fs.writeFileSync(path.join(seed, '.agyrc'), 'profile=prod');

    const skipDirs = ['conversations', 'brain', 'implicit', 'annotations', 'crashes', 'presence', 'bin', 'builtin'];
    for (const d of skipDirs) {
      assert.equal(DEFAULT_SEED_SKIP_DIRS.has(d), true, `expected ${d} in DEFAULT_SEED_SKIP_DIRS`);
      fs.mkdirSync(path.join(seed, '.gemini', d), { recursive: true });
      fs.writeFileSync(path.join(seed, '.gemini', d, 'huge.blob'), 'x'.repeat(2048));
    }

    const skipFiles = [
      'conversation_summaries.db', 'conversation_summaries.db-wal', 'jetbox_summaries_proto.pb',
      'jetski_state.pbtxt', 'history.jsonl', 'last_conversations.json',
    ];
    for (const f of skipFiles) {
      assert.equal(DEFAULT_SEED_SKIP_FILE_PATTERNS.some((re) => re.test(f)), true, `expected ${f} matched`);
      fs.writeFileSync(path.join(seed, '.gemini', f), 'y'.repeat(1024));
    }

    assert.equal(await seedHomeDirectory(seed, dst), 2);
    assert.equal(fs.existsSync(path.join(dst, '.config', 'agy', 'credentials.json')), true);
    assert.equal(fs.existsSync(path.join(dst, '.agyrc')), true);
    for (const d of skipDirs) assert.equal(fs.existsSync(path.join(dst, '.gemini', d)), false);
    for (const f of skipFiles) assert.equal(fs.existsSync(path.join(dst, '.gemini', f)), false);
  });

  it('resolves LEAF_EPHEMERAL_HOME_ROOT override and per-UID /dev/shm tmpfs root on Linux', () => {
    assert.equal(resolveEphemeralHomeRoot({ LEAF_EPHEMERAL_HOME_ROOT: '/custom/ephemeral' }), path.resolve('/custom/ephemeral'));
    const autoRoot = resolveEphemeralHomeRoot({});
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'default';
    assert.equal(
      autoRoot,
      hasWritableLinuxDevShm() ? path.join('/dev/shm', `leaf-ephemeral-homes-${uid}`) : path.join(os.tmpdir(), `leaf-ephemeral-homes-${uid}`),
    );
  });

  it('sweeps only stale own-UID leaf-wh-* directories and leaves fresh dirs, unrelated dirs, and symlinks untouched', async () => {
    const root = tracker.mkTmp('leaf-sweep-root-');
    const staleDir = path.join(root, 'leaf-wh-old-1');
    const freshDir = path.join(root, 'leaf-wh-fresh-2');
    const otherDir = path.join(root, 'other-dir-3');
    const symTarget = tracker.mkTmp('leaf-sweep-symtarget-');
    const symDir = path.join(root, 'leaf-wh-symlink-4');

    fs.mkdirSync(staleDir);
    fs.writeFileSync(path.join(staleDir, 'f'), 'stale');
    fs.mkdirSync(freshDir);
    fs.mkdirSync(otherDir);
    fs.symlinkSync(symTarget, symDir);

    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 15 * 60_000);
    fs.utimesSync(staleDir, oldTime, oldTime);

    const report = await sweepStaleEphemeralHomes({ roots: [root], minAgeMs: 5 * 60_000, nowMs });
    assert.equal(report.removed, 1);
    assert.equal(report.errors, 0);
    assert.equal(fs.existsSync(staleDir), false);
    assert.equal(fs.existsSync(freshDir), true);
    assert.equal(fs.existsSync(otherDir), true);
    assert.equal(fs.existsSync(symTarget), true);
  });

  it('skips unreadable non-credential runtime files on EACCES while failing closed on unreadable credentials', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] POSIX non-root EACCES test requires non-root POSIX environment');
      return;
    }

    const seed = tracker.mkTmp('leaf-seed-eacces-src-');
    const dst = tracker.mkTmp('leaf-seed-eacces-dst-');
    const agyDir = path.join(seed, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });

    const credPath = path.join(agyDir, 'antigravity-oauth-token');
    const privateSettingsPath = path.join(agyDir, 'settings.json');
    fs.writeFileSync(credPath, 'oauth-token-payload');
    fs.writeFileSync(privateSettingsPath, '{"ui":"private"}');
    fs.chmodSync(privateSettingsPath, 0o000);

    try {
      assert.equal(await seedHomeDirectory(seed, dst), 1);
      assert.equal(fs.existsSync(path.join(dst, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), true);
      assert.equal(fs.existsSync(path.join(dst, '.gemini', 'antigravity-cli', 'settings.json')), false);

      const dst2 = tracker.mkTmp('leaf-seed-eacces-cred-dst-');
      fs.chmodSync(credPath, 0o000);
      await assert.rejects(
        () => seedHomeDirectory(seed, dst2),
        (err: NodeJS.ErrnoException) => err?.code === 'EACCES' || err?.code === 'EPERM',
      );
    } finally {
      fs.chmodSync(privateSettingsPath, 0o600);
      fs.chmodSync(credPath, 0o600);
    }
  });

  it('refreshes .codex/config.toml atomically when refreshSeedCredentials=true while preserving non-config actor state and blocking symlinks', async () => {
    const root = tracker.mkTmp('leaf-g5-root-');
    const seed = tracker.mkTmp('leaf-g5-seed-');
    const victimDir = tracker.mkTmp('leaf-g5-victim-');
    const victimFile = path.join(victimDir, 'config.toml');
    fs.writeFileSync(victimFile, 'model = "victim-untouched"\n');

    assert.equal(DEFAULT_SEED_REFRESH_CONFIG_PATTERNS.some((re) => re.test('.codex/config.toml')), true);
    assert.equal(DEFAULT_SEED_REFRESH_CONFIG_PATTERNS.some((re) => re.test('config.toml')), true);

    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), '{"token":"slot-v1"}');
    fs.writeFileSync(path.join(seed, '.codex', 'config.toml'), 'sandbox_mode = "read-only"\napproval_policy = "on-request"\n');
    fs.writeFileSync(path.join(seed, '.codex', 'actor-notes.json'), '{"v":1}');

    const h1 = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'codex-slotA', actorId: 'del-model-1', seedHomeDir: seed, refreshSeedCredentials: true,
    });
    assert.match(fs.readFileSync(path.join(h1.homeDir, '.codex', 'config.toml'), 'utf8'), /sandbox_mode = "read-only"/);
    fs.writeFileSync(path.join(h1.homeDir, '.codex', 'actor-notes.json'), '{"v":"actor-custom"}');
    await h1.cleanup();

    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), '{"token":"slot-v2"}');
    fs.writeFileSync(path.join(seed, '.codex', 'config.toml'), 'model = "gpt-5.4"\n');

    assert.equal(await seedHomeDirectory(seed, h1.homeDir, { refreshCredentials: false }), 0);
    assert.match(fs.readFileSync(path.join(h1.homeDir, '.codex', 'config.toml'), 'utf8'), /sandbox_mode = "read-only"/);

    const h2 = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'codex-slotA', actorId: 'del-model-1', seedHomeDir: seed, refreshSeedCredentials: true,
    });
    assert.equal(h2.homeDir, h1.homeDir);
    assert.equal(fs.readFileSync(path.join(h2.homeDir, '.codex', 'auth.json'), 'utf8'), '{"token":"slot-v2"}');
    assert.equal(fs.readFileSync(path.join(h2.homeDir, '.codex', 'config.toml'), 'utf8'), 'model = "gpt-5.4"\n');
    assert.equal(fs.readFileSync(path.join(h2.homeDir, '.codex', 'actor-notes.json'), 'utf8'), '{"v":"actor-custom"}');
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(path.join(h2.homeDir, '.codex', 'config.toml')).mode & 0o777, 0o600);
    }
    await h2.cleanup();

    fs.writeFileSync(path.join(seed, '.codex', 'config.toml'), '');
    const h3 = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'codex-slotA', actorId: 'del-model-1', seedHomeDir: seed, refreshSeedCredentials: true,
    });
    assert.equal(fs.readFileSync(path.join(h3.homeDir, '.codex', 'config.toml'), 'utf8'), '');
    await h3.cleanup();

    fs.rmSync(path.join(h3.homeDir, '.codex', 'config.toml'));
    fs.symlinkSync(victimFile, path.join(h3.homeDir, '.codex', 'config.toml'));
    fs.writeFileSync(path.join(seed, '.codex', 'config.toml'), 'model = "overwrite-attempt"\n');
    await seedHomeDirectory(seed, h3.homeDir, { refreshCredentials: true });
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'model = "victim-untouched"\n');
  });

  it('retries transient ENOSPC writeback and commits the refreshed credential when space returns', async () => {
    const seed = tracker.mkTmp('leaf-enospc-retry-seed-');
    const ephemeralRoot = tracker.mkTmp('leaf-enospc-retry-root-');
    const stateDb = path.join(tracker.mkTmp('leaf-enospc-retry-state-'), 'state.db');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), JSON.stringify({ token: 'v1', last_refresh: 1 }));

    const home = await prepareSeededHome({
      mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: ephemeralRoot, baseEnv: {},
      ephemeralCredentials: { dbPath: stateDb, slotId: 'enospc-retry', credentialSyncPaths: ['.codex/auth.json'] },
    });
    fs.writeFileSync(path.join(home.homeDir, '.codex', 'auth.json'), JSON.stringify({ token: 'v2', last_refresh: 2 }));

    const originalWriteFileSync = fs.writeFileSync;
    let writebackAttempts = 0;
    (fs as typeof fs & { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((filePath: fs.PathOrFileDescriptor, ...args: any[]) => {
      if (String(filePath).includes('.wb-') && writebackAttempts++ === 0) {
        throw Object.assign(new Error('simulated full filesystem'), { code: 'ENOSPC' });
      }
      return (originalWriteFileSync as any)(filePath, ...args);
    }) as typeof fs.writeFileSync;
    try {
      await home.cleanup();
    } finally {
      (fs as typeof fs & { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWriteFileSync;
    }

    assert.equal(writebackAttempts, 2);
    assert.equal(fs.readFileSync(path.join(seed, '.codex', 'auth.json'), 'utf8'), JSON.stringify({ token: 'v2', last_refresh: 2 }));
    assert.equal(home.credentialWritebackFailure, undefined);
    assert.equal(fs.existsSync(home.homeDir), false);
  });

  it('quarantines the refreshed ephemeral HOME and exposes structured metadata when ENOSPC persists', async () => {
    const seed = tracker.mkTmp('leaf-enospc-fail-seed-');
    const ephemeralRoot = tracker.mkTmp('leaf-enospc-fail-root-');
    const stateDb = path.join(tracker.mkTmp('leaf-enospc-fail-state-'), 'state.db');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), JSON.stringify({ token: 'v1', last_refresh: 1 }));
    const failures: Array<{ code: string; attempts: number; quarantinedHomeDir?: string }> = [];

    const home = await prepareSeededHome({
      mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: ephemeralRoot, baseEnv: {},
      ephemeralCredentials: {
        dbPath: stateDb, slotId: 'enospc-fail', credentialSyncPaths: ['.codex/auth.json'],
        onWritebackFailure: (failure) => failures.push(failure),
      },
    });
    fs.writeFileSync(path.join(home.homeDir, '.codex', 'auth.json'), JSON.stringify({ token: 'v2', last_refresh: 2 }));

    const originalWriteFileSync = fs.writeFileSync;
    let writebackAttempts = 0;
    (fs as typeof fs & { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((filePath: fs.PathOrFileDescriptor, ...args: any[]) => {
      if (String(filePath).includes('.wb-')) {
        writebackAttempts += 1;
        throw Object.assign(new Error('simulated full filesystem'), { code: 'ENOSPC' });
      }
      return (originalWriteFileSync as any)(filePath, ...args);
    }) as typeof fs.writeFileSync;
    try {
      await assert.rejects(
        () => home.cleanup(),
        (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === 'CREDENTIAL_WRITEBACK_FAILED',
      );
    } finally {
      (fs as typeof fs & { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWriteFileSync;
    }

    assert.equal(writebackAttempts, 2);
    assert.equal(fs.readFileSync(path.join(seed, '.codex', 'auth.json'), 'utf8'), JSON.stringify({ token: 'v1', last_refresh: 1 }));
    assert.equal(fs.existsSync(home.homeDir), false);
    assert.ok(home.quarantinedHomeDir);
    assert.equal(fs.readFileSync(path.join(home.quarantinedHomeDir!, '.codex', 'auth.json'), 'utf8'), JSON.stringify({ token: 'v2', last_refresh: 2 }));
    assert.equal(home.credentialWritebackFailure?.code, 'CREDENTIAL_WRITEBACK_FAILED');
    assert.equal(home.credentialWritebackFailure?.attempts, 2);
    assert.equal(home.credentialWritebackFailure?.errors[0]?.errnoCode, 'ENOSPC');
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.quarantinedHomeDir, home.quarantinedHomeDir);
  });

  it('keeps optional missing credential files benign during ephemeral cleanup', async () => {
    const seed = tracker.mkTmp('leaf-enospc-missing-seed-');
    const ephemeralRoot = tracker.mkTmp('leaf-enospc-missing-root-');
    const stateDb = path.join(tracker.mkTmp('leaf-enospc-missing-state-'), 'state.db');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), JSON.stringify({ token: 'v1', last_refresh: 1 }));

    const home = await prepareSeededHome({
      mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: ephemeralRoot, baseEnv: {},
      ephemeralCredentials: { dbPath: stateDb, slotId: 'enospc-missing', credentialSyncPaths: ['.codex/auth.json'] },
    });
    fs.rmSync(path.join(home.homeDir, '.codex', 'auth.json'));
    await home.cleanup();

    assert.equal(home.credentialWritebackResult?.errors.length, 0);
    assert.equal(home.credentialWritebackFailure, undefined);
    assert.equal(fs.existsSync(home.homeDir), false);
    assert.equal(fs.readFileSync(path.join(seed, '.codex', 'auth.json'), 'utf8'), JSON.stringify({ token: 'v1', last_refresh: 1 }));
  });

  it('T3 slotA -> slotB switch isolates persistent homes and config.toml across slots', async () => {
    const root = tracker.mkTmp('leaf-g5-slots-root-');
    const seedA = tracker.mkTmp('leaf-g5-slotA-');
    const seedB = tracker.mkTmp('leaf-g5-slotB-');

    fs.mkdirSync(path.join(seedA, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seedA, '.codex', 'auth.json'), '{"account":"A"}');
    fs.writeFileSync(path.join(seedA, '.codex', 'config.toml'), 'model = "slot-a-model"\n');

    fs.mkdirSync(path.join(seedB, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seedB, '.codex', 'auth.json'), '{"account":"B"}');
    fs.writeFileSync(path.join(seedB, '.codex', 'config.toml'), '');

    const hA = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'codex-slotA', actorId: 'del-model-switch', seedHomeDir: seedA, refreshSeedCredentials: true,
    });
    const hB = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'codex-slotB', actorId: 'del-model-switch', seedHomeDir: seedB, refreshSeedCredentials: true,
    });

    assert.notEqual(hA.homeDir, hB.homeDir);
    assert.equal(fs.readFileSync(path.join(hA.homeDir, '.codex', 'config.toml'), 'utf8'), 'model = "slot-a-model"\n');
    assert.equal(fs.readFileSync(path.join(hB.homeDir, '.codex', 'config.toml'), 'utf8'), '');
    assert.equal(fs.readFileSync(path.join(hB.homeDir, '.codex', 'auth.json'), 'utf8'), '{"account":"B"}');
    await hA.cleanup();
    await hB.cleanup();
  });

  it('resolveEphemeralHomeRoot({ avoidDevShm: true }) avoids /dev/shm and prefers LEAF_DATA_DIR/ephemeral-homes', async () => {
    const dataDir = tracker.mkTmp('leaf-g5-data-');
    const customRoot = tracker.mkTmp('leaf-g5-custom-');

    assert.equal(resolveEphemeralHomeRoot({ LEAF_EPHEMERAL_HOME_ROOT: customRoot, LEAF_DATA_DIR: dataDir }, { avoidDevShm: true }), path.resolve(customRoot));
    const codexRoot = resolveEphemeralHomeRoot({ LEAF_DATA_DIR: dataDir }, { avoidDevShm: true });
    assert.equal(codexRoot, path.join(path.resolve(dataDir), 'ephemeral-homes'));
    assert.equal(codexRoot.startsWith('/dev/shm'), false);

    const defaultRoot = resolveEphemeralHomeRoot({ LEAF_DATA_DIR: dataDir });
    if (hasWritableLinuxDevShm()) assert.ok(defaultRoot.startsWith('/dev/shm/'));

    fs.mkdirSync(codexRoot, { recursive: true });
    const staleDir = path.join(codexRoot, 'leaf-wh-codex-old');
    fs.mkdirSync(staleDir);
    const oldTime = new Date(Date.now() - 20 * 60_000);
    fs.utimesSync(staleDir, oldTime, oldTime);
    const prevDataDir = process.env.LEAF_DATA_DIR;
    process.env.LEAF_DATA_DIR = dataDir;
    try {
      const report = await sweepStaleEphemeralHomes({ minAgeMs: 5 * 60_000 });
      assert.equal(report.errors, 0);
      assert.equal(fs.existsSync(staleDir), false);
    } finally {
      if (prevDataDir === undefined) delete process.env.LEAF_DATA_DIR;
      else process.env.LEAF_DATA_DIR = prevDataDir;
    }
  });
});

describe('Home-seeder fail-closed permission/IO diagnostics', () => {
  const tracker = createTempDirTracker();
  const chmodRestore: Array<{ p: string; mode: number }> = [];

  afterEach(async () => {
    for (const { p, mode } of chmodRestore.splice(0).reverse()) {
      try { await fsp.chmod(p, mode); } catch {}
    }
    tracker.cleanup();
  });

  it('preserves ENOENT/ENOTDIR compatibility for optional missing seed directories', async () => {
    const base = tracker.mkTmp('leaf-seeder-enoent-');
    const missingSeed = path.join(base, 'does-not-exist');
    const dst = path.join(base, 'dst');

    assert.equal(await seedHomeDirectory(missingSeed, dst), 0);

    const handle = await prepareSeededHome({ mode: 'ephemeral', seedHomeDir: missingSeed, ephemeralRootDir: path.join(base, 'ephemeral'), baseEnv: {} });
    try {
      assert.equal(handle.seededFiles, 0);
      assert.equal(fs.existsSync(handle.homeDir), true);
    } finally {
      await handle.cleanup();
    }

    const regularFile = path.join(base, 'not-a-dir');
    fs.writeFileSync(regularFile, 'plain-file');
    assert.equal(await seedHomeDirectory(regularFile, dst), 0);
    assert.equal(await seedHomeDirectory(path.join(regularFile, 'nested'), dst), 0);
  });

  it('fails closed with structured SeedHomeError on EACCES/EPERM/EIO during seed root stat and readdir', async () => {
    const base = tracker.mkTmp('leaf-seeder-root-io-');
    const seed = path.join(base, 'seed');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), '{"token":"ok"}');

    for (const errno of ['EACCES', 'EPERM', 'EIO'] as const) {
      const dst = path.join(base, `dst-stat-${errno}`);
      const statFsOps: SeedHomeFsOps = {
        statSync: (() => { throw makeErrno(errno, `injected statSync ${errno}`); }) as unknown as typeof fs.statSync,
      };
      await assert.rejects(
        () => seedHomeDirectory(seed, dst, { fsOps: statFsOps }),
        (err: unknown) => {
          assert.ok(err instanceof SeedHomeError);
          assert.equal(err.code, errno);
          assert.equal(err.errnoCode, errno);
          assert.equal(err.kind, errno === 'EIO' ? 'seed_io_error' : 'seed_home_unreadable');
          assert.equal(err.relPath, '.');
          assert.equal(err.diagnostic.operation, 'stat');
          assert.equal(err.diagnostic.seedDir, path.resolve(seed));
          return true;
        },
      );
      assert.equal(fs.existsSync(dst), false);

      const dstReaddir = path.join(base, `dst-readdir-${errno}`);
      const readdirFsOps: SeedHomeFsOps = {
        readdir: (async () => { throw makeErrno(errno, `injected readdir ${errno}`); }) as unknown as typeof fsp.readdir,
      };
      await assert.rejects(
        () => seedHomeDirectory(seed, dstReaddir, { fsOps: readdirFsOps }),
        (err: unknown) => {
          assert.ok(err instanceof SeedHomeError);
          assert.equal(err.code, errno);
          assert.equal(err.kind, errno === 'EIO' ? 'seed_io_error' : 'seed_home_unreadable');
          assert.equal(err.relPath, '.');
          assert.equal(err.diagnostic.operation, 'readdir');
          return true;
        },
      );
      assert.equal(fs.existsSync(dstReaddir), false);
    }
  });

  it('fails closed on unreadable non-skipped seed subdirectory, unreadable unified oauth token, non-credential EIO, and target lstat errors', async () => {
    const base = tracker.mkTmp('leaf-seeder-subdir-io-');
    const seed = path.join(base, 'seed');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(seed, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), '{"token":"ok"}');
    fs.writeFileSync(path.join(seed, '.codex', 'notes.txt'), 'plain');
    fs.writeFileSync(path.join(seed, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'), 'tok');

    const codexDir = path.join(seed, '.codex');
    await assert.rejects(
      () => seedHomeDirectory(seed, path.join(base, 'dst-subdir-eacces'), {
        fsOps: {
          readdir: (async (dir: fs.PathLike, opts?: unknown) => {
            if (path.resolve(String(dir)) === path.resolve(codexDir)) throw makeErrno('EACCES', 'cannot read .codex');
            return fsp.readdir(dir, opts as Parameters<typeof fsp.readdir>[1]);
          }) as unknown as typeof fsp.readdir,
        },
      }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EACCES' && err.kind === 'seed_dir_unreadable' && err.relPath === '.codex' && err.diagnostic.operation === 'readdir',
    );

    const unifiedToken = path.join(seed, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
    await assert.rejects(
      () => seedHomeDirectory(seed, path.join(base, 'dst-unified-eperm'), {
        fsOps: {
          readFile: (async (filePath: fs.PathLike, ...rest: unknown[]) => {
            if (path.resolve(String(filePath)) === path.resolve(unifiedToken)) throw makeErrno('EPERM', 'cannot read unified token');
            return (fsp.readFile as (...a: unknown[]) => Promise<Buffer>)(filePath, ...rest);
          }) as unknown as typeof fsp.readFile,
        },
      }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EPERM' && err.kind === 'seed_credential_unreadable' && err.relPath === '.gemini/antigravity-cli/antigravity-oauth-token-unified' && err.diagnostic.isCredential === true && err.diagnostic.operation === 'readFile',
    );

    const notesPath = path.join(seed, '.codex', 'notes.txt');
    await assert.rejects(
      () => seedHomeDirectory(seed, path.join(base, 'dst-noncred-eio'), {
        fsOps: {
          readFile: (async (filePath: fs.PathLike, ...rest: unknown[]) => {
            if (path.resolve(String(filePath)) === path.resolve(notesPath)) throw makeErrno('EIO', 'disk read error');
            return (fsp.readFile as (...a: unknown[]) => Promise<Buffer>)(filePath, ...rest);
          }) as unknown as typeof fsp.readFile,
        },
      }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EIO' && err.kind === 'seed_io_error' && err.relPath === '.codex/notes.txt' && err.diagnostic.operation === 'readFile',
    );

    const dstTargetErr = path.join(base, 'dst-target-eacces');
    await assert.rejects(
      () => seedHomeDirectory(seed, dstTargetErr, {
        fsOps: {
          lstat: (async (p: fs.PathLike) => {
            if (path.resolve(String(p)) === path.resolve(path.join(dstTargetErr, '.codex', 'auth.json'))) throw makeErrno('EACCES', 'cannot lstat target auth.json');
            return fsp.lstat(p);
          }) as unknown as typeof fsp.lstat,
        },
      }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EACCES' && err.kind === 'seed_target_unreadable' && err.relPath === '.codex/auth.json' && err.diagnostic.operation === 'lstat',
    );
  });

  it('prepareSeededHome aborts launch, cleans up ephemeral home, and releases persistent lease on SeedHomeError', async () => {
    const base = tracker.mkTmp('leaf-seeder-prepare-cleanup-');
    const seed = path.join(base, 'seed');
    const ephRoot = path.join(base, 'ephemeral');
    const persRoot = path.join(base, 'persistent');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), '{"token":"secret"}');

    const eaccesReaddir: SeedHomeFsOps = {
      readdir: (async () => { throw makeErrno('EACCES', 'seed root permission denied'); }) as unknown as typeof fsp.readdir,
    };

    await assert.rejects(
      () => prepareSeededHome({ mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: ephRoot, ephemeralPrefix: 'leaf-wh-cleanup', baseEnv: {}, seedFsOps: eaccesReaddir }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EACCES' && err.kind === 'seed_home_unreadable',
    );
    assert.deepEqual(fs.existsSync(ephRoot) ? fs.readdirSync(ephRoot).filter((n) => n.startsWith('leaf-wh-cleanup')) : [], []);

    await assert.rejects(
      () => prepareSeededHome({ mode: 'persistent', seedHomeDir: seed, persistentRootDir: persRoot, slotId: 'codex-slot-1', actorId: 'worker-cleanup', trackActiveLease: true, baseEnv: {}, seedFsOps: eaccesReaddir }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EACCES' && err.kind === 'seed_home_unreadable',
    );
    const leaseDir = path.join(persRoot, PERSISTENT_LEASES_ROOT_DIR_NAME, 'codex-slot-1', 'worker-cleanup');
    assert.deepEqual(fs.existsSync(leaseDir) ? fs.readdirSync(leaseDir) : [], []);
  });

  it('real POSIX chmod 0o000 on seed root or .codex subdir fails closed while unreadable skipDirs (cache) are still skipped', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] POSIX non-root chmod 0o000 EACCES test requires non-root POSIX environment');
      return;
    }

    const base = tracker.mkTmp('leaf-seeder-posix-chmod-');
    const seed = path.join(base, 'seed');
    const codexDir = path.join(seed, '.codex');
    const cacheDir = path.join(seed, 'cache');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'auth.json'), '{"token":"live"}');
    fs.writeFileSync(path.join(cacheDir, 'blob.bin'), 'ignored');

    await fsp.chmod(cacheDir, 0o000);
    chmodRestore.push({ p: cacheDir, mode: 0o700 });
    const okHandle = await prepareSeededHome({ mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: path.join(base, 'eph-ok'), baseEnv: {} });
    try {
      assert.equal(okHandle.seededFiles, 1);
      assert.equal(fs.existsSync(path.join(okHandle.homeDir, '.codex', 'auth.json')), true);
      assert.equal(fs.existsSync(path.join(okHandle.homeDir, 'cache')), false);
    } finally {
      await okHandle.cleanup();
    }

    await fsp.chmod(codexDir, 0o000);
    chmodRestore.push({ p: codexDir, mode: 0o700 });
    await assert.rejects(
      () => prepareSeededHome({ mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: path.join(base, 'eph-codex-locked'), baseEnv: {} }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EACCES' && err.kind === 'seed_dir_unreadable' && err.relPath === '.codex',
    );
    await fsp.chmod(codexDir, 0o700);

    await fsp.chmod(seed, 0o000);
    chmodRestore.push({ p: seed, mode: 0o700 });
    await assert.rejects(
      () => prepareSeededHome({ mode: 'ephemeral', seedHomeDir: seed, ephemeralRootDir: path.join(base, 'eph-root-locked'), baseEnv: {} }),
      (err: unknown) => err instanceof SeedHomeError && err.code === 'EACCES' && err.kind === 'seed_home_unreadable' && err.relPath === '.',
    );
  });
});

describe('Persistent per-actor delegate home, security isolation, locks, leases & TTL GC', () => {
  const tracker = createTempDirTracker();
  afterEach(() => tracker.cleanup());

  it('keeps explicit data/state instances out of the shared delegate-home root while honoring LEAF_DELEGATE_HOMES_DIR / TTL env', () => {
    const customRoot = tracker.mkTmp('leaf-del-custom-');
    assert.equal(resolvePersistentDelegateHomeRoot({ LEAF_DELEGATE_HOMES_DIR: customRoot }), fs.realpathSync.native(customRoot));

    const writableData = tracker.mkTmp('leaf-del-data-');
    const autoWithData = resolvePersistentDelegateHomeRoot({ LEAF_DATA_DIR: writableData });
    assert.equal(autoWithData, path.join(fs.realpathSync.native(writableData), 'delegate-homes'));

    const writableState = tracker.mkTmp('leaf-del-state-');
    const autoWithState = resolvePersistentDelegateHomeRoot({ LEAF_EXECD_STATE_DIR: writableState });
    assert.equal(autoWithState, path.join(fs.realpathSync.native(writableState), 'delegate-homes'));

    const instanceA = resolvePersistentDelegateHomeRoot({ LEAF_DATA_DIR: path.join(writableData, 'a') });
    const instanceB = resolvePersistentDelegateHomeRoot({ LEAF_DATA_DIR: path.join(writableData, 'b') });
    assert.notEqual(instanceA, instanceB);

    const unavailableInstance = resolvePersistentDelegateHomeRoot({ LEAF_DATA_DIR: '/proc/leaf-isolation-probe' });
    assert.notEqual(unavailableInstance, path.join('/dev/shm', `leaf-delegate-homes-${typeof process.getuid === 'function' ? process.getuid() : 'default'}`));

    const fallback = resolvePersistentDelegateHomeRoot({});
    assert.equal(fallback.startsWith('/dev/shm'), false);

    assert.equal(resolvePersistentDelegateHomeTtlMs({}), DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS);
    assert.equal(DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS, 30 * 24 * 60 * 60 * 1000);
    assert.equal(DEFAULT_PERSISTENT_DELEGATE_HOME_MAX_BYTES, 4 * 1024 * 1024 * 1024);
    assert.equal(resolvePersistentDelegateHomeTtlMs({ LEAF_DELEGATE_HOME_TTL_MS: '120000' }), 120_000);
    assert.equal(resolvePersistentDelegateHomeTtlMs({ LEAF_DELEGATE_HOME_TTL_HOURS: '24' }), 24 * 3_600_000);
  });

  it('sanitizes malicious actorIds without traversal or cross-actor collisions and rejects NUL bytes', () => {
    assert.equal(sanitizePersistentHomeSegment('del-sim-6d880e6b', 'actor'), 'del-sim-6d880e6b');
    assert.equal(sanitizePersistentHomeSegment('root', 'actor'), 'root');

    const traversal = sanitizePersistentHomeSegment('../escape', 'actor');
    assert.equal(traversal.includes('..'), false);
    assert.equal(traversal.includes('/'), false);
    assert.notEqual(traversal, sanitizePersistentHomeSegment('escape', 'actor'));

    const slashId = sanitizePersistentHomeSegment('a/b', 'actor');
    assert.equal(slashId.includes('/'), false);
    assert.notEqual(slashId, sanitizePersistentHomeSegment('a_b', 'actor'));

    const dotDot = sanitizePersistentHomeSegment('..', 'actor');
    assert.notEqual(dotDot, sanitizePersistentHomeSegment('.', 'actor'));
    assert.notEqual(dotDot, 'actor');

    const longPrefix = 'actor-long-prefix-1234567890-1234567890-1234567890';
    assert.notEqual(sanitizePersistentHomeSegment(`${longPrefix}-alpha`, 'actor'), sanitizePersistentHomeSegment(`${longPrefix}-beta`, 'actor'));
    assert.throws(() => sanitizePersistentHomeSegment('bad\0actor', 'actor'), /NUL byte/);
  });

  it('stores persistent homes under the platform data root and shares immutable Codex plugins', async () => {
    const dataDir = tracker.mkTmp('leaf-data-root-');
    const root = path.join(dataDir, 'delegate-homes');
    const seed = tracker.mkTmp('leaf-plugin-seed-');
    fs.mkdirSync(path.join(seed, '.codex', 'plugins', 'demo'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'plugins', 'demo', 'plugin.js'), 'export default 1;');

    const resolved = resolvePersistentDelegateHomeRoot({ XDG_DATA_HOME: dataDir });
    assert.equal(resolved.endsWith('delegate-homes'), true);

    const h1 = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'codex', actorId: 'actor-a', seedHomeDir: seed });
    const h2 = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'codex', actorId: 'actor-b', seedHomeDir: seed });
    const pluginA = path.join(h1.homeDir, '.codex', 'plugins', 'demo', 'plugin.js');
    const pluginB = path.join(h2.homeDir, '.codex', 'plugins', 'demo', 'plugin.js');
    assert.equal(fs.readFileSync(pluginA, 'utf8'), 'export default 1;');
    assert.equal(fs.readFileSync(pluginB, 'utf8'), 'export default 1;');
    assert.equal(fs.statSync(pluginA).ino, fs.statSync(pluginB).ino);
    if (process.platform !== 'win32') assert.equal(fs.statSync(pluginA).mode & 0o222, 0);

    fs.mkdirSync(path.join(h1.homeDir, '.npm'), { recursive: true });
    fs.writeFileSync(path.join(h1.homeDir, '.npm', 'cache.bin'), 'discard');
    fs.mkdirSync(path.join(h1.homeDir, '.codex', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(h1.homeDir, '.codex', 'cache', 'model.bin'), 'discard');
    fs.mkdirSync(path.join(h1.homeDir, '.codex', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(h1.homeDir, '.codex', 'sessions', 'resume.jsonl'), 'keep');
    fs.mkdirSync(path.join(h1.homeDir, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(h1.homeDir, '.gemini', 'antigravity-cli', 'conversations', 'turn.json'), 'keep');
    await h1.cleanup();
    assert.equal(fs.existsSync(path.join(h1.homeDir, '.npm')), false);
    assert.equal(fs.existsSync(path.join(h1.homeDir, '.codex', 'cache')), false);
    assert.equal(fs.existsSync(path.join(h1.homeDir, '.codex', 'sessions', 'resume.jsonl')), true);
    assert.equal(fs.existsSync(path.join(h1.homeDir, '.gemini', 'antigravity-cli', 'conversations', 'turn.json')), true);
    await h2.cleanup();
  });

  it('evicts oldest cold homes by byte budget while protecting a live lease', async () => {
    const root = tracker.mkTmp('leaf-lru-root-');
    const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const oldHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'codex', actorId: 'old' });
    const recentHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'codex', actorId: 'recent' });
    const protectedHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'codex', actorId: 'protected', trackActiveLease: true });
    await oldHome.cleanup();
    await recentHome.cleanup();
    fs.utimesSync(oldHome.homeDir, oldDate, oldDate);
    fs.writeFileSync(path.join(oldHome.homeDir, 'old.bin'), 'old payload');
    fs.writeFileSync(path.join(recentHome.homeDir, 'recent.bin'), 'recent payload');
    fs.utimesSync(path.join(oldHome.homeDir, 'old.bin'), oldDate, oldDate);
    const report = await sweepStalePersistentHomes({
      roots: [root],
      ttlMs: 30 * 24 * 60 * 60 * 1000,
      maxBytes: 1,
      nowMs: Date.now(),
    });
    assert.equal(report.removed >= 2, true);
    assert.equal(fs.existsSync(oldHome.homeDir), false);
    assert.equal(fs.existsSync(recentHome.homeDir), false);
    assert.equal(fs.existsSync(protectedHome.homeDir), true);
    await protectedHome.cleanup();
  });

  it('preserves session state across turns, refreshes updated credentials safely, blocks symlink escape, and terminates attached child processes on cleanup', async () => {
    const root = tracker.mkTmp('leaf-pers-root-');
    const seed = tracker.mkTmp('leaf-pers-seed-');
    const victimDir = tracker.mkTmp('leaf-pers-victim-');
    const victimAuth = path.join(victimDir, 'auth.json');
    fs.writeFileSync(victimAuth, '{"victim":true}');

    fs.mkdirSync(path.join(seed, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.gemini', 'oauth_creds.json'), '{"token":"v1"}', { mode: 0o644 });
    fs.writeFileSync(path.join(seed, '.gemini', 'antigravity-cli', 'settings.json'), '{"theme":"default"}');
    fs.writeFileSync(path.join(seed, '.gemini', 'antigravity-cli', 'conversations', 'seed-only.json'), '{}');

    const h1 = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot1', actorId: 'del-sim-actor1',
      seedHomeDir: seed, refreshSeedCredentials: true, trackActiveLease: true,
    });

    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(h1.homeDir).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(path.join(h1.homeDir, '.gemini', 'oauth_creds.json')).mode & 0o777, 0o600);
    }
    assert.equal(fs.readFileSync(path.join(h1.homeDir, '.gemini', 'oauth_creds.json'), 'utf8'), '{"token":"v1"}');
    assert.equal(fs.existsSync(path.join(h1.homeDir, '.gemini', 'antigravity-cli', 'conversations', 'seed-only.json')), false);

    const convFile = path.join(h1.homeDir, '.gemini', 'antigravity-cli', 'conversations', 'sid-100.json');
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    fs.writeFileSync(convFile, JSON.stringify({ id: 'sid-100', turn: 1 }));
    fs.writeFileSync(path.join(h1.homeDir, '.gemini', 'antigravity-cli', 'settings.json'), '{"theme":"actor-custom"}');

    assert.equal(fs.existsSync(path.join(h1.homeDir, '.leaf-active-leases')), false);
    const resolvedInfo = resolvePersistentHomePath({ persistentRootDir: root, slotId: 'agy-slot1', actorId: 'del-sim-actor1' });
    assert.equal(resolvedInfo.homeDir, h1.homeDir);
    assert.equal(fs.readdirSync(resolvedInfo.leaseDir).filter((f) => f.endsWith('.lease')).length, 1);

    if (process.platform !== 'win32') await fsp.chmod(resolvedInfo.leaseDir, 0o500);

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    h1.attachProcess({ pid: child.pid, detached: true, graceMs: 200 });
    await h1.cleanup();
    await exited;

    assert.equal(fs.existsSync(h1.homeDir), true);
    assert.equal(fs.existsSync(convFile), true);
    assert.equal(fs.readdirSync(resolvedInfo.leaseDir).filter((f) => f.endsWith('.lease')).length, 0);

    fs.writeFileSync(path.join(seed, '.gemini', 'oauth_creds.json'), '{"token":"v2-refreshed"}');
    fs.mkdirSync(path.join(seed, '.trap'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.trap', 'auth.json'), '{"overwrite":"attempt"}');
    fs.symlinkSync(victimDir, path.join(h1.homeDir, '.trap'));

    const h2 = await prepareSeededHome({
      mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot1', actorId: 'del-sim-actor1',
      seedHomeDir: seed, refreshSeedCredentials: true, trackActiveLease: true,
    });
    assert.equal(h2.homeDir, h1.homeDir);
    assert.equal(fs.readFileSync(path.join(h2.homeDir, '.gemini', 'oauth_creds.json'), 'utf8'), '{"token":"v2-refreshed"}');
    assert.equal(fs.readFileSync(convFile, 'utf8'), JSON.stringify({ id: 'sid-100', turn: 1 }));
    assert.equal(fs.readFileSync(path.join(h2.homeDir, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'), '{"theme":"actor-custom"}');
    assert.equal(fs.readFileSync(victimAuth, 'utf8'), '{"victim":true}');
    await h2.cleanup();
  });

  it('evicts stale expired persistent homes while protecting active leases, in-memory active homes, recent homes, and symlinks', async () => {
    const root = tracker.mkTmp('leaf-ttl-root-');
    const symTarget = tracker.mkTmp('leaf-ttl-symtarget-');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 72 * 3_600_000);

    const staleHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-stale-1' });
    await staleHome.cleanup();
    fs.utimesSync(staleHome.homeDir, expiredDate, expiredDate);

    const deadLeaseHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-dead-lease-2' });
    await deadLeaseHome.cleanup();
    const deadLeaseDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy', 'del-dead-lease-2');
    fs.mkdirSync(deadLeaseDir, { recursive: true, mode: 0o700 });
    const deadLeaseFile = path.join(deadLeaseDir, '99999999-dead.lease');
    fs.writeFileSync(deadLeaseFile, JSON.stringify({ pid: 999_999_999, startedAt: expiredDate.getTime() }));
    for (const p of [deadLeaseFile, deadLeaseDir, deadLeaseHome.homeDir]) fs.utimesSync(p, expiredDate, expiredDate);

    const liveLeaseHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-live-lease-3', trackActiveLease: true });
    fs.utimesSync(liveLeaseHome.homeDir, expiredDate, expiredDate);

    const inMemoryActiveHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-inmem-4' });
    await inMemoryActiveHome.cleanup();
    fs.utimesSync(inMemoryActiveHome.homeDir, expiredDate, expiredDate);

    const recentHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-recent-5' });
    await recentHome.cleanup();

    fs.symlinkSync(symTarget, path.join(root, 'agy', 'del-symlink-6'));

    const dry = await sweepStalePersistentHomes({ roots: [root], ttlMs: 48 * 3_600_000, nowMs, activeHomeDirs: [inMemoryActiveHome.homeDir], dryRun: true });
    assert.equal(dry.removed, 2);
    assert.equal(dry.skippedActive, 2);
    assert.equal(dry.skippedRecent, 1);
    assert.equal(fs.existsSync(staleHome.homeDir), true);
    assert.equal(fs.existsSync(deadLeaseHome.homeDir), true);

    const applied = await sweepStalePersistentHomes({ roots: [root], ttlMs: 48 * 3_600_000, nowMs, activeHomeDirs: [inMemoryActiveHome.homeDir] });
    assert.equal(applied.removed, 2);
    assert.equal(applied.skippedActive, 2);
    assert.equal(applied.skippedRecent, 1);
    assert.equal(applied.errors, 0);
    assert.equal(fs.existsSync(staleHome.homeDir), false);
    assert.equal(fs.existsSync(deadLeaseHome.homeDir), false);
    assert.equal(fs.existsSync(liveLeaseHome.homeDir), true);
    assert.equal(fs.existsSync(inMemoryActiveHome.homeDir), true);
    assert.equal(fs.existsSync(recentHome.homeDir), true);
    assert.equal(fs.existsSync(symTarget), true);
    await liveLeaseHome.cleanup();
  });

  it('Defect 1: stray regular file inside <root>/<slotSeg>/ NEVER misclassifies the slot as a flat actorDir or wipes active actors', async () => {
    const root = tracker.mkTmp('leaf-defect1-root-');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 72 * 3_600_000);

    const activeActor = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot', actorId: 'del-active-actor', trackActiveLease: true });
    const inMemActor = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot', actorId: 'del-inmem-actor' });
    await inMemActor.cleanup();
    const staleActor = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot', actorId: 'del-stale-actor' });
    await staleActor.cleanup();

    const slotDir = path.join(root, 'agy-slot');
    const strayFile = path.join(slotDir, 'stray.txt');
    fs.writeFileSync(strayFile, 'stray file in slot container');
    for (const p of [activeActor.homeDir, inMemActor.homeDir, staleActor.homeDir, strayFile, slotDir]) fs.utimesSync(p, expiredDate, expiredDate);

    const flatDir = path.join(root, 'legacy-flat-home');
    fs.mkdirSync(path.join(flatDir, '.gemini'), { recursive: true, mode: 0o700 });
    fs.utimesSync(path.join(flatDir, '.gemini'), expiredDate, expiredDate);
    fs.utimesSync(flatDir, expiredDate, expiredDate);

    const report = await sweepStalePersistentHomes({ roots: [root], ttlMs: 48 * 3_600_000, nowMs, activeHomeDirs: [inMemActor.homeDir, path.join(flatDir, 'nested-active')] });
    assert.equal(report.removed, 1);
    assert.equal(report.skippedActive, 3);
    assert.equal(fs.existsSync(slotDir), true);
    assert.equal(fs.existsSync(activeActor.homeDir), true);
    assert.equal(fs.existsSync(inMemActor.homeDir), true);
    assert.equal(fs.existsSync(staleActor.homeDir), false);
    assert.equal(fs.existsSync(flatDir), true);
    await activeActor.cleanup();
  });

  it('Defect 2: forged $HOME/.leaf-active-leases and EPERM foreign PID leases CANNOT pin GC, while >24h live owned PID leases ARE protected', async () => {
    const root = tracker.mkTmp('leaf-defect2-root-');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 72 * 3_600_000);

    const forgedHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-forged-pin' });
    await forgedHome.cleanup();
    const forgedDir = path.join(forgedHome.homeDir, '.leaf-active-leases');
    fs.mkdirSync(forgedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(forgedDir, 'pin1.lease'), JSON.stringify({ pid: 1, startedAt: nowMs }));
    fs.writeFileSync(path.join(forgedDir, 'pin-self.lease'), JSON.stringify({ pid: process.pid, startedAt: nowMs }));
    fs.utimesSync(forgedDir, expiredDate, expiredDate);
    fs.utimesSync(forgedHome.homeDir, expiredDate, expiredDate);

    const agedLeaseHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-aged-lease' });
    await agedLeaseHome.cleanup();
    const agedLeaseDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy', 'del-aged-lease');
    fs.mkdirSync(agedLeaseDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(agedLeaseDir, 'aged.lease'), JSON.stringify({ pid: process.pid, startedAt: nowMs - 25 * 3_600_000 }));
    fs.utimesSync(agedLeaseHome.homeDir, expiredDate, expiredDate);

    let pid1ThrowsEperm = false;
    try { process.kill(1, 0); } catch (err) { pid1ThrowsEperm = (err as NodeJS.ErrnoException)?.code === 'EPERM'; }
    let epermHomeDir: string | null = null;
    if (pid1ThrowsEperm) {
      const epermHome = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-eperm-pid1' });
      await epermHome.cleanup();
      const epermLeaseDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy', 'del-eperm-pid1');
      fs.mkdirSync(epermLeaseDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(epermLeaseDir, 'pid1.lease'), JSON.stringify({ pid: 1, startedAt: nowMs }));
      fs.utimesSync(epermHome.homeDir, expiredDate, expiredDate);
      epermHomeDir = epermHome.homeDir;
    }

    const report = await sweepStalePersistentHomes({ roots: [root], ttlMs: 48 * 3_600_000, nowMs });
    assert.equal(report.removed, pid1ThrowsEperm ? 2 : 1);
    assert.equal(report.skippedActive, 1);
    assert.equal(fs.existsSync(forgedHome.homeDir), false);
    assert.equal(fs.existsSync(agedLeaseHome.homeDir), true);
    if (epermHomeDir) assert.equal(fs.existsSync(epermHomeDir), false);
  });

  it('Defect 5 (harness lock): concurrent prepareSeededHome + sweepStalePersistentHomes with getActiveHomeDirs protects waking expired actor', async () => {
    const root = tracker.mkTmp('leaf-defect5-race-');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 72 * 3_600_000);

    const h1 = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-waking-actor' });
    const convFile = path.join(h1.homeDir, 'session.json');
    fs.writeFileSync(convFile, '{"turn":1}');
    await h1.cleanup();
    fs.utimesSync(convFile, expiredDate, expiredDate);
    fs.utimesSync(h1.homeDir, expiredDate, expiredDate);

    const active = new Set<string>([resolvePersistentHomePath({ persistentRootDir: root, slotId: 'agy', actorId: 'del-waking-actor' }).homeDir]);
    const [h2, sweep] = await Promise.all([
      prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-waking-actor', trackActiveLease: true }),
      sweepStalePersistentHomes({ roots: [root], ttlMs: 48 * 3_600_000, nowMs, getActiveHomeDirs: () => active }),
    ]);

    assert.equal(sweep.removed, 0);
    assert.equal(sweep.skippedActive, 1);
    assert.equal(fs.existsSync(convFile), true);
    await h2.cleanup();
  });

  it('allows independent slots and actors to start while GC and a duplicate HOME wait', async () => {
    const root = tracker.mkTmp('leaf-parallel-home-');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let locked = true;
    const holder = withPersistentHomeLock(root, 'slot', 'actor', async () => {
      entered.resolve();
      await release.promise;
      locked = false;
    });
    await entered.promise;
    const duplicate = withPersistentHomeLock(root, 'slot', 'actor', async () => assert.equal(locked, false));
    try {
      await Promise.all([['other', 'actor'], ['slot', 'other']].map(async ([slotId, actorId]) => {
        const h = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId, actorId, trackActiveLease: true });
        await h.cleanup();
      }));
      const collector = withPersistentHomeRootLock(root, async () => assert.equal(locked, false));
      const lock = path.join(root, PERSISTENT_HOME_LOCK_FILE_NAME);
      while (!fs.existsSync(lock)) await new Promise(resolve => setImmediate(resolve));
      release.resolve();
      await collector;
    } finally {
      release.resolve();
      await Promise.all([holder, duplicate]);
    }
  });

  it('serializes withPersistentHomeRootLock across separate OS processes using .persistent-home.lock', async () => {
    const root = tracker.mkTmp('leaf-phome-xproc-lock-');
    const lockPath = path.join(root, PERSISTENT_HOME_LOCK_FILE_NAME);
    const logFile = path.join(root, 'order.log');

    const childScript = `
      const fs = require('node:fs');
      const [lockPath, logFile] = process.argv.slice(1);
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      fs.appendFileSync(logFile, 'child_acquired\\n');
      process.stdout.write('READY\\n');
      setTimeout(() => {
        fs.appendFileSync(logFile, 'child_releasing\\n');
        try { fs.unlinkSync(lockPath); } catch {}
        process.exit(0);
      }, 280);
    `;
    const child = spawn(process.execPath, ['-e', childScript, lockPath, logFile], { stdio: ['ignore', 'pipe', 'inherit'] });

    await new Promise<void>((resolve, reject) => {
      let buf = '';
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('READY')) { child.stdout!.off('data', onData); child.off('exit', onEarlyExit); resolve(); }
      };
      const onEarlyExit = (code: number | null) => {
        child.stdout!.off('data', onData);
        reject(new Error(`Child exited early with code ${code} before acquiring lock`));
      };
      child.stdout!.on('data', onData);
      child.once('exit', onEarlyExit);
    });

    const parentAttemptAt = Date.now();
    let parentAcquiredAt = 0;
    await withPersistentHomeRootLock(root, async () => {
      parentAcquiredAt = Date.now();
      fs.appendFileSync(logFile, 'parent_acquired\n');
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) resolve(child.exitCode);
      else child.once('exit', (code) => resolve(code));
    });
    assert.equal(exitCode, 0);
    assert.ok(parentAcquiredAt - parentAttemptAt >= 180);
    assert.deepEqual(fs.readFileSync(logFile, 'utf8').trim().split('\n'), ['child_acquired', 'child_releasing', 'parent_acquired']);
  });

  it('evictActorPersistentHomes evicts idle actor homes across slots, respects active leases/activeHomeDirs, and fails closed on rename error or symlinks', async () => {
    const root = tracker.mkTmp('leaf-phome-evict-');
    const outsideVictim = tracker.mkTmp('leaf-phome-victim-');
    fs.writeFileSync(path.join(outsideVictim, 'keep.txt'), 'safe');

    const homeA1 = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot-1', actorId: 'del-actor-a', trackActiveLease: true });
    const homeA2 = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot-2', actorId: 'del-actor-a', trackActiveLease: true });
    const homeB1 = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy-slot-1', actorId: 'del-actor-b', trackActiveLease: true });

    assert.equal(await hasLiveActiveLease(root, 'agy-slot-1', 'del-actor-a'), true);
    await homeA2.cleanup();
    assert.equal(await hasLiveActiveLease(root, 'agy-slot-2', 'del-actor-a'), false);

    const partialRes = await evictActorPersistentHomes({ roots: [root], actorId: 'del-actor-a' });
    assert.equal(partialRes.skippedActive, 1);
    assert.equal(partialRes.removed, 1);
    assert.equal(fs.existsSync(homeA1.homeDir), true);
    assert.equal(fs.existsSync(homeA2.homeDir), false);
    assert.equal(fs.existsSync(path.dirname(homeA2.homeDir)), false);
    assert.equal(fs.existsSync(homeB1.homeDir), true);

    await homeA1.cleanup();
    const activeProtectedRes = await evictActorPersistentHomes({ roots: [root], actorId: 'del-actor-a', activeHomeDirs: [homeA1.homeDir] });
    assert.equal(activeProtectedRes.skippedActive, 1);
    assert.equal(activeProtectedRes.removed, 0);
    assert.equal(fs.existsSync(homeA1.homeDir), true);

    const renameFailRes = await evictActorPersistentHomes({ roots: [root], actorId: 'del-actor-a', renameImpl: async () => { throw new Error('simulated EBUSY'); } });
    assert.equal(renameFailRes.removed, 0);
    assert.equal(renameFailRes.errors, 1);
    assert.equal(fs.existsSync(homeA1.homeDir), true);

    fs.symlinkSync(outsideVictim, path.join(root, 'slot-symlink'));
    const finalRes = await evictActorPersistentHomes({ roots: [root], actorId: 'del-actor-a' });
    assert.equal(finalRes.removed, 1);
    assert.equal(fs.existsSync(homeA1.homeDir), false);
    assert.equal(fs.existsSync(path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy-slot-1', 'del-actor-a')), false);
    assert.equal(fs.existsSync(path.join(outsideVictim, 'keep.txt')), true);
    assert.equal(fs.existsSync(homeB1.homeDir), true);
    await homeB1.cleanup();
  });

  it('treats Linux zombie (Z-state) PID lease owners as dead and supports independent acquire/release leases', async (t) => {
    const root = tracker.mkTmp('leaf-phome-zombie-lease-');

    const lease1 = await acquirePersistentHomeLease(root, 'slot-1', 'actor-multi');
    const lease2 = await acquirePersistentHomeLease(root, 'slot-1', 'actor-multi');
    assert.equal(await hasLiveActiveLease(root, 'slot-1', 'actor-multi'), true);
    await releasePersistentHomeLease(lease1);
    assert.equal(await hasLiveActiveLease(root, 'slot-1', 'actor-multi'), true);
    await releasePersistentHomeLease(lease2);
    assert.equal(await hasLiveActiveLease(root, 'slot-1', 'actor-multi'), false);

    // Symlinked ancestor directory (e.g. macOS /var -> /private/var) must still acquire/detect leases,
    // while a symlink leaf home root must remain rejected.
    if (process.platform !== 'win32') {
      const realParent = path.join(root, 'real-parent');
      const symParent = path.join(root, 'sym-parent');
      fs.mkdirSync(realParent, { recursive: true });
      fs.symlinkSync(realParent, symParent);
      const nestedHomes = path.join(symParent, 'homes');
      fs.mkdirSync(nestedHomes, { recursive: true });
      const symLease = await acquirePersistentHomeLease(nestedHomes, 'slot-sym', 'actor-sym');
      try {
        assert.equal(await hasLiveActiveLease(nestedHomes, 'slot-sym', 'actor-sym'), true);
        assert.equal(await hasLiveActiveLease(nestedHomes, null, 'slot-sym'), true);
      } finally {
        await releasePersistentHomeLease(symLease);
      }
      assert.equal(await hasLiveActiveLease(nestedHomes, 'slot-sym', 'actor-sym'), false);
      const leafSym = path.join(root, 'leaf-sym-homes');
      fs.symlinkSync(path.join(realParent, 'homes'), leafSym);
      await assert.rejects(() => acquirePersistentHomeLease(leafSym, 'slot-sym', 'actor-sym'), /symlink/i);
      assert.equal(await hasLiveActiveLease(leafSym, 'slot-sym', 'actor-sym'), false);
    }

    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] Linux /proc/<pid>/stat zombie check is Linux-only');
      return;
    }
    const helper = spawn(
      'python3',
      ['-c', [
        'import subprocess, sys, time',
        'p = subprocess.Popen([sys.executable, "-c", "pass"])',
        'while True:',
        '  try:',
        '    raw = open(f"/proc/{p.pid}/stat").read()',
        '    state = raw[raw.rfind(")") + 2 : raw.rfind(")") + 3]',
        '    if state == "Z": break',
        '  except Exception: pass',
        '  time.sleep(0.01)',
        'print(p.pid, flush=True)',
        'time.sleep(5)',
      ].join('\n')],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const zombiePid = await new Promise<number | null>((resolve) => {
        let out = '';
        const timer = setTimeout(() => resolve(null), 3_000);
        helper.stdout!.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          const line = out.trim().split('\n')[0];
          if (line && /^\d+$/.test(line)) { clearTimeout(timer); resolve(Number.parseInt(line, 10)); }
        });
        helper.once('error', () => { clearTimeout(timer); resolve(null); });
        helper.once('exit', () => { clearTimeout(timer); resolve(null); });
      });
      if (!zombiePid) {
        t.skip('[CAPABILITY_SKIP] python3 unavailable to spawn unreaped zombie process');
        return;
      }

      const statRaw = fs.readFileSync(`/proc/${zombiePid}/stat`, 'utf8');
      const fields = statRaw.slice(statRaw.lastIndexOf(')') + 2).trim().split(/\s+/);
      assert.equal(fields[0], 'Z');
      assert.doesNotThrow(() => process.kill(zombiePid, 0));

      const zombieHome = path.join(root, 'slot-z', 'del-zombie');
      fs.mkdirSync(zombieHome, { recursive: true });
      const leaseDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'slot-z', 'del-zombie');
      fs.mkdirSync(leaseDir, { recursive: true });
      const leaseFile = path.join(leaseDir, `pid-${zombiePid}-zombie.lease`);
      const now = Date.now();
      fs.writeFileSync(leaseFile, JSON.stringify({ pid: zombiePid, startedAt: now }));

      assert.equal(await hasLiveActiveLease(root, 'slot-z', 'del-zombie', now, 1_000), false);
      const evictRes = await evictActorPersistentHomes({ roots: [root], actorId: 'del-zombie' });
      assert.equal(evictRes.removed, 1);
      assert.equal(fs.existsSync(zombieHome), false);
      assert.equal(fs.existsSync(leaseFile), false);
    } finally {
      try { helper.kill('SIGKILL'); } catch {}
    }
  });

  it('Wave 2 B.1: fails closed without in-place rmWithRetry when quarantine rename fails, preserving directory and logging error', async () => {
    const root = tracker.mkTmp('leaf-w2-gc-rename-fail-');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 48 * 3_600_000);

    const home = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-rename-fail' });
    await home.cleanup();
    const markerFile = path.join(home.homeDir, 'session-state.json');
    fs.writeFileSync(markerFile, '{"important":true}', 'utf8');
    fs.utimesSync(markerFile, expiredDate, expiredDate);
    fs.utimesSync(home.homeDir, expiredDate, expiredDate);

    const logs: Array<Record<string, unknown>> = [];
    const report = await sweepStalePersistentHomes({
      roots: [root],
      ttlMs: 12 * 3_600_000,
      nowMs,
      log: (entry) => logs.push(entry),
      renameImpl: async () => { throw makeErrno('EBUSY', 'Simulated EXDEV/EBUSY quarantine rename failure'); },
    });
    assert.equal(report.removed, 0);
    assert.equal(report.errors, 1);
    assert.equal(fs.existsSync(markerFile), true);
    assert.ok(logs.some((e) => e.event === 'harness.persistent_home_gc.quarantine_rename_failed' && e.code === 'EBUSY'));
  });

  it('Wave 2 B.3a: protects live same-UID PID lease even after >24h while still evicting dead PIDs', async () => {
    const root = tracker.mkTmp('leaf-w2-lease-live-24h-');
    const nowMs = Date.now();
    const ttlMs = 12 * 3_600_000;
    const maxLeaseAgeMs = 24 * 3_600_000;

    const liveDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy', 'long-running-actor');
    fs.mkdirSync(liveDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(liveDir, 'live.lease'), JSON.stringify({ pid: process.pid, startedAt: nowMs - 72 * 3_600_000 }));
    assert.equal(await hasLiveActiveLease(root, 'agy', 'long-running-actor', nowMs, ttlMs, maxLeaseAgeMs), true);

    const deadDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy', 'dead-actor');
    fs.mkdirSync(deadDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(deadDir, 'dead.lease'), JSON.stringify({ pid: 99_999_999, startedAt: nowMs - 1000 }));
    assert.equal(await hasLiveActiveLease(root, 'agy', 'dead-actor', nowMs, ttlMs, maxLeaseAgeMs), false);
  });

  it('Wave 2 B.3b: fails closed (returns true) when reading a lease file hits non-ENOENT permission error', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] POSIX non-root chmod 0o000 EACCES test requires non-root POSIX environment');
      return;
    }
    const root = tracker.mkTmp('leaf-w2-lease-eacces-');
    const nowMs = Date.now();
    const leaseDir = path.join(root, PERSISTENT_LEASES_ROOT_DIR_NAME, 'agy', 'unreadable-lease-actor');
    fs.mkdirSync(leaseDir, { recursive: true, mode: 0o700 });
    const leaseFile = path.join(leaseDir, 'locked.lease');
    fs.writeFileSync(leaseFile, JSON.stringify({ pid: 99_999_999, startedAt: nowMs - 100_000_000 }));
    const oldDate = new Date(nowMs - 48 * 3_600_000);
    fs.utimesSync(leaseFile, oldDate, oldDate);
    fs.chmodSync(leaseFile, 0o000);

    try {
      assert.equal(await hasLiveActiveLease(root, 'agy', 'unreadable-lease-actor', nowMs, 12 * 3_600_000, 24 * 3_600_000), true);
    } finally {
      fs.chmodSync(leaseFile, 0o600);
    }
  });

  it('R62-1: sweeps stale homes and orphan .gc-trash-* containing 0555 subdirs and logs/counts non-ENOENT removal failures', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] POSIX non-root 0555 read-only directory cleanup test requires non-root POSIX environment');
      return;
    }
    const root = tracker.mkTmp('leaf-r62-gc-ro-');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 48 * 3_600_000);

    // 1. Stale persistent home containing a 0555 overlay diff subdir + 0444 file.
    const home = await prepareSeededHome({ mode: 'persistent', persistentRootDir: root, slotId: 'agy', actorId: 'del-ro-subdir' });
    await home.cleanup();
    const roSubdir = path.join(home.homeDir, '.local', 'share', 'containers', 'overlay', 'diff');
    fs.mkdirSync(roSubdir, { recursive: true });
    const roFile = path.join(roSubdir, 'artifact.bin');
    fs.writeFileSync(roFile, 'readonly-data', 'utf8');
    fs.chmodSync(roFile, 0o444);
    await fs.promises.chmod(roSubdir, 0o555);
    fs.utimesSync(path.join(home.homeDir, '.local'), expiredDate, expiredDate);
    fs.utimesSync(home.homeDir, expiredDate, expiredDate);

    // 2. Orphan .gc-trash-* directory older than ORPHAN_QUARANTINE_MIN_AGE_MS with 0555 subdir.
    const orphanTrash = path.join(root, '.gc-trash-999999-deadbeef01020304');
    const orphanDiff = path.join(orphanTrash, 'diff');
    fs.mkdirSync(orphanDiff, { recursive: true });
    fs.writeFileSync(path.join(orphanDiff, 'locked.txt'), 'locked', 'utf8');
    fs.chmodSync(path.join(orphanDiff, 'locked.txt'), 0o444);
    await fs.promises.chmod(orphanDiff, 0o555);
    await fs.promises.chmod(orphanTrash, 0o555);
    fs.utimesSync(orphanTrash, expiredDate, expiredDate);

    const logs: Array<Record<string, unknown>> = [];
    const report = await sweepStalePersistentHomes({
      roots: [root],
      ttlMs: 12 * 3_600_000,
      nowMs: nowMs + 120_000,
      log: (entry) => logs.push(entry),
    });
    assert.equal(report.removed, 1);
    assert.equal(report.errors, 0);
    assert.equal(fs.existsSync(home.homeDir), false);
    assert.equal(fs.existsSync(orphanTrash), false);

    // 3. Persistent EPERM during orphan quarantine removal must NOT be silently swallowed.
    const stuckTrash = path.join(root, '.gc-trash-888888-cafebabe01020304');
    fs.mkdirSync(stuckTrash, { recursive: true });
    fs.utimesSync(stuckTrash, expiredDate, expiredDate);
    const realStuckTrash = fs.realpathSync.native(stuckTrash);

    const errLogs: Array<Record<string, unknown>> = [];
    const failReport = await sweepStalePersistentHomes({
      roots: [root],
      ttlMs: 12 * 3_600_000,
      nowMs: nowMs + 120_000,
      log: (entry) => errLogs.push(entry),
      rmImpl: async () => { throw makeErrno('EPERM', 'Simulated subuid EPERM'); },
    });
    assert.equal(failReport.errors, 1);
    assert.ok(
      errLogs.some(
        (e) =>
          e.event === 'harness.persistent_home_gc.orphan_quarantine_remove_failed' &&
          e.code === 'EPERM' &&
          e.path === realStuckTrash,
      ),
    );

    // 4. Concurrent ENOENT during orphan quarantine removal remains safely ignored.
    const enoentLogs: Array<Record<string, unknown>> = [];
    const enoentReport = await sweepStalePersistentHomes({
      roots: [root],
      ttlMs: 12 * 3_600_000,
      nowMs: nowMs + 120_000,
      log: (entry) => enoentLogs.push(entry),
      rmImpl: async () => { throw makeErrno('ENOENT', 'Removed concurrently'); },
    });
    assert.equal(enoentReport.errors, 0);
    assert.equal(enoentLogs.length, 0);
  });

  it('attachProcess captures (pid, startTime) and cleanup refuses SIGTERM/SIGKILL when PID wraps around to an unrelated process', async () => {
    const ephRoot = tracker.mkTmp('leaf-seeder-pid-wrap-');

    // 1. Unmodified caller passing only { pid, pgid, detached } at attachProcess() reaps the real owned process cleanly.
    const realTarget = spawn(
      process.execPath,
      ['-e', 'console.log("ready"); setInterval(() => {}, 30000);'],
      { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const realTargetExit = once(realTarget, 'exit');
    try {
      await once(realTarget.stdout!, 'data');
      const hReal = await prepareSeededHome({ mode: 'ephemeral', ephemeralRootDir: ephRoot });
      hReal.attachProcess({
        pid: realTarget.pid,
        pgid: realTarget.pid,
        detached: process.platform !== 'win32',
        graceMs: 60,
      });
      await hReal.cleanup();
      await realTargetExit;
      assert.equal(isPidAlive(realTarget.pid!), false, 'verified attached process must be reaped');
    } finally {
      if (realTarget.pid && isPidAlive(realTarget.pid)) {
        try { process.kill(realTarget.pid, 'SIGKILL'); } catch {}
      }
    }

    // 2. PID wraparound: innocent process occupying the attached PID with a newer startTime must receive NEITHER SIGTERM NOR SIGKILL
    //    across active cleanup(), override cleanup({ pid, pgid }) without startTime, exited cleanup({ exited: true }), and dead-at-attach.
    const innocent = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(97)); console.log("ready"); setInterval(() => {}, 30000);'],
      { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const innocentExit = once(innocent, 'exit');
    try {
      await once(innocent.stdout!, 'data');

      // 2a. Active cleanup with override omitting startTime preserves attachProcess capturedStartTime and blocks signal.
      const hRecycledActive = await prepareSeededHome({ mode: 'ephemeral', ephemeralRootDir: ephRoot });
      hRecycledActive.attachProcess({
        pid: innocent.pid,
        pgid: innocent.pid,
        startTime: 'stale-before-wraparound',
        detached: process.platform !== 'win32',
        graceMs: 50,
      });
      await hRecycledActive.cleanup({
        pid: innocent.pid,
        pgid: innocent.pid,
        detached: process.platform !== 'win32',
        graceMs: 50,
      });

      // 2b. Exited-leader cleanup when PGID/PID has already been recycled to a live process.
      const hRecycledExited = await prepareSeededHome({ mode: 'ephemeral', ephemeralRootDir: ephRoot });
      hRecycledExited.attachProcess({
        pid: innocent.pid,
        pgid: innocent.pid,
        startTime: 'stale-before-wraparound',
        detached: process.platform !== 'win32',
        graceMs: 50,
      });
      await hRecycledExited.cleanup({
        pid: innocent.pid,
        pgid: innocent.pid,
        exited: true,
        graceMs: 50,
      });

      await new Promise<void>((resolve) => setTimeout(resolve, 140));
      assert.equal(isPidAlive(innocent.pid!), true, 'recycled PID must remain alive after graceMs');
      assert.equal(innocent.exitCode, null, 'recycled PID must not receive bare pre-check SIGTERM');
      assert.equal(innocent.signalCode, null, 'recycled PID must not receive SIGKILL');
    } finally {
      if (innocent.pid && isPidAlive(innocent.pid)) {
        if (process.platform !== 'win32') {
          try { process.kill(-innocent.pid, 'SIGKILL'); } catch {}
        }
        try { process.kill(innocent.pid, 'SIGKILL'); } catch {}
      }
      await Promise.allSettled([innocentExit]);
    }
  });

  it('stops upward probe at existing read-only LEAF_DATA_DIR (0500) and falls back cleanly to writable LEAF_EXECD_STATE_DIR or hashed bucket', async (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      t.skip('[PLATFORM_ONLY] POSIX non-root chmod 0o500 EACCES test requires non-root POSIX environment');
      return;
    }

    const base = tracker.mkTmp('leaf-ro-data-');
    const roDataDir = path.join(base, 'data-ro');
    const writableStateDir = path.join(base, 'state-rw');
    const roStateDir = path.join(base, 'state-ro');
    fs.mkdirSync(roDataDir);
    fs.mkdirSync(writableStateDir);
    await fsp.chmod(roDataDir, 0o500);

    try {
      // 1. Read-only LEAF_DATA_DIR (0500) without delegate-homes falls back to writable LEAF_EXECD_STATE_DIR
      const resolvedFallback = resolvePersistentDelegateHomeRoot({
        LEAF_DATA_DIR: roDataDir,
        LEAF_EXECD_STATE_DIR: writableStateDir,
      });
      assert.equal(resolvedFallback, path.join(fs.realpathSync.native(writableStateDir), 'delegate-homes'));
      await withPersistentHomeRootLock(resolvedFallback, async () => {});
      const handle = await prepareSeededHome({
        mode: 'persistent',
        persistentRootDir: resolvedFallback,
        slotId: 'agy-slot',
        actorId: 'del-ro-1',
        trackActiveLease: true,
      });
      await handle.cleanup();

      // 2. When ALL configured instance roots are read-only (and have no writable delegate-homes),
      //    falls back to a distinct instance-hashed tmpfs/temp bucket
      fs.mkdirSync(roStateDir);
      await fsp.chmod(roStateDir, 0o500);
      const hashedFallback = resolvePersistentDelegateHomeRoot({
        LEAF_DATA_DIR: roDataDir,
        LEAF_EXECD_STATE_DIR: roStateDir,
      });
      const uid = String(process.getuid!());
      assert.notEqual(hashedFallback, path.join(roDataDir, 'delegate-homes'));
      assert.notEqual(hashedFallback, path.join(roStateDir, 'delegate-homes'));
      assert.notEqual(hashedFallback, path.join('/dev/shm', `leaf-delegate-homes-${uid}`));
      assert.match(path.basename(hashedFallback), new RegExp(`^leaf-delegate-homes-${uid}-[0-9a-f]{16}$`));
      await withPersistentHomeRootLock(hashedFallback, async () => {});
      fs.rmSync(hashedFallback, { recursive: true, force: true });

      // 3. Pre-provisioned writable 0700 delegate-homes inside a 0500 LEAF_DATA_DIR is still honored
      await fsp.chmod(roDataDir, 0o700);
      const precreated = path.join(roDataDir, 'delegate-homes');
      fs.mkdirSync(precreated);
      await fsp.chmod(precreated, 0o700);
      await fsp.chmod(roDataDir, 0o500);
      const honoredPrecreated = resolvePersistentDelegateHomeRoot({
        LEAF_DATA_DIR: roDataDir,
        LEAF_EXECD_STATE_DIR: writableStateDir,
      });
      assert.equal(honoredPrecreated, fs.realpathSync.native(precreated));
      await withPersistentHomeRootLock(honoredPrecreated, async () => {});

      // 4. Dangling symlink at LEAF_DATA_DIR must not walk upward to writable parent and fail mkdir later
      const danglingDataDir = path.join(base, 'dangling-data');
      fs.symlinkSync(path.join(base, 'nonexistent-target'), danglingDataDir);
      const afterDangling = resolvePersistentDelegateHomeRoot({
        LEAF_DATA_DIR: danglingDataDir,
        LEAF_EXECD_STATE_DIR: writableStateDir,
      });
      assert.equal(afterDangling, path.join(fs.realpathSync.native(writableStateDir), 'delegate-homes'));
    } finally {
      await fsp.chmod(roDataDir, 0o700).catch(() => {});
      await fsp.chmod(roStateDir, 0o700).catch(() => {});
      await fsp.chmod(writableStateDir, 0o700).catch(() => {});
    }
  });

  it('runs slow non-credential directory seeding outside withSlotCredentialLock while preserving locked credential atomicity across concurrent workers', async () => {
    const base = tracker.mkTmp('leaf-seeder-slot-lock-split-');
    const seed = path.join(base, 'seed');
    const ephRoot = path.join(base, 'ephemeral');
    const dbPath = path.join(base, 'state.db');
    fs.mkdirSync(path.join(seed, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(seed, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.codex', 'auth.json'), '{"access_token":"tok-initial"}', { mode: 0o600 });
    fs.writeFileSync(path.join(seed, 'assets', 'large.txt'), 'non-credential-payload', 'utf8');

    // Verify concurrent non-credential reads overlap in parallel (NOT serialized behind the slot credential lock):
    // If Phase 1 were still inside withSlotCredentialLock, worker 2 could not enter readFile until worker 1 finished,
    // which would deadlock/time out the barrier!
    let inFlightNonCredReads = 0;
    let maxConcurrentNonCredReads = 0;
    const bothEntered = Promise.withResolvers<void>();
    const releaseBoth = Promise.withResolvers<void>();

    const parallelFsOps: SeedHomeFsOps = {
      readFile: (async (filePath: fs.PathLike, ...rest: unknown[]) => {
        if (String(filePath).endsWith('large.txt')) {
          inFlightNonCredReads += 1;
          if (inFlightNonCredReads > maxConcurrentNonCredReads) {
            maxConcurrentNonCredReads = inFlightNonCredReads;
          }
          if (inFlightNonCredReads >= 2) {
            bothEntered.resolve();
          }
          await Promise.race([
            releaseBoth.promise,
            new Promise<void>((resolve) => setTimeout(resolve, 1500)),
          ]);
          inFlightNonCredReads -= 1;
        }
        return (fsp.readFile as (...a: unknown[]) => Promise<Buffer>)(filePath, ...rest);
      }) as unknown as typeof fsp.readFile,
    };

    const p1 = prepareSeededHome({
      mode: 'ephemeral',
      seedHomeDir: seed,
      ephemeralRootDir: ephRoot,
      ephemeralPrefix: 'leaf-par-1',
      baseEnv: {},
      seedFsOps: parallelFsOps,
      ephemeralCredentials: {
        dbPath,
        slotId: 'codex-shared-slot',
        credentialSyncPaths: ['.codex/auth.json'],
      },
    });
    const p2 = prepareSeededHome({
      mode: 'ephemeral',
      seedHomeDir: seed,
      ephemeralRootDir: ephRoot,
      ephemeralPrefix: 'leaf-par-2',
      baseEnv: {},
      seedFsOps: parallelFsOps,
      ephemeralCredentials: {
        dbPath,
        slotId: 'codex-shared-slot',
        credentialSyncPaths: ['.codex/auth.json'],
      },
    });

    await Promise.race([
      bothEntered.promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('non-credential seeding serialized behind slot lock')), 1200)),
    ]);
    releaseBoth.resolve();

    const [h1, h2] = await Promise.all([p1, p2]);
    try {
      assert.equal(maxConcurrentNonCredReads, 2, 'non-credential files must copy concurrently outside slot credential lock');
      assert.equal(fs.readFileSync(path.join(h1.homeDir, '.codex', 'auth.json'), 'utf8'), '{"access_token":"tok-initial"}');
      assert.equal(fs.readFileSync(path.join(h2.homeDir, '.codex', 'auth.json'), 'utf8'), '{"access_token":"tok-initial"}');
      assert.equal(fs.readFileSync(path.join(h1.homeDir, 'assets', 'large.txt'), 'utf8'), 'non-credential-payload');
      assert.equal(fs.readFileSync(path.join(h2.homeDir, 'assets', 'large.txt'), 'utf8'), 'non-credential-payload');

      // Credential writeback from h1 still persists atomically under the slot lock.
      fs.writeFileSync(path.join(h1.homeDir, '.codex', 'auth.json'), '{"access_token":"tok-refreshed"}', { mode: 0o600 });
    } finally {
      await h1.cleanup();
      await h2.cleanup();
    }
    assert.equal(fs.readFileSync(path.join(seed, '.codex', 'auth.json'), 'utf8'), '{"access_token":"tok-refreshed"}');
  });
});

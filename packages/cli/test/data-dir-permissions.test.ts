import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { ensureLeafDataPermissions } from '../src/config.ts';
import { startLeafStack } from '../src/up.ts';
import { makeIsolatedHomeEnv } from './helpers/clean-ctx-env.ts';

function fixture(t: TestContext) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-perms-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const dataDir = path.join(parent, 'data');
  fs.mkdirSync(dataDir);
  fs.chmodSync(dataDir, 0o755);
  const env = makeIsolatedHomeEnv(parent, {
    LEAF_DATA_DIR: dataDir,
    LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
  });
  return { parent, dataDir, env };
}

function assertMode(file: string, mode: number) {
  assert.equal(fs.statSync(file).mode & 0o777, mode, file);
}

describe('leaf up POSIX data permissions', {
  skip: process.platform === 'win32' && '[PLATFORM_ONLY] POSIX file modes',
}, () => {
  for (const processModel of ['inline', 'multi'] as const) {
    it(`protects an existing LEAF_DATA_DIR and live SQLite files (${processModel})`, async (t) => {
      const { dataDir, env } = fixture(t);
      const stack = await startLeafStack({ processModel, gatewayPort: 0, runnerCount: 0 }, env);
      try {
        assertMode(dataDir, 0o700);
        for (const suffix of ['', '-wal', '-shm']) {
          assertMode(path.join(dataDir, 'state.db' + suffix), 0o600);
        }
        assertMode(path.join(dataDir, 'gateway-im-state.db'), 0o600);
        for (const suffix of ['-wal', '-shm']) {
          const sidecar = path.join(dataDir, 'gateway-im-state.db' + suffix);
          if (fs.existsSync(sidecar)) assertMode(sidecar, 0o600);
        }
      } finally {
        await stack.stop('TEST_CLEANUP');
      }
    });
  }

  it('leaves the data directory untouched when authentication preflight fails', async (t) => {
    const { dataDir, env } = fixture(t);
    await assert.rejects(
      startLeafStack({ gatewayPort: 0, runnerCount: 0 }, { ...env, LEAF_REQUIRE_AUTH: '1' }),
      { code: 'LEAF_SERVER_AUTH_REQUIRED' },
    );
    assertMode(dataDir, 0o755);
    assert.deepEqual(fs.readdirSync(dataDir), []);
  });

  it('repairs existing files beside a custom state DB without changing their contents or parent', (t) => {
    const { parent, dataDir } = fixture(t);
    const dbDir = path.join(parent, 'storage');
    fs.mkdirSync(dbDir);
    fs.chmodSync(dbDir, 0o751);
    const stateDbPath = path.join(dbDir, 'custom.db');
    const files = [stateDbPath, path.join(dbDir, 'gateway-im-state.db')]
      .flatMap(db => [db, db + '-wal', db + '-shm']);
    for (const file of files) {
      fs.writeFileSync(file, 'existing data');
      fs.chmodSync(file, 0o644);
    }
    ensureLeafDataPermissions({ dataDir, stateDbPath });
    assertMode(dataDir, 0o700);
    assertMode(dbDir, 0o751);
    for (const file of files) {
      assertMode(file, 0o600);
      assert.equal(fs.readFileSync(file, 'utf8'), 'existing data');
    }
  });

  it('preserves shared temp roots even through aliases and leaves absent sidecars to SQLite', (t) => {
    const { parent, dataDir } = fixture(t);
    t.mock.method(os, 'tmpdir', () => dataDir);
    const alias = path.join(parent, 'alias');
    fs.symlinkSync(dataDir, alias);
    const stateDbPath = path.join(alias, 'state.db');
    ensureLeafDataPermissions({ dataDir: alias, stateDbPath });
    assertMode(dataDir, 0o755);
    assertMode(stateDbPath, 0o600);
    assert.deepEqual(fs.readdirSync(dataDir).sort(), ['gateway-im-state.db', 'state.db']);
  });

  it('rejects linked SQLite files without changing their targets', (t) => {
    const { parent, dataDir } = fixture(t);
    const target = path.join(parent, 'unrelated');
    fs.writeFileSync(target, 'preserve');
    fs.chmodSync(target, 0o644);
    const stateDbPath = path.join(dataDir, 'state.db');
    fs.symlinkSync(target, stateDbPath);
    assert.throws(() => ensureLeafDataPermissions({ dataDir, stateDbPath }), { code: 'ELOOP' });
    fs.unlinkSync(stateDbPath);
    fs.linkSync(target, stateDbPath + '-wal');
    assert.throws(() => ensureLeafDataPermissions({ dataDir, stateDbPath }), /private SQLite file/);
    assertMode(target, 0o644);
  });
});

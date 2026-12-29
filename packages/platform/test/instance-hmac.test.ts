import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PrivateFileError } from '../src/fs-atomic-private.ts';
import { readInstanceRootTokenSecret } from '../src/index.ts';
import {
  ensureStrictHmacSecretFileSync,
  provisionInstanceHmacSecrets,
  resolveInstanceRootTokenSecretPath,
} from '../src/instance-hmac.ts';
import { useTempDirs } from './helpers/tmp.ts';

const workerArg = '--instance-hmac-worker';
type Reply = ReturnType<typeof ensureStrictHmacSecretFileSync> | { error: string };

if (process.argv[2] === workerArg) {
  process.on('message', (filePath: string) => {
    try {
      process.send!(ensureStrictHmacSecretFileSync(filePath));
    } catch (err) {
      process.send!({ error: err instanceof PrivateFileError ? err.code : String(err) });
    }
  });
  process.send!('ready');
} else {
  describe('readInstanceRootTokenSecret detailed status classification', () => {
    it('distinguishes missing (ENOENT), ok, permission_denied (EACCES), and invalid (insecure/symlink/empty) secret files', (t) => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-root-token-plat-'));
      t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

      // 1. Fresh uninitialized dataDir -> missing
      const freshDir = path.join(tmpRoot, 'fresh');
      assert.equal(readInstanceRootTokenSecret(freshDir), null);
      assert.deepEqual(readInstanceRootTokenSecret(freshDir, { detailed: true }), {
        status: 'missing',
        filePath: resolveInstanceRootTokenSecretPath(freshDir),
      });

      // 2. Provisioned 0600 secret -> ok
      const provisioned = provisionInstanceHmacSecrets(freshDir, {});
      assert.ok(provisioned.LEAF_ROOT_TOKEN_SECRET);
      assert.equal(readInstanceRootTokenSecret(freshDir), provisioned.LEAF_ROOT_TOKEN_SECRET);
      assert.deepEqual(readInstanceRootTokenSecret(freshDir, { detailed: true }), {
        status: 'ok',
        secret: provisioned.LEAF_ROOT_TOKEN_SECRET,
        filePath: resolveInstanceRootTokenSecretPath(freshDir),
      });

      // 3. Cross-UID / unreadable permission_denied (POSIX non-root)
      const secretPath = resolveInstanceRootTokenSecretPath(freshDir);
      const runDir = path.dirname(secretPath);
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        fs.chmodSync(secretPath, 0o000);
        try {
          assert.equal(readInstanceRootTokenSecret(freshDir), null);
          const deniedFile = readInstanceRootTokenSecret(freshDir, { detailed: true });
          assert.equal(deniedFile.status, 'permission_denied');
          if (deniedFile.status === 'permission_denied') {
            assert.equal(deniedFile.errnoCode, 'EACCES');
            assert.equal(deniedFile.filePath, secretPath);
          }
        } finally {
          fs.chmodSync(secretPath, 0o600);
        }

        fs.chmodSync(runDir, 0o000);
        try {
          assert.equal(readInstanceRootTokenSecret(freshDir), null);
          const deniedDir = readInstanceRootTokenSecret(freshDir, { detailed: true });
          assert.equal(deniedDir.status, 'permission_denied');
          if (deniedDir.status === 'permission_denied') {
            assert.equal(deniedDir.errnoCode, 'EACCES');
            assert.equal(deniedDir.filePath, secretPath);
          }
        } finally {
          fs.chmodSync(runDir, 0o700);
        }
      }

      // 4. Insecure 0644 permissions -> invalid (fail-closed)
      if (process.platform !== 'win32') {
        fs.chmodSync(secretPath, 0o644);
        try {
          assert.equal(readInstanceRootTokenSecret(freshDir), null);
          assert.deepEqual(readInstanceRootTokenSecret(freshDir, { detailed: true }), {
            status: 'invalid',
            filePath: secretPath,
            reason: 'insecure_permissions',
          });
        } finally {
          fs.chmodSync(secretPath, 0o600);
        }
      }

      // 5. Symlink -> invalid (fail-closed)
      const symDir = path.join(tmpRoot, 'sym');
      fs.mkdirSync(path.join(symDir, 'run'), { recursive: true, mode: 0o700 });
      const symPath = resolveInstanceRootTokenSecretPath(symDir);
      fs.symlinkSync(secretPath, symPath);
      assert.equal(readInstanceRootTokenSecret(symDir), null);
      assert.deepEqual(readInstanceRootTokenSecret(symDir, { detailed: true }), {
        status: 'invalid',
        filePath: symPath,
        reason: 'symlink_forbidden',
      });

      // 6. Empty file -> invalid (fail-closed)
      fs.unlinkSync(symPath);
      fs.writeFileSync(symPath, '', { mode: 0o600 });
      assert.equal(readInstanceRootTokenSecret(symDir), null);
      assert.deepEqual(readInstanceRootTokenSecret(symDir, { detailed: true }), {
        status: 'invalid',
        filePath: symPath,
        reason: 'empty',
      });
    });
  });

  describe('concurrent instance HMAC provisioning', () => {
    const { makeTempDir } = useTempDirs('leaf-instance-hmac-');

    it('publishes exactly one secret per file across synchronized processes', { timeout: 60_000 }, async (t) => {
      const base = makeTempDir();
      const workers = Array.from({ length: 52 }, () => {
        const child = fork(import.meta.filename, [workerArg], {
          cwd: base,
          execArgv: ['--v8-pool-size=1'],
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: base,
            TMPDIR: base,
            TMP: base,
            TEMP: base,
            UV_THREADPOOL_SIZE: '1',
          },
        });
        const messages = on(child, 'message', { close: ['exit'], signal: t.signal });
        const exited = child.pid && new Promise<void>((resolve) => child.once('exit', () => resolve()));
        const receive = async () => {
          const next = await messages.next();
          assert.ok(!next.done, `worker ${child.pid} exited before replying`);
          return next.value[0];
        };
        return { child, receive, exited };
      });

      try {
        // Wait for every import to finish, then release a fresh barrier for each file.
        const receiveAll = () => Promise.all(workers.map((worker) => worker.receive()));
        for (const ready of await receiveAll()) assert.equal(ready, 'ready');
        for (let round = 0; round < 5; round++) {
          const dir = path.join(base, String(round));
          const file = resolveInstanceRootTokenSecretPath(dir);
          for (const { child } of workers) child.send(file);
          const replies: Reply[] = await receiveAll();
          const stored = fs.readFileSync(file, 'utf8');
          assert.match(stored, /^[0-9a-f]{64}\n$/);
          const label = `round ${round}, ${path.basename(file)}`;
          const results = replies.map((reply) => {
            if ('error' in reply) assert.fail(`${label}: ${reply.error}`);
            return reply;
          });
          const mismatches = results.filter(({ secret }) => `${secret}\n` !== stored);
          assert.equal(mismatches.length, 0, `${label} diverged`);
          assert.equal(results.filter(({ created }) => created).length, 1, label);
          if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
          const run = path.join(dir, 'run');
          if (process.platform !== 'win32') assert.equal(fs.statSync(run).mode & 0o777, 0o700);
          assert.deepEqual(fs.readdirSync(run), ['root-token.secret']);
        }
      } finally {
        for (const { child } of workers) if (child.connected) child.disconnect();
        await Promise.all(workers.map(({ exited }) => exited));
      }
    });

    it('reuses an existing root token secret without rewriting it', () => {
      const dir = makeTempDir();
      const root = resolveInstanceRootTokenSecretPath(dir);
      fs.mkdirSync(path.dirname(root), { mode: 0o700 });
      fs.writeFileSync(root, 'existing-root-token', { mode: 0o600 });

      const provisioned = provisionInstanceHmacSecrets(dir, {});
      assert.equal(provisioned.LEAF_ROOT_TOKEN_SECRET, 'existing-root-token');
      assert.equal(fs.readFileSync(root, 'utf8'), 'existing-root-token');
      assert.deepEqual(fs.readdirSync(path.dirname(root)), ['root-token.secret']);
    });

    it('rejects unsafe secret files and symlinked run directories', {
      skip: process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX modes and link semantics',
    }, () => {
      const dir = makeTempDir();
      const root = resolveInstanceRootTokenSecretPath(dir);
      const run = path.dirname(root);
      const target = path.join(dir, 'target');
      fs.writeFileSync(target, 'unchanged', { mode: 0o600 });
      const check = (code: string) =>
        assert.throws(
          () => provisionInstanceHmacSecrets(dir, {}),
          (err: unknown) => err instanceof PrivateFileError && err.code === code,
        );

      const other = makeTempDir();
      fs.symlinkSync(other, run);
      check('PARENT_INVALID');
      assert.deepEqual(fs.readdirSync(other), []);
      fs.unlinkSync(run);
      fs.mkdirSync(run, { mode: 0o700 });
      fs.symlinkSync(target, root);
      check('SYMLINK');
      fs.unlinkSync(root);
      fs.linkSync(target, root);
      check('HARDLINK');
      fs.unlinkSync(root);
      fs.writeFileSync(root, 'insecure');
      fs.chmodSync(root, 0o644);
      check('INSECURE_MODE');
      assert.equal(fs.readFileSync(root, 'utf8'), 'insecure');
      assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
      assert.deepEqual(fs.readdirSync(run), ['root-token.secret']);
    });
  });
}

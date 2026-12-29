import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  recordUnconfirmedSpendLedger,
  resolveUnconfirmedSpendLedgerDbEpoch,
  resolveUnconfirmedSpendLedgerPath,
} from '../src/unconfirmed-spend-ledger.ts';

function write(dbPath: string, fsyncSync?: typeof fs.fsyncSync) {
  return recordUnconfirmedSpendLedger(dbPath, {
    source: 'api', actorId: 'worker', sessionId: 'session', turnId: 'turn',
    totalCostCents: 3, spendItems: [{ accountingId: 'acct', kind: 'main', costCents: 3 }],
    error: 'offline',
  }, { fsHooks: { fsyncSync } });
}

test('fallback reuses a reader while observing WAL rotations and explicit epochs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-epoch-'));
  const file = path.join(root, 'state.db');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    resolveUnconfirmedSpendLedgerDbEpoch(path.join(root, 'missing.db'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE kernel_meta(key TEXT PRIMARY KEY, val TEXT, updated_at INTEGER);
    INSERT INTO kernel_meta VALUES ('db_epoch', 'first', 1)`);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const first = write(file);
  db.exec("UPDATE kernel_meta SET val = 'second', updated_at = 2");
  const second = write(file);
  assert.equal(JSON.parse(fs.readFileSync(first.filePath, 'utf8')).dbEpoch, 'first');
  assert.equal(JSON.parse(fs.readFileSync(second.filePath, 'utf8')).dbEpoch, 'second');
  const reads = prepare.mock.calls.filter(call => String(call.arguments[0]).includes('db_epoch'));
  assert.equal(reads.length, 2);
  assert.equal(reads[0]!.this, reads[1]!.this);
  assert.equal(resolveUnconfirmedSpendLedgerDbEpoch({ dbPath: file, dbEpoch: 'explicit' }), 'explicit');
});

test('a replaced database at the same path invalidates the reader even with a legacy schema',
  { skip: process.platform === 'win32' }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-replace-'));
    t.after(() => {
      resolveUnconfirmedSpendLedgerDbEpoch(path.join(root, 'missing.db'));
      fs.rmSync(root, { recursive: true, force: true });
    });
    const file = path.join(root, 'state.db');
    for (const epoch of ['first', 'second']) {
      const replacement = path.join(root, 'new.db');
      const db = new DatabaseSync(replacement);
      db.exec('CREATE TABLE kernel_meta(key TEXT PRIMARY KEY, val TEXT)');
      db.prepare("INSERT INTO kernel_meta VALUES ('db_epoch', ?)").run(epoch);
      db.close();
      fs.renameSync(replacement, file);
      assert.equal(resolveUnconfirmedSpendLedgerDbEpoch(file), epoch);
    }
  });

test('fallback reuses only a synced parent, syncing every record and failing closed on directory replacement',
  { skip: process.platform === 'win32' }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-fsync-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'state.db');
    const ledger = resolveUnconfirmedSpendLedgerPath(file);
    const synced: string[] = [];
    const sync = (fd: number) => {
      const stat = fs.fstatSync(fd);
      synced.push(stat.isFile() ? 'file' : stat.ino === fs.statSync(root).ino ? 'parent' : 'ledger');
      fs.fsyncSync(fd);
    };
    assert.equal(write(file, sync).persisted, true);
    assert.equal(write(file, sync).persisted, true);
    assert.deepEqual(synced, ['parent', 'file', 'ledger', 'file', 'ledger']);

    fs.renameSync(ledger, path.join(root, 'prior'));
    fs.mkdirSync(ledger);
    const failed = write(file, fd => {
      assert.equal(fs.fstatSync(fd).ino, fs.statSync(root).ino);
      throw Object.assign(new Error('parent sync failed'), { code: 'EIO' });
    });
    assert.equal(failed.persisted, false);
    assert.match(failed.error!, /parent sync failed/);
    assert.equal(write(file, sync).persisted, true);
    assert.deepEqual(synced.slice(-3), ['parent', 'file', 'ledger']);
  });

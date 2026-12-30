import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it, test } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { restoreWorkspaceInTx } from '../../kernel/src/store/workspace-restore.ts';
import { reconcileWorkspaceStaging } from '../../kernel/src/store/workspace-staging.ts';
import { ProviderHttpError, runTurnLoop } from '../../runner/src/index.ts';
import { GatewayServer, type KernelWriteBridge } from '../src/index.ts';
import { DEFAULT_HISTORY_RPC_TIMEOUT_MS, UnixKernelBridge } from '../src/kernel-bridge.ts';
import { handleWorkspaceHistory } from '../src/routes/workspace-history.ts';
import { waitFor } from './helpers/async.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';
import { postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("History import/reset RPC timeouts and restore spool protection", () => {
  function filePayload(data: string | Buffer) {
    const buf = Buffer.from(data);
    return {
      size: buf.length,
      base64: buf.toString('base64'),
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  }

  describe('Gateway history regressions (F-02 long history RPC timeout, spool protection & dbEpoch reconciliation; F-04 export stream idle watchdog)', () => {
    it('F-02a: UnixKernelBridge isolates restoreHistory/resetHistory/deleteHistory on a long-timeout historyClient without starving regular RPC timeoutMs', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5211-bridge-timeout-'));
      const sockPath = path.join(dir, 'mock-kernel.sock');

      // Mock Kernel UDS server that responds after 90ms to every RPC line
      const mockUds = net.createServer((socket) => {
        socket.setEncoding('utf8');
        let buf = '';
        socket.on('data', (chunk: string) => {
          buf += chunk;
          let idx = buf.indexOf('\n');
          while (idx !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            idx = buf.indexOf('\n');
            if (!line) continue;
            const req = JSON.parse(line) as { id: string; op: string };
            setTimeout(() => {
              if (socket.destroyed) return;
              const data =
                req.op === 'history.restore' || req.op === 'history.reset'
                  ? { issues: 3, messages: 9 }
                  : req.op === 'history.delete'
                    ? true
                    : { issue: { id: 'I1' }, syncSeq: 1 };
              socket.write(`${JSON.stringify({ id: req.id, ok: true, data })}\n`);
            }, 90);
          }
        });
      });
      await new Promise<void>((resolve) => mockUds.listen(sockPath, resolve));

      const bridge = new UnixKernelBridge(
        sockPath,
        { LEAF_HISTORY_RPC_TIMEOUT_MS: '5000' },
        { timeoutMs: 35 },
      );
      try {
        assert.equal(DEFAULT_HISTORY_RPC_TIMEOUT_MS, 15 * 60_000);

        // Regular RPC client enforces its short 35ms timeout against 90ms response
        await assert.rejects(
          bridge.createIssue({ title: 'Should hit 35ms regular timeout' }),
          /timed out after 35ms/i,
        );

        // All 3 history ops route over dedicated 5000ms historyClient and succeed cleanly!
        const restored = await bridge.restoreHistory({ workspace: path.join(dir, 'state.db'), token: randomUUID() });
        assert.deepEqual(restored, { issues: 3, messages: 9 });
        const reset = await bridge.resetHistory({ workspace: path.join(dir, 'state.db'), confirm: true });
        assert.deepEqual(reset, { issues: 3, messages: 9 });
        const deleted = await bridge.deleteHistory({
          kind: 'issue',
          key: 'I1',
          confirm: true,
          workspace: path.join(dir, 'state.db'),
        });
        assert.equal(deleted, true);
      } finally {
        await bridge.close();
        await new Promise<void>((resolve) => mockUds.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('F-02b: POST /api/workspace/import recovers immediately when RPC times out right after Kernel committed db_epoch (zero split-brain)', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5211-import-immediate-epoch-'));
      const stateDbPath = path.join(dir, 'state.db');
      const socketPath = path.join(dir, 'kernel.sock');
      const workDir = path.join(dir, 'work');
      fs.mkdirSync(workDir, { recursive: true });

      const db = openKernelDb(stateDbPath);
      db.raw
        .prepare("INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('root', 'root', 'root', ?, 1)")
        .run(workDir);
      const epochBefore = (
        db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get() as { val: string }
      ).val;

      // Bridge commits the restore in Kernel DB, then throws an ambiguous RPC timeout error!
      const customBridge = createStubKernelBridge({
        restoreHistory: async (target: Parameters<NonNullable<KernelWriteBridge['restoreHistory']>>[0]) => {
          const errs = reconcileWorkspaceStaging(db, 'restore', target.token);
          assert.deepEqual(errs, []);
          let undo: (() => void) | undefined;
          const outcome = db.inTransaction(() =>
            restoreWorkspaceInTx(db, target, (fn) => {
              undo = fn;
            }),
          );
          void undo;
          outcome.publish?.();
          throw new Error('Kernel RPC "history.restore" timed out after 30000ms');
        },
      });

      const gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath,
        socketPath,
        tracesDir: path.join(dir, 'traces'),
        uploadsDir: path.join(dir, 'uploads'),
        attachmentsDir: path.join(dir, 'attachments'),
        requireAuth: false,
        authPassphrase: '',
        bridge: customBridge,
      });
      const observedEpochs: string[] = [];
      const origOnEpoch = gateway.outbound.onWorkspaceEpochChange.bind(gateway.outbound);
      gateway.outbound.onWorkspaceEpochChange = (ep: string) => {
        observedEpochs.push(ep);
        origOnEpoch(ep);
      };

      const { url } = await gateway.start();
      try {
        const backupPayload = JSON.stringify({
          version: 3,
          exportedAt: new Date().toISOString(),
          attachmentsComplete: true,
          issues: [
            {
              id: 'I1',
              num: 1,
              title: 'Recovered across RPC timeout',
              body: '![[deliverables/I1/doc.md]]',
              status: 'doing',
              priority: 1,
              created_by: 'root',
              created_at: 10,
              updated_at: 10,
            },
          ],
          closeEvents: [],
          dependencies: [],
          inbox: [],
          messages: [],
          memories: [],
          deliverables: [],
          reportFiles: [{ path: 'deliverables/I1/doc.md', ...filePayload('# Restored Doc\n') }],
          attachments: [],
        });

        const res = await fetch(`${url}/api/workspace/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: backupPayload,
        });
        const body = (await res.json()) as { ok: boolean; dbEpoch: string; issues: number; files: number };

        assert.equal(
          res.status,
          200,
          `expected 200 OK via live db_epoch reconciliation, got ${res.status}: ${JSON.stringify(body)}`,
        );
        assert.equal(body.ok, true);
        assert.notEqual(body.dbEpoch, epochBefore);
        assert.equal(body.issues, 1);
        assert.equal(body.files, 1);
        assert.deepEqual(observedEpochs, [body.dbEpoch]);
        assert.equal(fs.readFileSync(path.join(workDir, 'deliverables', 'I1', 'doc.md'), 'utf8'), '# Restored Doc\n');
      } finally {
        await gateway.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('F-02c: protects in-flight .restore-<token> spool with .abandoned sentinel on RPC timeout and reconciles late Kernel commit via watcher', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5211-import-late-epoch-'));
      const stateDbPath = path.join(dir, 'state.db');
      const socketPath = path.join(dir, 'kernel.sock');
      const workDir = path.join(dir, 'work');
      fs.mkdirSync(workDir, { recursive: true });

      const db = openKernelDb(stateDbPath);
      db.raw
        .prepare("INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('root', 'root', 'root', ?, 1)")
        .run(workDir);
      const epochBefore = (
        db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get() as { val: string }
      ).val;

      let lateCommitDone: Promise<void> | null = null;
      let capturedSpoolDir = '';
      const customBridge = createStubKernelBridge({
        restoreHistory: async (target: Parameters<NonNullable<KernelWriteBridge['restoreHistory']>>[0]) => {
          capturedSpoolDir = path.join(dir, `.restore-${target.token}`);
          // Simulate client RPC timeout BEFORE Kernel finishes reading spool files!
          lateCommitDone = (async () => {
            await new Promise((r) => setTimeout(r, 80));
            // Spool dir MUST still exist with .abandoned sentinel so Kernel does not hit ENOENT!
            assert.equal(fs.existsSync(capturedSpoolDir), true, 'spool dir must not be prematurely deleted on timeout');
            assert.equal(fs.existsSync(path.join(capturedSpoolDir, '.abandoned')), true);
            let undo: (() => void) | undefined;
            const outcome = db.inTransaction(() =>
              restoreWorkspaceInTx(db, target, (fn) => {
                undo = fn;
              }),
            );
            void undo;
            outcome.publish?.();
          })();
          throw new Error('Kernel RPC "history.restore" timed out after 30000ms');
        },
      });

      const gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath,
        socketPath,
        tracesDir: path.join(dir, 'traces'),
        uploadsDir: path.join(dir, 'uploads'),
        attachmentsDir: path.join(dir, 'attachments'),
        requireAuth: false,
        authPassphrase: '',
        bridge: customBridge,
      });
      const observedEpochs: string[] = [];
      const origOnEpoch = gateway.outbound.onWorkspaceEpochChange.bind(gateway.outbound);
      gateway.outbound.onWorkspaceEpochChange = (ep: string) => {
        observedEpochs.push(ep);
        origOnEpoch(ep);
      };

      const { url } = await gateway.start();
      try {
        const backupPayload = JSON.stringify({
          version: 3,
          exportedAt: new Date().toISOString(),
          attachmentsComplete: true,
          issues: [
            {
              id: 'I1',
              num: 1,
              title: 'Late commit after timeout',
              body: '![[deliverables/I1/late.md]]',
              status: 'doing',
              priority: 1,
              created_by: 'root',
              created_at: 10,
              updated_at: 10,
            },
          ],
          closeEvents: [],
          dependencies: [],
          inbox: [],
          messages: [],
          memories: [],
          deliverables: [],
          reportFiles: [{ path: 'deliverables/I1/late.md', ...filePayload('# Late Commit Payload\n') }],
          attachments: [],
        });

        const res = await fetch(`${url}/api/workspace/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: backupPayload,
        });
        assert.equal(res.status, 400);
        assert.ok(lateCommitDone);
        await lateCommitDone;

        // Kernel publish() must have cleaned up the .abandoned spool directory, and Gateway's watcher must reconcile dbEpoch!
        assert.equal(fs.existsSync(capturedSpoolDir), false, 'Kernel publish() must clean up .abandoned spool dir');
        assert.equal(
          fs.readFileSync(path.join(workDir, 'deliverables', 'I1', 'late.md'), 'utf8'),
          '# Late Commit Payload\n',
        );
        await waitFor(() => observedEpochs.length >= 1, 3000);
        const liveEpoch = (
          db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get() as { val: string }
        ).val;
        assert.notEqual(liveEpoch, epochBefore);
        assert.equal(observedEpochs[0], liveEpoch);
      } finally {
        await gateway.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('F-04: aborts backpressured /api/workspace/export stream after LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS and releases WAL snapshot & export lock', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5211-export-idle-timeout-'));
      const stateDbPath = path.join(dir, 'state.db');
      const socketPath = path.join(dir, 'kernel.sock');
      const db = openKernelDb(stateDbPath, { walAutoCheckpoint: 0 });

      // Seed >256 KiB of pinned notes in messages_meta so exportWorkspace yields multiple 64 KiB chunks inside its BEGIN read transaction
      db.raw.exec(`
        WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<96)
        INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
        SELECT 'm'||i, 'root', 'system', 'note', printf('%04096d', i), 1, '{"systemPin":true,"scope":"global","topic":"bulk"}' FROM n;
      `);

      const kernel = new KernelServer(db, {
        socketPath,
        tracesDir: path.join(dir, 'traces'),
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
        disableTimers: true,
      });
      await kernel.start();
      const gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath,
        socketPath,
        tracesDir: path.join(dir, 'traces'),
        requireAuth: false,
        authPassphrase: '',
        shutdownDrainTimeoutMs: 50,
        env: { ...process.env, LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS: '80' },
      });
      const { url } = await gateway.start();
      try {
        // Backpressured writable ServerResponse double (highWaterMark=16, never read) stalls after chunk 1 while BEGIN is open!
        let wroteFirstChunk = false;
        const stalledRes = new PassThrough({ highWaterMark: 16 }) as unknown as http.ServerResponse & PassThrough;
        const headers = new Map<string, string>();
        stalledRes.headersSent = false;
        stalledRes.setHeader = ((k: string, v: string) => {
          headers.set(k.toLowerCase(), String(v));
          return stalledRes;
        }) as typeof stalledRes.setHeader;
        stalledRes.writeHead = ((statusCode: number) => {
          stalledRes.statusCode = statusCode;
          stalledRes.headersSent = true;
          return stalledRes;
        }) as typeof stalledRes.writeHead;
        const origWrite = stalledRes.write.bind(stalledRes);
        stalledRes.write = ((chunk: unknown, ...rest: unknown[]) => {
          stalledRes.headersSent = true;
          wroteFirstChunk = true;
          return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof stalledRes.write;

        const exportPromise = handleWorkspaceHistory({
          ctx: {
            config: gateway.config,
            store: gateway.store,
            bridge: gateway.bridge,
            auth: gateway.auth,
            env: { LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS: '80' },
          } as never,
          req: {
            headers: { host: '127.0.0.1' },
            socket: { remoteAddress: '127.0.0.1' },
          } as unknown as http.IncomingMessage,
          res: stalledRes,
          pathname: '/api/workspace/export',
          method: 'GET',
          url: new URL('http://127.0.0.1/api/workspace/export'),
        });

        // Wait until chunk 1 has been written and the export is suspended mid-stream on backpressure
        await waitFor(() => wroteFirstChunk, 2000);
        db.raw
          .prepare(
            `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'root', 'system', 'note', 'after', 2, '{"systemPin":true,"scope":"global","topic":"post","content":"after"}')`,
          )
          .run(`m-after-${randomUUID()}`);
        assert.equal(
          db.checkpoint('TRUNCATE').busy,
          0,
          'I5323: spooled export releases SQLite read tx before streaming so stalled consumers never pin WAL',
        );
        const busyHead = await fetch(`${url}/api/workspace/export`, { method: 'HEAD' });
        assert.equal(busyHead.status, 429, 'stalled export still holds backupInProgress lock until idle watchdog fires');

        // Idle watchdog (80ms) aborts pipeline, cleans up export spool, destroys res, and clears backupInProgress!
        const handled = await exportPromise;
        assert.equal(handled, true);
        assert.equal(stalledRes.destroyed, true);

        const cpAfter = db.checkpoint('TRUNCATE');
        assert.equal(cpAfter.busy, 0, 'WAL TRUNCATE must succeed immediately once idle watchdog aborts stalled export');

        const nextHead = await fetch(`${url}/api/workspace/export`, { method: 'HEAD' });
        assert.equal(nextHead.status, 200, 'backupInProgress lock must be released after idle timeout');
      } finally {
        await gateway.close();
        await kernel.close();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe("Workspace-history epoch reconciliation wiring", () => {
  function filePayload(data: string | Buffer) {
    const buf = Buffer.from(data);
    return {
      size: buf.length,
      base64: buf.toString('base64'),
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  }

  async function fetchJson(
    url: string,
    init?: RequestInit,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(url, init);
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  describe('workspace-history epoch reconciliation wires node-turn-dispatcher & deliverables-page cleanup', () => {
    it('clears persisted deliverable page-state and invokes nodeTurnDispatcher.onWorkspaceEpochChange across reset and import', async (t) => {
      const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i5228-ws-epoch-'));
      const workDir = path.join(tmpDir, 'work');
      const htmlPath = path.join(workDir, 'deliverables', 'I1', 'form.html');
      fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
      fs.writeFileSync(htmlPath, '<!doctype html><html><body>Form</body></html>', 'utf8');

      const stateDbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const uploadsDir = path.join(tmpDir, 'uploads');
      const attachmentsDir = path.join(tmpDir, 'attachments');
      const socketPath = path.join(tmpDir, 'kernel.sock');
      const settingsPath = path.join(tmpDir, 'settings.json');

      const kdb = openKernelDb(stateDbPath);
      kdb.raw
        .prepare("INSERT OR REPLACE INTO actors(id, kind, name, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', ?, 1)")
        .run(workDir);
      const kernel = new KernelServer(kdb, { socketPath, tracesDir });
      await kernel.start();

      const gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath,
        tracesDir,
        uploadsDir,
        attachmentsDir,
        socketPath,
        settingsPath,
        workFileRoots: [workDir],
        requireAuth: false,
        authPassphrase: '',
      });

      const dispatcherEpochs: Array<string | null | undefined> = [];
      const origDispatcherEpoch = gateway.nodeTurnDispatcher.onWorkspaceEpochChange.bind(gateway.nodeTurnDispatcher);
      gateway.nodeTurnDispatcher.onWorkspaceEpochChange = (ep, opts) => {
        dispatcherEpochs.push(ep);
        origDispatcherEpoch(ep, opts);
      };

      const started = await gateway.start();
      t.after(async () => {
        await gateway.close();
        await kernel.close();
        kdb.close();
        await fsp.rm(tmpDir, { recursive: true, force: true });
      });

      const csrfHeaders = { Origin: started.url, 'Content-Type': 'application/json' };
      const encHtml = encodeURIComponent(htmlPath);
      const pageStateDir = path.join(path.dirname(settingsPath), 'page-state');

      // 1. Write deliverable page-state before workspace reset and advance dispatcher syncCursor
      const putBeforeReset = await fetchJson(`${started.url}/api/deliverables/${encHtml}/1/page/state`, {
        method: 'PUT',
        headers: csrfHeaders,
        body: JSON.stringify({ part: 'fields', state: { note: 'stale-before-reset' } }),
      });
      assert.equal(putBeforeReset.status, 200);
      assert.ok(fs.readdirSync(pageStateDir).some((f) => f.endsWith('.json')));
      (gateway.nodeTurnDispatcher as unknown as { syncCursor: number }).syncCursor = 999;

      // 2. POST /api/workspace/reset?confirm=true -> must invoke nodeTurnDispatcher.onWorkspaceEpochChange & clear page-state
      const resetRes = await fetchJson(`${started.url}/api/workspace/reset?confirm=true`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(resetRes.status, 200, `reset failed: ${JSON.stringify(resetRes.body)}`);
      const resetEpoch = String(resetRes.body.dbEpoch);
      assert.ok(resetEpoch.length > 0);
      assert.deepEqual(dispatcherEpochs, [resetEpoch]);
      assert.equal((gateway.nodeTurnDispatcher as unknown as { syncCursor: number }).syncCursor, 0);
      assert.deepEqual(
        fs.readdirSync(pageStateDir).filter((f) => f.endsWith('.json')),
        [],
        'workspace reset must purge persisted deliverable page-state files on disk',
      );

      // 3. Re-create deliverable & write new page-state before workspace import, then run POST /api/workspace/import
      fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
      fs.writeFileSync(htmlPath, '<!doctype html><html><body>Form2</body></html>', 'utf8');
      const putBeforeImport = await fetchJson(`${started.url}/api/deliverables/${encHtml}/1/page/state`, {
        method: 'PUT',
        headers: csrfHeaders,
        body: JSON.stringify({ part: 'page', state: { tab: 'pre-import' } }),
      });
      assert.equal(putBeforeImport.status, 200);
      assert.ok(fs.readdirSync(pageStateDir).some((f) => f.endsWith('.json')));
      // Clear deliverable file so import into clean workspace has no file collision
      fs.rmSync(path.join(workDir, 'deliverables'), { recursive: true, force: true });
      (gateway.nodeTurnDispatcher as unknown as { syncCursor: number }).syncCursor = 777;

      const backupPayload = JSON.stringify({
        version: 3,
        exportedAt: new Date().toISOString(),
        attachmentsComplete: true,
        issues: [
          {
            id: 'I1',
            num: 1,
            title: 'Imported issue',
            body: '![[deliverables/I1/imported.md]]',
            status: 'doing',
            priority: 1,
            created_by: 'agent1',
            created_at: 10,
            updated_at: 10,
          },
        ],
        closeEvents: [],
        dependencies: [],
        inbox: [],
        messages: [],
        memories: [],
        deliverables: [],
        reportFiles: [{ path: 'deliverables/I1/imported.md', ...filePayload('# Imported\n') }],
        attachments: [],
      });

      const importRes = await fetchJson(`${started.url}/api/workspace/import`, {
        method: 'POST',
        headers: csrfHeaders,
        body: backupPayload,
      });
      assert.equal(importRes.status, 200, `import failed: ${JSON.stringify(importRes.body)}`);
      const importEpoch = String(importRes.body.dbEpoch);
      assert.notEqual(importEpoch, resetEpoch);
      assert.deepEqual(dispatcherEpochs, [resetEpoch, importEpoch]);
      assert.equal(
        (gateway.nodeTurnDispatcher as unknown as { lastDbEpoch: string | null }).lastDbEpoch,
        importEpoch,
      );
      assert.deepEqual(
        fs.readdirSync(pageStateDir).filter((f) => f.endsWith('.json')),
        [],
        'workspace import must purge persisted deliverable page-state files from prior epoch',
      );
    });
  });
});

describe("Scheduler quarantine clearing on workspace reset and history restore", () => {
  function emptyWorkspaceBackup(): Record<string, unknown> {
    return {
      version: 3,
      exportedAt: new Date().toISOString(),
      issues: [],
      closeEvents: [],
      dependencies: [],
      inbox: [],
      messages: [],
      memories: [],
      actors: [],
      ownerRequests: [],
      ownerIssueState: [],
      deliverables: [],
      reportFiles: [],
      attachments: [],
      attachmentsComplete: true,
    };
  }

  test('workspace reset clears fatal scheduler quarantine before the next /api/say turn', async t => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5393-reset-',
      seed: (_db, paths) => {
        // Kernel bootstrap normally creates root. The explicit row keeps this
        // regression deterministic and binds the runner to the in-process mock.
        _db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, model, status, updated_at)
             VALUES ('root', 'root', 'Root', 'mock/leaf-agent', 'idle', ?)`,
          )
          .run(Date.now());
        void paths;
      },
    });
    t.after(() => stack.cleanup());

    const client = new KernelClient(stack.socketPath);
    await client.connect();
    t.after(() => client.close());

    const first = await postJson<{ inboxSeq: number }>(`${stack.baseUrl}/api/say`, { text: 'before reset' });
    assert.equal(first.status, 200, first.rawText);

    const failed = await runTurnLoop({
      dbPath: stack.dbPath,
      tracesDir: stack.tracesDir,
      socketPath: stack.socketPath,
      actorId: 'root',
      sessionId: 'i5393-invalid-request',
      runtimeMode: 'api',
      provider: {
        kind: 'mock',
        async generate() {
          throw new ProviderHttpError({
            provider: 'mock',
            status: 400,
            body: 'invalid_request_error: incomplete tool history',
          });
        },
      },
    });
    assert.equal(failed.status, 'failed');
    assert.match(failed.reason ?? '', /400|invalid_request|non_retryable/i);

    const quarantined = await client.request<{
      actorId: string;
      status: string;
      fatal: boolean;
    }>({
      op: 'actor.quarantine',
      actorId: 'root',
      reason: 'invalid_request_error: incomplete tool history',
      fatal: true,
      faultDomain: 'session_client',
    });
    assert.equal(quarantined.actorId, 'root');
    assert.equal(quarantined.status, 'held');
    assert.equal(quarantined.fatal, true);
    assert.equal(stack.kernel.scheduler.getMetrics().quarantinedActors, 1);

    const beforeEpoch = String(
      stack.db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get()?.val,
    );
    const reset = await postJson<{ ok: boolean; dbEpoch: string }>(
      `${stack.baseUrl}/api/workspace/reset?confirm=true`,
      { confirm: true },
    );
    assert.equal(reset.status, 200, reset.rawText);
    assert.equal(reset.body.ok, true);
    assert.ok(reset.body.dbEpoch);
    assert.notEqual(reset.body.dbEpoch, beforeEpoch);
    assert.equal(stack.db.raw.prepare("SELECT status FROM actors WHERE id = 'root'").get()?.status, 'idle');
    assert.equal(stack.db.raw.prepare("SELECT hold_reason FROM actors WHERE id = 'root'").get()?.hold_reason, null);
    assert.equal(stack.kernel.scheduler.getMetrics().quarantinedActors, 0);

    const after = await postJson<{ inboxSeq: number }>(`${stack.baseUrl}/api/say`, { text: 'after reset' });
    assert.equal(after.status, 200, after.rawText);

    const turn = await runTurnLoop({
      dbPath: stack.dbPath,
      tracesDir: stack.tracesDir,
      socketPath: stack.socketPath,
      actorId: 'root',
      sessionId: 'i5393-after-reset',
      runtimeMode: 'api',
      provider: {
        kind: 'mock',
        async generate() {
          return {
            text: 'recovered',
            toolCalls: [],
            stopReason: 'stop' as const,
            usage: { inputTokens: 1, outputTokens: 1, costCents: 0 },
          };
        },
      },
    });
    assert.equal(turn.status, 'completed', turn.reason);
    assert.equal(stack.kernel.scheduler.getMetrics().quarantinedActors, 0);
    assert.equal(stack.kernel.scheduler.getMetrics().activeTurns, 0);
    assert.equal(stack.db.raw.prepare("SELECT status FROM actors WHERE id = 'root'").get()?.status, 'idle');
  });

  test('history restore commit clears stale scheduler quarantine state', async t => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5393-restore-',
      seed: (db) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, model, status, hold_reason, updated_at)
             VALUES ('root', 'root', 'Root', 'mock/leaf-agent', 'held', 'circuit_breaker', ?)`,
          )
          .run(Date.now());
      },
    });
    t.after(() => stack.cleanup());

    // Simulate the in-memory fatal fence left by the failing model call while
    // the local root row remains held. Restore preserves local actor identity,
    // then actor.resume verifies that the imported epoch no longer carries q.
    stack.kernel.scheduler.quarantineActor('root', {
      reason: 'invalid_request_error: incomplete tool history',
      fatal: true,
      faultDomain: 'session_client',
    });
    assert.equal(stack.kernel.scheduler.getMetrics().quarantinedActors, 1);

    const restored = await postJson<{ ok: boolean; dbEpoch: string }>(
      `${stack.baseUrl}/api/workspace/import`,
      emptyWorkspaceBackup(),
    );
    assert.equal(restored.status, 200, restored.rawText);
    assert.equal(restored.body.ok, true);
    assert.ok(restored.body.dbEpoch);
    assert.equal(stack.kernel.scheduler.getMetrics().quarantinedActors, 0);

    const client = new KernelClient(stack.socketPath);
    await client.connect();
    t.after(() => client.close());
    const resumed = await client.request<{ status: string }>({ op: 'actor.resume', actorId: 'root' });
    assert.equal(resumed.status, 'idle');
    const acquire = await client.request<{ ok: boolean; reason?: string }>({
      op: 'turn.acquire',
      actorId: 'root',
      turnId: 'i5393-restore-turn',
    });
    assert.equal(acquire.ok, true, acquire.reason);
    await client.request({ op: 'turn.release', actorId: 'root', turnId: 'i5393-restore-turn', leaseEpoch: (acquire as { leaseEpoch: number }).leaseEpoch });
  });

  test('times out stalled chunked /api/workspace/import after LEAF_IMPORT_STREAM_IDLE_TIMEOUT_MS and releases backupInProgress mutex and spool dir', async t => {
    const stack = await startGatewayStack({
      prefix: 'leaf-import-idle-timeout-',
      gatewayOptions: {
        env: { ...process.env, LEAF_IMPORT_STREAM_IDLE_TIMEOUT_MS: '150' },
      },
    });
    t.after(() => stack.cleanup());

    const parsed = new URL('/api/workspace/import', stack.baseUrl);
    let req!: http.ClientRequest;
    const importResPromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
      req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: parsed.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked',
            Origin: stack.baseUrl,
            'Sec-Fetch-Site': 'same-origin',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.write('{"version":3,');
    });

    // While the import stream is stalled mid-chunk, GET/HEAD /api/workspace/export sees 429 EXPORT_BUSY.
    let sawBusy = false;
    await waitFor(async () => {
      const busyRes = await fetch(`${stack.baseUrl}/api/workspace/export`, { method: 'HEAD' });
      if (busyRes.status === 429) {
        sawBusy = true;
        return true;
      }
      return false;
    }, 2000, 15);
    assert.equal(sawBusy, true, 'expected stalled import to hold backupInProgress lock before idle timeout');

    // After the idle timeout fires, the stalled import returns 408 REQUEST_TIMEOUT.
    const importRes = await importResPromise;
    req.destroy();
    assert.equal(importRes.status, 408, importRes.body);
    assert.equal((JSON.parse(importRes.body) as { code?: string }).code, 'REQUEST_TIMEOUT');

    // Staging spool directory must be cleaned up and backupInProgress mutex released.
    const dbDir = path.dirname(path.resolve(stack.dbPath));
    const leftoverSpools = fs.readdirSync(dbDir).filter((name) => name.startsWith('.restore-'));
    assert.deepEqual(leftoverSpools, [], 'expected staged .restore-* spool dir to be removed on import timeout');

    const exportAfter = await fetch(`${stack.baseUrl}/api/workspace/export`, { method: 'HEAD' });
    assert.equal(exportAfter.status, 200, 'backupInProgress mutex must be released immediately after import idle timeout');
  });
});

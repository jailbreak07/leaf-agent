import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { type RunningNodeDaemon, startNodeDaemon } from '../../cli/src/node-daemon.ts';
import { makeFakeDriver } from '../../cli/test/helpers/stubs.ts';
import { applyDeliverables, applyWorkspaceAsync, computeSha256, LocalCasBlobStore, packageWorkspaceAsync, prepareDeliverablesApply, prepareWorkspaceApply, rollbackHostUndo, RuntimeDriverRegistry, type WorkspaceBinding } from '../../node/src/index.ts';
import { waitFor } from './helpers/async.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("Truncated non-Git remote-CAS workspace and deliverables protection", () => {
  function makeTmpDir(prefix: string): string {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  }

  describe('truncated (>8192 files / >24 MiB) non-Git remote-cas workspace & deliverables', () => {
    it('E2E (KernelServer + GatewayServer + startNodeDaemon): create -> truncated modify -> truncated delete -> true conflict fails closed cleanly', { timeout: 180_000 }, async (t) => {
      const nodeId = 'remote-trunc-node';
      const token = 'i5280-trunc-token';
      const logs: Array<Record<string, unknown>> = [];

      const stack = await startGatewayStack({
        prefix: 'leaf-i5280-e2e-',
        createWorkDir: true,
        kernelOptions: { env: {} },
        gatewayOptions: {
          nodeTokens: { [nodeId]: token },
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          nodeTurnDispatcher: {
            tickMs: 30,
            syncPollMs: 25,
            log: (entry) => logs.push(entry as Record<string, unknown>),
          },
          env: {},
        },
      });

      let daemon: RunningNodeDaemon | undefined;
      t.after(async () => {
        try {
          await daemon?.stop();
        } finally {
          await stack.cleanup();
        }
      });

      // Keep turn 1 below the workspace byte budget. Its two 13 MiB outputs
      // then make turns 2-4 truncated while keeping this E2E focused on writeback.
      const workspaceDir = path.join(stack.workDir, 'project');
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.writeFileSync(path.join(workspaceDir, 'file-0001.txt'), 'initial-1\n', 'utf8');
      const largeBytes = 13 * 1024 * 1024;

      const observedPrompts: string[] = [];
      let turnNum = 0;
      const dataDir = path.join(stack.dir, 'node-data');
      daemon = await startNodeDaemon({
        nodeId,
        token,
        url: stack.wsUrl,
        mode: 'remote-cas',
        dataDir,
        env: { HOME: dataDir },
        emitLogs: false,
        connectTimeoutMs: 5_000,
        remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
          makeFakeDriver('codex', async function* (req) {
            turnNum += 1;
            observedPrompts.push(req.prompt);
            const cwd = req.cwd!;
            if (turnNum === 1) {
              // Turn 1: create two files whose combined size exceeds the
              // 24 MiB snapshot budget on the next turn.
              fs.writeFileSync(path.join(cwd, 'zzz-created-in-turn1.bin'), Buffer.alloc(largeBytes, 0x41));
              fs.writeFileSync(path.join(cwd, 'zzz-created-in-turn2.bin'), Buffer.alloc(largeBytes, 0x42));
              fs.writeFileSync(path.join(cwd, 'file-0001.txt'), 'turn1-edit-001\n', 'utf8');
            } else if (turnNum === 2) {
              // Turn 2 (truncated=true): modify the retained omitted file,
              // update an included file, and create another omitted file.
              assert.match(req.prompt, /<workspace-truncation>/);
              assert.equal(
                fs.statSync(path.join(cwd, 'zzz-created-in-turn2.bin')).size,
                largeBytes,
                'retained prior-turn file must remain on remote when truncated',
              );
              fs.writeFileSync(path.join(cwd, 'zzz-created-in-turn2.bin'), Buffer.alloc(largeBytes, 0x43));
              fs.writeFileSync(path.join(cwd, 'file-0001.txt'), 'turn2-edit-001\n', 'utf8');
              fs.writeFileSync(path.join(cwd, 'zzz-created-in-turn3.bin'), Buffer.alloc(largeBytes, 0x44));
            } else if (turnNum === 3) {
              // Turn 3 (truncated=true): delete the first omitted file,
              // modify the second omitted file, and edit the included file.
              assert.match(req.prompt, /<workspace-truncation>/);
              fs.unlinkSync(path.join(cwd, 'zzz-created-in-turn1.bin'));
              fs.writeFileSync(path.join(cwd, 'zzz-created-in-turn2.bin'), Buffer.alloc(largeBytes, 0x45));
              fs.writeFileSync(path.join(cwd, 'file-0001.txt'), 'turn3-edit-001\n', 'utf8');
            } else if (turnNum === 4) {
              // Turn 4 (truncated=true): simulate a concurrent host edit to
              // the remaining omitted file before the remote writeback.
              fs.writeFileSync(path.join(workspaceDir, 'zzz-created-in-turn3.bin'), 'host-concurrent-edit\n', 'utf8');
              fs.writeFileSync(path.join(cwd, 'zzz-created-in-turn3.bin'), Buffer.alloc(largeBytes, 0x46));
            }
            yield {
              type: 'completed',
              runtimeId: 'codex',
              text: `TURN-${turnNum}-OK`,
              usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
              latencyMs: 1,
              timestamp: Date.now(),
            };
          }),
        ]),
      });

      const db = stack.db.raw;
      const now = Date.now();
      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('coord', 'root', 'Coord', 'idle', ?)`).run(now);
      db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, work_dir, workspace_json, updated_at)
         VALUES ('worker', 'worker', 'Worker', 'coord', 'idle', 'codex', 0, ?, ?, ?)`,
      ).run(workspaceDir, JSON.stringify({ kind: 'shared', root: workspaceDir }), now);

      const enqueue = (text: string) => {
        const ts = Date.now();
        db.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker', 'coord', 'delegate', ?, 'now', ?, ?)`,
        ).run(JSON.stringify({ text, preferredNodeId: nodeId }), ts, ts);
      };

      const waitCompletedCount = async (expected: number, label: string) => {
        await waitFor(
          () => {
            const row = db.prepare(`SELECT COUNT(*) AS n FROM turn_attempts WHERE actor_id='worker' AND status='completed'`).get() as { n: number };
            const undrained = db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id='worker' AND drained_at IS NULL`).get() as { n: number };
            return row.n >= expected && undrained.n === 0;
          },
          60_000,
          label,
        );
      };

      // Turn 1: create the oversized file.
      enqueue('turn 1: create oversized file');
      await waitCompletedCount(1, 'turn 1 completed');
      assert.equal(fs.statSync(path.join(workspaceDir, 'zzz-created-in-turn1.bin')).size, largeBytes);
      assert.equal(fs.statSync(path.join(workspaceDir, 'zzz-created-in-turn2.bin')).size, largeBytes);
      assert.equal(fs.readFileSync(path.join(workspaceDir, 'file-0001.txt'), 'utf8'), 'turn1-edit-001\n');
      assert.equal((db.prepare(`SELECT status FROM actors WHERE id='worker'`).get() as { status: string }).status, 'idle');

      // Turn 2: truncated modify of the first omitted file and create another.
      enqueue('turn 2: modify omitted file');
      await waitCompletedCount(2, 'turn 2 completed');
      assert.equal(fs.statSync(path.join(workspaceDir, 'zzz-created-in-turn2.bin')).size, largeBytes);
      assert.equal(fs.readFileSync(path.join(workspaceDir, 'file-0001.txt'), 'utf8'), 'turn2-edit-001\n');
      assert.equal(fs.statSync(path.join(workspaceDir, 'zzz-created-in-turn3.bin')).size, largeBytes);
      assert.equal((db.prepare(`SELECT status FROM actors WHERE id='worker'`).get() as { status: string }).status, 'idle');

      // Turn 3: truncated delete of the first omitted file and modify the second.
      enqueue('turn 3: delete omitted file');
      await waitCompletedCount(3, 'turn 3 completed');
      assert.equal(fs.existsSync(path.join(workspaceDir, 'zzz-created-in-turn1.bin')), false);
      assert.equal(fs.statSync(path.join(workspaceDir, 'zzz-created-in-turn2.bin')).size, largeBytes);
      assert.equal(fs.readFileSync(path.join(workspaceDir, 'file-0001.txt'), 'utf8'), 'turn3-edit-001\n');
      assert.equal((db.prepare(`SELECT status FROM actors WHERE id='worker'`).get() as { status: string }).status, 'idle');
      assert.equal(
        logs.filter((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_drain_error').length,
        0,
        'turns 1-3 must complete with zero drain errors',
      );
      assert.equal(
        (db.prepare(`SELECT COUNT(*) AS n FROM turn_attempts WHERE actor_id='worker' AND status='failed'`).get() as { n: number }).n,
        0,
      );
      const coordReplies = db
        .prepare(`SELECT payload FROM inbox WHERE target_actor_id='coord' ORDER BY seq ASC`)
        .all()
        .map((r) => JSON.parse(String((r as { payload: string }).payload)).body);
      assert.equal(coordReplies.length, 3);
      assert.equal(coordReplies[0], 'TURN-1-OK');
      assert.match(coordReplies[1]!, /^TURN-2-OK\n\n⚠️ 远端工作区同步告警：远端工作区快照不完整，已同步 2 个文件，省略 1 个文件。$/);
      assert.match(coordReplies[2]!, /^TURN-3-OK\n\n⚠️ 远端工作区同步告警：远端工作区快照不完整，已同步 2 个文件，省略 2 个文件。$/);

      // Turn 4: true conflict on omitted file -> fails closed immediately on first attempt with remote_cas_workspace_conflict
      enqueue('turn 4: conflicting edit on omitted file');
      await waitFor(
        () => {
          const failed = db.prepare(`SELECT failure_reason FROM turn_attempts WHERE actor_id='worker' AND status='failed'`).get() as
            | { failure_reason: string | null }
            | undefined;
          const actor = db.prepare(`SELECT status FROM actors WHERE id='worker'`).get() as { status: string };
          return Boolean(failed?.failure_reason) && actor.status === 'held';
        },
        10_000,
        'turn 4 conflict settled',
      );
      const failedAttempt = db
        .prepare(`SELECT failure_reason FROM turn_attempts WHERE actor_id='worker' AND status='failed'`)
        .get() as { failure_reason: string | null };
      assert.match(failedAttempt.failure_reason ?? '', /remote_cas_workspace_conflict:zzz-created-in-turn3\.bin/);
      assert.equal(
        fs.readFileSync(path.join(workspaceDir, 'zzz-created-in-turn3.bin'), 'utf8'),
        'host-concurrent-edit\n',
        'concurrent host edit must be preserved on conflict',
      );
      assert.equal(
        logs.filter((e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_drain_error').length,
        1,
        'workspace_conflict must be terminal on first drain attempt (no 3x retry loop)',
      );
    });

    it('prepareWorkspaceApply & applyWorkspaceAsync: verifies truncated omitted files against host disk SHA-256 and enforces strict security boundaries', async (t) => {
      const tmp = makeTmpDir('leaf-i5280-unit-');
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
      const root = path.join(tmp, 'ws');
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
      const store = { cas, excluded: [] as string[] };

      // Capture the new 8192-file workspace ceiling, then add three host files
      // that were omitted by that snapshot for the writeback verification.
      for (let i = 1; i <= 8192; i += 1) {
        fs.writeFileSync(path.join(root, `f-${String(i).padStart(4, '0')}.txt`), `v0-${i}`, 'utf8');
      }
      const omittedSmallPath = 'zzz-omitted-small.txt';
      const omittedDeletePath = 'zzz-omitted-del.txt';
      const omittedLargePath = 'zzz-omitted-large.bin';
      const largeInitial = Buffer.alloc(96 * 1024, 0x41);

      const pkg = (await packageWorkspaceAsync(store, root))!;
      assert.deepEqual(pkg.workspaceTruncation, { truncated: false, omittedFiles: 0, includedFiles: 8192, includedBytes: pkg.workspaceTruncation.includedBytes });
      fs.writeFileSync(path.join(root, omittedSmallPath), 'small-v1', 'utf8');
      fs.writeFileSync(path.join(root, omittedDeletePath), 'delete-v1', 'utf8');
      fs.writeFileSync(path.join(root, omittedLargePath), largeInitial);
      const workspaceTruncation = {
        truncated: true as const,
        omittedFiles: 3,
        reason: 'file_limit' as const,
        includedFiles: 8192,
        includedBytes: pkg.workspaceTruncation.includedBytes,
      };
      const includedSet = new Set(pkg.files.map((f) => f.path));
      assert.equal(includedSet.has(omittedSmallPath), false);
      assert.equal(includedSet.has(omittedDeletePath), false);
      assert.equal(includedSet.has(omittedLargePath), false);

      const makeManifest = (opts?: { includeTruncation?: boolean }) =>
        cas.putSync(
          JSON.stringify({
            files: pkg.files,
            ...(opts?.includeTruncation !== false ? { workspaceTruncation } : {}),
          }),
        ).sha256;

      const makeReceipt = (manifest: string, artifacts: unknown[]) => {
        const base = { turnId: 't-i5280', actorId: 'worker', nodeId: 'peer', outcome: 'ok' as const, completedAt: 1 };
        const outputSha256 = cas.putSync(
          JSON.stringify({ ...base, schemaVersion: 1, inputBlobRefs: [manifest], artifacts }),
        ).sha256;
        return { ...base, outputSha256 };
      };

      const manifest = makeManifest();
      const binding: WorkspaceBinding = { ...pkg.binding, manifest, workspaceTruncation };

      // 1. Non-truncated manifest MUST still reject modified/deleted for unlisted files with remote_cas_invalid_artifact.
      const nonTruncManifest = makeManifest({ includeTruncation: false });
      const nonTruncBinding: WorkspaceBinding = { ...pkg.binding, manifest: nonTruncManifest };
      const newSmallBlob = cas.putSync('small-v2');
      const modOmitted = {
        path: omittedSmallPath,
        action: 'modified',
        sha256: newSmallBlob.sha256,
        baseSha256: computeSha256('small-v1'),
        sizeBytes: 8,
      };
      const delOmitted = {
        path: omittedDeletePath,
        action: 'deleted',
        sha256: null,
        baseSha256: computeSha256('delete-v1'),
        sizeBytes: 0,
      };
      await assert.rejects(
        prepareWorkspaceApply(store, nonTruncBinding, makeReceipt(nonTruncManifest, [modOmitted])),
        /remote_cas_invalid_artifact/,
      );
      await assert.rejects(
        prepareWorkspaceApply(store, nonTruncBinding, makeReceipt(nonTruncManifest, [delOmitted])),
        /remote_cas_invalid_artifact/,
      );

      // 2. Security invariants in truncated mode: path traversal, excluded paths, symlink, hardlink, writeScope.
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');
      fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'zzz-sym.txt'));
      fs.symlinkSync(outside, path.join(root, 'zzz-symdir'), 'junction');
      const secretSha = computeSha256('secret');
      for (const badPath of ['../outside/secret.txt', 'a/../outside/secret.txt', '.git/config', 'node_modules/x.js', 'zzz-sym.txt', 'zzz-symdir/secret.txt']) {
        for (const badArt of [
          { path: badPath, action: 'modified', sha256: newSmallBlob.sha256, baseSha256: secretSha, sizeBytes: 8 },
          { path: badPath, action: 'deleted', sha256: null, baseSha256: secretSha, sizeBytes: 0 },
        ]) {
          await assert.rejects(
            prepareWorkspaceApply(store, binding, makeReceipt(manifest, [badArt])),
            /remote_cas_(invalid|unsafe)_path/,
          );
        }
      }
      if (process.platform !== 'win32') {
        fs.linkSync(path.join(outside, 'secret.txt'), path.join(root, 'zzz-hardlink.txt'));
        await assert.rejects(
          prepareWorkspaceApply(
            store,
            binding,
            makeReceipt(manifest, [{ path: 'zzz-hardlink.txt', action: 'deleted', sha256: null, baseSha256: secretSha, sizeBytes: 0 }]),
          ),
          /remote_cas_unsafe_path/,
        );
        fs.unlinkSync(path.join(root, 'zzz-hardlink.txt'));
      }
      await assert.rejects(
        prepareWorkspaceApply(store, { ...binding, writeScope: ['allowed/**'] }, makeReceipt(manifest, [modOmitted])),
        /scope/i,
      );

      // 3. Manifest-included file cannot have its baseSha256 spoofed even in truncated mode.
      const included001 = path.join(root, 'f-0001.txt');
      fs.writeFileSync(included001, 'host-changed-001', 'utf8');
      await assert.rejects(
        prepareWorkspaceApply(
          store,
          binding,
          makeReceipt(manifest, [{
            path: 'f-0001.txt',
            action: 'modified',
            sha256: newSmallBlob.sha256,
            baseSha256: computeSha256('host-changed-001'),
            sizeBytes: 8,
          }]),
        ),
        /remote_cas_invalid_artifact/,
      );
      fs.writeFileSync(included001, 'v0-1', 'utf8');

      // 4. True conflict on omitted file (mismatched baseSha256) fails closed with remote_cas_workspace_conflict.
      const wrongBaseMod = { ...modOmitted, baseSha256: 'a'.repeat(64) };
      const wrongBaseDel = { ...delOmitted, baseSha256: 'b'.repeat(64) };
      await assert.rejects(
        prepareWorkspaceApply(store, binding, makeReceipt(manifest, [wrongBaseMod])),
        /remote_cas_workspace_conflict:zzz-omitted-small\.txt/,
      );
      await assert.rejects(
        prepareWorkspaceApply(store, binding, makeReceipt(manifest, [wrongBaseDel])),
        /remote_cas_workspace_conflict:zzz-omitted-del\.txt/,
      );
      // Modifying a non-existent omitted file fails closed with workspace_conflict, while deleting an already-absent omitted file is a safe no-op.
      await assert.rejects(
        prepareWorkspaceApply(
          store,
          binding,
          makeReceipt(manifest, [{
            path: 'zzz-absent.txt',
            action: 'modified',
            sha256: newSmallBlob.sha256,
            baseSha256: 'd'.repeat(64),
            sizeBytes: 8,
          }]),
        ),
        /remote_cas_workspace_conflict:zzz-absent\.txt/,
      );
      const noopDelPlan = await prepareWorkspaceApply(
        store,
        binding,
        makeReceipt(manifest, [{
          path: 'zzz-absent.txt',
          action: 'deleted',
          sha256: null,
          baseSha256: 'd'.repeat(64),
          sizeBytes: 0,
        }]),
      );
      assert.equal(noopDelPlan.writesHost, false);
      // Blindly adding over an existing omitted file (or oversized >32 MiB omitted file) also fails with workspace_conflict.
      await assert.rejects(
        prepareWorkspaceApply(
          store,
          binding,
          makeReceipt(manifest, [{ path: omittedSmallPath, action: 'added', sha256: newSmallBlob.sha256, sizeBytes: 8 }]),
        ),
        /remote_cas_workspace_conflict:zzz-omitted-small\.txt/,
      );
      const oversizedHostPath = path.join(root, 'zzz-oversized.bin');
      fs.writeFileSync(oversizedHostPath, '');
      fs.truncateSync(oversizedHostPath, 33 * 1024 * 1024);
      await assert.rejects(
        prepareWorkspaceApply(
          store,
          binding,
          makeReceipt(manifest, [{ path: 'zzz-oversized.bin', action: 'added', sha256: newSmallBlob.sha256, sizeBytes: 8 }]),
        ),
        /remote_cas_workspace_conflict:zzz-oversized\.bin/,
      );
      fs.unlinkSync(oversizedHostPath);

      // 5. Valid truncated modify + delete + large (>64 KiB) spilled-undo modify + rollback -> re-apply idempotently.
      const largeReplacement = Buffer.alloc(96 * 1024, 0x42);
      const largeRepBlob = cas.putSync(largeReplacement);
      const modLarge = {
        path: omittedLargePath,
        action: 'modified',
        sha256: largeRepBlob.sha256,
        baseSha256: computeSha256(largeInitial),
        sizeBytes: largeReplacement.length,
      };
      const plan = await prepareWorkspaceApply(store, binding, makeReceipt(manifest, [modOmitted, delOmitted, modLarge]));
      const applied = await plan.commit();
      assert.equal(fs.readFileSync(path.join(root, omittedSmallPath), 'utf8'), 'small-v2');
      assert.equal(fs.existsSync(path.join(root, omittedDeletePath)), false);
      assert.deepEqual(fs.readFileSync(path.join(root, omittedLargePath)), largeReplacement);

      // Rollback must restore all 3 omitted files (including >64 KiB spilled undo blob).
      await applied.rollback();
      assert.equal(fs.readFileSync(path.join(root, omittedSmallPath), 'utf8'), 'small-v1');
      assert.equal(fs.readFileSync(path.join(root, omittedDeletePath), 'utf8'), 'delete-v1');
      assert.deepEqual(fs.readFileSync(path.join(root, omittedLargePath)), largeInitial);

      // Async applyWorkspaceAsync supports idempotent retries on truncated workspaces.
      for (let i = 0; i < 2; i += 1) {
        await applyWorkspaceAsync(store, binding, makeReceipt(manifest, [modOmitted, delOmitted]));
      }
      assert.equal(fs.readFileSync(path.join(root, omittedSmallPath), 'utf8'), 'small-v2');
      assert.equal(fs.existsSync(path.join(root, omittedDeletePath)), false);

      // Async applyWorkspaceAsync also works on byte_limit truncation (>24 MiB) without file_limit.
      const byteDir = path.join(tmp, 'ws-bytes');
      fs.mkdirSync(byteDir, { recursive: true });
      const bigA = Buffer.alloc(15 * 1024 * 1024, 0x11);
      const bigB = Buffer.alloc(10 * 1024 * 1024, 0x22);
      fs.writeFileSync(path.join(byteDir, 'a-big.bin'), bigA);
      fs.writeFileSync(path.join(byteDir, 'z-big.bin'), bigB);
      const bytePkg = (await packageWorkspaceAsync(store, byteDir))!;
      assert.equal(bytePkg.workspaceTruncation.truncated, true);
      assert.equal(bytePkg.workspaceTruncation.reason, 'byte_limit');
      assert.deepEqual(bytePkg.files.map((f) => f.path), ['a-big.bin']);
      const byteManifest = cas.putSync(JSON.stringify({ files: bytePkg.files, workspaceTruncation: bytePkg.workspaceTruncation })).sha256;
      const byteBinding: WorkspaceBinding = { ...bytePkg.binding, manifest: byteManifest, workspaceTruncation: bytePkg.workspaceTruncation };
      const smallReplacement = cas.putSync('shrunk-b');
      await applyWorkspaceAsync(
        store,
        byteBinding,
        makeReceipt(byteManifest, [{
          path: 'z-big.bin',
          action: 'modified',
          sha256: smallReplacement.sha256,
          baseSha256: computeSha256(bigB),
          sizeBytes: 8,
        }]),
      );
      assert.equal(fs.readFileSync(path.join(byteDir, 'z-big.bin'), 'utf8'), 'shrunk-b');
    });

    it('prepareDeliverablesApply: protects >256-file truncated deliverables from blind overwrite while allowing new files and verified baseSha256 updates', async (t) => {
      const tmp = makeTmpDir('leaf-i5280-deliv-');
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
      const issueId = 'I5280';
      const hostDir = path.join(tmp, 'deliverables', issueId);
      fs.mkdirSync(hostDir, { recursive: true });
      const cas = new LocalCasBlobStore({ rootDir: path.join(tmp, 'cas') });
      const store = { cas, excluded: [] as string[] };

      for (let i = 1; i <= 256; i += 1) {
        fs.writeFileSync(path.join(hostDir, `d-${String(i).padStart(3, '0')}.txt`), `doc-${i}`, 'utf8');
      }
      const omittedName = 'zzz-omitted-report.html';
      const omittedLargeName = 'zzz-omitted-large.bin';
      const largeOrig = Buffer.alloc(96 * 1024, 0x55);
      fs.writeFileSync(path.join(hostDir, omittedName), '<h1>v1</h1>', 'utf8');
      fs.writeFileSync(path.join(hostDir, omittedLargeName), largeOrig);

      const reports = (await packageWorkspaceAsync(store, hostDir, undefined, 'deliverables'))!;
      assert.equal(reports.workspaceTruncation.truncated, true);
      assert.equal(reports.workspaceTruncation.omittedFiles, 2);

      const makeManifest = (truncated: boolean) =>
        cas.putSync(
          JSON.stringify({
            deliverables: {
              issueId,
              files: reports.files,
              ...(truncated ? { truncated: true } : {}),
            },
          }),
        ).sha256;
      const makeReceipt = (manifest: string, deliverables: unknown[]) => {
        const base = { turnId: 't-deliv', actorId: 'worker', nodeId: 'peer', outcome: 'ok' as const, completedAt: 1 };
        const outputSha256 = cas.putSync(
          JSON.stringify({ ...base, schemaVersion: 1, inputBlobRefs: [manifest], deliverables }),
        ).sha256;
        return { ...base, outputSha256 };
      };

      const truncManifest = makeManifest(true);
      const binding = { issueId, hostDir, manifest: truncManifest };
      const newReport = cas.putSync('<h1>brand-new</h1>');
      const updatedOmitted = cas.putSync('<h1>v2</h1>');
      const updatedLarge = cas.putSync(Buffer.alloc(96 * 1024, 0x66));

      // 1. Blindly overwriting an omitted deliverable (no baseSha256) fails closed with workspace_conflict.
      await assert.rejects(
        prepareDeliverablesApply(
          store,
          binding,
          makeReceipt(truncManifest, [{ path: omittedName, sha256: updatedOmitted.sha256, sizeBytes: 11 }]),
        ),
        /remote_cas_workspace_conflict:deliverables\/I5280\/zzz-omitted-report\.html/,
      );
      assert.equal(fs.readFileSync(path.join(hostDir, omittedName), 'utf8'), '<h1>v1</h1>');

      // 2. Non-truncated manifest still rejects baseSha256 for unlisted deliverables with invalid_deliverables.
      const nonTruncManifest = makeManifest(false);
      await assert.rejects(
        prepareDeliverablesApply(
          store,
          { issueId, hostDir, manifest: nonTruncManifest },
          makeReceipt(nonTruncManifest, [{
            path: omittedName,
            sha256: updatedOmitted.sha256,
            baseSha256: computeSha256('<h1>v1</h1>'),
            sizeBytes: 11,
          }]),
        ),
        /remote_cas_invalid_deliverables/,
      );

      // 3. Wrong baseSha256 on omitted deliverable fails closed with workspace_conflict,
      //    and traversal / symlink / spoofed listed base fail closed as well.
      await assert.rejects(
        prepareDeliverablesApply(
          store,
          binding,
          makeReceipt(truncManifest, [{
            path: omittedName,
            sha256: updatedOmitted.sha256,
            baseSha256: 'c'.repeat(64),
            sizeBytes: 11,
          }]),
        ),
        /remote_cas_workspace_conflict:deliverables\/I5280\/zzz-omitted-report\.html/,
      );
      const delivOutside = path.join(tmp, 'deliv-outside.html');
      fs.writeFileSync(delivOutside, 'secret', 'utf8');
      fs.symlinkSync(delivOutside, path.join(hostDir, 'zzz-sym.html'));
      for (const badPath of ['../deliv-outside.html', 'zzz-sym.html']) {
        await assert.rejects(
          prepareDeliverablesApply(
            store,
            binding,
            makeReceipt(truncManifest, [{
              path: badPath,
              sha256: updatedOmitted.sha256,
              baseSha256: computeSha256('secret'),
              sizeBytes: 11,
            }]),
          ),
          /remote_cas_(invalid|unsafe)_path/,
        );
      }
      fs.unlinkSync(path.join(hostDir, 'zzz-sym.html'));
      await assert.rejects(
        prepareDeliverablesApply(
          store,
          binding,
          makeReceipt(truncManifest, [{
            path: 'd-001.txt',
            sha256: updatedOmitted.sha256,
            baseSha256: 'e'.repeat(64),
            sizeBytes: 11,
          }]),
        ),
        /remote_cas_invalid_deliverables/,
      );

      // 4. Creating a brand-new deliverable + verified baseSha256 replacement (including >64 KiB backup undo) succeeds and rolls back cleanly.
      const plan = await prepareDeliverablesApply(
        store,
        binding,
        makeReceipt(truncManifest, [
          { path: 'zzz-new.html', sha256: newReport.sha256, sizeBytes: 18 },
          { path: omittedName, sha256: updatedOmitted.sha256, baseSha256: computeSha256('<h1>v1</h1>'), sizeBytes: 11 },
          { path: omittedLargeName, sha256: updatedLarge.sha256, baseSha256: computeSha256(largeOrig), sizeBytes: 96 * 1024 },
        ]),
      );
      const applied = await plan.commit();
      assert.equal(fs.readFileSync(path.join(hostDir, 'zzz-new.html'), 'utf8'), '<h1>brand-new</h1>');
      assert.equal(fs.readFileSync(path.join(hostDir, omittedName), 'utf8'), '<h1>v2</h1>');
      assert.deepEqual(fs.readFileSync(path.join(hostDir, omittedLargeName)), Buffer.alloc(96 * 1024, 0x66));
      assert.ok(applied.undo, 'deliverables commit should produce undo journal');

      await rollbackHostUndo(applied.undo!, binding, () => {});
      assert.equal(fs.existsSync(path.join(hostDir, 'zzz-new.html')), false);
      assert.equal(fs.readFileSync(path.join(hostDir, omittedName), 'utf8'), '<h1>v1</h1>');
      assert.deepEqual(fs.readFileSync(path.join(hostDir, omittedLargeName)), largeOrig);

      // Final clean apply.
      const written = await applyDeliverables(
        store,
        binding,
        makeReceipt(truncManifest, [
          { path: 'zzz-new.html', sha256: newReport.sha256, sizeBytes: 18 },
          { path: omittedName, sha256: updatedOmitted.sha256, baseSha256: computeSha256('<h1>v1</h1>'), sizeBytes: 11 },
        ]),
      );
      assert.deepEqual(written, ['zzz-new.html', omittedName]);
      assert.equal(fs.readFileSync(path.join(hostDir, omittedName), 'utf8'), '<h1>v2</h1>');
    });
  });
});

describe("Remote-CAS writeback branch guard, capability revocation failover, and 413 deliverable settlement", () => {
  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  }

  function capabilityConfig(file: string, enabledCapabilities: string[], manifestRev: number): void {
    const hasLocalOllama = enabledCapabilities.includes('local-model:ollama');
    fs.writeFileSync(file, JSON.stringify({
      schemaVersion: 1, updatedAt: Date.now(), manifestRev, maxConcurrency: 1,
      tiers: { tier1Safe: true, tier2LocalCredentials: false, tier3PrimaryBrowser: false, tier4DesktopControl: false },
      enabledCapabilities,
      summary: {
        codingClis: [],
        localModels: hasLocalOllama
          ? [{ provider: 'ollama', endpoint: 'http://127.0.0.1:11434', reachable: true, models: ['qwen2.5'] }]
          : [],
        desktopCapabilities: [],
      },
    }), { mode: 0o600 });
  }

  async function startPutProxy(
    targetPort: number,
    failedSha?: string,
    opts?: { readonly status?: number; readonly body?: string },
  ): Promise<{
    wsUrl: string;
    close: () => Promise<void>;
    putFailures: number;
    putPaths: string[];
  }> {
    let putFailures = 0;
    const putPaths: string[] = [];
    let failed = false;
    const sockets = new Set<net.Socket>();
    const shaPath = failedSha ? `/api/node/cas/${failedSha}` : '';
    const failStatus = opts?.status ?? 413;
    const failBody = opts?.body ?? '{"error":"PAYLOAD_TOO_LARGE"}';
    const server = http.createServer((req, res) => {
      const method = (req.method ?? 'GET').toUpperCase();
      const rawPath = (req.url ?? '/').split('?')[0];
      if (method === 'PUT') putPaths.push(rawPath);
      if (method === 'PUT' && !failed && (failedSha ? rawPath === shaPath : putPaths.length === 1)) {
        failed = true;
        putFailures += 1;
        req.resume();
        res.writeHead(failStatus, { 'Content-Type': 'application/json' });
        res.end(failBody);
        return;
      }
      const upstream = http.request({ host: '127.0.0.1', port: targetPort, method, path: req.url, headers: req.headers }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      upstream.on('error', (err) => { if (!res.headersSent) res.writeHead(502); res.end(err.message); });
      req.pipe(upstream);
    });
    server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    server.on('upgrade', (req, client, head) => {
      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        const lines = [`${req.method ?? 'GET'} ${req.url ?? '/ws/node'} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) upstream.write(head);
        upstream.pipe(client); client.pipe(upstream);
      });
      sockets.add(client as net.Socket); sockets.add(upstream);
      const close = () => { client.destroy(); upstream.destroy(); };
      client.on('error', close); upstream.on('error', close);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    return {
      wsUrl: `ws://127.0.0.1:${port}/ws/node`,
      get putFailures() { return putFailures; },
      putPaths,
      close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); },
    };
  }

  describe('remote-cas resilience real-stack regressions', () => {
    it('rejects plain-dir writeback after host switches main to stable', async (t) => {
      const nodeId = 'i5302-node';
      const logs: Array<Record<string, unknown>> = [];
      const stack = await startGatewayStack({ prefix: 'leaf-i5302-e2e-', createWorkDir: true,
        gatewayOptions: { nodeTokens: { [nodeId]: 'i5302-token' }, getNodeDispatchPolicy: () => ({ mode: 'active' }), nodeTurnDispatcher: { tickMs: 20, syncPollMs: 20, log: (entry) => logs.push(entry) }, env: {} },
        kernelOptions: { env: {} } });
      const repo = path.join(stack.workDir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ['init']); git(repo, ['config', 'user.email', 'test@leaf.local']); git(repo, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repo, 'main.cjs'), 'module.exports = "same";\n');
      fs.writeFileSync(path.join(repo, 'lib.cjs'), 'exports.compile = () => "newer";\n');
      git(repo, ['add', '.']); git(repo, ['commit', '-m', 'main']); git(repo, ['branch', 'stable']);
      let runs = 0;
      let daemon: RunningNodeDaemon | undefined;
      t.after(async () => { await daemon?.stop().catch(() => {}); await stack.cleanup(); });
      daemon = await startNodeDaemon({ nodeId, token: 'i5302-token', url: stack.wsUrl, mode: 'remote-cas', dataDir: path.join(stack.dir, 'node'), env: {}, emitLogs: false,
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], explicitAgents: true,
        remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
          runs += 1;
          git(repo, ['switch', 'stable']);
          fs.writeFileSync(path.join(req.cwd!, 'main.cjs'), 'require("./lib.cjs").compile();\n');
          yield { type: 'completed', runtimeId: 'codex', text: 'done', latencyMs: 1, timestamp: Date.now() };
        })]), });
      await waitFor(() => stack.gateway.nodeBridge.connectedNodeIds().includes(nodeId), 5_000, 'branch-guard node connected');
      const db = stack.db.raw;
      const now = Date.now();
      db.prepare(`INSERT INTO actors (id, kind, name, status, model, read_only, work_dir, workspace_json, updated_at) VALUES ('i5302-worker','worker','worker','idle','codex',0,?,?,?)`).run(repo, JSON.stringify({ kind: 'dir', root: repo }), now);
      const seq = (db.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,payload,read_urgency,deliver_at,created_at) VALUES ('i5302-worker','root','delegate',?,'now',?,?) RETURNING seq`).get(JSON.stringify({ text: 'edit main', preferredNodeId: nodeId }), now, now) as { seq: number }).seq;
      await waitFor(() => (db.prepare(`SELECT status FROM actors WHERE id='i5302-worker'`).get() as { status: string } | undefined)?.status === 'held', 15_000, 'branch-guard actor held');
      assert.equal((db.prepare(`SELECT status FROM actors WHERE id='i5302-worker'`).get() as { status: string }).status, 'held', `nodes=${JSON.stringify(stack.gateway.nodeBridge.listNodes())}`);
      assert.equal(runs, 1);
      assert.equal(git(repo, ['branch', '--show-current']), 'stable');
      assert.equal(git(repo, ['status', '--porcelain']), '');
      assert.equal(db.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at, null);
      assert.equal(logs.filter((entry) => entry.event === 'gateway.node_turn_dispatcher.remote_cas_drain_error').length, 1);
      assert.match(String(logs.find((entry) => entry.event === 'gateway.node_turn_dispatcher.remote_cas_drain_error')?.error ?? ''), /remote_cas_workspace_conflict/);
    });

    it('reroutes to B when A revokes required capability during Git packaging', async (t) => {
      const logs: Array<Record<string, unknown>> = [];
      let revokedDuringPackaging = false;
      let revokeAndWaitForSync: (() => Promise<void>) | undefined;
      const stack = await startGatewayStack({
        prefix: 'leaf-cap-revocation-e2e-',
        createWorkDir: true,
        gatewayOptions: (paths) => {
          const cas = new LocalCasBlobStore({ rootDir: paths.tracesDir });
          return {
            nodeTokens: { 'cap-rev-a': 'token-a', 'cap-rev-b': 'token-b' },
            getNodeDispatchPolicy: () => ({ mode: 'active' }),
            nodeTurnDispatcher: {
              tickMs: 20,
              syncPollMs: 20,
              log: (entry) => logs.push(entry),
              putInputManifest: async (data) => {
                if (!revokedDuringPackaging && revokeAndWaitForSync) {
                  revokedDuringPackaging = true;
                  await revokeAndWaitForSync();
                }
                return (await cas.put(data)).sha256;
              },
            },
            env: {},
          };
        },
        kernelOptions: { env: {} },
      });
      const repo = path.join(stack.workDir, 'repo'); fs.mkdirSync(repo, { recursive: true });
      git(repo, ['init']); git(repo, ['config', 'user.email', 'test@leaf.local']); git(repo, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repo, 'base.txt'), 'payload-base\n');
      git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
      const dataA = path.join(stack.dir, 'node-a'); const dataB = path.join(stack.dir, 'node-b'); fs.mkdirSync(dataA); fs.mkdirSync(dataB);
      const capA = path.join(dataA, 'node-capabilities.json'); const capB = path.join(dataB, 'node-capabilities.json'); capabilityConfig(capA, ['local-model:ollama'], 1); capabilityConfig(capB, ['local-model:ollama'], 1);
      let aRuns = 0; let bRuns = 0; let daemonA: RunningNodeDaemon | undefined; let daemonB: RunningNodeDaemon | undefined;
      t.after(async () => { await daemonA?.stop().catch(() => {}); await daemonB?.stop().catch(() => {}); await stack.cleanup(); });
      const registry = (which: 'a' | 'b') => new RuntimeDriverRegistry([makeFakeDriver('codex', async function* () { if (which === 'a') aRuns += 1; else bRuns += 1; yield { type: 'completed', runtimeId: 'codex', text: which, latencyMs: 1, timestamp: Date.now() }; })]);
      daemonA = await startNodeDaemon({ nodeId: 'cap-rev-a', token: 'token-a', url: stack.wsUrl, mode: 'remote-cas', dataDir: dataA, env: { HOME: dataA }, emitLogs: false, capabilitiesConfigPath: capA, runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], explicitAgents: true, remoteTurnRuntimeDrivers: registry('a') });
      daemonB = await startNodeDaemon({ nodeId: 'cap-rev-b', token: 'token-b', url: stack.wsUrl, mode: 'remote-cas', dataDir: dataB, env: { HOME: dataB }, emitLogs: false, capabilitiesConfigPath: capB, runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], explicitAgents: true, remoteTurnRuntimeDrivers: registry('b') });
      await waitFor(() => stack.gateway.nodeBridge.connectedNodeIds().includes('cap-rev-a') && stack.gateway.nodeBridge.connectedNodeIds().includes('cap-rev-b'), 5_000, 'failover nodes connected');
      await waitFor(() => stack.gateway.nodeBridge.listNodes().every((node) => node.capabilities.includes('local-model:ollama')), 5_000, 'failover capabilities synced');
      revokeAndWaitForSync = async () => {
        capabilityConfig(capA, [], 2);
        await waitFor(() => {
          const nodeA = stack.gateway.nodeBridge.getNode('cap-rev-a');
          return nodeA?.manifestRev === 2 && !nodeA.capabilities.includes('local-model:ollama');
        }, 5_000, 'node A capability revocation synced');
      };
      const db = stack.db.raw; const now = Date.now();
      db.prepare(`INSERT INTO actors (id,kind,name,status,model,read_only,work_dir,workspace_json,updated_at) VALUES ('cap-rev-worker','worker','worker','idle','codex',0,?,?,?)`).run(repo, JSON.stringify({ kind: 'dir', root: repo }), now);
      const posted = Date.now(); db.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,payload,read_urgency,deliver_at,created_at) VALUES ('cap-rev-worker','root','delegate',?,'now',?,?)`).run(JSON.stringify({ text: 'build', requiredCapabilities: ['local-model:ollama'] }), posted, posted);
      await waitFor(() => Boolean(db.prepare(`SELECT drained_at FROM inbox WHERE target_actor_id='cap-rev-worker' AND drained_at IS NOT NULL`).get()), 15_000, 'failover inbox drained');
      const nodeChangedEvents = logs.filter(
        (entry) => entry.event === 'gateway.node_turn_dispatcher.remote_node_changed_during_prepare',
      );
      assert.equal(nodeChangedEvents.length, 1);
      assert.equal(nodeChangedEvents[0]?.nodeId, 'cap-rev-a');
      assert.equal(nodeChangedEvents[0]?.liveManifestRev, 2);
      assert.equal(aRuns, 0, 'revoked node must never start the model'); assert.equal(bRuns, 1);
      assert.equal((db.prepare(`SELECT status FROM actors WHERE id='cap-rev-worker'`).get() as { status: string }).status, 'idle');
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM turn_attempts WHERE actor_id='cap-rev-worker' AND status='completed'`).get() as { n: number }).n, 1);
    });

    it('settles one completed model run when a deliverable PUT returns 413', async (t) => {
      const nodeId = 'i5307-node';
      const stack = await startGatewayStack({ prefix: 'leaf-i5307-e2e-', createWorkDir: true,
        gatewayOptions: { nodeTokens: { [nodeId]: 'i5307-token' }, getNodeDispatchPolicy: () => ({ mode: 'active' }), nodeTurnDispatcher: { tickMs: 20, syncPollMs: 20 }, env: {} }, kernelOptions: { env: {} } });
      const repo = path.join(stack.workDir, 'repo'); fs.mkdirSync(repo, { recursive: true }); git(repo, ['init']); git(repo, ['config', 'user.email', 'test@leaf.local']); git(repo, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repo, 'main.txt'), 'before\n'); git(repo, ['add', '.']); git(repo, ['commit', '-m', 'base']);
      const report = Buffer.from('single report\n'); const proxy = await startPutProxy(stack.port);
      let runs = 0; let daemon: RunningNodeDaemon | undefined;
      t.after(async () => { await daemon?.stop().catch(() => {}); await proxy.close(); await stack.cleanup(); });
      daemon = await startNodeDaemon({ nodeId, token: 'i5307-token', url: proxy.wsUrl, mode: 'remote-cas', dataDir: path.join(stack.dir, 'node'), env: {}, emitLogs: false, runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }], explicitAgents: true,
        remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req, _signal, env) {
          runs += 1; fs.writeFileSync(path.join(req.cwd!, 'main.txt'), 'after\n'); const deliverablesDir = env.LEAF_DELIVERABLES_DIR ?? '';
          if (deliverablesDir) { fs.mkdirSync(deliverablesDir, { recursive: true }); fs.writeFileSync(path.join(deliverablesDir, 'report.md'), report); }
          yield { type: 'completed', runtimeId: 'codex', text: 'approved', usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.12 }, latencyMs: 1, timestamp: Date.now() };
        })]), });
      await waitFor(() => stack.gateway.nodeBridge.connectedNodeIds().includes(nodeId), 5_000, '413 settlement node connected');
      await new Promise((resolve) => setTimeout(resolve, 250));
      const db = stack.db.raw; const now = Date.now();
      db.prepare(`INSERT INTO actors (id,kind,name,status,work_dir,updated_at) VALUES ('i5307-root','root','root','idle',?,?)`).run(stack.workDir, now);
      db.prepare(`INSERT INTO actors (id,kind,name,parent_id,issue_id,status,model,read_only,work_dir,workspace_json,updated_at) VALUES ('i5307-worker','worker','worker','i5307-root','I5307','idle','codex',0,?,?,?)`).run(repo, JSON.stringify({ kind: 'dir', root: repo }), now);
      const posted = Date.now(); db.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,ref_id,payload,read_urgency,deliver_at,created_at) VALUES ('i5307-worker','root','delegate','I5307',?,'now',?,?)`).run(JSON.stringify({ text: 'edit and report', preferredNodeId: nodeId }), posted, posted);
      await waitFor(() => Boolean(db.prepare(`SELECT drained_at FROM inbox WHERE target_actor_id='i5307-worker' AND drained_at IS NOT NULL`).get()), 20_000, '413 settlement drained');
      assert.equal(runs, 1); assert.equal(proxy.putFailures, 1); assert.equal(fs.readFileSync(path.join(repo, 'main.txt'), 'utf8'), 'after\n');
      const reply = db.prepare(`SELECT payload FROM inbox WHERE target_actor_id='i5307-root' AND sender_id='i5307-worker'`).get() as { payload: string } | undefined;
      assert.match(JSON.parse(reply?.payload ?? '{}').body ?? '', /approved/);
      const spend = db.prepare(`SELECT cost_cents FROM messages_meta WHERE actor_id='i5307-worker' AND role='assistant'`).get() as { cost_cents: number } | undefined;
      assert.equal(spend?.cost_cents, 12);
      const result = stack.gateway.listNodeTurnResults({ actorId: 'i5307-worker' })[0]; assert.equal(result?.outcome, 'ok');
      const outputBlob = result?.outputSha256 ? new LocalCasBlobStore({ rootDir: stack.tracesDir }).getSync(result.outputSha256) : null;
      const output = outputBlob ? (JSON.parse(outputBlob.data.toString('utf8')) as Record<string, unknown>) : null;
      assert.match(String(output?.deliverablesWarning ?? ''), /413|PAYLOAD_TOO_LARGE/);
    });

    it('preserves committed git worktree and valid deliverables when scratch scripts/logs and a 403 deliverable rejection occur', async (t) => {
      const nodeId = 'deliv-resilience-node';
      const stack = await startGatewayStack({
        prefix: 'leaf-deliv-resilience-e2e-',
        createWorkDir: true,
        gatewayOptions: {
          nodeTokens: { [nodeId]: 'resilience-token' },
          getNodeDispatchPolicy: () => ({ mode: 'active' }),
          nodeTurnDispatcher: { tickMs: 20, syncPollMs: 20 },
          env: {},
        },
        kernelOptions: { env: {} },
      });
      const repo = path.join(stack.workDir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ['init']);
      git(repo, ['config', 'user.email', 'test@leaf.local']);
      git(repo, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repo, 'main.txt'), 'before\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'base']);

      const validReport = Buffer.from('<h1>Final Report</h1>\n');
      const blockedPayload = Buffer.from('blocked-deliverable-binary-content');
      const blockedSha = computeSha256(blockedPayload);
      const scratchPy = Buffer.from('print("scratch helper")\n');
      const scratchLog = Buffer.from('cargo clippy log output\n');
      const scratchPySha = computeSha256(scratchPy);
      const scratchLogSha = computeSha256(scratchLog);
      const proxy = await startPutProxy(stack.port, blockedSha, {
        status: 403,
        body: '{"code":"WAF_BLOCKED","message":"Blocked artifact payload"}',
      });
      let runs = 0;
      let daemon: RunningNodeDaemon | undefined;
      t.after(async () => {
        await daemon?.stop().catch(() => {});
        await proxy.close();
        await stack.cleanup();
      });

      daemon = await startNodeDaemon({
        nodeId,
        token: 'resilience-token',
        url: proxy.wsUrl,
        mode: 'remote-cas',
        dataDir: path.join(stack.dir, 'node'),
        env: {},
        emitLogs: false,
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true,
        remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
          makeFakeDriver('codex', async function* (req, _signal, env) {
            runs += 1;
            const cwd = req.cwd!;
            fs.writeFileSync(path.join(cwd, 'main.txt'), 'committed-change\n');
            git(cwd, ['config', 'user.email', 'test@leaf.local']);
            git(cwd, ['config', 'user.name', 'Leaf Test']);
            git(cwd, ['add', 'main.txt']);
            git(cwd, ['commit', '-m', 'remote fix']);

            const deliverablesDir = env.LEAF_DELIVERABLES_DIR ?? '';
            assert.ok(deliverablesDir, 'LEAF_DELIVERABLES_DIR must be injected');
            fs.mkdirSync(deliverablesDir, { recursive: true });
            fs.writeFileSync(path.join(deliverablesDir, 'run_helper.py'), scratchPy);
            fs.writeFileSync(path.join(deliverablesDir, 'js_build.log'), scratchLog);
            fs.writeFileSync(path.join(deliverablesDir, '.env'), 'API_KEY=secret\n');
            fs.writeFileSync(path.join(deliverablesDir, 'report.html'), validReport);
            fs.writeFileSync(path.join(deliverablesDir, 'blocked.bin'), blockedPayload);

            yield {
              type: 'completed',
              runtimeId: 'codex',
              text: 'Committed fix and generated report',
              usage: { inputTokens: 120, outputTokens: 30, costUsd: 0.1 },
              latencyMs: 1,
              timestamp: Date.now(),
            };
          }),
        ]),
      });

      await waitFor(() => stack.gateway.nodeBridge.connectedNodeIds().includes(nodeId), 5_000, 'resilience node connected');
      await new Promise((resolve) => setTimeout(resolve, 250));
      const db = stack.db.raw;
      const now = Date.now();
      db.prepare(`INSERT INTO actors (id,kind,name,status,work_dir,updated_at) VALUES ('res-root','root','root','idle',?,?)`).run(stack.workDir, now);
      db.prepare(
        `INSERT INTO actors (id,kind,name,parent_id,issue_id,status,model,read_only,work_dir,workspace_json,updated_at) VALUES ('res-worker','worker','worker','res-root','I1001','idle','codex',0,?,?,?)`,
      ).run(repo, JSON.stringify({ kind: 'dir', root: repo }), now);
      const posted = Date.now();
      db.prepare(
        `INSERT INTO inbox (target_actor_id,sender_id,kind,ref_id,payload,read_urgency,deliver_at,created_at) VALUES ('res-worker','root','delegate','I1001',?,'now',?,?)`,
      ).run(JSON.stringify({ text: 'fix code and report', preferredNodeId: nodeId }), posted, posted);

      await waitFor(
        () => Boolean(db.prepare(`SELECT drained_at FROM inbox WHERE target_actor_id='res-worker' AND drained_at IS NOT NULL`).get()),
        20_000,
        'resilience turn drained',
      );

      assert.equal(runs, 1, 'turn must settle in one run without discarding git commits');
      assert.equal(proxy.putFailures, 1, 'permanent 403 on blocked.bin must fail fast without retrying');
      assert.equal(proxy.putPaths.includes(`/api/node/cas/${scratchPySha}`), false, 'scratch .py must never be uploaded');
      assert.equal(proxy.putPaths.includes(`/api/node/cas/${scratchLogSha}`), false, 'scratch .log must never be uploaded');
      assert.equal(fs.readFileSync(path.join(repo, 'main.txt'), 'utf8'), 'committed-change\n');

      const hostDelivDir = path.join(stack.workDir, 'deliverables', 'I1001');
      assert.equal(fs.readFileSync(path.join(hostDelivDir, 'report.html'), 'utf8'), '<h1>Final Report</h1>\n');
      assert.equal(fs.existsSync(path.join(hostDelivDir, 'run_helper.py')), false);
      assert.equal(fs.existsSync(path.join(hostDelivDir, 'js_build.log')), false);
      assert.equal(fs.existsSync(path.join(hostDelivDir, '.env')), false);
      assert.equal(fs.existsSync(path.join(hostDelivDir, 'blocked.bin')), false);

      const result = stack.gateway.listNodeTurnResults({ actorId: 'res-worker' })[0];
      assert.equal(result?.outcome, 'ok');
      const outputBlob = result?.outputSha256 ? new LocalCasBlobStore({ rootDir: stack.tracesDir }).getSync(result.outputSha256) : null;
      const output = outputBlob ? (JSON.parse(outputBlob.data.toString('utf8')) as Record<string, unknown>) : null;
      assert.match(String(output?.deliverablesWarning ?? ''), /HTTP PUT 403 \(WAF_BLOCKED: Blocked artifact payload\) \[path=blocked\.bin\]/);
      assert.match(String(output?.deliverablesWarning ?? ''), /skipped\(.*run_helper\.py/);

      const reply = db.prepare(`SELECT payload FROM inbox WHERE target_actor_id='res-root' AND sender_id='res-worker'`).get() as { payload: string } | undefined;
      const replyBody = String(JSON.parse(reply?.payload ?? '{}').body ?? '');
      assert.match(replyBody, /Committed fix and generated report/);
      assert.match(replyBody, /HTTP PUT 403/);
      assert.match(replyBody, /blocked\.bin/);
      assert.equal((db.prepare(`SELECT status FROM actors WHERE id='res-worker'`).get() as { status: string }).status, 'idle');
    });
  });
});

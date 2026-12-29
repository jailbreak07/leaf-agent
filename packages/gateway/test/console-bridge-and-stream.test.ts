import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { findCandidateActorsWithPendingInbox } from '../../cli/src/runner-daemon.ts';
import { startKernel } from '../../kernel/src/index.ts';
import { ReadOnlyLocalStore } from '../../runner/src/store-ro.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { startGateway } from '../src/index.ts';

describe('Console dist config & quiet read ack on close', () => {
  it('resolveConsoleDistDir supports apps/console/dist, LEAF_CONSOLE_DIST_DIR=none, and override=null', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-console-dist-'));
    try {
      const consoleDist = path.join(tmp, 'apps', 'console', 'dist');
      fs.mkdirSync(consoleDist, { recursive: true });
      fs.writeFileSync(path.join(consoleDist, 'index.html'), '<html><script src="/app.js"></script></html>');

      // 1. Explicit LEAF_CONSOLE_DIST_DIR resolves to the configured dist directory
      const configured = loadGatewayConfig({}, {
        LEAF_DATA_DIR: tmp,
        LEAF_CONSOLE_DIST_DIR: consoleDist,
      });
      assert.equal(configured.consoleDistDir, consoleDist);

      // 2. Explicit LEAF_CONSOLE_DIST_DIR=none disables static console hosting
      const disabled = loadGatewayConfig({}, {
        LEAF_DATA_DIR: tmp,
        LEAF_CONSOLE_DIST_DIR: 'none',
      });
      assert.equal(disabled.consoleDistDir, null);

      // 3. Explicit override=null always wins (preserves test isolation)
      const overridden = loadGatewayConfig({ consoleDistDir: null }, {
        LEAF_DATA_DIR: tmp,
        LEAF_CONSOLE_DIST_DIR: consoleDist,
      });
      assert.equal(overridden.consoleDistDir, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('POST /api/issues/:id/close on Owner-visible posts quiet readUrgency=next ack without waking agent', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3508-ack-'));
    const stateDbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath, tracesDir, socketPath });
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath,
      tracesDir,
      socketPath,
      consoleDistDir: null,
      requireAuth: false,
    });
    const baseUrl = gw.address().url;

    try {
      await kernel.server.handleRequest({
        id: 'a1',
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await kernel.server.handleRequest({
        id: 'a2',
        op: 'actor.upsert',
        actor: { id: 'proj1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
      });

      // 1. Informational issue (Owner-visible, created_by=proj1)
      await kernel.server.handleRequest({
        id: 'i1',
        op: 'issue.create',
        issue: {
          id: 'I3508',
          title: 'Sync report for Owner',
          body: 'Summary here',
          status: 'doing',
          exposeToOwner: true,
          createdBy: 'proj1',
          projectId: 'proj1',
        },
      });

      const closeRes = await fetch(`${baseUrl}/api/issues/I3508/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(closeRes.status, 200);
      const closeBody = (await closeRes.json()) as {
        ok: boolean;
        issue: { status: string };
        readAckTarget?: string;
      };
      assert.equal(closeBody.ok, true);
      assert.equal(closeBody.issue.status, 'done');
      assert.equal(closeBody.readAckTarget, 'proj1');

      // Verify quiet inbox row was posted with read_urgency='next' and kind='issue.read',
      // alongside the exposed Owner-authored issue.closed timeline event (drained & seen).
      const inboxRows = kernel.db.raw
        .prepare("SELECT target_actor_id, sender_id, kind, ref_id, read_urgency, drained_at, console_seen_at FROM inbox WHERE ref_id = 'I3508' ORDER BY seq ASC")
        .all() as Array<{
        target_actor_id: string;
        sender_id: string;
        kind: string;
        ref_id: string;
        read_urgency: string;
        drained_at: number | null;
        console_seen_at: number | null;
      }>;
      const readAckRows = inboxRows.filter((r) => r.kind === 'issue.read');
      const closeEventRows = inboxRows.filter((r) => r.kind === 'issue.closed');
      assert.equal(readAckRows.length, 1);
      assert.equal(readAckRows[0]?.target_actor_id, 'proj1');
      assert.equal(readAckRows[0]?.sender_id, 'user');
      assert.equal(readAckRows[0]?.kind, 'issue.read');
      assert.equal(readAckRows[0]?.read_urgency, 'next');
      assert.equal(closeEventRows.length, 1);
      assert.equal(closeEventRows[0]?.target_actor_id, 'user');
      assert.equal(closeEventRows[0]?.sender_id, 'user');
      assert.ok(closeEventRows[0]?.drained_at !== null, 'issue.closed must be pre-drained');
      assert.ok(closeEventRows[0]?.console_seen_at !== null, 'Owner-authored issue.closed must be pre-seen');
      assert.equal(inboxRows.length, 2);

      // Crucially: runner auto-dispatch MUST NOT wake proj1 for a read_urgency='next' ack!
      const ro = new ReadOnlyLocalStore({ dbPath: stateDbPath, tracesDir });
      try {
        const wakeable = findCandidateActorsWithPendingInbox(ro, Date.now());
        assert.deepEqual(wakeable, [], 'readUrgency=next quiet ack must never wake the target agent');
      } finally {
        ro.close();
      }

      // Quiet issue.read ack must also be excluded from issue detail replies
      const detailRes = await fetch(`${baseUrl}/api/issues/I3508`);
      assert.equal(detailRes.status, 200);
      const detailBody = (await detailRes.json()) as { replies?: Array<{ kind?: string }> };
      const detailReplies = detailBody.replies ?? [];
      assert.equal(
        detailReplies.filter((r) => r.kind === 'issue.read').length,
        0,
        'GET /api/issues/I3508 must return zero issue.read rows',
      );
      assert.equal(
        detailReplies.filter((r) => r.kind !== 'issue.closed').length,
        0,
        'GET /api/issues/I3508 must hide quiet issue.read ack',
      );

      // 2. Internal non-user issue close must NOT emit an issue.read ack
      await kernel.server.handleRequest({
        id: 'i2',
        op: 'issue.create',
        issue: {
          id: 'I3599',
          title: 'Internal task',
          body: 'Work',
          status: 'doing',
          assigneeId: 'proj1',
          createdBy: 'agent1',
          projectId: 'proj1',
        },
      });
      const internalClose = await fetch(`${baseUrl}/api/issues/I3599/close`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(internalClose.status, 200);
      const internalBody = (await internalClose.json()) as { readAckTarget?: string };
      assert.equal(internalBody.readAckTarget, undefined);
      const internalRows = kernel.db.raw
        .prepare("SELECT * FROM inbox WHERE ref_id = 'I3599' AND kind = 'issue.read'")
        .all();
      assert.equal(internalRows.length, 0);
    } finally {
      await gw.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

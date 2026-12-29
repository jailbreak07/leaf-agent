import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BoundaryClient } from '../src/index.ts';
import { makeTmpDir } from './helpers/tmp.ts';
import { sleep, waitFor } from './helpers/async.ts';

describe('BoundaryClient UDS disconnect notification', () => {
  it('BoundaryClient.onDisconnect fires once on unexpected UDS drop and never on explicit close()', async () => {
    const tmpDir = makeTmpDir('leaf-uds-dc-');
    const sockPath = path.join(tmpDir, 'mock-kernel.sock');
    const serverSockets = new Set<net.Socket>();
    const udsServer = net.createServer((sock) => {
      serverSockets.add(sock);
      sock.on('error', () => {});
      sock.on('close', () => serverSockets.delete(sock));
    });

    await new Promise<void>((resolve) => udsServer.listen(sockPath, resolve));
    const client = new BoundaryClient(sockPath);

    try {
      const reasons: string[] = [];
      const unsub = client.onDisconnect((reason) => reasons.push(reason));

      // 1. Explicit close() must NOT fire onDisconnect
      await client.connect();
      await client.close();
      await sleep(30);
      assert.equal(reasons.length, 0, 'explicit close() must not trigger onDisconnect');

      // 2. Unexpected server-side socket drop MUST fire onDisconnect exactly once
      await client.connect();
      assert.equal(serverSockets.size, 1);
      for (const s of serverSockets) {
        s.destroy(new Error('peer reset'));
      }
      await waitFor(() => reasons.length > 0, 1000, 'onDisconnect on unexpected UDS drop');
      await sleep(40);
      assert.equal(reasons.length, 1, 'onDisconnect must fire once per socket drop');
      assert.ok(reasons[0]!.length > 0);

      // 3. Unsubscribe prevents further callbacks
      unsub();
      await client.connect();
      for (const s of serverSockets) {
        s.destroy();
      }
      await sleep(40);
      assert.equal(reasons.length, 1, 'unsubscribed disconnect handler must not fire');
    } finally {
      await client.close().catch(() => {});
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => udsServer.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

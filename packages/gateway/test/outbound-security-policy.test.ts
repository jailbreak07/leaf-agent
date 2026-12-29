import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import {
  GatewayRoStore,
  OutboundDispatcher,
  UnixKernelBridge,
  type OutboundChannelAdapter,
} from '../src/index.ts';

describe('Gateway OutboundDispatcher unified sensitive-path enforcement', () => {
  let tmpDir: string;
  let dbPath: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let roStore: GatewayRoStore;
  let bridge: UnixKernelBridge;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-sec-policy-'));
    dbPath = path.join(tmpDir, 'state.db');
    socketPath = path.join(tmpDir, 'kernel.sock');
    kernelDb = openKernelDb(dbPath);
    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();
    roStore = new GatewayRoStore({ dbPath, tracesDir: path.join(tmpDir, 'traces') });
    bridge = new UnixKernelBridge(socketPath);
  });

  afterEach(async () => {
    roStore.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks all sensitive attachment paths fail-closed before adapter.send() and delivers normal deliverables', async () => {
    const sentPaths: string[] = [];
    const logs: Array<Record<string, unknown>> = [];

    const mockAdapter: OutboundChannelAdapter = {
      channel: 'mock',
      async send(msg) {
        for (const att of msg.attachments ?? []) {
          if (att.localPath) sentPaths.push(att.localPath);
        }
        return { ok: true, channel: 'mock', externalMessageId: `ext_${sentPaths.length}`, deliveredAt: Date.now() };
      },
    };

    const dispatcher = new OutboundDispatcher({
      store: roStore,
      bridge,
      outboundAdapters: [mockAdapter],
      channel: 'mock',
      defaultChatId: 'chat_1',
      baseBackoffMs: 60_000,
      maxBackoffMs: 60_000,
      log: (entry) => logs.push(entry),
    });

    const blockedAttachmentPaths = [
      '/work/certs/server.pem',
      '/work/certs/api.key',
      '/work/certs/bundle.p12',
      '/work/secrets/foo.txt',
      '/work/my-credentials.json',
      '/work/handover-jd.json',
      '/work/sub/.env',
      '/work/.env.production',
      '~/.ssh/id_rsa',
      '/work/login.keychain-db',
      '/work/.hidden-cred',
      '~/.config/tool/auth.json',
    ];

    for (const localPath of blockedAttachmentPaths) {
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: {
          channel: 'mock',
          conversationId: 'chat_1',
          text: 'trying to send sensitive file',
          attachments: [{ kind: 'file', name: path.basename(localPath), localPath }],
        },
      });
    }

    const blockedDelivered = await dispatcher.pollOnce();
    assert.equal(blockedDelivered, 0);
    assert.deepEqual(sentPaths, [], 'No sensitive attachment may ever reach adapter.send()');

    const deniedLogs = logs.filter(
      (e) => e.event === 'gateway.outbound.failed' && e.code === 'OUTBOUND_MEDIA_PATH_DENIED',
    );
    assert.equal(
      deniedLogs.length,
      blockedAttachmentPaths.length,
      `Expected ${blockedAttachmentPaths.length} OUTBOUND_MEDIA_PATH_DENIED logs, got ${deniedLogs.length}`,
    );

    // Normal deliverables must pass cleanly
    const allowedAttachmentPaths = [
      '/work/deliver/report.html',
      '/work/deliver/chart.png',
      '/work/src/index.ts',
      '/work/docs/README.md',
    ];
    for (const localPath of allowedAttachmentPaths) {
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: {
          channel: 'mock',
          conversationId: 'chat_1',
          text: `Deliverable: ${path.basename(localPath)}`,
          attachments: [{ kind: 'file', name: path.basename(localPath), localPath }],
        },
      });
    }

    const okDelivered = await dispatcher.pollOnce();
    assert.equal(okDelivered, allowedAttachmentPaths.length);
    assert.deepEqual(sentPaths, allowedAttachmentPaths);
  });

  it('allows $HOME/.leaf/attachments when passed in workFileRoots and blocks on-disk symlinks/hardlinks for non-Feishu adapters', async () => {
    const sentPaths: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const mockAdapter: OutboundChannelAdapter = {
      channel: 'mock',
      async send(msg) {
        for (const att of msg.attachments ?? []) {
          if (att.localPath) sentPaths.push(att.localPath);
        }
        return { ok: true, channel: 'mock', externalMessageId: `ext_${sentPaths.length}`, deliveredAt: Date.now() };
      },
    };

    const leafAttachDir = path.join(os.homedir(), '.leaf', 'attachments');
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const realFile = path.join(workDir, 'chart.png');
    const symFile = path.join(workDir, 'sym-chart.png');
    const hlSrc = path.join(workDir, 'hl-src.png');
    const hlFile = path.join(workDir, 'hl-chart.png');
    fs.writeFileSync(realFile, 'PNG-BYTES\n');
    fs.symlinkSync(realFile, symFile);
    fs.writeFileSync(hlSrc, 'HL-BYTES\n');
    fs.linkSync(hlSrc, hlFile);

    const dispatcher = new OutboundDispatcher({
      store: roStore,
      bridge,
      outboundAdapters: [mockAdapter],
      channel: 'mock',
      defaultChatId: 'chat_1',
      workFileRoots: [workDir, leafAttachDir],
      baseBackoffMs: 60_000,
      maxBackoffMs: 60_000,
      log: (entry) => logs.push(entry),
    });

    // Symlink and hardlink on disk are rejected before adapter.send()
    for (const badPath of [symFile, hlFile]) {
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: {
          channel: 'mock',
          conversationId: 'chat_1',
          text: 'bad attachment',
          attachments: [{ kind: 'image', name: path.basename(badPath), localPath: badPath }],
        },
      });
    }
    assert.equal(await dispatcher.pollOnce(), 0);
    assert.deepEqual(sentPaths, []);
    assert.equal(
      logs.filter((e) => e.event === 'gateway.outbound.failed' && e.code === 'OUTBOUND_MEDIA_PATH_DENIED').length,
      2,
    );

    // $HOME/.leaf/attachments/chart.png (synthetic or real) and normal workDir file succeed
    const homeAttachment = path.join(leafAttachDir, 'chart.png');
    for (const goodPath of [homeAttachment, realFile]) {
      await bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: {
          channel: 'mock',
          conversationId: 'chat_1',
          text: 'good attachment',
          attachments: [{ kind: 'image', name: path.basename(goodPath), localPath: goodPath }],
        },
      });
    }
    assert.equal(await dispatcher.pollOnce(), 2);
    assert.deepEqual(sentPaths, [homeAttachment, realFile]);
  });
});

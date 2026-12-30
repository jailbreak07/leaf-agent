import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { OutboundDispatcher, type GatewayRoStore, type ImInboundMessage, type KernelWriteBridge } from '../../gateway/src/index.ts';
import { FeishuAdapter, loadFeishuConfigFromEnv, type FeishuAdapterConfig } from '../src/index.ts';
import { resolveFeishuConfig } from '../src/config.ts';
import { decodeFrame, encodeFrame, FeishuFragments, type FeishuFrame } from '../src/ws-frame.ts';
import { createTmpTracker, jsonRes, makeSignalAwareHang, makeWebhookEvent, SAMPLE_PNG, testAdapterContext, waitFor } from './helpers.ts';

const realWebSocket = globalThis.WebSocket;
const sockets: TestSocket[] = [];
const adapters: FeishuAdapter[] = [];
const tmp = createTmpTracker();

function frame(data: string, patch: Partial<FeishuFrame> = {}): FeishuFrame {
  return {
    seqId: 18446744073709551614n, logId: 9007199254740993n, service: 10001, method: 1,
    headers: [['type', 'event'], ['instance_id', 'abc']], payload: Buffer.from(data), ...patch,
  };
}

class TestSocket {
  readonly url: string;
  readonly sent: FeishuFrame[] = [];
  binaryType?: string;
  closed = false;
  onopen?: () => void;
  onmessage?: (event: { data: ArrayBuffer }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(data: Buffer) { this.sent.push(decodeFrame(data)); }
  close() { this.closed = true; }
  push(input: FeishuFrame) {
    this.onmessage?.({ data: Uint8Array.from(encodeFrame(input)).buffer });
  }
  async event(data: string, code = 200) {
    const prev = this.sent.length;
    this.push(frame(data));
    await waitFor(() => this.sent.length > prev);
    const ack = this.sent[prev]!;
    assert.equal(ack.method, 1);
    assert.equal(ack.logId, 9007199254740993n);
    assert.equal(ack.seqId, 18446744073709551614n);
    assert.equal(new Map(ack.headers).get('instance_id'), 'abc');
    assert.match(new Map(ack.headers).get('biz_rt')!, /^\d+$/);
    assert.deepEqual(JSON.parse(ack.payload.toString()), { code });
  }
}

function event(id: string, opts: Partial<Parameters<typeof makeWebhookEvent>[0]> = {}): string {
  return makeWebhookEvent({ eventId: 'evt_' + id, messageId: 'om_' + id, chatId: 'oc_dm', ...opts });
}

function fixture() {
  const dir = tmp.mkTmp('leaf-fs-ws-');
  const vault = path.join(dir, 'vault', 'feishu', 'cli_demo');
  const tokenFile = path.join(vault, 'pairing.token');
  const ownerFile = path.join(vault, 'owner.json');
  const requests: Array<{ url: string; body: unknown; method?: string }> = [];
  const texts: Array<{ chat: string; text: string }> = [];
  const inbound: ImInboundMessage[] = [];
  const logs: unknown[] = [];
  const config: FeishuAdapterConfig = {
    appId: 'cli_demo', appSecret: 'private-fixture', inboundMode: 'websocket',
    stateDbPath: path.join(dir, 'gateway-im-state.db'), ackReactionEmoji: '', botOpenId: 'ou_bot',
    log: (...args) => logs.push(args),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      requests.push({ url, body, method: init?.method });
      if (url.endsWith('/callback/ws/endpoint')) {
        return jsonRes({ code: 0, data: {
          URL: 'wss://socket.invalid/ws?service_id=10001&ticket=private-ticket',
          ClientConfig: { PingInterval: 120, ReconnectInterval: 1, ReconnectNonce: 0, ReconnectCount: -1 },
        } });
      }
      if (url.includes('/tenant_access_token/')) return jsonRes({ code: 0, tenant_access_token: 'token', expire: 7200 });
      if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
        if (body.msg_type === 'text') texts.push({ chat: body.receive_id, text: JSON.parse(body.content).text });
        return jsonRes({ code: 0, data: { message_id: 'om_sent' } });
      }
      throw new Error('Unexpected API request');
    },
  };
  const ctx = {
    ...testAdapterContext,
    onInbound: async (message: ImInboundMessage) => {
      inbound.push(message);
      return { inboxSeq: inbound.length, syncSeq: inbound.length };
    },
  };
  function create(extra: Partial<FeishuAdapterConfig> = {}) {
    const adapter = new FeishuAdapter({ ...config, ...extra });
    adapters.push(adapter);
    return adapter;
  }
  async function start(adapter: FeishuAdapter) {
    const n = sockets.length;
    await adapter.start(ctx);
    await waitFor(() => Boolean(sockets[n]?.sent.length));
    return sockets[n]!;
  }
  return { tokenFile, ownerFile, config, logs, create, start, requests, texts, inbound, ctx };
}

describe('Feishu long connection', () => {
  beforeEach(() => { globalThis.WebSocket = TestSocket as unknown as typeof WebSocket; });
  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.stop();
    sockets.length = 0;
    globalThis.WebSocket = realWebSocket;
    tmp.cleanup();
  });

  it('keeps webhook as default, normalizes both aliases, and matches an independent protobuf fixture', () => {
    const env = { LEAF_FEISHU_APP_ID: 'cli_demo', LEAF_FEISHU_APP_SECRET: 'test' };
    assert.equal(loadFeishuConfigFromEnv(env)?.inboundMode, 'webhook');
    for (const value of [' WS ', 'WebSocket']) {
      const cfg = loadFeishuConfigFromEnv({ ...env, LEAF_FEISHU_INBOUND_MODE: value });
      assert.equal(cfg?.inboundMode, 'ws');
      assert.equal(cfg.defaultChatId, null);
    }
    assert.equal(resolveFeishuConfig({ appId: 'test', appSecret: 'secret', inboundMode: 'websocket' }).inboundMode, 'ws');
    // Produced with protobufjs from the official pbbp2 Frame field numbers/types.
    const fixture = Buffer.from(
      '08feffffffffffffffff0110818080808080801018914e20012a0d0a047479706512056576656e742a120a0b696e7374616e63655f6964' +
      '12036162633204757466383a106170706c69636174696f6e2f6a736f6e420c7b22636f6465223a3230307d4a057472616365', 'hex');
    const expected = frame('{"code":200}', { encoding: 'utf8', payloadType: 'application/json', logIdNew: 'trace' });
    assert.deepEqual(decodeFrame(fixture), expected);
    assert.deepEqual(encodeFrame(expected), fixture);
    assert.throws(() => decodeFrame(fixture.subarray(0, -1)), /Invalid/);
    assert.throws(() => decodeFrame(Buffer.alloc(12, 0xff)), /Invalid/);
  });

  it('bootstraps at the API origin, handles pings, fragmented events, retries and duplicate delivery', async () => {
    const f = fixture();
    const adapter = f.create({ ownerOpenId: 'ou_owner_1', apiBase: 'https://open.larksuite.com/open-apis' });
    const socket = await f.start(adapter);
    assert.deepEqual(f.requests, [{
      url: 'https://open.larksuite.com/callback/ws/endpoint', method: 'POST',
      body: { AppID: 'cli_demo', AppSecret: 'private-fixture' },
    }]);
    assert.equal(adapter.health().status, 'ready');
    assert.equal(socket.binaryType, 'arraybuffer');
    assert.equal(socket.sent[0]?.method, 0);
    assert.equal(socket.sent[0]?.service, 10001);
    assert.deepEqual(socket.sent[0]?.headers, [['type', 'ping']]);
    socket.push(frame('', { method: 0, headers: [['type', 'ping']] }));
    assert.deepEqual(socket.sent[1]?.headers, [['type', 'pong']]);
    assert.equal(await adapter.pollInboundOnce(), 0);
    assert.equal(fs.existsSync(f.tokenFile), false);

    const payload = Buffer.from(event('frag', { content: { text: '图文测试' } }));
    const split = payload.indexOf('图') + 1;
    const fragment = (seq: number) => frame('', {
      headers: [['type', 'event'], ['message_id', 'frame1'], ['sum', '2'], ['seq', String(seq)]],
      payload: seq ? payload.subarray(split) : payload.subarray(0, split),
    });
    socket.push(fragment(1));
    socket.push(fragment(1));
    assert.equal(socket.sent.length, 2);
    socket.push(fragment(0));
    await waitFor(() => socket.sent.length === 3);
    assert.equal(JSON.parse(socket.sent[2]!.payload.toString()).code, 200);
    assert.equal(f.inbound[0]?.text, '图文测试');
    await socket.event(event('frag', { eventId: 'another' }));
    await socket.event(event('other', { senderOpenId: 'ou_stranger' }));
    await socket.event(event('other_app').replace('"header":{', '"header":{"app_id":"cli_wrong",'));
    await socket.event(event('ignored').replace('im.message.receive_v1', 'im.other'));
    assert.equal(f.inbound.length, 1);
    assert.equal(adapter.getLastConversationId(), 'oc_dm');

    const deliver = f.ctx.onInbound;
    f.ctx.onInbound = async () => { throw new Error('temporary failure'); };
    await socket.event(event('retry'), 500);
    f.ctx.onInbound = deliver;
    await socket.event(event('retry'));
    assert.equal(f.inbound.length, 2);
    await socket.event('invalid-json', 500);
    assert.doesNotMatch(JSON.stringify(f.logs), /private-ticket|private-fixture/);
  });

  it('holds text behind a slow image while another chat and ping still pass', async () => {
    const f = fixture();
    const release = Promise.withResolvers<void>();
    let downloading = false;
    const adapter = f.create({
      ownerOpenId: 'ou_owner_1',
      attachmentsDir: tmp.mkTmp('leaf-fs-ws-media-'),
      fetchImpl: async (input, init) => {
        if (!String(input).includes('/resources/')) return f.config.fetchImpl!(input, init);
        downloading = true;
        await release.promise;
        return new Response(new Uint8Array(SAMPLE_PNG), { headers: { 'Content-Type': 'image/png' } });
      },
    });
    const socket = await f.start(adapter);
    try {
      socket.push(frame(event('image', { messageType: 'image', content: { image_key: 'img_one' } }), { seqId: 1n }));
      await waitFor(() => downloading);
      socket.push(frame(event('text', { content: { text: '请按上图处理' } }), { seqId: 2n }));
      socket.push(frame(event('other', { chatId: 'oc_other' }), { seqId: 3n }));
      socket.push(frame('', { method: 0, headers: [['type', 'ping']] }));
      assert.deepEqual(socket.sent.at(-1)?.headers, [['type', 'pong']]);
      await waitFor(() => socket.sent.filter(ack => ack.method === 1).length === 3);
      assert.deepEqual(f.inbound.map(m => m.externalMessageId), ['om_other']);
      assert.deepEqual(
        socket.sent
          .filter(ack => ack.method === 1)
          .map(ack => [ack.seqId, JSON.parse(ack.payload.toString()).code])
          .sort((a, b) => Number(a[0]) - Number(b[0])),
        [[1n, 200], [2n, 200], [3n, 200]],
      );
    } finally {
      release.resolve();
    }
    await waitFor(() => f.inbound.length === 3 && socket.sent.length === 5);
    assert.deepEqual(f.inbound.map(m => m.externalMessageId), ['om_other', 'om_image', 'om_text']);
    assert.deepEqual(fs.readFileSync(f.inbound[1]!.attachments![0]!.localPath!), SAMPLE_PNG);
    assert.equal(f.inbound[2]!.text, '请按上图处理');
  });

  it('releases the next queued message after a dispatch error and accepts a retry', async () => {
    const f = fixture();
    const release = Promise.withResolvers<void>();
    const deliver = f.ctx.onInbound;
    let held = false;
    f.ctx.onInbound = async message => {
      if (message.externalMessageId === 'om_fail' && !held) {
        held = true;
        await release.promise;
        throw new Error('temporary failure');
      }
      return deliver(message);
    };
    const socket = await f.start(f.create({ ownerOpenId: 'ou_owner_1' }));
    try {
      socket.push(frame(event('fail'), { seqId: 1n }));
      await waitFor(() => held);
      socket.push(frame(event('next'), { seqId: 2n }));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(f.inbound.length, 0);
    } finally {
      release.resolve();
    }
    await waitFor(() => socket.sent.length === 3);
    assert.deepEqual(socket.sent.slice(1).map(ack => [ack.seqId, JSON.parse(ack.payload.toString()).code]), [[1n, 500], [2n, 200]]);
    await socket.event(event('fail'));
    assert.deepEqual(f.inbound.map(m => m.externalMessageId), ['om_next', 'om_fail']);
  });

  it('keeps ping responsive at the queue limit and skips queued work on stop', async () => {
    const f = fixture();
    const release = Promise.withResolvers<void>();
    const deliver = f.ctx.onInbound;
    f.ctx.onInbound = async message => {
      const receipt = await deliver(message);
      await release.promise;
      return receipt;
    };
    const adapter = f.create({ ownerOpenId: 'ou_owner_1' });
    const socket = await f.start(adapter);
    try {
      for (let i = 0; i < 64; i++) socket.push(frame(event(String(i))));
      await waitFor(() => f.inbound.length > 0);
      socket.push(frame('', { method: 0, headers: [['type', 'ping']] }));
      assert.deepEqual(socket.sent.at(-1)?.headers, [['type', 'pong']]);
      assert.equal(socket.closed, false);
      socket.push(frame(event('overflow'), { seqId: 999n }));
      await waitFor(() => socket.sent.some(ack => ack.seqId === 999n));
      assert.equal(socket.closed, false, '64-slot overflow must apply 500 backpressure without tearing down WebSocket');
      const overflowAck = socket.sent.find(ack => ack.seqId === 999n)!;
      assert.deepEqual(JSON.parse(overflowAck.payload.toString()), { code: 500 });
      const stopped = adapter.stop();
      release.resolve();
      await stopped;
      assert.deepEqual(f.inbound.map(m => m.externalMessageId), ['om_0']);
    } finally {
      release.resolve();
    }
  });

  it('bounds fragment counts and discards expired assemblies', () => {
    const parts = new FeishuFragments();
    const headers = new Map([['sum', '2'], ['seq', '0'], ['message_id', 'message']]);
    assert.equal(parts.collect(headers, Buffer.from('old'), 0), null);
    headers.set('seq', '1');
    assert.equal(parts.collect(headers, Buffer.from('end'), 31_000), null);
    headers.set('seq', '0');
    assert.equal(parts.collect(headers, Buffer.from('new'), 31_001)?.toString(), 'newend');
    headers.set('sum', '1000000');
    assert.throws(() => parts.collect(headers, Buffer.alloc(0), 32_000), /Invalid/);
  });

  it('waits for the inbound commit before ACK, requests retry during a claim and drains on stop', async () => {
    const f = fixture();
    const adapter = f.create({ ownerOpenId: 'ou_owner_1' });
    const gate = Promise.withResolvers<void>();
    f.ctx.onInbound = async (message) => {
      f.inbound.push(message);
      await gate.promise;
      return { inboxSeq: 1, syncSeq: 1 };
    };
    const socket = await f.start(adapter);
    try {
      socket.push(frame(event('held')));
      await waitFor(() => f.inbound.length === 1);
      assert.equal(socket.sent.length, 1); // only the initial ping
      await socket.event(event('held'), 500);
      const stopped = adapter.stop();
      assert.ok(socket.closed);
      gate.resolve();
      await stopped;
      assert.equal(socket.sent.length, 2);
    } finally {
      gate.resolve();
    }
    const next = await f.start(adapter);
    await next.event(event('held'));
    assert.equal(f.inbound.length, 1);
  });

  for (const pairing of [true, false]) {
    it(`retains outbound rows until ${pairing ? 'pairing' : 'the first Owner DM'} and sends them in order`, async () => {
      const f = fixture();
      const adapter = f.create(pairing ? {} : { ownerOpenId: 'ou_owner_1' });
      const socket = await f.start(adapter);
      let now = 1000;
      const rows = [1, 2].map(seq => ({ seq, senderId: 'root', kind: 'message', refId: null, payload: { text: 'reply ' + seq } }));
      const drained: number[] = [];
      const logs: Record<string, unknown>[] = [];
      const dispatcher = new OutboundDispatcher({
        store: {
          listPendingUserInbox: () => rows.filter(row => !drained.includes(row.seq)),
          getLatestInboundConversation: () => null,
        } as unknown as GatewayRoStore,
        bridge: {
          async drainInbox(seqs: number[]) { drained.push(...seqs); return { drained: seqs.length, syncSeq: 0 }; },
        } as KernelWriteBridge,
        env: {}, now: () => now, outboundAdapters: [adapter], log: entry => logs.push(entry),
      });
      for (now of [1000, 32_000, 63_000, 94_000]) assert.equal(await dispatcher.pollOnce(), 0);
      assert.deepEqual(drained, []);
      const code = pairing ? 'OWNER_NOT_CONFIGURED' : 'MISSING_CONVERSATION_ID';
      assert.ok(logs.some(row => row.retryable === true && row.code === code));
      const direct = await adapter.send({ channel: 'feishu', conversationId: '', text: 'pending' });
      assert.equal(direct.error?.code, code);
      assert.equal(direct.error?.retryable, true);
      assert.ok(!f.requests.some(req => req.url.includes('/im/v1/messages')));
      const text = pairing ? '/pair ' + fs.readFileSync(f.tokenFile, 'utf8').trim() : 'hello';
      await socket.event(event('first', { content: { text } }));
      // Do not advance the clock. Pairing clears the current wait immediately.
      assert.equal(await dispatcher.pollOnce(), 2);
      assert.equal(await dispatcher.pollOnce(), 0);
      assert.deepEqual(drained, [1, 2]);
      const posts = f.requests.map(r => r.body as { msg_type?: string; receive_id?: string; content: string })
        .filter(body => body.msg_type === 'post');
      assert.deepEqual(posts.map(body => body.receive_id), ['oc_dm', 'oc_dm']);
      assert.match(posts[0]!.content, /reply 1/);
      assert.match(posts[1]!.content, /reply 2/);
    });
  }

  it('keeps a missing target permanent when neither an Owner nor pairing is configured', async () => {
    const adapter = fixture().create({ inboundMode: 'webhook' });
    assert.equal(adapter.getConversationWaitError(null), null);
    const result = await adapter.send({ channel: 'feishu', conversationId: '', text: 'no target' });
    assert.equal(result.error?.code, 'MISSING_CONVERSATION_ID');
    assert.equal(result.error?.retryable, false);
  });

  it('pairs only explicit user DMs, keeps the code local and restores the private reply target after restart', async () => {
    const f = fixture();
    const adapter = f.create({ verificationToken: 'vtok_test' });
    const socket = await f.start(adapter);
    const code = fs.readFileSync(f.tokenFile, 'utf8').trim();
    assert.match(code, /^[0-9a-f]{32}$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(f.tokenFile).mode & 0o077, 0);
    const command = { content: { text: '/pair ' + code } };
    assert.equal((await adapter.handleWebhook({}, event('http', command))).code, 'WEBHOOK_DISABLED');
    await socket.event(event('group', { ...command, chatId: 'oc_group', chatType: 'group' }));
    await socket.event(event('bot', { ...command, senderType: 'app' }));
    const flat = JSON.parse(event('flat', command));
    flat.event.sender = { sender_type: 'user', id: 'ou_untrusted' };
    await socket.event(JSON.stringify(flat));
    await socket.event(event('missing', command).replace('"chat_type":"p2p",', ''));
    assert.equal(f.texts.length, 0);
    await socket.event(event('wrong', { content: { text: '/pair invalid' } }));
    await socket.event(event('noopen', { ...command, senderIdObj: { user_id: 'u_missing' } }));
    await socket.event(event('unbound', { chatId: 'oc_other', senderOpenId: 'ou_other' }));
    assert.equal(f.texts[2]?.chat, 'oc_other');
    assert.match(f.texts[2]!.text, /私聊.*\/pair/);
    assert.equal(adapter.getLastConversationId(), null);
    assert.equal(fs.existsSync(f.ownerFile), false);
    assert.equal((await adapter.send({ channel: 'feishu', conversationId: 'oc_other', text: 'private' })).ok, false);
    await socket.event(event('bind', command));
    assert.match(f.texts.at(-1)!.text, /配对成功/);
    assert.equal(fs.existsSync(f.tokenFile), false);
    assert.equal(JSON.parse(fs.readFileSync(f.ownerFile, 'utf8')).ownerOpenId, 'ou_owner_1');
    assert.equal(adapter.getLastConversationId(), 'oc_dm');
    await socket.event(event('reuse', { ...command, senderOpenId: 'ou_other', chatId: 'oc_other' }));
    await socket.event(event('replay', command));
    assert.equal(f.inbound.length, 0);
    await socket.event(event('first'));
    assert.equal(f.inbound[0]?.senderId, 'ou_owner_1');
    assert.equal(f.inbound[0]?.channelMeta?.isOwner, true);
    await adapter.stop();
    assert.equal(socket.closed, true);
    const next = f.create();
    const restarted = await f.start(next);
    assert.equal(next.getLastConversationId(), 'oc_dm');
    assert.equal(fs.existsSync(f.tokenFile), false);
    await restarted.event(event('first'));
    await restarted.event(event('not_owner', { senderOpenId: 'ou_other', chatId: 'oc_other' }));
    await restarted.event(event('group_plain', { chatType: 'group', chatId: 'oc_group' }));
    await restarted.event(event('mention', {
      chatType: 'group', chatId: 'oc_group', content: { text: '@_user_1 你好' },
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Leaf' }],
    }));
    assert.equal(f.inbound.length, 2);
    assert.equal(f.inbound[1]?.text, '你好');
    assert.equal(next.getLastConversationId(), 'oc_dm');
    await restarted.event(event('after'));
    assert.equal(f.inbound.length, 3);
    assert.equal(JSON.stringify([f.logs, f.texts, f.inbound, next.health()]).includes(code), false);
  });

  it('scopes a binding to one app even when another app reuses the IM store', async () => {
    const f = fixture();
    const old = f.create();
    const first = await f.start(old);
    const code = fs.readFileSync(f.tokenFile, 'utf8').trim();
    await first.event(event('bind', { content: { text: '/pair ' + code } }));
    await old.stop();
    const adapter = f.create({ appId: 'cli_second' });
    const socket = await f.start(adapter);
    await socket.event(event('other', { content: { text: '/pair ' + code } }));
    await socket.event(event('normal'));
    assert.equal(f.inbound.length, 0);
    assert.equal(adapter.getLastConversationId(), null);
    assert.match(f.texts.at(-1)!.text, /尚未配对/);
  });

  it('honors the supplied LEAF_DATA_DIR without an IM store', async () => {
    const f = fixture();
    const dataDir = tmp.mkTmp('leaf-fs-ws-data-');
    const env = loadFeishuConfigFromEnv({
      LEAF_DATA_DIR: dataDir, LEAF_FEISHU_APP_ID: 'cli_data', LEAF_FEISHU_APP_SECRET: 'fixture',
      LEAF_FEISHU_INBOUND_MODE: 'ws',
    })!;
    const adapter = f.create({ ...env, stateDbPath: null });
    await f.start(adapter);
    assert.ok(fs.existsSync(path.join(dataDir, 'vault', 'feishu', 'cli_data', 'pairing.token')));
    assert.equal(fs.existsSync(f.tokenFile), false);
  });

  it('refuses a symlinked pairing directory', async () => {
    const f = fixture();
    const target = tmp.mkTmp('leaf-fs-ws-link-');
    fs.mkdirSync(path.dirname(path.dirname(f.tokenFile)), { recursive: true, mode: 0o700 });
    fs.symlinkSync(target, path.dirname(f.tokenFile), 'junction');
    const adapter = f.create();
    await adapter.start(f.ctx);
    assert.equal(adapter.health().status, 'degraded');
    assert.equal(f.requests.length, 0);
    assert.deepEqual(fs.readdirSync(target), []);
  });

  it('fails closed on invalid binding, while configured ownerUserId always wins and never starts pairing', async () => {
    const f = fixture();
    fs.mkdirSync(path.dirname(f.ownerFile), { recursive: true });
    fs.writeFileSync(f.ownerFile, '{}', { mode: 0o600 });
    const bad = f.create();
    await bad.start(f.ctx);
    assert.equal(bad.health().status, 'degraded');
    assert.equal(sockets.length, 0);
    await bad.stop();
    const adapter = f.create({ ownerUserId: 'u_owner' });
    const socket = await f.start(adapter);
    await socket.event(event('wrong'));
    await socket.event(event('right', { senderIdObj: { user_id: 'u_owner' } }));
    assert.equal(f.inbound.length, 1);
    assert.equal(f.inbound[0]?.senderId, 'u_owner');
    assert.equal(f.texts.length, 0);
    assert.equal(fs.existsSync(f.tokenFile), false);
  });

  it('uses pong config, reconnects after missing pong and cancels backoff on stop', async () => {
    const f = fixture();
    const adapter = f.create({ ownerOpenId: 'ou_owner_1' });
    const socket = await f.start(adapter);
    socket.push(frame('{"PingInterval":1}', { method: 0, headers: [['type', 'pong']] }));
    await waitFor(() => socket.sent.length === 2, 3000);
    await waitFor(() => socket.closed, 3000);
    assert.equal(adapter.health().status, 'degraded');
    await waitFor(() => sockets.length === 2, 3000);
    assert.equal(f.requests.length, 2);
    assert.equal(adapter.health().status, 'ready');
    const second = sockets[1]!;
    second.onerror?.();
    second.onclose?.();
    await waitFor(() => adapter.health().status === 'degraded');
    await adapter.stop();
    second.push(frame(event('late')));
    assert.equal(f.inbound.length, 0);
    assert.equal(adapter.health().status, 'stopped');
    assert.equal(f.requests.length, 2);
  });

  it('cancels bootstrap on stop and avoids overlapping sockets on repeated start', async () => {
    const f = fixture();
    let aborted = false;
    const stuck = f.create({
      ownerOpenId: 'ou_test',
      fetchImpl: async (_, init) => makeSignalAwareHang(init?.signal, () => { aborted = true; }),
    });
    await stuck.start(f.ctx);
    await stuck.stop();
    assert.equal(aborted, true);
    const adapter = f.create();
    const first = await f.start(adapter);
    const original = fs.readFileSync(f.tokenFile, 'utf8');
    const second = await f.start(adapter);
    assert.equal(first.closed, true);
    assert.equal(second.closed, false);
    assert.equal(fs.readFileSync(f.tokenFile, 'utf8'), original);
    await adapter.stop();
    assert.equal(second.closed, true);
  });

  it('rejects insecure endpoints and keeps endpoint credentials out of logs and health', async () => {
    const f = fixture();
    const adapter = f.create({
      ownerOpenId: 'ou_owner_1',
      fetchImpl: async () => jsonRes({ code: 0, data: { URL: 'ws://example.invalid/?service_id=1&ticket=private-ticket' } }),
    });
    await adapter.start(f.ctx);
    await waitFor(() => adapter.health().detail?.includes('重试') === true);
    assert.equal(sockets.length, 0);
    assert.doesNotMatch(JSON.stringify([f.logs, adapter.health()]), /private-ticket|private-fixture/);
  });

  it('surfaces Feishu WS credential/auth errors (e.g. code 10003 / HTTP 401) in health().detail instead of generic disconnect text', async () => {
    const f = fixture();
    const adapter = f.create({
      ownerOpenId: 'ou_owner_1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 10003, msg: 'invalid app_secret: private-fixture' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    await adapter.start(f.ctx);
    await waitFor(() => adapter.health().detail?.includes('10003') === true);
    const health = adapter.health();
    assert.equal(health.status, 'degraded');
    assert.match(health.detail ?? '', /鉴权失败.*code=10003/);
    assert.notEqual(health.detail, '飞书长连接已断开，正在重试');
    assert.doesNotMatch(JSON.stringify([f.logs, health]), /private-fixture/);
  });

  it('runs bounded history backfill on WS reconnect, deduplicates already-ingested WS messages, and ignores backfill API errors without degrading WS', async () => {
    const f = fixture();
    const initialSec = 1_770_000_000;
    let pollItems: Array<Record<string, unknown>> = [];
    let pollCalls = 0;
    let failPoll = false;
    const adapter = f.create({
      ownerOpenId: 'ou_owner_1',
      defaultChatId: 'oc_dm',
      inboundInitialStartTimeSec: initialSec,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('/im/v1/messages?container_id_type=chat')) {
          pollCalls += 1;
          if (failPoll) {
            return new Response(JSON.stringify({ code: 99991400, msg: 'temporary history error' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return jsonRes({ code: 0, data: { has_more: false, items: pollItems } });
        }
        return f.config.fetchImpl!(input, init);
      },
    });
    const first = await f.start(adapter);
    await waitFor(() => pollCalls === 1);
    assert.equal(f.inbound.length, 0);

    // Deliver a live WS message first; it must advance watermark and be deduped on reconnect backfill
    await first.event(event('live_1', {
      chatId: 'oc_dm',
      createTime: String((initialSec + 10) * 1000),
      content: { text: '实时消息 1' },
    }));
    assert.equal(f.inbound.length, 1);
    assert.equal(adapter.getInboundStartTimeSec(), initialSec + 10);

    // Simulate TCP blackhole disconnect while Owner sends om_missed_1
    pollItems = [
      {
        message_id: 'om_live_1',
        msg_type: 'text',
        create_time: String((initialSec + 10) * 1000),
        chat_id: 'oc_dm',
        chat_type: 'p2p',
        sender: { id: 'ou_owner_1', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '实时消息 1' }) },
      },
      {
        message_id: 'om_missed_1',
        msg_type: 'text',
        create_time: String((initialSec + 25) * 1000),
        chat_id: 'oc_dm',
        chat_type: 'p2p',
        sender: { id: 'ou_owner_1', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '断网期间补发消息' }) },
      },
    ];
    first.onerror?.();
    first.onclose?.();
    await waitFor(() => sockets.length === 2, 3000);
    await waitFor(() => f.inbound.length === 2, 3000);
    assert.equal(pollCalls, 2);
    assert.deepEqual(
      f.inbound.map((m) => [m.externalMessageId, m.text]),
      [
        ['om_live_1', '实时消息 1'],
        ['om_missed_1', '断网期间补发消息'],
      ],
    );
    assert.equal(adapter.health().status, 'ready');

    // Backfill failure on a subsequent reconnect must NOT degrade an otherwise healthy WebSocket
    failPoll = true;
    const second = sockets[1]!;
    second.onerror?.();
    second.onclose?.();
    await waitFor(() => sockets.length === 3 && pollCalls === 3, 3000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(adapter.health().status, 'ready');
    assert.equal(await adapter.pollInboundOnce(), 0);
  });
});

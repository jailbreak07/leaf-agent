import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ChannelConnectorRegistry,
  ImAdapterRegistry,
  type ChannelConnector,
  type ChannelConnectorScope,
  type ImAdapter,
  type ImAdapterHealth,
  type ImInboundMessage,
} from '../src/index.ts';

const scopeA: ChannelConnectorScope = { instanceId: 'partner-a', dataDir: '/tmp/leaf-partner-a' };
const scopeB: ChannelConnectorScope = { instanceId: 'partner-b', dataDir: '/tmp/leaf-partner-b' };

function adapter(channel: string, connectorScope?: ChannelConnectorScope): ImAdapter {
  const health: ImAdapterHealth = { channel, status: 'ready' };
  return {
    channel,
    displayName: channel,
    ...(connectorScope ? { connectorScope } : {}),
    start: async () => undefined,
    stop: async () => undefined,
    send: async (message) => ({ ok: true, channel: message.channel, deliveredAt: Date.now() }),
    health: () => health,
  };
}

describe('connector instance isolation', () => {
  it('rejects an adapter mounted into a different partner scope', () => {
    const registry = new ChannelConnectorRegistry(scopeA);
    const connector = {
      ...adapter('feishu', scopeB),
      reload: async () => undefined,
      healthSnapshot: () => ({ channel: 'feishu', status: 'ready' as const }),
    } as ChannelConnector;
    assert.throws(() => registry.register(connector), /scope does not match/);
  });

  it('stamps the registry scope on inbound messages and keeps dedup identities separate', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const registry = new ImAdapterRegistry({
      connectorScope: scopeA,
      sink: async (post) => {
        posts.push(post as unknown as Record<string, unknown>);
        return { inboxSeq: posts.length, syncSeq: posts.length };
      },
    });
    const inbound: ImInboundMessage = {
      channel: 'feishu',
      externalMessageId: 'same-external-id',
      conversationId: 'chat-a',
      senderId: 'sender-a',
      text: 'hello',
      receivedAt: Date.now(),
    };
    await registry.dispatchInbound(inbound);
    assert.equal(posts[0]?.senderId, 'im:partner-a:feishu:sender-a');
    assert.equal(posts[0]?.dedupKey, 'im:partner-a:feishu:same-external-id');
    const payload = posts[0]?.payload as Record<string, unknown>;
    assert.equal(payload.connectorInstanceId, 'partner-a');
    await assert.rejects(
      registry.dispatchInbound({ ...inbound, connectorInstanceId: 'partner-b' }),
      /scope does not match/,
    );
  });

  it('fails closed before sending an outbound message from another partner', async () => {
    const registry = new ImAdapterRegistry({
      connectorScope: scopeA,
      sink: async () => ({ inboxSeq: 1, syncSeq: 1 }),
    });
    registry.register(adapter('feishu'));
    const result = await registry.sendOutbound({
      channel: 'feishu',
      conversationId: 'chat-a',
      text: 'hello',
      connectorInstanceId: 'partner-b',
    });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'CONNECTOR_SCOPE_MISMATCH');
  });
});

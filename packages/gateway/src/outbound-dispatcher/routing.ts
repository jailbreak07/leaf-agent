import type { ImAdapterRegistry } from '../adapters/interface.ts';
import type { GatewayRoStore, PendingUserInboxRow } from '../ro-store.ts';
import { nonEmptyString, type OutboundChannelAdapter } from './payload.ts';

export interface ChannelRoutingDeps {
  store: GatewayRoStore;
  registry: ImAdapterRegistry | null;
  channel: string;
  explicitChannel: boolean;
  defaultChatId: string | null;
  defaultChatIds: ReadonlyMap<string, string>;
  getAdapter: (channel: string) => OutboundChannelAdapter | undefined;
  listAdapters: () => OutboundChannelAdapter[];
}

export function resolveTargetChannel(row: PendingUserInboxRow, deps: ChannelRoutingDeps): string {
  const fromPayload = nonEmptyString(row.payload.channel);
  if (fromPayload) return fromPayload;
  if (deps.explicitChannel && deps.channel && deps.getAdapter(deps.channel)) return deps.channel;

  const all = deps.listAdapters();
  if (all.length > 1) {
    const registered = new Set(all.map((a) => a.channel));
    const issueId = nonEmptyString(row.refId) ?? nonEmptyString(row.payload.issueId);
    const getLatestRoute =
      typeof deps.store.getLatestInboundRoute === 'function'
        ? (opts: { refId?: string | null; maxSeq?: number | null; allowedChannels?: ReadonlySet<string> }) =>
            deps.store.getLatestInboundRoute(opts)
        : null;

    if (issueId) {
      const issueRoute = getLatestRoute?.({ refId: issueId, maxSeq: row.seq, allowedChannels: registered });
      if (issueRoute && registered.has(issueRoute.channel)) return issueRoute.channel;
      const regIssueChannel = deps.registry?.getLastInboundChannel?.(issueId);
      if (regIssueChannel && registered.has(regIssueChannel)) return regIssueChannel;
    }

    const globalRoute = getLatestRoute?.({ maxSeq: row.seq, allowedChannels: registered });
    if (globalRoute && registered.has(globalRoute.channel)) return globalRoute.channel;

    const regChannel = deps.registry?.getLastInboundChannel?.();
    if (regChannel && registered.has(regChannel)) return regChannel;

    let freshestChannel: string | null = null;
    let freshestAt = 0;
    for (const adapter of all) {
      const lastAt = adapter.health?.().lastEventAt;
      if (typeof lastAt === 'number' && Number.isFinite(lastAt) && lastAt > freshestAt) {
        freshestAt = lastAt;
        freshestChannel = adapter.channel;
      }
    }
    if (freshestChannel) return freshestChannel;
  }

  if (deps.channel && deps.getAdapter(deps.channel)) return deps.channel;
  if (!deps.explicitChannel && all.length > 0) return all[0]!.channel;
  return deps.channel || (all[0]?.channel ?? '');
}

export function resolveDefaultConversationId(
  channel: string,
  adapter: OutboundChannelAdapter,
  deps: Pick<ChannelRoutingDeps, 'store' | 'channel' | 'defaultChatId' | 'defaultChatIds' | 'listAdapters'>,
): string | null {
  const fromAdapterLast = adapter.getLastConversationId?.();
  if (fromAdapterLast && !adapter.isKnownGroupConversationId?.(fromAdapterLast)) return fromAdapterLast;
  const fromStore = deps.store.getLatestInboundConversation(channel);
  if (fromStore && !adapter.isKnownGroupConversationId?.(fromStore)) return fromStore;
  const fromAdapterDefault = adapter.getDefaultConversationId?.();
  if (fromAdapterDefault) return fromAdapterDefault;
  const perChannelDefault = deps.defaultChatIds.get(channel);
  if (perChannelDefault) return perChannelDefault;
  const effectiveChannel = deps.channel || (deps.listAdapters()[0]?.channel ?? '');
  return channel === effectiveChannel && deps.defaultChatId ? deps.defaultChatId : null;
}

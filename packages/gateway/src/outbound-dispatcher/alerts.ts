import type { PendingUserInboxRow } from '../ro-store.ts';
import {
  nonEmptyString,
  type OutboundChannelAdapter,
  type SendSystemAlertOptions,
  type SystemAlertInput,
  type SystemAlertResult,
  type SystemAlertSeverity,
} from './payload.ts';

const UNCONFIGURED_ALERT_CHANNEL_RE =
  /\b(?:no\s+(?:[a-z0-9_-]+\s+)?alert(?:-capable)?\s+(?:channel|adapter|adapters)\s+(?:configured|registered|for\s+channel)|alert\s+channel\s+(?:is\s+)?not\s+configured)\b/i;

function parseAlertSeverity(raw: unknown): SystemAlertSeverity {
  return raw === 'info' || raw === 'warning' || raw === 'error' || raw === 'critical' ? raw : 'error';
}

export function buildSystemAlertFromRow(row: PendingUserInboxRow): {
  alert: SystemAlertInput;
  opts: SendSystemAlertOptions;
} {
  const p = row.payload;
  const alertChannel = nonEmptyString(p.channel);
  const fanOut = p.fanOut === true || alertChannel === '*';
  return {
    alert: {
      severity: parseAlertSeverity(p.severity),
      source: nonEmptyString(p.source) ?? row.senderId,
      title: nonEmptyString(p.title) ?? `System alert (${row.kind})`,
      detail: nonEmptyString(p.detail) ?? nonEmptyString(p.text) ?? undefined,
      dedupKey: nonEmptyString(p.dedupKey) ?? row.dedupKey ?? undefined,
    },
    opts: {
      ...(alertChannel && alertChannel !== '*' ? { channel: alertChannel } : {}),
      ...(fanOut ? { fanOut: true } : {}),
    },
  };
}

export function isUnconfiguredAlertChannelResult(res: SystemAlertResult): boolean {
  if (res.ok) return false;
  if (res.channelResults && Object.keys(res.channelResults).length > 0) {
    return Object.values(res.channelResults).every((child) => isUnconfiguredAlertChannelResult(child));
  }
  return res.target === 'none' && typeof res.error === 'string' && UNCONFIGURED_ALERT_CHANNEL_RE.test(res.error);
}

export async function fanOutSystemAlert(
  alert: SystemAlertInput,
  adapters: OutboundChannelAdapter[],
): Promise<SystemAlertResult> {
  const alertCapable = adapters.filter((a) => typeof a.sendSystemAlert === 'function');
  if (alertCapable.length === 0) {
    return { ok: false, target: 'none', error: 'No alert-capable adapters registered' };
  }
  const channelResults: Record<string, SystemAlertResult> = {};
  let firstOk: SystemAlertResult | null = null;
  const errors: string[] = [];

  for (const adapter of alertCapable) {
    try {
      const res = await adapter.sendSystemAlert!(alert);
      channelResults[adapter.channel] = res;
      if (res.ok && !firstOk) firstOk = res;
      if (!res.ok && res.error) errors.push(`${adapter.channel}: ${res.error}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      channelResults[adapter.channel] = { ok: false, target: 'none', error: msg };
      errors.push(`${adapter.channel}: ${msg}`);
    }
  }

  return {
    ok: firstOk !== null,
    target: firstOk?.target ?? 'none',
    ...(firstOk?.externalMessageId ? { externalMessageId: firstOk.externalMessageId } : {}),
    ...(firstOk === null ? { error: errors.join('; ') || 'All alert adapters failed' } : {}),
    channelResults,
  };
}

export async function dispatchSystemAlert(
  alert: SystemAlertInput,
  opts: SendSystemAlertOptions | undefined,
  deps: {
    defaultChannel: string;
    getAdapter: (channel: string) => OutboundChannelAdapter | undefined;
    listAdapters: () => OutboundChannelAdapter[];
  },
): Promise<SystemAlertResult> {
  try {
    if (opts?.fanOut === true || opts?.channel === '*') {
      return await fanOutSystemAlert(alert, deps.listAdapters());
    }
    if (opts?.channel) {
      const adapter = deps.getAdapter(opts.channel);
      if (adapter?.sendSystemAlert) return await adapter.sendSystemAlert(alert);
      return { ok: false, target: 'none', error: `No alert-capable adapter for channel: ${opts.channel}` };
    }
    const defaultAdapter = deps.defaultChannel ? deps.getAdapter(deps.defaultChannel) : undefined;
    if (defaultAdapter?.sendSystemAlert) return await defaultAdapter.sendSystemAlert(alert);

    const alertCapable = deps.listAdapters().filter((a) => typeof a.sendSystemAlert === 'function');
    if (alertCapable.length === 1) return await alertCapable[0]!.sendSystemAlert!(alert);
    if (alertCapable.length > 1) return await fanOutSystemAlert(alert, alertCapable);
    return {
      ok: false,
      target: 'none',
      error: `No alert-capable adapter for channel: ${deps.defaultChannel || '(none)'}`,
    };
  } catch (err) {
    return { ok: false, target: 'none', error: err instanceof Error ? err.message : String(err) };
  }
}

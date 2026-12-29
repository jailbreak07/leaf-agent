import { isLoopbackBaseUrl } from './provider-url.ts';

export const isSubscriptionCli = (id: string) => ['cli-codex', 'cli-claude-code', 'cli-antigravity', 'cli-devin'].includes(id);

// Browser-safe recommendation shared by the wizard and the first settings write.
// The same plan code means different things across providers.
export function onboardingDefaultLimit(input: { localModel?: boolean; apiBaseUrl?: unknown; plan?: unknown; cliId?: string }): number {
  if (input.localModel || isLoopbackBaseUrl(input.apiBaseUrl)) return 1;
  const { plan } = input;
  const tier = typeof plan === 'string'
    ? plan.trim().toLowerCase().replace(/[ _-]+/g, '').replace(/^(?:claude|chatgpt|codex|antigravity)/, '')
    : '';
  if (['pro', 'promax'].includes(tier) && (input.cliId === 'cli-codex' || input.cliId === 'codex')) return 6;
  if (['googleaiultra', 'max20x', '20x', 'pro200', 'pro$200', '$200', 'ultra'].includes(tier)) return 6;
  if (['max', 'max5x', 'team', 'enterprise'].includes(tier)) return 4;
  return 3;
}

// The only account usage fields that may cross the owner bridge. OAR also
// reports identity, grant details and reset vouchers. None are subscription dates.
export interface CliAccountUsage {
  rateLimited: boolean;
  windows: { label: string; usedRatio: number; resetsAt?: string; scope?: { kind: 'account' | 'model' | 'models'; name?: string } }[];
  credits?: { available: boolean; unlimited?: boolean; balance?: string };
}

export function projectCliAccountUsage(raw: unknown): CliAccountUsage | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { rateLimited, windows, credits } = raw as Partial<CliAccountUsage>;
  if (typeof rateLimited !== 'boolean' || !Array.isArray(windows)) return;
  const usage: CliAccountUsage = { rateLimited, windows: [] };
  for (const w of windows.slice(0, 32)) {
    if (!Number.isFinite(w?.usedRatio) || w.usedRatio < 0 || w.usedRatio > 1) continue;
    const label = typeof w.label === 'string' && /^[\p{L}\p{N} ().+·_/-]{1,96}$/u.test(w.label) ? w.label : 'Limit';
    const resetsAt = typeof w.resetsAt === 'string' && Number.isFinite(Date.parse(w.resetsAt))
      ? new Date(w.resetsAt).toISOString() : undefined;
    const kind = w.scope?.kind;
    const name = w.scope?.name;
    const scope: typeof w.scope = kind === 'account' || kind === 'model' ? { kind }
      : kind === 'models' && typeof name === 'string' && label.startsWith(name + ' · ') ? { kind, name } : undefined;
    usage.windows.push({ label, usedRatio: w.usedRatio, ...(resetsAt && { resetsAt }), ...(scope && { scope }) });
  }
  if (typeof credits?.available === 'boolean') {
    const { available, unlimited, balance } = credits;
    usage.credits = {
      available,
      ...(typeof unlimited === 'boolean' && { unlimited }),
      ...(typeof balance === 'string' && /^-?\d{1,20}(?:\.\d{1,12})?$/.test(balance) && { balance }),
    };
  }
  return usage;
}

export function cliSubscriptionBlock(result: { subscriptionExpiresAt?: unknown; accountUsage?: unknown }): '订阅已过期' | '当前额度已用尽' | undefined {
  if (typeof result.subscriptionExpiresAt === 'string' && Date.parse(result.subscriptionExpiresAt) <= Date.now()) return '订阅已过期';
  if ((result.accountUsage as CliAccountUsage | undefined)?.rateLimited === true) return '当前额度已用尽';
}

export function formatCliUsage(result: { accountUsage?: CliAccountUsage; subscriptionExpiresAt?: string }, detailed = false): string {
  const usage = result.accountUsage;
  const credits = usage?.credits;
  const balance = credits?.unlimited ? "Credits 不限额" : credits?.balance ? credits.balance + " Credits" : "";
  const windows = usage?.windows.map(({ label, usedRatio, resetsAt }) => {
    const left = (1 - usedRatio) * 100;
    const pct = left > 0 && left < 1 ? "<1" : Math.round(left);
    const reset = detailed && resetsAt ? "（" + new Date(resetsAt).toLocaleString("zh-CN") + " 重置）" : "";
    return label + " 剩余 " + pct + "%" + reset;
  }) ?? [];
  return [cliSubscriptionBlock(result), balance, ...(detailed ? windows : windows.slice(0, 2))].filter(Boolean).join(" · ");
}

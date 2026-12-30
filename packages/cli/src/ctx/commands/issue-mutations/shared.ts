import { parseDurationMs } from '../../../../../platform/src/index.ts';
import {
  isCanonicalIssueStatus,
  normalizeDeferUntil,
  normalizeOwnerSignal,
  type CanonicalIssueStatus,
} from '../../../../../store/src/index.ts';
import { resolveTextBodyInput } from '../../body-input.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  getStringFlag,
  normalizeRelativeTimeArg,
  requireOptionalStringFlag,
  withReadOnlyDbOrProxy,
  type CtxEnv,
  type ParsedCliArgs,
} from '../../env.ts';
import type { KernelClient } from '../../kernel-client.ts';

const PRIORITY_NAMES: Readonly<Record<string, number>> = {
  urgent: 0, p0: 0, high: 1, p1: 1, normal: 2, medium: 2, p2: 2, low: 3, p3: 3,
};

const BUILTIN_CALLER_PRINCIPALS = new Set(['root', 'user', 'owner', 'system', 'harness']);

// Older kernels silently ignore unknown request fields, which would drop blockers.
export async function requireAtomicIssueDeps(client: KernelClient): Promise<void> {
  const pong = await client.request<{ atomicIssueDeps?: boolean }>({ op: 'ping' });
  if (!pong.atomicIssueDeps) {
    throw new Error('Update the kernel before editing issue dependencies. No changes were made.');
  }
}

export async function requireAtomicIssueMutations(client: KernelClient): Promise<void> {
  const pong = await client.request<{ atomicIssueMutations?: boolean }>({ op: 'ping' });
  if (!pong.atomicIssueMutations) {
    throw new Error('Update the kernel before editing issue participants, handing off or closing an issue. No changes were made.');
  }
}

export function normalizeIssueId(raw: string): string {
  const trimmed = raw.trim();
  const m = trimmed.match(/^#?[iI](\d+)$/) ?? trimmed.match(/^#(\d+)$/);
  return m ? `I${m[1]}` : trimmed;
}

export async function assertRegisteredCallerActor(
  ctxEnv: CtxEnv,
  actorIdToCheck: string = ctxEnv.actorId,
  label = 'caller actor',
): Promise<void> {
  const trimmed = actorIdToCheck.trim();
  if (!trimmed || BUILTIN_CALLER_PRINCIPALS.has(trimmed.toLowerCase())) return;
  const found = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      // Allow pre-bootstrap / blank-DB synthetic fixtures where no actors exist yet.
      const hasAnyActor = Boolean(db.prepare('SELECT 1 FROM actors LIMIT 1').get());
      if (!hasAnyActor) return true;
      return Boolean(db.prepare('SELECT 1 FROM actors WHERE id = ? LIMIT 1').get(trimmed));
    },
    async (client) => {
      const row = await client.request<{ id?: string } | null>({
        op: 'actor.get',
        actorId: trimmed,
      });
      return Boolean(row?.id);
    },
  );
  if (!found) {
    const err = new Error(
      `ACTOR_NOT_FOUND: ${label} "${trimmed}" does not exist in actors. Check LEAF_ACTOR_ID.`,
    ) as Error & { code?: string };
    err.code = 'ACTOR_NOT_FOUND';
    throw err;
  }
}

export function isUserActorRef(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase();
  return norm === 'user' || norm === 'owner';
}

export function rejectRetiredApprovalFlags(parsed: ParsedCliArgs, subcmd: string): void {
  if (parsed.flags.has('need-approval') || parsed.flags.has('gate')) {
    throw new Error(
      `--need-approval / --gate flags in "ctx issue ${subcmd}" have been retired. Use "ctx issue say <id> --to user --needs-reply --file -" to ask Owner to decide or reply.`,
    );
  }
}

export function rejectNonSayOwnerSignalFlags(
  parsed: ParsedCliArgs,
  subcmd: 'create' | 'set',
  issueIdHint = '<id>',
): void {
  const used: string[] = [];
  for (const name of ['needs-reply', 'notify', 'quiet', 'needs-decision'] as const) {
    getBoolFlag(parsed, name);
    if (parsed.flags.has(name)) used.push(`--${name}`);
  }
  if (parsed.flags.has('signal') || parsed.danglingFlags?.has('signal')) {
    const rawSig = getStringFlag(parsed, 'signal');
    used.push(rawSig && rawSig.trim() ? `--signal ${rawSig.trim()}` : '--signal');
  }
  if (used.length === 0) return;

  const wantsReply =
    getBoolFlag(parsed, 'needs-reply') ||
    getBoolFlag(parsed, 'needs-decision') ||
    normalizeOwnerSignal(getStringFlag(parsed, 'signal')) === 'needs_decision';
  const sayCmd = wantsReply
    ? `ctx issue say ${issueIdHint} --to user --needs-reply --file -`
    : `ctx issue say ${issueIdHint} --to user [--needs-reply] --file -`;
  const actionHint =
    subcmd === 'create'
      ? `Create the issue first, then notify or ask Owner via "${sayCmd}".`
      : `Notify or ask Owner via "${sayCmd}".`;
  throw new Error(
    `${used.join(' / ')} is not supported on "ctx issue ${subcmd}" (creating or updating an issue never messages Owner directly). ${actionHint}`,
  );
}

export function assertAllowedIssueFlags(
  parsed: ParsedCliArgs,
  allowed: ReadonlySet<string>,
  subcmd: string,
  example: string,
): void {
  assertAllowedFlags(parsed, allowed, `ctx issue ${subcmd}`, `Example: ${example}`, { inline: true });
}

export function parsePriorityFlag(parsed: ParsedCliArgs): number | undefined {
  const raw = requireOptionalStringFlag(parsed, ['priority', 'p'], '--priority');
  if (raw === undefined) return undefined;
  const word = raw.trim().toLowerCase();
  if (Object.hasOwn(PRIORITY_NAMES, word)) return PRIORITY_NAMES[word]!;
  if (/^[0-3]$/.test(word)) return Number(word);
  throw new Error(`Invalid --priority "${raw}". Valid: 0-3, p0-p3, or urgent|high|normal|low.`);
}

export function parseDeferUntilFlag(parsed: ParsedCliArgs): number | null | undefined {
  const raw = requireOptionalStringFlag(parsed, ['defer-until', 'defer'], '--defer-until');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'none' || trimmed === 'clear' || trimmed === 'null') return null;
  if (trimmed === 'forever' || trimmed === '-1') return -1;
  const dur = parseDurationMs(normalizeRelativeTimeArg(trimmed));
  if (dur !== null && Number.isFinite(dur) && dur > 0) return Date.now() + dur;
  const parsedTs = normalizeDeferUntil(raw);
  if (parsedTs !== null) return parsedTs;
  throw new Error(
    `Invalid --defer-until "${raw}". Use duration (e.g. 2d, +4h, "in 5h"), ISO date/time, epoch ms, "forever", or "none".`,
  );
}

export function parseStatusForWrite(raw: string): CanonicalIssueStatus {
  const lower = raw.trim().toLowerCase();
  if (lower === 'blocked') {
    throw new Error(
      `"blocked" is derived automatically from dependencies. Use "--add-blocker Ixx" instead of setting status to blocked.`,
    );
  }
  const normalized = isCanonicalIssueStatus(lower) ? lower : null;
  if (!normalized) {
    throw new Error(
      `Unknown status "${raw}". Valid: todo | doing | done | cancelled.`,
    );
  }
  return normalized;
}

export async function readIssueText(
  parsed: ParsedCliArgs,
  cwd: string,
  inlineFlags: readonly string[],
  fieldLabel: string,
  opts?: {
    positionalText?: string;
    allowImplicitPipedStdin?: boolean;
    requireNonEmpty?: 'always' | 'when-provided';
    emptyErrorMessage?: string;
  },
): Promise<string | undefined> {
  return (await resolveTextBodyInput({
    parsed, cwd, inlineFlags, fieldLabel,
    positionalText: opts?.positionalText,
    allowImplicitPipedStdin: opts?.allowImplicitPipedStdin,
    requireNonEmpty: opts?.requireNonEmpty ?? 'when-file',
    emptyErrorMessage: opts?.emptyErrorMessage,
  })).text;
}

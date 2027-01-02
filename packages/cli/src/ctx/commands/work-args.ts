import {
  CANONICAL_CLI_FAMILIES,
  CONTROL_CHAR_RE,
  MAX_CAPABILITY_LEN,
  MAX_REQUIRED_CAPABILITIES,
  findSecretViolation,
  isCanonicalCliFamily,
  parseApiTargetSpec,
} from '../../../../platform/src/index.ts';
import { parseDurationMs } from '../../../../kernel/src/index.ts';
import { resolveTextBodyInput } from '../body-input.ts';
import {
  parseCliArgs,
  parseStrictBoolFlagValue,
  requireOptionalStringFlag,
  type ParsedCliArgs,
} from '../env.ts';
import {
  parseWorktreeScopeValues,
  readWorktreeScopeMultiFlag,
} from '../worktree-lifecycle.ts';
export { readWorktreeScopeMultiFlag };

export const VALID_DELEGATE_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'persistent',
]);

export interface ParsedDelegateNativeFlags {
  readonly subagents?: boolean;
  readonly effort?: string;
  readonly timeoutMs?: number;
}

export function parseDelegateNativeFlags(parsed: ParsedCliArgs): ParsedDelegateNativeFlags {
  let subagents: boolean | undefined;
  if (parsed.flags.has('subagents')) {
    for (const raw of parsed.multiFlags.get('subagents') ?? []) {
      parseStrictBoolFlagValue(raw, 'subagents');
    }
    subagents = parseStrictBoolFlagValue(parsed.flags.get('subagents')!, 'subagents');
  }
  const rawEffort = requireOptionalStringFlag(parsed, ['effort'], '--effort');
  let effort: string | undefined;
  if (rawEffort !== undefined) {
    const norm = rawEffort.trim().toLowerCase();
    if (!VALID_DELEGATE_EFFORTS.has(norm)) {
      throw new Error(
        `Invalid --effort value: ${JSON.stringify(rawEffort)} (expected none|minimal|low|medium|high|xhigh|max|persistent)`,
      );
    }
    effort = norm;
  }
  const rawTimeout = requireOptionalStringFlag(parsed, ['timeout'], '--timeout');
  let timeoutMs: number | undefined;
  if (rawTimeout !== undefined) {
    const ms = parseDurationMs(rawTimeout);
    if (ms === null || ms <= 0) {
      throw new Error(
        `Invalid --timeout duration: ${JSON.stringify(rawTimeout)} (expected e.g. 30m, 2h, 90m)`,
      );
    }
    timeoutMs = ms;
  }
  return {
    ...(subagents !== undefined ? { subagents } : {}),
    ...(effort ? { effort } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export interface ParsedDelegateNodeRoutingFlags {
  readonly preferredNodeId?: string;
  readonly requiredCapabilities?: readonly string[];
}

const MAX_PREFERRED_NODE_ID_LEN = 128;

export function parseDelegateNodeRoutingFlags(parsed: ParsedCliArgs): ParsedDelegateNodeRoutingFlags {
  const rawNode = requireOptionalStringFlag(parsed, ['node'], '--node');
  let preferredNodeId: string | undefined;
  if (rawNode !== undefined) {
    const trimmed = rawNode.trim();
    if (
      !trimmed ||
      trimmed.length > MAX_PREFERRED_NODE_ID_LEN ||
      CONTROL_CHAR_RE.test(trimmed) ||
      /\s/.test(trimmed) ||
      findSecretViolation(trimmed)
    ) {
      throw new Error(
        `Invalid --node value: ${JSON.stringify(rawNode)} (expected a non-empty node ID without whitespace or control characters)`,
      );
    }
    preferredNodeId = trimmed;
  }

  let requiredCapabilities: string[] | undefined;
  if (parsed.flags.has('cap')) {
    const rawFlag = parsed.flags.get('cap');
    if (parsed.danglingFlags?.has('cap') || typeof rawFlag !== 'string' || rawFlag.trim() === '') {
      throw new Error('Missing value for --cap <capability>. Example: --cap gpu-metal');
    }
    const rawList = parsed.multiFlags.get('cap') ?? [rawFlag];
    const caps: string[] = [];
    const seen = new Set<string>();
    for (const rawItem of rawList) {
      if (typeof rawItem !== 'string' || rawItem.trim() === '') {
        throw new Error('Missing value for --cap <capability>. Example: --cap gpu-metal');
      }
      for (const part of rawItem.split(',')) {
        const cap = part.trim();
        if (
          !cap ||
          cap.length > MAX_CAPABILITY_LEN ||
          CONTROL_CHAR_RE.test(cap) ||
          findSecretViolation(cap)
        ) {
          throw new Error(
            `Invalid --cap value: ${JSON.stringify(part)} (expected non-empty capability tag up to ${MAX_CAPABILITY_LEN} chars)`,
          );
        }
        if (!seen.has(cap)) {
          seen.add(cap);
          caps.push(cap);
          if (caps.length > MAX_REQUIRED_CAPABILITIES) {
            throw new Error(
              `Too many --cap values (maximum ${MAX_REQUIRED_CAPABILITIES} capabilities)`,
            );
          }
        }
      }
    }
    if (caps.length > 0) {
      requiredCapabilities = caps;
    }
  }

  return {
    ...(preferredNodeId ? { preferredNodeId } : {}),
    ...(requiredCapabilities ? { requiredCapabilities } : {}),
  };
}

const DELEGATE_INLINE_GOAL_FLAGS = ['m', 'body', 'goal'] as const;
const DELEGATE_FILE_GOAL_FLAGS = ['file', 'body-file', 'f'] as const;

export const DELEGATE_HELP_USAGE =
  'Usage: ctx delegate <cli|api|auto> ("goal" | --file <path|-> | -m TEXT) --issue Ixxxx[,Iyyyy,...] [--assign|--lead|--candidate|--ephemeral] [--return-read now|soon|next] [--model MODEL] [--role ROLE] [--sandbox-mode MODE] [--name NAME] [--node NODE_ID] [--cap CAPABILITY] [--work-dir DIR] [--worktree | --worktree-glob GLOB] [--base-ref OID] [--effort LEVEL] [--subagents] [--timeout DUR] [--budget CENTS] [--json]';

function formatExtraPositionalError(extra: string): string {
  return `Unexpected extra positional argument ${JSON.stringify(extra)}. Quote <goal> as a single string; to scope worktree paths, use --worktree-glob <GLOB>.`;
}

/**
 * Parses `delegate` argv with fixed-arity flags:
 * - `--worktree`: strictly 0-ary boolean switch (never consumes the next argument; rejects `--worktree=<glob>`)
 * - `--worktree-glob <GLOB>`: strictly 1-ary value flag (implies worktree creation)
 */
export function parseWorktreeCommandArgs(
  argv: string[],
  opts: { booleanFlags?: readonly string[] } = {},
): ParsedCliArgs {
  const boolFlags = ['help', 'json', ...(opts.booleanFlags ?? []), 'worktree'];
  const parsed = parseCliArgs(argv, { booleanFlags: boolFlags });

  if (parsed.flags.has('worktree')) {
    const parseWorktreeBool = (raw: string | boolean): boolean => {
      try {
        return parseStrictBoolFlagValue(raw, 'worktree');
      } catch {
        throw new Error(
          'Flag --worktree takes no glob value; use --worktree --worktree-glob <GLOB>',
        );
      }
    };
    for (const raw of parsed.multiFlags.get('worktree') ?? []) {
      parseWorktreeBool(raw);
    }
    if (parseWorktreeBool(parsed.flags.get('worktree')!)) {
      parsed.flags.set('worktree', true);
    } else {
      parsed.flags.delete('worktree');
    }
  }

  for (const scopeFlag of ['worktree-glob', 'write-scope'] as const) {
    readWorktreeScopeMultiFlag(parsed, scopeFlag);
  }

  return parsed;
}

export async function resolveDelegateCliAndGoal(
  parsed: ParsedCliArgs,
  cwd: string,
): Promise<{ cli: string; goal: string }> {
  const cli = parsed.positionals[0]?.trim();
  if (cli && /^(?:list|ls|ps)$/i.test(cli)) {
    throw new Error(
      `Unknown target/subcommand "${cli}" — use "ctx ps" to list active workers/actors.`,
    );
  }

  const hasExplicitGoalFlag =
    DELEGATE_FILE_GOAL_FLAGS.some((flag) => parsed.flags.has(flag)) ||
    DELEGATE_INLINE_GOAL_FLAGS.some((flag) => parsed.flags.has(flag));

  if (
    !cli ||
    (!hasExplicitGoalFlag &&
      parsed.positionals.length === 1 &&
      (/\s/.test(cli) || cli.length > 24 || !/^[a-zA-Z0-9._-]+$/.test(cli)))
  ) {
    throw new Error(
      `${DELEGATE_HELP_USAGE} (note: pass <cli> such as "agy" before "goal" or --file/-m)`,
    );
  }

  if (cli.toLowerCase() !== 'auto' && !isCanonicalCliFamily(cli.split('/')[0]) && !parseApiTargetSpec(cli)) {
    throw new Error(`Invalid delegate CLI "${cli}" (expected ${CANONICAL_CLI_FAMILIES.join('|')}|auto|api)`);
  }

  if (parsed.positionals.length > 2) {
    throw new Error(formatExtraPositionalError(parsed.positionals[2]!));
  }

  const positionalGoal = (parsed.positionals[1] ?? '').trim();
  const presentInline = DELEGATE_INLINE_GOAL_FLAGS.filter((flag) => parsed.flags.has(flag));
  if (presentInline.length > 1) {
    const names = presentInline.map((f) => (f.length === 1 ? `-${f}` : `--${f}`)).join(' and ');
    throw new Error(`Conflicting goal flags: ${names} (specify only one).`);
  }
  if (presentInline.length > 0 && positionalGoal.length > 0) {
    const flagName = presentInline[0]!.length === 1 ? `-${presentInline[0]}` : `--${presentInline[0]}`;
    throw new Error(
      `Cannot combine ${flagName} with positional goal text (pass either positional "goal" or ${flagName}).`,
    );
  }

  const resolved = await resolveTextBodyInput({
    parsed,
    cwd,
    inlineFlags: DELEGATE_INLINE_GOAL_FLAGS,
    fileFlags: DELEGATE_FILE_GOAL_FLAGS,
    positionalText: parsed.positionals.length > 1 ? positionalGoal : undefined,
    allowImplicitPipedStdin: true,
    requireNonEmpty: 'always',
    emptyErrorMessage: DELEGATE_HELP_USAGE,
    fieldLabel: 'delegate goal',
  });

  return { cli, goal: resolved.text!.trim() };
}

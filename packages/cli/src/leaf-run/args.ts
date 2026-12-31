/**
 * Argument parsing for the direct terminal task command.
 *
 * This module owns only syntax and small display helpers. It deliberately has
 * no Gateway, filesystem, or process lifecycle dependencies so `leaf run
 * --help` can stay cheap and deterministic during CLI cold start.
 */
import path from 'node:path';
import { parseStrictUint } from '../cli-output.ts';

export class TaskUsageError extends Error {
  readonly exitCode = 2;
}

export interface ParsedTaskArgs {
  readonly help: boolean;
  readonly asJson: boolean;
  readonly follow: boolean;
  readonly untilReply: boolean;
  readonly promptParts: string[];
  readonly cwd?: string;
  readonly title?: string;
  readonly priority: number;
  readonly issueId?: string;
  readonly timeoutMs?: number;
  readonly dataDir?: string;
  readonly gatewayUrl?: string;
  readonly token?: string;
  readonly passphrase?: string;
}

export interface TaskWorkspaceInfo {
  readonly workDir: string;
  readonly cwd: string;
  readonly relativeCwd?: string;
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
}

// Keep aliases in one table so the parser and help text remain aligned.
// Numeric strings are accepted because shell scripts commonly pass priorities
// as environment-expanded values.
const MAX_TITLE_CHARS = 96;
const PRIORITY_ALIASES: Readonly<Record<string, number>> = {
  urgent: 0,
  p0: 0,
  '0': 0,
  high: 1,
  p1: 1,
  '1': 1,
  normal: 2,
  medium: 2,
  p2: 2,
  '2': 2,
  low: 3,
  p3: 3,
  '3': 3,
};
const VALUE_FLAGS = new Set([
  'cwd', 'repo', 'workspace', 'title', 'priority', 'issue', 'timeout-ms', 'data-dir',
  'gateway-url', 'url', 'token', 'passphrase',
]);

function parsePriorityValue(raw: string): number {
  const norm = raw.trim().toLowerCase();
  if (Object.hasOwn(PRIORITY_ALIASES, norm)) return PRIORITY_ALIASES[norm]!;
  throw new TaskUsageError(`Invalid --priority "${raw}" (expected 0..3, p0..p3, urgent|high|normal|low)`);
}

export function parseTaskArgs(argv: readonly string[]): ParsedTaskArgs {
  let help = false;
  let asJson = false;
  let follow = false;
  let untilReply = false;
  const cwdCandidates: Array<{ flag: string; value: string }> = [];
  let title: string | undefined;
  let priority = 2;
  let issueId: string | undefined;
  let timeoutMs: number | undefined;
  let dataDir: string | undefined;
  let gatewayUrl: string | undefined;
  let token: string | undefined;
  let passphrase: string | undefined;
  const promptParts: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') { promptParts.push(...argv.slice(i + 1)); break; }
    if (arg === '-h' || arg === '--help') { help = true; continue; }
    if (arg === '--json') { asJson = true; continue; }
    if (arg === '-f' || arg === '--follow') { follow = true; continue; }
    if (arg === '--until-reply') { follow = true; untilReply = true; continue; }
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
      if (!VALUE_FLAGS.has(key)) throw new TaskUsageError(`Unknown option for "leaf run": --${key}. Run \`leaf run --help\` for usage.`);
      let value: string;
      if (eqIdx >= 0) value = arg.slice(eqIdx + 1);
      else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) throw new TaskUsageError(`Missing value for --${key}`);
        value = next;
        i += 1;
      }
      const trimmed = value.trim();
      if (!trimmed) throw new TaskUsageError(`Empty value for --${key}`);
      if (key === 'cwd' || key === 'repo' || key === 'workspace') cwdCandidates.push({ flag: `--${key}`, value: trimmed });
      else if (key === 'title') title = trimmed;
      else if (key === 'priority') priority = parsePriorityValue(trimmed);
      else if (key === 'issue') issueId = trimmed;
      else if (key === 'timeout-ms') {
        const parsed = parseStrictUint(trimmed, 50, 3_600_000);
        if (parsed === null) throw new TaskUsageError(`Invalid --timeout-ms "${value}" (expected integer between 50 and 3600000)`);
        timeoutMs = parsed;
      } else if (key === 'data-dir') dataDir = trimmed;
      else if (key === 'gateway-url' || key === 'url') {
        if (gatewayUrl && gatewayUrl !== trimmed) throw new TaskUsageError('Cannot specify conflicting --gateway-url and --url');
        gatewayUrl = trimmed;
      } else if (key === 'token') token = trimmed;
      else if (key === 'passphrase') passphrase = trimmed;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) throw new TaskUsageError(`Unknown option for "leaf run": ${arg}. Run \`leaf run --help\` for usage.`);
    promptParts.push(arg);
  }

  let resolvedCwd: string | undefined;
  for (const item of cwdCandidates) {
    const abs = path.resolve(item.value);
    if (resolvedCwd && path.resolve(resolvedCwd) !== abs) throw new TaskUsageError(`Conflicting workspace directory flags (${cwdCandidates.map((c) => c.flag).join(', ')})`);
    resolvedCwd = item.value;
  }
  if (token && passphrase) throw new TaskUsageError('Cannot combine --token and --passphrase');
  return {
    help, asJson, follow, untilReply, promptParts,
    ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    ...(title !== undefined ? { title } : {}), priority,
    ...(issueId !== undefined ? { issueId } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}), ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    ...(token !== undefined ? { token } : {}), ...(passphrase !== undefined ? { passphrase } : {}),
  };
}

export function deriveTaskTitle(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? prompt.trim();
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed || 'Terminal task';
  return `${collapsed.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

export function formatTaskDispatchText(prompt: string, workspace: TaskWorkspaceInfo): string {
  const cleanPrompt = prompt.trim();
  if (cleanPrompt.includes(workspace.workDir)) return cleanPrompt;
  const qualifiers = [workspace.gitBranch ? `branch=${workspace.gitBranch}` : null, workspace.relativeCwd ? `cwd=${workspace.relativeCwd}` : null].filter(Boolean);
  const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(', ')})` : '';
  return `[workspace: ${workspace.workDir}${suffix}]\n\n${cleanPrompt}`;
}

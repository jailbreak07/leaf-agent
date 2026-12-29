import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isPathWithinOrEqual } from '../../../platform/src/index.ts';
import {
  queryIssueDiffTestMessages,
  safeParseJsonOrEmpty,
  type IssueDiffTestMessageRow,
} from '../../../store/src/index.ts';
import { resolveMetaStepsAsync } from '../../../store/src/cas-ro.ts';
import { redactDiffPatch } from './issue-diff-git.ts';

export interface IssueDiffTestCheck {
  label: string;
  exitCode: number;
  finishedAt: number;
}

export interface IssueDiffTestsState {
  state: 'unconfigured' | 'passed' | 'failed' | 'incomplete' | 'stale';
  head: string;
  checks: IssueDiffTestCheck[];
}

export interface ResolveIssueDiffTestsParams {
  db: DatabaseSync;
  tracesDir: string | null | undefined;
  issueId: string;
  actorId: string;
  head: string;
  headCommitMs: number | null;
  dirty: boolean;
  worktreeReal: string;
  repoTopLevel: string;
  rawWorktree?: string;
  rawRepo?: string;
  knownRoots: readonly string[];
}

type MessageMetaRow = IssueDiffTestMessageRow;

interface IndexedToolCallSpec {
  tool: string;
  args: Record<string, unknown> | null;
}

type ExecutionStatus = 'passed' | 'failed' | 'incomplete';

type TimelineEvent =
  | { kind: 'mutation'; ts: number }
  | { kind: 'commit'; ts: number; startedAt: number; shaPrefix: string | null; ok: boolean }
  | { kind: 'head_observed'; ts: number; shaPrefix: string }
  | { kind: 'test'; ts: number; label: string; dedupeKey?: string; status: ExecutionStatus; exitCode: number | null };

type ShellOp = '' | ';' | '\n' | '&&' | '||';

interface ShellSegment {
  text: string;
  opAfter: ShellOp;
}

export interface ClassifiedShellTestCommand {
  label: string;
  runner: string;
}

const MAX_MESSAGE_ROWS = 200;
const MAX_CHECKS = 16;
const MAX_LABEL_CHARS = 80;
const COMMIT_TS_SLACK_MS = 2_000;
const MAX_DIFF_TESTS_CACHE_ENTRIES = 256;
const DIFF_TESTS_CACHE_TTL_MS = 30_000;
const CAS_STEPS_ASYNC_CONCURRENCY = 8;

interface CachedDiffTestTimeline {
  expiresAt: number;
  events: TimelineEvent[];
}

const diffTestsTimelineCacheByDb = new WeakMap<DatabaseSync, Map<string, CachedDiffTestTimeline>>();

function getDiffTestsTimelineCache(db: DatabaseSync): Map<string, CachedDiffTestTimeline> {
  let cache = diffTestsTimelineCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    diffTestsTimelineCacheByDb.set(db, cache);
  }
  return cache;
}

function buildDiffTestsCacheKey(
  params: ResolveIssueDiffTestsParams,
  rows: readonly MessageMetaRow[],
): string {
  const newest = rows[0]!;
  const oldest = rows[rows.length - 1]!;
  let contentSig = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    contentSig = (contentSig * 31 + (r.meta?.length ?? 0) + (r.summary?.length ?? 0)) | 0;
  }
  return [
    params.issueId.trim().toUpperCase(),
    params.actorId,
    params.tracesDir ?? '',
    params.worktreeReal,
    params.repoTopLevel,
    params.rawWorktree ?? '',
    params.rawRepo ?? '',
    params.knownRoots.join('\x1f'),
    newest.id,
    String(newest.created_at),
    oldest.id,
    String(rows.length),
    String(contentSig),
  ].join('\0');
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const GIT_SHA_PREFIX_RE = /^[0-9a-f]{7,64}$/i;
const FULL_GIT_SHA_LINE_RE = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)$/m;
const GIT_COMMIT_OUT_RE = /^\[[^\]]+?\s+([0-9a-f]{7,64})\]/m;

const EXIT_CODE_OUTPUT_PATTERNS: readonly RegExp[] = [
  /^Command exited with code (\d+)\.?\s*$/m,
  /\bCommand exited with code (\d+)\b/,
  /^(?:Process |Shell )?exited with (?:exit )?code (\d+)\.?\s*$/im,
  /^Exit code:\s*(\d+)\s*$/im,
];

const INCOMPLETE_OUTPUT_RE =
  /^(?:Command timed out|Command is still running|Interrupted while running|Execution outcome unknown|Timed out after)\b/im;
const TRUNCATED_OUTPUT_RE =
  /(?:\boutput(?:\s+was)?\s+truncated\b|\btruncated\s+\d+\s+of\s+\d+\s+bytes\b|\[\s*\.\.\.\s*truncated\b|\.\.\.\s*\(truncated\)|\btruncated\s+due\s+to\s+being\s+too\s+long\b)/i;

const NODE_TEST_FAIL_OUTPUT_RE = /(?:^# (?:fail|cancelled) [1-9]\d*\b|^not ok \d+\b)/m;
const NODE_TEST_PASS_OUTPUT_RE = /^# pass [1-9]\d*\b/m;
const NODE_TEST_ZERO_FAIL_RE = /^# fail 0\b/m;
const GENERIC_TEST_FAIL_OUTPUT_RE =
  /(?:^\s*Tests?\s+[1-9]\d*\s+failed\b|^\s*FAIL\s+\S+|^--- FAIL:\s+\S+|\b[1-9]\d*\s+failed\b.*?\bpassed\b|\bpassed\b.*?\b[1-9]\d*\s+failed\b|^\s*[1-9]\d*\s+failed(?:,|\s+in\b)|={3,}.*\b[1-9]\d*\s+failed\b.*={3,}|^FAILED\s+\S+|\btest result:\s*FAILED\b|:\s*error TS\d+:)/m;
const GENERIC_TEST_PASS_OUTPUT_RE =
  /(?:^\s*Tests?\s+[1-9]\d*\s+passed\b|\b[1-9]\d*\s+passed\b|^ok\s+\S+\s+[\d.]+s|\btest result:\s*ok\b)/m;

const SHELL_TOOLS = new Set([
  'run_command',
  'run_shell_command',
  'execute_command',
  'bash',
  'bash_tool',
  'exec_command',
  'shell',
  'shell_command',
  'command_execution',
  'terminal',
]);

const FILE_MUTATING_TOOLS = new Set([
  'edit_file',
  'edit_file_content',
  'write_file',
  'edit',
  'write',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
  'write_to_file',
  'apply_patch',
  'patch_file',
  'create_file',
  'delete_file',
  'file_change',
  'notebook_edit',
]);

const REMOTE_WORKSPACE_PATH_RE = /^.*?\/remote-workspaces\/[^/]+\/workspace(?:\/(.*))?$/;
const REDACTED_PATH_PREFIX_RE = /^\[REDACTED_PATH\](?:\/(.*))?$/;
const REMOTE_WORKSPACE_IN_CMD_RE = /[^\s"'`]*\/remote-workspaces\/[^/\s"'`]+\/workspace(?:\/([^\s"'`]*))?/g;
const REDACTED_PATH_IN_CMD_RE = /\[REDACTED_PATH\](?:\/([^\s"'`]*))?/g;

function normalizeRemoteWorkspacePath(rawPath: string, worktree: string): string {
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed === '.' || trimmed === './') return worktree;
  const remoteMatch = REMOTE_WORKSPACE_PATH_RE.exec(trimmed);
  if (remoteMatch) {
    const sub = remoteMatch[1]?.replace(/^\/+/, '') ?? '';
    return sub ? path.resolve(worktree, sub) : worktree;
  }
  const redactedMatch = REDACTED_PATH_PREFIX_RE.exec(trimmed);
  if (redactedMatch) {
    const sub = redactedMatch[1]?.replace(/^\/+/, '') ?? '';
    return sub ? path.resolve(worktree, sub) : worktree;
  }
  return path.resolve(worktree, trimmed);
}

function normalizeRemoteCommandDetail(command: string): string {
  if (!command.includes('/remote-workspaces/') && !command.includes('[REDACTED_PATH]')) return command;
  return command
    .replace(REMOTE_WORKSPACE_IN_CMD_RE, (_m, sub?: string) => (sub ? sub : '.'))
    .replace(REDACTED_PATH_IN_CMD_RE, (_m, sub?: string) => (sub ? sub : '.'));
}

const MUTATING_GIT_SUBCMDS = new Set([
  'checkout',
  'switch',
  'reset',
  'rebase',
  'merge',
  'cherry-pick',
  'revert',
  'apply',
  'am',
  'pull',
  'clean',
  'rm',
  'mv',
  'restore',
]);

const MUTATING_STASH_SUBCMDS = new Set(['pop', 'apply', 'drop', 'clear']);

const MUTATING_SHELL_BINS = new Set([
  'rm',
  'mv',
  'cp',
  'mkdir',
  'rmdir',
  'touch',
  'chmod',
  'chown',
  'ln',
  'patch',
  'install',
  'dd',
  'truncate',
]);

const TEST_SCRIPT_NAME_RE =
  /^(?:test|check|verify|typecheck|type-check|lint)(?:[:_-][a-z0-9._-]+)*$/i;

const HELP_OR_LIST_FLAGS = new Set([
  '--help',
  '-h',
  '--version',
  '-v',
  '-V',
  '--listTests',
  '--list-tests',
  '--collect-only',
  '--showConfig',
  '--show-config',
]);

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SET_PIPEFAIL_RE = /\bset\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;
const UNSET_PIPEFAIL_RE = /\bset\s+(?:\+[a-zA-Z]*o\s+pipefail|\+o\s+pipefail)\b/;
const SET_ERREXIT_RE = /\bset\s+(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/;
const UNSET_ERREXIT_RE = /\bset\s+(?:\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/;
const OR_ALWAYS_EXIT_FAIL_RE = /^exit\s+[1-9]\d*(?:\s|$)/;
const OR_ALWAYS_FAIL_CMD_RE = /^(?:false|return\s+[1-9]\d*)(?:\s|$)/;

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function toFiniteTimestamp(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.trunc(val);
}

function toFiniteExitCode(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Math.trunc(val);
}

function parseExitCodeFromOutput(output: string): number | null {
  if (!output) return null;
  for (const re of EXIT_CODE_OUTPUT_PATTERNS) {
    const m = re.exec(output);
    if (m?.[1] !== undefined) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function extractObservedShaFromMeta(meta: Record<string, unknown>): string | null {
  for (const key of ['gitHead', 'headSha', 'commitSha', 'head'] as const) {
    const raw = meta[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (GIT_SHA_PREFIX_RE.test(trimmed)) return trimmed.toLowerCase();
    }
  }
  return null;
}

function isWriteOutsideRepo(
  rawPath: string | null,
  repoAndWorktreeRoots: readonly string[],
): boolean {
  if (!rawPath) return false;
  const firstLine = rawPath.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine) return false;
  const slashPath = firstLine.replaceAll('\\', '/');
  if (REMOTE_WORKSPACE_PATH_RE.test(slashPath) || REDACTED_PATH_PREFIX_RE.test(slashPath)) {
    return false;
  }
  if (!path.isAbsolute(firstLine)) return false;
  const normalized = path.resolve(firstLine);
  return !repoAndWorktreeRoots.some((root) => root && isPathWithinOrEqual(normalized, root));
}

function splitTopLevelShellSegments(command: string): ShellSegment[] {
  const parts: Array<{ text: string; opAfter: ShellOp }> = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const pushCurrent = (opAfter: ShellOp) => {
    const trimmed = cur.trim();
    if (trimmed) parts.push({ text: trimmed, opAfter });
    cur = '';
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      pushCurrent(ch);
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      pushCurrent('&&');
      i += 1;
      continue;
    }
    if (ch === '|' && command[i + 1] === '|') {
      pushCurrent('||');
      i += 1;
      continue;
    }
    cur += ch;
  }
  pushCurrent('');

  return parts;
}

function analyzeSegmentFailureMasking(
  segments: readonly ShellSegment[],
  startIdx: number,
  hasErrexit: boolean,
): { suppressesFailure: boolean; chainedWithoutErrexit: boolean } {
  for (let j = startIdx; j < segments.length; j += 1) {
    const op = segments[j]!.opAfter;
    if (op === '&&') continue;
    if (op === '||') {
      const rhs = segments[j + 1];
      if (!rhs) return { suppressesFailure: false, chainedWithoutErrexit: false };
      const { hasPipe: rhsHasPipe } = splitFirstPipelineCommand(rhs.text);
      if (!rhsHasPipe && OR_ALWAYS_EXIT_FAIL_RE.test(rhs.text)) {
        return { suppressesFailure: false, chainedWithoutErrexit: false };
      }
      const rhsIsTerminalOrErrexit =
        j + 1 >= segments.length - 1 ||
        ((rhs.opAfter === ';' || rhs.opAfter === '\n') && hasErrexit);
      if (!rhsHasPipe && OR_ALWAYS_FAIL_CMD_RE.test(rhs.text) && rhsIsTerminalOrErrexit) {
        return { suppressesFailure: false, chainedWithoutErrexit: false };
      }
      return { suppressesFailure: true, chainedWithoutErrexit: false };
    }
    if (op === ';' || op === '\n') {
      if (j + 1 < segments.length && !hasErrexit) {
        return { suppressesFailure: false, chainedWithoutErrexit: true };
      }
      return { suppressesFailure: false, chainedWithoutErrexit: false };
    }
    return { suppressesFailure: false, chainedWithoutErrexit: false };
  }
  return { suppressesFailure: false, chainedWithoutErrexit: false };
}

function splitFirstPipelineCommand(segment: string): { head: string; hasPipe: boolean } {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '|' && segment[i + 1] !== '|' && segment[i - 1] !== '|') {
      return { head: segment.slice(0, i).trim(), hasPipe: true };
    }
  }
  return { head: segment.trim(), hasPipe: false };
}

function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = () => {
    if (cur.length > 0) {
      tokens.push(cur);
      cur = '';
    }
  };

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  return tokens;
}

function stripRedirectionTokens(tokens: readonly string[]): {
  cleanTokens: string[];
  hasFileWriteRedirect: boolean;
} {
  const cleanTokens: string[] = [];
  let hasFileWriteRedirect = false;

  const isBenignRedirectTarget = (target: string): boolean => {
    if (!target || target === '/dev/null' || target.startsWith('&')) return true;
    if (target.startsWith('/tmp/') || target.startsWith('/var/tmp/')) return true;
    return false;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (/^(?:\d+)?>>?&?\d*$/.test(tok)) {
      const next = tokens[i + 1];
      if (!tok.includes('&') && next !== undefined) {
        if (!isBenignRedirectTarget(next)) hasFileWriteRedirect = true;
        i += 1;
      }
      continue;
    }
    const inlineRedir = /^(?:\d+)?>>?(.+)$/.exec(tok);
    if (inlineRedir) {
      const target = inlineRedir[1] ?? '';
      if (!isBenignRedirectTarget(target)) hasFileWriteRedirect = true;
      continue;
    }
    if (/^\d*<&?\d*$/.test(tok)) {
      if (!tok.includes('&') && i + 1 < tokens.length) i += 1;
      continue;
    }
    cleanTokens.push(tok);
  }

  return { cleanTokens, hasFileWriteRedirect };
}

function parseShellSegment(segmentText: string, cwd = '') {
  const { head, hasPipe } = splitFirstPipelineCommand(segmentText);
  const { cleanTokens: tokens, hasFileWriteRedirect } = stripRedirectionTokens(tokenizeShellCommand(head));
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (ENV_ASSIGN_RE.test(tok)) {
      i += 1;
      continue;
    }
    const base = path.posix.basename(tok.replace(/\\/g, '/')).toLowerCase();
    if (base === 'env') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i]!;
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-C' || arg === '--chdir') {
          if (cwd && tokens[i + 1]) cwd = path.resolve(cwd, tokens[i + 1]!);
          i += 2;
          continue;
        }
        if (arg.startsWith('--chdir=') || arg.startsWith('-C')) {
          if (cwd) cwd = path.resolve(cwd, arg.slice(arg.startsWith('-C') ? 2 : 8));
          i += 1;
          continue;
        }
        if (arg === '-u' || arg === '-S') {
          i += 2;
          continue;
        }
        if (arg.startsWith('-') || ENV_ASSIGN_RE.test(arg)) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'timeout') {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        if (flag === '-k' || flag === '-s' || flag === '--kill-after' || flag === '--signal') {
          i += 2;
        } else {
          i += 1;
        }
      }
      // Consume duration operand
      if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[i]!)) {
        i += 1;
      }
      continue;
    }
    if (base === 'time' || base === 'nohup' || base === 'command' || base === 'exec' || base === 'rtk') {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith('-')) i += 1;
      continue;
    }
    if (base === 'nice') {
      i += 1;
      if (i < tokens.length && tokens[i] === '-n') i += 2;
      else if (i < tokens.length && /^-\d+$/.test(tokens[i]!)) i += 1;
      continue;
    }
    if (base === 'npx' || base === 'bunx') {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const flag = tokens[i]!;
        if (flag === '-p' || flag === '--package' || flag === '-w' || flag === '--workspace') {
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if ((base === 'pnpm' || base === 'yarn') && tokens[i + 1] === 'exec') {
      i += 2;
      continue;
    }
    break;
  }
  const rawBin = tokens[i] ?? '';
  const bin = path.posix.basename(rawBin.replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase();
  return { bin, args: tokens.slice(i + 1), cwd, hasPipe, hasFileWriteRedirect, isCd: tokens[0] === 'cd' };
}

function compactTargetArg(rawArg: string): string {
  const cleaned = rawArg.trim().replace(/\\/g, '/');
  if (!cleaned) return '';
  if (cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) {
    return path.posix.basename(cleaned);
  }
  if (cleaned.length <= 48) return cleaned;
  const segs = cleaned.split('/');
  if (segs.length >= 2) {
    return `${segs[segs.length - 2]}/${segs[segs.length - 1]}`;
  }
  return cleaned.slice(0, 48);
}

function pickPrimaryTarget(args: readonly string[]): string {
  const targets: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') continue;
    if (a.startsWith('-')) {
      if (
        a === '-p' ||
        a === '--project' ||
        a === '--config' ||
        a === '-c' ||
        a === '--test-name-pattern' ||
        a === '--test-timeout' ||
        a === '--reporter' ||
        a === '-k' ||
        a === '-m'
      ) {
        i += 1;
      }
      continue;
    }
    targets.push(compactTargetArg(a));
    if (targets.length >= 2) break;
  }
  if (targets.length === 0) return '';
  if (targets.length === 1) return targets[0]!;
  return `${targets[0]} (+more)`;
}

function sanitizeLabel(rawLabel: string, knownRoots: readonly string[]): string {
  const redacted = redactDiffPatch(rawLabel, knownRoots)
    .replace(/\s+/g, ' ')
    .trim();
  if (redacted.length <= MAX_LABEL_CHARS) return redacted;
  return `${redacted.slice(0, MAX_LABEL_CHARS - 1)}…`;
}

type ParsedShellSegment = ReturnType<typeof parseShellSegment>;

function buildShellTestDedupeKey(
  { cwd, bin, args }: ParsedShellSegment,
  knownRoots: readonly string[],
): string {
  const normArgs = args.map((arg) =>
    redactDiffPatch(arg.replace(/\\/g, '/'), knownRoots).trim(),
  );
  // Keep the full directory private to the key. Redacting it would collapse distinct absolute paths.
  return [cwd, bin, ...normArgs].join('\0');
}

export function classifyShellTestCommand(
  segmentText: string,
  knownRoots: readonly string[] = [],
): ClassifiedShellTestCommand | null {
  return classifyParsedTest(parseShellSegment(segmentText), knownRoots);
}

function classifyParsedTest(
  { bin, args }: ParsedShellSegment,
  knownRoots: readonly string[],
): ClassifiedShellTestCommand | null {
  if (args.some((a) => HELP_OR_LIST_FLAGS.has(a))) return null;

  // 1. node --test / scripts/run-tests.mjs / scripts/run-ratchets.mjs
  if (bin === 'node' || bin === 'nodejs') {
    if (args.includes('--test')) {
      const rest = args.filter((a) => a !== '--test');
      const target = pickPrimaryTarget(rest);
      const label = target ? `node --test ${target}` : 'node --test';
      return { label: sanitizeLabel(label, knownRoots), runner: 'node-test' };
    }
    const scriptArg = args.find((a) => !a.startsWith('-'));
    if (scriptArg) {
      const scriptBase = path.posix.basename(scriptArg.replace(/\\/g, '/')).toLowerCase();
      if (scriptBase === 'run-tests.mjs' || scriptBase === 'run-tests.ts') {
        const mode = args.includes('--core')
          ? ' --core'
          : args.includes('--harness')
            ? ' --harness'
            : '';
        return { label: sanitizeLabel(`run-tests${mode}`, knownRoots), runner: 'node-test' };
      }
      if (scriptBase === 'run-ratchets.mjs' || scriptBase === 'run-ratchets.ts') {
        return { label: 'check:arch', runner: 'node-test' };
      }
    }
    return null;
  }

  // 2. Direct JS/TS test runners
  if (bin === 'vitest' || bin === 'jest' || bin === 'mocha') {
    if (args.includes('--watch') || args.includes('-w')) return null;
    const filteredArgs = args.filter((a, idx) => !(idx === 0 && a === 'run'));
    const target = pickPrimaryTarget(filteredArgs);
    const label = target ? `${bin} ${target}` : bin;
    return { label: sanitizeLabel(label, knownRoots), runner: bin };
  }

  // 3. TypeScript strict typecheck (`tsc --noEmit` / `tsc -b` / `tsc --build`)
  if (bin === 'tsc') {
    const hasNoEmit = args.includes('--noEmit') || args.includes('--noemit');
    const hasBuild = args.includes('-b') || args.includes('--build');
    if (!hasNoEmit && !hasBuild) return null;
    const projIdx = args.findIndex((a) => a === '-p' || a === '--project');
    const projArg = projIdx >= 0 && args[projIdx + 1] ? compactTargetArg(args[projIdx + 1]!) : '';
    const mode = hasNoEmit ? '--noEmit' : '--build';
    const label = projArg ? `tsc ${mode} ${projArg}` : `tsc ${mode}`;
    return { label: sanitizeLabel(label, knownRoots), runner: 'tsc' };
  }

  // 4. Package manager scripts (npm / pnpm / yarn / bun)
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    let idx = 0;
    let scope = '';
    while (idx < args.length && args[idx]!.startsWith('-')) {
      const flag = args[idx]!;
      if (flag === '--prefix' || flag === '-C' || flag === '--dir' || flag === '--filter' || flag === '-w' || flag === '--workspace') {
        if (args[idx + 1]) scope = compactTargetArg(args[idx + 1]!);
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const sub = args[idx]?.toLowerCase() ?? '';
    if (!sub) return null;
    if (sub === 'test' || sub === 't') {
      const label = scope ? `${bin} test (${scope})` : `${bin} test`;
      return { label: sanitizeLabel(label, knownRoots), runner: bin };
    }
    if (sub === 'run' || sub === 'run-script') {
      const script = args[idx + 1] ?? '';
      if (TEST_SCRIPT_NAME_RE.test(script)) {
        const label = scope ? `${bin} run ${script} (${scope})` : `${bin} run ${script}`;
        return { label: sanitizeLabel(label, knownRoots), runner: bin };
      }
      return null;
    }
    if ((bin === 'pnpm' || bin === 'yarn') && TEST_SCRIPT_NAME_RE.test(sub)) {
      const label = scope ? `${bin} ${sub} (${scope})` : `${bin} ${sub}`;
      return { label: sanitizeLabel(label, knownRoots), runner: bin };
    }
    return null;
  }

  // 5. Python / Go / Rust / Deno / Linters
  if (bin === 'pytest' || bin === 'py.test') {
    const target = pickPrimaryTarget(args);
    return { label: sanitizeLabel(target ? `pytest ${target}` : 'pytest', knownRoots), runner: 'pytest' };
  }
  if (bin === 'python' || bin === 'python3') {
    const mIdx = args.indexOf('-m');
    const mod = mIdx >= 0 ? (args[mIdx + 1]?.toLowerCase() ?? '') : '';
    if (mod === 'pytest' || mod === 'unittest') {
      const target = pickPrimaryTarget(args.slice(mIdx + 2));
      return { label: sanitizeLabel(target ? `${mod} ${target}` : mod, knownRoots), runner: mod };
    }
    return null;
  }
  if (bin === 'go' && (args[0] === 'test' || args[0] === 'vet')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `go ${args[0]} ${target}` : `go ${args[0]}`, knownRoots), runner: 'go' };
  }
  if (bin === 'cargo' && (args[0] === 'test' || args[0] === 'check' || args[0] === 'clippy')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `cargo ${args[0]} ${target}` : `cargo ${args[0]}`, knownRoots), runner: 'cargo' };
  }
  if (bin === 'deno' && (args[0] === 'test' || args[0] === 'check')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `deno ${args[0]} ${target}` : `deno ${args[0]}`, knownRoots), runner: 'deno' };
  }
  if (bin === 'eslint' || bin === 'mypy' || bin === 'pyright') {
    const target = pickPrimaryTarget(args);
    return { label: sanitizeLabel(target ? `${bin} ${target}` : bin, knownRoots), runner: bin };
  }
  if ((bin === 'biome' || bin === 'ruff') && (args[0] === 'check' || args[0] === 'lint')) {
    const target = pickPrimaryTarget(args.slice(1));
    return { label: sanitizeLabel(target ? `${bin} ${args[0]} ${target}` : `${bin} ${args[0]}`, knownRoots), runner: bin };
  }

  return null;
}

function classifyShellSegmentKind({ bin, args, hasFileWriteRedirect }: ParsedShellSegment):
  | { kind: 'git_commit' }
  | { kind: 'git_rev_parse_head' }
  | { kind: 'mutation' }
  | { kind: 'noop' } {
  if (bin === 'git') {
    let idx = 0;
    while (idx < args.length && args[idx]!.startsWith('-')) {
      const flag = args[idx]!;
      if (flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree') {
        idx += 2;
      } else {
        idx += 1;
      }
    }
    const sub = args[idx]?.toLowerCase() ?? '';
    const subArgs = args.slice(idx + 1);
    if (sub === 'commit') return { kind: 'git_commit' };
    if (sub === 'rev-parse' && subArgs.includes('HEAD')) return { kind: 'git_rev_parse_head' };
    if (MUTATING_GIT_SUBCMDS.has(sub)) return { kind: 'mutation' };
    if (sub === 'stash' && subArgs[0] && MUTATING_STASH_SUBCMDS.has(subArgs[0].toLowerCase())) {
      return { kind: 'mutation' };
    }
    return hasFileWriteRedirect ? { kind: 'mutation' } : { kind: 'noop' };
  }

  if (hasFileWriteRedirect) return { kind: 'mutation' };
  if (MUTATING_SHELL_BINS.has(bin)) return { kind: 'mutation' };
  if ((bin === 'sed' || bin === 'perl') && args.some((a) => a === '-i' || a.startsWith('-i'))) {
    return { kind: 'mutation' };
  }
  if (bin === 'tee') {
    const dest = args.find((a) => !a.startsWith('-'));
    if (dest && dest !== '/dev/null' && !dest.startsWith('/tmp/') && !dest.startsWith('/var/tmp/')) {
      return { kind: 'mutation' };
    }
    return { kind: 'noop' };
  }
  if ((bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') &&
      (args[0] === 'install' || args[0] === 'ci' || args[0] === 'add' || args[0] === 'remove' || args[0] === 'uninstall')) {
    return { kind: 'mutation' };
  }
  return { kind: 'noop' };
}

function analyzeShellCommand(
  command: string,
  initialCwd: string,
  output: string,
  execStatus: ExecutionStatus,
  exitCode: number | null,
  startedAt: number,
  finishedAt: number,
  knownRoots: readonly string[],
  out: TimelineEvent[],
  hasReliableExitCode = true,
): void {
  const segments = splitTopLevelShellSegments(command);
  if (segments.length === 0) return;

  let cwd = initialCwd;
  let previousCwd = initialCwd;
  let cdFallbackIdx = -1;
  let hasPipefail = false;
  let hasErrexit = false;
  const collectedTests: Array<{
    classified: ClassifiedShellTestCommand;
    dedupeKey: string;
    suppressesFailure: boolean;
    chainedWithoutErrexit: boolean;
    pipedWithoutPipefail: boolean;
    segmentIdx: number;
  }> = [];

  const nonTestOps: Array<{ segmentIdx: number; event: TimelineEvent }> = [];

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx]!;
    let matchedShellSetOpt = false;
    if (SET_PIPEFAIL_RE.test(seg.text)) {
      hasPipefail = true;
      matchedShellSetOpt = true;
    }
    if (UNSET_PIPEFAIL_RE.test(seg.text)) {
      hasPipefail = false;
      matchedShellSetOpt = true;
    }
    if (SET_ERREXIT_RE.test(seg.text)) {
      hasErrexit = true;
      matchedShellSetOpt = true;
    }
    if (UNSET_ERREXIT_RE.test(seg.text)) {
      hasErrexit = false;
      matchedShellSetOpt = true;
    }
    if (matchedShellSetOpt && /^\s*set\s+/.test(seg.text)) {
      continue;
    }
    // In `cd dir || test`, the test can only run in the old directory, and a zero
    // exit code may just mean that cd succeeded and the test never ran.
    const isCdFallback = idx === cdFallbackIdx;
    const parsed = parseShellSegment(seg.text, isCdFallback ? previousCwd : cwd);
    // A pipeline runs cd in a subshell. env -C only affects the command it wraps.
    if (parsed.isCd && !parsed.hasPipe) {
      const dir = parsed.args.find((arg) => arg !== '--' && arg !== '-L' && arg !== '-P');
      const nextCwd = dir === '-' ? previousCwd : path.resolve(parsed.cwd, dir ?? '~');
      previousCwd = parsed.cwd;
      cwd = nextCwd;
      if (seg.opAfter === '||') cdFallbackIdx = idx + 1;
    }
    const testMatch = classifyParsedTest(parsed, knownRoots);
    if (testMatch) {
      const { suppressesFailure, chainedWithoutErrexit } = analyzeSegmentFailureMasking(
        segments,
        idx,
        hasErrexit,
      );
      const dedupeKey = buildShellTestDedupeKey(parsed, knownRoots);
      collectedTests.push({
        classified: testMatch,
        dedupeKey,
        suppressesFailure: suppressesFailure || isCdFallback,
        chainedWithoutErrexit,
        pipedWithoutPipefail: parsed.hasPipe && !hasPipefail,
        segmentIdx: idx,
      });
      continue;
    }
    const segKind = classifyShellSegmentKind(parsed);
    if (segKind.kind === 'mutation') {
      nonTestOps.push({ segmentIdx: idx, event: { kind: 'mutation', ts: finishedAt } });
    } else if (segKind.kind === 'git_commit') {
      const shaMatch = GIT_COMMIT_OUT_RE.exec(output);
      nonTestOps.push({
        segmentIdx: idx,
        event: {
          kind: 'commit',
          ts: finishedAt,
          startedAt,
          shaPrefix: shaMatch?.[1]?.toLowerCase() ?? null,
          ok: execStatus === 'passed',
        },
      });
    } else if (segKind.kind === 'git_rev_parse_head' && execStatus === 'passed') {
      const shaMatch = FULL_GIT_SHA_LINE_RE.exec(output.trim());
      if (shaMatch?.[1]) {
        nonTestOps.push({
          segmentIdx: idx,
          event: { kind: 'head_observed', ts: finishedAt, shaPrefix: shaMatch[1].toLowerCase() },
        });
      }
    }
  }

  if (collectedTests.length === 0) {
    for (const op of nonTestOps) out.push(op.event);
    return;
  }

  const resolveTestVerdict = (
    item: (typeof collectedTests)[number],
  ): { status: ExecutionStatus; exitCode: number | null } => {
    if (execStatus === 'failed') return { status: 'failed', exitCode: exitCode ?? 1 };
    if (execStatus === 'incomplete') return { status: 'incomplete', exitCode: null };

    // execStatus === 'passed' (overall shell exited 0 or inferred from status='done' without exit code):
    // Inspect output/fallback whenever the shell could have masked the test runner's exit code
    // (`||` fallback, `;`/`\n` chaining without `set -e`, a pipeline without `set -o pipefail`),
    // or when no explicit/parsed exit code was present (e.g., truncated tool output).
    const outputShowsFailure =
      NODE_TEST_FAIL_OUTPUT_RE.test(output) || GENERIC_TEST_FAIL_OUTPUT_RE.test(output);
    const outputShowsPass =
      (NODE_TEST_PASS_OUTPUT_RE.test(output) && NODE_TEST_ZERO_FAIL_RE.test(output)) ||
      GENERIC_TEST_PASS_OUTPUT_RE.test(output);

    if (item.suppressesFailure || item.chainedWithoutErrexit || item.pipedWithoutPipefail) {
      if (outputShowsFailure) {
        return { status: 'failed', exitCode: 1 };
      }
      if (item.suppressesFailure) {
        return { status: 'incomplete', exitCode: null };
      }
      if (item.chainedWithoutErrexit && collectedTests.length > 1) {
        return { status: 'incomplete', exitCode: null };
      }
      if (!outputShowsPass) {
        return { status: 'incomplete', exitCode: null };
      }
    } else if (!hasReliableExitCode) {
      if (outputShowsFailure) {
        return { status: 'failed', exitCode: 1 };
      }
      if (TRUNCATED_OUTPUT_RE.test(output) && !outputShowsPass) {
        return { status: 'incomplete', exitCode: null };
      }
    }
    return { status: 'passed', exitCode: 0 };
  };

  if (execStatus === 'passed' || collectedTests.length === 1) {
    // Emit non-test ops and test events in exact segment order
    const combined: Array<{ segmentIdx: number; event: TimelineEvent }> = [...nonTestOps];
    for (const t of collectedTests) {
      const verdict = resolveTestVerdict(t);
      combined.push({
        segmentIdx: t.segmentIdx,
        event: {
          kind: 'test',
          ts: finishedAt,
          label: t.classified.label,
          dedupeKey: t.dedupeKey,
          status: verdict.status,
          exitCode: verdict.exitCode,
        },
      });
    }
    combined.sort((a, b) => a.segmentIdx - b.segmentIdx);
    for (const entry of combined) out.push(entry.event);
    return;
  }

  // Compound command with multiple tests that failed or was incomplete:
  // emit mutations before first test, then a single combined check so we never guess which sub-check passed.
  const firstTestIdx = collectedTests[0]!.segmentIdx;
  for (const op of nonTestOps) {
    if (op.segmentIdx < firstTestIdx) out.push(op.event);
  }
  const combinedLabel = sanitizeLabel(
    collectedTests.map((t) => t.classified.label).join(' && '),
    knownRoots,
  );
  const combinedDedupeKey = collectedTests.map((t) => t.dedupeKey).join('\n&&\n');
  out.push({
    kind: 'test',
    ts: finishedAt,
    label: combinedLabel,
    dedupeKey: combinedDedupeKey,
    status: execStatus,
    exitCode: execStatus === 'failed' ? (exitCode ?? 1) : null,
  });
  for (const op of nonTestOps) {
    if (op.segmentIdx > firstTestIdx && op.event.kind === 'mutation') out.push(op.event);
  }
}

function classifyStepOutcome(opts: {
  status: string;
  outcome: string;
  isError: boolean;
  explicitExitCode: number | null;
  output: string;
  interrupted: boolean;
  aborted: boolean;
  backgrounded: boolean;
  missingEndSignal: boolean;
}): { execStatus: ExecutionStatus; exitCode: number | null; hasReliableExitCode: boolean } {
  const {
    status,
    outcome,
    isError,
    explicitExitCode,
    output,
    interrupted,
    aborted,
    backgrounded,
    missingEndSignal,
  } = opts;

  const parsedOutputExit = parseExitCodeFromOutput(output);
  const rawExitCode = explicitExitCode ?? parsedOutputExit;

  const isExplicitIncomplete =
    outcome === 'unknown' ||
    outcome === 'not_run' ||
    interrupted ||
    aborted ||
    backgrounded ||
    status === 'running' ||
    status === 'pending' ||
    status === 'interrupted' ||
    status === 'timeout' ||
    status === 'timed_out' ||
    status === 'aborted' ||
    status === 'cancelled' ||
    INCOMPLETE_OUTPUT_RE.test(output) ||
    missingEndSignal;

  if (rawExitCode !== null) {
    if (rawExitCode !== 0) {
      return { execStatus: 'failed', exitCode: rawExitCode, hasReliableExitCode: true };
    }
    if (isExplicitIncomplete) {
      return { execStatus: 'incomplete', exitCode: null, hasReliableExitCode: true };
    }
    if (status === 'error' || status === 'failed' || isError || outcome === 'error') {
      return { execStatus: 'failed', exitCode: 1, hasReliableExitCode: true };
    }
    return { execStatus: 'passed', exitCode: 0, hasReliableExitCode: true };
  }

  if (isExplicitIncomplete) {
    return { execStatus: 'incomplete', exitCode: null, hasReliableExitCode: false };
  }
  if (status === 'error' || status === 'failed' || isError || outcome === 'error') {
    return { execStatus: 'failed', exitCode: 1, hasReliableExitCode: false };
  }
  if (status === 'done' || status === 'completed' || status === 'ok' || outcome === 'ok') {
    return { execStatus: 'passed', exitCode: 0, hasReliableExitCode: false };
  }
  return { execStatus: 'incomplete', exitCode: null, hasReliableExitCode: false };
}

function shellWorkingDirectory(worktree: string, args: Record<string, unknown>): string {
  const cwd = args.cwd ?? args.workdir ?? args.Cwd;
  return typeof cwd === 'string' && cwd.trim() ? normalizeRemoteWorkspacePath(cwd, worktree) : worktree;
}

function extractCommandDetailFromArgs(args: Record<string, unknown> | null): string {
  if (!args) return '';
  for (const key of ['CommandLine', 'command', 'commandLine', 'command_line', 'cmd'] as const) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractPathFromArgs(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'target_file'] as const) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function dedupeChecks(tests: ReadonlyArray<Extract<TimelineEvent, { kind: 'test' }>>): {
  allLatest: Array<Extract<TimelineEvent, { kind: 'test' }>>;
  checks: IssueDiffTestCheck[];
} {
  const byKey = new Map<string, Extract<TimelineEvent, { kind: 'test' }>>();
  for (const t of tests) {
    const key = t.dedupeKey ?? t.label;
    if (byKey.has(key)) byKey.delete(key);
    byKey.set(key, t);
  }
  const allLatest = Array.from(byKey.values());
  const withExitCode = allLatest.filter((item) => item.exitCode !== null);

  let selected: Array<Extract<TimelineEvent, { kind: 'test' }>>;
  if (withExitCode.length <= MAX_CHECKS) {
    selected = withExitCode;
  } else {
    // Always preserve failed checks first so >MAX_CHECKS passing checks never evict a failure.
    const failed = withExitCode.filter((item) => item.status === 'failed' || item.exitCode !== 0);
    const passed = withExitCode.filter((item) => item.status !== 'failed' && item.exitCode === 0);
    const keptFailed = failed.slice(-MAX_CHECKS);
    const remainingSlots = MAX_CHECKS - keptFailed.length;
    const keptPassed = remainingSlots > 0 ? passed.slice(-remainingSlots) : [];
    const keptSet = new Set([...keptFailed, ...keptPassed]);
    selected = withExitCode.filter((item) => keptSet.has(item));
  }

  const checks: IssueDiffTestCheck[] = selected.map((item) => ({
    label: item.label,
    exitCode: item.exitCode!,
    finishedAt: item.ts,
  }));
  return { allLatest, checks };
}

export function evaluateTestTimeline(
  events: readonly TimelineEvent[],
  opts: { head: string; headCommitMs: number | null; dirty: boolean },
): IssueDiffTestsState {
  const { head, headCommitMs, dirty } = opts;
  const allTests = events.filter((e): e is Extract<TimelineEvent, { kind: 'test' }> => e.kind === 'test');
  if (allTests.length === 0) {
    return { state: 'unconfigured', head, checks: [] };
  }

  let lastMutationIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.kind === 'mutation') {
      lastMutationIdx = i;
      break;
    }
  }

  const currentEpoch = events.slice(lastMutationIdx + 1);
  const currentEpochTests = currentEpoch.filter(
    (e): e is Extract<TimelineEvent, { kind: 'test' }> => e.kind === 'test',
  );

  // Case A: code mutation happened after the last test run -> stale
  if (currentEpochTests.length === 0) {
    // Collect checks from the most recent non-empty test epoch
    let prevEpochEnd = lastMutationIdx;
    let prevEpochStart = 0;
    for (let i = prevEpochEnd - 1; i >= 0; i -= 1) {
      if (events[i]!.kind === 'test') {
        for (let j = i - 1; j >= 0; j -= 1) {
          if (events[j]!.kind === 'mutation') {
            prevEpochStart = j + 1;
            break;
          }
        }
        prevEpochEnd = i + 1;
        break;
      }
    }
    const prevTests = events
      .slice(prevEpochStart, prevEpochEnd)
      .filter((e): e is Extract<TimelineEvent, { kind: 'test' }> => e.kind === 'test');
    const { checks } = dedupeChecks(prevTests.length > 0 ? prevTests : allTests);
    return { state: 'stale', head, checks };
  }

  const { allLatest, checks } = dedupeChecks(currentEpochTests);
  const hasFailed = allLatest.some((t) => t.status === 'failed' || (t.exitCode !== null && t.exitCode !== 0));
  const hasIncomplete = allLatest.some((t) => t.status === 'incomplete' || t.exitCode === null);

  // Check if any observed commit / HEAD SHA contradicts current target.head
  let lastObservedSha: string | null = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === 'commit' && ev.ok && ev.shaPrefix) {
      lastObservedSha = ev.shaPrefix;
      break;
    }
    if (ev.kind === 'head_observed') {
      lastObservedSha = ev.shaPrefix;
      break;
    }
  }
  const headLower = head.toLowerCase();
  if (lastObservedSha && !headLower.startsWith(lastObservedSha.toLowerCase())) {
    return { state: 'stale', head, checks };
  }

  // Determine freshness of currentEpochTests against target.head
  let lastTestIdxInEpoch = -1;
  for (let i = currentEpoch.length - 1; i >= 0; i -= 1) {
    if (currentEpoch[i]!.kind === 'test') {
      lastTestIdxInEpoch = i;
      break;
    }
  }
  const latestTestTs = currentEpochTests.reduce((max, t) => Math.max(max, t.ts), 0);
  const commitsAfterLastTest = currentEpoch
    .slice(lastTestIdxInEpoch + 1)
    .filter((e): e is Extract<TimelineEvent, { kind: 'commit' }> => e.kind === 'commit' && e.ok);

  let isFreshForHead = false;
  if (commitsAfterLastTest.length > 0) {
    const lastCommit = commitsAfterLastTest[commitsAfterLastTest.length - 1]!;
    if (lastCommit.shaPrefix) {
      isFreshForHead = headLower.startsWith(lastCommit.shaPrefix.toLowerCase());
    } else if (headCommitMs !== null) {
      isFreshForHead =
        headCommitMs >= Math.floor(lastCommit.startedAt / 1000) * 1000 - COMMIT_TS_SLACK_MS &&
        headCommitMs <= Math.ceil(lastCommit.ts / 1000) * 1000 + COMMIT_TS_SLACK_MS;
    }
  } else if (headCommitMs !== null) {
    isFreshForHead = latestTestTs >= headCommitMs;
  }

  if (!isFreshForHead) {
    return { state: 'stale', head, checks };
  }
  if (hasFailed) {
    return { state: 'failed', head, checks };
  }
  if (hasIncomplete) {
    return { state: 'incomplete', head, checks };
  }
  // Never emit green 'passed' when the worktree has uncommitted changes outside target.head.
  if (dirty) {
    return { state: 'stale', head, checks };
  }
  return { state: 'passed', head, checks };
}

function extractDiffTestTimelineEvents(
  orderedRows: readonly MessageMetaRow[],
  params: ResolveIssueDiffTestsParams,
  parsedMetaByRowIdx: readonly Record<string, unknown>[],
  preResolvedStepsByRowIdx: ReadonlyMap<number, unknown[] | undefined>,
): TimelineEvent[] {
  const {
    issueId,
    worktreeReal,
    repoTopLevel,
    rawWorktree,
    rawRepo,
    knownRoots,
  } = params;
  const repoAndWorktreeRoots = [worktreeReal, repoTopLevel, rawWorktree ?? '', rawRepo ?? ''].filter(Boolean);

  const normalizedIssueId = issueId.trim().toUpperCase();
  const excludedAssistantIds = new Set<string>();
  const apiToolCallsByKey = new Map<string, IndexedToolCallSpec>();
  const seenCallIds = new Set<string>();
  const events: TimelineEvent[] = [];

  for (let rowIdx = 0; rowIdx < orderedRows.length; rowIdx += 1) {
    const row = orderedRows[rowIdx]!;
    const meta = parsedMetaByRowIdx[rowIdx]!;
    const rowCreatedAt = toFiniteTimestamp(row.created_at) ?? 0;

    // Cross-issue isolation: skip rows explicitly attributed to another issue
    const rowIssueRaw =
      typeof meta.issueId === 'string'
        ? meta.issueId
        : typeof meta.issue === 'string'
          ? meta.issue
          : null;
    if (rowIssueRaw && rowIssueRaw.trim() && rowIssueRaw.trim().toUpperCase() !== normalizedIssueId) {
      if (row.role === 'assistant') excludedAssistantIds.add(row.id);
      continue;
    }

    // Index API-runner tool call specs from assistant rows so matching role='tool' rows know their command args
    if (row.role === 'assistant' && Array.isArray(meta.toolCalls)) {
      for (const rawTc of meta.toolCalls) {
        const tc = asObj(rawTc);
        if (!tc) continue;
        const callId = typeof tc.callId === 'string' ? tc.callId.trim() : '';
        const tool = typeof tc.tool === 'string' ? tc.tool.trim().toLowerCase() : '';
        if (!callId || !tool) continue;
        const spec: IndexedToolCallSpec = { tool, args: asObj(tc.args) };
        apiToolCallsByKey.set(`${row.id}\0${callId}`, spec);
        apiToolCallsByKey.set(callId, spec);
      }
    }

    // Format B: API-runner `role='tool', kind='tool'` rows
    if (row.role === 'tool' || row.kind === 'tool') {
      const assistantId = typeof meta.assistantId === 'string' ? meta.assistantId : '';
      if (assistantId && excludedAssistantIds.has(assistantId)) continue;
      const callId = typeof meta.callId === 'string' ? meta.callId.trim() : '';
      if (callId && seenCallIds.has(callId)) continue;
      if (callId) seenCallIds.add(callId);

      const spec =
        (assistantId && callId ? apiToolCallsByKey.get(`${assistantId}\0${callId}`) : undefined) ??
        (callId ? apiToolCallsByKey.get(callId) : undefined);

      const toolName = String(meta.tool ?? meta.toolName ?? meta.name ?? spec?.tool ?? '')
        .trim()
        .toLowerCase();
      if (!toolName) continue;

      if (FILE_MUTATING_TOOLS.has(toolName)) {
        const targetPath =
          extractPathFromArgs(spec?.args ?? null) ??
          (typeof meta.path === 'string' ? meta.path : typeof meta.detail === 'string' ? meta.detail : null);
        if (!isWriteOutsideRepo(targetPath, repoAndWorktreeRoots)) {
          events.push({ kind: 'mutation', ts: rowCreatedAt });
        }
        continue;
      }

      if (!SHELL_TOOLS.has(toolName)) continue;

      const detail =
        extractCommandDetailFromArgs(spec?.args ?? null) ||
        extractCommandDetailFromArgs(meta) ||
        (typeof meta.detail === 'string' ? meta.detail.trim() : '') ||
        (typeof meta.input === 'string' ? meta.input.trim() : '');
      if (!detail) continue;

      const output = typeof row.summary === 'string' ? row.summary : '';
      const outcome = typeof meta.outcome === 'string' ? meta.outcome.trim().toLowerCase() : '';
      const status = typeof meta.status === 'string' ? meta.status.trim().toLowerCase() : '';
      const explicitExitCode = toFiniteExitCode(meta.exitCode ?? meta.exit_code);
      const { execStatus, exitCode, hasReliableExitCode } = classifyStepOutcome({
        status,
        outcome,
        isError: meta.isError === true || meta.ok === false,
        explicitExitCode,
        output,
        interrupted: meta.interrupted === true,
        aborted: meta.aborted === true,
        backgrounded: meta.backgrounded === true,
        missingEndSignal: false,
      });

      analyzeShellCommand(
        normalizeRemoteCommandDetail(detail),
        shellWorkingDirectory(worktreeReal, spec?.args ?? meta),
        output,
        execStatus,
        exitCode,
        rowCreatedAt,
        rowCreatedAt,
        knownRoots,
        events,
        hasReliableExitCode,
      );
      continue;
    }

    // Format A: Harness / Delegate / Native CLI persisted turn steps (`meta.steps` or CAS `meta.stepsCasSha256`)
    const turnObservedSha = extractObservedShaFromMeta(meta);
    if (turnObservedSha) {
      events.push({ kind: 'head_observed', ts: rowCreatedAt, shaPrefix: turnObservedSha });
    }

    const steps = preResolvedStepsByRowIdx.get(rowIdx);
    if (!steps || steps.length === 0) {
      // Fail-closed: if a later turn had externalized steps whose CAS blob expired/missing,
      // invalidate earlier tests rather than preserving a stale green badge.
      const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
      if (sha256 && SHA256_HEX_RE.test(sha256) && events.some((e) => e.kind === 'test')) {
        events.push({ kind: 'mutation', ts: rowCreatedAt });
      }
      continue;
    }

    const turnAbortedOrTimedOut = meta.aborted === true || meta.timedOut === true;
    for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
      const step = asObj(steps[stepIdx]);
      if (!step) continue;
      const stepKind = typeof step.kind === 'string' ? step.kind.trim().toLowerCase() : '';
      if (stepKind && stepKind !== 'tool') continue;

      const callId = typeof step.callId === 'string' ? step.callId.trim() : '';
      if (callId && seenCallIds.has(callId)) continue;
      if (callId) seenCallIds.add(callId);

      const toolName = String(step.toolName ?? step.name ?? '').trim().toLowerCase();
      if (!toolName) continue;

      const startedAt = toFiniteTimestamp(step.ts) ?? rowCreatedAt;
      const finishedAt = toFiniteTimestamp(step.endTs) ?? startedAt;
      const detail =
        (typeof step.detail === 'string' ? step.detail.trim() : '') ||
        extractCommandDetailFromArgs(step) ||
        (typeof step.input === 'string' ? step.input.trim() : '');

      if (FILE_MUTATING_TOOLS.has(toolName)) {
        const targetPath = detail || extractPathFromArgs(step);
        if (!isWriteOutsideRepo(targetPath, repoAndWorktreeRoots)) {
          events.push({ kind: 'mutation', ts: finishedAt });
        }
        continue;
      }

      if (!SHELL_TOOLS.has(toolName)) continue;
      if (!detail) continue;

      const output = typeof step.output === 'string' ? step.output : '';
      const status = typeof step.status === 'string' ? step.status.trim().toLowerCase() : '';
      const outcome = typeof step.outcome === 'string' ? step.outcome.trim().toLowerCase() : '';
      const explicitExitCode = toFiniteExitCode(step.exitCode ?? step.exit_code);
      const isLastStep = stepIdx === steps.length - 1;
      const hasStartTs = typeof step.ts === 'number' && Number.isFinite(step.ts);
      const hasEndTs = typeof step.endTs === 'number' && Number.isFinite(step.endTs);
      // `TurnStepCollector.onToolStart` initializes `status: 'done'` without `endTs` or `output`.
      // If a turn crashes/aborts before `onToolEnd`, the step lacks `endTs`, `output`, and `exitCode`.
      const missingEndSignal =
        (hasStartTs && !hasEndTs && !output && explicitExitCode === null) ||
        (turnAbortedOrTimedOut && isLastStep && !hasEndTs && explicitExitCode === null);

      const { execStatus, exitCode, hasReliableExitCode } = classifyStepOutcome({
        status,
        outcome,
        isError: step.isError === true || step.ok === false,
        explicitExitCode,
        output,
        interrupted: step.interrupted === true,
        aborted: step.aborted === true,
        backgrounded: step.backgrounded === true,
        missingEndSignal,
      });

      analyzeShellCommand(
        normalizeRemoteCommandDetail(detail),
        shellWorkingDirectory(worktreeReal, step),
        output,
        execStatus,
        exitCode,
        startedAt,
        finishedAt,
        knownRoots,
        events,
        hasReliableExitCode,
      );
    }
  }

  return events;
}

function storeCachedDiffTestTimeline(
  db: DatabaseSync,
  key: string,
  events: TimelineEvent[],
): void {
  const cache = getDiffTestsTimelineCache(db);
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { expiresAt: Date.now() + DIFF_TESTS_CACHE_TTL_MS, events });
  while (cache.size > MAX_DIFF_TESTS_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Non-blocking async variant for Gateway HTTP diff routes: caches parsed test timelines
 * by `(issueId, actorId, latestMessageId, ...)` and hydrates externalized CAS step blobs
 * asynchronously via `resolveMetaStepsAsync` so Gateway's event loop never stalls.
 */
export async function resolveIssueDiffTestsAsync(
  params: ResolveIssueDiffTestsParams,
): Promise<IssueDiffTestsState> {
  const { db, tracesDir, issueId, actorId, head, headCommitMs, dirty } = params;
  const rows: MessageMetaRow[] | null = queryIssueDiffTestMessages(db, actorId, MAX_MESSAGE_ROWS);
  if (!rows || rows.length === 0) {
    return { state: 'unconfigured', head, checks: [] };
  }

  const cacheKey = buildDiffTestsCacheKey(params, rows);
  const cache = getDiffTestsTimelineCache(db);
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    cache.delete(cacheKey);
    cache.set(cacheKey, cached);
    return evaluateTestTimeline(cached.events, { head, headCommitMs, dirty });
  }

  const orderedRows = [...rows].reverse();
  const parsedMetaByRowIdx = orderedRows.map((row) => asObj(safeParseJsonOrEmpty(row.meta)) ?? {});
  const normalizedIssueId = issueId.trim().toUpperCase();
  const preResolvedStepsByRowIdx = new Map<number, unknown[] | undefined>();
  const casHydrationJobs: Array<{ rowIdx: number; meta: Record<string, unknown> }> = [];

  for (let rowIdx = 0; rowIdx < orderedRows.length; rowIdx += 1) {
    const row = orderedRows[rowIdx]!;
    if (row.role === 'tool' || row.kind === 'tool') continue;
    const meta = parsedMetaByRowIdx[rowIdx]!;
    const rowIssueRaw =
      typeof meta.issueId === 'string'
        ? meta.issueId
        : typeof meta.issue === 'string'
          ? meta.issue
          : null;
    if (rowIssueRaw && rowIssueRaw.trim() && rowIssueRaw.trim().toUpperCase() !== normalizedIssueId) {
      continue;
    }
    if (Array.isArray(meta.steps) && meta.steps.length > 0) {
      preResolvedStepsByRowIdx.set(rowIdx, meta.steps);
      continue;
    }
    const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
    if (sha256 && tracesDir && SHA256_HEX_RE.test(sha256)) {
      casHydrationJobs.push({ rowIdx, meta });
    } else {
      preResolvedStepsByRowIdx.set(rowIdx, undefined);
    }
  }

  if (casHydrationJobs.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(CAS_STEPS_ASYNC_CONCURRENCY, casHydrationJobs.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < casHydrationJobs.length) {
          const job = casHydrationJobs[cursor++]!;
          const steps = await resolveMetaStepsAsync(job.meta, tracesDir);
          preResolvedStepsByRowIdx.set(job.rowIdx, steps);
        }
      }),
    );
  }

  const events = extractDiffTestTimelineEvents(
    orderedRows,
    params,
    parsedMetaByRowIdx,
    preResolvedStepsByRowIdx,
  );
  storeCachedDiffTestTimeline(db, cacheKey, events);
  return evaluateTestTimeline(events, { head, headCommitMs, dirty });
}

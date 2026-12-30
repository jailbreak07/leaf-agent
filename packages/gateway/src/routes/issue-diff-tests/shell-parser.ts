import path from 'node:path';
import { redactDiffPatch } from '../issue-diff-git.ts';

export type ShellOp = '' | ';' | '\n' | '&&' | '||';

export interface ShellSegment {
  text: string;
  opAfter: ShellOp;
}

const MAX_LABEL_CHARS = 80;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const OR_ALWAYS_EXIT_FAIL_RE = /^exit\s+[1-9]\d*(?:\s|$)/;
const OR_ALWAYS_FAIL_CMD_RE = /^(?:false|return\s+[1-9]\d*)(?:\s|$)/;

export function splitTopLevelShellSegments(command: string): ShellSegment[] {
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

export function splitFirstPipelineCommand(segment: string): { head: string; hasPipe: boolean } {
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

export function analyzeSegmentFailureMasking(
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

export function parseShellSegment(segmentText: string, cwd = '') {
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

export type ParsedShellSegment = ReturnType<typeof parseShellSegment>;

export function compactTargetArg(rawArg: string): string {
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

export function pickPrimaryTarget(args: readonly string[]): string {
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

export function sanitizeLabel(rawLabel: string, knownRoots: readonly string[]): string {
  const redacted = redactDiffPatch(rawLabel, knownRoots)
    .replace(/\s+/g, ' ')
    .trim();
  if (redacted.length <= MAX_LABEL_CHARS) return redacted;
  return `${redacted.slice(0, MAX_LABEL_CHARS - 1)}…`;
}

export function buildShellTestDedupeKey(
  { cwd, bin, args }: ParsedShellSegment,
  knownRoots: readonly string[],
): string {
  const normArgs = args.map((arg) =>
    redactDiffPatch(arg.replace(/\\/g, '/'), knownRoots).trim(),
  );
  // Keep the full directory private to the key. Redacting it would collapse distinct absolute paths.
  return [cwd, bin, ...normArgs].join('\0');
}

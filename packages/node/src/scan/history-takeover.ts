// Deterministic read-only local user-history & active-project scanner ("takeover scan").
// Shared by both CLI (`leaf setup scan-work`) and desktop first-run onboarding.
// Security invariants:
//   - Strictly read-only; never modifies files or acquires git locks (GIT_OPTIONAL_LOCKS=0).
//   - Never reads OAuth tokens, Cookies, Keychains, .env, SSH keys, or credential files.
//   - Defends against symlink escapes outside explicit whitelisted roots.
//   - Extracts ONLY human-authored user messages (skips assistant output & tool results).
//   - Deterministically redacts secrets and enforces a hard UTF-8 JSON `maxBytes` ceiling.

import { execFile, spawn, type ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  buildNeutralizedGitDriverConfigArgs,
  isMacosTccProtectedPath,
  isSensitiveFilePath,
  readEnvVar,
  redactSecrets,
  resolveSafeNoopBinary,
} from '../../../platform/src/index.ts';
import { mapScanBatch } from './scan-batch.ts';
import {
  extractCrossPlatformBasename,
  joinPathForHost,
  normalizePathKey,
  resolveHomeDir,
  resolvePlatformUserDirs,
  stripUtf8Bom,
} from './platform-paths.ts';

const execFileAsync = promisify(execFile);

// Desktop passes only the checked directories. Keep CLI defaults unchanged.
export const TAKEOVER_SESSION_DIRS = {
  claude: '.claude/projects', codex: '.codex/sessions', cursor: '.cursor/projects',
  kimi: '.kimi/sessions', 'kimi-code': '.kimi-code/sessions', pi: '.pi/agent/sessions',
  gemini: '.gemini/tmp', agy: '.gemini/antigravity-cli/conversations',
  'agy-ide': '.gemini/antigravity/conversations',
  'agy-brain': '.gemini/antigravity-cli/brain', 'agy-ide-brain': '.gemini/antigravity/brain',
} as const;
export type TakeoverHistorySource = keyof typeof TAKEOVER_SESSION_DIRS | 'opencode';

export function resolveTakeoverSessionDir(
  source: keyof typeof TAKEOVER_SESSION_DIRS,
  homeDir: string,
  env: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
): string {
  switch (source) {
    case 'claude': {
      const custom = readEnvVar(env, 'CLAUDE_CONFIG_DIR', platform)?.trim();
      return custom ? joinPathForHost(custom, 'projects') : joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS.claude);
    }
    case 'codex': {
      const custom = readEnvVar(env, 'CODEX_HOME', platform)?.trim();
      return custom ? joinPathForHost(custom, 'sessions') : joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS.codex);
    }
    case 'kimi-code': {
      const custom = readEnvVar(env, 'KIMI_CODE_HOME', platform)?.trim();
      return custom ? joinPathForHost(custom, 'sessions') : joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS['kimi-code']);
    }
    case 'pi': {
      const custom =
        readEnvVar(env, 'OAR_PI_AGENT_DIR', platform)?.trim() ||
        readEnvVar(env, 'PI_CODING_AGENT_DIR', platform)?.trim();
      return custom ? joinPathForHost(custom, 'sessions') : joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS.pi);
    }
    case 'gemini': {
      const custom =
        readEnvVar(env, 'GEMINI_HOME', platform)?.trim() ||
        readEnvVar(env, 'GEMINI_CLI_HOME', platform)?.trim();
      return custom ? joinPathForHost(custom, 'tmp') : joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS.gemini);
    }
    case 'agy': {
      const agyHome = readEnvVar(env, 'AGY_HOME', platform)?.trim();
      if (agyHome) return joinPathForHost(agyHome, 'conversations');
      const geminiHome =
        readEnvVar(env, 'GEMINI_HOME', platform)?.trim() ||
        readEnvVar(env, 'GEMINI_CLI_HOME', platform)?.trim();
      if (geminiHome) return joinPathForHost(geminiHome, 'antigravity-cli', 'conversations');
      return joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS.agy);
    }
    case 'agy-brain': {
      const agyHome = readEnvVar(env, 'AGY_HOME', platform)?.trim();
      if (agyHome) return joinPathForHost(agyHome, 'brain');
      const geminiHome =
        readEnvVar(env, 'GEMINI_HOME', platform)?.trim() ||
        readEnvVar(env, 'GEMINI_CLI_HOME', platform)?.trim();
      if (geminiHome) return joinPathForHost(geminiHome, 'antigravity-cli', 'brain');
      return joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS['agy-brain']);
    }
    case 'agy-ide': {
      const geminiHome = readEnvVar(env, 'GEMINI_HOME', platform)?.trim();
      if (geminiHome) return joinPathForHost(geminiHome, 'antigravity', 'conversations');
      return joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS['agy-ide']);
    }
    case 'agy-ide-brain': {
      const geminiHome = readEnvVar(env, 'GEMINI_HOME', platform)?.trim();
      if (geminiHome) return joinPathForHost(geminiHome, 'antigravity', 'brain');
      return joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS['agy-ide-brain']);
    }
    default:
      return joinPathForHost(homeDir, TAKEOVER_SESSION_DIRS[source]);
  }
}

export interface TakeoverUserMessage {
  readonly source: TakeoverHistorySource;
  readonly timestamp: string;
  readonly text: string;
  readonly sessionId?: string;
  readonly assistantSummary?: string;
  readonly touchedFiles?: readonly string[];
}

export interface TakeoverRuleDoc {
  readonly file: 'CLAUDE.md' | 'AGENTS.md' | '.cursorrules';
  readonly excerpt: string;
}

export interface TakeoverGitSummary {
  readonly isGitRepo: boolean;
  readonly branch: string | null;
  readonly dirty: boolean;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly changedFiles: readonly string[];
  readonly recentCommits: readonly string[];
  readonly statusTruncated?: boolean;
  readonly statusError?: string;
}

export interface TakeoverProjectSummary {
  readonly path: string;
  readonly name: string;
  readonly sources: readonly (TakeoverHistorySource | 'root')[];
  readonly lastActiveAt: string | null;
  readonly messageCount: number;
  readonly git: TakeoverGitSummary;
  readonly rules: readonly TakeoverRuleDoc[];
  readonly recentUserMessages: readonly TakeoverUserMessage[];
}

export interface TakeoverSourceStats {
  readonly source: TakeoverHistorySource;
  readonly scannedFiles: number;
  readonly matchedMessages: number;
  readonly usage?: { observedAt: string; plan: string | null; windows: { usedPercent: number; minutes: number }[] };
  readonly skippedFiles: number;
}

export interface HistoryTakeoverScanResult {
  readonly schemaVersion: 1;
  readonly scannedAt: string;
  readonly windowDays: number;
  readonly projects: readonly TakeoverProjectSummary[];
  readonly unassignedMessages: readonly TakeoverUserMessage[];
  readonly meta: {
    readonly durationMs: number;
    readonly maxBytes: number;
    readonly actualBytes: number;
    readonly truncated: boolean;
    readonly totalProjectsDiscovered: number;
    readonly sources: readonly TakeoverSourceStats[];
    readonly warnings: readonly string[];
  };
}

export interface HistoryTakeoverScanOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly days?: number;
  readonly maxBytes?: number;
  readonly maxProjects?: number;
  readonly maxMessagesPerProject?: number;
  readonly maxMessageChars?: number;
  readonly maxRuleChars?: number;
  // Opt-in for full CLI history import: retain the closing assistant conclusion
  // and edited file clues for each turn without affecting lightweight takeover scans.
  readonly includeAssistantSummary?: boolean;
  readonly roots?: readonly string[];
  // Exact, already enumerated desktop project roots. No ancestor lookup or
  // filesystem access via historical cwd, even when the list is empty.
  readonly approvedProjects?: readonly string[];
  // Exact project roots to retain after full nearest-root discovery so explicit
  // imports keep nested-repo isolation without being dropped by top-N truncation.
  readonly includeProjects?: readonly string[];
  readonly signal?: AbortSignal;
  readonly sources?: readonly TakeoverHistorySource[];
  readonly gitTimeoutMs?: number;
  readonly gitStatusMaxBytes?: number;
  readonly now?: () => number;
}

export const DEFAULT_TAKEOVER_DAYS = 14;
export const DEFAULT_TAKEOVER_MAX_BYTES = 32_768;
export const DEFAULT_TAKEOVER_MAX_PROJECTS = 8;
export const DEFAULT_TAKEOVER_MAX_MESSAGES_PER_PROJECT = 12;
export const DEFAULT_TAKEOVER_MAX_MESSAGE_CHARS = 400;
const MAX_TAKEOVER_MAX_MESSAGE_CHARS = 8000;
export const DEFAULT_TAKEOVER_MAX_RULE_CHARS = 600;
const MAX_ASSISTANT_SUMMARY_CHARS = 800;
const MAX_TOUCHED_FILES_PER_SEGMENT = 8;
const MAX_TOUCHED_FILE_CHARS = 160;
export const MIN_TAKEOVER_MAX_BYTES = 1024;
export const MAX_TAKEOVER_MAX_BYTES = 512_000;

const MAX_FILES_PER_SOURCE = 200;
const MAX_WALK_DEPTH = 6;
const MAX_LINE_BYTES = 256 * 1024;
// A pasted screenshot can make one otherwise-valid user JSONL record several
// MiB long. Keep the normal cap strict, but allow a bounded image-marked line
// through JSON parsing so extractTextFromContent can discard its binary block.
const MAX_IMAGE_LINE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_SCAN_BYTES = 8 * 1024 * 1024;
const HEAD_PEEK_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RULE_READ_BYTES = 16 * 1024;
const MAX_UNASSIGNED_MESSAGES = 8;
const MAX_CHANGED_FILES = 8;
const MAX_RECENT_COMMITS = 3;
const MAX_COMMIT_TITLE_CHARS = 120;
const MAX_WARNINGS = 24;
const DEFAULT_GIT_TIMEOUT_MS = 3000;
const DEFAULT_GIT_STATUS_MAX_BYTES = 16 * 1024 * 1024;
const MIN_GIT_STATUS_MAX_BYTES = 256;
const MAX_GIT_STATUS_MAX_BYTES = 64 * 1024 * 1024;
const MAX_GIT_STATUS_LINE_CHARS = 4096;

const CLI_DEFAULT_SOURCES: readonly TakeoverHistorySource[] = ['claude', 'codex', 'agy', 'opencode'];
const RULE_DOC_NAMES: readonly TakeoverRuleDoc['file'][] = ['CLAUDE.md', 'AGENTS.md', '.cursorrules'];

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:hf|npm|gsk)_[A-Za-z0-9]{16,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(?:glpat|xai)-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
];

const HIGH_ENTROPY_CANDIDATE_RE = /(?<![A-Za-z0-9+/_=-])([A-Za-z0-9+/_=-]{36,160})(?![A-Za-z0-9+/_=-])/g;

const SYSTEM_BLOCK_PATTERNS: readonly RegExp[] = [
  /<leaf-system-context>[\s\S]*?<\/leaf-system-context>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<user_instructions>[\s\S]*?<\/user_instructions>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<bash-stdout>[\s\S]*?<\/bash-stdout>/gi,
  /<bash-stderr>[\s\S]*?<\/bash-stderr>/gi,
  /<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/gi,
  /<command-name>[\s\S]*?<\/command-name>/gi,
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<command-args>[\s\S]*?<\/command-args>/gi,
  /<permissions instructions>[\s\S]*?<\/permissions instructions>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi,
];

const BOILERPLATE_ONLY_MESSAGES = new Set([
  '/clear', '/compact', '/exit', '/quit', '/help', '/status', '/model', '/init', 'exit', 'quit',
]);

const IMAGE_LINE_MARKER_RE = /"(?:type|media_type|image_url)"\s*:\s*"(?:image|input_image|image_url|image\/)/i;

interface RawUserMessage {
  source: TakeoverHistorySource;
  timestampMs: number;
  text: string;
  cwd: string | null;
  sessionId?: string;
  assistantSummary?: string;
  touchedFiles?: string[];
}

interface MutableProject {
  path: string;
  name: string;
  sources: Set<TakeoverHistorySource | 'root'>;
  lastActiveMs: number;
  messageCount: number;
  messages: RawUserMessage[];
}

interface CandidateFile {
  filePath: string;
  realPath: string;
  mtimeMs: number;
  size: number;
}

function clampInt(val: number | undefined, fallback: number, min: number, max: number): number {
  if (val === undefined || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of input) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksLikeHighEntropySecret(token: string): boolean {
  if (token.length < 36 || token.includes('://') || token.startsWith('/')) return false;
  // Avoid false positives on hex SHAs, UUIDs, pure paths, or snake/kebab identifiers.
  if (/^[0-9a-f]+$/i.test(token)) return false;
  if (/^[A-Za-z0-9_]+$/.test(token) && token.includes('_') && /^[A-Z_]+$/.test(token)) return false;
  if (token.split('/').length > 3) return false;
  const hasUpper = /[A-Z]/.test(token);
  const hasLower = /[a-z]/.test(token);
  const hasDigit = /\d/.test(token);
  if (!(hasUpper && hasLower && hasDigit)) return false;
  return shannonEntropy(token) >= 4.5;
}

/**
 * Deterministically redacts known API keys, tokens, PEM keys, credential assignments,
 * and high-entropy secret-like tokens from free-form user messages and project snippets.
 */
export function redactTakeoverText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = redactSecrets(text);
  for (const re of EXTRA_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  out = out.replace(HIGH_ENTROPY_CANDIDATE_RE, (match) =>
    looksLikeHighEntropySecret(match) ? '[REDACTED]' : match,
  );
  return out;
}

/**
 * Truncates a string to at most `maxChars` UTF-16 code units without splitting surrogate pairs
 * or leaving lone surrogates, preserving valid well-formed Unicode for JSON serialization.
 */
export function truncateUnicodeSafe(text: string, maxChars: number, ellipsis = '…'): string {
  const wellFormed = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
  if (maxChars <= 0) return '';
  if (wellFormed.length <= maxChars) return wellFormed;
  const useEllipsis = ellipsis.length > 0 && maxChars > ellipsis.length;
  let cut = useEllipsis ? maxChars - ellipsis.length : maxChars;
  if (cut > 0 && cut < wellFormed.length) {
    const prevCode = wellFormed.charCodeAt(cut - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      cut -= 1;
    }
  }
  const prefix = wellFormed.slice(0, cut).trimEnd();
  const out = useEllipsis ? `${prefix}${ellipsis}` : prefix;
  return typeof out.toWellFormed === 'function' ? out.toWellFormed() : out;
}

function normalizeTextSnippet(raw: string, maxChars: number): string {
  const redacted = redactTakeoverText(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return truncateUnicodeSafe(redacted, maxChars, maxChars <= 3 ? '' : '…');
}

function isPathContained(realTarget: string, realRoot: string, platform: NodeJS.Platform): boolean {
  // Both paths are already realpaths. Keep containment strict on case-sensitive volumes.
  const normRoot = platform === 'win32' ? normalizePathKey(realRoot, platform) : realRoot;
  const normTarget = platform === 'win32' ? normalizePathKey(realTarget, platform) : realTarget;
  if (normTarget === normRoot) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

function isBlockedTakeoverPath(
  realTarget: string,
  allowedRealRoot: string,
  homeDir: string,
): boolean {
  const verdict = isSensitiveFilePath(realTarget, {
    homeDir,
    workFileRoots: [allowedRealRoot],
  });
  if (!verdict.blocked) return false;
  // Allow only the two explicit non-credential hidden entries whitelisted by takeover scan:
  //   1. Project-root `.cursorrules`
  //   2. Antigravity `<id>/.system_generated/logs/transcript.jsonl`
  const base = path.basename(realTarget);
  if (base === '.cursorrules' && verdict.reason === 'hidden dotfile (.cursorrules)') {
    return false;
  }
  if (
    base === 'transcript.jsonl' &&
    verdict.reason === 'hidden path inside work root (.system_generated)'
  ) {
    return false;
  }
  return true;
}

function pushWarning(warnings: string[], msg: string): void {
  if (warnings.length >= MAX_WARNINGS) return;
  const clean = normalizeTextSnippet(msg, 200);
  if (clean && !warnings.includes(clean)) {
    warnings.push(clean);
  }
}

function resolveSafeFileWithinRoot(
  filePath: string,
  allowedRealRoot: string,
  homeDir: string,
  platform: NodeJS.Platform,
  warnings: string[],
): { realPath: string; stat: fs.Stats } | null {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      pushWarning(warnings, 'Skipped symlink in scan root');
      return null;
    }
    if (!lstat.isFile()) return null;
    const realPath = fs.realpathSync(filePath);
    if (!isPathContained(realPath, allowedRealRoot, platform)) {
      pushWarning(warnings, `Skipped symlink escaping allowed root: ${path.basename(filePath)}`);
      return null;
    }
    if (isBlockedTakeoverPath(realPath, allowedRealRoot, homeDir)) {
      pushWarning(warnings, `Skipped protected credential path: ${path.basename(filePath)}`);
      return null;
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) return null;
    return { realPath, stat };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      pushWarning(warnings, `Permission denied reading ${path.basename(filePath)}`);
    }
    return null;
  }
}

interface HistoryRead {
  homeDir: string;
  platform: NodeJS.Platform;
  cutoffMs: number;
  warnings: string[];
  signal?: AbortSignal;
}

async function walkAllowedFiles(
  rootDir: string,
  opts: HistoryRead & {
    acceptFile: (relPosix: string, basename: string) => boolean;
    isCodex?: boolean;
  },
): Promise<{ files: CandidateFile[]; skipped: number }> {
  const files: CandidateFile[] = [];
  let skipped = 0;
  const codex =
    opts.isCodex ??
    (path.basename(rootDir) === 'sessions' && path.basename(path.dirname(rootDir)) === '.codex');
  const dirs = [rootDir];
  // Do not resolve symlinks even to check containment. The target could
  // itself be a protected path. Batch stats and yield between directory reads.
  for (const dir of dirs) {
    opts.signal?.throwIfAborted();
    let entries: fs.Dirent[];
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory()) continue;
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        pushWarning(opts.warnings, `Cannot list ${dir}`);
        skipped++;
      }
      continue;
    }
    const candidates: string[] = [];
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      const rel = path.relative(rootDir, file).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        pushWarning(opts.warnings, 'Skipped symlink in history directory');
        skipped++;
      } else if (entry.isDirectory()) {
        if (rel.split('/').length > MAX_WALK_DEPTH) continue;
        if (entry.name.startsWith('.') && entry.name !== '.system_generated') continue;
        if (codex && /^\d{4}(?:\/\d{2}){0,2}$/.test(rel)) {
          const [y, m, d] = rel.split('/').map(Number);
          const end = d ? Date.UTC(y!, m! - 1, d + 1) : m ? Date.UTC(y!, m, 1) : Date.UTC(y! + 1, 0, 1);
          if (end + 86400000 < opts.cutoffMs) continue;
        }
        dirs.push(file);
      } else if (entry.isFile() && opts.acceptFile(rel, entry.name) &&
          !isBlockedTakeoverPath(file, rootDir, opts.homeDir)) {
        candidates.push(file);
      }
    }
    await mapScanBatch(candidates, 12, async filePath => {
      opts.signal?.throwIfAborted();
      try {
        const stat = await fs.promises.lstat(filePath);
        if (stat.isFile() && stat.mtimeMs >= opts.cutoffMs) {
          files.push({ filePath, realPath: filePath, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      } catch {
        pushWarning(opts.warnings, `Cannot inspect history in ${dir}`);
        skipped++;
      }
    });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.realPath.localeCompare(b.realPath));
  if (files.length > MAX_FILES_PER_SOURCE) {
    skipped += files.length - MAX_FILES_PER_SOURCE;
    files.length = MAX_FILES_PER_SOURCE;
  }
  return { files, skipped };
}

async function readBoundedJsonlLines(
  filePath: string,
  fileSize: number,
  onLine: (line: string) => void,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ oversizedLines: number; binarySkipped: boolean }> {
  let fd: fs.promises.FileHandle;
  try {
    fd = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      pushWarning(warnings, `Permission denied opening history log`);
    }
    return { oversizedLines: 0, binarySkipped: false };
  }

  let oversizedLines = 0;
  let binarySkipped = false;

  const streamRange = async (
    startOffset: number,
    endOffset: number,
    skipFirstPartial: boolean,
    dropTrailingPartial = false,
  ): Promise<void> => {
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let offset = startOffset;
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let droppingLine = skipFirstPartial;
    let linePrefix = '';
    let imageMarkedLine = false;
    let checkedBinary = startOffset > 0;

    while (offset < endOffset) {
      signal?.throwIfAborted();
      const toRead = Math.min(READ_CHUNK_BYTES, endOffset - offset);
      const { bytesRead } = await fd.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      if (!checkedBinary) {
        checkedBinary = true;
        if (buf.subarray(0, Math.min(bytesRead, 4096)).includes(0)) {
          binarySkipped = true;
          return;
        }
      }

      let cursor = 0;
      while (cursor < bytesRead) {
        const nlIdx = buf.indexOf(0x0a, cursor);
        const segEnd = nlIdx !== -1 && nlIdx < bytesRead ? nlIdx : bytesRead;
        const hasNewline = nlIdx !== -1 && nlIdx < bytesRead;
        const segLen = segEnd - cursor;

        if (!droppingLine && segLen > 0) {
          if (!imageMarkedLine && linePrefix.length < MAX_LINE_BYTES) {
            const prefixBytes = Math.min(segLen, MAX_LINE_BYTES - Buffer.byteLength(linePrefix, 'utf8'));
            if (prefixBytes > 0) linePrefix += buf.subarray(cursor, cursor + prefixBytes).toString('utf8');
            imageMarkedLine = IMAGE_LINE_MARKER_RE.test(linePrefix);
          }
          const maxLineBytes = imageMarkedLine ? MAX_IMAGE_LINE_BYTES : MAX_LINE_BYTES;
          if (lineBytes + segLen > maxLineBytes) {
            droppingLine = true;
            lineChunks = [];
            lineBytes = 0;
            oversizedLines += 1;
          } else {
            lineChunks.push(Buffer.from(buf.subarray(cursor, segEnd)));
            lineBytes += segLen;
          }
        }

        if (hasNewline) {
          if (!droppingLine && lineBytes > 0) {
            const rawLine = stripUtf8Bom(Buffer.concat(lineChunks, lineBytes).toString('utf8')).trim();
            if (rawLine) onLine(rawLine);
          }
          lineChunks = [];
          lineBytes = 0;
          droppingLine = false;
          linePrefix = '';
          imageMarkedLine = false;
          cursor = segEnd + 1;
        } else {
          cursor = bytesRead;
        }
      }
    }

    if (!droppingLine && !dropTrailingPartial && lineBytes > 0) {
      const rawLine = stripUtf8Bom(Buffer.concat(lineChunks, lineBytes).toString('utf8')).trim();
      if (rawLine) onLine(rawLine);
    }
  };

  try {
    if (fileSize > MAX_FILE_SCAN_BYTES) {
      pushWarning(warnings, 'Tail-sampled large log');
      await streamRange(0, HEAD_PEEK_BYTES, false, true);
      if (!binarySkipped) {
        await streamRange(Math.max(HEAD_PEEK_BYTES, fileSize - MAX_FILE_SCAN_BYTES), fileSize, true);
      }
    } else {
      await streamRange(0, fileSize, false);
    }
  } catch {
    signal?.throwIfAborted();
    pushWarning(warnings, 'Failed reading history log');
  } finally {
    try {
      await fd.close();
    } catch {
      // ignore close failure
    }
  }

  if (oversizedLines > 0) {
    pushWarning(warnings, `Skipped ${oversizedLines} oversized JSONL line(s)`);
  }
  return { oversizedLines, binarySkipped };
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function cleanHumanUserText(raw: string): string | null {
  let cleaned = raw;
  for (const re of SYSTEM_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(re, ' ');
  }
  cleaned = cleaned.replace(/<\/?(?:USER_REQUEST|bash-input)>/gi, ' ').trim();
  if (!cleaned) return null;
  if (/^#\s*AGENTS\.md instructions for\b/i.test(cleaned)) return null;
  if (/^\[Request interrupted by user\b/i.test(cleaned)) return null;
  if (/^This session is being continued from a previous conversation\b/i.test(cleaned)) return null;

  const compact = cleaned.replace(/\s+/g, ' ').trim();
  if (compact.length < 2) return null;
  if (BOILERPLATE_ONLY_MESSAGES.has(compact.toLowerCase())) return null;
  return cleaned;
}

function extractTextFromContent(content: unknown): string | null {
  if (typeof content === 'string') return cleanHumanUserText(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        const cleaned = cleanHumanUserText(block);
        if (cleaned) parts.push(cleaned);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const obj = block as Record<string, unknown>;
      const blockType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
      // Strictly skip tool results, tool uses, thinking, and binary media blocks.
      if (
        blockType === 'tool_result' ||
        blockType === 'tool_use' ||
        blockType === 'thinking' ||
        blockType === 'image' ||
        blockType === 'image_url' ||
        blockType === 'input_image' ||
        blockType === 'function_call' ||
        blockType === 'function_call_output'
      ) {
        continue;
      }
      if (blockType === '' || blockType === 'text' || blockType === 'input_text') {
        const txt = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : null;
        if (txt) {
          const cleaned = cleanHumanUserText(txt);
          if (cleaned) parts.push(cleaned);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return cleanHumanUserText(obj.text);
    if (typeof obj.message === 'string') return cleanHumanUserText(obj.message);
  }
  return null;
}

const EDIT_FILE_TOOL_NAMES = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'edit_file',
  'write_file',
  'create_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
]);

function cleanAssistantText(raw: string): string | null {
  let cleaned = raw;
  for (const re of SYSTEM_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(re, ' ');
  }
  cleaned = cleaned.replace(/<\/?(?:USER_REQUEST|bash-input)>/gi, ' ').trim();
  if (!cleaned) return null;
  const compact = cleaned.replace(/\s+/g, ' ').trim();
  if (compact.length < 2) return null;
  return cleaned;
}

function extractAssistantTextFromContent(content: unknown): string | null {
  if (typeof content === 'string') return cleanAssistantText(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        const cleaned = cleanAssistantText(block);
        if (cleaned) parts.push(cleaned);
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const obj = block as Record<string, unknown>;
      const blockType = typeof obj.type === 'string' ? obj.type.toLowerCase() : '';
      if (
        blockType === 'tool_result' ||
        blockType === 'tool_use' ||
        blockType === 'thinking' ||
        blockType === 'image' ||
        blockType === 'image_url' ||
        blockType === 'input_image' ||
        blockType === 'function_call' ||
        blockType === 'function_call_output'
      ) {
        continue;
      }
      if (blockType === '' || blockType === 'text' || blockType === 'output_text') {
        const txt = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : null;
        if (txt) {
          const cleaned = cleanAssistantText(txt);
          if (cleaned) parts.push(cleaned);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (content && typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === 'string') return cleanAssistantText(obj.text);
    if (typeof obj.message === 'string') return cleanAssistantText(obj.message);
  }
  return null;
}

function sanitizeTouchedFilePath(
  rawPath: string,
  sessionCwd: string | null,
  homeDir: string,
  platform: NodeJS.Platform,
): string | null {
  const trimmed = rawPath.trim().replace(/^["'`]|["'`]$/g, '');
  if (!trimmed || trimmed.includes('\0') || trimmed.includes('\n')) return null;
  if (isSensitiveFilePath(trimmed, { homeDir }).blocked) return null;
  let display = trimmed;
  if (sessionCwd) {
    const normCwd = normalizePathKey(sessionCwd, platform).replace(/[\\/]+$/, '');
    const normTarget = normalizePathKey(trimmed, platform);
    const sep = platform === 'win32' ? '\\' : '/';
    if (normTarget.startsWith(`${normCwd}${sep}`)) {
      display = trimmed.slice(sessionCwd.replace(/[\\/]+$/, '').length + 1);
    }
  }
  display = display.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!display || display.startsWith('..')) return null;
  return normalizeTextSnippet(display, MAX_TOUCHED_FILE_CHARS) || null;
}

function addTouchedFile(
  target: RawUserMessage,
  rawPath: string,
  sessionCwd: string | null,
  homeDir: string,
  platform: NodeJS.Platform,
): void {
  const cleaned = sanitizeTouchedFilePath(rawPath, sessionCwd, homeDir, platform);
  if (!cleaned) return;
  if (!target.touchedFiles) target.touchedFiles = [];
  if (target.touchedFiles.length >= MAX_TOUCHED_FILES_PER_SEGMENT) return;
  if (!target.touchedFiles.includes(cleaned)) target.touchedFiles.push(cleaned);
}

function extractPatchFilePaths(patchText: string): string[] {
  const out: string[] = [];
  const re = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = re.exec(patchText)) !== null) {
    const candidate = match[1]?.trim();
    if (candidate) out.push(candidate);
  }
  return out;
}

function extractTouchedFilesFromToolInput(toolName: string, input: unknown): string[] {
  const normalizedName = toolName.trim().toLowerCase();
  if (!EDIT_FILE_TOOL_NAMES.has(normalizedName)) return [];
  if (typeof input === 'string') {
    if (normalizedName === 'apply_patch') {
      const fromPatch = extractPatchFilePaths(input);
      if (fromPatch.length > 0) return fromPatch;
    }
    try {
      const parsed = JSON.parse(input);
      return extractTouchedFilesFromToolInput(toolName, parsed);
    } catch {
      return [];
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const obj = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['file_path', 'path', 'notebook_path', 'target_file', 'TargetFile']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) out.push(val.trim());
  }
  if (typeof obj.patch === 'string') out.push(...extractPatchFilePaths(obj.patch));
  if (typeof obj.input === 'string' && normalizedName === 'apply_patch') {
    out.push(...extractPatchFilePaths(obj.input));
  }
  return out;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

async function scanSessionHistory(
  source: 'claude' | 'cursor' | 'kimi' | 'kimi-code' | 'pi',
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
  includeAssistantSummary = false,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const rootDir = resolveTakeoverSessionDir(source, homeDir, env, platform);
  const { files, skipped } = await walkAllowedFiles(rootDir, {
    homeDir,
    platform,
    cutoffMs, signal,
    acceptFile: (relPosix, base) => {
      if (source === 'cursor' && /(?:^|\/)agent-transcripts\/.*\.txt$/i.test(relPosix)) return true;
      if (!base.toLowerCase().endsWith('.jsonl')) return false;
      const segs = relPosix.toLowerCase().split('/');
      return !segs.includes('subagents');
    },
    warnings,
  });

  const messages: RawUserMessage[] = [];
  let skippedFiles = skipped;

  for (const file of files) {
    signal?.throwIfAborted();
    let sessionCwd: string | null = null;
    let badLines = 0;
    let lastUserMsg: RawUserMessage | null = null;
    const defaultSid = truncateUnicodeSafe(path.basename(file.filePath, '.jsonl'), 32, '');

    const cursorText = source === 'cursor' && /\.txt$/i.test(file.filePath);
    let cursorUser = false;
    let query: string | null = null;
    const res = await readBoundedJsonlLines(
      file.realPath,
      file.size,
      (line) => {
        if (cursorText) {
          if (/^(?:user|assistant|tool):/i.test(line)) {
            cursorUser = /^user:/i.test(line);
            query = null;
          }
          if (!cursorUser) return;
          const start = line.indexOf('<user_query>');
          if (start !== -1) query = line.slice(start + '<user_query>'.length);
          else if (query !== null) query += '\n' + line;
          if (query === null) return;
          const end = query.indexOf('</user_query>');
          if (end !== -1) {
            const text = cleanHumanUserText(query.slice(0, end));
            if (text) messages.push({ source, text, timestampMs: file.mtimeMs, cwd: null });
            query = null;
          } else if (query.length > MAX_LINE_BYTES) query = null;
          return;
        }
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch {
          badLines += 1;
          return;
        }

        const recCwd = asNonEmptyString(rec.cwd);
        if (recCwd) sessionCwd = recCwd;

        if (rec.isMeta === true || rec.isSidechain === true) return;
        const recType = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
        if (recType && recType !== 'user' && recType !== 'assistant' && recType !== 'message') return;

        const msgObj =
          rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
            ? (rec.message as Record<string, unknown>)
            : null;
        const role = typeof msgObj?.role === 'string'
          ? msgObj.role.toLowerCase()
          : typeof rec.role === 'string'
            ? rec.role.toLowerCase()
            : recType === 'user'
              ? 'user'
              : recType === 'assistant'
                ? 'assistant'
                : '';

        if (role === 'assistant') {
          if (!includeAssistantSummary || source !== 'claude' || !lastUserMsg) return;
          const sid = asNonEmptyString(rec.sessionId)
            ? truncateUnicodeSafe(asNonEmptyString(rec.sessionId)!, 32, '')
            : defaultSid;
          if (lastUserMsg.sessionId && sid && lastUserMsg.sessionId !== sid) return;
          if (recCwd && lastUserMsg.cwd && recCwd !== lastUserMsg.cwd) return;
          const content = msgObj ? msgObj.content : rec.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!block || typeof block !== 'object') continue;
              const obj = block as Record<string, unknown>;
              if (typeof obj.type === 'string' && obj.type.toLowerCase() === 'tool_use' && typeof obj.name === 'string') {
                for (const filePath of extractTouchedFilesFromToolInput(obj.name, obj.input)) {
                  addTouchedFile(lastUserMsg, filePath, recCwd ?? sessionCwd, homeDir, platform);
                }
              }
            }
          }
          const assistantText = extractAssistantTextFromContent(content);
          if (assistantText) {
            lastUserMsg.assistantSummary = assistantText;
          }
          return;
        }
        if (role !== 'user') return;

        const content = msgObj ? msgObj.content : rec.content;
        const rawText = extractTextFromContent(content);
        const text = source === 'cursor' && rawText
          ? cleanHumanUserText(rawText.match(/<user_query>([\s\S]*?)<\/user_query>/i)?.[1] ?? rawText)
          : rawText;
        if (!text) return;

        const ts = parseTimestampMs(rec.timestamp ?? msgObj?.timestamp, file.mtimeMs);
        if (ts < cutoffMs) return;

        const sid = asNonEmptyString(rec.sessionId)
          ? truncateUnicodeSafe(asNonEmptyString(rec.sessionId)!, 32, '')
          : defaultSid;
        const entry: RawUserMessage = {
          source,
          timestampMs: ts,
          text,
          cwd: recCwd ?? sessionCwd,
          sessionId: sid,
        };
        messages.push(entry);
        lastUserMsg = entry;
      },
      warnings, signal,
    );

    if (res.binarySkipped) skippedFiles += 1;
    if (badLines > 0) {
      pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s)`);
    }
  }

  return {
    messages,
    stats: {
      source,
      scannedFiles: files.length,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}

async function scanCodexHistory(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
  includeAssistantSummary = false,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const rootDir = resolveTakeoverSessionDir('codex', homeDir, env, platform);
  const { files, skipped } = await walkAllowedFiles(rootDir, {
    homeDir,
    platform,
    cutoffMs, signal,
    isCodex: true,
    acceptFile: (_rel, base) => base.toLowerCase().endsWith('.jsonl'),
    warnings,
  });

  const messages: RawUserMessage[] = [];
  let skippedFiles = skipped;
  let usage: TakeoverSourceStats['usage'];

  for (const file of files) {
    signal?.throwIfAborted();
    let sessionCwd: string | null = null;
    let sessionId: string = truncateUnicodeSafe(path.basename(file.filePath, '.jsonl'), 32, '');
    let badLines = 0;
    let lastUserMsg: RawUserMessage | null = null;
    const seenInFile = new Set<string>();

    const recordCodexUserMsg = (rawContent: unknown, tsRaw: unknown, fallbackCwd: string | null) => {
      const text = extractTextFromContent(rawContent);
      if (!text) return;
      const ts = parseTimestampMs(tsRaw, file.mtimeMs);
      if (ts < cutoffMs) return;
      const dedupeKey = `${Math.floor(ts / 5000)}:${text.replace(/\s+/g, ' ').trim().toLowerCase()}`;
      if (seenInFile.has(dedupeKey)) return;
      seenInFile.add(dedupeKey);
      const entry: RawUserMessage = {
        source: 'codex',
        timestampMs: ts,
        text,
        cwd: fallbackCwd ?? sessionCwd,
        sessionId,
      };
      messages.push(entry);
      lastUserMsg = entry;
    };

    const recordCodexAssistantMsg = (rawContent: unknown, fallbackCwd: string | null) => {
      if (!includeAssistantSummary || !lastUserMsg) return;
      if (fallbackCwd && lastUserMsg.cwd && fallbackCwd !== lastUserMsg.cwd) return;
      const assistantText = extractAssistantTextFromContent(rawContent);
      if (assistantText) {
        lastUserMsg.assistantSummary = assistantText;
      }
    };

    const res = await readBoundedJsonlLines(
      file.realPath,
      file.size,
      (line) => {
        let rec: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          rec = parsed as Record<string, unknown>;
        } catch {
          badLines += 1;
          return;
        }

        const topCwd = asNonEmptyString(rec.cwd);
        if (topCwd) sessionCwd = topCwd;

        const payload =
          rec.payload && typeof rec.payload === 'object' && !Array.isArray(rec.payload)
            ? (rec.payload as Record<string, unknown>)
            : null;
        const recType = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';

        if (recType === 'session_meta' || recType === 'turn_context') {
          const pCwd = asNonEmptyString(payload?.cwd);
          if (pCwd) sessionCwd = pCwd;
          const pId = asNonEmptyString(payload?.id);
          if (pId) sessionId = truncateUnicodeSafe(pId, 32, '');
          return;
        }

        if (recType === 'event_msg') {
          const pType = typeof payload?.type === 'string' ? payload.type.toLowerCase() : '';
          if (pType === 'token_count' && payload?.rate_limits && typeof payload.rate_limits === 'object') {
            const limits = payload.rate_limits as Record<string, unknown>;
            const time = parseTimestampMs(rec.timestamp, 0);
            if (time < cutoffMs || time > Date.now() || (usage && time <= Date.parse(usage.observedAt))) return;
            const windows: NonNullable<TakeoverSourceStats['usage']>['windows'] = [];
            for (const raw of [limits.primary, limits.secondary]) {
              if (!raw || typeof raw !== 'object') continue;
              const { used_percent: usedPercent, window_minutes: minutes } = raw as Record<string, unknown>;
              if (typeof usedPercent === 'number' && usedPercent >= 0 && usedPercent <= 100 &&
                  typeof minutes === 'number' && minutes > 0 && Number.isSafeInteger(minutes)) {
                windows.push({ usedPercent, minutes });
              }
            }
            const plan = typeof limits.plan_type === 'string' && /^[a-z][a-z0-9 -]{0,23}$/i.test(limits.plan_type)
              ? limits.plan_type : null;
            if (plan || windows.length) usage = { observedAt: new Date(time).toISOString(), plan, windows };
          }
          if (pType === 'user_message') {
            recordCodexUserMsg(payload?.message ?? payload?.text, rec.timestamp, topCwd);
          } else if (pType === 'agent_message') {
            recordCodexAssistantMsg(payload?.message ?? payload?.text, topCwd);
          }
          return;
        }

        if (recType === 'response_item') {
          const pType = typeof payload?.type === 'string' ? payload.type.toLowerCase() : '';
          const pRole = typeof payload?.role === 'string' ? payload.role.toLowerCase() : '';
          if (pType === 'message' && pRole === 'user') {
            recordCodexUserMsg(payload?.content, rec.timestamp, topCwd);
          } else if (pType === 'message' && pRole === 'assistant') {
            recordCodexAssistantMsg(payload?.content, topCwd);
          } else if (
            includeAssistantSummary &&
            lastUserMsg &&
            (pType === 'function_call' || pType === 'custom_tool_call') &&
            typeof payload?.name === 'string'
          ) {
            const effectiveCwd = topCwd ?? sessionCwd;
            if (!topCwd || !lastUserMsg.cwd || topCwd === lastUserMsg.cwd) {
              for (const filePath of extractTouchedFilesFromToolInput(
                payload.name,
                payload.arguments ?? payload.input,
              )) {
                addTouchedFile(lastUserMsg, filePath, effectiveCwd, homeDir, platform);
              }
            }
          }
          return;
        }

        // Legacy / flat Codex session JSONL records
        const flatRole = typeof rec.role === 'string' ? rec.role.toLowerCase() : '';
        if (flatRole === 'user' && (recType === '' || recType === 'message' || recType === 'user')) {
          recordCodexUserMsg(rec.content ?? rec.message, rec.timestamp, topCwd);
        } else if (flatRole === 'assistant' && (recType === '' || recType === 'message' || recType === 'assistant')) {
          recordCodexAssistantMsg(rec.content ?? rec.message, topCwd);
        }
      },
      warnings, signal,
    );

    if (res.binarySkipped) skippedFiles += 1;
    if (badLines > 0) {
      pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s)`);
    }
  }

  return {
    messages,
    stats: {
      source: 'codex',
      ...(usage ? { usage } : {}),
      scannedFiles: files.length,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}

async function scanConversationHistory(
  historySource: 'agy' | 'agy-ide' | 'gemini', includeBrain: boolean, includeConversations: boolean,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const brainDir = resolveTakeoverSessionDir(
    historySource === 'agy' ? 'agy-brain' : 'agy-ide-brain',
    homeDir,
    env,
    platform,
  );
  const convDir = resolveTakeoverSessionDir(historySource, homeDir, env, platform);
  const empty = { files: [], skipped: 0 };
  const brainWalk = !includeBrain ? empty : await walkAllowedFiles(brainDir, {
    homeDir,
    platform,
    cutoffMs, signal,
    // Prefer compact `transcript.jsonl` under brain/<id>/.system_generated/logs/
    acceptFile: (relPosix, base) =>
      base === 'transcript.jsonl' && relPosix.includes('/.system_generated/logs/'),
    warnings,
  });

  const convWalk = !includeConversations ? empty : await walkAllowedFiles(convDir, {
    homeDir,
    platform,
    cutoffMs, signal,
    // Strictly skip binary sqlite `.db`/`.db-wal`/`.pb` files
    acceptFile: (rel, base) => {
      if (historySource === 'gemini') return /(?:^|\/)chats\/session-.*\.jsonl?$/i.test(rel);
      const lower = base.toLowerCase();
      if (lower.endsWith('.pb')) pushWarning(warnings, `${historySource} 含无法提取用户提问的二进制会话`);
      return lower.endsWith('.json') || lower.endsWith('.jsonl');
    },
    warnings,
  });

  const messages: RawUserMessage[] = [];
  let scannedFiles = 0;
  let skippedFiles = brainWalk.skipped + convWalk.skipped;

  const parseAgyRecord = (
    rec: Record<string, unknown>,
    fallbackMs: number,
    sessionId: string,
    sessionCwd: { value: string | null },
  ): void => {
    const cwd =
      asNonEmptyString(rec.cwd) ??
      asNonEmptyString(rec.workspace) ??
      asNonEmptyString(rec.workspacePath) ??
      asNonEmptyString(rec.workspaceDir);
    if (cwd) sessionCwd.value = cwd;

    const recType = typeof rec.type === 'string' ? rec.type.toUpperCase() : '';
    const source = typeof rec.source === 'string' ? rec.source.toUpperCase() : '';
    const role = typeof rec.role === 'string' ? rec.role.toLowerCase() : '';

    const isUserStep =
      (historySource === 'gemini' && recType === 'USER' && !role) ||
      (recType === 'USER_INPUT' && !source.startsWith('SYSTEM') && !source.startsWith('TOOL')) ||
      (role === 'user' && recType !== 'PLANNER_RESPONSE' && recType !== 'GENERIC');
    if (!isUserStep) return;

    const text = extractTextFromContent(rec.content ?? rec.text ?? rec.message);
    if (!text) return;

    const ts = parseTimestampMs(rec.created_at ?? rec.timestamp ?? rec.createdAt, fallbackMs);
    if (ts < cutoffMs) return;

    messages.push({
      source: historySource,
      timestampMs: ts,
      text,
      cwd: cwd ?? sessionCwd.value,
      sessionId,
    });
  };

  for (const file of brainWalk.files) {
    signal?.throwIfAborted();
    scannedFiles += 1;
    const relFromBrain = path.relative(brainDir, file.filePath).replace(/\\/g, '/');
    const sessionId = truncateUnicodeSafe(relFromBrain.split('/')[0] || 'agy', 32, '');
    const sessionCwd = { value: null as string | null };
    let badLines = 0;

    const res = await readBoundedJsonlLines(
      file.realPath,
      file.size,
      (line) => {
        try {
          const parsed = JSON.parse(line);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          parseAgyRecord(parsed as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
        } catch {
          badLines += 1;
        }
      },
      warnings, signal,
    );

    if (res.binarySkipped) skippedFiles += 1;
    if (badLines > 0) {
      pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s) in agy transcript`);
    }
  }

  for (const file of convWalk.files) {
    signal?.throwIfAborted();
    scannedFiles += 1;
    const lower = file.filePath.toLowerCase();
    const sessionId = truncateUnicodeSafe(path.basename(file.filePath, path.extname(file.filePath)), 32, '');
    const sessionCwd = { value: null as string | null };

    if (lower.endsWith('.jsonl')) {
      let badLines = 0;
      const res = await readBoundedJsonlLines(
        file.realPath,
        file.size,
        (line) => {
          try {
            const parsed = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            parseAgyRecord(parsed as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
          } catch {
            badLines += 1;
          }
        },
        warnings, signal,
      );
      if (res.binarySkipped) skippedFiles += 1;
      if (badLines > 0) {
        pushWarning(warnings, `Skipped ${badLines} malformed JSONL line(s)`);
      }
      continue;
    }

    // Structured JSON conversation file (capped size)
    if (file.size > MAX_JSON_FILE_BYTES) {
      pushWarning(warnings, `Skipped oversized agy conversation JSON`);
      skippedFiles += 1;
      continue;
    }
    try {
      const rawBuf = await fs.promises.readFile(file.realPath);
      if (rawBuf.subarray(0, Math.min(rawBuf.length, 4096)).includes(0)) {
        skippedFiles += 1;
        continue;
      }
      const parsed = JSON.parse(stripUtf8Bom(rawBuf.toString('utf8')));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            parseAgyRecord(item as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const topCwd =
          asNonEmptyString(obj.cwd) ??
          asNonEmptyString(obj.workspace) ??
          asNonEmptyString(obj.workspacePath);
        if (topCwd) sessionCwd.value = topCwd;
        const list = Array.isArray(obj.messages)
          ? obj.messages
          : Array.isArray(obj.steps)
            ? obj.steps
            : Array.isArray(obj.turns)
              ? obj.turns
              : [obj];
        for (const item of list) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            parseAgyRecord(item as Record<string, unknown>, file.mtimeMs, sessionId, sessionCwd);
          }
        }
      }
    } catch {
      pushWarning(warnings, `Skipped unreadable agy conversation JSON`);
      skippedFiles += 1;
    }
  }

  return {
    messages,
    stats: {
      source: historySource,
      scannedFiles,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}

async function scanOpenCodeHistory(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cutoffMs: number,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ messages: RawUserMessage[]; stats: TakeoverSourceStats }> {
  const { xdgData } = resolvePlatformUserDirs(homeDir, env, platform);
  const storageDir = joinPathForHost(xdgData, 'opencode', 'storage');
  const sessionDir = joinPathForHost(storageDir, 'session');
  const messageDir = joinPathForHost(storageDir, 'message');
  const partDir = joinPathForHost(storageDir, 'part');

  let realPartRoot: string | null = null;
  try {
    if (fs.lstatSync(partDir).isDirectory()) {
      realPartRoot = fs.realpathSync(partDir);
    }
  } catch {
    realPartRoot = null;
  }

  const readOpenCodeUserParts = async (messageId: string): Promise<string | null> => {
    if (!realPartRoot || !messageId || messageId.includes('/') || messageId.includes('\\') || messageId.includes('..')) {
      return null;
    }
    const msgPartDir = path.join(partDir, messageId);
    let entries: fs.Dirent[];
    try {
      if (!fs.lstatSync(msgPartDir).isDirectory()) return null;
      const realMsgPartDir = fs.realpathSync(msgPartDir);
      if (!isPathContained(realMsgPartDir, realPartRoot, platform)) {
        pushWarning(warnings, `Skipped symlinked OpenCode part directory: ${messageId}`);
        return null;
      }
      entries = fs.readdirSync(msgPartDir, { withFileTypes: true });
    } catch {
      return null;
    }

    const partNames = entries
      .filter((e) => e.name.toLowerCase().endsWith('.json'))
      .map((e) => e.name)
      .sort();

    const texts: string[] = [];
    for (const partName of partNames) {
      const safe = resolveSafeFileWithinRoot(
        path.join(msgPartDir, partName),
        realPartRoot,
        homeDir,
        platform,
        warnings,
      );
      if (!safe || safe.stat.size > MAX_JSON_FILE_BYTES) continue;
      try {
        const part = JSON.parse(stripUtf8Bom(await fs.promises.readFile(safe.realPath, 'utf8'))) as Record<string, unknown>;
        if (part.synthetic === true || part.ignored === true) continue;
        const pType = typeof part.type === 'string' ? part.type.toLowerCase() : '';
        if (pType !== 'text' && pType !== 'input_text') continue;
        const cleaned = typeof part.text === 'string' ? cleanHumanUserText(part.text) : null;
        if (cleaned) texts.push(cleaned);
      } catch {
        // ignore malformed part json
      }
    }
    return texts.length > 0 ? texts.join('\n') : null;
  };

  const sessionWalk = await walkAllowedFiles(sessionDir, {
    homeDir,
    platform,
    cutoffMs: 0,
    acceptFile: (_rel, base) => base.toLowerCase().endsWith('.json'),
    warnings,
  });
  const msgWalk = await walkAllowedFiles(messageDir, {
    homeDir,
    platform,
    cutoffMs, signal,
    acceptFile: (_rel, base) => base.toLowerCase().endsWith('.json'),
    warnings,
  });

  const sessionCwdById = new Map<string, string>();
  for (const sf of sessionWalk.files) {
    if (sf.size > MAX_JSON_FILE_BYTES) continue;
    try {
      const parsed = JSON.parse(stripUtf8Bom(await fs.promises.readFile(sf.realPath, 'utf8'))) as Record<string, unknown>;
      const sid = asNonEmptyString(parsed.id) ?? path.basename(sf.filePath, '.json');
      const dir = asNonEmptyString(parsed.directory) ?? asNonEmptyString(parsed.cwd);
      if (sid && dir) sessionCwdById.set(sid, dir);
    } catch {
      // ignore invalid session json
    }
  }

  const messages: RawUserMessage[] = [];
  let skippedFiles = sessionWalk.skipped + msgWalk.skipped;

  for (const mf of msgWalk.files) {
    if (mf.size > MAX_JSON_FILE_BYTES) {
      skippedFiles += 1;
      continue;
    }
    try {
      const parsed = JSON.parse(stripUtf8Bom(await fs.promises.readFile(mf.realPath, 'utf8'))) as Record<string, unknown>;
      const role = typeof parsed.role === 'string' ? parsed.role.toLowerCase() : '';
      if (role !== 'user') continue;
      const mid = asNonEmptyString(parsed.id) ?? path.basename(mf.filePath, '.json');
      // Read real human text parts from storage/part/<mid>/*.json; never fall back to LLM-generated summary.title.
      const partText = await readOpenCodeUserParts(mid);
      const text = partText ?? extractTextFromContent(parsed.content ?? parsed.text);
      if (!text) continue;
      const timeObj =
        parsed.time && typeof parsed.time === 'object' ? (parsed.time as Record<string, unknown>) : null;
      const ts = parseTimestampMs(timeObj?.created ?? parsed.timestamp, mf.mtimeMs);
      if (ts < cutoffMs) continue;
      const sid = asNonEmptyString(parsed.sessionID) ?? asNonEmptyString(parsed.sessionId) ?? undefined;
      const cwd =
        asNonEmptyString(parsed.cwd) ??
        (sid ? sessionCwdById.get(sid) ?? null : null);
      messages.push({
        source: 'opencode',
        timestampMs: ts,
        text,
        cwd,
        sessionId: sid ? truncateUnicodeSafe(sid, 32, '') : undefined,
      });
    } catch {
      skippedFiles += 1;
    }
  }

  return {
    messages,
    stats: {
      source: 'opencode',
      scannedFiles: msgWalk.files.length,
      matchedMessages: messages.length,
      skippedFiles,
    },
  };
}

async function hasGitMarker(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.promises.lstat(path.join(dirPath, '.git'));
    // Worktrees use a gitfile. Empty .git directories can be sandbox placeholders.
    return st.isFile() || (st.isDirectory() && (await fs.promises.lstat(path.join(dirPath, '.git', 'HEAD'))).isFile());
  } catch {
    return false;
  }
}

/**
 * Return the repository that owns a deleted `.worktrees/<branch>` path. This
 * deliberately returns only the exact parent of `.worktrees`, never an
 * ancestor, so an unselected nested repository cannot fall back to its parent.
 */
function inferWorktreeParent(rawCwd: string, platform: NodeJS.Platform): string | null {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  if (!pathImpl.isAbsolute(rawCwd)) return null;
  const normalized = pathImpl.normalize(rawCwd);
  const parts = normalized.split(pathImpl.sep);
  const marker = platform === 'win32' ? '.worktrees' : '.worktrees';
  const markerIndex = parts.findIndex((part) =>
    platform === 'win32' ? part.toLowerCase() === marker : part === marker,
  );
  if (markerIndex < 1 || markerIndex >= parts.length - 1) return null;
  const parent = parts.slice(0, markerIndex).join(pathImpl.sep) || pathImpl.parse(normalized).root;
  return parent && parent !== pathImpl.parse(normalized).root ? parent : null;
}

function projectSearchBoundaries(homeDir: string, env: NodeJS.ProcessEnv): Set<string> {
  const boundaries = new Set<string>();
  const temp = process.platform === 'win32' ? env.TEMP || env.TMP : env.TMPDIR || env.TMP || env.TEMP;
  for (const dir of [homeDir, os.tmpdir(), temp, process.platform === 'win32' ? undefined : '/tmp']) {
    if (!dir) continue;
    try {
      boundaries.add(fs.realpathSync(dir));
    } catch {
      // Missing directories cannot be ancestors of a resolved working directory.
    }
  }
  return boundaries;
}

function createMacosTccGuard(homeDir: string, platform: NodeJS.Platform): (candidate: string) => boolean {
  if (platform !== 'darwin') return () => false;
  let realHomeDir = homeDir;
  try {
    realHomeDir = fs.realpathSync(homeDir);
  } catch {
    realHomeDir = homeDir;
  }
  return (candidate: string) =>
    isMacosTccProtectedPath(candidate, { homeDir, platform }) ||
    (realHomeDir !== homeDir && isMacosTccProtectedPath(candidate, { homeDir: realHomeDir, platform }));
}

async function resolveProjectRootDir(
  rawCwd: string,
  boundaries: ReadonlySet<string>,
  isTccProtected: (candidate: string) => boolean,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (isTccProtected(rawCwd)) return null;
  try {
    const st = await fs.promises.stat(rawCwd);
    if (!st.isDirectory()) return null;
    const real = await fs.promises.realpath(rawCwd);
    if (isTccProtected(real)) return null;
    // Walk up to nearest enclosing git repo root so subdirectories aggregate into one project.
    let cur = real;
    for (let i = 0; i < 12; i += 1) {
      if (isTccProtected(cur)) return null;
      const parent = path.dirname(cur);
      if (parent === cur || boundaries.has(cur)) break;
      if (await hasGitMarker(cur)) return cur;
      cur = parent;
    }
    return real;
  } catch {
    // Leaf worktrees are disposable. If the historical cwd was removed, map
    // it back only when its exact `.worktrees` parent still has a Git marker.
    // This avoids walking through a missing nested repo into an outer repo.
    const worktreeParent = inferWorktreeParent(rawCwd, platform);
    if (!worktreeParent || boundaries.has(worktreeParent) || isTccProtected(worktreeParent)) return null;
    if (!(await hasGitMarker(worktreeParent))) return null;
    try {
      const real = await fs.promises.realpath(worktreeParent);
      if (isTccProtected(real) || boundaries.has(real)) return null;
      return real;
    } catch {
      return null;
    }
  }
}

const MAX_NEUTRALIZED_GIT_DRIVERS = 64;

function buildSanitizedGitEnv(env: NodeJS.ProcessEnv, nullDevice: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(env)) {
    if (/^GIT_/i.test(key)) continue;
    clean[key] = val;
  }
  clean.GIT_NO_LAZY_FETCH = '1';
  clean.GIT_OPTIONAL_LOCKS = '0';
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_CONFIG_GLOBAL = nullDevice;
  return clean;
}

function buildSafeGitConfigArgs(platform: NodeJS.Platform): string[] {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeGpgProgram = resolveSafeNoopBinary(platform);
  return [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', `core.hooksPath=${nullDevice}`,
    '-c', 'protocol.allow=never',
    '-c', 'protocol.ext.allow=never',
    '-c', 'log.showSignature=false',
    '-c', `gpg.program=${safeGpgProgram}`,
    '-c', `gpg.openpgp.program=${safeGpgProgram}`,
    '-c', `gpg.x509.program=${safeGpgProgram}`,
    '-c', `gpg.ssh.program=${safeGpgProgram}`,
    '-c', 'diff.external=',
  ];
}

async function runGitReadOnly(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraConfigArgs: readonly string[] = [],
): Promise<string | null> {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeArgs = [
    ...buildSafeGitConfigArgs(platform),
    ...extraConfigArgs,
    '--no-pager',
    '--no-optional-locks',
    '--git-dir=.git', // Never let Git rediscover an ancestor if the marker is invalid.
    '--work-tree=.', // Ignore a repository-local core.worktree redirect.
    ...args,
  ];
  try {
    const { stdout } = await execFileAsync('git', safeArgs, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: buildSanitizedGitEnv(env, nullDevice),
    });
    return typeof stdout === 'string' ? stdout : String(stdout);
  } catch {
    return null;
  }
}

interface GitDriverNeutralization {
  safeToRunStatus: boolean;
  configArgs: string[];
  skipReason?: 'unsafe-driver' | 'config-error';
  detail?: string;
}

interface GitStatusStreamResult {
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  bytesRead: number;
  truncated: boolean;
  timedOut: boolean;
  error: string | null;
}

function runGitStatusStream(
  cwd: string,
  homeDir: string,
  timeoutMs: number,
  maxBytes: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraConfigArgs: readonly string[] = [],
): Promise<GitStatusStreamResult> {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeArgs = [
    ...buildSafeGitConfigArgs(platform),
    ...extraConfigArgs,
    '--no-pager',
    '--no-optional-locks',
    '--git-dir=.git', // Never let Git rediscover an ancestor if the marker is invalid.
    '--work-tree=.', // Ignore a repository-local core.worktree redirect.
    'status',
    '--porcelain=v1',
    '--ignore-submodules=all',
  ];

  return new Promise<GitStatusStreamResult>((resolve) => {
    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;
    const trackedChangedFiles: string[] = [];
    const untrackedChangedFiles: string[] = [];
    let bytesRead = 0;
    let truncated = false;
    let timedOut = false;
    let spawnError: string | null = null;
    let stderrText = '';
    let settled = false;

    const decoder = new StringDecoder('utf8');
    let pendingLine = '';
    let pendingLineDiscarding = false;

    const processStatusLine = (rawLine: string) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length < 3) return;
      const x = line[0]!;
      const y = line[1]!;
      const filePart = line.slice(3).trim();
      const isUntracked = x === '?' && y === '?';
      if (isUntracked) {
        untrackedCount += 1;
      } else {
        if (x !== ' ' && x !== '?') stagedCount += 1;
        if (y !== ' ' && y !== '?') unstagedCount += 1;
      }
      const targetList = isUntracked ? untrackedChangedFiles : trackedChangedFiles;
      if (filePart && targetList.length < MAX_CHANGED_FILES) {
        const candidatePath = path.join(cwd, filePart);
        const sensitivity = isSensitiveFilePath(candidatePath, {
          homeDir,
          workFileRoots: [cwd],
        });
        const isSafeChanged =
          !sensitivity.blocked ||
          (path.basename(filePart) === '.cursorrules' && sensitivity.reason === 'hidden dotfile (.cursorrules)');
        if (isSafeChanged) {
          targetList.push(normalizeTextSnippet(filePart, 120));
        }
      }
    };

    const appendText = (text: string) => {
      let start = 0;
      while (start < text.length) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          if (!pendingLineDiscarding) {
            const avail = MAX_GIT_STATUS_LINE_CHARS - pendingLine.length;
            if (avail > 0) {
              pendingLine += text.slice(start, start + avail);
            }
            if (text.length - start > avail) {
              pendingLineDiscarding = true;
            }
          }
          break;
        }
        if (!pendingLineDiscarding) {
          const avail = MAX_GIT_STATUS_LINE_CHARS - pendingLine.length;
          if (avail > 0) {
            pendingLine += text.slice(start, Math.min(nl, start + avail));
          }
        }
        processStatusLine(pendingLine);
        pendingLine = '';
        pendingLineDiscarding = false;
        start = nl + 1;
      }
    };

    const useDetachedGroup = process.platform !== 'win32';
    const child = spawn('git', safeArgs, {
      cwd,
      env: buildSanitizedGitEnv(env, nullDevice),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: useDetachedGroup,
    });

    const killChild = (sig: NodeJS.Signals) => {
      if (useDetachedGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fallback to direct child kill if group already exited.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore if already exited
      }
    };

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const terminateChild = () => {
      killChild('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killChild('SIGKILL');
        }, 200);
        killTimer.unref();
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.stdout.destroy();
      child.stderr.destroy();
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref();

    const finish = (error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      const changedFiles = [...trackedChangedFiles, ...untrackedChangedFiles].slice(0, MAX_CHANGED_FILES);
      resolve({
        stagedCount,
        unstagedCount,
        untrackedCount,
        changedFiles,
        bytesRead,
        truncated,
        timedOut,
        error,
      });
    };

    child.stdout.on('data', (rawChunk: Buffer | string) => {
      if (truncated || timedOut || settled) return;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      if (bytesRead + buf.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - bytesRead);
        if (remaining > 0) {
          bytesRead += remaining;
          appendText(decoder.write(buf.subarray(0, remaining)));
        }
        truncated = true;
        child.stdout.destroy();
        terminateChild();
        return;
      }
      bytesRead += buf.length;
      appendText(decoder.write(buf));
    });

    child.stdout.on('error', () => {
      // Ignore stream destroy errors triggered when stopping after truncation.
    });

    child.stderr.on('data', (rawChunk: Buffer | string) => {
      if (stderrText.length >= 512) return;
      const chunkStr = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
      stderrText += chunkStr.slice(0, 512 - stderrText.length);
    });

    child.stderr.on('error', () => {
      // ignore
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = err.code ? `git status spawn error (${err.code})` : 'git status spawn error';
      finish(spawnError);
    });

    child.on('close', (code, signal) => {
      if (spawnError) {
        finish(spawnError);
        return;
      }
      if (!truncated && !timedOut && code === 0 && !signal) {
        const tail = decoder.end();
        if (tail) appendText(tail);
        if (pendingLine) {
          processStatusLine(pendingLine);
          pendingLine = '';
        }
        finish(null);
        return;
      }
      if (truncated) {
        finish(null);
        return;
      }
      if (timedOut) {
        finish(`git status timed out after ${timeoutMs}ms`);
        return;
      }
      const stderrSummary = normalizeTextSnippet(stderrText, 80);
      const baseErr = signal
        ? `git status terminated by ${signal}`
        : `git status failed (exit ${code ?? 'unknown'})`;
      finish(stderrSummary ? `${baseErr}: ${stderrSummary}` : baseErr);
    });
  });
}

async function collectNeutralizedGitDriverArgs(
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<GitDriverNeutralization> {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const args = [
    ...buildSafeGitConfigArgs(platform),
    '--no-pager',
    '--no-optional-locks',
    '--git-dir=.git', // Never let Git rediscover an ancestor if the marker is invalid.
    '--work-tree=.', // Ignore a repository-local core.worktree redirect.
    'config',
    '--includes',
    '--name-only',
    '--null',
    '--get-regexp',
    '^(filter|diff)\\.',
  ];

  let rawKeys = '';
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: buildSanitizedGitEnv(env, nullDevice),
    });
    rawKeys = typeof stdout === 'string' ? stdout : String(stdout);
  } catch (err) {
    const e = err as ExecFileException | null;
    // `git config --get-regexp` exits with code 1 when no keys match.
    if (e && e.code === 1 && !e.killed && !e.signal) {
      return { safeToRunStatus: true, configArgs: [] };
    }
    // Fail closed if config inspection itself fails, times out, or exceeds maxBuffer.
    const detail =
      e?.killed || e?.signal
        ? `git config inspection timed out/terminated (${e.signal ?? 'killed'})`
        : e?.code
          ? `git config inspection failed (${String(e.code)})`
          : 'git config inspection failed';
    return { safeToRunStatus: false, configArgs: [], skipReason: 'config-error', detail };
  }

  const parsed = buildNeutralizedGitDriverConfigArgs(rawKeys, MAX_NEUTRALIZED_GIT_DRIVERS);
  if (!parsed.ok) {
    return {
      safeToRunStatus: false,
      configArgs: [],
      skipReason: 'unsafe-driver',
      detail:
        parsed.reason === 'too-many-drivers'
          ? 'git status skipped (too many git filter/diff drivers)'
          : 'git status skipped (unsafe git driver config)',
    };
  }
  return { safeToRunStatus: true, configArgs: parsed.configArgs };
}

async function inspectProjectGit(
  projectPath: string,
  projectName: string,
  homeDir: string,
  timeoutMs: number,
  gitStatusMaxBytes: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  warnings: string[],
): Promise<TakeoverGitSummary> {
  const empty: TakeoverGitSummary = {
    isGitRepo: false,
    branch: null,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    changedFiles: [],
    recentCommits: [],
  };

  if (!await hasGitMarker(projectPath)) return empty;

  const [branchOut, driverNeutralization, logOut] = await Promise.all([
    runGitReadOnly(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs, env, platform),
    collectNeutralizedGitDriverArgs(projectPath, timeoutMs, env, platform),
    runGitReadOnly(
      projectPath,
      ['log', '--no-show-signature', `-n${MAX_RECENT_COMMITS}`, '--pretty=format:%s'],
      timeoutMs,
      env,
      platform,
    ),
  ]);

  const recentCommits = (logOut ?? '')
    .split(/\r?\n/)
    .map((line) => normalizeTextSnippet(line, MAX_COMMIT_TITLE_CHARS))
    .filter(Boolean)
    .slice(0, MAX_RECENT_COMMITS);

  const branch = branchOut ? normalizeTextSnippet(branchOut, 80) : null;

  if (!driverNeutralization.safeToRunStatus) {
    const statusError = normalizeTextSnippet(
      driverNeutralization.detail ?? 'git status skipped',
      120,
    );
    const isConfigError = driverNeutralization.skipReason === 'config-error';
    pushWarning(
      warnings,
      isConfigError
        ? `Git status unavailable for ${projectName}: ${statusError}`
        : `Skipped git status for ${projectName}: ${statusError}`,
    );
    return {
      isGitRepo: true,
      branch,
      dirty: isConfigError,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      changedFiles: [],
      recentCommits,
      statusError,
    };
  }

  const statusRes = await runGitStatusStream(
    projectPath,
    homeDir,
    timeoutMs,
    gitStatusMaxBytes,
    env,
    platform,
    driverNeutralization.configArgs,
  );

  const totalObserved = statusRes.stagedCount + statusRes.unstagedCount + statusRes.untrackedCount;
  const statusTruncated = statusRes.truncated || statusRes.timedOut;
  const statusError = statusRes.error ? normalizeTextSnippet(statusRes.error, 120) : undefined;
  // Fail-closed: never report a git repo as clean when status was truncated, timed out, or failed.
  const dirty = totalObserved > 0 || statusTruncated || statusError !== undefined;

  if (statusRes.truncated) {
    pushWarning(
      warnings,
      `Git status truncated for ${projectName} after ${statusRes.bytesRead} bytes (partial counts: +${statusRes.stagedCount} ~${statusRes.unstagedCount} ?${statusRes.untrackedCount})`,
    );
  } else if (statusRes.timedOut) {
    pushWarning(
      warnings,
      totalObserved > 0
        ? `Git status timed out for ${projectName} after ${timeoutMs}ms (partial counts: +${statusRes.stagedCount} ~${statusRes.unstagedCount} ?${statusRes.untrackedCount})`
        : `Git status timed out for ${projectName} after ${timeoutMs}ms`,
    );
  } else if (statusError) {
    pushWarning(warnings, `Git status failed for ${projectName}: ${statusError}`);
  }

  return {
    isGitRepo: true,
    branch,
    dirty,
    stagedCount: statusRes.stagedCount,
    unstagedCount: statusRes.unstagedCount,
    untrackedCount: statusRes.untrackedCount,
    changedFiles: statusRes.changedFiles,
    recentCommits,
    ...(statusTruncated ? { statusTruncated: true } : {}),
    ...(statusError ? { statusError } : {}),
  };
}

function readProjectRules(
  projectPath: string,
  homeDir: string,
  platform: NodeJS.Platform,
  maxRuleChars: number,
  warnings: string[],
): TakeoverRuleDoc[] {
  let realProjectRoot: string;
  try {
    realProjectRoot = fs.realpathSync(projectPath);
  } catch {
    return [];
  }

  const docs: TakeoverRuleDoc[] = [];
  for (const fileName of RULE_DOC_NAMES) {
    const candidate = path.join(projectPath, fileName);
    const safe = resolveSafeFileWithinRoot(candidate, realProjectRoot, homeDir, platform, warnings);
    if (!safe) continue;
    let fd: number | null = null;
    try {
      fd = fs.openSync(safe.realPath, 'r');
      const len = Math.min(safe.stat.size, MAX_RULE_READ_BYTES);
      if (len <= 0) continue;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, 0);
      if (bytesRead <= 0 || buf.subarray(0, Math.min(bytesRead, 4096)).includes(0)) continue;
      const excerpt = normalizeTextSnippet(stripUtf8Bom(buf.subarray(0, bytesRead).toString('utf8')), maxRuleChars);
      if (excerpt) {
        docs.push({ file: fileName, excerpt });
      }
    } catch {
      pushWarning(warnings, `Could not read ${fileName} in ${path.basename(projectPath)}`);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }
  return docs;
}

// CLI --roots accepts either a project or its immediate container.
// Desktop roots have already been enumerated and never use ancestor lookup.
async function expandCliRoots(
  roots: readonly string[],
  isTccProtected: (candidate: string) => boolean,
): Promise<string[]> {
  const projects = await mapScanBatch(roots, 4, async rawRoot => {
    const root = rawRoot.trim();
    if (!root || isTccProtected(root)) return [];
    try {
      if (!(await fs.promises.stat(root)).isDirectory()) return [];
      if (await hasGitMarker(root)) return [root];
      const entries = await fs.promises.readdir(root, { withFileTypes: true });
      const children = entries.filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        .map(e => path.join(root, e.name)).filter(dir => !isTccProtected(dir));
      const markers = await mapScanBatch(children, 4, hasGitMarker);
      const repos = children.filter((_, i) => markers[i]);
      return repos.length ? repos : [root];
    } catch {
      return [root];
    }
  });
  return projects.flat();
}

function dedupeAndFormatMessages(
  rawMessages: readonly RawUserMessage[],
  maxMessages: number,
  maxChars: number,
): { items: TakeoverUserMessage[]; truncated: boolean } {
  const sorted = [...rawMessages].sort((a, b) => b.timestampMs - a.timestampMs);
  const seen = new Set<string>();
  const out: TakeoverUserMessage[] = [];
  let truncated = false;

  for (const m of sorted) {
    const text = normalizeTextSnippet(m.text, maxChars);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= maxMessages) {
      truncated = true;
      break;
    }
    if (m.text.trim().length > maxChars) truncated = true;
    const assistantSummary = m.assistantSummary
      ? normalizeTextSnippet(m.assistantSummary, Math.min(MAX_ASSISTANT_SUMMARY_CHARS, maxChars))
      : undefined;
    const touchedFiles = m.touchedFiles?.length
      ? m.touchedFiles.slice(0, MAX_TOUCHED_FILES_PER_SEGMENT)
      : undefined;
    out.push({
      source: m.source,
      timestamp: new Date(m.timestampMs).toISOString(),
      text,
      ...(m.sessionId ? { sessionId: m.sessionId } : {}),
      ...(assistantSummary ? { assistantSummary } : {}),
      ...(touchedFiles?.length ? { touchedFiles } : {}),
    });
  }
  return { items: out, truncated };
}

function measureResultBytes(res: HistoryTakeoverScanResult): number {
  return Buffer.byteLength(JSON.stringify(res), 'utf8');
}

function enforceByteBudget(
  initial: HistoryTakeoverScanResult,
  maxBytes: number,
): HistoryTakeoverScanResult {
  const projects = initial.projects.map((p) => ({
    ...p,
    git: {
      ...p.git,
      changedFiles: [...p.git.changedFiles],
      recentCommits: [...p.git.recentCommits],
    },
    rules: p.rules.map((r) => ({ ...r })),
    recentUserMessages: p.recentUserMessages.map((m) => ({
      ...m,
      ...(m.touchedFiles ? { touchedFiles: [...m.touchedFiles] } : {}),
    })),
  }));
  const unassigned = initial.unassignedMessages.map((m) => ({
    ...m,
    ...(m.touchedFiles ? { touchedFiles: [...m.touchedFiles] } : {}),
  }));
  const warnings = [...initial.meta.warnings];
  const sources = [...initial.meta.sources];
  let truncated = initial.meta.truncated;

  const build = (actualBytes = 0): HistoryTakeoverScanResult => ({
    ...initial,
    projects,
    unassignedMessages: unassigned,
    meta: {
      ...initial.meta,
      actualBytes,
      truncated,
      sources,
      warnings,
    },
  });

  const fits = (): boolean => {
    const draft = build(maxBytes);
    return measureResultBytes(draft) <= maxBytes;
  };

  if (!fits()) {
    truncated = true;

    // Stage 1: Drop unassigned messages oldest-first
    while (!fits() && unassigned.length > 0) {
      unassigned.pop();
    }

    // Stage 2: Fairly trim oldest user messages from projects (keeping >=1 on freshest projects)
    while (!fits()) {
      let bestIdx = -1;
      let maxLen = 1;
      for (let i = projects.length - 1; i >= 0; i -= 1) {
        const len = projects[i]!.recentUserMessages.length;
        if (len > maxLen) {
          maxLen = len;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      projects[bestIdx]!.recentUserMessages.pop();
    }

    // Stage 3: Shorten rule excerpts, then drop rules from least-fresh projects first
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const rule of projects[i]!.rules) {
        if (rule.excerpt.length > 140) {
          rule.excerpt = normalizeTextSnippet(rule.excerpt, 140);
          if (fits()) break;
        }
      }
    }
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      while (projects[i]!.rules.length > 0 && !fits()) {
        projects[i]!.rules.pop();
      }
    }

    // Stage 4: Trim changedFiles & recentCommits tails from least-fresh projects
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      const git = projects[i]!.git;
      while (git.changedFiles.length > 2 && !fits()) git.changedFiles.pop();
      while (git.recentCommits.length > 1 && !fits()) git.recentCommits.pop();
    }

    // Stage 5: Trim optional assistant summaries/files, then shorten remaining message texts to 140 chars
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const msg of projects[i]!.recentUserMessages) {
        if (msg.assistantSummary && msg.assistantSummary.length > 140) {
          msg.assistantSummary = normalizeTextSnippet(msg.assistantSummary, 140);
          if (fits()) break;
        }
      }
    }
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const msg of projects[i]!.recentUserMessages) {
        if (msg.assistantSummary !== undefined) {
          delete (msg as { assistantSummary?: string }).assistantSummary;
          if (fits()) break;
        }
        if (msg.touchedFiles !== undefined) {
          delete (msg as { touchedFiles?: readonly string[] }).touchedFiles;
          if (fits()) break;
        }
      }
    }
    for (let i = projects.length - 1; i >= 0 && !fits(); i -= 1) {
      for (const msg of projects[i]!.recentUserMessages) {
        if (msg.text.length > 140) {
          msg.text = normalizeTextSnippet(msg.text, 140);
          if (fits()) break;
        }
      }
    }

    // Stage 6: Drop non-fatal warnings before evicting active projects
    while (!fits() && warnings.length > 0) {
      warnings.pop();
    }

    // Many selected sources may alone exceed a caller's tiny output budget.
    while (!fits() && sources.length > 0) sources.pop();

    // Stage 7: Drop least-fresh projects until within budget
    while (!fits() && projects.length > 0) {
      projects.pop();
    }
  }

  // Stabilize exact `actualBytes` field (at most 2 iterations for digit length)
  let finalResult = build(0);
  for (let i = 0; i < 3; i += 1) {
    const bytes = measureResultBytes(finalResult);
    if (bytes === finalResult.meta.actualBytes) break;
    finalResult = build(bytes);
  }
  return finalResult;
}

/**
 * Performs a deterministic, read-only local scan of recent user-authored CLI messages
 * (Claude Code, Codex, Antigravity, OpenCode) and active Git project context.
 */
export async function scanLocalHistoryTakeover(
  options: HistoryTakeoverScanOptions = {},
): Promise<HistoryTakeoverScanResult> {
  const startedAt = performance.now();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nowFn = options.now ?? (() => Date.now());
  const nowMs = nowFn();

  const windowDays = clampInt(options.days, DEFAULT_TAKEOVER_DAYS, 1, 90);
  const maxBytes = clampInt(
    options.maxBytes,
    DEFAULT_TAKEOVER_MAX_BYTES,
    MIN_TAKEOVER_MAX_BYTES,
    MAX_TAKEOVER_MAX_BYTES,
  );
  const maxProjects = clampInt(options.maxProjects, DEFAULT_TAKEOVER_MAX_PROJECTS, 1, 32);
  const maxMessagesPerProject = clampInt(
    options.maxMessagesPerProject,
    DEFAULT_TAKEOVER_MAX_MESSAGES_PER_PROJECT,
    1,
    50,
  );
  const maxMessageChars = clampInt(
    options.maxMessageChars,
    DEFAULT_TAKEOVER_MAX_MESSAGE_CHARS,
    60,
    MAX_TAKEOVER_MAX_MESSAGE_CHARS,
  );
  const includeAssistantSummary = options.includeAssistantSummary === true;
  const maxRuleChars = clampInt(options.maxRuleChars, DEFAULT_TAKEOVER_MAX_RULE_CHARS, 80, 2000);
  const gitTimeoutMs = clampInt(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS, 200, 10_000);
  const gitStatusMaxBytes = clampInt(
    options.gitStatusMaxBytes,
    DEFAULT_GIT_STATUS_MAX_BYTES,
    MIN_GIT_STATUS_MAX_BYTES,
    MAX_GIT_STATUS_MAX_BYTES,
  );

  const homeDir = resolveHomeDir({ homeDir: options.homeDir, env, platform });
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const approved = options.approvedProjects;
  const selected = new Set(options.sources ?? (approved ? [] : CLI_DEFAULT_SOURCES));
  const warnings: string[] = [];
  const sourceStats: TakeoverSourceStats[] = [];
  const allMessages: RawUserMessage[] = [];
  const signal = options.signal;
  const effectiveHistoryEnv =
    options.homeDir?.trim() && options.env === undefined ? {} : env;
  const scans = await mapScanBatch([...selected], 4, async source => {
    signal?.throwIfAborted();
    const args = [homeDir, effectiveHistoryEnv, platform, cutoffMs, warnings, signal] as const;
    switch (source) {
      case 'codex': return scanCodexHistory(...args, includeAssistantSummary);
      case 'opencode': return scanOpenCodeHistory(homeDir, env, platform, cutoffMs, warnings, signal);
      case 'agy': case 'agy-ide': case 'gemini':
        return scanConversationHistory(source, source === 'agy' && !approved, true, ...args);
      case 'agy-brain': case 'agy-ide-brain':
        return scanConversationHistory(source === 'agy-brain' ? 'agy' : 'agy-ide', true, false, ...args);
      default: return scanSessionHistory(source, ...args, includeAssistantSummary);
    }
  });
  for (const res of scans) {
    sourceStats.push(res.stats);
    for (const msg of res.messages) {
      if (approved && msg.timestampMs > nowMs + 1000) continue;
      if (approved) delete msg.sessionId;
      allMessages.push(msg);
    }
  }

  const projectsByKey = new Map<string, MutableProject>();
  const unassignedRaw: RawUserMessage[] = [];
  const cliPaths = new Map<string, string | null>();
  let explicit = approved;
  if (!explicit) {
    const boundaries = projectSearchBoundaries(homeDir, env);
    const guard = createMacosTccGuard(homeDir, platform);
    const roots = await expandCliRoots(options.roots ?? [], guard);
    const paths = new Set(roots);
    for (const { cwd } of allMessages) if (cwd) paths.add(cwd);
    await mapScanBatch([...paths], 12, async dir => {
      cliPaths.set(dir, await resolveProjectRootDir(dir, boundaries, guard, platform));
    });
    explicit = roots.flatMap(root => cliPaths.get(root) ?? []);
  }
  const roots = [...new Set(explicit)];
  await mapScanBatch(roots, 12, async root => {
    signal?.throwIfAborted();
    // Canonicalize approved roots before indexing them. The desktop may hand us
    // a symlink path while history records contain the resolved workspace path.
    // Keep the realpath as the project identity so matching cannot cross a link.
    const realRoot = await fs.promises.realpath(root).catch(() => root);
    const stat = await fs.promises.stat(realRoot).catch(() => null);
    if (!stat?.isDirectory()) {
      pushWarning(warnings, `Cannot open approved project ${root}`);
      return;
    }
    projectsByKey.set(normalizePathKey(realRoot, platform), {
      path: realRoot, name: extractCrossPlatformBasename(realRoot), sources: new Set(['root']),
      lastActiveMs: stat.mtimeMs, messageCount: 0, messages: [],
    });
  });
  // Desktop maps cwd lexically. Never stat an untrusted historical path,
  // follow a link, or walk outside the selected roots looking for a parent.
  const matchApprovedProject = (cwd: string) => {
    const platformPath = platform === 'win32' ? path.win32 : path.posix;
    if (!platformPath.isAbsolute(cwd)) return null;
    // A historical cwd can be a symlink or use a different spelling of the
    // same path. Resolve it when possible, then walk only the discovered roots.
    // The walk intentionally stops at the nearest discovered root. If that root
    // was not approved, no ancestor is considered an import target.
    let realCwd = cwd;
    let cwdExists = true;
    try { realCwd = fs.realpathSync.native(cwd); } catch {
      cwdExists = false;
      /* retain lexical path for missing cwd */
    }
    const worktreeParent = !cwdExists ? inferWorktreeParent(realCwd, platform) : null;
    if (worktreeParent) {
      let parentKey = worktreeParent;
      try { parentKey = fs.realpathSync.native(worktreeParent); } catch { /* retain lexical path */ }
      const worktreeProject = projectsByKey.get(normalizePathKey(parentKey, platform));
      // A deleted worktree can only map to its exact selected repository. Do
      // not continue walking ancestors because that would leak an unselected
      // nested repository into its selected parent.
      return worktreeProject?.path ?? null;
    }
    let candidate = normalizePathKey(realCwd, platform);
    while (true) {
      const project = projectsByKey.get(candidate);
      if (project) return project.path;
      const parent = platformPath.dirname(candidate);
      if (parent === candidate) return null;
      candidate = parent;
    }
  };
  for (const msg of allMessages) {
    const resolvedDir = msg.cwd && (approved
      ? matchApprovedProject(msg.cwd)
      : cliPaths.get(msg.cwd));
    if (!resolvedDir) {
      unassignedRaw.push(msg);
      continue;
    }
    const key = normalizePathKey(resolvedDir, platform);
    let proj = projectsByKey.get(key);
    if (!proj) {
      proj = {
        path: resolvedDir,
        name: extractCrossPlatformBasename(resolvedDir) || resolvedDir,
        sources: new Set(),
        lastActiveMs: msg.timestampMs,
        messageCount: 0,
        messages: [],
      };
      projectsByKey.set(key, proj);
    }
    proj.sources.add(msg.source);
    proj.messageCount += 1;
    if (proj.messageCount === 1 || msg.timestampMs > proj.lastActiveMs) proj.lastActiveMs = msg.timestampMs;
    proj.messages.push(msg);
  }

  const sortedProjects = [...projectsByKey.values()].sort(
    (a, b) =>
      Number(b.messageCount > 0) - Number(a.messageCount > 0) ||
      b.lastActiveMs - a.lastActiveMs ||
      b.messageCount - a.messageCount ||
      a.path.localeCompare(b.path),
  );

  const includeKeys = options.includeProjects?.length
    ? new Set(
        options.includeProjects
          .map((raw) => {
            const trimmed = raw.trim();
            if (!trimmed) return '';
            let resolved = trimmed;
            try { resolved = fs.realpathSync.native(trimmed); } catch { /* retain lexical path */ }
            return normalizePathKey(resolved, platform);
          })
          .filter(Boolean),
      )
    : null;
  const matchedProjects = includeKeys
    ? sortedProjects.filter((proj) => {
        if (includeKeys.has(normalizePathKey(proj.path, platform))) return true;
        try {
          return includeKeys.has(normalizePathKey(fs.realpathSync.native(proj.path), platform));
        } catch {
          return false;
        }
      })
    : sortedProjects;

  const totalProjectsDiscovered = sortedProjects.length;
  let truncated = (!includeKeys && totalProjectsDiscovered > maxProjects) || sourceStats.some(s => s.skippedFiles > 0);
  const topProjects = includeKeys ? matchedProjects : sortedProjects.slice(0, maxProjects);

  const summaries = await mapScanBatch(topProjects, 4, async (proj): Promise<TakeoverProjectSummary> => {
    signal?.throwIfAborted();
    const gitPromise = inspectProjectGit(
      proj.path, proj.name, homeDir, gitTimeoutMs, gitStatusMaxBytes, env, platform, warnings,
    );
    const rules = readProjectRules(proj.path, homeDir, platform, maxRuleChars, warnings);
    const git = await gitPromise;
    if (git.statusTruncated) truncated = true;
    const formattedMsgs = dedupeAndFormatMessages(
      proj.messages,
      maxMessagesPerProject,
      maxMessageChars,
    );
    if (formattedMsgs.truncated) truncated = true;

    return {
      path: proj.path,
      name: proj.name,
      sources: [...proj.sources].sort(),
      lastActiveAt: proj.lastActiveMs > 0 ? new Date(proj.lastActiveMs).toISOString() : null,
      messageCount: proj.messageCount,
      git,
      rules,
      recentUserMessages: formattedMsgs.items,
    };
  });

  const unassignedFormatted = dedupeAndFormatMessages(
    unassignedRaw,
    MAX_UNASSIGNED_MESSAGES,
    maxMessageChars,
  );
  if (unassignedFormatted.truncated) truncated = true;

  const initial: HistoryTakeoverScanResult = {
    schemaVersion: 1,
    scannedAt: new Date(nowMs).toISOString(),
    windowDays,
    projects: summaries,
    unassignedMessages: unassignedFormatted.items,
    meta: {
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      maxBytes,
      actualBytes: 0,
      truncated,
      totalProjectsDiscovered,
      sources: sourceStats,
      warnings,
    },
  };

  return enforceByteBudget(initial, maxBytes);
}

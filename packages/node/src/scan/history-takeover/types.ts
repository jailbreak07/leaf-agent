import { readEnvVar } from '../../../../platform/src/index.ts';
import { joinPathForHost } from '../platform-paths.ts';

// Desktop passes only the checked directories. Keep CLI defaults unchanged.
export const TAKEOVER_SESSION_DIRS = {
  claude: '.claude/projects',
  codex: '.codex/sessions',
  cursor: '.cursor/projects',
  kimi: '.kimi/sessions',
  'kimi-code': '.kimi-code/sessions',
  pi: '.pi/agent/sessions',
  gemini: '.gemini/tmp',
  agy: '.gemini/antigravity-cli/conversations',
  'agy-ide': '.gemini/antigravity/conversations',
  'agy-brain': '.gemini/antigravity-cli/brain',
  'agy-ide-brain': '.gemini/antigravity/brain',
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
export const MAX_TAKEOVER_MAX_MESSAGE_CHARS = 8000;
export const DEFAULT_TAKEOVER_MAX_RULE_CHARS = 600;
export const MAX_ASSISTANT_SUMMARY_CHARS = 800;
export const MAX_TOUCHED_FILES_PER_SEGMENT = 8;
export const MAX_TOUCHED_FILE_CHARS = 160;
export const MIN_TAKEOVER_MAX_BYTES = 1024;
export const MAX_TAKEOVER_MAX_BYTES = 512_000;

export const MAX_FILES_PER_SOURCE = 200;
export const MAX_FILTERED_CANDIDATE_FILES_PER_SOURCE = MAX_FILES_PER_SOURCE * 10;
export const MAX_WALK_DEPTH = 6;
export const MAX_LINE_BYTES = 256 * 1024;
// A pasted screenshot can make one otherwise-valid user JSONL record several
// MiB long. Keep the normal cap strict, but allow a bounded image-marked line
// through JSON parsing so extractTextFromContent can discard its binary block.
export const MAX_IMAGE_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_FILE_SCAN_BYTES = 8 * 1024 * 1024;
export const CWD_PEEK_INITIAL_BYTES = 8 * 1024;
export const HEAD_PEEK_BYTES = 64 * 1024;
export const READ_CHUNK_BYTES = 64 * 1024;
export const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_RULE_READ_BYTES = 16 * 1024;
export const MAX_UNASSIGNED_MESSAGES = 8;
export const MAX_CHANGED_FILES = 8;
export const MAX_RECENT_COMMITS = 3;
export const MAX_COMMIT_TITLE_CHARS = 120;
export const MAX_WARNINGS = 24;
export const DEFAULT_GIT_TIMEOUT_MS = 3000;
export const DEFAULT_GIT_STATUS_MAX_BYTES = 16 * 1024 * 1024;
export const MIN_GIT_STATUS_MAX_BYTES = 256;
export const MAX_GIT_STATUS_MAX_BYTES = 64 * 1024 * 1024;
export const MAX_GIT_STATUS_LINE_CHARS = 4096;

export const TAKEOVER_HISTORY_SOURCES: readonly TakeoverHistorySource[] = [
  ...(Object.keys(TAKEOVER_SESSION_DIRS) as (keyof typeof TAKEOVER_SESSION_DIRS)[]),
  'opencode',
];
export const CLI_DEFAULT_SOURCES: readonly TakeoverHistorySource[] = [
  'claude',
  'codex',
  'cursor',
  'agy',
  'agy-ide',
  'opencode',
  'kimi',
  'kimi-code',
  'pi',
  'gemini',
];
export const RULE_DOC_NAMES: readonly TakeoverRuleDoc['file'][] = ['CLAUDE.md', 'AGENTS.md', '.cursorrules'];

export interface RawUserMessage {
  source: TakeoverHistorySource;
  timestampMs: number;
  text: string;
  cwd: string | null;
  sessionId?: string;
  assistantSummary?: string;
  touchedFiles?: string[];
}

export interface MutableProject {
  path: string;
  name: string;
  sources: Set<TakeoverHistorySource | 'root'>;
  lastActiveMs: number;
  messageCount: number;
  messages: RawUserMessage[];
}

export interface CandidateFile {
  filePath: string;
  realPath: string;
  mtimeMs: number;
  size: number;
}

export type ProjectCwdFilter = (cwd: string) => boolean;

export interface HistoryRead {
  homeDir: string;
  platform: NodeJS.Platform;
  cutoffMs: number;
  warnings: string[];
  signal?: AbortSignal;
}

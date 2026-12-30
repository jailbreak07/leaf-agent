export const DEFAULT_RG_MAX_FILES = 30;
export const DEFAULT_RG_MAX_MATCHES_PER_FILE = 3;
export const DEFAULT_RG_MAX_FILE_SIZE = '2M';
export const DEFAULT_RG_TIMEOUT_MS = 5000;

export interface RgSubmatch {
  text: string;
  start: number;
  end: number;
}

export interface RgLineMatch {
  lineNumber: number;
  lineText: string;
  submatches: RgSubmatch[];
}

export interface RgContextLine {
  lineNumber: number;
  lineText: string;
}

export interface RgFileHit {
  filePath: string;
  fileName: string;
  fileFormat: string;
  title: string;
  snippet: string;
  lineNumber: number;
  matches: RgLineMatch[];
  contextLines: RgContextLine[];
  mtimeMs: number;
}

export interface RgSearchOptions {
  roots: readonly string[];
  word?: boolean;
  fixed?: boolean;
  ignoreCase?: boolean;
  globs?: readonly string[];
  context?: number;
  maxFiles?: number;
  maxMatchesPerFile?: number;
  maxFileSize?: string;
  timeoutMs?: number;
  rgBin?: string;
  signal?: AbortSignal;
}

export interface RgSearchResult {
  hits: RgFileHit[];
  truncated: boolean;
  earlyStopped: boolean;
  timedOut: boolean;
  partial: boolean;
  rgMissing: boolean;
  warnings: string[];
}

export interface ResolveSearchRootsOptions {
  /** Explicit `--path` targets (overrides default scoped roots). */
  paths?: readonly string[];
  /** When true (`--all-workspaces`), include all distinct absolute actor `work_dir` rows. */
  allWorkspaces?: boolean;
  /** Caller working directory (e.g. `ctxEnv.cwd`). */
  cwd?: string;
  /** Whether to fall back to `cwd` (default `true` for CLI; `false` for Gateway daemon). */
  allowCwdFallback?: boolean;
  /** Optional strict containment allowlist of authorized root directories (defense-in-depth). */
  allowedRoots?: readonly string[];
  /** Caller actor ID (prioritizes that actor's absolute `work_dir` if set). */
  actorId?: string;
  /** Extra configured roots (e.g. Gateway `workFileRoots`). */
  extraRoots?: readonly string[];
  /** Optional `env` override (reads `LEAF_SKILLS_DIR` if present). */
  env?: NodeJS.ProcessEnv;
}

export interface BuildRgArgsInternalOptions {
  caseFlagOverride?: '-i' | '-s';
  skipGlobs?: boolean;
  maxMatchesOverride?: number;
}

export interface PendingFileEntry {
  filePath: string;
  matches: RgLineMatch[];
  contextLines: RgContextLine[];
  blocked: boolean;
  counted: boolean;
}

export interface RgProcessOutcome {
  truncated: boolean;
  earlyStopped: boolean;
  timedOut: boolean;
  partial: boolean;
  rgMissing: boolean;
  stderrText: string;
  exitCode: number | null;
  warnings: string[];
}

export interface RgFilesWithMatchesResult {
  files: string[];
  truncated: boolean;
  earlyStopped: boolean;
  timedOut: boolean;
  partial: boolean;
  rgMissing: boolean;
  warnings: string[];
}

export function trimTrailingNewline(s: string): string {
  return s.replace(/\r?\n$/, '');
}

export function makeEmptyRgResult(overrides?: Partial<RgSearchResult>): RgSearchResult {
  return {
    hits: [],
    truncated: false,
    earlyStopped: false,
    timedOut: false,
    partial: false,
    rgMissing: false,
    warnings: [],
    ...overrides,
  };
}

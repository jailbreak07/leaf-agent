// Credential sync path defaults, relative path & symlink containment guards, and preflight contracts.

import fs from 'node:fs';
import path from 'node:path';
import { isContainedRelativePath } from '../../../../platform/src/index.ts';
import { AGY_LOGIN_FILES } from '../agy-home-policy.ts';
import { extractFsErrnoCode } from '../credential-errors.ts';

export const DEFAULT_CLI_CREDENTIAL_SYNC_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  codex: Object.freeze(['.codex/auth.json']),
  claude: Object.freeze(['.claude/.credentials.json']),
  gemini: Object.freeze(['.gemini/google_accounts.json']),
  agy: Object.freeze(AGY_LOGIN_FILES.map((name) => `.gemini/antigravity-cli/${name}`)),
  opencode: Object.freeze(['.config/opencode/auth.json', '.local/share/opencode/auth.json']),
  devin: Object.freeze(['.local/share/devin/credentials.toml']),
  kimi: Object.freeze([
    '.kimi-code/credentials/kimi-code.json',
    '.kimi/credentials/kimi-code.json',
  ]),
  pi: Object.freeze(['.pi/agent/auth.json']),
});

export function getDefaultCredentialSyncPathsForCli(rawCli?: string | null): readonly string[] {
  const normalized = rawCli?.trim().toLowerCase() ?? '';
  if (!normalized) return [];
  const stripped = normalized
    .replace(/^(?:delegate|pool):/i, '')
    .replace(/^(?:cli|oar)-/i, '')
    .replace(/-cli$/i, '')
    .trim();
  const canonical = stripped === 'kimi-code' || stripped === 'kimi-oneshot' ? 'kimi' : stripped;
  return DEFAULT_CLI_CREDENTIAL_SYNC_PATHS[canonical] ?? [];
}

export type SeedCredentialPreflightCode =
  | 'seed_home_unreadable'
  | 'seed_home_missing'
  | 'seed_credential_unreadable'
  | 'seed_credential_missing'
  | 'seed_credential_invalid_path';

export interface SeedCredentialDiagnostic {
  readonly relPath: string;
  readonly status: 'ok' | 'missing' | 'unreadable' | 'not_regular_file' | 'invalid_path';
  readonly errnoCode?: string;
  readonly message?: string;
}

export interface SeedCredentialPreflightResult {
  readonly ok: boolean;
  readonly code?: SeedCredentialPreflightCode;
  readonly seedHomeDir: string;
  readonly agentType?: string;
  readonly checkedPaths: readonly string[];
  readonly presentPaths: readonly string[];
  readonly missingPaths: readonly string[];
  readonly unreadablePaths: readonly string[];
  readonly errorCodes: readonly string[];
  readonly diagnostics: readonly SeedCredentialDiagnostic[];
  readonly summary: string;
}

export class SeedCredentialPreflightError extends Error {
  readonly code: SeedCredentialPreflightCode;
  readonly preflight: SeedCredentialPreflightResult;

  constructor(preflight: SeedCredentialPreflightResult) {
    super(preflight.summary);
    this.name = 'SeedCredentialPreflightError';
    this.code = preflight.code ?? 'seed_credential_unreadable';
    this.preflight = preflight;
  }
}

export function isSeedCredentialPreflightError(err: unknown): err is SeedCredentialPreflightError {
  return err instanceof SeedCredentialPreflightError;
}

export interface PreflightSeedCredentialsFsOps {
  readonly realpathSync: typeof fs.realpathSync;
  readonly lstatSync: typeof fs.lstatSync;
  readonly statSync: typeof fs.statSync;
  readonly accessSync: typeof fs.accessSync;
}

export interface PreflightSeedCredentialsOptions {
  readonly seedHomeDir: string;
  readonly agentType?: string;
  readonly credentialSyncPaths?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /** Require at least one configured/default credential file to be present (default: true when paths are resolved). */
  readonly requireAtLeastOnePresent?: boolean;
  readonly fsOps?: PreflightSeedCredentialsFsOps;
}

export interface SyncSlotCredentialsOptions {
  credentialSyncPaths?: readonly string[];
  agentType?: string;
  requirePresent?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SyncSlotCredentialsResult {
  updatedFiles: string[];
  combinedHash: string | null;
  presentFiles?: string[];
  missingFiles?: string[];
  unreadableFiles?: Array<{ relPath: string; errnoCode: string; message: string }>;
  diagnostics?: SeedCredentialDiagnostic[];
}

export function isStrictlyInside(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== '.' && isContainedRelativePath(rel);
}

export function validateRelativeCredentialPath(rawRel: string): string {
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": path must be a non-empty relative path`);
  }
  if (path.isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": absolute paths are forbidden`);
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": parent directory traversal ("..") is forbidden`);
  }
  const normalized = path.posix.normalize(trimmed.replaceAll('\\', '/'));
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": path resolves outside root directory`);
  }
  return path.join(...normalized.split('/'));
}

export function assertNoSymlinkEscape(rootDir: string, targetPath: string, rawRel: string, label: string): void {
  if (!isStrictlyInside(rootDir, targetPath)) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": escapes ${label}`);
  }
  const relParts = path.relative(rootDir, targetPath).split(path.sep).filter(Boolean);
  let current = rootDir;
  for (const part of relParts) {
    current = path.join(current, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (extractFsErrnoCode(err) === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = fs.realpathSync(current);
      } catch {
        throw new Error(`Invalid credentialSyncPath "${rawRel}": symlink escapes ${label}`);
      }
      if (!isStrictlyInside(rootDir, resolved)) {
        throw new Error(`Invalid credentialSyncPath "${rawRel}": symlink escapes ${label}`);
      }
    }
  }
}

export function resolveCredentialSyncPaths(
  explicit?: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  rawCli?: string | null,
): string[] {
  if (explicit !== undefined) {
    return explicit.map((p) => p.trim()).filter(Boolean);
  }
  const raw = env.LEAF_CREDENTIAL_SYNC_PATHS?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const cliDefaults = getDefaultCredentialSyncPathsForCli(rawCli);
  return cliDefaults.length > 0 ? [...cliDefaults] : [];
}

export function makeSeedPreflightResult(
  opts: Partial<SeedCredentialPreflightResult> & Pick<SeedCredentialPreflightResult, 'ok' | 'seedHomeDir' | 'checkedPaths' | 'summary'>,
): SeedCredentialPreflightResult {
  return {
    ok: opts.ok,
    ...(opts.code ? { code: opts.code } : {}),
    seedHomeDir: opts.seedHomeDir,
    ...(opts.agentType ? { agentType: opts.agentType } : {}),
    checkedPaths: opts.checkedPaths,
    presentPaths: opts.presentPaths ?? [],
    missingPaths: opts.missingPaths ?? [],
    unreadablePaths: opts.unreadablePaths ?? [],
    errorCodes: opts.errorCodes ?? [],
    diagnostics: opts.diagnostics ?? [],
    summary: opts.summary,
  };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

declare const __LEAF_SIDECAR_BUNDLE__: boolean;

export const DATA_DIR_HELP =
  'LEAF_DATA_DIR, %LOCALAPPDATA%\\leaf on Windows, $XDG_DATA_HOME/leaf on Linux/macOS when XDG_DATA_HOME is absolute (keeping existing ~/.leaf on macOS), otherwise ~/.leaf';

export const NODE_USAGE = `  leaf node info [--node-id <id>] [--mode local|remote-cas] [--placement server|desktop] [--agent <type:concurrency>] [--capability <tag>] [--json]
  leaf node list [--url <url>] [--token <secret> | --token-file <path> | --passphrase <secret>] [--data-dir <dir>] [--json]
  leaf node revoke <nodeId> [--reason <text>] [--url <url>] [--token <secret> | --token-file <path> | --passphrase <secret>] [--data-dir <dir>] [--json]
  leaf node pair-code [--url <url>] [--label <deviceLabel>] [--ttl-ms <ms>] [--token <secret> | --token-file <path> | --passphrase <secret>] [--data-dir <dir>] [--json]
  leaf node pair --url <url> (--code <code> | --code-file <path>) [options]
  leaf node scan [--json] [--write] [--data-dir <dir>] [--config <path>] [--home <dir>] [--skip-local-models] [--timeout-ms N]
  leaf node connect [--mode local|remote-cas] --url <http(s)://...|ws(s)://...> [options]
    --url defaults to remote-cas mode when --mode is omitted; URL optional when supplied by environment or paired remote-cas identity
  leaf node setup [--plan | --apply [plan-id]] [--runtime <id>] [--model <name>] [--config-dir <dir>] [--data-dir <dir>] [--timeout-ms <ms>] [--json]
  leaf node doctor [--verify-inference] [--timeout-ms <ms>] [--config-dir <dir>] [--data-dir <dir>] [--json]`;

// Shared by the CLI parser and the runtime command-line verifier.
export const UP_VALUE_FLAGS = new Set([
  'mode',
  'process-model',
  'data-dir',
  'state-db',
  'traces-dir',
  'socket',
  'host',
  'port',
  'runners',
  'shutdown-timeout-ms',
  'startup-timeout-ms',
]);

export type LeafMode = 'local' | 'server';
export type LeafProcessModel = 'inline' | 'multi';

export function parseLeafMode(raw: string | undefined, fallback: LeafMode = 'local'): LeafMode {
  if (!raw || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'local' || normalized === 'server') {
    return normalized;
  }
  throw new Error(`Invalid mode ${JSON.stringify(raw)} (expected "local" or "server")`);
}

export function parseLeafProcessModel(
  raw: string | undefined,
  fallback: LeafProcessModel,
): LeafProcessModel {
  if (!raw || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'inline' || normalized === 'multi') {
    return normalized;
  }
  throw new Error(`Invalid process model ${JSON.stringify(raw)} (expected "inline" or "multi")`);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function extractIssueBoundWorkDir(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const record = meta as Record<string, unknown>;
  const direct = nonEmptyString(record.workDir) ?? nonEmptyString(record.workspaceDir);
  if (direct) return direct;
  const ws = record.workspace;
  if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
    const wsRecord = ws as Record<string, unknown>;
    return nonEmptyString(wsRecord.root) ?? nonEmptyString(wsRecord.workDir) ?? null;
  }
  return null;
}

export function stripUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function normalizeCliTextInput(raw: string): string {
  return stripUtf8Bom(raw).replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

export function parseJsonSafe<T = unknown>(raw: string | null | undefined): T | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = stripUtf8Bom(raw);
  if (clean.trim().length === 0) return undefined;
  try {
    return JSON.parse(clean) as T;
  } catch {
    return undefined;
  }
}

export function parseStrictUint(raw: string, min: number, max?: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) return null;
  return n;
}

export function parseStrictCliArgs(
  argv: string[],
  cmdLabel: string,
  stderr: (chunk: string) => void,
  options: NonNullable<Parameters<typeof parseArgs>[0]>['options'],
  // false uses Node's error, true reports the offending argument below.
  // 'allow' leaves positional validation to the command.
  positionalMode: boolean | 'allow' = false,
): ReturnType<typeof parseArgs> | null {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: positionalMode !== false,
      options,
    });
  } catch (err: unknown) {
    stderr(`${cmdLabel}: ${errorMessage(err)}\n`);
    return null;
  }
  if (positionalMode === true && parsed.positionals.length > 0) {
    stderr(`${cmdLabel}: unexpected argument "${parsed.positionals[0]}"\n`);
    return null;
  }
  return parsed;
}

/** Standalone CLI entrypoints stay inert inside the desktop sidecar bundle. */
export function isMainCliModuleUrl(metaUrl: string, expectedRelFromRoot?: string): boolean {
  if (typeof __LEAF_SIDECAR_BUNDLE__ !== 'undefined' && __LEAF_SIDECAR_BUNDLE__) return false;
  if (!process.argv[1]) return false;
  try {
    const argvPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(metaUrl));
    if (selfPath === argvPath) return true;
    if (expectedRelFromRoot) {
      const marker = `${path.sep}packages${path.sep}`;
      const idx = selfPath.lastIndexOf(marker);
      if (idx !== -1) {
        const expectedPath = fs.realpathSync(path.join(selfPath.slice(0, idx), ...expectedRelFromRoot.split('/')));
        if (expectedPath === argvPath) return true;
      }
    }
    return false;
  } catch {
    return metaUrl === pathToFileURL(process.argv[1]).href;
  }
}

const BARE_TEMP_ROOT_PATHS = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
const WIN_PATH_LIKE_RE =
  /^(?:(?:\\\\[?.]\\|\/\/[?.]\/).+|[A-Za-z]:[\\/]|\\\\[^\\/?]+\\[^\\/?]+|\/\/[^\\/?]+\/[^\\/?]+)/;
const WIN_DRIVE_ROOT_COMPARE_RE = /^[a-z]:$/i;
const WIN_UNC_ROOT_COMPARE_RE = /^\/\/[^/]+\/[^/]+$/;

function readLocalEnvKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (process.platform !== 'win32') return undefined;
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

function normalizeBoundaryPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const clean =
    trimmed
      .replace(/\\/g, '/')
      .replace(/^\/\/[?.]\/UNC\//i, '//')
      .replace(/^\/\/[?.]\//, '')
      .replace(/\/+$/, '') || '/';
  return process.platform === 'win32' || process.platform === 'darwin' || WIN_PATH_LIKE_RE.test(trimmed)
    ? clean.toLowerCase()
    : clean;
}

function safeRealpath(targetPath: string): string | null {
  if (process.platform !== 'win32' && WIN_PATH_LIKE_RE.test(targetPath.trim())) return null;
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isFilesystemRootNorm(norm: string): boolean {
  return norm === '/' || WIN_DRIVE_ROOT_COMPARE_RE.test(norm) || WIN_UNC_ROOT_COMPARE_RE.test(norm);
}

function collectTempBoundaryRoots(env: NodeJS.ProcessEnv): Set<string> {
  const roots = new Set<string>(BARE_TEMP_ROOT_PATHS);
  const candidates: string[] = [os.tmpdir()];
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    const raw = readLocalEnvKey(env, key)?.trim();
    if (raw) candidates.push(raw);
  }
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed || (!path.isAbsolute(trimmed) && !WIN_PATH_LIKE_RE.test(trimmed))) continue;
    const resolved = WIN_PATH_LIKE_RE.test(trimmed)
      ? path.win32.resolve(path.win32.normalize(trimmed))
      : path.resolve(trimmed);
    const normResolved = normalizeBoundaryPath(resolved);
    if (normResolved) roots.add(normResolved);
    const real = safeRealpath(resolved);
    if (real) {
      const normReal = normalizeBoundaryPath(real);
      if (normReal) roots.add(normReal);
    }
  }
  return roots;
}

function isRuntimeBoundaryDir(dir: string, tempRoots: ReadonlySet<string>): boolean {
  const norm = normalizeBoundaryPath(dir);
  if (!norm || isFilesystemRootNorm(norm) || path.dirname(dir) === dir) return true;
  if (tempRoots.has(norm)) return true;
  const realDir = safeRealpath(dir);
  if (realDir) {
    const normReal = normalizeBoundaryPath(realDir);
    if (!normReal || isFilesystemRootNorm(normReal) || tempRoots.has(normReal)) return true;
  }
  return false;
}

function hasRuntimeRootLayout(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'packages'));
}

function isDirectRuntimeSubtree(root: string, startDir: string): boolean {
  const [tree] = path.relative(root, startDir).split(path.sep, 1);
  return (
    (tree === 'bin' || tree === 'packages' || tree === 'sidecar') &&
    fs.existsSync(path.join(root, tree))
  );
}

/**
 * Zero-dependency CLI runtime root resolver used on the `--version` fast-path
 * before `@leaf/platform` is loaded.
 */
export function resolveCliRuntimeRoot(
  metaUrl: string,
  fallbackRelativeUp: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = readLocalEnvKey(env, 'LEAF_RUNTIME_ROOT')?.trim();
  if (explicit) return path.resolve(explicit);
  const startDir = path.dirname(fileURLToPath(metaUrl));
  const tempRoots = collectTempBoundaryRoots(env);
  let dir = startDir;
  for (let i = 0; i < 8; i += 1) {
    const hasLayout = hasRuntimeRootLayout(dir);
    const atBoundary = isRuntimeBoundaryDir(dir, tempRoots);
    if (hasLayout && (!atBoundary || isDirectRuntimeSubtree(dir, startDir))) return dir;
    if (atBoundary) break;
    const parent = path.dirname(dir);
    if (path.basename(dir) === 'sidecar' && !isRuntimeBoundaryDir(parent, tempRoots)) {
      const runtime = path.join(parent, 'runtime');
      if (hasRuntimeRootLayout(runtime)) return runtime;
    }
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir, fallbackRelativeUp);
}

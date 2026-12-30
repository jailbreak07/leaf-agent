// Canonical workspace directory path validation and settings.json workspaceDir reader.
// Single source of truth shared across @leaf/kernel (bootstrap-root) and @leaf/gateway (config/settings).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectEnvDeliverableRoots } from './deliverables-paths.ts';
import { validateExistingWritableMountDirSync } from './issue-deliverables-dir.ts';
import { isPathWithinOrEqual, isWindowsPathLike } from './paths.ts';
import { isForbiddenUploadRootPath, isSensitiveFilePath } from './security-policy.ts';

const WORKSPACE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_RE = /^\\\\[^\\/]+\\[^\\/]+/;
const WINDOWS_DRIVE_ROOT_RE = /^[a-z]:$/i;
const WINDOWS_EXTENDED_DRIVE_ROOT_RE = /^\/\/[?.]\/[a-z]:$/i;
const WINDOWS_UNC_ROOT_RE = /^\/\/[^/]+\/[^/]+$/;
const BARE_TMP_DIRS = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
const BARE_SHARED_SYSTEM_ROOT_DIRS = new Set(['/var', '/private/var']);
const FORBIDDEN_SYSTEM_ROOT_PREFIXES = [
  '/etc',
  '/private/etc',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
] as const;

export type WorkspacePathParseResult =
  | { ok: true; resolved: string }
  | { ok: false; reason: string };

export type WorkspaceProjectedRealpathResult =
  | { ok: true; projected: string }
  | { ok: false; reason: string };

export interface WorkspacePathCheckOptions {
  home: string;
  /** Directories that the workspace must NOT equal, contain, or lie inside (e.g. dataDir, dbDir, settingsDir). */
  protectedDirs?: readonly string[];
  /** Internal Leaf runtime subtrees that the workspace must NOT equal, contain, or lie inside (e.g. traces, attachments, uploads). */
  forbiddenSubtreeDirs?: readonly string[];
  /** Exact fallback directories. A `<dataDir>/workspace` entry also designates the sibling `workspaces` project tree. */
  exemptSubdirs?: readonly string[];
}

export interface ResolveSafeWorkspaceDirOptions {
  /** Create missing directory via `fs.mkdirSync(..., { recursive: true })` after pre-creation validation. Default: `false` (read-only). */
  ensureExists?: boolean;
  /** Resolve and re-verify existing/created directory via `fs.realpathSync`. Default: `true`. */
  resolveCanonical?: boolean;
}

export interface ReadSafeSettingsWorkspaceDirOptions extends ResolveSafeWorkspaceDirOptions {}

export function normalizePathForCompare(p: string): string {
  const clean = p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' || process.platform === 'darwin'
    ? clean.toLowerCase()
    : clean;
}

export function isSameOrWithinDir(candidate: string, dir: string): boolean {
  const c = normalizePathForCompare(candidate);
  const d = normalizePathForCompare(dir);
  if (c === d) return true;
  const prefix = d === '/' ? '/' : `${d}/`;
  return c.startsWith(prefix);
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (Object.hasOwn(env, key) && typeof env[key] === 'string') return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') return v;
  }
  return undefined;
}

function normalizePolicyComparePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const winLike = isWindowsPathLike(trimmed);
  let clean = trimmed
    .replace(/\\/g, '/')
    .replace(/^\/\/[?.]\/UNC\//i, '//')
    .replace(/^\/\/[?.]\//, '');
  if (winLike) {
    if (clean.startsWith('//')) {
      const rest = clean.slice(2);
      const parts = rest.split('/');
      const sharePrefix = parts.length >= 2 ? `//${parts[0]}/${parts[1]}` : clean;
      const tail = parts.slice(2).join('/');
      const normTail = tail ? path.posix.normalize(`/${tail}`).replace(/^\/+/, '') : '';
      clean = normTail && normTail !== '.' ? `${sharePrefix}/${normTail}` : sharePrefix;
    } else if (/^[A-Za-z]:(?:\/|$)/.test(clean)) {
      const drive = clean.slice(0, 2);
      const tail = clean.slice(2);
      const normTail = tail ? path.posix.normalize(tail.startsWith('/') ? tail : `/${tail}`) : '/';
      clean = `${drive}${normTail}`;
    }
  } else if (clean.startsWith('/')) {
    clean = path.posix.normalize(clean);
  }
  clean = clean.replace(/\/+$/, '') || '/';
  return process.platform === 'win32' || process.platform === 'darwin' || winLike
    ? clean.toLowerCase()
    : clean;
}

export function isFilesystemRootPath(resolved: string): boolean {
  const norm = normalizePolicyComparePath(resolved);
  if (
    norm === '/' ||
    WINDOWS_DRIVE_ROOT_RE.test(norm) ||
    WINDOWS_EXTENDED_DRIVE_ROOT_RE.test(norm) ||
    WINDOWS_UNC_ROOT_RE.test(norm)
  ) {
    return true;
  }
  try {
    const parsedRoot = path.parse(resolved).root;
    if (parsedRoot && normalizePathForCompare(parsedRoot) === normalizePathForCompare(resolved)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function safeRealpath(p: string): string | null {
  if (process.platform !== 'win32' && isWindowsPathLike(p)) return null;
  try {
    // Match fs.promises.realpath even when Windows supplies an 8.3 TEMP path.
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

export function isBareTempRootPath(resolved: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const norm = normalizePolicyComparePath(resolved);
  if (!norm) return false;
  if (BARE_TMP_DIRS.has(norm)) return true;

  const candidates: string[] = [os.tmpdir()];
  for (const key of ['TMPDIR', 'TMP', 'TEMP'] as const) {
    const raw = readEnvCaseInsensitive(env, key)?.trim();
    if (raw) candidates.push(raw);
  }
  for (const candidate of candidates) {
    const winLike = isWindowsPathLike(candidate);
    if (!winLike && !path.isAbsolute(candidate)) continue;
    const resolvedCandidate = winLike ? path.win32.normalize(candidate) : path.resolve(candidate);
    if (norm === normalizePolicyComparePath(resolvedCandidate)) return true;
    const realCandidate = safeRealpath(resolvedCandidate);
    if (realCandidate && norm === normalizePolicyComparePath(realCandidate)) return true;
  }
  return false;
}

function isSharedOrForbiddenSystemRoot(resolved: string): boolean {
  const norm = normalizePolicyComparePath(resolved);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  if (BARE_SHARED_SYSTEM_ROOT_DIRS.has(lower)) return true;
  if (FORBIDDEN_SYSTEM_ROOT_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`))) {
    return true;
  }
  return false;
}

export type UnsafeRemoteWorkspaceRootKind = 'filesystem_root' | 'shared_temp_root' | 'system_root';

export interface UnsafeRemoteWorkspaceRootMatch {
  readonly kind: UnsafeRemoteWorkspaceRootKind;
  readonly canonicalPath: string;
}

/**
 * Detects overly-broad root directories that must never be bound or snapshotted
 * directly as a workspace root:
 * - Filesystem roots (`/`, `C:\`, `\\?\C:\`, `\\server\share`, etc.)
 * - Shared system temp roots (`/tmp`, `/private/tmp`, `/var/tmp`, `/private/var/tmp`,
 *   `os.tmpdir()`, `TMPDIR`/`TMP`/`TEMP`, and their realpaths)
 * - Shared/forbidden system roots (`/var`, `/private/var`, `/etc`, `/proc`, `/sys`, `/dev`, `/run`, `/var/run`)
 *
 * Dedicated subdirectories underneath temp or `/var` (e.g. `/tmp/my-task.XXXXXX`,
 * `/var/www/my-app`, `%TEMP%\my-proj`) return `null`.
 */
export function matchUnsafeRemoteWorkspaceRoot(
  rawPath: string,
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
): UnsafeRemoteWorkspaceRootMatch | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const env = opts?.env ?? process.env;
  const winLike = isWindowsPathLike(trimmed);

  // Check raw path first so Windows drive/UNC/%TEMP% roots are detected even on POSIX hosts.
  if (isFilesystemRootPath(trimmed)) {
    return { kind: 'filesystem_root', canonicalPath: trimmed };
  }
  if (isBareTempRootPath(trimmed, env)) {
    if (winLike && process.platform !== 'win32') {
      return { kind: 'shared_temp_root', canonicalPath: path.win32.normalize(trimmed) };
    }
    const resolved = path.resolve(trimmed);
    return { kind: 'shared_temp_root', canonicalPath: safeRealpath(resolved) ?? resolved };
  }
  if (isSharedOrForbiddenSystemRoot(trimmed)) {
    const resolved = path.resolve(trimmed);
    return { kind: 'system_root', canonicalPath: safeRealpath(resolved) ?? resolved };
  }

  if (winLike && process.platform !== 'win32') {
    return null;
  }

  const resolved = opts?.cwd ? path.resolve(opts.cwd, trimmed) : path.resolve(trimmed);
  if (isFilesystemRootPath(resolved)) {
    return { kind: 'filesystem_root', canonicalPath: resolved };
  }
  if (isBareTempRootPath(resolved, env)) {
    return { kind: 'shared_temp_root', canonicalPath: safeRealpath(resolved) ?? resolved };
  }
  if (isSharedOrForbiddenSystemRoot(resolved)) {
    return { kind: 'system_root', canonicalPath: safeRealpath(resolved) ?? resolved };
  }

  const real = safeRealpath(resolved);
  if (real) {
    if (isFilesystemRootPath(real)) {
      return { kind: 'filesystem_root', canonicalPath: real };
    }
    if (isBareTempRootPath(real, env)) {
      return { kind: 'shared_temp_root', canonicalPath: real };
    }
    if (isSharedOrForbiddenSystemRoot(real)) {
      return { kind: 'system_root', canonicalPath: real };
    }
  }

  return null;
}

export function formatUnsafeRemoteWorkspaceRootMessage(
  rawPath: string,
  match: UnsafeRemoteWorkspaceRootMatch,
): string {
  const exampleSubdir =
    process.platform === 'win32'
      ? path.join(os.tmpdir(), 'my-remote-task')
      : '/tmp/<dedicated-subdir>';
  const trimmed = rawPath.trim();
  const resolvedSuffix =
    match.canonicalPath !== trimmed ? ` (resolved: ${match.canonicalPath})` : '';
  if (match.kind === 'filesystem_root') {
    return (
      `Refusing to use filesystem root ${JSON.stringify(rawPath)}${resolvedSuffix} as a workspace root. ` +
      `Create and pass a dedicated subdirectory (e.g. ${exampleSubdir} via \`mktemp -d\`) instead of syncing the entire filesystem root.`
    );
  }
  if (match.kind === 'system_root') {
    return (
      `Refusing to use shared system directory ${JSON.stringify(rawPath)}${resolvedSuffix} as a workspace root. ` +
      `Create and pass a dedicated subdirectory (e.g. ${exampleSubdir} via \`mktemp -d\`) instead of binding a shared system root.`
    );
  }
  return (
    `Refusing to use shared system temp root ${JSON.stringify(rawPath)}${resolvedSuffix} as a workspace root. ` +
    `Syncing an entire shared temp root risks permission errors on other users' private subdirectories and leaks unrelated temp files. ` +
    `Create and pass a dedicated subdirectory (e.g. ${exampleSubdir} via \`mktemp -d\`) instead.`
  );
}

export function isForeignWindowsPathOnPosix(p: string): boolean {
  if (process.platform === 'win32') return false;
  return (
    WINDOWS_DRIVE_PATH_RE.test(p) ||
    WINDOWS_UNC_PATH_RE.test(p) ||
    /^\\\\\?\\/i.test(p) ||
    /^\/\/\?\//i.test(p)
  );
}

export function resolveProjectedRealpath(
  resolved: string,
): WorkspaceProjectedRealpathResult {
  const parsedRoot = path.parse(resolved).root;
  const root = parsedRoot || '/';
  const remainder = resolved.slice(root.length);
  const segments = remainder.split(/[\\/]+/).filter(Boolean);

  let cursor = root;
  let realCursor = safeRealpath(root) ?? root;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = path.join(cursor, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: true, projected: path.join(realCursor, ...segments.slice(i)) };
      }
      return { ok: false, reason: '工作目录路径包含无法解析的符号链接或无权访问的目录' };
    }

    if (st.isSymbolicLink()) {
      const targetReal = safeRealpath(cursor);
      if (!targetReal) {
        return { ok: false, reason: '工作目录路径包含悬空或循环符号链接' };
      }
      realCursor = targetReal;
    } else {
      realCursor = safeRealpath(cursor) ?? path.join(realCursor, seg);
    }
  }

  return { ok: true, projected: realCursor };
}

function collectPathVariants(rawPath: string): string[] {
  const abs = path.resolve(rawPath);
  const variants = [abs];
  const real = safeRealpath(abs);
  if (real) {
    if (!variants.includes(real)) variants.push(real);
  } else {
    const proj = resolveProjectedRealpath(abs);
    if (proj.ok && !variants.includes(proj.projected)) {
      variants.push(proj.projected);
    }
  }
  return variants;
}

export function parseStrictWorkspaceDirInput(
  raw: unknown,
  home: string,
): WorkspacePathParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, reason: '工作目录路径必须是字符串' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: '工作目录路径不能为空' };
  }
  if (WORKSPACE_CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, reason: '工作目录路径包含非法控制字符' };
  }
  if (trimmed === '~' || trimmed === '~/' || trimmed === '~\\') {
    return {
      ok: false,
      reason: '工作目录不能直接设为用户主目录（~），请指定具体子目录（例如 ~/LeafAgent）',
    };
  }

  let expanded: string;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const segments = trimmed.slice(2).split(/[\\/]+/).filter(Boolean);
    if (segments.length === 0) {
      return {
        ok: false,
        reason: '工作目录不能直接设为用户主目录（~），请指定具体子目录（例如 ~/LeafAgent）',
      };
    }
    if (segments.some((s) => s === '..' || s === '.')) {
      return { ok: false, reason: '工作目录路径不能包含 . 或 .. 相对段' };
    }
    expanded = path.join(home, ...segments);
  } else if (process.platform === 'win32') {
    if (!WINDOWS_DRIVE_PATH_RE.test(trimmed) && !WINDOWS_UNC_PATH_RE.test(trimmed)) {
      return {
        ok: false,
        reason: '请提供合法的 Windows 绝对路径（例如 C:\\Users\\...）或 ~\\...',
      };
    }
    const segments = trimmed.split(/[\\/]+/).filter(Boolean);
    if (segments.some((s) => s === '..' || s === '.')) {
      return { ok: false, reason: '工作目录路径不能包含 . 或 .. 相对段' };
    }
    expanded = trimmed;
  } else {
    if (!trimmed.startsWith('/') || isForeignWindowsPathOnPosix(trimmed)) {
      return {
        ok: false,
        reason: '请输入完整路径，如 ~/LeafAgent',
      };
    }
    const segments = trimmed.split('/').filter(Boolean);
    if (segments.some((s) => s === '..' || s === '.')) {
      return { ok: false, reason: '工作目录路径不能包含 . 或 .. 相对段' };
    }
    expanded = trimmed;
  }

  return { ok: true, resolved: path.resolve(expanded) };
}

export function checkForbiddenWorkspacePath(
  candidate: string,
  opts: WorkspacePathCheckOptions,
): string | null {
  const resolved = path.resolve(candidate);
  if (isFilesystemRootPath(resolved)) {
    return '工作目录不能设为文件系统根目录';
  }
  if (isForbiddenUploadRootPath(resolved)) {
    return '工作目录不能设为系统受保护目录或 Leaf 状态根目录';
  }
  if (isBareTempRootPath(resolved)) {
    return '工作目录不能直接设为系统临时根目录，请指定具体子目录';
  }

  const resolvedHome = path.resolve(opts.home);
  const homeVariants = collectPathVariants(resolvedHome);
  for (const h of collectPathVariants(os.homedir())) {
    if (!homeVariants.includes(h)) homeVariants.push(h);
  }

  for (const h of homeVariants) {
    if (isSameOrWithinDir(h, resolved)) {
      return '工作目录不能直接设为用户主目录（~）或其上级目录，请指定具体子目录（例如 ~/LeafAgent）';
    }
  }

  const sensitive = isSensitiveFilePath(resolved, { homeDir: resolvedHome });
  if (sensitive.blocked) {
    return `工作目录不能指向敏感目录（${sensitive.reason ?? 'policy'}）`;
  }

  const normCandidate = normalizePathForCompare(resolved);
  const exemptNormVariants = new Set<string>();
  if (opts.exemptSubdirs && opts.exemptSubdirs.length > 0) {
    for (const rawEx of opts.exemptSubdirs) {
      if (!rawEx || !rawEx.trim()) continue;
      for (const v of collectPathVariants(rawEx)) {
        exemptNormVariants.add(normalizePathForCompare(v));
      }
    }
  }
  const isExemptWorkspaceFallback = (): boolean => {
    if (!opts.exemptSubdirs || opts.exemptSubdirs.length === 0) return false;
    for (const rawEx of opts.exemptSubdirs) {
      if (!rawEx || !rawEx.trim()) continue;
      for (const v of collectPathVariants(rawEx)) {
        if (normalizePathForCompare(v) === normCandidate) return true;
      }
    }
    return false;
  };

  if (opts.forbiddenSubtreeDirs && opts.forbiddenSubtreeDirs.length > 0) {
    for (const rawDir of opts.forbiddenSubtreeDirs) {
      if (!rawDir || !rawDir.trim()) continue;
      for (const v of collectPathVariants(rawDir)) {
        if (isSameOrWithinDir(resolved, v) || isSameOrWithinDir(v, resolved)) {
          return '工作目录不能指向 Leaf 内部运行目录';
        }
      }
    }
  }

  if (opts.protectedDirs && opts.protectedDirs.length > 0) {
    const exempted = isExemptWorkspaceFallback();
    for (const rawDir of opts.protectedDirs) {
      if (!rawDir || !rawDir.trim()) continue;
      for (const v of collectPathVariants(rawDir)) {
        if (isSameOrWithinDir(v, resolved)) {
          return '工作目录不能与 Leaf 运行数据目录重合或包含状态目录';
        }
        // The container mounts projects in a sibling of the exact "workspace" fallback.
        // Apply this exception only to the owning data root. Nested protected roots
        // and the projected real path still go through the same checks.
        const expectedWorkspaceNorm = normalizePathForCompare(path.join(v, 'workspace'));
        const hasWorkspaceExempt = exemptNormVariants.has(expectedWorkspaceNorm);
        const projects = path.join(v, 'workspaces');
        const projectTree = hasWorkspaceExempt && isSameOrWithinDir(resolved, projects);
        if (!exempted && !projectTree && isSameOrWithinDir(resolved, v)) {
          return '工作目录不能位于 Leaf 运行数据目录内部';
        }
      }
    }
  }

  return null;
}

export function validateWorkspaceDirCandidate(
  raw: unknown,
  opts: WorkspacePathCheckOptions,
): WorkspacePathParseResult {
  const parsed = parseStrictWorkspaceDirInput(raw, opts.home);
  if (!parsed.ok) return parsed;

  const directErr = checkForbiddenWorkspacePath(parsed.resolved, opts);
  if (directErr) return { ok: false, reason: directErr };

  const proj = resolveProjectedRealpath(parsed.resolved);
  if (!proj.ok) return proj;

  const realErr = checkForbiddenWorkspacePath(proj.projected, opts);
  if (realErr) return { ok: false, reason: realErr };

  return { ok: true, resolved: parsed.resolved };
}

/** Recheck the CLI's canonical path at admission and again after claiming the turn. */
export function validateTaskCwd(
  raw: unknown,
  env: NodeJS.ProcessEnv,
  configuredRoots?: readonly string[],
): WorkspacePathParseResult {
  const hostHomeDir = env.HOME ?? env.USERPROFILE;
  if (typeof raw !== 'string' || WORKSPACE_CONTROL_CHAR_RE.test(raw) ||
      validateExistingWritableMountDirSync(raw, { hostHomeDir }) !== raw) {
    return { ok: false, reason: 'taskCwd must be a safe, existing, canonical directory' };
  }
  if (env.LEAF_WORK_FILE_ROOTS?.trim()) {
    const roots = configuredRoots ?? collectEnvDeliverableRoots({ env, includeHostDefaults: false });
    if (!roots.some(dir => {
      const root = validateExistingWritableMountDirSync(dir, { hostHomeDir });
      return root && isPathWithinOrEqual(raw, root);
    })) return { ok: false, reason: 'Task directory is outside LEAF_WORK_FILE_ROOTS: ' + raw };
  }
  return { ok: true, resolved: raw };
}

export function resolveSafeWorkspaceDir(
  raw: unknown,
  opts: WorkspacePathCheckOptions,
  options: ResolveSafeWorkspaceDirOptions = {},
): string | null {
  const ensureExists = options.ensureExists === true;
  const resolveCanonical = options.resolveCanonical !== false;
  try {
    const checked = validateWorkspaceDirCandidate(raw, opts);
    if (!checked.ok) return null;

    let linkStat: fs.Stats | null = null;
    try {
      linkStat = fs.lstatSync(checked.resolved);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') return null;
    }

    if (linkStat) {
      let targetStat: fs.Stats;
      try {
        targetStat = fs.statSync(checked.resolved);
      } catch {
        return null; // Reject broken symlink or inaccessible target
      }
      if (!targetStat.isDirectory()) return null;
    } else {
      if (!ensureExists) {
        return checked.resolved;
      }
      fs.mkdirSync(checked.resolved, { recursive: true });
    }

    if (!resolveCanonical) {
      return checked.resolved;
    }

    const real = safeRealpath(checked.resolved);
    if (!real) return null;
    if (checkForbiddenWorkspacePath(real, opts)) return null;
    return real;
  } catch {
    return null;
  }
}

export function readSafeConfiguredSettingsWorkspaceDir(
  settingsPath: string,
  opts: WorkspacePathCheckOptions,
  options: ReadSafeSettingsWorkspaceDirOptions = {},
): string | null {
  try {
    const st = fs.lstatSync(settingsPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    const raw = typeof parsed?.workspaceDir === 'string' ? parsed.workspaceDir.trim() : '';
    if (!raw) return null;
    return resolveSafeWorkspaceDir(raw, opts, options);
  } catch {
    return null;
  }
}

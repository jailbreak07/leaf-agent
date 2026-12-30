/**
 * Scoped root resolution, strict security containment, and HTTP search parameter
 * validation for `rg-search.ts`.
 */

import { activeDiscoveryProject } from './discovery-projects.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  isForbiddenUploadRootPath,
  isPathWithinOrEqual,
  isRelativeDeliverablePath,
  isSensitiveFilePath,
  resolveProjectedRealpath,
  resolveRelativeDeliverablePath,
} from '../../platform/src/index.ts';
import type {
  ResolveSearchRootsOptions,
  RgContextLine,
  RgLineMatch,
} from './rg-search.ts';

const BARE_TMP_DIRS = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);

export const DEFAULT_RG_EXCLUDE_DIRS: readonly string[] = [
  'node_modules',
  '.git',
  '.worktrees',
  '.venv',
  'venv',
  'target',
  'dist',
  '.next',
  '.vite-temp',
];

const DEFAULT_RG_EXCLUDE_DIR_SET = new Set(DEFAULT_RG_EXCLUDE_DIRS);

/**
 * Splits a delimiter-separated environment path list (e.g. `LEAF_SKILLS_DIR`, using
 * `path.delimiter`: `:` on POSIX, `;` on Windows) into trimmed, non-empty, deduplicated
 * path entries (excluding entries containing NUL bytes).
 */
export function splitSearchDirList(
  raw?: string | null,
  delimiter: string = path.delimiter,
): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const part of raw.split(delimiter)) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.includes('\0') || seen.has(trimmed)) continue;
    seen.add(trimmed);
    dirs.push(trimmed);
  }
  return dirs;
}

function isCoveredByParentSearchRoot(childReal: string, parentDir: string): boolean {
  if (!isPathWithinOrEqual(childReal, parentDir)) return false;
  const rel = path.relative(parentDir, childReal);
  if (!rel) return true;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  // `rg` (without `--hidden`) and the pure-Node fallback skip dot-prefixed directories
  // and `DEFAULT_RG_EXCLUDE_DIRS` when descending from `parentDir`, so an explicit root
  // inside such a subdirectory (e.g. `skills/.optional/host-ops`, `.worktrees/w1`, `dist`)
  // is not covered by `parentDir` and must be preserved.
  return !segments.some((seg) => seg.startsWith('.') || DEFAULT_RG_EXCLUDE_DIR_SET.has(seg));
}

export function globReferencesDirName(glob: string, dirName: string): boolean {
  const normalized = glob.replaceAll('\\', '/');
  for (const rawSeg of normalized.split('/')) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    if (seg === dirName) return true;
    if (seg.startsWith('{') && seg.endsWith('}')) {
      const members = seg.slice(1, -1).split(',');
      if (members.some((m) => m.trim() === dirName)) return true;
    }
  }
  return false;
}

/**
 * Returns directory-only negative ripgrep globs (`!**\/<dir>/`) for default build/cache
 * directories. Using a trailing slash sets `is_only_dir: true` in ripgrep so directories are
 * pruned before `readdir`, preventing leakage when positive file globs (e.g. `*.js`) are set,
 * while still allowing explicit roots inside those dirs (e.g. `/.worktrees/w1`, `/.../dist`).
 */
export function collectDefaultRgExcludeGlobs(userGlobs?: readonly string[]): string[] {
  const positiveGlobs = (userGlobs ?? [])
    .map((g) => g.trim())
    .filter((g) => g.length > 0 && !g.startsWith('!'));
  const excludes: string[] = [];
  for (const dirName of DEFAULT_RG_EXCLUDE_DIRS) {
    if (positiveGlobs.some((g) => globReferencesDirName(g, dirName))) continue;
    excludes.push(`!**/${dirName}/`);
  }
  return excludes;
}

export function inferRgFileFormat(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  if (!ext) return 'other';
  if (ext === 'markdown') return 'md';
  if (ext === 'htm') return 'html';
  return ext;
}

export function safeRealPath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

export function safeMtimeMs(filePath: string): number {
  try {
    return Math.floor(fs.statSync(filePath).mtimeMs);
  } catch {
    return 0;
  }
}

export function isBlockedSensitivePath(filePath: string): boolean {
  if (isSensitiveFilePath(filePath).blocked) return true;
  const resolved = path.resolve(filePath);
  if (resolved !== filePath && isSensitiveFilePath(resolved).blocked) return true;
  return false;
}

function normalizePosixLower(p: string): string {
  return (p.replace(/\\/g, '/').replace(/\/+$/, '') || '/').toLowerCase();
}

/**
 * Returns true if `realPath` is a forbidden search root:
 * - Any system/state root rejected by `isForbiddenUploadRootPath` (`/`, `/etc`, `/var/lib/leaf`, `/root`, `/dev`, `/run`, `/proc`, `/sys`, etc.)
 * - Bare `$HOME`
 * - Bare `/tmp` or `/var/tmp` (subdirectories under `/tmp` are permitted when explicitly authorized or inside `allowedRoots`)
 */
export function isForbiddenSearchRoot(
  realPath: string,
  allowedRoots?: readonly string[],
): boolean {
  if (isForbiddenUploadRootPath(realPath)) return true;
  const clean = normalizePosixLower(realPath);
  if (BARE_TMP_DIRS.has(clean)) return true;

  const homeReal = safeRealPath(os.homedir());
  if (homeReal && normalizePosixLower(homeReal) === clean) return true;

  // If caller provided an explicit allowedRoots boundary, require strict containment
  if (allowedRoots !== undefined) {
    return !allowedRoots.some((auth) => isPathWithinOrEqual(realPath, auth));
  }
  return false;
}

type SnippetLine = RgLineMatch | RgContextLine;

function lineLabel(line: SnippetLine): string {
  return `L${line.lineNumber}${'submatches' in line ? ':' : '-'} `;
}

function snippetLineLength(line: SnippetLine): number {
  return lineLabel(line).length + line.lineText.trim().length;
}

function formatSnippetLine(
  match: SnippetLine,
  limit: number,
  offsets: 'utf8' | 'utf16' = 'utf8',
): string {
  const label = lineLabel(match);
  const text = match.lineText.trim();
  const budget = limit - label.length;
  if (text.length <= budget) return label + text;

  // rg reports UTF-8 byte offsets, while the Node fallback uses JS string indices.
  const hit = 'submatches' in match ? match.submatches[0] : undefined;
  const rawStart = hit?.start ?? 0;
  const index = offsets === 'utf8' && rawStart > 0
    ? Buffer.from(match.lineText).toString('utf8', 0, rawStart).length
    : rawStart;
  const indent = match.lineText.length - match.lineText.trimStart().length;
  const start = Math.min(text.length, Math.max(0, index - indent));
  const end = Math.max(start, Math.min(text.length, index - indent + (hit?.text.length ?? 0)));
  // Reserve ellipses only when they fit without displacing the match.
  const room = budget - (end - start);
  const width = budget - Math.min(2, Math.max(0, room));
  const centered = Math.floor((start + end - width) / 2);
  let left = Math.max(0, Math.min(text.length - width, centered));
  let right = left + width;
  if (/[\uDC00-\uDFFF]/.test(text.charAt(left))) left++;
  if (/[\uD800-\uDBFF]/.test(text.charAt(right - 1))) right--;
  return label + (left && room >= 1 ? '…' : '') + text.slice(left, right)
    + (right < text.length && room >= 2 ? '…' : '');
}

// Split evenly, lending unused space to the other side.
function leftShare(total: number, left: number, right: number): number {
  return Math.min(left, Math.max(Math.floor(total / 2), total - right));
}

export function buildMultiLineSnippet(first: RgLineMatch, second?: RgLineMatch): string {
  if (!second) return formatSnippetLine(first, 200);
  const available = 200 - ' | '.length;
  const left = leftShare(available, snippetLineLength(first), snippetLineLength(second));
  return `${formatSnippetLine(first, left)} | ${formatSnippetLine(second, available - left)}`;
}

export function buildSnippetFromRgFile(
  matches: readonly RgLineMatch[],
  contextLines: readonly RgContextLine[],
  hasContext: boolean,
  offsets: 'utf8' | 'utf16' = 'utf8',
): string {
  const first = matches[0];
  if (!first) return '';
  if (!hasContext || !contextLines.length) return formatSnippetLine(first, 200, offsets);

  const anchor = formatSnippetLine(first, 320, offsets);
  const remaining = 320 - anchor.length;
  if (remaining < 8) return anchor;

  // Prefer the nearest lines, preserving match labels when fallback context overlaps.
  const rows = new Map<number, SnippetLine>(contextLines.map(line => [line.lineNumber, line]));
  for (const match of matches) rows.set(match.lineNumber, match);
  rows.delete(first.lineNumber);
  const ordered = [...rows.values()].sort((a, b) => a.lineNumber - b.lineNumber);
  const before = ordered.filter(line => line.lineNumber < first.lineNumber).reverse();
  const after = ordered.filter(line => line.lineNumber > first.lineNumber);
  const n = Math.min(6, ordered.length);
  before.length = leftShare(n, before.length, after.length);
  after.length = n - before.length;

  const separator = ' | ';
  function render(lines: SnippetLine[], budget: number): string[] {
    const parts: string[] = [];
    for (const line of lines) {
      const limit = budget - separator.length;
      if (limit <= lineLabel(line).length) break;
      const part = formatSnippetLine(line, limit, offsets);
      parts.push(part);
      budget -= part.length + separator.length;
    }
    return parts;
  }
  const cost = (lines: SnippetLine[]) => lines.reduce((sum, line) =>
    sum + separator.length + snippetLineLength(line), 0);
  const leftBudget = leftShare(remaining, cost(before), cost(after));
  return [...render(before, leftBudget).reverse(), anchor, ...render(after, remaining - leftBudget)].join(separator);
}

export interface NormalizeSearchRootsOptions {
  /** Optional pre-normalized list of authorized root directories for strict containment. */
  allowedRoots?: readonly string[];
}

/**
 * Deduplicates and prunes a list of candidate filesystem paths:
 * - Resolves to existing canonical realpaths.
 * - Rejects sensitive paths (`isSensitiveFilePath`) and forbidden roots (`/`, `/etc`, `/tmp`, bare `$HOME`, etc.).
 * - Enforces optional `allowedRoots` containment BEFORE deduplication/pruning.
 * - Drops child directories already covered by an ancestor directory root.
 */
export function normalizeSearchRoots(
  candidates: readonly string[],
  opts: NormalizeSearchRootsOptions = {},
): string[] {
  const seen = new Set<string>();
  const resolvedList: Array<{ real: string; isDir: boolean }> = [];

  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('\0')) continue;
    const real = safeRealPath(trimmed);
    if (!real || seen.has(real)) continue;
    if (isBlockedSensitivePath(real)) continue;
    if (isForbiddenSearchRoot(real, opts.allowedRoots)) continue;
    try {
      const st = fs.statSync(real);
      if (!st.isDirectory() && !st.isFile()) continue;
      seen.add(real);
      resolvedList.push({ real, isDir: st.isDirectory() });
    } catch {
      // skip inaccessible path
    }
  }

  resolvedList.sort((a, b) => a.real.length - b.real.length);

  const dirs: string[] = [];
  const finalRoots: string[] = [];
  for (const entry of resolvedList) {
    if (dirs.some((parentDir) => isCoveredByParentSearchRoot(entry.real, parentDir))) {
      continue;
    }
    finalRoots.push(entry.real);
    if (entry.isDir) {
      dirs.push(entry.real);
    }
  }
  return finalRoots;
}

/**
 * Computes canonical authorized workspace search roots from configured `workFileRoots`
 * and active absolute root `actors.work_dir` rows (never falls back to daemon `process.cwd()`).
 */
function queryActiveRootWorkDirs(
  db: DatabaseSync,
  excludedStatuses: readonly string[],
  limit: number,
): string[] {
  try {
    const statusList = excludedStatuses.map((s) => `'${s}'`).join(', ');
    const rows = db
      .prepare(
        `SELECT DISTINCT work_dir
         FROM actors
         WHERE kind = 'root'
           AND status NOT IN (${statusList})
           AND work_dir IS NOT NULL
           AND trim(work_dir) != ''
         ORDER BY updated_at DESC
         LIMIT ${limit}`,
      )
      .all() as Array<{ work_dir: string }>;
    return rows.map((r) => r.work_dir);
  } catch {
    return [];
  }
}

export function collectAuthorizedSearchRoots(
  db: DatabaseSync | null,
  extraRoots?: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const candidates: string[] = [];
  if (extraRoots) {
    for (const r of extraRoots) {
      const trimmed = r.trim();
      if (trimmed && path.isAbsolute(trimmed)) candidates.push(trimmed);
    }
  }
  if (db) {
    const selected = activeDiscoveryProject(db, env)?.selected;
    if (selected) candidates.push(selected);
    for (const workDir of queryActiveRootWorkDirs(db, ['closed', 'killed', 'exited'], 16)) {
      const w = workDir.trim();
      if (w && path.isAbsolute(w)) candidates.push(w);
    }
  }
  return normalizeSearchRoots(candidates);
}

export const MAX_HTTP_SEARCH_PATHS = 16;
export const MAX_HTTP_SEARCH_GLOBS = 32;

export type ValidateSearchParamsResult =
  | { ok: true; paths: string[]; globs: string[] }
  | { ok: false; status: 400 | 403; code: 'BAD_REQUEST' | 'FORBIDDEN'; message: string };

/**
 * Validates untrusted HTTP `path` and `glob` query parameters against `authorizedRoots`:
 * - Caps `paths <= 16` and `globs <= 32`, rejecting empty strings or NUL bytes with 400.
 * - Rejects forbidden roots, sensitive paths, out-of-root paths, and symlink escapes with 403.
 * - Rejects missing in-root paths with 400.
 */
export function validateHttpSearchParams(
  rawPaths: readonly string[],
  rawGlobs: readonly string[],
  authorizedRoots: readonly string[],
): ValidateSearchParamsResult {
  if (rawPaths.length > MAX_HTTP_SEARCH_PATHS) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: `Too many path parameters (max ${MAX_HTTP_SEARCH_PATHS})`,
    };
  }
  if (rawGlobs.length > MAX_HTTP_SEARCH_GLOBS) {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      message: `Too many glob parameters (max ${MAX_HTTP_SEARCH_GLOBS})`,
    };
  }

  const globs: string[] = [];
  for (const rawGlob of rawGlobs) {
    const trimmed = rawGlob.trim();
    if (!trimmed || rawGlob.includes('\0')) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', message: 'Invalid glob parameter' };
    }
    globs.push(trimmed);
  }

  const paths: string[] = [];
  for (const rawPath of rawPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || rawPath.includes('\0')) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', message: 'Invalid path parameter' };
    }
    if (authorizedRoots.length === 0) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: 'Search path outside authorized workspace roots',
      };
    }
    const candidate = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(authorizedRoots[0]!, trimmed);
    const projected = resolveProjectedRealpath(candidate);
    if (
      isBlockedSensitivePath(candidate) ||
      !projected.ok ||
      isBlockedSensitivePath(projected.projected) ||
      isForbiddenSearchRoot(projected.projected, authorizedRoots)
    ) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: 'Search path outside authorized workspace roots',
      };
    }
    const real = safeRealPath(candidate);
    if (!real) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', message: 'Search path not found' };
    }
    if (isBlockedSensitivePath(real) || isForbiddenSearchRoot(real, authorizedRoots)) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        message: 'Search path outside authorized workspace roots',
      };
    }
    paths.push(real);
  }

  return { ok: true, paths, globs };
}

/**
 * Resolves bounded default roots for live `rg` file/doc search:
 * - If explicit `paths` (`--path`) are supplied, resolves ONLY those paths (and strictly enforces `allowedRoots` if provided).
 * - If `allWorkspaces` (`--all-workspaces`) is true, collects distinct absolute `actors.work_dir` rows.
 * - Otherwise (default), scopes strictly to active (non-closed/killed/exited/held/parked) root `work_dir` +
 *   caller `actorId` `work_dir` + configured `extraRoots` + `skills/` + in-workspace `deliverables` directories.
 */
export function resolveSearchRoots(
  db: DatabaseSync | null,
  opts: ResolveSearchRootsOptions = {},
): string[] {
  const allowCwdFallback = opts.allowCwdFallback !== false;
  const normalizedAllowedRoots =
    opts.allowedRoots !== undefined ? normalizeSearchRoots(opts.allowedRoots) : undefined;
  const normOpts: NormalizeSearchRootsOptions =
    normalizedAllowedRoots !== undefined ? { allowedRoots: normalizedAllowedRoots } : {};

  if (opts.paths && opts.paths.length > 0) {
    const resolvedPaths: string[] = [];
    for (const p of opts.paths) {
      const trimmed = p.trim();
      if (!trimmed || trimmed.includes('\0')) continue;
      if (path.isAbsolute(trimmed)) {
        resolvedPaths.push(path.resolve(trimmed));
      } else if (allowCwdFallback && opts.cwd) {
        resolvedPaths.push(path.resolve(opts.cwd, trimmed));
      }
    }
    return normalizeSearchRoots(resolvedPaths, normOpts);
  }

  const env = opts.env ?? process.env;
  const addAbsolute = (list: string[], p?: string | null) => {
    if (typeof p === 'string') {
      const trimmed = p.trim();
      if (trimmed && path.isAbsolute(trimmed)) list.push(trimmed);
    }
  };
  const addEnvDirList = (list: string[], raw?: string | null) => {
    for (const dir of splitSearchDirList(raw)) {
      addAbsolute(list, dir);
    }
  };

  if (opts.allWorkspaces && db) {
    const candidates: string[] = [];
    addAbsolute(candidates, activeDiscoveryProject(db, env)?.selected);
    try {
      const rows = db
        .prepare(
          `SELECT DISTINCT work_dir
           FROM actors
           WHERE work_dir IS NOT NULL AND trim(work_dir) != ''
           ORDER BY updated_at DESC
           LIMIT 64`,
        )
        .all() as Array<{ work_dir: string }>;
      for (const r of rows) addAbsolute(candidates, r.work_dir);
    } catch {
      // ignore if actors table unavailable
    }
    if (opts.extraRoots) {
      for (const r of opts.extraRoots) addAbsolute(candidates, r);
    }
    addEnvDirList(candidates, env.LEAF_SKILLS_DIR);
    return normalizeSearchRoots(candidates, normOpts);
  }

  const baseCandidates: string[] = [];
  if (opts.extraRoots) {
    for (const r of opts.extraRoots) addAbsolute(baseCandidates, r);
  }
  if (allowCwdFallback && opts.cwd) {
    addAbsolute(baseCandidates, path.resolve(opts.cwd));
  }

  if (db) {
    addAbsolute(baseCandidates, activeDiscoveryProject(db, env)?.selected);
    if (opts.actorId) {
      try {
        const selfRow = db
          .prepare(`SELECT work_dir FROM actors WHERE id = ? AND work_dir IS NOT NULL LIMIT 1`)
          .get(opts.actorId) as { work_dir?: string } | undefined;
        addAbsolute(baseCandidates, selfRow?.work_dir);
      } catch {
        // ignore
      }
    }

    for (const workDir of queryActiveRootWorkDirs(db, ['closed', 'killed', 'exited', 'held'], 8)) {
      addAbsolute(baseCandidates, workDir);
    }
  }

  addEnvDirList(baseCandidates, env.LEAF_SKILLS_DIR);

  const baseRoots = normalizeSearchRoots(baseCandidates, normOpts);
  if (baseRoots.length === 0) {
    return [];
  }

  // Only include deliverable-derived directories that are strictly contained inside
  // authorized workspace roots (prevents `[[/README.md]]`, `[[/etc/hosts]]`, `[[/tmp/x.md]]` poisoning).
  const finalCandidates: string[] = [...baseRoots];
  const containmentRoots = normalizedAllowedRoots ?? baseRoots;
  if (db && containmentRoots.length > 0) {
    try {
      const delivRows = db
        .prepare(
          `SELECT DISTINCT file_path
           FROM deliverables
           WHERE file_path IS NOT NULL AND trim(file_path) != ''
           ORDER BY at DESC
           LIMIT 40`,
        )
        .all() as Array<{ file_path: string }>;
      let addedDelivDirs = 0;
      const seenDelivDirs = new Set<string>();
      for (const row of delivRows) {
        if (addedDelivDirs >= 8) break;
        const fp = row.file_path.trim();
        let resolvedFp: string | null = null;
        if (path.isAbsolute(fp)) {
          resolvedFp = fp;
        } else if (isRelativeDeliverablePath(fp)) {
          resolvedFp = resolveRelativeDeliverablePath(fp, { roots: containmentRoots })?.realPath ?? null;
        }
        if (!resolvedFp) continue;
        const dir = path.dirname(resolvedFp);
        const realDir = safeRealPath(dir);
        if (!realDir || seenDelivDirs.has(realDir)) continue;
        if (isBlockedSensitivePath(realDir) || isForbiddenSearchRoot(realDir, containmentRoots)) {
          continue;
        }
        seenDelivDirs.add(realDir);
        finalCandidates.push(realDir);
        addedDelivDirs += 1;
      }
    } catch {
      // ignore
    }
  }

  for (const base of baseRoots) {
    const skillsChild = path.join(base, 'skills');
    if (fs.existsSync(skillsChild)) {
      finalCandidates.push(skillsChild);
    }
  }

  return normalizeSearchRoots(finalCandidates, normOpts);
}

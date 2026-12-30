// Bounded safe snippet builder for contentless `deliverables_fts_v3`.
// Prefers `deliverables.content_excerpt` (zero disk I/O), falling back to a bounded
// read of indexable local files for deep matches or legacy duplicate HTML headings.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_SEARCH_TOKENS,
  collectEnvDeliverableRoots,
  extractSnippetTerms,
  isRelativeDeliverablePath,
  isSensitiveFilePath,
  makeSnippet,
  redactSecrets,
  resolveAuthorizedAbsoluteDeliverablePath,
  resolveRelativeDeliverablePath,
} from '../../platform/src/index.ts';
import { activeDiscoveryProject } from './discovery-projects.ts';
import { databaseReportWorkspace } from './host-deliverables.ts';
import { extractCleanHtmlText, stripHtmlTagsAndDecode } from './html-text-scanner.ts';

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const HOST_PREFIX_RE = /^[A-Za-z0-9._-]{2,}:(~[\\/]|\/)/;
const VIRTUAL_FS_PREFIX_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;
const MAX_HTML_SNIPPET_READ_BYTES = 512 * 1024;
const MAX_TEXT_SNIPPET_READ_BYTES = 128 * 1024;
const MAX_SNIPPET_BODY_BYTES = 32 * 1024;
export const DEFAULT_SNIPPET_IO_CONCURRENCY = 8;

export async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal,
): Promise<Array<R | undefined>> {
  const results = new Array<R | undefined>(items.length);
  if (items.length === 0 || signal?.aborted) return results;
  const maxWorkers = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  let nextIdx = 0;
  const runWorker = async () => {
    while (!signal?.aborted) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: maxWorkers }, () => runWorker()));
  return results;
}

export interface DeliverableWorkspaceRootsOptions {
  readonly extraRoots?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export interface DeliverableSnippetReadOptions {
  readonly visibleHtmlOnly?: boolean;
  /**
   * Explicit workspace roots for resolving workspace-relative `deliverables/...` paths.
   * When omitted, roots are collected from `db` (`actors.work_dir`) and Leaf workspace env vars.
   */
  readonly workspaceRoots?: readonly string[];
  readonly db?: DatabaseSync | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Optional already-read disk body (avoids duplicate async file read in fixed-mode verification). */
  readonly prefetchedDiskBody?: string | null;
}

/**
 * Collects canonical workspace root directories for resolving relative `deliverables/...` paths
 * from explicit roots, root `actors.work_dir` rows (active first), and
 * standard Leaf workspace environment variables. Never falls back to `process.cwd()`.
 */
export function collectDeliverableWorkspaceRoots(
  db: DatabaseSync | null | undefined,
  opts: DeliverableWorkspaceRootsOptions = {},
): string[] {
  const candidates: string[] = [];
  if (opts.extraRoots) {
    for (const r of opts.extraRoots) {
      if (typeof r === 'string' && r.trim()) candidates.push(r.trim());
    }
  }
  if (db) {
    try {
      const reports = databaseReportWorkspace(db, opts.env);
      if (reports) candidates.push(reports);
      const discovery = activeDiscoveryProject(db, opts.env);
      if (discovery?.selected) candidates.push(discovery.selected);
      const rows = db
        .prepare(
          `SELECT DISTINCT work_dir
           FROM actors
           WHERE kind = 'root'
             AND work_dir IS NOT NULL
             AND trim(work_dir) != ''
           ORDER BY
             CASE WHEN status NOT IN ('closed', 'killed', 'exited') THEN 0 ELSE 1 END ASC,
             updated_at DESC
           LIMIT 32`,
        )
        .all() as Array<{ work_dir: string }>;
      for (const row of rows) {
        const w = row.work_dir.trim();
        if (w && path.isAbsolute(w)) candidates.push(w);
      }
    } catch {
      // Ignore if actors table is unavailable
    }
  }
  return collectEnvDeliverableRoots({
    extraRoots: candidates,
    env: opts.env,
    includeHostDefaults: true,
  });
}

function getDeliverableMode(filePath: string): 'html' | 'text' | null {
  const base = filePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? filePath;
  const ext = path.posix.extname(base).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown' || ext === '.txt') return 'text';
  return null;
}

export function excerptMatchesQuery(excerpt: string, query: string): boolean {
  if (!excerpt) return false;
  const lowerExcerpt = excerpt.toLowerCase();
  const tokens = extractSnippetTerms(query, MAX_SEARCH_TOKENS);
  if (tokens.length === 0) return true;
  for (const tok of tokens) {
    if (lowerExcerpt.includes(tok.toLowerCase())) return true;
  }
  return false;
}

export function isReadableLocalDeliverableSnippetPath(filePath: string): boolean {
  if (!filePath) return false;
  const isWinDrive = WINDOWS_DRIVE_PATH_RE.test(filePath);
  if (!isWinDrive && HOST_PREFIX_RE.test(filePath)) return false;
  if (!isWinDrive && !path.isAbsolute(filePath) && !isRelativeDeliverablePath(filePath)) return false;
  if (isSensitiveFilePath(filePath).blocked || VIRTUAL_FS_PREFIX_RE.test(filePath)) return false;
  return getDeliverableMode(filePath) !== null;
}

export function readBoundedDeliverableSnippetBody(
  filePath: string,
  opts?: DeliverableSnippetReadOptions,
): string | null {
  if (!isReadableLocalDeliverableSnippetPath(filePath)) return null;
  const mode = getDeliverableMode(filePath);
  if (!mode) return null;
  let fd = -1;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    const realMode = getDeliverableMode(realPath);
    if (!realMode) return null;
    const openFlags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    fd = fs.openSync(realPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const maxBytes = realMode === 'html' ? MAX_HTML_SNIPPET_READ_BYTES : MAX_TEXT_SNIPPET_READ_BYTES;
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const n = fs.readSync(fd, buf, offset, maxBytes - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset === 0) return '';
    const raw = buf.subarray(0, offset).toString('utf8');
    if (realMode === 'html' && opts?.visibleHtmlOnly) return redactSecrets(stripHtmlTagsAndDecode(raw));
    const clean =
      realMode === 'html'
        ? extractCleanHtmlText(raw)
        : raw.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return redactSecrets(clean).slice(0, MAX_SNIPPET_BODY_BYTES);
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export async function readBoundedDeliverableSnippetBodyAsync(
  filePath: string,
  opts?: DeliverableSnippetReadOptions,
): Promise<string | null> {
  if (opts?.signal?.aborted) return null;
  if (!isReadableLocalDeliverableSnippetPath(filePath)) return null;
  const mode = getDeliverableMode(filePath);
  if (!mode) return null;
  let handle: fsp.FileHandle | null = null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    if (opts?.signal?.aborted) return null;
    const realMode = getDeliverableMode(realPath);
    if (!realMode) return null;
    const openFlags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    handle = await fsp.open(realPath, openFlags);
    if (opts?.signal?.aborted) return null;
    const st = await handle.stat();
    if (!st.isFile() || opts?.signal?.aborted) return null;
    const maxBytes = realMode === 'html' ? MAX_HTML_SNIPPET_READ_BYTES : MAX_TEXT_SNIPPET_READ_BYTES;
    const targetBytes = Math.min(maxBytes, Math.max(0, st.size));
    if (targetBytes === 0) return '';
    const buf = Buffer.allocUnsafe(targetBytes);
    let offset = 0;
    while (offset < targetBytes) {
      if (opts?.signal?.aborted) return null;
      const { bytesRead } = await handle.read(buf, offset, targetBytes - offset, null);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset === 0) return '';
    const raw = buf.subarray(0, offset).toString('utf8');
    if (realMode === 'html' && opts?.visibleHtmlOnly) return redactSecrets(stripHtmlTagsAndDecode(raw));
    const clean =
      realMode === 'html'
        ? extractCleanHtmlText(raw)
        : raw.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return redactSecrets(clean).slice(0, MAX_SNIPPET_BODY_BYTES);
  } catch {
    return null;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
}

// The snippet window may cut either delimiter, including the first '['.
// Prefer the alias and keep the ellipses around the remaining text.
export function cleanDeliverableRefs(snippet: string): string {
  return snippet.replace(
    /^…[^\[\]\n|]*\.(?:html?|md|markdown|txt)\|([^\[\]\n]*?)(?:\]\]|\]?(?=…?$))/i,
    '…$1',
  ).replace(
    /(^…!?\[{0,2}|!?\[{1,2})(deliverables\/[^\[\]\n|…]*)(?:\|([^\[\]\n]*?))?(?:\]\]|\]?(?=…?$))/gi,
    (_, opening: string, target: string, alias?: string) => {
      const label = alias?.trim() || target.split('/').pop()?.trim() || '';
      return (opening.startsWith('…') ? '…' : '') + label;
    },
  );
}

export function buildDeliverableSnippet(
  excerpt: string | null | undefined,
  filePath: string,
  query: string,
  fallbackText = '',
  opts?: DeliverableSnippetReadOptions,
): string {
  let text = typeof excerpt === 'string' ? redactSecrets(excerpt).trim() : '';
  // Older, already flattened HTML excerpts can still contain both headings
  // and control labels. Refresh those from the authorized source when possible.
  const repeated = getDeliverableMode(filePath) === 'html' && /^(.{2,160}?) \1(?: |$)/u.exec(text);
  if (repeated) text = text.slice(repeated[1]!.length + 1);
  if (repeated || !text || !excerptMatchesQuery(text, query)) {
    const diskBody =
      opts?.prefetchedDiskBody !== undefined
        ? (opts.prefetchedDiskBody ? redactSecrets(opts.prefetchedDiskBody) : opts.prefetchedDiskBody)
        : readBoundedDeliverableSnippetBody(filePath, opts);
    if (diskBody && (repeated || !text || excerptMatchesQuery(diskBody, query))) text = diskBody;
  }
  return redactSecrets(cleanDeliverableRefs(text ? makeSnippet(text, query) : fallbackText));
}

export async function buildDeliverableSnippetAsync(
  excerpt: string | null | undefined,
  filePath: string,
  query: string,
  fallbackText = '',
  opts?: DeliverableSnippetReadOptions,
): Promise<string> {
  let text = typeof excerpt === 'string' ? redactSecrets(excerpt).trim() : '';
  const repeated = getDeliverableMode(filePath) === 'html' && /^(.{2,160}?) \1(?: |$)/u.exec(text);
  if (repeated) text = text.slice(repeated[1]!.length + 1);
  if ((repeated || !text || !excerptMatchesQuery(text, query)) && !opts?.signal?.aborted) {
    const diskBody =
      opts?.prefetchedDiskBody !== undefined
        ? (opts.prefetchedDiskBody ? redactSecrets(opts.prefetchedDiskBody) : opts.prefetchedDiskBody)
        : await readBoundedDeliverableSnippetBodyAsync(filePath, opts);
    if (diskBody && (repeated || !text || excerptMatchesQuery(diskBody, query))) text = diskBody;
  }
  return redactSecrets(cleanDeliverableRefs(text ? makeSnippet(text, query) : fallbackText));
}

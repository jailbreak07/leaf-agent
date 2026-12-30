import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { UploadSecurityError } from '../../../../platform/src/index.ts';
import { checkSecretRelativePath, isBinaryDownloadFilename, isWithinRoot, maskSecretText } from '../paths.ts';
import { decodeFileText, isBinaryBuffer, utf16Bom } from '../text.ts';
import { type WireDirectoryEntry, type WorkFileResolveOptions } from '../types.ts';

export type DeliverableReadErr = { ok: false; status: number; code: string; error: string };

export type DirectoryPageOptions = { offset?: number; limit?: number };

export interface DeliverableRawReadOptions extends WorkFileResolveOptions {
  /** When true, HTML deliverables are exported self-contained offline (base CSS + inlined `/artifact-libs/chart.umd.js`). */
  offlineHtmlExport?: boolean;
  /** Optional override for bundled `/artifact-libs/chart.umd.js` source (primarily for deterministic tests). */
  chartJsContent?: string | null;
  /** Optional override directory containing bundled gateway artifact assets. */
  assetDir?: string;
}

export function mapSafeDeliverableError(
  err: unknown,
  askedPath: string,
  opts?: { sizeError?: string; sizeStatus?: number; sizeCode?: string; notRegularError?: string; notFoundError?: string },
): DeliverableReadErr {
  if (err instanceof UploadSecurityError) {
    if (err.code === 'NOT_FOUND') return { ok: false, status: 404, code: 'not_found', error: opts?.notFoundError ?? `no file ${askedPath}` };
    if (err.code === 'FILE_TOO_LARGE') return { ok: false, status: opts?.sizeStatus ?? 400, code: opts?.sizeCode ?? 'refused', error: opts?.sizeError ?? `${askedPath} exceeds maximum size` };
    if (err.code === 'NOT_REGULAR_FILE') return { ok: false, status: 400, code: 'refused', error: opts?.notRegularError ?? `${askedPath} is not a regular file` };
    return { ok: false, status: 403, code: 'forbidden', error: err.message };
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EACCES' || code === 'EPERM'
    ? { ok: false, status: 403, code: 'forbidden', error: 'Permission denied' }
    : { ok: false, status: 404, code: 'not_found', error: opts?.notFoundError ?? `no file ${askedPath}` };
}

export function buildEffectiveAllowRoots(opts: WorkFileResolveOptions, matchedRoot: string): string[] {
  const roots = new Set<string>([matchedRoot, ...opts.roots]);
  if (opts.aliases) {
    for (const target of Object.values(opts.aliases)) {
      try {
        if (isWithinRoot(fs.realpathSync(target), matchedRoot)) roots.add(path.resolve(target));
      } catch { /* ignore */ }
    }
  }
  return [...roots];
}

const DIR_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store']);

export function listDirectoryEntries(realDirPath: string, askedPath: string, opts: DirectoryPageOptions) {
  const basePath = askedPath.replace(/\/+$/, '');
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(realDirPath, { withFileTypes: true }); } catch { dirents = []; }
  const visible = dirents.filter(d => (d.isDirectory() || d.isFile()) && !DIR_SKIP_NAMES.has(d.name) && !checkSecretRelativePath(d.name));
  visible.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
    || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : Number(a.name > b.name)));
  const entries = visible.slice(offset, offset + limit).map((d): WireDirectoryEntry => {
    const isDir = d.isDirectory();
    let size: number | undefined;
    if (!isDir) { try { size = fs.statSync(path.join(realDirPath, d.name)).size; } catch { /* ignore */ } }
    return { name: d.name, path: basePath ? `${basePath}/${d.name}` : d.name, kind: isDir ? 'directory' : 'file', ...(size !== undefined ? { size } : {}) };
  });
  return { entries, size: visible.length, total: visible.length, truncated: offset + entries.length < visible.length };
}

export function isStreamingMediaMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return base.startsWith('video/') || base.startsWith('audio/');
}

export function isStreamingDeliverableMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return isStreamingMediaMime(base) || base === 'application/pdf';
}

// Unmapped extensions (including logs, YAML, patches and TypeScript) default to octet-stream.
export function isBinaryAsset(mime: string, filePath: string, source: Buffer | number): boolean {
  if (isBinaryDownloadFilename(filePath)) return true;
  if (mime === 'application/octet-stream') {
    if (/\.(?:log|ya?ml|[cm]?tsx?|patch|diff|jsonl|ndjson|toml|ini|conf|mdx)$/i.test(filePath)) return false;
    if (Buffer.isBuffer(source)) return isBinaryBuffer(source) || (!utf16Bom(source) && !isUtf8(source));
    const sample = Buffer.alloc(8192);
    const length = fs.readSync(source, sample, 0, sample.length, 0);
    const prefix = sample.subarray(0, length);
    if (isBinaryBuffer(prefix)) return true;
    if (utf16Bom(prefix)) return false;
    // Allow an incomplete UTF-8 character at the end of the stream sample.
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: true });
      return false;
    } catch {
      return true;
    }
  }
  return mime === 'application/pdf' || (mime !== 'image/svg+xml' && /^(image|audio|video|font)\//.test(mime));
}

export function maskAsset(buffer: Buffer, mime: string, filePath: string) {
  if (isBinaryAsset(mime, filePath, buffer)) return { buffer, mime };
  const ext = path.extname(filePath).toLowerCase();
  if (mime === 'application/octet-stream' && ext !== '.bin' && ext !== '.wasm') {
    mime = 'text/plain; charset=utf-8';
  }
  const { text, charset } = decodeFileText(buffer);
  const masked = maskSecretText(text);
  // Redaction emits UTF-8. Otherwise preserve the exact source bytes, including BOM.
  if (masked !== text) return { buffer: Buffer.from(masked), mime };
  if (charset !== 'utf-8') mime = mime.replace('; charset=utf-8', charset ? `; charset=${charset}` : '');
  return { buffer, mime };
}

import {
  ACTIVE_DELIVERABLE_EXTS,
  ACTIVE_DELIVERABLE_MIMES,
  ASSET_MIMES,
  BINARY_DOWNLOAD_COMPOUND_EXTS,
  BINARY_DOWNLOAD_SINGLE_EXTS,
  EVIDENCE_EXTS,
  HTML_EXTS,
  IMAGE_MIMES,
  MARKDOWN_EXTS,
  VIDEO_MIMES,
  type DeliverableFileMeta,
  type DeliverablePathNormOptions,
  type WireFileFormat,
  type WireFileRole,
  type WireKeptFile,
  type WorkFileResolveOptions,
} from '../../../store/src/index.ts';

export {
  ACTIVE_DELIVERABLE_EXTS,
  ACTIVE_DELIVERABLE_MIMES,
  ASSET_MIMES,
  BINARY_DOWNLOAD_COMPOUND_EXTS,
  BINARY_DOWNLOAD_SINGLE_EXTS,
  EVIDENCE_EXTS,
  HTML_EXTS,
  IMAGE_MIMES,
  MARKDOWN_EXTS,
  VIDEO_MIMES,
  type DeliverableFileMeta,
  type DeliverablePathNormOptions,
  type WireFileFormat,
  type WireFileRole,
  type WireKeptFile,
  type WorkFileResolveOptions,
};

export type DeliverableCapScope =
  | { kind: 'local' }
  | { kind: 'session'; id: string; role?: 'owner' | 'editor'; issuedAtMs?: number }
  | { kind: 'cred'; id: string };

export interface DeliverableCapOptions {
  scope?: DeliverableCapScope;
  /** Optional tenant shard suffix bound into v2 capability tokens. */
  shard?: string | null;
  /** Session token fingerprint (64-hex); derived into a session-bound cap scope. */
  sessionTokenId?: string;
  /** Injectable wall-clock timestamp in ms (defaults to Date.now()). */
  nowMs?: number;
  /** Cap token lifetime in ms (defaults to 10 minutes). */
  ttlMs?: number;
  /** Expiry quantization bucket in ms (defaults to 2m when nowMs/ttlMs omitted for ETag stability, 0 when explicit). */
  bucketMs?: number;
  /** Optional hard expiry ceiling in ms (e.g. session expiry). */
  maxExpiresAtMs?: number;
}

export interface WireDirectoryEntry { name: string; path: string; kind: 'file' | 'directory'; size?: number }

export interface WireWorkFile {
  path: string;
  name: string;
  kind: 'markdown' | 'text' | 'directory';
  text: string;
  entries?: WireDirectoryEntry[];
  total?: number;
  truncated?: boolean;
  size: number;
  hash: string;
  mtime: number;
}

export interface WireFileView extends WireKeptFile {
  message: string;
  from: string;
  at: number;
  target?: string;
  origin?: { message: string; agent: string; project?: string };
  assets?: { state: string; names: string[] };
  text?: string;
  entries?: WireDirectoryEntry[];
  total?: number;
  truncated?: boolean;
  dataUrl?: string;
  page?: string;
  raw?: string;
  v?: number;
  versions?: number;
  doc?: string;
  changed?: boolean;
  missing?: boolean;
}

export type SafePathResult =
  | { ok: true; realPath: string; root: string; name: string; candidatePath?: string }
  | { ok: false; status: number; code: string; error: string };

export type DeliverableBinaryStreamResult =
  | { ok: true; fd: number; size: number; mime: string; name: string; etag: string; realPath: string }
  | { ok: false; status: number; code: string; error: string };

export const WORK_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const DELIVERABLE_RAW_MAX_BYTES = 16 * 1024 * 1024;
export const DELIVERABLE_BINARY_STREAM_MAX_BYTES = 256 * 1024 * 1024;

export const MAX_DELIVERABLE_PAGE_ASSET_DEPTH = 4;
export const DELIVERABLE_PAGE_ASSET_ALLOWED_EXTS = new Set([
  '.css', '.js', '.mjs', '.map',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.bmp',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp4', '.webm', '.mp3', '.wav', '.ogg', '.m4a', '.mov', '.vtt',
  '.json', '.csv', '.tsv', '.pdf', '.wasm', '.webmanifest',
  '.html', '.htm',
  '.bin',
  ...BINARY_DOWNLOAD_SINGLE_EXTS,
]);
export const DELIVERABLE_PAGE_ASSET_BLOCKED_SEGMENTS = new Set([
  'node_modules', '__pycache__', '.git', '.github', '.worktrees', '.leaf',
]);
export const DELIVERABLE_PAGE_ASSET_BLOCKED_BASENAMES = new Set([
  'package.json', 'package-lock.json', 'tsconfig.json', 'settings.json', 'plugins.json', 'composer.json',
]);

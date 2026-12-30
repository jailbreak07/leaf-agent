import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isBackupReportPath,
  isRelativeDeliverablePath,
  isWindowsPathLike,
  stripWindowsLongPathPrefix,
} from '../../../platform/src/index.ts';

export interface ExportOptions {
  env?: NodeJS.ProcessEnv;
  includeAttachments?: boolean;
  historicalWorkFileRoots?: readonly string[];
  uploadsDir?: string;
  attachmentsDir?: string;
  tracesDir?: string;
  onIncomplete?: () => void;
  /** Include imported Claude Code / Codex history. Omitted by default. */
  includeCliHistory?: boolean;
}

export interface UploadRef {
  url: string;
  lookupUrl?: string;
  source?: string;
  legacyDiskName?: string;
  name?: string;
  sha256?: string;
}

export interface BackupReportScope {
  readonly issueIds: ReadonlySet<string>;
  readonly nonIssuePaths: ReadonlySet<string>;
  readonly nonIssueDirs: ReadonlySet<string>;
}

// An absolute path is a reference, never a file to open. Export knows the
// source workspaces. Old v3 imports can only verify the packaged suffix.
export type MatchReport = (root: string, relative: string) => boolean;

export const EMBEDDED_DELIVERABLE_RE = /!?\[\[([^\]\n|#?]+)((?:[?#|][^\]\n]*)?)\]\]/g;
export const EMBEDDED_DELIVERABLE_FIELDS = new Set([
  'text',
  'body',
  'content',
  'summary',
  'result',
  'content_excerpt',
  'title',
]);
export const MAX_ATTACHMENTS = 100_000;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export function hasEmbeddedDeliverablePrefix(value: string): boolean {
  return value.includes('[[') && value.includes('deliverables');
}

function stripExtendedSlashPrefix(slashPath: string): string {
  return slashPath
    .replace(/^\/\/[?.]\/UNC\//i, '//')
    .replace(/^\/\/[?.]\//, '');
}

/**
 * Normalizes a workspace root path for cross-platform report-relocation matching
 * across Windows drive letters (`C:\...`, `c:/...`), UNC shares (`\\server\share\...`),
 * extended-length prefixes (`\\?\C:\...`, `\\?\UNC\...`), and case-insensitive NTFS.
 */
export function normalizeWorkspaceRootKey(
  raw: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const winLike = platform === 'win32' || isWindowsPathLike(trimmed);
  const slash = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(trimmed).replaceAll('\\', '/'));
  const normalized = slash === '/' ? '/' : slash.replace(/\/+$/, '');
  return winLike || platform === 'darwin' ? normalized.toLowerCase() : normalized;
}

export function samePlatformPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const cleanA = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(a).replaceAll('\\', '/'));
  const cleanB = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(b).replaceAll('\\', '/'));
  if (platform === 'win32' || platform === 'darwin') {
    return cleanA.toLowerCase() === cleanB.toLowerCase();
  }
  return cleanA === cleanB;
}

export function resolveRealDirectoryOrNull(dirPath: string): string | null {
  if (!dirPath) return null;
  try {
    const real = fs.realpathSync(dirPath);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function portableCollisionKey(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

export function relativeReport(
  raw: string,
  matches?: MatchReport,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const file = stripExtendedSlashPrefix(stripWindowsLongPathPrefix(raw.trim()).replaceAll('\\', '/'));
  if (isRelativeDeliverablePath(file)) return file;
  if (!matches || !/^(?:[a-z]:)?\//i.test(file) || /(?:^|\/)\.\.?(?:\/|$)|[\x00-\x1f]/.test(file)) return;
  const caseInsensitive = platform === 'win32' || platform === 'darwin' || isWindowsPathLike(raw);
  const haystack = caseInsensitive ? file.toLowerCase() : file;
  const pos = haystack.lastIndexOf('/deliverables/');
  if (pos < 0) return;
  const relative = `deliverables/${file.slice(pos + '/deliverables/'.length)}`;
  const rawRoot = file.slice(0, pos);
  if (isRelativeDeliverablePath(relative) && matches(rawRoot, relative)) return relative;
}

export function remapReportText(text: string, renamed: ReadonlyMap<string, string>, matches?: MatchReport): string {
  if (!hasEmbeddedDeliverablePrefix(text)) return text;
  return text.replace(EMBEDDED_DELIVERABLE_RE, (match, target: string, suffix: string) => {
    const file = relativeReport(target, matches);
    if (!file) return match;
    return (match.startsWith('!') ? '![[' : '[[') + (renamed.get(file) ?? file) + suffix + ']]';
  });
}

function isValidBackupRenameCandidate(candidate: string, requireReportExt: boolean): boolean {
  if (Buffer.byteLength(path.posix.basename(candidate)) > 255) return false;
  if (requireReportExt) return isBackupReportPath(candidate);
  return (
    isRelativeDeliverablePath(candidate) &&
    !/[\\:*?"<>|\x00-\x1f\x7f]/.test(candidate) &&
    candidate
      .split('/')
      .every(
        (s) =>
          !s.startsWith('.') &&
          !/[. ]$/.test(s) &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s),
      )
  );
}

// A restore merges every report into one tree. Keep directories intact (reset
// may leave them behind), canonicalize case-colliding directory segments, and
// disambiguate case-colliding or directory-colliding files portably across OSes.
// Reserve all first-claimant names before assigning `-1`, `-2`, ... suffixes.
export function backupReportRenames(paths: Iterable<string>, directories?: ReadonlySet<string>): Map<string, string> {
  const files = new Set(paths);
  const sorted = [...files].sort();
  const dirCanonicalByLower = new Map<string, string>();
  const registerDirChain = (dirPath: string) => {
    const parts = dirPath.split('/');
    let cur = '';
    for (const seg of parts) {
      cur = cur ? `${cur}/${seg}` : seg;
      const lower = portableCollisionKey(cur);
      if (!dirCanonicalByLower.has(lower)) {
        dirCanonicalByLower.set(lower, cur);
      }
    }
  };
  if (directories) {
    for (const d of [...directories].sort()) registerDirChain(d);
  }
  for (const file of sorted) {
    const slashIdx = file.lastIndexOf('/');
    if (slashIdx > 0) registerDirChain(file.slice(0, slashIdx));
  }

  const canonicalizeDirPrefix = (filePath: string): string => {
    const parts = filePath.split('/');
    if (parts.length <= 1) return filePath;
    let curLower = '';
    const outParts: string[] = [];
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      curLower = curLower
        ? `${curLower}/${portableCollisionKey(seg)}`
        : portableCollisionKey(seg);
      const canon = dirCanonicalByLower.get(curLower);
      outParts.push(canon ? canon.slice(canon.lastIndexOf('/') + 1) : seg);
    }
    outParts.push(parts[parts.length - 1]!);
    return outParts.join('/');
  };

  const isDirectory = (candidate: string) => dirCanonicalByLower.has(portableCollisionKey(candidate));
  const claimedLower = new Set<string>();
  const needsSuffixRename: string[] = [];
  const renamed = new Map<string, string>();

  for (const file of sorted) {
    const canonFile = canonicalizeDirPrefix(file);
    const lower = portableCollisionKey(canonFile);
    if (!isDirectory(canonFile) && !claimedLower.has(lower)) {
      claimedLower.add(lower);
      if (canonFile !== file) {
        renamed.set(file, canonFile);
      }
    } else {
      needsSuffixRename.push(file);
    }
  }

  for (const file of needsSuffixRename) {
    const canonFile = canonicalizeDirPrefix(file);
    const requireReportExt = isBackupReportPath(file);
    const ext = path.posix.extname(canonFile);
    const stem = ext ? canonFile.slice(0, -ext.length) : canonFile;
    for (let n = 1; ; n++) {
      let candidate = stem + '-' + n + ext;
      // A valid source component can already fill the filesystem name limit.
      if (!isValidBackupRenameCandidate(candidate, requireReportExt)) {
        const digest = createHash('sha256').update(file).digest('hex').slice(0, 16);
        const fallbackExt =
          requireReportExt || (/^\.[A-Za-z0-9_-]+$/.test(ext) && Buffer.byteLength(ext) <= 64) ? ext : '';
        candidate = path.posix.join(path.posix.dirname(canonFile), digest + '-' + n + fallbackExt);
        if (!isValidBackupRenameCandidate(candidate, requireReportExt)) {
          throw new Error('Invalid workspace backup report name');
        }
      }
      const candLower = portableCollisionKey(candidate);
      if (claimedLower.has(candLower) || isDirectory(candidate)) continue;
      claimedLower.add(candLower);
      renamed.set(file, candidate);
      break;
    }
  }
  return renamed;
}

export function remapBackupReportPaths(
  key: string,
  row: Record<string, unknown>,
  renamed: ReadonlyMap<string, string>,
  matches?: MatchReport,
): void {
  if (!renamed.size && !matches) return;
  if (key === 'reportFiles' && typeof row.path === 'string') {
    row.path = renamed.get(row.path) ?? renamed.get(row.path.replaceAll('\\', '/')) ?? row.path;
    return;
  }
  if (key === 'deliverables' && typeof row.file_path === 'string') {
    const relative = relativeReport(row.file_path, matches);
    const file = relative && (renamed.get(relative) ?? relative);
    if (file && file !== row.file_path) {
      row.file_path = file;
      row.file_name = path.posix.basename(file);
    }
  }
  for (const field of EMBEDDED_DELIVERABLE_FIELDS) {
    const text = row[field];
    if (typeof text === 'string') row[field] = remapReportText(text, renamed, matches);
  }
}

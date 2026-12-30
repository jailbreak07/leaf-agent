import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveFilePath } from '../../../../platform/src/index.ts';
import { normalizePathKey, stripUtf8Bom } from '../platform-paths.ts';
import { mapScanBatch } from '../scan-batch.ts';
import { pushWarning } from './redaction.ts';
import {
  HEAD_PEEK_BYTES,
  MAX_FILE_SCAN_BYTES,
  MAX_FILES_PER_SOURCE,
  MAX_IMAGE_LINE_BYTES,
  MAX_LINE_BYTES,
  MAX_WALK_DEPTH,
  READ_CHUNK_BYTES,
  type CandidateFile,
  type HistoryRead,
} from './types.ts';

const IMAGE_LINE_MARKER_RE = /"(?:type|media_type|image_url)"\s*:\s*"(?:image|input_image|image_url|image\/)/i;

export function isPathContained(realTarget: string, realRoot: string, platform: NodeJS.Platform): boolean {
  // Both paths are already realpaths. Keep containment strict on case-sensitive volumes.
  const normRoot = platform === 'win32' ? normalizePathKey(realRoot, platform) : realRoot;
  const normTarget = platform === 'win32' ? normalizePathKey(realTarget, platform) : realTarget;
  if (normTarget === normRoot) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

export function isBlockedTakeoverPath(
  realTarget: string,
  allowedRealRoot: string,
  homeDir: string,
): boolean {
  const verdict = isSensitiveFilePath(realTarget, {
    homeDir,
    workFileRoots: [allowedRealRoot],
  });
  if (!verdict.blocked) return false;
  // Allow only the two explicit non-credential hidden entries whitelisted by takeover scan:
  //   1. Project-root `.cursorrules`
  //   2. Antigravity `<id>/.system_generated/logs/transcript.jsonl`
  const base = path.basename(realTarget);
  if (base === '.cursorrules' && verdict.reason === 'hidden dotfile (.cursorrules)') {
    return false;
  }
  if (
    base === 'transcript.jsonl' &&
    verdict.reason === 'hidden path inside work root (.system_generated)'
  ) {
    return false;
  }
  return true;
}

export function resolveSafeFileWithinRoot(
  filePath: string,
  allowedRealRoot: string,
  homeDir: string,
  platform: NodeJS.Platform,
  warnings: string[],
): { realPath: string; stat: fs.Stats } | null {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      pushWarning(warnings, 'Skipped symlink in scan root');
      return null;
    }
    if (!lstat.isFile()) return null;
    const realPath = fs.realpathSync(filePath);
    if (!isPathContained(realPath, allowedRealRoot, platform)) {
      pushWarning(warnings, `Skipped symlink escaping allowed root: ${path.basename(filePath)}`);
      return null;
    }
    if (isBlockedTakeoverPath(realPath, allowedRealRoot, homeDir)) {
      pushWarning(warnings, `Skipped protected credential path: ${path.basename(filePath)}`);
      return null;
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) return null;
    return { realPath, stat };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      pushWarning(warnings, `Permission denied reading ${path.basename(filePath)}`);
    }
    return null;
  }
}

export async function walkAllowedFiles(
  rootDir: string,
  opts: HistoryRead & {
    acceptFile: (relPosix: string, basename: string) => boolean;
    isCodex?: boolean;
  },
): Promise<{ files: CandidateFile[]; skipped: number }> {
  const files: CandidateFile[] = [];
  let skipped = 0;
  const codex =
    opts.isCodex ??
    (path.basename(rootDir) === 'sessions' && path.basename(path.dirname(rootDir)) === '.codex');
  const dirs = [rootDir];
  // Do not resolve symlinks even to check containment. The target could
  // itself be a protected path. Batch stats and yield between directory reads.
  for (const dir of dirs) {
    opts.signal?.throwIfAborted();
    let entries: fs.Dirent[];
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory()) continue;
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        pushWarning(opts.warnings, `Cannot list ${dir}`);
        skipped++;
      }
      continue;
    }
    const candidates: string[] = [];
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      const rel = path.relative(rootDir, file).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        pushWarning(opts.warnings, 'Skipped symlink in history directory');
        skipped++;
      } else if (entry.isDirectory()) {
        if (rel.split('/').length > MAX_WALK_DEPTH) continue;
        if (entry.name.startsWith('.') && entry.name !== '.system_generated') continue;
        if (codex && /^\d{4}(?:\/\d{2}){0,2}$/.test(rel)) {
          const [y, m, d] = rel.split('/').map(Number);
          const end = d ? Date.UTC(y!, m! - 1, d + 1) : m ? Date.UTC(y!, m, 1) : Date.UTC(y! + 1, 0, 1);
          if (end + 86400000 < opts.cutoffMs) continue;
        }
        dirs.push(file);
      } else if (
        entry.isFile() &&
        opts.acceptFile(rel, entry.name) &&
        !isBlockedTakeoverPath(file, rootDir, opts.homeDir)
      ) {
        candidates.push(file);
      }
    }
    await mapScanBatch(candidates, 12, async (filePath) => {
      opts.signal?.throwIfAborted();
      try {
        const stat = await fs.promises.lstat(filePath);
        if (stat.isFile() && stat.mtimeMs >= opts.cutoffMs) {
          files.push({ filePath, realPath: filePath, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      } catch {
        pushWarning(opts.warnings, `Cannot inspect history in ${dir}`);
        skipped++;
      }
    });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.realPath.localeCompare(b.realPath));
  if (files.length > MAX_FILES_PER_SOURCE) {
    skipped += files.length - MAX_FILES_PER_SOURCE;
    files.length = MAX_FILES_PER_SOURCE;
  }
  return { files, skipped };
}

export async function readBoundedJsonlLines(
  filePath: string,
  fileSize: number,
  onLine: (line: string) => void,
  warnings: string[],
  signal?: AbortSignal,
): Promise<{ oversizedLines: number; binarySkipped: boolean }> {
  let fd: fs.promises.FileHandle;
  try {
    fd = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      pushWarning(warnings, `Permission denied opening history log`);
    }
    return { oversizedLines: 0, binarySkipped: false };
  }

  let oversizedLines = 0;
  let binarySkipped = false;

  const streamRange = async (
    startOffset: number,
    endOffset: number,
    skipFirstPartial: boolean,
    dropTrailingPartial = false,
  ): Promise<void> => {
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let offset = startOffset;
    let lineChunks: Buffer[] = [];
    let lineBytes = 0;
    let droppingLine = skipFirstPartial;
    let linePrefix = '';
    let imageMarkedLine = false;
    let checkedBinary = startOffset > 0;

    while (offset < endOffset) {
      signal?.throwIfAborted();
      const toRead = Math.min(READ_CHUNK_BYTES, endOffset - offset);
      const { bytesRead } = await fd.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      if (!checkedBinary) {
        checkedBinary = true;
        if (buf.subarray(0, Math.min(bytesRead, 4096)).includes(0)) {
          binarySkipped = true;
          return;
        }
      }

      let cursor = 0;
      while (cursor < bytesRead) {
        const nlIdx = buf.indexOf(0x0a, cursor);
        const segEnd = nlIdx !== -1 && nlIdx < bytesRead ? nlIdx : bytesRead;
        const hasNewline = nlIdx !== -1 && nlIdx < bytesRead;
        const segLen = segEnd - cursor;

        if (!droppingLine && segLen > 0) {
          if (!imageMarkedLine && linePrefix.length < MAX_LINE_BYTES) {
            const prefixBytes = Math.min(segLen, MAX_LINE_BYTES - Buffer.byteLength(linePrefix, 'utf8'));
            if (prefixBytes > 0) linePrefix += buf.subarray(cursor, cursor + prefixBytes).toString('utf8');
            imageMarkedLine = IMAGE_LINE_MARKER_RE.test(linePrefix);
          }
          const maxLineBytes = imageMarkedLine ? MAX_IMAGE_LINE_BYTES : MAX_LINE_BYTES;
          if (lineBytes + segLen > maxLineBytes) {
            droppingLine = true;
            lineChunks = [];
            lineBytes = 0;
            oversizedLines += 1;
          } else {
            lineChunks.push(Buffer.from(buf.subarray(cursor, segEnd)));
            lineBytes += segLen;
          }
        }

        if (hasNewline) {
          if (!droppingLine && lineBytes > 0) {
            const rawLine = stripUtf8Bom(Buffer.concat(lineChunks, lineBytes).toString('utf8')).trim();
            if (rawLine) onLine(rawLine);
          }
          lineChunks = [];
          lineBytes = 0;
          droppingLine = false;
          linePrefix = '';
          imageMarkedLine = false;
          cursor = segEnd + 1;
        } else {
          cursor = bytesRead;
        }
      }
    }

    if (!droppingLine && !dropTrailingPartial && lineBytes > 0) {
      const rawLine = stripUtf8Bom(Buffer.concat(lineChunks, lineBytes).toString('utf8')).trim();
      if (rawLine) onLine(rawLine);
    }
  };

  try {
    if (fileSize > MAX_FILE_SCAN_BYTES) {
      pushWarning(warnings, 'Tail-sampled large log');
      await streamRange(0, HEAD_PEEK_BYTES, false, true);
      if (!binarySkipped) {
        await streamRange(Math.max(HEAD_PEEK_BYTES, fileSize - MAX_FILE_SCAN_BYTES), fileSize, true);
      }
    } else {
      await streamRange(0, fileSize, false);
    }
  } catch {
    signal?.throwIfAborted();
    pushWarning(warnings, 'Failed reading history log');
  } finally {
    try {
      await fd.close();
    } catch {
      // ignore close failure
    }
  }

  if (oversizedLines > 0) {
    pushWarning(warnings, `Skipped ${oversizedLines} oversized JSONL line(s)`);
  }
  return { oversizedLines, binarySkipped };
}

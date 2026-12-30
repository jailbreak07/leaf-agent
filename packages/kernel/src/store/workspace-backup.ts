import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isBackupReportPath, portableUploadKey, sniffImageMagicMime } from '../../../platform/src/index.ts';
import { backupReportRenames, remapBackupReportPaths } from '../../../store/src/index.ts';
import { ABANDONED_RESTORE_SPOOL_SENTINEL, canonicalizeExistingRootPrefix } from './workspace-staging.ts';

export interface WorkspaceRestore {
  workspace: string;
  token: string;
  uploadsDir?: string;
  attachmentsDir?: string;
}

export type BackupRow = Record<string, unknown>;
const tables = ['issues', 'closeEvents', 'dependencies', 'inbox', 'messages'];
// Spend/accounting arrays and retired `memories` payloads are optional. Current
// exporters omit `memories` (pinned notes live in `messages`), while older v1-v3
// backups containing `memories` still parse cleanly and upgrade into `messages_meta`.
const arrays = new Set([
  ...tables,
  'memories',
  'actors',
  'deletedRequestMax',
  'ownerRequests',
  'ownerIssueState',
  'deliverables',
  'attachments',
  'reportFiles',
  'apiSpend',
  'providerSpendAccounting',
  'actorSpendTombstones',
]);
const maxRecord = 36 * 1024 * 1024;

export function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid workspace backup');
}

export function restoreDir({ workspace, token }: WorkspaceRestore) {
  check(typeof token === 'string' && /^[a-f0-9-]{36}$/.test(token));
  return path.join(canonicalizeExistingRootPrefix(path.dirname(path.resolve(workspace))), '.restore-' + token);
}

export function* records(dir: string): Generator<[string, BackupRow]> {
  const fd = fs.openSync(path.join(dir, 'records'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1);
    const buffer = Buffer.alloc(65536);
    const decoder = new TextDecoder('utf8', { fatal: true });
    let tail = '';
    for (;;) {
      const n = fs.readSync(fd, buffer);
      if (!n) break;
      const lines = (tail + decoder.decode(buffer.subarray(0, n), { stream: true })).split('\n');
      tail = lines.pop()!;
      check(tail.length < maxRecord);
      for (const line of lines) yield JSON.parse(line);
    }
    check(!tail && !decoder.decode());
  } finally { fs.closeSync(fd); }
}

const textUploadInBackup = /(?:^|[\s(<])(\/api\/(?:files|images|attachments)\/[^\s)>\]]+)(?=$|[\s)>\]])/gu;

function portableUploadCollisionKey(url: string): string {
  const parsed = portableUploadKey(url);
  return parsed
    ? `${parsed.kind}/${parsed.id.normalize('NFC').toLowerCase()}`
    : url.normalize('NFC').toLowerCase();
}

function disambiguateBackupUploadUrl(url: string, claimedLower: Set<string>): string {
  const lower = portableUploadCollisionKey(url);
  if (!claimedLower.has(lower)) {
    claimedLower.add(lower);
    return url;
  }
  const parsed = portableUploadKey(url);
  if (!parsed || parsed.kind === 'images') {
    claimedLower.add(lower);
    return url;
  }
  const ext = parsed.kind === 'attachments' ? path.posix.extname(parsed.id) : '';
  const stem = ext ? parsed.id.slice(0, -ext.length) : parsed.id;
  const maxIdLen = parsed.kind === 'files' ? 128 : 200;
  for (let n = 1; ; n++) {
    const suffix = `-${n}${ext}`;
    const trimmedStem =
      stem.length + suffix.length <= maxIdLen ? stem : stem.slice(0, Math.max(1, maxIdLen - suffix.length));
    const key = portableUploadKey(`/api/${parsed.kind}/${encodeURIComponent(trimmedStem + suffix)}`);
    check(key);
    const candLower = portableUploadCollisionKey(key.url);
    if (claimedLower.has(candLower)) continue;
    claimedLower.add(candLower);
    return key.url;
  }
}

function remapBackupUploadUrls(key: string, row: BackupRow, uploadRenames: ReadonlyMap<string, string>): void {
  if (!uploadRenames.size) return;
  if (key === 'attachments') return;
  if (Array.isArray(row.attachmentUrls)) {
    row.attachmentUrls = row.attachmentUrls.map((u) => {
      if (typeof u !== 'string') return u;
      const canonical = portableUploadKey(u)?.url ?? u;
      return uploadRenames.get(canonical) ?? uploadRenames.get(u) ?? u;
    });
  }
  for (const fieldName of ['text', 'summary', 'content', 'body', 'result']) {
    const field = row[fieldName];
    if (typeof field !== 'string' || !field.includes('/api/')) continue;
    let pos = 0;
    let rewritten = '';
    for (const match of field.matchAll(textUploadInBackup)) {
      const rawUrl = match[1]!;
      const canonical = portableUploadKey(rawUrl)?.url ?? rawUrl;
      const mapped = uploadRenames.get(canonical) ?? uploadRenames.get(rawUrl);
      if (mapped && mapped !== rawUrl) {
        const end = match.index + match[0].length;
        rewritten += field.slice(pos, end - rawUrl.length) + mapped;
        pos = end;
      }
    }
    if (pos) row[fieldName] = rewritten + field.slice(pos);
  }
}

function isAmbiguousRestoreCommitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    /^(?:ETIMEDOUT|ECONNRESET|EPIPE|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE)$/i.test(code)
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|socket closed|disconnected|socket hang up|connection closed|broken pipe|ECONNRESET|EPIPE/i.test(
    msg,
  );
}

// Older v3 backups could keep absolute paths in metadata, name both a file
// and a directory at the same path or contain case-colliding names.
// Only those backups need a second pass over the private metadata spool.
// Numbered payloads and their order stay untouched.
async function repairReportPaths(
  dir: string, paths: Set<string>, uploadRenames: ReadonlyMap<string, string>, legacyPaths: boolean,
) {
  const renamed = backupReportRenames(paths);
  if (!renamed.size && !uploadRenames.size && !(legacyPaths && paths.size)) return;
  const fixed = path.join(dir, 'repaired');
  const fd = fs.openSync(fixed, 'wx', 0o600);
  try {
    let count = 0;
    for (const [key, row] of records(dir)) {
      if (++count % 256 === 0) await setImmediate();
      remapBackupReportPaths(key, row, renamed, (_, relative) => paths.has(relative));
      remapBackupUploadUrls(key, row, uploadRenames);
      fs.writeFileSync(fd, JSON.stringify([key, row]) + '\n');
    }
  } finally { fs.closeSync(fd); }
  fs.renameSync(fixed, path.join(dir, 'records'));
}

// The v1–v3 envelopes contain scalars and arrays of objects. Frame one object
// at a time, leaving JSON.parse to validate each record and the empty envelope.
// Never build an array of all messages or a string containing multiple uploads.
async function readBackup(input: AsyncIterable<Uint8Array>, visit: (key: string, row: BackupRow) => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const seen = new Set<string>();
  let header = '', part = '', key = '', depth = 0, quoted = false, skip = -1, first = true;
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    check(size <= 8 * 1024 ** 3);
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (const { index: i, 0: char } of text.matchAll(/["\\[\]{}]/g)) {
      if (i === skip) continue;
      if (quoted && char === '\\') { skip = i + 1; continue; }
      if (char === '"') { quoted = !quoted; continue; }
      if (quoted) continue;
      if (!key && char === '[') {
        header += part + text.slice(start, i + 1);
        key = /"([A-Za-z]+)"\s*:\s*\[$/.exec(header)?.[1] ?? '';
        check(arrays.has(key) && !seen.has(key));
        seen.add(key);
        first = true;
      } else if (key && depth === 0 && char === '{') {
        check((part + text.slice(start, i)).trim() === (first ? '' : ','));
        first = false;
        depth++;
        start = i;
        part = '';
        continue;
      } else if (key && depth === 0 && char === ']') {
        check(!(part + text.slice(start, i)).trim());
        header += ']';
        key = '';
      } else if (depth && char === '}' && --depth === 0) {
        const record = part + text.slice(start, i + 1);
        check(record.length <= maxRecord);
        visit(key, JSON.parse(record));
      } else {
        if (depth && char === '{') depth++;
        continue;
      }
      start = i + 1;
      part = '';
    }
    skip = skip === text.length ? 0 : -1;
    part += text.slice(start);
    check(part.length <= (depth ? maxRecord : 4096));
  }
  check(!quoted && !depth && !key);
  const info = JSON.parse(header + part + decoder.decode());
  check([1, 2, 3].includes(info.version) && typeof info.exportedAt === 'string'
    && Number.isFinite(Date.parse(info.exportedAt)) && tables.every(t => seen.has(t) && Array.isArray(info[t])));
  check(Object.keys(info).every(key => seen.has(key) || ['version','exportedAt','rootActor','deletedIssueMax','attachmentListTruncated','attachmentsComplete'].includes(key)));
  if (info.rootActor !== undefined) check(info.version === 3 && info.rootActor && typeof info.rootActor === 'object');
  if (info.version < 3) check(!seen.has('reportFiles') && !seen.has('actors'));
  if (info.version === 1) check(!seen.has('attachments'));
  if (info.version >= 2) check(seen.has('attachments') && typeof info.attachmentsComplete === 'boolean');
  if (info.version === 3) check(seen.has('deliverables') && seen.has('reportFiles'));
  return info;
}

export function uploadKey(url: unknown) {
  const key = portableUploadKey(url);
  check(key);
  return key;
}

// Only a random token crosses the kernel IPC boundary. All temporary file
// names are counters, never paths from the backup.
export async function stageWorkspaceBackup<T>(
  workspace: string,
  input: AsyncIterable<Uint8Array>,
  commit: (target: WorkspaceRestore, meta: { files: number; incomplete: boolean }) => Promise<T>,
) {
  const target = { workspace, token: randomUUID() };
  const dir = restoreDir(target);
  fs.mkdirSync(dir, { mode: 0o700 });
  let deferSpoolCleanupToKernel = false;
  try {
    const uploads = new Map<string, string>();
    const claimedUploadLower = new Set<string>();
    const uploadRenames = new Map<string, string>();
    const reportPaths = new Set<string>();
    let files = 0, omitted = false, unhashed = false, legacyPaths = false;
    const fd = fs.openSync(path.join(dir, 'records'), 'wx', 0o600);
    try {
      const info = await readBackup(input, (key, row) => {
        if (key === 'reportFiles' || key === 'attachments') {
          if (row.omitted) { omitted = true; return; }
          check(typeof row.base64 === 'string' && row.base64.length <= maxRecord);
          const bytes = Buffer.from(row.base64, 'base64');
          check(bytes.length === row.size && bytes.length <= 25 * 1024 ** 2 && bytes.toString('base64') === row.base64);
          const hash = createHash('sha256').update(bytes).digest('hex');
          if (row.sha256 === undefined) unhashed = true;
          else check(hash === row.sha256);
          if (key === 'reportFiles') {
            check(isBackupReportPath(row.path));
            reportPaths.add(row.path);
          } else {
            const { kind, id, url } = uploadKey(row.url);
            const mime = sniffImageMagicMime(bytes);
            if (kind !== 'files') check(mime && (kind !== 'images' || hash === id));
            check(typeof row.name === 'string');
            // Older exporters could include both raw and escaped spellings.
            // Compare verified bytes even for v2 records without a supplied hash.
            const previous = uploads.get(url);
            if (previous && previous !== hash) throw new Error('RESTORE_CONFLICT: conflicting attachment data');
            if (previous) return;
            uploads.set(url, hash);
            const finalUrl = uploadRenames.get(url) ?? disambiguateBackupUploadUrl(url, claimedUploadLower);
            if (finalUrl !== url) {
              uploadRenames.set(url, finalUrl);
            }
            row.url = finalUrl;
            row.mime = mime || 'application/octet-stream';
          }
          check(++files <= 200000);
          fs.writeFileSync(path.join(dir, String(files)), bytes, { flag: 'wx', mode: 0o600 });
          delete row.base64;
        } else if (!legacyPaths) {
          legacyPaths = Object.values(row).some(value =>
            typeof value === 'string' && /[\\/]deliverables[\\/]|deliverables\\/.test(value));
        }
        fs.writeFileSync(fd, JSON.stringify([key, row]) + '\n');
      });
      if (info.deletedIssueMax !== undefined) {
        fs.writeFileSync(fd, JSON.stringify(['deletedIssueMax', { num: info.deletedIssueMax }]) + '\n');
      }
      if (info.rootActor) fs.writeFileSync(fd, JSON.stringify(['rootActor', info.rootActor]) + '\n');
      check(info.version !== 3 || !unhashed);
      omitted ||= info.version < 3 || !info.attachmentsComplete || !!info.attachmentListTruncated;
    } finally { fs.closeSync(fd); }
    await repairReportPaths(dir, reportPaths, uploadRenames, legacyPaths);
    let result: T;
    try {
      result = await commit(target, { files, incomplete: omitted });
    } catch (commitErr) {
      if (isAmbiguousRestoreCommitError(commitErr)) {
        const sentinelPath = path.join(dir, ABANDONED_RESTORE_SPOOL_SENTINEL);
        try {
          fs.writeFileSync(sentinelPath, '', { flag: 'wx', mode: 0o600 });
          deferSpoolCleanupToKernel = true;
        } catch {
          deferSpoolCleanupToKernel = fs.existsSync(sentinelPath);
        }
      }
      throw commitErr;
    }
    return { result, files, incomplete: omitted };
  } finally {
    if (!deferSpoolCleanupToKernel) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

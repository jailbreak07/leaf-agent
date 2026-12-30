import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { CAS_CODEC } from '../../../../store/src/index.ts';
import type { QuotaFile } from '../cas-gc-quota.ts';
import type { KernelDb } from '../db.ts';

export const ASYNC_GC_YIELD_BATCH = 32;
const CAS_SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const CAS_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Parse a CAS blob filename inside `tracesDir/<prefixDirName>/` into its SHA-256 digest.
 * Covers Kernel `.zst` blobs as well as raw CAS blobs (`<sha256>` / `<sha256>.raw`)
 * written by Gateway remote-cas transfers.
 */
function parseCasBlobSha256(prefixDirName: string, fileName: string): string | null {
  if (fileName.endsWith('.zst')) {
    return fileName.slice(0, -4);
  }
  if (!CAS_SHARD_DIR_RE.test(prefixDirName)) return null;
  const candidate = fileName.endsWith('.raw') ? fileName.slice(0, -4) : fileName;
  if (CAS_SHA256_RE.test(candidate) && candidate.startsWith(prefixDirName)) {
    return candidate;
  }
  return null;
}

type NodeUploadLedgerRecord = readonly [node: string, sha256: string, bytes: number];

function nodeUploadBlobPath(tracesDir: string, sha256: string): string | null {
  if (!CAS_SHA256_RE.test(sha256)) return null;
  const shard = path.join(tracesDir, sha256.slice(0, 2));
  for (const candidate of [sha256, `${sha256}.raw`, `${sha256}.zst`]) {
    const fullPath = path.join(shard, candidate);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) return fullPath;
    } catch {
      // Missing or racing upload. The ledger is reconciled after the sweep.
    }
  }
  // Gateway charges the ledger before atomically renaming an upload's
  // `<sha>.tmp.<pid>.<nonce>` into its final raw CAS path. Treat that staged
  // inode as live while GC runs so an in-flight commit is not pruned from the
  // ledger between `charge()` and `commit()`.
  try {
    const prefix = `${sha256}.tmp.`;
    for (const entry of fs.readdirSync(shard, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith(prefix)) return path.join(shard, entry.name);
    }
  } catch {
    // Missing or racing upload. The ledger is reconciled after the sweep.
  }
  return null;
}

function readNodeUploadLedger(tracesDir: string): NodeUploadLedgerRecord[] {
  const filename = path.join(tracesDir, '.node-uploads.jsonl');
  let data: string;
  try { data = fs.readFileSync(filename, 'utf8'); } catch { return []; }
  const records: NodeUploadLedgerRecord[] = [];
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' &&
          typeof row[1] === 'string' && CAS_SHA256_RE.test(row[1]) &&
          Number.isSafeInteger(row[2]) && row[2] >= 0) {
        records.push([row[0], row[1], row[2]]);
      }
    } catch {
      // NodeCasPolicy will repair malformed/torn records on its next open.
    }
  }
  return records;
}

/** Keep recent remote uploads alive and compact rows for blobs GC removed. */
export function reconcileNodeUploadLedger(
  tracesDir: string,
  now: number,
  graceMs: number,
  dryRun: boolean,
): Set<string> {
  const records = readNodeUploadLedger(tracesDir);
  if (records.length === 0) return new Set();
  const keep: NodeUploadLedgerRecord[] = [];
  const recent = new Set<string>();
  for (const record of records) {
    const filePath = nodeUploadBlobPath(tracesDir, record[1]);
    if (!filePath) continue;
    keep.push(record);
    try {
      const stat = fs.statSync(filePath);
      if (now - stat.mtimeMs < graceMs) recent.add(record[1]);
    } catch {
      // Ignore races. A missing blob is omitted from the compacted ledger.
    }
  }
  if (!dryRun && keep.length !== records.length) {
    const filename = path.join(tracesDir, '.node-uploads.jsonl');
    const tmpPath = `${filename}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmpPath, keep.map((row) => JSON.stringify(row)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600 });
      fs.renameSync(tmpPath, filename);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
  return recent;
}

// Read a few shards concurrently, keeping only this window of directory entries
// alive on an ordinary sweep. Raw and staged files share the zstd directory.
async function* casShards(tracesDir: string) {
  let prefixes: fs.Dirent[];
  try {
    prefixes = await fs.promises.readdir(tracesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const window = 8;
  for (let i = 0; i < prefixes.length; i += window) {
    const shards = await Promise.all(prefixes.slice(i, i + window).map(async prefix => {
      if (!prefix.isDirectory()) return;
      const dir = path.join(tracesDir, prefix.name);
      try {
        const files = await fs.promises.readdir(dir, { withFileTypes: true });
        return { dir, prefix: prefix.name, files };
      } catch {
        // A shard can disappear during the sweep.
      }
    }));
    for (const shard of shards) if (shard) yield shard;
  }
}

// Preserve filename order so one indexed seek per physical file can be
// batched into a single read transaction. A missing row is null, while a
// zero size needs a stat (raw codec or older metadata without a length).
export function lookupSizes(db: KernelDb, excluded: Set<string>) {
  const sizes = db.raw.prepare(`SELECT json_group_array((
    SELECT CASE WHEN codec = 'zstd' THEN compressed_bytes ELSE 0 END
    FROM trace_index WHERE sha256 = f.value LIMIT 1
  )) AS sizes FROM json_each(?) f`);
  if (!excluded.size) {
    return (shas: string[]) => JSON.parse(String(sizes.get(JSON.stringify(shas))!.sizes)) as Array<number | null>;
  }
  // Only a TTL dry run needs to hide individual aliases without deleting them.
  const aliases = db.raw.prepare('SELECT id, codec, compressed_bytes FROM trace_index WHERE sha256 = ?');
  return (shas: string[]) => shas.map(sha => {
    for (const row of aliases.iterate(sha)) {
      if (!excluded.has(String(row.id))) return row.codec === CAS_CODEC ? Number(row.compressed_bytes) : 0;
    }
    return null;
  });
}

export async function* blobPages(tracesDir: string, lookup: ReturnType<typeof lookupSizes>) {
  for await (const { dir, prefix, files } of casShards(tracesDir)) {
    for (let start = 0; start < files.length; start += 128) {
      if (start) await yieldLoop();
      const shas: string[] = [];
      const names: string[] = [];
      const partials: string[] = [];
      const end = Math.min(start + 128, files.length);
      for (let i = start; i < end; i++) {
        const file = files[i]!;
        if (!file.isFile()) continue;
        if (file.name.includes('.tmp.')) {
          partials.push(file.name);
          continue;
        }
        const sha = parseCasBlobSha256(prefix, file.name);
        if (sha) {
          shas.push(sha);
          names.push(file.name);
        }
      }
      yield { dir, shas, names, partials, sizes: lookup(shas) };
    }
  }
}

// An overestimate must never cause eviction. Confirm actual sizes and capture
// timestamps only under pressure, with bounded concurrent filesystem work.
export async function measureQuotaFiles(
  tracesDir: string, lookup: ReturnType<typeof lookupSizes>, recent: Set<string>,
) {
  const groups = new Map<string, QuotaFile[]>();
  let bytes = 0;
  const pending: Promise<void>[] = [];
  async function measure(sha: string, fullPath: string) {
    const stat = await fs.promises.stat(fullPath).catch(() => undefined);
    if (!stat?.isFile()) return;
    bytes += stat.size;
    if (recent.has(sha)) return;
    const files = groups.get(sha) ?? [];
    files.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
    groups.set(sha, files);
  }
  for await (const { dir, shas, names, sizes } of blobPages(tracesDir, lookup)) {
    for (let i = 0; i < shas.length; i++) {
      if (sizes[i] === null) continue;
      pending.push(measure(shas[i]!, path.join(dir, names[i]!)));
      if (pending.length >= ASYNC_GC_YIELD_BATCH) {
        await Promise.all(pending);
        pending.length = 0;
      }
    }
  }
  await Promise.all(pending);
  return { groups, bytes };
}

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SCREEN_IMAGE_SUFFIX } from '../../../platform/src/index.ts';
import { isUploadReferenced } from '../../../store/src/index.ts';

const UPLOAD_USAGE_CACHE_TTL_MS = 30_000;
const UPLOAD_USAGE_STAT_CONCURRENCY = 16;

const uploadUsageCache = new Map<string, { bytes: number; scannedAt: number }>();

async function computeDirBytesAsync(rootDir: string, collect?: (file: string, stat: fs.Stats) => void): Promise<number> {
  let total = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory()) continue;
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const filePaths: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        filePaths.push(full);
      }
    }
    for (let i = 0; i < filePaths.length; i += UPLOAD_USAGE_STAT_CONCURRENCY) {
      const batch = filePaths.slice(i, i + UPLOAD_USAGE_STAT_CONCURRENCY);
      const sizes = await Promise.all(
        batch.map(async (filePath) => {
          try {
            const stat = await fs.promises.lstat(filePath);
            if (!stat.isFile()) return 0;
            if (stat.nlink === 1) collect?.(filePath, stat);
            return stat.size;
          } catch {
            // ignore concurrent unlink
            return 0;
          }
        }),
      );
      for (const size of sizes) total += size;
    }
  }
  return total;
}

export function invalidateUploadUsageCache(uploadsDir?: string): void {
  if (uploadsDir === undefined) {
    uploadUsageCache.clear();
    return;
  }
  uploadUsageCache.delete(path.resolve(uploadsDir));
}

// Keep usage scans under the same lock as ongoing writes so a scan cannot
// count a temporary file, or publish a stale total after a failed commit.
export function getUploadsUsedBytes(uploadsDir: string, nowMs = Date.now()): Promise<number> {
  return withUploadRootLock(uploadsDir, root => usageUnderLock(root, nowMs));
}

async function usageUnderLock(key: string, nowMs: number): Promise<number> {
  const cached = uploadUsageCache.get(key);
  if (cached && nowMs - cached.scannedAt < UPLOAD_USAGE_CACHE_TTL_MS) return cached.bytes;
  const bytes = await computeDirBytesAsync(key);
  uploadUsageCache.delete(key);
  if (uploadUsageCache.size >= 256) {
    const oldest = uploadUsageCache.keys().next().value;
    if (oldest !== undefined) uploadUsageCache.delete(oldest);
  }
  uploadUsageCache.set(key, { bytes, scannedAt: Date.now() });
  return bytes;
}

// Only gateway-generated UUIDs, restored IM files and content hashes directly under files/ and images/.
// A recent read of any part (original, metadata or screen image) protects the group.
export const DEFAULT_ACTIVE_GRACE_MS = 10 * 60_000;
// Keep a complete upload pair around for a full hour while a user is composing
// a message. Once the message is persisted, the SQLite reference check protects
// it beyond this window.
export const DEFAULT_DRAFT_UPLOAD_GRACE_MS = 60 * 60_000;
const RETENTION_MS = 30 * 86_400_000;
const FILE_ID = /^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|im-[a-f0-9]{64})$/;
const IMAGE_ID = /^[a-f0-9]{64}$/;
type Part = { file: string; stat: fs.Stats };

type InferredReferenceVerifier = {
  verify: (id: string) => boolean;
  close: () => void;
};

function inferReferenceVerifier(root: string): InferredReferenceVerifier | undefined {
  const configured = process.env.LEAF_STATE_DB?.trim();
  const configuredPath = configured?.startsWith('file:')
    ? (() => {
      try { return fileURLToPath(configured.split('?', 1)[0]!); } catch { return ''; }
    })()
    : configured;
  const candidates = [
    configuredPath,
    path.join(path.dirname(root), 'state.db'),
    path.join(path.dirname(root), 'v4', 'state.db'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of [...new Set(candidates)]) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      const db = new DatabaseSync(candidate, { readOnly: true });
      return {
        verify: (id: string) => isUploadReferenced(db, id),
        close: () => db.close(),
      };
    } catch {
      // Keep looking. An unavailable state database must never be treated as a
      // successful reference check.
    }
  }
  return undefined;
}

interface ReclaimOptions {
  activeGraceMs?: number;
  retentionMs?: number;
  draftGraceMs?: number;
  referenceVerifier?: (id: string) => boolean | Promise<boolean>;
}

interface ReclaimResult {
  bytes: number;
  freedBytes: number;
  removedCount: number;
}

async function reclaim(
  root: string,
  targetBytes: number,
  protectedId: string,
  extensions: Set<string>,
  opts: ReclaimOptions = {},
): Promise<ReclaimResult> {
  const inferred = opts.referenceVerifier ? undefined : inferReferenceVerifier(root);
  try {
    const referenceVerifier = opts.referenceVerifier ?? inferred?.verify;
  const groups = new Map<string, Part[]>();
  const orphanFiles: Part[] = [];
  const filesDir = path.join(root, 'files');
  const imagesDir = path.join(root, 'images');
  const nowMs = Date.now();
  const activeGraceMs = Math.max(0, opts.activeGraceMs ?? DEFAULT_ACTIVE_GRACE_MS);
  const retentionMs = Math.max(activeGraceMs, opts.retentionMs ?? RETENTION_MS);
  const activeCutoff = nowMs - activeGraceMs;
  const retentionCutoff = nowMs - retentionMs;
  let bytes = await computeDirBytesAsync(root, (file, stat) => {
    const dir = path.dirname(file);
    const base = path.basename(file);
    if (protectedId && (base === protectedId || base.startsWith(`${protectedId}.`))) return;
    if ((dir === root || dir === filesDir || dir === imagesDir) && (base.endsWith('.tmp') || /^\.tmp[-._]/i.test(base))) {
      orphanFiles.push({ file, stat });
      return;
    }
    const [id, ...suffix] = base.split('.');
    if (!id || id === protectedId) return;
    const isFile = dir === filesDir && FILE_ID.test(id);
    const isImage = dir === imagesDir && IMAGE_ID.test(id);
    if (!isFile && !isImage) return;
    const ext = '.' + suffix.join('.');
    if (ext !== '.meta.json' && ext !== '.bin' && !extensions.has(ext) && !(isImage && ext === SCREEN_IMAGE_SUFFIX)) return;
    const group = groups.get(id) ?? [];
    group.push({ file, stat });
    groups.set(id, group);
  });
  const orphanTier: Array<{ parts: Part[]; lastActivityMs: number; referenceId?: string }> = [];
  const staleTier: typeof orphanTier = [];
  const lruTier: typeof orphanTier = [];
  for (const part of orphanFiles) {
    const lastActivityMs = Math.max(part.stat.mtimeMs, part.stat.atimeMs);
    if (activeGraceMs > 0 && lastActivityMs >= activeCutoff) continue;
    orphanTier.push({ parts: [part], lastActivityMs });
  }
  for (const [id, parts] of groups) {
    const lastActivityMs = Math.max(...parts.map(({ stat }) => Math.max(stat.mtimeMs, stat.atimeMs)));
    // Protect active/in-flight/recently accessed uploads from automatic eviction.
    if (activeGraceMs > 0 && lastActivityMs >= activeCutoff) continue;
    const meta = parts.find(p => p.file.endsWith('.meta.json'));
    const screen = parts.find(p => p.file.endsWith(SCREEN_IMAGE_SUFFIX));
    const dataParts = parts.filter(p => p !== meta && p !== screen);
    if (!meta || dataParts.length !== 1 || parts.length !== (screen ? 3 : 2)) {
      orphanTier.push({ parts, lastActivityMs });
      continue;
    }
    if (lastActivityMs >= nowMs - Math.max(activeGraceMs, opts.draftGraceMs ?? DEFAULT_DRAFT_UPLOAD_GRACE_MS)) {
      // Complete pairs remain available for a composing draft for a full hour.
      // Persisted references below extend protection indefinitely.
      continue;
    }
    if (lastActivityMs < retentionCutoff) {
      staleTier.push({ parts, lastActivityMs, referenceId: id });
    } else {
      lruTier.push({ parts, lastActivityMs, referenceId: id });
    }
  }
  orphanTier.sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  staleTier.sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  lruTier.sort((a, b) => a.lastActivityMs - b.lastActivityMs);
  // Tier 0 (abandoned .tmp & incomplete half-written orphans past activeGraceMs) evicts first;
  // Tier 1 (>30d idle) evicts second; Tier 2 (safe LRU beyond active grace window) prevents 507 deadlocks.
  const candidates = [...orphanTier, ...staleTier, ...lruTier];
  // Avoid discarding history for a request that still cannot fit.
  const available = candidates.reduce((sum, group) => group.parts.reduce((n, p) => n + p.stat.size, sum), 0);
  if (bytes - available > targetBytes) {
    return { bytes, freedBytes: 0, removedCount: 0 };
  }
  let freedBytes = 0;
  let removedCount = 0;
  for (const { parts, referenceId } of candidates) {
    if (bytes <= targetBytes) break;
    if (referenceVerifier && referenceId) {
      let referenced = true;
      try {
        referenced = Boolean(await referenceVerifier(referenceId));
      } catch {
        referenced = true;
      }
      if (referenced) continue;
    }
    try {
      // Recheck every member after the walk before evicting the group.
      if (!(await fs.promises.lstat(root)).isDirectory() || !(await fs.promises.lstat(path.dirname(parts[0]!.file))).isDirectory()) continue;
      const valid = await Promise.all(parts.map(async ({ file, stat }) => {
        const now = await fs.promises.lstat(file);
        return now.isFile() && now.nlink === 1 && now.dev === stat.dev && now.ino === stat.ino &&
          now.ctimeMs === stat.ctimeMs &&
          (activeGraceMs === 0 || (now.atimeMs < activeCutoff && now.mtimeMs < activeCutoff));
      }));
      if (!valid.every(Boolean)) continue;
      // Schedule all unlinks together while identities are fresh. Wait for
      // every operation before releasing the lock, including partial failures.
      const results = await Promise.allSettled(parts.map(part => fs.promises.unlink(part.file)));
      if (results.every(result => result.status === 'fulfilled')) {
        removedCount++;
        const firstDir = path.dirname(parts[0]!.file);
        if (firstDir === filesDir) {
          const [evictedId] = path.basename(parts[0]!.file).split('.');
          if (evictedId) {
            const manifest = path.join(root, '.video-frames', `${evictedId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
            try {
              const mst = await fs.promises.lstat(manifest);
              if (mst.isFile() && !mst.isSymbolicLink() && mst.nlink === 1) {
                await fs.promises.unlink(manifest);
                bytes -= mst.size;
                freedBytes += mst.size;
              }
            } catch { /* no manifest */ }
          }
        }
      }
      for (const [i, result] of results.entries()) {
        if (result.status !== 'fulfilled') continue;
        bytes -= parts[i]!.stat.size;
        freedBytes += parts[i]!.stat.size;
      }
    } catch { /* changed or locked, credit only successful unlinks */ }
  }
    return { bytes: Math.max(0, bytes), freedBytes, removedCount };
  } finally {
    try {
      inferred?.close();
    } catch {
      // Ignore close errors on cleanup
    }
  }
}

// Serialize admission, deletion, and manual cleanup through the same per-root lock
// so concurrent requests cannot spend the same free bytes or race cache updates.
const pending = new Map<string, Promise<void>>();
export async function withUploadRootLock<T>(dir: string, fn: (root: string) => Promise<T>): Promise<T> {
  const root = path.resolve(dir);
  const previous = pending.get(root);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  pending.set(root, current);
  try {
    await previous;
    return await fn(root);
  } finally {
    release();
    if (pending.get(root) === current) pending.delete(root);
  }
}

export async function withUploadQuota(
  dir: string, quota: number, id: string, extensions: Set<string>,
  cost: () => Promise<number>, write: (spareBytes: number) => Promise<number>,
  opts?: {
    activeGraceMs?: number;
    draftGraceMs?: number;
    referenceVerifier?: (id: string) => boolean | Promise<boolean>;
  },
): Promise<number | null> {
  return withUploadRootLock(dir, async (root) => {
    let used = await usageUnderLock(root, Date.now());
    const incoming = await cost();
    if (incoming > quota) return used;
    if (incoming && used + incoming > quota) {
      const res = await reclaim(root, quota - incoming, id, extensions, {
        activeGraceMs: opts?.activeGraceMs,
        draftGraceMs: opts?.draftGraceMs,
        referenceVerifier: opts?.referenceVerifier,
      });
      used = res.bytes;
      uploadUsageCache.set(root, { bytes: used, scannedAt: Date.now() });
      if (used + incoming > quota) return used;
    }
    // A derived screen image may use spare capacity, never trigger eviction
    // of an original or turn an admissible upload into a 507.
    let extra: number;
    try { extra = await write(quota - used - incoming); } catch (err) {
      uploadUsageCache.delete(root);
      throw err;
    }
    const cached = uploadUsageCache.get(root);
    if (cached) cached.bytes += incoming + extra;
    return null;
  });
}

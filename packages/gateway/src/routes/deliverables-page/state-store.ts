import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { queryLiveDbEpoch } from '../../../../store/src/index.ts';
import type { RouteContext } from '../context.ts';
import { getSyncEpoch } from '../sync-vnext-compat.ts';
import { readBoundedRegularFileNoFollow, writeUploadPart } from '../upload-io.ts';

export const PAGE_STATE_MAX_BYTES = 32 * 1024;
export const PAGE_STATE_FILE_MAX_BYTES = PAGE_STATE_MAX_BYTES + 1024;
export const DRAFT_LIMIT = 256 * 1024;

const PAGE_REPLY_RATE_LIMIT_MAX = 10;
const PAGE_REPLY_RATE_LIMIT_WINDOW_MS = 60_000;
const PAGE_REPLY_RATE_LIMIT_MAX_BUCKETS = 1024;
const PAGE_STATE_WRITE_RATE_LIMIT_MAX = 120;
const PAGE_STATE_WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
const PAGE_STATE_WRITE_RATE_LIMIT_MAX_BUCKETS = 1024;

const pageReplyBucketsByStore = new WeakMap<RouteContext['store'], Map<string, number[]>>();
const pageStateWriteBucketsByStore = new WeakMap<RouteContext['store'], Map<string, number[]>>();
const pageStateEpochCache = new WeakMap<RouteContext['store'], { dv: number; epoch: string }>();
const pageStateWrites = new Map<string, Promise<void>>();
const draftWrites = new Map<string, Promise<void>>();

export type PageStatePart = 'page' | 'fields';

export interface DeliverablePageStateScope {
  readonly issueId?: string | null;
  readonly version?: number | null;
}

export interface PersistedPageStateRecord {
  readonly state: Record<string, unknown>;
  readonly revision?: number;
}

export function parsePageStatePart(raw: unknown): PageStatePart | null {
  if (raw === undefined || raw === null || raw === '') return 'page';
  return raw === 'page' || raw === 'fields' ? raw : null;
}

export function checkPageStateWriteRateLimit(store: RouteContext['store'], actorKey: string): boolean {
  let buckets = pageStateWriteBucketsByStore.get(store);
  if (!buckets) {
    buckets = new Map();
    pageStateWriteBucketsByStore.set(store, buckets);
  }
  const now = Date.now();
  const cutoff = now - PAGE_STATE_WRITE_RATE_LIMIT_WINDOW_MS;
  const recent = (buckets.get(actorKey) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= PAGE_STATE_WRITE_RATE_LIMIT_MAX) {
    buckets.set(actorKey, recent);
    return false;
  }
  recent.push(now);
  if (!buckets.has(actorKey) && buckets.size >= PAGE_STATE_WRITE_RATE_LIMIT_MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey !== undefined) buckets.delete(oldestKey);
  }
  buckets.set(actorKey, recent);
  return true;
}

export function checkPageReplyRateLimit(store: RouteContext['store'], actorKey: string, target: string): boolean {
  let buckets = pageReplyBucketsByStore.get(store);
  if (!buckets) {
    buckets = new Map();
    pageReplyBucketsByStore.set(store, buckets);
  }
  const now = Date.now();
  const cutoff = now - PAGE_REPLY_RATE_LIMIT_WINDOW_MS;
  const key = `${actorKey}\0${target}`;
  const recent = (buckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= PAGE_REPLY_RATE_LIMIT_MAX) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(now);
  if (!buckets.has(key) && buckets.size >= PAGE_REPLY_RATE_LIMIT_MAX_BUCKETS) {
    const oldestKey = buckets.keys().next().value;
    if (oldestKey !== undefined) buckets.delete(oldestKey);
  }
  buckets.set(key, recent);
  return true;
}

export function resolveDeliverablePageStateEpoch(store: RouteContext['store']): string {
  const dv = store.getDataVersion();
  const cached = pageStateEpochCache.get(store);
  if (cached && cached.dv === dv) return cached.epoch;
  const rawDbEpoch = queryLiveDbEpoch(store.db);
  const dbEpoch = rawDbEpoch && rawDbEpoch.trim() ? rawDbEpoch.trim() : null;
  const resolved = dbEpoch ?? getSyncEpoch(store).epoch;
  pageStateEpochCache.set(store, { dv, epoch: resolved });
  return resolved;
}

export function resolveDeliverablePageStatePath(
  settingsPath: string,
  target: string,
  part: PageStatePart | 'draft',
  dbEpoch?: string | null,
  scope?: DeliverablePageStateScope,
): string {
  const dir = path.join(path.dirname(path.resolve(settingsPath)), 'page-state');
  let hashInput: string;
  if (part === 'draft') {
    hashInput = `${target}\0${part}`;
  } else if (scope && typeof scope.version === 'number' && Number.isSafeInteger(scope.version) && scope.version >= 1) {
    hashInput = `${dbEpoch ?? ''}\0${scope.issueId ?? ''}\0${scope.version}\0${target}\0${part}`;
  } else {
    const scopedTarget = dbEpoch ? `${dbEpoch}\0${target}` : target;
    hashInput = `${scopedTarget}\0${part}`;
  }
  const key = crypto.createHash('sha256').update(hashInput, 'utf8').digest('hex');
  return path.join(dir, `${key}.json`);
}

export function clearDeliverablePageState(settingsPath: string): number {
  const dir = path.join(path.dirname(path.resolve(settingsPath)), 'page-state');
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return 0;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return 0;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith('.json') && !name.endsWith('.tmp') && !name.startsWith('.tmp')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile() && !st.isSymbolicLink()) {
        fs.unlinkSync(full);
        removed += 1;
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const pendingPath of [...draftWrites.keys()]) {
    if (path.dirname(pendingPath) === dir) draftWrites.delete(pendingPath);
  }
  for (const pendingPath of [...pageStateWrites.keys()]) {
    if (path.dirname(pendingPath) === dir) pageStateWrites.delete(pendingPath);
  }
  return removed;
}

export async function readPersistedPageStateRecord(
  filePath: string,
  limit = PAGE_STATE_FILE_MAX_BYTES,
): Promise<{ readonly record: PersistedPageStateRecord | null; readonly notFound: boolean }> {
  const readRes = await readBoundedRegularFileNoFollow(path.dirname(filePath), path.basename(filePath), limit);
  if (!readRes.ok) {
    return { record: null, notFound: readRes.status === 404 };
  }
  try {
    const raw = JSON.parse(readRes.data.toString('utf8')) as unknown;
    if (
      raw && typeof raw === 'object' && !Array.isArray(raw) && 'state' in raw &&
      (raw as { state: unknown }).state && typeof (raw as { state: unknown }).state === 'object' &&
      !Array.isArray((raw as { state: unknown }).state)
    ) {
      const obj = raw as { state: Record<string, unknown>; revision?: unknown };
      const revision =
        typeof obj.revision === 'number' && Number.isSafeInteger(obj.revision) && obj.revision >= 1
          ? obj.revision
          : undefined;
      return {
        record: {
          state: obj.state,
          ...(revision !== undefined ? { revision } : {}),
        },
        notFound: false,
      };
    }
  } catch { /* Invalid JSON */ }
  return { record: null, notFound: false };
}

export async function readPersistedPageState(
  filePath: string,
  limit = PAGE_STATE_FILE_MAX_BYTES,
): Promise<Record<string, unknown> | null> {
  return (await readPersistedPageStateRecord(filePath, limit)).record?.state ?? null;
}

export async function writePersistedPageStateAsync(
  filePath: string,
  state: Record<string, unknown>,
  revision?: number,
): Promise<void> {
  const resolved = path.resolve(filePath);
  const payload = `${JSON.stringify({
    state,
    ...(revision !== undefined ? { revision } : {}),
    updatedAt: Date.now(),
  })}\n`;
  await writeUploadPart(path.dirname(resolved), path.basename(resolved), payload, false, 0o600);
}

export async function awaitPendingPageStateWrite(filePath: string): Promise<void> {
  await pageStateWrites.get(path.resolve(filePath));
}

export async function runSerializedPageStateWrite<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath);
  const prev = pageStateWrites.get(key) ?? Promise.resolve();
  let result!: T;
  let caught: unknown;
  let failed = false;
  const next = prev.catch(() => {}).then(async () => {
    try {
      result = await fn();
    } catch (err) {
      caught = err;
      failed = true;
    }
  });
  pageStateWrites.set(key, next);
  try {
    await next;
  } finally {
    if (pageStateWrites.get(key) === next) {
      pageStateWrites.delete(key);
    }
  }
  if (failed) throw caught;
  return result;
}

export async function awaitPendingDraftWrite(filePath: string): Promise<void> {
  await draftWrites.get(path.resolve(filePath));
}

export async function runSerializedDraftWrite(filePath: string, fn: () => Promise<void>): Promise<void> {
  const key = path.resolve(filePath);
  const write = (draftWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  draftWrites.set(key, write);
  try {
    await write;
  } finally {
    if (draftWrites.get(key) === write) draftWrites.delete(key);
  }
}

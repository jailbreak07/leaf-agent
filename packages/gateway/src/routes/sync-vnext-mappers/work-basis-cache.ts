import { stat } from 'node:fs/promises';
import {
  clearHardenedGitCache,
  readFastGitHeadBasisSync,
  runHardenedGit,
} from '../../../../platform/src/index.ts';

export const GIT_WORK_BASIS_RUNNING_TTL_MS = 3_000;
export const GIT_WORK_BASIS_IDLE_TTL_MS = 5 * 60_000;
const GIT_WORK_BASIS_CACHE_MAX = 256;
const GIT_WORK_BASIS_CONFIG_TIMEOUT_MS = 500;
const GIT_WORK_BASIS_STATUS_TIMEOUT_MS = 1_500;
const GIT_WORK_BASIS_MAX_BUFFER_BYTES = 256 * 1024;
const FULL_GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

export interface GitWorkBasisCacheEntry {
  at: number;
  probedForRunning: boolean;
  value: Record<string, unknown> | null;
  sig: string;
}

interface PendingWorkBasisProbe {
  probedForRunning: boolean;
  promise: Promise<GitWorkBasisCacheEntry>;
}

export interface ActorWorkBasisInfo {
  readonly id?: string;
  readonly status?: string | null;
  readonly updatedAt?: number;
}

export interface TrackedWorkBasisActorMeta {
  readonly id: string;
  readonly baseMeta: Readonly<Record<string, unknown>>;
}

export interface TrackedWorkBasisDir {
  readonly dir: string;
  readonly hasRunning: boolean;
  readonly maxUpdatedAt: number;
  readonly actors?: readonly TrackedWorkBasisActorMeta[];
}

export interface WorkBasisProbeUpdate {
  readonly dir: string;
  readonly hadPrevEntry: boolean;
  readonly cacheSigChanged: boolean;
  readonly summaryChanged: boolean;
  readonly value: Record<string, unknown> | null;
  readonly at: number;
}

export type WorkBasisChangeListener = (update: WorkBasisProbeUpdate) => void;

const gitWorkBasisCache = new Map<string, GitWorkBasisCacheEntry>();
const coldHeadBasisByDir = new Map<string, { branch?: string; headSha?: string } | null>();
const pendingProbes = new Map<string, PendingWorkBasisProbe>();
const workBasisListeners = new Set<WorkBasisChangeListener>();
const probeWaiters: Array<() => void> = [];
let availableProbes = 4;
// A workspace reset fences every asynchronous probe started for the prior
// actor/workDir mapping. The old child process may still finish, but its
// result must not repopulate the new epoch's cache or notify its subscribers.
let workBasisEpochGeneration = 0;

export function cleanSafeMetaString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

export function fenceActorWorkBasisEpoch(): void {
  workBasisEpochGeneration += 1;
  pendingProbes.clear();
  gitWorkBasisCache.clear();
  coldHeadBasisByDir.clear();
  clearHardenedGitCache();
}

export function registerWorkBasisChangeListener(listener: WorkBasisChangeListener): () => void {
  workBasisListeners.add(listener);
  return () => {
    workBasisListeners.delete(listener);
  };
}

export function getCachedWorkBasisEntry(dir: string): GitWorkBasisCacheEntry | undefined {
  return gitWorkBasisCache.get(dir);
}

export function getCachedWorkBasisValue(dir: string): Record<string, unknown> | null {
  return gitWorkBasisCache.get(dir)?.value ?? null;
}

/** Clears the in-memory Git work-basis probe cache (primarily for deterministic tests). */
export function clearActorWorkBasisCache(): void {
  fenceActorWorkBasisEpoch();
}

function parsePorcelainV2Status(stdout: string): Record<string, unknown> | null {
  let branch: string | null = null;
  let headSha: string | null = null;
  let uncommittedCount = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      if (FULL_GIT_OID_RE.test(oid)) headSha = oid;
    } else if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      if (head && head !== '(detached)') branch = cleanSafeMetaString(head, 256);
    } else if (
      line.startsWith('1 ') ||
      line.startsWith('2 ') ||
      line.startsWith('u ') ||
      line.startsWith('? ')
    ) {
      uncommittedCount += 1;
    }
  }

  if (!branch && !headSha && uncommittedCount === 0) return null;
  return {
    ...(branch ? { branch } : {}),
    ...(headSha ? { headSha } : {}),
    dirty: uncommittedCount > 0,
    uncommittedCount,
  };
}

function serializeWorkBasisSig(value: Record<string, unknown> | null): string {
  return value ? JSON.stringify(value) : 'null';
}

export function resolveActorWorkBasisTtlMs(status: string | null | undefined): number {
  return status === 'running' ? GIT_WORK_BASIS_RUNNING_TTL_MS : GIT_WORK_BASIS_IDLE_TTL_MS;
}

export function isWorkBasisEntryFresh(
  entry: GitWorkBasisCacheEntry,
  now: number,
  ttlMs: number,
  hasRunning: boolean,
  maxUpdatedAt: number,
): boolean {
  if (now < entry.at) return false;
  if (!hasRunning && entry.probedForRunning && maxUpdatedAt >= entry.at) {
    return false;
  }
  return now - entry.at < ttlMs;
}

// Share the concurrency limit across requests, SSE subscribers and worktrees.
async function probeGitWorkBasis(dir: string, probedForRunning: boolean): Promise<GitWorkBasisCacheEntry> {
  if (availableProbes > 0) availableProbes--;
  else await new Promise<void>(resolve => probeWaiters.push(resolve));
  let value: Record<string, unknown> | null = null;
  try {
    if (!(await stat(dir)).isDirectory()) {
      return { at: Date.now(), probedForRunning, value: null, sig: 'null' };
    }
    const result = await runHardenedGit(dir, ['status', '--porcelain=v2', '--branch'], {
      configTimeoutMs: GIT_WORK_BASIS_CONFIG_TIMEOUT_MS,
      timeoutMs: GIT_WORK_BASIS_STATUS_TIMEOUT_MS,
      maxBytes: GIT_WORK_BASIS_MAX_BUFFER_BYTES,
    });
    if (!result.timedOut && (result.ok || result.truncatedBytes)) {
      value = parsePorcelainV2Status(result.stdout.toString('utf8'));
    }
  } catch {
    // Missing Git or a disappearing worktree must not fail the whole projection.
  } finally {
    const next = probeWaiters.shift();
    if (next) next();
    else availableProbes++;
  }
  return { at: Date.now(), probedForRunning, value, sig: serializeWorkBasisSig(value) };
}

export function resolveColdHeadBasis(dir: string): { branch?: string; headSha?: string } | null {
  if (coldHeadBasisByDir.has(dir)) {
    return coldHeadBasisByDir.get(dir) ?? null;
  }
  const raw = readFastGitHeadBasisSync(dir);
  const cleanedBranch = raw?.branch ? cleanSafeMetaString(raw.branch, 256) : null;
  const cleanedSha = raw?.headSha && FULL_GIT_OID_RE.test(raw.headSha) ? raw.headSha : null;
  const basis =
    cleanedBranch || cleanedSha
      ? {
          ...(cleanedBranch ? { branch: cleanedBranch } : {}),
          ...(cleanedSha ? { headSha: cleanedSha } : {}),
        }
      : null;
  if (coldHeadBasisByDir.size >= GIT_WORK_BASIS_CACHE_MAX) {
    const oldest = coldHeadBasisByDir.keys().next().value;
    if (oldest !== undefined) coldHeadBasisByDir.delete(oldest);
  }
  coldHeadBasisByDir.set(dir, basis);
  return basis;
}

function buildAssumedColdCleanSig(coldBasis: { branch?: string; headSha?: string } | null): string {
  if (!coldBasis) return 'null';
  return serializeWorkBasisSig({
    ...(coldBasis.branch ? { branch: coldBasis.branch } : {}),
    ...(coldBasis.headSha ? { headSha: coldBasis.headSha } : {}),
    dirty: false,
    uncommittedCount: 0,
  });
}

function notifyWorkBasisListeners(update: WorkBasisProbeUpdate): void {
  for (const listener of workBasisListeners) {
    try {
      listener(update);
    } catch {
      // Listener errors must never break Git probe resolution.
    }
  }
}

export function startGitWorkBasisProbe(dir: string, probedForRunning: boolean): Promise<GitWorkBasisCacheEntry> {
  const existing = pendingProbes.get(dir);
  if (existing) {
    if (probedForRunning) existing.probedForRunning = true;
    return existing.promise;
  }
  const holder: PendingWorkBasisProbe = {
    probedForRunning,
    promise: null as unknown as Promise<GitWorkBasisCacheEntry>,
  };
  const generation = workBasisEpochGeneration;
  holder.promise = probeGitWorkBasis(dir, probedForRunning).then(rawEntry => {
    // A reset can clear `pendingProbes` while this Git child is running. Do
    // not let this late result overwrite a replacement probe or notify a new
    // actor that happens to use the same directory.
    if (generation !== workBasisEpochGeneration) return rawEntry;
    const entry: GitWorkBasisCacheEntry =
      holder.probedForRunning !== rawEntry.probedForRunning
        ? { ...rawEntry, probedForRunning: holder.probedForRunning }
        : rawEntry;
    if (pendingProbes.get(dir) === holder) {
      pendingProbes.delete(dir);
      const prev = gitWorkBasisCache.get(dir);
      const hadPrevEntry = prev !== undefined;
      const hadColdBaseline = !hadPrevEntry && coldHeadBasisByDir.has(dir);
      const coldBaseline = hadColdBaseline ? (coldHeadBasisByDir.get(dir) ?? null) : null;
      coldHeadBasisByDir.delete(dir);
      gitWorkBasisCache.delete(dir);
      if (gitWorkBasisCache.size >= GIT_WORK_BASIS_CACHE_MAX) {
        const oldest = gitWorkBasisCache.keys().next().value;
        if (oldest !== undefined) gitWorkBasisCache.delete(oldest);
      }
      gitWorkBasisCache.set(dir, entry);

      const cacheSigChanged = hadPrevEntry ? entry.sig !== prev.sig : entry.sig !== 'null';
      const summaryChanged = hadPrevEntry
        ? entry.sig !== prev.sig
        : hadColdBaseline && entry.sig !== buildAssumedColdCleanSig(coldBaseline);

      if (!hadPrevEntry || cacheSigChanged || summaryChanged) {
        notifyWorkBasisListeners({
          dir,
          hadPrevEntry,
          cacheSigChanged,
          summaryChanged,
          value: entry.value,
          at: entry.at,
        });
      }
    }
    return entry;
  });
  pendingProbes.set(dir, holder);
  return holder.promise;
}

export function buildWorkBasisSignatureFromDirs(dirs: readonly string[]): string {
  if (dirs.length === 0) return 'empty';
  return [...dirs]
    .sort()
    .map(dir => `${dir}:${gitWorkBasisCache.get(dir)?.sig ?? 'none'}`)
    .join('\n');
}

export function scheduleTrackedWorkBasisDirsRefresh(
  dirs: readonly TrackedWorkBasisDir[],
  now = Date.now(),
): string {
  if (dirs.length === 0) return 'empty';
  for (const item of dirs) {
    const ttlMs = item.hasRunning ? GIT_WORK_BASIS_RUNNING_TTL_MS : GIT_WORK_BASIS_IDLE_TTL_MS;
    const cached = gitWorkBasisCache.get(item.dir);
    if (!cached || !isWorkBasisEntryFresh(cached, now, ttlMs, item.hasRunning, item.maxUpdatedAt)) {
      void startGitWorkBasisProbe(item.dir, item.hasRunning);
    }
  }
  return buildWorkBasisSignatureFromDirs(dirs.map(d => d.dir));
}

import { stat } from 'node:fs/promises';
import {
  buildOwnerIssueStateProjection,
  classifySystemFeedItem,
  extractIssueStage,
  isClosedIssueStatus,
  isSystemAlertEvent,
  isSystemAlertKind,
  issueArtifactFileHints,
  mapFormatToArtifactKind,
  mergeBlockedBy,
  normalizeIssueStatus,
  parseParticipants,
  resolveCanonicalIssueResult,
  resolveDeliverableTabUpdatedAt,
  stripCodeFromMarkdown,
  type OwnerIssueStateRecord,
  type OwnerSignal,
  type WireActor,
  type WireActorRuntimeState,
  type WireFeedItem,
  type WireIssue,
  type WireReceipt,
} from '../../../store/src/index.ts';
import {
  clearHardenedGitCache,
  isOwnerInboxMessage,
  isTrustedOwnerSenderId,
  parseActorWorkspaceBindingJson,
  readFastGitHeadBasisSync,
  redactSecrets,
  RELEASE_CANARY_ACTOR_ID,
  runHardenedGit,
} from '../../../platform/src/index.ts';
import {
  canonicalizeDeliverablePath,
  extractFileLinksFromText,
  type DeliverablePathNormOptions,
} from '../deliverables.ts';

export interface InboxRow {
  seq: number; target_actor_id: string; sender_id: string; kind: string;
  ref_id: string | null; payload: string; created_at: number; deliver_at?: number | null;
  drained_at?: number | null;
  console_seen_at?: number | null;
}
export interface MessageMetaRow {
  id: string; actor_id: string; role: string; kind: string;
  summary: string; trace_id: string | null; created_at: number; meta: string;
}
export interface RawIssueRow {
  id: string; num: number; title: string; body: string; status: string; priority: number;
  assignee_id: string | null; parent_id: string | null;
  created_by?: string; participants?: string; defer_until?: number | null;
  created_at: number; updated_at: number; meta: string;
  owner_signal?: string | null; notify_at?: number | null; owner_exposed_at?: number | null;
}

const VALID_ISSUE_STATES = new Set([
  'todo', 'doing', 'done', 'cancelled',
  'open', 'in_progress', 'blocked', 'closed', 'not_planned',
]);
export const INTERNAL_INBOX_KINDS = new Set([
  'wait.satisfied', 'idle_sweep', 'memory.changed', 'drain', 'seen', 'settings.update', 'alarm', 'issue.read', 'issue.request',
]);
export { RELEASE_CANARY_ACTOR_ID };
export const EXITED_ACTOR_STATUSES = new Set(['exited', 'closed', 'killed']);

export function isReleaseCanaryActorId(actorId: unknown): boolean {
  return typeof actorId === 'string' && actorId.trim() === RELEASE_CANARY_ACTOR_ID;
}

export function isReleaseCanaryFeedItem(item: Pick<WireFeedItem, 'from' | 'to' | 'about'>): boolean {
  return (
    isReleaseCanaryActorId(item.from) ||
    isReleaseCanaryActorId(item.to) ||
    isReleaseCanaryActorId(item.about)
  );
}
const UI_ISSUE_META_KEYS = new Set([
  'stage', 'approvalVersion', 'spendAmount',
  'due', 'latestReceipt', 'closeReason', 'files', 'decidedBy', 'filer',
  'bodyUpdatedAt', 'specState',
]);

export function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function safeParseObj(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || raw === '{}') return {};
  try { return asObj(JSON.parse(raw)); } catch { return {}; }
}

const ACTOR_META_SAFE_GIT_STRING_KEYS = new Set([
  'branch',
  'baseBranch',
  'worktreeBranch',
  'gitBranch',
  'baseCommit',
  'baseSha',
  'headSha',
  'commit',
  'commitSha',
]);
const ACTOR_META_SAFE_TEXT_KEYS = new Set([
  'slice',
  'sliceName',
  'role',
  'goal',
  'task',
  'summary',
  'objective',
]);
const ACTOR_META_SAFE_BOOL_KEYS = new Set([
  'dirty',
  'hasUncommittedChanges',
  'uncommitted',
  'bgRunning',
]);
const ACTOR_META_SAFE_COUNT_KEYS = new Set([
  'uncommittedCount',
  'dirtyCount',
  'modifiedCount',
  'backgroundTaskCount',
]);

export const GIT_WORK_BASIS_RUNNING_TTL_MS = 3_000;
export const GIT_WORK_BASIS_IDLE_TTL_MS = 5 * 60_000;
const GIT_WORK_BASIS_CACHE_MAX = 256;
const GIT_WORK_BASIS_CONFIG_TIMEOUT_MS = 500;
const GIT_WORK_BASIS_STATUS_TIMEOUT_MS = 1_500;
const GIT_WORK_BASIS_MAX_BUFFER_BYTES = 256 * 1024;
const FULL_GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

interface GitWorkBasisCacheEntry {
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

export function getCachedWorkBasisValue(dir: string): Record<string, unknown> | null {
  return gitWorkBasisCache.get(dir)?.value ?? null;
}

/** Clears the in-memory Git work-basis probe cache (primarily for deterministic tests). */
export function clearActorWorkBasisCache(): void {
  fenceActorWorkBasisEpoch();
}

function cleanSafeMetaString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

function sanitizeActorMeta(raw: unknown): Record<string, unknown> {
  const obj = asObj(raw);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (ACTOR_META_SAFE_GIT_STRING_KEYS.has(k)) {
      const cleaned = cleanSafeMetaString(v, k.toLowerCase().includes('branch') ? 256 : 64);
      if (cleaned) out[k] = cleaned;
    } else if (ACTOR_META_SAFE_TEXT_KEYS.has(k)) {
      const cleaned = cleanSafeMetaString(v, 256);
      if (cleaned) out[k] = redactSecrets(cleaned);
    } else if (ACTOR_META_SAFE_BOOL_KEYS.has(k)) {
      if (typeof v === 'boolean') out[k] = v;
    } else if (ACTOR_META_SAFE_COUNT_KEYS.has(k)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.floor(v);
    }
  }
  if (out.uncommittedCount === undefined && Array.isArray(obj.dirtyFiles)) {
    const count = obj.dirtyFiles.length;
    out.uncommittedCount = count;
    if (out.dirty === undefined && count > 0) out.dirty = true;
  }
  return out;
}

function extractWorkspaceMeta(rawWorkspaceJson: unknown): {
  meta: Record<string, unknown>;
  rootDir: string | null;
} {
  if (typeof rawWorkspaceJson !== 'string' || !rawWorkspaceJson.trim()) {
    return { meta: {}, rootDir: null };
  }
  const meta: Record<string, unknown> = {};
  let rootDir: string | null = null;
  const binding = parseActorWorkspaceBindingJson(rawWorkspaceJson);
  if (binding) {
    if (binding.kind === 'worktree') {
      const branch = cleanSafeMetaString(binding.branch, 256);
      if (branch) meta.branch = branch;
      const baseOid = cleanSafeMetaString(binding.baseOid, 64);
      if (baseOid) meta.baseCommit = baseOid;
      rootDir = binding.root;
    } else if (binding.kind === 'dir') {
      rootDir = binding.root;
    }
  }
  const rawObj = safeParseObj(rawWorkspaceJson);
  const rawBranch = cleanSafeMetaString(rawObj.branch, 256);
  if (rawBranch && !meta.branch) meta.branch = rawBranch;
  const rawBaseBranch = cleanSafeMetaString(rawObj.baseBranch, 256);
  if (rawBaseBranch) meta.baseBranch = rawBaseBranch;
  const rawBaseCommit = cleanSafeMetaString(rawObj.baseCommit ?? rawObj.baseOid ?? rawObj.baseSha, 64);
  if (rawBaseCommit && !meta.baseCommit) meta.baseCommit = rawBaseCommit;
  const rawHeadSha = cleanSafeMetaString(rawObj.headSha, 64);
  if (rawHeadSha) meta.headSha = rawHeadSha;
  if (!rootDir && typeof rawObj.root === 'string' && rawObj.root.trim()) {
    rootDir = rawObj.root.trim();
  }
  return { meta, rootDir };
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

function isWorkBasisEntryFresh(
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

function resolveColdHeadBasis(dir: string): { branch?: string; headSha?: string } | null {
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

function startGitWorkBasisProbe(dir: string, probedForRunning: boolean): Promise<GitWorkBasisCacheEntry> {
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

function buildWorkBasisSignatureFromDirs(dirs: readonly string[]): string {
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

interface BatchDirRequest {
  dir: string;
  ttlMs: number;
  hasRunning: boolean;
  maxUpdatedAt: number;
  targets: Array<{ actorId?: string; target: Record<string, unknown>; meta: Record<string, unknown> }>;
}

interface TargetBasisRef {
  dir: string;
  ttlMs: number;
  isRunning: boolean;
  updatedAt: number;
  meta: Record<string, unknown>;
}

// Keep SQLite projection synchronous. Await only the selected actors' Git metadata
// when blocking resolution is requested; SWR/non-blocking callers return cached or
// fast `.git/HEAD` basis immediately and refresh asynchronously in the background.
export class ActorWorkBasisBatch {
  private readonly byDir = new Map<string, BatchDirRequest>();
  private readonly byTarget = new WeakMap<object, TargetBasisRef>();
  private readonly targetExpiresAt = new WeakMap<object, number>();
  private readonly allowStaleWhileRevalidate: boolean;
  private readonly nonBlockingCold: boolean;
  expiresAt = Infinity;

  constructor(opts: { allowStaleWhileRevalidate?: boolean; nonBlockingCold?: boolean } = {}) {
    this.allowStaleWhileRevalidate = opts.allowStaleWhileRevalidate === true;
    this.nonBlockingCold = opts.nonBlockingCold === true;
  }

  add(
    dir: string,
    target: Record<string, unknown>,
    meta: Record<string, unknown>,
    actorInfo?: ActorWorkBasisInfo,
  ): void {
    const isRunning = actorInfo ? actorInfo.status === 'running' : true;
    const ttlMs = resolveActorWorkBasisTtlMs(isRunning ? 'running' : 'idle');
    const updatedAt =
      typeof actorInfo?.updatedAt === 'number' && Number.isFinite(actorInfo.updatedAt)
        ? actorInfo.updatedAt
        : 0;
    const actorId = typeof actorInfo?.id === 'string' && actorInfo.id.trim() ? actorInfo.id.trim() : undefined;
    this.byTarget.set(target, { dir, ttlMs, isRunning, updatedAt, meta });

    let req = this.byDir.get(dir);
    if (!req) {
      req = {
        dir,
        ttlMs,
        hasRunning: isRunning,
        maxUpdatedAt: updatedAt,
        targets: [],
      };
      this.byDir.set(dir, req);
    } else {
      req.ttlMs = Math.min(req.ttlMs, ttlMs);
      req.hasRunning = req.hasRunning || isRunning;
      req.maxUpdatedAt = Math.max(req.maxUpdatedAt, updatedAt);
    }
    req.targets.push({ ...(actorId ? { actorId } : {}), target, meta });
  }

  targetNeedsBlockingProbe(target: unknown, now = Date.now()): boolean {
    if (!target || typeof target !== 'object') return false;
    const ref = this.byTarget.get(target);
    if (!ref) return false;
    const cached = gitWorkBasisCache.get(ref.dir);
    if (cached && isWorkBasisEntryFresh(cached, now, ref.ttlMs, ref.isRunning, ref.updatedAt)) {
      return false;
    }
    if (this.allowStaleWhileRevalidate && (cached || this.nonBlockingCold)) {
      return false;
    }
    return true;
  }

  prewarmBlockingProbes(now = Date.now()): void {
    for (const req of this.byDir.values()) {
      const cached = gitWorkBasisCache.get(req.dir);
      if (!cached || !isWorkBasisEntryFresh(cached, now, req.ttlMs, req.hasRunning, req.maxUpdatedAt)) {
        void startGitWorkBasisProbe(req.dir, req.hasRunning);
      }
    }
  }

  resolveTargetNonBlocking(target: unknown, now = Date.now()): number {
    if (!target || typeof target !== 'object') return Infinity;
    const ref = this.byTarget.get(target);
    if (!ref) return Infinity;
    const cached = gitWorkBasisCache.get(ref.dir);
    if (!cached) {
      const coldBasis = resolveColdHeadBasis(ref.dir);
      if (coldBasis) {
        (target as Record<string, unknown>).meta = { ...coldBasis, ...ref.meta };
      }
      void startGitWorkBasisProbe(ref.dir, ref.isRunning);
      this.targetExpiresAt.set(target, now);
      return now;
    }
    if (cached.value) {
      (target as Record<string, unknown>).meta = { ...cached.value, ...ref.meta };
    }
    if (isWorkBasisEntryFresh(cached, now, ref.ttlMs, ref.isRunning, ref.updatedAt)) {
      const exp = cached.at + ref.ttlMs;
      this.targetExpiresAt.set(target, exp);
      return exp;
    }
    void startGitWorkBasisProbe(ref.dir, ref.isRunning);
    this.targetExpiresAt.set(target, now);
    return now;
  }

  getExpiresAtForTarget(target: unknown, fallback = this.expiresAt): number {
    if (!target || typeof target !== 'object') return fallback;
    return this.targetExpiresAt.get(target) ?? fallback;
  }

  getTrackedDirs(): TrackedWorkBasisDir[] {
    return [...this.byDir.values()]
      .sort((a, b) => a.dir.localeCompare(b.dir))
      .map(req => {
        const seenIds = new Set<string>();
        const actors: TrackedWorkBasisActorMeta[] = [];
        for (const t of req.targets) {
          if (t.actorId && !seenIds.has(t.actorId)) {
            seenIds.add(t.actorId);
            actors.push({ id: t.actorId, baseMeta: t.meta });
          }
        }
        return {
          dir: req.dir,
          hasRunning: req.hasRunning,
          maxUpdatedAt: req.maxUpdatedAt,
          ...(actors.length > 0 ? { actors } : {}),
        };
      });
  }

  getSignature(): string {
    return buildWorkBasisSignatureFromDirs([...this.byDir.keys()]);
  }

  async resolve(): Promise<void> {
    if (this.byDir.size === 0) return;
    const now = Date.now();
    const pending: Promise<void>[] = [];

    for (const req of this.byDir.values()) {
      const cached = gitWorkBasisCache.get(req.dir);
      if (cached && isWorkBasisEntryFresh(cached, now, req.ttlMs, req.hasRunning, req.maxUpdatedAt)) {
        const exp = cached.at + req.ttlMs;
        this.expiresAt = Math.min(this.expiresAt, exp);
        for (const item of req.targets) {
          if (cached.value) item.target.meta = { ...cached.value, ...item.meta };
          this.targetExpiresAt.set(item.target, exp);
        }
        continue;
      }
      if (this.allowStaleWhileRevalidate && cached) {
        void startGitWorkBasisProbe(req.dir, req.hasRunning);
        this.expiresAt = Math.min(this.expiresAt, now);
        for (const item of req.targets) {
          if (cached.value) item.target.meta = { ...cached.value, ...item.meta };
          this.targetExpiresAt.set(item.target, now);
        }
        continue;
      }
      if (this.nonBlockingCold && !cached) {
        const coldBasis = resolveColdHeadBasis(req.dir);
        void startGitWorkBasisProbe(req.dir, req.hasRunning);
        this.expiresAt = Math.min(this.expiresAt, now);
        for (const item of req.targets) {
          if (coldBasis) item.target.meta = { ...coldBasis, ...item.meta };
          this.targetExpiresAt.set(item.target, now);
        }
        continue;
      }
      pending.push(
        startGitWorkBasisProbe(req.dir, req.hasRunning).then(entry => {
          const exp = entry.at + req.ttlMs;
          this.expiresAt = Math.min(this.expiresAt, exp);
          for (const item of req.targets) {
            if (entry.value) item.target.meta = { ...entry.value, ...item.meta };
            this.targetExpiresAt.set(item.target, exp);
          }
        }),
      );
    }

    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }
}

const LEGACY_SNAKE_ACTOR_KEYS = [
  'parent_id',
  'project_id',
  'issue_id',
  'status_line',
  'hold_reason',
  'work_dir',
  'budget_cents',
  'spent_cents',
  'updated_at',
  'delegated_at',
  'workspace_json',
] as const;

export function toCompatActor(
  actor: WireActor & {
    status_line?: string | null;
    hold_reason?: string | null;
    workspace_json?: string | null;
    meta?: Record<string, unknown> | null;
    activeTurnStartedAt?: number | null;
    boundIssuesJson?: string | null;
  },
  runtimeState?: WireActorRuntimeState | null,
  workBasis?: ActorWorkBasisBatch,
  payload?: Record<string, unknown>,
  activeTurnStartedAt?: number | null,
): Record<string, unknown> {
  const {
    meta: rawMeta,
    workspace_json: rawWorkspaceJson,
    parent_id: _parentId,
    project_id: _projectId,
    issue_id: _issueId,
    boundIssuesJson,
    status_line: _statusLine,
    hold_reason: _holdReason,
    work_dir: _workDir,
    budget_cents: _budgetCents,
    spent_cents: _spentCents,
    updated_at: _updatedAt,
    ...restActor
  } = actor;
  let cleanPayload: Record<string, unknown> | undefined;
  if (payload) {
    cleanPayload = { ...payload };
    for (const key of LEGACY_SNAKE_ACTOR_KEYS) delete cleanPayload[key];
    delete cleanPayload.meta;
  }
  const budgetRaw = Number(actor.budget_cents ?? -1);
  const { meta: workspaceMeta, rootDir: workspaceRoot } = extractWorkspaceMeta(rawWorkspaceJson);
  const explicitMeta = sanitizeActorMeta(rawMeta);
  const mergedMeta: Record<string, unknown> = {
    ...workspaceMeta,
    ...explicitMeta,
  };
  const resolvedTurnStartedAt =
    typeof activeTurnStartedAt === 'number' && Number.isFinite(activeTurnStartedAt) && activeTurnStartedAt > 0
      ? activeTurnStartedAt
      : typeof actor.activeTurnStartedAt === 'number' && Number.isFinite(actor.activeTurnStartedAt) && actor.activeTurnStartedAt > 0
        ? actor.activeTurnStartedAt
        : null;
  const mapped = {
    ...cleanPayload,
    ...restActor,
    parentId: actor.parent_id ?? null,
    projectId: actor.project_id ?? null,
    issueId: actor.issue_id ?? null,
    ...(boundIssuesJson && boundIssuesJson !== '[]' ? { issueIds: JSON.parse(boundIssuesJson) } : {}),
    statusLine: actor.status_line ?? null,
    holdReason: actor.hold_reason ?? null,
    workDir: actor.work_dir ?? null,
    budgetCents: budgetRaw < 0 ? null : budgetRaw,
    spentCents: Number(actor.spent_cents ?? 0),
    updatedAt: Number(actor.updated_at ?? 0),
    ...(resolvedTurnStartedAt !== null ? { activeTurnStartedAt: resolvedTurnStartedAt } : {}),
    ...(Object.keys(mergedMeta).length > 0 ? { meta: mergedMeta } : {}),
    ...(runtimeState !== undefined ? { runtimeState } : {}),
  };
  const dir = actor.work_dir ?? workspaceRoot;
  if (workBasis && typeof dir === 'string' && dir.trim() && !dir.includes('\0')) {
    workBasis.add(dir.trim(), mapped, mergedMeta, {
      id: actor.id,
      status: actor.status,
      updatedAt: Number(actor.updated_at ?? 0),
    });
  }
  return mapped;
}

export function extractIssueArtifactTabs(
  issue: WireIssue,
  deliverableAtByPath?: ReadonlyMap<string, number>,
  unreadCutoverAt = 0,
  normOpts?: DeliverablePathNormOptions,
  latestCloseEvent?: { summary: string } | null,
): Array<Record<string, unknown>> {
  const tabs: Array<Record<string, unknown>> = [];
  const seenPaths = new Set<string>();
  const addTab = (rawPath: string, label: string, fmt: string) => {
    const p = canonicalizeDeliverablePath(rawPath, normOpts);
    if (!p || seenPaths.has(p)) return;
    seenPaths.add(p);
    const updatedAt = resolveDeliverableTabUpdatedAt(deliverableAtByPath, p, unreadCutoverAt);
    tabs.push({
      id: `path:${p}`,
      label: label || p.split('/').pop() || p,
      kind: mapFormatToArtifactKind(fmt, rawPath),
      path: p,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    });
  };
  const meta = asObj(issue.meta);
  if (Array.isArray(meta.files)) {
    for (const [p, { label, format }] of issueArtifactFileHints(meta.files)) addTab(p, label, format);
  }
  const resultText = resolveCanonicalIssueResult(latestCloseEvent ?? null, meta) ?? '';
  const combined = resultText ? `${issue.body ?? ''}\n${resultText}` : (issue.body ?? '');
  if (combined.includes('![[')) {
    const stripped = stripCodeFromMarkdown(combined);
    for (const f of extractFileLinksFromText(stripped, normOpts ?? {})) {
      if (f.kind !== 'embed') continue;
      addTab(f.path, f.name, f.format);
    }
  }
  return tabs;
}

function slimIssueMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) if (UI_ISSUE_META_KEYS.has(k)) out[k] = v;
  return out;
}

export function toCompatIssueSummary(
  issue: WireIssue,
  artifactTabs: Array<Record<string, unknown>> = [],
  depBlockedBy?: readonly string[],
  derivedReceipt?: WireReceipt | null,
  hasLiveInbox?: boolean,
  ownerState?: OwnerIssueStateRecord | null,
  latestUnreadSeq?: number,
  openRequestCount?: number,
  hasUnseenDelayed?: boolean,
): Record<string, unknown> {
  const rawBody = typeof issue.body === 'string' ? issue.body.trim() : '';
  const bodyPreview = rawBody.length <= 80 ? rawBody : rawBody.slice(0, 80);
  const fullMeta = asObj(issue.meta);
  const statusStr = typeof issue.status === 'string' ? issue.status : 'todo';
  const canonical = normalizeIssueStatus(statusStr, fullMeta) ?? 'todo';
  const state = VALID_ISSUE_STATES.has(statusStr) ? statusStr : canonical;
  const closed = isClosedIssueStatus(state);
  const rawReceipt = fullMeta.latestReceipt;
  const metaReceipt = rawReceipt && typeof rawReceipt === 'object' && !Array.isArray(rawReceipt) ? rawReceipt : null;
  const latestReceipt = closed ? null : hasLiveInbox ? (derivedReceipt ?? null) : (derivedReceipt ?? metaReceipt);
  const stage = extractIssueStage(fullMeta) ?? issue.stage ?? null;
  const blockedBy = mergeBlockedBy(depBlockedBy, issue.blockedBy, Array.isArray(fullMeta.blockedBy) ? fullMeta.blockedBy : undefined);
  const deferUntil = typeof issue.defer_until === 'number' ? issue.defer_until : (typeof issue.deferUntil === 'number' ? issue.deferUntil : null);
  const participants = parseParticipants(issue.participants ?? fullMeta.participants);
  const createdBy = issue.created_by ?? issue.createdBy ?? (typeof fullMeta.created_by === 'string' ? fullMeta.created_by : null);
  const hasOwnerExposedField = 'owner_exposed_at' in issue || 'ownerExposedAt' in issue;
  const rawOwnerExposed = issue.owner_exposed_at ?? issue.ownerExposedAt;
  const ownerExposedAt = typeof rawOwnerExposed === 'number' && Number.isFinite(rawOwnerExposed) ? rawOwnerExposed : null;
  const column = issue.column ?? (closed ? 'done' : canonical === 'doing' || stage === 'doing' ? 'doing' : 'queued');
  const { owner_signal: _signal, notify_at: _notify, ...ownerProj } = buildOwnerIssueStateProjection(
    {
      status: canonical,
      state: closed ? 'closed' : 'open',
      owner_signal: issue.owner_signal ?? issue.ownerSignal ?? null,
      assignee_id: issue.assignee_id ?? null,
      notify_at: issue.notify_at ?? issue.notifyAt ?? 0,
      meta: fullMeta,
    },
    ownerState,
    latestUnreadSeq,
    openRequestCount,
    hasUnseenDelayed,
  );
  return {
    id: issue.id, num: issue.num, title: issue.title, status: canonical, state, stage, column,
    priority: Number(issue.priority ?? 2),
    assigneeId: issue.assignee_id ?? null, parentId: issue.parent_id ?? null,
    ...(createdBy ? { createdBy } : {}),
    ...(hasOwnerExposedField ? { ownerExposedAt } : {}),
    participants, deferUntil, blockedBy,
    ...ownerProj,
    createdAt: Number(issue.created_at ?? issue.createdAt ?? 0),
    updatedAt: Number(issue.updated_at ?? issue.updatedAt ?? 0),
    bodyPreview, hasArtifacts: artifactTabs.length > 0, artifactCount: artifactTabs.length, artifactTabs,
    meta: slimIssueMeta(fullMeta), latestReceipt,
  };
}

export function resolveCompatMessageSenderAndRole(
  sysKind: string | null,
  isOwnerMsg: boolean,
  senderId: string,
  lookupActorName: (id: string) => string | undefined,
): { senderName: string; role: 'system' | 'user' | 'assistant' | 'agent' } {
  const senderName =
    sysKind === 'hook'
      ? 'Hook'
      : sysKind === 'external'
        ? 'External'
        : sysKind === 'alert' || sysKind === 'system'
          ? 'System'
          : isOwnerMsg
            ? 'Owner'
            : (lookupActorName(senderId) ?? senderId);
  const role = sysKind ? 'system' : isOwnerMsg ? 'user' : senderId === 'root' ? 'assistant' : 'agent';
  return { senderName, role };
}

export function resolveIssueClosedCompatSender(
  rawSenderId: string,
  lookupActorName: (id: string) => string | undefined,
  rootActorId?: string,
): { senderId: string; senderName: string; role: 'system' } {
  const senderId = rawSenderId === 'root' && rootActorId ? rootActorId : rawSenderId;
  const senderName = isTrustedOwnerSenderId(senderId)
    ? 'Owner'
    : (lookupActorName(senderId) ?? senderId);
  return { senderId, senderName, role: 'system' };
}

export function messageThreadId(issueId: string | null | undefined, inboxTarget: string | undefined, rootId: string): string {
  if (issueId) return issueId;
  return inboxTarget && inboxTarget !== 'root' && inboxTarget !== rootId && inboxTarget !== 'user'
    ? `actor:${inboxTarget}` : 'main';
}

export interface CompatFeedMessageExtras {
  seenAt?: number | null;
  signal?: OwnerSignal;
  event?: string;
  severity?: string;
  detail?: string;
  alert?: boolean;
  payloadKind?: string;
  replyTo?: string;
  turnId?: string;
  durationMs?: number;
  steps?: unknown[];
  status?: string;
}

export function toCompatMessageFromFeed(
  item: WireFeedItem,
  actorNames: ReadonlyMap<string, string>,
  clientMutationIdOverride?: string,
  extra?: CompatFeedMessageExtras,
  rootId = 'root',
): Record<string, unknown> {
  const rawText = item.text ?? '';
  const isIssueClosedEvent =
    item.inboxKind === 'issue.closed' || (item.kind as string) === 'issue.closed';
  const event =
    (typeof item.event === 'string' && item.event.trim() ? item.event.trim() : undefined) ??
    (typeof extra?.event === 'string' && extra.event.trim() ? extra.event.trim() : undefined);
  const severity =
    typeof extra?.severity === 'string' && extra.severity.trim() ? extra.severity.trim() : undefined;
  const isAlert =
    !isIssueClosedEvent &&
    (item.author?.kind === 'alert' ||
      isSystemAlertKind(item.alertKind) ||
      isSystemAlertKind(extra?.payloadKind) ||
      extra?.alert === true ||
      isSystemAlertEvent(event));
  const sysKind = isIssueClosedEvent
    ? null
    : item.kind === 'event'
      ? (item.author?.kind === 'hook' || item.author?.kind === 'external' || item.author?.kind === 'alert'
          ? item.author.kind
          : isAlert
            ? 'alert'
            : 'system')
      : isAlert
        ? 'alert'
        : classifySystemFeedItem(
            rawText,
            {
              ...(event ? { event } : {}),
              ...(extra?.payloadKind ? { kind: extra.payloadKind } : {}),
              ...(extra?.alert === true ? { alert: true } : {}),
            },
            item.from,
            item.alertKind,
          );
  const rawSenderId = item.from || (item.kind === 'user' ? 'user' : 'root');
  const isOwnerMsg =
    !sysKind && !isIssueClosedEvent && isOwnerInboxMessage({ senderId: rawSenderId, kind: item.kind });
  const resolved = isIssueClosedEvent
    ? resolveIssueClosedCompatSender(rawSenderId, (id) => actorNames.get(id), rootId)
    : {
        senderId: sysKind ?? (isOwnerMsg ? 'user' : rawSenderId),
        ...resolveCompatMessageSenderAndRole(
          sysKind,
          isOwnerMsg,
          sysKind ?? (isOwnerMsg ? 'user' : rawSenderId),
          (id) => actorNames.get(id),
        ),
      };
  const { senderId, senderName, role } = resolved;
  const rawCmid = clientMutationIdOverride ?? item.clientMutationId;
  const cmid = typeof rawCmid === 'string' && rawCmid.trim() ? rawCmid.trim() : undefined;
  const seenAt = extra && 'seenAt' in extra ? extra.seenAt : item.seenAt;
  const signal = extra?.signal ?? item.signal;
  const closeStatus =
    isIssueClosedEvent
      ? ((typeof item.status === 'string' && item.status.trim() ? item.status.trim() : undefined) ??
          (typeof extra?.status === 'string' && extra.status.trim() ? extra.status.trim() : undefined))
      : undefined;
  const detail = item.detail ?? extra?.detail;
  const replyTo = item.replyTo ?? extra?.replyTo;
  const turnId = item.turnId ?? extra?.turnId;
  const durationMs = item.durationMs ?? extra?.durationMs;
  const steps =
    Array.isArray(item.steps) && item.steps.length > 0
      ? item.steps
      : Array.isArray(extra?.steps) && extra.steps.length > 0
        ? extra.steps
        : undefined;
  const metaObj: Record<string, unknown> = {
    ...(sysKind === 'alert' || isAlert ? { kind: 'alert' } : {}),
    ...(closeStatus ? { status: closeStatus } : {}),
    ...(detail ? { detail } : {}),
    ...(event ? { event } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(severity ? { severity } : {}),
    ...(turnId ? { turnId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(steps ? { steps } : {}),
  };
  return {
    id: item.ref || `feed-${item.seq}`, seq: item.seq, threadId: messageThreadId(item.about, item.ref?.startsWith('inbox:') ? item.to : undefined, rootId),
    issueId: item.about ?? null, senderId, senderName,
    role,
    ...(sysKind ? { kind: sysKind } : isIssueClosedEvent ? { kind: 'issue.closed' } : {}), text: rawText, createdAt: Number(item.at ?? 0),
    ...(seenAt !== undefined ? { seenAt } : {}),
    ...(signal ? { signal } : {}),
    ...(item.receipt ? { receipt: item.receipt } : {}), ...(cmid ? { clientMutationId: cmid } : {}),
    ...(Object.keys(metaObj).length > 0 ? { meta: metaObj } : {}),
  };
}

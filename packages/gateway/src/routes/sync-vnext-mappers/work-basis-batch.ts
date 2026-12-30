import {
  buildWorkBasisSignatureFromDirs,
  getCachedWorkBasisEntry,
  isWorkBasisEntryFresh,
  resolveActorWorkBasisTtlMs,
  resolveColdHeadBasis,
  startGitWorkBasisProbe,
  type ActorWorkBasisInfo,
  type TrackedWorkBasisActorMeta,
  type TrackedWorkBasisDir,
} from './work-basis-cache.ts';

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
    const cached = getCachedWorkBasisEntry(ref.dir);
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
      const cached = getCachedWorkBasisEntry(req.dir);
      if (!cached || !isWorkBasisEntryFresh(cached, now, req.ttlMs, req.hasRunning, req.maxUpdatedAt)) {
        void startGitWorkBasisProbe(req.dir, req.hasRunning);
      }
    }
  }

  resolveTargetNonBlocking(target: unknown, now = Date.now()): number {
    if (!target || typeof target !== 'object') return Infinity;
    const ref = this.byTarget.get(target);
    if (!ref) return Infinity;
    const cached = getCachedWorkBasisEntry(ref.dir);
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
      const cached = getCachedWorkBasisEntry(req.dir);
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

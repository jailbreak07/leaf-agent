// Execution-side, host-local admission. The health journal is asynchronous and cannot
// serialize selection with reservation. Keep one empty, uniquely named file per live
// lease instead. Only admission needs the short lock; release can only reduce load.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizeCliCatalogId } from '../../node/src/index.ts';
import { parseCanonicalCliDriverName, isProcessAlive, isZombieState, readProcessIdentity, withFileLock, withFileLockSync } from '../../platform/src/index.ts';
import {
  effectiveRuntimeMaxConcurrency,
  getBaseSlotMaxConcurrency,
  type RuntimeProfile, type RuntimeSelectionContext, type RuntimeSelectionOutcome, type RuntimeSnapshot,
} from './runtime-registry-policies.ts';

export const DEFAULT_ADMISSION_LOCK_TIMEOUT_MS = 1_000;

const lockOptions = { timeoutMs: DEFAULT_ADMISSION_LOCK_TIMEOUT_MS, pollMs: 5, orphanGraceMs: 250 };
const admissions = new Map<string, Promise<void>>();
let selfOwner: string | undefined;
// A release can race a short-lived filesystem error such as EBUSY. Keep the
// path in a process-wide pending set so another RuntimeCapacity instance in
// this process can retry cleanup and exclude the released lease meanwhile.
const pendingLocalLeaseCleanup = new Set<string>();

export interface RuntimeReservation {
  outcome: RuntimeSelectionOutcome;
  release?: () => void;
}

interface LeaseCounts {
  readonly total: Map<string, number>;
  readonly root: Map<string, number>;
}

function ownerAlive(pid: number, start: string): boolean {
  // Linux exposes a cheap start tick to distinguish recycled PIDs. On other
  // platforms avoid spawning ps/PowerShell on every poll.
  if (process.platform === 'linux') {
    const live = readProcessIdentity(pid);
    if (live) return !isZombieState(live.state) && live.state !== 'X' && (start === '-' || start === live.startTime);
  }
  return isProcessAlive(pid);
}

// The menu advertises ordinary slots. Only root admission can use the same
// single overflow slot as the runner and runtime registry, under the same CLI lock.
export function cliCapacity(settings: Record<string, unknown>, driver: string, actorKind?: RuntimeSelectionContext['actorKind']) {
  const limits = settings.cliMaxConcurrent;
  const id = normalizeCliCatalogId(parseCanonicalCliDriverName(driver) ?? driver);
  if (!id || !limits || typeof limits !== 'object') return;
  const limit = (limits as Record<string, unknown>)[id];
  if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) {
    return { id, limit: effectiveRuntimeMaxConcurrency(limit, { actorKind }) };
  }
}

export class RuntimeCapacity {
  private readonly dir: string;
  private readonly lastAcquiredPath: string;
  private readonly owner: string;
  private readonly keys = new Map<string, string>();

  constructor(locksDir: string, profiles: readonly RuntimeProfile[] = []) {
    this.dir = path.join(locksDir, 'runtime-capacity');
    this.lastAcquiredPath = path.join(this.dir, 'last-acquired.json');
    // The process start tick is immutable for the lifetime of this module.
    const start = selfOwner === undefined && process.platform === 'linux' ? readProcessIdentity(process.pid)?.startTime : undefined;
    this.owner = selfOwner ??= `${process.pid}.${start ?? '-'}`;
    for (const { id } of profiles) this.keys.set(id, createHash('sha256').update(id).digest('hex'));
  }

  private countLeases(files: string[], stale?: string[]): LeaseCounts {
    const total = new Map<string, number>();
    const root = new Map<string, number>();
    const owners = new Map<string, boolean>([[this.owner, true]]);
    for (const file of files) {
      // The role suffix was added after the original lease format. Unsuffixed
      // leases remain ordinary worker leases for backwards compatibility.
      const match = /^(\d+)\.(\d+|-)\.([a-f0-9]{64})\.[a-f0-9-]{36}(?:\.(root|worker|command))?$/.exec(file);
      if (!match) continue;
      const [, pid, start, key, role] = match;
      const owner = `${pid}.${start}`;
      if (!owners.has(owner)) owners.set(owner, ownerAlive(Number(pid), start!));
      const fullPath = path.join(this.dir, file);
      if (owner === this.owner && pendingLocalLeaseCleanup.has(fullPath)) {
        try {
          fs.rmSync(fullPath, { force: true });
          pendingLocalLeaseCleanup.delete(fullPath);
        } catch {
          // Exclude a released local lease until a later scan can remove it.
        }
        continue;
      }
      if (owners.get(owner)) {
        total.set(key!, (total.get(key!) ?? 0) + 1);
        if (role === 'root') root.set(key!, (root.get(key!) ?? 0) + 1);
      }
      else stale?.push(path.join(this.dir, file));
    }
    return { total, root };
  }

  private readLeaseCounts(reap: boolean): LeaseCounts {
    const stale = reap ? [] as string[] : undefined;
    let files: string[];
    try {
      files = fs.readdirSync(this.dir);
    } catch (err) {
      if (!reap && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { total: new Map<string, number>(), root: new Map<string, number>() };
      }
      throw err;
    }
    const counts = this.countLeases(files, stale);
    if (stale) for (const file of stale) fs.rmSync(file, { force: true });
    return counts;
  }

  private markLeaseCreated(file: string): void {
    pendingLocalLeaseCleanup.delete(file);
  }

  private releaseLease(file: string): void {
    pendingLocalLeaseCleanup.add(file);
    try {
      fs.rmSync(file, { force: true });
      pendingLocalLeaseCleanup.delete(file);
    } catch {
      // The next count scan retries this path and excludes it while pending.
    }
  }

  private readCounts(reap: boolean): Map<string, number> {
    return this.readLeaseCounts(reap).total;
  }

  private async readLeaseCountsAsync(reap: boolean): Promise<LeaseCounts> {
    const stale = reap ? [] as string[] : undefined;
    const files = await fsp.readdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (!reap && err.code === 'ENOENT') return [];
      throw err;
    });
    const counts = this.countLeases(files, stale);
    if (stale) for (const file of stale) await fsp.rm(file, { force: true });
    return counts;
  }

  private async readCountsAsync(reap: boolean): Promise<Map<string, number>> {
    return (await this.readLeaseCountsAsync(reap)).total;
  }

  private readLastAcquired(contents?: string): Map<string, number> {
    const marks = new Map<string, number>();
    try {
      const parsed = JSON.parse(contents ?? fs.readFileSync(this.lastAcquiredPath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return marks;
      const runtimes = (parsed as Record<string, unknown>).runtimes;
      if (!runtimes || typeof runtimes !== 'object' || Array.isArray(runtimes)) return marks;
      for (const [id, value] of Object.entries(runtimes as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value)) marks.set(id, value);
      }
    } catch {
      // The marker is an optimization. A missing or corrupt marker falls back
      // to the snapshot's in-memory lastUsedAt and profile-id tie-break.
    }
    return marks;
  }

  private nextMarker(runtimeId: string, marks: Map<string, number>) {
    let latest = 0;
    for (const mark of marks.values()) latest = Math.max(latest, mark);
    const acquiredAt = Math.max(Date.now(), latest + 1);
    marks.set(runtimeId, acquiredAt);
    return JSON.stringify({ version: 1, runtimes: Object.fromEntries(marks) }) + '\n';
  }

  private async readHost(reap: boolean) {
    const [counts, contents] = await Promise.all([
      this.readLeaseCountsAsync(reap),
      fsp.readFile(this.lastAcquiredPath, 'utf8').catch(() => ''),
    ]);
    return { counts, marks: this.readLastAcquired(contents) };
  }

  /** Read-only outside admission. Local leases are included in the directory count. */
  project(snapshots: RuntimeSnapshot[], reap = false) {
    const counts = this.readLeaseCounts(reap);
    return this.applyCounts(snapshots, counts.total, this.readLastAcquired(), counts.root);
  }

  async projectAsync(snapshots: RuntimeSnapshot[]) {
    const { counts, marks } = await this.readHost(false);
    return this.applyCounts(snapshots, counts.total, marks, counts.root);
  }

  private applyCounts(
    snapshots: RuntimeSnapshot[],
    counts: Map<string, number>,
    lastAcquired: Map<string, number>,
    rootCounts: Map<string, number> = new Map(),
  ) {
    return snapshots.map((snap) => {
      const key = this.keys.get(snap.profile.id)!;
      const inFlight = Math.max(snap.inFlight, counts.get(key) ?? 0);
      const rootInFlightCount = Math.max(snap.rootInFlightCount ?? 0, rootCounts.get(key) ?? 0);
      const cap = getBaseSlotMaxConcurrency(snap);
      const marker = lastAcquired.get(snap.profile.id);
      const lastUsedAt =
        marker === undefined
          ? snap.lastUsedAt
          : snap.lastUsedAt === null
            ? marker
            : Math.max(snap.lastUsedAt, marker);
      return {
        ...snap, inFlight, lastUsedAt,
        ...(rootInFlightCount > 0 ? { rootInFlightCount } : {}),
        available: snap.state === 'active' ? Math.max(0, cap - inFlight) : 0,
      };
    });
  }

  // A CLI can span multiple accounts, or run without a registry. Use a separate
  // lease namespace so the two independent limits never double count each other.
  static forCli(settingsPath: string) {
    return new RuntimeCapacity(path.join(path.dirname(settingsPath), 'locks', 'cli'));
  }

  cliFull(
    id: string,
    limit: number,
    actorKindOrReap?: RuntimeSelectionContext['actorKind'] | boolean,
    reap = false,
  ) {
    const key = createHash('sha256').update(id).digest('hex');
    const actorKind = typeof actorKindOrReap === 'boolean' ? undefined : actorKindOrReap;
    const counts = this.readLeaseCounts(typeof actorKindOrReap === 'boolean' ? actorKindOrReap : reap);
    return this.roleAtCapacity(counts, key, limit, actorKind);
  }

  async cliFullAsync(id: string, limit: number, actorKind?: RuntimeSelectionContext['actorKind']) {
    const key = createHash('sha256').update(id).digest('hex');
    const counts = await this.readLeaseCountsAsync(false);
    return this.roleAtCapacity(counts, key, limit, actorKind);
  }

  private roleAtCapacity(
    counts: LeaseCounts,
    key: string,
    limit: number,
    actorKind?: RuntimeSelectionContext['actorKind'],
  ): boolean {
    const total = counts.total.get(key) ?? 0;
    const root = counts.root.get(key) ?? 0;
    if (actorKind === undefined) return total >= limit;
    const baseLimit = actorKind === 'root' ? Math.max(1, limit - 1) : limit;
    if (actorKind === 'root') return root >= 1 || total >= baseLimit + 1;
    return Math.max(0, total - root) >= baseLimit;
  }

  // Queue peers in this process instead of making all of them poll the same file.
  // Cross-process admission still uses the exact lock shared with sync callers.
  private async admit<T>(fn: () => Promise<T>, timeout?: Error): Promise<T> {
    const lock = path.join(this.dir, 'admission.lock');
    const previous = admissions.get(lock) ?? Promise.resolve();
    const pending = previous.then(() => withFileLock(lock, fn, {
      ...lockOptions, onTimeout: timeout ? () => timeout : undefined,
    }));
    const tail = pending.then(() => {}, () => {});
    admissions.set(lock, tail);
    try {
      return await pending;
    } finally {
      if (admissions.get(lock) === tail) admissions.delete(lock);
    }
  }

  async reserveCliAsync(id: string, limit: number, actorKind?: RuntimeSelectionContext['actorKind']) {
    const timeout = new Error('CLI capacity lock busy');
    const key = createHash('sha256').update(id).digest('hex');
    try {
      return await this.admit(async () => {
        if (this.roleAtCapacity(await this.readLeaseCountsAsync(true), key, limit, actorKind)) return;
        const file = this.leasePath(key, actorKind);
        await fsp.writeFile(file, '', { flag: 'wx', mode: 0o600 });
        this.markLeaseCreated(file);
        return async () => { this.releaseLease(file); };
      }, timeout);
    } catch (err) {
      if (err !== timeout) throw err;
    }
  }

  reserveCli(id: string, limit: number, actorKind?: RuntimeSelectionContext['actorKind']): (() => void) | undefined {
    const timeout = new Error('CLI capacity lock busy');
    try {
      return withFileLockSync(path.join(this.dir, 'admission.lock'), () => {
        if (this.cliFull(id, limit, actorKind, true)) return;
        const file = this.leasePath(createHash('sha256').update(id).digest('hex'), actorKind);
        fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
        this.markLeaseCreated(file);
        return () => this.releaseLease(file);
      }, { ...lockOptions, onTimeout: () => timeout });
    } catch (err) {
      if (err !== timeout) throw err;
    }
  }

  private leasePath(key: string, actorKind?: RuntimeSelectionContext['actorKind']) {
    const suffix = actorKind === 'root' ? '.root' : '';
    return path.join(this.dir, `${this.owner}.${key}.${randomUUID()}${suffix}`);
  }

  private plan(snapshots: RuntimeSnapshot[], select: (host: RuntimeSnapshot[]) => RuntimeSelectionOutcome,
    counts: Map<string, number>, marks: Map<string, number>, actorKind?: RuntimeSelectionContext['actorKind'],
    rootCounts: Map<string, number> = new Map()) {
    const outcome = select(this.applyCounts(snapshots, counts, marks, rootCounts));
    if (!outcome.ok) return { outcome };
    const file = this.leasePath(this.keys.get(outcome.runtime.id)!, actorKind);
    const temp = `${this.lastAcquiredPath}.tmp.${process.pid}.${randomUUID()}`;
    const marker = this.nextMarker(outcome.runtime.id, marks);
    return { outcome, file, temp, marker, release: () => this.releaseLease(file) };
  }

  reserve(
    snapshots: RuntimeSnapshot[],
    select: (host: RuntimeSnapshot[]) => RuntimeSelectionOutcome,
    actorKind?: RuntimeSelectionContext['actorKind'],
  ): RuntimeReservation {
    return withFileLockSync(path.join(this.dir, 'admission.lock'), () => {
      const counts = this.readLeaseCounts(true);
      const plan = this.plan(snapshots, select, counts.total, this.readLastAcquired(), actorKind, counts.root);
      if (!plan.file) return { outcome: plan.outcome };
      fs.writeFileSync(plan.file, '', { flag: 'wx', mode: 0o600 });
      this.markLeaseCreated(plan.file);
      try {
        fs.writeFileSync(plan.temp, plan.marker, { flag: 'wx', mode: 0o600 });
        fs.renameSync(plan.temp, this.lastAcquiredPath);
      } catch (err) {
        plan.release();
        try { fs.rmSync(plan.temp, { force: true }); } catch { /* best effort */ }
        throw err;
      }
      return { outcome: plan.outcome, release: plan.release };
    }, lockOptions);
  }

  reserveAsync(
    snapshots: () => RuntimeSnapshot[],
    select: (host: RuntimeSnapshot[]) => RuntimeSelectionOutcome,
    actorKind?: RuntimeSelectionContext['actorKind'],
  ): Promise<RuntimeReservation> {
    return this.admit(async () => {
      const { counts, marks } = await this.readHost(true);
      const plan = this.plan(snapshots(), select, counts.total, marks, actorKind, counts.root);
      if (!plan.file) return { outcome: plan.outcome };
      await fsp.writeFile(plan.file, '', { flag: 'wx', mode: 0o600 });
      this.markLeaseCreated(plan.file);
      try {
        await fsp.writeFile(plan.temp, plan.marker, { flag: 'wx', mode: 0o600 });
        await fsp.rename(plan.temp, this.lastAcquiredPath);
      } catch (err) {
        this.releaseLease(plan.file);
        await fsp.rm(plan.temp, { force: true }).catch(() => {});
        throw err;
      }
      return { outcome: plan.outcome, release: plan.release };
    });
  }
}

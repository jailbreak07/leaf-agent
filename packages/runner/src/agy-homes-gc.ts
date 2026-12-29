// Shared multi-runner-safe `agy-homes` garbage collector & periodic coordinator.
//
// Two-pass fail-closed design:
//  - Pass 1: Reclaim closed/exited/killed/orphan one-shot actor dirs (`dream-*`, `del-*`, and
//    sanitized `RELEASE_CANARY_ACTOR_ID`) with zero active leases under cross-process root lock.
//  - Pass 2: Inside persistent actor homes, prune ONLY positively-identified pre-compact
//    superseded `conversations/<uuid>.db*` and `brain/<uuid>` (and their superseded descendants,
//    never touching live subagents, unknown UUIDs, or auth/settings/builtin files) plus idle
//    bloated `conversation_summaries.db*` (>64 MiB when no protected session has descendants),
//    using atomic quarantine-rename inside the root lock and async deletion outside the lock.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  cleanupActorLeaseDir,
  cleanupOrphanQuarantines,
  DEFAULT_MAX_LEASE_AGE_MS,
  hasLiveActiveLease,
  isOwnedProcessAlive,
  isStrictlyInsideRoot,
  makeQuarantinePath,
  markQuarantineInFlight,
  removeQuarantinedPath,
  resolveEphemeralHomeRoot,
  withPersistentHomeRootLock,
} from '../../harness/src/index.ts';
import { renameWithRetry, rmWithRetry } from '../../platform/src/index.ts';
import {
  type ActorDbRow,
  type AgyHomeArtifactCandidate,
  type AgyHomeCandidate,
  canOpenStateDbReadOnly,
  computeDirSizeBytes,
  evaluateOneShotPrecheck,
  getDirNewestMtimeMs,
  inspectPersistentHomeArtifacts,
  isOneShotHomeSegment,
  loadStateDbSnapshot,
  type PlannedConversationPrune,
  type PlannedSummariesPrune,
  quarantineArtifactsInsideLock,
  readConversationLineageReadOnly,
  recheckActorStateReadOnly,
  resolveSessionDisposition,
  SANITIZED_RELEASE_CANARY_HOME_SEG,
  type ScannedHomeDir,
  scanHomeDirs,
} from './agy-homes-gc-artifacts.ts';
import { errorMessage, getErrnoCode } from './runner-primitives.ts';
import { resolveGcLockPath, runWithGcCoordinatorLock } from './worktree-gc-coordinator.ts';

export {
  type AgyHomeArtifactCandidate,
  type AgyHomeCandidate,
  canOpenStateDbReadOnly,
  isOneShotHomeSegment,
  SANITIZED_RELEASE_CANARY_HOME_SEG,
};

export const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_INACTIVE_CONVERSATION_MIN_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_CONVERSATION_SUMMARIES_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_AGY_HOMES_GC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS = 30_000;
export const DEFAULT_AGY_HOMES_GC_INITIAL_MAX_DELAY_MS = 90_000;
export const DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
export const ONESHOT_EPHEMERAL_OWNER_FILE = '.leaf-oneshot-owner.json';

const ONESHOT_EPHEMERAL_PREFIX = 'leaf-oneshot-';
const ONESHOT_DIR_PID_RE = /^leaf-oneshot-p(\d+)-/;

export interface AgyHomesGcOptions {
  dbPath: string;
  homesDir?: string;
  apply?: boolean;
  orphanMinAgeMs?: number;
  inactiveConversationMinAgeMs?: number;
  summariesMaxBytes?: number;
  pruneInactiveConversations?: boolean;
  pruneBloatedSummaries?: boolean;
  now?: number;
  /** Optional UID override for testing the root WAL `-shm` safety guard. */
  uid?: number;
  /** Optional rename override for testing fail-closed quarantine behavior. */
  renameImpl?: (src: string, dst: string) => Promise<void>;
}

export interface AgyHomesGcReport {
  mode: 'dry-run' | 'apply';
  dbPath: string;
  homesDir: string;
  scanned: number;
  reclaimableCount: number;
  reclaimableBytes: number;
  deletedCount: number;
  deletedBytes: number;
  keptCount: number;
  entries: AgyHomeCandidate[];
  prunedConversationsCount: number;
  prunedConversationsBytes: number;
  reclaimableConversationsCount: number;
  reclaimableConversationsBytes: number;
  prunedSummariesCount: number;
  prunedSummariesBytes: number;
  reclaimableSummariesCount: number;
  reclaimableSummariesBytes: number;
  artifacts: AgyHomeArtifactCandidate[];
}

export interface SweepStaleRunnerOneShotHomesOptions {
  readonly roots?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly minAgeMs?: number;
  readonly nowMs?: number;
  readonly dryRun?: boolean;
}

export interface SweepStaleRunnerOneShotHomesReport {
  readonly scanned: number;
  readonly removed: number;
  readonly skippedAlive: number;
  readonly skippedRecent: number;
  readonly errors: number;
  readonly reclaimedPaths: readonly string[];
}

interface GcCounters {
  entries: AgyHomeCandidate[];
  artifacts: AgyHomeArtifactCandidate[];
  reclaimableCount: number;
  reclaimableBytes: number;
  deletedCount: number;
  deletedBytes: number;
  keptCount: number;
  reclaimableConversationsCount: number;
  reclaimableConversationsBytes: number;
  prunedConversationsCount: number;
  prunedConversationsBytes: number;
  reclaimableSummariesCount: number;
  reclaimableSummariesBytes: number;
  prunedSummariesCount: number;
  prunedSummariesBytes: number;
}

export function resolveDefaultAgyHomesDir(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.LEAF_AGY_HOMES_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(path.dirname(path.resolve(dbPath)), 'agy-homes');
}

function createEmptyCounters(): GcCounters {
  return {
    entries: [],
    artifacts: [],
    reclaimableCount: 0,
    reclaimableBytes: 0,
    deletedCount: 0,
    deletedBytes: 0,
    keptCount: 0,
    reclaimableConversationsCount: 0,
    reclaimableConversationsBytes: 0,
    prunedConversationsCount: 0,
    prunedConversationsBytes: 0,
    reclaimableSummariesCount: 0,
    reclaimableSummariesBytes: 0,
    prunedSummariesCount: 0,
    prunedSummariesBytes: 0,
  };
}

function pushKeepEntry(
  c: GcCounters,
  target: ScannedHomeDir,
  actor: ActorDbRow | undefined,
  reason: string,
): void {
  c.keptCount += 1;
  c.entries.push({
    dirName: target.dirName,
    actorId: target.actorId,
    fullPath: target.fullPath,
    actorStatus: actor?.status ?? null,
    actorKind: actor?.kind ?? null,
    bytes: 0,
    action: 'keep',
    reason,
  });
}

function recordArtifactOutcome(
  c: GcCounters,
  dirName: string,
  actorId: string,
  conversations: readonly PlannedConversationPrune[],
  summaries: PlannedSummariesPrune | null,
  applied: boolean,
): void {
  for (const conv of conversations) {
    c.reclaimableConversationsCount += 1;
    c.reclaimableConversationsBytes += conv.bytes;
    if (applied) {
      c.prunedConversationsCount += 1;
      c.prunedConversationsBytes += conv.bytes;
    }
    c.artifacts.push({
      dirName,
      actorId,
      kind: 'inactive_conversation',
      sessionId: conv.sessionId,
      paths: [...conv.dbFiles, ...(conv.brainDir ? [conv.brainDir] : [])],
      bytes: conv.bytes,
      action: 'delete',
      reason: 'inactive_post_compact_conversation',
    });
  }
  if (summaries) {
    c.reclaimableSummariesCount += 1;
    c.reclaimableSummariesBytes += summaries.bytes;
    if (applied) {
      c.prunedSummariesCount += 1;
      c.prunedSummariesBytes += summaries.bytes;
    }
    c.artifacts.push({
      dirName,
      actorId,
      kind: 'bloated_summaries',
      paths: [...summaries.files],
      bytes: summaries.bytes,
      action: 'delete',
      reason: 'bloated_idle_conversation_summaries',
    });
  }
}

function resolveGcInputs(opts: AgyHomesGcOptions) {
  const apply = Boolean(opts.apply);
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const orphanMinAgeMs =
    typeof opts.orphanMinAgeMs === 'number' && Number.isFinite(opts.orphanMinAgeMs) && opts.orphanMinAgeMs >= 0
      ? opts.orphanMinAgeMs
      : DEFAULT_ORPHAN_MIN_AGE_MS;
  const inactiveConversationMinAgeMs =
    typeof opts.inactiveConversationMinAgeMs === 'number' &&
    Number.isFinite(opts.inactiveConversationMinAgeMs) &&
    opts.inactiveConversationMinAgeMs >= 0
      ? opts.inactiveConversationMinAgeMs
      : DEFAULT_INACTIVE_CONVERSATION_MIN_AGE_MS;
  const summariesMaxBytes =
    typeof opts.summariesMaxBytes === 'number' &&
    Number.isFinite(opts.summariesMaxBytes) &&
    opts.summariesMaxBytes >= 0
      ? opts.summariesMaxBytes
      : DEFAULT_CONVERSATION_SUMMARIES_MAX_BYTES;
  const dbPath = path.resolve(opts.dbPath);
  const homesDir = path.resolve(opts.homesDir?.trim() || path.join(path.dirname(dbPath), 'agy-homes'));
  if (!fs.existsSync(dbPath)) throw new Error(`FAIL-CLOSED: State DB not found: ${dbPath}`);
  if (!fs.existsSync(homesDir) || !fs.statSync(homesDir).isDirectory()) {
    throw new Error(`FAIL-CLOSED: agy-homes directory not found: ${homesDir}`);
  }
  const realHomesDir = fs.realpathSync(homesDir);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const snapshot = loadStateDbSnapshot(dbPath, opts.uid, now, inactiveConversationMinAgeMs);
  const targets = scanHomeDirs(realHomesDir, snapshot);
  return {
    apply,
    now,
    orphanMinAgeMs,
    inactiveConversationMinAgeMs,
    summariesMaxBytes,
    pruneInactiveConversations: opts.pruneInactiveConversations !== false,
    pruneBloatedSummaries: opts.pruneBloatedSummaries !== false,
    dbPath,
    realHomesDir,
    myUid,
    snapshot,
    targets,
  };
}

function buildReport(ctx: ReturnType<typeof resolveGcInputs>, c: GcCounters): AgyHomesGcReport {
  return {
    mode: ctx.apply ? 'apply' : 'dry-run',
    dbPath: ctx.dbPath,
    homesDir: ctx.realHomesDir,
    scanned: ctx.targets.length,
    ...c,
  };
}

/**
 * Multi-runner-safe async `agy-homes` GC using `withPersistentHomeRootLock`
 * (in-process FIFO + cross-process `withFileLock` on `<realHomesDir>/.persistent-home.lock`).
 */
export async function runAgyHomesGc(opts: AgyHomesGcOptions): Promise<AgyHomesGcReport> {
  const ctx = resolveGcInputs(opts);
  const doRename = opts.renameImpl ?? renameWithRetry;
  const resolveLockNow = (): number =>
    typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const c = createEmptyCounters();

  for (const target of ctx.targets) {
    const actor = ctx.snapshot.actorsById.get(target.actorId) ?? ctx.snapshot.actorsBySanitizedSeg.get(target.actorSeg);
    if (!isOneShotHomeSegment(target.actorSeg)) {
      pushKeepEntry(c, target, actor, 'non_oneshot_name');
      if (!ctx.snapshot.sessionsAvailable || !actor || actor.status === 'running') continue;
      if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, ctx.now, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
        continue;
      }
      const sessionSnap = ctx.snapshot.sessionsByActor.get(actor.id);
      if (!sessionSnap) continue;
      let realActorHome: string;
      try {
        const st = await fsp.lstat(target.fullPath);
        if (st.isSymbolicLink() || !st.isDirectory() || (ctx.myUid !== null && st.uid !== ctx.myUid)) continue;
        realActorHome = await fsp.realpath(target.fullPath);
        if (!isStrictlyInsideRoot(realActorHome, ctx.realHomesDir, target.depth)) continue;
      } catch {
        continue;
      }
      const plan = inspectPersistentHomeArtifacts({
        realActorHome,
        myUid: ctx.myUid,
        uid: opts.uid,
        sessionSnap,
        nowMs: ctx.now,
        inactiveConversationMinAgeMs: ctx.inactiveConversationMinAgeMs,
        summariesMaxBytes: ctx.summariesMaxBytes,
        pruneInactiveConversations: ctx.pruneInactiveConversations,
        pruneBloatedSummaries: ctx.pruneBloatedSummaries,
      });
      if (!plan.realCliDir || (plan.conversations.length === 0 && !plan.summaries)) continue;
      if (!ctx.apply) {
        recordArtifactOutcome(c, target.dirName, actor.id, plan.conversations, plan.summaries, false);
      } else {
        const emptyLockRes = {
          deletedConvs: [] as PlannedConversationPrune[],
          deletedSummaries: null as PlannedSummariesPrune | null,
          quarantineDir: null as string | null,
        };
        const res = await withPersistentHomeRootLock(ctx.realHomesDir, async () => {
          const lockNow = resolveLockNow();
          if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, lockNow, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
            return emptyLockRes;
          }
          const liveActorState = recheckActorStateReadOnly(
            ctx.dbPath,
            opts.uid,
            actor.id,
            lockNow,
            ctx.inactiveConversationMinAgeMs,
          );
          if (!liveActorState || liveActorState.status === 'running') {
            return emptyLockRes;
          }
          const liveLineage = readConversationLineageReadOnly(plan.realCliDir!, opts.uid);
          if (!liveLineage) {
            return emptyLockRes;
          }
          const liveDisposition = resolveSessionDisposition(liveActorState.sessionSnap, liveLineage);
          return quarantineArtifactsInsideLock({
            realHomesDir: ctx.realHomesDir,
            realCliDir: plan.realCliDir!,
            myUid: ctx.myUid,
            conversations: plan.conversations,
            summaries: plan.summaries,
            nowMs: lockNow,
            inactiveConversationMinAgeMs: ctx.inactiveConversationMinAgeMs,
            disposition: liveDisposition,
            doRename,
          });
        });
        if (res.quarantineDir) {
          await removeQuarantinedPath(res.quarantineDir);
        }
        recordArtifactOutcome(c, target.dirName, actor.id, res.deletedConvs, res.deletedSummaries, true);
      }
      continue;
    }

    const keepReason = evaluateOneShotPrecheck(target, actor, ctx.snapshot, ctx.now, ctx.orphanMinAgeMs);
    if (keepReason) {
      pushKeepEntry(c, target, actor, keepReason);
      continue;
    }
    if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, ctx.now, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
      pushKeepEntry(c, target, actor, 'active_lease');
      continue;
    }

    const bytes = computeDirSizeBytes(target.fullPath);
    const reason = actor ? `terminal_worker:${actor.status}` : 'orphan_reaped_oneshot_dir';
    if (ctx.apply) {
      let quarantinePath: string | null = null;
      const outcome = await withPersistentHomeRootLock(
        ctx.realHomesDir,
        async (): Promise<'evicted' | 'active_lease' | 'active_actor' | 'skip' | 'error'> => {
          const lockNow = resolveLockNow();
          if (target.depth === 2) {
            let pSt: fs.Stats;
            try {
              pSt = await fsp.lstat(path.dirname(target.fullPath));
            } catch (err) {
              return getErrnoCode(err) === 'ENOENT' ? 'skip' : 'error';
            }
            if (pSt.isSymbolicLink() || !pSt.isDirectory()) {
              throw new Error(`FAIL-CLOSED: refusing to delete under symlink slot dir: ${target.fullPath}`);
            }
          }
          let st: fs.Stats;
          try { st = await fsp.lstat(target.fullPath); } catch { return 'skip'; }
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error(`FAIL-CLOSED: refusing to delete symlink or non-directory: ${target.fullPath}`);
          }
          if (ctx.myUid !== null && st.uid !== ctx.myUid) return 'skip';
          const realTarget = await fsp.realpath(target.fullPath);
          if (!isStrictlyInsideRoot(realTarget, ctx.realHomesDir, target.depth)) {
            throw new Error(`FAIL-CLOSED: refusing to delete path escaping homesDir: ${realTarget}`);
          }
          if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, lockNow, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
            return 'active_lease';
          }
          const liveActorState = recheckActorStateReadOnly(
            ctx.dbPath,
            opts.uid,
            target.actorId,
            lockNow,
            ctx.inactiveConversationMinAgeMs,
          );
          if (!liveActorState) return 'active_actor';
          if (
            liveActorState.status !== null &&
            liveActorState.status !== 'closed' &&
            liveActorState.status !== 'exited' &&
            liveActorState.status !== 'killed'
          ) {
            return 'active_actor';
          }
          const cand = makeQuarantinePath(ctx.realHomesDir);
          try {
            await doRename(realTarget, cand);
            quarantinePath = cand;
            markQuarantineInFlight(cand);
          } catch {
            return 'error';
          }
          await cleanupActorLeaseDir(ctx.realHomesDir, target.slotSeg, target.actorSeg, ctx.myUid);
          if (target.depth === 2) {
            await fsp.rmdir(path.dirname(target.fullPath)).catch(() => {});
          }
          return 'evicted';
        },
      );
      if (outcome !== 'evicted') {
        pushKeepEntry(
          c,
          target,
          actor,
          outcome === 'active_lease'
            ? 'active_lease'
            : outcome === 'active_actor'
              ? 'active_or_non_terminal_status'
              : outcome === 'error'
                ? 'quarantine_rename_failed'
                : 'vanished_before_delete',
        );
        continue;
      }
      if (quarantinePath) {
        await removeQuarantinedPath(quarantinePath);
      }
      c.deletedCount += 1;
      c.deletedBytes += bytes;
    }
    c.reclaimableCount += 1;
    c.reclaimableBytes += bytes;
    c.entries.push({
      dirName: target.dirName,
      actorId: target.actorId,
      fullPath: target.fullPath,
      actorStatus: actor?.status ?? null,
      actorKind: actor?.kind ?? null,
      bytes,
      action: 'delete',
      reason,
    });
  }

  if (ctx.apply) {
    await cleanupOrphanQuarantines(ctx.realHomesDir, ctx.myUid, resolveLockNow());
  }

  return buildReport(ctx, c);
}

/**
 * Reclaims crash-orphaned runner-side ephemeral one-shot homes (`leaf-oneshot-*` under
 * `/dev/shm/leaf-ephemeral-homes-<uid>` or `LEAF_EPHEMERAL_HOME_ROOT`) that are older than
 * `minAgeMs` (default 2h) AND whose owning runner PID is dead (checked via
 * `.leaf-oneshot-owner.json` metadata or `-p<pid>-` embedded in the directory name).
 */
export async function sweepStaleRunnerOneShotHomes(
  opts: SweepStaleRunnerOneShotHomesOptions = {},
): Promise<SweepStaleRunnerOneShotHomesReport> {
  const minAgeMs = Math.max(0, opts.minAgeMs ?? DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS);
  const nowMs = opts.nowMs ?? Date.now();
  const dryRun = Boolean(opts.dryRun);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const effectiveEnv = opts.env ?? process.env;
  const roots = [
    ...new Set(
      (
        opts.roots ?? [
          resolveEphemeralHomeRoot(effectiveEnv),
          resolveEphemeralHomeRoot(effectiveEnv, { avoidDevShm: true }),
        ]
      ).map((r) => path.resolve(r)),
    ),
  ];

  let scanned = 0;
  let removed = 0;
  let skippedAlive = 0;
  let skippedRecent = 0;
  let errors = 0;
  const reclaimedPaths: string[] = [];

  for (const root of roots) {
    let realRoot: string;
    let entries: fs.Dirent[];
    try {
      const rootStat = await fsp.lstat(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      if (myUid !== null && rootStat.uid !== myUid) continue;
      realRoot = await fsp.realpath(root);
      entries = await fsp.readdir(realRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.name.startsWith(ONESHOT_EPHEMERAL_PREFIX) || entry.isSymbolicLink() || !entry.isDirectory()) {
        continue;
      }
      const fullPath = path.join(realRoot, entry.name);
      let realPath: string;
      try {
        const st = await fsp.lstat(fullPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (myUid !== null && st.uid !== myUid) continue;
        realPath = await fsp.realpath(fullPath);
        if (!isStrictlyInsideRoot(realPath, realRoot, 1)) continue;
      } catch {
        continue;
      }

      scanned += 1;
      let ownerPid: number | null = null;
      let metadataFailedClosed = false;
      const ownerMetaPath = path.join(realPath, ONESHOT_EPHEMERAL_OWNER_FILE);
      try {
        const mst = await fsp.lstat(ownerMetaPath);
        if (mst.isSymbolicLink() || !mst.isFile() || (myUid !== null && mst.uid !== myUid)) {
          metadataFailedClosed = true;
        } else {
          const parsed = JSON.parse(await fsp.readFile(ownerMetaPath, 'utf8')) as { pid?: unknown };
          if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            ownerPid = parsed.pid;
          } else {
            metadataFailedClosed = true;
          }
        }
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT') {
          metadataFailedClosed = true;
        } else {
          const dirMatch = ONESHOT_DIR_PID_RE.exec(entry.name);
          if (dirMatch) {
            const parsedPid = Number.parseInt(dirMatch[1]!, 10);
            if (Number.isInteger(parsedPid) && parsedPid > 0) ownerPid = parsedPid;
          }
        }
      }

      if (metadataFailedClosed || (ownerPid !== null && isOwnedProcessAlive(ownerPid))) {
        skippedAlive += 1;
        continue;
      }

      const newestMtimeMs = getDirNewestMtimeMs(realPath);
      if (nowMs - newestMtimeMs < minAgeMs) {
        skippedRecent += 1;
        continue;
      }

      if (dryRun) {
        removed += 1;
        reclaimedPaths.push(realPath);
        continue;
      }

      try {
        await rmWithRetry(realPath, { recursive: true, force: true });
        removed += 1;
        reclaimedPaths.push(realPath);
      } catch {
        errors += 1;
      }
    }
  }

  return { scanned, removed, skippedAlive, skippedRecent, errors, reclaimedPaths };
}

/**
 * Strict allowlist selecting which runner owns periodic `agy-homes` GC:
 * Only `runner-1` and `runner-inline-1` unless overridden via `LEAF_AGY_HOMES_GC_LEADER=1|0`
 * (or disabled globally via `LEAF_AGY_HOMES_GC_ENABLED=0|false`).
 */
export function shouldRunnerOwnAgyHomesGc(
  runnerId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = env.LEAF_AGY_HOMES_GC_ENABLED?.trim().toLowerCase();
  if (enabled === '0' || enabled === 'false') return false;
  const leader = env.LEAF_AGY_HOMES_GC_LEADER?.trim().toLowerCase();
  if (leader === '1' || leader === 'true') return true;
  if (leader === '0' || leader === 'false') return false;
  return ['runner-1', 'runner-inline-1'].includes(runnerId.trim());
}

/**
 * Selects whether a local-mode `leaf-node` daemon owns periodic `agy-homes` & ephemeral
 * one-shot home GC. Defaults to `true` (safe to coexist with `runner-1` via cross-process
 * file lock + peer cooldown) unless disabled via `LEAF_AGY_HOMES_GC_ENABLED=0|false` or
 * `LEAF_AGY_HOMES_GC_LEADER=0|false`.
 */
export function shouldNodeOwnAgyHomesGc(
  _nodeId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = env.LEAF_AGY_HOMES_GC_ENABLED?.trim().toLowerCase();
  if (enabled === '0' || enabled === 'false') return false;
  const leader = env.LEAF_AGY_HOMES_GC_LEADER?.trim().toLowerCase();
  if (leader === '1' || leader === 'true') return true;
  if (leader === '0' || leader === 'false') return false;
  return true;
}

export function isAgyHomesGcDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.LEAF_AGY_HOMES_GC_DRY_RUN?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export function resolveAgyHomesGcIntervalMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  const raw = env.LEAF_AGY_HOMES_GC_INTERVAL_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_AGY_HOMES_GC_INTERVAL_MS;
}

export function resolveAgyHomesGcInitialDelayMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  const raw = env.LEAF_AGY_HOMES_GC_INITIAL_DELAY_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const span = DEFAULT_AGY_HOMES_GC_INITIAL_MAX_DELAY_MS - DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS;
  return DEFAULT_AGY_HOMES_GC_INITIAL_MIN_DELAY_MS + Math.floor(Math.random() * span);
}

export interface AgyHomesGcCoordinatorOptions {
  readonly dbPath: string;
  readonly runnerId: string;
  readonly lockPath?: string;
  readonly lockTimeoutMs?: number;
  readonly eventPrefix?: 'runner' | 'node';
  readonly env?: NodeJS.ProcessEnv;
  readonly homesDir?: string;
  readonly intervalMs?: number;
  readonly initialDelayMs?: number;
  readonly emit?: (event: Record<string, unknown>) => void;
}

export interface AgyHomesGcCoordinatorHandle {
  runOnce(override?: { respectPeerCooldown?: boolean }): Promise<AgyHomesGcReport | null>;
  whenIdle(): Promise<void>;
  stop(): void;
}

/**
 * Periodic host `agy-homes` & crash-orphan one-shot ephemeral home GC loop (default 30m).
 * Supports `LEAF_AGY_HOMES_GC_DRY_RUN=1` for report-only rollouts, fails closed on DB/filesystem
 * errors, serializes across coexisting `leaf-runner` / `leaf-node` daemons via cross-process file
 * lock, and skips quietly if `agy-homes` has not been created yet.
 */
export function startAgyHomesGcCoordinator(
  opts: AgyHomesGcCoordinatorOptions,
): AgyHomesGcCoordinatorHandle {
  const env = opts.env ?? process.env;
  const intervalMs = resolveAgyHomesGcIntervalMs(opts.intervalMs, env);
  if (intervalMs <= 0) {
    return { runOnce: async () => null, whenIdle: async () => {}, stop() {} };
  }
  const initialDelayMs = resolveAgyHomesGcInitialDelayMs(opts.initialDelayMs, env);
  const dryRun = isAgyHomesGcDryRun(env);
  const eventPrefix = opts.eventPrefix ?? 'runner';
  const lockPath = resolveGcLockPath('agy-homes-gc.lock', {
    lockPath: opts.lockPath,
    dbPath: opts.dbPath,
    env: opts.env,
  });
  let stopped = false;
  let inFlight = false;
  let activeRunPromise: Promise<AgyHomesGcReport | null> | null = null;

  const executePass = async (override?: { respectPeerCooldown?: boolean }): Promise<AgyHomesGcReport | null> => {
    try {
      const locked = await runWithGcCoordinatorLock<{ report: AgyHomesGcReport | null; sweptOneShot: number }>({
        lockPath,
        ownerId: opts.runnerId,
        lockTimeoutMs: opts.lockTimeoutMs,
        respectPeerCooldown: override?.respectPeerCooldown === true,
        peerCooldownMs: Math.floor(intervalMs * 0.5),
        shouldRecordStamp: (res) => res.report !== null || res.sweptOneShot > 0,
        fn: async () => {
          if (stopped) return { report: null, sweptOneShot: 0 };
          const oneshotReport = await sweepStaleRunnerOneShotHomes({ env, dryRun }).catch(() => null);
          const sweptOneShot = oneshotReport?.removed ?? 0;
          const homesDir = opts.homesDir?.trim() || resolveDefaultAgyHomesDir(opts.dbPath, env);
          if (!fs.existsSync(homesDir)) {
            if (opts.emit && sweptOneShot > 0) {
              opts.emit({
                event: `${eventPrefix}.agy_homes_gc.completed`,
                ts: Date.now(),
                runnerId: opts.runnerId,
                mode: dryRun ? 'dry-run' : 'apply',
                dryRun,
                homesDir,
                scanned: 0,
                reclaimableCount: 0,
                reclaimableBytes: 0,
                deletedCount: 0,
                deletedBytes: 0,
                reapedOneShotEphemeralCount: sweptOneShot,
              });
            }
            return { report: null, sweptOneShot };
          }
          const report = await runAgyHomesGc({ dbPath: opts.dbPath, homesDir, apply: !dryRun });
          const hasActivity = dryRun
            ? report.reclaimableCount > 0 ||
              report.reclaimableConversationsCount > 0 ||
              report.reclaimableSummariesCount > 0 ||
              sweptOneShot > 0
            : report.deletedCount > 0 ||
              report.prunedConversationsCount > 0 ||
              report.prunedSummariesCount > 0 ||
              sweptOneShot > 0;
          if (opts.emit && (dryRun || hasActivity)) {
            opts.emit({
              event: `${eventPrefix}.agy_homes_gc.completed`,
              ts: Date.now(),
              runnerId: opts.runnerId,
              mode: report.mode,
              dryRun,
              homesDir: report.homesDir,
              scanned: report.scanned,
              reclaimableCount: report.reclaimableCount,
              reclaimableBytes: report.reclaimableBytes,
              deletedCount: report.deletedCount,
              deletedBytes: report.deletedBytes,
              reclaimableConversationsCount: report.reclaimableConversationsCount,
              reclaimableConversationsBytes: report.reclaimableConversationsBytes,
              prunedConversationsCount: report.prunedConversationsCount,
              prunedConversationsBytes: report.prunedConversationsBytes,
              reclaimableSummariesCount: report.reclaimableSummariesCount,
              reclaimableSummariesBytes: report.reclaimableSummariesBytes,
              prunedSummariesCount: report.prunedSummariesCount,
              prunedSummariesBytes: report.prunedSummariesBytes,
              ...(sweptOneShot > 0 ? { reapedOneShotEphemeralCount: sweptOneShot } : {}),
            });
          }
          return { report, sweptOneShot };
        },
      });
      if (!locked.acquired) {
        opts.emit?.({
          event: `${eventPrefix}.agy_homes_gc.skipped`,
          ts: Date.now(),
          runnerId: opts.runnerId,
          reason: locked.reason,
        });
        return null;
      }
      if (locked.skippedByPeerCooldown) {
        opts.emit?.({
          event: `${eventPrefix}.agy_homes_gc.skipped`,
          ts: Date.now(),
          runnerId: opts.runnerId,
          reason: 'recently_completed_by_peer',
          peerOwnerId: locked.peerOwnerId,
        });
        return null;
      }
      return locked.value.report;
    } catch (err) {
      opts.emit?.({
        event: `${eventPrefix}.agy_homes_gc.failed`,
        ts: Date.now(),
        runnerId: opts.runnerId,
        homesDir: opts.homesDir?.trim() || resolveDefaultAgyHomesDir(opts.dbPath, env),
        error: errorMessage(err),
      });
      return null;
    }
  };

  const runOnce: AgyHomesGcCoordinatorHandle['runOnce'] = (override) => {
    if (stopped || inFlight) return Promise.resolve(null);
    inFlight = true;
    const task = executePass(override).finally(() => {
      inFlight = false;
      if (activeRunPromise === task) activeRunPromise = null;
    });
    activeRunPromise = task;
    return task;
  };

  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  const initialTimer = setTimeout(() => {
    if (stopped) return;
    void runOnce({ respectPeerCooldown: true });
    intervalTimer = setInterval(() => {
      void runOnce({ respectPeerCooldown: true });
    }, intervalMs);
    intervalTimer.unref?.();
  }, initialDelayMs);
  initialTimer.unref?.();

  return {
    runOnce,
    async whenIdle() {
      if (activeRunPromise) await activeRunPromise.catch(() => {});
    },
    stop() {
      stopped = true;
      clearTimeout(initialTimer);
      if (intervalTimer) {
        clearInterval(intervalTimer);
        intervalTimer = null;
      }
    },
  };
}

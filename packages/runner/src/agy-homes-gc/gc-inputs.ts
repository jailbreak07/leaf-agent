// Shared types, default thresholds, input validation, and report counters for `agy-homes` GC.

import fs from 'node:fs';
import path from 'node:path';
import {
  type ActorDbRow,
  type AgyHomeArtifactCandidate,
  type AgyHomeCandidate,
  type DbSnapshot,
  loadStateDbSnapshot,
  type PlannedConversationPrune,
  type PlannedSummariesPrune,
  type ScannedHomeDir,
  scanHomeDirs,
} from '../agy-homes-gc-artifacts.ts';

export const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_INACTIVE_CONVERSATION_MIN_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_CONVERSATION_SUMMARIES_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB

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

export interface GcCounters {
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

export interface ResolvedGcInputs {
  apply: boolean;
  now: number;
  orphanMinAgeMs: number;
  inactiveConversationMinAgeMs: number;
  summariesMaxBytes: number;
  pruneInactiveConversations: boolean;
  pruneBloatedSummaries: boolean;
  dbPath: string;
  realHomesDir: string;
  myUid: number | null;
  snapshot: DbSnapshot;
  targets: ScannedHomeDir[];
}

export function resolveDefaultAgyHomesDir(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.LEAF_AGY_HOMES_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(path.dirname(path.resolve(dbPath)), 'agy-homes');
}

export function createEmptyCounters(): GcCounters {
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

export function pushKeepEntry(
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

export function recordArtifactOutcome(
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

export function resolveGcInputs(opts: AgyHomesGcOptions): ResolvedGcInputs {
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

export function buildReport(ctx: ResolvedGcInputs, c: GcCounters): AgyHomesGcReport {
  return {
    mode: ctx.apply ? 'apply' : 'dry-run',
    dbPath: ctx.dbPath,
    homesDir: ctx.realHomesDir,
    scanned: ctx.targets.length,
    ...c,
  };
}

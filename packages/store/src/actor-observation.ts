// Unified 3-axis objective worker/actor observation state:
// Cleanly separates (1) process/session liveness, (2) context watermark (used/cap + context_generation),
// and (3) authoritative workspace state (worktree/branch/dirty/clean + active lease) for `ctx ps` / `ctx show`.

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  forEachChunk,
  hasTable,
  resolveSqliteDbFilePath,
  sqlPlaceholders,
  withPinnedDbSchema,
} from './db.ts';
import {
  parseActorWorkspaceBindingJson,
  runHardenedGit,
  runHardenedGitSync,
  type ActorWorkspaceBinding,
  type ResolveCompactAtTokensOptions,
  type SafeGitRunResult,
} from '../../platform/src/index.ts';
import {
  hasLiveActorContextTelemetryInMemory,
  listLiveActorContextTelemetrySidecarFiles,
  resolveLiveTelemetrySidecarFilename,
} from './live-context-telemetry.ts';
import {
  queryActorContextWatermark,
  queryActorPostCompactMetricsLight,
  resolveEffectiveActorContextMetrics,
  resolveRuntimeCompactAtTokens,
  type ActorContextWatermark,
  type ActorPostCompactLightMetrics,
} from './actor-watermark.ts';

export type ActorProcessLivenessState = 'running' | 'idle' | 'held' | 'closed';

export interface ActorLivenessObservation {
  status: string;
  processState: ActorProcessLivenessState;
  activeTurnId: string | null;
  activeTurnStartedAt: number | null;
  lastTurnActivityAt: number | null;
  sessionId: string | null;
  sessionResumable: boolean;
  pendingWaits: number;
  activeLeaseCount: number;
}

export interface ActorContextObservation {
  used: number | null;
  cap: number;
  ctx: string;
  remaining: number | null;
  utilizationPct: number | null;
  contextGeneration: number;
  compactCount: number;
  isFreshPostCompactSession: boolean;
}

export type ActorWorkspaceGitStatus = 'clean' | 'dirty' | 'missing' | 'not_git' | 'unknown';

export interface ActorWorkspaceLeaseSummary {
  leaseId: string;
  nodeId: string;
  status: string;
  leaseEpoch: number;
  turnId: string | null;
  branch: string | null;
  expiresAt: number;
}

export interface ActorWorkspaceObservation {
  kind: 'worktree' | 'dir' | 'none';
  root: string | null;
  exists: boolean;
  branch: string | null;
  repo: string | null;
  writeScope: string[];
  gitStatus: ActorWorkspaceGitStatus;
  dirtyFiles: number | null;
  activeLease: ActorWorkspaceLeaseSummary | null;
}

export interface ActorThreeAxisObservation {
  liveness: ActorLivenessObservation;
  context: ActorContextObservation;
  workspaceState: ActorWorkspaceObservation;
}

export interface WorkspaceGitProbeResult {
  exists: boolean;
  gitStatus: ActorWorkspaceGitStatus;
  dirtyFiles: number | null;
  branch: string | null;
}

export interface QueryActorObservationOptions {
  nowMs?: number;
  compactAtOpts?: number | ResolveCompactAtTokensOptions;
  precomputedWatermark?: ActorContextWatermark;
  probeGitStatus?: boolean;
  gitProbeCache?: Map<string, WorkspaceGitProbeResult>;
}

export interface QueryActorObservationsBatchOptions {
  nowMs?: number;
  compactAtOpts?: number | ResolveCompactAtTokensOptions;
  probeGitStatus?: boolean;
  maxGitStatusProbes?: number;
  gitProbeCache?: Map<string, WorkspaceGitProbeResult>;
}

const TERMINAL_STATUS_SET = new Set(['closed', 'killed', 'exited']);
const GIT_STATUS_ARGS = ['status', '--porcelain'] as const;
const GIT_STATUS_OPTIONS = { timeoutMs: 1_500, maxBytes: 2 * 1024 * 1024 };
const DEFAULT_MAX_BATCH_GIT_PROBES = 8;
const SQL_IN_CHUNK_SIZE = 400;
const SQL_VALUES_CHUNK_SIZE = 100;
const MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS = 20;
const POST_COMPACT_EXCLUDED_KINDS_SQL = `'compact', 'note', 'note-files', 'tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'turn_interrupted', 'error'`;
const ASCII_WS_TRIM_RE = /^[ \t\r\n]+|[ \t\r\n]+$/g;

interface BatchedLatestCompactBoundary {
  id: string;
  seq: number;
  created_at: number;
  active_view_pos: number | null;
  token_count: number;
}

interface RawPostCompactCandidateRow {
  actor_id: string;
  id: string;
  seq: number;
  turn_id: string | null;
  created_at: number;
  kind: string;
  meta: string | null;
}

interface ParsedPostCompactCandidate {
  id: string;
  turnId: string | null;
  createdAt: number;
  ctxTokens: number | null;
  modelWindowTokens: number | null;
  sid: string | null;
}

interface ViewEntryProbePair {
  actorId: string;
  entryId: string;
}

interface ExactViewEntryProbe {
  actorId: string;
  entryId: string;
  position: number | null;
  tokenCount: number | null;
}

function queryExactViewEntries(
  db: DatabaseSync,
  pairs: readonly ViewEntryProbePair[],
  active: boolean,
): Map<string, Map<string, ExactViewEntryProbe>> {
  const out = new Map<string, Map<string, ExactViewEntryProbe>>();
  if (pairs.length === 0) return out;

  const deduped: ViewEntryProbePair[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (!pair.actorId || !pair.entryId) continue;
    const key = `${pair.actorId}\u0000${pair.entryId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(pair);
  }

  const activeSql = active ? 'active = 1' : 'active = 0';
  const tableSql = active ? 'view_entries INDEXED BY idx_view_entries_active_entry' : 'view_entries';
  forEachChunk(deduped, SQL_VALUES_CHUNK_SIZE, (chunk) => {
    const pairSql = chunk.map(() => '(entry_id = ? AND actor_id = ?)').join(' OR ');
    const params: string[] = [];
    for (const pair of chunk) params.push(pair.entryId, pair.actorId);
    const sql = `SELECT actor_id, entry_id, MAX(position) AS position, MAX(token_count) AS token_count
                 FROM ${tableSql}
                 WHERE ${activeSql} AND (${pairSql})
                 GROUP BY actor_id, entry_id`;
    let rows: unknown[];
    try {
      rows = db.prepare(sql).all(...params) as unknown[];
    } catch {
      // Minimal/legacy databases may not have the partial active-entry index yet.
      try {
        rows = db
          .prepare(
            `SELECT actor_id, entry_id, MAX(position) AS position, MAX(token_count) AS token_count
             FROM view_entries
             WHERE ${activeSql} AND (${pairSql})
             GROUP BY actor_id, entry_id`,
          )
          .all(...params) as unknown[];
      } catch {
        return;
      }
    }
    for (const raw of rows) {
      const row = raw as {
        actor_id?: unknown;
        entry_id?: unknown;
        position?: unknown;
        token_count?: unknown;
      };
      if (typeof row.actor_id !== 'string' || typeof row.entry_id !== 'string') continue;
      let byEntry = out.get(row.actor_id);
      if (!byEntry) {
        byEntry = new Map<string, ExactViewEntryProbe>();
        out.set(row.actor_id, byEntry);
      }
      byEntry.set(row.entry_id, {
        actorId: row.actor_id,
        entryId: row.entry_id,
        position: Number.isFinite(Number(row.position)) ? Number(row.position) : null,
        tokenCount: Number.isFinite(Number(row.token_count)) ? Number(row.token_count) : null,
      });
    }
  });
  return out;
}

function isSqlTruthyJsonFlag(value: unknown): boolean {
  return value === true || value === 1 || value === 'true';
}

function extractCliSessionIdFromParsedMeta(meta: Record<string, unknown>): string | null {
  for (const key of ['agySessionId', 'externalSessionId', 'conversationId'] as const) {
    const raw = meta[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.replace(ASCII_WS_TRIM_RE, '');
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function extractExtSessionIdFromParsedMeta(meta: Record<string, unknown>): string | null {
  const cliSid = extractCliSessionIdFromParsedMeta(meta);
  if (cliSid !== null) return cliSid;
  const raw = meta.sessionId;
  if (typeof raw === 'string') return raw.length > 0 ? raw : null;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return null;
}

function extractPositiveIntFromJsonValue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : null;
}

function parsePostCompactCandidateRow(
  row: RawPostCompactCandidateRow,
  latestCompact: BatchedLatestCompactBoundary | undefined,
  compactCount: number,
): ParsedPostCompactCandidate | null {
  if (typeof row.meta !== 'string' || row.meta.length === 0) return null;
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(row.meta);
  } catch {
    return null;
  }
  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return null;
  }
  const meta = parsedUnknown as Record<string, unknown>;
  if (
    isSqlTruthyJsonFlag(meta.compactedInTurn) ||
    isSqlTruthyJsonFlag(meta.compactConflict) ||
    isSqlTruthyJsonFlag(meta.staleContextConflict) ||
    isSqlTruthyJsonFlag(meta.failed) ||
    isSqlTruthyJsonFlag(meta.timedOut)
  ) {
    return null;
  }
  if (meta.turnRetry !== undefined && meta.turnRetry !== null) return null;
  if (meta.accountFatal !== undefined && meta.accountFatal !== null) return null;

  const cliSid = extractCliSessionIdFromParsedMeta(meta);
  if (isSqlTruthyJsonFlag(meta.aborted)) {
    if ((row.kind !== 'assistant' && row.kind !== 'delegate') || cliSid === null) {
      return null;
    }
  }

  if (latestCompact) {
    if (row.seq <= latestCompact.seq || row.created_at < latestCompact.created_at) {
      return null;
    }
    const compactBoundaryId =
      typeof meta.compactBoundaryId === 'string'
        ? meta.compactBoundaryId
        : typeof meta.compactBoundaryId === 'number' || typeof meta.compactBoundaryId === 'boolean'
          ? String(meta.compactBoundaryId)
          : '';
    if (compactBoundaryId === latestCompact.id) return null;
  }

  let ctxTokens = extractPositiveIntFromJsonValue(meta.contextTokens);
  if (ctxTokens === null && meta.usage && typeof meta.usage === 'object' && !Array.isArray(meta.usage)) {
    ctxTokens = extractPositiveIntFromJsonValue((meta.usage as Record<string, unknown>).contextTokens);
  }
  const modelWindowTokens = extractPositiveIntFromJsonValue(meta.contextWindowTokens);
  const extSid = extractExtSessionIdFromParsedMeta(meta);
  if (ctxTokens === null && modelWindowTokens === null && extSid === null) {
    return null;
  }

  const rawSid = extSid ? extSid.trim() || null : null;
  if (rawSid) {
    const boundary = typeof meta.sessionCompactBoundary === 'string' ? meta.sessionCompactBoundary.trim() : '';
    if (boundary && boundary !== (latestCompact?.id ?? 'genesis')) return null;
    if (typeof meta.sessionCompactSeq === 'number' && Math.floor(meta.sessionCompactSeq) !== compactCount) {
      return null;
    }
  }

  const rawTurnId =
    typeof row.turn_id === 'string' && row.turn_id.length > 0
      ? row.turn_id
      : typeof meta.turnId === 'string' && meta.turnId.length > 0
        ? meta.turnId
        : null;
  const turnId = rawTurnId ? rawTurnId.trim() || null : null;

  return {
    id: row.id,
    turnId,
    createdAt: Number(row.created_at),
    ctxTokens,
    modelWindowTokens,
    sid: rawSid,
  };
}

function batchQueryActorPostCompactMetricsLight(
  db: DatabaseSync,
  assistantActorIds: readonly string[],
  compactCountByActor: ReadonlyMap<string, number>,
  latestCompactByActor: ReadonlyMap<string, BatchedLatestCompactBoundary>,
  activeViewEntriesByActor: ReadonlyMap<string, number>,
  activeViewPosByActor: Map<string, Map<string, number>>,
): Map<string, ActorPostCompactLightMetrics> {
  const out = new Map<string, ActorPostCompactLightMetrics>();
  if (assistantActorIds.length === 0) return out;

  const compactedIds: string[] = [];
  const uncompactedIds: string[] = [];
  for (const actorId of assistantActorIds) {
    if (latestCompactByActor.has(actorId)) compactedIds.push(actorId);
    else uncompactedIds.push(actorId);
  }

  const rawRowsByActor = new Map<string, RawPostCompactCandidateRow[]>();
  const pushRow = (r: RawPostCompactCandidateRow) => {
    let list = rawRowsByActor.get(r.actor_id);
    if (!list) {
      list = [];
      rawRowsByActor.set(r.actor_id, list);
    }
    list.push({
      actor_id: r.actor_id,
      id: r.id,
      seq: Number(r.seq),
      turn_id: r.turn_id ?? null,
      created_at: Number(r.created_at),
      kind: r.kind,
      meta: r.meta ?? null,
    });
  };

  const metaPrefilterSql = `(
    instr(m.meta, 'contextTokens') > 0
    OR instr(m.meta, 'contextWindowTokens') > 0
    OR instr(m.meta, 'essionId') > 0
    OR instr(m.meta, 'conversationId') > 0
    OR instr(m.meta, '\\u') > 0
  )`;

  const metaPrefilterM2Sql = `(
    instr(m2.meta, 'contextTokens') > 0
    OR instr(m2.meta, 'contextWindowTokens') > 0
    OR instr(m2.meta, 'essionId') > 0
    OR instr(m2.meta, 'conversationId') > 0
    OR instr(m2.meta, '\\u') > 0
  )`;

  // Fast-path batched Top-1 probe: for each uncompacted actor, seek ONLY the single newest
  // candidate assistant row via `idx_messages_actor_created` (`LIMIT 1`), avoiding scanning
  // hundreds of historical rows per actor when the newest row already settles ctx + sid.
  const top1ByActor = new Map<string, RawPostCompactCandidateRow>();
  const fallbackCompactedIds: string[] = [...compactedIds];
  const fallbackUncompactedIds: string[] = [];
  const needModelWindowOnly = new Map<string, ParsedPostCompactCandidate>();
  const inactiveViewEntriesByActor = new Map<string, Set<string>>();
  const mergeInactiveViewProbe = (rows: Map<string, Map<string, ExactViewEntryProbe>>) => {
    for (const [actorId, byEntry] of rows) {
      let set = inactiveViewEntriesByActor.get(actorId);
      if (!set) {
        set = new Set<string>();
        inactiveViewEntriesByActor.set(actorId, set);
      }
      for (const entryId of byEntry.keys()) set.add(entryId);
    }
  };
  const mergeActiveViewProbe = (rows: Map<string, Map<string, ExactViewEntryProbe>>) => {
    for (const [actorId, byEntry] of rows) {
      let posMap = activeViewPosByActor.get(actorId);
      if (!posMap) {
        posMap = new Map<string, number>();
        activeViewPosByActor.set(actorId, posMap);
      }
      for (const [entryId, row] of byEntry) {
        if (row.position !== null && Number.isFinite(row.position)) {
          const prev = posMap.get(entryId);
          if (prev === undefined || row.position > prev) posMap.set(entryId, row.position);
        }
      }
    }
  };
  const probeExactViewPairs = (pairs: readonly ViewEntryProbePair[]) => {
    if (pairs.length === 0) return;
    mergeActiveViewProbe(queryExactViewEntries(db, pairs, true));
  };
  const probeInactiveViewPairs = (pairs: readonly ViewEntryProbePair[]) => {
    if (pairs.length === 0) return;
    mergeInactiveViewProbe(queryExactViewEntries(db, pairs, false));
  };

  try {
    if (uncompactedIds.length > 0) {
      forEachChunk(uncompactedIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
        const valuesSql = chunk.map(() => '(?)').join(', ');
        const rows = db
          .prepare(
            `SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
             FROM (VALUES ${valuesSql}) AS a
             JOIN messages_meta m ON m.rowid = (
               SELECT m2.rowid
               FROM messages_meta m2
               WHERE m2.actor_id = a.column1
                 AND m2.role = 'assistant'
                 AND m2.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
                 AND ${metaPrefilterM2Sql}
               ORDER BY m2.created_at DESC, m2.rowid DESC
               LIMIT 1
             )`,
          )
          .all(...chunk) as unknown as RawPostCompactCandidateRow[];
        for (const r of rows) {
          top1ByActor.set(r.actor_id, {
            actor_id: r.actor_id,
            id: r.id,
            seq: Number(r.seq),
            turn_id: r.turn_id ?? null,
            created_at: Number(r.created_at),
            kind: r.kind,
            meta: r.meta ?? null,
          });
        }
      });

      const parsedTop1ByActor = new Map<string, ParsedPostCompactCandidate>();
      const top1ViewPairs: ViewEntryProbePair[] = [];
      for (const actorId of uncompactedIds) {
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const top1 = top1ByActor.get(actorId);
        if (!top1) {
          out.set(actorId, {
            compactCount,
            latestCompactBoundaryId: 'genesis',
            contextWindowTokens: null,
            modelContextWindowTokens: null,
            latestCommittedTurnId: null,
            latestCommittedCreatedAt: null,
            latestPostCompactSessionId: null,
          });
          continue;
        }
        const cand = parsePostCompactCandidateRow(top1, undefined, compactCount);
        if (!cand || cand.ctxTokens === null || cand.sid === null) {
          fallbackUncompactedIds.push(actorId);
          continue;
        }
        parsedTop1ByActor.set(actorId, cand);
        if ((activeViewEntriesByActor.get(actorId) ?? 0) > 0) {
          top1ViewPairs.push({ actorId, entryId: cand.id });
        }
      }

      // Probe only the candidate IDs that can affect the active/inactive view guard.
      // Actors with no active entries accept an absent view row by design.
      probeExactViewPairs(top1ViewPairs);
      probeInactiveViewPairs(
        top1ViewPairs.filter((pair) => !activeViewPosByActor.get(pair.actorId)?.has(pair.entryId)),
      );
      for (const actorId of uncompactedIds) {
        const cand = parsedTop1ByActor.get(actorId);
        if (!cand) continue;
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
        const activeOk = !hasActiveEntries || activeViewPosByActor.get(actorId)?.has(cand.id) === true;
        if (activeOk) {
          if (cand.modelWindowTokens !== null) {
            out.set(actorId, {
              compactCount,
              latestCompactBoundaryId: 'genesis',
              contextWindowTokens: cand.ctxTokens,
              modelContextWindowTokens: cand.modelWindowTokens,
              latestCommittedTurnId: cand.turnId,
              latestCommittedCreatedAt: Number.isFinite(cand.createdAt) ? cand.createdAt : null,
              latestPostCompactSessionId: cand.sid,
            });
          } else {
            needModelWindowOnly.set(actorId, cand);
          }
        } else if (inactiveViewEntriesByActor.get(actorId)?.has(cand.id)) {
          fallbackUncompactedIds.push(actorId);
        } else if (cand.modelWindowTokens !== null) {
          out.set(actorId, {
            compactCount,
            latestCompactBoundaryId: 'genesis',
            contextWindowTokens: cand.ctxTokens,
            modelContextWindowTokens: cand.modelWindowTokens,
            latestCommittedTurnId: cand.turnId,
            latestCommittedCreatedAt: Number.isFinite(cand.createdAt) ? cand.createdAt : null,
            latestPostCompactSessionId: cand.sid,
          });
        } else {
          needModelWindowOnly.set(actorId, cand);
        }
      }
    }

    if (needModelWindowOnly.size > 0) {
      const mwIds = [...needModelWindowOnly.keys()];
      const mwTop1ByActor = new Map<string, RawPostCompactCandidateRow>();
      forEachChunk(mwIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
        const valuesSql = chunk.map(() => '(?)').join(', ');
        const rows = db
          .prepare(
            `SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
             FROM (VALUES ${valuesSql}) AS a
             JOIN messages_meta m ON m.rowid = (
               SELECT m2.rowid
               FROM messages_meta m2
               WHERE m2.actor_id = a.column1
                 AND m2.role = 'assistant'
                 AND m2.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
                 AND (instr(m2.meta, 'contextWindowTokens') > 0 OR instr(m2.meta, '\\u') > 0)
               ORDER BY m2.created_at DESC, m2.rowid DESC
               LIMIT 1
             )`,
          )
          .all(...chunk) as unknown as RawPostCompactCandidateRow[];
        for (const r of rows) {
          mwTop1ByActor.set(r.actor_id, {
            actor_id: r.actor_id,
            id: r.id,
            seq: Number(r.seq),
            turn_id: r.turn_id ?? null,
            created_at: Number(r.created_at),
            kind: r.kind,
            meta: r.meta ?? null,
          });
        }
      });

      const parsedModelWindowByActor = new Map<string, ParsedPostCompactCandidate>();
      const modelWindowViewPairs: ViewEntryProbePair[] = [];
      for (const [actorId, baseCand] of needModelWindowOnly) {
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const mwRaw = mwTop1ByActor.get(actorId);
        if (!mwRaw) {
          out.set(actorId, {
            compactCount,
            latestCompactBoundaryId: 'genesis',
            contextWindowTokens: baseCand.ctxTokens,
            modelContextWindowTokens: null,
            latestCommittedTurnId: baseCand.turnId,
            latestCommittedCreatedAt: Number.isFinite(baseCand.createdAt) ? baseCand.createdAt : null,
            latestPostCompactSessionId: baseCand.sid,
          });
          continue;
        }
        const mwCand = parsePostCompactCandidateRow(mwRaw, undefined, compactCount);
        if (mwCand && mwCand.modelWindowTokens !== null) {
          parsedModelWindowByActor.set(actorId, mwCand);
          if ((activeViewEntriesByActor.get(actorId) ?? 0) > 0) {
            modelWindowViewPairs.push({ actorId, entryId: mwCand.id });
          }
        }
      }

      probeExactViewPairs(modelWindowViewPairs);
      probeInactiveViewPairs(
        modelWindowViewPairs.filter((pair) => !activeViewPosByActor.get(pair.actorId)?.has(pair.entryId)),
      );
      for (const [actorId, baseCand] of needModelWindowOnly) {
        const compactCount = compactCountByActor.get(actorId) ?? 0;
        const mwCand = parsedModelWindowByActor.get(actorId);
        const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
        const activeOk = !hasActiveEntries || activeViewPosByActor.get(actorId)?.has(mwCand?.id ?? '') === true;
        if (mwCand && activeOk && mwCand.modelWindowTokens !== null) {
          out.set(actorId, {
            compactCount,
            latestCompactBoundaryId: 'genesis',
            contextWindowTokens: baseCand.ctxTokens,
            modelContextWindowTokens: mwCand.modelWindowTokens,
            latestCommittedTurnId: baseCand.turnId,
            latestCommittedCreatedAt: Number.isFinite(baseCand.createdAt) ? baseCand.createdAt : null,
            latestPostCompactSessionId: baseCand.sid,
          });
        } else if (mwCand && !activeOk && !inactiveViewEntriesByActor.get(actorId)?.has(mwCand.id)) {
          out.set(actorId, {
            compactCount,
            latestCompactBoundaryId: 'genesis',
            contextWindowTokens: baseCand.ctxTokens,
            modelContextWindowTokens: mwCand.modelWindowTokens,
            latestCommittedTurnId: baseCand.turnId,
            latestCommittedCreatedAt: Number.isFinite(baseCand.createdAt) ? baseCand.createdAt : null,
            latestPostCompactSessionId: baseCand.sid,
          });
        } else {
          fallbackUncompactedIds.push(actorId);
        }
      }
    }

    if (fallbackCompactedIds.length > 0) {
      forEachChunk(fallbackCompactedIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
        const params: Array<string | number> = [];
        const branches = chunk.map((actorId, branchIndex) => {
          const c = latestCompactByActor.get(actorId)!;
          params.push(actorId, c.seq, c.created_at);
          return `SELECT * FROM (
                    SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
                    FROM messages_meta m
                    WHERE m.actor_id = ? AND m.rowid > ? AND m.created_at >= ?
                      AND +m.role = 'assistant'
                      AND m.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
                      AND ${metaPrefilterSql}
                    ORDER BY m.created_at DESC, m.rowid DESC
                    LIMIT ${MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS}
                  ) AS bounded_${branchIndex}`;
        }).join(' UNION ALL ');
        const rows = db
          .prepare(branches)
          .all(...params) as unknown as RawPostCompactCandidateRow[];
        for (const r of rows) pushRow(r);
      });
    }

    if (fallbackUncompactedIds.length > 0) {
      forEachChunk(fallbackUncompactedIds, SQL_VALUES_CHUNK_SIZE, (chunk) => {
        const params: string[] = [];
        const branches = chunk.map((actorId, branchIndex) => {
          params.push(actorId);
          return `SELECT * FROM (
                    SELECT m.actor_id, m.id, m.rowid AS seq, m.turn_id, m.created_at, m.kind, m.meta
                    FROM messages_meta m
                    WHERE m.actor_id = ?
                      AND m.role = 'assistant'
                      AND m.kind NOT IN (${POST_COMPACT_EXCLUDED_KINDS_SQL})
                      AND ${metaPrefilterSql}
                    ORDER BY m.created_at DESC, m.rowid DESC
                    LIMIT ${MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS}
                  ) AS bounded_${branchIndex}`;
        }).join(' UNION ALL ');
        const rows = db
          .prepare(branches)
          .all(...params) as unknown as RawPostCompactCandidateRow[];
        for (const r of rows) pushRow(r);
      });
    }
  } catch {
    // Older/minimal DB lacking turn_id or meta columns
    for (const actorId of assistantActorIds) {
      if (out.has(actorId)) continue;
      const compactCount = compactCountByActor.get(actorId) ?? 0;
      out.set(actorId, {
        compactCount,
        latestCompactBoundaryId: latestCompactByActor.get(actorId)?.id ?? 'genesis',
        contextWindowTokens: null,
        modelContextWindowTokens: null,
        latestCommittedTurnId: null,
        latestCommittedCreatedAt: null,
        latestPostCompactSessionId: null,
      });
    }
    return out;
  }

  // First pass: sort per actor (newest first), parse metadata, and discover which actors
  // actually require exact inactive view_entries or pre-compact session ID lookups.
  const candidatesByActor = new Map<string, ParsedPostCompactCandidate[]>();
  const actorsNeedingPreCompactSids: string[] = [];

  for (const actorId of assistantActorIds) {
    if (out.has(actorId)) continue;
    const compactCount = compactCountByActor.get(actorId) ?? 0;
    const latestCompact = latestCompactByActor.get(actorId);
    const rawRows = rawRowsByActor.get(actorId);
    if (!rawRows || rawRows.length === 0) {
      out.set(actorId, {
        compactCount,
        latestCompactBoundaryId: latestCompact?.id ?? 'genesis',
        contextWindowTokens: null,
        modelContextWindowTokens: null,
        latestCommittedTurnId: null,
        latestCommittedCreatedAt: null,
        latestPostCompactSessionId: null,
      });
      continue;
    }

    rawRows.sort((a, b) => b.created_at - a.created_at || b.seq - a.seq);
    const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
    const needsViewCheck = latestCompact ? latestCompact.active_view_pos !== null : hasActiveEntries;
    const activePosMap = needsViewCheck ? activeViewPosByActor.get(actorId) : undefined;

    if (needsViewCheck) {
      const viewProbePairs: ViewEntryProbePair[] = [];
      for (const raw of rawRows) {
        const cand = parsePostCompactCandidateRow(raw, latestCompact, compactCount);
        if (cand && !activePosMap?.has(cand.id)) {
          viewProbePairs.push({ actorId, entryId: cand.id });
        }
      }
      probeExactViewPairs(viewProbePairs);
      probeInactiveViewPairs(
        viewProbePairs.filter((pair) => !activeViewPosByActor.get(pair.actorId)?.has(pair.entryId)),
      );
    }

    if (!needsViewCheck && !latestCompact) {
      // Fast path: no view_entries or pre-compact session filtering needed.
      let contextWindowTokens: number | null = null;
      let modelContextWindowTokens: number | null = null;
      let latestCommittedTurnId: string | null = null;
      let latestCommittedCreatedAt: number | null = null;
      let latestPostCompactSessionId: string | null = null;
      let scannedValidRows = 0;

      for (const raw of rawRows) {
        if (
          contextWindowTokens !== null &&
          latestPostCompactSessionId !== null &&
          modelContextWindowTokens === null &&
          raw.meta !== null &&
          !raw.meta.includes('contextWindowTokens') &&
          !raw.meta.includes('\\u')
        ) {
          continue;
        }
        const cand = parsePostCompactCandidateRow(raw, undefined, compactCount);
        if (!cand) continue;
        const wantsCtx =
          contextWindowTokens === null &&
          cand.ctxTokens !== null &&
          (latestPostCompactSessionId === null || cand.sid === latestPostCompactSessionId);
        const wantsModelWindow = modelContextWindowTokens === null && cand.modelWindowTokens !== null;
        const wantsSid = latestPostCompactSessionId === null && cand.sid !== null;
        if (!wantsCtx && !wantsModelWindow && !wantsSid) continue;

        scannedValidRows += 1;
        if (wantsCtx) {
          contextWindowTokens = cand.ctxTokens;
          latestCommittedTurnId = cand.turnId;
          latestCommittedCreatedAt = Number.isFinite(cand.createdAt) ? cand.createdAt : null;
        }
        if (wantsModelWindow) modelContextWindowTokens = cand.modelWindowTokens;
        if (wantsSid) latestPostCompactSessionId = cand.sid;

        const doneModelWindow =
          modelContextWindowTokens !== null || scannedValidRows >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS;
        if (contextWindowTokens !== null && latestPostCompactSessionId !== null && doneModelWindow) {
          break;
        }
      }

      out.set(actorId, {
        compactCount,
        latestCompactBoundaryId: 'genesis',
        contextWindowTokens,
        modelContextWindowTokens,
        latestCommittedTurnId,
        latestCommittedCreatedAt,
        latestPostCompactSessionId,
      });
      continue;
    }

    const parsedList: ParsedPostCompactCandidate[] = [];
    let needsInactive = false;
    let needsPreCompact = false;
    let seenValidWithoutInactiveOrPre = 0;
    let hasCtxCandidate = false;
    let hasSidCandidate = false;
    let firstSidCandidate: string | null = null;
    let hasModelWindowCandidate = false;

    for (const raw of rawRows) {
      if (
        hasCtxCandidate &&
        hasSidCandidate &&
        !hasModelWindowCandidate &&
        raw.meta !== null &&
        !raw.meta.includes('contextWindowTokens') &&
        !raw.meta.includes('\\u')
      ) {
        continue;
      }
      const cand = parsePostCompactCandidateRow(raw, latestCompact, compactCount);
      if (!cand) continue;

      if (needsViewCheck) {
        const maxPos = activePosMap?.get(cand.id);
        if (maxPos !== undefined) {
          if (latestCompact && latestCompact.active_view_pos !== null && maxPos <= latestCompact.active_view_pos) {
            continue;
          }
        } else {
          needsInactive = true;
        }
      }

      if (latestCompact && cand.sid !== null) {
        needsPreCompact = true;
      }
      parsedList.push(cand);

      if (!needsInactive && !needsPreCompact) {
        const wantsCtx =
          !hasCtxCandidate &&
          cand.ctxTokens !== null &&
          (firstSidCandidate === null || cand.sid === firstSidCandidate);
        const wantsModel = !hasModelWindowCandidate && cand.modelWindowTokens !== null;
        const wantsSid = !hasSidCandidate && cand.sid !== null;
        if (wantsCtx || wantsModel || wantsSid) {
          seenValidWithoutInactiveOrPre += 1;
          if (wantsCtx) hasCtxCandidate = true;
          if (wantsModel) hasModelWindowCandidate = true;
          if (wantsSid) {
            hasSidCandidate = true;
            firstSidCandidate = cand.sid;
          }
          if (
            hasCtxCandidate &&
            hasSidCandidate &&
            (hasModelWindowCandidate || seenValidWithoutInactiveOrPre >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS)
          ) {
            break;
          }
        }
      }
    }

    candidatesByActor.set(actorId, parsedList);
    if (needsPreCompact) actorsNeedingPreCompactSids.push(actorId);
  }

  const preCompactSidsByActor = new Map<string, Set<string>>();
  if (actorsNeedingPreCompactSids.length > 0) {
    try {
      forEachChunk(actorsNeedingPreCompactSids, SQL_VALUES_CHUNK_SIZE, (chunk) => {
        const valuesSql = chunk.map(() => '(?, ?)').join(', ');
        const params: Array<string | number> = [];
        for (const actorId of chunk) {
          params.push(actorId, latestCompactByActor.get(actorId)!.seq);
        }
        const rows = db
          .prepare(
            `SELECT pre.actor_id, pre.meta
             FROM (VALUES ${valuesSql}) AS c
             JOIN messages_meta pre ON pre.actor_id = CAST(c.column1 AS TEXT)
             WHERE +pre.rowid < CAST(c.column2 AS INTEGER)
               AND (
                 instr(pre.meta, 'essionId') > 0
                 OR instr(pre.meta, 'conversationId') > 0
                 OR instr(pre.meta, '\\u') > 0
               )`,
          )
          .all(...params) as Array<{ actor_id: string; meta: string | null }>;
        for (const r of rows) {
          if (typeof r.meta !== 'string' || r.meta.length === 0) continue;
          let parsedUnknown: unknown;
          try {
            parsedUnknown = JSON.parse(r.meta);
          } catch {
            continue;
          }
          if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) continue;
          const sid = extractExtSessionIdFromParsedMeta(parsedUnknown as Record<string, unknown>);
          if (!sid) continue;
          let set = preCompactSidsByActor.get(r.actor_id);
          if (!set) {
            set = new Set<string>();
            preCompactSidsByActor.set(r.actor_id, set);
          }
          set.add(sid);
        }
      });
    } catch {
      // ignore if older schema
    }
  }

  // Second pass: reduce remaining actors with pre-fetched view_entries and pre-compact session IDs.
  for (const [actorId, parsedList] of candidatesByActor) {
    const compactCount = compactCountByActor.get(actorId) ?? 0;
    const latestCompact = latestCompactByActor.get(actorId);
    const hasActiveEntries = (activeViewEntriesByActor.get(actorId) ?? 0) > 0;
    const needsViewCheck = latestCompact ? latestCompact.active_view_pos !== null : hasActiveEntries;
    const activePosMap = needsViewCheck ? activeViewPosByActor.get(actorId) : undefined;
    const inactiveSet = inactiveViewEntriesByActor.get(actorId);
    const preCompactSids = preCompactSidsByActor.get(actorId);

    let contextWindowTokens: number | null = null;
    let modelContextWindowTokens: number | null = null;
    let latestCommittedTurnId: string | null = null;
    let latestCommittedCreatedAt: number | null = null;
    let latestPostCompactSessionId: string | null = null;
    let scannedValidRows = 0;

    for (const cand of parsedList) {
      const wantsCtx =
        contextWindowTokens === null &&
        cand.ctxTokens !== null &&
        (latestPostCompactSessionId === null || cand.sid === latestPostCompactSessionId);
      const wantsModelWindow = modelContextWindowTokens === null && cand.modelWindowTokens !== null;
      const wantsSid = latestPostCompactSessionId === null && cand.sid !== null;
      if (!wantsCtx && !wantsModelWindow && !wantsSid) continue;

      if (needsViewCheck) {
        const maxPos = activePosMap?.get(cand.id);
        if (maxPos !== undefined) {
          if (latestCompact && latestCompact.active_view_pos !== null && maxPos <= latestCompact.active_view_pos) {
            continue;
          }
        } else if (inactiveSet?.has(cand.id)) {
          continue;
        }
      }

      if (latestCompact && cand.sid !== null && preCompactSids?.has(cand.sid)) {
        continue;
      }

      scannedValidRows += 1;
      if (wantsCtx) {
        contextWindowTokens = cand.ctxTokens;
        latestCommittedTurnId = cand.turnId;
        latestCommittedCreatedAt = Number.isFinite(cand.createdAt) ? cand.createdAt : null;
      }
      if (wantsModelWindow) modelContextWindowTokens = cand.modelWindowTokens;
      if (wantsSid) latestPostCompactSessionId = cand.sid;

      const doneModelWindow =
        modelContextWindowTokens !== null || scannedValidRows >= MAX_MODEL_WINDOW_LOOKBACK_VALID_ROWS;
      if (contextWindowTokens !== null && latestPostCompactSessionId !== null && doneModelWindow) {
        break;
      }
    }

    out.set(actorId, {
      compactCount,
      latestCompactBoundaryId: latestCompact?.id ?? 'genesis',
      contextWindowTokens,
      modelContextWindowTokens,
      latestCommittedTurnId,
      latestCommittedCreatedAt,
      latestPostCompactSessionId,
    });
  }

  return out;
}

const ASYNC_GIT_STATUS_TTL_MS = 3_000;
const asyncGitStatusCache = new Map<string, { expiresAt: number; result: WorkspaceGitProbeResult }>();
const asyncGitStatusInflight = new Map<string, Promise<WorkspaceGitProbeResult>>();

function normalizeProcessState(
  rawStatus: unknown,
  activeTurnId: string | null,
): ActorProcessLivenessState {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (TERMINAL_STATUS_SET.has(s)) return 'closed';
  if (s === 'held') return 'held';
  if (s === 'running' || s === 'active' || activeTurnId !== null) return 'running';
  return 'idle';
}

function readGitHeadBranchFast(root: string): string | null {
  try {
    const dotGit = path.join(root, '.git');
    const st = fs.lstatSync(dotGit);
    let gitDir: string | null = null;
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(text);
      if (m?.[1]) gitDir = path.resolve(root, m[1].trim());
    }
    if (!gitDir) return null;
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headRaw);
    return refMatch?.[1] ? refMatch[1].trim() : null;
  } catch {
    return null;
  }
}

function workspaceGitStatus(branch: string | null, result?: SafeGitRunResult): WorkspaceGitProbeResult {
  if (!result?.ok || result.truncatedBytes) {
    return { exists: true, gitStatus: 'unknown', dirtyFiles: null, branch };
  }
  const dirtyFiles = result.stdout.toString('utf8').split(/\r?\n/).filter((line) => line.trim()).length;
  return { exists: true, gitStatus: dirtyFiles > 0 ? 'dirty' : 'clean', dirtyFiles, branch };
}

export function probeWorkspaceGitState(
  root: string | null | undefined,
  opts?: { probeGitStatus?: boolean; cache?: Map<string, WorkspaceGitProbeResult> },
): WorkspaceGitProbeResult {
  if (!root || typeof root !== 'string' || !root.trim()) {
    return { exists: false, gitStatus: 'missing', dirtyFiles: null, branch: null };
  }
  const absRoot = path.resolve(root.trim());
  const cacheKey = `${opts?.probeGitStatus === false ? '0' : '1'}:${absRoot}`;
  const cached = opts?.cache?.get(cacheKey);
  if (cached) return cached;

  let isDir = false;
  try {
    isDir = fs.statSync(absRoot).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    const res: WorkspaceGitProbeResult = {
      exists: false,
      gitStatus: 'missing',
      dirtyFiles: null,
      branch: null,
    };
    opts?.cache?.set(cacheKey, res);
    return res;
  }

  const dotGitPath = path.join(absRoot, '.git');
  let hasDotGit = false;
  try {
    const st = fs.lstatSync(dotGitPath);
    hasDotGit = st.isDirectory() || st.isFile();
  } catch {
    hasDotGit = false;
  }
  const cacheResult = (res: WorkspaceGitProbeResult): WorkspaceGitProbeResult => {
    opts?.cache?.set(cacheKey, res);
    return res;
  };
  if (!hasDotGit) {
    return cacheResult({ exists: true, gitStatus: 'not_git', dirtyFiles: null, branch: null });
  }

  const branch = readGitHeadBranchFast(absRoot);
  if (opts?.probeGitStatus === false) {
    return cacheResult(workspaceGitStatus(branch));
  }

  try {
    return cacheResult(workspaceGitStatus(branch, runHardenedGitSync(absRoot, GIT_STATUS_ARGS, GIT_STATUS_OPTIONS)));
  } catch {
    return cacheResult(workspaceGitStatus(branch));
  }
}

/**
 * Non-blocking counterpart used by the KernelServer RPC loop. Branch and filesystem
 * metadata remain cheap synchronous reads, while `git status` is deduplicated and
 * cached for a short window so concurrent `actor.ps` calls never block the loop.
 */
export async function probeWorkspaceGitStateAsync(
  root: string | null | undefined,
  opts?: { probeGitStatus?: boolean },
): Promise<WorkspaceGitProbeResult> {
  if (!root || typeof root !== 'string' || !root.trim()) {
    return { exists: false, gitStatus: 'missing', dirtyFiles: null, branch: null };
  }
  const absRoot = path.resolve(root.trim());
  let base: WorkspaceGitProbeResult;
  try {
    base = probeWorkspaceGitState(absRoot, { probeGitStatus: false });
  } catch {
    return { exists: false, gitStatus: 'missing', dirtyFiles: null, branch: null };
  }
  if (opts?.probeGitStatus === false || base.gitStatus !== 'unknown') return base;
  const now = Date.now();
  const cached = asyncGitStatusCache.get(absRoot);
  if (cached && cached.expiresAt > now) return cached.result;
  const existing = asyncGitStatusInflight.get(absRoot);
  if (existing) return existing;
  const task = (async () => {
    let result = base;
    try {
      result = workspaceGitStatus(base.branch, await runHardenedGit(absRoot, GIT_STATUS_ARGS, GIT_STATUS_OPTIONS));
    } catch {
      result = base;
    }
    const expiresAt = Date.now() + ASYNC_GIT_STATUS_TTL_MS;
    if (asyncGitStatusCache.size >= 512) {
      for (const [cachedRoot, cached] of asyncGitStatusCache) {
        if (cached.expiresAt <= Date.now()) asyncGitStatusCache.delete(cachedRoot);
      }
    }
    asyncGitStatusCache.set(absRoot, { expiresAt, result });
    return result;
  })().finally(() => {
    asyncGitStatusInflight.delete(absRoot);
  });
  asyncGitStatusInflight.set(absRoot, task);
  return task;
}

interface RunningTurnObservation {
  turnId: string | null;
  startedAt: number | null;
  lastActivityAt: number | null;
}

type RunningTurnRow = { turn_id?: string | null; started_at?: number; updated_at?: number };

function readRunningTurn(row?: RunningTurnRow): RunningTurnObservation {
  return {
    turnId: typeof row?.turn_id === 'string' ? row.turn_id.trim() || null : null,
    startedAt: typeof row?.started_at === 'number' && Number.isFinite(row.started_at) ? Math.floor(row.started_at) : null,
    lastActivityAt: typeof row?.updated_at === 'number' && Number.isFinite(row.updated_at) ? Math.floor(row.updated_at) : null,
  };
}

function queryRunningTurn(db: DatabaseSync, actorId: string): RunningTurnObservation {
  try {
    const row = db
      .prepare(
        `SELECT turn_id, started_at, updated_at FROM turn_attempts
         WHERE actor_id = ? AND status = 'running'
         ORDER BY lease_epoch DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(actorId) as RunningTurnRow | undefined;
    return readRunningTurn(row);
  } catch {
    return readRunningTurn();
  }
}

function queryPendingWaitCount(db: DatabaseSync, actorId: string): number {
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = ? AND status = 'waiting'`)
      .get(actorId) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

interface RawWorktreeLeaseRow {
  actor_id?: string;
  lease_id: string;
  node_id: string;
  status: string;
  lease_epoch: number;
  turn_id: string | null;
  branch: string | null;
  expires_at: number;
}

function mapWorktreeLeaseRow(r: RawWorktreeLeaseRow): ActorWorkspaceLeaseSummary {
  return {
    leaseId: r.lease_id,
    nodeId: r.node_id,
    status: r.status,
    leaseEpoch: Number(r.lease_epoch),
    turnId: r.turn_id ?? null,
    branch: r.branch ?? null,
    expiresAt: Number(r.expires_at),
  };
}

function queryActorActiveLeases(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
): ActorWorkspaceLeaseSummary[] {
  try {
    const rows = db
      .prepare(
        `SELECT lease_id, node_id, status, lease_epoch, turn_id, branch, expires_at
         FROM worktree_leases
         WHERE actor_id = ?
           AND status IN ('active', 'waiting_node')
           AND expires_at > ?
         ORDER BY lease_epoch DESC, acquired_at DESC`,
      )
      .all(actorId, nowMs) as unknown as RawWorktreeLeaseRow[];
    return rows.map(mapWorktreeLeaseRow);
  } catch {
    return [];
  }
}

function resolveAuthoritativeWorkspace(actorRow: Record<string, unknown>): {
  binding: ActorWorkspaceBinding | null;
  kind: 'worktree' | 'dir' | 'none';
  root: string | null;
  branch: string | null;
  repo: string | null;
  writeScope: string[];
} {
  const parsed = parseActorWorkspaceBindingJson(
    typeof actorRow.workspace_json === 'string' ? actorRow.workspace_json : null,
  );
  const workDirCol =
    typeof actorRow.work_dir === 'string' && actorRow.work_dir.trim().length > 0
      ? actorRow.work_dir.trim()
      : null;

  if (parsed) {
    if (parsed.kind === 'worktree') {
      return {
        binding: parsed,
        kind: 'worktree',
        root: parsed.root,
        branch: parsed.branch,
        repo: parsed.repo,
        writeScope: [...parsed.writeScope],
      };
    }
    if (parsed.kind === 'none') {
      return {
        binding: parsed,
        kind: 'none',
        root: null,
        branch: null,
        repo: null,
        writeScope: [],
      };
    }
    return {
      binding: parsed,
      kind: 'dir',
      root: parsed.root,
      branch: null,
      repo: null,
      writeScope: [...(parsed.writeScope ?? [])],
    };
  }

  if (!workDirCol) {
    return {
      binding: null,
      kind: 'none',
      root: null,
      branch: null,
      repo: null,
      writeScope: [],
    };
  }
  return {
    binding: null,
    kind: 'dir',
    root: workDirCol,
    branch: null,
    repo: null,
    writeScope: [],
  };
}

function assembleActorObservation(params: {
  actorRow: Record<string, unknown>;
  activeTurnId: string | null;
  activeTurnStartedAt: number | null;
  lastTurnActivityAt: number | null;
  sessionId: string | null;
  pendingWaits: number;
  activeLeases: ActorWorkspaceLeaseSummary[];
  used: number | null;
  cap: number;
  utilizationPct: number | null;
  compactCount: number;
  isFreshPostCompactSession: boolean;
  probeGitStatus: boolean;
  gitProbeCache?: Map<string, WorkspaceGitProbeResult>;
}): ActorThreeAxisObservation {
  const {
    actorRow,
    activeTurnId,
    activeTurnStartedAt,
    lastTurnActivityAt,
    sessionId,
    pendingWaits,
    activeLeases,
    used,
    cap,
    utilizationPct,
    compactCount,
    isFreshPostCompactSession,
    probeGitStatus,
    gitProbeCache,
  } = params;
  const rawStatus = typeof actorRow.status === 'string' ? actorRow.status : 'unknown';
  const processState = normalizeProcessState(rawStatus, activeTurnId);
  const sessionResumable = processState !== 'closed' && sessionId !== null;
  const ctx = `${used !== null ? String(used) : 'unknown'}/${cap}`;
  const remaining = used !== null ? Math.max(0, cap - used) : null;
  const contextGeneration =
    actorRow.context_generation !== undefined && actorRow.context_generation !== null
      ? Math.max(0, Math.floor(Number(actorRow.context_generation) || 0))
      : 0;

  const ws = resolveAuthoritativeWorkspace(actorRow);
  const gitProbe = ws.root
    ? probeWorkspaceGitState(ws.root, {
        probeGitStatus,
        cache: gitProbeCache,
      })
    : { exists: false, gitStatus: 'missing' as const, dirtyFiles: null, branch: null };

  return {
    liveness: {
      status: rawStatus,
      processState,
      activeTurnId,
      activeTurnStartedAt,
      lastTurnActivityAt,
      sessionId,
      sessionResumable,
      pendingWaits,
      activeLeaseCount: activeLeases.length,
    },
    context: {
      used,
      cap,
      ctx,
      remaining,
      utilizationPct,
      contextGeneration,
      compactCount,
      isFreshPostCompactSession,
    },
    workspaceState: {
      kind: ws.kind,
      root: ws.root,
      exists: gitProbe.exists,
      branch: ws.branch ?? gitProbe.branch,
      repo: ws.repo,
      writeScope: ws.writeScope,
      gitStatus: ws.root ? gitProbe.gitStatus : 'missing',
      dirtyFiles: ws.root ? gitProbe.dirtyFiles : null,
      activeLease: activeLeases[0] ?? null,
    },
  };
}

/**
 * Computes the three orthogonal objective reuse observation axes for an actor:
 * 1. `liveness` (process/execution status + session resumability)
 * 2. `context` (used/cap watermark + context_generation)
 * 3. `workspaceState` (authoritative worktree/dir binding + branch + dirty/clean + active lease)
 */
export function queryActorObservation(
  db: DatabaseSync,
  actorRow: Record<string, unknown>,
  opts: QueryActorObservationOptions = {},
): ActorThreeAxisObservation {
  const actorId = String(actorRow.id);
  const nowMs = opts.nowMs ?? Date.now();
  const watermark = opts.precomputedWatermark;

  let used: number | null;
  let cap: number;
  let utilizationPct: number | null;
  let compactCount: number;
  let isFreshPostCompactSession: boolean;
  let sessionId: string | null;

  if (watermark) {
    const baseline =
      watermark.contextWindowTokens === null &&
      watermark.isFreshPostCompactSession &&
      watermark.latestPostCompactSessionId === null &&
      watermark.activeTokens > 0
        ? watermark.activeTokens
        : null;
    used = watermark.contextWindowTokens ?? baseline;
    cap = watermark.compactAtTokens;
    utilizationPct =
      watermark.contextUtilizationPct ??
      (used !== null && cap > 0 ? Math.round((used / cap) * 1000) / 10 : null);
    compactCount = watermark.compactCount;
    isFreshPostCompactSession = watermark.isFreshPostCompactSession;
    sessionId = watermark.latestPostCompactSessionId;
  } else {
    const light = queryActorPostCompactMetricsLight(db, actorId);
    const effective = resolveEffectiveActorContextMetrics(db, actorId, light, opts.compactAtOpts, {
      nowMs: opts.nowMs,
    });
    used = effective.usedTokens ?? effective.compactBaselineTokens;
    cap = effective.effectiveCompactAtTokens;
    utilizationPct =
      effective.contextUtilizationPct ??
      (used !== null && cap > 0 ? Math.round((used / cap) * 1000) / 10 : null);
    compactCount = light.compactCount;
    isFreshPostCompactSession = effective.isFreshPostCompactSession;
    sessionId = light.latestPostCompactSessionId;
  }

  const runningTurn = queryRunningTurn(db, actorId);
  const activeTurnId = runningTurn.turnId;
  const pendingWaits = queryPendingWaitCount(db, actorId);
  const activeLeases = queryActorActiveLeases(db, actorId, nowMs);
  const rawStatus = typeof actorRow.status === 'string' ? actorRow.status : 'unknown';
  const processState = normalizeProcessState(rawStatus, activeTurnId);
  const ws = resolveAuthoritativeWorkspace(actorRow);
  const shouldProbeGit =
    opts.probeGitStatus ?? (ws.kind === 'worktree' && processState !== 'closed');

  return assembleActorObservation({
    actorRow,
    activeTurnId,
    activeTurnStartedAt: runningTurn.startedAt,
    lastTurnActivityAt: runningTurn.lastActivityAt,
    sessionId,
    pendingWaits,
    activeLeases,
    used,
    cap,
    utilizationPct,
    compactCount,
    isFreshPostCompactSession,
    probeGitStatus: shouldProbeGit,
    gitProbeCache: opts.gitProbeCache,
  });
}

export async function queryActorObservationAsync(
  db: DatabaseSync,
  actorRow: Record<string, unknown>,
  opts: QueryActorObservationOptions = {},
): Promise<ActorThreeAxisObservation> {
  const observation = queryActorObservation(db, actorRow, { ...opts, probeGitStatus: false });
  if (!observation.workspaceState.root || opts.probeGitStatus === false) return observation;
  const git = await probeWorkspaceGitStateAsync(observation.workspaceState.root);
  return {
    ...observation,
    workspaceState: {
      ...observation.workspaceState,
      exists: git.exists,
      branch: observation.workspaceState.branch ?? git.branch,
      gitStatus: git.gitStatus,
      dirtyFiles: git.dirtyFiles,
    },
  };
}

function forEachIdChunk(ids: readonly string[], fn: (chunk: string[], placeholders: string) => void): void {
  forEachChunk(ids, SQL_IN_CHUNK_SIZE, (chunk) => fn(chunk, sqlPlaceholders(chunk.length)));
}

/**
 * Batched 3-axis actor observation for list views (`ctx ps`):
 * avoids N+1 SQLite queries (turn_attempts, actor_waits, worktree_leases, compact counts,
 * active view entries, assistant-message presence) and bounds synchronous `git status`
 * probing to active non-terminal worktrees only.
 */
export function queryActorObservationsBatch(
  db: DatabaseSync,
  actorRows: readonly Record<string, unknown>[],
  opts: QueryActorObservationsBatchOptions = {},
): Map<string, ActorThreeAxisObservation> {
  return withPinnedDbSchema(db, () => queryActorObservationsBatchPinned(db, actorRows, opts));
}

function queryActorObservationsBatchPinned(
  db: DatabaseSync,
  actorRows: readonly Record<string, unknown>[],
  opts: QueryActorObservationsBatchOptions = {},
): Map<string, ActorThreeAxisObservation> {
  const result = new Map<string, ActorThreeAxisObservation>();
  if (actorRows.length === 0) return result;

  const nowMs = opts.nowMs ?? Date.now();
  const compactEnv =
    typeof opts.compactAtOpts === 'object' && opts.compactAtOpts !== null ? opts.compactAtOpts.env : undefined;
  const explicitDbPath =
    typeof opts.compactAtOpts === 'object' && opts.compactAtOpts !== null ? opts.compactAtOpts.dbPath : undefined;
  const effectiveDbPath = explicitDbPath ?? resolveSqliteDbFilePath(db);
  const resolvedCompactAtOpts: number | ResolveCompactAtTokensOptions | undefined =
    typeof opts.compactAtOpts === 'number'
      ? opts.compactAtOpts
      : opts.compactAtOpts !== undefined
        ? effectiveDbPath && !opts.compactAtOpts.dbPath
          ? { ...opts.compactAtOpts, dbPath: effectiveDbPath }
          : opts.compactAtOpts
        : effectiveDbPath
          ? { dbPath: effectiveDbPath }
          : undefined;
  const configuredCap = resolveRuntimeCompactAtTokens(resolvedCompactAtOpts);
  const perActorCompactAtOpts: ResolveCompactAtTokensOptions = {
    explicit: configuredCap,
    ...(effectiveDbPath ? { dbPath: effectiveDbPath } : {}),
    ...(compactEnv ? { env: compactEnv } : {}),
  };
  const liveSidecarFiles = listLiveActorContextTelemetrySidecarFiles(effectiveDbPath, compactEnv);
  const gitProbeCache = opts.gitProbeCache ?? new Map<string, WorkspaceGitProbeResult>();
  const maxGitProbes =
    opts.maxGitStatusProbes !== undefined
      ? Math.max(0, Math.floor(opts.maxGitStatusProbes))
      : DEFAULT_MAX_BATCH_GIT_PROBES;

  const actorIds: string[] = [];
  const seenIds = new Set<string>();
  for (const row of actorRows) {
    const id = String(row.id);
    if (!seenIds.has(id)) {
      seenIds.add(id);
      actorIds.push(id);
    }
  }

  const runningTurnByActor = new Map<string, RunningTurnObservation>();
  const pendingWaitsByActor = new Map<string, number>();
  const activeLeasesByActor = new Map<string, ActorWorkspaceLeaseSummary[]>();
  const compactCountByActor = new Map<string, number>();
  const latestCompactByActor = new Map<string, BatchedLatestCompactBoundary>();
  const activeViewEntriesByActor = new Map<string, number>();
  const activeViewPosByActor = new Map<string, Map<string, number>>();

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const rows = db
        .prepare(
          `SELECT actor_id, turn_id, started_at, updated_at FROM turn_attempts
           WHERE status = 'running' AND actor_id IN (${placeholders})
           ORDER BY lease_epoch DESC, updated_at DESC`,
        )
        .all(...chunk) as Array<RunningTurnRow & { actor_id: string }>;
      for (const r of rows) {
        if (runningTurnByActor.has(r.actor_id)) continue;
        runningTurnByActor.set(r.actor_id, readRunningTurn(r));
      }
    });
  } catch {
    // older/minimal DB without turn_attempts
  }

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const rows = db
        .prepare(
          `SELECT actor_id, COUNT(*) AS c FROM actor_waits
           WHERE status = 'waiting' AND actor_id IN (${placeholders})
           GROUP BY actor_id`,
        )
        .all(...chunk) as Array<{ actor_id: string; c: number }>;
      for (const r of rows) {
        pendingWaitsByActor.set(r.actor_id, Number(r.c ?? 0));
      }
    });
  } catch {
    // older/minimal DB without actor_waits
  }

  try {
    if (hasTable(db, 'worktree_leases')) {
      forEachIdChunk(actorIds, (chunk, placeholders) => {
        const rows = db
          .prepare(
            `SELECT actor_id, lease_id, node_id, status, lease_epoch, turn_id, branch, expires_at
             FROM worktree_leases
             WHERE status IN ('active', 'waiting_node')
               AND expires_at > ?
               AND actor_id IN (${placeholders})
             ORDER BY lease_epoch DESC, acquired_at DESC`,
          )
          .all(nowMs, ...chunk) as unknown as Array<RawWorktreeLeaseRow & { actor_id: string }>;
        for (const r of rows) {
          let list = activeLeasesByActor.get(r.actor_id);
          if (!list) {
            list = [];
            activeLeasesByActor.set(r.actor_id, list);
          }
          list.push(mapWorktreeLeaseRow(r));
        }
      });
    }
  } catch {
    // ignore if older schema
  }

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const compactRows = db
        .prepare(
          `SELECT actor_id, id, rowid AS seq, created_at, token_count FROM messages_meta
           WHERE kind = 'compact' AND actor_id IN (${placeholders})`,
        )
        .all(...chunk) as Array<{ actor_id: string; id: string; seq: number; created_at: number; token_count?: number }>;
      for (const r of compactRows) {
        compactCountByActor.set(r.actor_id, (compactCountByActor.get(r.actor_id) ?? 0) + 1);
        const seq = Number(r.seq);
        const createdAt = Number(r.created_at);
        const tok = Number(r.token_count ?? 0);
        const prev = latestCompactByActor.get(r.actor_id);
        if (!prev || createdAt > prev.created_at || (createdAt === prev.created_at && seq > prev.seq)) {
          latestCompactByActor.set(r.actor_id, {
            id: r.id,
            seq,
            created_at: createdAt,
            active_view_pos: null,
            token_count: Number.isFinite(tok) && tok > 0 ? Math.trunc(tok) : 0,
          });
        }
      }
    });
  } catch {
    // ignore if older schema
  }

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const viewCounts = db
        .prepare(
          `SELECT actor_id, COUNT(*) AS c FROM view_entries
           WHERE active = 1 AND actor_id IN (${placeholders})
           GROUP BY actor_id`,
        )
        .all(...chunk) as Array<{ actor_id: string; c: number }>;
      for (const r of viewCounts) {
        activeViewEntriesByActor.set(r.actor_id, Number(r.c ?? 0));
      }
    });
  } catch {
    // ignore if older schema
  }

  const compactViewPairs: ViewEntryProbePair[] = [];
  for (const [actorId, latestCompact] of latestCompactByActor) {
    compactViewPairs.push({ actorId, entryId: latestCompact.id });
  }
  const compactActiveViews = queryExactViewEntries(db, compactViewPairs, true);
  for (const [actorId, latestCompact] of latestCompactByActor) {
    const compactView = compactActiveViews.get(actorId)?.get(latestCompact.id);
    if (compactView?.position !== null && compactView?.position !== undefined && Number.isFinite(compactView.position)) {
      latestCompact.active_view_pos = compactView.position;
    }
    if (latestCompact.token_count <= 0 && compactView?.tokenCount !== null && compactView?.tokenCount !== undefined) {
      if (compactView.tokenCount > 0) latestCompact.token_count = Math.trunc(compactView.tokenCount);
    }
  }

  const lightMetricsByActor = batchQueryActorPostCompactMetricsLight(
    db,
    actorIds,
    compactCountByActor,
    latestCompactByActor,
    activeViewEntriesByActor,
    activeViewPosByActor,
  );

  let gitStatusProbesUsed = 0;
  for (const actorRow of actorRows) {
    const actorId = String(actorRow.id);
    const runningTurn = runningTurnByActor.get(actorId) ?? readRunningTurn();
    const activeTurnId = runningTurn.turnId;
    const pendingWaits = pendingWaitsByActor.get(actorId) ?? 0;
    const activeLeases = activeLeasesByActor.get(actorId) ?? [];
    const compactCount = compactCountByActor.get(actorId) ?? 0;

    let used: number | null = null;
    let actorCap = configuredCap;
    let utilizationPct: number | null = null;
    let isFreshPostCompactSession = compactCount > 0;
    let sessionId: string | null = null;
    const hasLiveCandidate =
      hasLiveActorContextTelemetryInMemory(actorId, effectiveDbPath) ||
      Boolean(liveSidecarFiles && liveSidecarFiles.has(resolveLiveTelemetrySidecarFilename(actorId)));

    const latestCompact = latestCompactByActor.get(actorId);
    const compactBaselineTokens =
      latestCompact && latestCompact.token_count > 0 ? latestCompact.token_count : null;

    // The batched light query already probes assistant rows for every actor and
    // returns an empty metric for actors without one. Resolving that empty
    // metric here preserves live-telemetry and compact-baseline handling while
    // avoiding a full messages_meta DISTINCT scan on every ctx ps refresh.
    const baseLight = lightMetricsByActor.get(actorId) ?? {
      compactCount,
      latestCompactBoundaryId: latestCompact?.id ?? 'genesis',
      contextWindowTokens: null,
      modelContextWindowTokens: null,
      latestCommittedTurnId: null,
      latestCommittedCreatedAt: null,
      latestPostCompactSessionId: null,
    };
    const light =
      baseLight.compactBaselineTokens !== undefined
        ? baseLight
        : { ...baseLight, compactBaselineTokens };
    const effective = resolveEffectiveActorContextMetrics(db, actorId, light, perActorCompactAtOpts, {
      nowMs: opts.nowMs,
      skipLiveTelemetry: !hasLiveCandidate,
    });
    used = effective.usedTokens ?? effective.compactBaselineTokens;
    actorCap = effective.effectiveCompactAtTokens;
    utilizationPct =
      effective.contextUtilizationPct ??
      (used !== null && actorCap > 0 ? Math.round((used / actorCap) * 1000) / 10 : null);
    isFreshPostCompactSession = effective.isFreshPostCompactSession;
    sessionId = light.latestPostCompactSessionId;

    const rawStatus = typeof actorRow.status === 'string' ? actorRow.status : 'unknown';
    const processState = normalizeProcessState(rawStatus, activeTurnId);
    const ws = resolveAuthoritativeWorkspace(actorRow);

    let shouldProbeGit = false;
    if (opts.probeGitStatus === false) {
      shouldProbeGit = false;
    } else if (ws.kind === 'worktree' && processState !== 'closed') {
      if (opts.probeGitStatus === true || gitStatusProbesUsed < maxGitProbes) {
        shouldProbeGit = true;
        gitStatusProbesUsed += 1;
      }
    }

    result.set(
      actorId,
      assembleActorObservation({
        actorRow,
        activeTurnId,
        activeTurnStartedAt: runningTurn.startedAt,
        lastTurnActivityAt: runningTurn.lastActivityAt,
        sessionId,
        pendingWaits,
        activeLeases,
        used,
        cap: actorCap,
        utilizationPct,
        compactCount,
        isFreshPostCompactSession,
        probeGitStatus: shouldProbeGit,
        gitProbeCache,
      }),
    );
  }
  return result;
}

export async function queryActorObservationsBatchAsync(
  db: DatabaseSync,
  actorRows: readonly Record<string, unknown>[],
  opts: QueryActorObservationsBatchOptions = {},
): Promise<Map<string, ActorThreeAxisObservation>> {
  const result = queryActorObservationsBatch(db, actorRows, { ...opts, probeGitStatus: false });
  if (opts.probeGitStatus === false || result.size === 0) return result;
  const maxProbes = opts.maxGitStatusProbes === undefined
    ? DEFAULT_MAX_BATCH_GIT_PROBES
    : Math.max(0, Math.floor(opts.maxGitStatusProbes));
  const pending: Array<{ id: string; observation: ActorThreeAxisObservation }> = [];
  for (const [id, observation] of result) {
    if (pending.length >= maxProbes) break;
    if (observation.workspaceState.root && observation.liveness.processState !== 'closed') {
      pending.push({ id, observation });
    }
  }
  const probes = await Promise.all(pending.map(async ({ id, observation }) => ({
    id,
    observation,
    git: await probeWorkspaceGitStateAsync(observation.workspaceState.root),
  })));
  for (const { id, observation, git } of probes) {
    result.set(id, {
      ...observation,
      workspaceState: {
        ...observation.workspaceState,
        exists: git.exists,
        branch: observation.workspaceState.branch ?? git.branch,
        gitStatus: git.gitStatus,
        dirtyFiles: git.dirtyFiles,
      },
    });
  }
  return result;
}

export function formatWorkspaceCompactTag(ws: ActorWorkspaceObservation): string {
  if (ws.kind === 'worktree') {
    const branchLabel = ws.branch ?? 'detached';
    const dirtySuffix =
      ws.gitStatus === 'dirty' && ws.dirtyFiles !== null && ws.dirtyFiles > 0
        ? `dirty:${ws.dirtyFiles}`
        : ws.gitStatus;
    return `worktree:${branchLabel}(${dirtySuffix})`;
  }
  if (ws.kind === 'dir') {
    return ws.exists ? 'dir' : 'dir(missing)';
  }
  return 'none';
}

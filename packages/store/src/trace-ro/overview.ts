import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk, sqlPlaceholders } from '../db.ts';
import { contextSections } from '../turn-context.ts';
import { SQL_IN_CHUNK_SIZE, type TraceTurnHeader } from './turns.ts';

export const DEFAULT_RECENT_TRACE_ACTOR_LIMIT = 50;
export const MAX_RECENT_TRACE_ACTOR_LIMIT = 200;
const TERMINAL_ACTOR_STATUS_SET = new Set(['exited', 'closed', 'killed']);

function clampRecentActorLimit(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_RECENT_TRACE_ACTOR_LIMIT;
  return Math.max(1, Math.min(MAX_RECENT_TRACE_ACTOR_LIMIT, Math.trunc(raw)));
}

function isActiveActorStatus(status: string): boolean {
  return !TERMINAL_ACTOR_STATUS_SET.has(status);
}

interface Totals {
  turnCount: number;
  requestCount: number;
  annotationCount: number;
  totalChars: number;
  estimatedTokens: number;
}

function totals(): Totals {
  return { turnCount: 0, requestCount: 0, annotationCount: 0, totalChars: 0, estimatedTokens: 0 };
}

export interface TraceActor extends Totals {
  id: string;
  name: string;
  parentId: string | null;
  status: string;
  issueIds: string[];
  updatedAt: number;
}

export interface TraceIssue extends Totals {
  id: string;
  title: string;
  status: string;
  updatedAt: number;
  actorIds: string[];
}

export interface TraceOverview extends Totals {
  actors: TraceActor[];
  issues: TraceIssue[];
}

export interface TraceOverviewOptions {
  includeRecent?: boolean;
  selectedActorId?: string;
  selectedIssueId?: string;
  recentActorLimit?: number;
}

type OverviewActorRow = {
  id: string;
  name: string;
  status: string;
  parent_id: string | null;
  issue_id: string | null;
  updated_at: number;
};

export function traceOverview(
  db: DatabaseSync,
  turns: TraceTurnHeader[],
  options: boolean | TraceOverviewOptions = false,
): TraceOverview {
  const opts: TraceOverviewOptions = typeof options === 'boolean' ? { includeRecent: options } : options;
  const includeRecent = Boolean(opts.includeRecent);
  const recentActorLimit = clampRecentActorLimit(opts.recentActorLimit);
  const actors = new Map<string, TraceActor>();
  const issues = new Map<string, TraceIssue>();
  const overview = totals();
  const counted = new Map<Totals, Set<string>>();
  function count(bucket: Totals, turn: TraceTurnHeader) {
    let ids = counted.get(bucket);
    if (!ids) counted.set(bucket, ids = new Set());
    ids.add(turn.turnId);
    bucket.turnCount = ids.size;
    bucket.requestCount += turn.requestCount;
    bucket.annotationCount += turn.annotationCount;
    for (const section of contextSections) {
      bucket.totalChars += turn.sizes[section].chars;
      bucket.estimatedTokens += turn.sizes[section].estimatedTokens;
    }
  }
  const addIssue = (id: string, title: string, status: string, updatedAt: number): TraceIssue => {
    const existing = issues.get(id);
    if (existing) return existing;
    const issue = { id, title, status, updatedAt, actorIds: [], ...totals() };
    issues.set(id, issue);
    return issue;
  };
  const addActorRow = (row: OverviewActorRow): TraceActor => {
    const id = String(row.id);
    const existing = actors.get(id);
    if (existing) return existing;
    const actor: TraceActor = {
      id,
      name: String(row.name),
      status: String(row.status),
      parentId: row.parent_id == null ? null : String(row.parent_id),
      issueIds: row.issue_id ? [String(row.issue_id)] : [],
      updatedAt: Number(row.updated_at),
      ...totals(),
    };
    actors.set(actor.id, actor);
    if (row.issue_id) {
      const issue = issues.get(String(row.issue_id));
      if (issue && !issue.actorIds.includes(actor.id)) issue.actorIds.push(actor.id);
    }
    return actor;
  };
  if (includeRecent) {
    const recent = db.prepare(`SELECT id,title,status,updated_at FROM issues WHERE status IN ('todo','doing')
      OR id IN (SELECT id FROM issues ORDER BY updated_at DESC LIMIT 30)`).all();
    for (const row of recent) addIssue(String(row.id), String(row.title), String(row.status), Number(row.updated_at));
    if (opts.selectedIssueId && !issues.has(opts.selectedIssueId)) {
      const selectedIssue = db.prepare(`SELECT id,title,status,updated_at FROM issues WHERE id = ?`).get(opts.selectedIssueId) as {
        id: string; title: string; status: string; updated_at: number;
      } | undefined;
      if (selectedIssue) {
        addIssue(String(selectedIssue.id), String(selectedIssue.title), String(selectedIssue.status), Number(selectedIssue.updated_at));
      }
    }
    // Keep the live actor selector useful without loading thousands of exited historical workers:
    // include root + active actors, a bounded recent window, filter-scoped actors, and actors on the current page.
    const activeCap = Math.max(recentActorLimit * 4, MAX_RECENT_TRACE_ACTOR_LIMIT);
    const canaryFilter = opts.selectedActorId === '__leaf_release_canary__' ? '' : " AND id <> '__leaf_release_canary__'";
    const activeActorRows = db.prepare(`SELECT id,name,status,parent_id,issue_id,updated_at FROM actors
      WHERE (kind = 'root' OR (kind = 'worker' AND status IN ('idle','running','held','waiting')))
        ${canaryFilter}
      ORDER BY updated_at DESC, id LIMIT ?`).all(activeCap) as OverviewActorRow[];
    for (const row of activeActorRows) addActorRow(row);

    const recentActorRows = db.prepare(`SELECT id,name,status,parent_id,issue_id,updated_at FROM actors
      WHERE id <> '__leaf_release_canary__' OR ? = '__leaf_release_canary__'
      ORDER BY updated_at DESC, id LIMIT ?`).all(opts.selectedActorId ?? '', recentActorLimit) as OverviewActorRow[];
    for (const row of recentActorRows) addActorRow(row);

    if (opts.selectedIssueId) {
      const issueActorRows = db.prepare(`SELECT id,name,status,parent_id,issue_id,updated_at FROM actors
        WHERE issue_id = ? ORDER BY updated_at DESC, id LIMIT ?`).all(opts.selectedIssueId, recentActorLimit) as OverviewActorRow[];
      for (const row of issueActorRows) addActorRow(row);
    }

    const referencedActorIds = new Set<string>();
    if (opts.selectedActorId && !actors.has(opts.selectedActorId)) {
      referencedActorIds.add(opts.selectedActorId);
    }
    for (const turn of turns) {
      if (turn.actorId && !actors.has(turn.actorId)) referencedActorIds.add(turn.actorId);
      if (turn.parentId && !actors.has(turn.parentId)) referencedActorIds.add(turn.parentId);
    }
    if (referencedActorIds.size > 0) {
      const loadedParentIds = new Set<string>();
      forEachChunk([...referencedActorIds], SQL_IN_CHUNK_SIZE, (chunk) => {
        const rows = db.prepare(
          `SELECT id,name,status,parent_id,issue_id,updated_at FROM actors WHERE id IN (${sqlPlaceholders(chunk.length)})`,
        ).all(...chunk) as OverviewActorRow[];
        for (const row of rows) {
          addActorRow(row);
          if (row.parent_id && !actors.has(String(row.parent_id))) {
            loadedParentIds.add(String(row.parent_id));
          }
        }
      });
      if (loadedParentIds.size > 0) {
        forEachChunk([...loadedParentIds], SQL_IN_CHUNK_SIZE, (chunk) => {
          const rows = db.prepare(
            `SELECT id,name,status,parent_id,issue_id,updated_at FROM actors WHERE id IN (${sqlPlaceholders(chunk.length)})`,
          ).all(...chunk) as OverviewActorRow[];
          for (const row of rows) addActorRow(row);
        });
      }
    }
  }
  const missingIssueIds = new Set<string>();
  for (const turn of turns) {
    for (const id of turn.issueIds) {
      if (!issues.has(id)) missingIssueIds.add(id);
    }
  }
  if (missingIssueIds.size > 0) {
    forEachChunk([...missingIssueIds], SQL_IN_CHUNK_SIZE, (chunk) => {
      const rows = db.prepare(
        `SELECT id,title,status,updated_at FROM issues WHERE id IN (${sqlPlaceholders(chunk.length)})`,
      ).all(...chunk) as Array<{ id: string; title: string; status: string; updated_at: number }>;
      for (const row of rows) {
        addIssue(String(row.id), String(row.title), String(row.status), Number(row.updated_at));
      }
    });
  }
  for (const turn of turns) {
    count(overview, turn);
    let actor = actors.get(turn.actorId);
    if (!actor) {
      actor = { id: turn.actorId, name: turn.actorName, status: turn.status, parentId: turn.parentId,
        issueIds: [], updatedAt: turn.createdAt, ...totals() };
      actors.set(actor.id, actor);
    }
    count(actor, turn);
    for (const id of turn.issueIds) {
      let issue = issues.get(id);
      if (!issue) {
        issue = addIssue(id, id, 'archived', turn.createdAt);
      }
      count(issue, turn);
      if (!actor.issueIds.includes(id)) actor.issueIds.push(id);
      if (!issue.actorIds.includes(actor.id)) issue.actorIds.push(actor.id);
    }
  }
  const activeIssue = (issue: TraceIssue) => Number(issue.status === 'doing' || issue.status === 'todo');
  const activeActor = (actor: TraceActor) => Number(isActiveActorStatus(actor.status));
  return {
    ...overview,
    actors: [...actors.values()].sort(
      (a, b) => activeActor(b) - activeActor(a) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    ),
    issues: [...issues.values()].sort((a, b) => activeIssue(b) - activeIssue(a) || b.updatedAt - a.updatedAt),
  };
}

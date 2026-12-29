// Deterministic read-only Context Hygiene clean-skip gate for Dream.
// All SQL queries rely strictly on existing indexes (`idx_messages_kind_created`,
// `idx_messages_actor_kind_created`, `idx_messages_system_pin`, `idx_sync_actions_ts`)
// with zero temp B-tree sorts and zero unfiltered tail cutoffs.
// Designed to execute off-thread in the WAL worker (or outside `BEGIN IMMEDIATE`) so
// `compact.commit` write transactions perform zero sync FS I/O and zero hygiene scans.

import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildActorScopes,
  collectActorAncestors,
  matchesPinnedScopes,
  parseAndNormalizePinScope,
} from '../../../../store/src/index.ts';

export const DREAM_CLEAN_SKIP_REASON = 'no_hygiene_candidates_since_last_dream';
const DREAM_HYGIENE_MATCH_LIMIT = 500;
const DREAM_HYGIENE_SUBTREE_MAX_HOPS = 16;

export interface DreamHygieneGateScope {
  actorId: string;
  actorKind: string;
  projectId?: string | null;
}

export interface DreamHygieneGateResult {
  shouldRun: boolean;
  reason?: string;
  signals: string[];
}

export interface DreamHygieneGateOptions {
  hasOwnerInput?: boolean;
  hasGitEvolution?: boolean;
  hasInvariantViolations?: boolean;
  hasFrictionSignals?: boolean;
  /** Precomputed off-thread / outside `BEGIN IMMEDIATE` pinned-note/memory change flag. */
  hasPinnedNoteChanges?: boolean;
  /** Precomputed off-thread / outside `BEGIN IMMEDIATE` friction-note flag. */
  hasFrictionNotes?: boolean;
  /** Precomputed off-thread / outside `BEGIN IMMEDIATE` SKILL.md mtime change flag. */
  hasSkillFileChanges?: boolean;
  effectiveWorkDir?: string | null;
  runtimeEnv?: NodeJS.ProcessEnv;
  extraSkillDirs?: readonly string[];
}

export function parseExtraSkillDirs(runtimeEnv?: NodeJS.ProcessEnv): string[] {
  const envSkills = runtimeEnv?.LEAF_SKILLS_DIR?.trim();
  if (!envSkills) return [];
  const dirs: string[] = [];
  for (const part of envSkills.split(path.delimiter)) {
    const trimmed = part.trim();
    if (trimmed) dirs.push(trimmed);
  }
  return dirs;
}

function createScopeMatcher(db: DatabaseSync, scope: DreamHygieneGateScope) {
  const isGlobal = scope.actorKind === 'root';
  const scopeProjectId = scope.projectId ?? null;
  let subtreeIds: Set<string> | null = null;
  let actorScopes: string[] | null = null;
  let ancestorIds: string[] | null = null;

  const loadSubtreeIds = (): Set<string> => {
    if (!subtreeIds) {
      subtreeIds = new Set([scope.actorId]);
      if (scopeProjectId) subtreeIds.add(scopeProjectId);
      try {
        const rows = db
          .prepare(
            `WITH RECURSIVE subtree(id, depth) AS (
               SELECT ? AS id, 0 AS depth
               UNION
               SELECT a.id, s.depth + 1 FROM actors a
               JOIN subtree s ON (a.parent_id = s.id OR a.project_id = s.id)
               WHERE s.depth < ${DREAM_HYGIENE_SUBTREE_MAX_HOPS} AND a.id != s.id
             )
             SELECT id FROM subtree`,
          )
          .all(scope.actorId) as Array<{ id: string }>;
        for (const r of rows) subtreeIds.add(r.id);
      } catch { /* legacy/minimal DB guard */ }
    }
    return subtreeIds;
  };

  const isActorInScope = (candidateActorId: string | null | undefined): boolean => {
    if (isGlobal) return true;
    const candidate = typeof candidateActorId === 'string' ? candidateActorId.trim() : '';
    if (!candidate) return false;
    if (candidate === scope.actorId || (scopeProjectId !== null && candidate === scopeProjectId)) {
      return true;
    }
    return loadSubtreeIds().has(candidate);
  };

  const extractTargetActorId = (token: string): string | null => {
    if (token.startsWith('actor:')) return token.slice('actor:'.length).trim() || null;
    if (token.startsWith('project:')) return token.slice('project:'.length).trim() || null;
    if (token.startsWith('subtree:')) return token.slice('subtree:'.length).trim() || null;
    return token.trim() || null;
  };

  const isDescendantTokenMatch = (token: string, excludedSet?: ReadonlySet<string>): boolean => {
    const id = extractTargetActorId(token);
    if (!id || id === scope.actorId || (scopeProjectId !== null && id === scopeProjectId)) {
      return false;
    }
    if (
      excludedSet &&
      (excludedSet.has(id) || excludedSet.has(`actor:${id}`) || excludedSet.has(`project:${id}`))
    ) {
      return false;
    }
    return loadSubtreeIds().has(id);
  };

  const isMemoryScopeRelevant = (rawMemScope: unknown): boolean => {
    if (isGlobal) return true;
    const s = typeof rawMemScope === 'string' ? rawMemScope.trim() : '';
    if (!s) return true;

    if (!actorScopes) {
      actorScopes = buildActorScopes({
        id: scope.actorId,
        kind: scope.actorKind,
        projectId: scopeProjectId,
      });
    }
    if (!ancestorIds) {
      ancestorIds = collectActorAncestors(db, scope.actorId);
    }

    // 1. Delegate to canonical Leaf pinned-note scope evaluation (handles global, *,
    //    role scopes, project:<id>, subtree:<id>, ancestor subtree:root, and JSON rules).
    if (
      matchesPinnedScopes(s, actorScopes, {
        actorId: scope.actorId,
        projectId: scopeProjectId,
        ancestorIds,
      })
    ) {
      return true;
    }

    // 2. Also match pins explicitly targeting a descendant actor inside this project's subtree
    //    (e.g. `actor:<worker>`, `subtree:<child>`, or JSON `include`/`subtree` rules).
    let parsed: ReturnType<typeof parseAndNormalizePinScope>;
    try {
      parsed = parseAndNormalizePinScope(s);
    } catch {
      return false;
    }
    if (parsed.kind === 'string') {
      return isDescendantTokenMatch(parsed.token!);
    }
    return parsed.rules!.some((item) => {
      if (typeof item === 'string') {
        return isDescendantTokenMatch(item);
      }
      const excluded = Array.isArray(item.exclude) ? new Set(item.exclude) : undefined;
      if (
        excluded &&
        Array.isArray(item.subtree) &&
        item.subtree.length > 0 &&
        (excluded.has(scope.actorId) ||
          excluded.has(`actor:${scope.actorId}`) ||
          (scopeProjectId !== null &&
            (excluded.has(scopeProjectId) || excluded.has(`project:${scopeProjectId}`))))
      ) {
        return false;
      }
      const hitInclude =
        Array.isArray(item.include) && item.include.some((t) => isDescendantTokenMatch(t, excluded));
      const hitSubtree =
        Array.isArray(item.subtree) && item.subtree.some((t) => isDescendantTokenMatch(t, excluded));
      return hitInclude || hitSubtree;
    });
  };

  const isPinnedNoteRelevant = (ownerActor: string | null | undefined, rawNoteScope: unknown): boolean => {
    if (isGlobal) return true;
    if (typeof rawNoteScope === 'string' && rawNoteScope.trim().length > 0) {
      return isMemoryScopeRelevant(rawNoteScope);
    }
    return isActorInScope(ownerActor);
  };

  return { isGlobal, isActorInScope, isMemoryScopeRelevant, isPinnedNoteRelevant };
}

function noteMetaHasNonDreamPinMutationSince(
  row: { actor_id: string; created_at: number; meta: string | null },
  sinceMs: number,
  isPinnedNoteRelevant: (ownerActor: string | null | undefined, rawNoteScope: unknown) => boolean,
): boolean {
  if (!row.meta) return false;
  if (
    !row.meta.includes('"systemPin"') &&
    !row.meta.includes('"pinnedAt"') &&
    !row.meta.includes('"unpinnedAt"')
  ) {
    return false;
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(row.meta);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    parsed = raw as Record<string, unknown>;
  } catch {
    return false;
  }
  if (!isPinnedNoteRelevant(row.actor_id, parsed.scope)) return false;

  const createdAt = Number(row.created_at ?? 0);
  const pinnedAt =
    typeof parsed.pinnedAt === 'number' && Number.isFinite(parsed.pinnedAt) ? parsed.pinnedAt : 0;
  const unpinnedAt =
    typeof parsed.unpinnedAt === 'number' && Number.isFinite(parsed.unpinnedAt) ? parsed.unpinnedAt : 0;
  const pinnedBy =
    typeof parsed.pinnedBy === 'string' && parsed.pinnedBy.trim() ? parsed.pinnedBy.trim() : row.actor_id;
  const unpinnedBy = typeof parsed.unpinnedBy === 'string' ? parsed.unpinnedBy.trim() : '';

  if (
    createdAt > sinceMs &&
    parsed.systemPin === true &&
    !row.actor_id.startsWith('dream-') &&
    !pinnedBy.startsWith('dream-')
  ) {
    return true;
  }
  if (pinnedAt > sinceMs && !pinnedBy.startsWith('dream-')) {
    return true;
  }
  if (unpinnedAt > sinceMs && !unpinnedBy.startsWith('dream-')) {
    return true;
  }
  return false;
}

/**
 * Checks whether any non-Dream pinned note or legacy memory relevant to `scope` was
 * created, pinned, updated, or unpinned strictly after `sinceMs`.
 * Uses strictly indexed scans (`idx_messages_kind_created`, `idx_sync_actions_ts`,
 * `idx_messages_system_pin`) with zero `USE TEMP B-TREE` sorts and filters `sync_actions`
 * BEFORE `LIMIT` so routine `message` rows never crowd out old-note pin/unpin mutations.
 */
export function hasPinnedNoteChangesSince(
  db: DatabaseSync,
  scope: DreamHygieneGateScope,
  sinceMs: number,
): boolean {
  const { isPinnedNoteRelevant } = createScopeMatcher(db, scope);

  // 1. Newly created pinned/pin-mutated notes since `sinceMs` via `idx_messages_kind_created`.
  try {
    const recentNoteRows = db
      .prepare(
        `SELECT actor_id, created_at, meta
         FROM messages_meta
         WHERE kind = 'note'
           AND created_at > ?
           AND (
             instr(meta, '"systemPin"') > 0
             OR instr(meta, '"pinnedAt"') > 0
             OR instr(meta, '"unpinnedAt"') > 0
           )
         LIMIT ${DREAM_HYGIENE_MATCH_LIMIT}`,
      )
      .all(sinceMs) as Array<{ actor_id: string; created_at: number; meta: string | null }>;
    for (const row of recentNoteRows) {
      if (noteMetaHasNonDreamPinMutationSince(row, sinceMs, isPinnedNoteRelevant)) return true;
    }
  } catch { /* legacy/minimal DB guard */ }

  // 2. Pin/unpin mutations (including old notes created long before `sinceMs`)
  //    via `idx_sync_actions_ts`. Filtering happens BEFORE `LIMIT` so routine `message`
  //    sync_actions never crowd out pin/unpin events.
  try {
    const syncRows = db
      .prepare(
        `SELECT payload
         FROM sync_actions
         WHERE ts > ?
           AND +entity_type = 'message'
           AND instr(payload, '"systemPin"') > 0
         LIMIT ${DREAM_HYGIENE_MATCH_LIMIT}`,
      )
      .all(sinceMs) as Array<{ payload: string | null }>;
    for (const row of syncRows) {
      if (!row.payload) continue;
      try {
        const obj = JSON.parse(row.payload) as {
          kind?: unknown;
          actorId?: unknown;
          scope?: unknown;
          pinnedBy?: unknown;
          unpinnedBy?: unknown;
        };
        if (obj.kind !== 'note') continue;
        const ownerActor = typeof obj.actorId === 'string' ? obj.actorId.trim() : '';
        if (!isPinnedNoteRelevant(ownerActor, obj.scope)) continue;
        const mutator =
          (typeof obj.pinnedBy === 'string' && obj.pinnedBy.trim()) ||
          (typeof obj.unpinnedBy === 'string' && obj.unpinnedBy.trim()) ||
          ownerActor;
        if (!mutator.startsWith('dream-')) return true;
      } catch { /* ignore malformed payload */ }
    }
  } catch { /* legacy/minimal DB guard */ }

  // 3. Currently system-pinned notes (covers direct SQL pin updates or post-GC `sync_actions`)
  //    via partial index `idx_messages_system_pin` (O(active pins), zero temp B-tree).
  try {
    const activePinRows = db
      .prepare(
        `SELECT actor_id, created_at, meta
         FROM messages_meta
         WHERE kind = 'note'
           AND json_extract(meta, '$.systemPin') = 1
         LIMIT ${DREAM_HYGIENE_MATCH_LIMIT}`,
      )
      .all() as Array<{ actor_id: string; created_at: number; meta: string | null }>;
    for (const row of activePinRows) {
      if (noteMetaHasNonDreamPinMutationSince(row, sinceMs, isPinnedNoteRelevant)) return true;
    }
  } catch { /* legacy/minimal DB guard */ }

  return false;
}

/**
 * Checks whether any non-Dream `[harness-friction:...]` note relevant to `scope` was
 * added strictly after `sinceMs`, querying `messages_meta` directly on `idx_messages_kind_created`
 * / `idx_messages_actor_kind_created` with zero unfiltered inner `LIMIT`.
 */
export function hasFrictionNotesSince(
  db: DatabaseSync,
  scope: DreamHygieneGateScope,
  sinceMs: number,
): boolean {
  const isGlobal = scope.actorKind === 'root';
  try {
    const sql = isGlobal
      ? `SELECT 1 AS hit
         FROM messages_meta
         WHERE kind = 'note'
           AND created_at > ?
           AND actor_id NOT LIKE 'dream-%'
           AND summary LIKE '[harness-friction:%'
         LIMIT 1`
      : `WITH RECURSIVE subtree(id, depth) AS (
           SELECT ? AS id, 0 AS depth
           UNION
           SELECT a.id, s.depth + 1 FROM actors a
           JOIN subtree s ON (a.parent_id = s.id OR a.project_id = s.id)
           WHERE s.depth < ${DREAM_HYGIENE_SUBTREE_MAX_HOPS} AND a.id != s.id
         )
         SELECT 1 AS hit
         FROM messages_meta
         WHERE kind = 'note'
           AND created_at > ?
           AND actor_id IN (SELECT id FROM subtree)
           AND actor_id NOT LIKE 'dream-%'
           AND summary LIKE '[harness-friction:%'
         LIMIT 1`;
    const row = (isGlobal ? db.prepare(sql).get(sinceMs) : db.prepare(sql).get(scope.actorId, sinceMs)) as
      | { hit: number }
      | undefined;
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * Checks whether any `SKILL.md` under configured skill directories or `effectiveWorkDir`
 * has `mtimeMs > sinceMs`. Must be invoked off-thread or outside SQLite write transactions.
 */
export function hasSkillFileChangesSince(
  sinceMs: number,
  effectiveWorkDir?: string | null,
  extraSkillDirsOrEnv?: readonly string[] | NodeJS.ProcessEnv,
): boolean {
  const rawDirs: string[] = [];
  const isDirs = (value: unknown): value is readonly unknown[] => Array.isArray(value);
  if (isDirs(extraSkillDirsOrEnv)) {
    for (const part of extraSkillDirsOrEnv) {
      const trimmed = typeof part === 'string' ? part.trim() : '';
      if (trimmed) rawDirs.push(trimmed);
    }
  } else if (extraSkillDirsOrEnv) {
    rawDirs.push(...parseExtraSkillDirs(extraSkillDirsOrEnv));
  }
  const wd = effectiveWorkDir?.trim();
  if (wd) {
    rawDirs.push(
      path.join(wd, 'skills'),
      path.join(wd, '.skills'),
      path.join(wd, '.leaf', 'skills'),
    );
  }
  const seen = new Set<string>();
  for (const dir of rawDirs) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) continue;
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(resolved, entry.name);
        const target = entry.isDirectory()
          ? path.join(full, 'SKILL.md')
          : entry.isFile() && entry.name === 'SKILL.md'
            ? full
            : null;
        if (!target) continue;
        try {
          const st = fs.statSync(target);
          if (st.isFile() && st.mtimeMs > sinceMs) return true;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return false;
}

/**
 * Deterministic 0-LLM Context Hygiene clean-skip gate.
 * After a prior Dream run has completed (`lastDreamAt !== null`), skips spawning a Dream worker
 * completely when nothing changed and zero hygiene candidates (Owner input, pinned-note/memory
 * changes, explicit friction notes, post-Dream CLI/tool friction digest signals, conservation
 * invariant violations, git evolution, or workspace SKILL.md edits) exist since `lastDreamAt`.
 *
 * When `hasPinnedNoteChanges`, `hasFrictionNotes`, and `hasSkillFileChanges` are precomputed
 * (e.g. off-thread in `evaluateDreamPrecomputeOnDb`), this performs zero DB queries and zero FS I/O.
 */
export function evaluateDreamHygieneGate(
  db: DatabaseSync,
  scope: DreamHygieneGateScope,
  lastDreamAt: number | null,
  opts: DreamHygieneGateOptions = {},
): DreamHygieneGateResult {
  if (lastDreamAt === null) {
    return { shouldRun: true, signals: ['initial_baseline'] };
  }
  const signals: string[] = [];
  if (opts.hasOwnerInput === true) signals.push('owner_input');
  if (opts.hasGitEvolution === true) signals.push('git_evolution');
  if (opts.hasInvariantViolations === true) signals.push('invariant_violation');
  if (opts.hasFrictionSignals === true) signals.push('friction_digest');

  const pinnedChanged =
    typeof opts.hasPinnedNoteChanges === 'boolean'
      ? opts.hasPinnedNoteChanges
      : hasPinnedNoteChangesSince(db, scope, lastDreamAt);
  if (pinnedChanged) signals.push('pinned_note_changed');

  const frictionNoteAdded =
    typeof opts.hasFrictionNotes === 'boolean'
      ? opts.hasFrictionNotes
      : hasFrictionNotesSince(db, scope, lastDreamAt);
  if (frictionNoteAdded) signals.push('friction_note_added');

  const skillFileChanged =
    typeof opts.hasSkillFileChanges === 'boolean'
      ? opts.hasSkillFileChanges
      : hasSkillFileChangesSince(lastDreamAt, opts.effectiveWorkDir, opts.extraSkillDirs ?? opts.runtimeEnv);
  if (skillFileChanged) signals.push('skill_file_changed');

  if (signals.length === 0) {
    return {
      shouldRun: false,
      reason: DREAM_CLEAN_SKIP_REASON,
      signals,
    };
  }
  return { shouldRun: true, signals };
}

import {
  buildActorScopes,
  evaluatePinnedMemoryBudget,
  evaluatePinnedMemoryBudgetForActor,
  isUserProfileTopic,
  listActiveRootActors,
  listPinnedNotesForActor,
  matchesPinnedScopes,
  queryRootPinnedMemoryBudgetDiagnostics,
  resolveScopeActorDescriptor,
  type ActorStatusSnapshot,
  type AllPinnedNoteRecord,
  type CatEntryResult,
  type PinnedMemoryBudgetDiagnostics,
  type PinnedMemoryBudgetEvaluation,
  type PinnedMemoryNoteStatus,
  type PinnedMemoryOmissionReason,
  type PinnedNoteRecord,
  type ScopeActorDescriptor,
} from '../../../../store/src/index.ts';
import {
  canUseLocalStateDb,
  withKernelClient,
  withReadOnlyDb,
  withReadOnlyDbOrProxy,
  type CtxEnv,
} from '../env.ts';
import type { KernelClient } from '../kernel-client.ts';

export type AnnotatedPinnedNotePromptStatus = PinnedMemoryNoteStatus | 'out_of_scope';

export interface PinnedNoteBudgetAnnotation {
  promptStatus: AnnotatedPinnedNotePromptStatus;
  omittedFromPrompt: boolean;
  omittedReason: PinnedMemoryOmissionReason | null;
  promptChars: number | null;
}

export interface PinnedMemoryBudgetWarning {
  actorId: string;
  usedChars: number;
  keptChars: number;
  maxChars: number;
  maxNotes: number;
  totalNotes: number;
  keptNotes: number;
  droppedCount: number;
  droppedNoteIds: string[];
  reason: PinnedMemoryOmissionReason;
}

export async function fetchProxiedPinnedNotes(
  client: KernelClient,
  explicitActor: string | undefined,
  limit: number,
): Promise<PinnedNoteRecord[]> {
  const snap = await client.request<ActorStatusSnapshot>({
    op: 'actor.status',
    ...(explicitActor ? { targetActorId: explicitActor } : {}),
  });
  const summaries = Number.isFinite(limit)
    ? (snap.pinnedNotes?.items ?? []).slice(0, limit)
    : (snap.pinnedNotes?.items ?? []);
  return Promise.all(
    summaries.map(async (item) => {
      const entry = await client
        .request<CatEntryResult | null>({ op: 'entry.show', entryId: item.id })
        .catch(() => null);
      return {
        id: item.id,
        scope: item.scope,
        topic: item.topic,
        content: entry?.content ?? '',
        sourceIds: [],
        pinnedBy: item.pinnedBy,
        pinnedAt: 0,
        tokens: item.tokens,
        source: item.source,
      };
    }),
  );
}

export function annotatePinnedNotesWithBudget<T extends { id: string }>(
  items: readonly T[],
  budget: PinnedMemoryBudgetEvaluation,
  opts?: { allowOutOfScope?: boolean },
): Array<T & PinnedNoteBudgetAnnotation> {
  return items.map((item) => {
    const rawStatus = budget.statusById.get(item.id);
    const promptStatus: AnnotatedPinnedNotePromptStatus =
      rawStatus ?? (opts?.allowOutOfScope ? 'out_of_scope' : 'included');
    const omittedReason: PinnedMemoryOmissionReason | null =
      promptStatus === 'omitted_char_budget'
        ? 'char_budget'
        : promptStatus === 'omitted_count_limit'
          ? 'count_limit'
          : null;
    const entryChars = budget.entryCharsById.get(item.id);
    return {
      ...item,
      promptStatus,
      omittedFromPrompt: omittedReason !== null,
      omittedReason,
      promptChars: typeof entryChars === 'number' ? entryChars : null,
    };
  });
}

export function formatPinnedNoteOmittedTag(
  promptStatus: AnnotatedPinnedNotePromptStatus,
  maxNotes: number,
): string {
  if (promptStatus === 'omitted_char_budget') return ' [omitted >16k]';
  if (promptStatus === 'omitted_count_limit') return ` [omitted >${maxNotes}]`;
  return '';
}

export function formatPinnedMemoryBudgetSummarySuffix(
  budget: PinnedMemoryBudgetEvaluation,
  viewActorId?: string,
): string {
  const scopeLabel = viewActorId ? ` (${viewActorId})` : '';
  const base = `<memory> budget${scopeLabel}: ${budget.usedChars} / ${budget.maxChars} chars`;
  if (!budget.truncated) return `; ${base}`;
  const noteCapPrefix =
    budget.truncationReason === 'count_limit'
      ? `${budget.totalNotes}/${budget.maxNotes} notes, `
      : '';
  return `; ${base} (${noteCapPrefix}${budget.keptChars} kept, ${budget.droppedNoteIds.length} omitted: ${budget.droppedNoteIds.join(', ')})`;
}

export function formatPinWriteBudgetWarning(warning: PinnedMemoryBudgetWarning): string {
  const ids = warning.droppedNoteIds.join(', ');
  if (warning.reason === 'count_limit') {
    return (
      `warning: <memory> note limit exceeded for ${warning.actorId} ` +
      `(${warning.totalNotes}/${warning.maxNotes} notes, ${warning.usedChars}/${warning.maxChars} chars; ` +
      `${warning.droppedCount} pinned note(s) omitted after compact: ${ids})`
    );
  }
  return (
    `warning: <memory> budget exceeded for ${warning.actorId} ` +
    `(${warning.usedChars}/${warning.maxChars} chars, ${warning.keptChars} kept; ` +
    `${warning.droppedCount} pinned note(s) omitted after compact: ${ids})`
  );
}

function extractExplicitActorScopeId(scope: string | undefined): string | null {
  if (!scope) return null;
  const trimmed = scope.trim();
  if (!trimmed.startsWith('actor:')) return null;
  const id = trimmed.slice('actor:'.length).trim();
  return id || null;
}

function toBudgetWarning(
  actorId: string,
  budget: PinnedMemoryBudgetEvaluation,
): PinnedMemoryBudgetWarning {
  return {
    actorId,
    usedChars: budget.usedChars,
    keptChars: budget.keptChars,
    maxChars: budget.maxChars,
    maxNotes: budget.maxNotes,
    totalNotes: budget.totalNotes,
    keptNotes: budget.keptNotes,
    droppedCount: budget.droppedNoteIds.length,
    droppedNoteIds: budget.droppedNoteIds,
    reason: budget.truncationReason ?? 'char_budget',
  };
}

/**
 * Best-effort read-only post-write budget check for `ctx note --pin` / `ctx note pin`.
 * Never throws so a successful pin write is never masked by a diagnostic read failure.
 */
export async function inspectPinWriteBudgetWarning(
  ctxEnv: CtxEnv,
  opts: { noteId: string; actorId: string; scope?: string; topic?: string },
): Promise<PinnedMemoryBudgetWarning | null> {
  if (isUserProfileTopic(opts.topic)) return null;
  try {
    return await withReadOnlyDbOrProxy<PinnedMemoryBudgetWarning | null>(
      ctxEnv,
      (db) => {
        const candidates: ScopeActorDescriptor[] = [];
        const seen = new Set<string>();
        const pushActor = (desc: ScopeActorDescriptor) => {
          if (!desc.id || seen.has(desc.id)) return;
          seen.add(desc.id);
          candidates.push(desc);
        };

        pushActor(resolveScopeActorDescriptor(db, opts.actorId));
        if (ctxEnv.actorId && ctxEnv.actorId !== opts.actorId) {
          pushActor(resolveScopeActorDescriptor(db, ctxEnv.actorId));
        }
        for (const rootActor of listActiveRootActors(db)) {
          pushActor(rootActor);
        }
        const explicitScopeActorId = extractExplicitActorScopeId(opts.scope);
        if (explicitScopeActorId && !seen.has(explicitScopeActorId)) {
          try {
            const exists = db
              .prepare(`SELECT id, kind, parent_id, project_id FROM actors WHERE id = ? LIMIT 1`)
              .get(explicitScopeActorId) as
              | { id: string; kind: string; parent_id: string | null; project_id: string | null }
              | undefined;
            if (exists) {
              pushActor({
                id: exists.id,
                kind: exists.kind,
                parentId: exists.parent_id,
                projectId: exists.project_id,
              });
            }
          } catch {
            // ignore missing actors table
          }
        }

        for (const actor of candidates) {
          const evalRes = evaluatePinnedMemoryBudgetForActor(db, actor);
          if (!evalRes.budget.truncated) continue;
          if (!evalRes.notes.some((n) => n.id === opts.noteId)) continue;
          return toBudgetWarning(actor.id, evalRes.budget);
        }
        return null;
      },
      async (client) => {
        const explicitActor = opts.actorId !== ctxEnv.actorId ? opts.actorId : undefined;
        const items = await fetchProxiedPinnedNotes(client, explicitActor, Infinity);
        const budget = evaluatePinnedMemoryBudget(items);
        if (!budget.truncated || !items.some((n) => n.id === opts.noteId)) return null;
        return toBudgetWarning(opts.actorId, budget);
      },
    );
  } catch {
    return null;
  }
}

export function loadActorPinnedNotesAndBudgetFromDb(
  db: Parameters<typeof listPinnedNotesForActor>[0],
  actorId: string,
  limit: number,
): { items: PinnedNoteRecord[]; budget: PinnedMemoryBudgetEvaluation } {
  const actorDesc = resolveScopeActorDescriptor(db, actorId);
  const allNotes = listPinnedNotesForActor(db, actorDesc, Infinity);
  const budget = evaluatePinnedMemoryBudget(allNotes);
  return {
    items: allNotes.slice(0, limit),
    budget,
  };
}

export function resolveAllPinnedBudgetViewFromDb(
  db: Parameters<typeof listActiveRootActors>[0],
  callerActorId: string,
): { viewActorId: string; budget: PinnedMemoryBudgetEvaluation } {
  const roots = listActiveRootActors(db);
  const matchedCallerRoot = roots.find((r) => r.id === callerActorId);
  const viewActor = matchedCallerRoot ?? roots[0] ?? resolveScopeActorDescriptor(db, callerActorId);
  const evalRes = evaluatePinnedMemoryBudgetForActor(db, viewActor);
  return { viewActorId: viewActor.id, budget: evalRes.budget };
}

export function evaluateProxiedAllPinnedBudget(
  items: readonly AllPinnedNoteRecord[],
  callerActorId: string,
): { viewActorId: string; budget: PinnedMemoryBudgetEvaluation } {
  const viewActor: ScopeActorDescriptor = { id: callerActorId, kind: 'root' };
  const scopes = buildActorScopes(viewActor);
  const matching = items.filter((n) =>
    matchesPinnedScopes(n.scope, scopes, { actorId: viewActor.id }),
  );
  return {
    viewActorId: viewActor.id,
    budget: evaluatePinnedMemoryBudget(matching),
  };
}

/**
 * Best-effort read-only root `<memory>` budget snapshot for `ctx status --diag`.
 * Uses local SQLite when readable, or falls back to root-only `note.list_pinned_all`
 * over Kernel IPC when running without local DB read access.
 */
export async function queryDiagPinnedMemoryBudget(
  ctxEnv: CtxEnv,
  opts: { kernelAvailable: boolean },
): Promise<PinnedMemoryBudgetDiagnostics | null> {
  if (canUseLocalStateDb(ctxEnv)) {
    try {
      return withReadOnlyDb(ctxEnv, (db) =>
        queryRootPinnedMemoryBudgetDiagnostics(db, { preferredActorId: ctxEnv.actorId }),
      );
    } catch {
      return null;
    }
  }
  if (!opts.kernelAvailable || !ctxEnv.actorId) return null;
  try {
    const allItems = await withKernelClient(ctxEnv, (client) =>
      client.request<AllPinnedNoteRecord[]>({
        op: 'note.list_pinned_all',
        limit: 500,
        callerActorId: ctxEnv.actorId,
      }),
    );
    const { viewActorId, budget } = evaluateProxiedAllPinnedBudget(allItems, ctxEnv.actorId);
    return {
      actorId: viewActorId,
      usedChars: budget.usedChars,
      keptChars: budget.keptChars,
      maxChars: budget.maxChars,
      maxNotes: budget.maxNotes,
      totalNotes: budget.totalNotes,
      keptNotes: budget.keptNotes,
      truncated: budget.truncated,
      truncationReason: budget.truncationReason,
      droppedNoteIds: budget.droppedNoteIds,
    };
  } catch {
    return null;
  }
}

import { ctxBodyExample } from '../../../../platform/src/index.ts';
// Compact-count Dream trigger:
// Strictly triggered every N completed `ctx compact` commits (default 3, NEVER wall-clock).
// Spawns a lightweight, isolated Dream worker strictly for background Context Hygiene:
// pinned-note contradictions/staleness, verified skill drift vs reality (read-only proposals),
// and repeated CLI/tool/context friction — with a deterministic 0-LLM clean-skip gate when
// nothing changed and zero hygiene candidates exist since the last Dream run.

import type { DatabaseSync } from 'node:sqlite';
import {
  isOwnerInboxMessage,
  ownerInboxSqlPredicate,
  parseCliPrefixFromModel,
  validateDelegateModelSyntax,
  type LeafRuntimePolicy,
} from '../../../../platform/src/index.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { CompactCommitInput } from '../types.ts';
import { execActorUpsert } from './actors.ts';
import {
  readGitHeadInfo,
  resolveDreamCodebaseWorkDir,
  writeDreamLastAttemptHeadSha,
  writeDreamLastHeadSha,
  type GitHeadInfo,
} from './dream-git-state.ts';
import {
  evaluateDreamFrictionDigest,
  formatFrictionDigestBlock,
  hasDreamFrictionDigestSignals,
  seedCasFrictionCache,
} from './dream-friction-digest.ts';
import {
  evaluateDreamConservationInvariants,
  formatConservationInvariantsBlock,
  hasDreamConservationViolations,
} from './dream-invariants.ts';
import {
  DREAM_CLEAN_SKIP_REASON,
  evaluateDreamHygieneGate,
  parseExtraSkillDirs,
  type DreamHygieneGateOptions,
  type DreamHygieneGateResult,
  type DreamHygieneGateScope,
} from './dream-hygiene-gate.ts';
import {
  captureMessagesMetaSyncHint,
  isDbInTransaction,
} from './dream-invariants-cache.ts';
import { readQuarantinedActorIds, type KernelHandlerContext } from './handler-context.ts';
import {
  evaluateDreamPrecomputeOnDb,
  evaluateUnattendedDreamLoopGuard,
  getDbInstanceId,
  isOnDiskSqlitePath,
  runDreamPrecomputeInWorker,
  type DiagnosticsWorkerError,
  type DreamPrecomputeActorInput,
  type DreamPrecomputeOutput,
} from './system-diagnostics-worker.ts';

export {
  DREAM_CLEAN_SKIP_REASON,
  evaluateDreamConservationInvariants,
  evaluateDreamFrictionDigest,
  evaluateDreamHygieneGate,
  formatConservationInvariantsBlock,
  formatFrictionDigestBlock,
  hasDreamConservationViolations,
  hasDreamFrictionDigestSignals,
  resolveDreamCodebaseWorkDir,
  type DreamHygieneGateOptions,
  type DreamHygieneGateResult,
  type DreamHygieneGateScope,
};

export const DEFAULT_DREAM_EVERY_COMPACTS = 3;
export const DEFAULT_AGY_DREAM_MODEL = 'agy-cli/gemini-helium';
export const DREAM_UNATTENDED_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function isAgyHeliumDisabledInEnv(env: NodeJS.ProcessEnv | undefined): boolean {
  const flag = env?.LEAF_DISABLE_AGY_HELIUM?.trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

/**
 * Resolves the initial `actors.model` value for a spawned Dream worker:
 * - Always returns `null` when `policy.roleModels.dream.model` or `policy.roleModels.tool.model`
 *   is configured so runtime routing honors the policy role instead of a per-actor override.
 * - When neither role is pinned and the parent runs on `agy` (`agy-cli/*`, `agy/*`, `oar-agy/*`,
 *   or `delegate:agy*`), defaults to low-cost `agy-cli/gemini-helium` unless disabled via env
 *   (falling back safely to parent model when disabled).
 * - Otherwise returns `null` so Dream inherits runtime routing without copying parent's flagship model.
 */
export function resolveDreamActorModel(
  parentModel: string | null | undefined,
  policy: LeafRuntimePolicy | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configuredDreamModel = policy?.roleModels?.dream?.model?.trim();
  const configuredToolModel = policy?.roleModels?.tool?.model?.trim();
  if (configuredDreamModel || configuredToolModel) {
    return null;
  }
  const trimmedParent = typeof parentModel === 'string' ? parentModel.trim() : '';
  if (trimmedParent) {
    const parsedCli = parseCliPrefixFromModel(trimmedParent);
    const parsedDelegate = validateDelegateModelSyntax(trimmedParent);
    const isAgyParent =
      parsedCli?.cli === 'agy' ||
      (parsedDelegate?.ok === true && parsedDelegate.canonicalCli === 'agy');
    if (isAgyParent) {
      return isAgyHeliumDisabledInEnv(env) ? trimmedParent : DEFAULT_AGY_DREAM_MODEL;
    }
  }
  return null;
}
export const DREAM_DEDUP_COOLDOWN_DAYS = 14;
const DREAM_OWNER_INBOX_SCAN_LIMIT = 2_000;
const DREAM_OWNER_SOURCE_MAX_REFS = 20;
const DREAM_HANDOFF_INBOX_REF_RE = /\binbox:(?:([^:\s,\])>"'`]+):)?(\d+)\b/gi;

export interface DreamOwnerMessageRef {
  id: string;
  senderId: string;
  kind: string;
  createdAt?: number;
  refId?: string | null;
  kept?: boolean;
}

function parseInboxRef(raw: string): { seq: number; actor: string | null } | null {
  const trimmed = raw.trim();
  const threePart = /^inbox:([^:\s]+):(\d+)$/i.exec(trimmed);
  if (threePart) {
    const seq = Number.parseInt(threePart[2], 10);
    return Number.isSafeInteger(seq) && seq > 0 ? { seq, actor: threePart[1] } : null;
  }
  const twoPart = /^inbox:(\d+)$/i.exec(trimmed);
  if (!twoPart) return null;
  const seq = Number.parseInt(twoPart[1], 10);
  return Number.isSafeInteger(seq) && seq > 0 ? { seq, actor: null } : null;
}

function formatUtcMinute(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min}Z`;
}

/**
 * Collects verified authentic Owner original message references for a Dream pass:
 * 1) Preserved (`--keep`) compact entries, compact note sources, and handoff `inbox:*` refs
 *    — each strictly verified against `inbox` / `messages_meta` so worker/agent/system messages
 *    are NEVER attributed as Owner messages.
 * 2) Recent authentic Owner inbox messages targeting `actorId` (bounded PK-descending tail scan).
 */
export function collectDreamOwnerSourceMessages(
  db: DatabaseSync,
  actorId: string,
  opts?: {
    keptIds?: readonly string[];
    compactNoteSources?: readonly string[];
    handoffContent?: string;
    maxRefs?: number;
  },
): DreamOwnerMessageRef[] {
  const maxRefs = Math.max(1, Math.min(50, opts?.maxRefs ?? DREAM_OWNER_SOURCE_MAX_REFS));
  const byId = new Map<string, DreamOwnerMessageRef>();

  const upsertRef = (ref: DreamOwnerMessageRef): void => {
    const existing = byId.get(ref.id);
    if (!existing) {
      byId.set(ref.id, ref);
      return;
    }
    if (ref.kept && !existing.kept) {
      byId.set(ref.id, { ...existing, kept: true });
    }
  };

  try {
    const stmtInboxBySeq = db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, created_at
       FROM inbox
       WHERE seq = ?
       LIMIT 1`,
    );
    const stmtMessageById = db.prepare(
      `SELECT id, actor_id, role, kind, created_at, meta
       FROM messages_meta
       WHERE id = ? AND actor_id = ?
       LIMIT 1`,
    );

    const inspectCandidateId = (rawId: string, kept: boolean): void => {
      const trimmed = rawId.trim();
      if (!trimmed) return;
      const inboxRef = parseInboxRef(trimmed);
      if (inboxRef) {
        if (inboxRef.actor !== null && inboxRef.actor !== actorId) return;
        const row = stmtInboxBySeq.get(inboxRef.seq) as
          | {
              seq: number;
              target_actor_id: string;
              sender_id: string;
              kind: string;
              ref_id: string | null;
              created_at: number;
            }
          | undefined;
        if (
          !row ||
          row.target_actor_id !== actorId ||
          !isOwnerInboxMessage({ senderId: row.sender_id, kind: row.kind })
        ) {
          return;
        }
        upsertRef({
          id: `inbox:${Number(row.seq)}`,
          senderId: row.sender_id,
          kind: row.kind,
          createdAt: Number(row.created_at),
          refId: row.ref_id ?? null,
          kept,
        });
        return;
      }

      const msgRow = stmtMessageById.get(trimmed, actorId) as
        | {
            id: string;
            actor_id: string;
            role: string;
            kind: string;
            created_at: number;
            meta: string | null;
          }
        | undefined;
      if (!msgRow || msgRow.role !== 'user') return;
      let metaObj: Record<string, unknown> = {};
      if (typeof msgRow.meta === 'string' && msgRow.meta.trim()) {
        try {
          const parsed = JSON.parse(msgRow.meta);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            metaObj = parsed as Record<string, unknown>;
          }
        } catch {
          // ignore malformed meta
        }
      }
      const metaSender = typeof metaObj.senderId === 'string' ? metaObj.senderId.trim() : '';
      const metaKind = typeof metaObj.inboxKind === 'string' ? metaObj.inboxKind.trim() : msgRow.kind;
      const isAuthenticOwner = metaSender
        ? isOwnerInboxMessage({ senderId: metaSender, kind: metaKind })
        : msgRow.kind === 'input' || msgRow.kind === 'say';
      if (!isAuthenticOwner) return;

      upsertRef({
        id: msgRow.id,
        senderId: metaSender || 'user',
        kind: metaKind || msgRow.kind,
        createdAt: Number(msgRow.created_at),
        refId: typeof metaObj.refId === 'string' && metaObj.refId.trim() ? metaObj.refId.trim() : null,
        kept,
      });
    };

    for (const id of opts?.keptIds ?? []) {
      inspectCandidateId(id, true);
    }
    for (const id of opts?.compactNoteSources ?? []) {
      inspectCandidateId(id, false);
    }
    if (typeof opts?.handoffContent === 'string' && opts.handoffContent.length > 0) {
      let matches = 0;
      for (const m of opts.handoffContent.matchAll(DREAM_HANDOFF_INBOX_REF_RE)) {
        if (matches >= 32) break;
        matches += 1;
        inspectCandidateId(m[0], false);
      }
    }

    const recentOwnerRows = db
      .prepare(
        `SELECT i.seq, i.sender_id, i.kind, i.ref_id, i.created_at
         FROM (
           SELECT seq, target_actor_id, sender_id, kind, ref_id, created_at
           FROM inbox
           ORDER BY seq DESC
           LIMIT ${DREAM_OWNER_INBOX_SCAN_LIMIT}
         ) i
         WHERE i.target_actor_id = ?
           AND ${ownerInboxSqlPredicate('i')}
         ORDER BY i.seq DESC
         LIMIT ?`,
      )
      .all(actorId, maxRefs) as Array<{
      seq: number;
      sender_id: string;
      kind: string;
      ref_id: string | null;
      created_at: number;
    }>;

    for (const row of recentOwnerRows) {
      upsertRef({
        id: `inbox:${Number(row.seq)}`,
        senderId: row.sender_id,
        kind: row.kind,
        createdAt: Number(row.created_at),
        refId: row.ref_id ?? null,
        kept: false,
      });
    }
  } catch {
    // Graceful no-op on minimal test DBs without inbox/messages_meta tables.
  }

  return Array.from(byId.values())
    .sort((a, b) => {
      if (Boolean(a.kept) !== Boolean(b.kept)) return a.kept ? -1 : 1;
      const dt = (b.createdAt ?? 0) - (a.createdAt ?? 0);
      if (dt !== 0) return dt;
      return b.id.localeCompare(a.id);
    })
    .slice(0, maxRefs);
}

export function formatDreamOwnerSourceMessagesBlock(
  actorId: string,
  refs: readonly DreamOwnerMessageRef[],
): string {
  if (refs.length === 0) return '';
  const safeActor = actorId
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const lines = refs.map((ref) => {
    const attrs: string[] = [`sender=${ref.senderId}`];
    if (ref.refId) attrs.push(`issue=${ref.refId}`);
    if (typeof ref.createdAt === 'number' && Number.isFinite(ref.createdAt) && ref.createdAt > 0) {
      attrs.push(`at=${formatUtcMinute(ref.createdAt)}`);
    }
    if (ref.kept) attrs.push('kept-in-compact');
    return `- ${ref.id} (${attrs.join(', ')})`;
  });
  return [
    `<owner-source-messages actor="${safeActor}">`,
    'Inspect original Owner messages via `ctx show <id>` before adding or rewriting any Owner decision/preference pin (authentic Owner messages only; never cite agent summaries/replies as Owner sources):',
    ...lines,
    '</owner-source-messages>',
  ].join('\n');
}

export function resolveDreamEveryCompacts(
  override?: number,
  env?: NodeJS.ProcessEnv,
  policy?: Pick<LeafRuntimePolicy, 'dreamEveryCompacts'> | null,
): number {
  if (typeof override === 'number' && Number.isInteger(override) && override >= 0) {
    return override;
  }
  if (
    typeof policy?.dreamEveryCompacts === 'number' &&
    Number.isInteger(policy.dreamEveryCompacts) &&
    policy.dreamEveryCompacts >= 0
  ) {
    return policy.dreamEveryCompacts;
  }
  const raw = env?.LEAF_DREAM_EVERY_COMPACTS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_DREAM_EVERY_COMPACTS;
}

export function countActorCompacts(ctx: KernelHandlerContext, actorId: string): number {
  const row = ctx.db.raw
    .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`)
    .get(actorId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export interface CompactDreamResult {
  compactCount: number;
  dreamEvery: number;
  dreamTriggered: boolean;
  dreamActorId?: string;
  dreamSuppressedReason?: string;
}

export interface PrecomputedCompactDream {
  actorId: string;
  effectiveWorkDir: string | null;
  headInfo: GitHeadInfo | null;
  digestComputed: boolean;
  /** Precomputed `<conservation-invariants>` block (evaluated off-thread or outside BEGIN IMMEDIATE). */
  conservationBlock?: string | null;
  /** Precomputed `<tool-context-friction-digest>` block (evaluated off-thread or outside BEGIN IMMEDIATE). */
  frictionDigestBlock?: string | null;
  /** True when precomputed `<conservation-invariants>` reported at least one violation. */
  hasInvariantViolations?: boolean;
  /** True when precomputed `<tool-context-friction-digest>` reported post-Dream CLI/tool/context friction. */
  hasFrictionSignals?: boolean;
  /** Last completed Dream timestamp observed during precompute for freshness verification. */
  lastDreamAt?: number | null;
  /** Precomputed off-thread / outside `BEGIN IMMEDIATE` pinned-note/memory change signal. */
  hasPinnedNoteChanges?: boolean;
  /** Precomputed off-thread / outside `BEGIN IMMEDIATE` friction-note signal. */
  hasFrictionNotes?: boolean;
  /** Precomputed off-thread / outside `BEGIN IMMEDIATE` SKILL.md mtime change signal. */
  hasSkillFileChanges?: boolean;
  /** True when hygiene gate checks were precomputed outside `BEGIN IMMEDIATE`. */
  hygieneGateComputed?: boolean;
  /** True when `conservationBlock` and `frictionDigestBlock` were precomputed for this actor/scope. */
  selfAuditComputed?: boolean;
  /** Actor metadata captured at precompute time to validate freshness inside atomic write TX. */
  actorKind?: string;
  projectId?: string | null;
  actorWorkDir?: string | null;
  previousReviewedHeadSha?: string | null;
  computedAt?: number;
  /** Execution path used to produce this precomputed payload (`worker` vs `in_process`). */
  source?: 'worker' | 'in_process';
}

const inflightCompactsByDb = new WeakMap<object, Map<string, number>>();

/**
 * Tracks concurrent in-flight `compact.commit` requests per `(db, actorId)` so overlapping
 * compacts approaching a `dreamEvery` boundary still precompute off-thread instead of hitting
 * an un-precomputed reverse race inside `BEGIN IMMEDIATE`.
 */
export function acquireCompactDreamInflightSlot(
  db: object,
  actorId: string,
): { inflightBefore: number; release: () => void } {
  let byActor = inflightCompactsByDb.get(db);
  if (!byActor) {
    byActor = new Map();
    inflightCompactsByDb.set(db, byActor);
  }
  const inflightBefore = byActor.get(actorId) ?? 0;
  byActor.set(actorId, inflightBefore + 1);
  let released = false;
  return {
    inflightBefore,
    release: () => {
      if (released) return;
      released = true;
      const cur = byActor!.get(actorId) ?? 0;
      if (cur <= 1) byActor!.delete(actorId);
      else byActor!.set(actorId, cur - 1);
    },
  };
}

function mayHitDreamMultiple(baseCount: number, inflightBefore: number, dreamEvery: number): boolean {
  if (dreamEvery <= 0) return false;
  const minNext = baseCount + 1;
  const maxNext = baseCount + Math.max(0, inflightBefore) + 1;
  const firstMultiple = Math.ceil(minNext / dreamEvery) * dreamEvery;
  return firstMultiple > 0 && firstMultiple <= maxNext;
}

export function shouldSuppressUnattendedDreamLoop(
  db: DatabaseSync,
  actorId: string,
  now: number,
  cooldownMs: number = DREAM_UNATTENDED_COOLDOWN_MS,
  codebaseWorkDir?: string | null,
): { suppressed: boolean; reason?: string } {
  const res = evaluateUnattendedDreamLoopGuard(db, actorId, now, cooldownMs, codebaseWorkDir);
  return res.suppressed ? { suppressed: true, reason: res.reason } : { suppressed: false };
}

function resolveCompactDreamPrecomputeActor(
  ctx: KernelHandlerContext,
  compact: CompactCommitInput,
  inflightBefore = 0,
): DreamPrecomputeActorInput | null {
  if (compact.skipDream === true || !compact.notes || compact.notes.length === 0) {
    return null;
  }
  if (compact.actorId.startsWith('dream-')) {
    return null;
  }
  if (compact.idempotencyKey) {
    const idemKey = `compact:${compact.actorId}:${compact.idempotencyKey}`;
    const existing = ctx.stmts.stmtSelectBatchIdem.get(idemKey) as
      | { response_json: string }
      | undefined;
    if (existing) return null;
  }
  const dreamEvery = resolveDreamEveryCompacts(
    compact.dreamEvery,
    ctx.runtimeEnv,
    ctx.policyStore?.getSnapshot().policy,
  );
  if (dreamEvery <= 0) return null;

  const baseCount = countActorCompacts(ctx, compact.actorId);
  if (!mayHitDreamMultiple(baseCount, inflightBefore, dreamEvery)) {
    return null;
  }

  const actor = ctx.db.raw
    .prepare(`SELECT id, kind, project_id, work_dir FROM actors WHERE id = ? LIMIT 1`)
    .get(compact.actorId) as DreamPrecomputeActorInput | undefined;
  if (!actor || actor.kind !== 'root') {
    return null;
  }
  return {
    id: actor.id,
    kind: actor.kind,
    project_id: actor.project_id ?? null,
    work_dir: actor.work_dir ?? null,
  };
}

function toPrecomputedCompactDream(
  out: DreamPrecomputeOutput,
  source: 'worker' | 'in_process',
): PrecomputedCompactDream {
  return {
    actorId: out.actorId,
    actorKind: out.actorKind,
    projectId: out.projectId,
    actorWorkDir: out.actorWorkDir,
    effectiveWorkDir: out.effectiveWorkDir,
    headInfo: out.headInfo,
    previousReviewedHeadSha: out.previousReviewedHeadSha,
    lastDreamAt: out.lastDreamAt,
    conservationBlock: out.conservationBlock,
    frictionDigestBlock: out.frictionDigestBlock,
    hasInvariantViolations: out.hasInvariantViolations,
    hasFrictionSignals: out.hasFrictionSignals,
    hasPinnedNoteChanges: out.hasPinnedNoteChanges,
    hasFrictionNotes: out.hasFrictionNotes,
    hasSkillFileChanges: out.hasSkillFileChanges,
    hygieneGateComputed: out.hygieneGateComputed,
    digestComputed: out.digestComputed,
    selfAuditComputed: out.selfAuditComputed,
    computedAt: out.computedAt,
    source,
  };
}

function evaluateDreamPrecomputeInProcess(
  ctx: KernelHandlerContext,
  actor: NonNullable<ReturnType<typeof resolveCompactDreamPrecomputeActor>>,
  now: number,
  quarantinedActorIds: string[],
  extraSkillDirs: string[],
): PrecomputedCompactDream {
  const out = evaluateDreamPrecomputeOnDb(
    ctx.db.raw,
    ctx.tracesDir,
    actor,
    now,
    DREAM_UNATTENDED_COOLDOWN_MS,
    undefined,
    undefined,
    { quarantinedActorIds, extraSkillDirs, ...(ctx.dataDir ? { dataDir: ctx.dataDir } : {}) },
  );
  return toPrecomputedCompactDream(out, 'in_process');
}

export function precomputeCompactDream(
  ctx: KernelHandlerContext,
  compact: CompactCommitInput,
  now: number,
): PrecomputedCompactDream | null {
  try {
    if (isDbInTransaction(ctx.db.raw)) return null;
    const actor = resolveCompactDreamPrecomputeActor(ctx, compact, 0);
    if (!actor) return null;
    return evaluateDreamPrecomputeInProcess(
      ctx,
      actor,
      now,
      readQuarantinedActorIds(ctx, now),
      parseExtraSkillDirs(ctx.runtimeEnv),
    );
  } catch {
    return null;
  }
}

/**
 * Offloads full Dream precomputation (`headInfo`, `conservationBlock`, `frictionDigestBlock`)
 * to the reusable read-only WAL `worker_threads` pool for on-disk DBs,
 * and falls back cleanly outside `BEGIN IMMEDIATE` for `:memory:` DBs so main-thread event loop
 * stays responsive and main-connection `dream-invariants-cache` `rowCache` is never cleared.
 */
export async function precomputeCompactDreamAsync(
  ctx: KernelHandlerContext,
  compact: CompactCommitInput,
  now: number,
  opts?: { inflightBefore?: number; isClosed?: () => boolean },
): Promise<PrecomputedCompactDream | null> {
  try {
    if (opts?.isClosed?.()) return null;
    const actor = resolveCompactDreamPrecomputeActor(ctx, compact, opts?.inflightBefore ?? 0);
    if (!actor || opts?.isClosed?.()) return null;

    if (isDbInTransaction(ctx.db.raw)) return null;
    const quarantinedActorIds = readQuarantinedActorIds(ctx, now);
    const extraSkillDirs = parseExtraSkillDirs(ctx.runtimeEnv);

    if (isOnDiskSqlitePath(ctx.db.dbPath)) {
      const syncHint = captureMessagesMetaSyncHint(ctx.db.raw);
      try {
        const workerOut = await runDreamPrecomputeInWorker({
          dbPath: ctx.db.dbPath,
          dbInstanceId: getDbInstanceId(ctx.db.raw),
          ...(ctx.dataDir ? { dataDir: ctx.dataDir } : {}),
          tracesDir: ctx.tracesDir,
          actor,
          now,
          cooldownMs: DREAM_UNATTENDED_COOLDOWN_MS,
          syncHint,
          quarantinedActorIds,
          extraSkillDirs,
        });
        if (opts?.isClosed?.()) return null;
        if (workerOut.hydratedCas && workerOut.hydratedCas.length > 0) {
          seedCasFrictionCache(ctx.db.raw, ctx.tracesDir, workerOut.hydratedCas);
        }
        return toPrecomputedCompactDream(workerOut.precompute, 'worker');
      } catch (err) {
        if (opts?.isClosed?.()) return null;
        if (
          (err as Partial<DiagnosticsWorkerError> | null)?.allowInProcessFallback === true &&
          !isDbInTransaction(ctx.db.raw)
        ) {
          return evaluateDreamPrecomputeInProcess(ctx, actor, now, quarantinedActorIds, extraSkillDirs);
        }
        // Worker timed out, shut down, or failed mid-eval: never block main thread synchronously.
        return null;
      }
    }

    // `:memory:` / non-file DB: compute outside BEGIN IMMEDIATE so `isDbInTransaction` wipe path is never hit.
    return evaluateDreamPrecomputeInProcess(ctx, actor, now, quarantinedActorIds, extraSkillDirs);
  } catch {
    return null;
  }
}

export function recordCompletedDreamHeadsInTx(
  db: DatabaseSync,
  dreamActorId: string,
  drainedSeqs: readonly number[],
  now: number,
): number {
  if (!dreamActorId.startsWith('dream-') || drainedSeqs.length === 0) return 0;
  let updated = 0;
  try {
    const stmt = db.prepare(
      `SELECT sender_id, payload FROM inbox WHERE seq = ? AND target_actor_id = ? AND kind = 'dream' LIMIT 1`,
    );
    for (const seq of drainedSeqs) {
      const row = stmt.get(seq, dreamActorId) as
        | { sender_id: string | null; payload: string }
        | undefined;
      if (!row?.payload) continue;
      let parsed: { sourceActorId?: unknown; dreamHeadSha?: unknown; dreamWorkDir?: unknown } | null = null;
      try {
        parsed = JSON.parse(row.payload) as {
          sourceActorId?: unknown;
          dreamHeadSha?: unknown;
          dreamWorkDir?: unknown;
        };
      } catch {
        continue;
      }
      const sourceActorId =
        typeof parsed?.sourceActorId === 'string' && parsed.sourceActorId.trim()
          ? parsed.sourceActorId.trim()
          : (row.sender_id ?? '').trim();
      const dreamHeadSha = typeof parsed?.dreamHeadSha === 'string' ? parsed.dreamHeadSha.trim() : '';
      const dreamWorkDir = typeof parsed?.dreamWorkDir === 'string' ? parsed.dreamWorkDir : null;
      if (sourceActorId && dreamHeadSha) {
        writeDreamLastHeadSha(db, sourceActorId, dreamHeadSha, now, dreamWorkDir);
        updated += 1;
      }
    }
  } catch {
    // Graceful no-op on minimal test DBs without inbox/kernel_meta tables.
  }
  return updated;
}

export interface BuildDreamPromptInput {
  platform?: NodeJS.Platform | 'windows';
  actorId: string;
  actorName: string;
  actorKind: string;
  workDir: string | null;
  compactCount: number;
  compactNoteId: string;
  handoffContent: string;
  conservationBlock: string;
  frictionDigestBlock?: string;
  ownerMessageRefs?: readonly DreamOwnerMessageRef[];
}

export function buildDreamPrompt(input: BuildDreamPromptInput): string {
  const { requiredBody: body, instructions } = ctxBodyExample(input.platform);
  const {
    actorId,
    actorName,
    compactCount,
    compactNoteId,
    handoffContent,
    conservationBlock,
    frictionDigestBlock,
    ownerMessageRefs,
  } = input;
  const clippedHandoff =
    handoffContent.length > 8_000
      ? `${handoffContent.slice(0, 8_000)}\n...(truncated; inspect full handoff via \`ctx show ${compactNoteId}\`)`
      : handoffContent;
  const ownerSourceBlock =
    ownerMessageRefs && ownerMessageRefs.length > 0
      ? formatDreamOwnerSourceMessagesBlock(actorId, ownerMessageRefs)
      : '';

  return [
    `[dream-trigger] Compact #${compactCount} completed for ${actorName} (${actorId}).`,
    'Run this isolated background Context Hygiene Dream pass — strictly scoped to (1) pinned-note contradictions/staleness, (2) verified skill drift vs live reality, and (3) repeated CLI/tool/context friction (NEVER edit repo, skill, or rule files directly on disk; exit immediately once done):',
    `- 1. Pinned notes hygiene: inspect ALL workspace pins (\`ctx note list --pinned --all\`) as well as ${actorId}'s active pins (\`ctx note list --pinned --actor ${actorId}\`) alongside the compact handoff (${compactNoteId}) and original Owner messages below (inspect verbatim via \`ctx show <id>\` or \`ctx inbox --history --actor ${actorId}\`).`,
    `  - Source verification: before rewriting or adding any Owner decision/preference pinned note, verify against the original Owner message (\`sender === user\` / authentic Owner inbox message, not secondhand summaries) and preserve true Owner source IDs (\`--sources <id1,id2>\`) — NEVER attribute agent summaries or replies as Owner decisions.`,
    ...instructions,
    `  - Scope visibility & orphan audit: unpin orphaned/dead-actor zombie pins (\`[orphan]\`), and ensure shared engineering, delivery, and workspace rules that workers must follow use a worker-visible scope (\`global\` or \`[{"roles":["root","project","worker"]}]\`) rather than \`actor:${actorId}\` or \`exclude:["worker"]\`, while keeping coordinator-only/account-strategy rules scoped to \`actor:${actorId}\` or \`[{"roles":["project","root"]}]\`.`,
    `  - Contradictions, staleness & readability: resolve conflicting or obsolete pins, keep each pinned note focused on one topic, accurate, self-contained, and written in plain, natural language that a cold worker can understand without cryptic abbreviations or jargon. Unpin stale, contradictory, redundant, or model-bias pins via \`ctx note unpin <id>\`, and save genuinely durable rules via \`ctx note --pin --scope <scope> --topic <topic> [--sources <ids>] ${body}\` (Context Purity: save only user intent/preferences, verified facts, multi-agent consensus, or authoritative external knowledge — never model bias). When retiring a dead/obsolete rule, delete/unpin it cleanly instead of keeping notes that mention it, and do NOT compress clear notes or merge unrelated topics just to shave characters when memory budget has plenty of headroom.`,
    `- 2. Skill drift vs reality (read-only): only when a bundled or workspace \`SKILL.md\` contradicts actual runtime behavior or CLI contracts, PROPOSE targeted edits via internal \`todo\` issues (\`ctx issue create --status todo --assignee none\`) or in your summary to ${actorId} — NEVER edit files directly on disk, and do not invent speculative new skills or rules.`,
    `- 3. Repeated CLI/tool friction & invariants: inspect recent subtree friction (\`ctx note friction list --since 7d --subtree ${actorId}\`), <tool-context-friction-digest>, and <conservation-invariants>. Deduplicate via \`ctx issue list --all --grep "<keyword>"\` (respecting ${DREAM_DEDUP_COOLDOWN_DAYS}-day cooldown for recently closed matches) and file verified recurring friction or hygiene defects directly with \`ctx issue create --status todo --assignee none\` (NEVER set \`--assignee user\`, \`--needs-reply\`, \`--notify\`, or \`--needs-decision\`).`,
    '- Strict scope boundary (no product/feature hunting): Dream is background Context Hygiene only — do NOT hunt for new product ideas, feature opportunities, roadmap proposals, or broad refactors (those belong to on-demand Discovery, not Dream).',
    '- Zero artificial quotas and zero promotion queue: file as many verified internal hygiene issues as truly exist — including zero.',
    `- Empty-return valve: if pinned notes, skills, and repeated friction are already clean (zero pin changes, zero new issues, and zero skill-drift proposals), exit silently without calling \`ctx post\` to ${actorId} — zero changes, zero issues, and zero filler status reports. Only when you made pin updates, filed issues, or have concrete skill-drift proposals, send a concise hygiene summary to ${actorId} via \`ctx post --to ${actorId} --read next --end ${body}\`.`,
    '',
    conservationBlock,
    ...(frictionDigestBlock ? ['', frictionDigestBlock] : []),
    ...(ownerSourceBlock ? ['', ownerSourceBlock] : []),
    '',
    '<compact-handoff>',
    clippedHandoff,
    '</compact-handoff>',
  ].join('\n');
}

export function maybeTriggerCompactDream(
  ctx: KernelHandlerContext,
  compact: CompactCommitInput,
  compactNoteId: string,
  handoffContent: string,
  now: number,
  tx: GroupCommitTx,
  postInboxInTx: (
    msg: {
      targetActorId: string;
      senderId: string;
      kind: string;
      refId?: string | null;
      payload?: unknown;
      readUrgency?: string;
      deliverAt?: number;
      dedupKey?: string | null;
    },
    now: number,
    tx: GroupCommitTx,
  ) => unknown,
  precomputed?: PrecomputedCompactDream | null,
  keptIds?: readonly string[],
): CompactDreamResult {
  const compactCount = countActorCompacts(ctx, compact.actorId);
  // Dream was retired. Keep this compatibility shim for old compact callers and
  // persisted idempotency records, but never inspect policy, spawn actors, or post
  // inbox messages from a compaction.
  return { compactCount, dreamEvery: 0, dreamTriggered: false };

}

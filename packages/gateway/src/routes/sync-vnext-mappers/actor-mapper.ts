import type {
  WireActor,
  WireActorRuntimeState,
  WireFeedItem,
} from '../../../../store/src/index.ts';
import {
  parseActorWorkspaceBindingJson,
  redactSecrets,
  RELEASE_CANARY_ACTOR_ID,
} from '../../../../platform/src/index.ts';
import { cleanSafeMetaString } from './work-basis-cache.ts';
import type { ActorWorkBasisBatch } from './work-basis-batch.ts';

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

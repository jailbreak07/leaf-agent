// Actor scope construction, scope rule evaluation, worker-visibility probing,
// and orphan-target detection for system-pinned notes.

import {
  GLOBAL_WILDCARD_PIN_SCOPES,
  ROLE_PIN_SCOPES,
  parsePinScope,
  type ParsedPinScope,
} from './scope-parser.ts';

export interface PinnedNoteRecord {
  id: string;
  scope: string;
  topic: string;
  content: string;
  sourceIds: string[];
  pinnedBy: string | null;
  pinnedAt: number | null;
  source: 'note';
  tokens: number;
}

export type PinnedNoteVisibility = 'worker-visible' | 'targeted-worker' | 'root-only' | 'scoped';

export interface AllPinnedNoteRecord extends PinnedNoteRecord {
  /** Whether a generic worker spawned under an active root or within an active project scope would receive this note in `<memory>`. */
  workerVisible: boolean;
  /** Semantic audience classification: worker-visible, targeted-worker (specific live worker), root-only (coordinator-only), or scoped (other/orphaned). */
  visibility: PinnedNoteVisibility;
  /** True when the scope targets only specific actor/project/subtree IDs that no longer exist or are killed/closed. */
  orphanedTarget: boolean;
}

export interface PinnedScopeFilterOptions {
  actorId?: string | null;
  projectId?: string | null;
  ancestorIds?: readonly string[];
  /** Observe rejects from the same snapshot without exposing their bodies. */
  onScopeMismatch?: (note: Pick<PinnedNoteRecord, 'id' | 'scope' | 'topic'>) => void;
}

export interface ScopeActorDescriptor {
  id: string;
  kind: string;
  parentId?: string | null;
  projectId?: string | null;
}

export function buildActorScopes(actor: ScopeActorDescriptor): string[] {
  const role = actor.kind === 'root' ? 'master' : actor.kind;
  const projectTokens: string[] = [];
  if (actor.projectId) {
    const projectLower = actor.projectId.toLowerCase();
    if (!ROLE_PIN_SCOPES.has(projectLower) && !GLOBAL_WILDCARD_PIN_SCOPES.has(projectLower)) {
      projectTokens.push(actor.projectId);
    }
    projectTokens.push(`project:${actor.projectId}`);
  }
  return Array.from(
    new Set([
      'all',
      'global',
      'owner',
      'workspace',
      actor.kind,
      role,
      actor.id,
      `actor:${actor.id}`,
      ...projectTokens,
    ]),
  );
}

export function matchesPinnedScopes(
  rawScope: string,
  scopes: readonly string[],
  opts?: PinnedScopeFilterOptions,
): boolean {
  const checkSet = new Set(scopes);
  const roleSet = new Set<string>();
  for (const s of scopes) {
    const lower = s.toLowerCase();
    if (ROLE_PIN_SCOPES.has(lower)) roleSet.add(lower);
  }
  if (opts?.actorId) {
    checkSet.add(opts.actorId);
    checkSet.add(`actor:${opts.actorId}`);
  }
  if (opts?.projectId) {
    const projectLower = opts.projectId.toLowerCase();
    if (!ROLE_PIN_SCOPES.has(projectLower) && !GLOBAL_WILDCARD_PIN_SCOPES.has(projectLower)) {
      checkSet.add(opts.projectId);
    }
    checkSet.add(`project:${opts.projectId}`);
  }
  const subtreeSet = new Set<string>(checkSet);
  if (opts?.ancestorIds) {
    for (const anc of opts.ancestorIds) {
      if (anc) {
        subtreeSet.add(anc);
        subtreeSet.add(`project:${anc}`);
        subtreeSet.add(`actor:${anc}`);
      }
    }
  }
  if (checkSet.size === 0 && subtreeSet.size === 0) return false;
  if (checkSet.has(rawScope)) return true;

  let parsed: ParsedPinScope;
  try {
    parsed = parsePinScope(rawScope, true);
  } catch {
    return false;
  }

  if (parsed.kind === 'string') {
    const token = parsed.token!;
    if (token === '*') return true;
    if (token.startsWith('subtree:')) {
      const target = token.slice('subtree:'.length).trim();
      return target.length > 0 && subtreeSet.has(target);
    }
    return checkSet.has(token);
  }

  return parsed.rules!.some((item) => {
    if (typeof item === 'string') {
      if (item === '*') return true;
      if (item.startsWith('subtree:')) {
        const target = item.slice('subtree:'.length).trim();
        return target.length > 0 && subtreeSet.has(target);
      }
      return checkSet.has(item);
    }
    const hasSubtree = Array.isArray(item.subtree) && item.subtree.length > 0;
    const excludeCheckSet = hasSubtree ? subtreeSet : checkSet;
    if (
      Array.isArray(item.exclude) &&
      item.exclude.some((x) => (ROLE_PIN_SCOPES.has(x) ? roleSet.has(x) : excludeCheckSet.has(x)))
    ) {
      return false;
    }
    const hit = (arr: readonly string[] | undefined, set: ReadonlySet<string>) =>
      Array.isArray(arr) && arr.some((v) => v === '*' || v === 'all' || set.has(v));
    return hit(item.roles, roleSet) || hit(item.include, checkSet) || hit(item.subtree, subtreeSet);
  });
}

/**
 * Evaluates whether a generic worker spawned under any of `parentActorIds`
 * or belonging to any of `activeProjectIds` would receive a pinned note with
 * `rawScope` in its `<memory>` prompt block (aligned with `buildActorScopes` / `prompt-builder.ts`).
 */
export function isPinnedScopeVisibleToWorkers(
  rawScope: string,
  parentActorIds: readonly string[] = [],
  activeProjectIds: readonly string[] = [],
): boolean {
  const probeOpts = {
    actorId: '__worker_visibility_probe__',
    ancestorIds: parentActorIds,
  };
  const baseWorkerScopes = buildActorScopes({ id: '__worker_visibility_probe__', kind: 'worker' });
  if (matchesPinnedScopes(rawScope, baseWorkerScopes, probeOpts)) {
    return true;
  }
  for (const projectId of activeProjectIds) {
    if (!projectId) continue;
    const projWorkerScopes = buildActorScopes({
      id: '__worker_visibility_probe__',
      kind: 'worker',
      projectId,
    });
    if (matchesPinnedScopes(rawScope, projWorkerScopes, { ...probeOpts, projectId })) {
      return true;
    }
  }
  return false;
}

function extractExplicitTargetActorIds(parsed: ParsedPinScope): string[] {
  const targets: string[] = [];
  const collectToken = (token: string) => {
    const lower = token.toLowerCase();
    if (GLOBAL_WILDCARD_PIN_SCOPES.has(lower) || ROLE_PIN_SCOPES.has(lower)) return;
    if (token.startsWith('actor:')) targets.push(token.slice('actor:'.length));
    else if (token.startsWith('project:')) targets.push(token.slice('project:'.length));
    else if (token.startsWith('subtree:')) targets.push(token.slice('subtree:'.length));
    else targets.push(token);
  };
  if (parsed.kind === 'string' && parsed.token) {
    collectToken(parsed.token);
  } else if (parsed.rules) {
    for (const item of parsed.rules) {
      if (typeof item === 'string') {
        collectToken(item);
      } else {
        for (const t of item.include ?? []) collectToken(t);
        for (const t of item.subtree ?? []) collectToken(t);
      }
    }
  }
  return targets;
}

export function isPinnedScopeOrphaned(
  rawScope: string,
  liveActorIds: ReadonlySet<string>,
  activeProjectIds: ReadonlySet<string>,
): boolean {
  let parsed: ParsedPinScope;
  try {
    parsed = parsePinScope(rawScope, true);
  } catch {
    return true;
  }
  if (parsed.hasWildcard) return false;
  const targets = extractExplicitTargetActorIds(parsed);
  if (targets.length === 0) return false;
  return targets.every((id) => !liveActorIds.has(id) && !activeProjectIds.has(id));
}

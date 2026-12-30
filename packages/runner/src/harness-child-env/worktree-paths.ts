// Authoritative worktree path resolution, directory inspection, and Turn-1
// provisioning metadata recovery from ReadOnlyLocalStore.

import fs from 'node:fs';
import path from 'node:path';
import { isContainedRelativePath, isPathWithinOrEqual } from '../../../platform/src/index.ts';
import { safeParseJson } from '../../../store/src/index.ts';
import { nonEmpty } from '../harness-turn-helpers.ts';
import { asObj } from '../runner-primitives.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from '../store-ro.ts';

interface RecoveredInboxWorktreeMeta {
  readonly worktreePath: string | null;
  readonly baseRepo: string | null;
  readonly branch: string | null;
  readonly writeScope?: string[];
}

const AUTHORITATIVE_PROVISIONING_INBOX_KINDS = new Set(['delegate', 'goal']);
const MAX_RECOVERED_WORKTREE_CACHE_ENTRIES = 2048;

const recoveredWorktreeMetaCache = new WeakMap<object, Map<string, RecoveredInboxWorktreeMeta>>();

function isWorkerSender(
  senderId: string,
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): boolean {
  if (!senderId) return false;
  const db = store?.db;
  if (db && typeof db.prepare === 'function') {
    try {
      const row = db
        .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
        .get(senderId) as { kind?: string } | undefined;
      if (typeof row?.kind === 'string') {
        const normKind = row.kind.trim().toLowerCase();
        return normKind !== 'root';
      }
    } catch {
      // Fall through to naming guard if DB probe fails
    }
  }
  const lower = senderId.toLowerCase();
  return lower.startsWith('del-') || lower.startsWith('dream-');
}

function isAuthoritativeProvisioningInboxItem(
  item: Pick<InboxRecord, 'kind' | 'senderId'>,
  actorId: string,
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): boolean {
  const kind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
  const senderId = typeof item.senderId === 'string' ? item.senderId.trim() : '';
  if (!AUTHORITATIVE_PROVISIONING_INBOX_KINDS.has(kind)) return false;
  if (senderId === actorId) return false;
  if (isWorkerSender(senderId, store)) return false;
  return true;
}

function parseWriteScopeField(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  }
  if (typeof v === 'string' && v.trim()) {
    return [v.trim()];
  }
  return undefined;
}

function cacheRecoveredWorktreeMeta(
  db: object,
  actorId: string,
  meta: RecoveredInboxWorktreeMeta,
): void {
  let perDb = recoveredWorktreeMetaCache.get(db);
  if (!perDb) {
    perDb = new Map();
    recoveredWorktreeMetaCache.set(db, perDb);
  }
  if (perDb.has(actorId)) {
    perDb.delete(actorId);
  } else if (perDb.size >= MAX_RECOVERED_WORKTREE_CACHE_ENTRIES) {
    const oldestKey = perDb.keys().next().value;
    if (oldestKey !== undefined) perDb.delete(oldestKey);
  }
  perDb.set(actorId, meta);
}

export function recoverInitialWorktreeMetaFromStore(
  actorId: string,
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): RecoveredInboxWorktreeMeta | null {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function') return null;
  const perDb = recoveredWorktreeMetaCache.get(db);
  if (perDb?.has(actorId)) {
    const hit = perDb.get(actorId)!;
    // Refresh recency for bounded LRU eviction
    perDb.delete(actorId);
    perDb.set(actorId, hit);
    return hit;
  }
  try {
    const rows = db
      .prepare(
        `SELECT sender_id, payload FROM inbox
         WHERE target_actor_id = ?
           AND LOWER(kind) IN ('delegate', 'goal')
           AND (sender_id IS NULL OR sender_id != ?)
           AND NOT EXISTS (
             SELECT 1 FROM actors sa
             WHERE sa.id = inbox.sender_id AND LOWER(sa.kind) != 'root'
           )
           AND (
             payload LIKE '%"worktree"%'
             OR payload LIKE '%"worktreePath"%'
             OR payload LIKE '%"worktreeRoot"%'
             OR payload LIKE '%"writeScope"%'
           )
         ORDER BY seq ASC
         LIMIT 20`,
      )
      .all(actorId, actorId) as Array<{ sender_id?: string | null; payload?: string }>;
    for (const row of rows) {
      const rowSender = typeof row?.sender_id === 'string' ? row.sender_id.trim() : '';
      if (rowSender && (rowSender.toLowerCase().startsWith('del-') || rowSender.toLowerCase().startsWith('dream-'))) {
        continue;
      }
      if (typeof row?.payload !== 'string') continue;
      const parsed = asObj(safeParseJson(row.payload));
      if (!parsed) continue;
      const wtObj = asObj(parsed.worktree);
      const worktreePath =
        nonEmpty(wtObj?.worktreePath) ??
        nonEmpty(wtObj?.worktreeRoot) ??
        nonEmpty(parsed.worktreePath) ??
        nonEmpty(parsed.worktreeRoot);
      const baseRepo = nonEmpty(wtObj?.baseRepo) ?? nonEmpty(parsed.baseRepo);
      const branch = nonEmpty(wtObj?.branch) ?? nonEmpty(parsed.branch);
      const writeScope = parseWriteScopeField(wtObj?.writeScope) ?? parseWriteScopeField(parsed.writeScope);
      if (wtObj || worktreePath || writeScope !== undefined) {
        const meta: RecoveredInboxWorktreeMeta = {
          worktreePath,
          baseRepo,
          branch,
          ...(writeScope !== undefined ? { writeScope } : {}),
        };
        cacheRecoveredWorktreeMeta(db, actorId, meta);
        return meta;
      }
    }
  } catch {
    // Best-effort recovery from ReadOnlyLocalStore; fail closed to caller defaults on DB error.
  }
  return null;
}

export function canonicalizeDirectoryPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export type DirectoryPathCheckResult =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly path: string;
      readonly kind: 'missing' | 'not_directory' | 'stat_error';
      readonly code?: string;
      readonly message: string;
    };

export function inspectDirectoryPath(dirPath: string | null | undefined): DirectoryPathCheckResult {
  if (!dirPath || !dirPath.trim()) {
    return { ok: false, path: String(dirPath ?? ''), kind: 'missing', message: 'empty path' };
  }
  const resolved = path.resolve(dirPath.trim());
  try {
    if (fs.statSync(resolved).isDirectory()) {
      return { ok: true, path: resolved };
    }
    return { ok: false, path: resolved, kind: 'not_directory', message: 'not a directory' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const kind = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'stat_error';
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      path: resolved,
      kind,
      ...(code ? { code } : {}),
      message,
    };
  }
}

export function resolveDelegateWorktreePaths(
  actor: ActorRecord,
  peekedInbox: readonly InboxRecord[],
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): {
  worktreeRoot: string;
  delegateCwd: string;
  writeScope?: string[];
  baseRepo?: string;
  branch?: string;
  reboundFromMissingWorktree?: boolean;
} {
  // 0. Authoritative Kernel workspace binding (`actors.workspace_json`) takes precedence
  //    over legacy inbox scraping so worktree isolation and narrow writeScopes are strictly enforced.
  //    Never silently fall back to `authoritativeWs.repo` when `wtRoot` is missing or unreadable.
  const authoritativeWs = actor.workspace ?? null;
  if (authoritativeWs) {
    if (authoritativeWs.kind === 'worktree') {
      const wtRoot = path.resolve(authoritativeWs.root);
      const rawActorWorkDir = nonEmpty(actor.workDir);
      let delegateCwd = wtRoot;
      if (rawActorWorkDir) {
        const resolvedWorkDir = path.resolve(rawActorWorkDir);
        const canonWorkDir = canonicalizeDirectoryPath(resolvedWorkDir);
        const canonWtRoot = canonicalizeDirectoryPath(wtRoot);
        if (isPathWithinOrEqual(resolvedWorkDir, wtRoot) && isPathWithinOrEqual(canonWorkDir, canonWtRoot)) {
          delegateCwd = resolvedWorkDir;
        }
      }
      return {
        worktreeRoot: wtRoot,
        delegateCwd,
        writeScope: [...authoritativeWs.writeScope],
        baseRepo: authoritativeWs.repo,
        branch: authoritativeWs.branch,
      };
    }
    if (authoritativeWs.kind === 'dir') {
      const dirRoot = path.resolve(authoritativeWs.root);
      return {
        worktreeRoot: dirRoot,
        delegateCwd: dirRoot,
        ...(authoritativeWs.writeScope !== undefined
          ? { writeScope: [...authoritativeWs.writeScope] }
          : {}),
      };
    }
    if (authoritativeWs.kind === 'none') {
      const fallback = path.resolve(nonEmpty(actor.workDir) ?? process.cwd());
      return {
        worktreeRoot: fallback,
        delegateCwd: fallback,
      };
    }
  }

  const actorMeta = (actor as ActorRecord & { meta?: Record<string, unknown> }).meta;
  const metaWtObj = asObj(actorMeta?.worktree);
  const metaWorktree =
    nonEmpty(metaWtObj?.worktreePath) ??
    nonEmpty(metaWtObj?.worktreeRoot) ??
    nonEmpty(actorMeta?.worktreePath) ??
    nonEmpty(actorMeta?.worktreeRoot);
  const metaBaseRepo = nonEmpty(metaWtObj?.baseRepo) ?? nonEmpty(actorMeta?.baseRepo);
  const metaBranch = nonEmpty(metaWtObj?.branch) ?? nonEmpty(actorMeta?.branch);
  const metaWriteScope = parseWriteScopeField(metaWtObj?.writeScope) ?? parseWriteScopeField(actorMeta?.writeScope);

  // Only accept provisioning metadata from authoritative Turn-1 spawn/goal items sent by another actor;
  // never allow regular `message` turns or worker self-posted inbox rows to widen or override scope.
  let inboxWorktree: string | null = null;
  let inboxBaseRepo: string | null = null;
  let inboxBranch: string | null = null;
  let inboxWorkDir: string | null = null;
  let inboxWriteScope: string[] | undefined;
  for (const item of peekedInbox) {
    if (!isAuthoritativeProvisioningInboxItem(item, actor.id, store)) continue;
    const wtObj = asObj(item.payload.worktree);
    const wt =
      nonEmpty(wtObj?.worktreePath) ??
      nonEmpty(wtObj?.worktreeRoot) ??
      nonEmpty(item.payload.worktreePath) ??
      nonEmpty(item.payload.worktreeRoot);
    if (wt && !inboxWorktree) inboxWorktree = wt;
    const br = nonEmpty(wtObj?.baseRepo) ?? nonEmpty(item.payload.baseRepo);
    if (br && !inboxBaseRepo) inboxBaseRepo = br;
    const bn = nonEmpty(wtObj?.branch) ?? nonEmpty(item.payload.branch);
    if (bn && !inboxBranch) inboxBranch = bn;
    const ws = parseWriteScopeField(wtObj?.writeScope) ?? parseWriteScopeField(item.payload.writeScope);
    if (ws !== undefined && inboxWriteScope === undefined) inboxWriteScope = ws;
    const wd = nonEmpty(item.payload.workDir);
    if (wd && !inboxWorkDir) inboxWorkDir = wd;
  }

  // Always consult initial Turn-1 authoritative provisioning from ReadOnlyLocalStore when available
  // so Turn-2+ turns cannot silently widen or override the initial `--worktree "glob"` `writeScope`.
  const recovered =
    metaWriteScope === undefined || metaWorktree === null
      ? recoverInitialWorktreeMetaFromStore(actor.id, store)
      : null;

  const actorWorkDir = nonEmpty(actor.workDir);
  const baseRepo = metaBaseRepo ?? recovered?.baseRepo ?? inboxBaseRepo ?? undefined;
  const branch = metaBranch ?? recovered?.branch ?? inboxBranch ?? undefined;

  // Never silently fall back from a missing or unreadable worktree to `baseRepo`.
  // Only honor an explicit distinct `actor.workDir` override (not pointing inside/to `baseRepo`)
  // when historical `recovered.worktreePath` is genuinely ENOENT (never on transient stat errors).
  let isolatedWorktree = metaWorktree ?? recovered?.worktreePath ?? inboxWorktree ?? actorWorkDir;
  if (!metaWorktree && !inboxWorktree && recovered?.worktreePath) {
    const recoveredCheck = inspectDirectoryPath(recovered.worktreePath);
    if (!recoveredCheck.ok && recoveredCheck.kind === 'missing' && actorWorkDir && inspectDirectoryPath(actorWorkDir).ok) {
      const canonActorDir = canonicalizeDirectoryPath(actorWorkDir);
      const canonRecovered = canonicalizeDirectoryPath(recovered.worktreePath);
      const canonBase = baseRepo ? canonicalizeDirectoryPath(baseRepo) : null;
      const pointsIntoBase =
        canonBase !== null &&
        (canonActorDir === canonBase || isContainedRelativePath(path.relative(canonBase, canonActorDir)));
      if (canonActorDir !== canonRecovered && !pointsIntoBase) {
        isolatedWorktree = canonActorDir;
      }
    }
  }

  const writeScope = metaWriteScope ?? recovered?.writeScope ?? inboxWriteScope;
  const wtMetaFields = {
    ...(baseRepo ? { baseRepo } : {}),
    ...(branch ? { branch } : {}),
  };
  if (isolatedWorktree) {
    const worktreeRoot = path.resolve(isolatedWorktree);
    const rel = inboxWorkDir ? path.relative(worktreeRoot, path.resolve(inboxWorkDir)) : null;
    const inside = rel !== null && (rel === '' || isContainedRelativePath(rel));
    return {
      worktreeRoot,
      delegateCwd: inside ? path.resolve(inboxWorkDir!) : worktreeRoot,
      ...(writeScope !== undefined ? { writeScope } : {}),
      ...wtMetaFields,
    };
  }
  const fallback = path.resolve(inboxWorkDir ?? process.cwd());
  return {
    worktreeRoot: fallback,
    delegateCwd: fallback,
    ...(writeScope !== undefined ? { writeScope } : {}),
    ...wtMetaFields,
  };
}

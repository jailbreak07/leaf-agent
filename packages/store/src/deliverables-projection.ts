import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hasTableColumn } from './db.ts';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  type DeliverablePathNormOptions,
} from './deliverable-links.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';
import {
  MARKDOWN_CODE_FENCES_RE,
  MARKDOWN_INLINE_CODE_RE,
  dedupeDeliverableRowsBySourcePath,
  stripCodeFromMarkdown,
  type ActiveDeliverableRow,
  type ActiveDeliverablesQueryOptions,
  type DeliverableDedupCandidate,
} from './deliverables-projection/dedup-and-markdown.ts';
import {
  ACTIVE_DELIVERABLES_TOP_GROUPS_SQL,
  buildActiveDeliverablesBySourcePairsSql,
} from './deliverables-projection/active-fold.ts';
import { queryActiveDeliverables } from './deliverables-projection/active-query.ts';

export {
  ACTIVE_DELIVERABLES_TOP_GROUPS_SQL,
  MARKDOWN_CODE_FENCES_RE,
  MARKDOWN_INLINE_CODE_RE,
  buildActiveDeliverablesBySourcePairsSql,
  dedupeDeliverableRowsBySourcePath,
  queryActiveDeliverables,
  stripCodeFromMarkdown,
  type ActiveDeliverableRow,
  type ActiveDeliverablesQueryOptions,
  type DeliverableDedupCandidate,
};

export interface DeliverableOriginResult {
  target: string;
  /** Active issue references to this exact path, including comment-only origins. */
  issueMessages?: ReadonlyMap<string, string>;
  message?: string;
  from?: string;
  at?: number;
  versions?: number;
  origin?: { message: string; agent: string; project?: string };
}

interface DeliverableOriginRow extends DeliverableDedupCandidate {
  from_actor: string;
  rowid?: number;
}

const ORIGIN_WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const originStmtCache = new WeakMap<DatabaseSync, { stmt: StatementSync }>();

function getOriginQueryStmt(db: DatabaseSync): StatementSync {
  let cached = originStmtCache.get(db);
  if (!cached) {
    const hasRemovedCol = hasTableColumn(db, 'deliverables', 'removed_from_source');
    const hasExposedCol = hasTableColumn(db, 'deliverables', 'human_exposed_at');
    const exposedSelect = hasExposedCol ? 'human_exposed_at' : 'NULL AS human_exposed_at';
    const removedSelect = hasRemovedCol ? 'removed_from_source' : '0 AS removed_from_source';
    const removedWhere = hasRemovedCol ? 'removed_from_source = 0 AND ' : '';
    const stmt = db.prepare(
      `SELECT rowid, source_kind, source_id, file_n, file_path, file_role, message_id, from_actor, at, from_feed,
              ${exposedSelect}, ${removedSelect}
       FROM deliverables
       WHERE ${removedWhere}(file_path IN (?, ?) OR file_name IN (?, ?))`,
    );
    cached = { stmt };
    originStmtCache.set(db, cached);
  }
  return cached.stmt;
}

function findAliasFilenameRewriteCandidates(
  targetBase: string,
  askedBase: string,
  aliases: Readonly<Record<string, string>>,
): { indexed: Array<{ filePath: string; fileName: string }>; needsCaseInsensitiveFallback: boolean } {
  const indexed: Array<{ filePath: string; fileName: string }> = [];
  const seen = new Set<string>();
  let needsCaseInsensitiveFallback = false;
  const targetBaseLower = targetBase.toLowerCase();
  for (const [fromRaw, toRaw] of Object.entries(aliases)) {
    const from = fromRaw.replace(/\\/g, '/').replace(/\/+$/, '');
    const to = toRaw.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!from || !to) continue;
    const fromBase = basenameCrossPlatform(from);
    const toBase = basenameCrossPlatform(to);
    if (!fromBase || !toBase) continue;
    const isWinDrive = ORIGIN_WINDOWS_DRIVE_PATH_RE.test(from);
    const matchesTargetBase = isWinDrive ? toBase.toLowerCase() === targetBaseLower : toBase === targetBase;
    if (!matchesTargetBase) continue;
    if (fromBase === targetBase || fromBase === askedBase) continue;
    const key = `${from}\0${fromBase}`;
    if (!seen.has(key)) {
      seen.add(key);
      indexed.push({ filePath: from, fileName: fromBase });
    }
    if (isWinDrive) needsCaseInsensitiveFallback = true;
  }
  return { indexed, needsCaseInsensitiveFallback };
}

/**
 * Direct stateless origin lookup against the authoritative Kernel-maintained `deliverables` table.
 */
export function queryDeliverableOrigin(
  ctx: ReadOnlyStoreContext,
  askedPath: string,
  opts: { aliases?: Readonly<Record<string, string>>; workFileRoots?: readonly string[] } = {},
): DeliverableOriginResult {
  const normOpts: DeliverablePathNormOptions = { aliases: opts.aliases };
  const target = canonicalizeDeliverablePath(askedPath, normOpts);
  if (!target || checkSecretRelativePath(askedPath) || checkSecretRelativePath(target)) {
    return { target };
  }

  let candidateRows: DeliverableOriginRow[];
  try {
    const targetBase = basenameCrossPlatform(target);
    const askedBase = basenameCrossPlatform(askedPath);
    const stmt = getOriginQueryStmt(ctx.db);
    const rawRows = stmt.all(askedPath, target, targetBase, askedBase) as unknown as DeliverableOriginRow[];
    candidateRows = dedupeDeliverableRowsBySourcePath(rawRows);
    if (candidateRows.length === 0 && opts.aliases && Object.keys(opts.aliases).length > 0) {
      // Only aliases whose `to` basename matches `targetBase` while rewriting `from`'s basename
      // can produce a match not already covered by `file_name IN (targetBase, askedBase)`.
      const aliasCandidates = findAliasFilenameRewriteCandidates(targetBase, askedBase, opts.aliases);
      if (aliasCandidates.indexed.length > 0) {
        const extraRows: DeliverableOriginRow[] = [];
        for (const cand of aliasCandidates.indexed) {
          const rows = stmt.all(cand.filePath, cand.filePath, cand.fileName, cand.fileName) as unknown as DeliverableOriginRow[];
          for (const r of rows) extraRows.push(r);
        }
        if (extraRows.length > 0) {
          candidateRows = dedupeDeliverableRowsBySourcePath(extraRows);
        } else if (aliasCandidates.needsCaseInsensitiveFallback) {
          candidateRows = queryActiveDeliverables(ctx.db, { order: 'asc' });
        }
      }
    }
  } catch {
    return { target };
  }

  if (candidateRows.length === 0) return { target };

  candidateRows.sort(
    (a, b) => Number(a.at) - Number(b.at) || Number(a.file_n) - Number(b.file_n) || Number(a.rowid ?? 0) - Number(b.rowid ?? 0),
  );

  const rootId = ctx.getRootActorId();
  const issueMessages = new Map<string, string>();
  let versions = 0;
  let latest: { message: string; from: string; at: number } | null = null;

  for (const r of candidateRows) {
    if (checkSecretRelativePath(r.file_path)) continue;
    const canonical = canonicalizeDeliverablePath(r.file_path, normOpts);
    if (r.file_path !== askedPath && canonical !== target) continue;
    const from = r.from_actor && r.from_actor !== 'root' ? r.from_actor : rootId;
    const message = r.message_id || `deliverable:${target.split('/').pop() ?? target}`;
    if (r.source_kind === 'issue') issueMessages.set(r.source_id, message);
    const at = Number(r.at);
    const sameOwner = latest !== null && latest.message === message && latest.from === from;
    if (!sameOwner) versions += 1;
    if (!latest || at >= latest.at) {
      latest = { message, from, at };
    }
  }

  if (!latest) return { target };

  const actor = ctx.getActorRow(latest.from);
  const project =
    actor?.project_id ??
    (actor && actor.kind === 'root' ? actor.id : undefined);

  return {
    target,
    ...(issueMessages.size ? { issueMessages } : {}),
    message: latest.message,
    from: latest.from,
    at: latest.at,
    versions,
    origin: {
      message: latest.message,
      agent: latest.from,
      ...(project ? { project } : {}),
    },
  };
}

import type { DatabaseSync } from 'node:sqlite';
import { normalizeGraphCodeFilePath } from '../../../platform/src/index.ts';
import { getCachedPreparedStatement, sqlPlaceholders } from '../db.ts';
import {
  MAX_CODE_BRIDGE_TARGETS,
  MAX_HUB_DEGREE,
  type AddNeighborFn,
  type EdgeActiveFn,
  type NeighborScoreEntry,
  type SearchEdgeRow,
  type SeedEntity,
} from './types.ts';

function edgeWeightForTraversal(edgeType: string, direction: 'fwd' | 'rev'): number {
  switch (edgeType) {
    case 'child_of':
      // Child -> Parent gets strong parent-protection weight; Parent -> Child gets standard 1-hop weight
      return direction === 'fwd' ? 1.45 : 0.85;
    case 'blocked_by':
      return 1.1;
    case 'deliverable_of':
      return direction === 'fwd' ? 1.15 : 1.0;
    case 'supersedes':
      return 1.15;
    case 'mentions_note':
      return 0.95;
    case 'mentions_issue':
      return 0.9;
    case 'mentions_commit':
      return 1.05;
    default:
      return 0.7;
  }
}

function recordBridgeSource(
  targetMap: Map<string, Map<string, number>>,
  dstId: string,
  seedKey: string,
  seedStr: number,
): void {
  let sources = targetMap.get(dstId);
  if (!sources) {
    sources = new Map<string, number>();
    targetMap.set(dstId, sources);
  }
  const prev = sources.get(seedKey) ?? 0;
  if (seedStr > prev) sources.set(seedKey, seedStr);
}

/**
 * Forward & reverse 1-hop entity traversal over `search_edges`, plus bounded
 * `code_file`, `symbol`, and `commit` bridge lookups with self-exclusion.
 */
export function traverseSearchEdges(params: {
  db: DatabaseSync;
  seeds: readonly SeedEntity[];
  directCodeFiles: ReadonlySet<string>;
  directSymbols: ReadonlySet<string>;
  directCommits: ReadonlySet<string>;
  docCodeFiles: ReadonlySet<string>;
  asOfTs?: number;
  edgeIsActive: EdgeActiveFn;
  addNeighbor: AddNeighborFn;
  parentProtectionKeys: Set<string>;
  childToParentMap: Map<string, string>;
}): void {
  const {
    db,
    seeds,
    directCodeFiles,
    directSymbols,
    directCommits,
    docCodeFiles,
    asOfTs,
    edgeIsActive,
    addNeighbor,
    parentProtectionKeys,
    childToParentMap,
  } = params;

  // Track per-target contributing seed entities (`dst_id -> Map<seedKey, seedStrength>`) so
  // `runBridgeLookup` enforces strict self-exclusion and never bridges a seed back onto itself.
  const seedSharedFileSources = new Map<string, Map<string, number>>();
  const seedSharedSymbolSources = new Map<string, Map<string, number>>();
  const seedSharedCommitSources = new Map<string, Map<string, number>>();

  // 2a. Forward & reverse 1-hop entity edges grouped by seed kind
  const seedsByKind = new Map<string, SeedEntity[]>();
  for (const s of seeds) {
    let arr = seedsByKind.get(s.kind);
    if (!arr) {
      arr = [];
      seedsByKind.set(s.kind, arr);
    }
    arr.push(s);
  }

  for (const [sKind, group] of seedsByKind) {
    const ids = group.map((g) => g.id);
    const strengthById = new Map(group.map((g) => [g.id, g.seedStrength]));
    const ph = sqlPlaceholders(ids.length);

    // Forward edges: seed -> neighbor / code_file / symbol
    const fwdStmt = getCachedPreparedStatement(
      db,
      `SELECT src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at
       FROM search_edges
       WHERE src_kind = ? AND src_id IN (${ph})
       LIMIT 256`,
    );
    if (fwdStmt) {
      const rows = fwdStmt.all(sKind, ...ids) as unknown as SearchEdgeRow[];
      const fwdFanout = new Map<string, number>();
      for (const e of rows) {
        const fk = `${e.src_id}:${e.edge_type}`;
        fwdFanout.set(fk, (fwdFanout.get(fk) ?? 0) + 1);
      }
      for (const e of rows) {
        if (e.edge_type !== 'child_of' && (fwdFanout.get(`${e.src_id}:${e.edge_type}`) ?? 0) > MAX_HUB_DEGREE) {
          continue;
        }
        if (!edgeIsActive(Number(e.valid_at ?? 0), e.invalid_at !== null ? Number(e.invalid_at) : null)) {
          continue;
        }
        const seedStr = strengthById.get(e.src_id) ?? 0.5;
        if (e.dst_kind === 'code_file') {
          recordBridgeSource(seedSharedFileSources, e.dst_id, `${e.src_kind}:${e.src_id}`, seedStr);
          continue;
        }
        if (e.dst_kind === 'symbol') {
          recordBridgeSource(seedSharedSymbolSources, e.dst_id, `${e.src_kind}:${e.src_id}`, seedStr);
          continue;
        }
        if (e.dst_kind === 'commit') {
          recordBridgeSource(seedSharedCommitSources, e.dst_id, `${e.src_kind}:${e.src_id}`, seedStr);
          continue;
        }
        if (e.dst_kind === e.src_kind && e.dst_id === e.src_id) {
          continue;
        }
        const edgeInvalidAt = e.invalid_at !== null ? Number(e.invalid_at) : null;
        if (
          (e.edge_type === 'child_of' || e.edge_type === 'deliverable_of') &&
          e.dst_kind === 'issue' &&
          (edgeInvalidAt === null || (asOfTs !== undefined && asOfTs < edgeInvalidAt))
        ) {
          const parentKey = `issue:${e.dst_id}`;
          parentProtectionKeys.add(parentKey);
          childToParentMap.set(`${e.src_kind}:${e.src_id}`, parentKey);
        }
        const w = Number(e.weight || 1.0) * edgeWeightForTraversal(e.edge_type, 'fwd');
        addNeighbor(e.dst_kind, e.dst_id, seedStr * w);
      }
    }

    // Reverse edges: neighbor -> seed
    const revStmt = getCachedPreparedStatement(
      db,
      `SELECT src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at
       FROM search_edges
       WHERE dst_kind = ? AND dst_id IN (${ph})
       LIMIT 256`,
    );
    if (revStmt) {
      const rows = revStmt.all(sKind, ...ids) as unknown as SearchEdgeRow[];
      const revFanout = new Map<string, number>();
      for (const e of rows) {
        const rk = `${e.dst_id}:${e.edge_type}`;
        revFanout.set(rk, (revFanout.get(rk) ?? 0) + 1);
      }
      for (const e of rows) {
        if ((revFanout.get(`${e.dst_id}:${e.edge_type}`) ?? 0) > MAX_HUB_DEGREE) {
          continue;
        }
        if (!edgeIsActive(Number(e.valid_at ?? 0), e.invalid_at !== null ? Number(e.invalid_at) : null)) {
          continue;
        }
        if (e.src_kind === e.dst_kind && e.src_id === e.dst_id) {
          continue;
        }
        // Never pull arbitrary inbox chatter via blind reverse `issue <- inbox` edges;
        // issue-referenced Owner messages are handled with strict query-term filtering in `owner-ref.ts`.
        if (e.src_kind === 'inbox') {
          continue;
        }
        const seedStr = strengthById.get(e.dst_id) ?? 0.5;
        const w = Number(e.weight || 1.0) * edgeWeightForTraversal(e.edge_type, 'rev');
        addNeighbor(e.src_kind, e.src_id, seedStr * w);
      }
    }
  }

  // 2b. Code-file, exported-symbol, & commit-SHA bridge lookup (direct query/doc anchors + shared seed anchors)
  const runBridgeLookup = (
    dstKind: 'code_file' | 'symbol' | 'commit',
    directSet: ReadonlySet<string>,
    seedSourcesMap: ReadonlyMap<string, ReadonlyMap<string, number>>,
    docAnchors?: ReadonlySet<string>,
  ) => {
    const targetWeights = new Map<string, number>();
    for (const id of directSet) {
      targetWeights.set(id, 1.3);
    }
    if (docAnchors) {
      for (const id of docAnchors) {
        const prev = targetWeights.get(id) ?? 0;
        targetWeights.set(id, Math.max(prev, 0.95 * 0.65));
      }
    }
    for (const [id, sources] of seedSourcesMap) {
      let maxStr = 0;
      for (const str of sources.values()) {
        if (str > maxStr) maxStr = str;
      }
      const prev = targetWeights.get(id) ?? 0;
      targetWeights.set(id, Math.max(prev, maxStr * 0.65));
    }
    const targets = [...targetWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_CODE_BRIDGE_TARGETS)
      .map(([id]) => id);
    if (targets.length === 0) return;

    const ph = sqlPlaceholders(targets.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at
       FROM search_edges
       WHERE dst_kind = ? AND dst_id IN (${ph})
       LIMIT 256`,
    );
    if (!stmt) return;
    const rows = stmt.all(dstKind, ...targets) as unknown as SearchEdgeRow[];
    const degreeByTarget = new Map<string, number>();
    for (const r of rows) {
      degreeByTarget.set(r.dst_id, (degreeByTarget.get(r.dst_id) ?? 0) + 1);
    }
    for (const r of rows) {
      // Filter out overly generic hubs unless directly named in the query
      const deg = degreeByTarget.get(r.dst_id) ?? 0;
      if (deg > MAX_HUB_DEGREE && !directSet.has(r.dst_id)) continue;
      if (!edgeIsActive(Number(r.valid_at ?? 0), r.invalid_at !== null ? Number(r.invalid_at) : null)) {
        continue;
      }
      const srcKey = `${r.src_kind}:${r.src_id}`;
      let anchorW = 0;
      if (directSet.has(r.dst_id)) {
        anchorW = 1.3;
      }
      if (docAnchors?.has(r.dst_id)) {
        let isOwnDocFile = false;
        if (r.src_kind === 'deliverable') {
          const normDeliv = normalizeGraphCodeFilePath(r.src_id);
          if (normDeliv) {
            const slash = normDeliv.lastIndexOf('/');
            const baseDeliv = slash > 0 ? normDeliv.slice(slash + 1) : normDeliv;
            if (normDeliv === r.dst_id || baseDeliv === r.dst_id) {
              isOwnDocFile = true;
            }
          }
        }
        if (!isOwnDocFile) {
          anchorW = Math.max(anchorW, 0.95 * 0.65);
        }
      }
      const contributors = seedSourcesMap.get(r.dst_id);
      if (contributors) {
        for (const [seedKey, seedStr] of contributors) {
          // Self-exclusion: never let a seed loop back onto itself through its own code_file/symbol edge
          if (seedKey === srcKey) continue;
          const w = seedStr * 0.65;
          if (w > anchorW) anchorW = w;
        }
      }
      if (anchorW <= 0) continue;

      const idfFactor = 1 / Math.sqrt(Math.max(1, deg));
      addNeighbor(r.src_kind, r.src_id, anchorW * Number(r.weight || 0.85) * idfFactor);
    }
  };

  runBridgeLookup('code_file', directCodeFiles, seedSharedFileSources, docCodeFiles);
  runBridgeLookup('symbol', directSymbols, seedSharedSymbolSources);
  runBridgeLookup('commit', directCommits, seedSharedCommitSources);
}

/**
 * Graceful fallback on legacy unmigrated RO DB lacking `search_edges`:
 * traverses structural `parent_id`, `issue_deps`, and `deliverables` relations.
 */
export function traverseLegacyGraphFallback(params: {
  db: DatabaseSync;
  seeds: readonly SeedEntity[];
  allowDeliverables: boolean;
  asOfTs?: number;
  includeInvalidated?: boolean;
  addNeighbor: AddNeighborFn;
  parentProtectionKeys: Set<string>;
}): void {
  const {
    db,
    seeds,
    allowDeliverables,
    asOfTs,
    includeInvalidated,
    addNeighbor,
    parentProtectionKeys,
  } = params;

  const issueSeeds = seeds.filter((s) => s.kind === 'issue');
  if (issueSeeds.length === 0) return;

  const ids = issueSeeds.map((s) => s.id);
  const strengthById = new Map(issueSeeds.map((s) => [s.id, s.seedStrength]));
  const ph = sqlPlaceholders(ids.length);

  const stmtParents = getCachedPreparedStatement(
    db,
    `SELECT id, parent_id FROM issues WHERE id IN (${ph}) AND parent_id IS NOT NULL`,
  );
  if (stmtParents) {
    const rows = stmtParents.all(...ids) as Array<{ id: string; parent_id: string }>;
    for (const r of rows) {
      if (!r.parent_id || r.parent_id === r.id) continue;
      parentProtectionKeys.add(`issue:${r.parent_id}`);
      addNeighbor('issue', r.parent_id, (strengthById.get(r.id) ?? 0.5) * 1.45);
    }
  }

  const stmtDeps = getCachedPreparedStatement(
    db,
    `SELECT issue_id, blocked_by_id, created_at FROM issue_deps
     WHERE issue_id IN (${ph}) OR blocked_by_id IN (${ph})`,
  );
  if (stmtDeps) {
    const rows = stmtDeps.all(...ids, ...ids) as Array<{
      issue_id: string;
      blocked_by_id: string;
      created_at: number;
    }>;
    for (const r of rows) {
      if (asOfTs !== undefined && Number(r.created_at ?? 0) > asOfTs) continue;
      if (r.issue_id === r.blocked_by_id) continue;
      if (strengthById.has(r.issue_id)) {
        addNeighbor('issue', r.blocked_by_id, strengthById.get(r.issue_id)! * 1.1);
      }
      if (strengthById.has(r.blocked_by_id)) {
        addNeighbor('issue', r.issue_id, strengthById.get(r.blocked_by_id)! * 1.1);
      }
    }
  }

  if (allowDeliverables) {
    const includeRemoved = Boolean(includeInvalidated || asOfTs !== undefined);
    const stmtDelivs =
      (!includeRemoved
        ? getCachedPreparedStatement(
            db,
            `SELECT source_id, file_path, at FROM deliverables
             WHERE source_kind = 'issue' AND source_id IN (${ph}) AND removed_from_source = 0
             LIMIT 64`,
          )
        : null) ??
      getCachedPreparedStatement(
        db,
        `SELECT source_id, file_path, at FROM deliverables
         WHERE source_kind = 'issue' AND source_id IN (${ph})
         LIMIT 64`,
      );
    if (stmtDelivs) {
      const rows = stmtDelivs.all(...ids) as Array<{ source_id: string; file_path: string; at: number }>;
      for (const r of rows) {
        if (asOfTs !== undefined && Number(r.at ?? 0) > asOfTs) continue;
        addNeighbor('deliverable', r.file_path, (strengthById.get(r.source_id) ?? 0.5) * 1.0);
      }
    }
  }
}

/**
 * Filters high-degree hub neighbors (> `MAX_HUB_DEGREE` total edges in `search_edges`,
 * e.g. summary notes & mega-epic issues) and applies inverse-degree damping (`1 / sqrt(deg)`)
 * to non-parent 1-hop neighbors so hubs cannot flood `graph_1hop` and crowd out exact hits.
 */
export function dampenHubNeighbors(
  db: DatabaseSync,
  neighborScores: Map<string, NeighborScoreEntry>,
  parentProtectionKeys: ReadonlySet<string>,
): void {
  if (neighborScores.size === 0) return;

  const neighborIdsByKind = new Map<string, string[]>();
  for (const n of neighborScores.values()) {
    const hitKey = n.kind === 'note' ? `message:${n.id}` : `${n.kind}:${n.id}`;
    if (parentProtectionKeys.has(hitKey)) continue;
    let arr = neighborIdsByKind.get(n.kind);
    if (!arr) {
      arr = [];
      neighborIdsByKind.set(n.kind, arr);
    }
    arr.push(n.id);
  }

  const totalDegreeByKey = new Map<string, number>();
  for (const [nKind, ids] of neighborIdsByKind) {
    if (ids.length === 0) continue;
    const ph = sqlPlaceholders(ids.length);
    for (const dir of ['src', 'dst'] as const) {
      const stmt = getCachedPreparedStatement(
        db,
        `SELECT ${dir}_id AS entity_id, COUNT(*) AS deg
         FROM search_edges
         WHERE ${dir}_kind = ? AND ${dir}_id IN (${ph})
         GROUP BY ${dir}_id`,
      );
      if (!stmt) continue;
      const rows = stmt.all(nKind, ...ids) as Array<{ entity_id: string; deg: number }>;
      for (const r of rows) {
        const k = `${nKind}:${r.entity_id}`;
        totalDegreeByKey.set(k, (totalDegreeByKey.get(k) ?? 0) + Number(r.deg ?? 0));
      }
    }
  }

  for (const [key, entry] of neighborScores) {
    const hitKey = entry.kind === 'note' ? `message:${entry.id}` : key;
    if (parentProtectionKeys.has(hitKey)) continue;
    const totalDeg = totalDegreeByKey.get(key) ?? 0;
    if (totalDeg > MAX_HUB_DEGREE) {
      neighborScores.delete(key);
    } else if (totalDeg > 1) {
      entry.score = entry.score / Math.sqrt(totalDeg);
    }
  }
}

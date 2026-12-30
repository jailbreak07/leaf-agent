import type { RrfCandidateList } from '../../../platform/src/index.ts';
import type { RoFindHit } from '../gateway-search/types.ts';
import type { ActorVisibilityScope } from '../queries.ts';

export const GRAPH_1HOP_LIST_WEIGHT = 0.82;
export const OWNER_REF_1HOP_LIST_WEIGHT = 0.96;
export const PARENT_PROTECTION_BOOST = 1.2;
export const SUPERSEDED_NOTE_WEIGHT = 0.65;

export const MAX_GRAPH_SEEDS = 12;
export const MAX_CODE_BRIDGE_TARGETS = 16;
export const MAX_HUB_DEGREE = 25;
export const MAX_GRAPH_NEIGHBORS = 32;

export type GraphEntityKind = 'issue' | 'note' | 'deliverable' | 'memory' | 'inbox';

export interface SeedEntity {
  kind: GraphEntityKind;
  id: string;
  seedStrength: number;
}

export interface NeighborScoreEntry {
  kind: GraphEntityKind;
  id: string;
  score: number;
}

export interface SearchEdgeRow {
  src_kind: string;
  src_id: string;
  dst_kind: string;
  dst_id: string;
  edge_type: string;
  weight: number;
  valid_at: number;
  invalid_at: number | null;
}

export interface GraphExpansionOutput {
  readonly list: RrfCandidateList<RoFindHit> | null;
  readonly ownerRefList: RrfCandidateList<RoFindHit> | null;
  readonly parentProtectionKeys: ReadonlySet<string>;
  readonly protectedOwnerMsgKeys: ReadonlySet<string>;
  readonly childToParentMap: ReadonlyMap<string, string>;
}

export interface GraphExpansionOptions {
  canReadWorkspaceKnowledge: boolean;
  actorScope: ActorVisibilityScope | null;
  isScoped: boolean;
  asOfTs?: number;
  includeInvalidated?: boolean;
  denseScores?: ReadonlyMap<string, number>;
  lexicalHitKeys?: ReadonlySet<string>;
}

export type EdgeActiveFn = (validAt: number, invalidAt: number | null) => boolean;
export type AddNeighborFn = (kind: string, id: string, scoreDelta: number) => void;

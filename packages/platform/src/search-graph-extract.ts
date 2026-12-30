/**
 * Deterministic entity-graph reference extraction and valid-time `[valid_at, invalid_at)`
 * interval helpers.
 *
 * Pure JS/TS with zero external dependencies, strictly linear-time O(N) scanning,
 * and zero static `isSuperseded` booleans.
 */

export {
  isSanitizedDeliverableTarget,
  isValidDeliverableGraphPath,
  normalizeGraphCodeFilePath,
  type SanitizeDeliverableTargetOptions,
} from './search-graph-extract/deliverable-paths.ts';
export {
  extractCodeFileIndexSummary,
  extractExportedCodeSymbols,
  isMeaningfulCodeSymbol,
  type CodeFileIndexSummary,
  type ExtractExportedSymbolsOptions,
} from './search-graph-extract/code-symbols.ts';
export {
  extractDeterministicGraphRefs,
  extractQueryCodeAnchors,
  type ExtractGraphRefsOptions,
  type ExtractedGraphRef,
  type SearchGraphEdgeType,
  type SearchGraphEntityKind,
} from './search-graph-extract/graph-refs.ts';
export {
  extractIssueTemporalInterval,
  extractNoteTemporalInterval,
  isInvalidatedAtTimestamp,
  type BitemporalInterval,
} from './search-graph-extract/temporal-intervals.ts';

// Local turns and remote dispatch share one parser, byte budget and visibility policy.
export {
  createEmbedExpansionState, createStoreEmbedResolver, EMBED_MAX_BYTES, EMBED_MAX_TOKENS,
  escapeXmlAttr, expandEmbeds, truncateHeadLines,
  type EmbedExpansionState, type EmbedExpansionStats, type EmbedResolver, type EmbedTargetContent,
  type ExpandEmbedsResult,
} from '../../../store/src/index.ts';

// Local turns and remote dispatch share one parser, token budget and visibility policy.
export {
  createEmbedExpansionState, EMBED_MAX_BYTES, EMBED_MAX_TOKENS,
  escapeXmlAttr, expandEmbeds, truncateHeadLines, truncateHeadTokens,
  type EmbedExpansionState, type EmbedExpansionStats, type EmbedResolver, type EmbedTargetContent,
  type ExpandEmbedsResult,
} from '../../../store/src/embed.ts';

// Pre-flight tool history parser, sanitizer, and validator for LLM providers.
// Prevents HTTP 400 `incomplete tool history` errors (e.g. agy bridge / Anthropic Messages API)
// by guaranteeing 100% self-consistent assistant tool_use <-> user tool_result pairing,
// clean F3 assistant JSON parsing, and consecutive turn merging.

export {
  hydrateViewEntriesToModelMessages,
  isRawF3AssistantJson,
  parseF3AssistantContent,
  type ParsedF3AssistantMessage,
  type RawViewMessageEntry,
} from './f3-view-hydration.ts';

export {
  sanitizeMessagesForAnthropic,
  sanitizeToolHistory,
  validateAnthropicToolHistory,
  type AnthropicContentBlock,
  type AnthropicMessage,
  type AnthropicToolHistoryValidation,
  type NormalizedImageBlock,
} from './anthropic-history.ts';

// Work on the serialized SDK shape. The Messages adapter folds parallel results
// into one user frame, whereas Chat keeps one role=tool frame per call.
type Block = { type: string; text?: string; cache_control?: unknown };
type Frame = { role: string; content: Block[] | string | null };

// Runtime world frames are intentionally outside the durable prompt prefix.
// They can be carried in the same Anthropic user frame as tool results, but a
// cache marker must stay on the preceding stable block. The wire adapter has
// already flattened SDK content by this point, so recognize only our anchored
// XML roots and leave arbitrary user/tool text untouched.
function isRuntimeWorldBlock(block: Block): boolean {
  if (block.type !== 'text' || typeof block.text !== 'string') return false;
  const text = block.text.trimStart();
  return text.startsWith('<world>') || text.startsWith('<world />') || text.startsWith('<world-delta ');
}

export function isOpenRouterClaude(baseUrl: string | undefined, model: string): boolean {
  if (!baseUrl || !model.startsWith('anthropic/claude-')) return false;
  try {
    const { hostname } = new URL(baseUrl);
    return hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai');
  } catch {
    return false;
  }
}

export function anchorClaudeHistory(
  payload: Record<string, unknown>, chat: boolean, transientCount: number,
): void {
  if (!Array.isArray(payload.messages)) return;
  const messages: Frame[] = [];
  const turns: Block[][] = [];
  let current: Block[] | undefined;
  let marker: unknown;
  let fixed = 0;
  for (const group of [payload.tools, payload.system]) {
    if (Array.isArray(group)) fixed += group.filter(item => item?.cache_control).length;
  }
  for (const msg of payload.messages as Frame[]) {
    if (msg.role !== 'user' && msg.role !== 'tool') {
      if (msg.role === 'system' || msg.role === 'developer') {
        if (Array.isArray(msg.content)) fixed += msg.content.filter(b => b.cache_control).length;
      }
      current = undefined;
      messages.push(msg);
      continue;
    }
    // pi-ai converts a marked Chat tool result from a string to a parts
    // array. Keep that shape when the marker moves on subsequent requests.
    if (typeof msg.content === 'string') msg.content = [{ type: 'text', text: msg.content }];
    if (!Array.isArray(msg.content)) {
      messages.push(msg);
      continue;
    }
    const prev = messages.at(-1);
    if (!chat && prev?.role === 'user' && Array.isArray(prev.content)) {
      // Any real user updates follow ALL tool_result blocks. No assistant filler.
      prev.content.push(...msg.content);
    } else {
      messages.push(msg);
    }
    if (!current) {
      current = [];
      turns.push(current);
    }
    for (const block of msg.content) {
      if (block.cache_control) {
        marker = block.cache_control;
        delete block.cache_control;
      }
      current.push(block);
    }
  }
  payload.messages = messages;
  if (!marker) return; // Respect SDK cache opt-out.
  // The short-lived recovery/pressure notices each contribute one text part.
  // Runtime frames, unlike those notices, are committed with the assistant.
  const last = turns.at(-1);
  if (last && transientCount) last.length = Math.max(0, last.length - transientCount);
  // Reserve the previous boundary too: a single step can exceed the provider's
  // lookback window. System and tool definitions share the four-marker limit.
  let remaining = Math.min(2, 4 - fixed);
  for (let i = turns.length - 1; i >= 0 && remaining > 0; --i) {
    const anchor = turns[i]!.findLast(b => !isRuntimeWorldBlock(b) &&
      (b.type === 'text' || (!chat && (b.type === 'image' || b.type === 'tool_result'))));
    if (anchor) {
      anchor.cache_control = marker;
      remaining--;
    }
  }
}

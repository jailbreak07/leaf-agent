// F3 assistant JSON parsing, tool-call normalization, and view-entry hydration.

import { escapeXmlAttr } from '../../../platform/src/inbox-payload.ts';
import { safeParseJson } from '../../../store/src/json.ts';
import type { MemoryUpdate } from '../api-memory.ts';
import { restoreApiWorld } from '../api-world.ts';
import { readAssistantReplay } from './assistant-replay.ts';
import type { ToolCallSpec } from './calls.ts';
import { isPinBaseline } from './freeze.ts';
import type { ModelMessage } from './provider.ts';

const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;

// Replaying persisted updates must not load the store used to build new snapshots.
function readApiMemory(value: unknown, boundary: string): MemoryUpdate | undefined {
  const update = value as MemoryUpdate | undefined;
  if (update?.role !== 'user' || typeof update.content !== 'string' ||
      !update.content.startsWith('<memory-delta>\n') || !update.content.endsWith('\n</memory-delta>') ||
      update.apiMemory?.boundary !== boundary || typeof update.apiMemory.sessionId !== 'string' ||
      !isPinBaseline(update.apiMemory.pins)) return;
  return { role: 'user', content: update.content, apiMemory: update.apiMemory };
}

function formatHydrationUtcTs(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}Z`;
}

export interface ParsedF3AssistantMessage {
  text: string;
  toolCalls: ToolCallSpec[];
  hadThinking: boolean;
  blockCount: number;
}

export interface RawViewMessageEntry {
  entryId: string;
  entryKind: string;
  role?: string | null;
  text: string;
  createdAt?: number | null;
  meta?: Record<string, unknown> | null;
}

/**
 * Uniform inline message header across agy-cli inbox, continuity recovery, and pi-core hydration:
 * `[<kind> id=<id>]` or `[<kind> id=<id> from=<sender>]` (plus optional trailing tokens).
 */
export function formatInlineMessageHeader(opts: {
  kind: string;
  id?: string | null;
  from?: string | null;
  extra?: readonly string[];
}): string {
  const kind = opts.kind.trim() || 'user';
  const id = typeof opts.id === 'string' ? opts.id.trim() : '';
  const from = typeof opts.from === 'string' ? opts.from.trim() : '';
  const parts = [kind];
  if (id) parts.push(`id=${id}`);
  if (from) parts.push(`from=${from}`);
  if (opts.extra) {
    for (const token of opts.extra) {
      const clean = token.trim();
      if (clean) parts.push(clean);
    }
  }
  return `[${parts.join(' ')}]`;
}

export function normalizeToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

export function normalizeToolCalls(raw: unknown): ToolCallSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolCallSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const callId =
      typeof obj.callId === 'string' && obj.callId.trim().length > 0
        ? obj.callId.trim()
        : typeof obj.id === 'string' && obj.id.trim().length > 0
          ? obj.id.trim()
          : '';
    const tool =
      typeof obj.tool === 'string' && obj.tool.trim().length > 0
        ? obj.tool.trim()
        : typeof obj.name === 'string' && obj.name.trim().length > 0
          ? obj.name.trim()
          : '';
    if (!callId || !tool || seen.has(callId)) continue;
    seen.add(callId);
    const rawArgs = 'args' in obj ? obj.args : 'arguments' in obj ? obj.arguments : obj.input;
    out.push({
      callId,
      tool,
      args: normalizeToolArgs(rawArgs),
      ...(typeof obj.thoughtSignature === 'string' ? { thoughtSignature: obj.thoughtSignature } : {}),
    });
  }
  return out;
}

/**
 * Detects and parses an F3 serialized Pi assistant JSON string:
 * `{"role":"assistant","content":[{"type":"thinking",...},{"type":"text","text":"..."},{"type":"toolCall","id":"...","name":"...","arguments":{...}}]}`
 *
 * Strips raw JSON wrapper and `thinking` / `redacted_thinking` blocks (so unsigned thinking
 * or raw JSON dumps are never sent to providers), joins `text` blocks, and extracts structured
 * `toolCalls` from both `type === "toolCall"` and `type === "tool_use"` blocks.
 *
 * Returns `null` if `raw` is not an F3 serialized assistant JSON object.
 */
export function parseF3AssistantContent(raw: unknown): ParsedF3AssistantMessage | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

  const obj = asObj(safeParseJson(trimmed));
  if (!obj) return null;
  if (obj.role !== 'assistant' || !Array.isArray(obj.content)) return null;

  const textParts: string[] = [];
  const toolCalls: ToolCallSpec[] = [];
  const seenCallIds = new Set<string>();
  let hadThinking = false;

  for (const block of obj.content) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    const b = block as Record<string, unknown>;
    const type = typeof b.type === 'string' ? b.type : '';

    if (type === 'thinking' || type === 'redacted_thinking') {
      hadThinking = true;
      continue;
    }

    if (type === 'text' && typeof b.text === 'string') {
      if (b.text.length > 0) {
        textParts.push(b.text);
      }
      continue;
    }

    if (type === 'toolCall') {
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (id && name && !seenCallIds.has(id)) {
        seenCallIds.add(id);
        toolCalls.push({
          callId: id,
          tool: name,
          args: normalizeToolArgs(b.arguments),
          ...(typeof b.thoughtSignature === 'string' ? { thoughtSignature: b.thoughtSignature } : {}),
        });
      }
      continue;
    }

    if (type === 'tool_use') {
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (id && name && !seenCallIds.has(id)) {
        seenCallIds.add(id);
        toolCalls.push({
          callId: id,
          tool: name,
          args: normalizeToolArgs(b.input),
          ...(typeof b.thoughtSignature === 'string' ? { thoughtSignature: b.thoughtSignature } : {}),
        });
      }
      continue;
    }
  }

  return {
    text: textParts.join('\n').trim(),
    toolCalls,
    hadThinking,
    blockCount: obj.content.length,
  };
}

/**
 * Returns true if `raw` is an unparsed F3 serialized assistant JSON string.
 */
export function isRawF3AssistantJson(raw: unknown): boolean {
  return parseF3AssistantContent(raw) !== null;
}

/**
 * 1-line warning stub replacing prior assistant turns that explicitly triggered `zeroDeliveryGuard`,
 * shared across native-CLI continuity rebuild and API-mode view hydration.
 */
export function formatZeroDeliveryGuardStub(entryId: string, reason?: string | null): string {
  const cleanReason = typeof reason === 'string' && reason.trim().length > 0
    ? reason.replace(/\s+/g, ' ').trim()
    : null;
  const tag = cleanReason ? `zeroDeliveryGuard (${cleanReason})` : 'zeroDeliveryGuard';
  return `[${tag}: prior turn exited without formal ctx post/issue say delivery; bad-example reply folded — inspect via ctx show ${entryId} if needed; always deliver replies via ctx post / ctx issue say.]`;
}

/**
 * Hydrates active view entries into `ModelMessage[]` using the exact same rules
 * in both `runner-loop.ts` and offline cutover/reconcile validation:
 * - Parses F3 raw assistant JSON defensively when `meta.toolCalls` is absent.
 * - Converts `compact`/`note`/`system` entries to `role: 'user'` with `[<kind> id=<id>]\n...`
 *   so they are preserved in chronological position and never silently dropped by Anthropic/Gemini.
 * - Preserves assistant messages that have `toolCalls` even when `text` is empty, and preserves
 *   `tool` entries that have `callId` even when `text` is empty.
 */
export function hydrateViewEntriesToModelMessages(
  entries: readonly RawViewMessageEntry[],
  onCompact?: (text: string) => void,
  apiBoundary?: string,
): ModelMessage[] {
  const modelMessages: ModelMessage[] = [];

  for (const entry of entries) {
    const meta = entry.meta ?? {};
    const entryKind = entry.entryKind;
    const role = entry.role ?? '';
    const rawText = typeof entry.text === 'string' ? entry.text : '';

    if (entryKind === 'compact') {
      if (!rawText) continue;
      if (rawText.startsWith('<recovery-notice') || rawText.startsWith('<compact-handoff>')) {
        onCompact?.(rawText);
        modelMessages.push({ role: 'user', content: rawText });
        continue;
      }
      const ts = formatHydrationUtcTs(entry.createdAt);
      const attrs = [
        'reason="compact_handoff"',
        `boundary="${escapeXmlAttr(entry.entryId)}"`,
        ...(ts ? [`ts="${escapeXmlAttr(ts)}"`] : []),
      ];
      modelMessages.push({
        role: 'user',
        content: `<recovery-notice ${attrs.join(' ')} />\n<compact-handoff>\n${rawText}\n</compact-handoff>`,
      });
      onCompact?.(modelMessages.at(-1)!.content);
      continue;
    }

    if (entryKind === 'note' || role === 'system') {
      if (!rawText) continue;
      if (rawText.startsWith('<sys ') || rawText.startsWith('<recovery-notice')) {
        modelMessages.push({ role: 'user', content: rawText });
        continue;
      }
      const ts = formatHydrationUtcTs(entry.createdAt);
      const attrs = [
        `kind="${escapeXmlAttr(entryKind || 'note')}"`,
        `id="${escapeXmlAttr(entry.entryId)}"`,
        ...(ts ? [`ts="${escapeXmlAttr(ts)}"`] : []),
      ];
      modelMessages.push({
        role: 'user',
        content: `<sys ${attrs.join(' ')}>\n${rawText}\n</sys>`,
      });
      continue;
    }

    if (entryKind === 'assistant' || role === 'assistant') {
      let text = rawText;
      let toolCalls = normalizeToolCalls(meta.toolCalls);

      if (toolCalls.length === 0) {
        const parsedF3 = parseF3AssistantContent(rawText);
        if (parsedF3) {
          text = parsedF3.text;
          toolCalls = parsedF3.toolCalls;
        }
      } else if (isRawF3AssistantJson(rawText)) {
        const parsedF3 = parseF3AssistantContent(rawText);
        if (parsedF3) {
          text = parsedF3.text;
        }
      }

      if (meta.zeroDeliveryGuard === true) {
        const reason =
          typeof meta.zeroDeliveryReason === 'string' && meta.zeroDeliveryReason.trim().length > 0
            ? meta.zeroDeliveryReason.trim()
            : null;
        text = formatZeroDeliveryGuardStub(entry.entryId, reason);
      }

      const completed = meta.aborted !== true && meta.outputTruncated !== true && meta.stopReason !== 'aborted';
      if (apiBoundary && completed) {
        restoreApiWorld(modelMessages, meta.apiWorld, apiBoundary);
        const memory = readApiMemory(meta.apiMemory, apiBoundary);
        if (memory) modelMessages.push(memory);
        const notices = asObj(meta.apiNotices);
        if (notices?.boundary === apiBoundary && Array.isArray(notices.texts)) {
          for (const content of notices.texts) {
            if (typeof content === 'string') modelMessages.push({ role: 'user', content, transient: true });
          }
        }
      }
      if (!text && toolCalls.length === 0) continue;
      const replay = completed && text === rawText && meta.zeroDeliveryGuard !== true && readAssistantReplay(meta.replay);
      modelMessages.push({
        role: 'assistant',
        content: text,
        ...(replay ? { replay } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      });
      continue;
    }

    if (entryKind === 'tool' || role === 'tool') {
      const callId = typeof meta.callId === 'string' ? meta.callId.trim() : '';
      const toolName = typeof meta.tool === 'string' ? meta.tool.trim() : '';
      if (!rawText && !callId) continue;
      modelMessages.push({
        role: 'tool',
        content: rawText,
        ...(callId ? { toolCallId: callId } : {}),
        ...(toolName ? { toolName } : {}),
      });
      continue;
    }

    const attachments = Array.isArray(meta.attachments)
      ? (meta.attachments as ModelMessage['attachments'])
      : undefined;
    if (!rawText && (!attachments || attachments.length === 0)) continue;
    modelMessages.push({
      role: 'user',
      content: rawText,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    });
  }

  return modelMessages;
}

// Preserve signed provider output separately from the visible assistant reply.
// Refer to text by length and tools by id so there is only one copy of tool input
// and a sanitized/dropped call can never be resurrected from replay metadata.
import { createHash } from 'node:crypto';
import type { PiApiName } from './pi-ai-loader.ts';
import type { ModelMessage, PiStreamResultMessage } from './provider-adapter.ts';

type ReplayPart =
  | { type: 'thinking'; thinking: string; thinkingSignature: string; redacted?: true }
  | { type: 'text'; length: number; textSignature?: string }
  | { type: 'toolCall'; id: string };

export interface AssistantReplay {
  scope: string;
  parts: ReplayPart[];
}

export function replayScope(api: PiApiName, model: string, endpoint: string): string {
  // Never persist the configured URL (it may include credentials).
  return createHash('sha256').update(JSON.stringify([api, model, endpoint])).digest('hex');
}

export function captureAssistantReplay(
  content: NonNullable<PiStreamResultMessage['content']>,
  scope: string,
): AssistantReplay | undefined {
  const parts: ReplayPart[] = [];
  let signed = false;
  for (const block of content) {
    if (block.type === 'thinking') {
      // pi-ai converts unsigned thinking into visible text on some routes.
      if (!block.thinkingSignature?.trim()) continue;
      parts.push({
        type: 'thinking', thinking: block.thinking ?? '', thinkingSignature: block.thinkingSignature,
        ...(block.redacted ? { redacted: true } : {}),
      });
      signed = true;
    } else if (block.type === 'text') {
      parts.push({ type: 'text', length: block.text?.length ?? 0,
        ...(block.textSignature ? { textSignature: block.textSignature } : {}) });
      signed ||= Boolean(block.textSignature);
    } else if (block.type === 'toolCall' && block.id && block.name) {
      parts.push({ type: 'toolCall', id: block.id });
      signed ||= Boolean(block.thoughtSignature);
    }
  }
  return signed ? { scope, parts } : undefined;
}

export function readAssistantReplay(value: unknown): AssistantReplay | undefined {
  const replay = value as AssistantReplay | undefined;
  if (!replay || typeof replay.scope !== 'string' || !Array.isArray(replay.parts)) return;
  for (const p of replay.parts) {
    if (!p) return;
    if (p.type === 'thinking') {
      if (typeof p.thinking !== 'string' || typeof p.thinkingSignature !== 'string' || !p.thinkingSignature.trim()) return;
    } else if (p.type === 'text') {
      if (!Number.isSafeInteger(p.length) || p.length < 0 ||
          (p.textSignature !== undefined && typeof p.textSignature !== 'string')) return;
    } else if (p.type !== 'toolCall' || typeof p.id !== 'string') return;
  }
  return replay;
}

export function piAssistantBlocks(message: ModelMessage, api: PiApiName, scope?: string): Record<string, unknown>[] {
  const calls = message.toolCalls ?? [];
  const replay = message.replay;
  const sameSource = replay && replay.scope === scope;
  const tools = calls.map(tc => ({
    type: 'toolCall', id: tc.callId, name: tc.tool, arguments: tc.args ?? {},
    ...((!replay || sameSource) && tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
  }));
  const plain = () => [...(message.content.trim() ? [{ type: 'text', text: message.content }] : []), ...tools];
  if (!sameSource) return plain();
  const blocks: Record<string, unknown>[] = [];
  let offset = 0, index = 0;
  for (const p of replay.parts) {
    if (p.type === 'text') {
      const text = message.content.slice(offset, offset + p.length);
      offset += p.length;
      blocks.push({ type: 'text', text, ...(p.textSignature ? { textSignature: p.textSignature } : {}) });
    } else if (p.type === 'toolCall') {
      const tool = tools[index++];
      if (tool?.id !== p.id) return plain();
      blocks.push(tool);
    } else {
      if (api === 'openai-responses') {
        // The Responses adapter parses this string and inserts it as an input item.
        try { if (JSON.parse(p.thinkingSignature)?.type !== 'reasoning') return plain(); }
        catch { return plain(); }
      }
      blocks.push({ type: 'thinking', thinking: p.thinking, thinkingSignature: p.thinkingSignature,
        ...(p.redacted === true ? { redacted: true } : {}) });
    }
  }
  return offset === message.content.length && index === tools.length ? blocks : plain();
}

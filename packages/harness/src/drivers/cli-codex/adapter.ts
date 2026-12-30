import type { RuntimeEventBody } from '../../contracts/records.ts';
import { parseCodexStreamLine } from './parser.ts';
import type { ParseCodexStreamLineOptions } from './args.ts';
import type { StreamJsonLineAdapter, StreamJsonParsedLine } from '../stream-json-session.ts';

interface CodexMessageSegment {
  readonly itemId: string;
  phase?: string;
  text: string;
  readonly toolEpoch: number;
}

export function createCodexStreamLineAdapter(opts: Pick<ParseCodexStreamLineOptions, 'contextWindow'> = {}): StreamJsonLineAdapter {
  let announcedSid: string | null = null;
  const streamedTextByItem = new Map<string, string>();
  const streamedReasoningByItem = new Map<string, string>();
  let messageSegments: CodexMessageSegment[] = [];
  const activeSegmentByItemId = new Map<string, CodexMessageSegment>();
  let toolEpoch = 0;

  const resetTurnTextState = (): void => {
    streamedTextByItem.clear();
    streamedReasoningByItem.clear();
    messageSegments = [];
    activeSegmentByItemId.clear();
    toolEpoch = 0;
  };

  const resolveFinalText = (): string | undefined => {
    const nonEmptySegments = messageSegments.filter((s) => s.text.trim().length > 0);
    if (nonEmptySegments.length === 0) {
      const rawNonEmpty = messageSegments.filter((s) => s.text.length > 0);
      return rawNonEmpty.length > 0 ? rawNonEmpty[rawNonEmpty.length - 1]!.text : undefined;
    }
    const finalAnswers = nonEmptySegments.filter((s) => s.phase === 'final_answer');
    if (finalAnswers.length > 0) {
      return finalAnswers[finalAnswers.length - 1]!.text;
    }
    const postTool = toolEpoch > 0 ? nonEmptySegments.filter((s) => s.toolEpoch === toolEpoch) : nonEmptySegments;
    const candidates = postTool.length > 0 ? postTool : nonEmptySegments;
    const nonCommentary = candidates.filter((s) => s.phase !== 'commentary');
    const preferred = nonCommentary.length > 0 ? nonCommentary : candidates;
    return preferred[preferred.length - 1]!.text;
  };

  const getOrCreateMessageSegment = (itemId: string, phase?: string): CodexMessageSegment => {
    let seg = activeSegmentByItemId.get(itemId);
    if (!seg) {
      seg = { itemId, ...(phase ? { phase } : {}), text: '', toolEpoch };
      messageSegments.push(seg);
      activeSegmentByItemId.set(itemId, seg);
    } else if (phase) {
      seg.phase = phase;
    }
    return seg;
  };

  const computeSuffix = (store: Map<string, string>, itemId: string, text: string, isDelta: boolean): string => {
    if (!text) return '';
    const prev = store.get(itemId) ?? '';
    if (isDelta) {
      store.set(itemId, prev + text);
      return text;
    }
    if (text.startsWith(prev)) {
      const suffix = text.slice(prev.length);
      store.set(itemId, text);
      return suffix;
    }
    // Non-prefix snapshot rewrite: never emit text.slice(prev.length), which produces duplicated/garbled deltas.
    return '';
  };

  return {
    parseLine(line: string, nowMs: number): StreamJsonParsedLine {
      const parsed = parseCodexStreamLine(line, { nowMs, contextWindow: opts.contextWindow, finalText: resolveFinalText() });
      const events: RuntimeEventBody[] = [];

      if (parsed.frameType === 'codex/turn.started') {
        resetTurnTextState();
      }

      const isAgentMessage = parsed.itemType === 'agent_message' || parsed.itemType === 'message';
      if (isAgentMessage && parsed.itemId && parsed.itemMessagePhase) {
        getOrCreateMessageSegment(parsed.itemId, parsed.itemMessagePhase);
      }

      for (const ev of parsed.events) {
        if (ev.type === 'session_opened') {
          if (announcedSid === ev.externalSessionId && !ev.resumed) continue;
          announcedSid = ev.externalSessionId;
          events.push(ev);
          continue;
        }
        if (ev.type === 'tool_started' || ev.type === 'tool_ended') {
          toolEpoch += 1;
          events.push(ev);
          continue;
        }
        if (ev.type === 'text_delta' && parsed.itemId && isAgentMessage) {
          const suffix = computeSuffix(streamedTextByItem, parsed.itemId, ev.text, Boolean(parsed.itemIsDelta));
          const seg = getOrCreateMessageSegment(parsed.itemId, parsed.itemMessagePhase);
          seg.text = parsed.itemIsDelta ? (streamedTextByItem.get(parsed.itemId) ?? `${seg.text}${ev.text}`) : ev.text;
          if (suffix) events.push({ ...ev, text: suffix });
          continue;
        }
        if (ev.type === 'thinking_delta' && parsed.itemId && parsed.itemType === 'reasoning') {
          const suffix = computeSuffix(streamedReasoningByItem, parsed.itemId, ev.text, Boolean(parsed.itemIsDelta));
          if (suffix) events.push({ ...ev, text: suffix });
          continue;
        }
        events.push(ev);
      }

      if (parsed.itemPhase === 'completed' && parsed.itemId) {
        if (isAgentMessage) {
          if (parsed.itemText !== undefined && parsed.itemText.length > 0) {
            const seg = getOrCreateMessageSegment(parsed.itemId, parsed.itemMessagePhase);
            if (!seg.text) seg.text = parsed.itemText;
          }
          streamedTextByItem.delete(parsed.itemId);
          activeSegmentByItemId.delete(parsed.itemId);
        } else if (parsed.itemType === 'reasoning') {
          streamedReasoningByItem.delete(parsed.itemId);
        }
      }

      if (parsed.frameType === 'codex/turn.completed') {
        resetTurnTextState();
      }

      return { ...parsed, events };
    },
  };
}

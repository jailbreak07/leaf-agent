// Stream line adapter for declarative CLI template drivers (text, Codex, Claude, OpenCode, and generic JSONL).

import type { RuntimeEventBody } from '../../contracts/records.ts';
import {
  normalizeAgyUsage,
  normalizeToolInput,
  normalizeToolOutput,
  parseAgyStreamLine,
} from '../agy-stream-json.ts';
import { createClaudeStreamLineAdapter } from '../cli-claude.ts';
import { createCodexStreamLineAdapter } from '../cli-codex.ts';
import {
  asJsonObject as asObj,
  classifyStreamJsonWireError,
  nonEmptyString as nonEmpty,
  type StreamJsonLineAdapter,
  type StreamJsonParsedLine,
} from '../stream-json-session.ts';
import type { CliOutputFormat } from './spec-and-args.ts';

export function createCliTemplateLineAdapter(provider: string, outputFormat: CliOutputFormat): StreamJsonLineAdapter {
  if (outputFormat === 'text') {
    return {
      inputMode: 'text',
      parseLine(chunk: string): StreamJsonParsedLine {
        return {
          frameType: 'cli/text',
          native: chunk,
          events: chunk.length > 0 ? [{ type: 'text_delta', text: chunk }] : [],
        };
      },
    };
  }
  const codexAdapter = provider === 'codex' ? createCodexStreamLineAdapter() : null;
  const claudeAdapter = provider === 'claude' ? createClaudeStreamLineAdapter() : null;
  let announcedSid: string | null = null;
  const seenOpenCodeToolStarts = new Set<string>();

  const parseOpenCodeEnvelope = (obj: Record<string, unknown>, nowMs: number): StreamJsonParsedLine | null => {
    const part = asObj(obj.part);
    const kind = typeof obj.type === 'string' ? obj.type : '';
    const isOpenCodeShape =
      part !== null ||
      typeof obj.sessionID === 'string' ||
      kind === 'step_start' ||
      kind === 'step_finish';
    if (!isOpenCodeShape) return null;

    const events: RuntimeEventBody[] = [];
    const sid = nonEmpty(obj.sessionID) ?? nonEmpty(obj.session_id) ?? nonEmpty(obj.sessionId) ?? undefined;
    if (sid && announcedSid !== sid) {
      announcedSid = sid;
      events.push({ type: 'session_opened', externalSessionId: sid, resumed: false });
    }

    if (kind === 'step_start') {
      return {
        frameType: 'opencode/step_start',
        native: obj,
        events,
        sessionReady: true,
        ...(sid ? { externalSessionId: sid } : {}),
      };
    }
    if (kind === 'text' && part) {
      const txt = typeof part.text === 'string' ? part.text : '';
      if (txt.length > 0) events.push({ type: 'text_delta', text: txt });
      return { frameType: 'opencode/text', native: obj, events, ...(sid ? { externalSessionId: sid } : {}) };
    }
    if ((kind === 'reasoning' || kind === 'thinking') && part) {
      const txt = typeof part.text === 'string' ? part.text : '';
      if (txt.length > 0) events.push({ type: 'thinking_delta', text: txt });
      return { frameType: 'opencode/reasoning', native: obj, events, ...(sid ? { externalSessionId: sid } : {}) };
    }
    if ((kind === 'tool_use' || kind === 'tool') && part) {
      const callId = nonEmpty(part.callID) ?? nonEmpty(part.callId) ?? nonEmpty(part.id) ?? 'tool:0';
      const toolName = nonEmpty(part.tool) ?? nonEmpty(part.name) ?? 'tool';
      const stateObj = asObj(part.state);
      const status = typeof stateObj?.status === 'string' ? stateObj.status.trim().toLowerCase() : '';
      const rawInput = stateObj?.input ?? part.input;
      const normInput = normalizeToolInput(rawInput, toolName);
      if (status === 'completed' || status === 'error' || status === 'failed') {
        if (!seenOpenCodeToolStarts.has(callId)) {
          seenOpenCodeToolStarts.add(callId);
          events.push({
            type: 'tool_started',
            callId,
            toolName,
            ...(normInput ? { input: normInput } : {}),
          });
        }
        const isError = status === 'error' || status === 'failed';
        const rawOut = isError
          ? (stateObj?.error ?? stateObj?.output ?? part.output ?? '')
          : (stateObj?.output ?? part.output ?? '');
        const meta = asObj(stateObj?.metadata);
        const normOut = normalizeToolOutput(rawOut, isError);
        const exitCode = typeof meta?.exit === 'number' ? meta.exit : normOut.exitCode;
        events.push({
          type: 'tool_ended',
          callId,
          toolName,
          output: exitCode !== undefined ? { ...normOut, exitCode } : normOut,
        });
      } else if (!seenOpenCodeToolStarts.has(callId)) {
        seenOpenCodeToolStarts.add(callId);
        events.push({
          type: 'tool_started',
          callId,
          toolName,
          ...(normInput ? { input: normInput } : {}),
        });
      } else if (normInput) {
        events.push({ type: 'tool_updated', callId, input: normInput });
      }
      return { frameType: 'opencode/tool_use', native: obj, events, ...(sid ? { externalSessionId: sid } : {}) };
    }
    if (kind === 'step_finish' && part) {
      const tokens = asObj(part.tokens);
      const cache = asObj(tokens?.cache);
      if (tokens || typeof part.cost === 'number') {
        const usage = normalizeAgyUsage(
          tokens
            ? {
                input_tokens: tokens.input,
                output_tokens: tokens.output,
                thinking_tokens: tokens.reasoning,
                cache_read_tokens: cache?.read,
                cache_write_tokens: cache?.write,
              }
            : {},
          part.cost,
          { usageKind: 'step' },
        );
        if (usage) {
          events.push({
            type: 'usage_updated',
            usage,
            usageKind: 'step',
            ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
          });
        }
      }
      return { frameType: 'opencode/step_finish', native: obj, events, ...(sid ? { externalSessionId: sid } : {}) };
    }
    if (kind === 'error') {
      const failure = classifyStreamJsonWireError(obj, nowMs, { includeErrorsArray: true });
      events.push({
        type: 'turn_ended',
        outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed',
        failure,
      });
      return {
        frameType: 'opencode/error',
        native: obj,
        events,
        failure,
        ...(sid ? { externalSessionId: sid } : {}),
      };
    }
    // Unrecognized OpenCode frame type: return only session_opened (if any) without forging text/business output.
    return { frameType: kind ? `opencode/${kind}` : 'opencode/json', native: obj, events, ...(sid ? { externalSessionId: sid } : {}) };
  };

  return {
    parseLine(line: string, nowMs: number): StreamJsonParsedLine {
      const parsed = codexAdapter ? codexAdapter.parseLine(line, nowMs) : claudeAdapter ? claudeAdapter.parseLine(line, nowMs) : parseAgyStreamLine(line, { nowMs });
      const obj = parsed.native && typeof parsed.native === 'object' && !Array.isArray(parsed.native) ? (parsed.native as Record<string, unknown>) : null;
      if (!codexAdapter && !claudeAdapter && obj) {
        const openCodeParsed = parseOpenCodeEnvelope(obj, nowMs);
        if (openCodeParsed) return openCodeParsed;
      }
      if (obj?.type === 'artifact' && typeof obj.path === 'string') {
        return {
          frameType: 'cli/artifact', native: obj,
          events: [{ type: 'artifact_produced', artifact: { id: obj.path, kind: 'file', path: obj.path, ...(typeof obj.mimeType === 'string' ? { mimeType: obj.mimeType } : {}), ...(typeof obj.summary === 'string' ? { summary: obj.summary } : {}) } }],
        };
      }
      if ((codexAdapter || claudeAdapter) && parsed.events.length === 0 && obj && (obj.type === 'text' || obj.type === 'tool_use' || obj.type === 'final_text')) {
        return parseAgyStreamLine(line, { nowMs });
      }
      if (!codexAdapter && !claudeAdapter && obj && (obj.type === 'agent_message' || obj.type === 'message')) {
        const role = typeof obj.role === 'string' ? obj.role.toLowerCase() : '';
        if (role === 'user' || role === 'system') return { frameType: 'cli/ignored', native: obj, events: [] };
        const txt = typeof obj.text === 'string' ? obj.text : typeof obj.content === 'string' ? obj.content : Array.isArray(obj.content) ? obj.content.map((b) => (b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text' && typeof (b as Record<string, unknown>).text === 'string' ? ((b as Record<string, unknown>).text as string) : '')).join('') : '';
        return { frameType: 'cli/message', native: obj, events: txt ? [{ type: 'text_delta', text: txt }] : [] };
      }
      return parsed;
    },
  };
}

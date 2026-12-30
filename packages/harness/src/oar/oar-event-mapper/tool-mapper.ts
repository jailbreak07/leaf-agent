// Stateful per-session OAR tool call lifecycle mapper with bounded scrubbed I/O and file artifacts.
// Zero top-level await.

import { redactSecrets, redactValue } from '../../contracts/failure.ts';
import {
  makeToolCallKey,
  type ArtifactRef,
  type NormalizedToolInput,
  type RuntimeEventBody,
} from '../../contracts/records.ts';
import {
  AGY_TOOL_INPUT_MAX_BYTES,
  AGY_TOOL_OUTPUT_MAX_BYTES,
  capAgyToolOutputText,
  capOversizedValue,
  normalizeToolInput,
  sliceUtf8Prefix,
} from '../../drivers/agy-stream-json.ts';
import { asObj, type SecretScrubber } from './scrubber.ts';

export interface OarToolMapContext {
  readonly agentPath: readonly string[];
  readonly native: unknown;
}

export interface OarToolMapper {
  mapToolStarted(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null;
  mapToolInput(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null;
  mapToolInputDelta(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null;
  mapToolProgress(ev: Record<string, unknown>): RuntimeEventBody | null;
  mapToolEnded(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null;
  onRootExited(): void;
  clear(): void;
}

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveNativeToolName(native: unknown): string | undefined {
  const root = asObj(native);
  const update = asObj(root?.update);
  for (const src of [update, root]) {
    if (!src) continue;
    const found =
      trimNonEmpty(src.name) ??
      trimNonEmpty(src.toolName) ??
      trimNonEmpty(src.title) ??
      trimNonEmpty(src.kind);
    if (found) return found;
  }
  return undefined;
}

function resolveNativeToolInput(native: unknown): unknown {
  const update = asObj(asObj(native)?.update);
  return update && update.rawInput !== undefined ? update.rawInput : undefined;
}

function extractToolOutputTextBounded(content: unknown, maxBytes = AGY_TOOL_OUTPUT_MAX_BYTES): string | undefined {
  if (typeof content === 'string') {
    return capAgyToolOutputText(content, maxBytes);
  }
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  let totalBytes = 0;
  let sawAny = false;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    if (p.type === 'text' && typeof p.text === 'string') {
      sawAny = true;
      const chunkBytes = Buffer.byteLength(p.text, 'utf8');
      totalBytes += (texts.length > 0 ? 1 : 0) + chunkBytes;
      if (Buffer.byteLength(texts.join('\n'), 'utf8') <= maxBytes) {
        texts.push(chunkBytes > maxBytes ? sliceUtf8Prefix(p.text, maxBytes) : p.text);
      }
    }
  }
  if (!sawAny) return undefined;
  const joined = texts.join('\n');
  if (totalBytes <= maxBytes && Buffer.byteLength(joined, 'utf8') <= maxBytes) {
    return joined;
  }
  const formatMarker = (omitted: number) => `\n…[truncated: ${omitted} of ${totalBytes} bytes omitted]`;
  const worstMarkerBytes = Buffer.byteLength(formatMarker(totalBytes), 'utf8');
  if (worstMarkerBytes > maxBytes) return sliceUtf8Prefix(joined, maxBytes);
  const prefix = sliceUtf8Prefix(joined, maxBytes - worstMarkerBytes);
  const omittedBytes = Math.max(0, totalBytes - Buffer.byteLength(prefix, 'utf8'));
  return `${prefix}${formatMarker(omittedBytes)}`;
}

function extractFileChangeArtifacts(fileChanges: unknown): ArtifactRef[] | undefined {
  if (!Array.isArray(fileChanges) || fileChanges.length === 0) return undefined;
  const out: ArtifactRef[] = [];
  for (const entry of fileChanges) {
    if (!entry || typeof entry !== 'object') continue;
    const fc = entry as Record<string, unknown>;
    if (typeof fc.path !== 'string' || !fc.path) continue;
    out.push({
      id: `file-change:${fc.path}`,
      kind: 'file',
      path: fc.path,
      metadata: {
        changeKind: typeof fc.kind === 'string' ? fc.kind : 'unknown',
        ...(typeof fc.moveTo === 'string' ? { moveTo: fc.moveTo } : {}),
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

export function createOarToolMapper(deps: { readonly scrubber?: SecretScrubber }): OarToolMapper {
  const toolNameByCallKey = new Map<string, string>();
  const toolInputDeltaByCallKey = new Map<string, { raw: string; bytes: number; totalBytes: number; truncated: boolean }>();

  const scrub = <T>(val: T): T => (deps.scrubber ? deps.scrubber.redact(val) : val);
  const scrubText = (s: string): string => (deps.scrubber ? deps.scrubber.redactText(s) : redactSecrets(s));

  const buildBoundedScrubbedToolInput = (rawInput: unknown, toolName?: string): NormalizedToolInput => {
    const capped = capOversizedValue(rawInput, AGY_TOOL_INPUT_MAX_BYTES, false);
    if (typeof capped === 'string') {
      const trimmed = capped.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = asObj(JSON.parse(trimmed));
          if (parsed) {
            const scrubbedObj = deps.scrubber ? deps.scrubber.redact(parsed) : (redactValue(parsed) as Record<string, unknown>);
            return normalizeToolInput(scrubbedObj, toolName) ?? { raw: scrubbedObj };
          }
        } catch {
          // Incomplete or non-JSON string: fall through to bounded text scrubbing.
        }
      }
      const scrubbedText = scrubText(capped);
      return normalizeToolInput(scrubbedText, toolName) ?? { raw: scrubbedText };
    }
    const scrubbed = scrub(capped);
    return normalizeToolInput(scrubbed, toolName) ?? { raw: scrubbed };
  };

  const appendToolInputDelta = (key: string, delta: string): string => {
    let state = toolInputDeltaByCallKey.get(key);
    if (!state) {
      state = { raw: '', bytes: 0, totalBytes: 0, truncated: false };
      toolInputDeltaByCallKey.set(key, state);
    }
    const deltaBytes = Buffer.byteLength(delta, 'utf8');
    state.totalBytes += deltaBytes;
    if (!state.truncated && deltaBytes > 0) {
      const remaining = AGY_TOOL_INPUT_MAX_BYTES - state.bytes;
      if (deltaBytes <= remaining) {
        state.raw += delta;
        state.bytes += deltaBytes;
      } else {
        if (remaining > 0) {
          const slice = sliceUtf8Prefix(delta, remaining);
          state.raw += slice;
          state.bytes += Buffer.byteLength(slice, 'utf8');
        }
        state.truncated = true;
      }
    }
    if (!state.truncated) return state.raw;
    const omitted = Math.max(0, state.totalBytes - state.bytes);
    return `${state.raw}\n…[truncated: ${omitted} of ${state.totalBytes} bytes omitted]`;
  };

  return {
    onRootExited(): void {
      toolInputDeltaByCallKey.clear();
    },
    clear(): void {
      toolNameByCallKey.clear();
      toolInputDeltaByCallKey.clear();
    },
    mapToolStarted(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null {
      const callId = trimNonEmpty(ev.callId) ?? '';
      if (!callId) return null;
      const server = trimNonEmpty(ev.server);
      const rawToolName = trimNonEmpty(ev.toolName);
      const tool = trimNonEmpty(ev.tool);
      const toolName =
        server && rawToolName
          ? `${server}/${rawToolName}`
          : (tool ?? rawToolName ?? resolveNativeToolName(ctx.native) ?? 'tool');
      const key = makeToolCallKey(ctx.agentPath, callId);
      toolNameByCallKey.set(key, toolName);
      toolInputDeltaByCallKey.delete(key);
      const rawInput = ev.input !== undefined ? ev.input : resolveNativeToolInput(ctx.native);
      if (typeof rawInput === 'string' && rawInput.length > 0) {
        appendToolInputDelta(key, rawInput);
      }
      return {
        type: 'tool_started',
        callId,
        toolName,
        ...(rawInput !== undefined ? { input: buildBoundedScrubbedToolInput(rawInput, toolName) } : {}),
      };
    },
    mapToolInput(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null {
      const callId = trimNonEmpty(ev.callId);
      if (!callId) return null;
      const key = makeToolCallKey(ctx.agentPath, callId);
      toolInputDeltaByCallKey.delete(key);
      const existingName = toolNameByCallKey.get(key);
      if (!existingName || existingName === 'tool') {
        const nativeName = resolveNativeToolName(ctx.native);
        if (nativeName) toolNameByCallKey.set(key, nativeName);
      }
      return {
        type: 'tool_updated',
        callId,
        input: buildBoundedScrubbedToolInput(ev.input, toolNameByCallKey.get(key)),
      };
    },
    mapToolInputDelta(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null {
      const callId = trimNonEmpty(ev.callId);
      if (!callId || typeof ev.delta !== 'string') return null;
      const key = makeToolCallKey(ctx.agentPath, callId);
      const assembled = appendToolInputDelta(key, ev.delta);
      return {
        type: 'tool_updated',
        callId,
        input: buildBoundedScrubbedToolInput(assembled, toolNameByCallKey.get(key)),
      };
    },
    mapToolProgress(ev: Record<string, unknown>): RuntimeEventBody | null {
      const callId = trimNonEmpty(ev.callId);
      if (!callId) return null;
      const rawProgress =
        typeof ev.output === 'string'
          ? ev.output
          : typeof ev.outputDelta === 'string'
            ? ev.outputDelta
            : extractToolOutputTextBounded(ev.content, AGY_TOOL_OUTPUT_MAX_BYTES);
      const progress =
        rawProgress !== undefined
          ? scrubText(capAgyToolOutputText(rawProgress, AGY_TOOL_OUTPUT_MAX_BYTES))
          : undefined;
      return progress !== undefined ? { type: 'tool_updated', callId, progress } : null;
    },
    mapToolEnded(ev: Record<string, unknown>, ctx: OarToolMapContext): RuntimeEventBody | null {
      const callId = trimNonEmpty(ev.callId);
      if (!callId) return null;
      const key = makeToolCallKey(ctx.agentPath, callId);
      const toolName =
        toolNameByCallKey.get(key) ??
        trimNonEmpty(ev.toolName) ??
        trimNonEmpty(ev.tool) ??
        resolveNativeToolName(ctx.native);
      toolNameByCallKey.delete(key);
      toolInputDeltaByCallKey.delete(key);
      const stdout = extractToolOutputTextBounded(ev.content, AGY_TOOL_OUTPUT_MAX_BYTES);
      const exitCode = typeof ev.exitCode === 'number' ? ev.exitCode : undefined;
      const isError =
        ev.result === 'failed' || Boolean(ev.isError) || (typeof exitCode === 'number' && exitCode !== 0);
      const artifacts = extractFileChangeArtifacts(ev.fileChanges);
      const cappedRawOutput = capOversizedValue(ev.content ?? ev.output ?? null, AGY_TOOL_OUTPUT_MAX_BYTES, true);
      return {
        type: 'tool_ended',
        callId,
        ...(toolName ? { toolName } : {}),
        output: {
          raw: typeof cappedRawOutput === 'string' ? scrubText(cappedRawOutput) : scrub(cappedRawOutput),
          ...(stdout !== undefined ? { stdout: scrubText(stdout) } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          isError,
          ...(artifacts ? { artifacts } : {}),
        },
      };
    },
  };
}

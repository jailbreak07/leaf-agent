import { isManagedNonConfigFailureKind, isRetryableFailure, redactSecrets, type ClassifiedFailure, type HarnessFailureKind } from '../../contracts/failure.ts';
import type { NormalizedToolInput, NormalizedToolOutput, RuntimeEventBody } from '../../contracts/records.ts';
import { AGY_TOOL_OUTPUT_MAX_BYTES, capAgyToolOutputText, capWireValue, normalizeAgyUsage, sliceUtf8Prefix } from '../agy-stream-json.ts';
import { asJsonObject as asObj, classifyStreamJsonWireError, nonEmptyString as nonEmpty, nonNegativeNumber as nonNegNum, parseStreamJsonObjectLine, stripModelPrefixes, type StreamJsonParsedLine } from '../stream-json-session.ts';
import { type ParseCodexStreamLineOptions, type CodexParsedLineResult, normalizeCodexModelName } from './args.ts';
const RECONNECTING_RE = /^reconnecting\b/i;
const RECONNECT_ATTEMPT_RE = /^reconnecting\b[^\d]*(\d+)(?:\s*\/\s*\d+)?/i;
const NON_ASSISTANT_BLOCK_TYPES = new Set<string>(['reasoning', 'reasoning_text', 'thinking', 'thought', 'summary_text', 'redacted_thinking', 'tool_use', 'tool_call', 'function_call']);

export function extractItemText(item: Record<string, unknown>, kind: 'message' | 'reasoning'): { text: string; isDelta: boolean } {
  if (typeof item.text === 'string') return { text: item.text, isDelta: false };
  if (typeof item.delta === 'string') return { text: item.delta, isDelta: true };
  if (typeof item.content === 'string') return { text: item.content, isDelta: false };
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const block of item.content) {
      const b = asObj(block);
      if (!b || typeof b.text !== 'string') continue;
      if (kind === 'message') {
        const bt = typeof b.type === 'string' ? b.type.trim().toLowerCase() : '';
        if (bt && NON_ASSISTANT_BLOCK_TYPES.has(bt)) continue;
      }
      parts.push(b.text);
    }
    if (parts.length > 0) return { text: parts.join(''), isDelta: false };
  }
  if (kind === 'reasoning') {
    if (typeof item.summary === 'string') return { text: item.summary, isDelta: false };
    if (Array.isArray(item.summary)) {
      const parts: string[] = [];
      for (const s of item.summary) {
        if (typeof s === 'string') parts.push(s);
        else {
          const b = asObj(s);
          if (b && typeof b.text === 'string') parts.push(b.text);
        }
      }
      if (parts.length > 0) return { text: parts.join('\n'), isDelta: false };
    }
  }
  return { text: '', isDelta: false };
}

export function mapCodexErrorCodeToKind(code: string): { kind?: HarnessFailureKind; httpStatus?: number } {
  switch (code) {
    case 'contextWindowExceeded':
      return { kind: 'context_length' };
    case 'usageLimitExceeded':
      return { kind: 'quota' };
    case 'rateLimitExceeded':
      return { kind: 'rate_limited', httpStatus: 429 };
    case 'serverOverloaded':
    case 'policyCapacityUnavailable':
    case 'flexUnavailable':
    case 'responseTooManyFailedAttempts':
      return { kind: 'overloaded' };
    case 'httpConnectionFailed':
    case 'responseStreamConnectionFailed':
    case 'responseStreamDisconnected':
      return { kind: 'provider' };
    case 'modelNotFound':
      return { kind: 'model_unavailable', httpStatus: 404 };
    case 'unauthorized':
      return { kind: 'auth', httpStatus: 401 };
    case 'apiKeySpendLimitExceeded':
    case 'projectSpendLimitExceeded':
    case 'organizationSpendLimitExceeded':
    case 'gatewaySpendLimitExceeded':
    case 'sessionBudgetExceeded':
      return { kind: 'billing' };
    case 'internalServerError':
      return { kind: 'provider', httpStatus: 500 };
    default:
      return {};
  }
}

export function extractCodexErrorInfo(
  obj: Record<string, unknown>,
  nested: Record<string, unknown> | null,
): { kind?: HarnessFailureKind; code?: string; httpStatus?: number; additionalDetails?: string; timing?: Record<string, unknown> } {
  const additionalDetails =
    nonEmpty(obj.additionalDetails) ??
    nonEmpty(obj.additional_details) ??
    nonEmpty(nested?.additionalDetails) ??
    nonEmpty(nested?.additional_details) ??
    undefined;
  const data = asObj(nested?.data) ?? asObj(obj.data);
  const rawInfo =
    obj.codexErrorInfo ?? obj.codex_error_info ?? nested?.codexErrorInfo ?? nested?.codex_error_info ??
    data?.codexErrorInfo ?? data?.codex_error_info;
  if (typeof rawInfo === 'string' && rawInfo.trim()) {
    const code = rawInfo.trim();
    const mapped = mapCodexErrorCodeToKind(code);
    return {
      code,
      ...(mapped.kind ? { kind: mapped.kind } : {}),
      ...(mapped.httpStatus !== undefined ? { httpStatus: mapped.httpStatus } : {}),
      ...(additionalDetails ? { additionalDetails } : {}),
    };
  }
  const infoObj = asObj(rawInfo);
  if (infoObj) {
    for (const [variant, rawVal] of Object.entries(infoObj)) {
      const inner = asObj(rawVal);
      const httpStatus = nonNegNum(inner?.httpStatusCode ?? inner?.http_status_code);
      const mapped = mapCodexErrorCodeToKind(variant);
      const effectiveHttpStatus = httpStatus ?? mapped.httpStatus;
      return {
        code: variant,
        timing: inner ?? infoObj,
        ...(mapped.kind ? { kind: mapped.kind } : {}),
        ...(effectiveHttpStatus !== undefined ? { httpStatus: effectiveHttpStatus } : {}),
        ...(additionalDetails ? { additionalDetails } : {}),
      };
    }
  }
  return additionalDetails ? { additionalDetails } : {};
}

export function classifyCodexError(
  obj: Record<string, unknown>,
  nowMs: number,
  fallbackMsg?: string,
  inferredHttpStatus?: number,
): ClassifiedFailure {
  const nested = asObj(obj.error);
  const info = extractCodexErrorInfo(obj, nested);
  const effectiveStatus = inferredHttpStatus ?? info.httpStatus;

  // Include additionalDetails BEFORE wire classification so reset delays, auth, account_fatal,
  // and session_lost heuristics evaluate the full diagnostic text, and redactSecrets covers the
  // entire combined message (never re-append unredacted additionalDetails after redaction).
  let wireObj = obj;
  let effectiveFallbackMsg = fallbackMsg;
  let detailsIncludedInWireMsg = false;
  if (info.additionalDetails) {
    const details = info.additionalDetails;
    if (typeof obj.message === 'string' && obj.message.trim()) {
      if (!obj.message.includes(details)) {
        wireObj = { ...obj, message: `${obj.message.trim()} (${details})` };
      }
      detailsIncludedInWireMsg = true;
    } else if (typeof obj.error === 'string' && obj.error.trim()) {
      if (!obj.error.includes(details)) {
        wireObj = { ...obj, error: `${obj.error.trim()} (${details})` };
      }
      detailsIncludedInWireMsg = true;
    } else if (nested && typeof nested.message === 'string' && nested.message.trim()) {
      if (!nested.message.includes(details)) {
        wireObj = { ...obj, error: { ...nested, message: `${nested.message.trim()} (${details})` } };
      }
      detailsIncludedInWireMsg = true;
    } else if (effectiveFallbackMsg && effectiveFallbackMsg.trim()) {
      if (!effectiveFallbackMsg.includes(details)) {
        effectiveFallbackMsg = `${effectiveFallbackMsg.trim()} (${details})`;
      }
      detailsIncludedInWireMsg = true;
    } else {
      effectiveFallbackMsg = details;
      detailsIncludedInWireMsg = true;
    }
  }

  let base = classifyStreamJsonWireError(wireObj, nowMs, {
    fallbackMsg: effectiveFallbackMsg,
    fallbackHttpStatus: effectiveStatus,
    fallbackCode: info.code,
    timing: info.timing,
  });
  const lockedFatal = base.kind === 'account_fatal' && base.explicitAccountFatal === true;
  const canOverrideBase =
    !lockedFatal &&
    base.kind !== 'session_lost' &&
    base.kind !== 'cwd_mismatch' &&
    base.kind !== 'session_poisoned' &&
    base.kind !== 'cancelled' &&
    (base.kind === 'unknown' ||
      base.kind === 'runtime_exited' ||
      base.kind === 'provider' ||
      (info.kind !== 'provider' && (base.kind === 'account_fatal' || base.kind === 'auth')));
  if (info.kind && canOverrideBase) {
    const stripInvalidRequest = isManagedNonConfigFailureKind(info.kind);
    const {
      invalidRequest: prevInvalidRequest,
      explicitAccountFatal: _prevExplicitFatal,
      ...restBase
    } = base;
    base = {
      ...restBase,
      kind: info.kind,
      retryable: isRetryableFailure(info.kind),
      ...(!stripInvalidRequest && prevInvalidRequest ? { invalidRequest: true } : {}),
      ...(info.code && !base.code ? { code: info.code } : {}),
      ...(info.httpStatus !== undefined && base.httpStatus === undefined ? { httpStatus: info.httpStatus } : {}),
    };
  } else if (isManagedNonConfigFailureKind(base.kind) && base.invalidRequest) {
    const { invalidRequest: _ignoredInvalid, ...restBase } = base;
    base = restBase;
  }
  if (info.additionalDetails && !detailsIncludedInWireMsg) {
    const redactedDetails = redactSecrets(info.additionalDetails).trim();
    if (redactedDetails && !base.message.includes(redactedDetails)) {
      return { ...base, message: redactSecrets(`${base.message} (${redactedDetails})`) };
    }
  }
  return base;
}

export function formatFileChanges(item: Record<string, unknown>): { filePath?: string; summary?: string } {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  const paths: string[] = [];
  for (const c of changes) {
    const rec = asObj(c);
    const p = nonEmpty(rec?.path) ?? nonEmpty(rec?.file_path);
    if (p) paths.push(rec?.kind ? `${String(rec.kind)}:${p}` : p);
  }
  const rawPath = nonEmpty(asObj(changes[0])?.path) ?? nonEmpty(item.path);
  const firstPath = rawPath ? capAgyToolOutputText(rawPath) : undefined;
  const summary = paths.length > 0 ? sliceUtf8Prefix(paths.join(', '), 160) : firstPath;
  return { ...(firstPath ? { filePath: firstPath } : {}), ...(summary ? { summary } : {}) };
}

export function formatOutputText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return capAgyToolOutputText(raw, AGY_TOOL_OUTPUT_MAX_BYTES);
  if (Array.isArray(raw)) {
    const joined = raw
      .map((b) => (typeof b === 'string' ? b : asObj(b)?.text && typeof asObj(b)?.text === 'string' ? String(asObj(b)!.text) : ''))
      .filter(Boolean)
      .join('\n');
    if (joined) return capAgyToolOutputText(joined, AGY_TOOL_OUTPUT_MAX_BYTES);
  }
  const rec = asObj(raw);
  if (rec) {
    const direct =
      typeof rec.aggregated_output === 'string' ? rec.aggregated_output
        : typeof rec.stdout === 'string' ? rec.stdout
          : typeof rec.output === 'string' ? rec.output
            : typeof rec.text === 'string' ? rec.text
              : typeof rec.content === 'string' ? rec.content : undefined;
    if (direct !== undefined) return capAgyToolOutputText(direct, AGY_TOOL_OUTPUT_MAX_BYTES);
    if (Array.isArray(rec.content)) {
      const joined = rec.content.map((b) => (asObj(b)?.text && typeof asObj(b)?.text === 'string' ? String(asObj(b)!.text) : '')).filter(Boolean).join('\n');
      if (joined) return capAgyToolOutputText(joined, AGY_TOOL_OUTPUT_MAX_BYTES);
    }
  }
  if (raw !== undefined && raw !== null) {
    try { return capAgyToolOutputText(JSON.stringify(raw), AGY_TOOL_OUTPUT_MAX_BYTES); } catch { /* ignore */ }
  }
  return undefined;
}

/** Pure NDJSON line parser normalizing `codex exec --json` frames into RuntimeEventBody[]. */
export function parseCodexStreamLine(line: string, opts: ParseCodexStreamLineOptions = {}): CodexParsedLineResult {
  const nowMs = opts.nowMs ?? Date.now();
  const decoded = parseStreamJsonObjectLine(line, 'codex');
  if (!decoded.ok) return decoded.result;
  const obj = decoded.obj;

  const kind = typeof obj.type === 'string' ? obj.type : '';
  const events: RuntimeEventBody[] = [];

  if (kind === 'thread.started') {
    const tid = nonEmpty(obj.thread_id) ?? nonEmpty(obj.threadId) ?? nonEmpty(obj.session_id) ?? undefined;
    if (tid) events.push({ type: 'session_opened', externalSessionId: tid, resumed: Boolean(obj.resumed) });
    return { frameType: 'codex/thread.started', native: obj, events, sessionReady: true, ...(tid ? { externalSessionId: tid } : {}) };
  }

  if (kind === 'turn.started') {
    return { frameType: 'codex/turn.started', native: obj, events, promptAccepted: true };
  }

  if (kind === 'item.started' || kind === 'item.updated' || kind === 'item.completed') {
    const phase = kind === 'item.started' ? 'started' : kind === 'item.updated' ? 'updated' : 'completed';
    const item = asObj(obj.item);
    if (!item) return { frameType: `codex/${kind}`, native: obj, events, itemPhase: phase };
    const itemType = nonEmpty(item.type) ?? 'unknown';
    const itemId = nonEmpty(item.id) ?? `${itemType}:0`;

    if (itemType === 'agent_message' || itemType === 'message') {
      const role = nonEmpty(item.role)?.toLowerCase();
      if (role === 'user' || role === 'system') {
        return { frameType: `codex/${kind}:${itemType}`, native: obj, events, itemId, itemType, itemPhase: phase };
      }
      const itemMessagePhase = nonEmpty(item.phase)?.toLowerCase() ?? undefined;
      const { text, isDelta } = extractItemText(item, 'message');
      if (text) events.push({ type: 'text_delta', text });
      return {
        frameType: `codex/${kind}:${itemType}`,
        native: obj,
        events,
        itemId,
        itemType,
        itemPhase: phase,
        ...(itemMessagePhase ? { itemMessagePhase } : {}),
        itemText: text,
        itemIsDelta: isDelta,
      };
    }

    if (itemType === 'reasoning') {
      const { text, isDelta } = extractItemText(item, 'reasoning');
      if (text) events.push({ type: 'thinking_delta', text });
      return { frameType: `codex/${kind}:reasoning`, native: obj, events, itemId, itemType, itemPhase: phase, itemText: text, itemIsDelta: isDelta };
    }

    if (itemType === 'command_execution') {
      const cmd = nonEmpty(item.command) ?? (Array.isArray(item.command) ? item.command.map(String).join(' ') : undefined);
      if (phase === 'started') {
        const input: NormalizedToolInput = { raw: capWireValue(item), ...(cmd ? { command: capAgyToolOutputText(cmd), summary: sliceUtf8Prefix(cmd, 160) } : {}) };
        events.push({ type: 'tool_started', callId: itemId, toolName: 'bash', writing: true, input });
      } else if (phase === 'completed') {
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : typeof item.exitCode === 'number' ? item.exitCode : undefined;
        const stdout = typeof item.aggregated_output === 'string'
          ? capAgyToolOutputText(item.aggregated_output, AGY_TOOL_OUTPUT_MAX_BYTES)
          : formatOutputText(item.output ?? item.stdout);
        const isError = item.status === 'failed' || (exitCode !== undefined && exitCode !== 0) || Boolean(item.is_error);
        const output: NormalizedToolOutput = {
          raw: capWireValue(item), isError,
          ...(stdout !== undefined ? { stdout } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        };
        events.push({ type: 'tool_ended', callId: itemId, toolName: 'bash', output });
      }
      return { frameType: `codex/${kind}:command_execution`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'file_change') {
      const fc = formatFileChanges(item);
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName: 'file_change', writing: true, input: { raw: capWireValue(item), ...fc } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || Boolean(item.is_error);
        events.push({
          type: 'tool_ended', callId: itemId, toolName: 'file_change',
          output: { raw: capWireValue(item), isError, ...(fc.summary ? { stdout: fc.summary, summary: fc.summary } : {}) },
        });
      }
      return { frameType: `codex/${kind}:file_change`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'mcp_tool_call') {
      const server = nonEmpty(item.server);
      const tool = nonEmpty(item.tool) ?? nonEmpty(item.name) ?? 'mcp_tool';
      const toolName = server ? `${server}:${tool}` : tool;
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName, writing: false, input: { raw: capWireValue(item.arguments ?? item.input ?? item) } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || Boolean(item.error) || Boolean(item.is_error);
        const stdout = formatOutputText(item.result ?? item.output ?? item.error);
        events.push({
          type: 'tool_ended', callId: itemId, toolName,
          output: { raw: capWireValue(item.result ?? item.output ?? item.error ?? item), isError, ...(stdout !== undefined ? { stdout } : {}) },
        });
      }
      return { frameType: `codex/${kind}:mcp_tool_call`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'web_search') {
      const query = nonEmpty(item.query) ?? undefined;
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName: 'web_search', writing: false, input: { raw: capWireValue(item), ...(query ? { summary: sliceUtf8Prefix(query, 160) } : {}) } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || Boolean(item.is_error);
        const stdout = formatOutputText(item.result ?? item.results ?? query);
        events.push({
          type: 'tool_ended', callId: itemId, toolName: 'web_search',
          output: { raw: capWireValue(item), isError, ...(stdout !== undefined ? { stdout } : {}), ...(query ? { summary: sliceUtf8Prefix(query, 160) } : {}) },
        });
      }
      return { frameType: `codex/${kind}:web_search`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'dynamic_tool_call') {
      const toolName = nonEmpty(item.tool) ?? nonEmpty(item.name) ?? 'dynamic_tool';
      if (phase === 'started') {
        events.push({ type: 'tool_started', callId: itemId, toolName, writing: false, input: { raw: capWireValue(item.arguments ?? item.input ?? item) } });
      } else if (phase === 'completed') {
        const isError = item.status === 'failed' || item.success === false || Boolean(item.error) || Boolean(item.is_error);
        const stdout = formatOutputText(item.contentItems ?? item.content_items ?? item.result ?? item.output ?? item.error);
        events.push({
          type: 'tool_ended', callId: itemId, toolName,
          output: { raw: capWireValue(item.contentItems ?? item.content_items ?? item.result ?? item.output ?? item.error ?? item), isError, ...(stdout !== undefined ? { stdout } : {}) },
        });
      }
      return { frameType: `codex/${kind}:dynamic_tool_call`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'context_compaction') {
      events.push({ type: 'compaction_updated', phase: phase === 'completed' ? 'completed' : 'started' });
      return { frameType: `codex/${kind}:context_compaction`, native: obj, events, itemId, itemType, itemPhase: phase };
    }

    if (itemType === 'error') {
      const failure = classifyCodexError(item, nowMs);
      return { frameType: `codex/${kind}:error`, native: obj, events, failure, itemId, itemType, itemPhase: phase };
    }

    return { frameType: `codex/${kind}:${itemType}`, native: obj, events, itemId, itemType, itemPhase: phase };
  }

  if (kind === 'turn.completed') {
    const usage = normalizeAgyUsage(obj.usage, obj.total_cost_usd ?? obj.cost_usd, {
      cacheSemantics: 'subset',
      usageKind: 'turn_total',
    });
    if (usage) {
      events.push({
        type: 'usage_updated',
        usage,
        usageKind: 'turn_total',
        ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
        ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
      });
    }
    const finalText = typeof obj.final_response === 'string' && obj.final_response.trim()
      ? obj.final_response
      : opts.finalText;
    events.push({ type: 'turn_ended', outcome: 'completed', ...(finalText !== undefined ? { finalText } : {}) });
    return { frameType: 'codex/turn.completed', native: obj, events };
  }

  if (kind === 'error') {
    const nested = asObj(obj.error);
    const errMsg =
      nonEmpty(obj.message) ??
      (typeof obj.error === 'string' ? nonEmpty(obj.error) : null) ??
      nonEmpty(nested?.message);
    if (errMsg && RECONNECTING_RE.test(errMsg)) {
      const bareStatusMatch = /(?:^|[\s(:[,])(401|402|403|429)(?=$|[\s):,\]])/.exec(errMsg);
      const inferredStatus = bareStatusMatch ? Number(bareStatusMatch[1]) : undefined;
      const probeFailure = classifyCodexError(obj, nowMs, undefined, inferredStatus);
      const isSwallowForbidden =
        probeFailure.kind === 'account_fatal' ||
        probeFailure.kind === 'auth' ||
        probeFailure.kind === 'billing' ||
        probeFailure.kind === 'quota' ||
        probeFailure.kind === 'rate_limited' ||
        probeFailure.kind === 'model_unavailable' ||
        probeFailure.kind === 'context_length' ||
        probeFailure.kind === 'session_poisoned' ||
        probeFailure.kind === 'session_lost' ||
        probeFailure.kind === 'cwd_mismatch' ||
        probeFailure.kind === 'cancelled' ||
        (probeFailure.httpStatus !== undefined && probeFailure.httpStatus >= 400 && probeFailure.httpStatus < 500);
      if (isSwallowForbidden) {
        events.push({ type: 'turn_ended', outcome: probeFailure.kind === 'cancelled' ? 'cancelled' : 'failed', failure: probeFailure });
        return { frameType: 'codex/error', native: obj, events, failure: probeFailure };
      }
      const m = RECONNECT_ATTEMPT_RE.exec(errMsg);
      const attempt = m ? Number(m[1]) : undefined;
      events.push({
        type: 'provider_retry',
        active: true,
        message: redactSecrets(errMsg),
        ...(attempt !== undefined && Number.isFinite(attempt) ? { attempt } : {}),
      });
      return { frameType: 'codex/reconnecting', native: obj, events };
    }
  }

  if (kind === 'turn.failed' || kind === 'error') {
    const failure = classifyCodexError(obj, nowMs);
    events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
    return { frameType: `codex/${kind}`, native: obj, events, failure };
  }

  return { frameType: kind ? `codex/${kind}` : 'codex/json', native: obj, events };
}

interface CodexMessageSegment {
  readonly itemId: string;
  phase?: string;
  text: string;
  readonly toolEpoch: number;
}

/** Stateful per-turn line adapter deduplicating streamed item text/reasoning and tracking finalText. */

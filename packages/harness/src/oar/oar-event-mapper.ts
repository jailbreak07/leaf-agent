// Pure OAR-to-Leaf secret scrubber, failure classifier, control outcome/request translator,
// and stateful per-session RuntimeEventBody mapper (usage scope cache, active inputId guard).
// Zero top-level await.

import { randomUUID } from 'node:crypto';
import { isSecretKeyName } from '../../../platform/src/index.ts';
import type { HarnessOpenOptions } from '../contracts/driver.ts';
import {
  classifyFailure,
  extractBodyRetryAfterMs,
  isManagedNonConfigFailureKind,
  isRetryableFailure,
  redactSecrets,
  redactValue,
  type ClassifiedFailure,
  type HarnessFailureKind,
} from '../contracts/failure.ts';
import {
  makeToolCallKey,
  validContextWindow,
  type ArtifactRef,
  type ControlRequestBody,
  type ControlResponseStatusCode,
  type NormalizedToolInput,
  type RuntimeEventBody,
  type TaskStatus,
  type TaskType,
  type UsageKind,
  type UsageSnapshot,
} from '../contracts/records.ts';
import type { ControlOutcome } from '../contracts/session.ts';
import {
  AGY_TOOL_INPUT_MAX_BYTES,
  AGY_TOOL_OUTPUT_MAX_BYTES,
  capAgyToolOutputText,
  capOversizedValue,
  normalizeToolInput,
  sliceUtf8Prefix,
} from '../drivers/agy-stream-json.ts';

export interface ExternalOarControlResult {
  readonly request: { readonly id: string };
  readonly response: {
    readonly body: {
      readonly kind: string;
      readonly code?: string;
      readonly reason?: string;
      readonly failure?: string;
    };
  };
}

export interface SecretScrubber {
  redactText(text: string): string;
  redact<T>(value: T): T;
}

const SECRET_ENV_NAME_RE = /(?:TOKEN|SECRET|KEY|PASS|PASSWORD|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER|HEADER)/i;
const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key|session[-_]?key|refresh[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|secret|password|passwd|passphrase|pin|credential|credentials|private[-_]?key|session[-_]?token)$/i;

function extractUrlPassword(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    return u.password && u.password.length >= 6 ? decodeURIComponent(u.password) : null;
  } catch {
    return null;
  }
}

/** Creates a depth-8 secret scrubber redacting sensitive keys and session credential literals without premature truncation. */
export function createSecretScrubber(options: Pick<HarnessOpenOptions, 'env' | 'mcpServers'>): SecretScrubber {
  const literals = new Set<string>();
  const addLiteral = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed.length >= 8 && !trimmed.startsWith('/') && !trimmed.includes('\n')) {
      literals.add(trimmed);
    }
    const bearer = /\bBearer\s+([^\s"',;]+)/i.exec(trimmed);
    if (bearer?.[1] && bearer[1].length >= 8) literals.add(bearer[1]);
    const urlPass = extractUrlPassword(trimmed);
    if (urlPass) literals.add(urlPass);
  };

  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (SECRET_ENV_NAME_RE.test(k) || /_URL$/i.test(k)) addLiteral(v);
    }
  }
  if (options.mcpServers) {
    for (const srv of options.mcpServers) {
      if (srv.url) addLiteral(srv.url);
      if (srv.env) {
        for (const v of Object.values(srv.env)) addLiteral(v);
      }
      if (srv.headers) {
        for (const v of Object.values(srv.headers)) addLiteral(v);
      }
    }
  }
  const sortedLiterals = [...literals].sort((a, b) => b.length - a.length);

  const redactText = (input: string): string => {
    let out = redactSecrets(input);
    for (const lit of sortedLiterals) {
      if (out.includes(lit)) out = out.replaceAll(lit, '[REDACTED]');
    }
    return out;
  };

  const scrub = (val: unknown, seen: WeakSet<object>, depth: number): unknown => {
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return redactText(val);
    if (typeof val !== 'object') return val;
    if (depth <= 0) return '[TRUNCATED]';
    if (seen.has(val)) return '[CIRCULAR]';
    seen.add(val);
    if (Array.isArray(val)) {
      return val.map((item) => scrub(item, seen, depth - 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) || isSecretKeyName(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrub(v, seen, depth - 1);
      }
    }
    return out;
  };

  return {
    redactText,
    redact<T>(value: T): T {
      return scrub(value, new WeakSet<object>(), 8) as T;
    },
  };
}

export function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonNegNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const roundCostCents = (value: number): number => Math.round(value * 1e6) / 1e6;

function extractOarCostSample(
  report: Record<string, unknown>,
  nativeObj: Record<string, unknown> | null,
  frameType: string | undefined,
): { readonly cents: number; readonly cumulative: boolean } | null {
  const tokenUsage = asObj(nativeObj?.tokenUsage);
  const tokenTotal = asObj(tokenUsage?.total);
  const isCumFrame = frameType === 'thread/tokenUsage/updated' || frameType === 'oar/thread/tokenUsage/updated';
  const centsFrom = (o: Record<string, unknown> | null): number | undefined =>
    o ? (asNonNegNum(o.costCents) ?? asNonNegNum(o.cost_cents)) : undefined;
  const usdFrom = (o: Record<string, unknown> | null): number | undefined =>
    o ? (asNonNegNum(o.total_cost_usd) ?? asNonNegNum(o.totalCostUsd) ?? asNonNegNum(o.cost_usd) ?? asNonNegNum(o.costUsd)) : undefined;

  const rCents = centsFrom(report);
  if (rCents !== undefined) return { cents: roundCostCents(rCents), cumulative: false };
  const nCents = centsFrom(nativeObj);
  if (nCents !== undefined) return { cents: roundCostCents(nCents), cumulative: isCumFrame };
  const tuCents = centsFrom(tokenUsage) ?? centsFrom(tokenTotal);
  if (tuCents !== undefined) return { cents: roundCostCents(tuCents), cumulative: true };

  const rUsd = usdFrom(report) ?? asNonNegNum(asObj(report.cost)?.totalUsd) ?? asNonNegNum(asObj(report.cost)?.usd);
  if (rUsd !== undefined) return { cents: roundCostCents(rUsd * 100), cumulative: false };
  if (!nativeObj) return null;
  const nUsd = usdFrom(nativeObj) ?? usdFrom(asObj(nativeObj.usage)) ?? usdFrom(asObj(nativeObj.result));
  if (nUsd !== undefined) return { cents: roundCostCents(nUsd * 100), cumulative: isCumFrame };
  const tuUsd = usdFrom(tokenUsage) ?? usdFrom(tokenTotal);
  return tuUsd !== undefined ? { cents: roundCostCents(tuUsd * 100), cumulative: true } : null;
}

function mapOarRejectionCode(code: string | undefined): ControlResponseStatusCode {
  if (code === 'busy' || code === 'no_active_turn' || code === 'not_queued' || code === 'unsupported') {
    return code;
  }
  if (
    code === 'runtime_exited' ||
    code === 'session_released' ||
    code === 'disposed' ||
    code === 'session_not_found'
  ) {
    return 'unreachable';
  }
  return 'invalid';
}

function mapOarFailureClass(oarClass: string | undefined): HarnessFailureKind | null {
  switch (oarClass) {
    case 'auth':
    case 'billing':
    case 'quota':
    case 'rate_limited':
    case 'model_unavailable':
    case 'overloaded':
    case 'provider':
    case 'runtime_exited':
      return oarClass;
    case 'input_too_large':
      return 'context_length';
    default:
      return null;
  }
}

function extractNativeErrorDetail(rawError: unknown): string | undefined {
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const err = asObj(rawError);
  if (!err) return undefined;
  const parts: string[] = [];
  for (const candidate of [err.message, err.additionalDetails, err.detail, err.error_description]) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && !parts.includes(trimmed)) parts.push(trimmed);
    }
  }
  if (parts.length > 0) return parts.join(': ');
  if (err.error !== undefined) return extractNativeErrorDetail(err.error);
  return undefined;
}

/**
 * Merges verbatim terminal error prose from `ctx.native` (such as Codex `turn/completed`
 * `turn.error.message` / `additionalDetails`) when OAR's projected `outcome.reason` dropped
 * it (e.g. standalone `error` notification was absent or truncated).
 */
export function resolveOarTurnFailureReason(
  oarReason: string | undefined,
  native: unknown,
): string | undefined {
  const trimmedReason = typeof oarReason === 'string' ? oarReason.trim() : '';
  const nativeObj = asObj(native);
  const turnObj = asObj(nativeObj?.turn);
  const nativeDetail =
    extractNativeErrorDetail(turnObj?.error) ??
    extractNativeErrorDetail(nativeObj?.error);
  if (!nativeDetail) return trimmedReason || undefined;
  if (!trimmedReason) return nativeDetail;
  if (trimmedReason.includes(nativeDetail)) return trimmedReason;
  return `${trimmedReason}: ${nativeDetail}`;
}

export function buildClassifiedFailureFromOar(
  input: {
    readonly failure?: string;
    readonly reason?: string;
    readonly status?: number;
    readonly credential?: string;
    readonly resetsAt?: string;
    readonly rateLimitType?: string;
  },
  receivedAt: number,
  scrubber?: SecretScrubber,
): ClassifiedFailure {
  const rawReason = input.reason ?? 'Turn failed';
  const reason = scrubber ? scrubber.redactText(rawReason) : redactSecrets(rawReason);
  const classified = classifyFailure(
    {
      message: reason,
      ...(typeof input.status === 'number' ? { httpStatus: input.status } : {}),
      ...(typeof input.rateLimitType === 'string' ? { code: input.rateLimitType } : {}),
    },
    receivedAt,
  );

  let kind: HarnessFailureKind = classified.kind;
  const lockedFatal = kind === 'account_fatal' && classified.explicitAccountFatal === true;
  if (
    !lockedFatal &&
    kind !== 'session_lost' &&
    kind !== 'cwd_mismatch' &&
    kind !== 'session_poisoned'
  ) {
    const oarKind = mapOarFailureClass(input.failure);
    if (oarKind) {
      if (oarKind === 'provider') {
        if (
          (classified.kind === 'unknown' || classified.kind === 'provider') &&
          !classified.invalidRequest &&
          !classified.configRefused
        ) {
          kind = oarKind;
        }
      } else {
        kind = oarKind;
      }
    }
  }

  let resetsAtMs = classified.resetsAtMs;
  let retryAfterMs = classified.retryAfterMs;
  if (typeof input.resetsAt === 'string' && input.resetsAt.trim()) {
    const parsed = Date.parse(input.resetsAt);
    if (Number.isFinite(parsed)) {
      resetsAtMs = parsed;
      retryAfterMs = Math.max(0, parsed - receivedAt);
    }
  } else if (
    retryAfterMs === undefined &&
    (kind === 'rate_limited' || kind === 'quota' || kind === 'overloaded')
  ) {
    const parsedDelayMs = extractBodyRetryAfterMs(reason, { nowMs: receivedAt });
    if (parsedDelayMs !== undefined) {
      retryAfterMs = parsedDelayMs;
      resetsAtMs = receivedAt + parsedDelayMs;
    }
  }

  const credential =
    input.credential === 'missing' || input.credential === 'rejected'
      ? input.credential
      : classified.credential;
  const httpStatus = typeof input.status === 'number' ? input.status : classified.httpStatus;
  const code = typeof input.rateLimitType === 'string' ? input.rateLimitType : classified.code;

  const keepInvalidRequest = Boolean(classified.invalidRequest) && !isManagedNonConfigFailureKind(kind);

  return {
    kind,
    message: reason,
    retryable: isRetryableFailure(kind),
    ...(code ? { code } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(credential ? { credential } : {}),
    ...(kind === 'account_fatal' && classified.explicitAccountFatal !== undefined
      ? { explicitAccountFatal: classified.explicitAccountFatal }
      : {}),
    ...(classified.needsHandoff ? { needsHandoff: true } : {}),
    ...(keepInvalidRequest ? { invalidRequest: true } : {}),
    ...(classified.configRefused || kind === 'model_unavailable' ? { configRefused: true } : {}),
    ...(classified.refusedOption ? { refusedOption: classified.refusedOption } : {}),
  };
}

export function mapOarControlOutcome(
  res: ExternalOarControlResult,
  scrubber?: SecretScrubber,
): ControlOutcome {
  const body = res.response.body;
  if (body.kind === 'accepted') return { ok: true, requestId: res.request.id };
  const code = mapOarRejectionCode(body.code);
  const rawMsg = body.reason ?? 'External OAR rejected control';
  const message = scrubber ? scrubber.redactText(rawMsg) : redactSecrets(rawMsg);
  const failure =
    body.failure || body.code === 'runtime_refused'
      ? buildClassifiedFailureFromOar({ failure: body.failure, reason: message }, Date.now(), scrubber)
      : undefined;
  return {
    ok: false,
    code,
    message,
    ...(failure ? { failure } : {}),
    requestId: res.request.id,
  };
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

export function mapOarRequestBody(body: Record<string, unknown>): ControlRequestBody | null {
  const kind = typeof body.kind === 'string' ? body.kind : '';
  switch (kind) {
    case 'prompt':
      return {
        op: 'prompt',
        inputId: typeof body.inputId === 'string' ? body.inputId : randomUUID(),
        text: typeof body.input === 'string' ? body.input : '',
      };
    case 'steer':
      return {
        op: 'steer',
        inputId: typeof body.inputId === 'string' ? body.inputId : randomUUID(),
        text: typeof body.input === 'string' ? body.input : '',
      };
    case 'queue':
      return {
        op: 'queue',
        inputId: typeof body.inputId === 'string' ? body.inputId : randomUUID(),
        text: typeof body.input === 'string' ? body.input : '',
      };
    case 'withdraw':
      return typeof body.inputId === 'string' ? { op: 'withdraw', inputId: body.inputId } : null;
    case 'abort':
      return { op: 'abort', reason: 'stop' };
    case 'stop_task':
      return typeof body.taskId === 'string' ? { op: 'stop_task', taskId: body.taskId } : null;
    case 'dispose':
      return { op: 'dispose' };
    default:
      return null;
  }
}

export interface OarEventMapContext {
  readonly sessionId: string;
  readonly isRoot: boolean;
  readonly agentPath: readonly string[];
  readonly receivedAt: number;
  readonly native: unknown;
  readonly frameHasTurnEnded: boolean;
  readonly frameType?: string;
}

export interface OarEventMapper {
  mapEvent(ev: Record<string, unknown>, ctx: OarEventMapContext): RuntimeEventBody | null;
  extractAssistantStepUsage(ctx: OarEventMapContext): RuntimeEventBody | null;
  onRootPromptRequested(inputId: string): void;
  onRootExited(): void;
  clear(): void;
}

interface RootTextSegment {
  readonly messageId?: string;
  phase?: string;
  text: string;
  readonly toolEpoch: number;
}

interface ProcessTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly reasoning?: number;
}

export function createOarEventMapper(deps: {
  readonly scrubber?: SecretScrubber;
  readonly fromOarInputId: (oarId: string | undefined) => string | undefined;
  readonly fallbackContextWindow?: number;
  readonly resumed?: boolean;
}): OarEventMapper {
  const fallbackContextWindow = validContextWindow(deps.fallbackContextWindow);
  const toolNameByCallKey = new Map<string, string>();
  const toolInputDeltaByCallKey = new Map<string, { raw: string; bytes: number; totalBytes: number; truncated: boolean }>();
  // Upstream `@botiverse/oar` reports per-process running totals starting from 0 when a Session opens
  // (even when resuming an existing externalSessionId). Convert those in-process totals into per-event
  // deltas with `usageKind: 'turn_total'` so fold-state accumulates within a process while downstream
  // cross-process accounting never subtracts an earlier process's persisted watermark on cold resume.
  const lastProcessTokensByScope = new Map<string, ProcessTokenTotals>();
  const assistantUsageHighWaterByMsgId = new Map<string, { contextTokens: number; outputTokens: number }>();
  let rootTextSegments: RootTextSegment[] = [];
  const rootSegmentByMessageId = new Map<string, RootTextSegment>();
  let activeUnkeyedRootSegment: RootTextSegment | null = null;
  let rootToolEpoch = 0;
  let activeRootInputId: string | undefined;
  const lastNativeCumulativeCostByScope = new Map<string, number>();
  const pendingCostByScope = new Map<string, number>();
  let awaitingCumulativeCostBaseline = Boolean(deps.resumed);
  const stepUsageScopes = new Set<string>();

  const resetRootTurnText = (): void => {
    rootTextSegments = [];
    rootSegmentByMessageId.clear();
    activeUnkeyedRootSegment = null;
    rootToolEpoch = 0;
  };

  const resolveRootFinalText = (nativeResult: string | undefined): string | undefined => {
    const nonEmptySegments = rootTextSegments.filter((s) => s.text.trim().length > 0);
    if (nonEmptySegments.length === 0) {
      if (nativeResult && nativeResult.trim().length > 0) return nativeResult;
      const rawNonEmpty = rootTextSegments.filter((s) => s.text.length > 0);
      if (rawNonEmpty.length > 0) return rawNonEmpty.map((s) => s.text).join('');
      return nativeResult;
    }
    const finalAnswers = nonEmptySegments.filter((s) => s.phase === 'final_answer');
    if (finalAnswers.length > 0) {
      return finalAnswers[finalAnswers.length - 1]!.text;
    }
    const postToolNonEmpty =
      rootToolEpoch > 0 ? nonEmptySegments.filter((s) => s.toolEpoch === rootToolEpoch) : nonEmptySegments;
    if (rootToolEpoch > 0 && postToolNonEmpty.length === 0 && nativeResult && nativeResult.trim().length > 0) {
      return nativeResult;
    }
    const targetEpoch =
      rootToolEpoch > 0 && postToolNonEmpty.length > 0
        ? rootToolEpoch
        : nonEmptySegments[nonEmptySegments.length - 1]!.toolEpoch;
    const epochSegments = rootTextSegments.filter((s) => s.toolEpoch === targetEpoch);
    const nonCommentary = epochSegments.filter((s) => s.phase !== 'commentary');
    if (nonCommentary.some((s) => s.text.trim().length > 0)) {
      return nonCommentary.map((s) => s.text).join('');
    }
    const commentaryNonEmpty = epochSegments.filter((s) => s.text.trim().length > 0);
    return commentaryNonEmpty[commentaryNonEmpty.length - 1]!.text;
  };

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

  const trimNonEmpty = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  };
  const resolveNativeToolName = (native: unknown): string | undefined => {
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
  };
  const resolveNativeToolInput = (native: unknown): unknown => {
    const update = asObj(asObj(native)?.update);
    return update && update.rawInput !== undefined ? update.rawInput : undefined;
  };

  return {
    onRootPromptRequested(inputId: string): void {
      resetRootTurnText();
      activeRootInputId = inputId;
      assistantUsageHighWaterByMsgId.clear();
      stepUsageScopes.clear();
    },
    onRootExited(): void {
      activeRootInputId = undefined;
      assistantUsageHighWaterByMsgId.clear();
      toolInputDeltaByCallKey.clear();
      stepUsageScopes.clear();
    },
    clear(): void {
      toolNameByCallKey.clear();
      toolInputDeltaByCallKey.clear();
      lastProcessTokensByScope.clear();
      assistantUsageHighWaterByMsgId.clear();
      resetRootTurnText();
      activeRootInputId = undefined;
      lastNativeCumulativeCostByScope.clear();
      pendingCostByScope.clear();
      awaitingCumulativeCostBaseline = false;
      stepUsageScopes.clear();
    },
    extractAssistantStepUsage(ctx: OarEventMapContext): RuntimeEventBody | null {
      const nativeObj = asObj(ctx.native);
      if (!nativeObj || nativeObj.type !== 'assistant') return null;
      if (ctx.isRoot && typeof nativeObj.parent_tool_use_id === 'string' && nativeObj.parent_tool_use_id.trim().length > 0) {
        return null;
      }
      const msg = asObj(nativeObj.message);
      if (!msg || msg.model === '<synthetic>') return null;
      const rawUsage = asObj(msg.usage);
      if (!rawUsage) return null;
      const inputTokens = asNonNegNum(rawUsage.input_tokens);
      const cacheReadTokens = asNonNegNum(rawUsage.cache_read_input_tokens);
      const cacheWriteTokens = asNonNegNum(rawUsage.cache_creation_input_tokens);
      const outputTokens = asNonNegNum(rawUsage.output_tokens) ?? 0;
      if (inputTokens === undefined && cacheReadTokens === undefined && cacheWriteTokens === undefined) return null;
      const inTok = inputTokens ?? 0;
      const contextTokens = inTok + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
      if (contextTokens <= 0) return null;
      const scopeKey = JSON.stringify([ctx.sessionId, ctx.agentPath]);
      const msgId = typeof msg.id === 'string' && msg.id.trim() ? JSON.stringify([scopeKey, msg.id.trim()]) : null;
      let emitIn = inTok;
      let emitCacheRead = cacheReadTokens;
      let emitCacheWrite = cacheWriteTokens;
      let emitOut = outputTokens;
      if (msgId) {
        const prev = assistantUsageHighWaterByMsgId.get(msgId);
        if (prev) {
          const outDelta = Math.max(0, outputTokens - prev.outputTokens);
          if (outDelta === 0 && contextTokens <= prev.contextTokens) return null;
          emitIn = 0;
          emitCacheRead = undefined;
          emitCacheWrite = undefined;
          emitOut = outDelta;
          assistantUsageHighWaterByMsgId.set(msgId, {
            contextTokens: Math.max(prev.contextTokens, contextTokens),
            outputTokens: Math.max(prev.outputTokens, outputTokens),
          });
        } else {
          assistantUsageHighWaterByMsgId.set(msgId, { contextTokens, outputTokens });
        }
      }
      const usageSnap: UsageSnapshot = {
        inputTokens: emitIn,
        outputTokens: emitOut,
        ...(emitCacheRead !== undefined ? { cacheReadTokens: emitCacheRead } : {}),
        ...(emitCacheWrite !== undefined ? { cacheWriteTokens: emitCacheWrite } : {}),
        contextTokens,
        totalTokens: emitIn + (emitCacheRead ?? 0) + (emitCacheWrite ?? 0) + emitOut,
        inputTokensIncludesCache: false,
        usageKind: 'step',
      };
      stepUsageScopes.add(scopeKey);
      return {
        type: 'usage_updated',
        usage: usageSnap,
        usageKind: 'step',
        contextTokens,
        ...(fallbackContextWindow !== undefined ? { contextWindow: fallbackContextWindow } : {}),
      };
    },
    mapEvent(ev: Record<string, unknown>, ctx: OarEventMapContext): RuntimeEventBody | null {
      const kind = typeof ev.kind === 'string' ? ev.kind : '';
      switch (kind) {
        case 'turn_active': {
          const inputId = typeof ev.inputId === 'string' ? deps.fromOarInputId(ev.inputId) : undefined;
          if (ctx.isRoot) {
            resetRootTurnText();
            activeRootInputId = inputId;
            assistantUsageHighWaterByMsgId.clear();
            stepUsageScopes.clear();
            awaitingCumulativeCostBaseline = false;
          }
          return { type: 'turn_started', ...(inputId ? { inputId } : { spontaneous: true }) };
        }
        case 'text_delta': {
          if (typeof ev.text !== 'string') return null;
          const cleanText = scrubText(ev.text);
          const messageId = typeof ev.messageId === 'string' && ev.messageId.length > 0 ? ev.messageId : undefined;
          const rawPhase = typeof ev.phase === 'string' && ev.phase.trim().length > 0 ? ev.phase.trim().toLowerCase() : undefined;
          if (ctx.isRoot) {
            let seg: RootTextSegment;
            if (messageId) {
              activeUnkeyedRootSegment = null;
              const existing = rootSegmentByMessageId.get(messageId);
              if (existing) {
                seg = existing;
                if (rawPhase) seg.phase = rawPhase;
              } else {
                seg = { messageId, ...(rawPhase ? { phase: rawPhase } : {}), text: '', toolEpoch: rootToolEpoch };
                rootTextSegments.push(seg);
                rootSegmentByMessageId.set(messageId, seg);
              }
            } else if (
              activeUnkeyedRootSegment &&
              (!rawPhase || !activeUnkeyedRootSegment.phase || activeUnkeyedRootSegment.phase === rawPhase)
            ) {
              seg = activeUnkeyedRootSegment;
              if (rawPhase) seg.phase = rawPhase;
            } else {
              seg = { ...(rawPhase ? { phase: rawPhase } : {}), text: '', toolEpoch: rootToolEpoch };
              rootTextSegments.push(seg);
              activeUnkeyedRootSegment = seg;
            }
            if (cleanText.length > 0) seg.text += cleanText;
          }
          return cleanText.length > 0 ? { type: 'text_delta', text: cleanText } : null;
        }
        case 'reasoning': {
          const content = asObj(ev.content);
          return content?.kind === 'text' && typeof content.text === 'string'
            ? { type: 'thinking_delta', text: scrubText(content.text) }
            : null;
        }
        case 'reasoning_delta':
          return typeof ev.text === 'string' ? { type: 'thinking_delta', text: scrubText(ev.text) } : null;
        case 'tool_call_started':
        case 'tool_started': {
          const callId = trimNonEmpty(ev.callId) ?? '';
          if (!callId) return null;
          const server = trimNonEmpty(ev.server);
          const rawToolName = trimNonEmpty(ev.toolName);
          const tool = trimNonEmpty(ev.tool);
          const toolName =
            server && rawToolName
              ? `${server}/${rawToolName}`
              : (tool ?? rawToolName ?? resolveNativeToolName(ctx.native) ?? 'tool');
          if (ctx.isRoot) {
            rootToolEpoch += 1;
            activeUnkeyedRootSegment = null;
          }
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
        }
        case 'tool_call_input': {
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
        }
        case 'tool_call_input_delta': {
          const callId = trimNonEmpty(ev.callId);
          if (!callId || typeof ev.delta !== 'string') return null;
          const key = makeToolCallKey(ctx.agentPath, callId);
          const assembled = appendToolInputDelta(key, ev.delta);
          return {
            type: 'tool_updated',
            callId,
            input: buildBoundedScrubbedToolInput(assembled, toolNameByCallKey.get(key)),
          };
        }
        case 'tool_call_progress': {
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
        }
        case 'tool_call_ended':
        case 'tool_ended': {
          const callId = trimNonEmpty(ev.callId);
          if (!callId) return null;
          if (ctx.isRoot) {
            rootToolEpoch += 1;
            activeUnkeyedRootSegment = null;
          }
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
        }
        case 'task_started':
          return typeof ev.taskId === 'string'
            ? {
                type: 'task_started',
                taskId: ev.taskId,
                taskType: (typeof ev.taskType === 'string' ? ev.taskType : 'other') as TaskType,
                ...(typeof ev.nativeType === 'string' ? { nativeType: ev.nativeType } : {}),
                ...(typeof ev.description === 'string' ? { description: scrubText(ev.description) } : {}),
                ...(typeof ev.toolCallId === 'string' ? { toolCallId: ev.toolCallId } : {}),
                ...(typeof ev.childSessionId === 'string' ? { childSessionId: ev.childSessionId } : {}),
                ...(typeof ev.model === 'string' ? { model: ev.model } : {}),
                background: ev.background === true,
                ...(typeof ev.ambient === 'boolean' ? { ambient: ev.ambient } : {}),
              }
            : null;
        case 'task_updated':
          return typeof ev.taskId === 'string'
            ? {
                type: 'task_updated',
                taskId: ev.taskId,
                ...(typeof ev.status === 'string' ? { status: ev.status as TaskStatus } : {}),
                ...(typeof ev.background === 'boolean' ? { background: ev.background } : {}),
                ...(typeof ev.description === 'string' ? { description: scrubText(ev.description) } : {}),
                ...(typeof ev.error === 'string' ? { error: scrubText(ev.error) } : {}),
              }
            : null;
        case 'task_ended':
          return typeof ev.taskId === 'string' &&
            (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'stopped')
            ? {
                type: 'task_ended',
                taskId: ev.taskId,
                status: ev.status,
                ...(typeof ev.output === 'string' ? { output: scrubText(ev.output) } : {}),
                ...(typeof ev.summary === 'string' ? { summary: scrubText(ev.summary) } : {}),
                ...(typeof ev.outputFile === 'string' ? { outputFile: ev.outputFile } : {}),
              }
            : null;
        case 'usage': {
          const report = asObj(ev.usage);
          if (!report) return null;
          // Prefer per-scope `report.tokens` over `report.total` so fold-state does not double-count subagents.
          const totals = asObj(report.tokens) ?? asObj(report.total);
          const context = asObj(report.context);
          const contextTokens = asNonNegNum(context?.tokens);
          const reportedWindow = validContextWindow(context?.contextWindow);
          const contextWindow = reportedWindow ?? fallbackContextWindow;
          const stale = context?.stale === true;
          const nativeObj = asObj(ctx.native);
          const costSample = extractOarCostSample(report, nativeObj, ctx.frameType);
          const scopeKey = JSON.stringify([ctx.sessionId, ctx.agentPath]);
          // OAR already attributes each frame to an agent path. A child
          // token update need not repeat the tool call that created it.
          if (costSample) {
            let delta: number | undefined = costSample.cents;
            if (costSample.cumulative) {
              const previous = lastNativeCumulativeCostByScope.get(scopeKey);
              lastNativeCumulativeCostByScope.set(scopeKey, costSample.cents);
              if (previous === undefined && ctx.isRoot && awaitingCumulativeCostBaseline) {
                // The resumed session first re-reports its pre-turn balance.
                awaitingCumulativeCostBaseline = false;
                delta = undefined;
              } else if (previous !== undefined && costSample.cents >= previous) {
                delta = roundCostCents(costSample.cents - previous);
              }
            }
            if (delta !== undefined) {
              pendingCostByScope.set(scopeKey, roundCostCents((pendingCostByScope.get(scopeKey) ?? 0) + delta));
            }
          }
          const emittedCostCents = pendingCostByScope.get(scopeKey);
          if (!totals && contextTokens === undefined && reportedWindow === undefined &&
              (emittedCostCents === undefined || (ctx.isRoot && !ctx.frameHasTurnEnded))) return null;
          pendingCostByScope.delete(scopeKey);
          let usageKind: UsageKind;
          let usageSnap: UsageSnapshot;
          if (totals) {
            const input = asNonNegNum(totals.input) ?? 0;
            const output = asNonNegNum(totals.output) ?? 0;
            const cacheRead = asNonNegNum(totals.cacheRead);
            const cacheWrite = asNonNegNum(totals.cacheWrite);
            const reasoning = asNonNegNum(totals.reasoning);
            const prev = lastProcessTokensByScope.get(scopeKey);
            const reset = prev !== undefined && (input < prev.input || output < prev.output);
            const dInput = !prev || reset ? input : input - prev.input;
            const dOutput = !prev || reset ? output : output - prev.output;
            const deltaOptional = (curr: number | undefined, prior: number | undefined): number | undefined =>
              curr === undefined
                ? undefined
                : reset || prior === undefined
                  ? curr
                  : curr >= prior
                    ? curr - prior
                    : 0;
            const nextHighWater = (curr: number | undefined, prior: number | undefined): number | undefined =>
              curr !== undefined ? (reset ? curr : Math.max(prior ?? 0, curr)) : !reset ? prior : undefined;
            const dCacheRead = deltaOptional(cacheRead, prev?.cacheRead);
            const dCacheWrite = deltaOptional(cacheWrite, prev?.cacheWrite);
            const dReasoning = deltaOptional(reasoning, prev?.reasoning);
            const nextCacheRead = nextHighWater(cacheRead, prev?.cacheRead);
            const nextCacheWrite = nextHighWater(cacheWrite, prev?.cacheWrite);
            const nextReasoning = nextHighWater(reasoning, prev?.reasoning);
            lastProcessTokensByScope.set(scopeKey, {
              input,
              output,
              ...(nextCacheRead !== undefined ? { cacheRead: nextCacheRead } : {}),
              ...(nextCacheWrite !== undefined ? { cacheWrite: nextCacheWrite } : {}),
              ...(nextReasoning !== undefined ? { reasoning: nextReasoning } : {}),
            });
            stepUsageScopes.delete(scopeKey);
            usageKind = 'turn_total';
            usageSnap = {
              inputTokens: dInput,
              outputTokens: dOutput,
              ...(dCacheRead !== undefined ? { cacheReadTokens: dCacheRead } : {}),
              ...(dCacheWrite !== undefined ? { cacheWriteTokens: dCacheWrite } : {}),
              ...(dReasoning !== undefined ? { thinkingTokens: dReasoning } : {}),
              totalTokens: dInput + dOutput,
              ...(contextTokens !== undefined ? { contextTokens } : {}),
              inputTokensIncludesCache: true,
              usageKind,
              ...(emittedCostCents !== undefined ? { costCents: emittedCostCents } : {}),
            };
          } else {
            // Context-only usage updates carry 0 token delta. Preserve in-flight assistant step
            // tokens by emitting `'step'` while step usage is active in the current turn.
            usageKind = stepUsageScopes.has(scopeKey) ? 'step' : 'turn_total';
            usageSnap = {
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              ...(contextTokens !== undefined ? { contextTokens } : {}),
              usageKind,
              ...(emittedCostCents !== undefined ? { costCents: emittedCostCents } : {}),
            };
          }
          return {
            type: 'usage_updated',
            usage: usageSnap,
            usageKind,
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(stale ? { stale: true } : {}),
          };
        }
        case 'model':
          return typeof ev.model === 'string'
            ? { type: 'config_updated', model: ev.model, agentInitiated: false }
            : null;
        case 'effort':
          return typeof ev.effort === 'string' || ev.effort === null
            ? { type: 'config_updated', effort: ev.effort, agentInitiated: false }
            : null;
        case 'service_tier':
          return typeof ev.serviceTier === 'string'
            ? { type: 'config_updated', mode: ev.serviceTier, agentInitiated: false }
            : null;
        case 'compaction_started':
        case 'compaction_ended':
          return {
            type: 'compaction_updated',
            phase: ev.kind === 'compaction_started' ? 'started'
              : ev.outcome === 'completed' || ev.outcome === 'failed' || ev.outcome === 'aborted' ? ev.outcome : 'unknown',
            ...(typeof ev.compactionId === 'string' ? { compactionId: scrubText(ev.compactionId) } : {}),
            ...(typeof ev.requestId === 'string' ? { requestId: scrubText(ev.requestId) } : {}),
            ...(typeof ev.trigger === 'string' ? { trigger: scrubText(ev.trigger) } : {}),
            ...(typeof ev.reason === 'string' ? { reason: scrubText(ev.reason) } : {}),
          };
        case 'retry': {
          const attempt = typeof ev.attempt === 'number' ? ev.attempt : undefined;
          const reason = typeof ev.reason === 'string' ? scrubText(ev.reason) : `Retrying attempt ${attempt ?? 1}`;
          return {
            type: 'provider_retry',
            ...(attempt !== undefined ? { attempt } : {}),
            message: reason,
            active: true,
          };
        }
        case 'input_dropped': {
          if (ev.reason !== 'runtime_refused') return null;
          if (!ctx.isRoot || ctx.frameHasTurnEnded) return null;
          const droppedId = typeof ev.inputId === 'string' ? deps.fromOarInputId(ev.inputId) : undefined;
          if (droppedId && activeRootInputId && droppedId !== activeRootInputId) return null;
          activeRootInputId = undefined;
          const failure = buildClassifiedFailureFromOar(
            {
              failure: typeof ev.failure === 'string' ? ev.failure : undefined,
              reason: typeof ev.message === 'string' ? ev.message : 'Input refused by runtime',
            },
            ctx.receivedAt,
            deps.scrubber,
          );
          return { type: 'turn_ended', outcome: 'failed', failure };
        }
        case 'turn_ended': {
          const rawOutcome = ev.outcome;
          let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
          let failure: ClassifiedFailure | undefined;
          if (rawOutcome && typeof rawOutcome === 'object' && !Array.isArray(rawOutcome)) {
            const obj = rawOutcome as Record<string, unknown>;
            if (obj.kind === 'aborted') {
              outcome = 'cancelled';
            } else if (obj.kind === 'failed') {
              outcome = 'failed';
              failure = buildClassifiedFailureFromOar(
                {
                  failure: typeof obj.failure === 'string' ? obj.failure : undefined,
                  reason: resolveOarTurnFailureReason(typeof obj.reason === 'string' ? obj.reason : undefined, ctx.native),
                  status: typeof obj.status === 'number' ? obj.status : undefined,
                  credential: typeof obj.credential === 'string' ? obj.credential : undefined,
                  resetsAt: typeof obj.resetsAt === 'string' ? obj.resetsAt : undefined,
                  rateLimitType: typeof obj.rateLimitType === 'string' ? obj.rateLimitType : undefined,
                },
                ctx.receivedAt,
                deps.scrubber,
              );
            }
          } else if (rawOutcome === 'aborted' || rawOutcome === 'cancelled') {
            outcome = 'cancelled';
          } else if (rawOutcome === 'failed') {
            outcome = 'failed';
            failure = buildClassifiedFailureFromOar(
              { reason: resolveOarTurnFailureReason(typeof ev.reason === 'string' ? ev.reason : undefined, ctx.native) ?? 'Turn failed' },
              ctx.receivedAt,
              deps.scrubber,
            );
          }
          let finalText: string | undefined;
          if (ctx.isRoot) {
            if (outcome === 'completed') {
              const nativeObj = asObj(ctx.native);
              const nativeResult =
                typeof nativeObj?.result === 'string' && nativeObj.result.length > 0
                  ? scrubText(nativeObj.result)
                  : undefined;
              finalText = resolveRootFinalText(nativeResult);
            }
            resetRootTurnText();
            activeRootInputId = undefined;
            stepUsageScopes.clear();
          }
          return {
            type: 'turn_ended',
            outcome,
            ...(failure ? { failure } : {}),
            ...(finalText !== undefined ? { finalText } : {}),
          };
        }
        default:
          return null;
      }
    },
  };
}

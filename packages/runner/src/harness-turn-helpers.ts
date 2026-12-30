import type { TurnTrace } from './turn-trace.ts';
// Shared types, runtime-mode resolution, step tracking, and live event forwarding
// for @leaf/runner's unified harness-turn-runner.

import fs from 'node:fs';
import path from 'node:path';
import {
  AGY_TOOL_OUTPUT_MAX_BYTES, buildAgyCliArgs as buildHarnessAgyCliArgs, capAgyToolOutputText,
  formatAgyStreamJsonInput, normalizeAgyModelName, normalizeAgyUsage, parseAgyStreamLine, parseAgyStreamObject,
  type AgyCliArgsRequest, type ClassifiedFailure, type HarnessEffort, type HarnessSandboxMode, type NormalizedToolInput,
  type NormalizedToolOutput, type RuntimeEventBody, type UsageSnapshot,
} from '../../harness/src/index.ts';
import {
  normalizeTurnRuntimeMode,
  resolveTurnExecutionPlan,
  type LeafRuntimePolicy,
  type PolicyEffortLevel,
  type PolicyRoleName,
  type TurnRuntimeMode,
} from '../../platform/src/index.ts';
import { INTERNAL_WORKLOG_META } from './boundary-client.ts';
import type { ReasoningEffort } from './pi-core/provider-adapter.ts';
import { asObj } from './runner-primitives.ts';
import { readRuntimeSettings, resolveSettingsFilePath } from './runtime-settings.ts';
import type { ActorRecord } from './store-ro.ts';

export {
  formatAgyStreamJsonInput,
  normalizeAgyModelName as normalizeAgyCliModel,
  normalizeAgyUsage,
  parseAgyStreamLine,
  parseAgyStreamObject,
};
export { normalizeTurnRuntimeMode as normalizeRuntimeMode };

export type ActorRuntimeMode = TurnRuntimeMode;
export type AgyEffortLevel = HarnessEffort;

export interface AgyCliInvocationRequest {
  prompt?: string; resumeSessionId?: string | null; model?: string;
  effort?: AgyEffortLevel; mode?: 'auto' | 'accept-edits' | 'plan'; extraArgs?: readonly string[];
}

export type AgyParsedEvent =
  | { type: 'session'; sessionId: string; ts?: number; raw?: unknown }
  | { type: 'thinking'; text: string; ts?: number; raw?: unknown }
  | { type: 'text_delta'; text: string; ts?: number; raw?: unknown }
  | { type: 'assistant_text'; text: string; ts?: number; raw?: unknown }
  | { type: 'tool_start'; toolName: string; callId?: string; input?: unknown; ts?: number; raw?: unknown }
  | { type: 'tool_end'; toolName?: string; callId?: string; output?: unknown; isError?: boolean; ts?: number; raw?: unknown }
  | { type: 'usage'; usage: DelegateUsage; scope?: 'step' | 'result'; ts?: number; raw?: unknown }
  | { type: 'result'; text?: string; result?: string; sessionId?: string; usage?: DelegateUsage; isError?: boolean; ts?: number; raw?: unknown }
  | { type: 'error'; message: string; statusCode?: number; code?: string; ts?: number; raw?: unknown }
  | { type: 'account_fatal'; message: string; statusCode?: number; code?: string; ts?: number; raw?: unknown };

export interface NativeCliDriverSpec {
  readonly name: string;
  readonly defaultBin: string;
  buildArgs(req: AgyCliInvocationRequest): string[];
}

export interface AgyCliExecRequest {
  bin: string;
  args: readonly string[];
  stdin?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  killGraceMs?: number;
  onEvent: (ev: AgyParsedEvent) => void;
  onRawActivity?: () => void;
}

export interface AgyCliExecOutcome {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
  stdout?: string;
  stderr: string;
  rawUnstructuredStdout?: string;
  durationMs?: number;
}

export type AgyCliProcessExecutor = (req: AgyCliExecRequest) => Promise<AgyCliExecOutcome>;

export type UsageBillingMode = 'billed' | 'subscription_estimated' | 'local_free';

export type DelegateUsage = { -readonly [K in keyof UsageSnapshot]: UsageSnapshot[K] } & {
  inputTokensIncludesCache?: boolean;
  billingMode?: UsageBillingMode;
  subscriptionEstimatedCents?: number;
};

export interface DelegateAccountFatalInfo {
  reason?: string;
  message?: string;
  errorCode?: string;
  code?: string;
  httpStatus?: number;
  statusCode?: number;
}

export interface DelegateExecutionRequest {
  controlledPi?: import('../../execd/src/index.ts').ExecdDelegateRunParams['controlledPi'];
  runId?: string;
  engine: string;
  provider: string;
  model?: string;
  effort?: AgyEffortLevel;
  mode?: 'auto' | 'accept-edits' | 'plan';
  sandboxMode?: HarnessSandboxMode;
  subagents?: boolean;
  prompt: string;
  imageUrls?: readonly string[];
  cwd: string;
  worktreeRoot: string;
  workDir?: string;
  writeScope?: readonly string[];
  sandboxPolicy?: {
    rwBinds?: readonly string[];
    roBinds?: readonly string[];
    readOnlyProjects?: readonly string[];
    denyRead?: readonly string[];
    denyWrite?: readonly string[];
  };
  actorId: string;
  actorKind?: string | null;
  parentId: string | null;
  projectId: string | null;
  sessionId: string;
  turnId: string;
  externalSessionId?: string | null;
  conversationId?: string;
  persistedSessionWatermark?: string | null;
  dispatchGuard?: {
    readonly kernelSockPath?: string;
    readonly turnId?: string;
    readonly leaseEpoch?: number | null;
    readonly expectedContextGeneration?: number | null;
    readonly expectedCompactBoundary?: string | null;
  };
  runtimeEnv?: Record<string, string>;
  delegateAuthEnv?: Record<string, string>;
  seedHomeDir?: string;
  credentialSyncPaths?: readonly string[];
  reauthEpoch?: number | null;
  ephemeralHome?: boolean;
  upstreamProxyUrl?: string;
  runtimeId?: string;
  expectedEffectiveModel?: string | null;
  timeoutMs?: number;
  stalledToolTimeoutMs?: number;
  signal?: AbortSignal;
}

export type PreDispatchAbortReason = 'turn_not_owned' | 'context_compacted_conflict' | import('../../node/src/index.ts').CliDispatchBlock;

export interface DelegateExecutionResult {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
  durationMs?: number;
  text: string;
  error?: string;
  stderr?: string;
  externalSessionId?: string | null;
  conversationId?: string;
  usage?: Partial<DelegateUsage> & { contextWindow?: number };
  endedByCtxPost?: boolean;
  accountFatal?: DelegateAccountFatalInfo | null;
  structuredFailure?: ClassifiedFailure | null;
  credentialsWritten?: boolean;
  ephemeralHomeDir?: string;
  persistentHomeDir?: string;
  retainedSessionKey?: string;
  sessionRetained?: boolean;
  runId?: string;
  preDispatchAbortReason?: PreDispatchAbortReason;
  events?: readonly Record<string, unknown>[];
}

export interface DelegatePlanResolution {
  provider: string;
  effectiveModel: string | null;
  usesCustomArgsTemplate: boolean;
  ambiguousModel?: boolean;
  candidateModels?: readonly string[];
}

export interface DelegateExecutor {
  runDelegate(req: DelegateExecutionRequest, onEvent?: (event: unknown) => void, signal?: AbortSignal): Promise<DelegateExecutionResult>;
  steerDelegate?(params: { runId: string; actorId: string; inputId: string; text: string }): Promise<{ ok: boolean; requestId?: string; code?: string; message?: string }>;
  resolveDelegatePlan?(params: {
    provider: string;
    model?: string;
    effort?: AgyEffortLevel;
    sandboxMode?: HarnessSandboxMode;
    cwd?: string;
  }): Promise<DelegatePlanResolution>;
  cancelDelegate?(actorId: string, reason?: string): Promise<unknown>;
  commitDelegateSessionWatermark?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
    watermark: string | null;
  }): Promise<unknown>;
  evictStaleDelegateSession?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
  }): Promise<unknown>;
}

export interface ExecdDelegateLike {
  delegateRun(req: DelegateExecutionRequest, onEvent?: (event: unknown) => void, signal?: AbortSignal): Promise<DelegateExecutionResult>;
  delegateSteer?(params: { runId: string; actorId: string; inputId: string; text: string }): Promise<{ ok: boolean; requestId?: string; code?: string; message?: string }>;
  resolveDelegatePlan?(params: {
    provider: string;
    model?: string;
    effort?: AgyEffortLevel;
    sandboxMode?: HarnessSandboxMode;
    cwd?: string;
  }): Promise<DelegatePlanResolution>;
  delegateCancel?(actorId: string, reason?: string): Promise<unknown>;
  commitDelegateSessionWatermark?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
    watermark: string | null;
  }): Promise<unknown>;
  evictStaleDelegateSession?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
  }): Promise<unknown>;
}

export type AnyDelegateExecutor = DelegateExecutor | ExecdDelegateLike;

export interface EngineHaltAlertEvent {
  event: 'runner.engine.halted_fatal';
  engine: string;
  actorId: string;
  parentId: string | null;
  reason: string;
  errorCode: string;
  trippedAt: number;
  siblingActorIds: string[];
}

export interface PersistedTurnStep {
  kind: 'thinking' | 'tool';
  text?: string;
  toolName?: string;
  summary?: string;
  detail?: string;
  output?: string;
  callId?: string;
  exitCode?: number;
  status: 'running' | 'done' | 'error';
  ts: number;
  endTs?: number;
}

export interface TurnStepCollectorCheckpoint {
  readonly stepCount: number;
  readonly totalBytes?: number;
  readonly sealedStepCount?: number;
  readonly toolIndexByCallId?: ReadonlyMap<string, number>;
}

export interface TurnStepCollector {
  onThinking(text: string, ts?: number): void;
  onToolStart(toolName: string, detail?: string, callId?: string, ts?: number, summary?: string): void;
  onToolUpdate?(toolName: string | undefined, detail?: string, callId?: string, ts?: number, summary?: string): void;
  onToolEnd(toolName: string, output?: string, isError?: boolean, callId?: string, ts?: number, exitCode?: number): void;
  getSteps(): PersistedTurnStep[];
  reset?(): void;
  checkpoint?(): TurnStepCollectorCheckpoint;
  restore?(checkpoint: TurnStepCollectorCheckpoint): void;
  getStepsSince?(checkpoint: TurnStepCollectorCheckpoint): PersistedTurnStep[];
  getTotalBytes?(): number;
  appendSteps?(extraSteps: readonly PersistedTurnStep[], extraBytes?: number): void;
}

export interface LiveStepEmitterLike {
  emit(ev: { kind: 'tool_start' | 'tool_end' | 'status'; toolName?: string; text?: string; exitCode?: number; meta?: Record<string, unknown> }): void;
  emitDelta(kind: 'thinking' | 'token' | 'tool_stdout', text: string, meta?: Record<string, unknown>): void;
}

export interface ToolLifecycleHooks {
  onStart(toolName: string, callId?: string, detail?: string): void;
  onEnd(toolName?: string, callId?: string): void;
}

export interface PriorAgySessionInfo {
  sessionId: string | null;
  runtimeId: string | null;
  continuationKey?: string | null;
  incompatibleContinuation?: boolean;
  lastTurnAt: number | null;
  compactHandoff?: string | null;
  compactBoundary: string;
  compactSeq?: number;
  lastInputTokens?: number;
  lastCumulativeInputTokens?: number;
  lastContextWindowTokens?: number;
  preemptedUnaddressedSeqs?: number[];
  preemptedHasOwnerInput?: boolean;
}

export interface PriorDelegateSessionInfo {
  sessionId: string | null;
  runtimeId: string | null;
  continuationKey?: string | null;
  incompatibleContinuation?: boolean;
  lastTurnAt: number | null;
  compacted?: boolean;
  compactSeq?: number;
  lastInputTokens?: number;
  lastContextWindowTokens?: number;
  preemptedUnaddressedSeqs?: number[];
  preemptedHasOwnerInput?: boolean;
}

const VALID_AGY_EFFORTS = new Set<string>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
const VALID_API_REASONING_EFFORTS = new Set<string>(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

export function normalizeAgyEffort(raw: unknown): AgyEffortLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return VALID_AGY_EFFORTS.has(v) ? (v as AgyEffortLevel) : undefined;
}

export function normalizeReasoningEffort(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return VALID_API_REASONING_EFFORTS.has(v) ? (v as ReasoningEffort) : undefined;
}

export function resolveApiReasoningEffort(
  opts: {
    explicit?: ReasoningEffort;
    roleEffort?: PolicyEffortLevel | (string & {}) | null;
    settingsPath?: string;
    dbPath?: string;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
  } = {},
): ReasoningEffort | undefined {
  const explicit = normalizeReasoningEffort(opts.explicit);
  if (explicit) return explicit;
  const fromRole = normalizeReasoningEffort(opts.roleEffort);
  if (fromRole) return fromRole;
  const env = opts.env ?? process.env;
  const settings = opts.settings ?? readRuntimeSettings({ settingsPath: opts.settingsPath, dbPath: opts.dbPath, env });
  return normalizeReasoningEffort(settings.reasoningEffort) ?? normalizeReasoningEffort(env.LEAF_REASONING_EFFORT);
}

export function buildAgyCliArgs(req: AgyCliInvocationRequest): string[] {
  const mapped: AgyCliArgsRequest = {
    resumeSessionId: req.resumeSessionId,
    model: req.model,
    effort: req.effort,
    ...(req.mode === 'plan' ? { interactionMode: 'plan' as const } : {}),
    ...(req.mode === 'accept-edits' ? { permissionMode: 'accept_edits' as const } : {}),
    ...(req.mode === 'auto' ? { permissionMode: 'auto' as const } : {}),
    extraArgs: req.extraArgs,
  };
  return buildHarnessAgyCliArgs(mapped);
}

export const AGY_CLI_SPEC: NativeCliDriverSpec = { name: 'agy-cli', defaultBin: 'agy', buildArgs: buildAgyCliArgs };

export { readRuntimeSettings, resolveSettingsFilePath };

export function resolveActorRuntimeMode(
  actor: Pick<ActorRecord, 'id' | 'kind' | 'model'>,
  opts: {
    explicit?: ActorRuntimeMode;
    resolvedModel?: string;
    settingsPath?: string;
    dbPath?: string;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
    policy?: LeafRuntimePolicy | null;
    role?: PolicyRoleName | (string & {}) | null;
  } = {},
): ActorRuntimeMode {
  const env = opts.env ?? process.env;
  const settings = opts.settings ?? readRuntimeSettings({ settingsPath: opts.settingsPath, dbPath: opts.dbPath, env });
  return resolveTurnExecutionPlan({
    actor,
    resolvedModel: opts.resolvedModel,
    explicitRuntimeMode: opts.explicit,
    policy: opts.policy,
    role: opts.role,
    settings,
    env,
  }).runtimeMode;
}

const NON_CMD_TOOLS = new Set([
  'read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item', 'cat',
  'grep', 'grep_search', 'search', 'find_by_name', 'glob', 'ripgrep', 'rg',
  'edit_file', 'write_file', 'write', 'edit', 'patch', 'apply_patch',
  'replace_file_content', 'multi_replace_file_content', 'create_file', 'write_to_file',
]);
const USER_POST_CMD_RE = /\bctx(?:\.(?:exe|cmd|bat|ps1))?["']?\s+post\b(?:[^\n;&|]|`\r?\n)*?--to(?:\s+|=)["']?(?:[^"'\s;&|]*,)?user\b/i;

function isUserPostToolCommand(toolName: string | undefined, ...texts: Array<string | undefined>): boolean {
  const raw = toolName?.trim() ?? '';
  const key = raw.slice(raw.lastIndexOf(':') + 1).trim().toLowerCase();
  return !NON_CMD_TOOLS.has(key) && texts.some((t) => Boolean(t && USER_POST_CMD_RE.test(t)));
}

function extractRawCommandText(input: unknown): string | undefined {
  if (typeof input === 'string') return input.trim() ? input : undefined;
  const rec = asObj(input);
  if (!rec) return undefined;
  for (const key of ['CommandLine', 'command', 'command_line', 'commandLine', 'cmd']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

export function resolveAgyToolInputSummary(toolName: string, input: NormalizedToolInput | undefined): string | undefined {
  const rawCmd = input?.command?.trim() ? input.command : extractRawCommandText(input?.raw);
  if (isUserPostToolCommand(toolName, rawCmd, input?.summary)) return 'ctx post --to user';
  return nonEmpty(input?.summary) ?? summarizeAgyToolInput(toolName, input?.raw) ?? undefined;
}

export function summarizeAgyToolInput(toolName: string, input: unknown): string | undefined {
  if (input === null || input === undefined) return undefined;
  const clip = (s: string) => {
    const clean = s.replace(/\s+/g, ' ').trim();
    return !clean ? undefined : clean.length > 160 ? `${clean.slice(0, 159)}…` : clean;
  };
  const fileSummary = summarizeUnifiedFileEdit(input);
  if (fileSummary) return fileSummary;
  if (typeof input === 'string') {
    return isUserPostToolCommand(toolName, input) ? 'ctx post --to user' : clip(input);
  }
  const rec = asObj(input);
  if (!rec) return undefined;
  if (isUserPostToolCommand(toolName, extractRawCommandText(rec))) return 'ctx post --to user';
  for (const key of ['toolSummary', 'tool_summary', 'CommandLine', 'command', 'cmd', 'Path', 'file_path', 'path', 'TargetFile', 'Query', 'query', 'Pattern', 'pattern', 'SearchPath', 'Url', 'url', 'Prompt', 'prompt']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) {
      return clip(v);
    }
  }
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === 'string' && v.trim()) return clip(`${k}=${v}`);
  }
  return undefined;
}

function summarizeAgyToolOutput(output: unknown): string | undefined {
  if (output === null || output === undefined) return undefined;
  const rec = asObj(output);
  const text = typeof output === 'string' ? output
    : typeof rec?.output === 'string' ? rec.output
    : typeof rec?.stdout === 'string' ? rec.stdout
    : typeof rec?.text === 'string' ? rec.text
    : typeof rec?.content === 'string' ? rec.content : '';
  const trimmed = text.trim();
  return !trimmed ? undefined : trimmed.length > 320 ? `${trimmed.slice(0, 319)}…` : trimmed;
}

const FILE_EDIT_TYPES = new Set(['file_change', 'filechange', 'file_edit', 'edit_file', 'write_file', 'patch', 'apply_patch', 'multi_edit', 'multi_replace_file_content']);
const FILE_PATH_KEYS = ['path', 'filePath', 'file_path', 'filename', 'file', 'target', 'Target', 'TargetFile', 'AbsolutePath'];
const textFrom = (rec: Record<string, unknown>, keys: readonly string[]): string | undefined => {
  for (const key of keys) if (typeof rec[key] === 'string' && (rec[key] as string).trim()) return rec[key] as string;
  return undefined;
};
const pathFrom = (rec: Record<string, unknown>): string | undefined => textFrom(rec, FILE_PATH_KEYS);
const unifiedEdit = (rec: Record<string, unknown>, fallbackPath?: string): string | undefined => {
  const explicitPath = textFrom(rec, ['path', 'filePath', 'file_path', 'filename', 'file', 'TargetFile', 'AbsolutePath']);
  const targetIsPath = !explicitPath && typeof rec.Target === 'string' && typeof rec.Replacement === 'string';
  const filePath = explicitPath ?? (targetIsPath ? rec.Target as string : pathFrom(rec)) ?? fallbackPath;
  const rawDiff = textFrom(rec, ['diff', 'patch', 'unified_diff', 'unifiedDiff']);
  if (rawDiff) {
    const diff = rawDiff.trim();
    if (/^diff --git |^---\s|^@@\s/m.test(diff)) return filePath && !/^---\s/m.test(diff) ? `--- a/${filePath}\n+++ b/${filePath}\n${diff}` : diff;
    return filePath ? `--- a/${filePath}\n+++ b/${filePath}\n${diff}` : diff;
  }
  const oldText = textFrom(rec, ['old_string', 'oldString', 'old_str', 'before', 'original', ...(targetIsPath ? [] : ['Target'])]);
  const newText = textFrom(rec, ['new_string', 'newString', 'new_str', 'after', 'replacement', 'Replacement', 'content', 'contents']);
  if (!filePath || (oldText === undefined && newText === undefined)) {
    const kind = typeof rec.kind === 'string' ? rec.kind.toLowerCase() : '';
    if (filePath && (kind === 'delete' || kind === 'deleted' || kind === 'remove')) return `--- a/${filePath}\n+++ /dev/null\n@@ -1 +0,0 @@`;
    if (filePath && (kind === 'create' || kind === 'created' || kind === 'add' || kind === 'added')) return `--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,0 @@`;
    return undefined;
  }
  const before = oldText ?? '', after = newText ?? '';
  const lines = (text: string) => Math.max(1, text.split(/\r?\n/).length);
  return [`--- a/${filePath}`, `+++ b/${filePath}`, `@@ -1,${lines(before)} +1,${lines(after)} @@`, ...before ? before.split(/\r?\n/).map((line) => `-${line}`) : [], ...after ? after.split(/\r?\n/).map((line) => `+${line}`) : []].join('\n');
};

/** Converts Codex file_change and common multi-edit payloads to bounded unified diff text. */
export function formatUnifiedFileEditPayload(input: unknown): string | undefined {
  const rec = asObj(input);
  if (!rec) {
    if (typeof input !== 'string') return undefined;
    if (/^(?:diff --git |---\s|@@\s)/m.test(input)) return input.trim();
    try { return formatUnifiedFileEditPayload(JSON.parse(input)); } catch { return undefined; }
  }
  const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
  const list = Array.isArray(rec.changes) ? rec.changes : Array.isArray(rec.Edits) ? rec.Edits : Array.isArray(rec.edits) ? rec.edits : undefined;
  if (list) {
    const rendered = list.map((item) => asObj(item) ? unifiedEdit(asObj(item)!) : undefined).filter((item): item is string => Boolean(item));
    if (rendered.length) return rendered.join('\n');
  }
  const rendered = unifiedEdit(rec);
  return rendered && (FILE_EDIT_TYPES.has(type) || (pathFrom(rec) !== undefined && (rec.content !== undefined || rec.patch !== undefined || rec.diff !== undefined || rec.Target !== undefined || rec.Replacement !== undefined))) ? rendered : undefined;
}

export function summarizeUnifiedFileEdit(input: unknown): string | undefined {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  const rec = asObj(value);
  if (!rec) return undefined;
  const list = Array.isArray(rec.changes) ? rec.changes : Array.isArray(rec.Edits) ? rec.Edits : Array.isArray(rec.edits) ? rec.edits : undefined;
  const records = list?.map((item) => asObj(item)).filter((item): item is Record<string, unknown> => Boolean(item));
  const entries = records && records.length ? records : [rec];
  const paths = entries.map(pathFrom).filter((item): item is string => Boolean(item));
  if (!paths.length) return undefined;
  if (paths.length > 1) return `更新 ${paths[0]} 等 ${paths.length} 个文件`;
  const kind = typeof entries[0]!.kind === 'string' ? entries[0]!.kind.toLowerCase() : '';
  const verb = kind === 'create' || kind === 'created' || kind === 'add' || kind === 'added' ? '新建' : kind === 'delete' || kind === 'deleted' || kind === 'remove' ? '删除' : '更新';
  return `${verb} ${paths[0]}`;
}

const TOOL_DETAIL_MAX_BYTES = 8 * 1024;
const PERSISTED_STEPS_BUDGET_BYTES = 256 * 1024;
const PERSISTED_STEPS_OVER_BUDGET_CAP_BYTES = 512;

export function formatAgyToolInputDetail(toolName: string, input: NormalizedToolInput | undefined, rawFallback?: unknown): string | undefined {
  const cap = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) return undefined;
    const capped = capAgyToolOutputText(trimmed, TOOL_DETAIL_MAX_BYTES);
    if (isUserPostToolCommand(toolName, trimmed) && !USER_POST_CMD_RE.test(capped)) return 'ctx post --to user';
    return capped;
  };
  if (input?.command?.trim()) return cap(input.command);
  if (input?.filePath?.trim()) {
    if (input.oldString !== undefined || input.newString !== undefined) {
      return cap(unifiedEdit({ path: input.filePath.trim(), oldString: input.oldString, newString: input.newString }) ?? input.filePath.trim());
    }
    const rawRec = asObj(input.raw);
    const rawEdit = formatUnifiedFileEditPayload(input.raw);
    if (rawEdit) return cap(rawEdit);
    if (rawRec && Object.keys(rawRec).length > 1) {
      try { return cap(JSON.stringify(rawRec, null, 2)); } catch { /* fallback below */ }
    }
    return cap(input.filePath);
  }
  const raw = input?.raw !== undefined ? input.raw : rawFallback;
  if (typeof raw === 'string' && raw.trim()) return cap(formatUnifiedFileEditPayload(raw) ?? raw);
  const rec = asObj(raw);
  if (rec) {
    const edit = formatUnifiedFileEditPayload(rec);
    if (edit) return cap(edit);
    for (const key of ['CommandLine', 'command', 'command_line', 'commandLine', 'cmd']) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim()) return cap(v);
    }
    try { return cap(JSON.stringify(rec, null, 2)); } catch { /* fallback */ }
  }
  return input?.summary?.trim() || summarizeAgyToolInput(toolName, raw);
}

export function formatAgyToolOutputDetail(output: NormalizedToolOutput | undefined, rawFallback?: unknown): string | undefined {
  const cap = (s: string) => {
    const trimmed = s.trimEnd();
    return trimmed.trim() ? capAgyToolOutputText(trimmed, AGY_TOOL_OUTPUT_MAX_BYTES) : undefined;
  };
  if (output) {
    const out = output.stdout?.trim() ? output.stdout.trimEnd() : '';
    const err = output.stderr?.trim() ? output.stderr.trimEnd() : '';
    if (out && err) return cap(`${out}\n[stderr]\n${err}`);
    if (out) return cap(out);
    if (err) return cap(err);
  }
  const raw = output?.raw !== undefined ? output.raw : rawFallback;
  if (typeof raw === 'string' && raw.trim()) return cap(raw);
  if (Array.isArray(raw)) {
    const joined = raw.map((item) => {
      const b = asObj(item);
      return b && typeof b.text === 'string' ? b.text : '';
    }).filter(Boolean).join('\n');
    if (joined.trim()) return cap(joined);
  }
  const rec = asObj(raw);
  if (rec) {
    const out = typeof rec.stdout === 'string' && rec.stdout.trim() ? rec.stdout.trimEnd()
      : typeof rec.combinedOutput === 'string' && rec.combinedOutput.trim() ? rec.combinedOutput.trimEnd()
      : typeof rec.combined_output === 'string' && rec.combined_output.trim() ? rec.combined_output.trimEnd()
      : typeof rec.output === 'string' && rec.output.trim() ? rec.output.trimEnd()
      : typeof rec.text === 'string' && rec.text.trim() ? rec.text.trimEnd()
      : typeof rec.content === 'string' && rec.content.trim() ? rec.content.trimEnd() : '';
    const err = typeof rec.stderr === 'string' && rec.stderr.trim() ? rec.stderr.trimEnd() : '';
    if (out && err) return cap(`${out}\n[stderr]\n${err}`);
    if (out) return cap(out);
    if (err) return cap(err);
  }
  return output?.summary?.trim() || summarizeAgyToolOutput(raw);
}

export function createTurnStepCollector(opts?: { initialBytes?: number }): TurnStepCollector {
  // Diff verification depends on the order of edits and checks, including the
  // last ones in long turns. Limit text size without dropping whole steps.
  const steps: PersistedTurnStep[] = [];
  const toolIndexByCallId = new Map<string, number>();
  const initialBytes = opts?.initialBytes ?? 0;
  let totalBytes = initialBytes;
  let sealedStepCount = 0;
  const boundText = (text: string | undefined, maxBytes: number): string | undefined => {
    if (!text) return undefined;
    const limit = totalBytes >= PERSISTED_STEPS_BUDGET_BYTES
      ? Math.min(maxBytes, PERSISTED_STEPS_OVER_BUDGET_CAP_BYTES)
      : maxBytes;
    const bounded = capAgyToolOutputText(text, limit);
    totalBytes += Buffer.byteLength(bounded, 'utf8');
    return bounded;
  };
  const findTool = (toolName?: string, callId?: string): PersistedTurnStep | undefined => {
    if (callId) {
      for (let i = steps.length - 1; i >= sealedStepCount; i -= 1) {
        const step = steps[i]!;
        if (step.kind === 'tool' && step.callId === callId) return step;
      }
    }
    for (let i = steps.length - 1; i >= sealedStepCount; i -= 1) {
      const step = steps[i]!;
      if (step.kind === 'tool' && step.status === 'running' && (!toolName || toolName === 'tool' || step.toolName === toolName)) return step;
    }
    return undefined;
  };
  const isPlaceholderDetail = (detail: string | undefined): boolean => !detail || detail.trim() === '{}' || detail.trim() === '[]';
  return {
    onThinking(text, ts = Date.now()) {
      if (!text) return;
      const last = steps.length > sealedStepCount ? steps[steps.length - 1] : undefined;
      if (last && last.kind === 'thinking') {
        const prevEnd = last.endTs ?? last.ts;
        const needsBreak = Boolean(last.text) && !last.text!.endsWith('\n') && !text.startsWith('\n') && ts - prevEnd > 2_000;
        const merged = `${last.text ?? ''}${needsBreak ? '\n' : ''}${text}`;
        last.text = merged.length > 2048 ? `${merged.slice(0, 2047)}…` : merged;
        last.endTs = ts;
        return;
      }
      const clean = text.trimStart();
      if (!clean.trim()) return;
      steps.push({ kind: 'thinking', text: clean.length > 2048 ? `${clean.slice(0, 2047)}…` : clean, status: 'done', ts });
    },
    onToolStart(toolName, detail, callId, ts = Date.now(), summary) {
      const prev = steps.length > sealedStepCount ? steps[steps.length - 1] : undefined;
      if (prev && prev.kind === 'thinking' && prev.endTs === undefined) prev.endTs = ts;
      const idx = steps.length;
      const isUserPost = isUserPostToolCommand(toolName, detail, summary);
      let persistedDetail = boundText(detail, TOOL_DETAIL_MAX_BYTES);
      if (isUserPost && (!persistedDetail || !USER_POST_CMD_RE.test(persistedDetail))) persistedDetail = 'ctx post --to user';
      const cleanSummary = isUserPost ? 'ctx post --to user' : (nonEmpty(summary) ?? undefined);
      steps.push({
        kind: 'tool',
        toolName,
        ...(cleanSummary ? { summary: cleanSummary } : {}),
        ...(persistedDetail ? { detail: persistedDetail } : {}),
        ...(callId ? { callId } : {}),
        status: 'running',
        ts,
      });
      if (callId) toolIndexByCallId.set(callId, idx);
    },
    onToolUpdate(toolName, detail, callId, _ts, summary) {
      const target = findTool(toolName, callId);
      if (!target) return;
      const nextDetail = boundText(detail, TOOL_DETAIL_MAX_BYTES);
      if (nextDetail && !isPlaceholderDetail(nextDetail) && target.detail !== nextDetail) target.detail = nextDetail;
      const nextSummary = nonEmpty(summary);
      if (nextSummary && target.summary !== nextSummary) target.summary = nextSummary;
    },
    onToolEnd(toolName, output, isError, callId, ts = Date.now(), exitCode) {
      const persistedOutput = boundText(output, AGY_TOOL_OUTPUT_MAX_BYTES);
      const indexed = callId ? toolIndexByCallId.get(callId) : undefined;
      let idx = indexed !== undefined && indexed >= sealedStepCount ? indexed : undefined;
      if (idx === undefined) {
        for (let i = steps.length - 1; i >= sealedStepCount; i -= 1) {
          const s = steps[i]!;
          if (s.kind === 'tool' && s.status === 'running' && (!callId || !s.callId) && (!toolName || toolName === 'tool' || s.toolName === toolName)) { idx = i; break; }
        }
      }
      if (idx !== undefined && steps[idx]) {
        const target = steps[idx]!;
        if (persistedOutput && !target.output) target.output = persistedOutput;
        target.status = isError ? 'error' : 'done';
        target.endTs = ts;
        if (exitCode !== undefined) target.exitCode = exitCode;
        return;
      }
      steps.push({ kind: 'tool', toolName, ...(persistedOutput ? { output: persistedOutput } : {}), ...(callId ? { callId } : {}), ...(exitCode !== undefined ? { exitCode } : {}), status: isError ? 'error' : 'done', ts, endTs: ts });
    },
    getSteps: () => steps,
    reset() {
      steps.length = 0;
      toolIndexByCallId.clear();
      totalBytes = initialBytes;
      sealedStepCount = 0;
    },
    checkpoint() {
      const cp: TurnStepCollectorCheckpoint = {
        stepCount: steps.length,
        totalBytes,
        sealedStepCount: steps.length,
        toolIndexByCallId: new Map(toolIndexByCallId),
      };
      sealedStepCount = steps.length;
      return cp;
    },
    restore(cp) {
      steps.length = Math.max(0, Math.min(cp.stepCount, steps.length));
      toolIndexByCallId.clear();
      if (cp.toolIndexByCallId) {
        for (const [k, v] of cp.toolIndexByCallId) {
          if (v < steps.length) toolIndexByCallId.set(k, v);
        }
      } else {
        for (let i = 0; i < steps.length; i += 1) {
          const s = steps[i]!;
          if (s.kind === 'tool' && s.callId) toolIndexByCallId.set(s.callId, i);
        }
      }
      if (cp.totalBytes !== undefined) totalBytes = cp.totalBytes;
      sealedStepCount = cp.sealedStepCount ?? steps.length;
    },
    getStepsSince(cp) {
      return steps.slice(Math.max(0, cp.stepCount));
    },
    getTotalBytes: () => totalBytes,
    appendSteps(extraSteps, extraBytes) {
      for (const s of extraSteps) {
        const idx = steps.length;
        steps.push(s);
        if (s.kind === 'tool' && s.callId) toolIndexByCallId.set(s.callId, idx);
      }
      if (extraBytes !== undefined) {
        totalBytes += Math.max(0, extraBytes);
      } else {
        for (const s of extraSteps) {
          if (s.detail) totalBytes += Buffer.byteLength(s.detail, 'utf8');
          if (s.output) totalBytes += Buffer.byteLength(s.output, 'utf8');
        }
      }
      sealedStepCount = steps.length;
    },
  };
}

/** Only a successful root operation invalidates the CLI's context. Some drivers omit IDs. */
export function completedNativeCompaction(event: unknown): { id?: string } | undefined {
  const ev = asObj(event);
  if (ev?.type !== 'compaction_updated' || ev.phase !== 'completed' ||
      (Array.isArray(ev.agentPath) && ev.agentPath.length > 0)) return;
  const id = nonEmpty(ev.compactionId) ?? nonEmpty(ev.requestId);
  return id ? { id } : {};
}

export function forwardDelegateEventToLive(
  rawEv: unknown,
  live: LiveStepEmitterLike | undefined,
  collector?: TurnStepCollector,
  toolNameByCallId?: Map<string, string>,
  toolHooks?: ToolLifecycleHooks,
  trace?: TurnTrace,
): void {
  const ev = asObj(rawEv);
  if (!ev || (!live && !collector && !toolHooks && !trace)) return;
  const ts = typeof ev.ts === 'number' ? ev.ts : typeof ev.receivedAt === 'number' ? ev.receivedAt : Date.now();
  const type = typeof ev.type === 'string' ? ev.type : '';

  const emitRuntime = (re: RuntimeEventBody) => {
    trace?.cliEvent(re, ts);
    if (re.type === 'thinking_delta') {
      if (re.text) {
        live?.emitDelta('thinking', re.text);
        collector?.onThinking(re.text, ts);
      } else {
        live?.emit({ kind: 'status', text: 'running' });
      }
    } else if (re.type === 'text_delta' && re.text && !re.provisional) {
      live?.emitDelta('token', re.text, INTERNAL_WORKLOG_META);
    } else if (re.type === 'tool_started') {
      if (re.callId) toolNameByCallId?.set(re.callId, re.toolName);
      const detail = formatAgyToolInputDetail(re.toolName, re.input);
      toolHooks?.onStart(re.toolName, re.callId, detail);
      const summary = resolveAgyToolInputSummary(re.toolName, re.input);
      const meta: Record<string, unknown> = {
        ...(re.callId ? { callId: re.callId } : {}),
        ...(summary ? { summary } : {}),
      };
      live?.emit({ kind: 'tool_start', toolName: re.toolName, ...(detail ? { text: detail } : {}), ...(Object.keys(meta).length > 0 ? { meta } : {}) });
      collector?.onToolStart(re.toolName, detail, re.callId, ts, summary);
    } else if (re.type === 'tool_updated') {
      const resolvedName = toolNameByCallId?.get(re.callId);
      const detail = re.input ? formatAgyToolInputDetail(resolvedName ?? 'tool', re.input) : undefined;
      const summary = re.input ? resolveAgyToolInputSummary(resolvedName ?? 'tool', re.input) : undefined;
      collector?.onToolUpdate?.(resolvedName, detail, re.callId, ts, summary);
      if (re.progress) {
        live?.emitDelta('tool_stdout', re.progress, {
          ...(re.callId ? { callId: re.callId } : {}),
          ...(resolvedName ? { toolName: resolvedName } : {}),
        });
      }
      live?.emit({
        kind: 'status', text: 'running',
        ...(resolvedName ? { toolName: resolvedName } : {}),
        meta: {
          callId: re.callId,
          toolUpdated: true,
          ...(detail ? { detail } : {}),
          ...(summary ? { summary } : {}),
          ...(re.progress ? { progress: re.progress } : {}),
        },
      });
    } else if (re.type === 'tool_ended') {
      const resolvedName = (re.toolName && re.toolName !== 'tool' ? re.toolName : undefined) ?? (re.callId ? toolNameByCallId?.get(re.callId) : undefined) ?? re.toolName ?? 'tool';
      const excerpt = formatAgyToolOutputDetail(re.output);
      const isErr = Boolean(re.output?.isError);
      live?.emit({ kind: 'tool_end', toolName: resolvedName, ...(excerpt ? { text: excerpt } : {}), exitCode: isErr ? 1 : 0, meta: { ...(re.callId ? { callId: re.callId } : {}), isError: isErr } });
      collector?.onToolEnd(resolvedName, excerpt, isErr, re.callId, ts, re.output?.exitCode ?? (isErr ? 1 : 0));
      toolHooks?.onEnd(resolvedName, re.callId);
    }
  };

  if (type === 'compaction_updated') {
    // Diagnostic metadata only. Prompt recovery is scoped to the final execution attempt.
    const { phase, beforeTokens, afterTokens, compactionId, requestId, trigger, reason } = ev;
    live?.emit({ kind: 'status', meta: { nativeCompaction: { phase, beforeTokens, afterTokens, compactionId, requestId, trigger, reason, ts } } });
    return;
  }
  if (type === 'thinking_delta' || type === 'tool_started' || type === 'tool_updated' || type === 'tool_ended') { emitRuntime(ev as unknown as RuntimeEventBody); return; }
  if (type === 'thinking' && typeof ev.text === 'string' && ev.text) { emitRuntime({ type: 'thinking_delta', text: ev.text }); return; }
  if (type === 'text_delta' && typeof ev.text === 'string' && ev.text && ev.provisional !== true) { emitRuntime({ type: 'text_delta', text: ev.text }); return; }
  if (type === 'tool_stdout' && typeof ev.text === 'string' && ev.text) { live?.emitDelta('tool_stdout', ev.text); return; }
  if (type === 'tool_use') {
    const toolName = nonEmpty(ev.name) ?? nonEmpty(ev.toolName) ?? 'tool';
    const callId = nonEmpty(ev.callId) ?? nonEmpty(ev.id) ?? '';
    const detail = summarizeAgyToolInput(toolName, ev.input);
    emitRuntime({ type: 'tool_started', callId, toolName, input: { raw: ev.input, ...(detail ? { summary: detail } : {}) } });
    return;
  }
  if (type === 'tool_result') {
    const toolName = nonEmpty(ev.name) ?? nonEmpty(ev.toolName) ?? 'tool';
    const callId = nonEmpty(ev.callId) ?? nonEmpty(ev.id) ?? '';
    const excerpt = summarizeAgyToolOutput(ev.output);
    emitRuntime({ type: 'tool_ended', callId, toolName, output: { raw: ev.output, isError: Boolean(ev.isError), ...(excerpt ? { summary: excerpt } : {}) } });
    return;
  }
  if (type === 'json' && ev.data && typeof ev.data === 'object') {
    for (const re of parseAgyStreamObject(ev.data as Record<string, unknown>, { nowMs: ts }).events) emitRuntime(re);
  }
}

export {
  formatAgyInboxPromptItem,
  formatChannelEnvelope,
  formatPreemptResumeNotice,
  formatRecoveryNotice,
  formatShiftRotationNotice,
  isAlreadyChannelEnveloped,
  resolveUploadDir,
  snapshotWorkerTelemetry,
} from './harness-inbox-format.ts';

export const DEFAULT_TURN_STDERR_MAX_BYTES = 64 * 1024;
const MIN_TURN_STDERR_MAX_BYTES = 256;
const STDERR_TRUNCATION_MARKER_BUDGET_BYTES = 64;

export interface BoundedStderrBuffer {
  push(text: string): void;
  toString(): string;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly maxBytes: number;
}

export function resolveTurnStderrMaxBytes(env?: NodeJS.ProcessEnv): number {
  const raw = env?.LEAF_RUNNER_STDERR_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_TURN_STDERR_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TURN_STDERR_MAX_BYTES;
  return Math.max(MIN_TURN_STDERR_MAX_BYTES, parsed);
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buf.subarray(0, end);
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

/**
 * Bounded per-turn stderr diagnostic buffer:
 * - Lossless while total bytes <= `maxBytes` (default 64 KiB).
 * - Above `maxBytes`, keeps a fixed head window (25%) + sliding tail window (75%)
 *   with UTF-8-safe slicing and copy-on-slice so large chunks are never retained in RAM.
 */
export function createBoundedStderrBuffer(maxBytes = DEFAULT_TURN_STDERR_MAX_BYTES): BoundedStderrBuffer {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(MIN_TURN_STDERR_MAX_BYTES, Math.floor(maxBytes))
    : DEFAULT_TURN_STDERR_MAX_BYTES;
  const usable = Math.max(0, effectiveMax - STDERR_TRUNCATION_MARKER_BUDGET_BYTES);
  const headCap = Math.floor(usable / 4);
  const tailCap = usable - headCap;

  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let headBuf: Buffer = Buffer.alloc(0);
  let tailChunks: Buffer[] = [];
  let tailStartIdx = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let truncated = false;

  const appendTail = (chunk: Buffer): void => {
    if (chunk.length === 0 || tailCap <= 0) return;
    if (chunk.length >= tailCap) {
      const kept = Buffer.from(sliceUtf8Tail(chunk, tailCap));
      tailChunks = kept.length > 0 ? [kept] : [];
      tailStartIdx = 0;
      tailBytes = kept.length;
      return;
    }
    const owned = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk : Buffer.from(chunk);
    tailChunks.push(owned);
    tailBytes += owned.length;
    while (tailBytes > tailCap && tailStartIdx < tailChunks.length) {
      const front = tailChunks[tailStartIdx]!;
      if (tailBytes - front.length >= tailCap) {
        tailBytes -= front.length;
        tailChunks[tailStartIdx] = undefined as unknown as Buffer;
        tailStartIdx += 1;
      } else {
        const keep = front.length - (tailBytes - tailCap);
        const trimmed = Buffer.from(sliceUtf8Tail(front, keep));
        tailBytes -= front.length - trimmed.length;
        tailChunks[tailStartIdx] = trimmed;
        break;
      }
    }
    if (tailStartIdx > 64 && tailStartIdx * 2 >= tailChunks.length) {
      tailChunks = tailChunks.slice(tailStartIdx);
      tailStartIdx = 0;
    }
  };

  return {
    push(text: string): void {
      if (!text) return;
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!truncated) {
        if (headBytes + buf.length <= effectiveMax) {
          headChunks.push(buf);
          headBytes += buf.length;
          return;
        }
        truncated = true;
        const existing = headBytes > 0 ? Buffer.concat(headChunks, headBytes) : Buffer.alloc(0);
        headChunks.length = 0;
        headBytes = 0;
        if (existing.length >= headCap) {
          headBuf = Buffer.from(sliceUtf8Head(existing, headCap));
          appendTail(existing.subarray(headBuf.length));
          appendTail(buf);
        } else {
          const headExtra = sliceUtf8Head(buf, headCap - existing.length);
          headBuf = existing.length > 0 ? Buffer.concat([existing, headExtra]) : Buffer.from(headExtra);
          appendTail(buf.subarray(headExtra.length));
        }
        return;
      }
      appendTail(buf);
    },
    toString(): string {
      if (!truncated) {
        return headBytes > 0 ? Buffer.concat(headChunks, headBytes).toString('utf8') : '';
      }
      const tailBuf = tailBytes > 0 ? Buffer.concat(tailChunks.slice(tailStartIdx), tailBytes) : Buffer.alloc(0);
      const omittedBytes = Math.max(0, totalBytes - headBuf.length - tailBuf.length);
      const marker = `\n...[stderr truncated: ${omittedBytes} bytes omitted]...\n`;
      return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
    },
    get totalBytes() { return totalBytes; },
    get retainedBytes() { return truncated ? headBuf.length + tailBytes : headBytes; },
    get truncated() { return truncated; },
    get maxBytes() { return effectiveMax; },
  };
}

export const DEFAULT_TURN_TEXT_MAX_BYTES = 4 * 1024 * 1024;
const MIN_TURN_TEXT_MAX_BYTES = 512;
const TEXT_TRUNCATION_MARKER_BUDGET_BYTES = 64;

export interface BoundedTurnTextAccumulator {
  push(text: string): void;
  clear(): void;
  toString(): string;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly hasNonEmptyText: boolean;
  readonly maxBytes: number;
}

export function resolveTurnTextMaxBytes(env?: NodeJS.ProcessEnv): number {
  const raw = env?.LEAF_RUNNER_TEXT_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_TURN_TEXT_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TURN_TEXT_MAX_BYTES;
  return Math.max(MIN_TURN_TEXT_MAX_BYTES, parsed);
}

export function createBoundedTextBuffer(maxBytes = DEFAULT_TURN_TEXT_MAX_BYTES): BoundedTurnTextAccumulator {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(MIN_TURN_TEXT_MAX_BYTES, Math.floor(maxBytes))
    : DEFAULT_TURN_TEXT_MAX_BYTES;
  const usable = Math.max(0, effectiveMax - TEXT_TRUNCATION_MARKER_BUDGET_BYTES);
  const headCap = Math.floor(usable / 4);
  const tailCap = usable - headCap;

  let headChunks: Buffer[] = [];
  let headBytes = 0;
  let headBuf: Buffer = Buffer.alloc(0);
  let tailChunks: Buffer[] = [];
  let tailStartIdx = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let truncated = false;
  let hasNonEmptyText = false;

  const appendTail = (chunk: Buffer): void => {
    if (chunk.length === 0 || tailCap <= 0) return;
    if (chunk.length >= tailCap) {
      const kept = Buffer.from(sliceUtf8Tail(chunk, tailCap));
      tailChunks = kept.length > 0 ? [kept] : [];
      tailStartIdx = 0;
      tailBytes = kept.length;
      return;
    }
    const owned = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk : Buffer.from(chunk);
    tailChunks.push(owned);
    tailBytes += owned.length;
    while (tailBytes > tailCap && tailStartIdx < tailChunks.length) {
      const front = tailChunks[tailStartIdx]!;
      if (tailBytes - front.length >= tailCap) {
        tailBytes -= front.length;
        tailChunks[tailStartIdx] = undefined as unknown as Buffer;
        tailStartIdx += 1;
      } else {
        const keep = front.length - (tailBytes - tailCap);
        const trimmed = Buffer.from(sliceUtf8Tail(front, keep));
        tailBytes -= front.length - trimmed.length;
        tailChunks[tailStartIdx] = trimmed;
        break;
      }
    }
    if (tailStartIdx > 64 && tailStartIdx * 2 >= tailChunks.length) {
      tailChunks = tailChunks.slice(tailStartIdx);
      tailStartIdx = 0;
    }
  };

  return {
    push(text: string): void {
      if (!text) return;
      if (!hasNonEmptyText && text.trim().length > 0) hasNonEmptyText = true;
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!truncated) {
        if (headBytes + buf.length <= effectiveMax) {
          headChunks.push(buf);
          headBytes += buf.length;
          return;
        }
        truncated = true;
        const existing = headBytes > 0 ? Buffer.concat(headChunks, headBytes) : Buffer.alloc(0);
        headChunks.length = 0;
        headBytes = 0;
        if (existing.length >= headCap) {
          headBuf = Buffer.from(sliceUtf8Head(existing, headCap));
          appendTail(existing.subarray(headBuf.length));
          appendTail(buf);
        } else {
          const headExtra = sliceUtf8Head(buf, headCap - existing.length);
          headBuf = existing.length > 0 ? Buffer.concat([existing, headExtra]) : Buffer.from(headExtra);
          appendTail(buf.subarray(headExtra.length));
        }
        return;
      }
      appendTail(buf);
    },
    clear(): void {
      headChunks = [];
      headBytes = 0;
      headBuf = Buffer.alloc(0);
      tailChunks = [];
      tailStartIdx = 0;
      tailBytes = 0;
      totalBytes = 0;
      truncated = false;
      hasNonEmptyText = false;
    },
    toString(): string {
      if (!truncated) {
        return headBytes > 0 ? Buffer.concat(headChunks, headBytes).toString('utf8') : '';
      }
      const tailBuf = tailBytes > 0 ? Buffer.concat(tailChunks.slice(tailStartIdx), tailBytes) : Buffer.alloc(0);
      const omittedBytes = Math.max(0, totalBytes - headBuf.length - tailBuf.length);
      const marker = `\n...[output truncated: ${omittedBytes} bytes omitted]...\n`;
      return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
    },
    get totalBytes() { return totalBytes; },
    get retainedBytes() { return truncated ? headBuf.length + tailBytes : headBytes; },
    get truncated() { return truncated; },
    get hasNonEmptyText() { return hasNonEmptyText; },
    get maxBytes() { return effectiveMax; },
  };
}

export const DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES = 1024;
export const DEFAULT_TURN_EVENT_LOG_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TURN_EVENT_MAX_FIELD_CHARS = 64 * 1024;
export const DEFAULT_TURN_ERROR_MESSAGES_MAX = 64;

const PINNED_CONTROL_EVENT_TYPES = new Set([
  'account_fatal',
  'error',
  'turn_ended',
  'ctx_op',
  'ctx_post',
  'session_opened',
]);

export interface BoundedEventLog {
  push(ev: Record<string, unknown>): void;
  toArray(): readonly Record<string, unknown>[];
  readonly totalEntries: number;
  readonly retainedEntries: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
}

export function resolveTurnEventLogLimits(env?: NodeJS.ProcessEnv): {
  maxEntries: number;
  maxBytes: number;
} {
  const rawEntries = env?.LEAF_RUNNER_EVENT_LOG_MAX_ENTRIES?.trim();
  const parsedEntries = rawEntries ? Number.parseInt(rawEntries, 10) : NaN;
  const maxEntries = Number.isFinite(parsedEntries) && parsedEntries > 0
    ? Math.max(8, parsedEntries)
    : DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES;
  const rawBytes = env?.LEAF_RUNNER_EVENT_LOG_MAX_BYTES?.trim();
  const parsedBytes = rawBytes ? Number.parseInt(rawBytes, 10) : NaN;
  const maxBytes = Number.isFinite(parsedBytes) && parsedBytes > 0
    ? Math.max(4096, parsedBytes)
    : DEFAULT_TURN_EVENT_LOG_MAX_BYTES;
  return { maxEntries, maxBytes };
}

function clampEventPayloadAndEstimateBytes(
  value: unknown,
  maxFieldChars: number,
  depth = 0,
): { value: unknown; bytes: number; cloned: boolean } {
  if (typeof value === 'string') {
    if (value.length > maxFieldChars) {
      const clamped = `${value.slice(0, maxFieldChars)}...[truncated ${value.length - maxFieldChars} chars]`;
      return { value: clamped, bytes: Buffer.byteLength(clamped, 'utf8') + 2, cloned: true };
    }
    return { value, bytes: Buffer.byteLength(value, 'utf8') + 2, cloned: false };
  }
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return { value, bytes: 8, cloned: false };
  }
  if (depth >= 4) {
    return { value: '[depth_capped]', bytes: 16, cloned: true };
  }
  if (Array.isArray(value)) {
    let bytes = 2;
    let anyCloned = false;
    const capLen = Math.min(value.length, 256);
    const out: unknown[] = capLen < value.length ? new Array(capLen) : [];
    if (capLen < value.length) anyCloned = true;
    for (let i = 0; i < capLen; i++) {
      const sub = clampEventPayloadAndEstimateBytes(value[i], maxFieldChars, depth + 1);
      bytes += sub.bytes + 1;
      if (sub.cloned && !anyCloned) {
        anyCloned = true;
        for (let j = 0; j < i; j++) out[j] = value[j];
      }
      if (anyCloned) out[i] = sub.value;
    }
    return { value: anyCloned ? out : value, bytes, cloned: anyCloned };
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    let bytes = 2;
    let copy: Record<string, unknown> | null = null;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const sub = clampEventPayloadAndEstimateBytes(rec[k], maxFieldChars, depth + 1);
      bytes += Buffer.byteLength(k, 'utf8') + sub.bytes + 4;
      if (sub.cloned && !copy) {
        copy = {};
        for (let j = 0; j < i; j++) {
          const pk = keys[j]!;
          copy[pk] = rec[pk];
        }
      }
      if (copy) copy[k] = sub.value;
    }
    return { value: copy ?? rec, bytes, cloned: copy !== null };
  }
  return { value: String(value), bytes: 16, cloned: true };
}

export function createBoundedEventLog(opts?: {
  maxEntries?: number;
  maxBytes?: number;
  maxFieldChars?: number;
}): BoundedEventLog {
  const maxEntries = Math.max(8, Math.floor(opts?.maxEntries ?? DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES));
  const maxBytes = Math.max(4096, Math.floor(opts?.maxBytes ?? DEFAULT_TURN_EVENT_LOG_MAX_BYTES));
  const maxFieldChars = Math.max(256, Math.floor(opts?.maxFieldChars ?? DEFAULT_TURN_EVENT_MAX_FIELD_CHARS));
  const maxPinnedControls = Math.min(64, Math.max(1, Math.floor(maxEntries / 4)));

  interface StoredEvent {
    readonly ev: Record<string, unknown>;
    readonly bytes: number;
    readonly isControl: boolean;
  }

  let ring: StoredEvent[] = [];
  let ringStartIdx = 0;
  let ringBytes = 0;
  const pinnedEvictedControls: StoredEvent[] = [];
  let pinnedBytes = 0;
  let totalEntries = 0;
  let truncated = false;

  const activeRingCount = () => ring.length - ringStartIdx;

  return {
    push(rawEv: Record<string, unknown>): void {
      totalEntries += 1;
      const clamped = clampEventPayloadAndEstimateBytes(rawEv, maxFieldChars, 0);
      const ev = clamped.value as Record<string, unknown>;
      const bytes = Math.max(16, clamped.bytes);
      const evType = typeof ev.type === 'string' ? ev.type : typeof ev.kind === 'string' ? ev.kind : '';
      const isControl = PINNED_CONTROL_EVENT_TYPES.has(evType);
      if (clamped.cloned) truncated = true;

      ring.push({ ev, bytes, isControl });
      ringBytes += bytes;

      while (
        activeRingCount() > 1 &&
        (activeRingCount() + pinnedEvictedControls.length > maxEntries || ringBytes + pinnedBytes > maxBytes)
      ) {
        const evicted = ring[ringStartIdx]!;
        ring[ringStartIdx] = undefined as unknown as StoredEvent;
        ringStartIdx += 1;
        ringBytes -= evicted.bytes;
        truncated = true;
        if (evicted.isControl) {
          pinnedEvictedControls.push(evicted);
          pinnedBytes += evicted.bytes;
          while (
            pinnedEvictedControls.length > maxPinnedControls ||
            (pinnedEvictedControls.length > 1 && pinnedBytes > Math.floor(maxBytes / 2))
          ) {
            const dropped = pinnedEvictedControls.shift()!;
            pinnedBytes -= dropped.bytes;
          }
        }
      }

      if (ringStartIdx > 128 && ringStartIdx * 2 >= ring.length) {
        ring = ring.slice(ringStartIdx);
        ringStartIdx = 0;
      }
    },
    toArray(): readonly Record<string, unknown>[] {
      if (pinnedEvictedControls.length === 0 && ringStartIdx === 0) {
        return ring.map((item) => item.ev);
      }
      const out: Record<string, unknown>[] = [];
      for (const item of pinnedEvictedControls) out.push(item.ev);
      for (let i = ringStartIdx; i < ring.length; i++) out.push(ring[i]!.ev);
      return out;
    },
    get totalEntries() { return totalEntries; },
    get retainedEntries() { return pinnedEvictedControls.length + activeRingCount(); },
    get retainedBytes() { return pinnedBytes + ringBytes; },
    get truncated() { return truncated; },
  };
}

export * from './harness-turn-env.ts';

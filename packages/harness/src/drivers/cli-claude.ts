// Pure Claude CLI argument and stream adapter helpers used by CLI fallback and OAR bridging.

import path from 'node:path';
import { SYSTEM_PROTECTED_ROOTS } from '../../../platform/src/index.ts';
import {
  hasModelFlagArg,
  isHarnessEffort,
  type HarnessEffort,
  type HarnessSandboxMode,
  type RuntimePermissionMode,
} from '../contracts/driver.ts';
import type { ClassifiedFailure } from '../contracts/failure.ts';
import type { NormalizedToolInput, NormalizedToolOutput, RuntimeEventBody, TaskStatus, TaskType } from '../contracts/records.ts';
import {
  AGY_TOOL_OUTPUT_MAX_BYTES,
  capAgyToolOutputText,
  capWireValue,
  normalizeAgyUsage,
  normalizeToolInput,
} from './agy-stream-json.ts';
import {
  asJsonObject as asObj, classifyStreamJsonWireError, nonEmptyString as nonEmpty,
  parseStreamJsonObjectLine, pushContentBlockDeltaEvents, stripModelPrefixes,
  type StreamJsonLineAdapter, type StreamJsonParsedLine,
} from './stream-json-session.ts';

const CLAUDE_TASK_TYPES: Readonly<Record<string, TaskType>> = {
  local_bash: 'shell', local_agent: 'agent', remote_agent: 'agent',
  in_process_teammate: 'agent', mcp_task: 'tool', local_workflow: 'workflow',
};
const CLAUDE_TASK_STATUSES: Readonly<Record<string, TaskStatus>> = {
  pending: 'pending', running: 'running', paused: 'paused',
  completed: 'completed', failed: 'failed', killed: 'stopped', stopped: 'stopped',
};

function parseClaudeTaskSystemMessage(message: Record<string, unknown>): RuntimeEventBody[] {
  if (message.type !== 'system') return [];
  const taskId = nonEmpty(message.task_id) ?? nonEmpty(message.taskId);
  if (!taskId) return [];
  const subtype = typeof message.subtype === 'string' ? message.subtype : '';
  const asBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
  if (subtype === 'task_started') {
    const nativeType = nonEmpty(message.task_type) ?? nonEmpty(message.taskType) ?? undefined;
    const description = nonEmpty(message.description) ?? undefined;
    const toolCallId = nonEmpty(message.tool_use_id) ?? nonEmpty(message.toolCallId) ?? undefined;
    const childSessionId = nonEmpty(message.child_session_id) ?? nonEmpty(message.childSessionId) ?? undefined;
    const model = nonEmpty(message.model) ?? undefined;
    const background = asBool(message.is_backgrounded ?? message.background);
    const ambient = asBool(message.ambient);
    return [{
      type: 'task_started', taskId, taskType: nativeType ? (CLAUDE_TASK_TYPES[nativeType] ?? 'other') : 'other',
      ...(nativeType ? { nativeType } : {}), ...(description ? { description } : {}),
      ...(toolCallId ? { toolCallId } : {}), ...(childSessionId ? { childSessionId } : {}),
      ...(model ? { model } : {}), ...(background !== undefined ? { background } : {}),
      ...(ambient !== undefined ? { ambient } : {}),
    }];
  }
  if (subtype === 'task_updated') {
    const patch = asObj(message.patch) ?? message;
    const status = typeof patch.status === 'string' ? CLAUDE_TASK_STATUSES[patch.status] : undefined;
    const background = asBool(patch.is_backgrounded ?? patch.background);
    const description = nonEmpty(patch.description) ?? undefined;
    const error = nonEmpty(patch.error) ?? undefined;
    return [{ type: 'task_updated', taskId, ...(status ? { status } : {}), ...(background !== undefined ? { background } : {}), ...(description ? { description } : {}), ...(error ? { error } : {}) }];
  }
  if (subtype === 'task_progress') {
    const description = nonEmpty(message.description);
    return description ? [{ type: 'task_updated', taskId, description }] : [];
  }
  if (subtype === 'task_notification') {
    const status = typeof message.status === 'string' ? CLAUDE_TASK_STATUSES[message.status] : undefined;
    if (status !== 'completed' && status !== 'failed' && status !== 'stopped') return [];
    const summary = nonEmpty(message.summary) ?? undefined;
    const output = nonEmpty(message.output) ?? undefined;
    const outputFile = nonEmpty(message.output_file) ?? nonEmpty(message.outputFile) ?? undefined;
    return [{ type: 'task_ended', taskId, status, ...(output ? { output } : {}), ...(summary ? { summary } : {}), ...(outputFile ? { outputFile } : {}) }];
  }
  return [];
}

// Matches upstream @botiverse/oar/dist/runtimes/claude/effort.js (`CLAUDE_EFFORT_LEVELS`).
const VALID_CLAUDE_EFFORTS = new Set<HarnessEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const CLAUDE_NO_EFFORT_MODEL_RE = /(?:^|[\/_.-])haiku(?:$|[\/_.-])/i;

/** True when a Claude model takes no reasoning effort (e.g. Haiku returns `applied.effort === null`). */
export function isClaudeNoEffortModel(rawModel: string | null | undefined): boolean {
  const normalized = normalizeClaudeModelName(rawModel);
  const candidate = normalized ?? nonEmpty(rawModel);
  return Boolean(candidate && CLAUDE_NO_EFFORT_MODEL_RE.test(candidate));
}

/** Validates a requested effort against Claude's native scale without silently rewriting levels. */
export function normalizeClaudeCliEffort(
  effort: HarnessEffort | undefined,
  model?: string | null,
): HarnessEffort | undefined {
  if (!effort || !isHarnessEffort(effort) || effort === 'none') return undefined;
  if (isClaudeNoEffortModel(model)) return undefined;
  return VALID_CLAUDE_EFFORTS.has(effort) ? effort : undefined;
}
const BARE_CLAUDE_ALIASES = new Set<string>([
  'claude', 'claude-code', 'claude-cli', 'claude-oneshot', 'claude-stream-json',
  'oar-claude', 'claude-oar', 'claude-persistent',
]);
const SENTINEL_DEFAULT_MODELS = new Set<string>(['default', 'auto', 'none', 'mock']);
const FOREIGN_MODEL_PREFIXES = [
  'mock/', 'delegate:', 'api:',
  'agy/', 'agy-cli/', 'agy-stream-json/', 'agy-acp/', 'agy-oar/', 'oar-agy/', 'antigravity/', 'antigravity-acp/',
  'codex/', 'codex-cli/', 'codex-exec/', 'codex-exec-oneshot/', 'codex-app-server/', 'codex-oar/', 'oar-codex/', 'codex-persistent/',
  'opencode/', 'opencode-acp/', 'opencode-oar/', 'oar-opencode/',
  'devin/', 'devin-cli/', 'devin-acp/', 'devin-oar/', 'oar-devin/',
] as const;
const FOREIGN_BARE_ALIASES = new Set<string>([
  'agy', 'agy-cli', 'agy-acp', 'agy-oar', 'oar-agy', 'antigravity', 'antigravity-acp', 'agy-stream-json',
  'codex', 'codex-cli', 'codex-exec', 'codex-exec-oneshot', 'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent',
  'opencode', 'opencode-acp', 'opencode-oar', 'oar-opencode',
  'devin', 'devin-cli', 'devin-acp', 'devin-oar', 'oar-devin',
]);
const CLAUDE_MODEL_PREFIXES = [
  'claude-stream-json/', 'claude-oneshot/', 'claude-code/', 'claude-cli/',
  'oar-claude/', 'claude-oar/', 'claude-persistent/', 'claude/',
] as const;
export const CLAUDE_RO_DISALLOWED = ['Edit', 'Write', 'NotebookEdit'] as const;
export const CLAUDE_DEFAULT_CLI_ARGS: readonly string[] = ['-p', '--output-format', 'stream-json', '--verbose'];
const WRITING_TOOL_RE = /(?:write|edit|patch|replace|create|delete|remove|notebook|bash|shell|exec)/i;

export interface ClaudeCliArgsRequest {
  readonly resumeSessionId?: string | null;
  readonly model?: string;
  readonly effort?: HarnessEffort;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly permissionMode?: RuntimePermissionMode;
  readonly interactionMode?: 'default' | 'plan';
  readonly disallowedTools?: readonly string[];
  readonly additionalReadOnlyDirs?: readonly string[];
  /** Optional pre-rendered custom template head args (operator `LEAF_DELEGATE_CLAUDE_ARGS` / `customSpec.argsTemplate`). */
  readonly baseArgs?: readonly string[];
  /** Optional trailing prompt tokens (e.g. `['-p', prompt]` or `[prompt]`) kept after injected/extra args. */
  readonly tailArgs?: readonly string[];
  readonly modelFlag?: string;
  readonly resumeFlag?: string;
  readonly effortFlag?: string;
  readonly skipModelInjection?: boolean;
  readonly skipResumeInjection?: boolean;
  readonly skipEffortInjection?: boolean;
  readonly extraArgs?: readonly string[];
}

export interface ParseClaudeStreamLineOptions {
  readonly nowMs?: number;
  readonly contextWindow?: number;
}

export interface ClaudeParsedLineResult extends StreamJsonParsedLine {
  readonly sourceType?: 'system' | 'stream_event' | 'assistant' | 'user' | 'result' | 'error' | 'other';
  readonly streamEventType?: string;
  readonly messageId?: string;
  readonly usageScope?: 'step' | 'result';
}

export function normalizeClaudeModelName(rawModel: string | null | undefined): string | undefined {
  return stripModelPrefixes(
    rawModel,
    (lower) =>
      BARE_CLAUDE_ALIASES.has(lower) ||
      SENTINEL_DEFAULT_MODELS.has(lower) ||
      FOREIGN_BARE_ALIASES.has(lower) ||
      FOREIGN_MODEL_PREFIXES.some((prefix) => lower.startsWith(prefix)),
    CLAUDE_MODEL_PREFIXES,
  );
}

function rewriteClaudeTokens(
  tokens: readonly string[],
  requiredDisallowed: ReadonlySet<string>,
  clampReadOnly: boolean,
): { args: string[]; hasPermMode: boolean; hasDisallowed: boolean } {
  const out: string[] = [];
  let hasPermMode = false;
  let hasDisallowed = false;
  const mergeCsv = (csv: string): string => {
    const merged = new Set<string>(requiredDisallowed);
    for (const item of csv.split(',').map((s) => s.trim()).filter(Boolean)) merged.add(item);
    return [...merged].join(',');
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      out.push(...tokens.slice(i));
      break;
    }
    if (clampReadOnly) {
      if (
        tok === '--dangerously-skip-permissions' ||
        tok.startsWith('--dangerously-skip-permissions=') ||
        tok === '--allow-dangerously-skip-permissions' ||
        tok.startsWith('--allow-dangerously-skip-permissions=')
      ) continue;
      if (tok === '--permission-mode') { hasPermMode = true; out.push('--permission-mode', 'plan'); if (i + 1 < tokens.length) i += 1; continue; }
      if (tok.startsWith('--permission-mode=')) { hasPermMode = true; out.push('--permission-mode=plan'); continue; }
    }
    if ((tok === '--disallowedTools' || tok === '--disallowed-tools') && i + 1 < tokens.length) {
      hasDisallowed = true;
      out.push(tok, mergeCsv(tokens[++i]!));
      continue;
    }
    if (tok.startsWith('--disallowedTools=')) {
      hasDisallowed = true;
      out.push(`--disallowedTools=${mergeCsv(tok.slice('--disallowedTools='.length))}`);
      continue;
    }
    if (tok.startsWith('--disallowed-tools=')) {
      hasDisallowed = true;
      out.push(`--disallowed-tools=${mergeCsv(tok.slice('--disallowed-tools='.length))}`);
      continue;
    }
    out.push(tok);
  }
  return { args: out, hasPermMode, hasDisallowed };
}

export function clampClaudeReadOnlyTokens(
  tokens: readonly string[],
  extraDisallowed?: readonly string[],
): { args: string[]; hasPermMode: boolean; hasDisallowed: boolean } {
  const baseDisallowed = new Set<string>(CLAUDE_RO_DISALLOWED);
  for (const item of extraDisallowed ?? []) { const t = nonEmpty(item); if (t) baseDisallowed.add(t); }
  return rewriteClaudeTokens(tokens, baseDisallowed, true);
}

function mergeClaudeDisallowedToolsTokens(
  tokens: readonly string[],
  requiredDisallowed: readonly string[],
): { args: string[]; hasDisallowed: boolean } {
  const required = new Set<string>();
  for (const item of requiredDisallowed) { const t = nonEmpty(item); if (t) required.add(t); }
  if (required.size === 0) return { args: [...tokens], hasDisallowed: false };
  const { args, hasDisallowed } = rewriteClaudeTokens(tokens, required, false);
  return { args, hasDisallowed };
}

function hasBalancedParensAndBrackets(s: string): boolean {
  const stack: string[] = [];
  for (const ch of s) {
    if (ch === '(') stack.push(')');
    else if (ch === '[') stack.push(']');
    else if (ch === ')' || ch === ']') {
      if (stack.pop() !== ch) return false;
    }
  }
  return stack.length === 0;
}

// --add-dir also allows edits in acceptEdits mode. Match absolute Read rules
// only, skipping roots that cannot be represented literally in the rule grammar.
export function claudeReadOnlyArgs(dirs?: readonly string[]): string[] {
  const rules: string[] = [];
  const seenRules = new Set<string>();
  for (const dir of new Set(dirs)) {
    if (!dir || SYSTEM_PROTECTED_ROOTS.has(dir)) continue;
    let normalized: string;
    if (/^[A-Za-z]:[\\/]/.test(dir)) {
      const winCanonical = dir.replace(/\//g, '\\');
      if (
        !path.win32.isAbsolute(winCanonical) ||
        path.win32.resolve(winCanonical) !== winCanonical ||
        path.win32.dirname(winCanonical) === winCanonical
      ) {
        continue;
      }
      normalized = `/${winCanonical.split('\\').join('/')}`;
      const driveless = normalized.replace(/^\/[A-Za-z]:/i, '').toLowerCase();
      if (
        SYSTEM_PROTECTED_ROOTS.has(winCanonical) ||
        driveless === '' ||
        driveless === '/windows' ||
        driveless === '/windows/system32'
      ) {
        continue;
      }
    } else {
      if (!path.isAbsolute(dir) || path.resolve(dir) !== dir || path.dirname(dir) === dir) continue;
      normalized = dir.split(path.sep).join('/').replace(/^([a-z]:)\//i, '/$1/');
    }
    if (
      normalized.startsWith('//') ||
      !/^\/(?:[A-Za-z]:\/)?[\p{L}\p{N}._~+@ ()[\]/-]+$/u.test(normalized) ||
      !hasBalancedParensAndBrackets(normalized)
    ) {
      continue;
    }
    const rule = `Read(/${normalized}/**)`;
    if (!seenRules.has(rule)) {
      seenRules.add(rule);
      rules.push(rule);
    }
  }
  return rules.length ? ['--allowedTools', ...rules] : [];
}

export function buildClaudeCliArgs(req: ClaudeCliArgsRequest): string[] {
  const isReadOnly = req.sandboxMode === 'read_only' || req.interactionMode === 'plan';
  const model = normalizeClaudeModelName(req.model);
  const resume = nonEmpty(req.resumeSessionId);
  const validEffort = normalizeClaudeCliEffort(req.effort, model);
  const isCustomBase = req.baseArgs !== undefined;

  let head = isCustomBase ? [...req.baseArgs!] : [...CLAUDE_DEFAULT_CLI_ARGS];
  let extraArgs = [...(req.extraArgs ?? [])];
  const tail = req.tailArgs ? [...req.tailArgs] : [];
  const injected: string[] = [];

  const resumeFlag = req.resumeFlag ?? '--resume';
  const modelFlag = req.modelFlag ?? '--model';
  const effortFlag = req.effortFlag ?? '--effort';
  if (!isCustomBase) {
    if (resume && resumeFlag && !req.skipResumeInjection) injected.push(resumeFlag, resume);
    if (model && modelFlag && !req.skipModelInjection) injected.push(modelFlag, model);
  } else {
    if (model && modelFlag && !req.skipModelInjection && !hasModelFlagArg(head, modelFlag)) injected.push(modelFlag, model);
    if (resume && resumeFlag && !req.skipResumeInjection && !head.includes(resumeFlag)) injected.push(resumeFlag, resume);
  }
  if (validEffort && effortFlag && !req.skipEffortInjection && !head.includes(effortFlag)) injected.push(effortFlag, validEffort);

  const requestedDisallowed: string[] = [];
  const seenRequested = new Set<string>();
  for (const tool of req.disallowedTools ?? []) {
    const t = nonEmpty(tool);
    if (t && !seenRequested.has(t)) {
      seenRequested.add(t);
      requestedDisallowed.push(t);
    }
  }

  const disallowed = new Set<string>();
  if (isReadOnly) {
    const headClamped = clampClaudeReadOnlyTokens(head, requestedDisallowed);
    const extraClamped = clampClaudeReadOnlyTokens(extraArgs, requestedDisallowed);
    head = headClamped.args;
    extraArgs = extraClamped.args;
    if (!headClamped.hasPermMode && !extraClamped.hasPermMode) injected.push('--permission-mode', 'plan');
    if (!headClamped.hasDisallowed && !extraClamped.hasDisallowed) {
      for (const tool of CLAUDE_RO_DISALLOWED) disallowed.add(tool);
      for (const tool of requestedDisallowed) disallowed.add(tool);
    }
  } else {
    if (!isCustomBase) {
      if (req.permissionMode === 'accept_edits') injected.push('--permission-mode', 'acceptEdits');
      else if (req.permissionMode !== 'supervised' && (req.sandboxMode === 'full_access' || req.permissionMode === 'full_access' || req.permissionMode === 'auto')) {
        injected.push('--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions');
      } else if (req.permissionMode !== 'supervised' && req.sandboxMode === 'workspace_write') {
        injected.push('--permission-mode', 'acceptEdits');
      }
    }
    if (requestedDisallowed.length > 0) {
      const headMerged = mergeClaudeDisallowedToolsTokens(head, requestedDisallowed);
      const extraMerged = mergeClaudeDisallowedToolsTokens(extraArgs, requestedDisallowed);
      head = headMerged.args;
      extraArgs = extraMerged.args;
      if (!headMerged.hasDisallowed && !extraMerged.hasDisallowed) {
        for (const tool of requestedDisallowed) disallowed.add(tool);
      }
    }
  }
  const roArgs = claudeReadOnlyArgs(req.additionalReadOnlyDirs);
  if (disallowed.size > 0) injected.push('--disallowedTools', [...disallowed].join(','));

  const preTail =
    tail.length > 0 && (injected.length > 0 || extraArgs.length > 0 || roArgs.length > 0)
      ? [...head, ...injected, ...extraArgs]
      : [...head, ...injected, ...extraArgs];
  if (roArgs.length === 0) {
    return tail.length > 0 && (injected.length > 0 || extraArgs.length > 0)
      ? [...head, ...injected, ...extraArgs, ...tail]
      : [...head, ...tail, ...injected, ...extraArgs];
  }
  // Place variadic `--allowedTools <rules...>` immediately before the first subsequent option
  // flag so that flag terminates the rule list and `--allowedTools` never swallows positional `tail`.
  const firstFlagIdx = preTail.findIndex((arg) => arg !== '--' && arg.startsWith('-'));
  if (firstFlagIdx !== -1) {
    preTail.splice(firstFlagIdx, 0, ...roArgs);
    return [...preTail, ...tail];
  }
  if (tail.length > 0 && tail[0] !== '--' && !tail[0]!.startsWith('-')) {
    return [...preTail, ...roArgs, '--', ...tail];
  }
  return [...preTail, ...roArgs, ...tail];
}

function normalizeClaudeToolInput(raw: unknown, toolName?: string): NormalizedToolInput | undefined {
  return normalizeToolInput(raw, toolName, capWireValue);
}

function normalizeClaudeToolOutput(raw: unknown, isError: boolean): NormalizedToolOutput {
  let text: string | undefined;
  if (typeof raw === 'string') text = raw;
  else if (Array.isArray(raw)) {
    const parts = raw.map((b) => (asObj(b) && typeof asObj(b)!.text === 'string' ? String(asObj(b)!.text) : '')).filter(Boolean);
    if (parts.length > 0) text = parts.join('\n');
  } else {
    const rec = asObj(raw);
    if (rec && typeof rec.stdout === 'string') text = rec.stdout;
    else if (rec && typeof rec.text === 'string') text = rec.text;
    else if (rec && typeof rec.content === 'string') text = rec.content;
  }
  const stdout = text !== undefined ? capAgyToolOutputText(text, AGY_TOOL_OUTPUT_MAX_BYTES) : undefined;
  return { raw: capWireValue(raw), isError, ...(stdout !== undefined ? { stdout } : {}) };
}

function classifyClaudeError(obj: Record<string, unknown>, nowMs: number, fallbackMsg?: string): ClassifiedFailure {
  const subtypeCode = typeof obj.subtype === 'string' && obj.subtype.startsWith('error') ? obj.subtype : undefined;
  return classifyStreamJsonWireError(obj, nowMs, {
    fallbackMsg,
    fallbackCode: subtypeCode,
    includeErrorsArray: true,
  });
}

/** Pure NDJSON line parser normalizing Claude Code `--output-format stream-json` frames into RuntimeEventBody[]. */
export function parseClaudeStreamLine(line: string, opts: ParseClaudeStreamLineOptions = {}): ClaudeParsedLineResult {
  const nowMs = opts.nowMs ?? Date.now();
  const decoded = parseStreamJsonObjectLine(line, 'claude');
  if (!decoded.ok) return { ...decoded.result, sourceType: 'other' };
  const obj = decoded.obj;

  const kind = typeof obj.type === 'string' ? obj.type : '';
  const events: RuntimeEventBody[] = [];
  let externalSessionId: string | undefined;
  let usageScope: 'step' | 'result' | undefined;
  let failure: ClassifiedFailure | undefined;

  const pushUsage = (rawUsage: unknown, scope: 'step' | 'result', extraCost?: unknown) => {
    const usageKind = scope === 'step' ? 'step' : 'turn_total';
    const usage = normalizeAgyUsage(rawUsage, extraCost, { cacheSemantics: 'additive', usageKind });
    if (!usage) return;
    usageScope = scope;
    events.push({
      type: 'usage_updated',
      usage,
      usageKind,
      ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
      ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
    });
  };

  if (kind === 'system') {
    const taskEvents = parseClaudeTaskSystemMessage(obj);
    if (taskEvents.length > 0) {
      const subtype = nonEmpty(obj.subtype);
      return {
        frameType: subtype ? `claude/system:${subtype}` : 'claude/system',
        native: obj,
        events: taskEvents,
        sourceType: 'system',
      };
    }
    // Claude emits this frame after native context compaction has completed.
    // OAR's stream-json projection treats the boundary as completion rather
    // than a start signal, so preserve the same runtime event semantics here.
    const subtype = nonEmpty(obj.subtype);
    if (subtype === 'compact_boundary') {
      const metadata = asObj(obj.compact_metadata);
      const trigger = nonEmpty(metadata?.trigger);
      events.push({
        type: 'compaction_updated',
        phase: 'completed',
        ...(trigger ? { trigger } : {}),
      });
    }
    const sid = nonEmpty(obj.session_id) ?? nonEmpty(obj.sessionId) ?? undefined;
    if (sid) {
      externalSessionId = sid;
      events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(obj.resumed) });
    }
    const model = nonEmpty(obj.model);
    if (model) events.push({ type: 'config_updated', model, agentInitiated: false });
    const isInitSystem = subtype === 'init' || externalSessionId !== undefined;
    return {
      frameType: subtype ? `claude/system:${subtype}` : 'claude/system',
      native: obj, events, sourceType: 'system',
      ...(externalSessionId ? { externalSessionId } : {}),
      ...(isInitSystem ? { sessionReady: true } : {}),
    };
  }

  if (kind === 'stream_event') {
    const ev = asObj(obj.event);
    const evType = typeof ev?.type === 'string' ? ev.type : '';
    let messageId: string | undefined;
    if (ev && evType === 'content_block_start') {
      const cb = asObj(ev.content_block);
      if (cb?.type === 'tool_use') {
        const name = nonEmpty(cb.name) ?? 'tool';
        const input = normalizeClaudeToolInput(cb.input, name);
        events.push({ type: 'tool_started', callId: nonEmpty(cb.id) ?? 'tool:0', toolName: name, writing: WRITING_TOOL_RE.test(name), ...(input ? { input } : {}) });
      } else if (cb?.type === 'thinking' && typeof cb.thinking === 'string' && cb.thinking) {
        events.push({ type: 'thinking_delta', text: cb.thinking });
      }
    } else if (ev && evType === 'content_block_delta') {
      pushContentBlockDeltaEvents(ev.delta, events);
    } else if (ev && evType === 'message_start') {
      const msg = asObj(ev.message);
      messageId = nonEmpty(msg?.id) ?? undefined;
      if (msg?.usage) pushUsage(msg.usage, 'step');
    } else if (ev && evType === 'message_delta') {
      if (ev.usage) pushUsage(ev.usage, 'step');
    }
    return {
      frameType: evType ? `claude/stream_event:${evType}` : 'claude/stream_event',
      native: obj, events, sourceType: 'stream_event',
      ...(evType ? { streamEventType: evType } : {}),
      ...(messageId ? { messageId } : {}),
      ...(usageScope ? { usageScope } : {}),
    };
  }

  if (kind === 'assistant') {
    const sid = nonEmpty(obj.session_id) ?? nonEmpty(obj.sessionId) ?? undefined;
    if (sid) externalSessionId = sid;
    const msg = asObj(obj.message);
    const messageId = nonEmpty(msg?.id) ?? undefined;
    if (msg) {
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          const block = asObj(item);
          if (!block) continue;
          if (block.type === 'thinking') {
            const t = typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : '';
            if (t) events.push({ type: 'thinking_delta', text: t });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
            events.push({ type: 'text_delta', text: block.text });
          } else if (block.type === 'tool_use') {
            const name = nonEmpty(block.name) ?? 'tool';
            const input = normalizeClaudeToolInput(block.input);
            events.push({ type: 'tool_started', callId: nonEmpty(block.id) ?? 'tool:0', toolName: name, writing: WRITING_TOOL_RE.test(name), ...(input ? { input } : {}) });
          }
        }
      } else if (typeof msg.content === 'string' && msg.content) {
        events.push({ type: 'text_delta', text: msg.content });
      }
      pushUsage(msg.usage ?? obj.usage, 'step');
    }
    return {
      frameType: 'claude/assistant', native: obj, events, sourceType: 'assistant',
      ...(externalSessionId ? { externalSessionId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(usageScope ? { usageScope } : {}),
    };
  }

  if (kind === 'user') {
    const msg = asObj(obj.message);
    if (msg && Array.isArray(msg.content)) {
      for (const item of msg.content) {
        const block = asObj(item);
        if (block?.type === 'tool_result') {
          const callId = nonEmpty(block.tool_use_id) ?? nonEmpty(block.call_id) ?? 'tool:0';
          const toolName = nonEmpty(block.name) ?? undefined;
          const isError = Boolean(block.is_error ?? block.isError);
          events.push({ type: 'tool_ended', callId, ...(toolName ? { toolName } : {}), output: normalizeClaudeToolOutput(block.content ?? block.output, isError) });
        }
      }
    }
    return { frameType: 'claude/user', native: obj, events, sourceType: 'user' };
  }

  if (kind === 'result') {
    const sid = nonEmpty(obj.session_id) ?? nonEmpty(obj.sessionId) ?? undefined;
    if (sid) {
      externalSessionId = sid;
      events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(obj.resumed) });
    }
    pushUsage(obj.usage, 'result', obj.total_cost_usd ?? obj.cost_usd);
    const finalText = typeof obj.result === 'string' ? obj.result : typeof obj.text === 'string' ? obj.text : undefined;
    const isErr =
      obj.is_error === true ||
      obj.isError === true ||
      (typeof obj.subtype === 'string' && obj.subtype.startsWith('error')) ||
      (typeof obj.error === 'string' && obj.error.trim().length > 0) ||
      asObj(obj.error) !== null ||
      (Array.isArray(obj.errors) && obj.errors.length > 0);
    if (isErr) {
      const subtypeLabel = nonEmpty(obj.subtype);
      const fallbackErr = nonEmpty(finalText) ?? (subtypeLabel ? `Claude CLI failed (${subtypeLabel})` : 'Claude CLI returned an error result');
      failure = classifyClaudeError(obj, nowMs, fallbackErr);
      events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
    } else {
      events.push({ type: 'turn_ended', outcome: 'completed', ...(finalText !== undefined ? { finalText } : {}) });
    }
    return {
      frameType: 'claude/result', native: obj, events, sourceType: 'result',
      ...(externalSessionId ? { externalSessionId } : {}),
      ...(usageScope ? { usageScope } : {}),
      ...(failure ? { failure } : {}),
    };
  }

  if (kind === 'error') {
    failure = classifyClaudeError(obj, nowMs);
    events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
    return { frameType: 'claude/error', native: obj, events, sourceType: 'error', failure };
  }

  return { frameType: kind ? `claude/${kind}` : 'claude/json', native: obj, events, sourceType: 'other' };
}

/** Stateful per-turn line adapter preventing stream_event + split assistant duplicate emissions and step usage inflation. */
export function createClaudeStreamLineAdapter(opts: Pick<ParseClaudeStreamLineOptions, 'contextWindow'> = {}): StreamJsonLineAdapter {
  let announcedSid: string | null = null;
  const toolNames = new Map<string, string>();
  const streamedToolCallIds = new Set<string>();
  const usageHighWaterByMessageId = new Map<
    string,
    { input: number; output: number; cacheRead: number; cacheWrite: number; thinking: number; costCents: number }
  >();
  let currentMessageId: string | null = null;
  let remainingStreamedText = '';
  let remainingStreamedThinking = '';
  let sawStepUsage = false;
  let latestStepContextTokens: number | undefined;
  let stepCostCents = 0;

  const resetStreamedMessageState = (nextMsgId: string | null) => {
    currentMessageId = nextMsgId;
    remainingStreamedText = '';
    remainingStreamedThinking = '';
    streamedToolCallIds.clear();
  };

  const dedupAssistantChunk = (incoming: string, remaining: string): { emit: string; nextRemaining: string } => {
    if (!incoming) return { emit: '', nextRemaining: remaining };
    if (!remaining) return { emit: incoming, nextRemaining: '' };
    if (remaining.startsWith(incoming)) {
      return { emit: '', nextRemaining: remaining.slice(incoming.length) };
    }
    if (incoming.startsWith(remaining)) {
      return { emit: incoming.slice(remaining.length), nextRemaining: '' };
    }
    return { emit: incoming, nextRemaining: remaining };
  };

  const reconcileStepUsage = (
    ev: Extract<RuntimeEventBody, { type: 'usage_updated' }>,
    usageMsgId: string | null,
  ): Extract<RuntimeEventBody, { type: 'usage_updated' }> | null => {
    sawStepUsage = true;
    const ctx = ev.contextTokens ?? ev.usage.contextTokens;
    if (ctx !== undefined && ctx > 0) latestStepContextTokens = ctx;
    if (!usageMsgId) {
      if (ev.usage.costCents !== undefined && ev.usage.costCents > 0) {
        stepCostCents = Math.round((stepCostCents + ev.usage.costCents) * 1e6) / 1e6;
      }
      return ev;
    }

    const u = ev.usage;
    const curInput = u.inputTokens;
    const curOutput = u.outputTokens;
    const curCacheRead = u.cacheReadTokens ?? 0;
    const curCacheWrite = u.cacheWriteTokens ?? 0;
    const curThinking = u.thinkingTokens ?? 0;
    const curCost = u.costCents ?? 0;
    const prev = usageHighWaterByMessageId.get(usageMsgId);
    if (!prev) {
      usageHighWaterByMessageId.set(usageMsgId, {
        input: curInput,
        output: curOutput,
        cacheRead: curCacheRead,
        cacheWrite: curCacheWrite,
        thinking: curThinking,
        costCents: curCost,
      });
      if (curCost > 0) stepCostCents = Math.round((stepCostCents + curCost) * 1e6) / 1e6;
      return ev;
    }

    const dIn = Math.max(0, curInput - prev.input);
    const dOut = Math.max(0, curOutput - prev.output);
    const dCr = Math.max(0, curCacheRead - prev.cacheRead);
    const dCw = Math.max(0, curCacheWrite - prev.cacheWrite);
    const dThink = Math.max(0, curThinking - prev.thinking);
    const dCost =
      u.costCents !== undefined ? Math.max(0, Math.round((u.costCents - prev.costCents) * 1e6) / 1e6) : 0;
    if (dIn + dOut + dCr + dCw + dThink === 0 && dCost === 0) return null;

    prev.input += dIn;
    prev.output += dOut;
    prev.cacheRead += dCr;
    prev.cacheWrite += dCw;
    prev.thinking += dThink;
    prev.costCents = Math.round((prev.costCents + dCost) * 1e6) / 1e6;
    if (dCost > 0) stepCostCents = Math.round((stepCostCents + dCost) * 1e6) / 1e6;
    const deltaTotal = dIn + dOut + dCr + dCw + dThink;
    const effectiveCtx = ev.contextTokens ?? u.contextTokens ?? latestStepContextTokens;
    const { contextTokens: _ignoredCtx, ...evBase } = ev;
    return {
      ...evBase,
      usageKind: 'step',
      ...(effectiveCtx !== undefined ? { contextTokens: effectiveCtx } : {}),
      usage: {
        inputTokens: dIn,
        outputTokens: dOut,
        totalTokens: deltaTotal,
        usageKind: 'step',
        ...(dThink > 0 ? { thinkingTokens: dThink } : {}),
        ...(dCr > 0 ? { cacheReadTokens: dCr } : {}),
        ...(dCw > 0 ? { cacheWriteTokens: dCw } : {}),
        ...(effectiveCtx !== undefined ? { contextTokens: effectiveCtx } : {}),
        ...(dCost > 0 ? { costCents: dCost } : {}),
      },
    };
  };

  return {
    parseLine(line: string, nowMs: number): StreamJsonParsedLine {
      const parsed = parseClaudeStreamLine(line, { nowMs, contextWindow: opts.contextWindow });
      const events: RuntimeEventBody[] = [];

      if (parsed.sourceType === 'stream_event' && parsed.streamEventType === 'message_start') {
        resetStreamedMessageState(parsed.messageId ?? null);
      } else if (parsed.sourceType === 'assistant' && parsed.messageId) {
        if (currentMessageId !== null && parsed.messageId !== currentMessageId) {
          resetStreamedMessageState(parsed.messageId);
        } else if (currentMessageId === null) {
          currentMessageId = parsed.messageId;
        }
      }

      for (const ev of parsed.events) {
        if (ev.type === 'session_opened') {
          if (announcedSid === ev.externalSessionId && !ev.resumed) continue;
          announcedSid = ev.externalSessionId;
          events.push(ev);
          continue;
        }
        if (parsed.sourceType === 'stream_event') {
          if (ev.type === 'text_delta') remainingStreamedText += ev.text;
          else if (ev.type === 'thinking_delta') remainingStreamedThinking += ev.text;
          else if (ev.type === 'tool_started') {
            streamedToolCallIds.add(ev.callId);
            toolNames.set(ev.callId, ev.toolName);
          } else if (ev.type === 'usage_updated') {
            const deltaEv = reconcileStepUsage(ev, parsed.messageId ?? currentMessageId);
            if (!deltaEv) continue;
            events.push(deltaEv);
            continue;
          }
          events.push(ev);
          continue;
        }
        if (parsed.sourceType === 'assistant') {
          if (ev.type === 'text_delta') {
            const deduped = dedupAssistantChunk(ev.text, remainingStreamedText);
            remainingStreamedText = deduped.nextRemaining;
            if (deduped.emit) events.push({ ...ev, text: deduped.emit });
            continue;
          }
          if (ev.type === 'thinking_delta') {
            const deduped = dedupAssistantChunk(ev.text, remainingStreamedThinking);
            remainingStreamedThinking = deduped.nextRemaining;
            if (deduped.emit) events.push({ ...ev, text: deduped.emit });
            continue;
          }
          if (ev.type === 'tool_started') {
            toolNames.set(ev.callId, ev.toolName);
            if (streamedToolCallIds.has(ev.callId)) {
              if (ev.input) events.push({ type: 'tool_updated', callId: ev.callId, input: ev.input });
              continue;
            }
          }
          if (ev.type === 'usage_updated') {
            const deltaEv = reconcileStepUsage(ev, parsed.messageId ?? currentMessageId);
            if (!deltaEv) continue;
            events.push(deltaEv);
            continue;
          }
          events.push(ev);
          continue;
        }
        if (ev.type === 'tool_ended') {
          const resolvedName = ev.toolName && ev.toolName !== 'tool' ? ev.toolName : (toolNames.get(ev.callId) ?? ev.toolName);
          events.push(resolvedName ? { ...ev, toolName: resolvedName } : ev);
          continue;
        }
        if (ev.type === 'usage_updated' && parsed.usageScope === 'result') {
          const mergedCostCents =
            ev.usage.costCents !== undefined ? ev.usage.costCents : (stepCostCents > 0 ? stepCostCents : undefined);
          const mergedCtx =
            sawStepUsage && latestStepContextTokens !== undefined ? latestStepContextTokens : (ev.contextTokens ?? ev.usage.contextTokens);
          events.push({
            ...ev,
            ...(mergedCtx !== undefined ? { contextTokens: mergedCtx } : {}),
            usage: {
              ...ev.usage,
              ...(mergedCtx !== undefined ? { contextTokens: mergedCtx } : {}),
              ...(mergedCostCents !== undefined ? { costCents: mergedCostCents } : {}),
            },
          });
          continue;
        }
        events.push(ev);
      }

      if (parsed.sourceType === 'user' || parsed.sourceType === 'result') {
        resetStreamedMessageState(null);
      }

      return { ...parsed, events };
    },
  };
}

import { hasModelFlagArg, isHarnessEffort, type HarnessEffort, type HarnessSandboxMode, type RuntimePermissionMode } from '../../contracts/driver.ts';
import { isAgyNoEffortModel } from '../../../../platform/src/index.ts';
import { classifyFailure, type ClassifiedFailure } from '../../contracts/failure.ts';
import { asJsonObject as asObj, nonEmptyString as nonEmpty, stripModelPrefixes } from '../stream-json-session.ts';

// Matches `agy --help`: `--effort (low|medium|high|xhigh|max)` (`'none'`/`'minimal'`/`'persistent'` are omitted).
const VALID_AGY_EFFORTS = new Set<HarnessEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
export const WRITING_TOOL_RE = /(?:write|edit|patch|replace|create|delete|remove|run_command|bash|shell|exec)/i;
export const AGY_TOOL_INPUT_MAX_BYTES = 32 * 1024;
export const AGY_TOOL_OUTPUT_MAX_BYTES = 16 * 1024;
export const AGY_MAX_STDIN_FRAME_BYTES = 185_000;
export const AGY_TOOL_INPUT_SUMMARY_MAX_CHARS = 160;
export const AGY_TOOL_OUTPUT_SUMMARY_MAX_CHARS = 320;
export const AGY_NON_CMD_TOOLS = new Set(['read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item', 'cat', 'grep', 'grep_search', 'search', 'find_by_name', 'glob', 'ripgrep', 'rg', 'edit_file', 'write_file', 'write', 'edit', 'patch', 'apply_patch', 'replace_file_content', 'multi_replace_file_content', 'create_file', 'write_to_file']);
export const AGY_USER_POST_RE = /\bctx(?:\.(?:exe|cmd|bat|ps1))?["']?\s+post\b(?:[^\n;&|]|`\r?\n)*?--to(?:\s+|=)["']?(?:[^"'\s;&|]*,)?user\b/i;
const AGY_STANDALONE_QUOTA_NOTICE_RE =
  /^\s*(?:⚠\uFE0F?\s*)?Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.\s*$/u;

export const extractSessionId = (o: Record<string, unknown>): string | null =>
  nonEmpty(o.session_id) ?? nonEmpty(o.sessionId) ?? nonEmpty(o.sessionID) ?? nonEmpty(o.conversation_id) ?? nonEmpty(o.conversationId);

/**
 * Matches agy 1.5.12+/1.5.25 standalone individual-quota synthetic response (emitted with `stop_reason: "end_turn"`
 * and `exitCode: 0` without `error` / `is_error` or model step usage).
 */
export function extractAgyStandaloneQuotaFailure(
  text: string | undefined,
  nowMs: number,
): ClassifiedFailure | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > 512) return null;
  const match = AGY_STANDALONE_QUOTA_NOTICE_RE.exec(text);
  if (!match) return null;
  const seconds =
    Number(match[1] ?? 0) * 3_600 +
    Number(match[2] ?? 0) * 60 +
    Number(match[3] ?? 0);
  const retryAfterMs = seconds * 1_000;
  const base = classifyFailure({ message: text.trim(), observedAtMs: nowMs }, nowMs);
  return {
    ...base,
    kind: 'quota',
    code: base.code ?? 'individual_quota_reached',
    retryable: false,
    retryAfterMs,
    resetsAtMs: nowMs + retryAfterMs,
  };
}

export function hasPositiveUsageTokens(rawUsage: unknown): boolean {
  const rec = asObj(rawUsage);
  if (!rec) return false;
  const fields = [
    rec.input_tokens, rec.inputTokens, rec.prompt_tokens, rec.promptTokens, rec.prompt_token_count,
    rec.output_tokens, rec.outputTokens, rec.completion_tokens, rec.completionTokens, rec.candidates_token_count,
    rec.thinking_tokens, rec.thinkingTokens, rec.thought_tokens, rec.thoughtTokens,
    rec.cache_read_tokens, rec.cache_read_input_tokens, rec.cacheReadTokens, rec.cached_content_token_count,
    rec.cached_input_tokens, rec.cachedInputTokens,
    rec.cache_write_tokens, rec.cache_creation_tokens, rec.cache_creation_input_tokens, rec.cacheWriteTokens,
    rec.total_tokens, rec.totalTokens,
  ];
  return fields.some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

export const AGY_DEFAULT_CLI_ARGS: readonly string[] = [
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'auto', '--dangerously-skip-permissions',
];
export const AGY_ARG_PROMPT_CLI_ARGS: readonly string[] = [
  '--output-format', 'stream-json', '--mode', 'auto', '--dangerously-skip-permissions', '-p', '{{prompt}}',
];

export interface AgyCliArgsRequest {
  readonly resumeSessionId?: string | null;
  readonly model?: string;
  readonly effort?: HarnessEffort;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly permissionMode?: RuntimePermissionMode;
  readonly interactionMode?: 'default' | 'plan';
  /** Optional custom template mode override (replaces `--mode <val>` inside `baseArgs`). */
  readonly mode?: string;
  /** Optional pre-rendered custom template head args (operator `LEAF_DELEGATE_AGY_ARGS` or `promptMode='arg'`). */
  readonly baseArgs?: readonly string[];
  /** Optional trailing prompt tokens kept after injected/extra args. */
  readonly tailArgs?: readonly string[];
  readonly modelFlag?: string;
  readonly resumeFlag?: string;
  readonly effortFlag?: string;
  readonly skipModelInjection?: boolean;
  readonly skipResumeInjection?: boolean;
  readonly skipEffortInjection?: boolean;
  readonly extraArgs?: readonly string[];
}

const AGY_SENTINEL_MODELS = new Set<string>(['default', 'auto', 'none', 'mock', 'agy', 'agy-cli', 'antigravity', 'agy-stream-json']);

const AGY_MODEL_PREFIXES = ['agy-stream-json/', 'agy-cli/', 'antigravity/', 'agy/'] as const;

export function normalizeAgyModelName(rawModel: string | null | undefined): string | undefined {
  return stripModelPrefixes(
    rawModel,
    (lower) => AGY_SENTINEL_MODELS.has(lower) || lower.startsWith('mock/') || lower.startsWith('delegate:') || lower.startsWith('api:'),
    AGY_MODEL_PREFIXES,
  );
}

export function formatAgyStreamJsonInput(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`;
}

export function agyModelHasPinnedEffort(model: string | undefined): boolean {
  return Boolean(model && /-(?:minimal|low|medium|high|xhigh|max)$/i.test(model.trim()));
}

/** Validates a requested effort for direct `agy` CLI without silently rewriting unsupported values. */
export function normalizeAgyCliEffort(
  effort: HarnessEffort | undefined,
  model?: string | null,
): HarnessEffort | undefined {
  if (!effort || !isHarnessEffort(effort) || effort === 'none') return undefined;
  const normalizedModel = normalizeAgyModelName(model);
  if (isAgyNoEffortModel(normalizedModel)) return undefined;
  if (agyModelHasPinnedEffort(normalizedModel)) return undefined;
  return VALID_AGY_EFFORTS.has(effort) ? effort : undefined;
}

function assertNoForbiddenAgyAgentFlag(args: readonly string[]): void {
  if (args.some((arg) => arg === '--agent' || arg.startsWith('--agent='))) {
    throw new Error('Forbidden agy flag "--agent": native agy defaults must not be overridden');
  }
}

function stripAgyEffortTokens(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') {
      out.push(...tokens.slice(i));
      break;
    }
    if (token === '--effort') {
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (token.startsWith('--effort=')) continue;
    out.push(token);
  }
  return out;
}

/**
 * Clamps agy CLI tokens for read-only / plan execution: forces `--mode plan` (blocking `--mode auto`
 * and `--mode accept-edits`) while preserving headless `--dangerously-skip-permissions` so non-TTY
 * read-only workers do not auto-deny read-only shell commands.
 */
export function clampAgyReadOnlyTokens(
  tokens: readonly string[],
): { args: string[]; hasMode: boolean; hasSkipPermissions: boolean } {
  const out: string[] = [];
  let hasMode = false;
  let hasSkipPermissions = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      out.push(...tokens.slice(i));
      break;
    }
    if (tok === '--dangerously-skip-permissions' || tok.startsWith('--dangerously-skip-permissions=')) {
      hasSkipPermissions = true;
      out.push(tok);
      continue;
    }
    if (tok === '--mode') {
      hasMode = true;
      out.push('--mode', 'plan');
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (tok.startsWith('--mode=')) {
      hasMode = true;
      out.push('--mode=plan');
      continue;
    }
    out.push(tok);
  }
  return { args: out, hasMode, hasSkipPermissions };
}

export function buildAgyCliArgs(req: AgyCliArgsRequest): string[] {
  const resume = nonEmpty(req.resumeSessionId);
  const model = normalizeAgyModelName(req.model);
  const isCustomBase = req.baseArgs !== undefined;
  const normalizedMode = nonEmpty(req.mode)?.toLowerCase();
  const isReadOnly =
    req.sandboxMode === 'read_only' ||
    req.interactionMode === 'plan' ||
    normalizedMode === 'plan' ||
    normalizedMode === 'read_only' ||
    normalizedMode === 'read-only';

  let head = isCustomBase ? [...req.baseArgs!] : ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  let extraArgs = [...(req.extraArgs ?? [])];
  if (isCustomBase && req.mode && !isReadOnly) {
    for (let i = 0; i < head.length; i += 1) {
      if (head[i] === '--') break;
      if (head[i] === '--mode' && i + 1 < head.length) {
        head[i + 1] = req.mode;
        i += 1;
      } else if (head[i]!.startsWith('--mode=')) {
        head[i] = `--mode=${req.mode}`;
      }
    }
  }
  const tail = req.tailArgs ? [...req.tailArgs] : [];
  const injected: string[] = [];

  const modelFlag = req.modelFlag ?? '--model';
  const resumeFlag = req.resumeFlag ?? '--resume';
  const effortFlag = req.effortFlag ?? '--effort';
  const validEffort = normalizeAgyCliEffort(req.effort, model);
  if (isAgyNoEffortModel(model)) {
    head = stripAgyEffortTokens(head);
    extraArgs = stripAgyEffortTokens(extraArgs);
  }
  if (!isCustomBase) {
    if (resume && resumeFlag && !req.skipResumeInjection) injected.push(resumeFlag, resume);
    if (model && modelFlag && !req.skipModelInjection) injected.push(modelFlag, model);
    if (validEffort && effortFlag && !req.skipEffortInjection) {
      injected.push(effortFlag, validEffort);
    }
  } else {
    if (model && modelFlag && !req.skipModelInjection && !hasModelFlagArg(head, modelFlag)) injected.push(modelFlag, model);
    if (resume && resumeFlag && !req.skipResumeInjection && !head.includes(resumeFlag)) injected.push(resumeFlag, resume);
    if (validEffort && effortFlag && !req.skipEffortInjection && !head.includes(effortFlag)) {
      injected.push(effortFlag, validEffort);
    }
  }

  if (isReadOnly) {
    const headClamped = clampAgyReadOnlyTokens(head);
    const extraClamped = clampAgyReadOnlyTokens(extraArgs);
    head = headClamped.args;
    extraArgs = extraClamped.args;
    if (!headClamped.hasMode && !extraClamped.hasMode) {
      injected.push('--mode', 'plan');
    }
    if (
      req.permissionMode !== 'supervised' &&
      !headClamped.hasSkipPermissions &&
      !extraClamped.hasSkipPermissions
    ) {
      injected.push('--dangerously-skip-permissions');
    }
  } else if (!isCustomBase) {
    if (req.permissionMode === 'accept_edits') injected.push('--mode', 'accept-edits');
    else if (req.permissionMode === 'auto') injected.push('--mode', 'auto', '--dangerously-skip-permissions');
    else if (req.permissionMode !== 'supervised') injected.push('--dangerously-skip-permissions');
  }

  const args = tail.length > 0 && (injected.length > 0 || extraArgs.length > 0)
    ? [...head, ...injected, ...extraArgs, ...tail]
    : [...head, ...tail, ...injected, ...extraArgs];
  assertNoForbiddenAgyAgentFlag(args);
  return args;
}


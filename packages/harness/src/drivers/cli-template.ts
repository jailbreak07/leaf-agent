// Declarative CLI template specs, arg builder, stream line adapter, and TemplateCliDriver (StreamJsonSessionSpi).
// Single SSOT for non-OAR / operator-overridden CLI providers (`kimi`, `custom`, `devin`/`opencode` CLI fallback,
// and `LEAF_DELEGATE_<P>_ARGS` / `customSpec.argsTemplate` overrides).

import path from 'node:path';
import { lookPath } from '../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions,
  hasModelFlagArg,
  isHarnessEffort,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessEffort,
  type HarnessOpenOptions,
  type HarnessSandboxMode,
  type ProcessSpawner,
} from '../contracts/driver.ts';
import type { RuntimeEventBody } from '../contracts/records.ts';
import { DEFAULT_CANCEL_GRACE_MS } from '../kernel/steer-cancel.ts';
import { withAgyProfileArgs } from '../spawner/agy-home-policy.ts';
import { DEFAULT_LOCAL_SPAWNER } from '../spawner/local-spawner.ts';
import {
  AGY_DEFAULT_CLI_ARGS,
  AGY_MAX_STDIN_FRAME_BYTES,
  buildAgyCliArgs,
  clampAgyReadOnlyTokens,
  formatAgyStreamJsonInput,
  normalizeAgyCliEffort,
  normalizeAgyModelName,
  normalizeAgyUsage,
  normalizeToolInput,
  normalizeToolOutput,
  parseAgyStreamLine,
} from './agy-stream-json.ts';
import {
  CLAUDE_DEFAULT_CLI_ARGS,
  CLAUDE_RO_DISALLOWED,
  buildClaudeCliArgs,
  claudeReadOnlyArgs,
  clampClaudeReadOnlyTokens,
  createClaudeStreamLineAdapter,
  normalizeClaudeCliEffort,
  normalizeClaudeModelName,
} from './cli-claude.ts';
import {
  CODEX_DEFAULT_CLI_ARGS,
  appendCodexImageArgs,
  buildCodexCliArgs,
  clampCodexReadOnlyTokens,
  createCodexStreamLineAdapter,
  normalizeCodexCliEffort,
  normalizeCodexModelName,
} from './cli-codex.ts';
import {
  StreamJsonSessionSpi,
  asJsonObject as asObj,
  classifyStreamJsonWireError,
  nonEmptyString as nonEmpty,
  prepareStreamJsonDriverEnv,
  type StreamJsonLineAdapter,
  type StreamJsonParsedLine,
} from './stream-json-session.ts';

export type CliOutputFormat = 'jsonl' | 'text';
export type CliPromptMode = 'arg' | 'stdin';

/** Prompts larger than 16 KiB automatically switch `{{prompt}}`-tail templates to stdin to avoid Windows 32KB and Linux 128KB argv limits. */
export const CLI_ARG_PROMPT_MAX_BYTES = 16_384;

export interface CliProviderSpec {
  readonly provider: string;
  readonly bin: string;
  readonly argsTemplate: readonly string[];
  readonly outputFormat: CliOutputFormat;
  readonly promptMode: CliPromptMode;
  readonly modelFlag?: string;
  readonly resumeFlag?: string;
  readonly effortFlag?: string;
  /** Optional explicit effort allowlist for custom/template CLI providers. */
  readonly supportedEfforts?: readonly HarnessEffort[];
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export const BUILTIN_CLI_PROVIDER_SPECS: readonly CliProviderSpec[] = [
  { provider: 'agy', bin: 'agy', argsTemplate: AGY_DEFAULT_CLI_ARGS, outputFormat: 'jsonl', promptMode: 'stdin', modelFlag: '--model', resumeFlag: '--resume', effortFlag: '--effort' },
  { provider: 'claude', bin: 'claude', argsTemplate: CLAUDE_DEFAULT_CLI_ARGS, outputFormat: 'jsonl', promptMode: 'stdin', modelFlag: '--model', resumeFlag: '--resume', effortFlag: '--effort' },
  { provider: 'codex', bin: 'codex', argsTemplate: CODEX_DEFAULT_CLI_ARGS, outputFormat: 'jsonl', promptMode: 'stdin', modelFlag: '--model' },
  { provider: 'opencode', bin: 'opencode', argsTemplate: ['run', '--format', 'json', '{{prompt}}'], outputFormat: 'jsonl', promptMode: 'arg', modelFlag: '--model', resumeFlag: '--session' },
  // Devin CLI rejects `--permission-mode autonomous` without `--sandbox`; OS sandbox wraps the child, so use `dangerous`.
  { provider: 'devin', bin: 'devin', argsTemplate: ['--permission-mode', 'dangerous', '--process-model', 'in-process', '-p', '{{prompt}}'], outputFormat: 'text', promptMode: 'arg', modelFlag: '--model', resumeFlag: '--resume' },
  { provider: 'kimi', bin: 'kimi', argsTemplate: ['--print', '--output-format', 'stream-json', '-p', '{{prompt}}'], outputFormat: 'jsonl', promptMode: 'arg', modelFlag: '--model' },
  { provider: 'pi', bin: 'pi', argsTemplate: ['-p', '{{prompt}}'], outputFormat: 'text', promptMode: 'arg', modelFlag: '--model' },
  { provider: 'custom', bin: '', argsTemplate: ['{{prompt}}'], outputFormat: 'jsonl', promptMode: 'arg' },
  { provider: 'mock', bin: 'mock', argsTemplate: [], outputFormat: 'jsonl', promptMode: 'stdin' },
];

const OAR_BIN_ENV_PROVIDERS = new Set(['devin', 'kimi', 'pi']);

/** Canonical bin-override env var lookup order shared by Harness drivers and execd delegate resolution. */
export function resolveCliProviderBinEnvKeys(provider: string): readonly string[] {
  const normalized = provider.trim().toLowerCase();
  const token = normalized.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const keys = [`LEAF_${token}_BIN`, `LEAF_DELEGATE_${token}_BIN`];
  if (OAR_BIN_ENV_PROVIDERS.has(normalized)) {
    keys.push(`OAR_${token}_BIN`);
  }
  return keys;
}

/** Resolves the first non-empty provider binary path from `env` following canonical priority (`LEAF_<P>_BIN` > `LEAF_DELEGATE_<P>_BIN` > `OAR_<P>_BIN`). */
export function resolveCliProviderBinFromEnv(provider: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const key of resolveCliProviderBinEnvKeys(provider)) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

export const CLI_TEMPLATE_CAPABILITIES: HarnessCapabilities = {
  transport: 'stdio',
  supportsResume: true,
  supportsFork: false,
  supportsSteer: 'cancel_resend',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: true,
  supportsLiveModelSwitch: false,
  supportsLiveEffortSwitch: false,
  supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false,
  spawnsPerTurn: true,
  attribution: 'none',
  queue: { durable: false },
  refusedOptions: {
    fork: 'cli-template does not support native session forking',
    systemPrompt: 'cli-template does not accept a separate systemPrompt flag',
    appendSystemPrompt: 'cli-template does not accept appendSystemPrompt',
    mcpServers: 'cli-template does not wire inline mcpServers',
    mcpServerCredentials: 'cli-template does not accept inline MCP credentials',
    disallowedTools: 'cli-template does not support disallowedTools flag',
    additionalDirectories: 'cli-template does not support additionalDirectories flag',
    outputSchema: 'cli-template does not support structured outputSchema',
    maxTokens: 'cli-template does not support maxTokens flag',
    nativePermissions: 'cli-template does not support interactive permission prompts',
    userQuestions: 'cli-template does not support interactive user questions',
    images: 'cli-template does not support image attachments',
  },
};

const { images: _cliTemplateRefusedImages, ...CLI_TEMPLATE_CODEX_REFUSED_OPTIONS } = CLI_TEMPLATE_CAPABILITIES.refusedOptions;
const CLI_TEMPLATE_CODEX_CAPABILITIES: HarnessCapabilities = {
  ...CLI_TEMPLATE_CAPABILITIES,
  refusedOptions: CLI_TEMPLATE_CODEX_REFUSED_OPTIONS,
};

export function renderCliArgsTemplate(
  template: readonly string[],
  vars: Readonly<Record<string, string | undefined>>,
): string[] {
  return template.map((tok) => tok.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, k: string) => vars[k] ?? ''));
}

export interface CliProviderArgsRequest {
  readonly prompt: string;
  readonly cwd: string;
  readonly model?: string;
  readonly conversationId?: string | null;
  readonly effort?: HarnessEffort;
  readonly mode?: string;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly readOnly?: boolean;
  readonly goals?: boolean;
  readonly subagents?: boolean;
  readonly vars?: Readonly<Record<string, string>>;
  readonly additionalWritableDirs?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Returns true when a `CliProviderSpec` turn must deliver `prompt` via child `stdin`
 * (either `spec.promptMode === 'stdin'` or `prompt` exceeds `CLI_ARG_PROMPT_MAX_BYTES`
 * on a trailing-`{{prompt}}` template).
 */
export function shouldPassCliTemplatePromptViaStdin(spec: CliProviderSpec, prompt: string): boolean {
  if (spec.promptMode === 'stdin') return true;
  if (Buffer.byteLength(prompt, 'utf8') <= CLI_ARG_PROMPT_MAX_BYTES) return false;
  const tpl = spec.argsTemplate;
  return (
    tpl.length > 0 &&
    tpl[tpl.length - 1] === '{{prompt}}' &&
    !tpl.slice(0, -1).some((tok) => tok.includes('{{prompt}}'))
  );
}

function stripTrailingPromptTemplateTokens(spec: CliProviderSpec): readonly string[] {
  const tpl = spec.argsTemplate;
  if (tpl.length === 0 || tpl[tpl.length - 1] !== '{{prompt}}') return tpl;
  const prevTok = tpl.length >= 2 ? tpl[tpl.length - 2] : undefined;
  // Keep boolean print switches (`pi -p`, `claude -p`, `agy -p` without `--print`) while
  // stripping value-taking prompt flags (`kimi --print ... -p {{prompt}}`, `--prompt {{prompt}}`).
  const prevIsPromptValueFlag =
    prevTok === '--prompt' ||
    (prevTok === '-p' &&
      spec.provider !== 'pi' &&
      spec.provider !== 'claude' &&
      (spec.provider !== 'agy' || tpl.includes('--print')));
  return tpl.slice(0, prevIsPromptValueFlag ? -2 : -1);
}

/**
 * Single SSOT for rendering CLI provider args from a `CliProviderSpec` template.
 * Delegates `codex`, `claude`, and `agy` to `buildCodexCliArgs` / `buildClaudeCliArgs` / `buildAgyCliArgs`.
 */
export function buildCliProviderArgs(spec: CliProviderSpec, req: CliProviderArgsRequest): string[] {
  const fallbackToStdin = spec.promptMode === 'arg' && shouldPassCliTemplatePromptViaStdin(spec, req.prompt);
  const tpl = fallbackToStdin ? stripTrailingPromptTemplateTokens(spec) : spec.argsTemplate;
  const hasConv = tpl.some((t) => t.includes('{{conversationId}}'));
  const hasModel = tpl.some((t) => t.includes('{{model}}'));
  const hasEffort = tpl.some((t) => t.includes('{{effort}}'));
  const isReadOnly = req.sandboxMode === 'read_only' || req.mode === 'plan' || req.readOnly === true;
  const normModel =
    spec.provider === 'codex' ? normalizeCodexModelName(req.model)
      : spec.provider === 'claude' ? normalizeClaudeModelName(req.model)
        : spec.provider === 'agy' ? normalizeAgyModelName(req.model) : req.model;
  const templateEffort: HarnessEffort | undefined =
    spec.provider === 'codex'
      ? normalizeCodexCliEffort(req.effort)
      : spec.provider === 'claude'
        ? normalizeClaudeCliEffort(req.effort, normModel)
        : spec.provider === 'agy'
          ? normalizeAgyCliEffort(req.effort, normModel)
          : isHarnessEffort(req.effort)
            ? spec.supportedEfforts
              ? spec.supportedEfforts.includes(req.effort)
                ? req.effort
                : undefined
              : req.effort !== 'none' && req.effort !== 'persistent'
                ? req.effort
                : undefined
            : undefined;
  const rendered = renderCliArgsTemplate(tpl, {
    ...(req.vars ?? {}), prompt: req.prompt, model: normModel,
    conversationId: req.conversationId ?? undefined, effort: templateEffort, mode: req.mode, cwd: req.cwd,
  });

  if (spec.provider === 'codex') {
    const lastTok = tpl[tpl.length - 1];
    return buildCodexCliArgs({
      baseArgs: rendered, resumeSessionId: req.conversationId, model: req.model, effort: req.effort,
      sandboxMode: isReadOnly ? 'read_only' : req.sandboxMode,
      permissionMode: req.mode === 'supervised' ? 'supervised' : undefined,
      interactionMode: req.mode === 'plan' ? 'plan' : 'default',
      goals: req.goals, subagents: req.subagents, cwd: req.cwd, additionalWritableDirs: req.additionalWritableDirs, env: req.env, modelFlag: spec.modelFlag ?? '',
      skipModelInjection: hasModel, skipEffortInjection: hasEffort, skipResumeInjection: hasConv,
      preserveTrailingToken: lastTok === '{{prompt}}' || lastTok === '-', imagePaths: req.imagePaths, extraArgs: req.extraArgs,
    });
  }

  const lastIsPrompt = tpl.length > 0 && tpl[tpl.length - 1] === '{{prompt}}';
  const prevIsFlag = lastIsPrompt && tpl.length >= 2 && (tpl[tpl.length - 2] === '-p' || tpl[tpl.length - 2] === '--print' || tpl[tpl.length - 2] === '--prompt');
  const tailLen = lastIsPrompt ? (prevIsFlag ? 2 : 1) : 0;
  const head = tailLen > 0 ? rendered.slice(0, -tailLen) : rendered;
  const tail = tailLen > 0 ? rendered.slice(-tailLen) : [];
  const sharedFlags = {
    baseArgs: head, tailArgs: tail, resumeSessionId: req.conversationId, model: req.model, effort: req.effort,
    modelFlag: spec.modelFlag ?? '', resumeFlag: spec.resumeFlag ?? '', effortFlag: spec.effortFlag ?? '',
    skipModelInjection: hasModel, skipResumeInjection: hasConv, skipEffortInjection: hasEffort, extraArgs: req.extraArgs,
  };

  if (spec.provider === 'claude') {
    return buildClaudeCliArgs({ ...sharedFlags, sandboxMode: isReadOnly ? 'read_only' : req.sandboxMode, interactionMode: req.mode === 'plan' ? 'plan' : 'default' });
  }
  if (spec.provider === 'agy') {
    return buildAgyCliArgs({
      ...sharedFlags,
      sandboxMode: isReadOnly ? 'read_only' : req.sandboxMode,
      interactionMode: req.mode === 'plan' ? 'plan' : 'default',
      mode: req.mode,
    });
  }

  const injected: string[] = [];
  if (normModel && spec.modelFlag && !hasModel && !hasModelFlagArg(head, spec.modelFlag)) injected.push(spec.modelFlag, normModel);
  if (req.conversationId && spec.resumeFlag && !hasConv && !head.includes(spec.resumeFlag)) injected.push(spec.resumeFlag, req.conversationId);
  if (templateEffort && spec.effortFlag && !hasEffort && !head.includes(spec.effortFlag)) injected.push(spec.effortFlag, templateEffort);
  const extraArgs = req.extraArgs ?? [];
  return tail.length > 0 && (injected.length > 0 || extraArgs.length > 0)
    ? [...head, ...injected, ...extraArgs, ...tail]
    : [...head, ...tail, ...injected, ...extraArgs];
}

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

export interface TemplateCliDriverOptions {
  readonly spec: CliProviderSpec;
  readonly id?: string;
  readonly args?: readonly string[];
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly spawner?: ProcessSpawner;
  readonly cancelGraceMs?: number;
  readonly modelPrefixes?: readonly string[];
}

function usesAgyStreamJsonStdin(spec: CliProviderSpec, args: readonly string[], useStdin = spec.promptMode === 'stdin'): boolean {
  if (spec.provider !== 'agy' || !useStdin) return false;
  let explicitInputFormat: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === '--') break;
    if (tok === '--input-format' && i + 1 < args.length) {
      explicitInputFormat = args[++i]!.trim().toLowerCase();
    } else if (tok.startsWith('--input-format=')) {
      explicitInputFormat = tok.slice('--input-format='.length).trim().toLowerCase();
    }
  }
  if (explicitInputFormat !== undefined) {
    return explicitInputFormat === 'stream-json';
  }
  return spec.outputFormat !== 'text';
}

const DANGEROUS_VALUE_FLAGS = new Set([
  '--mode',
  '--sandbox',
  '-s',
  '--add-dir',
  '-c',
  '--config',
  '--permission-mode',
  '--disallowedTools',
  '--disallowed-tools',
]);

function splitPrebuiltPromptTail(
  spec: CliProviderSpec,
  args: readonly string[],
): { readonly head: readonly string[]; readonly tail: readonly string[] } {
  const dashDashIdx = args.indexOf('--');
  if (dashDashIdx !== -1) {
    return { head: args.slice(0, dashDashIdx), tail: args.slice(dashDashIdx) };
  }
  if (spec.provider === 'codex' && args.length > 0 && args[args.length - 1] === '-') {
    return { head: args.slice(0, -1), tail: args.slice(-1) };
  }
  if (spec.promptMode === 'stdin') {
    return { head: args, tail: [] };
  }
  const tpl = spec.argsTemplate;
  const lastIsPrompt = tpl.length > 0 && tpl[tpl.length - 1] === '{{prompt}}';
  const prevTpl = lastIsPrompt && tpl.length >= 2 ? tpl[tpl.length - 2] : undefined;
  const prevIsPromptFlag = prevTpl === '-p' || prevTpl === '--print' || prevTpl === '--prompt';
  if (lastIsPrompt && prevIsPromptFlag && args.length >= 2 && args[args.length - 2] === prevTpl) {
    return { head: args.slice(0, -2), tail: args.slice(-2) };
  }
  if (
    spec.provider !== 'codex' &&
    args.length >= 2 &&
    (args[args.length - 2] === '--prompt' || (spec.provider === 'agy' && args[args.length - 2] === '-p'))
  ) {
    return { head: args.slice(0, -2), tail: args.slice(-2) };
  }
  if (lastIsPrompt && args.length >= 1) {
    const prevArg = args.length >= 2 ? args[args.length - 2] : undefined;
    if (!prevArg || !DANGEROUS_VALUE_FLAGS.has(prevArg)) {
      return { head: args.slice(0, -1), tail: args.slice(-1) };
    }
  }
  return { head: args, tail: [] };
}

function clampPrebuiltReadOnlyArgs(
  spec: CliProviderSpec,
  args: readonly string[],
  permissionMode?: HarnessOpenOptions['permissionMode'],
): string[] {
  if (spec.provider !== 'agy' && spec.provider !== 'codex' && spec.provider !== 'claude') {
    return [...args];
  }
  const { head, tail } = splitPrebuiltPromptTail(spec, args);
  if (spec.provider === 'agy') {
    const clamped = clampAgyReadOnlyTokens(head);
    if (!clamped.hasMode) clamped.args.push('--mode', 'plan');
    if (permissionMode !== 'supervised' && !clamped.hasSkipPermissions) {
      clamped.args.push('--dangerously-skip-permissions');
    }
    return [...clamped.args, ...tail];
  }
  if (spec.provider === 'codex') {
    const clamped = clampCodexReadOnlyTokens(head);
    if (!clamped.hasSandbox) {
      const resumeIdx = clamped.args.indexOf('resume', clamped.args[0] === 'exec' ? 1 : 0);
      if (resumeIdx !== -1) {
        clamped.args.splice(resumeIdx, 0, '--sandbox', 'read-only');
      } else {
        clamped.args.push('--sandbox', 'read-only');
      }
    }
    return [...clamped.args, ...tail];
  }
  const clamped = clampClaudeReadOnlyTokens(head);
  if (!clamped.hasPermMode) clamped.args.push('--permission-mode', 'plan');
  if (!clamped.hasDisallowed) clamped.args.push('--disallowedTools', CLAUDE_RO_DISALLOWED.join(','));
  return [...clamped.args, ...tail];
}

export class TemplateCliDriver implements HarnessDriver {
  readonly id: string;
  readonly transport = 'stdio' as const;
  readonly continuationKey: string;
  private readonly opts: TemplateCliDriverOptions;
  private readonly modelPrefixes: readonly string[];

  constructor(opts: TemplateCliDriverOptions) {
    this.opts = opts;
    this.id = opts.id ?? `cli-${opts.spec.provider}`;
    this.continuationKey = opts.spec.provider;
    this.modelPrefixes = (opts.modelPrefixes ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean);
  }

  matchesModel(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return this.modelPrefixes.some((p) => lower === p || lower.startsWith(`${p}/`));
  }

  private resolveBin(env: NodeJS.ProcessEnv): string {
    const specBin = this.opts.spec.bin.trim();
    const builtinDefault = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === this.opts.spec.provider)?.bin;
    if (specBin && builtinDefault !== undefined && specBin !== builtinDefault) {
      return specBin;
    }
    return resolveCliProviderBinFromEnv(this.opts.spec.provider, env) ?? specBin;
  }

  async probe(env: NodeJS.ProcessEnv = process.env): Promise<DriverInstallation> {
    const effectiveEnv = this.opts.defaultEnv ? { ...this.opts.defaultEnv, ...env } : env;
    const bin = this.resolveBin(effectiveEnv);
    if (!bin) return { driverId: this.id, transport: 'stdio', available: false, missReason: 'not_on_path' };
    const resolved = lookPath(bin, { env: effectiveEnv });
    return { driverId: this.id, transport: 'stdio', available: resolved !== null, ...(resolved ? { binPath: resolved } : { missReason: 'not_on_path' }) };
  }

  capabilities(): HarnessCapabilities {
    return this.opts.spec.provider === 'codex' ? CLI_TEMPLATE_CODEX_CAPABILITIES : CLI_TEMPLATE_CAPABILITIES;
  }

  async open(openOpts: HarnessOpenOptions) {
    const spec = this.opts.spec;
    const caps = this.capabilities();
    const spawner = openOpts.spawner ?? this.opts.spawner ?? DEFAULT_LOCAL_SPAWNER;
    assertSupportedOpenOptions(
      this.id,
      caps,
      { ...openOpts, spawner },
      { hostSandboxMechanism: 'spawner' },
    );
    const providerConfigDir =
      spec.provider === 'codex'
        ? { envVar: 'CODEX_HOME', subdir: '.codex' }
        : spec.provider === 'claude'
          ? { envVar: 'CLAUDE_CONFIG_DIR', subdir: '.claude' }
          : spec.provider === 'kimi'
            ? { envVar: 'KIMI_CODE_HOME', subdir: '.kimi-code' }
            : spec.provider === 'opencode'
              ? { envVar: 'OPENCODE_CONFIG_DIR', subdir: path.join('.config', 'opencode') }
              : spec.provider === 'pi'
                ? { envVar: 'PI_CODING_AGENT_DIR', subdir: path.join('.pi', 'agent') }
                : undefined;
    const preparedEnv = await prepareStreamJsonDriverEnv({
      defaultEnv: this.opts.defaultEnv,
      extraBaseEnv: spec.extraEnv,
      options: openOpts,
      providerConfigDir,
    });
    const isReadOnly = openOpts.sandboxMode === 'read_only' || openOpts.interactionMode === 'plan';
    const requireTerminalResultFrame = spec.outputFormat !== 'text' && (spec.provider === 'agy' || spec.provider === 'claude' || spec.provider === 'codex');
    return new StreamJsonSessionSpi({
      driverId: this.id,
      capabilities: caps,
      initialExternalSessionId: openOpts.sessionId ?? null,
      spawner,
      seededHome: preparedEnv.seededHome,
      cancelGraceMs: this.opts.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
      ...(spec.outputFormat === 'text' ? { stdoutMode: 'text' as const } : {}),
      ...(requireTerminalResultFrame ? { requireTerminalResultFrame: true } : {}),
      buildTurnSpawn: (ctx) => {
        const turnEnv = preparedEnv.resolveTurnEnv(ctx.turnEnv);
        const imagePaths = spec.provider === 'codex'
          ? (ctx.input.artifacts ?? [])
              .filter((a) => a.kind === 'image' && typeof a.path === 'string' && a.path.trim().length > 0)
              .map((a) => a.path!.trim())
          : undefined;
        const baseArgs = this.opts.args
          ? (isReadOnly ? clampPrebuiltReadOnlyArgs(spec, this.opts.args, openOpts.permissionMode) : [...this.opts.args])
          : buildCliProviderArgs(spec, {
              prompt: ctx.input.text, cwd: openOpts.cwd, model: openOpts.model,
              conversationId: ctx.externalSessionId ?? openOpts.sessionId, effort: openOpts.effort,
              mode: openOpts.interactionMode === 'plan' ? 'plan' : openOpts.permissionMode,
              sandboxMode: openOpts.sandboxMode, goals: openOpts.goals, subagents: openOpts.subagents,
              additionalWritableDirs: openOpts.additionalWritableDirs,
              ...(imagePaths?.length ? { imagePaths } : {}),
              extraArgs: openOpts.extraArgs, env: turnEnv,
            });
        const args = this.opts.args && spec.provider === 'codex' && imagePaths?.length
          ? appendCodexImageArgs(baseArgs, imagePaths)
          : baseArgs;
        if (spec.provider === 'claude' && openOpts.additionalReadOnlyDirs?.length) {
          // Preserve wrapper prefixes and terminate the variadic rule list with
          // another option so it cannot consume a positional prompt.
          const flag = args.findIndex(arg => arg.startsWith('-'));
          if (flag !== -1) args.splice(flag, 0, ...claudeReadOnlyArgs(openOpts.additionalReadOnlyDirs));
        }
        const useStdin = this.opts.args
          ? spec.promptMode === 'stdin'
          : shouldPassCliTemplatePromptViaStdin(spec, ctx.input.text);
        const agyStreamJsonStdin = usesAgyStreamJsonStdin(spec, args, useStdin);
        return {
          bin: this.resolveBin(turnEnv),
          args: spec.provider === 'agy'
            ? withAgyProfileArgs(args, preparedEnv.seededHome?.agyProfileDir ?? openOpts.agyProfileDir)
            : args,
          cwd: openOpts.cwd,
          env: turnEnv,
          stdio: useStdin ? 'pipe-all' : 'stdin-ignore',
          ...(useStdin
            ? agyStreamJsonStdin
              ? { stdinPayload: formatAgyStreamJsonInput(ctx.input.text), maxStdinPayloadBytes: AGY_MAX_STDIN_FRAME_BYTES }
              : { stdinPayload: ctx.input.text, closeStdinAfterWrite: true }
            : {}),
          signal: openOpts.signal,
        };
      },
      createLineAdapter: () => createCliTemplateLineAdapter(spec.provider, spec.outputFormat),
    });
  }
}

export function createTemplateCliDriver(opts: TemplateCliDriverOptions): TemplateCliDriver {
  return new TemplateCliDriver(opts);
}

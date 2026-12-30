// Declarative CLI provider specs, capabilities, bin resolution, and template argument builder.

import {
  hasModelFlagArg,
  isHarnessEffort,
  type HarnessCapabilities,
  type HarnessEffort,
  type HarnessSandboxMode,
} from '../../contracts/driver.ts';
import {
  AGY_DEFAULT_CLI_ARGS,
  buildAgyCliArgs,
  normalizeAgyCliEffort,
  normalizeAgyModelName,
} from '../agy-stream-json.ts';
import {
  CLAUDE_DEFAULT_CLI_ARGS,
  buildClaudeCliArgs,
  normalizeClaudeCliEffort,
  normalizeClaudeModelName,
} from '../cli-claude.ts';
import {
  CODEX_DEFAULT_CLI_ARGS,
  buildCodexCliArgs,
  normalizeCodexCliEffort,
  normalizeCodexModelName,
} from '../cli-codex.ts';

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
export const CLI_TEMPLATE_CODEX_CAPABILITIES: HarnessCapabilities = {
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
      subagents: req.subagents, cwd: req.cwd, additionalWritableDirs: req.additionalWritableDirs, env: req.env, modelFlag: spec.modelFlag ?? '',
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

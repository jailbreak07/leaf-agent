import { type HarnessCapabilities, type HarnessOpenOptions, type HarnessSandboxMode, type RuntimePermissionMode } from '../../contracts/driver.ts';
import { nonEmptyString as nonEmpty } from '../stream-json-session.ts';
import { StreamJsonCliDriverBase, type PreparedStreamJsonDriverEnv, type StreamJsonCliDriverOptions, type StreamJsonLineAdapter, type StreamJsonTurnContext } from '../stream-json-session.ts';
import { ensureAgyIsolatedHomeConfig, withAgyProfileArgs } from '../../spawner/agy-home-policy.ts';
import { AGY_ARG_PROMPT_CLI_ARGS, AGY_DEFAULT_CLI_ARGS, AGY_MAX_STDIN_FRAME_BYTES, buildAgyCliArgs, formatAgyStreamJsonInput, normalizeAgyModelName, type AgyCliArgsRequest } from './base.ts';
import { createTurnLineAdapter } from './parser.ts';

export type AgyStreamJsonDriverOptions = StreamJsonCliDriverOptions;

export const AGY_STREAM_JSON_CAPABILITIES: HarnessCapabilities = {
  transport: 'stdio', supportsResume: true, supportsFork: false, supportsSteer: 'cancel_resend',
  supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: true,
  supportsLiveModelSwitch: false, supportsLiveEffortSwitch: false, supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false, supportsPersistentSession: true, spawnsLazilyOnPrompt: true,
  supportsPostEndEarlyCutoff: true,
  attribution: 'none', queue: { durable: false },
  refusedOptions: {
    fork: 'agy stream-json does not support native session forking',
    systemPrompt: 'agy stream-json does not accept a separate systemPrompt flag',
    appendSystemPrompt: 'agy stream-json does not accept appendSystemPrompt',
    mcpServers: 'agy stream-json manages MCP servers via isolated HOME configuration',
    mcpServerCredentials: 'agy stream-json does not accept inline MCP credentials',
    disallowedTools: 'agy stream-json does not support disallowedTools flag',
    additionalDirectories: 'agy stream-json does not support additionalDirectories flag',
    outputSchema: 'agy stream-json does not support structured outputSchema',
    maxTokens: 'agy stream-json does not support maxTokens flag',
    nativePermissions: 'agy stream-json does not support interactive permission prompts',
    userQuestions: 'agy stream-json does not support interactive user questions',
    // Verified against agy 1.5.25 (`printmode.StreamInputUserMessage.PromptText` rejects non-"text" blocks
    // and `runTurn` passes nil media); native agy image input runs over ACP (`oar-agy`).
    images: 'agy stream-json stdin frame accepts text prompts only',
  },
  resumeSemantics: { model: 'next_turn', cwdEnforced: true },
};

export class AgyStreamJsonDriver extends StreamJsonCliDriverBase {
  constructor(opts: AgyStreamJsonDriverOptions = {}) {
    const persistentStdin = opts.persistentStdin !== false;
    const capabilities: HarnessCapabilities = persistentStdin
      ? AGY_STREAM_JSON_CAPABILITIES
      : {
          ...AGY_STREAM_JSON_CAPABILITIES,
          supportsPersistentSession: false,
          spawnsPerTurn: true,
          spawnsLazilyOnPrompt: true,
        };
    super(
      {
        defaultId: 'agy-stream-json',
        continuationKey: 'agy',
        defaultBin: 'agy',
        binEnvVars: ['LEAF_AGY_BIN', 'LEAF_DELEGATE_AGY_BIN'],
        capabilities,
        persistentStdin,
        requireTerminalResultFrame: true,
        maxStdinPayloadBytes: AGY_MAX_STDIN_FRAME_BYTES,
      },
      opts,
    );
  }

  matchesModel(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return lower === 'agy-stream-json' || lower.startsWith('agy-stream-json/');
  }

  normalizeModel(model: string): string {
    return normalizeAgyModelName(model) ?? '';
  }

  protected override async afterPrepareEnv(
    preparedEnv: PreparedStreamJsonDriverEnv,
    options: HarnessOpenOptions,
  ): Promise<void> {
    if (
      options.agyProfileDir ||
      options.homeIsolation?.mode === 'inherit' ||
      options.homeIsolation?.applyAgyIsolationConfig === false
    ) {
      return;
    }
    const candidateHome =
      preparedEnv.seededHome && preparedEnv.seededHome.mode !== 'inherit'
        ? preparedEnv.seededHome.homeDir
        : (() => {
            const explicitHome = nonEmpty(options.env?.HOME);
            const baseHome = nonEmpty(this.opts.defaultEnv?.HOME ?? process.env.HOME);
            return explicitHome && explicitHome !== baseHome ? explicitHome : null;
          })();
    if (!candidateHome) return;
    await ensureAgyIsolatedHomeConfig(candidateHome, {
      baseEnv: this.opts.defaultEnv ?? process.env,
      bestEffort: true,
    });
  }

  protected buildTurnArgs(ctx: StreamJsonTurnContext, options: HarnessOpenOptions): string[] {
    const rawExtra = options.extraArgs ?? [];
    const hasDisableSlashFlag = (tokens: readonly string[]): boolean => {
      for (const arg of tokens) {
        if (arg === '--') break;
        if (arg === '--disable-slash-commands' || arg.startsWith('--disable-slash-commands=')) {
          return true;
        }
      }
      return false;
    };
    const hasDisableSlash = hasDisableSlashFlag(this.baseArgs) || hasDisableSlashFlag(rawExtra);
    const extraArgs = hasDisableSlash ? rawExtra : ['--disable-slash-commands', ...rawExtra];
    return withAgyProfileArgs(buildAgyCliArgs({
      resumeSessionId: ctx.externalSessionId ?? options.sessionId,
      model: options.model,
      effort: options.effort,
      sandboxMode: options.sandboxMode,
      permissionMode: options.permissionMode,
      interactionMode: options.interactionMode,
      extraArgs,
    }), options.agyProfileDir);
  }

  protected override formatStdinPayload(text: string): string {
    return formatAgyStreamJsonInput(text);
  }

  protected createLineAdapter(): StreamJsonLineAdapter {
    return createTurnLineAdapter(this.opts.contextWindow);
  }
}

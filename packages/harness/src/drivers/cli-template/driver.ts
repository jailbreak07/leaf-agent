import { nativeTranscriptReader } from '../../native-transcript.ts';
// TemplateCliDriver implementation (StreamJsonSessionSpi) and prebuilt read-only arg clamping.

import path from 'node:path';
import { lookPath } from '../../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type ProcessSpawner,
} from '../../contracts/driver.ts';
import { DEFAULT_CANCEL_GRACE_MS } from '../../kernel/steer-cancel.ts';
import { withAgyProfileArgs } from '../../spawner/agy-home-policy.ts';
import { DEFAULT_LOCAL_SPAWNER } from '../../spawner/local-spawner.ts';
import {
  AGY_MAX_STDIN_FRAME_BYTES,
  clampAgyReadOnlyTokens,
  formatAgyStreamJsonInput,
} from '../agy-stream-json.ts';
import {
  CLAUDE_RO_DISALLOWED,
  claudeReadOnlyArgs,
  clampClaudeReadOnlyTokens,
} from '../cli-claude.ts';
import {
  appendCodexImageArgs,
  clampCodexReadOnlyTokens,
} from '../cli-codex.ts';
import {
  StreamJsonSessionSpi,
  prepareStreamJsonDriverEnv,
} from '../stream-json-session.ts';
import { createCliTemplateLineAdapter } from './line-adapter.ts';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  CLI_TEMPLATE_CAPABILITIES,
  CLI_TEMPLATE_CODEX_CAPABILITIES,
  buildCliProviderArgs,
  resolveCliProviderBinFromEnv,
  shouldPassCliTemplatePromptViaStdin,
  type CliProviderSpec,
} from './spec-and-args.ts';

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
      readTranscript: nativeTranscriptReader(spec.provider, preparedEnv.childEnv, openOpts.cwd, preparedEnv.seededHome?.agyProfileDir ?? openOpts.agyProfileDir),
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
              sandboxMode: openOpts.sandboxMode, subagents: openOpts.subagents,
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

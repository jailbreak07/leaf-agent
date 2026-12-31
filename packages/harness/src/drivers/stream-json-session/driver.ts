import { nativeTranscriptReader } from '../../native-transcript.ts';
import { StreamJsonSessionOutput } from './streamJsonSessionOutput.ts';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { applyHeadlessPagerEnvInPlace, lookPath } from '../../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions, type DriverInstallation, type HarnessCapabilities, type HarnessDriver,
  type HarnessOpenOptions, type ProcessSpawnRequest, type ProcessSpawner, type SpawnedProcessHandle,
} from '../../contracts/driver.ts';
import { classifyFailure, redactSecrets, type ClassifiedFailure } from '../../contracts/failure.ts';
import type { ControlRequestBody, ControlResponseBody, RawRecord, RuntimeEventBody } from '../../contracts/records.ts';
import type {
  CancelReason, ControlOutcome, HarnessSessionSpi, InteractionHandler, QueueInput,
  RawRecordReplay, RawSubscribeOptions, ResolvedPromptInput,
} from '../../contracts/session.ts';
import { RetainedRecordBuffer } from '../../kernel/retained-record-buffer.ts';
import { DEFAULT_CANCEL_GRACE_MS } from '../../kernel/steer-cancel.ts';
import {
  DEFAULT_STRIPPED_HOST_ENV_KEYS, DEFAULT_STRIPPED_HOST_ENV_PREFIXES,
  isAlwaysStrippedHostSecretKey, isAlwaysStrippedNestedEnvKey,
} from '../../oar/env-hook.ts';
import { applyAgyHomeEnv, ensureProviderConfigDirBestEffort, prepareSeededHome, type SeededHomeHandle } from '../../spawner/home-seeder.ts';
import { DEFAULT_LOCAL_SPAWNER } from '../../spawner/local-spawner.ts';
import {
  DEFAULT_MAX_NDJSON_LINE_BYTES, DEFAULT_MAX_TURN_TEXT_BYTES, MAX_CAPTURED_STDERR_BYTES,
  MAX_RAW_UNSTRUCTURED_STDOUT_BYTES, EXIT_CLOSE_FALLBACK_MS, sliceTextUtf8Safe, stripProxiedSessionLease,
  MIN_MAX_TURN_TEXT_BYTES, MAX_CANCEL_GRACE_MS,
  createBoundedStderrBuffer, createBoundedTurnTextBuffer, createNdjsonLineParser,
  type BoundedStderrBuffer, type BoundedTurnTextBuffer, type ActiveTurnState,
  type PersistentProcessState, type StreamRawObserverEntry,
  type StreamJsonLineAdapter, type StreamJsonParsedLine, type StreamJsonSessionConfig,
  type StreamJsonSessionReadyFrame, type StreamJsonPromptAcceptedFrame, type StreamJsonStdoutMode, type StreamJsonTurnContext,
  type StreamJsonTurnSpawnSpec, nonEmptyString, clampSafeTimerMs, waitBounded,
} from './shared.ts';

export interface StreamJsonCliDriverOptions {
  readonly id?: string;
  readonly bin?: string;
  readonly baseArgs?: readonly string[];
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly spawner?: ProcessSpawner;
  readonly cancelGraceMs?: number;
  readonly contextWindow?: number;
  readonly maxLineBytes?: number;
  /** Opt-in/out override for persistent multi-turn stdin reuse (when supported by the driver). */
  readonly persistentStdin?: boolean;
  readonly now?: () => number;
}

export interface StreamJsonCliDriverSpec {
  readonly defaultId: string;
  readonly continuationKey: string;
  readonly defaultBin: string;
  readonly binEnvVars: readonly string[];
  readonly capabilities: HarnessCapabilities;
  readonly providerConfigDir?: { readonly envVar: string; readonly subdir: string };
  readonly closeStdinAfterWrite?: boolean;
  readonly persistentStdin?: boolean;
  readonly requireTerminalResultFrame?: boolean;
  readonly maxStdinPayloadBytes?: number;
}

interface PrepareStreamJsonDriverEnvParams {
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly extraBaseEnv?: Readonly<Record<string, string>>;
  readonly options: Pick<HarnessOpenOptions, 'env' | 'homeIsolation'>;
  readonly providerConfigDir?: { readonly envVar: string; readonly subdir: string };
}

export interface PreparedStreamJsonDriverEnv {
  readonly childEnv: NodeJS.ProcessEnv;
  readonly seededHome: SeededHomeHandle | null;
  resolveTurnEnv(turnEnvPatch?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

function shouldStripStreamJsonBaseEnvKey(key: string, fromBareProcessEnv: boolean): boolean {
  if (isAlwaysStrippedHostSecretKey(key) || isAlwaysStrippedNestedEnvKey(key)) return true;
  if (!fromBareProcessEnv) return false;
  const upper = key.toUpperCase();
  if (DEFAULT_STRIPPED_HOST_ENV_KEYS.has(upper)) return true;
  if (upper === 'LEAF_CTX_PROXY_SOCK' || upper === 'LEAF_BG_PROXY_SOCK') return true;
  return DEFAULT_STRIPPED_HOST_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix.toUpperCase()));
}

function sanitizeStreamJsonOverlayEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isAlwaysStrippedHostSecretKey(key) || isAlwaysStrippedNestedEnvKey(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Shared SSOT for stdio stream-json driver env hygiene, HOME isolation, provider config dirs,
 * host control-plane secret/socket stripping, and per-turn `turnEnv` merging.
 */
export async function prepareStreamJsonDriverEnv(
  params: PrepareStreamJsonDriverEnvParams,
): Promise<PreparedStreamJsonDriverEnv> {
  const { options, providerConfigDir } = params;
  const fromBareProcessEnv = !params.defaultEnv;
  const rawBase = params.defaultEnv ?? process.env;
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(rawBase)) {
    if (value === undefined) continue;
    if (shouldStripStreamJsonBaseEnvKey(key, fromBareProcessEnv)) continue;
    baseEnv[key] = value;
  }
  if (params.extraBaseEnv) {
    Object.assign(baseEnv, sanitizeStreamJsonOverlayEnv(params.extraBaseEnv));
  }
  const sanitizedOptionsEnv = options.env ? sanitizeStreamJsonOverlayEnv(options.env) : undefined;
  let seededHome: SeededHomeHandle | null = null;
  const childEnv: NodeJS.ProcessEnv = options.homeIsolation
    ? (seededHome = await prepareSeededHome({ ...options.homeIsolation, baseEnv, extraEnv: sanitizedOptionsEnv })).env
    : { ...baseEnv, ...(sanitizedOptionsEnv ?? {}) };
  delete childEnv.LEAF_ROOT_TOKEN_SECRET;
  delete childEnv.LEAF_KERNEL_AUTH_TOKEN;
  if (nonEmptyString(childEnv.LEAF_CTX_PROXY_SOCK)) {
    delete childEnv.LEAF_KERNEL_SOCK;
  }

  const resolvedHome = nonEmptyString(childEnv.HOME);
  const homeIsolated =
    Boolean(seededHome && seededHome.mode !== 'inherit') ||
    Boolean(options.homeIsolation && options.homeIsolation.mode !== 'inherit') ||
    (nonEmptyString(sanitizedOptionsEnv?.HOME) !== null &&
      nonEmptyString(sanitizedOptionsEnv?.HOME) !== nonEmptyString(baseEnv.HOME));
  const explicitProviderConfigDir = providerConfigDir ? nonEmptyString(sanitizedOptionsEnv?.[providerConfigDir.envVar]) : null;
  if (
    providerConfigDir &&
    resolvedHome &&
    homeIsolated &&
    !explicitProviderConfigDir
  ) {
    childEnv[providerConfigDir.envVar] = path.join(resolvedHome, providerConfigDir.subdir);
  }
  if (providerConfigDir) {
    ensureProviderConfigDirBestEffort(childEnv[providerConfigDir.envVar]);
  }
  applyHeadlessPagerEnvInPlace(childEnv);

  const resolveTurnEnv = (turnEnvPatch?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    if (!turnEnvPatch) return childEnv;
    const sanitizedPatch = sanitizeStreamJsonOverlayEnv(turnEnvPatch);
    const turnEnv: NodeJS.ProcessEnv = seededHome
      ? seededHome.mode !== 'inherit'
        ? {
            ...seededHome.env,
            ...sanitizedPatch,
            HOME: seededHome.homeDir,
            ...(seededHome.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: seededHome.env.XDG_CONFIG_HOME } : {}),
            ...(seededHome.env.XDG_DATA_HOME ? { XDG_DATA_HOME: seededHome.env.XDG_DATA_HOME } : {}),
            ...(seededHome.env.XDG_CACHE_HOME ? { XDG_CACHE_HOME: seededHome.env.XDG_CACHE_HOME } : {}),
            ...(seededHome.env.XDG_STATE_HOME ? { XDG_STATE_HOME: seededHome.env.XDG_STATE_HOME } : {}),
            ...(seededHome.env.USERPROFILE ? { USERPROFILE: seededHome.env.USERPROFILE } : {}),
          }
        : { ...seededHome.env, ...sanitizedPatch }
      : { ...baseEnv, ...(sanitizedOptionsEnv ?? {}), ...sanitizedPatch };
    if (seededHome && seededHome.mode !== 'inherit' && options.homeIsolation?.applyAgyIsolationConfig) {
      applyAgyHomeEnv(turnEnv, seededHome.homeDir, options.homeIsolation.agyHostEnv);
    }
    delete turnEnv.LEAF_ROOT_TOKEN_SECRET;
    delete turnEnv.LEAF_KERNEL_AUTH_TOKEN;
    if (!('LEAF_ROOT_TOKEN' in sanitizedPatch)) delete turnEnv.LEAF_ROOT_TOKEN;
    if (nonEmptyString(turnEnv.LEAF_CTX_PROXY_SOCK)) {
      delete turnEnv.LEAF_KERNEL_SOCK;
    }
    if (providerConfigDir) {
      const explicitTurnConfigDir = nonEmptyString(sanitizedPatch[providerConfigDir.envVar]);
      if (seededHome && seededHome.mode !== 'inherit') {
        turnEnv.HOME = seededHome.homeDir;
        turnEnv[providerConfigDir.envVar] =
          explicitTurnConfigDir ?? explicitProviderConfigDir ?? path.join(seededHome.homeDir, providerConfigDir.subdir);
      } else {
        if (!nonEmptyString(sanitizedPatch.HOME) && resolvedHome) turnEnv.HOME = resolvedHome;
        const turnHome = nonEmptyString(turnEnv.HOME);
        const turnHomeIsolated =
          homeIsolated || (turnHome !== null && turnHome !== nonEmptyString(baseEnv.HOME));
        if (
          turnHome &&
          turnHomeIsolated &&
          !explicitTurnConfigDir &&
          !explicitProviderConfigDir
        ) {
          turnEnv[providerConfigDir.envVar] = path.join(turnHome, providerConfigDir.subdir);
        } else if (!explicitTurnConfigDir && childEnv[providerConfigDir.envVar]) {
          turnEnv[providerConfigDir.envVar] = childEnv[providerConfigDir.envVar];
        }
      }
      ensureProviderConfigDirBestEffort(turnEnv[providerConfigDir.envVar]);
    }
    applyHeadlessPagerEnvInPlace(turnEnv);
    return turnEnv;
  };

  return { childEnv, seededHome, resolveTurnEnv };
}

/** Shared HarnessDriver base for stdio stream-json CLI drivers (bin probing, secret/proxy env hygiene, HOME isolation, and turn spawning). */
export abstract class StreamJsonCliDriverBase implements HarnessDriver {
  readonly id: string;
  readonly transport = 'stdio' as const;
  readonly continuationKey: string;
  protected readonly opts: StreamJsonCliDriverOptions;
  protected readonly baseArgs: readonly string[];
  private readonly defaultSpawner: ProcessSpawner;
  private readonly spec: StreamJsonCliDriverSpec;

  constructor(spec: StreamJsonCliDriverSpec, opts: StreamJsonCliDriverOptions = {}) {
    this.spec = spec;
    this.opts = opts;
    this.id = opts.id ?? spec.defaultId;
    this.continuationKey = spec.continuationKey;
    this.baseArgs = opts.baseArgs ? [...opts.baseArgs] : [];
    this.defaultSpawner = opts.spawner ?? DEFAULT_LOCAL_SPAWNER;
  }

  private resolveBin(env: NodeJS.ProcessEnv): string {
    const explicit = nonEmptyString(this.opts.bin);
    if (explicit) return explicit;
    for (const key of this.spec.binEnvVars) {
      const candidate = nonEmptyString(env[key]);
      if (candidate) return candidate;
    }
    return this.spec.defaultBin;
  }

  abstract matchesModel(model: string): boolean;
  abstract normalizeModel(model: string): string;
  protected abstract buildTurnArgs(
    ctx: StreamJsonTurnContext,
    options: HarnessOpenOptions,
    spawner: ProcessSpawner,
  ): string[];
  protected abstract createLineAdapter(): StreamJsonLineAdapter;
  protected formatStdinPayload(text: string): string {
    return text;
  }
  protected async afterPrepareEnv(
    _preparedEnv: PreparedStreamJsonDriverEnv,
    _options: HarnessOpenOptions,
  ): Promise<void> {}

  async probe(env: NodeJS.ProcessEnv = process.env): Promise<DriverInstallation> {
    const merged = this.opts.defaultEnv ? { ...this.opts.defaultEnv, ...env } : env;
    const resolved = lookPath(this.resolveBin(merged), { env: merged });
    return {
      driverId: this.id,
      transport: this.transport,
      available: resolved !== null,
      ...(resolved ? { binPath: resolved } : { missReason: 'not_on_path' }),
    };
  }

  capabilities(_installation: DriverInstallation): HarnessCapabilities {
    return this.spec.capabilities;
  }

  async open(options: HarnessOpenOptions): Promise<HarnessSessionSpi> {
    const spawner = options.spawner ?? this.defaultSpawner;
    assertSupportedOpenOptions(
      this.id,
      this.spec.capabilities,
      { ...options, spawner },
      { hostSandboxMechanism: 'spawner' },
    );
    const preparedEnv = await prepareStreamJsonDriverEnv({
      defaultEnv: this.opts.defaultEnv,
      options,
      providerConfigDir: this.spec.providerConfigDir,
    });
    if (preparedEnv.seededHome?.agyProfileDir) {
      options = { ...options, agyProfileDir: preparedEnv.seededHome.agyProfileDir };
    }
    await this.afterPrepareEnv(preparedEnv, options);

    const bin = this.resolveBin(preparedEnv.childEnv);
    return new StreamJsonSessionOutput({
      driverId: this.id,
      capabilities: this.spec.capabilities,
      initialExternalSessionId: options.sessionId ?? null,
      readTranscript: nativeTranscriptReader(this.continuationKey, preparedEnv.childEnv, options.cwd, preparedEnv.seededHome?.agyProfileDir ?? options.agyProfileDir),
      spawner,
      seededHome: preparedEnv.seededHome,
      cancelGraceMs: this.opts.cancelGraceMs,
      maxLineBytes: this.opts.maxLineBytes,
      ...(this.opts.now ? { now: this.opts.now } : {}),
      ...(this.spec.persistentStdin ? { persistentStdin: true } : {}),
      ...(this.spec.requireTerminalResultFrame ? { requireTerminalResultFrame: true } : {}),
      buildTurnSpawn: (ctx) => {
        const turnEnv = preparedEnv.resolveTurnEnv(ctx.turnEnv);
        return {
          bin,
          args: [...this.baseArgs, ...this.buildTurnArgs(ctx, options, spawner)],
          cwd: options.cwd,
          env: turnEnv,
          stdio: 'pipe-all',
          stdinPayload: this.formatStdinPayload(ctx.input.text),
          ...(this.spec.maxStdinPayloadBytes !== undefined ? { maxStdinPayloadBytes: this.spec.maxStdinPayloadBytes } : {}),
          ...(this.spec.closeStdinAfterWrite ? { closeStdinAfterWrite: true } : {}),
          signal: options.signal,
        };
      },
      createLineAdapter: () => this.createLineAdapter(),
    });
  }
}

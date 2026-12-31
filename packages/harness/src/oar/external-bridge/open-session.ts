import { nativeTranscriptReader } from '../../native-transcript.ts';
import fs from 'node:fs';
import { isolateWorkerInstanceEnv, readEnvVar, resolveWindowsDirectLaunch } from '../../../../platform/src/index.ts';
import {
  UnsupportedOptionError,
  hasMcpCredentials,
  type HarnessCapabilities,
  type HarnessOpenOptions,
} from '../../contracts/driver.ts';
import type { HarnessSessionSpi } from '../../contracts/session.ts';
import { clampCodexReadOnlyTokens } from '../../drivers/cli-codex.ts';
import { ensureAgyIsolatedHomeConfig, prepareSeededHome, type SeededHomeHandle } from '../../spawner/home-seeder.ts';
import { withCliRuntimeOnPath } from '../../spawner/local-spawner.ts';
import { bundledPiCommand } from '../bundled-pi.ts';
import { prepareOarChildEnv, resolveDefaultFullAccessPolicy } from '../env-hook.ts';
import {
  DEFAULT_LAUNCHER_SPEC_GRACE_MS,
  LAUNCHER_KILL_GRACE_MARGIN_MS,
  LEAF_OAR_ENVELOPE_SPEC_ENV,
  LEAF_OAR_LAUNCHER_PATH_ENV,
  LEAF_OAR_NODE_BIN_ENV,
  createLauncherControlDir,
  readLauncherMetaSync,
  terminateInFlightLauncherFromMeta,
  watchAndTerminateInFlightLauncher,
} from '../envelope-launcher.ts';
import {
  DEFAULT_EXTERNAL_OAR_DISPOSE_TIMEOUT_MS,
  adaptExternalOarSession,
  createSecretScrubber,
  type ExternalOarSession,
} from '../oar-record-adapter.ts';
import { probeCodexMultiAgentV2Support } from './codex-capabilities.ts';
import {
  applyProviderHome,
  buildIsolatedEnvOverrides,
  buildTombstoneEnvOverlay,
  replaceEnvInPlace,
  sanitizeSessionEnv,
} from './environment.ts';
import { createAbortError, mapUpstreamError } from './errors.ts';
import {
  probeExternalOarInstallation,
  resolveExplicitInstallation,
  resolveExternalOarBin,
  resolveExternalOarRuntime,
  tryLoadExternalOar,
  type ExternalOarInstallation,
  type ExternalOarLoader,
  type ExternalOarRuntime,
} from './runtime.ts';
import { assertVerifiedOarSandbox, resolveLauncherSandbox } from './sandbox.ts';
import {
  buildClaudePermissionAndToolOptions,
  buildCodexLaunchArgs,
  buildDevinLaunchArgs,
  buildModelAndMcpOptions,
} from './session-options.ts';

export const EXTERNAL_OAR_DISPOSE_TEARDOWN_MARGIN_MS = 500;

/**
 * Worst-case wall-clock budget for `adaptExternalOarSession.dispose()` to finish:
 * `disposeTimeoutMs` + `onDisposeTimeout` launcher SIGTERM->SIGKILL grace + teardown margin.
 */
export function computeExternalOarDisposeBudgetMs(cancelGraceMs?: number): number {
  const hasCancelGrace =
    typeof cancelGraceMs === 'number' && Number.isFinite(cancelGraceMs) && cancelGraceMs > 0;
  const specGraceMs = hasCancelGrace ? cancelGraceMs : DEFAULT_LAUNCHER_SPEC_GRACE_MS;
  const launcherKillGraceMs = specGraceMs + LAUNCHER_KILL_GRACE_MARGIN_MS;
  const disposeTimeoutMs = hasCancelGrace
    ? Math.max(launcherKillGraceMs + 250, cancelGraceMs * 2)
    : DEFAULT_EXTERNAL_OAR_DISPOSE_TIMEOUT_MS;
  return disposeTimeoutMs + launcherKillGraceMs + EXTERNAL_OAR_DISPOSE_TEARDOWN_MARGIN_MS;
}

export interface OpenExternalOarSessionParams {
  readonly runtimeId: string;
  readonly driverId: string;
  readonly capabilities: HarnessCapabilities;
  readonly options: HarnessOpenOptions;
  readonly bin?: string;
  readonly defaultBin?: string;
  readonly fallbackBinaryNames?: readonly string[];
  readonly baseArgs?: readonly string[];
  readonly version?: string;
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly isolateTmpDir?: boolean;
  readonly cancelGraceMs?: number;
  readonly contextWindow?: number;
  readonly loader?: ExternalOarLoader;
  /** Test seam override for platform when validating standalone read_only sandbox fail-closed behavior. */
  readonly platformOverride?: NodeJS.Platform;
}

/**
 * Opens a session via upstream `@botiverse/oar` wrapped zero-fork in `ProcessEnvelope`,
 * tombstone `SessionOptions.env`, OS read-only sandboxing, and ACP reverse-RPC filtering.
 */
export async function openExternalOarSession(
  params: OpenExternalOarSessionParams,
): Promise<HarnessSessionSpi> {
  const { runtimeId, driverId, capabilities, options } = params;
  const effectivePlatform = params.platformOverride ?? process.platform;

  if (options.signal?.aborted) {
    throw createAbortError();
  }

  // Fail closed on antigravity MCP credentials BEFORE spawning any process or creating temp files.
  if (runtimeId === 'antigravity' && hasMcpCredentials(options.mcpServers)) {
    throw new UnsupportedOptionError(
      driverId,
      'mcpServerCredentials',
      'antigravity persists MCP servers in plaintext SQLite; refusing entries with env or headers',
    );
  }

  const mod = await tryLoadExternalOar(params.loader);
  if (!mod) {
    throw new Error(`[${driverId}] Failed to load upstream @botiverse/oar runtime package`);
  }
  if (options.bundledPi) {
    if (runtimeId !== 'pi' || !options.launchWrapper || !options.env?.OAR_PI_AGENT_DIR) {
      throw new Error('Bundled Pi requires an isolated execd launch');
    }
    params = { ...params, ...bundledPiCommand(options.bundledPi.socketPath) };
  }
  const runtime = options.bundledPi
    ? (mod.createPiRuntime as (opts: Record<string, unknown>) => unknown)({
        execution: 'subprocess', command: process.execPath,
        projectTrusted: false, allowProjectPackageInstall: false,
      }) as ExternalOarRuntime | undefined
    : resolveExternalOarRuntime(mod, runtimeId);
  if (!runtime) {
    throw new Error(`[${driverId}] Upstream @botiverse/oar does not expose runtime "${runtimeId}"`);
  }

  const scrubber = createSecretScrubber(options);
  const cleanups: Array<() => Promise<void>> = [];
  let cleanupsRan = false;
  let cleanupDeferred = false;
  const runCleanups = async (): Promise<void> => {
    if (cleanupsRan) return;
    cleanupsRan = true;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]!().catch(() => {});
    }
  };

  try {
    let seededHome: SeededHomeHandle | null = null;
    if (options.homeIsolation && options.homeIsolation.mode !== 'inherit') {
      seededHome = await prepareSeededHome({ ...options.homeIsolation, baseEnv: {} });
      cleanups.push(() => seededHome!.cleanup());
    }
    if (
      runtimeId === 'antigravity' && !options.agyProfileDir && !seededHome?.agyProfileDir &&
      options.homeIsolation?.mode !== 'inherit' &&
      options.homeIsolation?.applyAgyIsolationConfig !== false
    ) {
      const baseHome = (params.defaultEnv?.HOME ?? process.env.HOME)?.trim() || null;
      const explicitHome = options.env?.HOME?.trim() || null;
      const candidateHome =
        seededHome && seededHome.mode !== 'inherit'
          ? seededHome.homeDir
          : explicitHome && explicitHome !== baseHome
            ? explicitHome
            : null;
      if (candidateHome) {
        await ensureAgyIsolatedHomeConfig(candidateHome, {
          baseEnv: params.defaultEnv ?? process.env,
          bestEffort: true,
        });
      }
    }

    const { extraEnv, isolatedStripKeys } = buildIsolatedEnvOverrides(runtimeId, options, seededHome);
    const preparedEnv = await prepareOarChildEnv({
      driverId,
      cwd: options.cwd,
      baseEnv: params.defaultEnv ?? process.env,
      extraEnv,
      ...(isolatedStripKeys ? { stripKeys: isolatedStripKeys } : {}),
      isolateTmpDir: params.isolateTmpDir,
      envHook: options.envHook,
    });
    cleanups.push(() => preparedEnv.cleanup());

    const effectiveSandboxMode = resolveDefaultFullAccessPolicy(options).sandboxMode;
    const sanitizedEnv: NodeJS.ProcessEnv = { ...preparedEnv.env };

    const baseArgs = params.baseArgs ? [...params.baseArgs] : [];
    sanitizeSessionEnv(sanitizedEnv, capabilities);
    applyProviderHome(runtimeId, options, seededHome, sanitizedEnv, effectivePlatform);
    const probeOverlay = buildTombstoneEnvOverlay(isolateWorkerInstanceEnv(sanitizedEnv));
    let installation: ExternalOarInstallation;
    let deferredBinLookup = false;
    if (params.bin) {
      ({ installation, deferredBinLookup } = resolveExplicitInstallation(
        { bin: params.bin, version: params.version, driverId, runtimeId },
        sanitizedEnv,
        baseArgs,
        Boolean(options.launchWrapper),
      ));
    } else if (runtime.installation) {
      installation = await probeExternalOarInstallation(runtime, runtimeId, sanitizedEnv, probeOverlay, effectivePlatform);
      if (installation.kind !== 'available' && params.fallbackBinaryNames?.length) {
        const primaryBin = params.defaultBin?.trim() || runtimeId;
        const primaryResolved = resolveExternalOarBin(primaryBin, {
          env: sanitizedEnv,
          platform: effectivePlatform,
        });
        if (!primaryResolved) {
          for (const fallback of params.fallbackBinaryNames) {
            const clean = fallback.trim();
            if (!clean) continue;
            const resolvedFallback = resolveExternalOarBin(clean, {
              env: sanitizedEnv,
              platform: effectivePlatform,
            });
            if (resolvedFallback) {
              installation = {
                kind: 'available',
                via: 'executable',
                command: resolvedFallback,
                ...(params.version ? { version: params.version } : {}),
              };
              break;
            }
          }
        }
      }
      if (installation.kind !== 'available') {
        throw new Error(
          `[${driverId}] Runtime "${runtimeId}" is unavailable (${installation.kind}${installation.reason ? `: ${installation.reason}` : ''})`,
        );
      }
    } else {
      throw new Error(`[${driverId}] Runtime "${runtimeId}" requires an executable bin or installation probe`);
    }

    const specGraceMs = params.cancelGraceMs ?? DEFAULT_LAUNCHER_SPEC_GRACE_MS;
    const launcherKillGraceMs = specGraceMs + LAUNCHER_KILL_GRACE_MARGIN_MS;
    let finalInstallation: Record<string, unknown> = { ...installation };
    let metaPath: string | null = null;
    let requestLauncherEof: (() => void) | undefined;
    let alreadySandboxed = false;

    const isReadOnlyOrPlan = effectiveSandboxMode === 'read_only';
    const isSupervised = options.permissionMode === 'supervised';
    let resolvedCodexProbeBin: string | undefined =
      installation.via === 'executable' ? installation.command : undefined;

    if (installation.via === 'executable' && installation.command) {
      // Pair script CLIs (e.g. nvm/fnm claude/codex) with their sibling `node` on PATH to avoid
      // native-module ABI mismatches when an outer desktop sidecar prepends a different Node version.
      replaceEnvInPlace(
        sanitizedEnv,
        withCliRuntimeOnPath(installation.command, sanitizedEnv, { platform: effectivePlatform }),
      );

      let targetBin = installation.command;
      let prefixArgs: readonly string[] = baseArgs;
      let launchCwd = options.cwd;

      if (effectivePlatform === 'win32' && /\.ps1$/i.test(targetBin)) {
        const launch = resolveWindowsDirectLaunch(targetBin, prefixArgs, { platform: effectivePlatform, env: sanitizedEnv });
        targetBin = launch.bin;
        prefixArgs = launch.args;
      }

      if (options.launchWrapper) {
        const wrapped = await options.launchWrapper({
          targetBin,
          targetBaseArgs: prefixArgs,
          cwd: options.cwd,
          env: sanitizedEnv,
        });
        if (wrapped.cleanup) {
          const wCleanup = wrapped.cleanup;
          cleanups.push(async () => {
            await wCleanup();
          });
        }
        targetBin = wrapped.bin;
        prefixArgs = wrapped.prefixArgs;
        if (wrapped.cwd) launchCwd = wrapped.cwd;
        if (wrapped.env) replaceEnvInPlace(sanitizedEnv, wrapped.env);
        alreadySandboxed = wrapped.sandboxed === true;
        if (
          deferredBinLookup &&
          params.bin &&
          readEnvVar(sanitizedEnv, 'PATH', process.platform) !== undefined &&
          (targetBin === params.bin || prefixArgs.includes(params.bin))
        ) {
          const postWrapResolved = resolveExternalOarBin(params.bin, {
            env: sanitizedEnv,
            platform: process.platform,
          });
          if (!postWrapResolved) {
            throw new Error(`[${driverId}] Runtime "${runtimeId}" is unavailable (not_found)`);
          }
          if (targetBin === params.bin) {
            targetBin = postWrapResolved;
          }
          resolvedCodexProbeBin = postWrapResolved;
        }
      }

      const sandbox = resolveLauncherSandbox({
        driverId, runtimeId, capabilities, options, effectiveSandboxMode, effectivePlatform,
        hostEnv: params.defaultEnv ?? process.env,
        sanitizedEnv, tmpDir: preparedEnv.tmpDir, seededHome,
        targetBin, prefixArgs, launchCwd, isSupervised, alreadySandboxed,
      });
      alreadySandboxed = sandbox.alreadySandboxed;
      const { bwrapReadOnly, acpFilter, seatbeltSandboxExecBin, seatbeltWritablePaths, seatbeltOptions } = sandbox;
      const relayPiStdin = effectivePlatform === 'win32' && Boolean(options.bundledPi);
      const ctrl = await createLauncherControlDir({
        spec: {
          targetBin,
          prefixArgs,
          cwd: launchCwd,
          graceMs: specGraceMs,
          ...(relayPiStdin ? { relayPiStdin } : {}),
          ...(bwrapReadOnly ? { bwrapReadOnly } : {}),
          ...(acpFilter ? { acpFilter } : {}),
        },
        ...(seatbeltSandboxExecBin
          ? { seatbeltSandboxExecBin, seatbeltWritablePaths, seatbeltOptions }
          : {}),
      });
      cleanups.push(() => ctrl.cleanup());
      metaPath = ctrl.metaPath;
      if (relayPiStdin) {
        requestLauncherEof = () => fs.writeFileSync(ctrl.specPath + '.eof', '', { flag: 'wx', mode: 0o600 });
      }
      sanitizedEnv[LEAF_OAR_ENVELOPE_SPEC_ENV] = ctrl.specPath;
      sanitizedEnv[LEAF_OAR_NODE_BIN_ENV] = process.execPath;
      sanitizedEnv[LEAF_OAR_LAUNCHER_PATH_ENV] = ctrl.launcherPath;

      finalInstallation = {
        kind: 'available',
        via: 'executable',
        command: ctrl.shimPath,
        ...(installation.version ? { version: installation.version } : {}),
      };
    } else {
      assertVerifiedOarSandbox({ driverId, capabilities, options, effectiveSandboxMode, alreadySandboxed });
    }

    if (runtimeId === 'codex') {
      if (isReadOnlyOrPlan) {
        sanitizedEnv.OAR_CODEX_SANDBOX = 'read-only';
      } else if (options.sandboxMode === 'workspace_write') {
        sanitizedEnv.OAR_CODEX_SANDBOX = 'workspace-write';
      } else if (options.sandboxMode === 'full_access') {
        sanitizedEnv.OAR_CODEX_SANDBOX = 'danger-full-access';
      } else if (!sanitizedEnv.OAR_CODEX_SANDBOX?.trim()) {
        // Explicit safe baseline: NEVER fall back to OAR `nativePermissions: 'inherit'`,
        // which causes clean/new CODEX_HOME accounts (without hand-edited config.toml) to drop into
        // `readOnly` + `approvalPolicy="on-request"` (declined by OAR).
        sanitizedEnv.OAR_CODEX_SANDBOX = 'danger-full-access';
      }
    }

    // Execd's launch wrapper can supply both the proxy socket and the first turn's
    // lease. Reapply the session policy after that merge, before OAR inherits it.
    sanitizeSessionEnv(sanitizedEnv, capabilities);
    const envOverlay = buildTombstoneEnvOverlay(isolateWorkerInstanceEnv(sanitizedEnv));
    const { normalizedModel, normalizedEffort, effortFallback, forkOption, mcpServers } =
      buildModelAndMcpOptions(runtimeId, options);

    let launchArgs: readonly string[] | undefined =
      options.extraArgs && options.extraArgs.length > 0 ? [...options.extraArgs] : undefined;
    let disallowedTools = options.disallowedTools;
    let additionalDirectories = options.additionalDirectories;
    if (runtimeId === 'claude') {
      const claudeOpts = buildClaudePermissionAndToolOptions(options, effectiveSandboxMode, sanitizedEnv, effectivePlatform);
      launchArgs = claudeOpts.launchArgs.length > 0 ? claudeOpts.launchArgs : undefined;
      disallowedTools = claudeOpts.disallowedTools;
      additionalDirectories = claudeOpts.additionalDirectories;
    } else if (runtimeId === 'codex') {
      const clampedCodexLaunchArgs = isReadOnlyOrPlan
        ? clampCodexReadOnlyTokens(launchArgs ?? [], { stripSandboxFlags: true }).args
        : (launchArgs ?? []);
      const requestsMultiAgentFlag =
        options.subagents !== undefined ||
        clampedCodexLaunchArgs.some(
          (tok) => tok === '--subagents' || tok === '--no-subagents' || tok.includes('multi_agent_v2'),
        );
      const supportsMultiAgentV2 = requestsMultiAgentFlag
        ? await probeCodexMultiAgentV2Support({
            bin: resolvedCodexProbeBin,
            baseArgs,
            version: installation.version,
            env: sanitizedEnv,
            platform: effectivePlatform,
          })
        : true;
      launchArgs = buildCodexLaunchArgs(
        options, sanitizedEnv, clampedCodexLaunchArgs, supportsMultiAgentV2, isReadOnlyOrPlan,
      );
    } else if (runtimeId === 'devin') {
      launchArgs = buildDevinLaunchArgs(launchArgs, alreadySandboxed || isReadOnlyOrPlan || isSupervised);
    }

    const sessionOptions: Record<string, unknown> = {
      cwd: options.cwd,
      ...(options.sessionId ? { resume: options.sessionId } : {}),
      ...(forkOption ? { fork: forkOption } : {}),
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedEffort ? { effort: normalizedEffort } : {}),
      ...(effortFallback ? { effortFallback } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt ? { appendSystemPrompt: options.appendSystemPrompt } : {}),
      ...(disallowedTools && disallowedTools.length > 0 ? { disallowedTools } : {}),
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(launchArgs && launchArgs.length > 0 ? { launchArgs } : {}),
      ...(options.endTurnProcessesOnAbort !== undefined || runtimeId === 'codex'
        ? { endTurnProcessesOnAbort: options.endTurnProcessesOnAbort ?? true }
        : {}),
      env: envOverlay,
    };

    // Re-check AbortSignal right before spawning the child via upstream OAR.
    if (options.signal?.aborted) {
      throw createAbortError();
    }

    const startPromise = Promise.resolve().then(() => runtime.session(finalInstallation, sessionOptions));
    let startSettled = false;
    void startPromise.then(() => { startSettled = true; }, () => { startSettled = true; });
    let oarSession: ExternalOarSession;
    if (options.signal) {
      const sig = options.signal;
      oarSession = await new Promise<ExternalOarSession>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanupDeferred = true;
          const abortErr = createAbortError();
          const killTask = watchAndTerminateInFlightLauncher(metaPath, () => startSettled, launcherKillGraceMs);
          void startPromise
            .then(
              async (sess) => { try { await sess.dispose(); } catch { /* Best-effort late dispose */ } },
              () => { /* Swallow late rejection after abort so Node never emits unhandledRejection */ },
            )
            .finally(async () => {
              startSettled = true;
              await killTask.catch(() => {});
              await terminateInFlightLauncherFromMeta(metaPath, 150, launcherKillGraceMs).catch(() => {});
              await runCleanups();
            });
          reject(abortErr);
        };
        if (sig.aborted) {
          onAbort();
          return;
        }
        sig.addEventListener('abort', onAbort, { once: true });
        startPromise.then(
          (sess) => {
            sig.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            resolve(sess);
          },
          (err) => {
            sig.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            reject(err);
          },
        );
      });
    } else {
      oarSession = await startPromise;
    }

    const readMeta = metaPath ? () => readLauncherMetaSync(metaPath!) : undefined;

    return adaptExternalOarSession(driverId, capabilities, oarSession, {
      resumed: Boolean(options.sessionId && !options.fork),
      readTranscript: nativeTranscriptReader(
        runtimeId, sanitizedEnv, options.cwd, seededHome?.agyProfileDir ?? options.agyProfileDir,
        oarSession.nativeSessionFile?.bind(oarSession),
      ),
      onDispose: runCleanups,
      requestLauncherEof,
      onDisposeTimeout: () => terminateInFlightLauncherFromMeta(metaPath, 0, launcherKillGraceMs),
      scrubber,
      disposeTimeoutMs: params.cancelGraceMs
        ? Math.max(launcherKillGraceMs + 250, params.cancelGraceMs * 2)
        : undefined,
      readMeta,
      trackCodexProcesses: runtimeId === 'codex' && options.endTurnProcessesOnAbort !== false,
      onChildSpawn: options.onChildSpawn,
      ...(params.contextWindow !== undefined ? { fallbackContextWindow: params.contextWindow } : {}),
    });
  } catch (err) {
    if (!cleanupDeferred) {
      await runCleanups();
    }
    throw mapUpstreamError(driverId, err, scrubber);
  }
}

import {
  buildCliProbeTimeoutDiagnostics,
  buildIsolatedCliProbeEnv,
  cliCatalogIdToShortId,
  probeOfficialCliAuthStatusAsync,
  resolveCliAuthProbeHomeCandidates,
  resolveCodingCliBinaryPath,
  resolveExplicitCodingCliBinOverride,
  resolveHomeDir,
  resolvePlatformScanEnv,
} from '../../../../node/src/index.ts';
import {
  allowsLocalAmbientCliEnv,
  isSubscriptionCli,
  prepareWindowsOarProbe,
  projectCliAccountUsage,
} from '../../../../platform/src/index.ts';
import { writeSharedShortCliProbeCache } from './cache.ts';
import {
  buildCliModelsProbeEnvOverlay,
  hasEnvKeyCaseInsensitive,
  normalizeModelOptions,
  normalizeOarEntries,
  resolveSafeOnboardingCwd,
  runWithTimeout,
  sanitizeCliModelsProbeEnv,
  sanitizeLabel,
} from './env-and-normalize.ts';
import {
  CANONICAL_TO_OAR_RUNTIME_ID,
  linuxAgyUsage,
  loadOarModule,
  type OarListModelsResultLike,
  type OarRuntimeLike,
} from './oar-runtime.ts';
import {
  resolveEffectiveCliModelsTimeoutMs,
  resolveInstallationSubTimeoutMs,
  type CliModelCatalogOption,
  type CliModelsProbeRequest,
  type CliModelsProbeResult,
} from './types.ts';

const REPORTED_VERSION_RE =
  /(?:this installation reports|reports|installed(?: version)?|found)\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i;

function extractReportedVersionFromReason(reason: string | undefined): string | null {
  if (!reason) return null;
  const match = REPORTED_VERSION_RE.exec(reason);
  return match?.[1] ?? null;
}

/**
 * Default L1 prober backed by `@botiverse/oar` zero-token `runtime.installation()` + `runtime.listModels()`.
 * Enforces OAR identity & minimum-version policies (preventing IDE launcher / stale CLI misidentification),
 * verifies real authentication status independently for CLIs whose `listModels()` returns static catalogs
 * while logged out (e.g. `codex`, `opencode`, `claude`, `devin`), and disables `agy`'s detached `--bg-updater`
 * during probing (`AGY_CLI_DISABLE_AUTO_UPDATE=true`).
 */
export async function probeOarCliModels(
  req: CliModelsProbeRequest,
  internalOpts?: {
    readonly preResolvedScanEnv?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly candidate?: string | null;
    readonly hostEnv?: NodeJS.ProcessEnv;
    readonly skipAuthProbe?: boolean;
    readonly poolSourceEnv?: NodeJS.ProcessEnv;
  },
): Promise<Partial<CliModelsProbeResult> | null> {
  const started = Date.now();
  const oar = await loadOarModule();
  if (!oar?.defaultRuntimes) return null;

  const oarRuntimeId = CANONICAL_TO_OAR_RUNTIME_ID[req.cliId];
  const createPiRuntimeFn = (oar as unknown as Record<string, unknown>).createPiRuntime;
  const runtime =
    oarRuntimeId === 'pi' && typeof createPiRuntimeFn === 'function'
      ? (createPiRuntimeFn({ execution: 'subprocess', command: 'pi' }) as OarRuntimeLike | undefined)
      : oar.defaultRuntimes.get(oarRuntimeId);
  if (!runtime || typeof runtime.listModels !== 'function') return null;

  const platform = internalOpts?.platform ?? process.platform;
  const rawEnv = req.env ?? process.env;
  const scanEnv = internalOpts?.preResolvedScanEnv
    ? rawEnv
    : resolvePlatformScanEnv(rawEnv, undefined, platform);
  const poolSourceEnv = internalOpts?.poolSourceEnv ?? scanEnv;
  const shortId = cliCatalogIdToShortId(req.cliId);
  const skipAuthProbe =
    internalOpts?.skipAuthProbe ?? (poolSourceEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1');
  const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(poolSourceEnv);
  const sanitizedEnv = sanitizeCliModelsProbeEnv(scanEnv, { preserveAmbientProviderKeys });
  const hostEnvForOverlay = internalOpts?.hostEnv ?? process.env;
  const buildOverlayForEnv = (
    candidateBaseEnv: NodeJS.ProcessEnv,
    isolated = false,
  ): Record<string, string | null> => {
    const candidateSanitized = sanitizeCliModelsProbeEnv(candidateBaseEnv, {
      preserveAmbientProviderKeys: preserveAmbientProviderKeys && !isolated,
    });
    const overlay = buildCliModelsProbeEnvOverlay(candidateSanitized, hostEnvForOverlay);
    if (
      req.cliId === 'cli-antigravity' &&
      !hasEnvKeyCaseInsensitive(overlay, 'AGY_CLI_DISABLE_AUTO_UPDATE')
    ) {
      overlay.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    return overlay;
  };
  const homeCandidates = resolveCliAuthProbeHomeCandidates(shortId, poolSourceEnv, {
    defaultHomeDir: resolveHomeDir({ env: sanitizedEnv, platform }),
    platform,
  });
  const effectiveCandidates =
    homeCandidates.length > 0
      ? homeCandidates
      : [{ homeDir: resolveHomeDir({ env: sanitizedEnv, platform }), source: 'host_home' as const, isolated: false }];
  const envOverlay = buildOverlayForEnv(
    sanitizedEnv,
    effectiveCandidates.every((candidate) => candidate.isolated),
  );
  const timeoutMs = resolveEffectiveCliModelsTimeoutMs(req.cliId, req.timeoutMs);
  const installSubTimeoutMs = resolveInstallationSubTimeoutMs(req.cliId, timeoutMs);
  const cwd = resolveSafeOnboardingCwd(req.workspaceDir, sanitizedEnv);

  const explicitOverride = !req.binaryPath?.trim()
    ? resolveExplicitCodingCliBinOverride(shortId, poolSourceEnv, platform)
    : { configured: false, binaryPath: null };
  if (explicitOverride.configured && !explicitOverride.binaryPath) {
    return {
      ok: true,
      cliId: req.cliId,
      source: 'none',
      authState: 'unknown',
      installationState: 'not_found',
      binaryPath: null,
      version: null,
      defaultModel: null,
      models: [],
      latencyMs: Math.max(1, Date.now() - started),
      note: '未找到环境变量指定的 CLI 可执行文件，当前展示常用模型预设',
    };
  }
  const effectiveExplicitBin = req.binaryPath?.trim() || explicitOverride.binaryPath || null;

  await using shim = await prepareWindowsOarProbe(oarRuntimeId, sanitizedEnv, {
    platform, binaryPath: effectiveExplicitBin ?? undefined, candidate: internalOpts?.candidate,
  });
  let binaryPath: string | null = effectiveExplicitBin;
  let version: string | null = null;
  let installation: Record<string, unknown> | null = null;
  let subscription: Pick<CliModelsProbeResult, 'subscriptionType' | 'subscriptionExpiresAt' | 'accountUsage'> = {};
  let usageEnv = envOverlay;
  let probedModels: CliModelCatalogOption[] = [];

  const runAuthProbeForBinary = async (
    targetBinaryPath: string | null,
    signal: AbortSignal | undefined,
  ): Promise<CliModelsProbeResult['authState']> => {
    if (skipAuthProbe || !targetBinaryPath || signal?.aborted) return 'unknown';
    const probe = await probeOfficialCliAuthStatusAsync(shortId, targetBinaryPath, {
      homeDir: resolveHomeDir({ env: sanitizedEnv, platform }),
      env: poolSourceEnv,
      platform,
      preserveAmbientProviderKeys,
      // agy models fetches the account's menu, which can take longer than a status check.
      cliAuthProbeTimeoutMs: Math.min(shortId === 'agy' ? 15_000 : 4_000, Math.max(50, timeoutMs - (Date.now() - started))),
      signal,
      onAuthenticated: candidate => {
        usageEnv = buildOverlayForEnv(
          buildIsolatedCliProbeEnv(sanitizedEnv, candidate, platform),
          candidate.isolated,
        );
      },
    });
    subscription = {
      subscriptionType: probe.subscriptionType, subscriptionExpiresAt: probe.subscriptionExpiresAt,
    };
    if (Array.isArray(probe.models) && probe.models.length > 0) {
      probedModels = normalizeModelOptions(probe.models, 'live');
    }
    return probe.status;
  };

  // Start read-only auth probing concurrently with `runtime.installation()` for
  // non-agy CLIs whose executable is already on PATH, cutting serial probe latency.
  const preResolvedAuthBinary =
    !binaryPath && req.cliId !== 'cli-antigravity' && !skipAuthProbe && !req.signal?.aborted
      ? (internalOpts?.candidate?.trim() || resolveCodingCliBinaryPath(shortId, poolSourceEnv, platform) || null)
      : null;
  let earlyAuthCtrl: AbortController | null = null;
  let earlyAuthPromise: Promise<CliModelsProbeResult['authState']> | null = null;
  let detachEarlyAuthAbort: (() => void) | null = null;
  const cancelEarlyAuth = () => {
    detachEarlyAuthAbort?.();
    detachEarlyAuthAbort = null;
    if (earlyAuthCtrl && !earlyAuthCtrl.signal.aborted) earlyAuthCtrl.abort();
  };
  if (preResolvedAuthBinary && typeof runtime.installation === 'function') {
    earlyAuthCtrl = new AbortController();
    const onReqAbort = () => earlyAuthCtrl?.abort();
    req.signal?.addEventListener('abort', onReqAbort, { once: true });
    detachEarlyAuthAbort = () => req.signal?.removeEventListener('abort', onReqAbort);
    earlyAuthPromise = runAuthProbeForBinary(preResolvedAuthBinary, earlyAuthCtrl.signal);
    earlyAuthPromise.catch(() => {});
  }

  try {
    if (binaryPath) {
      installation = { kind: 'available', via: 'executable', command: shim?.command ?? binaryPath };
    } else if (typeof runtime.installation === 'function') {
      const inst = await runtime.installation({
        env: shim ? { ...envOverlay, ...shim.installEnv } : envOverlay,
        timeoutMs: installSubTimeoutMs,
      });
      if (inst?.kind === 'available') {
        installation = inst as unknown as Record<string, unknown>;
        if (typeof inst.command === 'string' && inst.command.trim()) binaryPath = shim?.binaryPath ?? inst.command.trim();
        if (typeof inst.version === 'string' && inst.version.trim()) version = inst.version.trim();
      } else if (inst?.kind === 'unsupported') {
        cancelEarlyAuth();
        const code = typeof inst.code === 'string' && inst.code.trim() ? inst.code.trim() : 'unsupported';
        const reason = sanitizeLabel(inst.reason);
        const command = typeof inst.command === 'string' && inst.command.trim() ? inst.command.trim() : null;
        const reportedVersion =
          (typeof inst.installedVersion === 'string' && inst.installedVersion.trim()) ||
          (typeof inst.version === 'string' && inst.version.trim()) ||
          extractReportedVersionFromReason(reason) ||
          null;
        const note =
          code === 'version_unsupported'
            ? reason
              ? `当前 CLI 版本不满足最低要求，请升级后重试（${reason}）`
              : '当前 CLI 版本过低，请升级到受支持的版本后重试'
            : code === 'unrecognized_executable'
              ? reason
                ? `检测到的可执行文件不是受支持的官方 CLI（${reason}）`
                : '检测到的同名程序不是受支持的官方 CLI（可能是 IDE 启动器或无关脚本）'
              : reason
                ? `当前 CLI 不可用（${reason}）`
                : '当前 CLI 不可用，请检查安装状态或升级后重试';
        return {
          ok: true,
          cliId: req.cliId,
          source: 'none',
          authState: 'unknown',
          installationState: 'unsupported',
          installationCode: code,
          binaryPath: shim?.binaryPath ?? command,
          version: reportedVersion,
          defaultModel: null,
          models: [],
          latencyMs: Math.max(1, Date.now() - started),
          note,
        };
      }
    } else {
      const fallbackPath = resolveCodingCliBinaryPath(shortId, poolSourceEnv, platform);
      if (fallbackPath) {
        binaryPath = fallbackPath;
        installation = { kind: 'available', via: 'executable', command: shim?.command ?? fallbackPath };
      }
    }

    if (!installation) {
      cancelEarlyAuth();
      return {
        ok: true,
        cliId: req.cliId,
        source: 'none',
        authState: 'unknown',
        installationState: 'not_found',
        binaryPath: null,
        version: null,
        defaultModel: null,
        models: [],
        latencyMs: Math.max(1, Date.now() - started),
        note: '未在 PATH 中找到对应 CLI 可执行文件，当前展示常用模型预设',
      };
    }

    async function withUsage(auth: CliModelsProbeResult['authState']): Promise<CliModelsProbeResult['authState']> {
      const remaining = timeoutMs - (Date.now() - started) - 150;
      if (auth !== 'authenticated' || skipAuthProbe || !runtime?.accountUsage || !installation ||
          !isSubscriptionCli(req.cliId) || req.signal?.aborted || remaining < 200) return auth;
      // Account reads are optional. Reserve time to return the verified model
      // menu even when a provider stalls. Never inspect or redeem reset grants.
      const budget = Math.min(remaining, req.cliId === 'cli-antigravity' ? 30_000 : 6_000);
      try {
        const read = await runWithTimeout((usageSignal) => {
          if (process.platform === 'linux' && req.cliId === 'cli-antigravity') {
            return linuxAgyUsage(installation!, {
              env: usageEnv, timeoutMs: budget, limitResetDetails: false, signal: usageSignal,
            });
          }
          return runtime.accountUsage!(installation!, {
            env: usageEnv, timeoutMs: budget, limitResetDetails: false,
          });
        }, budget, req.signal);
        if (read.timedOut) return auth;
        const snapshot = read.value;
        if (snapshot.kind === 'reauth_required' && snapshot.reason !== 'scope_missing') return 'unauthenticated';
        if (snapshot.kind === 'available') {
          const plan = snapshot.plan;
          subscription = {
            ...subscription,
            ...(typeof plan === 'string' && /^[a-z][a-z0-9 .+_-]{0,39}$/i.test(plan) && { subscriptionType: plan }),
            accountUsage: projectCliAccountUsage(snapshot),
          };
        }
      } catch { /* Quota unavailable. Never relay provider exceptions or infer a balance. */ }
      return auth;
    }

    function curated(
      latencyMs: number,
      note: string,
      { authState = 'unknown', timedOut, diagnosticHints }: Partial<CliModelsProbeResult> = {},
    ): Partial<CliModelsProbeResult> {
      return {
        ok: true,
        cliId: req.cliId,
        source: 'none',
        ...(authState === 'authenticated' && subscription),
        authState,
        installationState: 'available',
        ...(version ? { version } : {}),
        ...(binaryPath ? { binaryPath } : {}),
        defaultModel: null,
        models: [],
        ...(timedOut ? { timedOut } : {}),
        ...(diagnosticHints ? { diagnosticHints } : {}),
        latencyMs,
        note,
      };
    }

    if (req.signal?.aborted) {
      cancelEarlyAuth();
      const diag = buildCliProbeTimeoutDiagnostics(req.cliId, Date.now() - started);
      return curated(Math.max(1, Date.now() - started), diag.note, {
        timedOut: true,
        diagnosticHints: diag.diagnosticHints,
      });
    }

    const authProbeBinaryPath =
      binaryPath ??
      (typeof installation.command === 'string' && installation.command.trim()
        ? installation.command.trim()
        : null);
    // `codex` (and `opencode`/`claude`/`devin`) can return a static/catalog model list with
    // `kind: "ok"` even when NOT logged in. Verify real auth state independently via official read-only
    // auth-status subcommand in parallel with `listModels()`, while keeping `cli-antigravity` on its
    // live ACP `session/new` auth check so we do not double-spawn slow `agy` binaries.
    const probeAuth = (): Promise<CliModelsProbeResult['authState']> =>
      runAuthProbeForBinary(authProbeBinaryPath, req.signal);
    let authProbePromise: Promise<CliModelsProbeResult['authState']> | null = null;
    if (req.cliId !== 'cli-antigravity') {
      if (earlyAuthPromise && preResolvedAuthBinary && authProbeBinaryPath === preResolvedAuthBinary) {
        authProbePromise = earlyAuthPromise;
      } else {
        cancelEarlyAuth();
        authProbePromise = probeAuth();
      }
    }

    const isProxy407 = (candidateResult: OarListModelsResultLike | null): boolean =>
      candidateResult?.kind !== 'ok' && [candidateResult?.detail, candidateResult?.reason].some(
        value => typeof value === 'string' && /\b(?:HTTP(?:\/[\d.]+)?\s+407|407\s+proxy|proxy\s+auth(?:entication)?\s+required)\b/i.test(value),
      );

    let result: OarListModelsResultLike | null = null;
    for (let i = 0; i < effectiveCandidates.length; i += 1) {
      const candidate = effectiveCandidates[i]!;
      const attemptRemainingMs = Math.max(500, timeoutMs - (Date.now() - started));
      const candidateOverlay = candidate.isolated
        ? buildOverlayForEnv(buildIsolatedCliProbeEnv(sanitizedEnv, candidate, platform), true)
        : envOverlay;
      if (!authProbePromise) usageEnv = candidateOverlay;
      result = await runtime.listModels(installation, {
        env: candidateOverlay,
        cwd,
        timeoutMs: attemptRemainingMs,
      }).catch(() => null);
      // ACP may classify any authentication-related request error as signed
      // out, including a proxy challenge. Do not try another account for it.
      if (isProxy407(result)) {
        return curated(Math.max(1, Date.now() - started), '代理服务器要求身份验证（HTTP 407），请检查代理设置后重新检测');
      }
      if (result?.kind === 'ok') break;
      if (result?.kind !== 'unauthenticated') break;
      if (req.signal?.aborted || timeoutMs - (Date.now() - started) <= 500) break;
    }

    const models = result?.kind === 'ok' ? normalizeOarEntries(result.models) : [];
    // Some agy versions open an ACP session without advertising a usable menu.
    // Let the official read-only command fill that gap just like a missing menu.
    if (result?.kind === 'ok' && (shortId !== 'agy' || models.length > 0)) {
      const defaultEntry = models.find((m) => m.isDefault);
      const probedAuth = authProbePromise ? await authProbePromise : 'authenticated';
      // Pi's RPC `get_available_models` only returns models for providers with configured
      // credentials, so a non-empty live list proves readiness even if the parallel
      // `--list-models` probe timed out (`unknown`).
      const resolvedAuth: CliModelsProbeResult['authState'] =
        shortId === 'pi' && models.length > 0 && probedAuth === 'unknown'
          ? 'authenticated'
          : probedAuth;
      const authState: CliModelsProbeResult['authState'] = await withUsage(resolvedAuth);
      if (req.cliId === 'cli-antigravity' && authState === 'authenticated' && binaryPath && models.length > 0) {
        writeSharedShortCliProbeCache({
          cliId: req.cliId,
          binaryPath,
          env: poolSourceEnv,
          platform,
          authState: 'authenticated',
          catalogOrigin: 'oar_acp',
          models,
          defaultModel: defaultEntry?.id ?? null,
          version,
          ...subscription,
        });
      }
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        ...(authState === 'authenticated' && subscription),
        authState,
        installationState: 'available',
        ...(version ? { version } : {}),
        ...(binaryPath ? { binaryPath } : {}),
        defaultModel: defaultEntry?.id ?? null,
        models,
        latencyMs: Math.max(1, Date.now() - started),
        ...(authState === 'unauthenticated'
          ? { note: '未检测到登录态，请点击「一键登录」或在终端登录该 CLI' }
          : {}),
      };
    }

    const unauthenticated = (elapsed: number) => curated(
      elapsed,
      '未检测到登录态，请点击「一键登录」或在终端登录该 CLI，当前展示常用模型预设',
      { authState: 'unauthenticated' },
    );
    if (result?.kind === 'unauthenticated') return unauthenticated(Math.max(1, Date.now() - started));

    const reason = sanitizeLabel(result?.reason);
    const looksLikeTimeout = Boolean(reason && /timeout|timed\s*out|aborted|etimedout/i.test(reason));
    // A missing model menu does not imply logout. Only fall back to agy models
    // after ACP failed, so we never launch two agy instances concurrently.
    const probedAuth = authProbePromise ? await authProbePromise
      : !looksLikeTimeout && Date.now() - started < timeoutMs ? await probeAuth() : 'unknown';
    if (result?.kind === 'ok' && probedModels.length === 0 && probedAuth !== 'unauthenticated') {
      return curated(Math.max(1, Date.now() - started), '未获取到模型列表', { authState: await withUsage('authenticated') });
    }
    if (probedAuth === 'unauthenticated') return unauthenticated(Math.max(1, Date.now() - started));
    if (probedAuth === 'authenticated' && probedModels.length > 0) {
      const finalAuthState = await withUsage(probedAuth);
      if (finalAuthState === 'unauthenticated') return unauthenticated(Math.max(1, Date.now() - started));
      const defaultEntry = probedModels.find((m) => m.isDefault);
      if (req.cliId === 'cli-antigravity' && finalAuthState === 'authenticated' && binaryPath) {
        writeSharedShortCliProbeCache({
          cliId: req.cliId,
          binaryPath,
          env: poolSourceEnv,
          platform,
          authState: 'authenticated',
          catalogOrigin: 'cli_models_tsv',
          models: probedModels,
          defaultModel: defaultEntry?.id ?? null,
          version,
          ...subscription,
        });
      }
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        ...(finalAuthState === 'authenticated' && subscription),
        authState: finalAuthState,
        installationState: 'available',
        ...(version ? { version } : {}),
        ...(binaryPath ? { binaryPath } : {}),
        defaultModel: defaultEntry?.id ?? null,
        models: probedModels,
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    const latencyMs = Math.max(1, Date.now() - started);
    const diag =
      looksLikeTimeout || (req.cliId === 'cli-antigravity' && probedAuth === 'unknown')
        ? buildCliProbeTimeoutDiagnostics(req.cliId, latencyMs)
        : null;
    const note = looksLikeTimeout && diag
      ? diag.note
      : reason
        ? `暂无法实时读取模型列表（${reason}），可点击「重新检测」重试`
        : '暂无法实时读取模型列表，可点击「重新检测」重试';
    return curated(latencyMs, note, { authState: await withUsage(probedAuth), timedOut: looksLikeTimeout, diagnosticHints: diag?.diagnosticHints });
  } finally {
    detachEarlyAuthAbort?.();
    detachEarlyAuthAbort = null;
  }
}

import path from 'node:path';
import {
  GATEWAY_HEALTH_TIMEOUT_MS,
  MAX_PROBE_TIMEOUT_MS,
  MIN_NODE_VERSION,
  PolicyStore,
  SYSTEM_TOOL_PROBE_TIMEOUT_MS,
  checkDataDirWritable,
  checkWorktreeVolumeCow,
  isWorkspaceDirectory,
  meetsMinNodeVersion,
  nonEmpty,
  readJsonObjectSafe,
  readProxyEnvConfig,
  type LeafDoctorCheck,
  type LeafDoctorCliInfo,
  type LeafDoctorLocalModelInfo,
  type LeafDoctorReport,
  type LocalRuntime,
  type RunLeafDoctorOptions,
} from './shared.ts';
import type { FetchLike } from '../../../node/src/index.ts';
import { inspectProviderCredentials } from './providers.ts';
import {
  buildApiCredentialsCheck,
  probeSystemToolsCheck,
  resolveDoctorSetupPaths,
  scanSetupClis,
  type ReadinessProbeCache,
  type StagedReadinessOverrides,
} from './diagnostics-tools.ts';
import {
  probeGatewayHealth,
  resolveDoctorGatewayTarget,
  resolveDoctorSetupEnv,
} from './gateway.ts';
import {
  checkFeishuEnv,
  identifyConfiguredLocalModelEndpoint,
  probeConfiguredLocalModels,
} from './local-models.ts';
import {
  buildGatewayChecks,
  dedupeDoctorFixes,
  evaluateLocalRuntimesCheck,
  formatLeafDoctorHuman,
} from './diagnostics-readiness/checks.ts';
import { evaluateExecutionBackend } from './diagnostics-readiness/execution-backend.ts';

export { dedupeDoctorFixes, formatLeafDoctorHuman } from './diagnostics-readiness/checks.ts';

export async function inspectReadiness(
  opts: RunLeafDoctorOptions,
  proposedDefault?: string | null,
  localRuntime?: LocalRuntime,
  previouslyBoundCli?: string | null,
  onClisScanned?: (clis: readonly LeafDoctorCliInfo[]) => void,
  staged?: StagedReadinessOverrides,
  probeCache?: ReadinessProbeCache,
): Promise<LeafDoctorReport> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const {
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  } = resolveDoctorSetupPaths(opts, env, platform);

  const explicitTimeoutMs =
    opts.timeoutMs !== undefined ? Math.max(50, Math.min(opts.timeoutMs, MAX_PROBE_TIMEOUT_MS)) : undefined;
  const gatewayTimeoutMs = explicitTimeoutMs ?? GATEWAY_HEALTH_TIMEOUT_MS;
  const dirCheck = checkDataDirWritable(dataDir);
  const gatewayTarget = await resolveDoctorGatewayTarget({
    explicitGatewayUrl: opts.gatewayUrl,
    explicitDataDir,
    dataDir,
    dataDirExists: dirCheck.exists,
    dataDirOk: dirCheck.ok,
    localRuntime,
    env,
    platform,
    timeoutMs: gatewayTimeoutMs,
  });
  const fetchFn: FetchLike = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const localModelTimeoutMs = explicitTimeoutMs ?? 350;

  const checks: LeafDoctorCheck[] = [];

  // 1. Node.js version >= 24.15.0
  const nodeOk = meetsMinNodeVersion(nodeVersion);
  checks.push({
    id: 'node_version',
    label: 'Node.js runtime',
    status: nodeOk ? 'ok' : 'fail',
    detail: `Node.js v${nodeVersion.replace(/^v/i, '')} (requires >= ${MIN_NODE_VERSION})`,
    ...(!nodeOk ? { fix: `Upgrade Node.js to >= ${MIN_NODE_VERSION} (https://nodejs.org)` } : {}),
  });

  // 2. Data directory writability
  checks.push({
    id: 'data_dir',
    label: 'Data directory',
    status: dirCheck.ok ? 'ok' : 'fail',
    detail: dirCheck.detail,
    ...(!dirCheck.ok ? { fix: `Ensure "${dataDir}" is writable or pass --data-dir <writable-dir>` } : {}),
  });

  // 3. Credential inspection -> local endpoint identification -> passive probing (no API credentials sent)
  const creds = inspectProviderCredentials(staged?.providerKeysReadPath ?? providerKeysPath, env, platform);
  const binding = opts.skipLocalModels ? undefined
    : identifyConfiguredLocalModelEndpoint(creds.fileData, env, platform, effectiveHomeDir, explicitDataDir ? dataDir : undefined);
  const [clis, localModels, gateway, systemToolsCheck] = await Promise.all([
    probeCache?.clis
      ? Promise.resolve(probeCache.clis)
      : scanSetupClis(opts, effectiveHomeDir, explicitDataDir ? dataDir : undefined),
    probeCache?.localModels
      ? Promise.resolve(probeCache.localModels)
      : probeConfiguredLocalModels({
          binding,
          env,
          platform,
          skipLocalModels: Boolean(opts.skipLocalModels),
          timeoutMs: localModelTimeoutMs,
          fetchFn,
          now,
        }),
    gatewayTarget.probe
      ? probeGatewayHealth(gatewayTarget.url, gatewayTimeoutMs, fetchFn, now)
      : Promise.resolve<LeafDoctorReport['gateway']>({
          url: gatewayTarget.url,
          running: false,
          detail: gatewayTarget.skipDetail ?? `Not running at ${gatewayTarget.url}`,
        }),
    probeCache?.systemToolsCheck
      ? Promise.resolve(probeCache.systemToolsCheck)
      : probeSystemToolsCheck(env, effectiveHomeDir, platform, explicitTimeoutMs ?? SYSTEM_TOOL_PROBE_TIMEOUT_MS),
  ]);
  if (probeCache) {
    probeCache.clis = clis;
    probeCache.localModels = localModels;
    probeCache.systemToolsCheck = systemToolsCheck;
  }
  checks.push(systemToolsCheck);
  onClisScanned?.(clis);

  const localRuntimes = evaluateLocalRuntimesCheck(clis, localModels);
  checks.push(localRuntimes.check);

  // 4. API key file & environment credentials
  const configuredApiProviders = creds.providers.filter((p) => p.configured);
  const unsetEnvApiProviders = creds.providers.filter(
    (p) => !p.configured && p.apiKeyEnv && !creds.rejectedEnvByKind.has(p.provider),
  );
  const apiCredsResult = buildApiCredentialsCheck(creds, providerKeysPath);
  const hasMissingEnvWarning = apiCredsResult.hasMissingEnvWarning;
  checks.push(apiCredsResult.check);

  // 5. Settings & Policy config integrity
  const settingsRes = staged
    ? { exists: true, ok: true, data: staged.getSettingsData() }
    : readJsonObjectSafe(settingsPath);
  const policyStore = new PolicyStore({
    policyFilePath: staged?.policyReadPath ?? policyPath,
    env,
    warnStream: { write: () => true },
  });
  const policySnap = policyStore.getSnapshot();
  const invalidFiles = [...(!settingsRes.ok ? [settingsPath] : []), ...(policySnap.lastError ? [policyPath] : [])];
  const configOk = invalidFiles.length === 0;
  const policyModel = proposedDefault === undefined ? policySnap.policy.defaultModel : proposedDefault;
  const configured = {
    rootRuntime: nonEmpty(settingsRes.data.rootRuntime) ?? nonEmpty(settingsRes.data['runtime.root']) ?? null,
    defaultModel: nonEmpty(policyModel) ?? nonEmpty(settingsRes.data['model.root']) ?? null,
    providerBaseUrl: nonEmpty(settingsRes.data.providerBaseUrl) ?? configuredApiProviders.find((p) => p.baseUrl)?.baseUrl ?? null,
    workspaceDir: nonEmpty(settingsRes.data.workspaceDir) ?? null,
    onboardingCompleted: settingsRes.data.onboardingCompleted === true,
  };

  checks.push({
    id: 'config',
    label: 'Leaf configuration',
    status: configOk ? 'ok' : 'fail',
    detail: configOk
      ? configured.rootRuntime || configured.defaultModel
        ? `rootRuntime=${configured.rootRuntime ?? 'unset'}${configured.defaultModel ? `, defaultModel=${configured.defaultModel}` : ''}`
        : 'Not initialized yet (defaults active)'
      : `Config error: ${settingsRes.error ?? policySnap.lastError}`,
    ...(!configOk
      ? {
          fix: `Back up ${invalidFiles.join(', ')} and run \`leaf setup --force\` to rebuild clean config (or repair the JSON manually).`,
        }
      : {}),
  });

  if (configured.workspaceDir && !isWorkspaceDirectory(configured.workspaceDir)) {
    checks.push({
      id: 'workspace', label: 'Workspace', status: 'warn',
      detail: `Missing or invalid workspace directory: ${configured.workspaceDir}`,
      fix: `Restore the workspace directory or update workspaceDir in ${settingsPath}.`,
    });
  }

  const worktreeCowCheck = checkWorktreeVolumeCow({
    cwd: opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : process.cwd(),
    configuredWorkspaceDir: configured.workspaceDir,
    dataDir,
    homeDir: effectiveHomeDir,
    env,
    platform,
    readDeviceId: opts.readDeviceId,
  });
  if (worktreeCowCheck) {
    checks.push(worktreeCowCheck);
  }

  // 6. Runtime readiness (verify configured rootRuntime when explicitly set; otherwise require any ready backend)
  const backendEval = await evaluateExecutionBackend({
    env,
    platform,
    skipLocalModels: Boolean(opts.skipLocalModels),
    localModelTimeoutMs,
    fetchFn,
    probeCache,
    binding,
    clis,
    localModels,
    localRuntimes,
    configuredApiProviders,
    unsetEnvApiProviders,
    rejectedEnvByKind: creds.rejectedEnvByKind,
    fileData: creds.fileData,
    credsFileValid: creds.fileValid,
    hasMissingEnvWarning,
    configOk,
    settingsData: settingsRes.data,
    policyDefaultModel: policySnap.policy.defaultModel,
    configured,
    previouslyBoundCli,
  });

  if (backendEval.executionBackendReady && !backendEval.authUnconfirmed) {
    const localIdx = checks.findIndex((c) => c.id === 'local_runtimes');
    if (localIdx >= 0 && checks[localIdx]!.status === 'warn') {
      const prev = checks[localIdx]!;
      checks[localIdx] = {
        id: prev.id,
        label: prev.label,
        status: localRuntimes.hasReadyCliOrLocalModel ? 'ok' : 'info',
        detail: prev.detail,
      };
    }
  }
  checks.push(backendEval.check);

  // 7. Local Gateway /healthz (informational — does not block pre-start readiness)
  const { gatewayWithPerf, checks: gatewayChecks } = await buildGatewayChecks(
    gateway,
    gatewayTimeoutMs,
    fetchFn,
    env,
  );
  checks.push(...gatewayChecks);

  const proxyCfg = readProxyEnvConfig(env, platform);
  if (proxyCfg.warnings && proxyCfg.warnings.length > 0) {
    checks.push({
      id: 'proxy_env',
      label: 'Network proxy environment',
      status: 'warn',
      detail: proxyCfg.warnings.join('; '),
      fix: 'Use supported proxy URL schemes (`http://`, `https://`, or `socks5://` instead of `socks5h://`) in HTTP_PROXY / HTTPS_PROXY / ALL_PROXY.',
    });
  }

  const feishu = checkFeishuEnv(env, platform);
  if (feishu) checks.push(feishu);

  const ready = nodeOk && dirCheck.ok && configOk && creds.fileValid && backendEval.executionBackendReady;
  const fixes = dedupeDoctorFixes(
    checks
      .filter((c) => c.fix && (c.status === 'fail' || c.status === 'warn' || (!ready && c.id === 'execution_backend')))
      .filter((c) => !(c.id === 'local_runtimes' && backendEval.executionBackendFix?.includes(c.fix!)))
      .map((c) => c.fix!),
  );

  const sanitizedLocalModels: LeafDoctorLocalModelInfo[] = localModels.map(
    ({ tier: _retiredTier, ...rest }) => rest,
  );

  return {
    schemaVersion: 1,
    ready,
    checkedAt: new Date(now()).toISOString(),
    nodeVersion,
    dataDir,
    policyPath,
    settingsPath,
    providerKeysPath,
    gateway: gatewayWithPerf,
    runtimes: {
      clis,
      localModels: sanitizedLocalModels,
      apiProviders: creds.providers,
      configured,
    },
    checks,
    fixes,
  };
}

export async function runLeafDoctor(opts: RunLeafDoctorOptions = {}): Promise<LeafDoctorReport> {
  const env = await resolveDoctorSetupEnv(opts);
  return inspectReadiness(env === opts.env ? opts : { ...opts, env });
}

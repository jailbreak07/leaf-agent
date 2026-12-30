import { formatLeafDoctorHuman } from './diagnostics-readiness.ts';
import * as shared from './shared.ts';

const {
  execFileAsync,
  MIN_NODE_MAJOR,
  MIN_NODE_MINOR,
  MIN_NODE_VERSION,
  SYSTEM_TOOL_PROBE_TIMEOUT_MS,
  DOCTOR_SHELL_HYDRATION_TIMEOUT_MS,
  DEFAULT_GATEWAY_PORT,
  GATEWAY_HEALTH_TIMEOUT_MS,
  MAX_PROBE_TIMEOUT_MS,
  MAX_KEYS_FILE_BYTES,
  MAX_STDIN_KEY_BYTES,
  ENV_VAR_NAME_RE,
  STRICT_UINT_RE,
  CONTROL_CHAR_RE,
  CANONICAL_API_PROVIDERS,
  SETUP_CLI_RUNTIME_IDS,
  VALID_RUNTIME_CHOICES,
  SETUP_RUNTIME_OPTIONS_HELP,
  SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP,
  SETUP_PROVIDER_OPTIONS_HELP,
  LOCAL_MODEL_LABELS_SLASH,
  LOCAL_MODEL_LABELS_COMPACT,
  DEFAULT_LOOPBACK_PLACEHOLDER_MODEL,
  DOCTOR_HELP,
  SETUP_HELP,
  maskApiKey,
  isCliRuntimeConfirmedInPolicy,
  meetsMinNodeVersion,
  expandLeadingTilde,
  normalizeHomeDirOption,
  resolveDataDir,
  pickPreferredApiProvider,
  resolveProviderKeysPath,
  resolveSettingsPath,
  checkDataDirWritable,
  isWorkspaceDirectory,
  isValidDotGitEntry,
  findEnclosingGitRepoRoot,
  readFilesystemDeviceId,
  resolveDoctorWorktreeBaseDir,
  checkWorktreeVolumeCow,
  readJsonObjectSafe,
  SETUP_VENDOR_ENV_ORIGIN_RULES,
  apiKeyPipe,
  nonEmpty, errorMessage, redactSecrets, readEnvVar, normalizeGatewayConnectUrl, cliDispatchBlockReason,
  defaultModelForApiProviderKind, probePiAiAvailable, PROVIDER_KIND_ALIASES, scanLocalModels,
  initialMaxConcurrent, validateProviderApiKeyEnv,
  PolicyStore, RELEASE_CANARY_ACTOR_ID, canonicalCliToRuntimeMode, extractPrimaryProviderCredential,
  findBlockedProviderAddressReason, findProviderBlock, findSecretViolation, formatApiWorkerModel, formatGatewayConnectUrl,
  isDefaultWorkerModel, isSameOrWithinDir, isWithinLeafOwnRuntimeInstall, lookPath, maskProviderApiKeyFingerprint,
  normalizeTurnRuntimeMode, originsMatchForKeyInheritance, parseApiTargetSpec, parseCanonicalCliDriverName, parseCliPrefixFromModel,
  parseLocalRuntimeRunnersState, readProviderKeysDocumentSafeSync, readProxyEnvConfig, resolveConfiguredPath,
  resolveDefaultLocalDataDir, resolveDelegateModelFromRolePolicy, resolvePolicyFilePath, resolveSafeWorkspaceDir,
  resolveSettingsRuntimeMode, safeRealpath, setDefaultProviderInKeyFile, stripAnsiEscapeSequences, upsertProviderKeyInFile,
  validateWorkspaceDirCandidate, withFileLockSync, writeAtomicPrivateFileSync, buildDiagnosticsBundle, KernelClient,
  resolveHomeDir, hydrateProcessEnvIfNeeded, parseStrictLoopbackBaseUrl, scanCanonicalCodingClis, readProviderEnvForKind, isCliProbeCrashNote,
} = shared;

import type {
  SetupRuntimeChoice, SetupApiProvider, SetupApiMode, LeafDoctorCheck, LeafDoctorApiProviderInfo, LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo, LeafDoctorPerfHistogram, LeafDoctorGatewayPerf, LeafDoctorReport, RunLeafDoctorOptions,
  RunLeafSetupOptions, LeafSetupResult, DoctorSetupCliIoOptions, LocalRuntime,
} from './shared.ts';


export function formatLeafSetupHuman(result: LeafSetupResult): string {
  const lines: string[] = [];
  const status = !result.configured ? 'NOT CONFIGURED'
    : result.liveSync === 'restart-required' ? 'CONFIGURED (RESTART REQUIRED)'
    : result.ok ? 'CONFIGURED & READY' : 'CONFIGURED (NEEDS ATTENTION)';
  lines.push(`Leaf Agent Setup — ${status}`);
  if (result.liveSync === 'applied') lines.push('  Running root actor updated live.');
  if (result.selectedRuntime) {
    const runtimeDetail = !result.configured
      ? `${result.selectedRuntime} (not configured)`
      : result.rootRuntime && result.projectRuntime && result.rootRuntime !== result.projectRuntime
        ? `${result.selectedRuntime} (root=${result.rootRuntime}, project=${result.projectRuntime})`
        : result.selectedRuntime;
    lines.push(`  Runtime:   ${runtimeDetail}`);
  }
  if (result.provider) lines.push(`  Provider:  ${result.provider}`);
  if (result.model) lines.push(`  Model:     ${result.model}`);
  if (result.baseUrl) lines.push(`  Base URL:  ${result.baseUrl}`);
  if (result.keyFingerprint) lines.push(`  API Key:   ${result.keyFingerprint}${result.apiKeyEnv ? ` (from $${result.apiKeyEnv})` : ''}`);
  else if (result.apiKeyEnv) lines.push(`  API Key:   env:$${result.apiKeyEnv}`);
  const effectiveWorkspace = result.workspace ?? result.doctor.runtimes.configured.workspaceDir;
  if (effectiveWorkspace) {
    lines.push(`  Workspace: ${effectiveWorkspace}`);
  } else if (result.configured && !result.doctor.runtimes.configured.onboardingCompleted) {
    lines.push('  Workspace: (not set yet — pick a folder in Web Console on `leaf up`, or pass `--workspace <dir>`)');
  }
  if (result.filesWritten.length > 0) {
    lines.push('  Written:');
    for (const f of result.filesWritten) lines.push(`    - ${f}`);
  }
  for (const w of result.warnings) {
    lines.push(`  [WARN] ${redactSecrets(w)}`);
  }
  if (result.hint) {
    lines.push(`  Hint:     ${redactSecrets(result.hint)}`);
    for (const [idx, action] of (result.remediation ?? []).entries()) {
      lines.push(`  Recovery ${idx + 1}: ${redactSecrets(action)}`);
    }
  }
  lines.push('');
  lines.push(formatLeafDoctorHuman(result.doctor).trimEnd());
  return `${lines.join('\n')}\n`;
}

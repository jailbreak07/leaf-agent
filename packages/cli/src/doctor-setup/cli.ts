import path from 'node:path';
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

import {
  cliErrorWriter, parseStrictCliArgs, parseStrictUint,
} from '../cli-output.ts';
import { parseProviderApiMode } from '../../../runner/src/index.ts';
import { runLeafDoctor, formatLeafDoctorHuman } from './diagnostics-readiness.ts';
import { runLeafSetup } from './setup.ts';
import { formatLeafSetupHuman } from './setup-output.ts';
import { validateHttpUrlFlag } from './providers.ts';

export async function readStdinTextDefault(platform: NodeJS.Platform): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error(`--api-key-stdin requires piped input. Example: ${apiKeyPipe(platform)} leaf setup --runtime api --api-key-stdin`);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_STDIN_KEY_BYTES) {
      throw new Error(`--api-key-stdin input exceeds ${MAX_STDIN_KEY_BYTES} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseStrictTimeoutMsFlag(raw: string, cmdLabel: string): { ok: true; value: number } | { ok: false; error: string } {
  const n = parseStrictUint(raw, 50);
  if (n === null) {
    return { ok: false, error: `${cmdLabel}: invalid --timeout-ms "${raw}" (expected integer >= 50)` };
  }
  return { ok: true, value: n };
}

export function validateNonEmptyDirFlags(
  values: Record<string, unknown>,
  cmdName: string,
  stderr: (chunk: string) => void,
): boolean {
  for (const flag of ['data-dir', 'home'] as const) {
    if (typeof values[flag] === 'string' && !values[flag].trim()) {
      stderr(`${cmdName}: --${flag} requires a non-empty directory path\n`);
      return false;
    }
  }
  return true;
}

export function parseOptionalTimeoutMsFlag(
  raw: unknown,
  cmdName: string,
  stderr: (chunk: string) => void,
): { ok: true; value: number | undefined } | { ok: false } {
  if (typeof raw !== 'string') return { ok: true, value: undefined };
  const checked = parseStrictTimeoutMsFlag(raw, cmdName);
  if (!checked.ok) {
    stderr(`${checked.error}\n`);
    return { ok: false };
  }
  return { ok: true, value: checked.value };
}

export function parseOptionalGatewayUrlFlag(
  raw: unknown,
  cmdName: string,
  stderr: (chunk: string) => void,
): { ok: true; value: string | undefined } | { ok: false } {
  if (typeof raw !== 'string') return { ok: true, value: undefined };
  const checked = validateHttpUrlFlag(raw, '--gateway-url');
  if (!checked.ok) {
    stderr(`${cmdName}: ${redactSecrets(checked.error)}\n`);
    return { ok: false };
  }
  return { ok: true, value: checked.normalized };
}

export async function runLeafDoctorCli(
  argv: string[],
  io: DoctorSetupCliIoOptions = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = cliErrorWriter(argv, io.stderr);

  const parsed = parseStrictCliArgs(
    argv,
    'leaf doctor',
    stderr,
    {
      json: { type: 'boolean', default: false },
      'data-dir': { type: 'string' },
      home: { type: 'string' },
      'gateway-url': { type: 'string' },
      'skip-local-models': { type: 'boolean', default: false },
      'timeout-ms': { type: 'string' },
      bundle: { type: 'boolean', default: false },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    true,
  );
  if (!parsed) return 2;

  const v = parsed.values;
  if (v.help) {
    stdout(DOCTOR_HELP);
    return 0;
  }
  if (!validateNonEmptyDirFlags(v, 'leaf doctor', stderr)) return 2;
  if (v.out !== undefined && !v.bundle) {
    stderr('leaf doctor: --out requires --bundle.\n');
    return 2;
  }

  const parsedTimeout = parseOptionalTimeoutMsFlag(v['timeout-ms'], 'leaf doctor', stderr);
  if (!parsedTimeout.ok) return 2;

  const parsedGw = parseOptionalGatewayUrlFlag(v['gateway-url'], 'leaf doctor', stderr);
  if (!parsedGw.ok) return 2;

  let report: LeafDoctorReport;
  try {
    report = await runLeafDoctor({
      dataDir: typeof v['data-dir'] === 'string' ? v['data-dir'] : undefined,
      homeDir: typeof v.home === 'string' ? v.home : undefined,
      cwd: io.cwd,
      gatewayUrl: parsedGw.value,
      skipLocalModels: Boolean(v['skip-local-models']),
      timeoutMs: parsedTimeout.value,
      env: io.env,
      platform: io.platform,
      nodeVersion: io.nodeVersion,
      fetchFn: io.fetchFn,
      now: io.now,
      readDeviceId: io.readDeviceId,
      hydrateEnv: io.hydrateEnv,
    });
  } catch (err: unknown) {
    stderr(`leaf doctor: ${redactSecrets(errorMessage(err))}\n`);
    return 2;
  }

  if (v.bundle) {
    const dataDir = typeof v['data-dir'] === 'string' ? v['data-dir'] : report.dataDir;
    const bundle = await buildDiagnosticsBundle({
      dataDir,
      sections: {
        doctor: JSON.stringify(report, null, 2),
        ...(report.gateway.perf ? { perf: JSON.stringify(report.gateway.perf, null, 2) } : {}),
      },
    });
    if (typeof v.out === 'string' && v.out.trim()) {
      try {
        writeAtomicPrivateFileSync(path.resolve(v.out), `${bundle}\n`, { mode: 0o600 });
      } catch (err) {
        stderr(`leaf doctor: failed to write diagnostics bundle: ${errorMessage(err)}\n`);
        return 2;
      }
    } else {
      stdout(`${bundle}\n`);
    }
    return report.ready ? 0 : 1;
  }

  stdout(v.json ? `${JSON.stringify(report, null, 2)}\n` : formatLeafDoctorHuman(report));
  return report.ready ? 0 : 1;
}

export async function runLeafSetupCli(
  argv: string[],
  io: DoctorSetupCliIoOptions = {},
): Promise<number> {
  if (argv[0] === 'scan-work') {
    const { runSetupTakeoverScanCli } = await import('../setup-takeover-scan.ts');
    return await runSetupTakeoverScanCli(argv.slice(1), {
      stdout: io.stdout,
      stderr: io.stderr,
      env: io.env,
      platform: io.platform,
      now: io.now,
    });
  }
  if (argv[0] === 'import-history') {
    const { runCliHistoryImport } = await import('../cli-history-import.ts');
    return await runCliHistoryImport(argv.slice(1), {
      stdout: io.stdout ?? ((chunk: string) => process.stdout.write(chunk)),
      stderr: io.stderr ?? ((chunk: string) => process.stderr.write(chunk)),
      env: io.env,
      platform: io.platform,
    });
  }

  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = cliErrorWriter(argv, io.stderr);

  // Hard security guard: forbid passing raw API keys on CLI argv / shell history
  if (argv.some((a) => a === '--api-key' || a.startsWith('--api-key='))) {
    stderr(
      'leaf setup: --api-key is forbidden on command line (leaks into shell history/ps). Use --api-key-stdin or --api-key-env <ENV_VAR>.\n',
    );
    return 2;
  }

  const parsed = parseStrictCliArgs(
    argv,
    'leaf setup',
    stderr,
    {
      runtime: { type: 'string' },
      model: { type: 'string' },
      'base-url': { type: 'string' },
      provider: { type: 'string' },
      'api-mode': { type: 'string' },
      'api-key-env': { type: 'string' },
      'api-key-stdin': { type: 'boolean', default: false },
      workspace: { type: 'string' },
      'data-dir': { type: 'string' },
      force: { type: 'boolean', default: false },
      home: { type: 'string' },
      'gateway-url': { type: 'string' },
      'skip-local-models': { type: 'boolean', default: false },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    true,
  );
  if (!parsed) return 2;

  const v = parsed.values;
  if (v.help) {
    stdout(SETUP_HELP);
    return 0;
  }
  if (!validateNonEmptyDirFlags(v, 'leaf setup', stderr)) return 2;

  const rawRuntime = typeof v.runtime === 'string' ? v.runtime.trim().toLowerCase() : 'auto';
  if (!VALID_RUNTIME_CHOICES.has(rawRuntime)) {
    stderr(`leaf setup: invalid --runtime "${rawRuntime}" (expected ${SETUP_RUNTIME_OPTIONS_HELP})\n`);
    return 2;
  }

  const hasApiOnlyCliFlags =
    typeof v.provider === 'string' ||
    typeof v['api-mode'] === 'string' ||
    typeof v['base-url'] === 'string' ||
    typeof v['api-key-env'] === 'string' ||
    Boolean(v['api-key-stdin']);

  if (rawRuntime !== 'auto' && rawRuntime !== 'api' && hasApiOnlyCliFlags) {
    stderr(
      `leaf setup: API options (--provider/--api-mode/--base-url/--api-key-env/--api-key-stdin) are only valid with --runtime api or --runtime auto (got --runtime ${rawRuntime})\n`,
    );
    return 2;
  }

  let provider: SetupApiProvider | undefined;
  if (typeof v.provider === 'string') {
    const trimmed = v.provider.trim();
    const mapped = trimmed ? PROVIDER_KIND_ALIASES[trimmed.toLowerCase()] : undefined;
    if (!mapped) {
      stderr(`leaf setup: invalid --provider "${v.provider}" (expected ${SETUP_PROVIDER_OPTIONS_HELP})\n`);
      return 2;
    }
    provider = mapped;
  }

  let apiMode: SetupApiMode | undefined;
  if (typeof v['api-mode'] === 'string') {
    const parsedMode = parseProviderApiMode(v['api-mode']);
    if (!parsedMode) {
      stderr(`leaf setup: invalid --api-mode "${v['api-mode']}" (expected chat|responses|anthropic)\n`);
      return 2;
    }
    apiMode = parsedMode;
  }

  if (v['api-key-stdin'] && typeof v['api-key-env'] === 'string') {
    stderr('leaf setup: --api-key-stdin and --api-key-env are mutually exclusive\n');
    return 2;
  }

  const parsedGw = parseOptionalGatewayUrlFlag(v['gateway-url'], 'leaf setup', stderr);
  if (!parsedGw.ok) return 2;
  const gatewayUrl = parsedGw.value;

  let apiKeyFromStdin: string | undefined;
  if (v['api-key-stdin']) {
    let raw: string;
    try {
      raw = await (io.readStdin ? io.readStdin() : readStdinTextDefault(io.platform ?? process.platform));
    } catch (err: unknown) {
      stderr(`leaf setup: ${errorMessage(err)}\n`);
      return 2;
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_KEY_BYTES) {
      stderr(`leaf setup: --api-key-stdin input exceeds ${MAX_STDIN_KEY_BYTES} bytes\n`);
      return 2;
    }
    const stripped = raw.replace(/[\r\n]+$/, '').trim();
    if (!stripped) {
      stderr('leaf setup: --api-key-stdin received empty input\n');
      return 2;
    }
    if (CONTROL_CHAR_RE.test(stripped)) {
      stderr('leaf setup: --api-key-stdin must not contain embedded newlines or control characters\n');
      return 2;
    }
    apiKeyFromStdin = stripped;
  }

  const parsedTimeout = parseOptionalTimeoutMsFlag(v['timeout-ms'], 'leaf setup', stderr);
  if (!parsedTimeout.ok) return 2;
  const timeoutMs = parsedTimeout.value;

  try {
    const result = await runLeafSetup({
      runtime: v.runtime === undefined ? undefined : rawRuntime as SetupRuntimeChoice,
      model: typeof v.model === 'string' ? v.model : undefined,
      baseUrl: typeof v['base-url'] === 'string' ? v['base-url'] : undefined,
      provider,
      apiMode,
      apiKeyEnv: typeof v['api-key-env'] === 'string' ? v['api-key-env'].trim() : undefined,
      apiKeyFromStdin,
      workspace: typeof v.workspace === 'string' ? v.workspace : undefined,
      dataDir: typeof v['data-dir'] === 'string' ? v['data-dir'] : undefined,
      force: Boolean(v.force),
      homeDir: typeof v.home === 'string' ? v.home : undefined,
      gatewayUrl,
      skipLocalModels: Boolean(v['skip-local-models']),
      timeoutMs,
      env: io.env,
      platform: io.platform,
      nodeVersion: io.nodeVersion,
      fetchFn: io.fetchFn,
      now: io.now,
      readDeviceId: io.readDeviceId,
      hydrateEnv: io.hydrateEnv,
    });
    stdout(v.json ? `${JSON.stringify(result, null, 2)}\n` : formatLeafSetupHuman(result));
    return result.configured && result.ok ? 0 : 1;
  } catch (err: unknown) {
    let msg = errorMessage(err);
    if (apiKeyFromStdin && apiKeyFromStdin.length >= 4) {
      msg = msg.split(apiKeyFromStdin).join(maskApiKey(apiKeyFromStdin));
    }
    stderr(`leaf setup: ${redactSecrets(msg)}\n`);
    return 2;
  }
}

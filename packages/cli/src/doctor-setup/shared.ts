// Deterministic `leaf doctor` & non-interactive `leaf setup` CLI commands.
// Security invariants:
//   - Never copies or exposes third-party CLI OAuth credentials (passive PATH + structural validity scan via @leaf/node only).
//   - Never accepts raw API keys on CLI argv (`--api-key` rejected; use `--api-key-stdin` or `--api-key-env`).
//   - Persists custom API keys + Base URL ONLY to `0600` provider-keys.json (NEVER into settings.json or policy.json).
//   - Never echoes plaintext API keys to stdout, stderr, or JSON output.

import {
  cliErrorWriter,
  DATA_DIR_HELP,
  errorMessage,
  nonEmptyString as nonEmpty,
  parseStrictCliArgs,
  parseStrictUint,
  stripUtf8Bom,
} from '../cli-output.ts';
import { hasForeignLeafInstanceEnv } from '../config.ts';
import { KernelClient, type ActorRecord } from '../../../kernel/src/index.ts';
import { inspectLocalRuntime } from '../local-lifecycle.ts';
import {
  SUPPORTED_CLI_META,
  formatCliPolicyModel,
  isCliProbeCrashNote,
  resolveNodeRuntimeFromLeafSetup,
  scanCanonicalCodingClis,
  syncNodeSetupPolicyFromLeafSetup,
} from '../node-setup-sync.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  initialMaxConcurrent,
  validateProviderApiKeyEnv,
} from '../../../gateway/src/index.ts';
import {
  NODE_SETUP_POLICY_FILENAME,
  cliDispatchBlockReason,
  hydrateProcessEnvIfNeeded,
  loadNodeSetupPolicy,
  parseStrictLoopbackBaseUrl,
  resolveHomeDir,
  resolvePlatformScanEnv,
  scanLocalModels,
  shortIdToCliCatalogId,
  type CodingCliDiscovery,
  type FetchLike,
  type LocalModelEndpointDiscovery,
} from '../../../node/src/index.ts';
import {
  PolicyStore,
  RELEASE_CANARY_ACTOR_ID,
  canonicalCliToRuntimeMode,
  extractPrimaryProviderCredential,
  findBlockedProviderAddressReason,
  findProviderBlock,
  findSecretViolation,
  formatApiWorkerModel,
  formatGatewayConnectUrl,
  isDefaultWorkerModel,
  isSameOrWithinDir,
  isWithinLeafOwnRuntimeInstall,
  lookPath,
  maskProviderApiKeyFingerprint,
  normalizeGatewayConnectUrl,
  normalizeTurnRuntimeMode,
  originsMatchForKeyInheritance,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  parseLocalRuntimeRunnersState,
  readEnvVar,
  readProviderKeysDocumentSafeSync,
  readProxyEnvConfig,
  redactSecrets,
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
  resolveDelegateModelFromRolePolicy,
  resolvePolicyFilePath,
  resolveSafeWorkspaceDir,
  resolveSettingsRuntimeMode,
  safeRealpath,
  setDefaultProviderInKeyFile,
  stripAnsiEscapeSequences,
  upsertProviderKeyInFile,
  validateWorkspaceDirCandidate,
  withFileLockSync,
  writeAtomicPrivateFileSync,
  buildDiagnosticsBundle,
  type LocalRuntimeRunnersState,
} from '../../../platform/src/index.ts';
import {
  isLocalModelPlaceholderKey,
  localModelById,
  localModelByPlaceholder,
  localModelByPort,
  localModels,
  matchOfficialProviderHost,
  matchVendorEnvRule,
  matchesHostSuffix,
  scanOrder,
  storageKinds,
  storageProviderEnvSpecs,
  vendorEnvRules,
  type CliFamilyDescriptor,
  type LocalModelDescriptor,
  type LocalModelId,
  type ProviderStorageKind,
  type VendorEnvRule,
} from '../../../platform/src/provider-descriptors.ts';
import {
  EMPTY_KEYS_FILE,
  PROVIDER_KIND_ALIASES,
  defaultModelForApiProviderKind,
  parseProviderApiMode,
  probePiAiAvailable,
  readProviderEnvForKind,
  readProviderKeysFile,
  selectAutoConfiguredProviderKind,
  type ParsedProviderKeysFile,
  type RealApiProviderKind,
} from '../../../runner/src/index.ts';

export type SetupRuntimeChoice = 'auto' | CliFamilyDescriptor['id'] | 'api';
export type SetupApiProvider = ProviderStorageKind;
export type SetupApiMode = 'chat' | 'responses' | 'anthropic';

export interface LeafDoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: 'ok' | 'warn' | 'fail' | 'info';
  readonly detail: string;
  readonly fix?: string;
}

export interface LeafDoctorApiProviderInfo {
  readonly provider: SetupApiProvider;
  readonly configured: boolean;
  readonly source: 'provider-keys.json' | 'env';
  readonly keyFingerprint?: string;
  readonly apiKeyEnv?: string;
  readonly baseUrl?: string;
  readonly apiMode?: SetupApiMode;
}

export interface LeafDoctorCliInfo {
  readonly id: CodingCliDiscovery['id'];
  readonly name: string;
  readonly binaryName: string;
  readonly found: boolean;
  readonly binaryPath: string | null;
  readonly hasCredentialFile: boolean;
  readonly authStatus: CodingCliDiscovery['authStatus'];
  readonly version?: string | null;
  readonly ideDetected?: boolean;
  readonly ideInstallPath?: string | null;
  readonly detectionNote?: string;
}

export type LeafDoctorLocalModelInfo = Omit<LocalModelEndpointDiscovery, 'tier'>;

export interface LeafDoctorPerfHistogram {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly maxMs: number;
}

export interface LeafDoctorGatewayPerf {
  readonly slowThresholdMs: number;
  readonly slowRequestCount: number;
  readonly global: LeafDoctorPerfHistogram;
  readonly topRoutes: readonly (LeafDoctorPerfHistogram & { readonly route: string })[];
  readonly ux?: {
    readonly artifactOpenMs?: LeafDoctorPerfHistogram;
    readonly issueSwitchMs?: LeafDoctorPerfHistogram;
    readonly bootstrapMs?: LeafDoctorPerfHistogram;
    readonly slowCount: number;
  };
}

export interface LeafDoctorReport {
  readonly schemaVersion: 1;
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly nodeVersion: string;
  readonly dataDir: string;
  readonly policyPath: string;
  readonly settingsPath: string;
  readonly providerKeysPath: string;
  readonly gateway: {
    readonly url: string;
    readonly running: boolean;
    readonly degraded?: boolean;
    readonly runners?: LocalRuntimeRunnersState;
    readonly latencyMs?: number;
    readonly authRequired?: boolean;
    readonly perf?: LeafDoctorGatewayPerf;
    readonly detail: string;
  };
  readonly runtimes: {
    readonly clis: readonly LeafDoctorCliInfo[];
    readonly localModels: readonly LeafDoctorLocalModelInfo[];
    readonly apiProviders: readonly LeafDoctorApiProviderInfo[];
    readonly configured: {
      readonly rootRuntime: string | null;
      readonly defaultModel: string | null;
      readonly providerBaseUrl: string | null;
      readonly workspaceDir: string | null;
      readonly onboardingCompleted: boolean;
    };
  };
  readonly checks: readonly LeafDoctorCheck[];
  readonly fixes: readonly string[];
}

export interface RunLeafDoctorOptions {
  readonly dataDir?: string;
  readonly homeDir?: string;
  readonly cwd?: string;
  readonly gatewayUrl?: string;
  readonly skipLocalModels?: boolean;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly nodeVersion?: string;
  readonly fetchFn?: FetchLike;
  readonly now?: () => number;
  readonly readDeviceId?: (targetPath: string) => number | null;
  readonly hydrateEnv?: typeof hydrateProcessEnvIfNeeded;
}

export interface RunLeafSetupOptions extends RunLeafDoctorOptions {
  readonly runtime?: SetupRuntimeChoice;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly provider?: SetupApiProvider;
  readonly apiMode?: SetupApiMode;
  readonly apiKeyEnv?: string;
  readonly apiKeyFromStdin?: string;
  readonly workspace?: string;
  readonly force?: boolean;
}

export interface LeafSetupResult {
  readonly liveSync?: 'applied' | 'restart-required';
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly configured: boolean;
  readonly selectedRuntime: string | null;
  readonly rootRuntime: string | null;
  readonly projectRuntime: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly baseUrl: string | null;
  readonly keyFingerprint?: string;
  readonly apiKeyEnv?: string;
  readonly workspace: string | null;
  readonly filesWritten: readonly string[];
  readonly warnings: readonly string[];
  /** Direct recovery choices when auto discovery found CLIs without credentials. */
  readonly hint?: string;
  readonly remediation?: readonly string[];
  readonly doctor: LeafDoctorReport;
}

export interface DoctorSetupCliIoOptions {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly readStdin?: () => Promise<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly nodeVersion?: string;
  readonly fetchFn?: FetchLike;
  readonly now?: () => number;
  readonly readDeviceId?: (targetPath: string) => number | null;
  readonly hydrateEnv?: typeof hydrateProcessEnvIfNeeded;
}

export const execFileAsync = promisify(execFile);
export const MIN_NODE_MAJOR = 24;
export const MIN_NODE_MINOR = 15;
export const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;
export const SYSTEM_TOOL_PROBE_TIMEOUT_MS = 1_500;
export const DOCTOR_SHELL_HYDRATION_TIMEOUT_MS = 4_000;
export const DEFAULT_GATEWAY_PORT = 3140;
export const GATEWAY_HEALTH_TIMEOUT_MS = 500;
export const MAX_PROBE_TIMEOUT_MS = 15_000;
export const MAX_KEYS_FILE_BYTES = 256 * 1024;
export const MAX_STDIN_KEY_BYTES = 16 * 1024;
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const STRICT_UINT_RE = /^\d+$/;
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const CANONICAL_API_PROVIDERS: readonly SetupApiProvider[] = storageKinds;

export const SETUP_CLI_RUNTIME_IDS = scanOrder;
export const VALID_RUNTIME_CHOICES = new Set<string>(['auto', ...SETUP_CLI_RUNTIME_IDS, 'api']);
export const SETUP_RUNTIME_OPTIONS_HELP = ['auto', ...SETUP_CLI_RUNTIME_IDS, 'api'].join('|');
export const SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP = [...SETUP_CLI_RUNTIME_IDS, 'api'].join('|');
export const SETUP_PROVIDER_OPTIONS_HELP = storageKinds.join('|');
export const LOCAL_MODEL_LABELS_SLASH = localModels.map((descriptor) => descriptor.label).join(' / ');
export const LOCAL_MODEL_LABELS_COMPACT = localModels.map((descriptor) => descriptor.label).join('/');
export const DEFAULT_LOOPBACK_PLACEHOLDER_MODEL: LocalModelDescriptor = localModels[0]!;

export const DOCTOR_HELP = `leaf doctor — Deterministic local environment & runtime readiness check

Usage:
  leaf doctor [options]

Options:
  --json                 Emit machine-readable JSON report
  --data-dir <dir>       Leaf data directory (default: ${DATA_DIR_HELP})
  --home <dir>           Override home directory for CLI discovery
  --gateway-url <url>    Local Gateway base URL to probe /healthz (default: LEAF_GATEWAY_URL or running local Gateway for data dir)
  --skip-local-models    Skip localhost ${LOCAL_MODEL_LABELS_SLASH} probes
  --timeout-ms <ms>      Probe timeout in ms (50–15000, defaults vary by CLI, 350 local models, 500 Gateway)
  --bundle               Write a redacted diagnostics bundle instead of the readiness report
  --out <path>           Bundle output path (defaults to stdout, only with --bundle)
  -h, --help             Show this help

Shares runtime discovery & auth probing with \`leaf node doctor\`.
Exit codes: 0 ready or help, 1 needs attention, 2 invalid arguments or command error.
`;

export const SETUP_HELP = `leaf setup — Primary single-host Leaf Agent configuration

Usage:
  leaf setup [options]
  leaf setup scan-work [--days N] [--max-bytes N] [--max-projects N] [--roots <dir>] [--sources <list>] [--home <dir>] [--json]
  leaf setup import-history [--project <dir> ...] [--apply | --clear] [--source claude|codex] [--data-dir <dir>] [--gateway-url <url>] [--token <secret> | --passphrase <secret>] [--json]
                           (read-only preview by default; --apply requires at least one --project <dir>)

Options:
  --runtime <${SETUP_RUNTIME_OPTIONS_HELP}>  Runtime mode (default: auto)
                           Auto authorizes all signed-in CLIs when it selects a CLI.
  --model <id>             Default model identifier
  --base-url <url>         Custom API endpoint base URL (OpenAI/Anthropic/Ollama/OpenRouter)
  --provider <kind>        API provider kind: ${SETUP_PROVIDER_OPTIONS_HELP} (auto-inferred)
  --api-mode <mode>        API wire mode: chat|responses|anthropic
  --api-key-env <VAR>      Environment variable name storing the API key (reference-only)
  --api-key-stdin          Read API key securely from stdin (never passed via argv/history)
  --workspace <dir>        Default workspace directory
  --data-dir <dir>         Leaf data directory (default: ${DATA_DIR_HELP})
  --force                  Allow overwriting an existing initialized config or backing up & rebuilding corrupted JSON config
  --home <dir>             Override home directory for CLI discovery
  --gateway-url <url>      Local Gateway base URL to probe /healthz (default: LEAF_GATEWAY_URL or running local Gateway for data dir)
  --skip-local-models      Skip localhost ${LOCAL_MODEL_LABELS_SLASH} probes
  --timeout-ms <ms>        Probe timeout in ms (50–15000, defaults vary by CLI, 350 local models, 500 Gateway)
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help

Writes <data-dir>/{settings.json,policy.json,provider-keys.json} and syncs node-setup-policy.json.
Use \`leaf settings\` / \`leaf policy\` for targeted edits and \`leaf node setup\` for execution-node binding.
Exit codes: 0 configured and ready or help, 1 needs attention, 2 invalid arguments or command error.
`;

export const maskApiKey = maskProviderApiKeyFingerprint;

export function isCliRuntimeConfirmedInPolicy(
  policyDefaultModel: string | undefined,
  cliFamily: string | null,
): boolean {
  if (!cliFamily || !policyDefaultModel?.trim()) return false;
  const parsed = parseCliPrefixFromModel(policyDefaultModel);
  if (parsed?.cli === cliFamily) return true;
  return parseCanonicalCliDriverName(policyDefaultModel) === cliFamily;
}

export function meetsMinNodeVersion(version: string): boolean {
  const cleaned = version.trim().replace(/^v/i, '');
  const [majorRaw, minorRaw] = cleaned.split('.');
  const major = Number.parseInt(majorRaw ?? '', 10);
  const minor = Number.parseInt(minorRaw ?? '', 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

export function expandLeadingTilde(raw: string, homeDir: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim();
  if (!trimmed || !homeDir) return trimmed;
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || (platform === 'win32' && trimmed.startsWith('~\\'))) {
    const rest = trimmed.slice(2);
    return platform === 'win32' ? path.win32.join(homeDir, rest) : path.join(homeDir, rest);
  }
  return trimmed;
}

export function normalizeHomeDirOption(
  rawHome: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const trimmed = rawHome?.trim();
  if (!trimmed) return undefined;
  const ambientHome = resolveHomeDir({ env, platform });
  return expandLeadingTilde(trimmed, ambientHome, platform);
}

export function resolveDataDir(opts: { dataDir?: string; homeDir?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): string {
  const resolvedHome = resolveHomeDir({ homeDir: opts.homeDir, env: opts.env, platform: opts.platform });
  if (opts.dataDir?.trim()) {
    const expanded = expandLeadingTilde(opts.dataDir.trim(), resolvedHome, opts.platform);
    return resolveConfiguredPath(expanded, opts.platform);
  }
  return resolveDefaultLocalDataDir({
    env: opts.env,
    platform: opts.platform,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  });
}

export function pickPreferredApiProvider(
  configured: readonly LeafDoctorApiProviderInfo[],
  env: NodeJS.ProcessEnv,
  fileData: ParsedProviderKeysFile,
): LeafDoctorApiProviderInfo | undefined {
  if (configured.length === 0) return undefined;
  const autoKind = selectAutoConfiguredProviderKind(env, fileData);
  if (autoKind) {
    const matched = configured.find((p) => p.provider === autoKind);
    if (matched) return matched;
  }
  return configured[0];
}

export function resolveProviderKeysPath(dataDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const explicit = nonEmpty(readEnvVar(env, 'LEAF_PROVIDER_KEYS_FILE', platform));
  return explicit ? resolveConfiguredPath(explicit, platform) : path.join(dataDir, 'provider-keys.json');
}

export function resolveSettingsPath(dataDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const explicit = nonEmpty(readEnvVar(env, 'LEAF_SETTINGS_PATH', platform));
  return explicit ? resolveConfiguredPath(explicit, platform) : path.join(dataDir, 'settings.json');
}

export function checkDataDirWritable(dataDir: string): { ok: boolean; exists: boolean; detail: string } {
  try {
    const st = fs.lstatSync(dataDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, exists: true, detail: `${dataDir} exists but is not a regular directory` };
    }
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return { ok: true, exists: true, detail: `${dataDir} (exists, writable)` };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      return { ok: false, exists: true, detail: `${dataDir} is not writable (${code ?? 'error'})` };
    }
    // Walk up to nearest existing ancestor to verify creation permission without mutating disk.
    let cur = path.dirname(dataDir);
    while (true) {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          let targetStat: fs.Stats;
          try {
            targetStat = fs.statSync(cur);
          } catch (symErr: unknown) {
            const symCode = (symErr as NodeJS.ErrnoException)?.code;
            return {
              ok: false,
              exists: false,
              detail: `Parent ${cur} is a broken or inaccessible symlink (${symCode ?? 'error'})`,
            };
          }
          if (!targetStat.isDirectory()) {
            return { ok: false, exists: false, detail: `Parent ${cur} is not a directory` };
          }
          const realParent = fs.realpathSync(cur);
          if (realParent === path.parse(realParent).root) {
            return {
              ok: false,
              exists: false,
              detail: `Refusing to create data directory under symlinked filesystem root ${cur}`,
            };
          }
          fs.accessSync(realParent, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
          return { ok: true, exists: false, detail: `${dataDir} (not created yet; parent ${cur} is writable)` };
        }
        if (!lst.isDirectory()) {
          return { ok: false, exists: false, detail: `Parent ${cur} is not a directory` };
        }
        fs.accessSync(cur, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
        return { ok: true, exists: false, detail: `${dataDir} (not created yet; parent ${cur} is writable)` };
      } catch (parentErr: unknown) {
        const pCode = (parentErr as NodeJS.ErrnoException)?.code;
        if (pCode === 'ENOENT') {
          const next = path.dirname(cur);
          if (next === cur) {
            return { ok: false, exists: false, detail: `No writable parent directory found for ${dataDir}` };
          }
          cur = next;
          continue;
        }
        return { ok: false, exists: false, detail: `Parent ${cur} is not writable (${pCode ?? 'error'})` };
      }
    }
  }
}

export function isWorkspaceDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function isValidDotGitEntry(dotGitPath: string): boolean {
  try {
    const st = fs.statSync(dotGitPath);
    if (st.isDirectory()) {
      return fs.statSync(path.join(dotGitPath, 'HEAD')).isFile();
    }
    if (st.isFile() && st.size > 0 && st.size <= 4096) {
      const head = fs.readFileSync(dotGitPath, 'utf8').trim();
      return /^gitdir:\s+\S+/i.test(head);
    }
    return false;
  } catch {
    return false;
  }
}

export function findEnclosingGitRepoRoot(startDir: string): string | null {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 64; depth += 1) {
    if (isValidDotGitEntry(path.join(cur, '.git'))) {
      return safeRealpath(cur);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function readFilesystemDeviceId(targetPath: string): number | null {
  let cur = path.resolve(targetPath);
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const st = fs.statSync(cur);
      return typeof st.dev === 'number' && Number.isFinite(st.dev) ? st.dev : null;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return null;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}

export function resolveDoctorWorktreeBaseDir(opts: {
  dataDir: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): string {
  const fromEnv = nonEmpty(readEnvVar(opts.env, 'LEAF_WORKTREE_BASE_DIR', opts.platform));
  if (fromEnv) {
    const expanded = expandLeadingTilde(fromEnv, opts.homeDir, opts.platform);
    return resolveConfiguredPath(expanded, opts.platform);
  }
  return path.join(opts.dataDir, 'worktrees');
}

export function checkWorktreeVolumeCow(opts: {
  cwd: string;
  configuredWorkspaceDir: string | null;
  dataDir: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  readDeviceId?: (targetPath: string) => number | null;
}): LeafDoctorCheck | undefined {
  const gitRoot = isWorkspaceDirectory(opts.cwd) ? findEnclosingGitRepoRoot(opts.cwd) : null;
  const sourceDir =
    gitRoot ??
    (opts.configuredWorkspaceDir && isWorkspaceDirectory(opts.configuredWorkspaceDir)
      ? safeRealpath(opts.configuredWorkspaceDir)
      : null);
  if (!sourceDir) return undefined;

  const worktreeBaseDir = resolveDoctorWorktreeBaseDir({
    dataDir: opts.dataDir,
    homeDir: opts.homeDir,
    env: opts.env,
    platform: opts.platform,
  });
  const readDev = opts.readDeviceId ?? readFilesystemDeviceId;
  const srcDev = readDev(sourceDir);
  const dstDev = readDev(worktreeBaseDir);
  if (srcDev === null || dstDev === null) return undefined;

  if (srcDev !== dstDev) {
    return {
      id: 'worktree_cow',
      label: 'Worktree Copy-on-Write',
      status: 'warn',
      detail: `Workspace (${sourceDir}) and worktree base (${worktreeBaseDir}) are on different filesystem volumes (EXDEV); instant APFS/Reflink Copy-on-Write is unavailable, so worktrees fall back to slower shallow/copy materialization and skip Rust target/ clones`,
      fix: `Set LEAF_WORKTREE_BASE_DIR=<same-volume-path> to a dedicated directory on the same volume as ${sourceDir} (outside your repository, never .leaf-worktrees inside the repo) to enable instant APFS/Reflink Copy-on-Write worktrees`,
    };
  }

  return {
    id: 'worktree_cow',
    label: 'Worktree Copy-on-Write',
    status: 'ok',
    detail: `Workspace (${sourceDir}) and worktree base (${worktreeBaseDir}) share the same filesystem volume`,
  };
}

export function readJsonObjectSafe(filePath: string): { exists: boolean; ok: boolean; data: Record<string, unknown>; error?: string } {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { exists: true, ok: false, data: {}, error: 'Path is not a regular file' };
    }
    if (st.size > MAX_KEYS_FILE_BYTES) {
      return { exists: true, ok: false, data: {}, error: `File exceeds ${MAX_KEYS_FILE_BYTES} bytes` };
    }
    const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8'))) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, data: {}, error: 'Expected JSON object' };
    }
    return { exists: true, ok: true, data: parsed as Record<string, unknown> };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, ok: true, data: {} };
    }
    return {
      exists: true,
      ok: false,
      data: {},
      error: redactSecrets(errorMessage(err)),
    };
  }
}

// --- Credential check (pure policy & env/file inspection; zero network probing) ---

export const SETUP_VENDOR_ENV_ORIGIN_RULES: readonly VendorEnvRule[] = vendorEnvRules('cli');

export type LocalRuntime = Awaited<ReturnType<typeof inspectLocalRuntime>>;

export function apiKeyPipe(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '$env:API_KEY |' : `printf '%s' "$API_KEY" |`;
}


export function isCliVersionUnsupportedNote(note: string | undefined): boolean {
  return typeof note === 'string' && /^CLI version unsupported\b/.test(note.trim());
}

export function extractUnsupportedCliVersion(note: string | undefined): string | null {
  if (typeof note !== 'string') return null;
  const match = /^CLI version unsupported\s+\(([^)]+)\)/.exec(note.trim());
  const ver = match?.[1]?.trim();
  return ver ? ver : null;
}

export function customApiSetupHint(platform: NodeJS.Platform): string {
  return `Re-run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider custom --base-url <url> --model <model-id> --api-key-stdin\` (or pass \`--api-key-env <ENV_VAR>\`)`;
}

// Shared runtime bindings for extracted domain modules.
export { cliErrorWriter, DATA_DIR_HELP, errorMessage, nonEmptyString as nonEmpty, parseStrictCliArgs, parseStrictUint, stripUtf8Bom } from '../cli-output.ts';
export { hasForeignLeafInstanceEnv } from '../config.ts';
export { KernelClient } from '../../../kernel/src/index.ts';
export { inspectLocalRuntime } from '../local-lifecycle.ts';
export { SUPPORTED_CLI_META, formatCliPolicyModel, isCliProbeCrashNote, resolveNodeRuntimeFromLeafSetup, scanCanonicalCodingClis, syncNodeSetupPolicyFromLeafSetup } from '../node-setup-sync.ts';
export { initialMaxConcurrent, validateProviderApiKeyEnv } from '../../../gateway/src/index.ts';
export { NODE_SETUP_POLICY_FILENAME, cliDispatchBlockReason, hydrateProcessEnvIfNeeded, loadNodeSetupPolicy, parseStrictLoopbackBaseUrl, resolveHomeDir, resolvePlatformScanEnv, scanLocalModels, shortIdToCliCatalogId } from '../../../node/src/index.ts';
export {
  PolicyStore, RELEASE_CANARY_ACTOR_ID, canonicalCliToRuntimeMode, extractPrimaryProviderCredential,
  findBlockedProviderAddressReason, findProviderBlock, findSecretViolation, formatApiWorkerModel, formatGatewayConnectUrl,
  isDefaultWorkerModel, isSameOrWithinDir, isWithinLeafOwnRuntimeInstall, lookPath, maskProviderApiKeyFingerprint,
  normalizeGatewayConnectUrl, normalizeTurnRuntimeMode, originsMatchForKeyInheritance, parseApiTargetSpec,
  parseCanonicalCliDriverName, parseCliPrefixFromModel, parseLocalRuntimeRunnersState, readEnvVar,
  readProviderKeysDocumentSafeSync, readProxyEnvConfig, redactSecrets, resolveConfiguredPath, resolveDefaultLocalDataDir,
  resolveDelegateModelFromRolePolicy, resolvePolicyFilePath, resolveSafeWorkspaceDir, resolveSettingsRuntimeMode,
  safeRealpath, setDefaultProviderInKeyFile, stripAnsiEscapeSequences, upsertProviderKeyInFile,
  validateWorkspaceDirCandidate, withFileLockSync, writeAtomicPrivateFileSync, buildDiagnosticsBundle,
} from '../../../platform/src/index.ts';
export {
  EMPTY_KEYS_FILE, PROVIDER_KIND_ALIASES, defaultModelForApiProviderKind, parseProviderApiMode, probePiAiAvailable,
  readProviderEnvForKind, readProviderKeysFile, selectAutoConfiguredProviderKind,
} from '../../../runner/src/index.ts';

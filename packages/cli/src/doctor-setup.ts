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
} from './cli-output.ts';
import { hasForeignLeafInstanceEnv } from './config.ts';
import { KernelClient, type ActorRecord } from '../../kernel/src/index.ts';
import { inspectLocalRuntime } from './local-lifecycle.ts';
import {
  SUPPORTED_CLI_META,
  formatCliPolicyModel,
  isCliProbeCrashNote,
  localModelById,
  resolveNodeRuntimeFromLeafSetup,
  scanCanonicalCodingClis,
  syncNodeSetupPolicyFromLeafSetup,
} from './node-setup-sync.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  initialMaxConcurrent,
  validateProviderApiKeyEnv,
} from '../../gateway/src/index.ts';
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
} from '../../node/src/index.ts';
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
} from '../../platform/src/index.ts';
import {
  localModelByPort,
  localModels,
  scanOrder,
  storageKinds,
  vendorEnvRules,
  type CliFamilyDescriptor,
  type LocalModelDescriptor,
  type LocalModelId,
  type ProviderStorageKind,
  type VendorEnvRule,
} from '../../platform/src/provider-descriptors.ts';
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
} from '../../runner/src/index.ts';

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

const execFileAsync = promisify(execFile);
const MIN_NODE_MAJOR = 24;
const MIN_NODE_MINOR = 15;
const MIN_NODE_VERSION = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;
const SYSTEM_TOOL_PROBE_TIMEOUT_MS = 1_500;
const DOCTOR_SHELL_HYDRATION_TIMEOUT_MS = 4_000;
const DEFAULT_GATEWAY_PORT = 3140;
const GATEWAY_HEALTH_TIMEOUT_MS = 500;
const MAX_PROBE_TIMEOUT_MS = 15_000;
const MAX_KEYS_FILE_BYTES = 256 * 1024;
const MAX_STDIN_KEY_BYTES = 16 * 1024;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const STRICT_UINT_RE = /^\d+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CANONICAL_API_PROVIDERS: readonly SetupApiProvider[] = storageKinds;

const SETUP_CLI_RUNTIME_IDS = scanOrder;
const VALID_RUNTIME_CHOICES = new Set<string>(['auto', ...SETUP_CLI_RUNTIME_IDS, 'api']);
const SETUP_RUNTIME_OPTIONS_HELP = ['auto', ...SETUP_CLI_RUNTIME_IDS, 'api'].join('|');
const SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP = [...SETUP_CLI_RUNTIME_IDS, 'api'].join('|');
const SETUP_PROVIDER_OPTIONS_HELP = storageKinds.join('|');
const LOCAL_MODEL_LABELS_SLASH = localModels.map((descriptor) => descriptor.label).join(' / ');
const LOCAL_MODEL_LABELS_COMPACT = localModels.map((descriptor) => descriptor.label).join('/');
const LOCAL_MODEL_PLACEHOLDER_KEYS = new Set<string>(
  localModels.flatMap((descriptor) => descriptor.aliasesByInput.placeholder),
);
const DEFAULT_LOOPBACK_PLACEHOLDER_MODEL: LocalModelDescriptor = localModels[0]!;

const DOCTOR_HELP = `leaf doctor — Deterministic local environment & runtime readiness check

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

const SETUP_HELP = `leaf setup — Primary single-host Leaf Agent configuration

Usage:
  leaf setup [options]
  leaf setup scan-work [--days N] [--max-bytes N] [--max-projects N] [--roots <dir>] [--home <dir>] [--json]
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

const maskApiKey = maskProviderApiKeyFingerprint;

function isCliRuntimeConfirmedInPolicy(
  policyDefaultModel: string | undefined,
  cliFamily: string | null,
): boolean {
  if (!cliFamily || !policyDefaultModel?.trim()) return false;
  const parsed = parseCliPrefixFromModel(policyDefaultModel);
  if (parsed?.cli === cliFamily) return true;
  return parseCanonicalCliDriverName(policyDefaultModel) === cliFamily;
}

function meetsMinNodeVersion(version: string): boolean {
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

function normalizeHomeDirOption(
  rawHome: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const trimmed = rawHome?.trim();
  if (!trimmed) return undefined;
  const ambientHome = resolveHomeDir({ env, platform });
  return expandLeadingTilde(trimmed, ambientHome, platform);
}

function resolveDataDir(opts: { dataDir?: string; homeDir?: string; env: NodeJS.ProcessEnv; platform: NodeJS.Platform }): string {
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

function pickPreferredApiProvider(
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

function resolveProviderKeysPath(dataDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const explicit = nonEmpty(readEnvVar(env, 'LEAF_PROVIDER_KEYS_FILE', platform));
  return explicit ? resolveConfiguredPath(explicit, platform) : path.join(dataDir, 'provider-keys.json');
}

function resolveSettingsPath(dataDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const explicit = nonEmpty(readEnvVar(env, 'LEAF_SETTINGS_PATH', platform));
  return explicit ? resolveConfiguredPath(explicit, platform) : path.join(dataDir, 'settings.json');
}

function checkDataDirWritable(dataDir: string): { ok: boolean; exists: boolean; detail: string } {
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

function isWorkspaceDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isValidDotGitEntry(dotGitPath: string): boolean {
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

function findEnclosingGitRepoRoot(startDir: string): string | null {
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

function readFilesystemDeviceId(targetPath: string): number | null {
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

function resolveDoctorWorktreeBaseDir(opts: {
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

function checkWorktreeVolumeCow(opts: {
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

function readJsonObjectSafe(filePath: string): { exists: boolean; ok: boolean; data: Record<string, unknown>; error?: string } {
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

const SETUP_VENDOR_ENV_ORIGIN_RULES: readonly VendorEnvRule[] = vendorEnvRules('cli');

const OFFICIAL_ENV_PREFIXES_BY_KIND: ReadonlyMap<RealApiProviderKind, readonly string[]> = (() => {
  const byKind = new Map<RealApiProviderKind, string[]>();
  for (const rule of SETUP_VENDOR_ENV_ORIGIN_RULES) {
    if (!rule.officialKind) continue;
    const list = byKind.get(rule.officialKind) ?? [];
    list.push(rule.envPrefix);
    byKind.set(rule.officialKind, list);
  }
  return byKind;
})();

function resolveApiProviderEnvVarName(kind: RealApiProviderKind, env: NodeJS.ProcessEnv): string | undefined {
  if (kind === 'custom') {
    if (nonEmpty(env.LEAF_CUSTOM_GATEWAY_API_KEY)) return 'LEAF_CUSTOM_GATEWAY_API_KEY';
    if (nonEmpty(env.LEAF_CUSTOM_KEYS)) return 'LEAF_CUSTOM_KEYS';
    const openaiPrimary = OFFICIAL_ENV_PREFIXES_BY_KIND.get('openai')?.[0];
    if (openaiPrimary && nonEmpty(env[openaiPrimary])) return openaiPrimary;
    return undefined;
  }
  for (const envName of OFFICIAL_ENV_PREFIXES_BY_KIND.get(kind) ?? []) {
    if (nonEmpty(env[envName])) return envName;
  }
  const poolVar = `LEAF_${kind.toUpperCase()}_KEYS`;
  if (nonEmpty(env[poolVar])) return poolVar;
  return undefined;
}

function findDisallowedSetupApiKeyEnvTargetReason(
  envName: string,
  kind: RealApiProviderKind,
  targetBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const check = validateProviderApiKeyEnv(envName);
  if (!check.ok) return check.error;
  const matchedRule = SETUP_VENDOR_ENV_ORIGIN_RULES.find(
    (rule) => check.name === rule.envPrefix || check.name.startsWith(`${rule.envPrefix}_`),
  );
  if (!matchedRule) return null;
  if (!targetBaseUrl) {
    if (matchedRule.officialKind === kind || (matchedRule.allowLoopback === true && kind === 'custom')) {
      return null;
    }
    return `vendor environment variable "${check.name}" cannot be bound to provider "${kind}" without a matching official --base-url (use a dedicated uppercase *_API_KEY or *_KEY variable name such as CUSTOM_KEY)`;
  }
  let parsed: URL;
  try {
    parsed = new URL(targetBaseUrl);
  } catch {
    return 'invalid target baseUrl';
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (matchedRule.allowLoopback && isLoopback) return null;
  if (parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
    if (
      (matchedRule.officialKind && inferApiProvider({ baseUrl: parsed.origin }) === matchedRule.officialKind) ||
      matchedRule.allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
    ) {
      return null;
    }
  }
  const configuredBaseUrlVars = [...(matchedRule.baseUrlEnvs ?? []), 'LEAF_CUSTOM_GATEWAY_BASE_URL'];
  for (const baseUrlVar of configuredBaseUrlVars) {
    const rawConfigured = nonEmpty(env[baseUrlVar]);
    if (!rawConfigured) continue;
    try {
      if (new URL(rawConfigured).origin.toLowerCase() === parsed.origin.toLowerCase()) {
        return null;
      }
    } catch {
      // ignore invalid env URL
    }
  }
  return `vendor environment variable "${check.name}" is restricted to its official origin and cannot be sent to "${redactSecrets(parsed.origin)}" (use a dedicated uppercase *_API_KEY or *_KEY variable name such as CUSTOM_KEY)`;
}

function inspectProviderCredentials(
  providerKeysPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): {
  providers: LeafDoctorApiProviderInfo[];
  defaultProvider?: SetupApiProvider;
  fileData: ParsedProviderKeysFile;
  fileExists: boolean;
  fileValid: boolean;
  fileError?: string;
  insecureMode?: number;
  rejectedEnvByKind: ReadonlyMap<RealApiProviderKind, { envName: string; reason: string }>;
} {
  let fileExists = false;
  let fileValid = true;
  let fileError: string | undefined;
  let insecureMode: number | undefined;

  const docRes = readJsonObjectSafe(providerKeysPath);
  const hasInvalidProvidersField =
    docRes.exists &&
    docRes.ok &&
    docRes.data.providers !== undefined &&
    (typeof docRes.data.providers !== 'object' ||
      docRes.data.providers === null ||
      Array.isArray(docRes.data.providers));
  fileExists = docRes.exists;
  fileValid = docRes.ok && !hasInvalidProvidersField;
  fileError =
    docRes.error ??
    (hasInvalidProvidersField ? 'Invalid "providers" field (expected JSON object)' : undefined);

  if (fileExists && platform !== 'win32') {
    try {
      const st = fs.lstatSync(providerKeysPath);
      const mode = st.mode & 0o777;
      if ((mode & 0o077) !== 0) insecureMode = mode;
    } catch {
      // ignore stat race
    }
  }

  const fileData: ParsedProviderKeysFile =
    docRes.exists && fileValid ? readProviderKeysFile(providerKeysPath, env) : EMPTY_KEYS_FILE;

  // Extract raw apiKeyEnv metadata from file blocks (for display, unset-env & rejected-env diagnostics).
  const fileEnvRefByKind = new Map<RealApiProviderKind, { activeEnv?: string; unsetEnv?: string }>();
  const rejectedEnvByKind = new Map<RealApiProviderKind, { envName: string; reason: string }>();
  if (docRes.exists && docRes.ok) {
    const rawProviders = docRes.data.providers;
    if (rawProviders && typeof rawProviders === 'object' && !Array.isArray(rawProviders)) {
      for (const [rawKey, rawBlock] of Object.entries(rawProviders as Record<string, unknown>)) {
        const kind = PROVIDER_KIND_ALIASES[rawKey.trim().toLowerCase()];
        if (!kind || !rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
        const block = rawBlock as Record<string, unknown>;
        const slots = Array.isArray(block.slots)
          ? (block.slots.filter((s) => s && typeof s === 'object' && !Array.isArray(s)) as Record<string, unknown>[])
          : [];
        const blockBaseUrl = nonEmpty(block.baseUrl);
        const envRefs: Array<{ ref: string; targetBaseUrl?: string }> = [];
        for (const slot of slots) {
          const ref = nonEmpty(slot.apiKeyEnv);
          if (ref) envRefs.push({ ref, targetBaseUrl: nonEmpty(slot.baseUrl) ?? blockBaseUrl });
        }
        const blockRef = nonEmpty(block.apiKeyEnv);
        if (blockRef) envRefs.push({ ref: blockRef, targetBaseUrl: blockBaseUrl });

        const allowedRefs: string[] = [];
        for (const item of envRefs) {
          const disallowedReason = findDisallowedSetupApiKeyEnvTargetReason(
            item.ref,
            kind,
            item.targetBaseUrl,
            env,
          );
          if (disallowedReason) {
            if (!rejectedEnvByKind.has(kind)) {
              rejectedEnvByKind.set(kind, { envName: item.ref, reason: disallowedReason });
            }
          } else {
            allowedRefs.push(item.ref);
          }
        }
        const activeEnv = allowedRefs.find((r) => Boolean(nonEmpty(env[r])));
        const unsetEnv = allowedRefs.find((r) => !nonEmpty(env[r]));
        const prev = fileEnvRefByKind.get(kind);
        fileEnvRefByKind.set(kind, {
          activeEnv: prev?.activeEnv ?? activeEnv,
          unsetEnv: prev?.unsetEnv ?? unsetEnv,
        });
      }
    }
  }

  const providers: LeafDoctorApiProviderInfo[] = [];
  for (const kind of CANONICAL_API_PROVIDERS) {
    const resolved = readProviderEnvForKind(kind, env, fileData);
    const fileEntry = fileData.byKind.get(kind);
    const envRef = fileEnvRefByKind.get(kind);

    // Avoid duplicating a phantom env-only `custom` entry when only OPENAI_API_KEY + official OPENAI_BASE_URL are set.
    if (
      kind === 'custom' &&
      !fileEntry &&
      resolved.hasEnvCreds &&
      !nonEmpty(env.LEAF_CUSTOM_GATEWAY_API_KEY) &&
      !nonEmpty(env.LEAF_CUSTOM_KEYS) &&
      !nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL)
    ) {
      const openAiBase = nonEmpty(env.OPENAI_BASE_URL);
      if (openAiBase && originsMatchForKeyInheritance('openai', undefined, openAiBase, false)) {
        continue;
      }
    }

    if (resolved.hasCreds) {
      // Exact parity with @leaf/runner: env credentials override or supplement an unset file entry.
      const fromFile = Boolean(fileEntry?.hasCreds && !resolved.hasEnvCreds);
      const apiKeyEnv = fromFile ? envRef?.activeEnv : resolveApiProviderEnvVarName(kind, env);
      providers.push({
        provider: kind,
        configured: true,
        source: fromFile ? 'provider-keys.json' : 'env',
        ...(resolved.apiKey ? { keyFingerprint: maskApiKey(resolved.apiKey) } : {}),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
        ...(resolved.baseUrl ? { baseUrl: redactSecrets(resolved.baseUrl) } : {}),
        ...(resolved.apiMode ? { apiMode: resolved.apiMode } : {}),
      });
    } else if (fileEntry || envRef?.unsetEnv || rejectedEnvByKind.has(kind)) {
      const rejectedEnv = rejectedEnvByKind.get(kind);
      providers.push({
        provider: kind,
        configured: false,
        source: 'provider-keys.json',
        ...((envRef?.unsetEnv ?? rejectedEnv?.envName)
          ? { apiKeyEnv: envRef?.unsetEnv ?? rejectedEnv?.envName }
          : {}),
        ...(fileEntry?.baseUrl ? { baseUrl: redactSecrets(fileEntry.baseUrl) } : {}),
        ...(fileEntry?.apiMode ? { apiMode: fileEntry.apiMode } : {}),
      });
    }
  }

  return {
    providers,
    ...(fileData.defaultProvider ? { defaultProvider: fileData.defaultProvider } : {}),
    fileData,
    fileExists,
    fileValid,
    ...(fileError ? { fileError } : {}),
    ...(insecureMode !== undefined ? { insecureMode } : {}),
    rejectedEnvByKind,
  };
}

async function probeGatewayHealth(
  url: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  now: () => number,
): Promise<LeafDoctorReport['gateway']> {
  const baseUrl = url.replace(/\/+$/, '');
  const healthUrl = `${baseUrl}/healthz`;
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(healthUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    const latencyMs = Math.max(0, now() - started);
    if (res.status >= 300 && res.status < 400) {
      return { url: baseUrl, running: false, latencyMs, detail: `HTTP ${res.status} redirect rejected from ${healthUrl}` };
    }
    if (!res.ok) {
      return {
        url: baseUrl, running: false, latencyMs,
        ...(res.status === 401 || res.status === 403 ? { authRequired: true } : {}),
        detail: `HTTP ${res.status} from ${healthUrl}`,
      };
    }
    const body = (await res.json().catch(() => null)) as {
      ok?: unknown;
      status?: unknown;
      degraded?: unknown;
      activeRunners?: unknown;
      configuredRunners?: unknown;
      runnerCircuitOpen?: unknown;
      runners?: unknown;
    } | null;
    if (body && body.ok === true) {
      const runners = parseLocalRuntimeRunnersState(body.runners);
      const isDegraded =
        body.degraded === true ||
        (typeof body.status === 'string' && body.status.toLowerCase() !== 'ok') ||
        Boolean(runners?.degraded);
      if (isDegraded) {
        const runnerNote = runners
          ? `${runners.active}/${runners.configured} runners active${runners.circuitOpen ? '; runner circuit open' : ''}`
          : typeof body.activeRunners === 'number' && typeof body.configuredRunners === 'number'
            ? `${body.activeRunners}/${body.configuredRunners} runners active${body.runnerCircuitOpen === true ? '; runner circuit open' : ''}`
            : `status=${typeof body.status === 'string' ? body.status : 'degraded'}`;
        return {
          url: baseUrl,
          running: true,
          degraded: true,
          ...(runners ? { runners } : {}),
          latencyMs,
          detail: `Running (degraded: ${runnerNote}) at ${baseUrl} (${latencyMs}ms)`,
        };
      }
      return {
        url: baseUrl,
        running: true,
        ...(runners ? { runners } : {}),
        latencyMs,
        detail: `Running at ${baseUrl} (${latencyMs}ms)`,
      };
    }
    return { url: baseUrl, running: false, latencyMs, detail: `Unexpected /healthz response at ${baseUrl}` };
  } catch {
    return { url: baseUrl, running: false, detail: `Not running at ${baseUrl}` };
  } finally {
    clearTimeout(timer);
  }
}

function parseDoctorPerfHistogram(raw: unknown): LeafDoctorPerfHistogram | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const count = n(o.count), p50 = n(o.p50), p95 = n(o.p95), p99 = n(o.p99), maxMs = n(o.maxMs);
  if (count === null || p50 === null || p95 === null || p99 === null || maxMs === null) return undefined;
  return { count, p50, p95, p99, maxMs };
}

async function probeGatewayPerf(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  env: NodeJS.ProcessEnv,
): Promise<LeafDoctorGatewayPerf | undefined> {
  const perfUrl = `${baseUrl.replace(/\/+$/, '')}/api/diagnostics/perf`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 1_000));
  timer.unref?.();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = nonEmpty(env.LEAF_OWNER_TOKEN) ?? nonEmpty(env.LEAF_AUTH_TOKEN);
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchFn(perfUrl, { method: 'GET', redirect: 'manual', signal: controller.signal, headers });
    if (!res.ok) return undefined;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || body.ok !== true || !body.gateway || typeof body.gateway !== 'object') return undefined;
    const gw = body.gateway as Record<string, unknown>;
    const globalHist = parseDoctorPerfHistogram(gw.global);
    if (!globalHist) return undefined;
    const routesRaw = Array.isArray(gw.routes) ? gw.routes : [];
    const topRoutes = routesRaw
      .slice(0, 5)
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const rec = item as Record<string, unknown>;
        const route = typeof rec.route === 'string' && rec.route.trim() ? rec.route.trim() : null;
        const hist = parseDoctorPerfHistogram(rec);
        return route && hist ? { route, ...hist } : null;
      })
      .filter((x): x is LeafDoctorPerfHistogram & { route: string } => x !== null);
    const slowRequestCount = Array.isArray(gw.slowRequests) ? gw.slowRequests.length : 0;
    const slowThresholdMs = typeof body.slowThresholdMs === 'number' && Number.isFinite(body.slowThresholdMs) ? body.slowThresholdMs : 200;
    const fe = body.frontend && typeof body.frontend === 'object' ? (body.frontend as Record<string, unknown>) : null;
    const uxRaw = fe?.ux && typeof fe.ux === 'object' ? (fe.ux as Record<string, unknown>) : null;
    const artifactOpenMs = parseDoctorPerfHistogram(uxRaw?.artifactOpenMs);
    const issueSwitchMs = parseDoctorPerfHistogram(uxRaw?.issueSwitchMs);
    const bootstrapMs = parseDoctorPerfHistogram(uxRaw?.bootstrapMs);
    const uxSlowCount = Array.isArray(uxRaw?.recentSlow) ? uxRaw.recentSlow.length : 0;
    const hasUx = (artifactOpenMs?.count ?? 0) > 0 || (issueSwitchMs?.count ?? 0) > 0 || (bootstrapMs?.count ?? 0) > 0;
    return {
      slowThresholdMs,
      slowRequestCount,
      global: globalHist,
      topRoutes,
      ...(hasUx ? { ux: { artifactOpenMs, issueSwitchMs, bootstrapMs, slowCount: uxSlowCount } } : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function formatDefaultGatewayUrl(env: NodeJS.ProcessEnv): string {
  const rawHost = nonEmpty(env.LEAF_GATEWAY_HOST) ?? '127.0.0.1';
  let hostPart = rawHost;
  let embeddedPort: number | undefined;

  const bracketPortMatch = /^\[([^\]]+)\]:(\d+)$/.exec(rawHost);
  if (bracketPortMatch) {
    hostPart = bracketPortMatch[1]!;
    const p = Number.parseInt(bracketPortMatch[2]!, 10);
    if (Number.isFinite(p) && p > 0 && p <= 65_535) embeddedPort = p;
  } else {
    const singleColonPortMatch = /^([^:\s]+):(\d+)$/.exec(rawHost);
    if (singleColonPortMatch) {
      hostPart = singleColonPortMatch[1]!;
      const p = Number.parseInt(singleColonPortMatch[2]!, 10);
      if (Number.isFinite(p) && p > 0 && p <= 65_535) embeddedPort = p;
    }
  }

  const rawPortStr = nonEmpty(env.LEAF_GATEWAY_PORT);
  const gwPortRaw = rawPortStr && STRICT_UINT_RE.test(rawPortStr) ? Number.parseInt(rawPortStr, 10) : NaN;
  const gwPort =
    Number.isFinite(gwPortRaw) && gwPortRaw > 0 && gwPortRaw <= 65_535
      ? gwPortRaw
      : embeddedPort ?? DEFAULT_GATEWAY_PORT;

  const candidate = formatGatewayConnectUrl(hostPart, gwPort);
  const validated = validateHttpUrlFlag(candidate, '--gateway-url');
  return validated.ok ? validated.normalized : `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`;
}

function hasForeignOtherInstanceEnv(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  platform: NodeJS.Platform,
): boolean {
  const withoutGatewayUrl: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = platform === 'win32' ? key.toUpperCase() : key;
    if (upper === 'LEAF_GATEWAY_URL' || upper === 'LEAF_GATEWAY_BASE_URL') continue;
    withoutGatewayUrl[key] = value;
  }
  return hasForeignLeafInstanceEnv(withoutGatewayUrl, { dataDir }, platform);
}

function hasExplicitGatewayHostOrPortEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (nonEmpty(readEnvVar(env, 'LEAF_GATEWAY_HOST', platform))) return true;
  const rawPort = nonEmpty(readEnvVar(env, 'LEAF_GATEWAY_PORT', platform));
  if (!rawPort || !STRICT_UINT_RE.test(rawPort)) return false;
  const port = Number.parseInt(rawPort, 10);
  return Number.isFinite(port) && port > 0 && port <= 65_535;
}

interface DoctorGatewayTarget {
  readonly url: string;
  readonly probe: boolean;
  readonly skipDetail?: string;
}

async function resolveDoctorGatewayTarget(opts: {
  explicitGatewayUrl?: string;
  explicitDataDir: boolean;
  dataDir: string;
  dataDirExists: boolean;
  dataDirOk: boolean;
  localRuntime?: LocalRuntime;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  timeoutMs: number;
}): Promise<DoctorGatewayTarget> {
  if (opts.explicitGatewayUrl !== undefined) {
    const checkedGw = validateHttpUrlFlag(opts.explicitGatewayUrl, '--gateway-url');
    if (!checkedGw.ok) throw new Error(checkedGw.error);
    return { url: checkedGw.normalized, probe: true };
  }

  const foreignOtherEnv = opts.explicitDataDir
    ? hasForeignOtherInstanceEnv(opts.env, opts.dataDir, opts.platform)
    : false;
  if (!foreignOtherEnv) {
    const rawEnvUrl = nonEmpty(readEnvVar(opts.env, 'LEAF_GATEWAY_URL', opts.platform));
    const rawEnvBaseUrl = nonEmpty(readEnvVar(opts.env, 'LEAF_GATEWAY_BASE_URL', opts.platform));
    const envGatewayUrl = rawEnvUrl ?? rawEnvBaseUrl;
    if (envGatewayUrl) {
      const envVarName = rawEnvUrl ? 'LEAF_GATEWAY_URL' : 'LEAF_GATEWAY_BASE_URL';
      const checkedGw = validateHttpUrlFlag(envGatewayUrl, envVarName);
      if (!checkedGw.ok) throw new Error(checkedGw.error);
      return { url: checkedGw.normalized, probe: true };
    }
  }

  const defaultUrl = formatDefaultGatewayUrl(foreignOtherEnv ? {} : opts.env);
  if (!opts.dataDirExists) {
    return {
      url: defaultUrl,
      probe: false,
      skipDetail: 'Not running (data directory not created yet)',
    };
  }

  const runtime = opts.localRuntime ?? await inspectLocalRuntime({
    dataDir: opts.dataDir,
    hasExplicitDataDir: opts.explicitDataDir,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  });
  if (runtime.gatewayUrl) {
    // Runtime metadata may select a loopback port, never an external probe target.
    const candidate = URL.parse(runtime.gatewayUrl);
    const discovered = candidate && validateHttpUrlFlag(candidate.href, '--gateway-url');
    if (discovered && discovered.ok && discovered.isLoopback) {
      return { url: discovered.normalized, probe: true };
    }
    return {
      url: defaultUrl,
      probe: false,
      skipDetail: 'Not running (ignored non-loopback runtime gateway URL)',
    };
  }

  if (opts.dataDirOk && !foreignOtherEnv && hasExplicitGatewayHostOrPortEnv(opts.env, opts.platform)) {
    return { url: defaultUrl, probe: true };
  }

  return {
    url: defaultUrl,
    probe: false,
    skipDetail: `Not running (no active local runtime for ${opts.dataDir})`,
  };
}

/**
 * Hydrates the live POSIX host environment from the user's login shell (matching `leaf up`)
 * when callers scan the real default environment without an explicit custom `opts.env` or
 * `--home` override. Never mutates or leaks host state into isolated test fixtures that pass
 * a custom `opts.env`.
 */
async function resolveDoctorSetupEnv(opts: RunLeafDoctorOptions): Promise<NodeJS.ProcessEnv> {
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const usesLiveHostEnv =
    (opts.env === undefined || opts.env === process.env) &&
    (opts.platform === undefined || opts.platform === process.platform) &&
    opts.homeDir === undefined;
  const hydrate =
    opts.hydrateEnv ?? (usesLiveHostEnv && platform !== 'win32' ? hydrateProcessEnvIfNeeded : undefined);
  if (!hydrate) return baseEnv;
  const timeoutMs =
    opts.timeoutMs !== undefined
      ? Math.max(50, Math.min(opts.timeoutMs, DOCTOR_SHELL_HYDRATION_TIMEOUT_MS))
      : DOCTOR_SHELL_HYDRATION_TIMEOUT_MS;
  try {
    return await hydrate(baseEnv, {
      platform,
      timeoutMs,
      backgroundRetry: false,
    });
  } catch {
    return baseEnv;
  }
}

export async function runLeafDoctor(opts: RunLeafDoctorOptions = {}): Promise<LeafDoctorReport> {
  const env = await resolveDoctorSetupEnv(opts);
  return inspectReadiness(env === opts.env ? opts : { ...opts, env });
}

// Mirror the adapter's env aliases without loading a channel plugin or sending credentials.
function checkFeishuEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): LeafDoctorCheck | undefined {
  const read = (key: string) => nonEmpty(readEnvVar(env, key, platform));
  const appId = read('LEAF_FEISHU_APP_ID') ?? read('LARKSUITE_CLI_APP_ID');
  const appSecret = read('LEAF_FEISHU_APP_SECRET') ?? read('LARKSUITE_CLI_APP_SECRET');
  const webhookAuth = read('LEAF_FEISHU_VERIFICATION_TOKEN') ?? read('LEAF_FEISHU_ENCRYPT_KEY');
  const owner = read('LEAF_FEISHU_OWNER_OPEN_ID') ?? read('LEAF_FEISHU_OWNER_USER_ID');
  const chatId = read('LEAF_FEISHU_DEFAULT_CHAT_ID') ?? read('LEAF_FEISHU_CHAT_ID');
  const inboundMode = read('LEAF_FEISHU_INBOUND_MODE')?.toLowerCase();
  // An independent alert webhook does not require a chat bot.
  if (!appId && !appSecret && !webhookAuth && !owner && !chatId && !inboundMode) return;

  const mode = inboundMode === 'websocket' ? 'ws' : inboundMode ?? 'webhook';
  const fixes: string[] = [];
  if (!appId) fixes.push('填写 LEAF_FEISHU_APP_ID');
  if (!appSecret) fixes.push('填写 LEAF_FEISHU_APP_SECRET');
  if (!owner && mode !== 'ws') {
    fixes.push('填写 LEAF_FEISHU_OWNER_OPEN_ID 或 LEAF_FEISHU_OWNER_USER_ID，否则无法识别消息发送者');
  }
  if (mode !== 'webhook' && mode !== 'poll' && mode !== 'both' && mode !== 'ws') {
    fixes.push('将 LEAF_FEISHU_INBOUND_MODE 设为 webhook、poll、both 或 ws（websocket）');
  }
  if ((mode === 'poll' || mode === 'both') && !/^oc_\S+$/.test(chatId ?? '')) {
    fixes.push('轮询需要 oc_* 会话 ID，请设置 LEAF_FEISHU_DEFAULT_CHAT_ID 或 LEAF_FEISHU_CHAT_ID');
  }
  if ((mode === 'webhook' || mode === 'both') && !webhookAuth) {
    fixes.push('接收回调需要 LEAF_FEISHU_VERIFICATION_TOKEN 或 LEAF_FEISHU_ENCRYPT_KEY。免公网接入可改用 LEAF_FEISHU_INBOUND_MODE=ws');
  }

  const check = { id: 'feishu', label: '飞书通道' };
  if (fixes.length) {
    return { ...check, status: 'warn', detail: '飞书收发配置有误', fix: fixes.join('。') };
  }
  const pairing = mode === 'ws' && !owner ? '。首次绑定请私聊机器人，按提示使用本机配对码' : '';
  return { ...check, status: 'ok', detail: `${mode} 模式所需环境变量已填写，未验证网络连接或权限${pairing}` };
}

// --- Endpoint identification (pure descriptor classification; zero network probing) ---

interface ConfiguredLocalModelBinding {
  readonly provider: LocalModelId;
  readonly baseUrl: string;
}

interface LoopbackApiProbeTarget {
  readonly provider: RealApiProviderKind;
  readonly baseUrl: string;
}

function isLocalModelPlaceholderKey(apiKey: string | undefined): boolean {
  return typeof apiKey === 'string' && LOCAL_MODEL_PLACEHOLDER_KEYS.has(apiKey);
}

function placeholderKeyForLocalModel(provider?: LocalModelId): string {
  const descriptor = localModelById(provider) ?? DEFAULT_LOOPBACK_PLACEHOLDER_MODEL;
  return descriptor.aliasesByInput.placeholder[0] ?? DEFAULT_LOOPBACK_PLACEHOLDER_MODEL.aliasesByInput.placeholder[0]!;
}

function localModelLabel(provider: LocalModelId): string {
  return localModelById(provider)?.label ?? provider;
}

// Auto setup stores a local server as a custom /v1 API with a placeholder key.
// Identify the saved origin so probing targets that exact port even when the discovery environment changed.
function identifyConfiguredLocalModelEndpoint(
  fileData: ParsedProviderKeysFile,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir: string,
  explicitDataDir?: string,
): ConfiguredLocalModelBinding | undefined {
  const custom = readProviderEnvForKind('custom', env, fileData);
  if (!custom.hasCreds || !custom.baseUrl) return;
  const url = URL.parse(custom.baseUrl);
  const baseUrl = parseStrictLoopbackBaseUrl(custom.baseUrl);
  if (!url || !baseUrl || !/^\/(v1\/?)?$/.test(url.pathname)) return;

  // Non-default placeholder keys (e.g. `lm-studio`) uniquely identify their local model server even on custom ports.
  if (custom.apiKey) {
    const byUniquePlaceholder = localModels.find(
      (descriptor) =>
        descriptor.id !== DEFAULT_LOOPBACK_PLACEHOLDER_MODEL.id &&
        descriptor.aliasesByInput.placeholder.some((alias) => alias === custom.apiKey),
    );
    if (byUniquePlaceholder) return { provider: byUniquePlaceholder.id, baseUrl };
  }

  // Explicit loopback APIs targeting configured host env vars or default ports (even with a dummy --api-key-stdin)
  // must still probe reachability; unrelated loopback ports stay out of local-model classification.
  for (const descriptor of localModels) {
    if (baseUrl === parseStrictLoopbackBaseUrl(readEnvVar(env, descriptor.hostEnv, platform))) {
      return { provider: descriptor.id, baseUrl };
    }
  }
  const byDefaultPort = localModelByPort(url.port);
  if (byDefaultPort) return { provider: byDefaultPort.id, baseUrl };

  // A custom port can outlive its discovery host env var. Only infer a local model server there when
  // the node setup policy corroborates the saved automatic selection.
  if (
    !isLocalModelPlaceholderKey(custom.apiKey) ||
    custom.apiMode !== 'chat' ||
    !custom.fileEntry?.model ||
    custom.baseUrl !== custom.fileEntry.baseUrl
  ) {
    return;
  }
  try {
    const policy = loadNodeSetupPolicy({
      env, platform, homeDir,
      ...(explicitDataDir ? { policyPath: path.join(explicitDataDir, NODE_SETUP_POLICY_FILENAME) } : {}),
    });
    const policyModel = localModelById(policy?.defaultRuntimeId);
    if (
      policyModel &&
      policyModel.aliasesByInput.placeholder.some((alias) => alias === custom.apiKey) &&
      policy?.defaultModel === custom.fileEntry.model
    ) {
      return { provider: policyModel.id, baseUrl };
    }
  } catch {
    // An unreadable node policy cannot identify an arbitrary loopback API.
    return;
  }
}

function resolveConfiguredApiBaseUrl(
  provider: RealApiProviderKind,
  explicitBaseUrl: string | undefined,
  fileData: ParsedProviderKeysFile,
  env: NodeJS.ProcessEnv,
): string | undefined {
  return (
    explicitBaseUrl ??
    fileData.byKind.get(provider)?.baseUrl ??
    (provider === 'custom'
      ? nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL) ?? nonEmpty(env.OPENAI_BASE_URL)
      : undefined)
  );
}

function identifyLoopbackApiProbeTargets(
  configuredApiProviders: readonly LeafDoctorApiProviderInfo[],
  fileData: ParsedProviderKeysFile,
  env: NodeJS.ProcessEnv,
  boundLocal: LocalModelEndpointDiscovery | undefined,
): LoopbackApiProbeTarget[] {
  const targets: LoopbackApiProbeTarget[] = [];
  for (const p of configuredApiProviders) {
    if (p.provider === 'custom' && boundLocal) continue;
    const resolvedBaseUrl = resolveConfiguredApiBaseUrl(p.provider, p.baseUrl, fileData, env);
    if (!resolvedBaseUrl || !parseStrictLoopbackBaseUrl(resolvedBaseUrl)) continue;
    targets.push({ provider: p.provider, baseUrl: resolvedBaseUrl });
  }
  return targets;
}

// --- Endpoint probing (network I/O isolated from credential check & endpoint identification) ---

async function probeConfiguredLocalModels(opts: {
  readonly binding?: ConfiguredLocalModelBinding;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly skipLocalModels: boolean;
  readonly timeoutMs: number;
  readonly fetchFn: FetchLike;
  readonly now: () => number;
}): Promise<LocalModelEndpointDiscovery[]> {
  return scanLocalModels({
    env: opts.env,
    platform: opts.platform,
    ollamaBaseUrl: opts.binding?.provider === 'ollama' ? opts.binding.baseUrl : undefined,
    lmStudioBaseUrl: opts.binding?.provider === 'lmstudio' ? opts.binding.baseUrl : undefined,
    skipLocalModels: opts.skipLocalModels,
    localModelTimeoutMs: opts.timeoutMs,
    fetchFn: opts.fetchFn,
    now: opts.now,
  });
}

async function probeLoopbackApiEndpoint(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike,
): Promise<{ reachable: boolean; error?: string }> {
  const trimmed = baseUrl.replace(/\/+$/, '');
  let probeUrl = `${trimmed}/models`;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      probeUrl = `${parsed.origin}/v1/models`;
    } else if (/\/models$/i.test(parsed.pathname)) {
      probeUrl = trimmed;
    }
  } catch {
    return { reachable: false, error: 'invalid URL' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    await fetchFn(probeUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    return { reachable: true };
  } catch (err: unknown) {
    if (controller.signal.aborted) {
      return { reachable: false, error: `timeout (${timeoutMs}ms)` };
    }
    const cause = err && typeof err === 'object' && 'cause' in err ? (err as { cause?: unknown }).cause : undefined;
    const code =
      (cause && typeof cause === 'object' && 'code' in cause && typeof (cause as { code?: unknown }).code === 'string'
        ? (cause as { code: string }).code
        : undefined) ??
      (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined);
    return { reachable: false, error: code || 'connect failed' };
  } finally {
    clearTimeout(timer);
  }
}

async function probeConfiguredLoopbackApiEndpoints(
  targets: readonly LoopbackApiProbeTarget[],
  timeoutMs: number,
  fetchFn: FetchLike,
): Promise<Map<RealApiProviderKind, { detail: string; fix: string }>> {
  const failures = new Map<RealApiProviderKind, { detail: string; fix: string }>();
  await Promise.all(
    targets.map(async (target) => {
      const probed = await probeLoopbackApiEndpoint(target.baseUrl, timeoutMs, fetchFn);
      if (!probed.reachable) {
        const safeUrl = redactSecrets(target.baseUrl);
        failures.set(target.provider, {
          detail: `Configured local API endpoint at ${safeUrl} is unreachable${probed.error ? ` (${probed.error})` : ''}`,
          fix: `Start the local API server at ${safeUrl} and retry \`leaf doctor\``,
        });
      }
    }),
  );
  return failures;
}

function localModelFix(lm: LocalModelEndpointDiscovery): string {
  if (lm.provider === 'lmstudio') return 'Load a model in LM Studio and enable its local server';
  return lm.reachable
    ? 'Pull a model in Ollama (e.g. `ollama pull llama3.2`)'
    : 'Start Ollama (`ollama serve`) and retry `leaf doctor`';
}

function evaluateBoundLocalModelFailure(
  boundLocal: LocalModelEndpointDiscovery | undefined,
  customApiKey: string | undefined,
  customHasCreds: boolean,
): {
  readonly authGated: boolean;
  readonly failure?: { readonly detail: string; readonly fix: string };
} {
  const hasRealCustomKey = Boolean(customHasCreds && customApiKey && !isLocalModelPlaceholderKey(customApiKey));
  const authGated = Boolean(
    boundLocal &&
      !boundLocal.reachable &&
      hasRealCustomKey &&
      (boundLocal.error === 'HTTP 401' || boundLocal.error === 'HTTP 403'),
  );
  if (!boundLocal || authGated || (boundLocal.reachable && boundLocal.models.length > 0)) {
    return { authGated };
  }
  return {
    authGated,
    failure: {
      detail: `Configured ${localModelLabel(boundLocal.provider)} server at ${boundLocal.baseUrl} ${
        boundLocal.reachable
          ? 'has no chat models'
          : boundLocal.error && boundLocal.error !== 'unreachable'
            ? `is unreachable (${boundLocal.error})`
            : 'is unreachable'
      }`,
      fix: localModelFix(boundLocal),
    },
  };
}

// Setup can validate a proposed default (including an explicit removal) before committing policy.
type LocalRuntime = Awaited<ReturnType<typeof inspectLocalRuntime>>;

function resolveDoctorSetupPaths(
  opts: Pick<RunLeafDoctorOptions, 'dataDir' | 'homeDir'>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  const normalizedHomeDir = normalizeHomeDirOption(opts.homeDir, env, platform);
  const effectiveHomeDir = resolveHomeDir({ homeDir: normalizedHomeDir, env, platform });
  const explicitDataDir = Boolean(opts.dataDir?.trim());
  const dataDir = resolveDataDir({ dataDir: opts.dataDir, homeDir: normalizedHomeDir, env, platform });
  const settingsPath = explicitDataDir
    ? path.join(dataDir, 'settings.json')
    : resolveSettingsPath(dataDir, env, platform);
  const policyPath = explicitDataDir
    ? path.join(dataDir, 'policy.json')
    : resolvePolicyFilePath({ dataDir, env });
  const providerKeysPath = explicitDataDir
    ? path.join(dataDir, 'provider-keys.json')
    : resolveProviderKeysPath(dataDir, env, platform);
  return {
    normalizedHomeDir,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  };
}

const AUTH_RETRY_HINT = 'Check your connection and retry with `leaf doctor --timeout-ms 15000`';

type SystemToolProbeResult =
  | { readonly state: 'ok'; readonly summary: string }
  | { readonly state: 'missing' }
  | { readonly state: 'macos_clt_stub' }
  | { readonly state: 'broken'; readonly error: string };

const MACOS_CLT_STUB_RE =
  /xcrun:\s*error:\s*invalid active developer path|no developer tools were found|missing xcrun/i;

function summarizeToolVersionLine(tool: 'git' | 'tar' | 'ffmpeg', rawStdout: string, rawStderr: string): string {
  const clean = stripAnsiEscapeSequences(`${rawStdout}\n${rawStderr}`);
  const first = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) return 'present';
  if (tool === 'git') {
    const m = /^git version\s+([^\s]+)/i.exec(first);
    if (m?.[1]) return m[1];
  } else if (tool === 'ffmpeg') {
    const m = /^ffmpeg version\s+([^\s,]+)/i.exec(first);
    if (m?.[1]) return m[1];
  } else if (tool === 'tar') {
    const m = /^(?:tar\s*\([^)]+\)\s*([^\s]+)|bsdtar\s+([^\s]+))/i.exec(first);
    const ver = m?.[1] ?? m?.[2];
    if (ver) return ver;
  }
  const safe = redactSecrets(first).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return safe.length > 40 ? `${safe.slice(0, 37)}…` : safe || 'present';
}

async function probeSingleSystemTool(
  tool: 'git' | 'tar' | 'ffmpeg',
  args: readonly string[],
  scanEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<SystemToolProbeResult> {
  const resolved = lookPath(tool, { env: scanEnv, platform });
  if (!resolved) return { state: 'missing' };

  // A macOS installation without Command Line Tools exposes an executable xcrun shim at
  // /usr/bin/git. Probe every PATH candidate in order so a later Homebrew or /usr/local
  // Git can satisfy doctor instead of reporting the shim as the only installation.
  const candidates: string[] = [];
  if (tool === 'git' && platform === 'darwin') {
    const pathEntries = (scanEnv.PATH ?? '').split(':').map((entry) => entry.trim()).filter(Boolean);
    const seen = new Set<string>();
    for (const entry of pathEntries) {
      const candidate = lookPath(tool, { env: { ...scanEnv, PATH: entry }, platform });
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
  }
  if (candidates.length === 0) candidates.push(resolved);

  // Support cross-platform simulated tests on POSIX while skipping Windows .exe/.cmd shims on POSIX hosts.
  let lastResult: SystemToolProbeResult = { state: 'missing' };
  for (const candidate of candidates) {
    const canExecuteOnHost =
      platform === process.platform ||
      (process.platform !== 'win32' && platform !== 'win32' && !/\.(?:exe|cmd|bat|ps1)$/i.test(candidate));
    if (!canExecuteOnHost) {
      return { state: 'ok', summary: 'present' };
    }

    try {
      const pending = execFileAsync(candidate, [...args], {
        env: scanEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024,
        windowsHide: true,
      });
      pending.child.stdin?.end();
      const { stdout, stderr } = await pending;
      const combined = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`;
      if (MACOS_CLT_STUB_RE.test(combined)) {
        lastResult = { state: 'macos_clt_stub' };
        continue;
      }
      return {
        state: 'ok',
        summary: summarizeToolVersionLine(
          tool,
          typeof stdout === 'string' ? stdout : '',
          typeof stderr === 'string' ? stderr : '',
        ),
      };
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException & { stdout?: unknown; stderr?: unknown };
      if (e?.code === 'ENOENT') {
        lastResult = { state: 'missing' };
        continue;
      }
      const stdout = typeof e?.stdout === 'string' ? e.stdout : '';
      const stderr = typeof e?.stderr === 'string' ? e.stderr : '';
      const combined = stripAnsiEscapeSequences(`${stdout}\n${stderr}`);
      if (MACOS_CLT_STUB_RE.test(combined)) {
        lastResult = { state: 'macos_clt_stub' };
        continue;
      }
      if (tool === 'tar' && /(?:unrecognized|illegal|invalid|unknown)\s+option/i.test(combined)) {
        return { state: 'ok', summary: 'present' };
      }
      const line = redactSecrets(
        combined
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? errorMessage(err),
      )
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .trim();
      return {
        state: 'broken',
        error: line.length > 120 ? `${line.slice(0, 117)}…` : line || 'probe failed',
      };
    }
  }
  return lastResult;
}

async function probeSystemToolsCheck(
  rawEnv: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<LeafDoctorCheck> {
  const scanEnv = resolvePlatformScanEnv(rawEnv, homeDir, platform);
  const boundedTimeout = Math.max(50, Math.min(timeoutMs, SYSTEM_TOOL_PROBE_TIMEOUT_MS));
  const [gitRes, tarRes, ffmpegRes] = await Promise.all([
    probeSingleSystemTool('git', ['--version'], scanEnv, platform, boundedTimeout),
    probeSingleSystemTool('tar', ['--version'], scanEnv, platform, boundedTimeout),
    probeSingleSystemTool('ffmpeg', ['-version'], scanEnv, platform, boundedTimeout),
  ]);

  const ffmpegInstallCmd =
    platform === 'darwin'
      ? 'brew install ffmpeg'
      : platform === 'win32'
        ? 'winget install --id Gyan.FFmpeg -e'
        : 'sudo apt-get install -y ffmpeg';

  function describeRequiredTool(tool: 'git' | 'tar', result: SystemToolProbeResult): string {
    switch (result.state) {
      case 'ok': return `${tool} (${result.summary})`;
      case 'missing': return `${tool}: not found`;
      case 'macos_clt_stub': return `${tool}: macOS Command Line Tools stub inactive (xcrun missing active developer path)`;
      case 'broken': return `${tool}: broken (${result.error})`;
    }
  }
  const gitPart = describeRequiredTool('git', gitRes);
  const tarPart = describeRequiredTool('tar', tarRes);
  const ffmpegPart =
    ffmpegRes.state === 'ok'
      ? `ffmpeg (${ffmpegRes.summary})`
      : `ffmpeg: optional, not found (install via \`${ffmpegInstallCmd}\` for audio/video deliverables)`;

  const fixes: string[] = [];
  if (gitRes.state === 'macos_clt_stub' || tarRes.state === 'macos_clt_stub') {
    fixes.push('Run `xcode-select --install` to install Apple Command Line Tools');
  }
  if (gitRes.state !== 'ok' && gitRes.state !== 'macos_clt_stub') {
    fixes.push(
      platform === 'darwin'
        ? 'Install git (`xcode-select --install` or `brew install git`)'
        : platform === 'win32'
          ? 'Install Git for Windows (`winget install --id Git.Git -e`)'
          : 'Install git (e.g. `sudo apt-get install -y git`)',
    );
  }
  if (tarRes.state !== 'ok' && tarRes.state !== 'macos_clt_stub') {
    fixes.push(
      platform === 'darwin'
        ? 'Ensure `/usr/bin/tar` is on PATH (or `brew install gnu-tar`)'
        : platform === 'win32'
          ? 'Ensure Windows `tar.exe` (System32) is on PATH'
          : 'Install tar (e.g. `sudo apt-get install -y tar`)',
    );
  }

  const hasRequiredGap = gitRes.state !== 'ok' || tarRes.state !== 'ok';
  return {
    id: 'system_tools',
    label: 'System toolchain (git, tar, ffmpeg)',
    status: hasRequiredGap ? 'warn' : ffmpegRes.state === 'ok' ? 'ok' : 'info',
    detail: `${gitPart}; ${tarPart}; ${ffmpegPart}`,
    ...(fixes.length > 0 ? { fix: fixes.join('; ') } : {}),
  };
}

async function scanSetupClis(
  opts: RunLeafDoctorOptions,
  homeDir: string,
  explicitDataDir?: string,
): Promise<LeafDoctorCliInfo[]> {
  return scanCanonicalCodingClis({
    env: opts.env,
    platform: opts.platform,
    homeDir,
    explicitDataDir,
    timeoutMs: opts.timeoutMs,
    now: opts.now,
  });
}

function collectAutoAuthorizedCliIds(
  clis: readonly LeafDoctorCliInfo[],
  previousSettings: Record<string, unknown>,
  previouslyBoundCli: string | null,
  priorAuthenticatedIds?: ReadonlySet<CodingCliDiscovery['id']>,
): string[] {
  const foundSupported = clis.filter((c) => c.found);
  const authenticated = foundSupported.filter((c) => c.authStatus === 'authenticated');
  const unconfirmed = foundSupported.filter((c) => c.authStatus === 'unknown');
  // A timeout neither authorizes a new CLI nor revokes one the user already selected.
  const previousImports = previousSettings['desktop.imports'];
  const hasSelection = Boolean(
    previousImports && typeof previousImports === 'object' && Object.hasOwn(previousImports, 'codingCliIds'),
  );
  const retained = unconfirmed.filter((c) =>
    priorAuthenticatedIds?.has(c.id) ||
    c.id === previouslyBoundCli ||
    (hasSelection && !cliDispatchBlockReason(previousSettings, c.id)),
  );
  return [...authenticated, ...retained].map((c) => shortIdToCliCatalogId(c.id));
}

function buildDesktopImports(
  settings: Record<string, unknown>,
  codingCliIds: readonly string[],
  primaryCliId: string,
): Record<string, unknown> {
  const prevDesktopImports =
    settings['desktop.imports'] &&
    typeof settings['desktop.imports'] === 'object' &&
    !Array.isArray(settings['desktop.imports'])
      ? (settings['desktop.imports'] as Record<string, unknown>)
      : {};
  const toStringList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((item): item is string => typeof item === 'string') : [];
  return {
    ...prevDesktopImports,
    codingCliIds: [...codingCliIds],
    primaryCodingCliId: codingCliIds.includes(primaryCliId) ? primaryCliId : undefined,
    mcpServerIds: toStringList(prevDesktopImports.mcpServerIds),
    modelRuntimeIds: toStringList(prevDesktopImports.modelRuntimeIds),
    gitRepoIds: toStringList(prevDesktopImports.gitRepoIds),
    browserProfileIds: toStringList(prevDesktopImports.browserProfileIds),
  };
}

function buildApiCredentialsCheck(
  creds: ReturnType<typeof inspectProviderCredentials>,
  providerKeysPath: string,
): { readonly check: LeafDoctorCheck; readonly hasMissingEnvWarning: boolean } {
  const configuredApiProviders = creds.providers.filter((p) => p.configured);
  const rejectedEnvApiProviders = creds.providers.filter(
    (p) => !p.configured && creds.rejectedEnvByKind.has(p.provider),
  );
  const unsetEnvApiProviders = creds.providers.filter(
    (p) => !p.configured && p.apiKeyEnv && !creds.rejectedEnvByKind.has(p.provider),
  );
  if (!creds.fileValid) {
    return {
      hasMissingEnvWarning: false,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'fail',
        detail: `Failed to parse ${providerKeysPath}: ${creds.fileError ?? 'invalid JSON'}`,
        fix: `Back up ${providerKeysPath} and run \`leaf setup --force ...\` to rebuild clean config (or repair its JSON manually).`,
      },
    };
  }
  if (creds.insecureMode !== undefined) {
    return {
      hasMissingEnvWarning: false,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'warn',
        detail: `${providerKeysPath} has loose permissions (0${creds.insecureMode.toString(8)}); expected 0600`,
        fix: `chmod 600 "${providerKeysPath}"`,
      },
    };
  }
  if (configuredApiProviders.length > 0) {
    const activeDetail = configuredApiProviders
      .map((p) => `${p.provider} (${p.source}${p.keyFingerprint ? ` ${p.keyFingerprint}` : ''}${p.baseUrl ? ` @ ${p.baseUrl}` : ''})`)
      .join('; ');
    const unsetSuffix =
      unsetEnvApiProviders.length > 0
        ? `; unset env refs: ${unsetEnvApiProviders.map((p) => `${p.provider} ($${p.apiKeyEnv})`).join(', ')}`
        : '';
    const rejectedSuffix =
      rejectedEnvApiProviders.length > 0
        ? `; disallowed env refs: ${rejectedEnvApiProviders.map((p) => `${p.provider} ($${p.apiKeyEnv})`).join(', ')}`
        : '';
    return {
      hasMissingEnvWarning: false,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'ok',
        detail: `${activeDetail}${unsetSuffix}${rejectedSuffix}`,
      },
    };
  }
  if (rejectedEnvApiProviders.length > 0) {
    const details = rejectedEnvApiProviders
      .map((p) => {
        const rej = creds.rejectedEnvByKind.get(p.provider)!;
        return `${p.provider} ($${rej.envName}): ${rej.reason}`;
      })
      .join('; ');
    return {
      hasMissingEnvWarning: true,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'warn',
        detail: `Disallowed apiKeyEnv referenced in ${providerKeysPath}: ${details}`,
        fix: `Re-run \`leaf setup --runtime api --provider ${rejectedEnvApiProviders[0]!.provider} --api-key-env <UPPERCASE_API_KEY>\` with an allowed uppercase *_API_KEY or *_KEY variable name (e.g. OPENAI_API_KEY or CUSTOM_KEY).`,
      },
    };
  }
  if (unsetEnvApiProviders.length > 0) {
    const missingVars = unsetEnvApiProviders.map((p) => p.apiKeyEnv!).join(', ');
    return {
      hasMissingEnvWarning: true,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'warn',
        detail: `Provider key env var(s) referenced in ${providerKeysPath} are unset: ${unsetEnvApiProviders
          .map((p) => `${p.provider} ($${p.apiKeyEnv})`)
          .join(', ')}`,
        fix: `Export ${missingVars} in your environment.`,
      },
    };
  }
  return {
    hasMissingEnvWarning: false,
    check: {
      id: 'api_credentials',
      label: 'API credentials',
      status: 'info',
      detail: 'No API key file or provider env vars configured',
    },
  };
}

interface StagedReadinessOverrides {
  readonly getSettingsData: () => Record<string, unknown>;
  readonly providerKeysReadPath?: string;
  readonly policyReadPath?: string;
}

interface ReadinessProbeCache {
  clis?: LeafDoctorCliInfo[];
  localModels?: Awaited<ReturnType<typeof scanLocalModels>>;
  systemToolsCheck?: LeafDoctorCheck;
  loopbackFailuresByProvider?: Map<RealApiProviderKind, { detail: string; fix: string }>;
}

async function inspectReadiness(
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
  const foundClis = clis.filter((c) => c.found);
  const authenticatedClis = foundClis.filter((c) => c.authStatus === 'authenticated');
  const unauthenticatedClis = foundClis.filter((c) => c.authStatus === 'unauthenticated');
  const unknownClis = foundClis.filter((c) => c.authStatus === 'unknown');
  const crashedClis = unknownClis.filter((c) => isCliProbeCrashNote(c.detectionNote));
  const unconfirmedClis = unknownClis.filter((c) => !isCliProbeCrashNote(c.detectionNote));
  const unconfirmed = `CLI login unconfirmed (offline, timed out or probe unavailable): ${unconfirmedClis.map((c) => c.id).join(', ')}`;
  const ideOnlyClis = clis.filter((c) => !c.found && c.ideDetected);
  const reachableLocalModels = localModels.filter((m) => m.reachable);
  const readyLocalModels = reachableLocalModels.filter((m) => m.models.length > 0);
  const emptyLocalModels = reachableLocalModels.filter((m) => m.models.length === 0);
  const hasReadyCliOrLocalModel = authenticatedClis.length > 0 || readyLocalModels.length > 0;

  const cliSummaryParts: string[] = [];
  if (authenticatedClis.length > 0) {
    cliSummaryParts.push(`CLIs: ${authenticatedClis.map((c) => c.id).join(', ')}`);
  }
  if (unauthenticatedClis.length > 0) {
    cliSummaryParts.push(
      `Unauthenticated CLIs: ${unauthenticatedClis.map((c) => `${c.id} (not logged in)`).join(', ')}`,
    );
  }
  if (crashedClis.length > 0) {
    cliSummaryParts.push(
      `CLI probe crashed: ${crashedClis.map((c) => `${c.id} (${c.detectionNote!.trim()})`).join('; ')}`,
    );
  }
  if (unconfirmedClis.length > 0) cliSummaryParts.push(unconfirmed);
  if (ideOnlyClis.length > 0) {
    cliSummaryParts.push(
      `IDE detected without CLI: ${ideOnlyClis.map((c) => `${c.name} (${c.binaryName} CLI missing)`).join(', ')}`,
    );
  }
  for (const lm of readyLocalModels) {
    cliSummaryParts.push(`${lm.provider}: online (${lm.models.length} models)`);
  }
  for (const lm of emptyLocalModels) {
    cliSummaryParts.push(`${lm.provider}: online (0 models loaded)`);
  }

  const localFixHints: string[] = [];
  if (unauthenticatedClis.length > 0) {
    const loginCmds = unauthenticatedClis
      .map((c) => SUPPORTED_CLI_META.find((m) => m.id === c.id)?.loginHint ?? `${c.id} login`)
      .map((cmd) => `\`${cmd}\``)
      .join(' or ');
    localFixHints.push(`Log in to detected CLI (${loginCmds})`);
  }
  if (crashedClis.length > 0) {
    const hasNodePathCrash = crashedClis.some((c) => /Node\.js runtime error on PATH/i.test(c.detectionNote ?? ''));
    if (hasNodePathCrash) {
      localFixHints.push(
        `Ensure Node.js >= ${MIN_NODE_VERSION} precedes older Node versions on PATH (\`which -a node\` / \`node -v\`), then re-run \`leaf doctor\``,
      );
    } else {
      localFixHints.push(
        `Inspect crashed CLI binary (${crashedClis.map((c) => `\`${c.binaryName}\``).join(', ')}) and re-run \`leaf doctor\``,
      );
    }
  }
  if (unconfirmedClis.length > 0) localFixHints.push(AUTH_RETRY_HINT);
  localFixHints.push(...emptyLocalModels.map(localModelFix));
  if (!hasReadyCliOrLocalModel && ideOnlyClis.length > 0) {
    for (const ide of ideOnlyClis) {
      const meta = SUPPORTED_CLI_META.find((m) => m.id === ide.id);
      const loginHint = meta?.loginHint ?? `${ide.binaryName} login`;
      localFixHints.push(
        `${ide.name} IDE detected without standalone \`${ide.binaryName}\` CLI (IDE login is not shared); install \`${ide.binaryName}\` CLI and run \`${loginHint}\``,
      );
    }
  }

  const uniqueLocalFixHints = dedupeDoctorFixes(localFixHints);
  checks.push({
    id: 'local_runtimes',
    label: 'Local CLI & local model runtimes',
    status:
      unauthenticatedClis.length > 0 || unknownClis.length > 0 || emptyLocalModels.length > 0
        ? 'warn'
        : hasReadyCliOrLocalModel
          ? 'ok'
          : 'info',
    detail:
      cliSummaryParts.length > 0
        ? cliSummaryParts.join('; ')
        : `No supported coding CLI or local ${LOCAL_MODEL_LABELS_SLASH} server detected`,
    ...(uniqueLocalFixHints.length > 0 ? { fix: uniqueLocalFixHints.join('; ') } : {}),
  });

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
  const isUsableConfiguredModel = (rawModel: string | null | undefined): boolean => {
    const trimmed = rawModel?.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === 'mock' || lower.startsWith('mock/')) return false;
    if (lower === 'api') return false;
    if (/^api:[^/]+\/\s*$/i.test(trimmed)) return false;
    if (
      lower.startsWith('api:') &&
      !lower.includes('/') &&
      Boolean(PROVIDER_KIND_ALIASES[lower.slice('api:'.length).trim()])
    ) {
      return false;
    }
    return true;
  };
  const hasUsableConfiguredModel = isUsableConfiguredModel(configured.defaultModel);
  const boundLocal = localModels.find((m) => m.provider === binding?.provider);
  const customResolved = readProviderEnvForKind('custom', env, creds.fileData);
  const { authGated: authGatedBoundLocal, failure: localFailure } = evaluateBoundLocalModelFailure(
    boundLocal,
    customResolved.apiKey,
    customResolved.hasCreds,
  );
  let loopbackFailuresByProvider = new Map<RealApiProviderKind, { detail: string; fix: string }>(
    probeCache?.loopbackFailuresByProvider ?? [],
  );
  if (!opts.skipLocalModels && !probeCache?.loopbackFailuresByProvider) {
    const loopbackTargets = identifyLoopbackApiProbeTargets(configuredApiProviders, creds.fileData, env, boundLocal);
    loopbackFailuresByProvider = await probeConfiguredLoopbackApiEndpoints(
      loopbackTargets,
      localModelTimeoutMs,
      fetchFn,
    );
    if (probeCache) {
      probeCache.loopbackFailuresByProvider = new Map(loopbackFailuresByProvider);
    }
  }
  const readyApiProviders: LeafDoctorApiProviderInfo[] = [];
  const incompleteApiProviders: Array<{
    provider: RealApiProviderKind;
    missingBaseUrl: boolean;
    missingModel: boolean;
  }> = [];
  for (const p of configuredApiProviders) {
    const resolvedBaseUrl = resolveConfiguredApiBaseUrl(p.provider, p.baseUrl, creds.fileData, env);
    const missingBaseUrl = p.provider === 'custom' && !resolvedBaseUrl;
    const defaultModel = defaultModelForApiProviderKind(p.provider, resolvedBaseUrl);
    const fileModel = nonEmpty(creds.fileData.byKind.get(p.provider)?.model);
    const missingModel = !defaultModel && !fileModel && !hasUsableConfiguredModel;
    if (!missingBaseUrl && !missingModel) {
      // A local binding is counted only through readyLocalModels unless auth-gated with an explicit real API key.
      if (
        (p.provider !== 'custom' || !boundLocal || authGatedBoundLocal) &&
        !loopbackFailuresByProvider.has(p.provider)
      ) {
        readyApiProviders.push(p);
      }
    } else {
      incompleteApiProviders.push({ provider: p.provider, missingBaseUrl, missingModel });
    }
  }
  const piAiAvailable = probePiAiAvailable(env);
  const hasReadyCli = authenticatedClis.length > 0;
  const hasAnyApiOrLocalModel = readyLocalModels.length > 0 || readyApiProviders.length > 0;
  const hasAnyExecutionBackend = hasReadyCli || (hasAnyApiOrLocalModel && piAiAvailable);
  const firstIncompleteApi = incompleteApiProviders[0];
  let executionBackendReady = hasAnyExecutionBackend;
  let executionBackendDetail = hasAnyExecutionBackend
    ? `Ready (${authenticatedClis.length} authenticated CLI(s), ${readyLocalModels.length} local model server(s), ${readyApiProviders.length} API provider(s))`
    : !hasReadyCli && hasAnyApiOrLocalModel && !piAiAvailable
      ? 'API / local model backend detected, but optional package "@earendil-works/pi-ai" is not installed'
      : firstIncompleteApi
        ? firstIncompleteApi.missingBaseUrl && firstIncompleteApi.missingModel
          ? `Configured API provider "${firstIncompleteApi.provider}" requires an explicit base URL (--base-url) and model name (--model); no other ready backend configured`
          : firstIncompleteApi.missingBaseUrl
            ? `Configured API provider "${firstIncompleteApi.provider}" requires an explicit base URL (--base-url); no other ready backend configured`
            : `Configured API provider "${firstIncompleteApi.provider}" requires an explicit model name (--model); no other ready backend configured`
        : unauthenticatedClis.length > 0
          ? `Detected CLI(s) are not logged in (${unauthenticatedClis.map((c) => c.id).join(', ')}); no usable authenticated CLI, loaded local model server, or API key configured`
          : 'No usable authenticated CLI, loaded local model server, or API key configured';
  let executionBackendFix: string | undefined = !hasAnyExecutionBackend
    ? !hasReadyCli && hasAnyApiOrLocalModel && !piAiAvailable
      ? 'Install @earendil-works/pi-ai (`npm install @earendil-works/pi-ai`) or set LEAF_PI_AI_PATH, or install and log in to a local coding CLI'
      : firstIncompleteApi
        ? firstIncompleteApi.missingBaseUrl
          ? `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider ${firstIncompleteApi.provider} --base-url <url> --model <model-id> --api-key-stdin\` (or pass \`--api-key-env <ENV_VAR>\`)`
          : `Run \`leaf setup --runtime api --provider ${firstIncompleteApi.provider} --model <model-id>\` (or set a default model in Console Settings)`
        : uniqueLocalFixHints.length > 0
          ? `${uniqueLocalFixHints.join('; ')}; or run: ${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin`
          : `Install and log in to ${SETUP_CLI_RUNTIME_IDS.join('/')}, load a model in ${LOCAL_MODEL_LABELS_COMPACT}, or run: ${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin`
    : undefined;

  const firstLoopbackFailure = localFailure ?? loopbackFailuresByProvider.values().next().value;
  if (!hasAnyExecutionBackend && firstLoopbackFailure) {
    executionBackendDetail = firstLoopbackFailure.detail;
    executionBackendFix = firstLoopbackFailure.fix;
  }

  let authUnconfirmed = false;
  if (!configured.rootRuntime && !hasAnyExecutionBackend && unknownClis.length > 0 && !firstLoopbackFailure && !firstIncompleteApi && !hasAnyApiOrLocalModel) {
    authUnconfirmed = true;
    executionBackendDetail = unconfirmed;
    executionBackendFix = AUTH_RETRY_HINT;
  }

  if (configOk && configured.rootRuntime) {
    const normalizedMode = normalizeTurnRuntimeMode(configured.rootRuntime);
    if (!normalizedMode) {
      executionBackendReady = false;
      executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is unrecognized`;
      executionBackendFix =
        `Re-run \`leaf setup --runtime auto\` or configure a valid runtime (${SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP})`;
    } else if (normalizedMode === 'api') {
      const rawProviderKind = (
        nonEmpty(settingsRes.data.activeProviderKind) ?? nonEmpty(settingsRes.data.providerKind)
      )?.toLowerCase();
      const configuredProvider = rawProviderKind ? PROVIDER_KIND_ALIASES[rawProviderKind] : undefined;
      const apiIssues: string[] = [];
      const apiFixes: string[] = [];
      let effectiveApiProvider: RealApiProviderKind | undefined = configuredProvider;
      let effectiveApiBaseUrl: string | undefined;

      if (rawProviderKind && !configuredProvider && rawProviderKind !== 'local_cli') {
        apiIssues.push(`Configured rootRuntime "api" references unrecognized provider "${rawProviderKind}"`);
        apiFixes.push(
          `Re-run \`leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\` or \`leaf setup --runtime auto\``,
        );
      } else if (configuredProvider) {
        const activeMatch = configuredApiProviders.find((p) => p.provider === configuredProvider);
        if (!activeMatch) {
          const rejectedMatch = creds.rejectedEnvByKind.get(configuredProvider);
          const unsetMatch = unsetEnvApiProviders.find((p) => p.provider === configuredProvider);
          if (rejectedMatch) {
            apiIssues.push(
              `Configured rootRuntime "api" (provider "${configuredProvider}") references disallowed apiKeyEnv "${rejectedMatch.envName}" (${rejectedMatch.reason})`,
            );
            if (!hasMissingEnvWarning) {
              apiFixes.push(
                `Re-run \`leaf setup --runtime api --provider ${configuredProvider} --api-key-env <UPPERCASE_API_KEY>\` using an uppercase *_API_KEY or *_KEY variable name`,
              );
            }
          } else if (unsetMatch?.apiKeyEnv) {
            apiIssues.push(
              `Configured rootRuntime "api" (provider "${configuredProvider}") has no active credentials (env var ${unsetMatch.apiKeyEnv} is unset)`,
            );
            if (!hasMissingEnvWarning) {
              apiFixes.push(
                `Export ${unsetMatch.apiKeyEnv} in your environment, or run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider ${configuredProvider} --api-key-stdin\``,
              );
            }
          } else {
            apiIssues.push(
              `Configured rootRuntime "api" (provider "${configuredProvider}") has no configured API credentials`,
            );
            apiFixes.push(
              `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider ${configuredProvider} --api-key-stdin\` or \`leaf setup --runtime auto\``,
            );
          }
        } else {
          effectiveApiBaseUrl = activeMatch.baseUrl ?? creds.fileData.byKind.get(configuredProvider)?.baseUrl;
        }
      } else if (configuredApiProviders.length === 0) {
        // @leaf/runner does not auto-probe Ollama/LM Studio at turn time without a configured custom endpoint.
        apiIssues.push(
          readyLocalModels.length > 0
            ? 'Configured rootRuntime "api" has no bound provider credentials (local model server detected but not yet bound)'
            : 'Configured rootRuntime "api" has no active API credentials',
        );
        apiFixes.push(
          readyLocalModels.length > 0
            ? `Run \`leaf setup --runtime auto\` to bind the detected local model server, or \`${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\``
            : `Run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider <${SETUP_PROVIDER_OPTIONS_HELP}> --api-key-stdin\` or \`leaf setup --runtime auto\``,
        );
      } else {
        const preferred = pickPreferredApiProvider(configuredApiProviders, env, creds.fileData)!;
        effectiveApiProvider = preferred.provider;
        effectiveApiBaseUrl =
          preferred.baseUrl ?? creds.fileData.byKind.get(effectiveApiProvider)?.baseUrl;
      }

      if (effectiveApiProvider) {
        if (effectiveApiProvider === 'custom' && localFailure) {
          apiIssues.push(localFailure.detail);
          apiFixes.push(localFailure.fix);
        }
        const loopbackFailure = loopbackFailuresByProvider.get(effectiveApiProvider);
        if (loopbackFailure) {
          apiIssues.push(loopbackFailure.detail);
          apiFixes.push(loopbackFailure.fix);
        }
        const resolvedCustomBaseUrl = resolveConfiguredApiBaseUrl(
          effectiveApiProvider,
          effectiveApiBaseUrl,
          creds.fileData,
          env,
        );
        if (effectiveApiProvider === 'custom' && !resolvedCustomBaseUrl) {
          apiIssues.push(
            'Configured rootRuntime "api" (provider "custom") requires an explicit base URL (--base-url)',
          );
          apiFixes.push(
            `Re-run \`${apiKeyPipe(platform)} leaf setup --runtime api --provider custom --base-url <url> --model <model-id> --api-key-stdin\` (or pass \`--api-key-env <ENV_VAR>\`)`,
          );
        }
        const defaultModel = defaultModelForApiProviderKind(effectiveApiProvider, resolvedCustomBaseUrl);
        const fileModel = nonEmpty(creds.fileData.byKind.get(effectiveApiProvider)?.model);
        if (!defaultModel && !fileModel && !hasUsableConfiguredModel) {
          apiIssues.push(
            `Configured rootRuntime "api" (provider "${effectiveApiProvider}") requires an explicit model name (--model)`,
          );
          apiFixes.push(
            `Re-run \`leaf setup --runtime api --provider ${effectiveApiProvider} --model <model-id>\` (or set a default model in Console Settings)`,
          );
        }
      }

      if (!piAiAvailable) {
        apiIssues.push(
          'Configured rootRuntime "api" requires optional package "@earendil-works/pi-ai", which is not installed',
        );
        apiFixes.push(
          'Install @earendil-works/pi-ai (`npm install @earendil-works/pi-ai`) or set LEAF_PI_AI_PATH, or switch to a local coding CLI via `leaf setup --runtime auto`',
        );
      }

      if (apiIssues.length > 0) {
        executionBackendReady = false;
        executionBackendDetail = apiIssues.join('; ');
        executionBackendFix = [...new Set(apiFixes)].join('; ') || undefined;
      }
    } else if (normalizedMode !== 'harness') {
      const cliFamily = parseCanonicalCliDriverName(normalizedMode);
      const matchedCliMeta = cliFamily ? SUPPORTED_CLI_META.find((m) => m.id === cliFamily) : undefined;
      if (!matchedCliMeta) {
        executionBackendReady = false;
        executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is unsupported`;
        executionBackendFix = 'Re-run `leaf setup --runtime auto`';
      } else {
        const cliInfo = clis.find((c) => c.id === matchedCliMeta.id);
        const dispatchBlocked = Boolean(cliDispatchBlockReason(settingsRes.data, matchedCliMeta.id));
        if (!cliInfo?.found) {
          executionBackendReady = false;
          executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is unavailable: "${matchedCliMeta.id}" binary not found on PATH`;
          executionBackendFix = `Install ${matchedCliMeta.name}, ensure ${matchedCliMeta.id} is on PATH and run \`${matchedCliMeta.loginHint}\`, or re-run \`leaf setup --runtime auto\``;
        } else if (cliInfo.authStatus === 'unknown') {
          const fromSetup = previouslyBoundCli !== undefined;
          const runtimeConfirmed =
            configured.onboardingCompleted ||
            isCliRuntimeConfirmedInPolicy(policySnap.policy.defaultModel, matchedCliMeta.id);
          if (dispatchBlocked && runtimeConfirmed && !fromSetup) {
            executionBackendReady = false;
            executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is not authorized in desktop.imports.codingCliIds`;
            executionBackendFix = `Re-run \`leaf setup --runtime ${matchedCliMeta.id}\` or \`leaf setup --runtime auto\` (or authorize it in Settings -> Local Coding CLIs)`;
          } else {
            authUnconfirmed = true;
            // A transient failure shouldn't invalidate an established binding or complete first-run setup.
            executionBackendReady = (fromSetup ? previouslyBoundCli === cliInfo.id : runtimeConfirmed)
              && !dispatchBlocked;
            executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" login unconfirmed (offline, timed out or probe unavailable)`;
            executionBackendFix = AUTH_RETRY_HINT;
          }
        } else if (cliInfo.authStatus === 'unauthenticated') {
          executionBackendReady = false;
          executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is installed (${cliInfo.binaryPath}) but not logged in`;
          executionBackendFix = `Run \`${matchedCliMeta.loginHint}\` or re-run \`leaf setup --runtime auto\``;
        } else if (dispatchBlocked) {
          executionBackendReady = false;
          executionBackendDetail = `Configured rootRuntime "${configured.rootRuntime}" is logged in (${cliInfo.binaryPath}) but not authorized in desktop.imports.codingCliIds`;
          executionBackendFix = `Re-run \`leaf setup --runtime ${matchedCliMeta.id}\` or \`leaf setup --runtime auto\` (or authorize it in Settings -> Local Coding CLIs)`;
        }
      }
    }
  }

  if (!configOk || !creds.fileValid) executionBackendFix = undefined;
  if (executionBackendReady && !authUnconfirmed) {
    const localIdx = checks.findIndex((c) => c.id === 'local_runtimes');
    if (localIdx >= 0 && checks[localIdx]!.status === 'warn') {
      const prev = checks[localIdx]!;
      checks[localIdx] = {
        id: prev.id,
        label: prev.label,
        status: hasReadyCliOrLocalModel ? 'ok' : 'info',
        detail: prev.detail,
      };
    }
  }
  checks.push({
    id: 'execution_backend',
    label: 'Execution backend',
    status: authUnconfirmed ? 'warn' : executionBackendReady ? 'ok' : 'fail',
    detail: executionBackendDetail,
    ...(executionBackendFix ? { fix: executionBackendFix } : {}),
  });

  // 7. Local Gateway /healthz (informational — does not block pre-start readiness)
  const gatewayPerf = gateway.running
    ? await probeGatewayPerf(gateway.url, gatewayTimeoutMs, fetchFn, env)
    : undefined;
  const gatewayWithPerf: LeafDoctorReport['gateway'] = gatewayPerf ? { ...gateway, perf: gatewayPerf } : gateway;
  checks.push({
    id: 'gateway',
    label: 'Local Gateway',
    status: gatewayWithPerf.running ? (gatewayWithPerf.degraded ? 'warn' : 'ok') : 'info',
    detail: gatewayWithPerf.detail,
    ...(!gatewayWithPerf.running
      ? { fix: 'Run `leaf up` to start the local Leaf Agent stack' }
      : gatewayWithPerf.degraded
        ? { fix: 'Inspect `leaf status` or runner logs; wait for cooldown auto-recovery or restart with `leaf stop && leaf up`' }
        : {}),
  });
  if (gatewayPerf && (gatewayPerf.global.count > 0 || gatewayPerf.ux)) {
    const parts: string[] = [];
    if (gatewayPerf.global.count > 0) {
      parts.push(`api(n=${gatewayPerf.global.count} p50=${gatewayPerf.global.p50}ms p95=${gatewayPerf.global.p95}ms p99=${gatewayPerf.global.p99}ms slow=${gatewayPerf.slowRequestCount})`);
    }
    if (gatewayPerf.ux?.artifactOpenMs && gatewayPerf.ux.artifactOpenMs.count > 0) {
      const a = gatewayPerf.ux.artifactOpenMs;
      parts.push(`artifact.open(n=${a.count} p50=${a.p50}ms p95=${a.p95}ms)`);
    }
    if (gatewayPerf.ux?.issueSwitchMs && gatewayPerf.ux.issueSwitchMs.count > 0) {
      const s = gatewayPerf.ux.issueSwitchMs;
      parts.push(`issue.switch(n=${s.count} p50=${s.p50}ms p95=${s.p95}ms)`);
    }
    if (gatewayPerf.ux?.bootstrapMs && gatewayPerf.ux.bootstrapMs.count > 0) {
      const b = gatewayPerf.ux.bootstrapMs;
      parts.push(`bootstrap(n=${b.count} p50=${b.p50}ms p95=${b.p95}ms)`);
    }
    if (parts.length > 0) {
      checks.push({
        id: 'gateway_perf',
        label: 'Local performance',
        status: 'info',
        detail: parts.join('; '),
      });
    }
  }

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

  const ready = nodeOk && dirCheck.ok && configOk && creds.fileValid && executionBackendReady;
  const fixes = dedupeDoctorFixes(
    checks
      .filter((c) => c.fix && (c.status === 'fail' || c.status === 'warn' || (!ready && c.id === 'execution_backend')))
      .filter((c) => !(c.id === 'local_runtimes' && executionBackendFix?.includes(c.fix!)))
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

function dedupeDoctorFixes(rawFixes: readonly string[]): string[] {
  const seenLines = new Set<string>();
  const seenParts = new Set<string>();
  const out: string[] = [];
  for (const raw of rawFixes) {
    const trimmed = raw.trim();
    if (!trimmed || seenLines.has(trimmed)) continue;
    const parts = trimmed
      .split(/\s*;\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0 && parts.every((part) => seenParts.has(part))) {
      continue;
    }
    const remainingParts = parts.filter((part) => !seenParts.has(part));
    const useRebuilt =
      remainingParts.length > 0 &&
      remainingParts.length < parts.length &&
      !/^or\b/i.test(remainingParts[0]!);
    const finalLine = useRebuilt ? remainingParts.join('; ') : trimmed;
    if (!finalLine || seenLines.has(finalLine)) continue;
    seenLines.add(finalLine);
    for (const part of parts) seenParts.add(part);
    out.push(finalLine);
  }
  return out;
}

export function formatLeafDoctorHuman(report: LeafDoctorReport): string {
  const lines: string[] = [];
  lines.push(`Leaf Agent Doctor — ${report.ready ? 'READY' : 'NOT READY'}`);
  lines.push(`  Data dir: ${report.dataDir}`);
  lines.push('');
  for (const check of report.checks) {
    const tag =
      check.status === 'ok'
        ? '[OK]  '
        : check.status === 'warn'
          ? '[WARN]'
          : check.status === 'fail'
            ? '[FAIL]'
            : '[INFO]';
    lines.push(`  ${tag} ${check.label}: ${check.detail}`);
    if (check.id === 'local_runtimes') {
      for (const cli of report.runtimes.clis) {
        if (cli.detectionNote?.trim()) lines.push(`         ${cli.name}: ${cli.detectionNote.trim()}`);
      }
    }
  }
  const uniqueFixes = dedupeDoctorFixes(report.fixes);
  if (uniqueFixes.length > 0) {
    lines.push('');
    lines.push('Recommended actions:');
    uniqueFixes.forEach((fix, idx) => {
      lines.push(`  ${idx + 1}. ${fix}`);
    });
  } else if (!report.gateway.running) {
    lines.push('');
    lines.push('Next step: run `leaf up` to launch Leaf Agent.');
  }
  return `${lines.join('\n')}\n`;
}

function validateHttpUrlFlag(
  raw: string,
  flagName: string,
): { ok: true; normalized: string; isLoopback: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${flagName} must be a non-empty http(s) URL` };
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: `${flagName} must not contain whitespace or control characters` };
  }
  const isGatewayFlag =
    flagName === '--gateway-url' || flagName === 'LEAF_GATEWAY_URL' || flagName === 'LEAF_GATEWAY_BASE_URL';
  const target = isGatewayFlag ? normalizeGatewayConnectUrl(trimmed) : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, error: `Invalid ${flagName} "${trimmed}" (expected http:// or https:// URL)` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `${flagName} protocol must be http: or https: (got ${parsed.protocol})` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: `${flagName} must not embed credentials` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: `${flagName} must not include query strings or URL fragments` };
  }
  const blockedReason = findBlockedProviderAddressReason(parsed.hostname);
  if (blockedReason) {
    return { ok: false, error: `${flagName} host is forbidden: ${blockedReason}` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  return { ok: true, normalized: target.replace(/\/+$/, ''), isLoopback };
}

function isGeminiOpenAiCompatPath(pathname: string): boolean {
  return /\/openai(?:\/|$)/i.test(pathname);
}

export function classifyApiKeyPrefix(
  rawKey: string,
): { readonly kind: 'recognized'; readonly provider: SetupApiProvider } | { readonly kind: 'unrecognized'; readonly hint?: string } {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith('sk-ant-')) {
    return { kind: 'recognized', provider: 'anthropic' };
  }
  if (trimmed.startsWith('AIza')) {
    return { kind: 'recognized', provider: 'gemini' };
  }
  if (trimmed.startsWith('sk-or-')) {
    return {
      kind: 'unrecognized',
      hint: 'OpenRouter key prefix "sk-or-*" detected; pass `--provider custom --base-url https://openrouter.ai/api/v1 --model <model-id>`',
    };
  }
  if (trimmed.startsWith('sk-')) {
    return { kind: 'recognized', provider: 'openai' };
  }
  return { kind: 'unrecognized' };
}

export function inferApiProvider(opts: {
  explicit?: SetupApiProvider;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
}): SetupApiProvider {
  if (opts.explicit) return opts.explicit;
  if (opts.baseUrl) {
    try {
      const parsed = new URL(opts.baseUrl);
      const host = parsed.hostname.toLowerCase();
      if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
      if (host === 'openai.com' || host.endsWith('.openai.com')) return 'openai';
      if (host === 'generativelanguage.googleapis.com') {
        // Native Gemini official endpoints (`/`, `/v1`, `/v1beta`) infer `gemini` to match Desktop;
        // OpenAI-compatible endpoints (`/v1beta/openai`) stay on `custom` (OpenAI Chat wire mode).
        return isGeminiOpenAiCompatPath(parsed.pathname) ? 'custom' : 'gemini';
      }
    } catch {
      // validated earlier
    }
    return 'custom';
  }
  if (opts.apiKey) {
    const classified = classifyApiKeyPrefix(opts.apiKey);
    if (classified.kind === 'recognized') {
      return classified.provider;
    }
  }
  const envUpper = opts.apiKeyEnv?.toUpperCase() ?? '';
  if (envUpper.startsWith('ANTHROPIC_')) return 'anthropic';
  if (envUpper.startsWith('GEMINI_') || envUpper.startsWith('GOOGLE_')) return 'gemini';
  if (envUpper.startsWith('OPENAI_')) return 'openai';
  const modelLower = opts.model?.trim().toLowerCase() ?? '';
  if (modelLower.startsWith('claude') || modelLower.startsWith('anthropic/')) return 'anthropic';
  if (modelLower.startsWith('gemini') || modelLower.startsWith('google/')) return 'gemini';
  return 'openai';
}

function assertSafeParentDirForWriteSync(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to write inside symlink or non-directory "${dir}"`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function assertRegularOrMissingConfigTargetSync(filePath: string): void {
  assertSafeParentDirForWriteSync(path.dirname(filePath));
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to overwrite symlink or non-regular config file "${filePath}"`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

interface CorruptSetupConfigEntry {
  readonly filePath: string;
  readonly basename: string;
  readonly error: string;
}

function inspectCorruptSetupConfigFiles(opts: {
  providerKeysPath: string;
  settingsPath: string;
  policyPath: string;
  env: NodeJS.ProcessEnv;
}): CorruptSetupConfigEntry[] {
  const corrupt: CorruptSetupConfigEntry[] = [];

  const keysRes = readJsonObjectSafe(opts.providerKeysPath);
  const keysBadProviders =
    keysRes.exists &&
    keysRes.ok &&
    keysRes.data.providers !== undefined &&
    (typeof keysRes.data.providers !== 'object' ||
      keysRes.data.providers === null ||
      Array.isArray(keysRes.data.providers));
  if (keysRes.exists && (!keysRes.ok || keysBadProviders)) {
    corrupt.push({
      filePath: opts.providerKeysPath,
      basename: path.basename(opts.providerKeysPath),
      error: keysRes.error ?? 'invalid "providers" field',
    });
  }

  const settingsRes = readJsonObjectSafe(opts.settingsPath);
  if (settingsRes.exists && !settingsRes.ok) {
    corrupt.push({
      filePath: opts.settingsPath,
      basename: path.basename(opts.settingsPath),
      error: settingsRes.error ?? 'corrupt file',
    });
  }

  const policyRes = readJsonObjectSafe(opts.policyPath);
  if (policyRes.exists && !policyRes.ok) {
    corrupt.push({
      filePath: opts.policyPath,
      basename: path.basename(opts.policyPath),
      error: policyRes.error ?? 'corrupt file',
    });
  } else if (policyRes.exists && policyRes.ok) {
    const snap = new PolicyStore({
      policyFilePath: opts.policyPath,
      env: opts.env,
      warnStream: { write: () => true },
    }).getSnapshot();
    if (snap.lastError) {
      corrupt.push({
        filePath: opts.policyPath,
        basename: path.basename(opts.policyPath),
        error: redactSecrets(snap.lastError),
      });
    }
  }

  return corrupt;
}

function applySettingsPatchInMemory(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  for (const [k, v] of Object.entries(patch)) {
    const violation = findSecretViolation(v, k);
    if (violation) throw new Error(`Refusing to write secret to settings.json: ${violation}`);
  }
  const next: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next;
}

function writeSettingsPatchAtomic(settingsPath: string, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    const violation = findSecretViolation(v, k);
    if (violation) throw new Error(`Refusing to write secret to settings.json: ${violation}`);
  }
  const dir = path.dirname(settingsPath);
  assertSafeParentDirForWriteSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeParentDirForWriteSync(dir);
  withFileLockSync(`${settingsPath}.lock`, () => {
    const existing = readJsonObjectSafe(settingsPath);
    if (existing.exists && !existing.ok) {
      throw new Error(
        `Refusing to overwrite invalid settings.json (${existing.error ?? 'corrupt file'})`,
      );
    }
    const next: Record<string, unknown> = { ...existing.data };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    writeAtomicPrivateFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o644,
      dirMode: 0o700,
      ensureDir: true,
      verifyParentStrict: true,
    });
  });
}

function upsertSetupProviderKeyFile(
  providerKeysPath: string,
  entry: {
    provider: SetupApiProvider;
    onlyIfAbsent?: boolean;
    apiKey?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
    clearBaseUrl?: boolean;
    apiMode?: SetupApiMode;
    model?: string;
  },
): void {
  upsertProviderKeyInFile(providerKeysPath, entry, {
    strictPermissions: false,
    setActive: true,
    onlyIfAbsent: Boolean(entry.onlyIfAbsent),
  });
}

function setSetupDefaultProviderInKeyFile(providerKeysPath: string, provider: SetupApiProvider): boolean {
  return setDefaultProviderInKeyFile(providerKeysPath, provider, {
    strictPermissions: false,
    requireProviderEntry: false,
  });
}

async function syncRunningRoots(
  options: {
    socketPath: string;
    timeoutMs: number;
    callerActorId?: string;
    authToken?: string | null;
    settings: Record<string, unknown>;
    rootRuntime: string;
    model: string | null;
    workspace: string | null;
  },
): Promise<boolean> {
  const { socketPath, timeoutMs, callerActorId, authToken, settings, rootRuntime, model, workspace } = options;
  const client = new KernelClient(socketPath, { authToken: authToken ?? null });
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const apply = async () => {
    await client.connect();
    if (expired) {
      await client.close();
      return false;
    }
    const { actors } = await client.request<{ actors: Array<ActorRecord & { holdReason?: string | null }> }>({
      // Include held roots so setup can wake a root quarantined while no
      // runtime was configured. Terminal actors are still excluded by the
      // Kernel's activeOnly=false semantics.
      op: 'actor.list', callerActorId, filter: { kind: 'root', activeOnly: false },
    });
    const roots = actors.filter(a => a.kind === 'root' && a.id !== RELEASE_CANARY_ACTOR_ID);
    if (!roots.length) return false;
    let complete = true;
    for (const root of roots) {
      if (expired) return false;
      const overridden = resolveSettingsRuntimeMode(root, settings) !== rootRuntime;
      const patch = {
        ...(!overridden ? { model } : {}),
        ...(workspace ? { workDir: workspace } : {}),
      };
      if (overridden) complete = false;
      if (overridden && !workspace) continue;
      const { actor } = await client.request<{ actor: ActorRecord }>({
        op: 'actor.patch', callerActorId, actorId: root.id, patch,
      });
      if (actor.id !== root.id || actor.model !== model || (workspace && actor.workDir !== workspace)) {
        complete = false;
      }
      const holdReason = typeof root.holdReason === 'string' ? root.holdReason.trim().toLowerCase() : '';
      const setupHeld = root.status.trim().toLowerCase() === 'held' &&
        (holdReason === 'circuit_breaker' || /\bmodel_not_configured\b/i.test(root.statusLine ?? ''));
      if (setupHeld) {
        const resumed = await client.request<{ actorId: string; status: string }>({
          op: 'actor.resume', callerActorId, actorId: root.id,
        });
        if (resumed.actorId !== root.id || !['idle', 'running'].includes(resumed.status)) {
          complete = false;
        }
      }
    }
    return complete;
  };
  try {
    return await Promise.race([
      apply(),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => { expired = true; resolve(false); }, timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

function assertNotSilentProductionOverwrite(opts: {
  explicitDataDir: boolean;
  force: boolean;
  dataDir: string;
  policyPath: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): void {
  if (opts.explicitDataDir || opts.force) return;

  const inheritedEnvVar = nonEmpty(readEnvVar(opts.env, 'LEAF_DATA_DIR', opts.platform))
    ? 'LEAF_DATA_DIR'
    : nonEmpty(readEnvVar(opts.env, 'LEAF_POLICY_FILE', opts.platform))
      ? 'LEAF_POLICY_FILE'
      : nonEmpty(readEnvVar(opts.env, 'LEAF_POLICY_PATH', opts.platform))
        ? 'LEAF_POLICY_PATH'
        : undefined;
  if (!inheritedEnvVar) return;

  const policyRes = readJsonObjectSafe(opts.policyPath);
  if (!policyRes.exists || !policyRes.ok) return;

  const rawRevision = policyRes.data.revision;
  const hasHighRevision = typeof rawRevision === 'number' && Number.isFinite(rawRevision) && rawRevision > 1;
  const rawRuntimePolicy = policyRes.data.runtimePolicy;
  const hasRuntimePolicy =
    rawRuntimePolicy !== undefined &&
    rawRuntimePolicy !== null &&
    typeof rawRuntimePolicy === 'object' &&
    !Array.isArray(rawRuntimePolicy) &&
    Object.keys(rawRuntimePolicy as Record<string, unknown>).length > 0;

  if (!hasHighRevision && !hasRuntimePolicy) return;

  const reasons: string[] = [];
  if (hasHighRevision) reasons.push(`revision=${rawRevision}`);
  if (hasRuntimePolicy) reasons.push('runtimePolicy configured');
  throw new Error(
    `Refusing to silently overwrite initialized config in "${opts.dataDir}" (inherited from ${inheritedEnvVar}; ${opts.policyPath} has ${reasons.join(', ')}). Pass --data-dir "${opts.dataDir}" to confirm this target, --data-dir <other-dir> to isolate, or --force to overwrite.`,
  );
}

const SETUP_PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'composer.json',
  'Gemfile',
  'tsconfig.json',
  'deno.json',
  'deno.jsonc',
  'flake.nix',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'requirements.txt',
] as const;

function normalizeSetupPathKey(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '') || p;
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function isExistingSetupProjectDir(canonicalDir: string, homeDir: string, platform: NodeJS.Platform): boolean {
  const stopDirs = new Set<string>();
  for (const rawStop of [homeDir, os.homedir(), os.tmpdir()]) {
    if (!rawStop?.trim()) continue;
    stopDirs.add(normalizeSetupPathKey(rawStop, platform));
    const realStop = safeRealpath(rawStop);
    if (realStop) stopDirs.add(normalizeSetupPathKey(realStop, platform));
  }
  let current = path.resolve(canonicalDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (stopDirs.has(normalizeSetupPathKey(current, platform))) break;
    try {
      const st = fs.lstatSync(path.join(current, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const marker of SETUP_PROJECT_MARKERS) {
    try {
      if (fs.lstatSync(path.join(canonicalDir, marker)).isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

function detectImplicitSetupProjectWorkspaceDir(opts: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  effectiveHomeDir: string;
  dataDir: string;
  settingsPath: string;
  policyPath: string;
  providerKeysPath: string;
}): string | null {
  if (readEnvVar(opts.env, 'LEAF_ISOLATED_INSTANCE', opts.platform)?.trim() === '1') return null;
  let rawCandidate = nonEmpty(readEnvVar(opts.env, 'LEAF_LAUNCH_CWD', opts.platform));
  if (!rawCandidate) {
    try {
      rawCandidate = nonEmpty(process.cwd());
    } catch {
      rawCandidate = undefined;
    }
  }
  if (!rawCandidate) return null;
  const canonical = resolveSafeWorkspaceDir(
    path.isAbsolute(rawCandidate) ? rawCandidate : path.resolve(rawCandidate),
    {
      home: opts.effectiveHomeDir,
      protectedDirs: [
        ...new Set([
          opts.dataDir,
          path.dirname(opts.settingsPath),
          path.dirname(opts.policyPath),
          path.dirname(opts.providerKeysPath),
        ]),
      ],
      exemptSubdirs: [path.join(opts.dataDir, 'workspace')],
    },
    { ensureExists: false, resolveCanonical: true },
  );
  if (!canonical) return null;
  if (isWithinLeafOwnRuntimeInstall(canonical, import.meta.url, opts.env, opts.platform)) return null;
  return isExistingSetupProjectDir(canonical, opts.effectiveHomeDir, opts.platform) ? canonical : null;
}

export async function runLeafSetup(opts: RunLeafSetupOptions = {}): Promise<LeafSetupResult> {
  const env = await resolveDoctorSetupEnv(opts);
  const platform = opts.platform ?? process.platform;
  const {
    normalizedHomeDir,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  } = resolveDoctorSetupPaths(opts, env, platform);

  assertNotSilentProductionOverwrite({
    explicitDataDir,
    force: Boolean(opts.force),
    dataDir,
    policyPath,
    env,
    platform,
  });
  const doctorOpts: RunLeafDoctorOptions = {
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    homeDir: opts.homeDir,
    gatewayUrl: opts.gatewayUrl,
    skipLocalModels: opts.skipLocalModels,
    timeoutMs: opts.timeoutMs,
    env,
    platform,
    nodeVersion: opts.nodeVersion,
    fetchFn: opts.fetchFn,
    now: opts.now,
  };
  const runtimeChoice: SetupRuntimeChoice = opts.runtime ?? 'auto';
  const filesWritten: string[] = [];
  const warnings: string[] = [];

  if (
    runtimeChoice !== 'auto' &&
    runtimeChoice !== 'api' &&
    (opts.provider !== undefined ||
      opts.apiMode !== undefined ||
      opts.baseUrl !== undefined ||
      opts.apiKeyEnv !== undefined ||
      opts.apiKeyFromStdin !== undefined)
  ) {
    throw new Error(
      `API options (--provider/--api-mode/--base-url/--api-key-env/--api-key-stdin) are only valid with --runtime api or --runtime auto (got --runtime ${runtimeChoice})`,
    );
  }

  let workspace: string | null = null;
  if (opts.workspace !== undefined) {
    const rawWorkspace = opts.workspace.trim();
    if (!rawWorkspace) {
      throw new Error('Invalid --workspace: path must be non-empty');
    }
    const isTildeWorkspace =
      rawWorkspace === '~' ||
      rawWorkspace === '~/' ||
      rawWorkspace === '~\\' ||
      rawWorkspace.startsWith('~/') ||
      rawWorkspace.startsWith('~\\');
    const wsCandidate = isTildeWorkspace
      ? rawWorkspace
      : path.isAbsolute(rawWorkspace)
        ? rawWorkspace
        : path.resolve(rawWorkspace);
    const checkedWs = validateWorkspaceDirCandidate(wsCandidate, {
      home: effectiveHomeDir,
      protectedDirs: [
        ...new Set([
          dataDir,
          path.dirname(settingsPath),
          path.dirname(policyPath),
          path.dirname(providerKeysPath),
        ]),
      ],
      exemptSubdirs: [path.join(dataDir, 'workspace')],
    });
    if (!checkedWs.ok) {
      throw new Error(`Invalid --workspace "${opts.workspace}": ${checkedWs.reason}`);
    }
    if (!isWorkspaceDirectory(checkedWs.resolved)) {
      throw new Error(`Invalid --workspace "${opts.workspace}": expected an existing directory`);
    }
    workspace = checkedWs.resolved;
  }
  let normalizedBaseUrl: string | undefined;
  let isLoopbackBaseUrl = false;
  if (opts.baseUrl !== undefined) {
    const checked = validateHttpUrlFlag(opts.baseUrl, '--base-url');
    if (!checked.ok) throw new Error(checked.error);
    normalizedBaseUrl = checked.normalized;
    isLoopbackBaseUrl = checked.isLoopback;
  }
  if (opts.gatewayUrl !== undefined) {
    const checkedGw = validateHttpUrlFlag(opts.gatewayUrl, '--gateway-url');
    if (!checkedGw.ok) throw new Error(checkedGw.error);
  }
  if (opts.apiKeyFromStdin !== undefined) {
    if (Buffer.byteLength(opts.apiKeyFromStdin, 'utf8') > MAX_STDIN_KEY_BYTES) {
      throw new Error(`--api-key-stdin input exceeds ${MAX_STDIN_KEY_BYTES} bytes`);
    }
    const stripped = opts.apiKeyFromStdin.replace(/[\r\n]+$/, '').trim();
    if (stripped && CONTROL_CHAR_RE.test(stripped)) {
      throw new Error('--api-key-stdin must not contain embedded newlines or control characters');
    }
    if (stripped && !opts.provider && !normalizedBaseUrl) {
      const classified = classifyApiKeyPrefix(stripped);
      if (classified.kind === 'unrecognized') {
        throw new Error(
          classified.hint
            ? `Cannot infer API provider from --api-key-stdin (${classified.hint}, or pass --provider <${SETUP_PROVIDER_OPTIONS_HELP}> explicitly)`
            : `Cannot infer API provider from --api-key-stdin (unrecognized key prefix; pass --provider <${SETUP_PROVIDER_OPTIONS_HELP}> explicitly, plus --base-url <url> --model <id> for custom OpenAI-compatible providers)`,
        );
      }
    }
  }
  if (opts.apiKeyEnv !== undefined) {
    const envCheck = validateProviderApiKeyEnv(opts.apiKeyEnv);
    if (!envCheck.ok) {
      throw new Error(`Invalid --api-key-env "${opts.apiKeyEnv}": ${envCheck.error}`);
    }
  }

  // Preflight all target config files before any disk mutation so corrupt settings.json or policy.json
  // can never leave provider-keys.json or settings.json half-written. Symlinks and non-regular files
  // are always rejected even with --force.
  assertSafeParentDirForWriteSync(dataDir);
  assertRegularOrMissingConfigTargetSync(providerKeysPath);
  assertRegularOrMissingConfigTargetSync(settingsPath);
  assertRegularOrMissingConfigTargetSync(policyPath);

  const corruptConfigs = inspectCorruptSetupConfigFiles({
    providerKeysPath,
    settingsPath,
    policyPath,
    env,
  });
  if (corruptConfigs.length > 0 && !opts.force) {
    const summary = corruptConfigs.map((c) => `invalid ${c.basename} (${c.error})`).join('; ');
    throw new Error(
      `Refusing to overwrite ${summary}. Pass --force (e.g. \`leaf setup --force\`) to back up corrupted file(s) to *.corrupt.<timestamp>.bak and rebuild clean configuration.`,
    );
  }

  const previousSettings = readJsonObjectSafe(settingsPath).data;
  const wasOnboardingCompleted = previousSettings.onboardingCompleted === true;
  const previousCli = parseCanonicalCliDriverName(
    nonEmpty(previousSettings.rootRuntime) ?? nonEmpty(previousSettings['runtime.root']),
  );
  const previousPolicyDefault = new PolicyStore({
    policyFilePath: policyPath,
    env,
    warnStream: { write: () => true },
  }).getSnapshot().policy.defaultModel;
  const wasCliRuntimeConfirmed =
    wasOnboardingCompleted || isCliRuntimeConfirmedInPolicy(previousPolicyDefault, previousCli);
  const previouslyBoundCli = wasCliRuntimeConfirmed && !cliDispatchBlockReason(previousSettings, previousCli)
    ? previousCli : null;
  let effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto'> | null = null;
  let autoCodingCliIds: string[] = [];
  let round1AuthenticatedCliIds: ReadonlySet<CodingCliDiscovery['id']> = new Set();
  let detectedLocalModelBaseUrl: string | undefined;
  let detectedLocalModel: string | undefined;
  let detectedLocalModelProvider: LocalModelId | undefined;
  let autoDetectedApiProvider: SetupApiProvider | undefined;

  const formatOpenAiCompatBaseUrl = (baseUrl: string): string => {
    const trimmed = baseUrl.replace(/\/+$/, '');
    return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
  };

  if (runtimeChoice !== 'auto') {
    effectiveRuntime = runtimeChoice;
  } else if (opts.apiKeyFromStdin || opts.apiKeyEnv || normalizedBaseUrl || opts.provider || opts.apiMode) {
    effectiveRuntime = 'api';
  } else {
    // Passive read-only CLI & local model discovery (never reads third-party OAuth tokens)
    const scannedClis = await scanSetupClis(opts, effectiveHomeDir, explicitDataDir ? dataDir : undefined);
    const foundSupported = scannedClis.filter((c) => c.found);
    const authenticatedClis = foundSupported.filter((c) => c.authStatus === 'authenticated');
    const unconfirmed = foundSupported.filter((c) => c.authStatus === 'unknown');
    round1AuthenticatedCliIds = new Set(authenticatedClis.map((c) => c.id));
    // A timeout neither authorizes a new CLI nor revokes one the user already selected.
    const previousImports = previousSettings['desktop.imports'];
    const hasSelection = previousImports && typeof previousImports === 'object' && Object.hasOwn(previousImports, 'codingCliIds');
    const retained = unconfirmed.filter((c) =>
      c.id === previouslyBoundCli || (hasSelection && !cliDispatchBlockReason(previousSettings, c.id)),
    );
    if (authenticatedClis[0]) {
      effectiveRuntime = authenticatedClis[0].id;
      autoCodingCliIds = collectAutoAuthorizedCliIds(scannedClis, previousSettings, previouslyBoundCli);
    } else {
      const localModelTimeoutMs =
        opts.timeoutMs !== undefined
          ? Math.max(50, Math.min(opts.timeoutMs, MAX_PROBE_TIMEOUT_MS))
          : 350;
      const scannedLocalModels = await scanLocalModels({
        env,
        platform,
        skipLocalModels: Boolean(opts.skipLocalModels),
        localModelTimeoutMs,
        fetchFn: opts.fetchFn,
        now: opts.now,
      });
      const readyLocal = localModels
        .map((descriptor) =>
          scannedLocalModels.find((m) => m.provider === descriptor.id && m.reachable && m.models.length > 0),
        )
        .find((m): m is LocalModelEndpointDiscovery => m !== undefined);
      const existingCreds = inspectProviderCredentials(providerKeysPath, env, platform);
      // Local models share the custom provider. Even an unset apiKeyEnv reserves it.
      const custom = existingCreds.providers.find((p) => p.provider === 'custom');
      if (readyLocal && !custom) {
        effectiveRuntime = 'api';
        detectedLocalModelProvider = readyLocal.provider;
        detectedLocalModelBaseUrl = formatOpenAiCompatBaseUrl(readyLocal.baseUrl);
        detectedLocalModel = readyLocal.models[0];
      } else {
        for (const lm of scannedLocalModels) {
          if (lm.reachable && lm.models.length === 0) {
            warnings.push(
              lm.provider === 'ollama'
                ? 'Ollama server is running but has 0 models pulled; run `ollama pull llama3.2` to use it'
                : 'LM Studio server is running but has 0 models loaded; load a model in LM Studio to use it',
            );
          }
        }
        if (readyLocal && custom && !custom.configured) {
          warnings.push('Kept the existing custom API. Restore its credentials or explicitly select a new --base-url.');
        }
        const firstConfigured = pickPreferredApiProvider(
          existingCreds.providers.filter((p) => p.configured),
          env,
          existingCreds.fileData,
        );
        if (firstConfigured) {
          effectiveRuntime = 'api';
          autoDetectedApiProvider = firstConfigured.provider;
        } else if (foundSupported[0]) {
          const bound = retained.find((c) => c.id === previouslyBoundCli);
          const fallback = bound ?? retained[0] ?? unconfirmed[0] ?? foundSupported[0];
          effectiveRuntime = fallback.id;
          autoCodingCliIds = collectAutoAuthorizedCliIds(scannedClis, previousSettings, previouslyBoundCli);
        }
      }
    }
  }

  if (!effectiveRuntime) {
    const doctor = await inspectReadiness(doctorOpts);
    const guidance = setupRecoveryGuidance(doctor, {
      runtimeChoice,
      effectiveRuntime: null,
      provider: null,
      env,
      platform,
    });
    return {
      schemaVersion: 1,
      ok: false,
      configured: false,
      selectedRuntime: null,
      rootRuntime: null,
      projectRuntime: null,
      provider: null,
      model: null,
      baseUrl: null,
      workspace,
      filesWritten,
      warnings: [
        ...warnings,
        'No runtime could be configured automatically. Install/login to a CLI or configure an API key / web wizard.',
      ],
      ...(guidance ?? {}),
      doctor,
    };
  }

  if (workspace === null && !nonEmpty(previousSettings.workspaceDir)) {
    workspace = detectImplicitSetupProjectWorkspaceDir({
      env,
      platform,
      effectiveHomeDir,
      dataDir,
      settingsPath,
      policyPath,
      providerKeysPath,
    });
  }

  assertSafeParentDirForWriteSync(dataDir);
  const providerKeysCorrupt = corruptConfigs.some((c) => c.filePath === providerKeysPath);
  const settingsCorrupt = corruptConfigs.some((c) => c.filePath === settingsPath);
  const policyCorrupt = corruptConfigs.some((c) => c.filePath === policyPath);
  let backedUpPolicy = false;
  let backupsCommitted = false;
  const commitCorruptConfigBackupsOnce = (): void => {
    if (backupsCommitted || corruptConfigs.length === 0) return;
    backupsCommitted = true;
    const ts = (opts.now ?? Date.now)();
    for (const item of corruptConfigs) {
      assertRegularOrMissingConfigTargetSync(item.filePath);
      if (!fs.existsSync(item.filePath)) continue;
      let backupPath = `${item.filePath}.corrupt.${ts}.bak`;
      let suffix = 1;
      while (fs.existsSync(backupPath)) {
        backupPath = `${item.filePath}.corrupt.${ts}.${suffix}.bak`;
        suffix += 1;
      }
      fs.renameSync(item.filePath, backupPath);
      if (platform !== 'win32') {
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch {
          // best-effort permission tightening on backup
        }
      }
      if (item.filePath === policyPath) {
        backedUpPolicy = true;
      }
      warnings.push(`Backed up corrupted ${item.filePath} to ${backupPath}`);
    }
  };
  let policyStore = new PolicyStore({ policyFilePath: policyPath, env, warnStream: { write: () => true } });
  const prevPolicy = policyStore.getSnapshot().policy;

  let rootRuntime: string;
  let projectRuntime: string;
  let providerLabel: string;
  let persistedModel: string | null = null;
  let nodeModel = nonEmpty(opts.model);
  let defaultWorkerModel: string | null = null;
  let persistedBaseUrl: string | null = null;
  let keyFingerprint: string | undefined;
  let apiKeyEnvWritten: string | undefined;
  let stagedProviderKeyUpsert: Parameters<typeof upsertSetupProviderKeyFile>[1] | undefined;
  let stagedDefaultProviderSync: SetupApiProvider | undefined;
  let initialSettingsPatch: Record<string, unknown>;
  let stagedSettings: Record<string, unknown>;
  let stagingDir: string | undefined;
  const ensureStagingDir = (): string => {
    if (!stagingDir) {
      stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-stage-'));
      if (platform !== 'win32') {
        try {
          fs.chmodSync(stagingDir, 0o700);
        } catch {
          // best-effort private temp dir permissions
        }
      }
    }
    return stagingDir;
  };
  let stagedKeysPath: string | undefined;

  try {
    if (effectiveRuntime === 'api') {
      const finalBaseUrl = normalizedBaseUrl ?? detectedLocalModelBaseUrl;
      const finalIsLoopback = normalizedBaseUrl ? isLoopbackBaseUrl : Boolean(detectedLocalModelBaseUrl);
      const stdinKey = opts.apiKeyFromStdin?.trim();
      const existingCreds = inspectProviderCredentials(providerKeysPath, env, platform);
      const fallbackConfiguredProvider =
        !opts.provider && !finalBaseUrl && !opts.apiKeyEnv && !opts.model && !stdinKey
          ? pickPreferredApiProvider(
              existingCreds.providers.filter((p) => p.configured),
              env,
              existingCreds.fileData,
            )?.provider
          : undefined;
      const provider = inferApiProvider({
        explicit:
          opts.provider ??
          (detectedLocalModelBaseUrl ? 'custom' : autoDetectedApiProvider ?? fallbackConfiguredProvider),
        baseUrl: finalBaseUrl,
        apiKey: stdinKey,
        apiKeyEnv: opts.apiKeyEnv,
        model: opts.model ?? detectedLocalModel,
      });
      const rawExistingDoc = readProviderKeysDocumentSafeSync(providerKeysPath, {
        strictPermissions: false,
        platform,
      });
      const rawExistingBlock = findProviderBlock(rawExistingDoc.providers, provider);
      const primaryExistingCred = extractPrimaryProviderCredential(rawExistingBlock);
      const primaryFileHasCreds = Boolean(
        primaryExistingCred.apiKey ||
          (primaryExistingCred.apiKeyEnv &&
            !findDisallowedSetupApiKeyEnvTargetReason(
              primaryExistingCred.apiKeyEnv,
              provider,
              primaryExistingCred.baseUrl,
              env,
            ) &&
            nonEmpty(env[primaryExistingCred.apiKeyEnv])),
      );
      const rawExistingForProvider = existingCreds.providers.find(
        (p) => p.provider === provider && p.configured,
      );
      // Never reuse a flat top-level apiKey when a keyless primary slot exists in provider-keys.json.
      const existingForProvider =
        rawExistingForProvider?.source === 'provider-keys.json' && !primaryFileHasCreds
          ? undefined
          : rawExistingForProvider;
      const existingFileEntry = existingCreds.fileData.byKind.get(provider);
      const existingOriginBaseUrl =
        primaryExistingCred.baseUrl ?? existingFileEntry?.baseUrl ?? existingForProvider?.baseUrl;
      const sameOriginForTarget =
        finalBaseUrl !== undefined
          ? originsMatchForKeyInheritance(provider, existingOriginBaseUrl, finalBaseUrl, false)
          : true;
      const canReuseExistingCreds = Boolean(existingForProvider && sameOriginForTarget);
      const rawModel = nonEmpty(opts.model) ?? detectedLocalModel;

      if (opts.apiKeyEnv !== undefined) {
        const targetEnvErr = findDisallowedSetupApiKeyEnvTargetReason(
          opts.apiKeyEnv,
          provider,
          finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined),
          env,
        );
        if (targetEnvErr) {
          throw new Error(`Invalid --api-key-env "${opts.apiKeyEnv}": ${targetEnvErr}`);
        }
      }

      if (!stdinKey && !opts.apiKeyEnv && !finalIsLoopback) {
        if (!existingForProvider) {
          throw new Error(
            `API credentials required for --runtime api (${provider}): pass --api-key-stdin or --api-key-env <ENV_VAR>`,
          );
        }
        if (!sameOriginForTarget && finalBaseUrl) {
          throw new Error(
            `Refusing to inherit existing ${provider} credentials across a different origin (${redactSecrets(finalBaseUrl)}): pass --api-key-stdin or --api-key-env <ENV_VAR>`,
          );
        }
      }

      const loopbackPlaceholderKey = placeholderKeyForLocalModel(detectedLocalModelProvider);
      const effectiveApiKey =
        stdinKey || (!opts.apiKeyEnv && finalIsLoopback && !canReuseExistingCreds ? loopbackPlaceholderKey : undefined);
      const inferredEnvApiKeyRef =
        !stdinKey &&
        !opts.apiKeyEnv &&
        !effectiveApiKey &&
        !primaryFileHasCreds &&
        canReuseExistingCreds &&
        existingForProvider?.source === 'env' &&
        existingForProvider.apiKeyEnv &&
        !/^LEAF_[A-Z0-9_]+_KEYS$/.test(existingForProvider.apiKeyEnv) &&
        validateProviderApiKeyEnv(existingForProvider.apiKeyEnv).ok &&
        !findDisallowedSetupApiKeyEnvTargetReason(
          existingForProvider.apiKeyEnv,
          provider,
          finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined),
          env,
        )
          ? existingForProvider.apiKeyEnv
          : undefined;
      const effectiveApiKeyEnv = opts.apiKeyEnv ?? inferredEnvApiKeyRef;
      if (opts.apiKeyEnv && !nonEmpty(env[opts.apiKeyEnv])) {
        warnings.push(`Environment variable ${opts.apiKeyEnv} is not currently set in this shell`);
      }

      const needsKeyFileWrite = Boolean(
        stdinKey ||
          effectiveApiKeyEnv ||
          finalBaseUrl ||
          opts.apiMode ||
          (primaryFileHasCreds &&
            (existingCreds.defaultProvider !== provider || rawModel !== undefined)),
      );
      const needsDefaultProviderSyncOnly =
        !needsKeyFileWrite &&
        existingCreds.fileExists &&
        Boolean(existingForProvider) &&
        (existingCreds.defaultProvider !== provider ||
          existingCreds.fileData.kinds.some((k) => k !== provider));

      const effectiveApiMode = opts.apiMode ?? (detectedLocalModelBaseUrl ? 'chat' : undefined);
      if (needsKeyFileWrite) {
        stagedProviderKeyUpsert = {
          provider,
          onlyIfAbsent: Boolean(detectedLocalModelBaseUrl),
          ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
          ...(effectiveApiKeyEnv ? { apiKeyEnv: effectiveApiKeyEnv } : {}),
          ...(finalBaseUrl ? { baseUrl: finalBaseUrl } : {}),
          ...(effectiveApiMode ? { apiMode: effectiveApiMode } : {}),
          ...(rawModel ? { model: rawModel } : {}),
        };
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
        if (!providerKeysCorrupt && fs.existsSync(providerKeysPath)) {
          fs.copyFileSync(providerKeysPath, stagedKeysPath);
          if (platform !== 'win32') {
            try {
              fs.chmodSync(stagedKeysPath, 0o600);
            } catch {
              // best-effort staging file permissions
            }
          }
        }
        upsertSetupProviderKeyFile(stagedKeysPath, stagedProviderKeyUpsert);
      } else if (needsDefaultProviderSyncOnly) {
        stagedDefaultProviderSync = provider;
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
        if (!providerKeysCorrupt && fs.existsSync(providerKeysPath)) {
          fs.copyFileSync(providerKeysPath, stagedKeysPath);
          if (platform !== 'win32') {
            try {
              fs.chmodSync(stagedKeysPath, 0o600);
            } catch {
              // best-effort staging file permissions
            }
          }
        }
        setSetupDefaultProviderInKeyFile(stagedKeysPath, provider);
      } else if (providerKeysCorrupt) {
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
      }

      if (effectiveApiKey) keyFingerprint = maskApiKey(effectiveApiKey);
      else if (effectiveApiKeyEnv && nonEmpty(env[effectiveApiKeyEnv])) keyFingerprint = maskApiKey(env[effectiveApiKeyEnv]!);
      else if (canReuseExistingCreds && primaryExistingCred.apiKey && existingForProvider?.source === 'provider-keys.json') {
        keyFingerprint = maskApiKey(primaryExistingCred.apiKey);
      } else if (canReuseExistingCreds && existingForProvider?.keyFingerprint) keyFingerprint = existingForProvider.keyFingerprint;
      if (effectiveApiKeyEnv) apiKeyEnvWritten = effectiveApiKeyEnv;

      const effectiveTargetBaseUrl = finalBaseUrl ?? (sameOriginForTarget ? existingOriginBaseUrl : undefined);
      const officialDefault = defaultModelForApiProviderKind(provider, effectiveTargetBaseUrl);
      // A key-only setup must not replace a model pinned in policy for the same official provider.
      const previousTarget = parseApiTargetSpec(prevPolicy.defaultModel);
      const existingSavedModel = nonEmpty(rawExistingBlock?.model) ?? existingFileEntry?.model;
      const effectiveModel = rawModel
        ?? (sameOriginForTarget ? existingSavedModel : undefined)
        ?? (officialDefault && sameOriginForTarget && previousTarget?.provider === provider ? previousTarget.model : undefined)
        ?? officialDefault;
      nodeModel = effectiveModel;
      if (provider === 'custom' && !effectiveTargetBaseUrl) {
        warnings.push(
          'Custom API provider "custom" requires an explicit --base-url <url>; re-run with --base-url <url> and --api-key-stdin (or --api-key-env <ENV_VAR>) before starting Leaf',
        );
      }
      if (!effectiveModel) {
        warnings.push(
          `Custom API provider "${provider}" requires an explicit --model <model-id>; re-run with --model <id> before starting Leaf`,
        );
      }
      if (!probePiAiAvailable(env)) {
        warnings.push(
          'Optional package @earendil-works/pi-ai is not installed; run `npm install @earendil-works/pi-ai` (or set LEAF_PI_AI_PATH) before starting Leaf',
        );
      }

      persistedModel = effectiveModel ? formatApiWorkerModel(provider, effectiveModel) : null;
      defaultWorkerModel = persistedModel ?? formatApiWorkerModel(provider);
      persistedBaseUrl = finalBaseUrl ?? (canReuseExistingCreds ? existingForProvider?.baseUrl ?? null : null);
      rootRuntime = 'api';
      projectRuntime = 'api';
      providerLabel = provider;

      initialSettingsPatch = {
        ...(wasOnboardingCompleted ? {} : { onboardingCompleted: false }),
        rootRuntime,
        projectRuntime,
        providerKind: provider,
        activeProviderKind: provider,
        providerBaseUrl: persistedBaseUrl ?? undefined,
        'model.root': effectiveModel,
        defaultModel: effectiveModel,
        ...(workspace ? { workspaceDir: workspace } : {}),
      };
      stagedSettings = applySettingsPatchInMemory(settingsCorrupt ? {} : previousSettings, initialSettingsPatch);
    } else {
      const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime)!;
      const primaryCliCatalogId = shortIdToCliCatalogId(cliMeta.id);
      const codingCliIds = runtimeChoice === 'auto' ? autoCodingCliIds : [primaryCliCatalogId];
      rootRuntime = canonicalCliToRuntimeMode(cliMeta.id);
      projectRuntime = rootRuntime;
      providerLabel = 'local_cli';
      const rawModel = nonEmpty(opts.model);
      persistedModel = formatCliPolicyModel(rootRuntime, rawModel);
      defaultWorkerModel =
        rawModel && rawModel.toLowerCase() !== 'default'
          ? (parseCliPrefixFromModel(rawModel) ? rawModel : `${cliMeta.id}/${rawModel}`)
          : cliMeta.id;

      if (providerKeysCorrupt) {
        stagedKeysPath = path.join(ensureStagingDir(), 'provider-keys.json');
      }
      const baseSettings = settingsCorrupt ? {} : previousSettings;
      initialSettingsPatch = {
        ...(wasOnboardingCompleted ? {} : { onboardingCompleted: false }),
        rootRuntime,
        projectRuntime,
        providerKind: 'local_cli',
        activeProviderKind: 'local_cli',
        providerBaseUrl: undefined,
        'model.root': rawModel ?? undefined,
        defaultModel: undefined,
        'desktop.imports': buildDesktopImports(
          baseSettings,
          codingCliIds,
          primaryCliCatalogId,
        ),
        ...(workspace ? { workspaceDir: workspace } : {}),
      };
      stagedSettings = applySettingsPatchInMemory(baseSettings, initialSettingsPatch);
    }

    // Persist schema-valid runtime policy (`defaultModel` + `workFileRoots`) to policy.json
    const policyPatch: Record<string, unknown> = {};
    const unsetPaths: string[] = [];
    if (persistedModel) {
      policyPatch.defaultModel = persistedModel;
    } else if (prevPolicy.defaultModel) {
      // Switching to `--runtime api` (or another API provider) without `--model`:
      // clear stale defaultModel if it belongs to a CLI runtime or a different API provider.
      const prevModelLower = prevPolicy.defaultModel.trim().toLowerCase();
      const expectedPrefix = `api:${providerLabel.toLowerCase()}/`;
      if (!prevModelLower.startsWith(expectedPrefix)) {
        unsetPaths.push('defaultModel');
      }
    }
    if (workspace) {
      const currentRoots = prevPolicy.workFileRoots ?? [];
      policyPatch.workFileRoots = [...new Set([...currentRoots, workspace])];
    }
    const proposedDefault = persistedModel ?? (unsetPaths.includes('defaultModel') ? null : undefined);
    const syncTimeoutMs = Math.max(50, Math.min(opts.timeoutMs ?? GATEWAY_HEALTH_TIMEOUT_MS, GATEWAY_HEALTH_TIMEOUT_MS));
    const localRuntime = await inspectLocalRuntime({
      dataDir, hasExplicitDataDir: explicitDataDir, env, timeoutMs: syncTimeoutMs,
    });
    const syncAutoDesktopImports = (scannedInReadiness: readonly LeafDoctorCliInfo[]): void => {
      if (runtimeChoice !== 'auto' || effectiveRuntime === 'api') return;
      const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime);
      if (!cliMeta) return;
      const reconciledCodingCliIds = collectAutoAuthorizedCliIds(
        scannedInReadiness,
        previousSettings,
        previouslyBoundCli,
        round1AuthenticatedCliIds,
      );
      const primaryCliCatalogId = shortIdToCliCatalogId(cliMeta.id);
      const nextImports = buildDesktopImports(stagedSettings, reconciledCodingCliIds, primaryCliCatalogId);
      const currentImports =
        stagedSettings['desktop.imports'] &&
        typeof stagedSettings['desktop.imports'] === 'object' &&
        !Array.isArray(stagedSettings['desktop.imports'])
          ? (stagedSettings['desktop.imports'] as Record<string, unknown>)
          : {};
      const currentIds = Array.isArray(currentImports.codingCliIds) ? currentImports.codingCliIds : [];
      const sameIds =
        currentIds.length === reconciledCodingCliIds.length &&
        currentIds.every((id, idx) => id === reconciledCodingCliIds[idx]);
      const samePrimary = currentImports.primaryCodingCliId === nextImports.primaryCodingCliId;
      if (!sameIds || !samePrimary) {
        initialSettingsPatch = { ...initialSettingsPatch, 'desktop.imports': nextImports };
        stagedSettings = applySettingsPatchInMemory(stagedSettings, { 'desktop.imports': nextImports });
      }
    };
    const stagedPolicyReadPath = policyCorrupt ? path.join(ensureStagingDir(), 'policy.json') : undefined;
    const readinessProbeCache: ReadinessProbeCache = {};
    let doctor = await inspectReadiness(
      doctorOpts,
      proposedDefault,
      localRuntime,
      previouslyBoundCli,
      syncAutoDesktopImports,
      {
        getSettingsData: () => stagedSettings,
        ...(stagedKeysPath ? { providerKeysReadPath: stagedKeysPath } : {}),
        ...(stagedPolicyReadPath ? { policyReadPath: stagedPolicyReadPath } : {}),
      },
      readinessProbeCache,
    );
    if (effectiveRuntime !== 'api') {
      const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime);
      const finalCli = cliMeta ? doctor.runtimes.clis.find((c) => c.id === cliMeta.id) : undefined;
      if (cliMeta) {
        if (!finalCli?.found) {
          warnings.push(
            `Selected ${cliMeta.id} CLI was not found on PATH; install ${cliMeta.name} before starting Leaf`,
          );
        } else if (finalCli.authStatus === 'unknown') {
          if (isCliProbeCrashNote(finalCli.detectionNote)) {
            warnings.push(`${cliMeta.id}: ${finalCli.detectionNote!.trim()}`);
          } else {
            warnings.push(`${cliMeta.id} CLI login unconfirmed (offline, timed out or probe unavailable). ${AUTH_RETRY_HINT}`);
          }
        } else if (finalCli.authStatus === 'unauthenticated') {
          warnings.push(
            runtimeChoice === 'auto'
              ? `Detected ${cliMeta.id} CLI without valid local credentials (not logged in); run \`${cliMeta.loginHint}\` then re-run \`leaf setup --runtime auto\``
              : `Detected ${cliMeta.id} CLI without valid local credentials (not logged in); run \`${cliMeta.loginHint}\` before starting Leaf`,
          );
        }
      }
    }

    // Do not persist half-baked settings.json / provider-keys.json without policy.json when readiness fails.
    if (!doctor.ready) {
      const guidance = setupRecoveryGuidance(doctor, {
        runtimeChoice,
        effectiveRuntime,
        provider: effectiveRuntime === 'api' ? providerLabel : null,
        apiKeyEnv: opts.apiKeyEnv ?? apiKeyEnvWritten,
        env,
        platform,
      });
      const reportedDoctor: LeafDoctorReport =
        filesWritten.length === 0
          ? reconcileRolledBackDoctorReport(doctor, {
              settingsPath,
              policyPath,
              providerKeysPath,
              dataDir,
              effectiveHomeDir,
              cwd: opts.cwd,
              env,
              platform,
              readDeviceId: opts.readDeviceId,
              hadStagedKeys: Boolean(stagedKeysPath),
              stagedRootRuntime: rootRuntime,
            })
          : doctor;
      return {
        schemaVersion: 1,
        ok: false,
        configured: false,
        selectedRuntime: effectiveRuntime,
        rootRuntime: null,
        projectRuntime: null,
        provider: effectiveRuntime === 'api' ? providerLabel : null,
        model: null,
        baseUrl: persistedBaseUrl ? redactSecrets(persistedBaseUrl) : null,
        ...(keyFingerprint ? { keyFingerprint } : {}),
        ...(apiKeyEnvWritten ? { apiKeyEnv: apiKeyEnvWritten } : {}),
        workspace,
        filesWritten,
        warnings,
        ...(guidance ?? {}),
        doctor: reportedDoctor,
      };
    }

    // Commit phase: readiness succeeded — persist provider-keys.json, policy.json, settings.json, and node-setup-policy.json together.
    assertSafeParentDirForWriteSync(dataDir);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    assertSafeParentDirForWriteSync(dataDir);
    commitCorruptConfigBackupsOnce();
    if (backedUpPolicy) {
      policyStore = new PolicyStore({ policyFilePath: policyPath, env, warnStream: { write: () => true } });
    }
    if (stagedProviderKeyUpsert) {
      upsertSetupProviderKeyFile(providerKeysPath, stagedProviderKeyUpsert);
      filesWritten.push(providerKeysPath);
    } else if (stagedDefaultProviderSync) {
      if (setSetupDefaultProviderInKeyFile(providerKeysPath, stagedDefaultProviderSync)) {
        filesWritten.push(providerKeysPath);
      }
    }

    // Earlier setup versions saved the worker even when its CLI was missing or logged out.
    const workerModel = prevPolicy.roleModels?.worker?.model?.trim();
    const workerCli = parseCliPrefixFromModel(resolveDelegateModelFromRolePolicy(workerModel, 'auto'))?.cli;
    const detected = doctor.runtimes.clis.find((cli) => cli.id === workerCli);
    const repairWorker = opts.runtime !== undefined && detected && (!detected.found || detected.authStatus === 'unauthenticated');
    if (defaultWorkerModel && (repairWorker || isDefaultWorkerModel(workerModel, previousSettings, prevPolicy.defaultModel))) {
      policyPatch.roleModels = { worker: { model: defaultWorkerModel } };
    }
    // Use the same first-run default as Console. Recheck after the readiness probes
    // so a concurrent settings change wins over an automatic recommendation.
    const snapshot = policyStore.getSnapshot({ force: true });
    const maxConcurrent = initialMaxConcurrent(
      { rootRuntime, providerBaseUrl: persistedBaseUrl }, previousSettings, snapshot.policy.runnerMaxConcurrency,
    );
    if (maxConcurrent !== undefined) policyPatch.runnerMaxConcurrency = maxConcurrent;
    if (backedUpPolicy || !fs.existsSync(policyPath) || Object.keys(policyPatch).length > 0 || unsetPaths.length > 0) {
      try {
        policyStore.update(policyPatch, {
          actorId: 'leaf-setup', expectedRevision: snapshot.revision,
          ...(unsetPaths.length > 0 ? { unsetPaths } : {}),
        });
        filesWritten.push(policyPath);
      } catch (err: unknown) {
        warnings.push(`Skipped policy.json update: ${redactSecrets(errorMessage(err))}`);
      }
    }

    const hasBoundWorkspace = Boolean(workspace ?? nonEmpty(previousSettings.workspaceDir));
    const markOnboardingDone = hasBoundWorkspace || wasOnboardingCompleted;
    const finalSettingsPatch: Record<string, unknown> = {
      ...initialSettingsPatch,
      ...(markOnboardingDone ? { onboardingCompleted: true } : {}),
      ...(maxConcurrent !== undefined && filesWritten.includes(policyPath) ? { maxConcurrent } : {}),
    };
    writeSettingsPatchAtomic(settingsPath, finalSettingsPatch);
    filesWritten.push(settingsPath);

    // Keep `node-setup-policy.json` in sync for runtimes supported by `@leaf/node` so `leaf node doctor`
    // and `leaf node setup` reflect top-level `leaf setup` selections instead of reporting NO_RUNTIME_SELECTED.
    const syncedNodeRuntime = resolveNodeRuntimeFromLeafSetup({
      effectiveRuntime,
      model: nodeModel ?? null,
      detectedLocalModelProvider,
      detectedLocalModel,
      baseUrl: persistedBaseUrl,
    });
    if (syncedNodeRuntime) {
      try {
        const synced = syncNodeSetupPolicyFromLeafSetup({
          dataDir,
          explicitDataDir,
          runtimeId: syncedNodeRuntime.runtimeId,
          model: syncedNodeRuntime.model,
          selectionOrigin: runtimeChoice === 'auto' ? 'confirmed_plan' : 'explicit_user',
          env,
          platform,
          ...(normalizedHomeDir !== undefined ? { homeDir: normalizedHomeDir } : {}),
          now: opts.now ?? Date.now,
        });
        if (synced.changed) {
          filesWritten.push(synced.configPath);
        }
      } catch (err: unknown) {
        warnings.push(
          `Skipped node-setup-policy.json update: ${redactSecrets(errorMessage(err))}`,
        );
      }
    }

    // Re-evaluate readiness against the committed data directory and written config files
    // so `leaf setup` reports the actual post-write state (never stale "not created yet" lines).
    doctor = await inspectReadiness(
      doctorOpts,
      undefined,
      localRuntime,
      previouslyBoundCli,
      undefined,
      undefined,
      readinessProbeCache,
    );
    if (!markOnboardingDone) {
      warnings.push(
        'No workspace directory configured yet. Open the Web Console on `leaf up` to pick your project directory, or pass `--workspace <dir>` for fully non-interactive setup.',
      );
    }

    let liveSync: LeafSetupResult['liveSync'];
    const gateway = validateHttpUrlFlag(doctor.gateway.url, '--gateway-url');
    const localGateway = gateway.ok && gateway.isLoopback && (doctor.gateway.running || doctor.gateway.authRequired);
    if (localRuntime.kernelReachable || localRuntime.pidAlive || localGateway) {
      // Only mutate the Kernel associated with this data directory. A health URL is never a write target.
      const policySaved = filesWritten.includes(policyPath) ||
        (Object.keys(policyPatch).length === 0 && unsetPaths.length === 0);
      const applied = localRuntime.kernelReachable && doctor.ready && policySaved && await syncRunningRoots({
        socketPath: localRuntime.socketPath,
        timeoutMs: syncTimeoutMs,
        callerActorId: env.LEAF_ACTOR_ID?.trim() || undefined,
        authToken: env.LEAF_KERNEL_AUTH_TOKEN?.trim() || null,
        settings: readJsonObjectSafe(settingsPath).data,
        rootRuntime,
        model: persistedModel,
        workspace,
      });
      // Actor read-back cannot confirm that a running provider loaded new API credentials.
      liveSync = applied && rootRuntime !== 'api' ? 'applied' : 'restart-required';
      if (liveSync === 'restart-required') {
        warnings.push('Settings saved to disk. Check any root runtime override and restart `leaf up` or Leaf Desktop for all changes to take effect.');
      }
    }

    return {
      schemaVersion: 1,
      ...(liveSync ? { liveSync } : {}),
      ok: true,
      configured: true,
      selectedRuntime: effectiveRuntime,
      rootRuntime,
      projectRuntime,
      provider: providerLabel,
      model: persistedModel,
      baseUrl: persistedBaseUrl ? redactSecrets(persistedBaseUrl) : null,
      ...(keyFingerprint ? { keyFingerprint } : {}),
      ...(apiKeyEnvWritten ? { apiKeyEnv: apiKeyEnvWritten } : {}),
      workspace,
      filesWritten,
      warnings,
      doctor,
    };
  } finally {
    if (stagingDir) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // best-effort staging cleanup
      }
    }
  }
}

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

function apiKeyPipe(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '$env:API_KEY |' : `printf '%s' "$API_KEY" |`;
}

function reconcileRolledBackDoctorReport(
  doctor: LeafDoctorReport,
  opts: {
    readonly settingsPath: string;
    readonly policyPath: string;
    readonly providerKeysPath: string;
    readonly dataDir: string;
    readonly effectiveHomeDir: string;
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly readDeviceId?: (targetPath: string) => number | null;
    readonly hadStagedKeys: boolean;
    readonly stagedRootRuntime: string;
  },
): LeafDoctorReport {
  const actualCreds = inspectProviderCredentials(opts.providerKeysPath, opts.env, opts.platform);
  const actualSettingsRes = readJsonObjectSafe(opts.settingsPath);
  const actualPolicySnap = new PolicyStore({
    policyFilePath: opts.policyPath,
    env: opts.env,
    warnStream: { write: () => true },
  }).getSnapshot();
  const actualConfiguredApiProviders = actualCreds.providers.filter((p) => p.configured);
  const persistedSettings = actualSettingsRes.ok ? actualSettingsRes.data : {};
  const persistedConfigured: LeafDoctorReport['runtimes']['configured'] = {
    rootRuntime:
      nonEmpty(persistedSettings.rootRuntime) ??
      nonEmpty(persistedSettings['runtime.root']) ??
      null,
    defaultModel:
      nonEmpty(actualPolicySnap.policy.defaultModel) ??
      nonEmpty(persistedSettings['model.root']) ??
      nonEmpty(persistedSettings.defaultModel) ??
      null,
    providerBaseUrl:
      nonEmpty(persistedSettings.providerBaseUrl) ??
      actualConfiguredApiProviders.find((p) => p.baseUrl)?.baseUrl ??
      null,
    workspaceDir: nonEmpty(persistedSettings.workspaceDir) ?? null,
    onboardingCompleted: persistedSettings.onboardingCompleted === true,
  };

  const actualInvalidFiles = [
    ...(!actualSettingsRes.ok ? [opts.settingsPath] : []),
    ...(actualPolicySnap.lastError ? [opts.policyPath] : []),
  ];
  const actualConfigOk = actualInvalidFiles.length === 0;
  const persistedConfigCheck: LeafDoctorCheck = !actualConfigOk
    ? {
        id: 'config',
        label: 'Leaf configuration',
        status: 'fail',
        detail: `Config error: ${actualSettingsRes.error ?? actualPolicySnap.lastError}`,
        fix: `Back up ${actualInvalidFiles.join(', ')} and run \`leaf setup --force\` to rebuild clean config (or repair the JSON manually).`,
      }
    : persistedConfigured.rootRuntime || persistedConfigured.defaultModel
      ? {
          id: 'config',
          label: 'Leaf configuration',
          status: 'ok',
          detail: `rootRuntime=${persistedConfigured.rootRuntime ?? 'unset'}${persistedConfigured.defaultModel ? `, defaultModel=${persistedConfigured.defaultModel}` : ''} (existing config preserved; staged setup not saved)`,
        }
      : {
          id: 'config',
          label: 'Leaf configuration',
          status: 'info',
          detail: 'Not initialized yet (no changes saved)',
        };

  const actualApiCheck = buildApiCredentialsCheck(actualCreds, opts.providerKeysPath).check;
  const persistedWorkspaceCheck: LeafDoctorCheck | undefined =
    persistedConfigured.workspaceDir && !isWorkspaceDirectory(persistedConfigured.workspaceDir)
      ? {
          id: 'workspace',
          label: 'Workspace',
          status: 'warn',
          detail: `Missing or invalid workspace directory: ${persistedConfigured.workspaceDir}`,
          fix: `Restore the workspace directory or update workspaceDir in ${opts.settingsPath}.`,
        }
      : undefined;
  const persistedWorktreeCowCheck = checkWorktreeVolumeCow({
    cwd: opts.cwd?.trim() ? path.resolve(opts.cwd.trim()) : process.cwd(),
    configuredWorkspaceDir: persistedConfigured.workspaceDir,
    dataDir: opts.dataDir,
    homeDir: opts.effectiveHomeDir,
    env: opts.env,
    platform: opts.platform,
    readDeviceId: opts.readDeviceId,
  });

  const checks: LeafDoctorCheck[] = [];
  for (const check of doctor.checks) {
    if (check.id === 'workspace' || check.id === 'worktree_cow') {
      continue;
    }
    if (check.id === 'api_credentials' && opts.hadStagedKeys) {
      if (!actualCreds.fileValid) {
        checks.push(actualApiCheck);
      } else if (check.status === 'warn') {
        if (actualApiCheck.status === 'warn' && actualApiCheck.detail === check.detail) {
          checks.push(actualApiCheck);
        } else {
          const unsetPrefix = `Provider key env var(s) referenced in ${opts.providerKeysPath} are unset:`;
          const disallowedPrefix = `Disallowed apiKeyEnv referenced in ${opts.providerKeysPath}:`;
          const detail = check.detail.startsWith(unsetPrefix)
            ? `Requested provider key env var(s) are unset (not saved):${check.detail.slice(unsetPrefix.length)}`
            : check.detail.startsWith(disallowedPrefix)
              ? `Requested disallowed apiKeyEnv (not saved):${check.detail.slice(disallowedPrefix.length)}`
              : check.detail;
          checks.push({ ...check, detail });
        }
      } else {
        checks.push(actualApiCheck);
      }
      continue;
    }
    if (check.id === 'config') {
      checks.push(persistedConfigCheck);
      if (persistedWorkspaceCheck) checks.push(persistedWorkspaceCheck);
      if (persistedWorktreeCowCheck) checks.push(persistedWorktreeCowCheck);
      continue;
    }
    if (
      check.id === 'execution_backend' &&
      persistedConfigured.rootRuntime !== opts.stagedRootRuntime &&
      check.detail.startsWith('Configured rootRuntime ')
    ) {
      checks.push({
        ...check,
        detail: `Selected rootRuntime ${check.detail.slice('Configured rootRuntime '.length)}`,
      });
      continue;
    }
    checks.push(check);
  }

  const executionBackendFix = checks.find((c) => c.id === 'execution_backend')?.fix;
  const fixes = dedupeDoctorFixes(
    checks
      .filter((c) => c.fix && (c.status === 'fail' || c.status === 'warn' || (!doctor.ready && c.id === 'execution_backend')))
      .filter((c) => !(c.id === 'local_runtimes' && executionBackendFix?.includes(c.fix!)))
      .map((c) => c.fix!),
  );

  return {
    ...doctor,
    runtimes: {
      ...doctor.runtimes,
      apiProviders: actualCreds.providers,
      configured: persistedConfigured,
    },
    checks,
    fixes,
  };
}

function setupRecoveryGuidance(
  doctor: LeafDoctorReport,
  context: {
    readonly runtimeChoice: SetupRuntimeChoice;
    readonly effectiveRuntime: string | null;
    readonly provider: string | null;
    readonly apiKeyEnv?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
  },
): Pick<LeafSetupResult, 'hint' | 'remediation'> | undefined {
  const { runtimeChoice, effectiveRuntime, provider, apiKeyEnv, env, platform } = context;
  if (effectiveRuntime === 'api' || runtimeChoice === 'api') {
    const providerFlag = provider ? ` --provider ${provider}` : '';
    if (apiKeyEnv && !nonEmpty(env[apiKeyEnv])) {
      const exportCmd =
        platform === 'win32'
          ? `$env:${apiKeyEnv}="<your-api-key>"`
          : `export ${apiKeyEnv}="<your-api-key>"`;
      return {
        hint: `Environment variable ${apiKeyEnv} is not set; API configuration was not saved. Set it and retry, or store a key with --api-key-stdin or the web setup wizard.`,
        remediation: [
          `Set \`${exportCmd}\`, then re-run \`leaf setup --runtime api${providerFlag} --api-key-env ${apiKeyEnv}\``,
          `Save the key via stdin (\`${apiKeyPipe(platform)} leaf setup --runtime api${providerFlag} --api-key-stdin\`), or run \`leaf up\` to configure it in the web setup wizard`,
        ],
      };
    }
    return {
      hint: 'API runtime configuration is not ready; no configuration files were written. Fix the missing options or credentials shown above and retry, or run `leaf up` to configure it in the web setup wizard.',
      remediation: [
        `Supply the required API options or credentials and re-run \`leaf setup --runtime api${providerFlag}\``,
        'Or run `leaf up` to save your API key and finish setup in the web setup wizard',
      ],
    };
  }

  const apiPath = `Initialize an API key directly, e.g. \`${apiKeyPipe(platform)} leaf setup --runtime api --provider openai --api-key-stdin\`, or run \`leaf up\` to configure it in the web setup wizard`;
  if (runtimeChoice !== 'auto' && effectiveRuntime) {
    const selectedCli = doctor.runtimes.clis.find((cli) => cli.id === effectiveRuntime);
    const meta = SUPPORTED_CLI_META.find((m) => m.id === effectiveRuntime);
    if (selectedCli?.found && selectedCli.authStatus === 'unauthenticated') {
      const loginHint = meta?.loginHint ?? `${effectiveRuntime} login`;
      return {
        hint: `Detected ${effectiveRuntime} CLI, but local login credentials are unavailable; configuration was not saved. Log in and retry, or use an API key / web setup wizard.`,
        remediation: [
          `Run \`${loginHint}\`, then re-run \`leaf setup --runtime ${effectiveRuntime}\``,
          apiPath,
        ],
      };
    }
    if (!selectedCli?.found) {
      return {
        hint: `${effectiveRuntime} CLI was not found on PATH; configuration was not saved. Install it first, or use an API key / web setup wizard.`,
        remediation: [
          `Install ${meta?.name ?? effectiveRuntime}, then re-run \`leaf setup --runtime ${effectiveRuntime}\``,
          apiPath,
        ],
      };
    }
    return undefined;
  }

  const unauthenticated = doctor.runtimes.clis.filter((cli) => cli.found && cli.authStatus === 'unauthenticated');
  if (unauthenticated.length === 0) return undefined;
  const loginCommands = [...new Set(unauthenticated.map((cli) =>
    SUPPORTED_CLI_META.find((meta) => meta.id === cli.id)?.loginHint ?? `${cli.id} login`))];
  const loginPath = `Run ${loginCommands.map((cmd) => `\`${cmd}\``).join(' or ')}, then re-run \`leaf setup --runtime auto\``;
  return {
    hint: 'Detected local CLI(s), but local login credentials are unavailable; configuration was not saved. Log in and retry, or use an API key / web setup wizard.',
    remediation: [loginPath, apiPath],
  };
}

async function readStdinTextDefault(platform: NodeJS.Platform): Promise<string> {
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

function parseStrictTimeoutMsFlag(raw: string, cmdLabel: string): { ok: true; value: number } | { ok: false; error: string } {
  const n = parseStrictUint(raw, 50);
  if (n === null) {
    return { ok: false, error: `${cmdLabel}: invalid --timeout-ms "${raw}" (expected integer >= 50)` };
  }
  return { ok: true, value: n };
}

function validateNonEmptyDirFlags(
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

function parseOptionalTimeoutMsFlag(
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

function parseOptionalGatewayUrlFlag(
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
    const { runSetupTakeoverScanCli } = await import('./setup-takeover-scan.ts');
    return await runSetupTakeoverScanCli(argv.slice(1), {
      stdout: io.stdout,
      stderr: io.stderr,
      env: io.env,
      platform: io.platform,
      now: io.now,
    });
  }
  if (argv[0] === 'import-history') {
    const { runCliHistoryImport } = await import('./cli-history-import.ts');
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

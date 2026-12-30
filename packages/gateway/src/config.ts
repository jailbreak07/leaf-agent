import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_RAW_IMAGE_BYTES, MAX_UPLOADED_IMAGE_BYTES,
  assertNotProdResourceInTest,
  assertRuntimeResource,
  PolicyStore,
  checkForbiddenWorkspacePath,
  isFilesystemRootPath,
  managedReportWorkspace,
  isForbiddenUploadRootPath,
  isForeignWindowsPathOnPosix,
  normalizePathForCompare,
  parseStrictWorkspaceDirInput,
  readDesktopLanPassphrase,
  readEnvVar,
  readSafeConfiguredSettingsWorkspaceDir,
  resolveAttachmentsDir,
  resolveConfiguredPath,
  resolveIpcEndpoint,
  resolveLeafRuntimeRoot,
  resolvePolicyFilePath,
  resolveProjectedRealpath,
  resolveSafeWorkspaceDir,
  resolveUploadDir,
  safeRealpath,
  splitConfiguredPathList,
  validateWorkspaceDirCandidate,
  type WorkspacePathCheckOptions,
  type WorkspacePathParseResult,
} from '../../platform/src/index.ts';
import { DEFAULT_LOCAL_DELIVERABLE_HOST } from './deliverables/paths.ts';
import { isLoopbackAddress } from './loopback.ts';

export { isLoopbackAddress };

const GATEWAY_PKG_ROOT = resolveLeafRuntimeRoot(import.meta.url, '../../..');

function resolveDefaultConsoleDistDir(): string | null {
  const dir = path.join(GATEWAY_PKG_ROOT, 'apps', 'console', 'dist');
  return fs.existsSync(path.join(dir, 'index.html')) ? dir : null;
}

function resolveConsoleDistDir(
  override: string | null | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  if (override !== undefined) return override;
  const raw = env.LEAF_CONSOLE_DIST_DIR?.trim();
  if (raw) {
    if (/^(none|off|disabled)$/i.test(raw)) return null;
    return path.resolve(raw);
  }
  return resolveDefaultConsoleDistDir();
}

function deriveConsoleBuildId(consoleDistDir: string | null): string {
  if (!consoleDistDir) return 'leaf-agent';
  try {
    const indexPath = path.join(consoleDistDir, 'index.html');
    return crypto.createHash('sha256').update(fs.readFileSync(indexPath)).digest('hex').slice(0, 12);
  } catch {
    return 'leaf-agent';
  }
}

export type TrustProxySetting = boolean | 'loopback';

export interface GatewayConfig {
  host: string;
  port: number;
  stateDbPath: string;
  tracesDir: string;
  attachmentsDir: string;
  uploadsDir: string;
  settingsPath: string;
  providerKeysPath?: string;
  channelsVaultPath?: string;
  policyFilePath?: string;
  readonly policyStore?: PolicyStore;
  socketPath: string;
  workFileRoots: string[];
  /** File previews and attachments only. Never use historical roots for project discovery. */
  readonly fileReadRoots?: string[];
  readonly historicalWorkFileRoots?: string[];
  workPathAliases: Record<string, string>;
  canonicalDeliverableHost: string;
  availableModels: string[];
  defaultModel: string | null;
  buildId: string;
  consoleDistDir: string | null;
  consoleBaseUrl: string | null;
  deliverableShard: string | null;
  pluginsConfigPath: string | null;
  authPassphrase: string | null;
  editorToken: string | null;
  sessionSecret: string;
  requireAuth: boolean;
  trustProxy: TrustProxySetting;
  autoLoopbackHttps: boolean;
  ssePollMs: number;
  sseHeartbeatMs: number;
  busyTimeoutMs: number;
  sqliteCacheSizeKb: number;
  maxBodyBytes: number;
  maxUploadBytes: number;
  readonly maxImageUploadBytes: number;
}

function parseIntEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid env ${key}=${JSON.stringify(raw)} (expected integer >= ${min})`);
  }
  return parsed;
}

const WINDOWS_FILE_URL_PATH_RE = /^\/[A-Za-z]:(?:\/|$)/;

export function resolveDbDir(
  stateDbPath: string,
  fallbackDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (stateDbPath === ':memory:') return fallbackDir;
  if (stateDbPath.startsWith('file:')) {
    const [withoutQuery, query = ''] = stateDbPath.split('?');
    if (!withoutQuery?.startsWith('file:/') || /(?:^|&)mode=memory(?:&|$)/i.test(query)) {
      return fallbackDir;
    }
    try {
      const url = new URL(withoutQuery);
      if (url.protocol === 'file:') {
        const hasRemoteHost = Boolean(url.hostname && url.hostname !== 'localhost');
        if (hasRemoteHost && platform !== 'win32') {
          return fallbackDir;
        }
        const useWindows =
          platform === 'win32' || (!hasRemoteHost && WINDOWS_FILE_URL_PATH_RE.test(url.pathname));
        const fsPath = fileURLToPath(url, { windows: useWindows });
        if (fsPath) {
          return useWindows ? path.win32.dirname(fsPath) : path.posix.dirname(fsPath);
        }
      }
    } catch {
      // Fall back to dataDir for non-standard SQLite file: URIs
    }
    return fallbackDir;
  }
  return path.dirname(stateDbPath);
}

function parseBoolEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: boolean,
): boolean {
  const raw = readEnvVar(env, key);
  if (raw === undefined || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  throw new Error(`Invalid env ${key}=${JSON.stringify(raw)} (expected boolean)`);
}

function isLoopbackHost(host: string): boolean {
  return isLoopbackAddress(host);
}

function parseTrustProxyEnv(env: NodeJS.ProcessEnv): TrustProxySetting {
  const raw = env.LEAF_TRUST_PROXY;
  if (raw === undefined || raw.trim() === '') return false;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  if (lower === 'loopback') return 'loopback';
  throw new Error(`Invalid env LEAF_TRUST_PROXY=${JSON.stringify(raw)} (expected boolean or "loopback")`);
}

const DELIVERABLE_SHARD_RE = /^[a-z0-9_-]{1,16}$/;

function parseDeliverableShard(
  overrides: Partial<GatewayConfig>,
  env: NodeJS.ProcessEnv,
): string | null {
  const raw = overrides.deliverableShard !== undefined
    ? overrides.deliverableShard
    : env.LEAF_DELIVERABLE_SHARD;
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
  if (typeof raw !== 'string' || !DELIVERABLE_SHARD_RE.test(raw.trim())) {
    throw new Error(`Invalid LEAF_DELIVERABLE_SHARD=${JSON.stringify(raw)} (expected 1-16 lowercase letters, digits, '_' or '-')`);
  }
  return raw.trim();
}

/**
 * Splits a `LEAF_WORK_FILE_ROOTS` path list on `,`, `;`, and `:` while preserving
 * Windows drive-letter prefixes (`C:\...`, `D:/...`, `\\?\C:\...`, `//?/C:/...`) and UNC paths.
 */
export function splitWorkFileRoots(raw: string): string[] {
  return splitConfiguredPathList(raw);
}

function resolveEnvHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

function expandHomeDir(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') return '';
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const segments = trimmed.slice(2).split(path.sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '..' || s === '.')) {
      return '';
    }
    return path.join(home, ...segments);
  }
  return trimmed;
}

export {
  checkForbiddenWorkspacePath,
  parseStrictWorkspaceDirInput,
  validateWorkspaceDirCandidate,
  type WorkspacePathCheckOptions,
  type WorkspacePathParseResult,
};

function canonicalizeConfiguredSymlinkDir(dir: string): string {
  try {
    const lst = fs.lstatSync(dir);
    if (!lst.isSymbolicLink()) return dir;
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return dir;
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export function resolveGatewayDataDir(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.LEAF_DATA_DIR?.trim() || 'data');
}

export function buildWorkspacePathCheckOptions(
  config?: Pick<
    GatewayConfig,
    'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
  >,
  env: NodeJS.ProcessEnv = process.env,
): WorkspacePathCheckOptions {
  const home = resolveEnvHome(env);
  const rawDataDir = resolveGatewayDataDir(env);
  const dataDir = canonicalizeConfiguredSymlinkDir(rawDataDir);
  const protectedDirs: string[] = [rawDataDir, dataDir];
  const forbiddenSubtreeDirs: string[] = [];
  const exemptSubdirs: string[] = [path.join(rawDataDir, 'workspace'), path.join(dataDir, 'workspace')];

  if (config) {
    const rawDbDir = resolveDbDir(config.stateDbPath, rawDataDir);
    const dbDir = canonicalizeConfiguredSymlinkDir(rawDbDir);
    protectedDirs.push(rawDbDir, dbDir);
    if (config.settingsPath) protectedDirs.push(path.dirname(path.resolve(config.settingsPath)));
    if (config.providerKeysPath) protectedDirs.push(path.dirname(path.resolve(config.providerKeysPath)));
    if (config.policyFilePath) protectedDirs.push(path.dirname(path.resolve(config.policyFilePath)));
    if (config.tracesDir) forbiddenSubtreeDirs.push(path.resolve(config.tracesDir));
    if (config.attachmentsDir) forbiddenSubtreeDirs.push(path.resolve(config.attachmentsDir));
    if (config.uploadsDir) forbiddenSubtreeDirs.push(path.resolve(config.uploadsDir));
    exemptSubdirs.push(path.join(rawDbDir, 'workspace'), path.join(dbDir, 'workspace'));
  } else {
    if (env.LEAF_SETTINGS_PATH?.trim()) protectedDirs.push(path.dirname(path.resolve(env.LEAF_SETTINGS_PATH.trim())));
    if (env.LEAF_PROVIDER_KEYS_FILE?.trim()) protectedDirs.push(path.dirname(path.resolve(env.LEAF_PROVIDER_KEYS_FILE.trim())));
    if (env.LEAF_POLICY_FILE?.trim()) protectedDirs.push(path.dirname(path.resolve(env.LEAF_POLICY_FILE.trim())));
    if (env.LEAF_TRACES_DIR?.trim()) forbiddenSubtreeDirs.push(path.resolve(env.LEAF_TRACES_DIR.trim()));
    if (env.LEAF_ATTACHMENTS_DIR?.trim()) forbiddenSubtreeDirs.push(path.resolve(env.LEAF_ATTACHMENTS_DIR.trim()));
    if (env.LEAF_UPLOADS_DIR?.trim()) forbiddenSubtreeDirs.push(path.resolve(env.LEAF_UPLOADS_DIR.trim()));
  }

  return {
    home,
    protectedDirs: [...new Set(protectedDirs)],
    forbiddenSubtreeDirs: [...new Set(forbiddenSubtreeDirs)],
    exemptSubdirs: [...new Set(exemptSubdirs)],
  };
}

function sameWorkspacePath(a: string, b: string): boolean {
  return a === b || (process.platform === 'win32' && normalizePathForCompare(a) === normalizePathForCompare(b));
}

export function sameWorkspaceRoot(a: string, b: string): boolean {
  if (sameWorkspacePath(a, b)) return true;
  // macOS can mount both case-sensitive and case-insensitive volumes.
  if (process.platform !== 'darwin' || a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const left = fs.statSync(a, { bigint: true });
    const right = fs.statSync(b, { bigint: true });
    return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function isSafeConfiguredWorkRoot(resolved: string, home: string): boolean {
  if (!resolved) return false;
  if (isForeignWindowsPathOnPosix(resolved)) {
    return !isFilesystemRootPath(resolved) && !isForbiddenUploadRootPath(resolved);
  }
  if (checkForbiddenWorkspacePath(resolved, { home })) return false;
  const proj = resolveProjectedRealpath(resolved);
  if (!proj.ok) return false;
  if (checkForbiddenWorkspacePath(proj.projected, { home })) return false;
  return true;
}

export function parseWorkFileRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const home = resolveEnvHome(env);
  const add = (p: string | undefined) => {
    const trimmed = p?.trim();
    if (!trimmed) return;
    const expanded = expandHomeDir(trimmed, home);
    if (!expanded) return;
    const resolved = resolveConfiguredPath(expanded);
    if (!resolved || !isSafeConfiguredWorkRoot(resolved, home)) return;
    if (!roots.includes(resolved)) roots.push(resolved);
  };

  const explicit = env.LEAF_WORK_FILE_ROOTS?.trim();
  if (explicit) {
    for (const part of splitWorkFileRoots(explicit)) add(part);
    // Even an entirely rejected list is an explicit deny-all.
    return roots;
  }

  const rawWorkspace = env.LEAF_WORKSPACE_DIR?.trim();
  if (rawWorkspace) {
    const checked = validateWorkspaceDirCandidate(rawWorkspace, { home });
    if (checked.ok) roots.push(checked.resolved);
  }
  add(env.LEAF_WORKTREE_BASE_DIR);
  add(env.LEAF_WORKTREE_ROOT);
  add(env.LEAF_COMMAND_WORKTREE_ROOT);
  const leafHome = env.LEAF_HOME?.trim();
  if (leafHome) {
    add(path.join(leafHome, 'work'));
    add(path.join(leafHome, 'deliver'));
  }
  add(path.join(env.LEAF_DATA_DIR?.trim() || 'data', 'deliverables'));
  add(path.join(home, 'LeafAgent'));

  return roots;
}

function parseWorkPathAliases(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env.LEAF_WORK_PATH_ALIASES?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = resolveConfiguredPath(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function parseAvailableModels(env: NodeJS.ProcessEnv): string[] {
  const models: string[] = [];
  const add = (m: unknown) => {
    if (typeof m !== 'string') return;
    const trimmed = m.trim();
    if (trimmed && !models.includes(trimmed)) models.push(trimmed);
  };

  const explicit = env.LEAF_MODELS?.trim();
  if (explicit) {
    for (const part of explicit.split(',')) add(part);
  }
  add(env.LEAF_DEFAULT_MODEL);

  const mapRaw = env.LEAF_MODEL_MAP_JSON?.trim();
  if (mapRaw) {
    try {
      const parsed = JSON.parse(mapRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          add(k);
          add(v);
        }
      }
    } catch {
      // ignore malformed LEAF_MODEL_MAP_JSON
    }
  }

  return models.sort();
}

export const DEFAULT_GATEWAY_HOST = '127.0.0.1';

export function resolveGatewayHost(
  overrideHost: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = overrideHost !== undefined ? overrideHost.trim() : env.LEAF_GATEWAY_HOST?.trim();
  // URL brackets are not part of the IPv6 literal passed to server.listen().
  if (candidate?.startsWith('[') && candidate.endsWith(']') && isIPv6(candidate.slice(1, -1))) {
    return candidate.slice(1, -1);
  }
  return candidate || DEFAULT_GATEWAY_HOST;
}

export function loadGatewayConfig(
  overrides: Partial<GatewayConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
  getRootWorkDir?: () => string | null | undefined,
  getReportWorkspace?: () => string | null,
): GatewayConfig {
  const host = resolveGatewayHost(overrides.host, env);
  const rawDataDir = env.LEAF_DATA_DIR
    ? path.resolve(env.LEAF_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
  assertNotProdResourceInTest(rawDataDir, 'data_dir', env);
  const dataDir = canonicalizeConfiguredSymlinkDir(rawDataDir);

  const rawStateDb = env.LEAF_STATE_DB?.trim();
  const stateDbPath =
    overrides.stateDbPath ??
    (rawStateDb
      ? rawStateDb.startsWith('file:')
        ? rawStateDb
        : path.resolve(rawStateDb)
      : path.join(dataDir, 'state.db'));

  assertRuntimeResource(stateDbPath, 'db', 'client');
  const rawDbDir = overrides.stateDbPath || rawStateDb ? resolveDbDir(stateDbPath, rawDataDir) : rawDataDir;
  const dbDir = canonicalizeConfiguredSymlinkDir(resolveDbDir(stateDbPath, dataDir));
  const rebaseFromConfiguredDataRoot = (resolvedFilePath: string): string => {
    const parent = path.dirname(resolvedFilePath);
    if (dataDir !== rawDataDir && parent === rawDataDir) {
      return path.join(dataDir, path.basename(resolvedFilePath));
    }
    if (dbDir !== rawDbDir && parent === rawDbDir) {
      return path.join(dbDir, path.basename(resolvedFilePath));
    }
    return resolvedFilePath;
  };

  const tracesDir =
    overrides.tracesDir ??
    (env.LEAF_TRACES_DIR ? path.resolve(env.LEAF_TRACES_DIR) : path.join(dbDir, 'traces'));
  assertNotProdResourceInTest(tracesDir, 'data_dir', env);

  // These paths become explicit history.reset / history.restore RPC targets.
  const storage = { dbPath: stateDbPath, dbDir, env };
  const attachmentsDir = resolveAttachmentsDir({ ...storage, attachmentsDir: overrides.attachmentsDir });
  const uploadsDir = resolveUploadDir({ ...storage, uploadsDir: overrides.uploadsDir });

  const settingsPath =
    overrides.settingsPath ??
    (env.LEAF_SETTINGS_PATH
      ? rebaseFromConfiguredDataRoot(path.resolve(env.LEAF_SETTINGS_PATH))
      : path.join(dbDir, 'settings.json'));

  const providerKeysPath =
    overrides.providerKeysPath ??
    (env.LEAF_PROVIDER_KEYS_FILE?.trim()
      ? rebaseFromConfiguredDataRoot(path.resolve(env.LEAF_PROVIDER_KEYS_FILE.trim()))
      : path.join(path.dirname(settingsPath), 'provider-keys.json'));

  const channelsVaultPath =
    overrides.channelsVaultPath ??
    path.join(path.dirname(settingsPath), 'vault', 'channels.json');

  const policyFilePath = rebaseFromConfiguredDataRoot(
    resolvePolicyFilePath({
      policyFilePath: overrides.policyFilePath ?? overrides.policyStore?.policyPath,
      dataDir: env.LEAF_DATA_DIR ? dataDir : undefined,
      dbPath: overrides.stateDbPath ?? env.LEAF_STATE_DB,
      env,
    }),
  );
  const policyStore = overrides.policyStore ?? new PolicyStore({ policyFilePath, env });
  const hasExplicitEnvWorkFileRoots = Boolean(env.LEAF_WORK_FILE_ROOTS?.trim());
  const baseWorkFileRoots =
    !hasExplicitEnvWorkFileRoots && overrides.workFileRoots !== undefined
      ? overrides.workFileRoots.map((r) => resolveConfiguredPath(r)).filter(Boolean)
      : parseWorkFileRoots(env);

  const baseWorkPathAliases =
    overrides.workPathAliases !== undefined
      ? { ...overrides.workPathAliases }
      : parseWorkPathAliases(env);

  const envHome = resolveEnvHome(env);
  const settingsWorkspaceCheckOpts = buildWorkspacePathCheckOptions(
    {
      stateDbPath,
      tracesDir,
      attachmentsDir,
      uploadsDir,
      settingsPath,
      providerKeysPath,
      policyFilePath,
    },
    env,
  );
  const resolveWorkFileRoots = (forRead = false): string[] => {
    if (hasExplicitEnvWorkFileRoots || overrides.workFileRoots !== undefined) return baseWorkFileRoots;
    const pRoots = policyStore.getSnapshot().policy.workFileRoots;
    const resolvedRoots = pRoots
      ? pRoots
          .map((r) => expandHomeDir(r, envHome))
          .filter(Boolean)
          .map((r) => resolveConfiguredPath(r))
          .filter((r) => isSafeConfiguredWorkRoot(r, envHome))
      : baseWorkFileRoots;
    const settingsWorkspace = readSafeConfiguredSettingsWorkspaceDir(
      settingsPath,
      settingsWorkspaceCheckOpts,
    );
    if (settingsWorkspace) {
      const additions: string[] = [];
      const alreadyHasCanonical = resolvedRoots.some((r) => {
        if (sameWorkspaceRoot(r, settingsWorkspace)) return true;
        const real = safeRealpath(r);
        return Boolean(real && sameWorkspaceRoot(real, settingsWorkspace));
      });
      if (!alreadyHasCanonical) {
        additions.push(settingsWorkspace);
      }
      // Preserve the validated configured spelling when an ancestor (such as symlinked HOME/TMPDIR)
      // differs from realpath, without widening symlinked workspace leaf directories.
      const configuredWorkspace = readSafeConfiguredSettingsWorkspaceDir(
        settingsPath,
        settingsWorkspaceCheckOpts,
        { resolveCanonical: false },
      );
      if (
        configuredWorkspace &&
        !sameWorkspaceRoot(configuredWorkspace, settingsWorkspace) &&
        !resolvedRoots.some((r) => sameWorkspaceRoot(r, configuredWorkspace))
      ) {
        try {
          if (!fs.lstatSync(configuredWorkspace).isSymbolicLink() && safeRealpath(configuredWorkspace) === settingsWorkspace) {
            additions.push(configuredWorkspace);
          }
        } catch {
          // Ignore race if configuredWorkspace disappeared after validation.
        }
      }
      if (additions.length > 0) {
        return [...resolvedRoots, ...additions];
      }
    } else if (forRead && getRootWorkDir && !pRoots) {
      // Until a workspace is saved, follow the kernel's current default (e.g.
      // data/workspace). Never widen explicit roots or grant search access.
      const current = resolveSafeWorkspaceDir(getRootWorkDir(), settingsWorkspaceCheckOpts);
      if (current) return [current, ...resolvedRoots];
    }
    return resolvedRoots;
  };
  const resolveWorkPathAliases = (): Record<string, string> => {
    if (overrides.workPathAliases !== undefined) return baseWorkPathAliases;
    const pAliases = policyStore.getSnapshot().policy.workPathAliases;
    if (!pAliases) return baseWorkPathAliases;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(pAliases)) out[k] = resolveConfiguredPath(v);
    return out;
  };

  const canonicalDeliverableHost =
    overrides.canonicalDeliverableHost ??
    (env.LEAF_DELIVERABLE_HOST?.trim() || DEFAULT_LOCAL_DELIVERABLE_HOST);

  const baseDefaultModel =
    overrides.defaultModel !== undefined
      ? overrides.defaultModel
      : env.LEAF_DEFAULT_MODEL?.trim() || null;

  const baseAvailableModels =
    overrides.availableModels !== undefined
      ? [...overrides.availableModels]
      : parseAvailableModels(env);

  const explicitSocket = overrides.socketPath ?? env.LEAF_KERNEL_SOCK;
  if (explicitSocket) assertRuntimeResource(explicitSocket, 'socket', 'client');
  const socketPath = resolveIpcEndpoint({
    explicit: explicitSocket,
    dataDir: rawDbDir,
    role: 'kernel',
  }).address;

  const rawMode = readEnvVar(env, 'LEAF_MODE')?.trim().toLowerCase();
  const hasConfiguredDataDir = Boolean(readEnvVar(env, 'LEAF_DATA_DIR')?.trim());
  const authPassphrase =
    overrides.authPassphrase !== undefined
      ? overrides.authPassphrase?.trim() || null
      : readEnvVar(env, 'LEAF_AUTH_PASSPHRASE')?.trim() ||
        ((!rawMode || rawMode === 'local') && !isLoopbackHost(host) && hasConfiguredDataDir
          ? readDesktopLanPassphrase(dataDir) : undefined) || null;

  const editorToken =
    overrides.editorToken !== undefined
      ? overrides.editorToken?.trim() || null
      : readEnvVar(env, 'LEAF_EDITOR_TOKEN')?.trim() || null;

  const sessionSecret =
    overrides.sessionSecret ??
    (readEnvVar(env, 'LEAF_SESSION_SECRET')?.trim() || crypto.randomBytes(32).toString('hex'));

  const defaultRequireAuth =
    !isLoopbackHost(host) || authPassphrase !== null || editorToken !== null;

  const requireAuth =
    overrides.requireAuth ??
    parseBoolEnv(env, 'LEAF_REQUIRE_AUTH', defaultRequireAuth);

  // Binding locally does not establish that the peer is a reverse proxy.
  const trustProxy = overrides.trustProxy ?? parseTrustProxyEnv(env);
  const defaultUploadLimit = overrides.maxUploadBytes === undefined && !env.LEAF_MAX_UPLOAD_BYTES?.trim();

  const consoleDistDir = resolveConsoleDistDir(overrides.consoleDistDir, env);
  const buildId = overrides.buildId ?? env.LEAF_BUILD_ID?.trim() ?? deriveConsoleBuildId(consoleDistDir);
  const consoleBaseUrl =
    overrides.consoleBaseUrl !== undefined
      ? overrides.consoleBaseUrl?.trim().replace(/\/+$/, '') || null
      : (env.LEAF_CONSOLE_BASE_URL?.trim() || env.LEAF_CONSOLE_URL?.trim() || '').replace(/\/+$/, '') || null;
  const deliverableShard = parseDeliverableShard(overrides, env);
  const pluginsConfigPath =
    overrides.pluginsConfigPath !== undefined
      ? overrides.pluginsConfigPath?.trim() || null
      : env.LEAF_PLUGINS_CONFIG?.trim() || null;

  return {
    host,
    port: overrides.port ?? parseIntEnv(env, 'LEAF_GATEWAY_PORT', 3140, 0),
    stateDbPath,
    tracesDir,
    attachmentsDir,
    uploadsDir,
    settingsPath,
    providerKeysPath,
    channelsVaultPath,
    policyFilePath,
    policyStore,
    socketPath,
    get workFileRoots() {
      return resolveWorkFileRoots();
    },
    get fileReadRoots() {
      const active = resolveWorkFileRoots(true);
      if (hasExplicitEnvWorkFileRoots) return active;
      const reports = getReportWorkspace ? getReportWorkspace() : managedReportWorkspace(stateDbPath, env, 'existing');
      return [...new Set([...active, ...(this.historicalWorkFileRoots ?? []), ...(reports ? [reports] : [])])];
    },
    get historicalWorkFileRoots() {
      if (overrides.workFileRoots !== undefined || hasExplicitEnvWorkFileRoots) return [];
      const history = policyStore.getSnapshot().policy.historicalWorkFileRoots ?? [];
      return history.map(root => resolveConfiguredPath(root)).filter(root => {
        if (isForeignWindowsPathOnPosix(root)) return false;
        const real = safeRealpath(root);
        // A symlink can point to a case variant with the same stat result.
        // Historical roots must still match their stored canonical spelling.
        return real && sameWorkspacePath(real, root) && !checkForbiddenWorkspacePath(real, settingsWorkspaceCheckOpts);
      });
    },
    get workPathAliases() {
      return resolveWorkPathAliases();
    },
    canonicalDeliverableHost,
    get availableModels() {
      if (overrides.availableModels !== undefined) return baseAvailableModels;
      const p = policyStore.getSnapshot().policy;
      if (!p.defaultModel && !p.modelMap) return baseAvailableModels;
      const set = new Set(baseAvailableModels);
      if (p.defaultModel?.trim()) set.add(p.defaultModel.trim());
      if (p.modelMap) { for (const [k, v] of Object.entries(p.modelMap)) { if (k.trim()) set.add(k.trim()); if (v.trim()) set.add(v.trim()); } }
      return [...set].sort();
    },
    get defaultModel() {
      return overrides.defaultModel !== undefined ? baseDefaultModel : policyStore.getSnapshot().policy.defaultModel?.trim() || baseDefaultModel;
    },
    buildId,
    consoleDistDir,
    consoleBaseUrl,
    deliverableShard,
    pluginsConfigPath,
    authPassphrase,
    editorToken,
    sessionSecret,
    requireAuth,
    trustProxy,
    // Automatic HTTPS origin detection never opts a deployment into IP forwarding.
    autoLoopbackHttps: requireAuth && isLoopbackHost(host) && overrides.trustProxy === undefined && !env.LEAF_TRUST_PROXY?.trim(),
    ssePollMs: overrides.ssePollMs ?? parseIntEnv(env, 'LEAF_SSE_POLL_MS', 50, 5),
    sseHeartbeatMs: overrides.sseHeartbeatMs ?? parseIntEnv(env, 'LEAF_SSE_HEARTBEAT_MS', 5000, 1000),
    busyTimeoutMs: overrides.busyTimeoutMs ?? parseIntEnv(env, 'LEAF_SQLITE_BUSY_TIMEOUT_MS', 5000, 0),
    sqliteCacheSizeKb: overrides.sqliteCacheSizeKb ?? parseIntEnv(env, 'LEAF_SQLITE_CACHE_KB', 32768, 1024),
    maxBodyBytes: overrides.maxBodyBytes ?? parseIntEnv(env, 'LEAF_MAX_BODY_BYTES', 2 * 1024 * 1024, 1024),
    get maxImageUploadBytes() {
      // Explicit operator limits apply to both endpoints, including streamed uploads.
      return defaultUploadLimit && this.maxUploadBytes === MAX_UPLOADED_IMAGE_BYTES
        ? MAX_RAW_IMAGE_BYTES : Math.min(MAX_RAW_IMAGE_BYTES, this.maxUploadBytes);
    },
    maxUploadBytes: overrides.maxUploadBytes ?? parseIntEnv(env, 'LEAF_MAX_UPLOAD_BYTES', MAX_UPLOADED_IMAGE_BYTES, 1024),
  };
}

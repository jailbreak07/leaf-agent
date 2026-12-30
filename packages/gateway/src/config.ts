import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_RAW_IMAGE_BYTES,
  MAX_UPLOADED_IMAGE_BYTES,
  PolicyStore,
  assertNotProdResourceInTest,
  assertRuntimeResource,
  checkForbiddenWorkspacePath,
  managedReportWorkspace,
  parseStrictWorkspaceDirInput,
  readDesktopLanPassphrase,
  readEnvVar,
  resolveAttachmentsDir,
  resolveConfiguredPath,
  resolveIpcEndpoint,
  resolveLeafRuntimeRoot,
  resolvePolicyFilePath,
  resolveUploadDir,
  validateWorkspaceDirCandidate,
  type WorkspacePathCheckOptions,
  type WorkspacePathParseResult,
} from '../../platform/src/index.ts';
import { DEFAULT_LOCAL_DELIVERABLE_HOST } from './deliverables/paths.ts';
import { isLoopbackAddress } from './loopback.ts';
import {
  DEFAULT_GATEWAY_HOST,
  parseAvailableModels,
  parseBoolEnv,
  parseDeliverableShard,
  parseIntEnv,
  parseTrustProxyEnv,
  resolveDbDir,
  resolveEnvHome,
  resolveGatewayHost,
  type GatewayConfig,
  type TrustProxySetting,
} from './config/types-and-env.ts';
import {
  buildWorkspacePathCheckOptions,
  canonicalizeConfiguredSymlinkDir,
  createDynamicWorkRootResolvers,
  parseWorkFileRoots,
  parseWorkPathAliases,
  resolveGatewayDataDir,
  sameWorkspaceRoot,
  splitWorkFileRoots,
} from './config/workspace-roots.ts';

export {
  DEFAULT_GATEWAY_HOST,
  buildWorkspacePathCheckOptions,
  checkForbiddenWorkspacePath,
  isLoopbackAddress,
  parseStrictWorkspaceDirInput,
  parseWorkFileRoots,
  resolveDbDir,
  resolveGatewayDataDir,
  resolveGatewayHost,
  sameWorkspaceRoot,
  splitWorkFileRoots,
  validateWorkspaceDirCandidate,
  type GatewayConfig,
  type TrustProxySetting,
  type WorkspacePathCheckOptions,
  type WorkspacePathParseResult,
};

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
  const { resolveWorkFileRoots, resolveHistoricalWorkFileRoots, resolveWorkPathAliases } =
    createDynamicWorkRootResolvers({
      overrides,
      envHome,
      policyStore,
      settingsPath,
      settingsWorkspaceCheckOpts,
      getRootWorkDir,
      hasExplicitEnvWorkFileRoots,
      baseWorkFileRoots,
      baseWorkPathAliases,
    });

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
        ((!rawMode || rawMode === 'local') && !isLoopbackAddress(host) && hasConfiguredDataDir
          ? readDesktopLanPassphrase(dataDir)
          : undefined) ||
        null;

  const editorToken =
    overrides.editorToken !== undefined
      ? overrides.editorToken?.trim() || null
      : readEnvVar(env, 'LEAF_EDITOR_TOKEN')?.trim() || null;

  const sessionSecret =
    overrides.sessionSecret ??
    (readEnvVar(env, 'LEAF_SESSION_SECRET')?.trim() || crypto.randomBytes(32).toString('hex'));

  const defaultRequireAuth =
    !isLoopbackAddress(host) || authPassphrase !== null || editorToken !== null;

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
      return resolveHistoricalWorkFileRoots();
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
      if (p.modelMap) {
        for (const [k, v] of Object.entries(p.modelMap)) {
          if (k.trim()) set.add(k.trim());
          if (v.trim()) set.add(v.trim());
        }
      }
      return [...set].sort();
    },
    get defaultModel() {
      return overrides.defaultModel !== undefined
        ? baseDefaultModel
        : policyStore.getSnapshot().policy.defaultModel?.trim() || baseDefaultModel;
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
    autoLoopbackHttps: requireAuth && isLoopbackAddress(host) && overrides.trustProxy === undefined && !env.LEAF_TRUST_PROXY?.trim(),
    ssePollMs: overrides.ssePollMs ?? parseIntEnv(env, 'LEAF_SSE_POLL_MS', 50, 5),
    sseHeartbeatMs: overrides.sseHeartbeatMs ?? parseIntEnv(env, 'LEAF_SSE_HEARTBEAT_MS', 5000, 1000),
    busyTimeoutMs: overrides.busyTimeoutMs ?? parseIntEnv(env, 'LEAF_SQLITE_BUSY_TIMEOUT_MS', 5000, 0),
    sqliteCacheSizeKb: overrides.sqliteCacheSizeKb ?? parseIntEnv(env, 'LEAF_SQLITE_CACHE_KB', 32768, 1024),
    maxBodyBytes: overrides.maxBodyBytes ?? parseIntEnv(env, 'LEAF_MAX_BODY_BYTES', 2 * 1024 * 1024, 1024),
    get maxImageUploadBytes() {
      // Explicit operator limits apply to both endpoints, including streamed uploads.
      return defaultUploadLimit && this.maxUploadBytes === MAX_UPLOADED_IMAGE_BYTES
        ? MAX_RAW_IMAGE_BYTES
        : Math.min(MAX_RAW_IMAGE_BYTES, this.maxUploadBytes);
    },
    maxUploadBytes: overrides.maxUploadBytes ?? parseIntEnv(env, 'LEAF_MAX_UPLOAD_BYTES', MAX_UPLOADED_IMAGE_BYTES, 1024),
  };
}

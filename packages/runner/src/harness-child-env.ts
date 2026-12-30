// Host daemon env scrubbing, persistent actor HOME credential seeding,
// turn-scoped root token minting, and delegate worktree/runtime env construction.

import fs from 'node:fs';
import path from 'node:path';
import { resolveAttachmentEnv } from './inbox-attachments.ts';
import {
  acquirePersistentHomeLease,
  applyAgyHomeEnv,
  localAgyHomeIsolation,
  ensureProviderConfigDirBestEffort,
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
  prepareSeededHome,
  releasePersistentHomeLease,
  resolveEphemeralHomeRoot,
  resolvePersistentHomePath,
  sanitizeHomeSegment,
  withPersistentHomeRootLock,
  type SeededHomeHandle,
} from '../../harness/src/index.ts';
import { mintRootToken } from '../../kernel/src/index.ts';
import {
  CLOUD_HOST_CREDENTIAL_ENV_KEYS,
  allowsLocalAmbientCliEnv,
  applyHeadlessPagerEnvInPlace,
  isContainedRelativePath,
  isLocalCliProviderEnvKey,
  isPathWithinOrEqual,
  parseCanonicalCliDriverName,
  readEnvVar,
  readPathEnv,
  RELEASE_CANARY_ACTOR_ID,
  resolveDefaultLocalDataDir,
} from '../../platform/src/index.ts';
import { safeParseJson } from '../../store/src/index.ts';
import type { BoundaryClient } from './boundary-client.ts';
import {
  preflightSeedCredentials,
  resolveSlotCredentialLockBase,
  SeedCredentialPreflightError,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  type CredentialFileSnapshot,
} from './credential-lock.ts';
import { AMBIENT_PROVIDER_API_KEYS } from './harness-native-registry.ts';
import {
  nonEmpty,
  type AnyDelegateExecutor,
  type DelegateExecutor,
} from './harness-turn-helpers.ts';
import type { LocalRuntimeConfig } from './local-runtime-env.ts';
import { asObj, getErrnoCode } from './runner-primitives.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from './store-ro.ts';

const SENSITIVE_AGY_HOST_ENV_EXACT = new Set([
  'LEAF_ADMIN_TOKEN',
  'LEAF_GATEWAY_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_KERNEL_AUTH_TOKEN',
  'LEAF_AUTH_PASSPHRASE',
  'LEAF_FEISHU_APP_SECRET',
  'LEAF_OPENAI_KEYS',
  'LEAF_ANTHROPIC_KEYS',
  'LEAF_GEMINI_KEYS',
  'LEAF_CUSTOM_KEYS',
  'LEAF_PROVIDER_KEYS_FILE',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_VAULT_HMAC_SECRET',
  'LEAF_VAULT_HMAC_SECRET_FILE',
  'LEAF_SESSION_SECRET',
  'LEAF_AUTH_TOKEN',
  'LEAF_EDITOR_TOKEN',
  'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_SLOT_POOLS_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE',
  'LEAF_RUNTIME_SHIFT_SCHEDULE_JSON',
  'LEAF_RUNTIME_POLICY_MODULE',
  'LEAF_CONTAINER_ISOLATED',
]);
const SENSITIVE_AGY_HOST_ENV_RE = /(?:^|_)(?:SECRET|TOKEN|PASSPHRASE)$/i;
const SENSITIVE_DELEGATE_RUNTIME_ENV_RE =
  /^LEAF_DELEGATE_[A-Z0-9_]+_(?:ACCOUNTS_JSON|UPSTREAM_PROXY_URL|SEED_HOME)$/;

export function isSensitiveHostDaemonEnvKey(
  key: string,
  opts: { readonly preserveAmbientProviderKeys?: boolean } = {},
): boolean {
  const upper = key.toUpperCase();
  if (
    SENSITIVE_AGY_HOST_ENV_EXACT.has(upper) ||
    SENSITIVE_DELEGATE_RUNTIME_ENV_RE.test(upper) ||
    isAlwaysStrippedHostSecretKey(upper) ||
    isAlwaysStrippedNestedEnvKey(upper)
  ) {
    return true;
  }
  if (opts.preserveAmbientProviderKeys && isLocalCliProviderEnvKey(upper)) {
    return false;
  }
  return (
    SENSITIVE_AGY_HOST_ENV_RE.test(upper) ||
    CLOUD_HOST_CREDENTIAL_ENV_KEYS.has(upper)
  );
}

export function isOneShotNativeActor(actor: Pick<ActorRecord, 'id' | 'kind'>): boolean {
  return actor.id === RELEASE_CANARY_ACTOR_ID;
}

export function resolvePersistentHomeRootDir(
  dbPath?: string,
  engine?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const normEng = engine?.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'agy';
  const baseDir = dbPath ? path.dirname(path.resolve(dbPath)) : resolveDefaultLocalDataDir({ env });
  if (normEng === 'agy') {
    const configured = env.LEAF_AGY_HOMES_DIR?.trim();
    if (configured) return path.resolve(configured);
    return path.join(baseDir, 'agy-homes');
  }
  return path.join(baseDir, 'harness-homes', normEng);
}

export function resolveRunnerToolCacheDir(opts: {
  baseEnv?: NodeJS.ProcessEnv;
  dbPath?: string;
}): string | null {
  const configured = opts.baseEnv?.LEAF_RUNNER_CACHE_DIR?.trim();
  if (configured) return path.resolve(configured);
  const dbPath = opts.dbPath?.trim();
  if (dbPath) {
    return path.join(path.dirname(path.resolve(dbPath)), 'tool-cache');
  }
  return null;
}

function ensureCacheDirSync(dirPath: string, enforcePrivateMode: boolean): string | null {
  try {
    fs.mkdirSync(dirPath, { recursive: true, ...(enforcePrivateMode ? { mode: 0o700 } : {}) });
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (enforcePrivateMode) {
      const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (myUid !== null && st.uid !== myUid) return null;
      try {
        fs.chmodSync(dirPath, 0o700);
      } catch {
        // Best-effort on platforms without POSIX chmod.
      }
    }
    try {
      return fs.realpathSync(dirPath);
    } catch {
      return dirPath;
    }
  } catch {
    return null;
  }
}

const COORDINATOR_TOOL_CACHE_VARS: ReadonlyArray<readonly [string, string]> = [
  ['XDG_CACHE_HOME', 'xdg'],
  ['NPM_CONFIG_CACHE', 'npm'],
  ['PIP_CACHE_DIR', 'pip'],
  ['UV_CACHE_DIR', 'uv'],
  ['GOCACHE', 'gocache'],
];

function applyCoordinatorToolCacheEnv(
  out: NodeJS.ProcessEnv,
  baseEnv: NodeJS.ProcessEnv,
  dbPath?: string,
): void {
  const isOperatorConfigured = Boolean(baseEnv.LEAF_RUNNER_CACHE_DIR?.trim());
  // Inherit the operator's normal tool caches. Leaf must not silently create a
  // second unbounded cache tree beside state.db for every local turn. An
  // explicit LEAF_RUNNER_CACHE_DIR remains available for installations that
  // intentionally want isolated caches.
  if (!isOperatorConfigured) return;
  const cacheRoot = resolveRunnerToolCacheDir({ baseEnv, dbPath });
  if (!cacheRoot) return;
  // Only force `0700` on Leaf-created default `<dbDir>/tool-cache`; do NOT force-chmod
  // an operator-configured `LEAF_RUNNER_CACHE_DIR` on every turn.
  const enforcePrivateMode = !isOperatorConfigured;
  const realRoot = ensureCacheDirSync(cacheRoot, enforcePrivateMode);
  if (!realRoot) return;
  for (const [envKey, subDir] of COORDINATOR_TOOL_CACHE_VARS) {
    const explicit = readEnvVar(baseEnv, envKey)?.trim();
    if (explicit) {
      out[envKey] = explicit;
      continue;
    }
    const targetDir = ensureCacheDirSync(path.join(realRoot, subDir), enforcePrivateMode);
    if (targetDir) {
      out[envKey] = targetDir;
    }
  }
}

interface PreparedActorSeededHome {
  readonly handle: SeededHomeHandle;
  readonly credentialSnapshots?: {
    readonly actor: Map<string, CredentialFileSnapshot>;
    readonly seed: Map<string, CredentialFileSnapshot>;
  };
}

async function prepareActorSeededHome(opts: {
  seedHomeDir: string;
  slotId: string;
  actorId: string;
  ephemeral?: boolean;
  trackActiveLease?: boolean;
  dbPath?: string;
  engine?: string;
  baseEnv?: NodeJS.ProcessEnv;
  credentialSyncPaths?: readonly string[];
  requireSeedCredentials?: boolean;
}): Promise<PreparedActorSeededHome> {
  const resolvedSeedDir = path.resolve(opts.seedHomeDir);
  const lockBase = resolveSlotCredentialLockBase({
    dbPath: opts.dbPath,
    env: opts.baseEnv,
    seedHomeDir: resolvedSeedDir,
  });

  return withSlotCredentialLock(lockBase, opts.slotId, async () => {
    const canonicalEngine = parseCanonicalCliDriverName(opts.engine) ?? opts.engine?.trim().toLowerCase();
    const hasCodexApiKey = Boolean(opts.baseEnv?.OPENAI_API_KEY?.trim() || opts.baseEnv?.CODEX_API_KEY?.trim());
    const codexSubdirExists =
      canonicalEngine === 'codex' &&
      !hasCodexApiKey &&
      (() => {
        try {
          return fs.statSync(path.join(resolvedSeedDir, '.codex')).isDirectory();
        } catch (err) {
          const code = getErrnoCode(err);
          return code !== 'ENOENT' && code !== 'ENOTDIR';
        }
      })();
    const requirePresent = Boolean(opts.requireSeedCredentials || codexSubdirExists);
    const preflight = preflightSeedCredentials({
      seedHomeDir: resolvedSeedDir,
      agentType: opts.engine,
      credentialSyncPaths: opts.credentialSyncPaths,
      env: opts.baseEnv,
      requireAtLeastOnePresent: requirePresent,
    });
    if (!preflight.ok) {
      throw new SeedCredentialPreflightError(preflight);
    }

    const persistentRootDir = resolvePersistentHomeRootDir(opts.dbPath, opts.engine);
    if (!opts.ephemeral) {
      const existingActorDir = resolvePersistentHomePath({
        persistentRootDir,
        slotId: opts.slotId,
        actorId: opts.actorId,
      }).homeDir;
      try {
        if (fs.existsSync(existingActorDir) && fs.existsSync(resolvedSeedDir)) {
          writebackSlotCredentialsFromActorHome(existingActorDir, resolvedSeedDir, {
            requireNewerTimestamp: true,
            credentialSyncPaths: opts.credentialSyncPaths,
            agentType: opts.engine,
            env: opts.baseEnv,
          });
        }
      } catch {
        // Best-effort pre-seed writeback; never block startup on writeback errors.
      }
    }

    const avoidDevShm = (opts.engine ?? '').trim().toLowerCase().includes('codex');
    const handle = opts.ephemeral
      ? await prepareSeededHome({
          mode: 'ephemeral',
          ephemeralRootDir: resolveEphemeralHomeRoot(opts.baseEnv, { avoidDevShm }),
          ephemeralPrefix: `leaf-oneshot-p${process.pid}-${sanitizeHomeSegment(opts.actorId, 'actor').slice(0, 24)}-`,
          actorId: opts.actorId,
          seedHomeDir: opts.seedHomeDir,
          seedSkipFilePatterns: [/^last_conversations\.json$/i],
          baseEnv: opts.baseEnv,
        })
      : await prepareSeededHome({
          mode: 'persistent',
          persistentRootDir,
          slotId: opts.slotId,
          actorId: opts.actorId,
          seedHomeDir: opts.seedHomeDir,
          seedSkipFilePatterns: [/^last_conversations\.json$/i],
          refreshSeedCredentials: true,
          baseEnv: opts.baseEnv,
          trackActiveLease: opts.trackActiveLease === true,
        });

    try {
      if (opts.ephemeral) {
        try {
          fs.writeFileSync(
            path.join(handle.homeDir, '.leaf-oneshot-owner.json'),
            JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
            { mode: 0o600 },
          );
        } catch {
          // Best-effort owner metadata; PID is also embedded in the dirname.
        }
      }
      let seedIsDir = false;
      try {
        seedIsDir = fs.statSync(resolvedSeedDir).isDirectory();
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      if (seedIsDir) {
        syncSlotCredentialsToActorHome(resolvedSeedDir, handle.homeDir, {
          credentialSyncPaths: opts.credentialSyncPaths,
          agentType: opts.engine,
          requirePresent,
          env: opts.baseEnv,
        });
      }
      const credOpts = {
        credentialSyncPaths: opts.credentialSyncPaths,
        agentType: opts.engine,
        env: opts.baseEnv,
      };
      const credentialSnapshots = seedIsDir
        ? {
            actor: snapshotSlotCredentialFiles(handle.homeDir, credOpts),
            seed: snapshotSlotCredentialFiles(resolvedSeedDir, credOpts),
          }
        : undefined;
      return {
        handle,
        ...(credentialSnapshots ? { credentialSnapshots } : {}),
      };
    } catch (err) {
      await handle.cleanup().catch(() => {});
      throw err;
    }
  });
}

export async function ensurePersistentActorHome(opts: {
  seedHomeDir: string;
  slotId: string;
  actorId: string;
  dbPath?: string;
  engine?: string;
  baseEnv?: NodeJS.ProcessEnv;
  credentialSyncPaths?: readonly string[];
  requireSeedCredentials?: boolean;
}): Promise<string> {
  const prepared = await prepareActorSeededHome({ ...opts, ephemeral: false, trackActiveLease: false });
  return prepared.handle.homeDir;
}

export const DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS = 2 * 60 * 1000;

export function parseRootTokenExpiresAtMs(token: string | undefined | null): number | null {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('.');
  const rawExp =
    parts.length === 5 && parts[0] === 'v1'
      ? parts[2]
      : parts.length === 6 && parts[0] === 'v2'
        ? parts[3]
        : null;
  if (!rawExp || !/^\d+$/.test(rawExp)) return null;
  const parsed = Number.parseInt(rawExp, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function isAuthorizedForRootToken(
  actorId: string,
  actorKind: string | null | undefined,
  baseEnv: NodeJS.ProcessEnv,
): boolean {
  const rootTokenSecret = baseEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || '';
  if (!rootTokenSecret) return false;
  const trimmedActorId = typeof actorId === 'string' ? actorId.trim() : '';
  if (!trimmedActorId || trimmedActorId.includes('.')) return false;
  return typeof actorKind === 'string' && actorKind.trim().toLowerCase() === 'root';
}

export function isTurnAlreadyActiveFailure(opts: {
  code?: string | null;
  text?: string | null;
  stderr?: string | null;
}): boolean {
  if (opts.code?.trim().toLowerCase() === 'busy') return true;
  const combined = [opts.text ?? '', opts.stderr ?? ''].join('\n');
  return /\bturn\s+is\s+already\s+active\b/i.test(combined);
}

function maybeMintTurnRootToken(actor: ActorRecord, baseEnv: NodeJS.ProcessEnv): string | undefined {
  const rootTokenSecret = baseEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || '';
  if (!rootTokenSecret || !isAuthorizedForRootToken(actor.id, actor.kind, baseEnv)) return undefined;
  return mintRootToken(actor.id, rootTokenSecret, { actorKind: actor.kind });
}

export interface BuildAgyChildEnvOptions {
  baseEnv: NodeJS.ProcessEnv;
  actor: ActorRecord;
  client: BoundaryClient;
  store: ReadOnlyLocalStore;
  tracesDir: string;
  cwd: string;
  turnId: string;
  leaseEpoch?: number;
  runtime: LocalRuntimeConfig | null;
  dbPath?: string;
  engine?: string;
}

export interface PrepareAgyChildEnvOptions extends BuildAgyChildEnvOptions {
  sandboxed?: boolean;
  /** Acquire an out-of-HOME active-turn lease on persistent homes (default true). */
  trackActiveLease?: boolean;
  /** Route one-shot native actors (`__leaf_release_canary__`) to ephemeral homes (default true). */
  ephemeralOneShot?: boolean;
}

export interface PreparedAgyChildEnv {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string | null;
  readonly agyProfileDir?: string;
  readonly homeMode: 'persistent' | 'ephemeral' | 'inherit';
  readonly cleanup: () => Promise<void>;
  /** Acquires an independent persistent-home lease (e.g. for a retained warm CLI process). */
  readonly acquireAdditionalLease?: () => Promise<(() => Promise<void>) | null>;
  /** Pre-turn credential snapshots for safe refresh-token writeback on turn completion. */
  readonly credentialSnapshots?: {
    readonly actor: Map<string, CredentialFileSnapshot>;
    readonly seed: Map<string, CredentialFileSnapshot>;
  };
}

export async function prepareAgyChildEnv(
  opts: PrepareAgyChildEnvOptions,
): Promise<PreparedAgyChildEnv> {
  // A desktop/local user launches the CLI from their login shell, so retain the
  // user's own provider keys and cloud routing variables when there is no pool
  // seed or strict sandbox. Managed/server runtimes and seeded pools remain scrubbed.
  const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(opts.baseEnv, {
    sandboxed: opts.sandboxed === true,
    isolated: Boolean(opts.runtime?.seedHomeDir),
  });
  let out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(opts.baseEnv)) {
    if (
      v === undefined ||
      isSensitiveHostDaemonEnvKey(k, { preserveAmbientProviderKeys }) ||
      (!preserveAmbientProviderKeys && isLocalCliProviderEnvKey(k))
    ) continue;
    out[k] = v;
  }
  // Never inherit an outer process's scoped proxy sockets into a new native child env;
  // executeNativeMode / runDirectHarnessAttempt starts a dedicated actor+lease RunnerCtxProxy.
  delete out.LEAF_CTX_PROXY_SOCK;
  delete out.LEAF_BG_PROXY_SOCK;
  if (opts.client.socketPath) out.LEAF_KERNEL_SOCK = opts.client.socketPath;
  if (opts.store.dbPath) out.LEAF_STATE_DB = opts.store.dbPath;
  if (opts.tracesDir) out.LEAF_TRACES_DIR = opts.tracesDir;
  out.LEAF_ACTOR_ID = opts.actor.id;
  out.LEAF_TURN_ID = opts.turnId;
  if (typeof opts.leaseEpoch === 'number' && Number.isInteger(opts.leaseEpoch) && opts.leaseEpoch > 0) {
    out.LEAF_LEASE_EPOCH = String(opts.leaseEpoch);
  } else {
    delete out.LEAF_LEASE_EPOCH;
  }
  if (opts.actor.projectId) out.LEAF_PROJECT_ID = opts.actor.projectId;
  else delete out.LEAF_PROJECT_ID;
  out.LEAF_WORKTREE_ROOT = opts.cwd;

  delete out.LEAF_ROOT_TOKEN_SECRET;
  delete out.LEAF_KERNEL_AUTH_TOKEN;
  const rootToken = maybeMintTurnRootToken(opts.actor, opts.baseEnv);
  if (rootToken) out.LEAF_ROOT_TOKEN = rootToken;
  else delete out.LEAF_ROOT_TOKEN;

  if (opts.runtime?.upstreamProxyUrl) {
    const proxy = opts.runtime.upstreamProxyUrl;
    out.HTTP_PROXY = out.HTTPS_PROXY = out.ALL_PROXY = proxy;
    out.http_proxy = out.https_proxy = out.all_proxy = proxy;
    out.NO_PROXY = out.no_proxy = '127.0.0.1,localhost';
  }

  let seededHandle: SeededHomeHandle | null = null;
  let credentialSnapshots: PreparedAgyChildEnv['credentialSnapshots'];
  let acquireAdditionalLease: (() => Promise<(() => Promise<void>) | null>) | undefined;
  const effectiveDbPath = opts.dbPath ?? opts.store.dbPath;
  Object.assign(out, resolveAttachmentEnv(effectiveDbPath, opts.baseEnv));
  const isAgy = parseCanonicalCliDriverName(opts.engine ?? 'agy') === 'agy';
  const useEphemeral = (opts.ephemeralOneShot ?? true) && isOneShotNativeActor(opts.actor);
  const localHome = isAgy && !opts.runtime?.seedHomeDir
    ? localAgyHomeIsolation({
        env: opts.baseEnv, dbPath: effectiveDbPath, actorId: opts.actor.id,
        runtimeId: opts.runtime?.id, ephemeral: useEphemeral, sandboxed: opts.sandboxed,
      })
    : undefined;
  if (localHome) {
    seededHandle = await prepareSeededHome({
      ...localHome, baseEnv: out, trackActiveLease: opts.trackActiveLease ?? true,
    });
  } else if (opts.runtime?.seedHomeDir) {
    const preparedSeed = await prepareActorSeededHome({
      seedHomeDir: opts.runtime.seedHomeDir,
      slotId: opts.runtime.id,
      actorId: opts.actor.id,
      ephemeral: useEphemeral,
      trackActiveLease: !useEphemeral && (opts.trackActiveLease ?? true),
      dbPath: effectiveDbPath,
      engine: opts.engine,
      baseEnv: out,
      credentialSyncPaths: opts.runtime.credentialSyncPaths,
    });
    seededHandle = preparedSeed.handle;
    credentialSnapshots = preparedSeed.credentialSnapshots;
  }
  if (seededHandle?.mode === 'persistent' && (opts.trackActiveLease ?? true)) {
    const persistentRootDir = localHome?.persistentRootDir ?? resolvePersistentHomeRootDir(effectiveDbPath, opts.engine);
    const pathInfo = resolvePersistentHomePath({
      persistentRootDir,
      slotId: localHome?.slotId ?? opts.runtime?.id,
      actorId: opts.actor.id,
    });
    acquireAdditionalLease = async () => {
      const leasePath = await withPersistentHomeRootLock(persistentRootDir, async () => {
        const realRoot = fs.realpathSync(persistentRootDir);
        return await acquirePersistentHomeLease(realRoot, pathInfo.slotSeg, pathInfo.actorSeg);
      });
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await releasePersistentHomeLease(leasePath).catch(() => {});
      };
    };
  }
  if (localHome && seededHandle) {
    // Prepared from the scrubbed turn environment above, including the trusted host paths.
    out = seededHandle.env;
  } else if (seededHandle) {
    if (isAgy) applyAgyHomeEnv(out, seededHandle.homeDir);
    else out.HOME = seededHandle.homeDir;
    out.CODEX_HOME = path.join(seededHandle.homeDir, '.codex');
    if (parseCanonicalCliDriverName(opts.engine) === 'codex') {
      ensureProviderConfigDirBestEffort(out.CODEX_HOME);
    }
    out.CLAUDE_CONFIG_DIR = path.join(seededHandle.homeDir, '.claude');
    out.KIMI_CODE_HOME = path.join(seededHandle.homeDir, '.kimi-code');
    delete out.OAR_PI_AGENT_DIR;
    out.PI_CODING_AGENT_DIR = path.join(seededHandle.homeDir, '.pi', 'agent');
    out.OPENCODE_CONFIG_DIR = path.join(seededHandle.homeDir, '.config', 'opencode');
    for (const [k, v] of Object.entries(seededHandle.env)) {
      if (v !== undefined && (k.startsWith('XDG_') || k === 'USERPROFILE')) {
        out[k] = v;
      }
    }
  }

  applyCoordinatorToolCacheEnv(out, opts.baseEnv, effectiveDbPath);
  applyHeadlessPagerEnvInPlace(out);

  return {
    env: out,
    homeDir: seededHandle?.homeDir ?? null,
    agyProfileDir: seededHandle?.agyProfileDir,
    homeMode: seededHandle ? seededHandle.mode : 'inherit',
    cleanup: async () => {
      if (seededHandle) {
        await seededHandle.cleanup();
      }
    },
    ...(acquireAdditionalLease ? { acquireAdditionalLease } : {}),
    ...(credentialSnapshots ? { credentialSnapshots } : {}),
  };
}

export async function buildAgyChildEnv(opts: BuildAgyChildEnvOptions): Promise<NodeJS.ProcessEnv> {
  const prepared = await prepareAgyChildEnv({
    ...opts,
    trackActiveLease: false,
    ephemeralOneShot: false,
  });
  return prepared.env;
}

interface RecoveredInboxWorktreeMeta {
  readonly worktreePath: string | null;
  readonly baseRepo: string | null;
  readonly branch: string | null;
  readonly writeScope?: string[];
}

const AUTHORITATIVE_PROVISIONING_INBOX_KINDS = new Set(['delegate', 'goal']);
const MAX_RECOVERED_WORKTREE_CACHE_ENTRIES = 2048;

const recoveredWorktreeMetaCache = new WeakMap<object, Map<string, RecoveredInboxWorktreeMeta>>();

function isWorkerSender(
  senderId: string,
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): boolean {
  if (!senderId) return false;
  const db = store?.db;
  if (db && typeof db.prepare === 'function') {
    try {
      const row = db
        .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
        .get(senderId) as { kind?: string } | undefined;
      if (typeof row?.kind === 'string') {
        const normKind = row.kind.trim().toLowerCase();
        return normKind !== 'root';
      }
    } catch {
      // Fall through to naming guard if DB probe fails
    }
  }
  const lower = senderId.toLowerCase();
  return lower.startsWith('del-') || lower.startsWith('dream-');
}

function isAuthoritativeProvisioningInboxItem(
  item: Pick<InboxRecord, 'kind' | 'senderId'>,
  actorId: string,
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): boolean {
  const kind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
  const senderId = typeof item.senderId === 'string' ? item.senderId.trim() : '';
  if (!AUTHORITATIVE_PROVISIONING_INBOX_KINDS.has(kind)) return false;
  if (senderId === actorId) return false;
  if (isWorkerSender(senderId, store)) return false;
  return true;
}

function parseWriteScopeField(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  }
  if (typeof v === 'string' && v.trim()) {
    return [v.trim()];
  }
  return undefined;
}

function cacheRecoveredWorktreeMeta(
  db: object,
  actorId: string,
  meta: RecoveredInboxWorktreeMeta,
): void {
  let perDb = recoveredWorktreeMetaCache.get(db);
  if (!perDb) {
    perDb = new Map();
    recoveredWorktreeMetaCache.set(db, perDb);
  }
  if (perDb.has(actorId)) {
    perDb.delete(actorId);
  } else if (perDb.size >= MAX_RECOVERED_WORKTREE_CACHE_ENTRIES) {
    const oldestKey = perDb.keys().next().value;
    if (oldestKey !== undefined) perDb.delete(oldestKey);
  }
  perDb.set(actorId, meta);
}

export function recoverInitialWorktreeMetaFromStore(
  actorId: string,
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): RecoveredInboxWorktreeMeta | null {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function') return null;
  const perDb = recoveredWorktreeMetaCache.get(db);
  if (perDb?.has(actorId)) {
    const hit = perDb.get(actorId)!;
    // Refresh recency for bounded LRU eviction
    perDb.delete(actorId);
    perDb.set(actorId, hit);
    return hit;
  }
  try {
    const rows = db
      .prepare(
        `SELECT sender_id, payload FROM inbox
         WHERE target_actor_id = ?
           AND LOWER(kind) IN ('delegate', 'goal')
           AND (sender_id IS NULL OR sender_id != ?)
           AND NOT EXISTS (
             SELECT 1 FROM actors sa
             WHERE sa.id = inbox.sender_id AND LOWER(sa.kind) != 'root'
           )
           AND (
             payload LIKE '%"worktree"%'
             OR payload LIKE '%"worktreePath"%'
             OR payload LIKE '%"worktreeRoot"%'
             OR payload LIKE '%"writeScope"%'
           )
         ORDER BY seq ASC
         LIMIT 20`,
      )
      .all(actorId, actorId) as Array<{ sender_id?: string | null; payload?: string }>;
    for (const row of rows) {
      const rowSender = typeof row?.sender_id === 'string' ? row.sender_id.trim() : '';
      if (rowSender && (rowSender.toLowerCase().startsWith('del-') || rowSender.toLowerCase().startsWith('dream-'))) {
        continue;
      }
      if (typeof row?.payload !== 'string') continue;
      const parsed = asObj(safeParseJson(row.payload));
      if (!parsed) continue;
      const wtObj = asObj(parsed.worktree);
      const worktreePath =
        nonEmpty(wtObj?.worktreePath) ??
        nonEmpty(wtObj?.worktreeRoot) ??
        nonEmpty(parsed.worktreePath) ??
        nonEmpty(parsed.worktreeRoot);
      const baseRepo = nonEmpty(wtObj?.baseRepo) ?? nonEmpty(parsed.baseRepo);
      const branch = nonEmpty(wtObj?.branch) ?? nonEmpty(parsed.branch);
      const writeScope = parseWriteScopeField(wtObj?.writeScope) ?? parseWriteScopeField(parsed.writeScope);
      if (wtObj || worktreePath || writeScope !== undefined) {
        const meta: RecoveredInboxWorktreeMeta = {
          worktreePath,
          baseRepo,
          branch,
          ...(writeScope !== undefined ? { writeScope } : {}),
        };
        cacheRecoveredWorktreeMeta(db, actorId, meta);
        return meta;
      }
    }
  } catch {
    // Best-effort recovery from ReadOnlyLocalStore; fail closed to caller defaults on DB error.
  }
  return null;
}

export function canonicalizeDirectoryPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export type DirectoryPathCheckResult =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly path: string;
      readonly kind: 'missing' | 'not_directory' | 'stat_error';
      readonly code?: string;
      readonly message: string;
    };

export function inspectDirectoryPath(dirPath: string | null | undefined): DirectoryPathCheckResult {
  if (!dirPath || !dirPath.trim()) {
    return { ok: false, path: String(dirPath ?? ''), kind: 'missing', message: 'empty path' };
  }
  const resolved = path.resolve(dirPath.trim());
  try {
    if (fs.statSync(resolved).isDirectory()) {
      return { ok: true, path: resolved };
    }
    return { ok: false, path: resolved, kind: 'not_directory', message: 'not a directory' };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const kind = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'stat_error';
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      path: resolved,
      kind,
      ...(code ? { code } : {}),
      message,
    };
  }
}

export function resolveDelegateWorktreePaths(
  actor: ActorRecord,
  peekedInbox: readonly InboxRecord[],
  store?: Pick<ReadOnlyLocalStore, 'db'> | null,
): {
  worktreeRoot: string;
  delegateCwd: string;
  writeScope?: string[];
  baseRepo?: string;
  branch?: string;
  reboundFromMissingWorktree?: boolean;
} {
  // 0. Authoritative Kernel workspace binding (`actors.workspace_json`) takes precedence
  //    over legacy inbox scraping so worktree isolation and narrow writeScopes are strictly enforced.
  //    Never silently fall back to `authoritativeWs.repo` when `wtRoot` is missing or unreadable.
  const authoritativeWs = actor.workspace ?? null;
  if (authoritativeWs) {
    if (authoritativeWs.kind === 'worktree') {
      const wtRoot = path.resolve(authoritativeWs.root);
      const rawActorWorkDir = nonEmpty(actor.workDir);
      let delegateCwd = wtRoot;
      if (rawActorWorkDir) {
        const resolvedWorkDir = path.resolve(rawActorWorkDir);
        const canonWorkDir = canonicalizeDirectoryPath(resolvedWorkDir);
        const canonWtRoot = canonicalizeDirectoryPath(wtRoot);
        if (isPathWithinOrEqual(resolvedWorkDir, wtRoot) && isPathWithinOrEqual(canonWorkDir, canonWtRoot)) {
          delegateCwd = resolvedWorkDir;
        }
      }
      return {
        worktreeRoot: wtRoot,
        delegateCwd,
        writeScope: [...authoritativeWs.writeScope],
        baseRepo: authoritativeWs.repo,
        branch: authoritativeWs.branch,
      };
    }
    if (authoritativeWs.kind === 'dir') {
      const dirRoot = path.resolve(authoritativeWs.root);
      return {
        worktreeRoot: dirRoot,
        delegateCwd: dirRoot,
        ...(authoritativeWs.writeScope !== undefined
          ? { writeScope: [...authoritativeWs.writeScope] }
          : {}),
      };
    }
    if (authoritativeWs.kind === 'none') {
      const fallback = path.resolve(nonEmpty(actor.workDir) ?? process.cwd());
      return {
        worktreeRoot: fallback,
        delegateCwd: fallback,
      };
    }
  }

  const actorMeta = (actor as ActorRecord & { meta?: Record<string, unknown> }).meta;
  const metaWtObj = asObj(actorMeta?.worktree);
  const metaWorktree =
    nonEmpty(metaWtObj?.worktreePath) ??
    nonEmpty(metaWtObj?.worktreeRoot) ??
    nonEmpty(actorMeta?.worktreePath) ??
    nonEmpty(actorMeta?.worktreeRoot);
  const metaBaseRepo = nonEmpty(metaWtObj?.baseRepo) ?? nonEmpty(actorMeta?.baseRepo);
  const metaBranch = nonEmpty(metaWtObj?.branch) ?? nonEmpty(actorMeta?.branch);
  const metaWriteScope = parseWriteScopeField(metaWtObj?.writeScope) ?? parseWriteScopeField(actorMeta?.writeScope);

  // Only accept provisioning metadata from authoritative Turn-1 spawn/goal items sent by another actor;
  // never allow regular `message` turns or worker self-posted inbox rows to widen or override scope.
  let inboxWorktree: string | null = null;
  let inboxBaseRepo: string | null = null;
  let inboxBranch: string | null = null;
  let inboxWorkDir: string | null = null;
  let inboxWriteScope: string[] | undefined;
  for (const item of peekedInbox) {
    if (!isAuthoritativeProvisioningInboxItem(item, actor.id, store)) continue;
    const wtObj = asObj(item.payload.worktree);
    const wt =
      nonEmpty(wtObj?.worktreePath) ??
      nonEmpty(wtObj?.worktreeRoot) ??
      nonEmpty(item.payload.worktreePath) ??
      nonEmpty(item.payload.worktreeRoot);
    if (wt && !inboxWorktree) inboxWorktree = wt;
    const br = nonEmpty(wtObj?.baseRepo) ?? nonEmpty(item.payload.baseRepo);
    if (br && !inboxBaseRepo) inboxBaseRepo = br;
    const bn = nonEmpty(wtObj?.branch) ?? nonEmpty(item.payload.branch);
    if (bn && !inboxBranch) inboxBranch = bn;
    const ws = parseWriteScopeField(wtObj?.writeScope) ?? parseWriteScopeField(item.payload.writeScope);
    if (ws !== undefined && inboxWriteScope === undefined) inboxWriteScope = ws;
    const wd = nonEmpty(item.payload.workDir);
    if (wd && !inboxWorkDir) inboxWorkDir = wd;
  }

  // Always consult initial Turn-1 authoritative provisioning from ReadOnlyLocalStore when available
  // so Turn-2+ turns cannot silently widen or override the initial `--worktree "glob"` `writeScope`.
  const recovered =
    metaWriteScope === undefined || metaWorktree === null
      ? recoverInitialWorktreeMetaFromStore(actor.id, store)
      : null;

  const actorWorkDir = nonEmpty(actor.workDir);
  const baseRepo = metaBaseRepo ?? recovered?.baseRepo ?? inboxBaseRepo ?? undefined;
  const branch = metaBranch ?? recovered?.branch ?? inboxBranch ?? undefined;

  // Never silently fall back from a missing or unreadable worktree to `baseRepo`.
  // Only honor an explicit distinct `actor.workDir` override (not pointing inside/to `baseRepo`)
  // when historical `recovered.worktreePath` is genuinely ENOENT (never on transient stat errors).
  let isolatedWorktree = metaWorktree ?? recovered?.worktreePath ?? inboxWorktree ?? actorWorkDir;
  if (!metaWorktree && !inboxWorktree && recovered?.worktreePath) {
    const recoveredCheck = inspectDirectoryPath(recovered.worktreePath);
    if (!recoveredCheck.ok && recoveredCheck.kind === 'missing' && actorWorkDir && inspectDirectoryPath(actorWorkDir).ok) {
      const canonActorDir = canonicalizeDirectoryPath(actorWorkDir);
      const canonRecovered = canonicalizeDirectoryPath(recovered.worktreePath);
      const canonBase = baseRepo ? canonicalizeDirectoryPath(baseRepo) : null;
      const pointsIntoBase =
        canonBase !== null &&
        (canonActorDir === canonBase || isContainedRelativePath(path.relative(canonBase, canonActorDir)));
      if (canonActorDir !== canonRecovered && !pointsIntoBase) {
        isolatedWorktree = canonActorDir;
      }
    }
  }

  const writeScope = metaWriteScope ?? recovered?.writeScope ?? inboxWriteScope;
  const wtMetaFields = {
    ...(baseRepo ? { baseRepo } : {}),
    ...(branch ? { branch } : {}),
  };
  if (isolatedWorktree) {
    const worktreeRoot = path.resolve(isolatedWorktree);
    const rel = inboxWorkDir ? path.relative(worktreeRoot, path.resolve(inboxWorkDir)) : null;
    const inside = rel !== null && (rel === '' || isContainedRelativePath(rel));
    return {
      worktreeRoot,
      delegateCwd: inside ? path.resolve(inboxWorkDir!) : worktreeRoot,
      ...(writeScope !== undefined ? { writeScope } : {}),
      ...wtMetaFields,
    };
  }
  const fallback = path.resolve(inboxWorkDir ?? process.cwd());
  return {
    worktreeRoot: fallback,
    delegateCwd: fallback,
    ...(writeScope !== undefined ? { writeScope } : {}),
    ...wtMetaFields,
  };
}

export function buildDelegateRuntimeEnv(
  params: {
    actor: ActorRecord;
    client: BoundaryClient;
    store: ReadOnlyLocalStore;
    tracesDir: string;
    turnId: string;
    leaseEpoch?: number;
    runtimeEnv?: Record<string, string>;
    dbPath?: string;
  },
  worktreeRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  const resolvedPath = readPathEnv(env, platform);
  if (resolvedPath) out.PATH = resolvedPath;
  for (const k of ['TMPDIR', 'LEAF_DATA_DIR', 'LEAF_PROCESS_MODEL', 'LEAF_BUILD_ID', 'LEAF_CODEX_DISABLE_WORKSPACE_NETWORK'] as const) {
    const val = readEnvVar(env, k, platform);
    if (val) out[k] = val;
  }
  if (params.actor.kind === 'root' && env.LEAF_GATEWAY_PORT) out.LEAF_GATEWAY_PORT = env.LEAF_GATEWAY_PORT;
  if (params.runtimeEnv) {
    const runtimePath = platform === 'win32' ? readPathEnv(params.runtimeEnv, 'win32') : '';
    for (const [k, v] of Object.entries(params.runtimeEnv)) {
      if (typeof v !== 'string') continue;
      if (isAlwaysStrippedNestedEnvKey(k) || isAlwaysStrippedHostSecretKey(k)) continue;
      if (platform === 'win32' && /^path$/i.test(k)) continue;
      out[k] = v;
    }
    if (platform === 'win32' && runtimePath) {
      out.PATH = runtimePath;
    }
  }
  if (!out.LEAF_KERNEL_SOCK && params.client.socketPath) out.LEAF_KERNEL_SOCK = params.client.socketPath;
  if (!out.LEAF_STATE_DB && params.store.dbPath) out.LEAF_STATE_DB = params.store.dbPath;
  Object.assign(out, resolveAttachmentEnv(params.dbPath ?? params.store.dbPath, env));
  if (!out.LEAF_TRACES_DIR && params.tracesDir) out.LEAF_TRACES_DIR = params.tracesDir;
  out.LEAF_ACTOR_ID = params.actor.id;
  out.LEAF_TURN_ID = params.turnId;
  if (
    typeof params.leaseEpoch === 'number' &&
    Number.isInteger(params.leaseEpoch) &&
    params.leaseEpoch > 0
  ) {
    out.LEAF_LEASE_EPOCH = String(params.leaseEpoch);
  }
  if (params.actor.projectId) out.LEAF_PROJECT_ID = params.actor.projectId;
  out.LEAF_WORKTREE_ROOT = worktreeRoot;
  applyHeadlessPagerEnvInPlace(out);
  return out;
}

export function normalizeExecutor(exec?: AnyDelegateExecutor): DelegateExecutor | null {
  if (!exec) return null;
  if ('runDelegate' in exec && typeof exec.runDelegate === 'function') return exec;
  if ('delegateRun' in exec && typeof exec.delegateRun === 'function') {
    return {
      runDelegate: (req, onEvent, signal) => exec.delegateRun(req, onEvent, signal),
      ...(typeof exec.delegateSteer === 'function'
        ? { steerDelegate: (params) => exec.delegateSteer!(params) }
        : {}),
      ...(typeof exec.resolveDelegatePlan === 'function'
        ? { resolveDelegatePlan: (params) => exec.resolveDelegatePlan!(params) }
        : {}),
      cancelDelegate: exec.delegateCancel ? (id, reason) => exec.delegateCancel!(id, reason) : undefined,
      ...(typeof exec.commitDelegateSessionWatermark === 'function'
        ? { commitDelegateSessionWatermark: (params) => exec.commitDelegateSessionWatermark!(params) }
        : {}),
      ...(typeof exec.evictStaleDelegateSession === 'function'
        ? { evictStaleDelegateSession: (params) => exec.evictStaleDelegateSession!(params) }
        : {}),
    };
  }
  return null;
}

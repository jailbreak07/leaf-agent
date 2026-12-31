// Host daemon env scrubbing, tool-cache env wiring, turn-scoped root token
// minting/parsing, and delegate runtime env & executor normalization.

import fs from 'node:fs';
import path from 'node:path';
import {
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
} from '../../../harness/src/index.ts';
import { mintRootToken } from '../../../kernel/src/protocol/root-policy.ts';
import {
  CLOUD_HOST_CREDENTIAL_ENV_KEYS,
  applyHeadlessPagerEnvInPlace,
  isLocalCliProviderEnvKey,
  readEnvVar,
  readPathEnv,
  RELEASE_CANARY_ACTOR_ID,
  resolveDefaultLocalDataDir,
} from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import type { AnyDelegateExecutor, DelegateExecutor } from '../harness-turn-helpers.ts';
import { resolveAttachmentEnv } from '../inbox-attachments.ts';
import type { ActorRecord, ReadOnlyLocalStore } from '../store-ro.ts';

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

export function applyCoordinatorToolCacheEnv(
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

export function maybeMintTurnRootToken(actor: ActorRecord, baseEnv: NodeJS.ProcessEnv): string | undefined {
  const rootTokenSecret = baseEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || '';
  if (!rootTokenSecret || !isAuthorizedForRootToken(actor.id, actor.kind, baseEnv)) return undefined;
  return mintRootToken(actor.id, rootTokenSecret, { actorKind: actor.kind });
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

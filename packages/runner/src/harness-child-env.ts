// Host daemon env scrubbing, persistent actor HOME credential seeding,
// turn-scoped root token minting, and delegate worktree/runtime env construction.

import fs from 'node:fs';
import path from 'node:path';
import {
  acquirePersistentHomeLease,
  applyAgyHomeEnv,
  ensureProviderConfigDirBestEffort,
  localAgyHomeIsolation,
  prepareSeededHome,
  releasePersistentHomeLease,
  resolvePersistentHomePath,
  withPersistentHomeRootLock,
  type SeededHomeHandle,
} from '../../harness/src/index.ts';
import {
  allowsLocalAmbientCliEnv,
  applyHeadlessPagerEnvInPlace,
  isLocalCliProviderEnvKey,
  parseCanonicalCliDriverName,
} from '../../platform/src/index.ts';
import type { BoundaryClient } from './boundary-client.ts';
import type { CredentialFileSnapshot } from './credential-lock.ts';
import {
  DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS,
  applyCoordinatorToolCacheEnv,
  buildDelegateRuntimeEnv,
  isAuthorizedForRootToken,
  isOneShotNativeActor,
  isSensitiveHostDaemonEnvKey,
  isTurnAlreadyActiveFailure,
  maybeMintTurnRootToken,
  normalizeExecutor,
  parseRootTokenExpiresAtMs,
  resolvePersistentHomeRootDir,
  resolveRunnerToolCacheDir,
} from './harness-child-env/env-scrubbing.ts';
import {
  ensurePersistentActorHome,
  prepareActorSeededHome,
} from './harness-child-env/seeded-home.ts';
import {
  canonicalizeDirectoryPath,
  inspectDirectoryPath,
  recoverInitialWorktreeMetaFromStore,
  resolveDelegateWorktreePaths,
  type DirectoryPathCheckResult,
} from './harness-child-env/worktree-paths.ts';
import { resolveAttachmentEnv } from './inbox-attachments.ts';
import type { LocalRuntimeConfig } from './local-runtime-env.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';

export {
  DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS,
  buildDelegateRuntimeEnv,
  canonicalizeDirectoryPath,
  ensurePersistentActorHome,
  inspectDirectoryPath,
  isAuthorizedForRootToken,
  isOneShotNativeActor,
  isSensitiveHostDaemonEnvKey,
  isTurnAlreadyActiveFailure,
  normalizeExecutor,
  parseRootTokenExpiresAtMs,
  recoverInitialWorktreeMetaFromStore,
  resolveDelegateWorktreePaths,
  resolvePersistentHomeRootDir,
  resolveRunnerToolCacheDir,
  type DirectoryPathCheckResult,
};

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

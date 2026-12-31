// Runner-owned WorkerCapabilityProxy lifecycle helper.
// Creates a 0660 group-accessible proxy socket inside a 0710 traverse-only directory
// for the unprivileged execd worker group, injects LEAF_CTX_PROXY_SOCK into execd request env,
// and unconditionally strips LEAF_KERNEL_SOCK.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createExecdClient,
  createWorkerCapabilityProxy,
  ensurePrivateProxyDir,
  executePrivilegedBgNotify,
  resolveAllowedKernelOps,
  resolveTrustedPreconfiguredProxySocket,
  type ExecdClient,
  type WorkerCapabilityProxy,
  type WorkerExecutionLease,
  type WorkerProxyBgHandler,
} from '../../execd/src/index.ts';
import { mintRootToken } from '../../kernel/src/protocol/root-policy.ts';
import {
  getPosixSunPathMaxBytes,
  POSIX_FALLBACK_TMP_DIR,
  resolveShortPrivateSocketDir,
} from '../../platform/src/index.ts';
import { isAuthorizedForRootToken } from './harness-child-env.ts';
import { buildConfiguredApiProviderSummary } from './host-turn-runtime-env.ts';

function bestEffortRealpathSync(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // Keep walking up to deepest existing ancestor.
      }
    }
  }
}

export const DEFAULT_WORKER_PROXY_MODE = 0o660;

export interface StartRunnerCtxProxyOptions {
  kernelSockPath: string | null | undefined;
  /** Optional shared IPC auth token for authenticating upstream `leaf-kernel` RPC frames (falls back to `env.LEAF_KERNEL_AUTH_TOKEN`). */
  kernelAuthToken?: string | null;
  actorId: string;
  actorKind?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  baseRuntimeEnv?: Record<string, string>;
  execdClient?: ExecdClient;
  bgHandler?: WorkerProxyBgHandler;
  /** Optional authoritative execution lease stamped onto self-scoped `compact.commit` RPCs. */
  executionLease?: WorkerExecutionLease | null;
  env?: NodeJS.ProcessEnv;
}

export interface StartedRunnerCtxProxy {
  runtimeEnv: Record<string, string>;
  proxy: WorkerCapabilityProxy | null;
  proxySocketPath: string | null;
  /** Per-proxy 256-bit secret token for `execd` `bg.notify` escalation (NEVER placed in `runtimeEnv`). */
  bgNotifyToken: string | null;
  close(): Promise<void>;
}

/**
 * Resolves the target Unix group for runner-owned proxy sockets:
 * 1. Explicit `LEAF_WORKER_GROUP` env var (group name or numeric GID).
 * 2. First supplementary group GID of the current process (when runner runs with a worker supplementary group).
 */
export function resolveWorkerProxyGroup(env: NodeJS.ProcessEnv = process.env): string | number | undefined {
  const explicit = env.LEAF_WORKER_GROUP?.trim();
  if (explicit) return explicit;
  if (typeof process.getgid === 'function' && typeof process.getgroups === 'function') {
    const primaryGid = process.getgid();
    const supplementary = process.getgroups().find((gid) => gid !== primaryGid);
    if (supplementary !== undefined) return supplementary;
  }
  return undefined;
}

/**
 * Starts a scoped WorkerCapabilityProxy inside leaf-runner, exposing a `0660`
 * group-accessible proxy socket inside a `0710` traverse-only directory so unprivileged
 * `leaf-execd` never needs direct access to `kernel.sock` and concurrent workers cannot `ls` sibling sockets.
 */
export async function startRunnerCtxProxy(
  opts: StartRunnerCtxProxyOptions,
): Promise<StartedRunnerCtxProxy> {
  const hostEnv = opts.env ?? process.env;
  const runtimeEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.baseRuntimeEnv ?? {})) {
    if (typeof v === 'string') runtimeEnv[k] = v;
  }
  delete runtimeEnv.LEAF_KERNEL_SOCK;
  delete runtimeEnv.LEAF_KERNEL_AUTH_TOKEN;
  delete runtimeEnv.LEAF_ROOT_TOKEN_SECRET;

  const upstream = opts.kernelSockPath?.trim() || '';
  if (!runtimeEnv.LEAF_API_PROVIDER_SUMMARY?.trim()) {
    const summaryDbPath =
      runtimeEnv.LEAF_STATE_DB?.trim() ||
      hostEnv.LEAF_STATE_DB?.trim() ||
      (upstream ? path.join(path.dirname(upstream), 'state.db') : undefined);
    const apiSummary =
      hostEnv.LEAF_API_PROVIDER_SUMMARY?.trim() ||
      buildConfiguredApiProviderSummary(hostEnv, summaryDbPath);
    if (apiSummary) {
      runtimeEnv.LEAF_API_PROVIDER_SUMMARY = apiSummary;
    }
  }
  const forbiddenPaths: string[] = [];
  if (upstream) forbiddenPaths.push(upstream);
  if (hostEnv.LEAF_KERNEL_SOCK?.trim()) forbiddenPaths.push(hostEnv.LEAF_KERNEL_SOCK.trim());

  const explicitProxyDir = hostEnv.LEAF_CTX_PROXY_DIR?.trim() || undefined;
  const existingProxy = runtimeEnv.LEAF_CTX_PROXY_SOCK?.trim() || '';
  const trustedExistingProxy = existingProxy
    ? resolveTrustedPreconfiguredProxySocket(existingProxy, {
        expectedDir: explicitProxyDir,
        forbiddenPaths,
        env: hostEnv,
      })
    : null;
  if (trustedExistingProxy) {
    runtimeEnv.LEAF_CTX_PROXY_SOCK = trustedExistingProxy;
    return {
      runtimeEnv,
      proxy: null,
      proxySocketPath: trustedExistingProxy,
      bgNotifyToken: null,
      close: async () => {},
    };
  }
  if (existingProxy) {
    delete runtimeEnv.LEAF_CTX_PROXY_SOCK;
  }

  if (!upstream) {
    return {
      runtimeEnv,
      proxy: null,
      proxySocketPath: null,
      bgNotifyToken: null,
      close: async () => {},
    };
  }

  const isWin32 = process.platform === 'win32';
  const socketGroup = isWin32 ? undefined : resolveWorkerProxyGroup(hostEnv);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const maxSunPathBytes = getPosixSunPathMaxBytes();
  const compactBaseBytes = Buffer.byteLength(`cp-${'0'.repeat(32)}.sock`, 'utf8');
  const legacyBaseBytes = Buffer.byteLength(`leaf-ctx-proxy-${process.pid}-${'0'.repeat(32)}.sock`, 'utf8');
  let rawSocketDir: string;
  if (explicitProxyDir) {
    const resolvedExplicitDir = path.resolve(explicitProxyDir);
    const effectiveExplicitBytes = isWin32
      ? Buffer.byteLength(resolvedExplicitDir, 'utf8')
      : Math.max(
          Buffer.byteLength(resolvedExplicitDir, 'utf8'),
          Buffer.byteLength(bestEffortRealpathSync(resolvedExplicitDir), 'utf8'),
        );
    if (effectiveExplicitBytes + 1 + compactBaseBytes <= maxSunPathBytes) {
      rawSocketDir = resolvedExplicitDir;
    } else {
      rawSocketDir = resolveShortPrivateSocketDir({
        tmpDir: POSIX_FALLBACK_TMP_DIR,
        dirPrefix: 'leaf-cp',
        uid,
        suffixBytes: compactBaseBytes,
        reserveSiblingTemp: false,
        maxBytes: maxSunPathBytes,
      }).dir;
    }
  } else {
    const baseTmp = path.resolve(hostEnv.TMPDIR?.trim() || os.tmpdir());
    const legacyDir = path.join(baseTmp, `leaf-ctx-proxy-${uid}`);
    const realLegacyDir = isWin32 ? legacyDir : path.join(bestEffortRealpathSync(baseTmp), `leaf-ctx-proxy-${uid}`);
    const effectiveLegacyBytes = Math.max(
      Buffer.byteLength(legacyDir, 'utf8'),
      Buffer.byteLength(realLegacyDir, 'utf8'),
    );
    if (effectiveLegacyBytes + 1 + legacyBaseBytes <= maxSunPathBytes) {
      rawSocketDir = legacyDir;
    } else {
      rawSocketDir = resolveShortPrivateSocketDir({
        tmpDir: baseTmp,
        dirPrefix: 'leaf-cp',
        uid,
        suffixBytes: compactBaseBytes,
        reserveSiblingTemp: false,
        maxBytes: maxSunPathBytes,
      }).dir;
    }
  }
  const socketDir = isWin32 ? undefined : ensurePrivateProxyDir(rawSocketDir, socketGroup);

  const bgNotifyToken = crypto.randomBytes(32).toString('hex');
  const rootSecret = hostEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || '';
  const actorKindNorm = typeof opts.actorKind === 'string' ? opts.actorKind.trim().toLowerCase() : '';
  const canMintRootToken =
    Boolean(rootSecret) &&
    actorKindNorm === 'root' &&
    isAuthorizedForRootToken(opts.actorId, opts.actorKind, hostEnv);

  const execdSock = hostEnv.LEAF_EXECD_SOCK?.trim() || '';
  const effectiveBgHandler: WorkerProxyBgHandler | undefined =
    opts.bgHandler ??
    (opts.execdClient || execdSock
      ? async (op, params, identity) => {
          const callerActorId = identity.actorId;
          const callerActorKind = identity.actorKind ?? 'worker';
          const rootToken = canMintRootToken ? mintRootToken(callerActorId, rootSecret) : undefined;
          const tempClient = opts.execdClient ? null : createExecdClient({ socketPath: execdSock, env: hostEnv });
          const client = opts.execdClient ?? tempClient!;
          try {
            switch (op) {
              case 'bg.list':
                return await client.bgList({
                  callerActorId,
                  callerActorKind,
                  ...(rootToken ? { rootToken } : {}),
                  actorId: typeof params.actorId === 'string' ? params.actorId : null,
                  all: params.all === true,
                });
              case 'bg.status':
                return await client.bgStatus({
                  taskId: typeof params.taskId === 'string' ? params.taskId : '',
                  callerActorId,
                  callerActorKind,
                  ...(rootToken ? { rootToken } : {}),
                });
              case 'bg.extend':
                return await client.bgExtend({
                  taskId: typeof params.taskId === 'string' ? params.taskId : '',
                  ...(typeof params.extendMs === 'number' ? { extendMs: params.extendMs } : {}),
                  ...(params.by !== undefined ? { by: params.by as string | number } : {}),
                  callerActorId,
                  callerActorKind,
                  ...(rootToken ? { rootToken } : {}),
                });
              case 'bg.kill':
                return await client.bgKill({
                  taskId: typeof params.taskId === 'string' ? params.taskId : '',
                  ...(typeof params.reason === 'string' ? { reason: params.reason } : {}),
                  callerActorId,
                  callerActorKind,
                  ...(rootToken ? { rootToken } : {}),
                });
            }
          } finally {
            await tempClient?.close().catch(() => {});
          }
        }
      : undefined);
  const allowedOps: ReadonlySet<string> = resolveAllowedKernelOps(opts.actorKind);
  const upstreamAuthToken =
    opts.kernelAuthToken !== undefined
      ? opts.kernelAuthToken?.trim() || undefined
      : hostEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || undefined;
  const proxy = createWorkerCapabilityProxy({
    upstreamSocketPath: upstream,
    ...(upstreamAuthToken ? { upstreamAuthToken } : {}),
    actorId: opts.actorId,
    actorKind: opts.actorKind ?? null,
    parentId: opts.parentId ?? null,
    projectId: opts.projectId ?? null,
    ...(effectiveBgHandler ? { bgHandler: effectiveBgHandler } : {}),
    ...(canMintRootToken
      ? { mintRootToken: (_op: string, actorId: string) => mintRootToken(actorId, rootSecret) }
      : {}),
    ...(opts.executionLease !== undefined ? { executionLease: opts.executionLease } : {}),
    bgNotifyToken,
    bgNotifyHandler: executePrivilegedBgNotify,
    allowedOps,
    socketMode: DEFAULT_WORKER_PROXY_MODE,
    ...(socketGroup !== undefined ? { socketGroup } : {}),
    socketDir,
  });
  const proxySocketPath = await proxy.start();
  runtimeEnv.LEAF_CTX_PROXY_SOCK = proxySocketPath;
  return {
    runtimeEnv,
    proxy,
    proxySocketPath,
    bgNotifyToken,
    close: async () => {
      await proxy.close().catch(() => {});
    },
  };
}

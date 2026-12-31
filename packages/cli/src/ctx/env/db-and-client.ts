import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readKernelIpcAuthTokenFile } from '../../../../platform/src/index.ts';
import { assertRuntimeResource } from '../../../../platform/src/test-guard.ts';
import { openReadOnlyDb } from '../../../../store/src/index.ts';
import { errorMessage } from '../../cli-meta.ts';
import type { KernelClient, KernelRequest } from '../kernel-client.ts';
import type { CtxEnv } from './load-env.ts';

interface RpcDeadline {
  at: number;
  error: Error;
}

/**
 * Verifies that `stateDbPath` exists and is readable without masking `EACCES`/`EPERM`
 * behind `fs.existsSync(...)` -> "State database not found".
 */
export function assertReadableStateDb(stateDbPath: string): void {
  if (!stateDbPath?.trim()) {
    throw new Error(
      'No local state database is configured for this proxied session (LEAF_DATA_DIR / LEAF_STATE_DB is unset).',
    );
  }
  assertRuntimeResource(stateDbPath, 'db', 'client');
  try {
    fs.accessSync(stateDbPath, fs.constants.R_OK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(
        `State database not found: ${stateDbPath}. Start Leaf with \`leaf up\` or check LEAF_DATA_DIR / LEAF_STATE_DB.`,
      );
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(
        `Permission denied (${code}) accessing state database: ${stateDbPath}. Check directory and file read permissions.`,
      );
    }
    const detail = errorMessage(err);
    throw new Error(
      `Failed to access state database at "${stateDbPath}" (${code ? `${code}: ` : ''}${detail}).`,
    );
  }
}

export function canUseReadProxyFallback(ctxEnv: CtxEnv): boolean {
  if (ctxEnv.hasCtxProxy !== undefined) return ctxEnv.hasCtxProxy;
  return Boolean(ctxEnv.rawEnv?.LEAF_CTX_PROXY_SOCK?.trim());
}

export function hasExplicitLocalStateDb(ctxEnv: CtxEnv): boolean {
  if (ctxEnv.explicitDataDir) return true;
  if (ctxEnv.explicitStateDb !== undefined) return ctxEnv.explicitStateDb;
  const env = ctxEnv.rawEnv ?? {};
  return Boolean(
    env.LEAF_DATA_DIR?.trim() ||
      env.LEAF_STATE_DB?.trim() ||
      env.LEAF_CTX_DATA_DIR?.trim() ||
      env.LEAF_CTX_STATE_DB?.trim(),
  );
}

export function isLocalStateDbReadable(stateDbPath: string): boolean {
  if (!stateDbPath?.trim()) return false;
  try {
    // A checkout with a proxy must not probe or open the controller DB.
    assertRuntimeResource(stateDbPath, 'db', 'client');
    fs.accessSync(stateDbPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function canUseLocalStateDb(ctxEnv: CtxEnv): boolean {
  if (!ctxEnv.stateDbPath?.trim()) return false;
  if (canUseReadProxyFallback(ctxEnv) && !hasExplicitLocalStateDb(ctxEnv)) return false;
  return isLocalStateDbReadable(ctxEnv.stateDbPath);
}

function throwOpenReadOnlyDbError(stateDbPath: string, rawMsg: string): never {
  if (!rawMsg.includes('_PROD_GUARD_BLOCKED')) {
    assertRuntimeResource(stateDbPath, 'db', 'client');
    let accessCode: string | undefined;
    try {
      fs.accessSync(stateDbPath, fs.constants.R_OK);
    } catch (accessErr: unknown) {
      accessCode = (accessErr as NodeJS.ErrnoException | null)?.code;
    }
    if (accessCode === 'EACCES' || accessCode === 'EPERM') {
      throw new Error(
        `Permission denied (${accessCode}) accessing state database: ${stateDbPath}. Check directory and file read permissions.`,
      );
    }
  }
  throw new Error(
    `Failed to open state database at "${stateDbPath}" (${rawMsg}). Start Leaf with \`leaf up\` first, or set LEAF_DATA_DIR / LEAF_STATE_DB.`,
  );
}

/**
 * Strict read-only SQLite handle helper for read commands.
 */
export function withReadOnlyDb<T>(ctxEnv: CtxEnv, fn: (db: DatabaseSync) => T): T {
  if (!ctxEnv.stateDbPath?.trim()) {
    throw new Error(
      'No local state database is configured for this proxied session (LEAF_DATA_DIR / LEAF_STATE_DB is unset).',
    );
  }
  let db: DatabaseSync;
  try {
    db = openReadOnlyDb(ctxEnv.stateDbPath);
  } catch (err: unknown) {
    throwOpenReadOnlyDbError(ctxEnv.stateDbPath, errorMessage(err));
  }
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Runs a read query against the local read-only SQLite DB when readable, or falls back
 * transparently to the capability proxy UDS (`LEAF_CTX_PROXY_SOCK`) when `state.db` is
 * unreadable (e.g. cross-UID `EACCES` or remote node `ENOENT`).
 * When no proxy is configured, preserves exact local `EACCES`/`ENOENT` diagnostics.
 */
export async function withReadOnlyDbOrProxy<T>(
  ctxEnv: CtxEnv,
  localFn: (db: DatabaseSync) => T | Promise<T>,
  proxyFn: (client: KernelClient) => Promise<T>,
  deadline?: RpcDeadline,
): Promise<T> {
  const proxyAvailable = canUseReadProxyFallback(ctxEnv);
  if (proxyAvailable && !canUseLocalStateDb(ctxEnv)) {
    return withKernelClient(ctxEnv, proxyFn, deadline);
  }
  let db: DatabaseSync;
  try {
    db = openReadOnlyDb(ctxEnv.stateDbPath);
  } catch (err: unknown) {
    const rawMsg = errorMessage(err);
    if (proxyAvailable && !rawMsg.includes('TEST_PROD_GUARD_BLOCKED')) {
      return withKernelClient(ctxEnv, proxyFn, deadline);
    }
    throwOpenReadOnlyDbError(ctxEnv.stateDbPath, rawMsg);
  }
  try {
    return await localFn(db);
  } finally {
    db.close();
  }
}

export function mapKernelConnectError(ctxEnv: CtxEnv, err: unknown): unknown {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  const isProxy = canUseReadProxyFallback(ctxEnv);
  if (code === 'EACCES' || code === 'EPERM') {
    return new Error(
      isProxy
        ? `Permission denied (${code}) connecting to Leaf capability proxy socket "${ctxEnv.socketPath}". Check LEAF_CTX_PROXY_SOCK permissions and verify that you are running as the expected session user.`
        : `Permission denied (${code}) connecting to Leaf socket "${ctxEnv.socketPath}". Verify that you are running as the same OS user as the Leaf service and check socket permissions.`,
      { cause: err },
    );
  }
  if (code !== 'ENOENT' && code !== 'ECONNREFUSED' && code !== 'ENOTSOCK') return err;
  const reason =
    code === 'ENOENT'
      ? 'socket missing'
      : code === 'ENOTSOCK'
        ? 'not a socket'
        : 'connection refused';
  return new Error(
    isProxy
      ? `Cannot reach the Leaf capability proxy at "${ctxEnv.socketPath}" (${reason}). The worker turn lease or remote node session may have ended; check LEAF_CTX_PROXY_SOCK or reconnect the node.`
      : `Cannot reach the Leaf kernel at "${ctxEnv.socketPath}" (${reason}). Start Leaf with \`leaf up\` or check LEAF_DATA_DIR / LEAF_KERNEL_SOCK.`,
    { cause: err },
  );
}

export function resolveKernelClientAuthToken(ctxEnv: CtxEnv): string | null {
  if (ctxEnv.hasCtxProxy) return null;
  const candidateDir =
    ctxEnv.dataDir?.trim() ||
    (ctxEnv.stateDbPath && ctxEnv.stateDbPath !== ':memory:' && !ctxEnv.stateDbPath.startsWith('file:')
      ? path.dirname(ctxEnv.stateDbPath)
      : undefined);
  const fromEnv = ctxEnv.rawEnv.LEAF_KERNEL_AUTH_TOKEN?.trim() || null;
  if (ctxEnv.explicitDataDir && candidateDir) {
    return readKernelIpcAuthTokenFile(candidateDir) ?? fromEnv;
  }
  return fromEnv ?? (candidateDir ? readKernelIpcAuthTokenFile(candidateDir) : null);
}

/**
 * Use one socket budget for connection, RPCs and shutdown.
 */
export async function withKernelClient<T>(
  ctxEnv: CtxEnv,
  fn: (client: KernelClient) => Promise<T>,
  deadline?: RpcDeadline,
): Promise<T> {
  let remaining: number | undefined;
  if (deadline) {
    // Larger delays overflow Node timers and would fire almost immediately.
    remaining = Math.min(deadline.at - Date.now(), 2_147_483_647);
    if (remaining <= 0) throw deadline.error;
  }
  const { KernelClient } = await import('../kernel-client.ts');
  const authToken = resolveKernelClientAuthToken(ctxEnv);
  const client = new KernelClient(ctxEnv.socketPath, { timeoutMs: remaining, authToken });
  const callerActorId = ctxEnv.actorId.trim();
  if (callerActorId) {
    const rawRequest: typeof client.request = client.request.bind(client);
    client.request = <R = unknown>(
      payload: Record<string, unknown> & { op: KernelRequest['op'] },
    ): Promise<R> => {
      const existingCaller =
        typeof payload.callerActorId === 'string' ? payload.callerActorId.trim() : '';
      return rawRequest<R>(existingCaller ? payload : { ...payload, callerActorId });
    };
  }
  const controller = deadline ? new AbortController() : undefined;
  const timer = controller && setTimeout(() => controller.abort(), remaining);
  try {
    await client.connect(controller?.signal).catch((err: unknown) => {
      throw mapKernelConnectError(ctxEnv, err);
    });
    if (deadline && Date.now() >= deadline.at) throw deadline.error;
    return await fn(client);
  } catch (err) {
    if (deadline && (controller?.signal.aborted || Date.now() >= deadline.at)) throw deadline.error;
    throw err;
  } finally {
    await client.close().finally(() => clearTimeout(timer));
  }
}

export function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(tableName),
  );
}

export function hasTableSafe(db: DatabaseSync, tableName: string): boolean {
  try {
    return hasTable(db, tableName);
  } catch {
    return false;
  }
}

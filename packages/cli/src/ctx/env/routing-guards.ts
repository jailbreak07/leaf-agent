import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isWindowsNamedPipe,
  PROXY_SOCKET_BASENAME_RE,
} from '../../../../platform/src/ipc-endpoint.ts';
import { isProductionResourcePath } from '../../../../platform/src/test-guard.ts';

const RUNNER_OR_SYSTEM_PROXY_DIR_BASENAME_RE =
  /^(?:leaf-ctx-proxy|leaf-cp|leaf-fwd|leaf-rcp|rcp)-(?:\d+|user|[A-Za-z0-9._-]+)$/;
const REAL_LOCAL_KERNEL_SHORT_DIR_RE = /^leaf-(?:\d+|user)$/;
const FIXED_POSIX_TEMP_ROOTS = [
  '/tmp',
  '/private/tmp',
  '/private/var/folders',
  '/private/var/tmp',
  '/var/tmp',
] as const;
const FIXED_POSIX_SYSTEM_ANCESTORS = new Set<string>([
  '/',
  '/tmp',
  '/var',
  '/var/tmp',
  '/var/folders',
  '/private',
  '/private/tmp',
  '/private/var',
  '/private/var/tmp',
  '/private/var/folders',
]);

export const REMOTE_CAS_CTX_UNAVAILABLE_ERROR =
  'ctx is unavailable on this remote-cas node because no local Leaf control-plane channel is available. ' +
  'Stop retrying ctx and return the result directly in your final response.';

export function isHostOrRunnerProxyPath(rawProxySock: string, cwd: string): boolean {
  if (isWindowsNamedPipe(rawProxySock)) return false;
  const resolved = path.resolve(cwd, rawProxySock);
  const norm = path.posix.normalize(resolved.replaceAll('\\', '/'));
  const dirBase = path.posix.basename(path.posix.dirname(norm));
  return RUNNER_OR_SYSTEM_PROXY_DIR_BASENAME_RE.test(dirBase) || isProductionResourcePath(resolved, 'socket');
}

export function isCtxTestRuntime(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    (typeof env.NODE_TEST_CONTEXT === 'string' && env.NODE_TEST_CONTEXT.trim().length > 0) ||
      (typeof env.VITEST === 'string' && env.VITEST.trim().length > 0 && env.VITEST !== 'false') ||
      (typeof env.VITEST_WORKER_ID === 'string' && env.VITEST_WORKER_ID.trim().length > 0) ||
      env.LEAF_TEST_MODE === '1',
  );
}

function hasForbiddenTempKernelDirSegment(relFromTempRoot: string): boolean {
  const segments = relFromTempRoot.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  const dirSegments = segments.slice(0, -1);
  for (const seg of dirSegments) {
    if (REAL_LOCAL_KERNEL_SHORT_DIR_RE.test(seg) || RUNNER_OR_SYSTEM_PROXY_DIR_BASENAME_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

export function isEphemeralTempPath(target: string | null): boolean {
  if (target === null || isWindowsNamedPipe(target)) return false;
  if (isProductionResourcePath(target, 'socket')) return false;

  if (process.platform === 'win32') {
    let canonicalTmp: string;
    try {
      canonicalTmp = fs.realpathSync(os.tmpdir());
    } catch {
      canonicalTmp = path.resolve(os.tmpdir());
    }
    const resolved = path.resolve(target);
    const tail: string[] = [];
    let cur = resolved;
    let canonical = resolved;
    while (true) {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) return false;
        const real = fs.realpathSync(cur);
        canonical = tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return false;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
    const tmpPrefixWin = `${canonicalTmp.replace(/[\\/]+$/, '')}${path.sep}`.toLowerCase();
    if (!canonical.toLowerCase().startsWith(tmpPrefixWin)) return false;
    const rel = canonical.slice(tmpPrefixWin.length).replaceAll('\\', '/');
    return !hasForbiddenTempKernelDirSegment(rel);
  }

  // POSIX: ignore untrusted env.TMPDIR and validate strictly against fixed system temp roots.
  // Reject any existing symlink at the socket path or any ancestor below fixed system dirs.
  const resolved = path.posix.resolve(target.replaceAll('\\', '/'));
  const tail: string[] = [];
  let cur = resolved;
  let canonical: string | null = null;
  while (true) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink() && !FIXED_POSIX_SYSTEM_ANCESTORS.has(cur)) {
        return false;
      }
      if (canonical === null) {
        const real = fs.realpathSync(cur).replaceAll('\\', '/');
        canonical = tail.length > 0 ? path.posix.resolve(path.posix.join(real, ...tail.reverse())) : path.posix.resolve(real);
      }
      if (FIXED_POSIX_SYSTEM_ANCESTORS.has(cur)) break;
      const parent = path.posix.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    } catch {
      const parent = path.posix.dirname(cur);
      if (parent === cur) return false;
      tail.push(path.posix.basename(cur));
      cur = parent;
    }
  }

  if (!canonical || isProductionResourcePath(canonical, 'socket')) return false;
  const matchedRoot = FIXED_POSIX_TEMP_ROOTS.find((root) => canonical!.startsWith(`${root}/`));
  if (!matchedRoot) return false;
  const relFromRoot = canonical.slice(matchedRoot.length + 1);
  return !hasForbiddenTempKernelDirSegment(relFromRoot);
}

// Runner can create its own leaf-ctx-proxy-<uid> or leaf-cp-<uid> under the
// test instance. A shared /tmp proxy or an inherited TMPDIR cannot establish that binding.
export function isTestInstanceProxy(proxySock: string, stateDb: string | undefined, cwd: string): boolean {
  if (!stateDb || !PROXY_SOCKET_BASENAME_RE.test(path.basename(proxySock))) return false;
  const dir = path.dirname(proxySock);
  const dirName = path.basename(dir);
  const instanceDir = path.dirname(dir);
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    (dirName !== `leaf-ctx-proxy-${uid}` && dirName !== `leaf-cp-${uid}`) ||
    FIXED_POSIX_SYSTEM_ANCESTORS.has(instanceDir) ||
    path.dirname(path.resolve(cwd, stateDb)) !== instanceDir ||
    !isEphemeralTempPath(dir)
  ) return false;
  try {
    const socket = fs.lstatSync(proxySock);
    return socket.isSocket() && socket.uid === uid;
  } catch {
    return false;
  }
}

export function isLeafEntrypointArgv1(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const base = path.basename(entry).toLowerCase();
  return (
    base === 'leaf' ||
    base === 'leaf.mjs' ||
    base === 'leaf.ts' ||
    base === 'leaf.js' ||
    base === 'leaf-agent' ||
    base === 'leaf-agent.mjs'
  );
}

export function hasManagedLeafWorkerEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.LEAF_ISOLATED_INSTANCE === '1' ||
      env.LEAF_CTX_PROXY_SOCK?.trim() ||
      env.LEAF_CTX_PROXY_DIR?.trim() ||
      env.LEAF_CTX_PROXY_TOKEN?.trim() ||
      env.LEAF_BG_PROXY_SOCK?.trim() ||
      env.LEAF_ACTOR_ID?.trim() ||
      env.LEAF_PARENT_ID?.trim() ||
      env.LEAF_PROJECT_ID?.trim() ||
      env.LEAF_TURN_ID?.trim() ||
      env.LEAF_LEASE_EPOCH?.trim() ||
      env.LEAF_SESSION_ID?.trim() ||
      env.LEAF_WORKTREE_ROOT?.trim() ||
      env.LEAF_DELIVERABLES_DIR?.trim() ||
      env.LEAF_CTX_DATA_DIR?.trim() ||
      env.LEAF_CTX_STATE_DB?.trim() ||
      env.LEAF_CTX_KERNEL_SOCK?.trim() ||
      env.LEAF_CTX_TRACES_DIR?.trim(),
  );
}

export function hasActiveManagedWorkerTurnBinding(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.LEAF_TURN_ID?.trim() ||
      env.LEAF_LEASE_EPOCH?.trim() ||
      env.LEAF_PARENT_ID?.trim() ||
      env.LEAF_WORKTREE_ROOT?.trim() ||
      env.LEAF_DELIVERABLES_DIR?.trim() ||
      env.LEAF_CTX_DATA_DIR?.trim() ||
      env.LEAF_CTX_STATE_DB?.trim() ||
      env.LEAF_CTX_KERNEL_SOCK?.trim() ||
      env.LEAF_CTX_TRACES_DIR?.trim(),
  );
}

/**
 * A remote-cas CLI child must never reinterpret a stripped routing environment
 * as permission to open the node operator's default local database. The marker
 * is injected for every remote CLI invocation. The managed-turn fallback also
 * covers older callers that still pass turn bindings without a proxy socket.
 */
export function isRemoteCasWorkerEnv(env: NodeJS.ProcessEnv): boolean {
  if (env.LEAF_REMOTE_CAS_WORKER?.trim() === '1') return true;
  if (isCtxTestRuntime(env)) return false;
  if (env.LEAF_CTX_PROXY_SOCK?.trim()) return false;
  // Deliverables are the only managed binding that can identify a legacy
  // remote-cas child without the explicit marker. Other turn markers also
  // occur in local `leaf ctx` recovery flows and retain their existing routing
  // diagnostics when no remote marker survived.
  return Boolean(env.LEAF_DELIVERABLES_DIR?.trim());
}

// Fail-closed test-pollution guard:
// Prevents automated test runs (NODE_TEST_CONTEXT / VITEST) from accidentally
// connecting to live sockets or accessing production state and files,
// and provides canonical ambient env scrubbing for isolated child processes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isContainerIsolatedBoundary } from './security-policy/env-and-sandbox-policy.ts';
import { isWindowsNamedPipe, PROXY_SOCKET_BASENAME_RE, SYSTEM_PROXY_DIR_BASENAME_RE } from './ipc-endpoint.ts';
import { resolveRealPathWithMissingLeaf } from './realpath.ts';

const INSTANCE_PATH_KEYS = [
  'STATE_DB', 'DATA_DIR', 'TRACES_DIR', 'ATTACHMENTS_DIR', 'UPLOADS_DIR', 'KERNEL_SOCK',
] as const;

export const LIVE_LEAF_POLLUTION_ENV_KEYS = [
  ...INSTANCE_PATH_KEYS.map(key => `LEAF_${key}`),
  ...INSTANCE_PATH_KEYS.map(key => `LEAF_CTX_${key}`),
  'LEAF_KERNEL_SOCKET',
  'LEAF_KERNEL_AUTH_TOKEN',
  'LEAF_STATE_DIR',
  'LEAF_ALLOW_PROD_DB_IN_TEST',
  'LEAF_CTX_PROXY_SOCK',
  'LEAF_CTX_PROXY_DIR',
  'LEAF_CTX_PROXY_TOKEN',
  'LEAF_EXECD_SOCK',
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN_FILE',
  'LEAF_VAULT_HMAC_SECRET',
  'LEAF_VAULT_HMAC_SECRET_FILE',
  'LEAF_ROOT_TOKEN',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_ROOT_ALLOWED_ACTORS',
  'LEAF_CONSOLE_DIST_DIR',
  'LEAF_ACTOR_ID',
  'LEAF_PARENT_ID',
  'LEAF_POLICY_PATH',
  'LEAF_SETTINGS_PATH',
  'LEAF_NODE_BIN',
  'LEAF_CONTAINER_ISOLATED',
] as const;

export type ProdResourceKind = 'db' | 'socket' | 'data_dir' | 'path';

// Instance directories and sockets can have arbitrary suffixes (including .sock).
const INSTANCE_PREFIXES = [
  path.posix.join('/', 'var', 'lib', 'leaf'),
  path.posix.join('/', 'run', 'leaf'),
  path.posix.join('/', 'var', 'run', 'leaf'),
];
const INSTALL_ROOTS = [path.posix.join('/', 'opt', 'leaf'), path.posix.join('/', 'etc', 'leaf')];
export const PROD_RESOURCE_PREFIXES: readonly string[] = Object.freeze([...INSTANCE_PREFIXES, ...INSTALL_ROOTS]);
const MAX_SYMLINK_HOPS = 40;

export function isTestRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  if (
    (typeof env.NODE_TEST_CONTEXT === 'string' && env.NODE_TEST_CONTEXT.trim().length > 0) ||
    (typeof env.VITEST === 'string' && env.VITEST.trim().length > 0 && env.VITEST !== 'false')
  ) {
    return true;
  }
  if (env === process.env && Array.isArray(process.execArgv)) {
    return process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-'));
  }
  return false;
}

function hasProdPrefix(absolutePath: string): boolean {
  const posix = absolutePath.replaceAll('\\', '/');
  return INSTANCE_PREFIXES.some(prefix => posix.startsWith(prefix)) || INSTALL_ROOTS.some(prefix =>
    posix === prefix || posix.startsWith(prefix + '/') || posix.startsWith(prefix + '-'));
}

function canonicalizePathBestEffort(rawPosixPath: string, depth = 0): string {
  const resolved = path.posix.resolve(rawPosixPath);
  if (depth >= MAX_SYMLINK_HOPS || hasProdPrefix(resolved)) return resolved;

  try {
    return path.posix.resolve(fs.realpathSync(resolved).replaceAll('\\', '/'));
  } catch {
    // Walk up to nearest existing symlink or ancestor directory
  }

  const tail: string[] = [];
  let cur = resolved;
  while (true) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(cur).replaceAll('\\', '/');
        const nextBase = path.posix.isAbsolute(rawTarget)
          ? rawTarget
          : path.posix.resolve(path.posix.dirname(cur), rawTarget);
        const recombined = tail.length > 0 ? path.posix.join(nextBase, ...tail.reverse()) : nextBase;
        return canonicalizePathBestEffort(recombined, depth + 1);
      }
      const realAncestor = fs.realpathSync(cur).replaceAll('\\', '/');
      return tail.length > 0
        ? path.posix.resolve(path.posix.join(realAncestor, ...tail.reverse()))
        : path.posix.resolve(realAncestor);
    } catch {
      const parent = path.posix.dirname(cur);
      if (parent === cur) return resolved;
      tail.push(path.posix.basename(cur));
      cur = parent;
    }
  }
}

function canonicalizePathSegmentsBestEffort(rawPosixPath: string): string {
  const stack: string[] = [];
  const pushReversed = (segmentStr: string) => {
    const parts = segmentStr.split(/\/+/);
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const p = parts[i]!;
      if (p !== '') stack.push(p);
    }
  };
  let current: string;
  if (rawPosixPath.startsWith('/')) {
    current = '/';
    pushReversed(rawPosixPath.slice(1));
  } else {
    current = path.posix.resolve(process.cwd().replaceAll('\\', '/'));
    pushReversed(rawPosixPath);
  }
  let hops = 0;
  let opaqueDepth = 0;
  while (stack.length > 0) {
    const seg = stack.pop()!;
    if (seg === '.') continue;
    if (seg === '..') {
      current = path.posix.dirname(current);
      if (opaqueDepth > 0) opaqueDepth -= 1;
      continue;
    }
    const next = current === '/' ? `/${seg}` : `${current}/${seg}`;
    if (hasProdPrefix(next)) return next;
    if (opaqueDepth > 0) {
      current = next;
      opaqueDepth += 1;
      continue;
    }
    try {
      const lst = fs.lstatSync(next);
      if (lst.isSymbolicLink()) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) return path.posix.resolve(rawPosixPath);
        const rawTarget = fs.readlinkSync(next).replaceAll('\\', '/');
        if (rawTarget.startsWith('/')) {
          current = '/';
          pushReversed(rawTarget.slice(1));
        } else {
          pushReversed(rawTarget);
        }
        continue;
      }
      try {
        current = fs.realpathSync(next).replaceAll('\\', '/');
      } catch {
        current = next;
      }
    } catch {
      current = next;
      opaqueDepth = 1;
    }
  }
  return path.posix.resolve(current);
}

export function isProductionResourcePath(targetPath: string, kind: ProdResourceKind): boolean {
  // POSIX whitespace belongs to the directory entry. Never inspect a
  // different name from the one SQLite or net will actually open.
  if (targetPath !== targetPath.trim()) return true;
  let filename = targetPath;
  if (kind === 'db' && filename.startsWith('file:')) {
    // SQLite accepts URI filenames, including percent-encoded paths and query parameters.
    try {
      filename = decodeURIComponent(filename.slice(5).split(/[?#]/, 1)[0]).replace(/^\/\/localhost\//, '/');
    } catch { return true; }
  }
  if (!filename || filename === ':memory:' || isWindowsNamedPipe(filename)) return false;

  const rawPosix = filename.replaceAll('\\', '/');
  const normalized = path.posix.resolve(rawPosix);
  if (hasProdPrefix(normalized)) return true;
  try {
    const resolvedReal = resolveRealPathWithMissingLeaf(filename, 0, hasProdPrefix).replaceAll('\\', '/');
    if (hasProdPrefix(resolvedReal)) return true;
    return hasProdPrefix(canonicalizePathBestEffort(resolvedReal));
  } catch {
    if (hasProdPrefix(canonicalizePathSegmentsBestEffort(rawPosix))) return true;
    return hasProdPrefix(canonicalizePathBestEffort(normalized));
  }
}

export const isProdResourcePath = isProductionResourcePath;

/**
 * Throws immediately (fail-closed) if a test process (`NODE_TEST_CONTEXT` or `VITEST`)
 * attempts to use a production database, directory or socket
 * even if a child inherited the legacy test opt-out.
 */
export function assertNotProdResourceInTest(
  targetPath: string,
  kind: ProdResourceKind,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isTestRuntime(env) && !isTestRuntime()) return;
  if (!isProductionResourcePath(targetPath, kind)) return;
  const resolved = path.posix.resolve(targetPath.replaceAll('\\', '/'));
  throw new Error(
    `[TEST_PROD_GUARD_BLOCKED] Refusing to access production ${kind} "${resolved}" during test run ` +
      `(NODE_TEST_CONTEXT/VITEST active). Use an isolated temporary Leaf instance.`,
  );
}

const CTX_ENTRIES = new Set([
  '/packages/cli/bin/ctx.mjs',
  '/packages/cli/src/ctx/index.ts',
  '/packages/cli/dist/ctx/index.js',
  '/packages/cli/dist/ctx-bundle/index.js',
]);
// Installed maintenance clients run outside the service invocation. They
// need read access for preflight and RPC access for the cutover check.
const INSTALLED_CLIENT_ENTRIES = new Set([
  '/scripts/release-handshake.ts', '/scripts/verify-dev-release.ts',
]);
const LEAF_ENTRIES = new Set([
  '/packages/cli/bin/leaf.mjs', '/packages/cli/bin/leaf-agent.mjs', '/packages/cli/src/leaf.ts', '/packages/cli/dist/leaf.js',
]);

// Child processes can lose NODE_TEST_CONTEXT, and a worker may
// inherit systemd variables. Check the actual installation and entry point,
// never cwd, LEAF_MODE, or a user-supplied KernelConfig.env alone.
function isAuthorizedRuntime(access: 'client' | 'server', socketPath?: string): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const modulePath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync(process.argv[1]);
    const packagesIndex = modulePath.lastIndexOf('/packages/');
    if (packagesIndex < 1) return false;
    const root = modulePath.slice(0, packagesIndex);
    if (!entry.startsWith(root + '/')) return false;
    const relativeEntry = entry.slice(root.length);
    if (access === 'client') {
      const ctx = CTX_ENTRIES.has(relativeEntry) ||
        (LEAF_ENTRIES.has(relativeEntry) && process.argv[2] === 'ctx');
      if (ctx && (root.startsWith('/opt/leaf/') || root === '/app')) return true;
      // A checkout can use the Runner/Node capability socket, never a
      // kernel socket merely renamed via LEAF_CTX_PROXY_SOCK or a symlink.
      if (ctx && socketPath && socketPath === process.env.LEAF_CTX_PROXY_SOCK &&
          path.dirname(path.dirname(socketPath)) === '/run' &&
          SYSTEM_PROXY_DIR_BASENAME_RE.test(path.basename(path.dirname(socketPath))) &&
          PROXY_SOCKET_BASENAME_RE.test(path.basename(socketPath)) &&
          fs.realpathSync(socketPath) === socketPath) return true;
      if (root.startsWith('/opt/leaf/') && INSTALLED_CLIENT_ENTRIES.has(relativeEntry)) return true;
    }
    if (root === '/app') {
      return isContainerIsolatedBoundary();
    }
    return root.startsWith('/opt/leaf/') &&
      /^[0-9a-f]{32}$/i.test(process.env.INVOCATION_ID ?? '');
  } catch { return false; }
}

export function assertRuntimeResource(
  targetPath: string,
  kind: ProdResourceKind,
  access: 'client' | 'server',
): void {
  if (isTestRuntime()) return assertNotProdResourceInTest(targetPath, kind);
  if (!isProductionResourcePath(targetPath, kind)) return;
  if (targetPath === targetPath.trim() && isAuthorizedRuntime(access, kind === 'socket' ? targetPath : undefined)) return;
  throw new Error(
    `[LEAF_PROD_GUARD_BLOCKED] Refusing production ${kind} "${targetPath}" outside an installed Leaf service. ` +
    'Use an isolated --data-dir or set LEAF_STATE_DB, LEAF_TRACES_DIR and LEAF_KERNEL_SOCK.',
  );
}

// Apply only after proxy selection and sandbox mount/deny policy. Moving the
// routing hints earlier would interfere with read-only DB grants. Only ctx
// consumes these names, so nested runtimes cannot inherit the controller's
// database, file stores or direct kernel socket as their defaults.
export function isolateWorkerInstanceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  delete child.INVOCATION_ID;
  delete child.LEAF_ALLOW_PROD_DB_IN_TEST;
  if (child.LEAF_CTX_PROXY_SOCK) delete child.LEAF_CTX_KERNEL_SOCK;
  for (const key of ['LEAF_KERNEL_SOCKET', 'LEAF_STATE_DIR']) {
    if (child[key] && isProductionResourcePath(child[key], 'path')) delete child[key];
  }
  for (const suffix of INSTANCE_PATH_KEYS) {
    const key = `LEAF_${suffix}`;
    const value = child[key];
    if (!value || !isProductionResourcePath(value, suffix === 'STATE_DB' ? 'db' : 'path')) continue;
    if (suffix !== 'KERNEL_SOCK' || !child.LEAF_CTX_PROXY_SOCK) child[`LEAF_CTX_${suffix}`] = value;
    delete child[key];
  }
  return child;
}

export function restoreCtxInstanceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!INSTANCE_PATH_KEYS.some(key => env[`LEAF_CTX_${key}`])) return env;
  const restored = { ...env };
  for (const suffix of INSTANCE_PATH_KEYS) {
    const value = env[`LEAF_CTX_${suffix}`];
    if (value && !(suffix === 'KERNEL_SOCK' && env.LEAF_CTX_PROXY_SOCK)) {
      restored[`LEAF_${suffix}`] ??= value;
    }
  }
  return restored;
}

const DEFAULT_PRESERVED_LEAF_ENV_KEYS = ['LEAF_PI_AI_PATH'] as const;

/**
 * Removes ambient live `LEAF_*` environment variables (always including
 * `LEAF_CTX_PROXY_SOCK`, `LEAF_KERNEL_SOCK`, `LEAF_STATE_DB`, `LEAF_DATA_DIR` unless
 * explicitly listed in `allowKeys`) plus any optional `extraPrefixes` before spawning
 * isolated test or drill child processes.
 * Preserves local toolchain resolution paths (`LEAF_PI_AI_PATH`) by default.
 */
export function scrubLiveLeafEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  allowKeys: readonly string[] = [],
  extraPrefixes: readonly string[] = [],
): NodeJS.ProcessEnv {
  const allow = new Set<string>([...DEFAULT_PRESERVED_LEAF_ENV_KEYS, ...allowKeys]);
  const prefixes = ['LEAF_', ...extraPrefixes];
  const clean: NodeJS.ProcessEnv = { ...baseEnv };
  delete clean.INVOCATION_ID;
  for (const key of Object.keys(clean)) {
    if (!allow.has(key) && prefixes.some((p) => key.startsWith(p))) {
      delete clean[key];
    }
  }
  for (const key of LIVE_LEAF_POLLUTION_ENV_KEYS) {
    if (!allow.has(key)) {
      delete clean[key];
    }
  }
  return clean;
}

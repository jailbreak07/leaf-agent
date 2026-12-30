// Pure Linux bubblewrap (`bwrap`) standalone read-only command builder
// and denyRead-safe bind injectors for existing bwrap invocations.
// Zero process lifecycle state; zero top-level await.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SENSITIVE_READ_PATTERNS,
  HOST_HOME_CLI_CREDENTIAL_PATHS,
  SYSTEM_PROTECTED_ROOTS,
  collapseTruncatedDirs,
  collectHostRuntimeDenyReadMasks,
  collectResolvedMasks,
  createExplicitDenyReadMatcher,
  getEmptyReadOnlyMaskFile,
  isPosixSubpath,
  parseSandboxDenyReadEnv,
  safeRealpathStrict,
  scanWorktreeEntries,
} from '../../../../platform/src/index.ts';
import {
  createSandboxUnavailableError,
  safeRealpath,
  type EnvelopeLaunchSpec,
} from './probes.ts';

const BWRAP_TWO_ARG_FLAGS = new Set([
  '--bind',
  '--bind-try',
  '--dev-bind',
  '--dev-bind-try',
  '--ro-bind',
  '--ro-bind-try',
  '--symlink',
  '--file',
  '--bind-data',
  '--ro-bind-data',
  '--setenv',
  '--chmod',
]);

const BWRAP_ONE_ARG_FLAGS = new Set([
  '--remount-ro',
  '--tmpfs',
  '--proc',
  '--dev',
  '--mqueue',
  '--dir',
  '--perms',
  '--size',
  '--chdir',
  '--unsetenv',
  '--uid',
  '--gid',
  '--hostname',
  '--seccomp',
  '--add-seccomp-fd',
  '--info-fd',
  '--json-status-fd',
  '--block-fd',
  '--userns-block-fd',
  '--sync-fd',
  '--lock-file',
  '--cap-add',
  '--cap-drop',
  '--exec-label',
  '--file-label',
]);

/**
 * Inserts `--ro-bind` mounts for OAR-managed temp files into an existing `bwrap` command
 * strictly BEFORE any `denyRead` masks (`--ro-bind /dev/null ...` or `--perms 0000 --tmpfs ...`)
 * and NEVER binds a path that collides with or falls under any `denyRead` target.
 */
export function injectRoBindsIntoExistingBwrap(
  bin: string,
  args: readonly string[],
  extraRoFiles: readonly string[],
): readonly string[] {
  if (extraRoFiles.length === 0 || !/(?:^|[\/\\])bwrap(?:\.exe)?$/i.test(bin)) return args;
  const sepIdx = args.indexOf('--');
  if (sepIdx === -1) return args;

  let insertIdx = sepIdx;
  const denyFileTargets = new Set<string>();
  const denyDirTargets: string[] = [];

  for (let i = 0; i < sepIdx; ) {
    const tok = args[i]!;
    if (tok === '--ro-bind' && i + 2 < sepIdx && args[i + 1] === '/dev/null') {
      insertIdx = Math.min(insertIdx, i);
      const dest = args[i + 2]!;
      denyFileTargets.add(path.resolve(dest));
      const realDest = safeRealpath(dest);
      if (realDest) denyFileTargets.add(realDest);
      i += 3;
      continue;
    }
    if (tok === '--perms' && i + 3 < sepIdx && args[i + 1] === '0000' && args[i + 2] === '--tmpfs') {
      insertIdx = Math.min(insertIdx, i);
      const dest = args[i + 3]!;
      const resolvedDest = path.resolve(dest);
      denyDirTargets.push(resolvedDest);
      const realDest = safeRealpath(dest);
      if (realDest && realDest !== resolvedDest) denyDirTargets.push(realDest);
      i += 4;
      continue;
    }
    if (BWRAP_TWO_ARG_FLAGS.has(tok) && i + 2 < sepIdx) {
      i += 3;
      continue;
    }
    if (BWRAP_ONE_ARG_FLAGS.has(tok) && i + 1 < sepIdx) {
      if (tok === '--chdir' || tok === '--remount-ro') insertIdx = Math.min(insertIdx, i);
      i += 2;
      continue;
    }
    i += 1;
  }

  const inserted: string[] = [];
  const seen = new Set<string>();
  for (const raw of extraRoFiles) {
    const real = safeRealpath(raw);
    if (!real || real === '/' || seen.has(real)) continue;
    if (denyFileTargets.has(real) || denyFileTargets.has(path.resolve(raw))) continue;
    if (denyDirTargets.some((dir) => isPosixSubpath(dir, real))) continue;
    seen.add(real);
    inserted.push('--ro-bind', real, real);
  }
  if (inserted.length === 0) return args;

  return [...args.slice(0, insertIdx), ...inserted, ...args.slice(insertIdx)];
}

/** Inserts scoped read-write mounts for validated Pi RPC directories before deny masks. */
export function injectRwBindsIntoExistingBwrap(
  bin: string,
  args: readonly string[],
  rpcDirectories: readonly string[],
): readonly string[] {
  if (rpcDirectories.length === 0 || !/(?:^|[\\/])bwrap(?:\.exe)?$/i.test(bin)) return args;
  const sepIdx = args.indexOf('--');
  if (sepIdx === -1) return args;
  let insertIdx = sepIdx;
  for (let i = 0; i < sepIdx; ) {
    const tok = args[i]!;
    if (tok === '--ro-bind' && i + 2 < sepIdx && args[i + 1] === '/dev/null') insertIdx = Math.min(insertIdx, i);
    else if (tok === '--perms' && i + 3 < sepIdx && args[i + 1] === '0000' && args[i + 2] === '--tmpfs') insertIdx = Math.min(insertIdx, i);
    if (BWRAP_TWO_ARG_FLAGS.has(tok)) i += 3;
    else if (BWRAP_ONE_ARG_FLAGS.has(tok)) i += 2;
    else i += 1;
  }
  const inserted: string[] = [];
  const seen = new Set<string>();
  for (const raw of rpcDirectories) {
    const real = safeRealpath(raw);
    if (!real || real === '/' || seen.has(real)) continue;
    seen.add(real);
    inserted.push('--bind', real, real);
  }
  return inserted.length === 0 ? args : [...args.slice(0, insertIdx), ...inserted, ...args.slice(insertIdx)];
}

/**
 * Builds standalone Linux `bwrap` read-only argv with `--chdir`, dual lexical/realpath binds,
 * Leaf runtime paths, and full converged `denyRead` masking (host credentials, Leaf state DBs /
 * secrets / sibling homes, `LEAF_SANDBOX_DENY_READ`, and fail-closed worktree glob scanning).
 */
export function buildStandaloneBwrapCommand(
  spec: EnvelopeLaunchSpec,
  forwardedArgs: readonly string[],
  extraOarRoFiles: readonly string[],
  childEnv: NodeJS.ProcessEnv = process.env,
  extraOarRpcDirectories: readonly string[] = [],
): { readonly bin: string; readonly args: readonly string[] } {
  const bw = spec.bwrapReadOnly!;
  const realCwd = safeRealpath(bw.cwd) ?? path.resolve(bw.cwd);
  if (SYSTEM_PROTECTED_ROOTS.has(realCwd)) {
    throw createSandboxUnavailableError(`Standalone bwrap refuses system root as cwd: ${realCwd}`);
  }
  const hostHomeDir =
    safeRealpathStrict(path.resolve(bw.hostHomeDir ?? os.homedir())) ??
    path.resolve(bw.hostHomeDir ?? os.homedir());

  const envDenyReadEntries = parseSandboxDenyReadEnv(childEnv);
  const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
    [...envDenyReadEntries, ...(bw.denyReadPaths ?? [])],
    realCwd,
    hostHomeDir,
  );

  const args: string[] = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
  ];

  const writableSet = new Set<string>();
  const writableList: string[] = [];
  for (const raw of bw.writablePaths) {
    const real = safeRealpath(raw);
    if (
      !real ||
      SYSTEM_PROTECTED_ROOTS.has(real) ||
      real === realCwd ||
      real === hostHomeDir ||
      writableSet.has(real) ||
      isExplicitlyDeniedRead(raw) ||
      isExplicitlyDeniedRead(real)
    ) {
      continue;
    }
    writableSet.add(real);
    writableList.push(real);
  }

  const boundProxySocks = new Set<string>();
  for (const sockKey of ['LEAF_CTX_PROXY_SOCK', 'LEAF_BG_PROXY_SOCK'] as const) {
    const rawSock = childEnv[sockKey]?.trim();
    if (!rawSock) continue;
    const realSock = safeRealpath(rawSock);
    if (!realSock || isExplicitlyDeniedRead(rawSock) || isExplicitlyDeniedRead(realSock)) continue;
    try {
      if (fs.statSync(realSock).isSocket()) {
        boundProxySocks.add(realSock);
        if (!writableSet.has(realSock)) {
          writableSet.add(realSock);
          writableList.push(realSock);
        }
      }
    } catch {
      // Ignore nonexistent socket
    }
  }

  // Mount writable paths (e.g. TMPDIR, isolated HOME, proxy sockets) BEFORE read-only mounts so
  // last-mount-wins guarantees `bw.cwd` and `readOnlyPaths` remain kernel-enforced EROFS even when
  // an ancestor directory (such as a custom TMPDIR) is in `writablePaths`.
  for (const w of writableList) {
    args.push('--bind', w, w);
  }
  for (const raw of extraOarRpcDirectories) {
    const real = safeRealpath(raw);
    if (real && real !== '/' && !writableSet.has(real)) args.push('--bind', real, real);
  }

  const roDestSet = new Set<string>();
  const addRoBind = (raw: string, forceReadOnly = false): void => {
    const resolved = path.resolve(raw);
    const real = safeRealpath(raw);
    if (!real || SYSTEM_PROTECTED_ROOTS.has(real) || (!forceReadOnly && writableSet.has(real))) return;
    if (!forceReadOnly && (isExplicitlyDeniedRead(raw) || isExplicitlyDeniedRead(real))) return;
    if (!roDestSet.has(real)) {
      roDestSet.add(real);
      args.push('--ro-bind', real, real);
    }
    if (
      resolved !== real &&
      resolved.startsWith('/tmp/') &&
      (forceReadOnly || !writableSet.has(resolved)) &&
      !roDestSet.has(resolved)
    ) {
      roDestSet.add(resolved);
      args.push('--ro-bind', real, resolved);
    }
  };

  addRoBind(bw.cwd, true);
  addRoBind(spec.targetBin);
  for (const p of bw.readOnlyPaths) addRoBind(p);
  for (const p of extraOarRoFiles) addRoBind(p);

  const extraDenyReadMasks: string[] = [...(bw.hostDenyReadMasks ?? [])];
  const stateDb = childEnv.LEAF_STATE_DB?.trim();
  const stateDbDenied = Boolean(stateDb && isExplicitlyDeniedRead(stateDb));
  const grantedStateDbReal =
    stateDb && !stateDbDenied ? (safeRealpathStrict(path.resolve(stateDb)) ?? path.resolve(stateDb)) : null;
  if (stateDb && !stateDbDenied) {
    addRoBind(stateDb);
    for (const suffix of ['-wal', '-shm'] as const) {
      const sidecar = `${stateDb}${suffix}`;
      if (!isExplicitlyDeniedRead(sidecar)) {
        addRoBind(sidecar);
      } else {
        extraDenyReadMasks.push(sidecar);
      }
    }
  } else if (stateDb && stateDbDenied) {
    extraDenyReadMasks.push(stateDb, `${stateDb}-wal`, `${stateDb}-shm`);
  }

  const bwrapActorKind = childEnv.LEAF_ACTOR_KIND?.trim().toLowerCase();
  const bwrapActorId = childEnv.LEAF_ACTOR_ID?.trim().toLowerCase();
  const allowBwrapTracesDirMount = bwrapActorKind
    ? bwrapActorKind === 'root'
    : Boolean(childEnv.LEAF_ROOT_TOKEN?.trim()) ||
      (bwrapActorId === 'root' && !childEnv.LEAF_CTX_PROXY_SOCK?.trim());

  const tracesDir = childEnv.LEAF_TRACES_DIR?.trim();
  const tracesDirDenied = Boolean(tracesDir && (!allowBwrapTracesDirMount || isExplicitlyDeniedRead(tracesDir)));
  const grantedTracesDirReal =
    tracesDir && !tracesDirDenied ? (safeRealpathStrict(path.resolve(tracesDir)) ?? path.resolve(tracesDir)) : null;
  if (tracesDir && !tracesDirDenied) {
    addRoBind(tracesDir);
  } else if (tracesDir && tracesDirDenied) {
    extraDenyReadMasks.push(tracesDir);
  }

  const protectAncestorsOf = [realCwd, ...writableList];
  extraDenyReadMasks.push(
    ...collectHostRuntimeDenyReadMasks({
      hostEnv: childEnv,
      childEnv,
      hostHomeDir,
      realWorktreeRoot: realCwd,
      protectAncestorsOf,
      grantedStateDbReal,
      grantedTracesDirReal,
    }),
  );

  // Scan `realCwd` for glob-based `DEFAULT_SENSITIVE_READ_PATTERNS` / `denyReadPaths` (`.env`, `*.key`, etc.),
  // enforcing fail-closed truncation handling identical to `@leaf/execd`'s strict bwrap backend.
  const scanOptions = {
    ...(bw.maxScanEntries !== undefined ? { maxEntries: bw.maxScanEntries } : {}),
    ...(bw.maxScanDepth !== undefined ? { maxDepth: bw.maxScanDepth } : {}),
  };
  const scanResult = scanWorktreeEntries(realCwd, scanOptions);
  if (scanResult.truncated) {
    if (scanResult.truncatedRoot) {
      throw createSandboxUnavailableError(
        `Standalone bwrap fail-closed: scan exceeded limit (${scanResult.totalEntries} entries) at cwd ${realCwd}`,
      );
    }
    const truncRealDirs: string[] = [];
    for (const truncDir of scanResult.truncatedDirs) {
      const realTrunc = safeRealpathStrict(truncDir) ?? path.resolve(truncDir);
      if (protectAncestorsOf.some((keep) => isPosixSubpath(realTrunc, keep))) {
        throw createSandboxUnavailableError(
          `Standalone bwrap fail-closed: scan truncated on required directory ${realTrunc}`,
        );
      }
      truncRealDirs.push(realTrunc);
    }
    const collapsed = collapseTruncatedDirs(truncRealDirs, realCwd, protectAncestorsOf);
    extraDenyReadMasks.push(...collapsed);
  }

  // Apply denyRead masks LAST (last-mount-wins guarantees unreadable & unwritable).
  const hostGitconfigAbs = path.join(hostHomeDir, '.gitconfig');
  const hostGitconfigReal = safeRealpathStrict(hostGitconfigAbs);
  const denyReadEntries: string[] = [
    ...DEFAULT_SENSITIVE_READ_PATTERNS,
    ...HOST_HOME_CLI_CREDENTIAL_PATHS,
    ...extraDenyReadMasks,
    ...envDenyReadEntries,
    ...(bw.denyReadPaths ?? []),
  ];
  const denyReadTargets = collectResolvedMasks(
    denyReadEntries,
    realCwd,
    hostHomeDir,
    scanResult.items,
    protectAncestorsOf,
  );
  for (const target of denyReadTargets) {
    if (boundProxySocks.has(target.realPath)) continue;
    if (target.isDirectory) {
      args.push('--perms', '0000', '--tmpfs', target.realPath);
    } else if (hostGitconfigReal && target.realPath === hostGitconfigReal && !isExplicitlyDeniedRead(hostGitconfigAbs)) {
      args.push('--ro-bind', getEmptyReadOnlyMaskFile(), target.realPath);
    } else {
      args.push('--ro-bind', '/dev/null', target.realPath);
    }
  }

  args.push('--chdir', realCwd, '--', spec.targetBin, ...spec.prefixArgs, ...forwardedArgs);
  return { bin: bw.bwrapBin, args };
}

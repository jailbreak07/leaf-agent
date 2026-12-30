import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SYSTEM_PROTECTED_ROOTS,
  collectHostRuntimeDenyReadMasks,
  createExplicitDenyReadMatcher,
  isExplicitStrictSandboxRequested,
  parseSandboxDenyReadEnv,
  safeRealpathStrict,
} from '../../../../platform/src/index.ts';
import {
  UnsupportedOptionError,
  type HarnessCapabilities,
  type HarnessOpenOptions,
  type HarnessSandboxMode,
} from '../../contracts/driver.ts';
import type { SeededHomeHandle } from '../../spawner/home-seeder.ts';
import {
  probeStandaloneBwrap,
  probeStandaloneSeatbelt,
  type AcpSandboxFilterSpec,
  type BwrapReadOnlySpec,
  type StandaloneReadOnlySeatbeltOptions,
} from '../envelope-launcher.ts';
import { createSandboxUnavailableError } from '../sandbox-policy.ts';

const SANDBOX_WRAPPER_BIN_RE = /(?:^|[\/\\])(?:bwrap|sandbox-exec)(?:\.exe)?$/i;

const ACP_RUNTIME_IDS = new Set([
  'opencode',
  'antigravity',
  'qoder',
  'codebuddy',
  'grok',
  'kimi',
  'devin',
  'minimax-code',
  'bub',
  'vibe',
]);

function collectAbsoluteExistingPaths(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const val of values) {
    if (!val || !path.isAbsolute(val)) continue;
    try {
      fs.lstatSync(val);
      out.push(val);
    } catch {
      // Not an existing path
    }
  }
  return out;
}

function collectIsolatedWritablePaths(
  preparedTmpDir: string | null,
  sanitizedEnv: NodeJS.ProcessEnv,
  seededHome: SeededHomeHandle | null,
): string[] {
  const hostHome = (() => {
    try {
      return fs.realpathSync(os.homedir());
    } catch {
      return path.resolve(os.homedir());
    }
  })();
  const writablePaths: string[] = [];
  const pushSafeWritableDir = (raw: string | null | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    try {
      const real = fs.realpathSync(path.resolve(trimmed));
      if (
        SYSTEM_PROTECTED_ROOTS.has(real) ||
        real === '/private/tmp' ||
        real === '/private/var' ||
        real === hostHome ||
        !fs.statSync(real).isDirectory()
      ) {
        return;
      }
      if (!writablePaths.includes(real)) writablePaths.push(real);
    } catch {
      // Ignore nonexistent dir
    }
  };
  pushSafeWritableDir(preparedTmpDir);
  if (sanitizedEnv.TMPDIR && sanitizedEnv.TMPDIR !== '/tmp' && sanitizedEnv.TMPDIR !== '/private/tmp') {
    pushSafeWritableDir(sanitizedEnv.TMPDIR);
  }
  const candidateHome = seededHome?.homeDir ?? sanitizedEnv.HOME?.trim();
  pushSafeWritableDir(candidateHome);
  return writablePaths;
}

function parseLoopbackProxyPort(env: NodeJS.ProcessEnv): number | undefined {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
        continue;
      }
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return port;
      }
    } catch {
      // Ignore malformed proxy URL
    }
  }
  return undefined;
}

interface SandboxContext {
  driverId: string;
  capabilities: HarnessCapabilities;
  options: HarnessOpenOptions;
  effectiveSandboxMode: HarnessSandboxMode;
  alreadySandboxed: boolean;
}

export function assertVerifiedOarSandbox({
  driverId, capabilities, options, effectiveSandboxMode, alreadySandboxed,
}: SandboxContext): void {
  const requiresVerifiedSandbox =
    effectiveSandboxMode === 'workspace_write' ||
    effectiveSandboxMode === 'read_only' ||
    options.requireNativeSandbox === true;
  const mustFailClosedSandbox =
    Boolean(capabilities.refusedOptions.nativeSandbox) || options.requireNativeSandbox === true;
  if (
    requiresVerifiedSandbox &&
    mustFailClosedSandbox &&
    !capabilities.supportsNativeSandbox &&
    !alreadySandboxed
  ) {
    throw new UnsupportedOptionError(
      driverId,
      'nativeSandbox',
      capabilities.refusedOptions.nativeSandbox ??
        `sandboxMode "${effectiveSandboxMode}" requires supportsNativeSandbox=true or a sandboxed launchWrapper`,
    );
  }
}

interface LauncherContext extends SandboxContext {
  runtimeId: string;
  effectivePlatform: NodeJS.Platform;
  hostEnv: NodeJS.ProcessEnv;
  sanitizedEnv: NodeJS.ProcessEnv;
  tmpDir: string | null;
  seededHome: SeededHomeHandle | null;
  targetBin: string;
  prefixArgs: readonly string[];
  launchCwd: string;
  isSupervised: boolean;
}

export function resolveLauncherSandbox(context: LauncherContext) {
  const {
    driverId, runtimeId, capabilities, options, effectiveSandboxMode, effectivePlatform,
    hostEnv, sanitizedEnv, tmpDir, seededHome, targetBin, prefixArgs, launchCwd, isSupervised,
  } = context;
  const isReadOnlyOrPlan = effectiveSandboxMode === 'read_only';
  let alreadySandboxed = context.alreadySandboxed;
  let bwrapReadOnly: BwrapReadOnlySpec | undefined;
  let seatbeltSandboxExecBin: string | undefined;
  let seatbeltWritablePaths: string[] | undefined;
  let seatbeltOptions: StandaloneReadOnlySeatbeltOptions | undefined;

  if (SANDBOX_WRAPPER_BIN_RE.test(targetBin)) {
    alreadySandboxed = true;
  }

  const leafMode = (hostEnv.LEAF_MODE ?? sanitizedEnv.LEAF_MODE)?.trim().toLowerCase();
  const strict = isExplicitStrictSandboxRequested(hostEnv) || isExplicitStrictSandboxRequested(sanitizedEnv);
  const isLocalDesktopMode = (leafMode === 'local' || leafMode === 'desktop') && !strict;
  // An omitted mode defaults to local for inline execution. Seatbelt auth
  // and network exceptions below still require an explicit desktop mode.
  const localInline = (isLocalDesktopMode || (!leafMode && !strict)) && !options.launchWrapper &&
    !hostEnv.LEAF_SANDBOX_DENY_READ?.trim() && !sanitizedEnv.LEAF_SANDBOX_DENY_READ?.trim();
  const needsHostSandbox = effectiveSandboxMode === 'read_only' && !alreadySandboxed &&
    !(localInline && capabilities.supportsNativeSandbox);
  const probe = !needsHostSandbox ? undefined
    : effectivePlatform === 'linux' ? probeStandaloneBwrap(sanitizedEnv, effectivePlatform)
    : effectivePlatform === 'darwin' ? probeStandaloneSeatbelt(effectivePlatform)
    : { available: false as const, reason: `unsupported platform "${effectivePlatform}" without an explicit launchWrapper` };
  if (probe && !probe.available) {
    // Use CLI tool permissions only where we can actually constrain them. Never
    // label this as an OS sandbox or satisfy a requireNativeSandbox request.
    const canUseCli = localInline && !options.requireNativeSandbox && !capabilities.refusedOptions.nativeSandbox &&
      (runtimeId === 'claude' || runtimeId === 'antigravity' || runtimeId === 'opencode');
    if (!canUseCli) {
      throw createSandboxUnavailableError(`[${driverId}] Strict read_only OS sandbox unavailable: ${probe.reason}`);
    }
  }
  if (probe?.available) {
    const writablePaths = collectIsolatedWritablePaths(tmpDir, sanitizedEnv, seededHome);
    const hostHomeDir = safeRealpathStrict(path.resolve(os.homedir())) ?? path.resolve(os.homedir());
    const realLaunchCwd = safeRealpathStrict(path.resolve(launchCwd)) ?? path.resolve(launchCwd);
    const hostDenyReadPaths = parseSandboxDenyReadEnv(hostEnv);
    const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
      hostDenyReadPaths,
      realLaunchCwd,
      hostHomeDir,
    );
    const resolveGrantedPath = (raw: string | undefined): string | null => {
      const trimmed = raw?.trim();
      return trimmed && !isExplicitlyDeniedRead(trimmed)
        ? (safeRealpathStrict(path.resolve(trimmed)) ?? path.resolve(trimmed))
        : null;
    };
    const grantedStateDbReal = resolveGrantedPath(sanitizedEnv.LEAF_STATE_DB);
    const grantedTracesDirReal = resolveGrantedPath(sanitizedEnv.LEAF_TRACES_DIR);
    const hostDenyReadMasks = collectHostRuntimeDenyReadMasks({
      hostEnv,
      childEnv: sanitizedEnv,
      hostHomeDir,
      realWorktreeRoot: realLaunchCwd,
      protectAncestorsOf: [realLaunchCwd, ...writablePaths],
      grantedStateDbReal,
      grantedTracesDirReal,
      skipDevShmHomes: effectivePlatform === 'linux',
    });
    const readOnlyPaths = [
      ...new Set([
        ...collectAbsoluteExistingPaths([targetBin, ...prefixArgs]),
        ...(options.additionalReadOnlyDirs ?? []).map((p) => p.trim()).filter(Boolean),
      ]),
    ];

    if ('bwrapBin' in probe) {
      bwrapReadOnly = {
        bwrapBin: probe.bwrapBin,
        cwd: launchCwd,
        writablePaths,
        readOnlyPaths,
        denyReadPaths: hostDenyReadPaths,
        hostDenyReadMasks,
        hostHomeDir,
      };
    } else {
      const loopbackProxyPort = parseLoopbackProxyPort(sanitizedEnv);
      const usesInheritedHostHome = !seededHome || seededHome.mode === 'inherit';
      const localAgy = runtimeId === 'antigravity' && Boolean(options.homeIsolation?.agyLoginDir);
      seatbeltSandboxExecBin = probe.sandboxExecBin;
      seatbeltWritablePaths = writablePaths;
      seatbeltOptions = {
        cwd: launchCwd,
        readOnlyPaths,
        targetBin,
        env: sanitizedEnv,
        hostEnv,
        homeDir: hostHomeDir,
        denyReadPaths: hostDenyReadPaths,
        hostDenyReadMasks,
        ...(loopbackProxyPort !== undefined
          ? {
              allowNetwork: true,
              allowedHosts: [`localhost:${loopbackProxyPort}`],
              egressProxyPort: loopbackProxyPort,
            }
          : { allowNetwork: isLocalDesktopMode }),
        ...(isLocalDesktopMode && (usesInheritedHostHome || localAgy)
          ? {
              allowLocalCliAuth: true,
              // File-backed agy logins are already isolated. Keep only macOS Keychain access.
              localCliRuntimeId: localAgy ? undefined : runtimeId,
            }
          : {}),
      };
    }
    alreadySandboxed = true;
  }

  assertVerifiedOarSandbox({ driverId, capabilities, options, effectiveSandboxMode, alreadySandboxed });

  let acpFilter: AcpSandboxFilterSpec | undefined;
  if (ACP_RUNTIME_IDS.has(runtimeId) && (alreadySandboxed || isReadOnlyOrPlan || isSupervised)) {
    acpFilter = {
      disableHostTerminal: true,
      cancelPermissions: isReadOnlyOrPlan || isSupervised,
      ...(runtimeId === 'antigravity' && isReadOnlyOrPlan && !alreadySandboxed
        ? { stripAgyPermissionBypass: true } : {}),
    };
  }

  return { alreadySandboxed, bwrapReadOnly, acpFilter, seatbeltSandboxExecBin, seatbeltWritablePaths, seatbeltOptions };
}

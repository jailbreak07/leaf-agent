// Zero-fork ProcessEnvelope runtime launcher and host control-dir manager for `@botiverse/oar`.
// Invoked via static 0755 `packages/harness/bin/leaf-oar-launcher(.cmd)` (`noexec` /tmp safe)
// with a private 0700 host control dir OUTSIDE the child's writable TMPDIR.
// Zero top-level await; imports only @leaf/platform barrel, ./sandbox-policy.ts, and ./envelope-launcher/*.ts.

import { isMainModuleUrl, sweepStaleLauncherControlDirs } from '../../../platform/src/index.ts';
import {
  createLauncherControlDirFrom,
  resolveEnvelopeLauncherPathFrom,
  resolveStaticLauncherShimPathFrom,
  type CreateLauncherControlDirParams,
  type LauncherControlDirHandle,
} from './envelope-launcher/control-dir.ts';
import { runLauncher, writeLauncherError } from './envelope-launcher/runtime.ts';

export * from './sandbox-policy.ts';
export { sweepStaleLauncherControlDirs };

export {
  LEAF_OAR_ENVELOPE_SPEC_ENV,
  LEAF_OAR_LAUNCHER_PATH_ENV,
  LEAF_OAR_NODE_BIN_ENV,
  readLauncherMetaSync,
  resolveWindowsLauncherShim,
  type EnvelopeLaunchMeta,
  type LauncherControlDirHandle,
} from './envelope-launcher/control-dir.ts';

export {
  DEFAULT_LAUNCHER_SPEC_GRACE_MS,
  LAUNCHER_KILL_GRACE_MARGIN_MS,
  terminateInFlightLauncherFromMeta,
  terminateLauncherPid,
  trackCodexEnvelopeTurn,
  watchAndTerminateInFlightLauncher,
  type TerminateLauncherIdentityOptions,
} from './envelope-launcher/process-reaper.ts';

export { prepareOarSandboxPaths } from './envelope-launcher/runtime.ts';

export function resolveEnvelopeLauncherPath(): string {
  return resolveEnvelopeLauncherPathFrom(import.meta.url);
}

export function resolveStaticLauncherShimPath(platform: NodeJS.Platform = process.platform): string {
  return resolveStaticLauncherShimPathFrom(import.meta.url, platform);
}

export function createLauncherControlDir(
  params: CreateLauncherControlDirParams,
): Promise<LauncherControlDirHandle> {
  return createLauncherControlDirFrom(import.meta.url, params);
}

if (isMainModuleUrl(import.meta.url)) {
  void runLauncher().catch((error) => {
    writeLauncherError(error);
    process.exit(1);
  });
}

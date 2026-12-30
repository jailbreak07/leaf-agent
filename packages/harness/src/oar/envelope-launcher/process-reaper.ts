// Verified process-identity termination, Codex detached turn tracking, and in-flight
// launcher/descendant reaping for `@botiverse/oar` ProcessEnvelope launches.
// Zero top-level await.

import fs from 'node:fs';
import {
  hasProcessEnvelopeId,
  isProcessAlive,
  readLinuxProcessChildren,
  readProcessIdentity,
  reapProcessTree,
  signalPidVerified,
  sweepProcessEnvelopeFallback,
  verifyProcessIdentity,
  type ProcessIdentity,
} from '../../../../platform/src/index.ts';
import { readLauncherMetaSync, type EnvelopeLaunchMeta } from './control-dir.ts';

export interface TerminateLauncherIdentityOptions {
  readonly launcherStartTime?: string | null;
  readonly childStartTime?: string | null;
  /** When true (e.g. disk `meta.json` recovery), refuses unverified child SIGKILL if both `envelopeId` and `childStartTime` are absent. */
  readonly requireVerifiedChild?: boolean;
}

export const DEFAULT_LAUNCHER_SPEC_GRACE_MS = 1_500;
export const LAUNCHER_KILL_GRACE_MARGIN_MS = 750;

/**
 * OAR sees the launcher as its root. The envelope's detached Codex process
 * looks like a pre-existing external process group, so OAR spares its entire
 * subtree. Repeat the ownership check at the verified inner CLI boundary.
 */
export function trackCodexEnvelopeTurn(meta: EnvelopeLaunchMeta | null) {
  if (process.platform !== 'linux' || !meta?.pid || !meta.envelopeId) return;
  let root = readProcessIdentity(meta.pid);
  if (!root || root.ppid !== meta.launcherPid || !hasProcessEnvelopeId(root.pid, meta.envelopeId)) return;
  try {
    if (fs.readlinkSync(`/proc/${root.pid}/exe`).endsWith('/leaf-proc')) {
      const children = readLinuxProcessChildren(root);
      if (children?.length !== 1) return;
      root = children[0]!;
    }
  } catch { return; }
  const cli = root;
  if (cli.pgid !== cli.pid) return;
  // Follow in-group CLI wrappers, but never descend into an earlier detached
  // job (including an MCP server). An incomplete baseline proves nothing.
  const before = new Set<number>();
  const parents = [cli];
  // Only processes already carrying the CLI protocol may be launch wrappers.
  // Never follow a helper's new children or a new group created by an old PID.
  try {
    const output = (pid: number) => fs.readlinkSync(`/proc/${pid}/fd/1`);
    const stream = output(cli.pid);
    for (const parent of parents) {
      const children = readLinuxProcessChildren(parent);
      if (!children) return;
      for (const child of children) {
        before.add(child.pid);
        if (child.pgid === cli.pgid && output(child.pid) === stream) parents.push(child);
      }
    }
  } catch { return; }
  let targets: ProcessIdentity[] | undefined;
  return {
    abort() {
      targets ??= parents.flatMap(parent => readLinuxProcessChildren(parent) ?? [])
        .filter(child => child.pid === child.pgid && !before.has(child.pid));
    },
    cancelled() {
      for (const child of targets ?? []) {
        reapProcessTree(child.pid, { expectedStartTime: child.startTime, detached: true, graceMs: 250 });
      }
    },
  };
}

async function reapDetachedChildGroupSigkill(
  childPid: number | null | undefined,
  envelopeId?: string,
  opts: {
    childIdentity?: ProcessIdentity | null;
    requireVerifiedChild?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const hasValidChild = typeof childPid === 'number' && Number.isInteger(childPid) && childPid > 1;
  const normalizedEnvId = typeof envelopeId === 'string' && envelopeId.trim() ? envelopeId.trim() : undefined;

  if (normalizedEnvId) {
    if (platform === 'win32') {
      await sweepProcessEnvelopeFallback({
        envelopeId: normalizedEnvId,
        ...(hasValidChild ? { rootPid: childPid } : {}),
        ...(opts.childIdentity ? { rootIdentity: opts.childIdentity } : {}),
        reason: 'explicit-stop',
        graceMs: 250,
        drainTimeoutMs: 2_000,
        platform: 'win32',
      }).catch(() => {});
      return;
    }

    if (opts.childIdentity) {
      await sweepProcessEnvelopeFallback({
        envelopeId: normalizedEnvId,
        ...(hasValidChild ? { rootPid: childPid, rootPgid: childPid } : {}),
        rootIdentity: opts.childIdentity,
        reason: 'explicit-stop',
        graceMs: 100,
        drainTimeoutMs: 2_000,
        platform,
      }).catch(() => {});
      return;
    }

    if (hasValidChild) {
      const liveChild = readProcessIdentity(childPid, { platform });
      if (!liveChild) {
        // Child leader already exited; sweep surviving same-pgid & LEAF_ENVELOPE_ID orphans
        // with `reason: 'child-exit'` so any recycled untagged `childPid` is blocked.
        await sweepProcessEnvelopeFallback({
          envelopeId: normalizedEnvId,
          rootPgid: childPid,
          reason: 'child-exit',
          graceMs: 100,
          drainTimeoutMs: 2_000,
          platform,
        }).catch(() => {});
        return;
      }
      if (hasProcessEnvelopeId(childPid, normalizedEnvId)) {
        await sweepProcessEnvelopeFallback({
          envelopeId: normalizedEnvId,
          rootPid: childPid,
          rootPgid: childPid,
          rootIdentity: liveChild,
          reason: 'explicit-stop',
          graceMs: 100,
          drainTimeoutMs: 2_000,
          platform,
        }).catch(() => {});
        return;
      }
      // `childPid` is alive without matching `LEAF_ENVELOPE_ID` -> PID was recycled!
      // Block `childPid` & `-childPid` expansion and sweep ONLY verified `LEAF_ENVELOPE_ID` members.
      await sweepProcessEnvelopeFallback({
        envelopeId: normalizedEnvId,
        rootIdentity: { pid: childPid, startTime: `${liveChild.startTime}-recycled` },
        reason: 'explicit-stop',
        graceMs: 100,
        drainTimeoutMs: 2_000,
        platform,
      }).catch(() => {});
      return;
    }

    await sweepProcessEnvelopeFallback({
      envelopeId: normalizedEnvId,
      reason: 'explicit-stop',
      graceMs: 100,
      drainTimeoutMs: 2_000,
      platform,
    }).catch(() => {});
    return;
  }

  if (!hasValidChild) return;

  const expectedChild = opts.childIdentity ?? null;
  if (!expectedChild) {
    // Without `envelopeId` or a verified `(pid, startTime)` identity, refuse blind `SIGKILL`.
    if (opts.requireVerifiedChild) return;
    return;
  }

  const currentChild = readProcessIdentity(childPid, { platform });
  if (!currentChild || !verifyProcessIdentity(expectedChild, currentChild)) {
    return;
  }

  if (platform === 'win32') {
    reapProcessTree(childPid, {
      detached: true,
      graceMs: 250,
      expectedStartTime: expectedChild.startTime,
    });
    return;
  }

  try {
    process.kill(-childPid, 'SIGKILL');
  } catch {
    // Process group already exited or child is not group leader
  }
  signalPidVerified(expectedChild, 'SIGKILL');
}

/**
 * Terminates an in-flight envelope-launcher process (SIGTERM -> bounded SIGKILL) and waits briefly for exit.
 * Enforces `(pid, startTime)` and/or `envelopeId` verification before signaling either `launcherPid` or
 * `childPid`, preventing PID-wraparound cross-slot kills when a stale `meta.json` or exited leader is reaped.
 */
export async function terminateLauncherPid(
  pid: number,
  graceMs = DEFAULT_LAUNCHER_SPEC_GRACE_MS + LAUNCHER_KILL_GRACE_MARGIN_MS,
  childPid?: number | null,
  envelopeId?: string,
  identityOpts?: TerminateLauncherIdentityOptions,
): Promise<void> {
  const hasValidLauncher = Number.isInteger(pid) && pid > 1;
  const hasValidChild = typeof childPid === 'number' && Number.isInteger(childPid) && childPid > 1;
  const normalizedEnvId = typeof envelopeId === 'string' && envelopeId.trim() ? envelopeId.trim() : undefined;
  const launcherStartTime =
    typeof identityOpts?.launcherStartTime === 'string' && identityOpts.launcherStartTime.trim()
      ? identityOpts.launcherStartTime.trim()
      : null;
  const childStartTime =
    typeof identityOpts?.childStartTime === 'string' && identityOpts.childStartTime.trim()
      ? identityOpts.childStartTime.trim()
      : null;
  const requireVerifiedChild = Boolean(identityOpts?.requireVerifiedChild);

  const expectedChildIdentity: ProcessIdentity | null = hasValidChild
    ? childStartTime
      ? { pid: childPid, startTime: childStartTime }
      : requireVerifiedChild
        ? null
        : readProcessIdentity(childPid)
    : null;

  const hasChildTarget = hasValidChild || Boolean(normalizedEnvId);
  const reapChild = () =>
    reapDetachedChildGroupSigkill(childPid, normalizedEnvId, {
      childIdentity: expectedChildIdentity,
      requireVerifiedChild: true,
    });

  const supportsIdentityProbe =
    process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32';
  const expectedLauncherIdentity: ProcessIdentity | null = hasValidLauncher
    ? launcherStartTime
      ? { pid, startTime: launcherStartTime }
      : readProcessIdentity(pid)
    : null;

  const isLauncherVerifiedAlive = (): boolean => {
    if (!hasValidLauncher) return false;
    if (expectedLauncherIdentity) {
      return verifyProcessIdentity(expectedLauncherIdentity, readProcessIdentity(pid));
    }
    if (launcherStartTime || supportsIdentityProbe) return false;
    return isProcessAlive(pid);
  };

  if (!isLauncherVerifiedAlive()) {
    if (hasChildTarget) await reapChild();
    return;
  }

  if (expectedLauncherIdentity) {
    const termRes = signalPidVerified(expectedLauncherIdentity, 'SIGTERM');
    if (termRes !== 'signaled') {
      if (hasChildTarget) await reapChild();
      return;
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      if (hasChildTarget) await reapChild();
      return;
    }
  }

  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    if (!isLauncherVerifiedAlive()) {
      // On Windows, process.kill(pid, 'SIGTERM') calls TerminateProcess abruptly without
      // invoking the launcher's SIGTERM listener, so always sweep any surviving child tree.
      if (process.platform === 'win32' && hasChildTarget) {
        await reapChild();
      }
      return;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 25);
      t.unref?.();
    });
  }

  if (expectedLauncherIdentity) {
    signalPidVerified(expectedLauncherIdentity, 'SIGKILL');
  }
  if (hasChildTarget) {
    await reapChild();
  }
}

export async function terminateInFlightLauncherFromMeta(
  metaPath: string | null,
  waitForMetaMs = 400,
  graceMs = DEFAULT_LAUNCHER_SPEC_GRACE_MS + LAUNCHER_KILL_GRACE_MARGIN_MS,
): Promise<void> {
  if (!metaPath) return;
  const deadline = Date.now() + waitForMetaMs;
  let meta = readLauncherMetaSync(metaPath);
  while (!meta && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 20);
      t.unref?.();
    });
    meta = readLauncherMetaSync(metaPath);
  }
  if (!meta) return;
  const launcherPid = typeof meta.launcherPid === 'number' && meta.launcherPid > 1 ? meta.launcherPid : 0;
  const childPid = typeof meta.pid === 'number' && meta.pid > 1 ? meta.pid : null;
  const envelopeId = typeof meta.envelopeId === 'string' && meta.envelopeId.trim() ? meta.envelopeId.trim() : undefined;
  const launcherStartTime =
    typeof meta.launcherStartTime === 'string' && meta.launcherStartTime.trim() ? meta.launcherStartTime.trim() : null;
  const childStartTime =
    typeof meta.startTime === 'string' && meta.startTime.trim() ? meta.startTime.trim() : null;
  if (launcherPid > 1 || childPid !== null || Boolean(envelopeId)) {
    await terminateLauncherPid(launcherPid, graceMs, childPid, envelopeId, {
      launcherStartTime,
      childStartTime,
      requireVerifiedChild: true,
    });
  }
}

export async function watchAndTerminateInFlightLauncher(
  metaPath: string | null,
  isSettled: () => boolean,
  graceMs = DEFAULT_LAUNCHER_SPEC_GRACE_MS + LAUNCHER_KILL_GRACE_MARGIN_MS,
): Promise<void> {
  if (!metaPath) return;
  const terminatedLaunchers = new Set<string>();
  const sweepOnce = async (): Promise<void> => {
    const meta = readLauncherMetaSync(metaPath);
    if (!meta) return;
    const lPid = typeof meta.launcherPid === 'number' && meta.launcherPid > 1 ? meta.launcherPid : 0;
    const cPid = typeof meta.pid === 'number' && meta.pid > 1 ? meta.pid : null;
    const envId = typeof meta.envelopeId === 'string' && meta.envelopeId.trim() ? meta.envelopeId.trim() : undefined;
    const lStart =
      typeof meta.launcherStartTime === 'string' && meta.launcherStartTime.trim()
        ? meta.launcherStartTime.trim()
        : null;
    const cStart =
      typeof meta.startTime === 'string' && meta.startTime.trim() ? meta.startTime.trim() : null;
    const launcherKey = `${lPid}:${lStart ?? ''}`;
    if (lPid > 1 && !terminatedLaunchers.has(launcherKey)) {
      terminatedLaunchers.add(launcherKey);
      await terminateLauncherPid(lPid, graceMs, cPid, envId, {
        launcherStartTime: lStart,
        childStartTime: cStart,
        requireVerifiedChild: true,
      });
    } else if (lPid <= 1 && (cPid !== null || Boolean(envId))) {
      await terminateLauncherPid(0, graceMs, cPid, envId, {
        childStartTime: cStart,
        requireVerifiedChild: true,
      });
    }
  };

  while (!isSettled()) {
    await sweepOnce();
    if (isSettled()) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 20);
      t.unref?.();
    });
  }
  await sweepOnce();
}

// Official CLI read-only auth-status subprocess execution (sync and async)
// across host and isolated runtime-pool home candidates.

import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  allowsLocalAmbientCliEnv,
  reapExitedProcessGroup,
  reapProcessTree,
  resolveWindowsDirectLaunch,
  stripAnsiEscapeSequences,
  withCliRuntimeOnPath,
} from '../../../../platform/src/index.ts';
import type { PassiveCliModelOption } from '../cli-models.ts';
import {
  buildIsolatedCliProbeEnv,
  resolveCliAuthProbeHomeCandidates,
  type CliAuthProbeHomeCandidate,
} from '../cli-pool-homes.ts';
import { sanitizeCliProbeEnvWithOptions } from '../cli-probe-env.ts';
import { getEnvVar, normalizePathKey } from '../platform-paths.ts';
import type {
  CliAuthStatusProbeOutput,
  CliAuthStatusProbeRequest,
  CliAuthStatusProber,
  CodingCliAuthStatus,
  CodingCliDiscovery,
} from '../types.ts';
import {
  INVALID_AUTH_STATUS_RE,
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  detectLocalCliAuthEnvVar,
  parseAgyModelsOutput,
  parseOfficialCliAuthStatusOutput,
  parsePiModelsOutput,
  resolveCliAuthProbeTimeoutMs,
  summarizeCliProbeCrashStderr,
  type OfficialCliAuthCommandSpec,
} from './cli-auth-parser.ts';
import {
  formatCliVersionUnsupportedNote,
  probeOarCliInstallationVersion,
  shouldCheckOarCliInstallationVersion,
  type OarCliInstallationVersionCheck,
} from './oar-installation.ts';

const MAX_CLI_AUTH_PROBE_BUFFER_BYTES = 64 * 1024;

export interface OfficialCliAuthProbeOptions {
  homeDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  cliAuthProbe?: CliAuthStatusProber;
  skipCliAuthProbe?: boolean;
  cliAuthProbeTimeoutMs?: number;
  deadline?: number;
  preserveAmbientProviderKeys?: boolean;
}

function prepareOfficialCliAuthLaunch(
  req: CliAuthStatusProbeRequest,
): { pairedEnv: NodeJS.ProcessEnv; bin: string; args: string[]; windowsVerbatimArguments?: boolean } | null {
  let pairedEnv = withCliRuntimeOnPath(req.binaryPath, req.env, { platform: req.platform });
  if (req.platform === process.platform && typeof process.execPath === 'string' && process.execPath.trim()) {
    const hostNodeDir = path.dirname(process.execPath);
    const pathKey =
      req.platform === 'win32'
        ? (Object.keys(pairedEnv).find((k) => k.toLowerCase() === 'path') ?? 'Path')
        : 'PATH';
    const sep = req.platform === 'win32' ? ';' : path.delimiter;
    const rawPath = pairedEnv[pathKey] ?? '';
    const segments = rawPath
      .split(sep)
      .map((s) => s.trim())
      .filter(Boolean);
    const sameDir = (a: string, b: string) =>
      req.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (!segments.some((s) => sameDir(s, hostNodeDir))) {
      pairedEnv = {
        ...pairedEnv,
        [pathKey]: segments.length > 0 ? `${rawPath}${sep}${hostNodeDir}` : hostNodeDir,
      };
    }
  }
  try {
    const launch = resolveWindowsDirectLaunch(req.binaryPath, req.args, {
      platform: req.platform,
      env: pairedEnv,
      allowPs1Fallback: true,
    });
    return {
      pairedEnv,
      bin: launch.bin,
      args: launch.args,
      ...(launch.windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments: launch.windowsVerbatimArguments }
        : {}),
    };
  } catch {
    return null;
  }
}

function defaultOfficialCliAuthProbe(req: CliAuthStatusProbeRequest): CliAuthStatusProbeOutput | null {
  const launch = prepareOfficialCliAuthLaunch(req);
  if (!launch) return null;

  const res = spawnSync(launch.bin, launch.args, {
    env: launch.pairedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: req.timeoutMs,
    maxBuffer: MAX_CLI_AUTH_PROBE_BUFFER_BYTES,
    windowsHide: true,
    windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
  });

  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === 'ENOENT' || errCode === 'EACCES' || errCode === 'ENOEXEC') {
    return null;
  }
  const timedOut = errCode === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  if (res.error && !timedOut && errCode !== 'ENOBUFS') {
    return null;
  }

  return {
    exitCode: typeof res.status === 'number' ? res.status : null,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    ...(timedOut ? { timedOut: true } : {}),
  };
}

async function defaultOfficialCliAuthProbeAsync(
  req: CliAuthStatusProbeRequest,
  signal?: AbortSignal,
): Promise<CliAuthStatusProbeOutput | null> {
  if (signal?.aborted) return null;
  const launch = prepareOfficialCliAuthLaunch(req);
  if (!launch) return null;

  return await new Promise<CliAuthStatusProbeOutput | null>((resolve) => {
    let child;
    try {
      child = spawn(launch.bin, launch.args, {
        detached: process.platform !== 'win32',
        env: launch.pairedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: Boolean(launch.windowsVerbatimArguments),
      });
    } catch {
      resolve(null);
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const append = (target: Buffer[], chunk: Buffer): void => {
      if (totalBytes >= MAX_CLI_AUTH_PROBE_BUFFER_BYTES) return;
      const remaining = MAX_CLI_AUTH_PROBE_BUFFER_BYTES - totalBytes;
      const clipped = chunk.subarray(0, remaining);
      target.push(clipped);
      totalBytes += clipped.length;
    };
    child.stdout?.on('data', (chunk: Buffer) => append(stdout, Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, Buffer.from(chunk)));
    // Own cancellation here. Passing signal to spawn would kill a Windows
    // shim before taskkill /T could follow its children.
    const terminate = (): void => {
      if (timedOut) return;
      timedOut = true;
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', terminate);
      if (process.platform === 'win32') {
        // The live child handle identifies this process. Avoid synchronous
        // PowerShell identity queries on the request's timeout path.
        if (child.exitCode === null && child.signalCode === null) {
          reapExitedProcessGroup(child.pid, { platform: 'win32' });
        }
      } else {
        // Keep the verified group escalation even if the leader exits first.
        reapProcessTree(child.pid, { detached: true, graceMs: 50 });
      }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }, process.platform === 'win32' ? 1_000 : 100);
      killTimer.unref?.();
      // A grandchild can hold either pipe open after the launcher exits.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ exitCode: null, stdout: '', stderr: '', timedOut: true });
    };
    const timeoutTimer = setTimeout(terminate, req.timeoutMs);
    timeoutTimer.unref?.();
    signal?.addEventListener('abort', terminate, { once: true });
    const finish = (code: number | null, signalName: NodeJS.Signals | null): void => {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener('abort', terminate);
      if (timedOut) return;
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        ...(signalName === 'SIGTERM' || signalName === 'SIGKILL' ? { timedOut: true } : {}),
      });
    };
    child.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'ENOEXEC') {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener('abort', terminate);
        resolve(null);
      }
    });
    child.once('close', finish);
  });
}

function buildOfficialCliAuthProbeRequest(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  spec: OfficialCliAuthCommandSpec,
  opts: {
    homeDir: string;
    env: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    cliAuthProbeTimeoutMs?: number;
    preserveAmbientProviderKeys?: boolean;
  },
): CliAuthStatusProbeRequest {
  const timeoutMs = resolveCliAuthProbeTimeoutMs(cliId, {
    binaryPath,
    platform: opts.platform,
    timeoutOverrideMs: opts.cliAuthProbeTimeoutMs,
  });
  const probeEnv = sanitizeCliProbeEnvWithOptions(opts.env, {
    preserveAmbientProviderKeys: opts.preserveAmbientProviderKeys,
  });
  if (opts.homeDir) {
    if (opts.platform === 'win32') {
      if (!getEnvVar(probeEnv, 'USERPROFILE', 'win32')?.trim()) {
        probeEnv.USERPROFILE = opts.homeDir;
      }
    } else if (!getEnvVar(probeEnv, 'HOME', opts.platform)?.trim()) {
      probeEnv.HOME = opts.homeDir;
    }
  }
  if (cliId === 'pi') {
    const oarPiAgentDir = getEnvVar(probeEnv, 'OAR_PI_AGENT_DIR', opts.platform)?.trim();
    if (oarPiAgentDir && !getEnvVar(probeEnv, 'PI_CODING_AGENT_DIR', opts.platform)?.trim()) {
      probeEnv.PI_CODING_AGENT_DIR = oarPiAgentDir;
    }
  }
  if (spec.extraEnv) {
    for (const [key, value] of Object.entries(spec.extraEnv)) {
      if (!getEnvVar(probeEnv, key, opts.platform)?.trim()) {
        probeEnv[key] = value;
      }
    }
  }
  return {
    cliId,
    binaryPath,
    args: spec.args,
    env: probeEnv,
    platform: opts.platform,
    timeoutMs,
  };
}

function resolveOfficialCliAuthSpec(
  cliId: CodingCliDiscovery['id'],
  opts: OfficialCliAuthProbeOptions,
): OfficialCliAuthCommandSpec | null {
  const spec = OFFICIAL_CLI_AUTH_STATUS_COMMANDS[cliId];
  if (!spec) return null;
  if (
    opts.skipCliAuthProbe ||
    getEnvVar(opts.env, 'LEAF_SKIP_CLI_AUTH_PROBE', opts.platform)?.trim() === '1'
  ) {
    return null;
  }
  return spec;
}

function resolveEffectiveCliAuthProbeHomeCandidates(
  cliId: CodingCliDiscovery['id'],
  opts: OfficialCliAuthProbeOptions,
): readonly CliAuthProbeHomeCandidate[] {
  const candidates = resolveCliAuthProbeHomeCandidates(cliId, opts.env, {
    defaultHomeDir: opts.homeDir,
    platform: opts.platform,
  });
  return candidates.length > 0
    ? candidates
    : [{ homeDir: opts.homeDir, source: 'host_home', isolated: false }];
}

function allowsAmbientProviderEnv(opts: Pick<OfficialCliAuthProbeOptions, 'env' | 'platform' | 'preserveAmbientProviderKeys'>): boolean {
  if (!opts.preserveAmbientProviderKeys) return false;
  return allowsLocalAmbientCliEnv(opts.env);
}

function buildCandidateAuthProbeRequest(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  spec: OfficialCliAuthCommandSpec,
  opts: OfficialCliAuthProbeOptions,
  candidate: CliAuthProbeHomeCandidate,
): CliAuthStatusProbeRequest | null {
  const candidateEnv = buildIsolatedCliProbeEnv(opts.env, candidate, opts.platform);
  // agy models cannot take ACP's --gemini-dir. Leave non-default profiles
  // unconfirmed until the live ACP probe instead of querying a different account.
  const geminiDir = cliId === 'agy' && getEnvVar(candidateEnv, 'GEMINI_HOME', opts.platform);
  if (geminiDir) {
    const win = opts.platform === 'win32';
    const paths = win ? path.win32 : path.posix;
    const home = getEnvVar(candidateEnv, win ? 'USERPROFILE' : 'HOME', opts.platform) || candidate.homeDir;
    if (!home) return null;
    const defaultDir = paths.resolve(home, '.gemini');
    const configuredDir = paths.resolve(geminiDir);
    const isDefault = opts.platform === 'darwin'
      ? normalizePathKey(defaultDir, opts.platform) === normalizePathKey(configuredDir, opts.platform)
      : paths.relative(defaultDir, configuredDir) === '';
    if (!isDefault) return null;
  }
  return buildOfficialCliAuthProbeRequest(cliId, binaryPath, spec, {
    ...opts,
    homeDir: candidate.homeDir,
    // Seeded/runtime-pool homes are managed credentials. Never forward a host
    // API key or cloud credential while probing those isolated accounts.
    preserveAmbientProviderKeys: allowsAmbientProviderEnv(opts) && !candidate.isolated,
    env: candidateEnv,
  });
}

function resolveAmbientAuthFallback(
  cliId: CodingCliDiscovery['id'],
  output: CliAuthStatusProbeOutput | null,
  request: CliAuthStatusProbeRequest,
  opts: OfficialCliAuthProbeOptions,
  candidate: CliAuthProbeHomeCandidate,
): CodingCliAuthStatus | null {
  if (!output || output.timedOut || output.exitCode === null || candidate.isolated || !allowsAmbientProviderEnv(opts)) {
    return null;
  }
  if (!detectLocalCliAuthEnvVar(cliId, request.env, opts.platform)) return null;
  const combined = `${request.env.CLAUDE_CODE_USE_BEDROCK ?? ''}\n${output.stdout ?? ''}\n${output.stderr ?? ''}`;
  if (INVALID_AUTH_STATUS_RE.test(combined)) return null;
  const parsed = parseOfficialCliAuthStatusOutput(cliId, output);
  // Codex (and several API-key-only CLIs) report "Not logged in" because this
  // status command checks the subscription session, even though execution uses
  // the API key. A successful process with an ambient key is still executable.
  if (parsed === 'unauthenticated' || (parsed === 'unknown' && output.exitCode === 0)) {
    return 'authenticated';
  }
  return null;
}

function formatAuthenticatedCliLocator(
  spec: OfficialCliAuthCommandSpec,
  candidate: CliAuthProbeHomeCandidate,
): string {
  return candidate.isolated
    ? `official CLI (${spec.displayCommand}, runtime pool)`
    : `official CLI (${spec.displayCommand})`;
}

/**
 * Invokes an official CLI's own read-only auth-status subcommand (never reads third-party
 * credential files or OS Keychain directly). Returns `'unknown'` when no fast read-only
 * status command exists for that CLI, when probing is skipped, or when status cannot be determined.
 */
export function probeOfficialCliAuthStatus(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  opts: OfficialCliAuthProbeOptions,
): { status: CodingCliAuthStatus; locator: string | null; probeError?: string } {
  const spec = resolveOfficialCliAuthSpec(cliId, opts);
  if (!spec) return { status: 'unknown', locator: null };

  const probeFn = opts.cliAuthProbe ?? (opts.platform === process.platform ? defaultOfficialCliAuthProbe : null);
  if (!probeFn) return { status: 'unknown', locator: null };

  let sawUnauthenticated = false;
  let sawUnknown = false;
  let firstProbeError: string | undefined;

  for (const candidate of resolveEffectiveCliAuthProbeHomeCandidates(cliId, opts)) {
    if (opts.deadline !== undefined && performance.now() >= opts.deadline) return { status: 'unknown', locator: null };
    const req = buildCandidateAuthProbeRequest(cliId, binaryPath, spec, opts, candidate);
    if (!req) {
      sawUnknown = true;
      continue;
    }
    let out: CliAuthStatusProbeOutput | null = null;
    if (opts.deadline !== undefined) {
      const remaining = Math.ceil(opts.deadline - performance.now());
      if (remaining <= 0) return { status: 'unknown', locator: null };
      req.timeoutMs = Math.min(req.timeoutMs, remaining);
    }
    try {
      out = probeFn(req);
    } catch {
      out = null;
    }

    const status = parseOfficialCliAuthStatusOutput(cliId, out);
    const effectiveStatus =
      resolveAmbientAuthFallback(cliId, out, req, opts, candidate) ?? status;
    if (effectiveStatus === 'authenticated') {
      return { status: effectiveStatus, locator: formatAuthenticatedCliLocator(spec, candidate) };
    }
    if (effectiveStatus === 'unauthenticated') {
      sawUnauthenticated = true;
    } else {
      sawUnknown = true;
      firstProbeError ??= summarizeCliProbeCrashStderr(out);
    }
  }

  const finalStatus: CodingCliAuthStatus = sawUnauthenticated && !sawUnknown ? 'unauthenticated' : 'unknown';
  return {
    status: finalStatus,
    locator: null,
    ...(finalStatus === 'unknown' && firstProbeError ? { probeError: firstProbeError } : {}),
  };
}

/**
 * Non-blocking async version of `probeOfficialCliAuthStatus`.
 * Uses `execFile` so multiple CLIs can be probed concurrently without blocking the event loop.
 */
export async function probeOfficialCliAuthStatusAsync(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  opts: OfficialCliAuthProbeOptions & {
    signal?: AbortSignal;
    onAuthenticated?: (candidate: CliAuthProbeHomeCandidate) => void;
  },
): Promise<{
  status: CodingCliAuthStatus;
  locator: string | null;
  probeError?: string;
  version?: string | null;
  installationCode?: 'version_unsupported';
  installationReason?: string;
  subscriptionType?: string;
  subscriptionExpiresAt?: string;
  models?: PassiveCliModelOption[];
}> {
  const spec = resolveOfficialCliAuthSpec(cliId, opts);
  if (!spec) return { status: 'unknown', locator: null };

  const shouldCheckVersion =
    !opts.cliAuthProbe &&
    opts.platform === process.platform &&
    shouldCheckOarCliInstallationVersion(cliId);
  const authAbort = new AbortController();
  const onParentAbort = () => authAbort.abort();
  if (opts.signal?.aborted) {
    authAbort.abort();
  } else {
    opts.signal?.addEventListener('abort', onParentAbort, { once: true });
  }

  let versionCheckResult: OarCliInstallationVersionCheck = { kind: 'unknown', version: null };
  let versionCheckPromise: Promise<OarCliInstallationVersionCheck> | null = null;
  if (shouldCheckVersion && !opts.signal?.aborted) {
    const versionEnv = sanitizeCliProbeEnvWithOptions(opts.env, {
      preserveAmbientProviderKeys: allowsAmbientProviderEnv(opts),
    });
    const versionTimeoutMs = resolveCliAuthProbeTimeoutMs(cliId, {
      binaryPath,
      platform: opts.platform,
      timeoutOverrideMs: opts.cliAuthProbeTimeoutMs,
    });
    versionCheckPromise = probeOarCliInstallationVersion(cliId, binaryPath, {
      env: versionEnv,
      platform: opts.platform,
      timeoutMs: versionTimeoutMs,
      signal: opts.signal,
    }).then((res) => {
      versionCheckResult = res;
      if (res.kind === 'version_unsupported' && !authAbort.signal.aborted) {
        authAbort.abort();
      }
      return res;
    });
  }

  let sawUnauthenticated = false;
  let sawUnknown = false;
  let firstProbeError: string | undefined;

  try {
    for (const candidate of resolveEffectiveCliAuthProbeHomeCandidates(cliId, opts)) {
      if (authAbort.signal.aborted) {
        sawUnknown = true;
        break;
      }
      const req = buildCandidateAuthProbeRequest(cliId, binaryPath, spec, opts, candidate);
      if (!req) {
        sawUnknown = true;
        continue;
      }
      let out: CliAuthStatusProbeOutput | null = null;
      try {
        if (opts.cliAuthProbe) {
          out = await opts.cliAuthProbe(req);
        } else if (opts.platform === process.platform) {
          out = await defaultOfficialCliAuthProbeAsync(req, authAbort.signal);
        }
      } catch {
        out = null;
      }

      if (versionCheckResult.kind === 'version_unsupported') {
        break;
      }

      const status = parseOfficialCliAuthStatusOutput(cliId, out);
      const effectiveStatus =
        resolveAmbientAuthFallback(cliId, out, req, opts, candidate) ?? status;
      if (effectiveStatus === 'authenticated') {
        if (versionCheckPromise) {
          versionCheckResult = await versionCheckPromise;
          if (versionCheckResult.kind === 'version_unsupported') {
            return {
              status: 'unknown',
              locator: null,
              version: versionCheckResult.version,
              installationCode: 'version_unsupported',
              ...(versionCheckResult.reason ? { installationReason: versionCheckResult.reason } : {}),
              probeError: formatCliVersionUnsupportedNote(
                versionCheckResult.version,
                versionCheckResult.reason,
              ),
            };
          }
        }
        const locator = formatAuthenticatedCliLocator(spec, candidate);
        opts.onAuthenticated?.(candidate);
        // Project only subscription facts, never credentials or token expiration.
        const stdout = stripAnsiEscapeSequences(out?.stdout ?? '');
        let plan: unknown, expiry: unknown;
        if (spec.jsonMode && stdout.trimStart().startsWith('{')) {
          try {
            const info = JSON.parse(stdout);
            plan = info.subscriptionType;
            expiry = info.subscriptionExpiresAt;
          } catch { /* Ignore malformed status metadata. */ }
        } else if (cliId === 'devin') {
          const account = stdout.split(/^Account:[ \t]*\r?$/m)[1]?.split(/\r?\n(?=\S)/)[0];
          plan = account?.match(/^[ \t]+Plan:[ \t]*(.+)$/m)?.[1]?.trim();
        }
        const models =
          cliId === 'agy'
            ? parseAgyModelsOutput(stdout)
            : cliId === 'pi'
              ? parsePiModelsOutput(stdout)
              : [];
        return {
          status: effectiveStatus, locator,
          ...(versionCheckResult.version ? { version: versionCheckResult.version } : {}),
          ...(typeof plan === 'string' && /^[a-z][a-z0-9 _-]{0,39}$/i.test(plan) ? { subscriptionType: plan } : {}),
          ...(typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))
            ? { subscriptionExpiresAt: new Date(expiry).toISOString() } : {}),
          ...(models.length > 0 ? { models } : {}),
        };
      }
      if (effectiveStatus === 'unauthenticated') {
        sawUnauthenticated = true;
      } else {
        sawUnknown = true;
        firstProbeError ??= summarizeCliProbeCrashStderr(out);
      }
    }

    if (versionCheckPromise) {
      versionCheckResult = await versionCheckPromise;
    }
    if (versionCheckResult.kind === 'version_unsupported') {
      return {
        status: 'unknown',
        locator: null,
        version: versionCheckResult.version,
        installationCode: 'version_unsupported',
        ...(versionCheckResult.reason ? { installationReason: versionCheckResult.reason } : {}),
        probeError: formatCliVersionUnsupportedNote(
          versionCheckResult.version,
          versionCheckResult.reason,
        ),
      };
    }

    const finalStatus: CodingCliAuthStatus = sawUnauthenticated && !sawUnknown ? 'unauthenticated' : 'unknown';
    return {
      status: finalStatus,
      locator: null,
      ...(versionCheckResult.version ? { version: versionCheckResult.version } : {}),
      ...(finalStatus === 'unknown' && firstProbeError ? { probeError: firstProbeError } : {}),
    };
  } finally {
    opts.signal?.removeEventListener('abort', onParentAbort);
  }
}

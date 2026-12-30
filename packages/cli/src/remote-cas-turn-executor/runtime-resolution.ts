import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from '../cli-output.ts';
import {
  formatPriorTurnsContext,
  sanitizeRemoteSessionId,
  type AcquiredRemoteWorkspace,
  type RemoteWorkspacePriorTurn,
} from '../remote-cas-workspace-manager.ts';
import {
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  RuntimeDriverRegistry,
  computeTurnCapabilityMount,
  formatUnsupportedSandboxMessage,
  invalidateCliProbeDiskCache,
  loadNodeCapabilitiesConfig,
  loadNodeSetupPolicy,
  normalizeCliCatalogId,
  parsePlatformTag,
  parseRemoteModel,
  platformTag,
  remoteRuntimeId,
  resolveNodeCapabilitiesConfigPath,
  sanitizeOutboundText,
  type DiscoveryContext,
  type NodeCapabilitiesConfig,
  type RuntimeDriver,
  type RuntimeEvidence,
  type TurnAssignFrame,
  type TurnCapabilityMount,
  type TurnExecutionOutcome,
  type TurnRequest,
} from '../../../node/src/index.ts';
import type { ParsedRemoteTurnManifest, RemoteCasTurnExecutorOptions } from './types.ts';

type CapabilitiesConfigLoadResult =
  | { status: 'loaded'; config: NodeCapabilitiesConfig }
  | { status: 'missing'; path: string }
  | { status: 'error'; path: string; reason: string };

function loadCapabilitiesConfigStrict(
  opts: RemoteCasTurnExecutorOptions,
  env: NodeJS.ProcessEnv,
): CapabilitiesConfigLoadResult {
  if (opts.capabilitiesConfig !== undefined) {
    return opts.capabilitiesConfig === null
      ? { status: 'missing', path: '<inline:null>' }
      : { status: 'loaded', config: opts.capabilitiesConfig };
  }
  if (opts.capabilitiesConfigPath === false) return { status: 'missing', path: '<disabled>' };

  let configPath: string;
  if (typeof opts.capabilitiesConfigPath === 'string' && opts.capabilitiesConfigPath.trim()) {
    configPath = opts.capabilitiesConfigPath.trim();
  } else {
    const dataDirCapPath = path.join(path.resolve(opts.dataDir), 'node-capabilities.json');
    try {
      fs.lstatSync(dataDirCapPath);
      configPath = dataDirCapPath;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        configPath = resolveNodeCapabilitiesConfigPath({ env });
      } else {
        return { status: 'error', path: dataDirCapPath, reason: errorMessage(err) };
      }
    }
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(configPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing', path: configPath };
    }
    return { status: 'error', path: configPath, reason: errorMessage(err) };
  }
  if (st.isSymbolicLink()) return { status: 'error', path: configPath, reason: 'symlink_not_allowed' };
  if (!st.isFile()) return { status: 'error', path: configPath, reason: 'not_regular_file' };
  try {
    const loaded = loadNodeCapabilitiesConfig({ configPath });
    return loaded ? { status: 'loaded', config: loaded } : { status: 'missing', path: configPath };
  } catch (err: unknown) {
    return { status: 'error', path: configPath, reason: errorMessage(err) };
  }
}

export type VerifyCapabilitiesResult =
  | { ok: true; capabilityMount: TurnCapabilityMount | undefined }
  | { ok: false; outcome: TurnExecutionOutcome };

export function verifyTurnCapabilities(input: {
  opts: RemoteCasTurnExecutorOptions;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  turn: TurnAssignFrame;
  errorOutcome: (error: string, exitAttribution: string) => TurnExecutionOutcome;
}): VerifyCapabilitiesResult {
  const { opts, env, platform, arch, turn, errorOutcome } = input;
  // Fail-closed capability verification: corrupt/symlink config ALWAYS fails closed.
  // Only verified host facts may be requested without node-capabilities.json.
  const capLoad = loadCapabilitiesConfigStrict(opts, env);
  if (capLoad.status === 'error') {
    return {
      ok: false,
      outcome: errorOutcome(
        sanitizeOutboundText(`remote_cas_capability_config_invalid:${capLoad.reason}`),
        'capability_config_invalid',
      ),
    };
  }
  const required = turn.requiredCapabilities ?? [];
  const mismatch = required.find((cap) => parsePlatformTag(cap) && parsePlatformTag(cap) !== platformTag(platform, arch));
  if (mismatch) {
    return {
      ok: false,
      outcome: errorOutcome(`remote_cas_platform_mismatch: ${mismatch} on ${platform}-${arch}`, 'platform_mismatch'),
    };
  }
  let capabilityMount: TurnCapabilityMount | undefined;
  if (required.some((cap) => !parsePlatformTag(cap))) {
    if (capLoad.status === 'missing') {
      return {
        ok: false,
        outcome: errorOutcome(
          'remote_cas_capability_config_missing: requiredCapabilities requested without node-capabilities.json',
          'capability_config_missing',
        ),
      };
    }
    if (capLoad.status === 'loaded') {
      const mountRes = computeTurnCapabilityMount(turn, capLoad.config, {
        platform,
        arch,
        ...(opts.degradedCapabilities !== undefined ? { degradedCapabilities: opts.degradedCapabilities } : {}),
      });
      capabilityMount = mountRes.mount;
      if (!mountRes.allowed) {
        const detail = mountRes.deniedCapabilities
          .map((d) => `${d.capability}:${d.reason}`)
          .join('; ');
        return {
          ok: false,
          outcome: errorOutcome(sanitizeOutboundText(`remote_cas_capability_denied:${detail}`), 'capability_denied'),
        };
      }
    }
  }
  return { ok: true, capabilityMount };
}

function isDriverEvidenceDispatchReady(evidence: RuntimeEvidence | undefined): boolean {
  if (!evidence) return false;
  if (evidence.state !== 'unverified' && evidence.state !== 'verified') return false;
  if (evidence.authenticated === false) return false;
  if (evidence.reasonCode === 'AUTH_REQUIRED') return false;
  return true;
}

export function invalidateRuntimeProbeCaches(
  runtimeId: string,
  discoveryCtx: DiscoveryContext,
  platform: NodeJS.Platform,
  now: () => number,
): void {
  const shortId = remoteRuntimeId(runtimeId);
  if (!shortId) return;
  const candidateIds = new Set<string>([shortId, `cli-${shortId}`]);
  const canonical = normalizeCliCatalogId(shortId);
  if (canonical) candidateIds.add(canonical);
  for (const cliId of candidateIds) {
    invalidateCliProbeDiskCache({
      cliId,
      env: discoveryCtx.env,
      homeDir: discoveryCtx.homeDir,
      platform,
      now,
    });
  }
}

export async function resolveDriverAndModel(input: {
  registry: RuntimeDriverRegistry;
  discoveryCtx: DiscoveryContext;
  capabilityMount?: TurnCapabilityMount;
  sandboxMode: NonNullable<TurnRequest['sandboxMode']>;
  turn: TurnAssignFrame;
  manifest: ParsedRemoteTurnManifest | null;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): Promise<{ driver: RuntimeDriver; model?: string } | null> {
  const { registry, discoveryCtx, turn, manifest, dataDir, env, platform } = input;
  const assigned = parseRemoteModel(turn.model);
  const parsedModel = manifest?.model ? parseRemoteModel(manifest.model) : assigned;
  const agent = remoteRuntimeId(turn.agentType);
  const pins = new Set([
    assigned.driverId, parsedModel.driverId,
    manifest?.runtimeId && remoteRuntimeId(manifest.runtimeId),
    agent === 'default' ? undefined : agent,
  ].filter((id): id is string => Boolean(id)));
  const [id] = pins;
  if (id) {
    const driver = registry.get(id);
    if (!driver || id === 'cursor') throw new Error(`unsupported_remote_runtime:${id}`);
    if (pins.size > 1) throw new Error(`conflicting_remote_runtimes:${[...pins].join(',')}`);
    if (driver.kind === 'cli' && driver.sandboxModes?.includes(input.sandboxMode)) {
      const candidates = await driver.discover(discoveryCtx);
      if (!candidates.length) throw new Error(`unsupported_remote_runtime:${id}`);
    }
    return { driver, ...(parsedModel.model ? { model: parsedModel.model } : {}) };
  }

  const evaluateUnpinnedDriver = async (
    driver: RuntimeDriver,
  ): Promise<'missing' | 'unsupported' | 'unready' | 'ready'> => {
    try {
      const candidates = await driver.discover(discoveryCtx);
      if (candidates.length === 0) return 'missing';
      if (
        !driver.sandboxModes?.includes(input.sandboxMode) ||
        (input.capabilityMount && !driver.supportsCapabilityMount?.(input.capabilityMount))
      ) {
        return 'unsupported';
      }
      for (const candidate of candidates) {
        try {
          const evidence = await driver.inspect(candidate, discoveryCtx);
          if (isDriverEvidenceDispatchReady(evidence)) {
            return 'ready';
          }
        } catch {
          // Treat inspection throw as unready candidate.
        }
      }
      return 'unready';
    } catch {
      return 'missing';
    }
  };

  let unsupported: RuntimeDriver | undefined;
  let unreadyFallback: { driver: RuntimeDriver; model?: string } | undefined;
  const tryCandidate = async (
    driver: RuntimeDriver,
    model?: string,
  ): Promise<{ driver: RuntimeDriver; model?: string } | null> => {
    const state = await evaluateUnpinnedDriver(driver);
    const resolved = { driver, ...(model ? { model } : {}) };
    if (state === 'ready') return resolved;
    if (state === 'unsupported') unsupported ??= driver;
    else if (state === 'unready') unreadyFallback ??= resolved;
    return null;
  };

  let evaluatedPolicyDriverId: string | undefined;
  try {
    const setupPolicy = loadNodeSetupPolicy({ configDir: dataDir, env, platform });
    const policyRuntimeId = setupPolicy?.defaultRuntimeId ? remoteRuntimeId(setupPolicy.defaultRuntimeId) : undefined;
    const driver = policyRuntimeId && policyRuntimeId !== 'cursor' ? registry.get(policyRuntimeId) : undefined;
    if (driver) {
      evaluatedPolicyDriverId = driver.id;
      const ready = await tryCandidate(driver, parsedModel.model ?? setupPolicy?.defaultModel ?? undefined);
      if (ready) return ready;
    }
  } catch { /* fall back to driver discovery */ }

  for (const candidateId of DEFAULT_RUNTIME_DRIVER_PRIORITY) {
    if (candidateId === 'cursor' || candidateId === evaluatedPolicyDriverId) continue;
    const driver = registry.get(candidateId);
    if (!driver) continue;
    const ready = await tryCandidate(driver, parsedModel.model);
    if (ready) return ready;
  }
  return unreadyFallback ?? (unsupported ? { driver: unsupported } : null);
}

export function validateDriverCapabilities(input: {
  driver: RuntimeDriver;
  sandboxMode: NonNullable<TurnRequest['sandboxMode']>;
  capabilityMount: TurnCapabilityMount | undefined;
  errorOutcome: (error: string, exitAttribution: string) => TurnExecutionOutcome;
}): TurnExecutionOutcome | null {
  const { driver, sandboxMode, capabilityMount, errorOutcome } = input;
  if (!driver.sandboxModes?.includes(sandboxMode)) {
    return errorOutcome(
      sanitizeOutboundText(
        `remote_cas_unsupported_sandbox: ${formatUnsupportedSandboxMessage({
          driverId: driver.id,
          driverLabel: driver.label,
          sandboxMode,
          supportedModes: driver.sandboxModes,
        })}`,
      ),
      'unsupported_sandbox',
    );
  }
  if (capabilityMount && !driver.supportsCapabilityMount?.(capabilityMount)) {
    return errorOutcome(
      `remote_cas_unsupported_mount: ${driver.id} cannot enforce requested capabilities`,
      'unsupported_mount',
    );
  }
  return null;
}

export interface SessionContinuityPlan {
  activeResumeSessionId: string | undefined;
  driverSupportsResume: boolean;
  priorTurns: readonly RemoteWorkspacePriorTurn[];
  buildAttemptPrompt: (resumeId: string | undefined) => string;
}

export function resolveSessionContinuity(input: {
  turn: TurnAssignFrame;
  manifest: ParsedRemoteTurnManifest | null;
  driver: RuntimeDriver;
  acquiredWorkspace: AcquiredRemoteWorkspace;
  prompt: string;
}): SessionContinuityPlan {
  const { turn, manifest, driver, acquiredWorkspace, prompt } = input;
  // Gateway is the single authority for whether to resume.
  // When resume is forbidden (e.g. A->B->A node hop), runtime mismatches, or driver lacks
  // native resume, NEVER resurrect local meta.json sessionId — inject prior-turn history instead.
  const explicitNoResume = manifest?.resumeSession === false;
  const gatewayProvidedSessionId = sanitizeRemoteSessionId(turn.sessionId) ?? manifest?.sessionId;
  const manifestSessionRuntimeMismatch = Boolean(
    manifest?.sessionRuntimeId &&
    remoteRuntimeId(manifest.sessionRuntimeId) !== remoteRuntimeId(driver.id),
  );
  const localMetaMatchesDriver =
    Boolean(acquiredWorkspace.meta.runtimeId) &&
    remoteRuntimeId(acquiredWorkspace.meta.runtimeId!) === remoteRuntimeId(driver.id);
  const localMetaSessionMismatch = Boolean(
    !manifest?.sessionRuntimeId &&
    gatewayProvidedSessionId &&
    acquiredWorkspace.meta.sessionId === gatewayProvidedSessionId &&
    acquiredWorkspace.meta.runtimeId &&
    !localMetaMatchesDriver,
  );
  const allowLocalMetaFallback =
    !explicitNoResume &&
    !gatewayProvidedSessionId &&
    !(manifest?.priorTurns && manifest.priorTurns.length > 0) &&
    localMetaMatchesDriver;
  const candidateResumeSessionId =
    explicitNoResume || manifestSessionRuntimeMismatch || localMetaSessionMismatch
      ? undefined
      : (gatewayProvidedSessionId ?? (allowLocalMetaFallback ? acquiredWorkspace.meta.sessionId : undefined));
  const driverSupportsResume = driver.supportsSessionResume !== false;
  const activeResumeSessionId = driverSupportsResume ? candidateResumeSessionId : undefined;
  const priorTurns = manifest?.priorTurns?.length
    ? manifest.priorTurns
    : (acquiredWorkspace.meta.priorTurns ?? []);
  const buildAttemptPrompt = (resumeId: string | undefined): string =>
    !resumeId && priorTurns.length > 0
      ? `${formatPriorTurnsContext(priorTurns)}\n\n${prompt}`
      : prompt;
  return { activeResumeSessionId, driverSupportsResume, priorTurns, buildAttemptPrompt };
}

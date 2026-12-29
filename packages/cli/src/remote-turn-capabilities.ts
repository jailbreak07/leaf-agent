import {
  GIT_SYNC_FEATURE, buildDiscoveryContext, buildNodeCapabilityManifest, computeTurnCapabilityMount,
  execGitAsync, extractAdvertisedCapabilities, filterChatCapableModels, mergeAdvertisedCapabilities, parsePlatformTag,
  type DiscoveryContext, type NodeCapabilitiesConfig, type RuntimeDriver, type RuntimeDriverRegistry,
  type RuntimeEvidence,
} from '../../node/src/index.ts';

export interface DiscoveredRemoteDriverStatus {
  readonly driver: RuntimeDriver;
  readonly ready: boolean;
  readonly evidence?: RuntimeEvidence;
}

/** Only verified or unverified (not needs_sign_in / unavailable / needs_selection) runtimes are dispatch-eligible. */
export function isRemoteDriverEvidenceReady(evidence: RuntimeEvidence | undefined): boolean {
  if (!evidence) return false;
  if (evidence.state !== 'unverified' && evidence.state !== 'verified') return false;
  if (evidence.authenticated === false) return false;
  if (evidence.reasonCode === 'AUTH_REQUIRED') return false;
  return true;
}

/** Probe binaries, auth readiness, and loopback endpoints without running inference. An empty result still enforces policy. */
export async function discoverRemoteTurnCapabilities(
  registry: RuntimeDriverRegistry, options: Partial<DiscoveryContext>,
) {
  const context = buildDiscoveryContext({ timeoutMs: 4_000, ...options });
  const candidates = registry.list().filter(driver => driver.sandboxModes?.length);
  const [git, discovered] = await Promise.all([
    execGitAsync(['--version'], { cwd: process.cwd(), env: options.env, timeoutMs: 1_000 })
      .then(output => output.startsWith('git version '), () => false),
    Promise.all(candidates.map(async (driver): Promise<DiscoveredRemoteDriverStatus | null> => {
      try {
        const found = await driver.discover(context);
        if (found.length === 0) return null;
        let bestEvidence: RuntimeEvidence | undefined;
        for (const candidate of found) {
          try {
            const evidence = await driver.inspect(candidate, context);
            if (isRemoteDriverEvidenceReady(evidence)) {
              return { driver, ready: true, evidence };
            }
            bestEvidence ??= evidence;
          } catch {
            // Treat inspection errors as not dispatch-ready (fail-closed).
          }
        }
        return { driver, ready: false, ...(bestEvidence ? { evidence: bestEvidence } : {}) };
      } catch {
        return null;
      }
    })),
  ]);
  const inspected = discovered.filter((entry): entry is DiscoveredRemoteDriverStatus => entry !== null);
  const drivers = inspected.filter(entry => entry.ready).map(entry => entry.driver);
  const localModels = candidates.filter(driver => driver.kind === 'local_model').map(driver => {
    const entry = inspected.find(result => result.driver === driver);
    return {
      provider: driver.id,
      reachable: Boolean(entry?.ready || entry?.evidence?.state === 'needs_selection'),
      models: filterChatCapableModels(entry?.evidence?.models ?? []),
    };
  });
  const unavailableDrivers = inspected.filter(entry => !entry.ready);
  const features = [
    ...(git ? [GIT_SYNC_FEATURE] : []),
    'remote-turn-policy',
    ...drivers.flatMap(driver => (driver.sandboxModes ?? []).map(mode => `sandbox:${driver.id}:${mode}`)),
  ];
  return { drivers, unavailableDrivers, features, localModels };
}

// Keep build-coordinator tags separate from per-turn driver grants.
export function buildRemoteTurnManifest(cfg: NodeCapabilitiesConfig, drivers?: readonly RuntimeDriver[]) {
  if (!drivers) return buildNodeCapabilityManifest(cfg);
  const candidates = mergeAdvertisedCapabilities(extractAdvertisedCapabilities(cfg), cfg.enabledCapabilities);
  const turnCapabilities: Record<string, string[]> = Object.create(null);
  for (const cap of candidates) {
    if (parsePlatformTag(cap)) continue;
    const result = computeTurnCapabilityMount({ turnId: 'advertise', agentType: 'default', requiredCapabilities: [cap] }, cfg);
    if (!result.allowed) continue;
    for (const driver of drivers) {
      if (driver.supportsCapabilityMount?.(result.mount)) (turnCapabilities[driver.id] ??= []).push(cap);
    }
  }
  return buildNodeCapabilityManifest(cfg, turnCapabilities);
}

// Guardrail 1: Per-turn least-privilege capability mount.
// Computes the exact minimal capability/CLI subset for a TurnAssignFrame.
// Retired MCP and browser discovery paths remain denied even when an old config
// contains their legacy fields.

import { parsePlatformTag, platformTag } from '../platform-tags.ts';
import type { TurnAssignFrame } from '../protocol.ts';
import type { CapabilityTier, NodeCapabilitiesConfig } from '../scan/types.ts';

export interface TurnCapabilityMount {
  clis: string[];
  mcpKeys: string[];
  primaryBrowser: boolean;
  browserKinds: string[];
  desktopControl: boolean;
  desktopCapabilities: string[];
  localModels: string[];
  capabilities: string[];
}

export interface DeniedCapabilityReason {
  capability: string;
  tier: CapabilityTier;
  reason: string;
}

export interface TurnCapabilityMountResult {
  allowed: boolean;
  turnId: string;
  mount: TurnCapabilityMount;
  deniedCapabilities: DeniedCapabilityReason[];
}

const EMPTY_MOUNT = (): TurnCapabilityMount => ({
  clis: [],
  mcpKeys: [],
  primaryBrowser: false,
  browserKinds: [],
  desktopControl: false,
  desktopCapabilities: [],
  localModels: [],
  capabilities: [],
});

const ISOLATED_BROWSER_CAPABILITY = 'browser:isolated';
const DESKTOP_CONTROL_CAPABILITY = 'desktop:control';

function isIsolatedBrowserCapability(cap: string): boolean {
  return cap.trim().toLowerCase() === ISOLATED_BROWSER_CAPABILITY;
}

function isPrimaryBrowserCapability(cap: string): boolean {
  const norm = cap.trim().toLowerCase();
  return (norm === 'browser' || norm.startsWith('browser:')) && norm !== ISOLATED_BROWSER_CAPABILITY;
}

function isBrowserCapabilityEnabled(
  normCap: string,
  enabledCapsNormalized: ReadonlySet<string>,
): boolean {
  if (enabledCapsNormalized.has(normCap)) return true;
  if (normCap === 'browser' && enabledCapsNormalized.has('browser:primary')) return true;
  if (normCap === 'browser:primary' && enabledCapsNormalized.has('browser')) return true;
  return false;
}

function isDesktopCapability(cap: string): boolean {
  const norm = cap.trim().toLowerCase();
  return norm === 'desktop' || norm.startsWith('desktop:');
}

function isDesktopUmbrellaCapability(normCap: string): boolean {
  return normCap === 'desktop' || normCap === DESKTOP_CONTROL_CAPABILITY;
}

function isDesktopCapabilityEnabled(
  normCap: string,
  enabledCapsNormalized: ReadonlySet<string>,
): boolean {
  if (enabledCapsNormalized.has(normCap)) return true;
  if (normCap === 'desktop' && enabledCapsNormalized.has(DESKTOP_CONTROL_CAPABILITY)) return true;
  if (normCap === DESKTOP_CONTROL_CAPABILITY && enabledCapsNormalized.has('desktop')) return true;
  return false;
}

export function classifyCapabilityTier(capability: string): CapabilityTier {
  const norm = capability.trim().toLowerCase();
  if (isDesktopCapability(norm)) {
    return 'tier4DesktopControl';
  }
  if (norm === ISOLATED_BROWSER_CAPABILITY) {
    return 'tier1Safe';
  }
  if (norm === 'browser' || norm.startsWith('browser:')) {
    return 'tier3PrimaryBrowser';
  }
  if (norm.startsWith('mcp:') || norm.startsWith('cli-auth:')) {
    return 'tier2LocalCredentials';
  }
  return 'tier1Safe';
}

export interface ComputeTurnMountOptions {
  platform?: string;
  arch?: string;
  degradedCapabilities?: ReadonlySet<string>;
}

function isCapabilityDegraded(cap: string, degradedSet: ReadonlySet<string>): boolean {
  if (degradedSet.has(cap)) return true;
  const norm = cap.trim().toLowerCase();
  if (degradedSet.has(norm)) return true;
  if (norm === ISOLATED_BROWSER_CAPABILITY) {
    return degradedSet.has('browser');
  }
  if (
    isPrimaryBrowserCapability(norm) &&
    (degradedSet.has('browser:primary') || degradedSet.has('browser'))
  ) {
    return true;
  }
  if (
    isDesktopCapability(norm) &&
    (degradedSet.has(DESKTOP_CONTROL_CAPABILITY) || degradedSet.has('desktop'))
  ) {
    return true;
  }
  return false;
}

/**
 * Computes the exact least-privilege mount for an incoming turn.
 * Fail-closed: if ANY required capability is disabled, unapproved, or degraded, returns `allowed: false`
 * with an empty mount and detailed denial reasons.
 */
export function computeTurnCapabilityMount(
  turn: Pick<TurnAssignFrame, 'turnId' | 'agentType' | 'requiredCapabilities' | 'sandboxMode'>,
  config: NodeCapabilitiesConfig,
  opts: ComputeTurnMountOptions = {},
): TurnCapabilityMountResult {
  const denied: DeniedCapabilityReason[] = [];
  const clis = new Set<string>();
  const mcpKeys = new Set<string>();
  const browserKinds = new Set<string>();
  const desktopCapabilities = new Set<string>();
  const localModels = new Set<string>();
  const grantedCapabilities = new Set<string>();
  let primaryBrowser = false;
  let desktopControl = false;

  const degradedSet = opts.degradedCapabilities ?? new Set<string>();
  const enabledCapsNormalized = new Set(
    (config.enabledCapabilities ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean),
  );
  const supportedDesktopCapsNormalized = new Set(
    (config.summary?.desktopCapabilities ?? [])
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.startsWith('desktop:') && entry.length > 'desktop:'.length),
  );

  // Base turn agent CLI (Tier 1 safe execution only; never auto-grants MCP, browser, or desktop!)
  if (config.tiers.tier1Safe && turn.agentType.trim()) {
    clis.add(turn.agentType.trim());
  }

  const requested = turn.requiredCapabilities ?? [];
  for (const rawCap of requested) {
    const cap = rawCap.trim();
    if (!cap) continue;
    const tier = classifyCapabilityTier(cap);

    if (isCapabilityDegraded(cap, degradedSet)) {
      denied.push({
        capability: cap,
        tier,
        reason: `Capability "${cap}" is currently degraded`,
      });
      continue;
    }

    const tag = parsePlatformTag(cap);
    if (tag) {
      if (tag !== platformTag(opts.platform ?? process.platform, opts.arch ?? process.arch)) {
        denied.push({ capability: cap, tier, reason: 'Host platform or architecture mismatch' });
      }
      continue;
    }

    if (!config.tiers[tier]) {
      denied.push({
        capability: cap,
        tier,
        reason: `Tier "${tier}" is disabled on this node`,
      });
      continue;
    }

    if (cap.startsWith('mcp:')) {
      denied.push({ capability: cap, tier, reason: 'MCP capabilities are no longer advertised by this node' });
      continue;
    }

    if (isIsolatedBrowserCapability(cap)) {
      if (!isBrowserCapabilityEnabled(ISOLATED_BROWSER_CAPABILITY, enabledCapsNormalized)) {
        denied.push({
          capability: cap,
          tier,
          reason: `Capability "${cap}" is not enabled on this node`,
        });
        continue;
      }
      browserKinds.add('isolated');
      grantedCapabilities.add(cap);
      continue;
    }

    if (isPrimaryBrowserCapability(cap)) {
      const normCap = cap.toLowerCase();
      if (!isBrowserCapabilityEnabled(normCap, enabledCapsNormalized)) {
        denied.push({
          capability: cap,
          tier,
          reason: `Capability "${cap}" is not enabled on this node`,
        });
        continue;
      }
      primaryBrowser = true;
      if (normCap.startsWith('browser:') && normCap !== 'browser:primary') {
        browserKinds.add(cap.slice('browser:'.length));
      }
      grantedCapabilities.add(cap);
      continue;
    }

    if (isDesktopCapability(cap)) {
      const normCap = cap.toLowerCase();
      if (!isDesktopCapabilityEnabled(normCap, enabledCapsNormalized)) {
        denied.push({
          capability: cap,
          tier,
          reason: `Capability "${cap}" is not enabled on this node`,
        });
        continue;
      }
      const supported = isDesktopUmbrellaCapability(normCap)
        ? supportedDesktopCapsNormalized.size > 0
        : supportedDesktopCapsNormalized.has(normCap);
      if (!supported) {
        denied.push({
          capability: cap,
          tier,
          reason: isDesktopUmbrellaCapability(normCap)
            ? `No desktop capabilities are available on this host for "${cap}"`
            : `Desktop capability "${cap}" is not supported on this host`,
        });
        continue;
      }
      desktopControl = true;
      desktopCapabilities.add(normCap);
      grantedCapabilities.add(cap);
      continue;
    }

    if (cap.startsWith('cli:')) {
      const cliId = cap.slice('cli:'.length).trim();
      const found = config.summary.codingClis.some((c) => c.id === cliId && c.found);
      if (!found) {
        denied.push({ capability: cap, tier, reason: `CLI "${cliId}" is not installed on this node` });
        continue;
      }
      clis.add(cliId);
      grantedCapabilities.add(cap);
      continue;
    }

    if (cap.startsWith('cli-auth:')) {
      const cliId = cap.slice('cli-auth:'.length).trim();
      const ok = config.summary.codingClis.some((c) => c.id === cliId && c.found && c.hasCredentialFile);
      if (!ok) {
        denied.push({ capability: cap, tier, reason: `CLI credentials for "${cliId}" not present` });
        continue;
      }
      clis.add(cliId);
      grantedCapabilities.add(cap);
      continue;
    }

    if (cap.startsWith('local-model:')) {
      const rest = cap.slice('local-model:'.length).trim();
      const colonIdx = rest.indexOf(':');
      const provider = (colonIdx === -1 ? rest : rest.slice(0, colonIdx)).trim();
      const ok = config.summary.localModels.some(
        (m) => m.provider === provider && m.reachable && m.models.length > 0,
      );
      if (!ok) {
        denied.push({ capability: cap, tier, reason: `Local model provider "${provider}" is not reachable` });
        continue;
      }
      localModels.add(provider);
      grantedCapabilities.add(cap);
      continue;
    }

    // Generic advertised capability check
    if (!config.enabledCapabilities.includes(cap)) {
      denied.push({
        capability: cap,
        tier,
        reason: `Capability "${cap}" is not enabled on this node`,
      });
      continue;
    }
    grantedCapabilities.add(cap);
  }

  if (denied.length > 0) {
    return {
      allowed: false,
      turnId: turn.turnId,
      mount: EMPTY_MOUNT(),
      deniedCapabilities: denied,
    };
  }

  return {
    allowed: true,
    turnId: turn.turnId,
    mount: {
      clis: [...clis].sort(),
      mcpKeys: [...mcpKeys].sort(),
      primaryBrowser,
      browserKinds: [...browserKinds].sort(),
      desktopControl,
      desktopCapabilities: [...desktopCapabilities].sort(),
      localModels: [...localModels].sort(),
      capabilities: [...grantedCapabilities].sort(),
    },
    deniedCapabilities: [],
  };
}

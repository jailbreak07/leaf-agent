import type { NodeCapabilitiesConfig } from '../../src/index.ts';

export function makeNodeCapabilitiesConfig(
  overrides: {
    tiers?: Partial<NodeCapabilitiesConfig['tiers']>;
    enabledCapabilities?: string[];
    desktopCapabilities?: string[];
  } = {},
): NodeCapabilitiesConfig {
  return {
    schemaVersion: 1,
    updatedAt: 1_700_000_000_000,
    manifestRev: 1,
    maxConcurrency: 2,
    tiers: {
      tier1Safe: true,
      tier2LocalCredentials: false,
      tier3PrimaryBrowser: false,
      tier4DesktopControl: false,
      ...(overrides.tiers ?? {}),
    },
    enabledCapabilities: overrides.enabledCapabilities ?? [],
    summary: {
      codingClis: [{ id: 'codex', found: true, hasCredentialFile: false }],
      localModels: [],
      desktopCapabilities: overrides.desktopCapabilities ?? [],
    },
  };
}

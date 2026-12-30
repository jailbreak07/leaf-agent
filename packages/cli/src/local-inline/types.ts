import type { GatewayCliModelsProber } from '../../../gateway/src/index.ts';
import type { hydrateProcessEnvIfNeeded } from '../../../node/src/index.ts';
import type {
  applyGlobalFetchProxyFromEnv,
  DiscoveredHarness,
} from '../../../platform/src/index.ts';
import type { WorktreeGcCoordinatorHandle } from '../../../runner/src/index.ts';
import type { InlineProbeResult } from '../local-inline-probe.ts';
import type { ReadyInfo, RunningLeafStack } from '../supervisor.ts';

export type InlineWorktreeGcHandle = WorktreeGcCoordinatorHandle & { activate(): void };

export type InlineDesktopHoldReason = 'panic_stop' | 'node_paused';

export type InlineProbeCapabilitiesFn = (
  env: NodeJS.ProcessEnv,
  checkPi: boolean,
  signal: AbortSignal,
) => Promise<InlineProbeResult>;

export interface LocalInlineReadyInfo extends ReadyInfo {
  readonly processModel: 'inline';
  readonly bootMs: number;
  readonly configured: boolean;
  readonly runnerPending: boolean;
  readonly discoveryStatus: 'pending' | 'complete' | 'failed';
  readonly harnesses: readonly DiscoveredHarness[];
  readonly consoleDistAvailable: boolean;
  readonly worktreeGcMounted: boolean;
  readonly warnings: readonly string[];
}

export type InlineStartupHooks = {
  probeCliModels?: GatewayCliModelsProber;
  bootStartMs?: number;
  hydrate?: typeof hydrateProcessEnvIfNeeded;
  probe?: InlineProbeCapabilitiesFn;
  applyFetchProxy?: typeof applyGlobalFetchProxyFromEnv;
  discoveryDelayMs?: number;
  signal?: AbortSignal;
};

export type InlineStack = RunningLeafStack & {
  ready: LocalInlineReadyInfo;
  discoveryDone: Promise<void>;
};

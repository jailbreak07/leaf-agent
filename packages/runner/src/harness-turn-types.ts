import type { TurnTrace } from './turn-trace.ts';
// Parameter and summary types for runHarnessTurn / runAgyCliTurn / runDelegateTurn
// extracted from harness-turn-runner.ts to keep harness-turn-runner.ts < 750 LOC.

import type { HarnessDriverRegistry, HarnessSandboxMode } from '../../harness/src/index.ts';
import type { PolicyRoleName } from '../../platform/src/index.ts';
import type { BoundaryClient, LiveEventPublisher } from './boundary-client.ts';
import type {
  ActorRuntimeMode,
  AgyCliProcessExecutor,
  AgyEffortLevel,
  AnyDelegateExecutor,
  DelegateUsage,
  EngineHaltAlertEvent,
} from './harness-turn-helpers.ts';
import type { InjectedWorldState } from './harness-turn-settlement.ts';
import type { StreamEvent } from './pi-core/provider.ts';
import type { RuntimeRegistry } from './runtime-registry.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore, ReadOnlyStoreStats } from './store-ro.ts';
import type { TurnReleaseOptions } from './turn-release-reconciler.ts';
import type { TurnRetryRecord } from './turn-retry-policy.ts';
import type { TurnTimeoutPolicy } from './turn-watchdog.ts';
import type { PersistentWorkerLifecycleManager } from './worker-lifecycle.ts';
import type { ExecdBgListClient } from './world-bg-tasks.ts';

export interface TurnFailureSettlementTracker {
  unconfirmed: boolean;
  outcome: TurnReleaseOptions['outcome'];
  reason?: string;
}

export interface HarnessTurnBaseParams {
  controlledPi?: import('./api-pi-turn.ts').ControlledPiTurn;
  trace?: TurnTrace;
  actor: ActorRecord;
  peekedInbox: readonly InboxRecord[];
  store: ReadOnlyLocalStore;
  client: BoundaryClient;
  tracesDir: string;
  sessionId: string;
  turnId: string;
  leaseEpoch?: number;
  kernelAttemptNum?: number;
  kernelSeqPriorAttempts?: Record<string, number>;
  kernelPriorRetry?: TurnRetryRecord | null;
  /** Shared mutable settlement tracker wired into `runTurnLoop` `finally` releaseTurn. */
  failureSettlement?: TurnFailureSettlementTracker;
  reserveCents: number;
  committedSeq: number;
  sealedCalls: number;
  readTraceBodies: Record<string, { text: string; expired: boolean }>;
  turnAbort: AbortController;
  getInterrupted: () => { interrupted: boolean; reason?: string };
  live?: LiveEventPublisher;
  onEngineHaltAlert?: (alert: EngineHaltAlertEvent) => void;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  timeoutPolicy?: TurnTimeoutPolicy;
  effort?: AgyEffortLevel;
  subagents?: boolean;
  registerStepBoundaryInterrupt?: (handler: (reason: string) => void) => void;
  harnessRegistry?: HarnessDriverRegistry;
  harnessDriverId?: string;
  runtimeMode?: ActorRuntimeMode;
  sandboxMode?: HarnessSandboxMode;
  role?: PolicyRoleName | (string & {});
  delegateExecutor?: AnyDelegateExecutor;
  /** Optional execd client for querying live actor background commands into `<world>`. */
  execdClient?: ExecdBgListClient;
  runtimeRegistry?: RuntimeRegistry;
  workerLifecycle?: PersistentWorkerLifecycleManager;
  retryMaxAttempts?: number;
  retryBackoffMs?: readonly number[];
  retryMaxSameErrorAttempts?: number;
  settingsPath?: string;
  policyFilePath?: string;
  dbPath?: string;
  compactAtTokens?: number;
  /** Optional explicit override for post-`ctx post --end` early-stop cutoff (defaults to driver capability). */
  cutoffOnCtxPostEnd?: boolean;
  /** Optional isolated local `<world>` cache (defaults to process-local Map; used for multi-runner tests). */
  worldCache?: Map<string, InjectedWorldState>;
  /** Optional explicit skill catalog directories forwarded to prompt & sandbox read-only root resolution. */
  skillsDirs?: readonly string[];
}

export interface AgyCliTurnParams extends HarnessTurnBaseParams {
  live: LiveEventPublisher;
  coreConfigPath?: string;
  onEvent?: (event: StreamEvent) => void;
  executor?: AgyCliProcessExecutor;
}

export interface DelegateTurnParams extends HarnessTurnBaseParams {
  /** Forward delegate stream activity to the transport progress heartbeat. */
  onEvent?: (event: StreamEvent) => void;
  requireSandboxedDelegate?: boolean;
  runtimeEnv?: Record<string, string>;
  delegateAuthEnv?: Record<string, string>;
  seedHomeDir?: string;
  ephemeralHome?: boolean;
  upstreamProxyUrl?: string;
}

export interface HarnessTurnSummary {
  status: 'completed' | 'blocked' | 'busy' | 'interrupted' | 'failed';
  workspaceBudgetBlocked?: true;
  reason?: string;
  failureDetail?: string;
  retryAfterMs?: number;
  /** CLI hold reason already committed with the released owner batch. */
  cliAuthHeld?: string;
  apiConfigHeld?: true;
  /** Billing/credit hold reason already committed with the released owner batch. */
  billingHeld?: string;
  quarantinedAtCommit?: boolean;
  quarantinedBackoffMs?: number;
  providerCircuitOpenAtCommit?: boolean;
  retryAttempt?: number;
  retryMaxAttempts?: number;
  retryExhausted?: boolean;
  retryCircuitBreakerTripped?: boolean;
  actorId: string;
  sessionId: string;
  turnId: string;
  stepsCompleted: number;
  drainedInboxSeqs: number[];
  readTraceBodies: Record<string, { text: string; expired: boolean }>;
  sealedCalls: number;
  finalReplyText?: string;
  externalSessionId?: string;
  usage?: DelegateUsage;
  spilledTraceIds?: string[];
  streamEventsCount?: number;
  storeStats: ReadOnlyStoreStats;
  ipcSent: Record<string, number>;
  committedSeq: number;
}

export type AgyCliTurnSummary = HarnessTurnSummary;
export type DelegateTurnSummary = HarnessTurnSummary;

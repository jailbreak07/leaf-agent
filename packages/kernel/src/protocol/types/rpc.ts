import type { ContextReadRequest, SqlReadRequest } from '../context-read.ts';
import type { NodeControlRequest } from '../node-types.ts';
import type { ActorBoundaryTurnKernelRequest } from './actors-boundary.ts';
import type { IssueInboxWaitKernelRequest } from './issues-inbox.ts';
import type { NotesTracesKernelRequest } from './notes-traces.ts';

export type LiveEventKind =
  | 'thinking'
  | 'token'
  | 'tool_start'
  | 'tool_stdout'
  | 'tool_end'
  | 'status';

export interface LiveEvent {
  actorId: string;
  turnId?: string;
  kind: LiveEventKind;
  ts: number;
  text?: string;
  toolName?: string;
  exitCode?: number;
  meta?: Record<string, unknown>;
}

export type KernelRequest =
  | NotesTracesKernelRequest
  | ContextReadRequest
  | SqlReadRequest
  | ActorBoundaryTurnKernelRequest
  | IssueInboxWaitKernelRequest
  | NodeControlRequest
  | { id: string; op: 'ping' }
  | { id: string; op: 'metrics' }
  | {
      id: string;
      op: 'execution.gate.get';
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'execution.gate';
      draining: boolean;
      reason?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'system.diagnostics';
      actorId: string;
      gatewayUrl?: string;
      timeoutMs?: number;
      probeGateway?: boolean;
      probeExecd?: boolean;
      refresh?: boolean;
    }
  | { id: string; op: 'budget.reserve'; actorId: string; reservationId: string; amountCents: number }
  | { id: string; op: 'budget.release'; reservationId: string }
  | {
      id: string;
      op: 'workspace_budget.reserve';
      actorId: string;
      turnId: string;
      /** Omitted only for a Gateway dispatch awaiting its local-fs runner. */
      leaseEpoch?: number;
      dailyBudgetCents: number | null;
      monthlyBudgetCents: number | null;
      ttlMs?: number;
    }
  | { id: string; op: 'workspace_budget.release'; actorId: string; turnId: string }
  | {
      id: string;
      op: 'autopilot.set';
      autopilotUntil: number | null;
      allowDiscovery?: boolean;
      discoveryOnly?: boolean;
      once?: { clientMutationId?: string };
    }
  | { id: string; op: 'scheduler.metrics' }
  | {
      id: string;
      op: 'scheduler.setDraining';
      draining: boolean;
      ttlMs?: number;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'runner.drain';
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | {
      id: string;
      op: 'runner.hello';
      runnerId: string;
      maxConcurrency: number;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'policy.get'; actorId?: string; rootToken?: string }
  | {
      id: string;
      op: 'policy.set';
      actorId?: string;
      rootToken?: string;
      patch?: Record<string, unknown>;
      path?: string;
      value?: unknown;
      unset?: boolean;
      expectedRevision?: number;
      mode?: 'merge' | 'replace';
    }
  | {
      id: string;
      op: 'policy.diff';
      actorId?: string;
      rootToken?: string;
      patch?: Record<string, unknown>;
      path?: string;
      value?: unknown;
      unset?: boolean;
      mode?: 'merge' | 'replace';
    }
  | {
      id: string;
      op: 'engine.halt';
      engine: string;
      reason: string;
      errorCode?: string;
      trippedByActor?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'engine.status'; engine?: string }
  | {
      id: string;
      op: 'engine.reset';
      /** Gateway already recovered one slot under the runtime lock. Leave all other slots untouched. */
      slotAuthRecovered?: boolean;
      engine: string;
      reason?: string;
      callerActorId?: string;
      callerActorKind?: string | null;
      actorKind?: string | null;
    }
  | { id: string; op: 'live.publish'; event: LiveEvent }
  | { id: string; op: 'live.subscribe' };

export interface KernelResponse<T = unknown> {
  id: string;
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    data?: unknown;
  };
}

export interface KernelNotify {
  type?: 'notify';
  event: 'interrupt' | 'shutdown' | 'wakeup';
  actorId?: string;
  turnId?: string;
  leaseEpoch?: number;
  reason?: string;
  mode?: 'immediate' | 'step_boundary';
  inboxSeq?: number;
  payload?: unknown;
}

export interface KernelLivePush {
  push: 'live';
  event: LiveEvent;
}

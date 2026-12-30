// Shared read-only diagnostics for the WAL worker and in-process fallback.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import {
  checkSystemdUnitDrift,
  isSecretKeyName,
  redactSecrets,
  RELEASE_CANARY_ACTOR_ID,
  resolveLeafRuntimeRoot,
  roundDurationMs,
  type CheckSystemdDriftOptions,
  type SystemdDriftReport,
} from '../../../../platform/src/index.ts';
import { openReadOnlyDb } from '../../../../store/src/index.ts';
import {
  evaluateFrictionDigest,
  IDLE_COMPLETED_WORKER_EXCLUDE_SQL,
  type FrictionDigestReport,
  type StepFrictionRecord,
} from './friction-digest.ts';
import {
  evaluateConservationInvariants,
  type ConservationReport,
} from './diagnostics-invariants.ts';
import {
  isDbInTransaction,
  isReadOnlyQueryOnlyDb,
  scanGlobalMessageMetaHeaders,
  type MessageMetaHeaderTuple,
  type MessagesMetaSyncHint,
} from './diagnostics-invariants-cache.ts';

export const MAX_REDACT_DEPTH = 16;

export interface SystemDiagnosticsDbHealth {
  oversizedMetaRowsGt32k: number;
  activeViewsGt100k: number;
  walBytes: number | null;
}

export interface SystemDiagnosticsSelfAudit {
  scopeLabel: string;
  evaluatedAt: number;
  evalLatencyMs: number;
  cached?: boolean;
  invariants: ConservationReport;
  frictionDigest: FrictionDigestReport;
  dbHealth: SystemDiagnosticsDbHealth;
}

export interface DiagnosticsWorkerEvalActor {
  readonly id: string;
  readonly kind: string;
  readonly project_id?: string | null;
}

export interface DiagnosticsWorkerSystemdOptions {
  readonly releaseDir?: string;
  readonly installedDir?: string;
  readonly platform?: NodeJS.Platform;
}

export type DiagnosticsWorkerRequest =
  | {
      readonly type: 'eval';
      readonly id: number;
      readonly dbPath: string;
      readonly dbInstanceId: number;
      readonly dataDir?: string | null;
      readonly tracesDir: string | null;
      readonly actor: DiagnosticsWorkerEvalActor;
      readonly now: number;
      readonly syncHint: MessagesMetaSyncHint | null;
      readonly systemdOpts?: DiagnosticsWorkerSystemdOptions | null;
      readonly quarantinedActorIds?: readonly string[];
    }
  | {
      readonly type: 'close_db';
      readonly id?: number;
      readonly dbPath: string;
    }
  | {
      readonly type: 'shutdown';
    };

export type DiagnosticsWorkerResponse =
  | {
      readonly type?: 'eval_result';
      readonly id: number;
      readonly ok: true;
      readonly selfAudit: SystemDiagnosticsSelfAudit;
      readonly systemdDrift?: SystemdDriftReport;
      readonly hydratedCas?: ReadonlyArray<readonly [string, StepFrictionRecord]>;
    }
  | {
      readonly type?: 'eval_result';
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: 'close_db_ack';
      readonly id: number;
    };

export * from './diagnostics-evaluation.ts';
export * from './diagnostics-thread.ts';
export * from './diagnostics-worker-core.ts';
export * from './diagnostics-worker-api.ts';
// Keep the worker-thread entrypoint reachable from the production module graph.
import { installDiagnosticsWorkerThreadIfActive } from './diagnostics-thread.ts';
installDiagnosticsWorkerThreadIfActive();

export const DIAGNOSTICS_WORKER_KIND = 'system-diagnostics';
export const MAX_WORKER_OPEN_DBS = 4;
export const WORKER_DB_IDLE_MS = 30_000;
export const WORKER_EVAL_TIMEOUT_MS = 15_000;
export const WORKER_IDLE_SHUTDOWN_MS = 30_000;

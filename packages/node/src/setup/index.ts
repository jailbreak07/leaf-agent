// Public exports for @leaf/node shared D7 M1 setup, doctor, and RuntimeDriver core.

export { DOCTOR_EXIT_CODES } from './types.ts';
export type {
  ConfiguredRuntimeBinding,
  DiscoveryContext,
  DoctorCheck,
  DoctorExitCode,
  DoctorOverallStatus,
  DoctorReport,
  NodeSetupPolicyState,
  RuntimeCandidate,
  RuntimeCommandProbe,
  RuntimeCommandProbeOptions,
  RuntimeCommandProbeResult,
  RuntimeDriver,
  RuntimeDriverKind,
  RuntimeEvidence,
  RuntimeInferenceState,
  RuntimeReadiness,
  SetupApplyResult,
  SetupDiagnostic,
  SetupPlan,
  SetupPolicyChange,
  SetupSelectionSource,
  SetupVerifyOutcome,
  SetupVerifyResult,
  TurnEvent,
  TurnRequest,
  TurnResultMetrics,
} from './types.ts';

export {
  CLI_PROMPT_ARGV_MAX_BYTES,
  CLI_STREAM_DELTA_THROTTLE_MS,
  CLI_STREAM_MAX_PENDING_BYTES,
  CLI_STREAM_MAX_QUEUED_DELTAS,
  DEFAULT_MAX_COMMAND_OUTPUT_BYTES,
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  RuntimeDriverRegistry,
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
  defaultRuntimeCommandProbe,
  formatUnsupportedSandboxMessage,
  isStaleRemoteSessionError,
  resolveRemoteCliEffort,
  sanitizeCliExecuteEnv,
  validateRuntimeEffortArg,
  validateRuntimeModelArg,
  validateRuntimeSessionIdArg,
} from './drivers.ts';

export { MAX_LOCAL_HTTP_RESPONSE_BYTES } from './local-drivers.ts';

export {
  NODE_SETUP_PLANS_FILENAME,
  NODE_SETUP_POLICY_FILENAME,
  NODE_SETUP_POLICY_FILE_MODE,
  SetupPolicyStoreError,
  createEmptySetupPolicyState,
  loadNodeSetupPolicy,
  loadPendingSetupPlan,
  resolveNodeSetupPlansPath,
  resolveNodeSetupPolicyPath,
  saveNodeSetupPolicy,
  savePendingSetupPlan,
} from './store.ts';
export type {
  SaveNodeSetupPolicyOptions,
  SetupStoreErrorCode,
  SetupStorePathOptions,
} from './store.ts';

export {
  applySetupPlan,
  createSetupPlan,
  mapEvidenceToExitCode,
  resolveSetupActionRequiredExitCode,
  resolveSyncableNodeRuntime,
  syncNodeSetupPolicySelection,
  verifySetupRuntime,
} from './engine.ts';
export type {
  ApplySetupPlanOptions,
  CreateSetupPlanOptions,
  SharedSetupRuntimeOptions,
  SyncNodeSetupPolicySelectionOptions,
  SyncableNodeRuntimeId,
  SyncableNodeRuntimeInput,
  VerifySetupRuntimeOptions,
} from './engine.ts';

export { runNodeDoctor } from './doctor.ts';
export type { RunNodeDoctorOptions } from './doctor.ts';

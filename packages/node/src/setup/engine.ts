// Shared D7 §4.4–§4.5 Setup engine facade for @leaf/node and @leaf/desktop.
// Implementations live in cohesive submodules under `./engine/`.

export {
  detectCloudMode,
  discoverAndInspectAll,
  isSelectableState,
  mapEvidenceToExitCode,
  resolveSetupActionRequiredExitCode,
  sortEvidenceDeterministically,
  type ApplySetupPlanOptions,
  type CreateSetupPlanOptions,
  type SharedSetupRuntimeOptions,
  type VerifySetupRuntimeOptions,
} from './engine/discovery.ts';
export { createSetupPlan } from './engine/plan.ts';
export { applySetupPlan } from './engine/apply.ts';
export {
  resolveSyncableNodeRuntime,
  syncNodeSetupPolicySelection,
  type SyncNodeSetupPolicySelectionOptions,
  type SyncableNodeRuntimeId,
  type SyncableNodeRuntimeInput,
} from './engine/policy-sync.ts';
export { verifySetupRuntime } from './verify.ts';
export { runNodeDoctor, type RunNodeDoctorOptions } from './doctor.ts';

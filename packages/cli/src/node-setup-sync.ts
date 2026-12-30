// Policy synchronization & CLI nextAction normalization between top-level `leaf setup`/`leaf doctor`
// and `leaf node setup`/`leaf node doctor`.
// Strictly never stores secrets, never mutates third-party configs, and keeps doctor strictly read-only.
export { isLocalModelId, localModelById } from '../../platform/src/provider-descriptors.ts';
export {
  SUPPORTED_CLI_META,
  createUnifiedNodeRuntimeDriverRegistry,
  formatUnifiedNodeRuntimeIds,
  isCliProbeCrashNote,
  scanCanonicalCodingClis,
  type CanonicalScannedCliInfo,
  type SyncableNodeRuntimeId,
} from './node-setup-sync/cli-discovery.ts';
export {
  readFallbackNodePolicyFromSettings,
  resolveNodeRuntimeFromLeafSetup,
  rewriteNodeCliCommands,
  rewriteNodeCliPayload,
  withTempNodeSetupPolicyFile,
  type LeafSetupNodeRuntimeInput,
} from './node-setup-sync/doctor-compat.ts';
export {
  formatCliPolicyModel,
  syncLeafSettingsFromNodePolicy,
  syncNodeSetupPolicyFromLeafSetup,
  type SyncNodeSetupPolicyInput,
} from './node-setup-sync/policy-sync.ts';

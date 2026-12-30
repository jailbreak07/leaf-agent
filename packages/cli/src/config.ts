// CLI configuration, explicit --data-dir isolation, and stack environment facade.
export {
  UP_VALUE_FLAGS,
  parseLeafMode,
  parseLeafProcessModel,
  type LeafMode,
  type LeafProcessModel,
} from './cli-meta.ts';
export {
  EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_KEYS,
  hasForeignLeafInstanceEnv,
  stripExplicitDataDirEnv,
} from './config/isolation-env.ts';
export {
  ensureLeafDataPermissions,
  loadLeafUpConfig,
  parseLeafSandboxMode,
  type LeafSandboxMode,
  type LeafUpConfig,
  type LeafUpOverrides,
} from './config/load.ts';
export {
  buildKernelReadyInfo,
  buildLeafStackEnv,
  resolveStackKernelAuthToken,
  shouldAutoProvisionKernelAuthToken,
} from './config/stack-env.ts';

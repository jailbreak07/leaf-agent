// Public barrel for @leaf/node setup CLI RuntimeDriver implementations,
// command probing, stream progress throttling, and RuntimeDriverRegistry.

export {
  CLI_PROMPT_ARGV_MAX_BYTES,
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  formatUnsupportedSandboxMessage,
  isStaleRemoteSessionError,
  parseRemoteModel,
  remoteRuntimeId,
  resolveRemoteCliEffort,
  sanitizeCliExecuteEnv,
  validateRuntimeEffortArg,
  validateRuntimeModelArg,
  validateRuntimeSessionIdArg,
} from './drivers/cli-contracts.ts';

export {
  DEFAULT_MAX_COMMAND_OUTPUT_BYTES,
  buildDiscoveryContext,
  defaultRuntimeCommandProbe,
} from './drivers/command-probe.ts';

export {
  CLI_STREAM_DELTA_THROTTLE_MS,
  CLI_STREAM_MAX_PENDING_BYTES,
  CLI_STREAM_MAX_QUEUED_DELTAS,
} from './drivers/stream-progress.ts';

export { clearCodexExecCapabilityCacheForTests } from './drivers/cli-codex.ts';

export {
  RuntimeDriverRegistry,
  createDefaultRuntimeDriverRegistry,
} from './drivers/registry.ts';

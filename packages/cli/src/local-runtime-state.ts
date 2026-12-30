// Lightweight local runtime state (`<dataDir>/run/local-inline.json`), startup lock,
// and process verification/probe helpers shared by `local-inline.ts` and `local-lifecycle.ts`.
// Intentionally avoids importing `execd` or `local-worktree-gc` so `leaf up --process-model inline`
// never statically pulls the execd/worktree graph onto the cold-start critical path.
export {
  readLocalInlineRuntimeState,
  removeLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  writeLocalInlineRuntimeState,
  type LocalInlineRuntimeState,
} from './local-runtime-state/state-file.ts';
export {
  createStartupAbortedError,
  sharedTempInUse,
  tempLock,
  withLocalRuntimeStartup,
} from './local-runtime-state/startup-lock.ts';
export {
  DEFAULT_PROBE_TIMEOUT_MS,
  probeGatewayHealthz,
  probeGatewayHealthzDetails,
  probeKernelSocket,
  resolveHealthzProbeUrl,
  type GatewayHealthzProbeDetails,
} from './local-runtime-state/probes.ts';
export {
  inspectProcessCmdline,
  isLeafDesktopCommandLine,
  isLeafRuntimeCommandLine,
  ownerAlive,
  reapOrphans,
  verifyLeafDesktopProcess,
  verifyLeafRuntimeProcess,
  waitForPidExit,
  type InspectProcessCmdlineExecFile,
} from './local-runtime-state/process-verify.ts';

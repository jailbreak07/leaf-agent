// Cross-platform OS process table parsers, `(pid, startTime)` identity verification,
// macOS LaunchServices exemption detection, and envelope member enumeration.

export {
  LEAF_ENVELOPE_ID_ENV,
  isExemptMacosLaunchServicesEnv,
  isZombieState,
  parseLinuxProcStat,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  parseWindowsCreationDateOutput,
  queryWindowsProcesses,
  resolveDarwinProcessTool,
  resolveWindowsPowerShellPath,
  type EnvelopeMembersResult,
  type EnvelopeTableSelectionOptions,
  type LinuxEnvelopeScanStats,
  type ListEnvelopeMembersOptions,
  type ProcessIdentity,
  type SignalVerifiedOptions,
  type SignalVerifiedResult,
} from './process-table-probe/types-and-parsers.ts';
export {
  collectLinuxDescendantIdentities,
  hasProcessEnvelopeId,
  readLinuxProcessChildren,
  readPosixProcessGroup,
  readProcessIdentity,
  selectEnvelopeMembersFromTable,
  signalPidVerified,
  verifyProcessIdentity,
} from './process-table-probe/identity-and-selection.ts';
export { listEnvelopeMembers } from './process-table-probe/envelope-scan-sync.ts';
export {
  getLinuxEnvelopeScanStats,
  listEnvelopeMembersAsync,
  resetLinuxEnvelopeScanStats,
} from './process-table-probe/envelope-scan-async.ts';

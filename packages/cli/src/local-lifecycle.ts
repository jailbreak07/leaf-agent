// Local lifecycle CLI verbs (`leaf status`, `leaf stop`, `leaf uninstall`, `leaf export`, `leaf import`)
// and runtime metadata helpers. Thin public barrel over cohesive domain submodules under `./local-lifecycle/`.

export {
  inspectProcessCmdline,
  isLeafDesktopCommandLine,
  isLeafRuntimeCommandLine,
  readLocalInlineRuntimeState,
  removeLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  verifyLeafDesktopProcess,
  verifyLeafRuntimeProcess,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
  type InspectProcessCmdlineExecFile,
  type LocalInlineRuntimeState,
} from './local-runtime-state.ts';

export {
  inspectLocalRuntime,
  isSameOrChildPath,
  readDesktopFallbackRuntime,
  resolveLifecycleDataDir,
  type DesktopFallbackRuntime,
} from './local-lifecycle/runtime-probe.ts';

export {
  formatLeafStatusHuman,
  inspectLeafStatus,
  type LeafStatusReport,
} from './local-lifecycle/status.ts';

export {
  formatLeafStopHuman,
  stopLeafLocalRuntime,
  type LeafStopResult,
} from './local-lifecycle/stop.ts';

export { isSafeUninstallDataDir } from './local-lifecycle/uninstall-guards.ts';

export {
  type LeafUninstallReport,
  type UninstallArchiveItem,
  type UninstallBranchItem,
  type UninstallWorktreeItem,
} from './local-lifecycle/uninstall-plan.ts';

export {
  formatLeafUninstallHuman,
  runLeafUninstall,
} from './local-lifecycle/uninstall.ts';

export {
  runLeafStatusCli,
  runLeafStopCli,
  runLeafUninstallCli,
  type LocalLifecycleCliIo,
} from './local-lifecycle/cli.ts';

export {
  runLeafExportCli,
  runLeafImportCli,
} from './local-lifecycle/backup.ts';

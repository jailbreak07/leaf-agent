// Deterministic `leaf doctor` and non-interactive `leaf setup` CLI entrypoints.
// Domain implementations live in ./doctor-setup/*.ts. This file is the stable public barrel.

export type {
  SetupRuntimeChoice,
  SetupApiProvider,
  SetupApiMode,
  LeafDoctorCheck,
  LeafDoctorApiProviderInfo,
  LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo,
  LeafDoctorPerfHistogram,
  LeafDoctorGatewayPerf,
  LeafDoctorReport,
  RunLeafDoctorOptions,
  RunLeafSetupOptions,
  LeafSetupResult,
  DoctorSetupCliIoOptions,
} from './doctor-setup/shared.ts';

export { expandLeadingTilde } from './doctor-setup/shared.ts';
export { classifyApiKeyPrefix, inferApiProvider } from './doctor-setup/providers.ts';
export { runLeafDoctor, formatLeafDoctorHuman } from './doctor-setup/diagnostics-readiness.ts';
export { runLeafSetup } from './doctor-setup/setup.ts';
export { formatLeafSetupHuman } from './doctor-setup/setup-output.ts';
export { runLeafDoctorCli, runLeafSetupCli } from './doctor-setup/cli.ts';

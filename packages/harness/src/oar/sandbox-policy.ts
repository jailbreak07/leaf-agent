// Pure OS read-only sandbox command builders (Linux bwrap / macOS Seatbelt),
// OAR-managed temp path extractor, bwrap denyRead-safe bind injector,
// ACP NDJSON stdio filter, and UTF-8 safe line splitter.
// Zero process lifecycle state; zero top-level await.

export {
  extractOarRpcDirectoryPaths,
  extractOarTempFilePaths,
} from '../../../platform/src/index.ts';
export {
  createSandboxUnavailableError,
  probeStandaloneBwrap,
  probeStandaloneSeatbelt,
  safeRealpath,
  type AcpSandboxFilterSpec,
  type BwrapReadOnlySpec,
  type EnvelopeLaunchSpec,
  type SeatbeltReadOnlySpec,
  type StandaloneReadOnlySeatbeltOptions,
} from './sandbox-policy/probes.ts';
export {
  buildStandaloneBwrapCommand,
  injectRoBindsIntoExistingBwrap,
  injectRwBindsIntoExistingBwrap,
} from './sandbox-policy/bwrap.ts';
export { buildStandaloneReadOnlySeatbeltProfile } from './sandbox-policy/seatbelt-profile.ts';
export {
  filterAcpInboundLine,
  filterAcpOutboundLine,
  wireLineSplitter,
} from './sandbox-policy/acp-filter.ts';

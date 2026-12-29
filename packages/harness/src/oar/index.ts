// Barrel for @leaf/harness upstream `@botiverse/oar` integration layer (zero top-level await).

export {
  ALWAYS_STRIPPED_HOST_SECRET_KEYS,
  ALWAYS_STRIPPED_NESTED_ENV_KEYS,
  ALWAYS_STRIPPED_NESTED_ENV_PREFIXES,
  DEFAULT_STRIPPED_HOST_ENV_KEYS,
  DEFAULT_STRIPPED_HOST_ENV_PREFIXES,
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
  prepareOarChildEnv,
  resolveDefaultFullAccessPolicy,
  type OarSecurityPolicy,
  type PrepareOarChildEnvOptions,
  type PreparedOarChildEnv,
} from './env-hook.ts';

export {
  LEAF_OAR_ENVELOPE_SPEC_ENV,
  LEAF_OAR_LAUNCHER_PATH_ENV,
  LEAF_OAR_NODE_BIN_ENV,
  buildStandaloneBwrapCommand,
  buildStandaloneReadOnlySeatbeltProfile,
  createLauncherControlDir,
  extractOarTempFilePaths,
  filterAcpInboundLine,
  filterAcpOutboundLine,
  injectRoBindsIntoExistingBwrap,
  probeStandaloneBwrap,
  probeStandaloneSeatbelt,
  readLauncherMetaSync,
  resolveEnvelopeLauncherPath,
  resolveStaticLauncherShimPath,
  terminateLauncherPid,
  wireLineSplitter,
  type AcpSandboxFilterSpec,
  type BwrapReadOnlySpec,
  type EnvelopeLaunchMeta,
  type EnvelopeLaunchSpec,
  type LauncherControlDirHandle,
  type SeatbeltReadOnlySpec,
  type StandaloneReadOnlySeatbeltOptions,
} from './envelope-launcher.ts';
export * from './external-bridge.ts';
export * from './oar-drivers.ts';

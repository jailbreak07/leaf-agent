// Owner-only `GET /api/onboarding/local-tools` route.
// Enables browser-mode Web Console sessions launched via `leaf up` (without a paired Tauri
// execution node) to passively discover host-installed Coding CLIs and local Ollama / LM Studio
// model runtimes without reading third-party credential files or blocking the Gateway event loop.

export type {
  GatewayLocalCodingCliEntry,
  GatewayLocalModelRuntimeEntry,
  GatewayLocalToolsScanOptions,
  GatewayLocalToolsScanResult,
  GatewayLocalToolsScanner,
} from './onboarding-local-tools/types.ts';
export { scanGatewayLocalTools } from './onboarding-local-tools/scanner.ts';
export {
  checkCliRuntimeReadiness,
  getDiagnosticClis,
  invalidateRecentCliScan,
  syncRecentCliScanWithProbe,
} from './onboarding-local-tools/scan-cache.ts';
export { handleOnboardingLocalToolsRoute } from './onboarding-local-tools/route.ts';

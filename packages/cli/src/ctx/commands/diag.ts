// Command compatibility facade. Implementations live in cohesive submodules.
export { cmdDiag } from './diag/command.ts';
export {
  formatConnectionExperienceLines,
  formatConsoleRumLines,
  formatNodeDispatchLine,
  formatPinnedMemoryBudgetLines,
  formatSelfAuditLines,
  formatTurnPhaseLines,
  formatTurnTelemetryLines,
} from './diag/formatters.ts';
export { DEFAULT_LOCAL_GATEWAY_URL, resolveGatewayUrl } from './diag/probes.ts';

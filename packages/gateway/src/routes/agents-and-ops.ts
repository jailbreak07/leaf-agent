import { isManagedRuntimeMode } from '../managed-runtime.ts';
import type { RouteRequest } from './context.ts';
import { handleAgentRoutes } from './agents-and-ops/agent-routes.ts';
import {
  handleMonitorAndDiagnosticsRoutes,
  registerNodeDispatchMetricsProvider,
} from './agents-and-ops/diagnostics-and-spend.ts';
import { handleOpsCatalog } from './ops-catalog.ts';

export { registerNodeDispatchMetricsProvider };
export { buildMonitorSpendAsync, DEFAULT_SPEND_WINDOW, SPEND_WINDOWS } from './monitor-spend.ts';
export type { SpendWindowSpec } from './monitor-spend.ts';
export { handleOpsCatalog };

export async function handleAgentsAndOps(r: RouteRequest): Promise<boolean> {
  const managedRuntime = isManagedRuntimeMode(r.ctx.env ?? process.env);
  if (await handleAgentRoutes(r, managedRuntime)) return true;
  if (await handleOpsCatalog(r)) return true;
  if (await handleMonitorAndDiagnosticsRoutes(r, managedRuntime)) return true;
  return false;
}

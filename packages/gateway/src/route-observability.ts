// Gateway-side low-cardinality HTTP route normalization for KeyedLatencyTracker & RUM.
// Delegates directly to the single canonical classifier in @leaf/platform.

import { classifyGatewayRoute } from '../../platform/src/index.ts';

export function normalizeGatewayLatencyRoute(pathname: string): string {
  return classifyGatewayRoute(pathname).route;
}

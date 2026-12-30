// Gateway routes for Execution Node pairing, credential management, and CAS blob sync.
// Zero SQLite writes in Gateway: all credential/pairing persistence traverses Kernel UDS RPC.

export { handleNodeRoutes } from './nodes/route.ts';

// Gateway routes for sanitized runtime pool health inspection and controlled slot re-authentication.
// HTTP discovery markers remain at this stable import path.
//   - GET  /api/runtime-pools
//   - POST /api/runtime-pools/:nodeId/:slotId/clear-auth
//   - POST /api/runtime-pools/:nodeId/:slotId/reauth
//   - GET  /api/runtime-pools/reauth/:jobId
//   - POST /api/runtime-pools/reauth/:jobId/cancel
export type { RuntimePoolSlotStatus, RuntimePoolSlotView, RuntimePoolGroupSummary } from './runtime-pools/shared.ts';
export { resolveSlotCredentialLockPathForGateway, buildIsolatedSlotReauthEnv, validateRuntimePoolNodeId, validateRuntimePoolSlotId, sanitizeRuntimePoolText, detectClientLocality } from './runtime-pools/shared.ts';
export { collectRuntimePoolsSnapshot } from './runtime-pools/snapshot.ts';
export type { ClearLocalSlotAuthResult } from './runtime-pools/mutation.ts';
export { createExecdSlotReauthenticatedHook, clearLocalSlotAuthQuarantine } from './runtime-pools/mutation.ts';
export { handleRuntimePoolRoutes } from './runtime-pools/routes.ts';

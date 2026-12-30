// Remote Execution Node pairing client (`POST /api/nodes/pair/exchange`) and `0600` identity store.
// Persists `<dataDir>/remote-node-identity.json` atomically with strict symlink/permission/TOCTOU checks.

export {
  DEFAULT_PAIRING_TIMEOUT_MS,
  MAX_REMOTE_IDENTITY_FILE_BYTES,
  REMOTE_NODE_IDENTITY_FILENAME,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
  type ControlPlaneEndpoints,
  type CreateNodePairingCodeOptions,
  type CreateNodePairingCodeResult,
  type LoadRemoteNodeIdentityOptions,
  type PairRemoteNodeOptions,
  type PairRemoteNodeResult,
  type PersistedRemoteNodeIdentity,
} from './remote-pairing/contracts.ts';

export {
  describeFetchFailure,
  normalizeControlPlaneEndpoints,
  normalizeRemoteCandidateNodeId,
  sanitizeUrlForError,
} from './remote-pairing/endpoints.ts';

export {
  loadRemoteNodeIdentity,
  resolveRemoteNodeIdentityPath,
} from './remote-pairing/identity-store.ts';

export { pairRemoteNode } from './remote-pairing/pair-exchange.ts';

export {
  NodeAdminAuthError,
  createNodePairingCode,
  formatNodePairingCodeHuman,
  requestNodeAdmin,
} from './remote-pairing/admin-client.ts';

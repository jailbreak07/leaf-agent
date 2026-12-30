// Timing and close-policy constants shared by reconnect and completion transport paths.
export const LEGACY_BUSY_RETRY_FLOOR_MS = 250;
export const INITIAL_UPLOAD_BACKOFF_MS = 500;
export const MAX_UPLOAD_BACKOFF_MS = 30_000;
export const MAX_TIMER_MS = 2_147_483_647;
export const DEFAULT_COMPLETION_UPLOAD_CONCURRENCY = 6;
export const STABLE_CONNECTION_MS = 10_000;
export const BACKOFF_WAKE_PROBE_MS = 5_000;
export const BACKOFF_WAKE_DRIFT_MS = 15_000;
export const SUPERSEDED_BACKOFF_STEPS = 4;
export const UNSUPPORTED_VERSION_BACKOFF_STEPS = 5;

export const TERMINAL_CREDENTIAL_REVOKED_REASONS: ReadonlySet<string> = new Set([
  'credential_revoked', 'revoked', 'node_revoked', 'invalid_node_token',
  'credential_not_found', 'unknown_node', 'forbidden', 'permission_denied',
  'capability_denied', 'placement_denied',
]);
export const DEDICATED_WS_REVOKED_CLOSE_CODES: ReadonlySet<number> = new Set([4001, 4003]);

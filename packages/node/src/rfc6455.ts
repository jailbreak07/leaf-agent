// Pure-Node RFC 6455 WebSocket server & client framing, upgrade validation,
// and timing-safe Bearer auth helpers.

export {
  RECOVERABLE_AUTH_FAILURE_REASONS,
  TRANSIENT_AUTH_FAILURE_REASONS,
  classifyAuthFailure,
  createTokenAuthenticator,
  isRecoverableAuthFailureReason,
  isTransientAuthFailureReason,
  verifyBearerToken,
  type AuthFailureHttpResponse,
  type AuthResult,
} from './rfc6455/auth.ts';

export {
  DEFAULT_MAX_WS_BUFFERED_BYTES,
  DEFAULT_MAX_WS_FRAGMENTS,
  DEFAULT_MAX_WS_PAYLOAD_BYTES,
  DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS,
  parseClosePayload,
  startWebSocketPings,
  type NodeWebSocketConnection,
  type NodeWebSocketOptions,
  type Rfc6455Options,
  type TransportConnection,
} from './rfc6455/framing.ts';

export {
  Rfc6455ServerConnection,
  upgradeHttpToWebSocket,
} from './rfc6455/connection.ts';

export { WebSocketHandshakeError } from './rfc6455/proxy-tunnel.ts';

export { openNode24WebSocket } from './rfc6455/client.ts';

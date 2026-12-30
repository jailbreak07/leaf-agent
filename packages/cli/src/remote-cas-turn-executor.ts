// Default `executeRemoteTurn` implementation for `RemoteCasTurnTransportAdapter` (`--mode remote-cas`).
// Unified with local workers:
//   1. Ephemeral per-turn CAS input staging (`<dataDir>/remote-turns/<turn>-<rand>`, mode 0700, always cleaned up)
//      + persistent per-(actorId, issueId) workspace (`<dataDir>/remote-workspaces/<key>/workspace`, mode 0700)
//   2. Verified CAS input hydration (manifest JSON, validated tar archives via `assertSafeTarArchiveSync`, relative files)
//   3. Least-privilege capability enforcement via `computeTurnCapabilityMount` when node capabilities config is present
//   4. Runtime driver resolution & native session resume (or verified prior-turn context fallback) via `RuntimeDriverRegistry`
//   5. Timeout & AbortSignal cancellation propagation (`turn.cancel` / `cancel_stale` / `daemon.stop`)
//   6. Redacted progress streaming & CAS output persistence (auto-pushed by `RemoteCasTurnTransportAdapter.finalizeTurn`)

export {
  DEFAULT_REMOTE_TURN_TIMEOUT_MS,
  MAX_DELTA_BUFFER_BYTES,
  MAX_REMOTE_TURN_TIMEOUT_MS,
  type RemoteCasTurnExecutorOptions,
  type RemoteCasTurnHooks,
} from './remote-cas-turn-executor/types.ts';
export { createDefaultRemoteCasTurnExecutor } from './remote-cas-turn-executor/executor.ts';

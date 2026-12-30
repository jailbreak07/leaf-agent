import { validateActionScopeText } from '../action-scope.ts';
import { assertProtocolHygiene, type TurnAssignFrame, type TurnEffort, type TurnSandboxMode, type TurnTelemetry } from '../protocol.ts';
import type { DispatchTurnRequest } from '../wss-server.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_SANDBOX_MODES = new Set<TurnSandboxMode>(['read_only', 'workspace_write', 'full_access']);
const VALID_TURN_EFFORTS = new Set<TurnEffort>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);

export function validateDispatchTurnInput(req: DispatchTurnRequest): boolean {
  assertProtocolHygiene(req, 'turn.assign');
  validateActionScopeText(req.actionScope);
  if (req.leaseEpoch !== undefined && (typeof req.leaseEpoch !== 'number' || !Number.isInteger(req.leaseEpoch) || req.leaseEpoch < 1)) {
    return false;
  }
  if (req.inputManifestSha256 !== undefined && !SHA256_HEX_RE.test(req.inputManifestSha256)) return false;
  if (req.model !== undefined && (typeof req.model !== 'string' || req.model.trim().length === 0)) return false;
  if (req.issueId !== undefined && (typeof req.issueId !== 'string' || req.issueId.trim().length === 0 || /[\x00-\x1f\x7f]/.test(req.issueId))) return false;
  if (req.sandboxMode !== undefined && !VALID_SANDBOX_MODES.has(req.sandboxMode)) return false;
  if (
    req.requiredCapabilities !== undefined &&
    (!Array.isArray(req.requiredCapabilities) ||
      req.requiredCapabilities.some((c) => typeof c !== 'string' || c.trim().length === 0))
  ) {
    return false;
  }
  if (req.timeoutMs !== undefined && (typeof req.timeoutMs !== 'number' || !Number.isInteger(req.timeoutMs) || req.timeoutMs < 1)) {
    return false;
  }
  if (req.effort !== undefined && (typeof req.effort !== 'string' || !VALID_TURN_EFFORTS.has(req.effort))) {
    return false;
  }
  if (req.subagents !== undefined && typeof req.subagents !== 'boolean') {
    return false;
  }
  return true;
}

export function buildTurnAssignFrame(
  req: DispatchTurnRequest,
  leaseEpoch: number,
  ts: number,
): TurnAssignFrame {
  return {
    type: 'turn.assign', turnId: req.turnId, leaseEpoch,
    agentType: req.agentType, actionScope: req.actionScope, ts,
    ...(req.model !== undefined ? { model: req.model } : {}),
    ...(req.sandboxMode !== undefined ? { sandboxMode: req.sandboxMode } : {}),
    ...(req.requiredCapabilities !== undefined ? { requiredCapabilities: [...req.requiredCapabilities] } : {}),
    ...(req.actorId !== undefined ? { actorId: req.actorId } : {}),
    ...(req.issueId !== undefined ? { issueId: req.issueId } : {}),
    ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
    ...(req.worktreeLeaseId !== undefined ? { worktreeLeaseId: req.worktreeLeaseId } : {}),
    ...(req.worktreePath !== undefined ? { worktreePath: req.worktreePath } : {}),
    ...(req.branch !== undefined ? { branch: req.branch } : {}),
    ...(req.blobRefs !== undefined ? { blobRefs: [...req.blobRefs] } : {}),
    ...(req.workspaceTruncation ? { workspaceTruncation: req.workspaceTruncation } : {}),
    ...(req.inputManifestSha256 !== undefined ? { inputManifestSha256: req.inputManifestSha256 } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.effort !== undefined ? { effort: req.effort } : {}),
    ...(req.subagents !== undefined ? { subagents: req.subagents } : {}),
    ...(req.traceparent !== undefined ? { traceparent: req.traceparent } : {}),
    ...(req.telemetry !== undefined ? { telemetry: req.telemetry } : {}),
  };
}


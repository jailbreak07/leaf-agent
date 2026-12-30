// Hygienic `BridgeTurnAssignInput` construction, action-scope sanitization,
// worktree path validation, and W3C traceparent generation.

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  CONTROL_CHAR_RE,
  MAX_CAPABILITY_LEN,
  MAX_REQUIRED_CAPABILITIES,
  findSecretViolation,
  normalizePolicyEffort,
} from '../../../platform/src/index.ts';
import { validateActionScopeText } from '../action-scope.ts';
import { isValidSha256Hex } from '../git-sync.ts';
import type { BridgeTurnAssignInput } from '../kernel-bridge.ts';
import { assertProtocolHygiene, isValidTraceparent } from '../protocol.ts';
import {
  MAX_BLOB_REFS,
  VALID_ACTOR_KINDS,
  VALID_SANDBOX_MODES,
  parsePositiveTimeoutMs,
  type RunnableActorCandidate,
} from './contracts.ts';

const isSafeWorktreePath = (raw: unknown): raw is string =>
  typeof raw === 'string' && Boolean(raw.trim()) && !raw.includes('\0') && path.isAbsolute(raw.trim()) && !findSecretViolation(raw.trim());

function buildHygienicActionScope(actorId: string, kind: string): string {
  const safeKind = VALID_ACTOR_KINDS.has(kind.trim().toLowerCase()) ? kind.trim().toLowerCase() : 'worker';
  const cleanId = actorId.replace(/[\r\n\0\t]/g, ' ').replace(/\s+/g, '-').trim().slice(0, 48);
  const candidate = cleanId ? `actor_turn: kind=${safeKind} actor=${cleanId}` : `actor_turn: kind=${safeKind}`;
  try {
    validateActionScopeText(candidate);
    if (!findSecretViolation(candidate)) return candidate;
  } catch { /* fall back to minimal safe scope */ }
  const fallback = `actor_turn: kind=${safeKind}`;
  validateActionScopeText(fallback);
  return fallback;
}

export function createTraceparent(): string {
  let traceId = randomBytes(16).toString('hex');
  let spanId = randomBytes(8).toString('hex');
  if (/^0+$/.test(traceId)) traceId = `1${traceId.slice(1)}`;
  if (/^0+$/.test(spanId)) spanId = `1${spanId.slice(1)}`;
  return `00-${traceId}-${spanId}-01`;
}

/** Construct a strict whitelisted `BridgeTurnAssignInput` with zero forbidden keys, SHA-256 `blobRefs`, and valid `actionScope`. */
export function buildActorTurnAssignInput(
  candidate: RunnableActorCandidate, agentType: string, turnId: string, resolvedModel?: string | null,
  worktreeLeaseId?: string | null,
  leaseEpoch?: number | null,
): BridgeTurnAssignInput {
  const cleanActorId = candidate.actorId.trim();
  const safeStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() && !findSecretViolation(v.trim()) ? v.trim() : undefined;
  const cleanModel = safeStr(resolvedModel?.trim() || candidate.model);
  const rawWorktree =
    candidate.worktreePath ??
    (candidate.workspace?.kind === 'worktree' ? candidate.workspace.root : undefined) ??
    candidate.workDir;
  const cleanWorktree = isSafeWorktreePath(rawWorktree) ? rawWorktree.trim() : undefined;
  const cleanSandbox = candidate.sandboxMode && VALID_SANDBOX_MODES.has(candidate.sandboxMode) ? candidate.sandboxMode : undefined;
  const cleanIssueId = safeStr(candidate.issueId);
  const cleanSession = safeStr(candidate.sessionId);
  const cleanLeaseId = safeStr(worktreeLeaseId);
  const cleanLeaseEpoch =
    typeof leaseEpoch === 'number' && Number.isInteger(leaseEpoch) && leaseEpoch >= 1
      ? leaseEpoch
      : undefined;
  const cleanBranch = safeStr(candidate.branch ?? (candidate.workspace?.kind === 'worktree' ? candidate.workspace.branch : undefined));
  const cleanCaps = Array.isArray(candidate.requiredCapabilities)
    ? [...new Set(
        candidate.requiredCapabilities
          .filter((c): c is string => typeof c === 'string')
          .map((c) => c.trim())
          .filter((c) => c.length > 0 && c.length <= MAX_CAPABILITY_LEN && !CONTROL_CHAR_RE.test(c) && !findSecretViolation(c)),
      )].slice(0, MAX_REQUIRED_CAPABILITIES)
    : undefined;
  const cleanBlobRefs = Array.isArray(candidate.blobRefs)
    ? [...new Set(
        candidate.blobRefs.filter((r): r is string => isValidSha256Hex(r)),
      )].slice(0, MAX_BLOB_REFS)
    : undefined;
  const cleanInputManifest = isValidSha256Hex(candidate.inputManifestSha256)
    ? candidate.inputManifestSha256
    : undefined;
  const cleanTimeoutMs = parsePositiveTimeoutMs(candidate.timeoutMs);
  const cleanEffort = normalizePolicyEffort(candidate.effort);
  const cleanSubagents = typeof candidate.subagents === 'boolean' ? candidate.subagents : undefined;
  const traceparent = typeof candidate.traceparent === 'string' && isValidTraceparent(candidate.traceparent.trim())
    ? candidate.traceparent.trim()
    : createTraceparent();
  const input: BridgeTurnAssignInput = {
    turnId, actorId: cleanActorId, agentType, actionScope: buildHygienicActionScope(cleanActorId, candidate.kind),
    ...(cleanLeaseEpoch !== undefined ? { leaseEpoch: cleanLeaseEpoch } : {}),
    ...(cleanModel !== undefined ? { model: cleanModel } : {}),
    ...(cleanWorktree !== undefined ? { worktreePath: cleanWorktree } : {}),
    ...(cleanLeaseId !== undefined ? { worktreeLeaseId: cleanLeaseId } : {}),
    ...(cleanSandbox !== undefined ? { sandboxMode: cleanSandbox } : {}),
    ...(cleanIssueId !== undefined ? { issueId: cleanIssueId } : {}),
    ...(cleanSession !== undefined ? { sessionId: cleanSession } : {}),
    ...(cleanBranch !== undefined ? { branch: cleanBranch } : {}),
    ...(cleanCaps && cleanCaps.length > 0 ? { requiredCapabilities: cleanCaps } : {}),
    ...(cleanBlobRefs && cleanBlobRefs.length > 0 ? { blobRefs: cleanBlobRefs } : {}),
    ...(cleanInputManifest !== undefined ? { inputManifestSha256: cleanInputManifest } : {}),
    ...(cleanTimeoutMs !== undefined ? { timeoutMs: cleanTimeoutMs } : {}),
    ...(cleanEffort !== undefined ? { effort: cleanEffort } : {}),
    ...(cleanSubagents !== undefined ? { subagents: cleanSubagents } : {}),
    traceparent,
  };
  assertProtocolHygiene(input, 'turn.assign');
  return input;
}

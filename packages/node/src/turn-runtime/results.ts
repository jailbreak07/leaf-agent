import { TURN_BUSY_REASON } from '../protocol.ts';
import { isActiveLeaseState, type TurnLeaseRecord } from '../lease-state.ts';
import { redactSecrets } from '../../../platform/src/index.ts';
import {
  isValidSha256Hex, type NodeTurnResultRecord, type PersistedDispatchedTurnMeta,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';

const MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS = 4_096;

const REMOTE_WORKSPACE_ABS_RE = /[^\s"'`]*\/remote-workspaces\/[^/\s"'`]+\/workspace(?:\/([^\s"'`]*))?/g;

export function normalizeRemotePersistedStepPath(raw: string): string {
  return raw.replace(REMOTE_WORKSPACE_ABS_RE, (_m, sub?: string) => (sub ? sub : '.'));
}

export function normalizeTurnResultRecord(input: NodeTurnResultRecord): NodeTurnResultRecord {
  const cleanOutputSha = isValidSha256Hex(input.outputSha256) ? input.outputSha256 : undefined;
  const cleanSessionId =
    typeof input.sessionId === 'string' && input.sessionId.trim().length > 0 && input.sessionId.trim().length <= 256
      ? input.sessionId.trim()
      : undefined;
  const cleanError = typeof input.error === 'string' && input.error.trim().length > 0 ? input.error : undefined;
  const cleanDiagnostics =
    typeof input.diagnostics === 'string' && input.diagnostics.trim().length > 0
      ? redactSecrets(input.diagnostics.trim()).slice(0, MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS)
      : undefined;
  const cleanActorId = typeof input.actorId === 'string' && input.actorId.trim().length > 0 ? input.actorId.trim() : undefined;
  const cleanIssueId = typeof input.issueId === 'string' && input.issueId.trim().length > 0 ? input.issueId.trim() : undefined;
  const cleanNodeId = typeof input.nodeId === 'string' && input.nodeId.trim().length > 0 ? input.nodeId.trim() : undefined;
  const cleanLeaseEpoch =
    typeof input.leaseEpoch === 'number' && Number.isInteger(input.leaseEpoch) && input.leaseEpoch > 0
      ? input.leaseEpoch
      : undefined;
  const cleanSeqs =
    Array.isArray(input.inboxSeqs) && input.inboxSeqs.length > 0
      ? [...new Set(input.inboxSeqs.filter((s) => Number.isFinite(s) && s > 0).map((s) => Math.trunc(s)))].sort((a, b) => a - b)
      : undefined;
  return {
    turnId: input.turnId.trim(),
    ...(input.workspaceBinding ? { workspaceBinding: input.workspaceBinding } : {}),
    ...(input.deliverablesBinding ? { deliverablesBinding: input.deliverablesBinding } : {}),
    ...(cleanActorId !== undefined ? { actorId: cleanActorId } : {}),
    ...(cleanIssueId !== undefined ? { issueId: cleanIssueId } : {}),
    ...(cleanNodeId !== undefined ? { nodeId: cleanNodeId } : {}),
    ...(input.kernelTurnLeaseEpoch && Number.isSafeInteger(input.kernelTurnLeaseEpoch) && input.kernelTurnLeaseEpoch > 0
      ? { kernelTurnLeaseEpoch: input.kernelTurnLeaseEpoch } : {}),
    ...(cleanLeaseEpoch !== undefined ? { leaseEpoch: cleanLeaseEpoch } : {}),
    ...(input.transportMode === 'remote-cas' ? { transportMode: input.transportMode } : {}),
    outcome: input.outcome,
    ...(cleanOutputSha !== undefined ? { outputSha256: cleanOutputSha } : {}),
    ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
    ...(cleanError !== undefined ? { error: cleanError } : {}),
    ...(cleanDiagnostics !== undefined ? { diagnostics: cleanDiagnostics } : {}),
    completedAt: Number.isFinite(input.completedAt) ? Math.floor(input.completedAt) : Date.now(),
    ...(cleanSeqs && cleanSeqs.length > 0 ? { inboxSeqs: cleanSeqs } : {}),
  };
}

// Older local-fs nodes sent the exact capacity reason as a turn error.
export function isBusyCompletion(outcome: TurnLeaseRecord['outcome'], error?: string): boolean {
  return (outcome === 'cancelled' && error === TURN_BUSY_REASON) ||
    (outcome === 'error' && error === 'runtime_at_capacity');
}

function formatDiagnosticSection(label: string, raw: unknown, maxChars = 1_500): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const clean = redactSecrets(trimmed);
  const bounded = clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
  return `[${label}]\n${bounded}`;
}

function cloneTurnResultRecord(rec: NodeTurnResultRecord): NodeTurnResultRecord {
  const { workspaceBinding, deliverablesBinding: _deliverablesBinding, kernelTurnLeaseEpoch: _epoch, ...result } = rec;
  return {
    ...result,
    ...(workspaceBinding?.workspaceTruncation ? { workspaceTruncation: { ...workspaceBinding.workspaceTruncation } } : {}),
    ...(rec.inboxSeqs ? { inboxSeqs: [...rec.inboxSeqs] } : {}),
  };
}

export function createTurnResults(runtime: TurnRuntime) {
  function buildFailureDiagnostics(input: {
    turnId: string;
    actorId: string;
    nodeId?: string;
    outputSha256?: string;
    progressTail?: readonly string[];
    existingDiagnostics?: string;
  }): string | undefined {
    const sections: string[] = [];
    if (input.existingDiagnostics?.trim()) {
      sections.push(redactSecrets(input.existingDiagnostics.trim()));
    }
    if (input.outputSha256 && isValidSha256Hex(input.outputSha256) && runtime.workspaceStore?.cas) {
      try {
        const blob = runtime.workspaceStore.cas.getSync(input.outputSha256);
        if (blob) {
          const parsed = JSON.parse(blob.data.toString('utf8')) as Record<string, unknown>;
          const matchesTurn =
            !parsed.turnId || parsed.turnId === input.turnId;
          const matchesActor =
            !parsed.actorId || parsed.actorId === input.actorId;
          if (parsed && typeof parsed === 'object' && matchesTurn && matchesActor) {
            const stderrSec = formatDiagnosticSection('stderr', parsed.stderr);
            const stdoutSec = formatDiagnosticSection('stdout', parsed.stdout);
            // A completed answer is delivered in full by remoteBoundary.
            const partialSec = parsed.errorCode === 'remote_cas_snapshot_too_large'
              ? null : formatDiagnosticSection('partial_output', parsed.partialOutput ?? parsed.text);
            const diagSec = formatDiagnosticSection('diagnostics', parsed.diagnostics);
            if (stderrSec) sections.push(stderrSec);
            if (stdoutSec) sections.push(stdoutSec);
            if (partialSec) sections.push(partialSec);
            if (diagSec) sections.push(diagSec);
          }
        }
      } catch { /* best-effort diagnostic CAS read */ }
    }
    if (input.progressTail && input.progressTail.length > 0) {
      const joined = input.progressTail.join('\n').trim();
      if (joined) {
        const progressSec = formatDiagnosticSection('progress_tail', joined, 1_500);
        if (progressSec) sections.push(progressSec);
      }
    }
    if (sections.length === 0) return undefined;
    const combined = redactSecrets(sections.join('\n\n'));
    return combined.length > MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS
      ? `${combined.slice(0, MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS)}…`
      : combined;
  }
  function readPersistedTurnResult(turnId: string): NodeTurnResultRecord | null {
    if (!runtime.turnResultStore) return null;
    try {
      const stored = runtime.turnResultStore.get(turnId);
      return stored ? normalizeTurnResultRecord(stored) : null;
    } catch (err) {
      runtime.log({
        event: 'gateway.node_turn_dispatcher.turn_result_read_error',
        ts: runtime.now(), turnId, error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  function persistTurnResult(record: NodeTurnResultRecord): void {
    if (!runtime.turnResultStore) return;
    try {
      runtime.turnResultStore.set(record.turnId, record);
    } catch (err) {
      runtime.log({
        event: 'gateway.node_turn_dispatcher.turn_result_persist_error',
        ts: runtime.now(), turnId: record.turnId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function recordTurnResult(input: NodeTurnResultRecord): { record: NodeTurnResultRecord; created: boolean } {
    const normalized = normalizeTurnResultRecord({
      ...input, kernelTurnLeaseEpoch: runtime.kernelTurnLeases.get(input.turnId)?.leaseEpoch ?? input.kernelTurnLeaseEpoch,
    });
    const existing = runtime.turnResultsById.get(normalized.turnId) ?? readPersistedTurnResult(normalized.turnId);
    if (existing) {
      const canUpgradeReopenedCancelled =
        existing.outcome === 'cancelled' &&
        normalized.outcome !== 'cancelled' &&
        runtime.reopenedCancelledTurnIds.has(normalized.turnId) &&
        (!existing.nodeId || !normalized.nodeId || existing.nodeId === normalized.nodeId) &&
        (!existing.leaseEpoch || !normalized.leaseEpoch || existing.leaseEpoch === normalized.leaseEpoch);
      if (canUpgradeReopenedCancelled) {
        runtime.reopenedCancelledTurnIds.delete(normalized.turnId);
        const upgraded = normalizeTurnResultRecord({
          ...existing,
          ...normalized,
          kernelTurnLeaseEpoch: existing.kernelTurnLeaseEpoch ?? normalized.kernelTurnLeaseEpoch,
          workspaceBinding: normalized.workspaceBinding ?? existing.workspaceBinding,
          deliverablesBinding: normalized.deliverablesBinding ?? existing.deliverablesBinding,
          transportMode: normalized.transportMode ?? existing.transportMode,
          actorId: normalized.actorId ?? existing.actorId,
          issueId: normalized.issueId ?? existing.issueId,
          nodeId: normalized.nodeId ?? existing.nodeId,
          pinnedNodeId: normalized.pinnedNodeId ?? existing.pinnedNodeId,
          leaseEpoch: normalized.leaseEpoch ?? existing.leaseEpoch,
          inboxSeqs: normalized.inboxSeqs ?? existing.inboxSeqs,
          ...(normalized.outcome === 'ok' ? { error: undefined, diagnostics: undefined } : {}),
        });
        setBoundedLru(runtime.turnResultsById, upgraded.turnId, upgraded, runtime.maxStoredTurnResults);
        persistTurnResult(upgraded);
        if (runtime.onTurnResult) {
          try {
            runtime.onTurnResult(cloneTurnResultRecord(upgraded));
          } catch (err) {
            runtime.log({
              event: 'gateway.node_turn_dispatcher.turn_result_hook_error',
              ts: runtime.now(), turnId: upgraded.turnId, error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return { record: upgraded, created: true };
      }
      if (existing.outcome !== normalized.outcome ||
          (existing.nodeId && normalized.nodeId && existing.nodeId !== normalized.nodeId) ||
          (existing.leaseEpoch && normalized.leaseEpoch && existing.leaseEpoch !== normalized.leaseEpoch) ||
          (existing.outputSha256 && normalized.outputSha256 && existing.outputSha256 !== normalized.outputSha256)) {
        return { record: existing, created: false };
      }
      const merged: NodeTurnResultRecord = {
        ...existing,
        kernelTurnLeaseEpoch: existing.kernelTurnLeaseEpoch ?? normalized.kernelTurnLeaseEpoch,
        workspaceBinding: existing.workspaceBinding ?? normalized.workspaceBinding,
        deliverablesBinding: existing.deliverablesBinding ?? normalized.deliverablesBinding,
        transportMode: existing.transportMode ?? normalized.transportMode,
        ...(existing.actorId === undefined && normalized.actorId !== undefined ? { actorId: normalized.actorId } : {}),
        ...(existing.nodeId === undefined && normalized.nodeId !== undefined ? { nodeId: normalized.nodeId } : {}),
        ...(existing.leaseEpoch === undefined && normalized.leaseEpoch !== undefined ? { leaseEpoch: normalized.leaseEpoch } : {}),
        ...(existing.outputSha256 === undefined && normalized.outputSha256 !== undefined ? { outputSha256: normalized.outputSha256 } : {}),
        ...(existing.error === undefined && normalized.error !== undefined ? { error: normalized.error } : {}),
        ...(existing.diagnostics === undefined && normalized.diagnostics !== undefined ? { diagnostics: normalized.diagnostics } : {}),
        ...(input.inboxSeqs !== undefined ? { inboxSeqs: normalized.inboxSeqs } : {}),
      };
      const changed =
        merged.kernelTurnLeaseEpoch !== existing.kernelTurnLeaseEpoch ||
        merged.workspaceBinding !== existing.workspaceBinding ||
        merged.deliverablesBinding !== existing.deliverablesBinding ||
        merged.transportMode !== existing.transportMode ||
        merged.actorId !== existing.actorId ||
        merged.nodeId !== existing.nodeId ||
        merged.leaseEpoch !== existing.leaseEpoch ||
        merged.outputSha256 !== existing.outputSha256 ||
        merged.error !== existing.error ||
        merged.diagnostics !== existing.diagnostics ||
        merged.inboxSeqs !== existing.inboxSeqs;
      setBoundedLru(runtime.turnResultsById, merged.turnId, merged, runtime.maxStoredTurnResults);
      if (changed) persistTurnResult(merged);
      return { record: merged, created: false };
    }
    setBoundedLru(runtime.turnResultsById, normalized.turnId, normalized, runtime.maxStoredTurnResults);
    persistTurnResult(normalized);
    if (runtime.onTurnResult) {
      try {
        runtime.onTurnResult(cloneTurnResultRecord(normalized));
      } catch (err) {
        runtime.log({
          event: 'gateway.node_turn_dispatcher.turn_result_hook_error',
          ts: runtime.now(), turnId: normalized.turnId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { record: normalized, created: true };
  }

  function getTurnResult(turnId: string): NodeTurnResultRecord | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const cached = runtime.turnResultsById.get(cleanTurnId);
    if (cached) return cloneTurnResultRecord(cached);
    const persisted = readPersistedTurnResult(cleanTurnId);
    if (persisted) {
      setBoundedLru(runtime.turnResultsById, persisted.turnId, persisted, runtime.maxStoredTurnResults);
      return cloneTurnResultRecord(persisted);
    }
    const lease = runtime.nodeBridge.getTurnLease(cleanTurnId);
    if (lease && !isActiveLeaseState(lease.state) && lease.outcome) {
      if (isBusyCompletion(lease.outcome, lease.error)) return null;
      return normalizeTurnResultRecord({
        turnId: lease.turnId,
        nodeId: lease.nodeId,
        leaseEpoch: lease.leaseEpoch,
        outcome: lease.outcome,
        ...(lease.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
        ...(lease.error !== undefined ? { error: lease.error } : lease.cancelReason !== undefined ? { error: lease.cancelReason } : {}),
        completedAt: lease.completedAt ?? lease.updatedAt,
      });
    }
    return null;
  }

  function listTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    const filterActorId = opts?.actorId?.trim() || undefined;
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 50)));
    const byId = new Map<string, NodeTurnResultRecord>();
    if (runtime.turnResultStore?.list) {
      try {
        for (const item of runtime.turnResultStore.list({ actorId: filterActorId, limit })) {
          const norm = normalizeTurnResultRecord(item);
          if (filterActorId && norm.actorId !== filterActorId) continue;
          byId.set(norm.turnId, norm);
        }
      } catch (err) {
        runtime.log({
          event: 'gateway.node_turn_dispatcher.turn_result_list_error',
          ts: runtime.now(), error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const item of runtime.turnResultsById.values()) {
      if (filterActorId && item.actorId !== filterActorId) continue;
      byId.set(item.turnId, item);
    }
    return [...byId.values()]
      .sort((a, b) => b.completedAt - a.completedAt)
      .slice(0, limit)
      .map(cloneTurnResultRecord);
  }

  function savePersistedDispatchedTurn(meta: PersistedDispatchedTurnMeta): void {
    if (!runtime.turnResultStore?.saveDispatchedTurn) return;
    try {
      runtime.turnResultStore.saveDispatchedTurn(meta);
    } catch {
      // Best-effort persistence; never fail live turn dispatch.
    }
  }

  function getPersistedDispatchedTurn(turnId: string): PersistedDispatchedTurnMeta | null {
    if (!runtime.turnResultStore?.getDispatchedTurn) return null;
    try {
      return runtime.turnResultStore.getDispatchedTurn(turnId);
    } catch {
      return null;
    }
  }

  function deletePersistedDispatchedTurn(turnId: string): void {
    if (!runtime.turnResultStore?.deleteDispatchedTurn) return;
    try {
      runtime.turnResultStore.deleteDispatchedTurn(turnId);
    } catch {
      // Best-effort cleanup.
    }
  }

  return {
    getTurnResult, listTurnResults, getPersistedDispatchedTurn, deletePersistedDispatchedTurn,
    readPersistedTurnResult, recordTurnResult, buildFailureDiagnostics, persistTurnResult,
    savePersistedDispatchedTurn,
  };
}

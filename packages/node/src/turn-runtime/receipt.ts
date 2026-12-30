import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalHostRoot, type BoundaryRequest, type BoundarySpendAccountingItem,
} from '../../../kernel/src/index.ts';
import { readTurnUsage } from '../protocol.ts';
import { isValidGitCommitSha } from '../git-sync.ts';
import {
  cleanupDeliverablesBackups, cleanupHostUndoBlobs, collectHostUndoBlobIds, prepareDeliverablesApply,
  prepareWorkspaceApply, rollbackHostUndo, sweepOrphanHostUndoBlobs, type StagedApplyPlan,
} from '../remote-cas-workspace.ts';
import { parseActorWorkspaceBindingJson, redactSecrets } from '../../../platform/src/index.ts';
import { isLocalModelId } from '@leaf/platform/provider-descriptors';
import {
  isValidSha256Hex, parseRoutingMetaFromInboxPayload, queryAdoptedActorInboxSeqsFromDb,
  type DispatchedActorRecord, type NodeTurnResultRecord, type PendingHostUndo,
} from '../node-turn-routing.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';
import { isRecoverableRemoteAttemptInterruption } from './leases.ts';
import { normalizeRemotePersistedStepPath, normalizeTurnResultRecord } from './results.ts';
import { isRemoteDiskFullError } from './settlement.ts';

const MAX_REMOTE_PERSISTED_STEPS = 200;
const MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS = 8_192;
const MAX_REMOTE_PERSISTED_STEP_DETAIL_CHARS = 1_024;

function extractSanitizedRemoteSteps(
  output: Record<string, unknown> | null,
  workspaceRoot?: string,
): Array<Record<string, unknown>> {
  if (!output || !Array.isArray(output.steps)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const raw of output.steps) {
    if (out.length >= MAX_REMOTE_PERSISTED_STEPS) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const kind = obj.kind === 'thinking' || obj.kind === 'tool' ? obj.kind : null;
    if (!kind) continue;
    const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? Math.floor(obj.ts) : Date.now();
    const endTs = typeof obj.endTs === 'number' && Number.isFinite(obj.endTs) ? Math.floor(obj.endTs) : undefined;
    const rawStatus = typeof obj.status === 'string' ? obj.status : 'done';
    const status = rawStatus === 'error' || rawStatus === 'running' || rawStatus === 'done' ? rawStatus : 'done';
    if (kind === 'thinking') {
      const text = typeof obj.text === 'string' && obj.text.trim()
        ? redactSecrets(normalizeRemotePersistedStepPath(obj.text)).slice(0, MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS)
        : '';
      if (!text) continue;
      out.push({
        kind: 'thinking',
        text,
        status: status === 'running' ? 'done' : status,
        ts,
        ...(endTs !== undefined ? { endTs } : {}),
      });
      continue;
    }
    const toolName = typeof obj.toolName === 'string' && obj.toolName.trim()
      ? obj.toolName.trim().slice(0, 64)
      : 'tool';
    const detail = typeof obj.detail === 'string' && obj.detail.trim()
      ? redactSecrets(normalizeRemotePersistedStepPath(obj.detail.trim())).slice(0, MAX_REMOTE_PERSISTED_STEP_DETAIL_CHARS)
      : undefined;
    const stepOutput = typeof obj.output === 'string' && obj.output.length > 0
      ? redactSecrets(normalizeRemotePersistedStepPath(obj.output)).slice(0, MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS)
      : undefined;
    const callId = typeof obj.callId === 'string' && obj.callId.trim()
      ? obj.callId.trim().slice(0, 128)
      : undefined;
    const exitCode = typeof obj.exitCode === 'number' && Number.isFinite(obj.exitCode)
      ? Math.trunc(obj.exitCode)
      : undefined;
    let cwd: string | undefined;
    if (typeof obj.cwd === 'string' && obj.cwd.trim()) {
      const normalizedCwd = normalizeRemotePersistedStepPath(obj.cwd.trim()).replaceAll('\\', '/').replace(/^\.\//, '');
      if (!normalizedCwd || normalizedCwd === '.') {
        cwd = workspaceRoot ? '.' : '.';
      } else if (!path.isAbsolute(normalizedCwd) && !/(?:^|\/)\.\.(?:\/|$)/.test(normalizedCwd)) {
        cwd = normalizedCwd.slice(0, 256);
      }
    } else if (workspaceRoot) {
      cwd = '.';
    }
    out.push({
      kind: 'tool',
      toolName,
      ...(detail ? { detail } : {}),
      ...(cwd ? { cwd } : {}),
      ...(stepOutput ? { output: stepOutput } : {}),
      ...(callId ? { callId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      status: status === 'running' ? 'done' : status,
      ts,
      ...(endTs !== undefined ? { endTs } : {}),
    });
  }
  return out;
}

function isTurnNotOwnedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'TURN_NOT_OWNED' || code === 'ATTEMPT_ALREADY_SETTLED') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /TURN_NOT_OWNED|ATTEMPT_ALREADY_SETTLED|is not the active lease|lease expired|is already terminal \(status=/i.test(msg);
}

export function createTurnReceipt(runtime: TurnRuntime) {
  function restorePendingDrains(): void {
    if (runtime.dispatchReads && (runtime.commitBoundary || runtime.customDrainInbox || runtime.rpcFn)) {
      for (const receipt of runtime.turnResultStore?.pendingDrains?.() ?? []) {
        const saved = normalizeTurnResultRecord(receipt);
        if (saved.transportMode !== 'remote-cas' || saved.outcome === 'cancelled') continue;
        // Older versions saved only the node lease. A later execution may
        // reuse the turn ID, so never assign its epoch to an old receipt.
        if (!saved.actorId || !saved.kernelTurnLeaseEpoch) {
          runtime.turnResultStore?.quarantineDrain?.(saved);
          runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_drain_quarantined',
            level: 'warn', ts: runtime.now(), turnId: saved.turnId, reason: 'missing_execution_epoch' });
          continue;
        }
        const { actorId, turnId, kernelTurnLeaseEpoch } = saved;
        const claimed = queryAdoptedActorInboxSeqsFromDb(runtime.dispatchReads, runtime.stmtCache, actorId, turnId, kernelTurnLeaseEpoch);
        const record = claimed ? normalizeTurnResultRecord({ ...saved, inboxSeqs: claimed }) : saved;
        const result = runtime.results.readPersistedTurnResult(turnId);
        if (!result || (claimed && result.kernelTurnLeaseEpoch === kernelTurnLeaseEpoch &&
            result.inboxSeqs?.join() !== record.inboxSeqs?.join())) {
          const corrected = result ? { ...result, inboxSeqs: record.inboxSeqs } : record;
          setBoundedLru(runtime.turnResultsById, turnId, corrected, runtime.maxStoredTurnResults);
          runtime.results.persistTurnResult(corrected);
        }
        runtime.leases.ensureKernelTurnLeaseTracked(actorId, turnId, kernelTurnLeaseEpoch);
        setBoundedLru(runtime.settledTurnIds, turnId, runtime.now(), runtime.maxTrackedActors);
        runtime.pendingDrains.set(turnId, record);
      }
      if (runtime.pendingDrains.size > 0) runtime.leases.touchActiveRemoteCasBlobs(runtime.now());
      resumeDrains();
    }
  }

  async function readRemoteCasOutputAsync(
    receipt: Pick<NodeTurnResultRecord, 'outputSha256' | 'nodeId'>,
    turnId: string,
    actorId: string,
    failed: boolean,
  ): Promise<Record<string, unknown> | null> {
    if (!receipt.outputSha256) return null;
    if (!failed) {
      const blob = runtime.workspaceStore?.cas ? await runtime.workspaceStore.cas.get(receipt.outputSha256) : null;
      if (!blob) throw new Error('remote_cas_missing_output');
      const output = JSON.parse(blob.data.toString('utf8'));
      if (!output || typeof output !== 'object' || output.turnId !== turnId || output.actorId !== actorId || output.nodeId !== receipt.nodeId) {
        throw new Error('remote_cas_invalid_output');
      }
      return output as Record<string, unknown>;
    }
    if (!isValidSha256Hex(receipt.outputSha256) || !runtime.workspaceStore?.cas) return null;
    try {
      const blob = await runtime.workspaceStore.cas.get(receipt.outputSha256);
      if (!blob) return null;
      const parsed = JSON.parse(blob.data.toString('utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        (!parsed.turnId || parsed.turnId === turnId) &&
        (!parsed.actorId || parsed.actorId === actorId) &&
        (!parsed.nodeId || !receipt.nodeId || parsed.nodeId === receipt.nodeId)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* best-effort usage/metrics read on failed turn */ }
    return null;
  }

  function extractRemoteCasOutputMetrics(output: Record<string, unknown>, turnId: string, issueId?: string): {
    costCents: number;
    spendItem?: BoundarySpendAccountingItem;
    metrics: Record<string, unknown>;
  } {
    const metrics: Record<string, unknown> = {};
    let model: string | undefined;
    const durationMs = output.durationMs ?? output.latencyMs;
    if (Number.isSafeInteger(durationMs) && (durationMs as number) >= 0) metrics.durationMs = durationMs;
    const rawModel = output.model || output.runtimeId;
    if (typeof rawModel === 'string' && rawModel.trim()) {
      model = redactSecrets(rawModel.slice(0, 256));
      metrics.model = model;
    }
    const usage = readTurnUsage(output.usage);
    if (!usage) return { costCents: 0, metrics };
    const local = isLocalModelId(output.runtimeId);
    const costMicrocents = local ? 0 : Math.round((usage.costUsd ?? 0) * 1e8);
    const costCents = Math.round(costMicrocents / 1e6);
    metrics.usage = { ...usage, costCents };
    if (usage.contextTokens) metrics.contextTokens = usage.contextTokens;
    metrics.billingMode = local ? 'local_free' : output.runtimeId === 'api' || usage.costUsd ? 'billed' : 'subscription_estimated';
    if (local) metrics.localFree = true;
    const estimate = output.subscriptionEstimatedCents;
    if (metrics.billingMode === 'subscription_estimated' && typeof estimate === 'number' &&
        Number.isSafeInteger(estimate) && estimate >= 0) {
      metrics.subscriptionEstimatedCents = estimate;
    }
    if (!Number.isSafeInteger(costMicrocents) || (!costMicrocents && !metrics.subscriptionEstimatedCents &&
        !usage.inputTokens && !usage.outputTokens && !usage.cacheReadTokens && !usage.cacheWriteTokens)) {
      return { costCents, metrics };
    }
    return {
      costCents, metrics,
      spendItem: {
        accountingId: `remote-cas:${turnId}`,
        kind: 'main',
        costCents,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        apiUsage: {
          costMicrocents,
          model: model ?? 'unknown',
          ...(issueId ? { issueId } : {}),
          cacheReadTokens: usage.cacheReadTokens ?? 0,
          cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          inputTokensIncludesCache: usage.inputTokensIncludesCache,
          ...(local ? { localFree: true } : {}),
          ...(metrics.billingMode === 'subscription_estimated'
            ? { subscriptionEstimatedCents: Number(metrics.subscriptionEstimatedCents ?? 0) } : {}),
        },
      },
    };
  }

  function reconcileNonTerminalRemoteSpend(
    actorId: string,
    turnId: string,
    receipt: Pick<NodeTurnResultRecord, 'outputSha256' | 'nodeId' | 'issueId'>,
  ): Promise<void> | null {
    if (
      !runtime.commitBoundary ||
      !runtime.dispatchReads ||
      !receipt.outputSha256 ||
      !isValidSha256Hex(receipt.outputSha256) ||
      !runtime.workspaceStore?.cas
    ) {
      return null;
    }
    const commit = runtime.commitBoundary;
    return (async () => {
      const output = await readRemoteCasOutputAsync(receipt, turnId, actorId, true);
      if (!output) return;
      const { spendItem } = extractRemoteCasOutputMetrics(output, turnId, receipt.issueId);
      if (!spendItem) return;
      await commit({
        actorId,
        idempotencyKey: `remote-cas-spend:${turnId}`,
        spendReconciliationOnly: true,
        spendItems: [spendItem],
      });
    })()
      .catch((err) => {
        runtime.log({
          event: 'gateway.node_turn_dispatcher.remote_cas_failed_spend_reconcile_error',
          ts: runtime.now(),
          actorId,
          turnId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  async function verifyRemoteCasLeaseBeforeWrite(
    actorId: string,
    turnId: string,
    kernelLease?: { actorId: string; leaseEpoch: number },
    remoteNodeId?: string,
  ): Promise<{ readonly valid: true } | { readonly valid: false; readonly reason: string; readonly error?: string }> {
    if (kernelLease && runtime.rpcFn) {
      try {
        const hb = await runtime.rpcFn<{ ok?: boolean; reason?: string }>({
          op: 'turn.heartbeat',
          remoteNodeId,
          actorId: kernelLease.actorId || actorId,
          turnId,
          leaseEpoch: kernelLease.leaseEpoch,
        });
        if (hb && hb.ok === false) {
          const reason = typeof hb.reason === 'string' && hb.reason.trim() ? hb.reason.trim() : 'turn_not_owned';
          return { valid: false, reason };
        }
      } catch (err) {
        if (isTurnNotOwnedError(err)) {
          return {
            valid: false,
            reason: 'turn_not_owned',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        throw err;
      }
    }
    if (runtime.dispatchReads) {
      if (kernelLease) {
        const attempt = runtime.leases.queryTurnAttemptStatus(actorId, turnId);
        if (attempt.state === 'found' && attempt.status !== 'running') {
          return { valid: false, reason: `turn_attempt_${attempt.status}` };
        }
      }
      const active = runtime.leases.queryActiveTurnAttemptId(actorId);
      if (active.state === 'found' && active.turnId !== turnId) {
        return { valid: false, reason: 'turn_preempted_by_active_attempt' };
      }
      const preAcquireBaselineEpoch = !kernelLease ? runtime.preAcquireFailureBaselineEpoch.get(turnId) : undefined;
      const latest = runtime.leases.queryLatestTurnAttemptId(actorId);
      if (preAcquireBaselineEpoch !== undefined) {
        if (latest.state === 'found' && latest.leaseEpoch > preAcquireBaselineEpoch) {
          return { valid: false, reason: 'turn_superseded_by_newer_attempt' };
        }
      } else if (latest.state === 'found' && latest.turnId !== turnId) {
        return { valid: false, reason: 'turn_superseded_by_newer_attempt' };
      }
    }
    return { valid: true };
  }

  function interruptedByKernelRestart(receipt: NodeTurnResultRecord | undefined, epoch: number | undefined): boolean {
    if (!runtime.dispatchReads || !receipt?.actorId || !epoch || receipt.outcome !== 'ok') return false;
    const row = runtime.dispatchReads.turnAttempts.getInterruption(receipt.actorId, receipt.turnId, epoch);
    return Boolean(row && isRecoverableRemoteAttemptInterruption(row.recovery_source, row.failure_reason));
  }

  async function recoverRemoteReceipt(receipt: NodeTurnResultRecord, seqs: number[]) {
    const { actorId, turnId, nodeId, kernelTurnLeaseEpoch: receiptEpoch } = receipt;
    if (!runtime.rpcFn || !runtime.commitBoundary || !actorId || !nodeId || !receiptEpoch ||
        !receipt.outputSha256 || !isValidSha256Hex(receipt.outputSha256) ||
        !interruptedByKernelRestart(receipt, receiptEpoch)) return;
    // Never promote an arbitrary stale epoch. The Kernel checks again inside
    // the claim transaction, including the latest attempt and exact membership.
    const grant = await runtime.rpcFn<{ ok: boolean; reason?: string; leaseEpoch: number }>({
      op: 'turn.recover_remote_receipt', actorId, turnId, remoteNodeId: nodeId, receiptEpoch, inboxSeqs: seqs,
    });
    if (grant.reason === 'stale_receipt') return;
    if (!grant.ok || !Number.isSafeInteger(grant.leaseEpoch) || grant.leaseEpoch <= receiptEpoch) {
      // Contention and transport errors leave the outbox intact.
      throw new Error('remote_cas_receipt_recovery: ' + (grant.reason ?? 'invalid_epoch'));
    }
    const lease = { actorId, leaseEpoch: grant.leaseEpoch, receiptEpoch };
    runtime.kernelTurnLeases.set(turnId, lease);
    return lease;
  }

  function abandonStaleRemoteCasDrain(
    actorId: string,
    turnId: string,
    seqs: number[],
    details: {
      readonly stage: 'pre_write_lease_check' | 'commit_boundary';
      readonly reason: string;
      readonly leaseEpoch?: number;
      readonly error?: string;
    },
  ): void {
    const wasPreAcquireFailure = runtime.preAcquireFailureBaselineEpoch.has(turnId);
    runtime.kernelTurnLeases.delete(turnId);
    const pending = runtime.pendingDrains.get(turnId);
    if (pending && (runtime.pendingUndo.has(turnId) || runtime.turnResultStore?.getHostUndo?.(turnId))) {
      // A stale epoch can never safely resume compensation. Preserve its
      // evidence outside the delivery queue, including unfinished rollback.
      runtime.turnResultStore?.quarantineDrain?.(pending, true);
    }
    finishDrain(turnId);
    if (wasPreAcquireFailure) {
      runtime.polling.recordActorBackoff(actorId, runtime.now(), seqs[0] ?? null, false);
    }
    runtime.log({
      event: 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned',
      level: 'warn',
      ts: runtime.now(),
      actorId,
      turnId,
      ...(details.leaseEpoch !== undefined ? { leaseEpoch: details.leaseEpoch } : {}),
      seqs,
      stage: details.stage,
      reason: details.reason,
      ...(details.error ? { error: details.error } : {}),
    });
  }

  async function cleanupUndoBlobs(turnId: string, undo?: PendingHostUndo): Promise<void> {
    if (!runtime.workspaceStore || !undo) return;
    for (const part of [undo.workspace, undo.deliverables]) {
      if (!part) continue;
      try {
        await cleanupHostUndoBlobs(part, runtime.workspaceStore);
      } catch (err) {
        runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_undo_blob_cleanup_error',
          ts: runtime.now(), turnId, error: String(err) });
      }
    }
  }

  async function sweepOrphanUndoBlobs(): Promise<void> {
    if (!runtime.workspaceStore || !runtime.turnResultStore?.listReferencedHostUndoBlobs) return;
    try {
      const referenced = runtime.turnResultStore.listReferencedHostUndoBlobs();
      for (const undo of runtime.pendingUndo.values()) {
        collectHostUndoBlobIds(undo.workspace, referenced);
        collectHostUndoBlobIds(undo.deliverables, referenced);
      }
      await sweepOrphanHostUndoBlobs(runtime.workspaceStore, referenced, { nowMs: runtime.now() });
    } catch (err) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_undo_blob_sweep_error',
        ts: runtime.now(), error: String(err) });
    }
  }

  async function cleanupCommittedBackups(receipt: NodeTurnResultRecord, undo?: PendingHostUndo): Promise<void> {
    if (receipt.deliverablesBinding && undo?.deliverables) {
      try {
        await cleanupDeliverablesBackups(undo.deliverables, receipt.deliverablesBinding);
      } catch (err) {
        runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_backup_cleanup_error',
          ts: runtime.now(), turnId: receipt.turnId, error: String(err) });
      }
    }
    await cleanupUndoBlobs(receipt.turnId, undo);
  }

  function finishDrain(turnId: string): void {
    runtime.pendingUndo.delete(turnId);
    runtime.pendingDrains.delete(turnId);
    runtime.preAcquireFailureBaselineEpoch.delete(turnId);
    runtime.turnResultStore?.finishDrain?.(turnId);
    runtime.budget.releaseTurnBudgetReservation(turnId);
    runtime.polling.syncPollingTimers();
  }

  function resumeDrains(): void {
    for (const receipt of runtime.pendingDrains.values()) {
      const { actorId, turnId, inboxSeqs } = receipt;
      if (!actorId || runtime.drainingActors.has(actorId)) continue;
      if ((runtime.actorBackoff.get(actorId)?.cooldownUntil ?? 0) > runtime.now()) continue;
      const seqs = (inboxSeqs ?? []).filter((seq) => runtime.polling.isInboxSeqStillUndrained(seq));
      const committed = receipt.kernelTurnLeaseEpoch && hasCommittedBoundary({
        actorId, turnId, leaseEpoch: receipt.kernelTurnLeaseEpoch, idempotencyKey: 'remote-cas:' + turnId,
      });
      if (seqs.length === 0 || committed) {
        const undo = runtime.pendingUndo.get(turnId) ?? runtime.turnResultStore?.getHostUndo?.(turnId);
        if (committed && undo?.phase === 'published') {
          runtime.leases.trackLeaseOp(cleanupCommittedBackups(receipt, undo));
        } else if (!committed && undo) {
          runtime.turnResultStore?.quarantineDrain?.(receipt, true);
        }
        void runtime.leases.releaseKernelTurnLease(actorId, turnId, 'released');
        finishDrain(turnId);
      } else drainRemoteCasInbox(actorId, { turnId, oldestInboxSeq: seqs[0]! }, seqs, runtime.running);
    }
  }

  function queueRemoteFailure(receipt: NodeTurnResultRecord): void {
    runtime.pendingDrains.set(receipt.turnId, receipt);
    runtime.polling.syncPollingTimers();
    runtime.leases.touchOutputReceiptBlobs(receipt, runtime.now());
    try {
      runtime.turnResultStore?.queueFailure?.(receipt);
    } catch (err) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.turn_result_persist_error',
        ts: runtime.now(), turnId: receipt.turnId, error: String(err) });
    }
    resumeDrains();
  }

  function remoteBoundary(
    actorId: string,
    receipt: NodeTurnResultRecord,
    seqs: number[],
    output: Record<string, unknown> | null,
    artifactOverflow: boolean,
    kernelLease?: { actorId: string; leaseEpoch: number },
  ): BoundaryRequest | undefined {
    const reads = runtime.dispatchReads!;
    const actor = reads.actors.getParent(actorId);
    const parent = actor?.parent_id ? 'parent' : (actor?.kind === 'worker' ? reads.actors.getRootId() : undefined);
    const { turnId, issueId } = receipt;
    const meta = { turnId, ...(issueId ? { issueId } : {}) };
    const messages: NonNullable<BoundaryRequest['messages']> = [];
    let deferredSeq: number | undefined;
    for (const seq of seqs) {
      const row = reads.inbox.getUndrainedInput(actorId, seq);
      if (!row) return;
      if (seq === seqs[0] && row.read_urgency === 'interrupt' && receipt.outcome === 'ok') {
        // Reconstruct the hold from durable membership, including after a restart.
        deferredSeq = reads.inbox.findPriorInterrupted(actorId, seq, issueId);
      }
      const prompt = parseRoutingMetaFromInboxPayload(seq, String(row.kind), String(row.payload)).prompt;
      if (prompt) messages.push({
        id: `inbox:${actorId}:${seq}`, role: 'user', kind: 'user', summary: prompt,
        meta: { ...meta, inboxSeq: seq, trigger: { messages: [
          { ref: `inbox:${seq}`, from: row.sender_id, at: row.created_at, text: prompt },
        ] } },
      });
    }
    const failed = receipt.outcome === 'error';
    const failureDiagnostics = failed && !artifactOverflow
      ? runtime.results.buildFailureDiagnostics({
          turnId,
          actorId,
          nodeId: receipt.nodeId,
          outputSha256: receipt.outputSha256,
          existingDiagnostics: receipt.diagnostics,
        })
      : undefined;
    const omittedCount = Array.isArray(output?.omittedDeliverables) ? output.omittedDeliverables.length : 0;
    const overflowTitle = omittedCount
      ? `远端产物超限，${omittedCount} 个交付文件未回传，代码改动未回写，任务已暂停。`
      : '远端工作区超限，改动未回写，任务已暂停。';
    const diskFull = failed && !artifactOverflow && isRemoteDiskFullError(receipt.error);
    const diskFullTitle = receipt.nodeId
      ? `远端节点（${redactSecrets(receipt.nodeId)}）磁盘空间不足，任务已暂停等待清理空间。`
      : '远端节点磁盘空间不足，任务已暂停等待清理空间。';
    const failureTitle = artifactOverflow ? overflowTitle : diskFull ? `${diskFullTitle}\n错误详情：` : '远端任务失败，已暂停等待处理。';
    let body = failed
      ? `${failureTitle}${redactSecrets(receipt.error || 'unknown error')}${failureDiagnostics ? `\n\n诊断摘要：\n${failureDiagnostics}` : ''}`
      : '远端任务已完成。';
    const extracted = output && extractRemoteCasOutputMetrics(output, turnId, issueId);
    const costCents = extracted?.costCents ?? 0;
    const metrics = extracted?.metrics ?? {};
    if (failed) {
      if (failureDiagnostics) metrics.diagnostics = failureDiagnostics;
      if (receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
    }
    if (typeof output?.text === 'string' && output.text.trim()) {
      if (!failed) body = output.text;
      else if (artifactOverflow) body += `\n\n远端最终回答\n${redactSecrets(output.text)}`;
    }
    if (!failed && omittedCount > 0 && Array.isArray(output?.omittedDeliverables)) {
      const sanitizedOmitted = output.omittedDeliverables
        .filter((entry): entry is { path: string; sizeBytes: number } =>
          Boolean(entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string'
            && typeof (entry as { sizeBytes?: unknown }).sizeBytes === 'number'
            && Number.isFinite((entry as { sizeBytes: number }).sizeBytes)))
        .slice(0, 64)
        .map((entry) => ({ path: redactSecrets(entry.path).slice(0, 256), sizeBytes: Math.max(0, Math.trunc(entry.sizeBytes)) }));
      const warningText = typeof output.deliverablesWarning === 'string' && output.deliverablesWarning.trim()
        ? redactSecrets(output.deliverablesWarning.trim()).slice(0, 1024)
        : sanitizedOmitted.map((f) => `${f.path} (${f.sizeBytes} bytes)`).join(', ');
      const isUploadOrFilterWarning =
        /^(?:deliverable upload failed|skipped disallowed\/scratch deliverables|remote_cas_deliverable_upload_failed:)/i.test(
          warningText,
        );
      body += isUploadOrFilterWarning
        ? `\n\n⚠️ 远端有 ${omittedCount} 个交付文件未回传（代码改动与其余交付物已正常写回）：${warningText}`
        : `\n\n⚠️ 远端有 ${omittedCount} 个交付文件超过大小上限未回传（代码改动与其余交付物已正常写回）：${warningText}`;
      if (receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
      metrics.omittedDeliverables = sanitizedOmitted;
      metrics.deliverablesWarning = warningText;
    } else if (!failed && typeof output?.deliverablesWarning === 'string' && output.deliverablesWarning.trim()) {
      const warningText = redactSecrets(output.deliverablesWarning.trim()).slice(0, 1024);
      body += `\n\n⚠️ 远端交付物回传告警（代码改动已正常写回）：${warningText}`;
      if (receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
      metrics.deliverablesWarning = warningText;
    }
    if (!failed) {
      const workspaceWarnings: string[] = [];
      if (typeof output?.workspaceWarning === 'string' && output.workspaceWarning.trim()) {
        workspaceWarnings.push(redactSecrets(output.workspaceWarning.trim()).slice(0, 2_048));
      }
      const omittedUntracked = (Array.isArray(output?.omittedUntracked) ? output.omittedUntracked : [])
        .filter((entry) => Boolean(entry && typeof entry === 'object' &&
          typeof (entry as { path?: unknown }).path === 'string' &&
          typeof (entry as { sizeBytes?: unknown }).sizeBytes === 'number'))
        .slice(0, 64) as { path: string; sizeBytes: number; reason?: string }[];
      const skippedSymlinks = (Array.isArray(output?.skippedSymlinks) ? output.skippedSymlinks : [])
        .filter((entry) => Boolean(entry && typeof entry === 'object' &&
          typeof (entry as { path?: unknown }).path === 'string'))
        .slice(0, 64) as { path: string; safe?: boolean; kind?: string }[];
      if (omittedUntracked.length > 0) {
        const examples = omittedUntracked.slice(0, 3).map((entry) =>
          `${redactSecrets(entry.path).slice(0, 256)} (${Math.max(0, Math.trunc(entry.sizeBytes))} bytes)`).join(', ');
        workspaceWarnings.push(`远端工作区有 ${omittedUntracked.length} 个未跟踪文件未同步：${examples}`);
        metrics.omittedUntracked = omittedUntracked;
      }
      if (skippedSymlinks.length > 0) {
        const examples = skippedSymlinks.slice(0, 3).map((entry) => redactSecrets(entry.path).slice(0, 256)).join(', ');
        workspaceWarnings.push(`远端工作区跳过了 ${skippedSymlinks.length} 个符号链接：${examples}`);
        metrics.skippedSymlinks = skippedSymlinks;
      }
      if (receipt.workspaceTruncation?.truncated || output?.workspaceTruncation && typeof output.workspaceTruncation === 'object') {
        const truncation = receipt.workspaceTruncation ?? (output?.workspaceTruncation as Record<string, unknown>);
        const included = typeof truncation.includedFiles === 'number' ? Math.trunc(truncation.includedFiles) : 0;
        const omitted = typeof truncation.omittedFiles === 'number' ? Math.trunc(truncation.omittedFiles) : 0;
        workspaceWarnings.push(`远端工作区快照不完整，已同步 ${included} 个文件，省略 ${omitted} 个文件。`);
        metrics.workspaceTruncation = truncation;
      }
      if (workspaceWarnings.length > 0) body += `\n\n⚠️ 远端工作区同步告警：${workspaceWarnings.join('；')}`;
      if (workspaceWarnings.length > 0 && receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
      if (workspaceWarnings.length > 0) metrics.workspaceWarning = workspaceWarnings.join('；');
    }
    if (deferredSeq != null) {
      body += `\n\n纠偏消息已单独处理。原任务 inbox:${deferredSeq} 已暂停，原始输入和附件已保留。`;
    }
    // The console reads trigger.messages. A string reference reuses the row's
    // sender, timestamp and summary without duplicating the answer in metadata.
    const truncationMeta = receipt.workspaceTruncation?.truncated
      ? { workspaceTruncation: receipt.workspaceTruncation }
      : {};
    const remoteSteps = extractSanitizedRemoteSteps(output, receipt.workspaceBinding?.root);
    const outputGitSync =
      output?.gitSync && typeof output.gitSync === 'object' && !Array.isArray(output.gitSync)
        ? (output.gitSync as Record<string, unknown>)
        : null;
    const observedHead =
      (isValidGitCommitSha(outputGitSync?.headCommit) ? outputGitSync.headCommit : undefined) ??
      (isValidGitCommitSha(receipt.workspaceBinding?.gitSync?.head) ? receipt.workspaceBinding?.gitSync?.head : undefined);
    const id = `assistant:${turnId}`;
    messages.push({ id, role: 'assistant', kind: 'assistant', summary: body,
      costCents,
      meta: {
        ...meta,
        ...metrics,
        ...truncationMeta,
        ...(remoteSteps.length > 0 ? { steps: remoteSteps } : {}),
        ...(observedHead ? { gitHead: observedHead } : {}),
        failed,
        trigger: { messages: [id] },
      } });
    // The node lease belongs to Gateway. Kernel fences this administrative
    // boundary against concurrent local turns and deduplicates delivery retries.
    return {
      actorId, idempotencyKey: 'remote-cas:' + turnId, actorStatus: failed || deferredSeq != null ? 'held' : 'idle',
      ...(kernelLease
        ? {
            turnId,
            leaseEpoch: kernelLease.leaseEpoch,
            turnAttemptSettlement: {
              status: failed ? ('failed' as const) : ('completed' as const),
              ...(failed ? { failureReason: redactSecrets(receipt.error || 'remote_turn_failed').slice(0, 500) } : {}),
            },
          }
        : {}),
      // Kernel records the precise charge and marks the assistant reply as its
      // mirror atomically. Administrative commits without a lease cannot carry spendItems.
      ...(kernelLease && extracted?.spendItem?.apiUsage?.costMicrocents
        ? { spendItems: [extracted.spendItem] }
        : { actualCostCents: costCents }),
      messages, viewEntries: messages.map(m => ({ entryId: m.id, entryKind: m.kind })),
      drainInboxSeqs: failed ? [] : seqs,
      outboundInbox: typeof parent === 'string' && parent !== actorId ? [{
        targetActorId: parent, senderId: actorId, kind: 'message', readUrgency: 'now',
        refId: issueId, payload: { body, turnId, end: true, ...truncationMeta },
      }] : [],
    };
  }

  // Check grants that predate our exclusive lock. Other actors can own
  // the same plain directory or issue without a worktree lease. A remote
  // executor tracked by this dispatcher can only publish through this lock.
  function assertNoOtherHostWriter(actorId: string, receipt: NodeTurnResultRecord): void {
    const reads = runtime.dispatchReads;
    if (!reads) return;
    const roots = [receipt.workspaceBinding?.root, receipt.deliverablesBinding?.hostDir]
      .filter((dir): dir is string => !!dir).map(canonicalHostRoot);
    const issueId = receipt.deliverablesBinding?.issueId;
    const contains = (parent: string, child: string) => {
      const rel = path.relative(parent, child);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    };
    const overlaps = (dir: string) => roots.some(root => contains(root, dir) || contains(dir, root));
    const peers = reads.turnAttempts.listRunningPeerScopes(actorId);
    for (const peer of peers) {
      const other = runtime.dispatchedByActor.get(String(peer.actor_id));
      const pending = runtime.pendingDrains.get(String(peer.turn_id));
      if ((other?.transportMode === 'remote-cas' && other.turnId === peer.turn_id &&
          other.kernelTurnLeaseEpoch === peer.lease_epoch) ||
          (pending?.transportMode === 'remote-cas' && pending.actorId === peer.actor_id &&
          runtime.kernelTurnLeases.get(pending.turnId)?.leaseEpoch === peer.lease_epoch)) continue;
      const scope = typeof peer.host_scope_json === 'string' ? JSON.parse(peer.host_scope_json) : null;
      // Pre-upgrade local grants cannot prove disjointness. Include both
      // the canonical grant-time path (never resolve it again) and the
      // current binding. Root/project workdirs also cover reports.
      const reports = peer.issue_id && reads.context.resolveHostDeliverablesDir(String(peer.actor_id), runtime.env, 'grant');
      if (!scope || [scope, ...(scope.additional ?? [])].some(grant =>
          (grant.workDir && overlaps(grant.workDir)) ||
          (grant.deliverablesDir && overlaps(grant.deliverablesDir)) ||
          (issueId && issueId === grant.issueId)) ||
          (typeof peer.work_dir === 'string' && peer.work_dir.trim() && overlaps(canonicalHostRoot(peer.work_dir.trim()))) ||
          (reports && overlaps(canonicalHostRoot(reports.hostDir))) ||
          (issueId && issueId === peer.issue_id)) {
        throw new Error('remote_cas_writeback_busy');
      }
    }
  }

  // An execution epoch and a worktree epoch are independent. In particular,
  // a completed node releases its worktree lease before boundary.commit.
  // A newer path lease (even one since released) fences compensation too.
  function hostWriteGuard(actorId: string, receipt: NodeTurnResultRecord, epoch?: number): () => void {
    const reads = runtime.dispatchReads;
    if (!reads) return () => {};
    const workspace = receipt.workspaceBinding;
    return () => {
      const turn = reads.turnAttempts.getLatestOwner(actorId);
      const lease = workspace?.worktree && reads.worktreeLeases.getLatestForPath(workspace.root);
      const turnChanged = turn && (turn.turn_id !== receipt.turnId ||
        (epoch !== undefined && (turn.lease_epoch !== epoch || turn.status !== 'running')));
      const pathChanged = lease && (lease.turn_id !== receipt.turnId || lease.lease_epoch !== receipt.leaseEpoch);
      // The socket-backed dispatcher and the Kernel share the same durable
      // store. Missing evidence there cannot authorize a host mutation.
      const missingOwner = runtime.ownedRpcClient && (!epoch || !turn || (workspace?.worktree && !lease));
      if (missingOwner || turnChanged || pathChanged) {
        throw Object.assign(new Error('TURN_NOT_OWNED: host writeback superseded'), { code: 'TURN_NOT_OWNED' });
      }
    };
  }

  // boundary_batches is written in the same transaction as the assistant
  // message, inbox drain and attempt settlement. An absent row alone cannot
  // prove rejection: GroupCommit may still be processing a disconnected RPC.
  function hasCommittedBoundary(boundary: Pick<BoundaryRequest, 'actorId' | 'turnId' | 'leaseEpoch' | 'idempotencyKey'>): boolean {
    if (!boundary.idempotencyKey) return false;
    const reads = runtime.dispatchReads!;
    const response = reads.boundaries.getResponse(boundary.actorId, boundary.idempotencyKey);
    if (response === undefined) return false;
    const meta = JSON.parse(response)._idemMeta;
    if (meta?.op !== 'boundary.commit' || meta.spendReconciliationOnly || meta.turnId !== (boundary.turnId ?? null)) return false;
    if (meta.leaseEpoch === (boundary.leaseEpoch ?? null)) return true;
    // The Gateway journal always names the execution, even after a delivery
    // on a new epoch committed and the reply was lost.
    return !!boundary.leaseEpoch && !!meta.leaseEpoch && reads.turnAttempts.hasReceiptEpoch(
      boundary.actorId, boundary.turnId!, meta.leaseEpoch, boundary.leaseEpoch,
    );
  }

  function drainRemoteCasInbox(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'oldestInboxSeq'>,
    seqs: number[],
    allowWake: boolean,
  ): void {
    const drainFn = runtime.customDrainInbox
      ? (s: number[]) => runtime.customDrainInbox!(s, actorId)
      : runtime.rpcFn
        ? (s: number[]) => runtime.rpcFn!({ op: 'inbox.drain', seqs: s, ownerActorId: actorId })
        : null;
    if (!drainFn && !runtime.commitBoundary) return;
    if (runtime.dispatchReads && !runtime.pendingDrains.has(rec.turnId)) {
      const receipt = runtime.turnResultsById.get(rec.turnId);
      if (receipt?.outcome === 'ok') {
        runtime.pendingDrains.set(rec.turnId, receipt);
        runtime.leases.touchOutputReceiptBlobs(receipt, runtime.now());
      }
    }
    runtime.drainingActors.add(actorId);
    const task = (async () => {
      let shouldWake = false;
      let preparingResult = false;
      let artifactOverflow = false;
      let boundaryCommitted = false;
      const receipt = runtime.pendingDrains.get(rec.turnId) ?? runtime.turnResultsById.get(rec.turnId);
      const lockHost = () => {
        if (!runtime.tryLockHostWriteback || !(receipt?.workspaceBinding || receipt?.deliverablesBinding)) return () => {};
        const unlock = runtime.tryLockHostWriteback({
          actorId,
          workspaceRoot: receipt.workspaceBinding?.root ?? null,
          issueId: receipt.deliverablesBinding?.issueId ?? null,
          mode: 'publish',
          deliverablesDir: receipt.deliverablesBinding?.hostDir,
        });
        if (!unlock) throw new Error('remote_cas_writeback_busy');
        try {
          assertNoOtherHostWriter(actorId, receipt);
          return unlock;
        } catch (err) {
          unlock();
          throw err;
        }
      };
      try {
        let kernelLease = runtime.kernelTurnLeases.get(rec.turnId);
        if (receipt?.kernelTurnLeaseEpoch && (!kernelLease ||
            (kernelLease.receiptEpoch ?? kernelLease.leaseEpoch) !== receipt.kernelTurnLeaseEpoch ||
            kernelLease.actorId !== actorId)) {
          abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check', reason: 'execution_epoch_mismatch', leaseEpoch: receipt.kernelTurnLeaseEpoch,
          });
          return;
        }
        let leaseCheck = await verifyRemoteCasLeaseBeforeWrite(actorId, rec.turnId, kernelLease, receipt?.nodeId);
        if (!leaseCheck.valid && receipt) {
          const recovered = await recoverRemoteReceipt(receipt, seqs);
          if (recovered) {
            kernelLease = recovered;
            leaseCheck = { valid: true };
          }
        }
        if (!leaseCheck.valid) {
          abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check',
            reason: leaseCheck.reason,
            leaseEpoch: kernelLease?.leaseEpoch,
            error: leaseCheck.error,
          });
          return;
        }
        preparingResult = true;

        const previous = runtime.pendingUndo.get(rec.turnId) ?? runtime.turnResultStore?.getHostUndo?.(rec.turnId);
        const executionEpoch = kernelLease?.receiptEpoch ?? kernelLease?.leaseEpoch;
        if (previous && (previous.actorId !== actorId || previous.epoch !== executionEpoch)) {
          throw new Error('TURN_NOT_OWNED: undo epoch mismatch');
        }
        const undo: PendingHostUndo = previous ?? { actorId, epoch: executionEpoch ?? 0 };
        const saveUndo = (phase: PendingHostUndo['phase']) => {
          if (!undo.workspace && !undo.deliverables) return;
          undo.phase = phase;
          runtime.pendingUndo.set(rec.turnId, undo);
          runtime.turnResultStore?.saveHostUndo?.(rec.turnId, undo);
        };
        const assertOwner = receipt && (receipt.workspaceBinding || receipt.deliverablesBinding)
          ? hostWriteGuard(actorId, receipt, kernelLease?.leaseEpoch) : () => {};
        const rollbackLocked = async (stage: string) => {
          for (const target of ['deliverables', 'workspace'] as const) {
            const part = undo[target];
            if (!part) continue;
            const binding = target === 'workspace' ? receipt?.workspaceBinding : receipt?.deliverablesBinding;
            try {
              if (!binding) throw new Error('remote_cas_rollback_binding_missing');
              await rollbackHostUndo(part, binding, assertOwner, link => {
                runtime.turnResultStore?.saveHostUndo?.(rec.turnId, undo, { target, link });
              }, runtime.workspaceStore);
            } catch (err) {
              runtime.log({ event: 'gateway.node_turn_dispatcher.remote_cas_rollback_error',
                ts: runtime.now(), actorId, turnId: rec.turnId, stage, target, error: String(err) });
              throw err;
            }
          }
          // Replay is idempotent across partially completed compensation.
          // Never discard the only preimages until *both* targets succeeded.
          if (runtime.pendingUndo.has(rec.turnId)) {
            runtime.turnResultStore?.saveHostUndo?.(rec.turnId, null);
            runtime.pendingUndo.delete(rec.turnId);
            await cleanupUndoBlobs(rec.turnId, undo);
          }
        };
        const rollbackApplied = async (stage: string) => {
          if (boundaryCommitted || !(undo.workspace || undo.deliverables)) return;
          saveUndo('rollback'); // before lock acquisition, which may fail
          const unlock = lockHost();
          try { await rollbackLocked(stage); } finally { unlock(); }
        };
        if (previous) runtime.pendingUndo.set(rec.turnId, previous);
        const compensating = previous?.phase === 'publishing' || previous?.phase === 'rollback';

        // Phase 1: Validate & stage BOTH workspace and deliverables (plus boundary payload)
        // completely asynchronously BEFORE mutating any host file or Git branch HEAD.
        let workspacePlan: StagedApplyPlan<void> | null = null;
        if (receipt?.outcome === 'ok' && receipt.workspaceBinding) {
          if (!runtime.workspaceStore) throw new Error('remote_cas_store_unavailable');
          if (runtime.dispatchReads) {
            const binding = receipt.workspaceBinding;
            const actor = runtime.dispatchReads.actors.getWorkspace(actorId, Boolean(binding.worktree));
            if (binding.worktree) {
              const current = parseActorWorkspaceBindingJson(typeof actor?.workspace_json === 'string' ? actor.workspace_json : null);
              if (current?.kind !== 'worktree' || current.branch !== binding.worktree.branch ||
                  (await fsp.realpath(current.root)) !== binding.root || JSON.stringify(current.writeScope) !== JSON.stringify(binding.writeScope)) {
                throw new Error('remote_cas_workspace_rebound');
              }
            }
            if (typeof actor?.work_dir !== 'string' || (await fsp.realpath(actor.work_dir)) !== receipt.workspaceBinding.root) {
              throw new Error('remote_cas_workspace_rebound');
            }
          }
          if (!previous) workspacePlan = await prepareWorkspaceApply(runtime.workspaceStore, receipt.workspaceBinding, receipt);
        }

        // Failed diagnostics may omit identity fields. Only recover a completed
        // answer and independent reports from an explicitly bound overflow result.
        const useBoundary = Boolean(receipt && runtime.commitBoundary && runtime.dispatchReads);
        const output = !compensating && useBoundary && receipt
          ? await readRemoteCasOutputAsync(receipt, rec.turnId, actorId, receipt.outcome === 'error')
          : null;
        artifactOverflow = receipt?.outcome === 'error' && !!receipt.error?.startsWith('remote_cas_snapshot_too_large:')
          && output?.errorCode === 'remote_cas_snapshot_too_large' && output.outcome === 'error' && output.schemaVersion === 1
          && output.turnId === rec.turnId && output.actorId === actorId && output.nodeId === receipt.nodeId
          && Array.isArray(output.artifacts) && output.artifacts.length === 0;
        let deliverablesPlan: StagedApplyPlan<string[]> | null = null;
        const checkDeliverablesBinding = (purpose: 'remote' | 'publish') => {
          const binding = receipt?.deliverablesBinding;
          if (!runtime.dispatchReads || !binding) return;
          const expected = runtime.dispatchReads.context.resolveHostDeliverablesDir(actorId, runtime.env, purpose);
          if (!expected || expected.hostDir !== binding.hostDir || expected.issueId !== binding.issueId) {
            throw new Error('remote_cas_deliverables_rebound');
          }
        };
        if (receipt?.deliverablesBinding && (receipt.outcome === 'ok' || artifactOverflow || undo.deliverables)) {
          if (!runtime.workspaceStore) throw new Error('remote_cas_store_unavailable');
          checkDeliverablesBinding('remote');
          if (!previous) deliverablesPlan = await prepareDeliverablesApply(runtime.workspaceStore, receipt.deliverablesBinding, receipt);
        }

        if (compensating) {
          // No RPC was possible before the published checkpoint, or Kernel
          // already rejected it. Complete compensation before any redelivery.
          preparingResult = false;
          await rollbackApplied('resume');
          runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
          return;
        }

        const boundary = useBoundary
          ? remoteBoundary(actorId, receipt!, seqs, output, artifactOverflow, kernelLease)
          : undefined;
        if (!useBoundary && (!drainFn || receipt?.outcome === 'error')) {
          throw new Error('remote_cas_boundary_unavailable');
        }

        // A binding grants a destination even for text-only turns. Lock only
        // for staged writes or a prior publication with outstanding undo.
        const unlock = workspacePlan?.writesHost || deliverablesPlan?.writesHost || previous ? lockHost() : undefined;
        try {
          assertOwner();
          // 'publish' can provision the managed report root for Git coordinators.
          if (deliverablesPlan?.writesHost) checkDeliverablesBinding('publish');
          // A publishing checkpoint precedes each destructive syscall.
          // Only a fully published result can be sent to Kernel or replayed.
          if (workspacePlan) {
            const applied = await workspacePlan.commit(assertOwner, part => {
              undo.workspace = part;
              saveUndo('publishing');
            });
            undo.workspace = applied.undo;
          }
          if (deliverablesPlan) {
            const applied = await deliverablesPlan.commit(assertOwner, part => {
              undo.deliverables = part;
              saveUndo('publishing');
            });
            undo.deliverables = applied.undo;
          }
          if (!previous) saveUndo('published');
        } catch (err) {
          if (!previous && runtime.pendingUndo.has(rec.turnId)) {
            saveUndo('rollback');
            await rollbackLocked('apply_host');
          }
          throw err;
        } finally {
          unlock?.();
        }

        preparingResult = false;
        if (useBoundary) {
          if (boundary) {
            try {
              await runtime.commitBoundary!(boundary);
              boundaryCommitted = true;
            } catch (commitErr) {
              if (hasCommittedBoundary(boundary)) {
                boundaryCommitted = true;
                runtime.log({
                  event: 'gateway.node_turn_dispatcher.remote_cas_commit_reconciled',
                  ts: runtime.now(), actorId, turnId: rec.turnId, leaseEpoch: kernelLease?.leaseEpoch,
                });
              } else if (isTurnNotOwnedError(commitErr)) {
                // A rejection can race a successor. Never compensate on its lease.
                const owner = await verifyRemoteCasLeaseBeforeWrite(actorId, rec.turnId, kernelLease, receipt?.nodeId);
                // Restart between heartbeat and commit. Leave the published
                // checkpoint intact for a fresh claim on the next drain.
                if (!owner.valid && interruptedByKernelRestart(receipt, kernelLease?.leaseEpoch)) throw commitErr;
                if (owner.valid) await rollbackApplied('commit_boundary');
                abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
                  stage: 'commit_boundary',
                  reason: 'turn_not_owned',
                  leaseEpoch: kernelLease?.leaseEpoch,
                  error: commitErr instanceof Error ? commitErr.message : String(commitErr),
                });
                return;
              } else {
                // Keep the receipt and host files on an unknown transport
                // outcome. The next delivery uses the same idempotency key.
                if (commitErr instanceof Error && 'kernelRejected' in commitErr && commitErr.kernelRejected) {
                  await rollbackApplied('commit_boundary');
                }
                throw commitErr;
              }
            }
          } else {
            boundaryCommitted = true;
          }
          await runtime.leases.releaseKernelTurnLease(
            actorId,
            rec.turnId,
            receipt!.outcome === 'error' ? 'failed' : 'released',
            receipt!.outcome === 'error' ? receipt!.error : undefined,
          );
        } else {
          try {
            await drainFn!(seqs);
            boundaryCommitted = true;
          } catch (drainErr) {
            if (runtime.dispatchReads && seqs.every(seq => !runtime.polling.isInboxSeqStillUndrained(seq))) {
              boundaryCommitted = true;
            } else {
              if (drainErr instanceof Error && 'kernelRejected' in drainErr && drainErr.kernelRejected) {
                await rollbackApplied('drain_inbox');
              }
              throw drainErr;
            }
          }
          await runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'released');
        }
        if (receipt) await cleanupCommittedBackups(receipt, undo);
        if (receipt?.outcome !== 'error' && runtime.dispatchReads && seqs.some((s) => runtime.polling.isInboxSeqStillUndrained(s))) {
          runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
          return;
        }
        finishDrain(rec.turnId);
        runtime.actorBackoff.delete(actorId);
        if (!runtime.dispatchReads && rec.oldestInboxSeq !== null) {
          setBoundedLru(runtime.lastOkSeqByActor, actorId, rec.oldestInboxSeq, runtime.maxTrackedActors);
        }
        shouldWake = allowWake && !runtime.stopping;
      } catch (err) {
        if (err instanceof Error && err.message === 'remote_cas_writeback_busy') {
          runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
          return;
        }
        if (preparingResult && isTurnNotOwnedError(err)) {
          const leaseEpoch = runtime.kernelTurnLeases.get(rec.turnId)?.leaseEpoch;
          if (interruptedByKernelRestart(receipt, leaseEpoch)) {
            runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
            return;
          }
          // A newer path lease need not have superseded the actor lease yet.
          await runtime.leases.releaseKernelTurnLease(actorId, rec.turnId, 'interrupted', 'host_writeback_superseded');
          abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check', reason: 'host_writeback_superseded', leaseEpoch,
          });
          return;
        }
        runtime.lastError = err instanceof Error ? err.message : String(err);
        const pending = runtime.pendingDrains.get(rec.turnId);
        // Only processing failures exhaust the task. A Kernel outage retries
        // delivery of the same receipt without running the node again.
        if (preparingResult && !runtime.pendingUndo.has(rec.turnId) && pending?.outcome === 'ok' &&
            runtime.settlement.terminalRemoteError(actorId, seqs[0]!, runtime.lastError, rec.turnId)) {
          queueRemoteFailure({ ...pending, outcome: 'error', error: runtime.lastError });
        } else if (preparingResult && !runtime.pendingUndo.has(rec.turnId) && pending?.deliverablesBinding && artifactOverflow) {
          // A rejected report must not prevent settlement of the completed model call.
          queueRemoteFailure({ ...pending, deliverablesBinding: undefined,
            error: `${pending.error}，报告未写入（${redactSecrets(runtime.lastError).slice(0, 500)}）` });
        }
        runtime.log({
          event: 'gateway.node_turn_dispatcher.remote_cas_drain_error',
          ts: runtime.now(), actorId, turnId: rec.turnId, seqs, error: runtime.lastError,
        });
        runtime.polling.recordActorBackoff(actorId, runtime.now(), rec.oldestInboxSeq, allowWake && !runtime.stopping);
      } finally {
        runtime.drainingActors.delete(actorId);
      }
      if (shouldWake) runtime.polling.wake();
    })();
    runtime.inFlightDrains.add(task);
    void task.finally(() => {
      runtime.inFlightDrains.delete(task);
    });
  }

  return {
    queueRemoteFailure, reconcileNonTerminalRemoteSpend, drainRemoteCasInbox, resumeDrains,
    restorePendingDrains, sweepOrphanUndoBlobs,
  };
}

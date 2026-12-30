import type { BoundarySpendAccountingItem } from '../../../../kernel/src/index.ts';
import { isLocalModelId } from '@leaf/platform/provider-descriptors';
import { isValidSha256Hex, type NodeTurnResultRecord } from '../../node-turn-routing.ts';
import { readTurnUsage } from '../../protocol.ts';
import type { TurnRuntime } from '../runtime.ts';
import path from 'node:path';
import { normalizeRemotePersistedStepPath } from '../results.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';

const MAX_REMOTE_PERSISTED_STEPS = 200;
const MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS = 8_192;
const MAX_REMOTE_PERSISTED_STEP_DETAIL_CHARS = 1_024;

export function extractSanitizedRemoteSteps(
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


export function createReceiptOutput(runtime: TurnRuntime) {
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

  return { readRemoteCasOutputAsync, extractRemoteCasOutputMetrics, reconcileNonTerminalRemoteSpend };
}

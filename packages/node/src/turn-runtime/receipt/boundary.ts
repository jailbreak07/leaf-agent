import type { BoundaryRequest } from '../../../../kernel/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { isValidGitCommitSha } from '../../git-sync.ts';
import { parseRoutingMetaFromInboxPayload, type NodeTurnResultRecord } from '../../node-turn-routing.ts';
import type { TurnRuntime } from '../runtime.ts';
import { isRemoteDiskFullError } from '../settlement.ts';
import { createReceiptOutput, extractSanitizedRemoteSteps } from './output.ts';

export function createReceiptBoundary(runtime: TurnRuntime) {
  const { readRemoteCasOutputAsync, extractRemoteCasOutputMetrics, reconcileNonTerminalRemoteSpend } =
    createReceiptOutput(runtime);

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

  return { remoteBoundary, hasCommittedBoundary, readRemoteCasOutputAsync, reconcileNonTerminalRemoteSpend };
}

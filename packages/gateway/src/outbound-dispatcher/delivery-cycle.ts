import { listConsoleConsumedSeqs } from '../../../store/src/index.ts';
import type { ChannelConnectorScope } from '../connector-layer.ts';
import type { KernelWriteBridge } from '../kernel-bridge.ts';
import type { GatewayRoStore, PendingUserInboxRow } from '../ro-store.ts';
import { buildSystemAlertFromRow, isUnconfiguredAlertChannelResult } from './alerts.ts';
import {
  checkOutboundAttachmentPath,
  computeOrderingKeys,
  extractOutboundAttachments,
  extractOutboundText,
  formatIssueRequestOutboundText,
  getOutboundSuppressionReason,
  nonEmptyString,
  type OutboundChannelAdapter,
  type SendSystemAlertOptions,
  type SystemAlertInput,
  type SystemAlertResult,
} from './payload.ts';
import { createOrderingTracker } from './retry-and-ordering.ts';
import type { OutboundSettlement } from './settlement.ts';

export interface OutboundPollHost {
  readonly store: GatewayRoStore;
  readonly bridge: KernelWriteBridge;
  readonly settlement: OutboundSettlement;
  readonly batchSize: number;
  readonly connectorScope?: ChannelConnectorScope;
  readonly workFileRoots?: readonly string[] | (() => readonly string[]);
  readonly transformOutbound?: (
    text: string,
    ctx: { channel: string; conversationId: string; refId?: string | null; idempotencyKey?: string },
  ) => string;
  now(): number;
  log(entry: Record<string, unknown>): void;
  isStopping(): boolean;
  syncDbEpoch(): string;
  hasEpochChanged(expectedDbEpoch: string): boolean;
  getAdapter(channel: string): OutboundChannelAdapter | undefined;
  resolveTargetChannel(row: PendingUserInboxRow): string;
  resolveDefaultConversationId(channel: string, adapter: OutboundChannelAdapter): string | null;
  isConfirmedSeq(channel: string, seq: number, dbEpoch: string): boolean;
  recordConfirmedSeq(channel: string, seq: number, dbEpoch: string): void;
  sendSystemAlert(alert: SystemAlertInput, opts?: SendSystemAlertOptions): Promise<SystemAlertResult>;
  getScanState(): { scanAfterSeq: number; scanEndSeq: number };
  setScanState(scanAfterSeq: number, scanEndSeq: number): void;
}

export async function runOutboundPollCycle(host: OutboundPollHost, hasAdapters: boolean): Promise<number> {
  const { settlement } = host;
  let delivered = 0;
  const now = host.now();

  if (!hasAdapters) {
    // The read receipt can come from either a single reply or an issue cursor.
    // Only the dispatcher knows whether an external delivery is still owed.
    const seqs = listConsoleConsumedSeqs(host.store.db, now, host.batchSize);
    if (seqs.length) await host.bridge.drainInbox?.(seqs, 'user');
    return 0; // no IM sends
  }

  const dbEpoch = host.syncDbEpoch();
  let epochChangedMidPoll = false;
  let afterSeq = host.getScanState().scanAfterSeq;
  let failedThisPoll = 0;
  const maxPages = 64;
  const maxFailedPerPoll = Math.max(host.batchSize * 2, 64);
  let reachedEnd = false;
  const seenPendingSeqs = new Set<number>();
  const ordering = createOrderingTracker(settlement.retryStates);

  for (let page = 0; page < maxPages && delivered < host.batchSize && failedThisPoll < maxFailedPerPoll; page += 1) {
    if (host.isStopping()) break;
    const rows = host.store.listPendingUserInbox(now, host.batchSize, afterSeq);
    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }

    let stoppedMidPage = false;
    for (const row of rows) {
      if (host.isStopping() || delivered >= host.batchSize || failedThisPoll >= maxFailedPerPoll) {
        stoppedMidPage = true;
        break;
      }
      afterSeq = row.seq;
      seenPendingSeqs.add(row.seq);
      const targetChannel = host.resolveTargetChannel(row);

      // Check suppression BEFORE retry backoff and head-of-line ordering so quiet rows and
      // already-resolved owner_requests (e.g. answered in Console while in 429 backoff) are
      // drained immediately and never resend stale asks or block newer messages.
      const suppressionReason = getOutboundSuppressionReason(row);
      if (suppressionReason) {
        if (await settlement.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed for suppressed row')) {
          ordering.clearBlockedSeqForRow(row.seq);
          host.log({
            event: 'gateway.outbound.suppressed',
            ts: host.now(),
            seq: row.seq,
            senderId: row.senderId,
            kind: row.kind,
            reason: suppressionReason,
            refId: row.refId,
          });
        } else {
          failedThisPoll += 1;
        }
        continue;
      }

      const adapter = host.getAdapter(targetChannel);
      if (
        host.isConfirmedSeq(targetChannel, row.seq, dbEpoch) ||
        Boolean(adapter?.hasDeliveredInboxSeq?.(row.seq))
      ) {
        const retry = settlement.retryStates.get(row.seq);
        if (retry && now < retry.nextAttemptAt) continue;
        if (host.hasEpochChanged(dbEpoch)) {
          epochChangedMidPoll = true;
          stoppedMidPage = true;
          break;
        }
        if (!(await settlement.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed'))) {
          failedThisPoll += 1;
        } else {
          ordering.clearBlockedSeqForRow(row.seq);
        }
        continue;
      }

      // Synthetic `issue.request` rows are delivered as interactive reminder cards by
      // adapters that run their own sync watcher. Only skip them when the target adapter
      // handles `issue.request` via its sync watcher; otherwise deliver them through the
      // standard outbound path so sync-watcher-free adapters still receive them.
      const isIssueRequestRow =
        typeof row.kind === 'string' && row.kind.trim().toLowerCase() === 'issue.request';
      const handledByAdapterSyncWatcher =
        Boolean(adapter?.handlesIssueRequestsViaSyncWatcher) ||
        typeof adapter?.hasDeliveredInboxSeq === 'function';
      if (isIssueRequestRow && handledByAdapterSyncWatcher) {
        continue;
      }

      if (row.kind === 'system_alert' || row.payload.alert === true) {
        const retry = settlement.retryStates.get(row.seq);
        if (retry && now < retry.nextAttemptAt) continue;
        const { alert, opts } = buildSystemAlertFromRow(row);
        const alertRes = await host.sendSystemAlert(alert, opts);
        if (host.hasEpochChanged(dbEpoch)) {
          epochChangedMidPoll = true;
          stoppedMidPage = true;
          break;
        }
        if (!alertRes.ok) {
          failedThisPoll += 1;
          const errMsg = alertRes.error ?? 'System alert delivery failed';
          if (isUnconfiguredAlertChannelResult(alertRes)) {
            const attempts = settlement.failRow(
              row.seq,
              row.senderId,
              targetChannel,
              'ALERT_CHANNEL_NOT_CONFIGURED',
              errMsg,
              false,
            );
            if (
              await settlement.maybeDeadLetterPermanentRow(
                row.seq,
                row.senderId,
                targetChannel,
                'ALERT_CHANNEL_NOT_CONFIGURED',
                errMsg,
                attempts,
                { immediate: true },
              )
            ) {
              seenPendingSeqs.delete(row.seq);
            }
            continue;
          }
          settlement.failRow(row.seq, row.senderId, targetChannel, 'SYSTEM_ALERT_FAILED', errMsg, true);
          continue;
        }
        host.recordConfirmedSeq(targetChannel, row.seq, dbEpoch);
        if (
          !(await settlement.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed after system alert', {
            emitAlert: false,
          }))
        ) {
          failedThisPoll += 1;
          continue;
        }
        settlement.recordSent(host.now());
        delivered += 1;
        continue;
      }

      const p = row.payload;
      const explicitId = nonEmptyString(p.conversationId) ?? nonEmptyString(p.chatId) ?? nonEmptyString(p.chat_id);
      const conversationId = adapter ? explicitId ?? host.resolveDefaultConversationId(targetChannel, adapter) : null;
      const waiting = adapter?.getConversationWaitError?.(conversationId);
      const orderingKeys = computeOrderingKeys(targetChannel, conversationId, row.refId);
      // A resumed scan can first see the new default on a later page.
      // Keep implicit replies behind the head until it has been revisited.
      const waitKey = `waiting:${targetChannel}`;
      if (waiting || (!explicitId && ordering.hasKey(waitKey))) orderingKeys.push(waitKey);

      if (ordering.isBlockedByEarlierSeq(orderingKeys, row.seq)) {
        continue;
      }
      const retry = settlement.retryStates.get(row.seq);
      if (retry?.waitingForConversation && !waiting) {
        // Send on the first poll after pairing. Waiting is not a delivery attempt.
        settlement.retryStates.delete(row.seq);
        ordering.clearBlockedSeqForRow(row.seq);
      } else if (retry && now < retry.nextAttemptAt) {
        ordering.markBlockedKeys(orderingKeys, row.seq);
        continue;
      }
      if (waiting) {
        settlement.failRow(row.seq, row.senderId, targetChannel, waiting.code, waiting.message, waiting.retryable, {
          conversationId,
          orderingKeys,
          waitingForConversation: true,
        });
        ordering.markBlockedKeys(orderingKeys, row.seq);
        continue;
      }

      const failPermanentRow = async (
        code: string,
        message: string,
        convId: string | null,
        immediate?: boolean,
      ): Promise<void> => {
        failedThisPoll += 1;
        const attempts = settlement.failRow(row.seq, row.senderId, targetChannel, code, message, false, {
          conversationId: convId,
          orderingKeys,
        });
        if (
          await settlement.maybeDeadLetterPermanentRow(row.seq, row.senderId, targetChannel, code, message, attempts, {
            conversationId: convId,
            ...(immediate ? { immediate: true } : {}),
          })
        ) {
          seenPendingSeqs.delete(row.seq);
          ordering.clearBlockedSeqForRow(row.seq, orderingKeys);
        } else {
          ordering.markBlockedKeys(orderingKeys, row.seq);
        }
      };

      const requestedConnectorInstance = nonEmptyString(p.connectorInstanceId);
      const adapterConnectorScope = (adapter as (OutboundChannelAdapter & {
        connectorScope?: ChannelConnectorScope;
      }) | undefined)?.connectorScope;
      const expectedConnectorInstance = host.connectorScope?.instanceId ?? adapterConnectorScope?.instanceId;
      if (
        requestedConnectorInstance &&
        expectedConnectorInstance &&
        requestedConnectorInstance !== expectedConnectorInstance
      ) {
        await failPermanentRow(
          'CONNECTOR_SCOPE_MISMATCH',
          'Outbound message connector scope does not match this instance',
          conversationId,
          true,
        );
        continue;
      }

      if (!adapter) {
        await failPermanentRow('ADAPTER_NOT_FOUND', `No outbound adapter registered for channel: ${targetChannel}`, null);
        continue;
      }

      if (!conversationId) {
        await failPermanentRow(
          'MISSING_CONVERSATION_ID',
          `No conversationId or defaultChatId configured for channel: ${targetChannel}`,
          null,
        );
        continue;
      }

      const attachments = extractOutboundAttachments(row);
      let attachmentError: string | null = null;
      for (const a of attachments) {
        if (!a.fileKey && a.localPath) {
          attachmentError = checkOutboundAttachmentPath(a.localPath, host.workFileRoots);
          if (attachmentError) break;
        }
      }
      if (attachmentError) {
        await failPermanentRow('OUTBOUND_MEDIA_PATH_DENIED', attachmentError, conversationId, true);
        continue;
      }
      const extractedText = extractOutboundText(row, attachments.length > 0);
      const rawText = isIssueRequestRow
        ? formatIssueRequestOutboundText(row, extractedText)
        : extractedText;
      const replyToExternalId = nonEmptyString(row.payload.replyToExternalId);
      // Key IM delivery idempotency strictly on (dbEpoch, inbox.seq), NEVER on
      // reusable `row.dedupKey` (e.g. `runtime_auth_required:<slot>`, `runner_auth_hold:...`).
      // Kernel `inbox.dedup_key` only coalesces *undrained* rows; passing it into adapter
      // `im_delivery_keys` (no TTL) or vendor UUID dedup permanently drops future alerts
      // for the same slot/actor after recovery. Scoping by `dbEpoch` ensures a
      // workspace reset/restore that resets `inbox.seq` back to 1 never collides with
      // prior-epoch `im_delivery_keys` or vendor UUID dedup.
      const idempotencyKey = dbEpoch ? `outbound:user:${dbEpoch}:${row.seq}` : `outbound:user:${row.seq}`;
      let text: string;
      try {
        text = host.transformOutbound
          ? host.transformOutbound(rawText, { channel: targetChannel, conversationId, refId: row.refId, idempotencyKey })
          : rawText;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await failPermanentRow('OUTBOUND_TRANSFORM_ERROR', msg, conversationId);
        continue;
      }

      const payload = {
        channel: targetChannel,
        conversationId,
        ...((requestedConnectorInstance ?? expectedConnectorInstance)
          ? { connectorInstanceId: requestedConnectorInstance ?? expectedConnectorInstance }
          : {}),
        replyToExternalId,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        refId: row.refId,
        inboxSeq: row.seq,
        idempotencyKey,
      };

      const recordSendFailure = async (
        errCode: string,
        errMsg: string,
        retryable: boolean,
        retryAfterMs?: number,
      ): Promise<void> => {
        failedThisPoll += 1;
        const deadLettered = await settlement.handleSendFailure(
          row,
          targetChannel,
          adapter,
          conversationId,
          seenPendingSeqs,
          errCode,
          errMsg,
          retryable,
          retryAfterMs,
          orderingKeys,
        );
        if (deadLettered) {
          ordering.clearBlockedSeqForRow(row.seq, orderingKeys);
        } else {
          ordering.markBlockedKeys(orderingKeys, row.seq);
        }
      };

      let receipt: Awaited<ReturnType<NonNullable<OutboundChannelAdapter['send']>>>;
      try {
        const sendFn = adapter.send ?? adapter.deliver;
        if (!sendFn) {
          throw Object.assign(
            new Error(`Outbound adapter for channel "${targetChannel}" implements neither send() nor deliver()`),
            {
              code: 'ADAPTER_SEND_NOT_IMPLEMENTED',
              retryable: false,
            },
          );
        }
        receipt = await sendFn.call(adapter, payload);
      } catch (err) {
        const errObj =
          err && typeof err === 'object'
            ? (err as { code?: unknown; retryable?: unknown; retryAfterMs?: unknown })
            : null;
        const retryable = errObj?.retryable !== false;
        const retryAfterMs = typeof errObj?.retryAfterMs === 'number' ? errObj.retryAfterMs : undefined;
        const errCode = nonEmptyString(errObj?.code) ?? 'OUTBOUND_SEND_EXCEPTION';
        const errMsg = err instanceof Error ? err.message : String(err);
        await recordSendFailure(errCode, errMsg, retryable, retryAfterMs);
        continue;
      }

      if (host.hasEpochChanged(dbEpoch)) {
        epochChangedMidPoll = true;
        stoppedMidPage = true;
        break;
      }
      if (!receipt.ok) {
        const retryable = receipt.error?.retryable !== false;
        const retryAfterMs = receipt.error?.retryAfterMs;
        const errMsg = receipt.error?.message ?? 'Outbound IM delivery failed';
        const errCode = receipt.error?.code ?? 'OUTBOUND_SEND_FAILED';
        await recordSendFailure(errCode, errMsg, retryable, retryAfterMs);
        continue;
      }

      host.recordConfirmedSeq(targetChannel, row.seq, dbEpoch);
      ordering.clearBlockedSeqForRow(row.seq, orderingKeys);
      if (!(await settlement.tryDrainRow(row, targetChannel, seenPendingSeqs, 'drain failed after send', { conversationId }))) {
        failedThisPoll += 1;
        continue;
      }

      const sentAt = host.now();
      settlement.recordSent(sentAt);
      delivered += 1;
      host.log({
        event: 'gateway.outbound.sent',
        ts: sentAt,
        seq: row.seq,
        senderId: row.senderId,
        channel: targetChannel,
        conversationId,
        externalMessageId: receipt.externalMessageId ?? null,
        refId: row.refId,
      });
      if (host.isStopping()) {
        stoppedMidPage = true;
        break;
      }
    }

    if (host.isStopping() || epochChangedMidPoll) break;
    if (!stoppedMidPage && rows.length < host.batchSize) {
      reachedEnd = true;
      break;
    }
  }

  if (!host.isStopping() && !epochChangedMidPoll && !host.hasEpochChanged(dbEpoch)) {
    const scanState = host.getScanState();
    settlement.pruneRetryStates(scanState.scanAfterSeq, reachedEnd ? Infinity : afterSeq, seenPendingSeqs);
    // Bound each sweep so continuous arrivals cannot postpone older retries forever.
    const nextScanEndSeq =
      !reachedEnd && scanState.scanAfterSeq === 0 ? host.store.getLatestInboxSeq() : scanState.scanEndSeq;
    const nextScanAfterSeq = reachedEnd || afterSeq >= nextScanEndSeq ? 0 : afterSeq;
    host.setScanState(nextScanAfterSeq, nextScanEndSeq);
  }

  return delivered;
}

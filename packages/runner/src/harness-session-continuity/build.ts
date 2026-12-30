import { discoveryHistory } from '../discovery.ts';
import { nonEmpty } from '../harness-turn-helpers.ts';
import { formatInlineMessageHeader, formatZeroDeliveryGuardStub } from '../pi-core/f3-view-hydration.ts';
import type { ReadOnlyLocalStore } from '../store-ro.ts';
import type { PromptTruncationInfo } from '../turn-telemetry.ts';
import {
  MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
  formatContinuityGapAnchor,
  resolveContinuityHistoryMaxBytes,
  CONTINUITY_HOT_TAIL_COUNT,
  CONTINUITY_HOT_TAIL_ITEM_MAX_BYTES,
  CONTINUITY_WARM_MIDDLE_ITEM_MAX_BYTES,
  clipBodyHeadTailUtf8Safe,
  trimHeadToUtf8Bytes,
} from './history.ts';
import { composeAssistantOutboundSummary, resolveLegacyAssistantOutboundBackfill } from './outbound.ts';
import { readRecentActorMessagesAsc, RECENT_CONTINUITY_SCAN_LIMIT, CONTINUITY_HISTORY_KINDS } from './base.ts';

export function buildAgyContinuityHistory(
  store: ReadOnlyLocalStore,
  actorId: string,
  opts: {
    compactBoundary?: string;
    excludeMessageIds?: ReadonlySet<string>;
    visible?: Map<string, string>;
    priorityInboxSeqs?: readonly number[];
    maxBytes?: number;
    contextWindowTokens?: number;
    onTruncation?: (info: PromptTruncationInfo) => void;
  } = {},
): string | null {
  const msgs = readRecentActorMessagesAsc(store, actorId, RECENT_CONTINUITY_SCAN_LIMIT, CONTINUITY_HISTORY_KINDS);
  const boundary = opts.compactBoundary && opts.compactBoundary !== 'genesis' ? opts.compactBoundary : null;
  let startIdx = 0;
  if (boundary) {
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i]?.id === boundary) {
        startIdx = i + 1;
        break;
      }
    }
  }
  const orderedMsgs: typeof msgs = [];
  const seenIds = new Set<string>();
  // The view can extend beyond the recent-message scan, including turns
  // preserved above a compact watermark. A legacy sweep deactivated that
  // window as one batch. Match its stamp instead of replaying discarded rows.
  const activeView = store.view.entries(actorId, true);
  const view = boundary && !activeView.some(e => e.entryId === boundary)
    ? store.view.entries(actorId, false)
    : activeView;
  const compactView = boundary ? view.find(ve => ve.entryId === boundary) : undefined;
  if (!boundary || compactView) {
    const msgById = new Map(msgs.map((m) => [m.id, m]));
    for (const ve of view) {
      if (compactView && (ve.position <= compactView.position ||
          (!ve.active && ve.updatedAt !== compactView.updatedAt))) continue;
      const m = msgById.get(ve.entryId) ?? store.messages.get?.(ve.entryId);
      if (m && m.actorId === actorId && !seenIds.has(m.id)) {
        seenIds.add(m.id);
        orderedMsgs.push(m);
      }
    }
  }
  for (let i = startIdx; i < msgs.length; i += 1) {
    const m = msgs[i];
    if (m && !seenIds.has(m.id)) {
      seenIds.add(m.id);
      orderedMsgs.push(m);
    }
  }

  const stopped = new Set<string>();
  const excludedTurnIds = new Set<string>();
  for (const m of orderedMsgs) {
    if (m.meta?.senderId === 'user' && typeof m.meta.stopDiscoveryId === 'string') {
      stopped.add(m.meta.stopDiscoveryId);
    }
    if (
      m &&
      m.turnId &&
      (m.meta?.compactedInTurn === true ||
        m.meta?.compactConflict === true || m.meta?.staleContextConflict === true)
    ) {
      excludedTurnIds.add(m.turnId);
    }
  }
  const prioritySeqSet = new Set<number>();
  if (opts.priorityInboxSeqs) {
    for (const seq of opts.priorityInboxSeqs) {
      if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) {
        prioritySeqSet.add(Math.floor(seq));
      }
    }
  }
  const legacyOutboundBackfill = resolveLegacyAssistantOutboundBackfill(
    store,
    actorId,
    orderedMsgs,
    boundary,
    msgs,
    excludedTurnIds,
    opts.excludeMessageIds,
  );
  const candidates: Array<{
    id: string;
    header: string;
    rawText: string;
    rawFormatted: string;
    priority: boolean;
  }> = [];
  for (const m of orderedMsgs) {
    if (
      !m ||
      opts.excludeMessageIds?.has(m.id) ||
      m.kind === 'compact' ||
      m.kind === 'turn_interrupted' ||
      m.meta?.compactedInTurn === true ||
      m.meta?.compactConflict === true ||
      m.meta?.staleContextConflict === true ||
      (m.turnId ? excludedTurnIds.has(m.turnId) : false) ||
      m.meta?.failed === true ||
      m.meta?.aborted === true ||
      Boolean(m.meta?.turnRetry)
    ) {
      continue;
    }
    const isNote = m.kind === 'note' && m.meta?.systemPin !== true;
    if (m.role !== 'user' && m.role !== 'assistant' && !isNote) continue;
    const isZeroDeliveryGuardTurn = m.role === 'assistant' && m.meta?.zeroDeliveryGuard === true;
    let rawText = isZeroDeliveryGuardTurn
      ? formatZeroDeliveryGuardStub(m.id, nonEmpty(m.meta?.zeroDeliveryReason))
      : isNote
        ? (nonEmpty(m.meta?.content) ?? nonEmpty(m.summary))
        : nonEmpty(m.summary);
    if (m.role === 'assistant' && !isZeroDeliveryGuardTurn) {
      const matchedOutbound = legacyOutboundBackfill.get(m.id);
      if (matchedOutbound && matchedOutbound.length > 0) {
        const composed = composeAssistantOutboundSummary({
          actorId,
          primaryText: rawText,
          fallbackReplyText: rawText,
          outboundDeliveries: matchedOutbound,
          maxBytes: MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
        });
        rawText = nonEmpty(composed.summary);
      }
    }
    if (!rawText) continue;
    const sender = m.role === 'user' && typeof m.meta?.senderId === 'string' ? m.meta.senderId.trim() : '';
    const inboxKind = m.role === 'user' && typeof m.meta?.inboxKind === 'string' ? m.meta.inboxKind.trim() : '';
    if (sender === 'user' && inboxKind === 'user_message') rawText += discoveryHistory(m.meta?.discovery, stopped);
    const rawIssue =
      (typeof m.meta?.issueId === 'string' && /^I\d+$/i.test(m.meta.issueId.trim())
        ? m.meta.issueId.trim()
        : '') ||
      (typeof m.meta?.issue === 'string' && /^I\d+$/i.test(m.meta.issue.trim()) ? m.meta.issue.trim() : '') ||
      (typeof m.meta?.refId === 'string' && /^I\d+$/i.test(m.meta.refId.trim()) ? m.meta.refId.trim() : '');
    const extra: string[] = [];
    if (inboxKind) extra.push(`type=${inboxKind}`);
    if (rawIssue) extra.push(`issue=${rawIssue}`);
    const header = formatInlineMessageHeader({
      kind: isNote ? 'note' : m.role,
      id: m.id,
      from: sender || undefined,
      ...(extra.length > 0 ? { extra } : {}),
    });
    const metaSeq =
      typeof m.meta?.inboxSeq === 'number' && Number.isFinite(m.meta.inboxSeq)
        ? Math.floor(m.meta.inboxSeq)
        : null;
    const idSeqMatch = /^inbox:(?:[^:]+:)?(\d+)$/.exec(m.id);
    const idSeq = idSeqMatch ? Number.parseInt(idSeqMatch[1]!, 10) : null;
    const priority =
      prioritySeqSet.size > 0 &&
      ((metaSeq !== null && prioritySeqSet.has(metaSeq)) || (idSeq !== null && prioritySeqSet.has(idSeq)));
    candidates.push({
      id: m.id,
      header,
      rawText,
      rawFormatted: `${header}\n${rawText}`,
      priority,
    });
  }

  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : resolveContinuityHistoryMaxBytes(opts.contextWindowTokens);
  if (maxBytes === 0) {
    if (candidates.length > 0 && opts.onTruncation) {
      const rawBytes = Buffer.byteLength(candidates.map((c) => c.rawFormatted).join('\n\n'), 'utf8');
      opts.onTruncation({
        truncated: true,
        rawBytes,
        keptBytes: 0,
        droppedEntries: candidates.length,
        sources: ['continuity_history'],
      });
    }
    return null;
  }

  const kept: Array<{ id: string; text: string; bytes: number; clipped: boolean }> = [];
  let keptClippedEntries = 0;
  let trimmedSingleEntry = false;
  let totalBytes = 0;
  const sepBytes = 2; // '\n\n'
  const perItemShareCap = Math.floor(maxBytes * 0.25);

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i]!;
    const distFromEnd = candidates.length - 1 - i;
    const isHotTail = distFromEnd < CONTINUITY_HOT_TAIL_COUNT || entry.priority;
    const tierCap = isHotTail ? CONTINUITY_HOT_TAIL_ITEM_MAX_BYTES : CONTINUITY_WARM_MIDDLE_ITEM_MAX_BYTES;
    const itemCap = candidates.length > 1 ? Math.min(tierCap, perItemShareCap) : maxBytes;
    const prefix = `${entry.header}\n`;
    const prefixBytes = Buffer.byteLength(prefix, 'utf8');

    let item: string;
    let itemClipped: boolean;
    if (prefixBytes < itemCap) {
      const clippedBody = clipBodyHeadTailUtf8Safe(entry.rawText, itemCap - prefixBytes, entry.id);
      item = `${prefix}${clippedBody}`;
      itemClipped = clippedBody !== entry.rawText;
    } else if (kept.length === 0) {
      item =
        prefixBytes < maxBytes
          ? `${prefix}${clipBodyHeadTailUtf8Safe(entry.rawText, maxBytes - prefixBytes, entry.id)}`
          : trimHeadToUtf8Bytes(entry.rawFormatted, maxBytes);
      itemClipped = item !== entry.rawFormatted;
      trimmedSingleEntry = true;
    } else {
      break;
    }

    if (!item) break;
    const itemBytes = Buffer.byteLength(item, 'utf8');
    const nextBytes = kept.length > 0 ? totalBytes + sepBytes + itemBytes : itemBytes;
    if (kept.length > 0 && nextBytes > maxBytes) {
      break;
    }
    kept.unshift({ id: entry.id, text: item, bytes: itemBytes, clipped: itemClipped });
    if (itemClipped) keptClippedEntries += 1;
    totalBytes = nextBytes;
  }

  let gapAnchor: string | null = null;
  let droppedEntries = Math.max(0, candidates.length - kept.length);
  if (droppedEntries > 0 && kept.length > 0) {
    let anchor = formatContinuityGapAnchor(droppedEntries, kept[0]!.id);
    let anchorBytes = Buffer.byteLength(anchor, 'utf8');
    while (kept.length > 1 && anchorBytes + sepBytes + totalBytes > maxBytes) {
      const evicted = kept.shift()!;
      totalBytes = Math.max(0, totalBytes - evicted.bytes - sepBytes);
      if (evicted.clipped) keptClippedEntries -= 1;
      droppedEntries += 1;
      anchor = formatContinuityGapAnchor(droppedEntries, kept[0]!.id);
      anchorBytes = Buffer.byteLength(anchor, 'utf8');
    }
    if (anchorBytes + sepBytes + totalBytes <= maxBytes) {
      gapAnchor = anchor;
      totalBytes += anchorBytes + sepBytes;
    }
  }

  for (const entry of kept) {
    if (!entry.clipped) opts.visible?.set(entry.id, entry.text);
  }
  const bodyParts = kept.map((k) => k.text);
  const result =
    bodyParts.length > 0
      ? gapAnchor
        ? `${gapAnchor}\n\n${bodyParts.join('\n\n')}`
        : bodyParts.join('\n\n')
      : null;
  if (candidates.length > 0 && opts.onTruncation) {
    const rawBytes = Buffer.byteLength(candidates.map((c) => c.rawFormatted).join('\n\n'), 'utf8');
    const keptBytes = result ? Buffer.byteLength(result, 'utf8') : 0;
    if (droppedEntries > 0 || keptClippedEntries > 0 || trimmedSingleEntry || keptBytes < rawBytes) {
      opts.onTruncation({
        truncated: true,
        rawBytes,
        keptBytes,
        droppedEntries,
        sources: ['continuity_history'],
      });
    }
  }
  return result;
}

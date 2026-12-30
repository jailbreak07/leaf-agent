import type { InboxRecord, MessageMetaRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import {
  sanitizeContinuitySummaryText,
  sanitizePersistedAssistantSummary,
  MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
  filterSubstantiveOutboundDeliveries,
  extractOutboundDeliveryText,
  extractNormalizedIssueRef,
  normalizeForOutboundDedup,
  SYNTHETIC_COMPLETED_REPLY_RE,
  OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS,
  MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS,
  formatOutboundOverflowDigest,
  clipOutboundBodyUtf8Safe,
  type ComposeAssistantOutboundSummaryOptions,
  type ComposeAssistantOutboundSummaryResult,
  type PreparedOutboundItem,
} from './history.ts';

/**
 * Composes a bounded, deduplicated, secret/path-sanitized assistant turn summary that preserves
 * substantive outbound `ctx post` / `ctx issue say` / `ctx delegate` deliveries across
 * post-compact native CLI session switches (`<session-continuity-recovery>`).
 */
export function composeAssistantOutboundSummary(
  opts: ComposeAssistantOutboundSummaryOptions,
): ComposeAssistantOutboundSummaryResult {
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES;
  const filtered = filterSubstantiveOutboundDeliveries(opts.outboundDeliveries, opts.actorId);
  const items: PreparedOutboundItem[] = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const m = filtered[i]!;
    const cleanText = sanitizeContinuitySummaryText(extractOutboundDeliveryText(m)).trim();
    if (!cleanText) continue;
    const normKind = (m.kind ?? '').trim().toLowerCase();
    const action: PreparedOutboundItem['action'] =
      normKind === 'issue_say' ? 'issue_say'
        : normKind === 'delegate' || normKind === 'goal' ? 'delegate' : 'post';
    const target = m.targetActorId.trim();
    const issueId = extractNormalizedIssueRef(m);
    const inboxId = `inbox:${target}:${m.seq}`;
    const isOwnerTarget = target === 'user' || target === 'owner' || target.startsWith('im:');
    const weight = isOwnerTarget ? 3 : action === 'post' || action === 'issue_say' ? 2 : 1;
    const headerParts = [`outbound ${action}`, `to=${target}`];
    if (issueId) headerParts.push(`issue=${issueId}`);
    headerParts.push(`id=${inboxId}`);
    items.push({
      index: items.length,
      seq: m.seq,
      action,
      target,
      issueId,
      inboxId,
      weight,
      cleanText,
      normText: normalizeForOutboundDedup(cleanText),
      headerBase: headerParts.join(' '),
    });
  }

  if (items.length === 0) {
    const fallback = opts.fallbackReplyText ?? opts.primaryText ?? '';
    return {
      summary: sanitizePersistedAssistantSummary(fallback, maxBytes),
      includedOutbound: false,
      includedCount: 0,
      omittedCount: 0,
    };
  }

  const rawPrimary = (opts.primaryText ?? '').trim();
  const syntheticTrimmed = (opts.syntheticFallbackText ?? '').trim();
  const isSyntheticPrimary =
    !rawPrimary ||
    (syntheticTrimmed.length > 0 && rawPrimary === syntheticTrimmed) ||
    SYNTHETIC_COMPLETED_REPLY_RE.test(rawPrimary);
  const cleanPrimary = isSyntheticPrimary ? '' : sanitizeContinuitySummaryText(rawPrimary).trim();
  const normPrimary = normalizeForOutboundDedup(cleanPrimary);

  // Deduplicate between primaryText and outbound deliveries, and across identical outbound bodies.
  const primarySubsumedByOutbound =
    normPrimary.length > 0 &&
    items.some(
      (it) =>
        it.normText === normPrimary ||
        (normPrimary.length >= OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS && it.normText.includes(normPrimary)),
    );
  const effectivePrimary = primarySubsumedByOutbound ? '' : cleanPrimary;

  const seenBodies = new Map<string, string>();
  for (const it of items) {
    if (
      effectivePrimary &&
      (normPrimary === it.normText ||
        (it.normText.length >= OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS && normPrimary.includes(it.normText)))
    ) {
      it.dedupNote = 'same content as above';
      continue;
    }
    if (it.normText.length >= OUTBOUND_DEDUP_SUBSTRING_MIN_CHARS) {
      const priorId = seenBodies.get(it.normText);
      if (priorId) {
        it.dedupNote = `same content as ${priorId}`;
        continue;
      }
      seenBodies.set(it.normText, it.inboxId);
    }
  }

  // Select up to MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS, prioritizing owner/parent replies then newest.
  let selected: PreparedOutboundItem[] = [...items];
  const omitted: PreparedOutboundItem[] = [];
  if (selected.length > MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS) {
    const ranked = [...selected].sort((a, b) => b.weight - a.weight || b.index - a.index);
    const keepSet = new Set(ranked.slice(0, MAX_OUTBOUND_SUMMARY_DETAILED_ITEMS).map((it) => it.index));
    const kept: PreparedOutboundItem[] = [];
    for (const it of selected) {
      if (keepSet.has(it.index)) kept.push(it);
      else omitted.push(it);
    }
    selected = kept;
  }

  const sepBytes = 2; // '\n\n'
  const headerBytesFor = (it: PreparedOutboundItem): number =>
    it.dedupNote
      ? Buffer.byteLength(`[${it.headerBase} (${it.dedupNote})]`, 'utf8')
      : Buffer.byteLength(`[${it.headerBase}]\n`, 'utf8');

  // Trim lowest-priority/oldest items if fixed headers alone cannot fit inside maxBytes.
  const minBodyReservePerItem = 24;
  while (selected.length > 1) {
    const digestReserve = omitted.length > 0 ? Math.min(200, Math.floor(maxBytes * 0.2)) + sepBytes : 0;
    const fixedHeaders =
      selected.reduce((sum, it) => sum + headerBytesFor(it) + (it.dedupNote ? 0 : minBodyReservePerItem), 0) +
      Math.max(0, selected.length - 1) * sepBytes;
    if (fixedHeaders + digestReserve <= maxBytes) break;
    // Evict lowest-weight oldest item into omitted.
    let evictPos = 0;
    for (let i = 1; i < selected.length; i += 1) {
      if (selected[i]!.weight < selected[evictPos]!.weight) evictPos = i;
    }
    const [evicted] = selected.splice(evictPos, 1);
    if (evicted) omitted.push(evicted);
  }
  omitted.sort((a, b) => a.index - b.index);

  let remainingBudget = maxBytes;
  const overflowDigest =
    omitted.length > 0 ? formatOutboundOverflowDigest(omitted, Math.min(240, Math.floor(maxBytes * 0.25))) : '';
  if (overflowDigest) {
    remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(overflowDigest, 'utf8') - sepBytes);
  }

  const hasSubstantiveBodies = selected.some((it) => !it.dedupNote);
  const receiptOnlyBytes =
    selected.reduce((sum, it) => sum + headerBytesFor(it), 0) + Math.max(0, selected.length - 1) * sepBytes;
  let renderedPrimary = '';
  if (effectivePrimary && remainingBudget > 32) {
    const primaryShare = hasSubstantiveBodies
      ? selected.length > 4
        ? Math.min(512, Math.floor(remainingBudget * 0.2))
        : Math.floor(remainingBudget * 0.25)
      : Math.max(256, remainingBudget - receiptOnlyBytes - sepBytes);
    const primaryCap = Math.min(Math.max(0, remainingBudget - sepBytes), Math.max(0, primaryShare));
    if (primaryCap >= 24) {
      renderedPrimary = clipOutboundBodyUtf8Safe(effectivePrimary, primaryCap);
      remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(renderedPrimary, 'utf8') - sepBytes);
    }
  }

  const sepTotal = Math.max(0, selected.length - 1) * sepBytes;
  const fixedHeaderTotal = selected.reduce((sum, it) => sum + headerBytesFor(it), 0);
  const bodyPoolBytes = Math.max(0, remainingBudget - sepTotal - fixedHeaderTotal);

  const bodyItems = selected
    .map((it, selIdx) => ({
      selIdx,
      weight: it.weight,
      rawBodyBytes: it.dedupNote ? 0 : Buffer.byteLength(it.cleanText, 'utf8'),
    }))
    .filter((b) => b.rawBodyBytes > 0);

  const allocated = new Map<number, number>();
  const unresolved = new Set(bodyItems.map((_, idx) => idx));
  let pool = bodyPoolBytes;
  while (unresolved.size > 0 && pool > 0) {
    let weightSum = 0;
    for (const idx of unresolved) weightSum += bodyItems[idx]!.weight;
    let anySatisfied = false;
    for (const idx of [...unresolved]) {
      const bi = bodyItems[idx]!;
      const share = Math.floor((pool * bi.weight) / weightSum);
      if (bi.rawBodyBytes <= share) {
        allocated.set(bi.selIdx, bi.rawBodyBytes);
        pool -= bi.rawBodyBytes;
        unresolved.delete(idx);
        anySatisfied = true;
      }
    }
    if (!anySatisfied) {
      const rem = [...unresolved];
      let distributed = 0;
      for (let k = 0; k < rem.length; k += 1) {
        const bi = bodyItems[rem[k]!]!;
        const share =
          k === rem.length - 1
            ? Math.max(0, pool - distributed)
            : Math.floor((pool * bi.weight) / weightSum);
        allocated.set(bi.selIdx, share);
        distributed += share;
      }
      break;
    }
  }

  const blocks: string[] = [];
  if (renderedPrimary) blocks.push(renderedPrimary);
  if (overflowDigest) blocks.push(overflowDigest);
  for (let i = 0; i < selected.length; i += 1) {
    const it = selected[i]!;
    if (it.dedupNote) {
      blocks.push(`[${it.headerBase} (${it.dedupNote})]`);
      continue;
    }
    const bodyBudget = allocated.get(i) ?? 0;
    if (bodyBudget <= 0) {
      blocks.push(`[${it.headerBase}]`);
      continue;
    }
    const clippedBody = clipOutboundBodyUtf8Safe(it.cleanText, bodyBudget, it.inboxId);
    blocks.push(`[${it.headerBase}]\n${clippedBody}`);
  }

  let assembled = blocks.join('\n\n');
  if (Buffer.byteLength(assembled, 'utf8') > maxBytes) {
    assembled = clipOutboundBodyUtf8Safe(assembled, maxBytes);
  }
  return {
    summary: assembled,
    includedOutbound: true,
    includedCount: selected.length,
    omittedCount: omitted.length,
  };
}

export function resolveLegacyAssistantOutboundBackfill(
  store: ReadOnlyLocalStore,
  actorId: string,
  orderedMsgs: readonly MessageMetaRecord[],
  boundary: string | null,
  scannedMsgs: readonly MessageMetaRecord[],
  excludedTurnIds: ReadonlySet<string>,
  excludeMessageIds?: ReadonlySet<string>,
): Map<string, InboxRecord[]> {
  const backfillByMsgId = new Map<string, InboxRecord[]>();
  if (typeof store.inbox?.sentSince !== 'function') return backfillByMsgId;

  const eligibleAssistants: MessageMetaRecord[] = [];
  let needsLegacyLookup = false;
  for (const m of orderedMsgs) {
    if (
      !m ||
      excludeMessageIds?.has(m.id) ||
      m.role !== 'assistant' ||
      m.kind === 'compact' ||
      m.kind === 'turn_interrupted' ||
      m.meta?.compactedInTurn === true ||
      m.meta?.compactConflict === true ||
      m.meta?.staleContextConflict === true ||
      (m.turnId ? excludedTurnIds.has(m.turnId) : false) ||
      m.meta?.failed === true ||
      m.meta?.aborted === true ||
      Boolean(m.meta?.turnRetry) ||
      m.meta?.zeroDeliveryGuard === true
    ) {
      continue;
    }
    eligibleAssistants.push(m);
    if (m.meta?.outboundSummaryIncluded !== true) needsLegacyLookup = true;
  }
  if (!needsLegacyLookup || eligibleAssistants.length === 0) return backfillByMsgId;

  const compactMsg = boundary
    ? scannedMsgs.findLast((m) => m.id === boundary) ??
      (typeof store.messages.get === 'function' ? store.messages.get(boundary) : undefined)
    : undefined;
  let sinceMs =
    compactMsg && typeof compactMsg.createdAt === 'number' && Number.isFinite(compactMsg.createdAt)
      ? compactMsg.createdAt
      : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(sinceMs)) {
    for (const m of orderedMsgs) {
      if (typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) {
        const dur =
          typeof m.meta?.durationMs === 'number' && Number.isFinite(m.meta.durationMs) && m.meta.durationMs > 0
            ? m.meta.durationMs
            : 0;
        const candidateStart = Math.max(0, m.createdAt - dur - 2_000);
        if (candidateStart < sinceMs) sinceMs = candidateStart;
      }
    }
  }
  if (!Number.isFinite(sinceMs)) sinceMs = 0;

  const sentRows = filterSubstantiveOutboundDeliveries(store.inbox.sentSince(actorId, sinceMs), actorId);
  if (sentRows.length === 0) return backfillByMsgId;

  const claimedSeqs = new Set<number>();

  // Pass 1: exact payload.turnId match (also reserves rows already covered by outboundSummaryIncluded turns).
  for (const m of eligibleAssistants) {
    const turnId = typeof m.turnId === 'string' && m.turnId.trim() ? m.turnId.trim() : null;
    if (!turnId) continue;
    const matched: InboxRecord[] = [];
    for (const r of sentRows) {
      if (claimedSeqs.has(r.seq)) continue;
      const msgTurnId =
        typeof r.payload?.turnId === 'string' && r.payload.turnId.trim() ? r.payload.turnId.trim() : null;
      if (msgTurnId === turnId) {
        claimedSeqs.add(r.seq);
        matched.push(r);
      }
    }
    if (matched.length > 0 && m.meta?.outboundSummaryIncluded !== true) {
      backfillByMsgId.set(m.id, matched);
    }
  }

  // Pass 2: timestamp-window match for legacy rows lacking payload.turnId.
  let prevBoundaryTs =
    compactMsg && typeof compactMsg.createdAt === 'number' && Number.isFinite(compactMsg.createdAt)
      ? compactMsg.createdAt
      : 0;
  for (let i = 0; i < eligibleAssistants.length; i += 1) {
    const m = eligibleAssistants[i]!;
    const dur =
      typeof m.meta?.durationMs === 'number' && Number.isFinite(m.meta.durationMs) && m.meta.durationMs >= 0
        ? m.meta.durationMs
        : null;
    const windowStart = dur !== null ? Math.max(prevBoundaryTs, m.createdAt - dur - 2_000) : prevBoundaryTs;
    const nextAssistant = eligibleAssistants[i + 1];
    const windowEnd = nextAssistant
      ? Math.min(m.createdAt + 1_000, Math.max(m.createdAt, nextAssistant.createdAt - 1))
      : m.createdAt + 1_000;
    const matched: InboxRecord[] = [];
    for (const r of sentRows) {
      if (claimedSeqs.has(r.seq)) continue;
      const msgTurnId =
        typeof r.payload?.turnId === 'string' && r.payload.turnId.trim() ? r.payload.turnId.trim() : null;
      if (msgTurnId) continue; // Never steal a row stamped with a different turnId.
      if (r.createdAt >= windowStart && r.createdAt <= windowEnd) {
        claimedSeqs.add(r.seq);
        matched.push(r);
      }
    }
    if (matched.length > 0 && m.meta?.outboundSummaryIncluded !== true) {
      const existing = backfillByMsgId.get(m.id);
      backfillByMsgId.set(m.id, existing ? [...existing, ...matched] : matched);
    }
    if (typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)) {
      prevBoundaryTs = Math.max(prevBoundaryTs, m.createdAt);
    }
  }

  return backfillByMsgId;
}

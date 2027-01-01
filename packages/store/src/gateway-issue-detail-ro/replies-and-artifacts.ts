import { performance } from 'node:perf_hooks';
import type { StatementSync } from 'node:sqlite';
import {
  canonicalizeDeliverablePath,
  extractFileLinksFromText,
  extractFilesFromNoteMeta,
  issueArtifactFileHints,
  mapFormatToArtifactKind,
  stripDeliverableHostPrefix,
  type DeliverableFileMeta,
  type DeliverablePathNormOptions,
  type WireFileFormat,
  type WorkFileResolveOptions,
} from '../deliverable-links.ts';
import { stripCodeFromMarkdown } from '../deliverables-projection.ts';
import { mapInboxReplyRow, type RoReplyItem } from '../feed-mappers.ts';
import { batchLoadIssueDeliverableUpdatedAt, resolveDeliverableTabUpdatedAt } from '../owner-rail-ro.ts';
import { fetchActorReceiptMap, isUserInboxSender, queryLatestIssueReceipts } from '../receipts-ro.ts';
import type { ReadOnlyStoreContext } from '../watermarks.ts';
import type {
  DetailFileInspectTarget,
  IssueDeliverableFileInspectSession,
  IssueDeliverableFileInspector,
  NormalizedDetailOpts,
  RawInboxRow,
  WireIssue,
} from './types.ts';

function deliverableAttributionKeys(rawPath: string, norm: DeliverablePathNormOptions): string[] {
  const trimmed = rawPath.trim();
  if (!trimmed) return [];
  const keys = new Set<string>();
  const canonical = canonicalizeDeliverablePath(trimmed, norm);
  if (canonical) keys.add(canonical);
  const slashPath = stripDeliverableHostPrefix(trimmed).replaceAll('\\', '/');
  const issueRelative = /(?:^|\/)(deliverables\/I\d+\/.+)$/i.exec(slashPath)?.[1];
  if (issueRelative) keys.add(issueRelative.replaceAll('\\', '/'));
  return [...keys];
}

function slimReplyPayload(reply: Record<string, unknown>): Record<string, unknown> {
  const rawPayload = reply.payload;
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload) || typeof reply.text !== 'string' || !reply.text) {
    return reply;
  }
  const rec = rawPayload as Record<string, unknown>;
  const replyText = reply.text;
  // Keep only one copy of an inline snapshot. Feed enrichment will project
  // the same report summary as bootstrap and sync, including pre-commit rows.
  const snapshot = reply.kind === 'report' && reply.to === 'user' && typeof reply.ref === 'string'
    && reply.ref.startsWith('inbox:') && Array.isArray(rec.steps) ? rec.steps : undefined;
  if (rec.text !== replyText && rec.body !== replyText && rec.message !== replyText) return reply;
  const slimPayload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if ((k === 'text' || k === 'body' || k === 'message') && v === replyText) continue;
    if (k === 'steps' && snapshot) continue;
    slimPayload[k] = v;
  }
  return { ...reply, payload: slimPayload, ...(snapshot ? { steps: snapshot } : {}) };
}

function summarizeReply(reply: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    'id', 'seq', 'kind', 'role', 'sender_id', 'senderId', 'senderName',
    'target_actor_id', 'created_at', 'createdAt', 'at', 'ref', 'from', 'to', 'about', 'receipt', 'seenAt', 'signal',
  ] as const) {
    if (reply[key] !== undefined) out[key] = reply[key];
  }
  return out;
}

function extractReplyTextFromPayload(rawPayload: string | null | undefined): string {
  if (!rawPayload || !rawPayload.includes('![[')) return '';
  try {
    const parsed = JSON.parse(rawPayload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const rec = parsed as Record<string, unknown>;
    const candidate = rec.text ?? rec.body ?? rec.message;
    return typeof candidate === 'string' ? candidate : '';
  } catch {
    return '';
  }
}

export interface IssueRepliesStatements {
  stmtIssueReplies: StatementSync;
  stmtIssueRepliesBefore: StatementSync;
  stmtIssueReplyCounts: StatementSync;
  stmtIssueReplyMeta: StatementSync;
}

export interface UnsyncedReplyCandidate {
  id: string;
  createdAt: number;
  text: string;
}

export interface MergedIssueRepliesResult {
  rawReplies: RawInboxRow[];
  replies: Array<Record<string, unknown>>;
  repliesTotal: number;
  hasMoreReplies: boolean;
  repliesTruncated: boolean;
  replyMeta: Array<{ id: string; createdAt: number; role?: string; kind?: string }> | undefined;
  ownerReplies: number;
  bodyUpdatedAt: number | null;
  bodyTs: number;
  unsyncedReplyCandidates: UnsyncedReplyCandidate[];
}

export function loadAndMergeIssueReplies(
  ctx: ReadOnlyStoreContext,
  stmts: IssueRepliesStatements,
  issue: WireIssue,
  meta: Record<string, unknown>,
  rootId: string,
  nowMs: number,
  norm: NormalizedDetailOpts,
  timings?: Record<string, number>,
): MergedIssueRepliesResult {
  const { repliesMode, repliesLimit, beforeSeq, skipReplies, replyFetchWindow, replyQueryLimit } = norm;
  const t0 = timings ? performance.now() : 0;

  const replyCountsRow = stmts.stmtIssueReplyCounts.get(issue.id, nowMs) as
    | { total?: number; owner_total?: number }
    | undefined;
  const liveRepliesTotal = Number(replyCountsRow?.total ?? 0);
  const liveOwnerReplies = Number(replyCountsRow?.owner_total ?? 0);

  let hasMoreLiveReplies = false;
  let rawReplies: RawInboxRow[] = [];
  let liveReplies: Array<RoReplyItem & { seenAt?: number | null }> = [];
  if (!skipReplies) {
    const rawRepliesDesc = (
      beforeSeq !== undefined
        ? stmts.stmtIssueRepliesBefore.all(issue.id, nowMs, beforeSeq, replyQueryLimit)
        : stmts.stmtIssueReplies.all(issue.id, nowMs, replyQueryLimit)
    ) as unknown as RawInboxRow[];
    hasMoreLiveReplies = rawRepliesDesc.length > replyFetchWindow;
    rawReplies = (hasMoreLiveReplies ? rawRepliesDesc.slice(0, replyFetchWindow) : rawRepliesDesc).reverse();
    const replyActorIds = rawReplies.map((r) => (r.target_actor_id === 'root' ? rootId : r.target_actor_id));
    const replyActorMap = fetchActorReceiptMap(ctx.db, replyActorIds);
    liveReplies = rawReplies.map((r) => ({
      ...mapInboxReplyRow(r, rootId, replyActorMap),
      seenAt: r.console_seen_at !== null && r.console_seen_at !== undefined ? Number(r.console_seen_at) : null,
    }));
  }
  if (timings) timings.repliesMs = Number((performance.now() - t0).toFixed(2));

  const metaReplies = Array.isArray(meta.replies) ? meta.replies : [];
  const seenReplyKeys = new Set<string>();
  const allReplies: Array<Record<string, unknown>> = [];
  let metaUniqueCount = 0;
  const seenMetaKeys = new Set<string>();
  for (const r of metaReplies) {
    if (r && typeof r === 'object' && !Array.isArray(r)) {
      const rec = r as Record<string, unknown>;
      const k = String(rec.id ?? rec.ref ?? rec.seq ?? `${rec.at ?? ''}:${rec.text ?? ''}`).replace(/^inbox:/, '');
      if (!seenMetaKeys.has(k)) {
        seenMetaKeys.add(k);
        metaUniqueCount += 1;
      }
      if (beforeSeq !== undefined) {
        const rawSeq = typeof rec.seq === 'number' && Number.isFinite(rec.seq) ? Math.floor(rec.seq) : null;
        if (rawSeq !== null ? rawSeq >= beforeSeq : hasMoreLiveReplies) continue;
      }
      if (!seenReplyKeys.has(k)) { seenReplyKeys.add(k); allReplies.push(slimReplyPayload(rec)); }
    }
  }
  let liveOverlappingMeta = 0;
  for (const r of liveReplies) {
    const k = String(r.id ?? r.ref ?? r.seq).replace(/^inbox:/, '');
    if (seenMetaKeys.has(k)) liveOverlappingMeta += 1;
    if (!seenReplyKeys.has(k)) {
      seenReplyKeys.add(k);
      allReplies.push(slimReplyPayload(r as unknown as Record<string, unknown>));
    }
  }
  const omittedLiveReplies = Math.max(0, liveRepliesTotal - liveReplies.length);
  const repliesTotal = beforeSeq !== undefined
    ? liveRepliesTotal + Math.max(0, metaUniqueCount - liveOverlappingMeta)
    : allReplies.length + omittedLiveReplies;
  const bodyUpdatedAt =
    typeof meta.bodyUpdatedAt === 'number' && Number.isFinite(meta.bodyUpdatedAt) && meta.bodyUpdatedAt > 0
      ? Math.trunc(meta.bodyUpdatedAt)
      : null;
  const bodyTs = bodyUpdatedAt ?? (Number(issue.updated_at) || 0);
  const issueClosedKinds = new Set(['issue.closed', 'issue_close', 'issue.close']);
  const systemMetaKinds = new Set([
    'system',
    'hook',
    'external',
    'alert',
    'engine_halt_alert',
    'system_alert',
    'status',
  ]);
  const iterPostBodyMetaReplies = (
    visit: (entry: { rec: Record<string, unknown>; ts: number; rawRole: string; rawKind: string }) => void,
  ): void => {
    if (bodyTs <= 0) return;
    for (const r of metaReplies) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
      const rec = r as Record<string, unknown>;
      const ts = Number(rec.createdAt ?? rec.at ?? rec.created_at) || 0;
      const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
      const rawRole = typeof rec.role === 'string' ? rec.role.trim().toLowerCase() : '';
      if (rawRole === 'system' || rawKind === 'system' || issueClosedKinds.has(rawKind) || ts <= bodyTs) continue;
      visit({ rec, ts, rawRole, rawKind });
    }
  };

  const unsyncedReplyCandidates: UnsyncedReplyCandidate[] = [];
  iterPostBodyMetaReplies(({ rec, ts }) => {
    const text = typeof rec.text === 'string' ? rec.text : typeof rec.body === 'string' ? rec.body : typeof rec.message === 'string' ? rec.message : '';
    if (!text.includes('![[')) return;
    const k = String(rec.id ?? rec.ref ?? rec.seq ?? `${ts}:${text}`).replace(/^inbox:/, '');
    unsyncedReplyCandidates.push({ id: k, createdAt: ts, text });
  });

  let replies: Array<Record<string, unknown>>;
  let repliesTruncated = false;
  let hasMoreReplies = false;
  let replyMeta: Array<{ id: string; createdAt: number; role?: string; kind?: string }> | undefined;
  if (repliesMode === 'none' || repliesLimit === 0) {
    replies = [];
    repliesTruncated = repliesTotal > 0;
    hasMoreReplies = repliesTotal > 0;
    if (bodyTs > 0) {
      const seenMeta = new Set<string>();
      const metaItems: Array<{ id: string; createdAt: number; role?: string; kind?: string }> = [];
      iterPostBodyMetaReplies(({ rec, ts, rawRole, rawKind }) => {
        const k = String(rec.id ?? rec.ref ?? rec.seq ?? `${ts}:${rec.text ?? ''}`).replace(/^inbox:/, '');
        if (!seenMeta.has(k)) {
          seenMeta.add(k);
          metaItems.push({
            id: k,
            createdAt: ts,
            ...(rawRole ? { role: rawRole } : {}),
            ...(rawKind ? { kind: rawKind } : {}),
          });
        }
      });
      const liveMetaRows = stmts.stmtIssueReplyMeta.all(issue.id, nowMs, bodyTs) as unknown as Array<{
        seq: number; target_actor_id: string; sender_id: string; kind: string; created_at: number; payload?: string | null;
      }>;
      for (const row of liveMetaRows) {
        const rawKind = (row.kind ?? '').trim().toLowerCase();
        if (issueClosedKinds.has(rawKind) || rawKind === 'system') continue;
        const isOwner = isUserInboxSender(row.kind, row.sender_id);
        const isSysKind = systemMetaKinds.has(rawKind);
        const effKind = isOwner ? 'user' : isSysKind ? rawKind : row.target_actor_id === 'user' ? 'report' : (rawKind || 'report');
        const effRole = isOwner ? 'user' : isSysKind ? 'system' : 'agent';
        const k = String(row.seq);
        if (!seenMeta.has(k)) {
          seenMeta.add(k);
          metaItems.push({ id: k, createdAt: Number(row.created_at), role: effRole, kind: effKind });
        }
        if (!isSysKind) {
          const text = extractReplyTextFromPayload(row.payload);
          if (text) unsyncedReplyCandidates.push({ id: k, createdAt: Number(row.created_at), text });
        }
      }
      if (metaItems.length > 0) replyMeta = metaItems;
    }
  } else {
    if (bodyTs > 0) {
      for (const row of rawReplies) {
        const ts = Number(row.created_at) || 0;
        if (ts <= bodyTs) continue;
        const rawKind = (row.kind ?? '').trim().toLowerCase();
        if (issueClosedKinds.has(rawKind) || systemMetaKinds.has(rawKind)) continue;
        const text = extractReplyTextFromPayload(row.payload);
        if (text) unsyncedReplyCandidates.push({ id: String(row.seq), createdAt: ts, text });
      }
    }
    if (repliesMode === 'summary') {
      const summarySource = repliesLimit !== undefined && allReplies.length > repliesLimit ? allReplies.slice(-repliesLimit)
        : hasMoreLiveReplies && allReplies.length > replyFetchWindow ? allReplies.slice(-replyFetchWindow) : allReplies;
      replies = summarySource.map(summarizeReply);
      hasMoreReplies = hasMoreLiveReplies || summarySource.length < allReplies.length;
      repliesTruncated = repliesTotal > 0;
    } else if (repliesLimit !== undefined && allReplies.length > repliesLimit) {
      replies = allReplies.slice(-repliesLimit);
      hasMoreReplies = true;
      repliesTruncated = true;
    } else if (hasMoreLiveReplies && allReplies.length > replyFetchWindow) {
      replies = allReplies.slice(-replyFetchWindow);
      hasMoreReplies = true;
      repliesTruncated = true;
    } else {
      replies = allReplies;
      hasMoreReplies = hasMoreLiveReplies || (beforeSeq === undefined && omittedLiveReplies > 0);
      repliesTruncated = hasMoreReplies;
    }
  }

  const baseOwnerReplies = typeof meta.ownerReplies === 'number' && Number.isFinite(meta.ownerReplies)
    ? meta.ownerReplies : Array.isArray(meta.ownerReplies) ? meta.ownerReplies.length : 0;
  const ownerReplies = baseOwnerReplies + liveOwnerReplies;

  return {
    rawReplies,
    replies,
    repliesTotal,
    hasMoreReplies,
    repliesTruncated,
    replyMeta,
    ownerReplies,
    bodyUpdatedAt,
    bodyTs,
    unsyncedReplyCandidates,
  };
}

export interface FileInspectCollector {
  fileInspectTargets: DetailFileInspectTarget[];
  inspectTarget(target: string, rawPath: string, format: WireFileFormat): DeliverableFileMeta | null;
}

export function createFileInspectCollector(
  fileResolveOpts: WorkFileResolveOptions | undefined,
  activeInspector: IssueDeliverableFileInspectSession | IssueDeliverableFileInspector | undefined,
): FileInspectCollector {
  const fileInspectTargets: DetailFileInspectTarget[] = [];
  const seenInspectTargets = new Set<string>();
  const inspectedByTarget = new Map<string, DeliverableFileMeta | null>();

  const inspectTarget = (target: string, rawPath: string, format: WireFileFormat): DeliverableFileMeta | null => {
    if (!seenInspectTargets.has(target)) {
      seenInspectTargets.add(target);
      fileInspectTargets.push({ target, rawPath });
    }
    if (inspectedByTarget.has(target)) return inspectedByTarget.get(target) ?? null;
    let inspected: DeliverableFileMeta | null = null;
    if (fileResolveOpts && activeInspector) {
      inspected =
        activeInspector.inspectMeta(target, format, fileResolveOpts) ??
        (rawPath !== target ? activeInspector.inspectMeta(rawPath, format, fileResolveOpts) : null);
    }
    inspectedByTarget.set(target, inspected);
    return inspected;
  };

  return { fileInspectTargets, inspectTarget };
}

export function buildIssueFiles(
  issue: WireIssue,
  meta: Record<string, unknown>,
  normOpts: DeliverablePathNormOptions,
  collector: FileInspectCollector,
  timings?: Record<string, number>,
) {
  const t0 = timings ? performance.now() : 0;
  const metaFiles = extractFilesFromNoteMeta(meta, normOpts);
  const rawFileCandidates = [
    ...metaFiles,
    ...extractFileLinksFromText(issue.body, normOpts),
  ];
  const seenTargets = new Set<string>();
  const files = rawFileCandidates
    .filter((file) => {
      const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
      if (!target || seenTargets.has(target)) return false;
      seenTargets.add(target);
      return true;
    })
    .map((file, idx) => {
      const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
      const inspected = collector.inspectTarget(target, file.path, file.format);
      return {
        ...file,
        n: file.n || idx + 1,
        target,
        deliverable: { path: target, v: file.deliverable?.v ?? 1 },
        ...(inspected
          ? {
              hash: inspected.hash,
              size: inspected.size,
              ...(inspected.mtimeMs !== undefined ? { fileMtime: inspected.mtimeMs } : {}),
              live: {
                hash: inspected.liveHash,
                size: inspected.size,
                ...(inspected.mtimeMs !== undefined ? { mtime: inspected.mtimeMs } : {}),
              },
            }
          : {}),
      };
    });
  if (timings) timings.filesMs = Number((performance.now() - t0).toFixed(2));
  return { metaFiles, files };
}

export function buildIssueArtifactTabs(
  ctx: ReadOnlyStoreContext,
  issue: WireIssue,
  meta: Record<string, unknown>,
  metaFiles: ReturnType<typeof extractFilesFromNoteMeta>,
  result: unknown,
  unsyncedReplyCandidates: readonly UnsyncedReplyCandidate[],
  normOpts: DeliverablePathNormOptions,
  collector: FileInspectCollector,
) {
  const resultText = typeof result === 'string' ? result : '';
  const combinedEmbedSource = resultText ? `${issue.body ?? ''}\n${resultText}` : (issue.body ?? '');
  const fileHints = Array.isArray(meta.files) ? issueArtifactFileHints(meta.files) : undefined;
  const explicitEmbedCandidates = [
    ...metaFiles,
    ...(combinedEmbedSource.includes('![[')
      ? extractFileLinksFromText(stripCodeFromMarkdown(combinedEmbedSource), normOpts).filter((f) => f.kind === 'embed')
      : []),
  ];
  const unreadCutoverAt = ctx.getUnreadCutoverAt();
  const deliverableAtMap = batchLoadIssueDeliverableUpdatedAt(ctx.db, [issue.id], (rawPath) =>
    canonicalizeDeliverablePath(rawPath, normOpts),
  ).get(issue.id);
  const seenTabPaths = new Set<string>();
  const artifactTabs: Array<{ id: string; label: string; kind: string; path: string; updatedAt?: number; fileMtime?: number }> = [];
  for (const file of explicitEmbedCandidates) {
    const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
    if (!target || seenTabPaths.has(target)) continue;
    seenTabPaths.add(target);
    const updatedAt = resolveDeliverableTabUpdatedAt(deliverableAtMap, target, unreadCutoverAt);
    const inspected = collector.inspectTarget(target, file.path, file.format);
    artifactTabs.push({
      id: `path:${target}`, label: file.name || target.split('/').pop() || target,
      kind: mapFormatToArtifactKind(fileHints?.get(file.path)?.format || file.format, file.path),
      path: target,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(inspected?.mtimeMs !== undefined ? { fileMtime: inspected.mtimeMs } : {}),
    });
  }

  const unsyncedReplyArtifactMap = new Map<
    string,
    { id: string; label: string; kind: string; path: string; replyId: string; replyAt: number; updatedAt?: number; fileMtime?: number }
  >();
  for (const candidate of unsyncedReplyCandidates) {
    const replyFiles = extractFileLinksFromText(stripCodeFromMarkdown(candidate.text), normOpts).filter((f) => f.kind === 'embed');
    for (const file of replyFiles) {
      const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
      if (!target || seenTabPaths.has(target)) continue;
      const existing = unsyncedReplyArtifactMap.get(target);
      if (existing) {
        if (candidate.createdAt >= existing.replyAt) {
          existing.replyId = candidate.id;
          existing.replyAt = candidate.createdAt;
        }
        continue;
      }
      const updatedAt = resolveDeliverableTabUpdatedAt(deliverableAtMap, target, unreadCutoverAt);
      const inspected = collector.inspectTarget(target, file.path, file.format);
      unsyncedReplyArtifactMap.set(target, {
        id: `path:${target}`,
        label: file.name || target.split('/').pop() || target,
        kind: mapFormatToArtifactKind(file.format, file.path),
        path: target,
        replyId: candidate.id,
        replyAt: candidate.createdAt,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(inspected?.mtimeMs !== undefined ? { fileMtime: inspected.mtimeMs } : {}),
      });
    }
  }
  const unsyncedReplyArtifacts = Array.from(unsyncedReplyArtifactMap.values());
  if ((artifactTabs.length || unsyncedReplyArtifacts.length) && ctx.aliasedIssueSelectCols.includes('lead_actor_id')) {
    const authors = new Map<string, string>();
    for (const row of ctx.db.prepare(`SELECT file_path, produced_by_actor_id FROM deliverables
      WHERE source_kind='issue' AND source_id=? AND removed_from_source=0 AND produced_by_actor_id IS NOT NULL
      ORDER BY at, rowid`).all(issue.id)) {
      for (const target of deliverableAttributionKeys(String(row.file_path), normOpts)) {
        authors.set(target, String(row.produced_by_actor_id));
      }
    }
    for (const tab of [...artifactTabs, ...unsyncedReplyArtifacts]) {
      const author = deliverableAttributionKeys(tab.path, normOpts)
        .map((key) => authors.get(key))
        .find((actor): actor is string => actor !== undefined);
      if (author) Object.assign(tab, { producedByActorId: author });
    }
  }
  return { artifactTabs, unsyncedReplyArtifacts };
}

export function resolveIssueReceiptsAndActors(
  ctx: ReadOnlyStoreContext,
  issueId: string,
  state: 'open' | 'closed',
  meta: Record<string, unknown>,
  rawReplies: readonly RawInboxRow[],
  rootId: string,
): {
  latestReceipt: Record<string, unknown> | null;
  unreadReceiptActorIds: string[];
  readReceiptActorIds: string[];
} {
  const metaReceipt =
    meta.latestReceipt && typeof meta.latestReceipt === 'object' && !Array.isArray(meta.latestReceipt)
      ? (meta.latestReceipt as Record<string, unknown>) : null;
  const liveIdx = state === 'open' ? queryLatestIssueReceipts(ctx.db, [issueId], rootId) : null;
  const latestReceipt = state !== 'open'
    ? null
    : liveIdx?.hasLiveInbox.has(issueId)
      ? ((liveIdx.receipts.get(issueId) as Record<string, unknown> | undefined) ?? null)
      : metaReceipt;

  const unreadActorSet = new Set<string>();
  const readActorSet = new Set<string>();
  for (const r of rawReplies) {
    if (!isUserInboxSender(r.kind, r.sender_id)) continue;
    const targetId = r.target_actor_id === 'root' ? rootId : r.target_actor_id;
    if (!targetId) continue;
    if (r.drained_at == null || Number(r.drained_at) <= 0) unreadActorSet.add(targetId);
    else readActorSet.add(targetId);
  }
  if (liveIdx?.hasLiveInbox.has(issueId) && latestReceipt && typeof latestReceipt.readerId === 'string' && latestReceipt.readerId) {
    if (latestReceipt.readAt == null) unreadActorSet.add(latestReceipt.readerId);
    else readActorSet.add(latestReceipt.readerId);
  }
  for (const id of unreadActorSet) readActorSet.delete(id);
  return {
    latestReceipt,
    unreadReceiptActorIds: [...unreadActorSet].sort(),
    readReceiptActorIds: [...readActorSet].sort(),
  };
}

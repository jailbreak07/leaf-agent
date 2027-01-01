import type { DatabaseSync } from 'node:sqlite';
import { isSyntheticInboxKind } from '../../../../platform/src/index.ts';
import { isOwnerInboxMessage } from '../../../../store/src/index.ts';
import type { PreExtractedDeliverableBody } from '../search-index-writer.ts';
import { latchIssueFrontStageDeliverablesExposedInTx } from './exposure.ts';
import {
  canonicalizeDeliverableAttributionPath,
  deliverableAttributionPathAliases,
  extractEmbeddedIssueIds,
  extractLinks,
  firstLine,
  type ExtractLinksOptions,
} from './links.ts';
import { upsertDeliverableNonDestructiveInTx, type IssueDeliverableSyncResult } from './rows.ts';
import { hasDeliverablesVersionHashCol } from './version-hashes.ts';

export function syncInboxDeliverablesDetailedInTx(
  db: DatabaseSync,
  item: {
    seq: number;
    senderId: string;
    targetActorId: string;
    kind: string;
    refId: string | null;
    text: string;
    createdAt: number;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): IssueDeliverableSyncResult {
  const isUserReport = item.targetActorId === 'user' && !isSyntheticInboxKind(item.kind);
  const isIssueCloseEvent =
    item.kind === 'issue.closed' &&
    item.targetActorId === 'user' &&
    Boolean(item.refId && /^I\d+$/i.test(item.refId));
  const isIssueComment =
    (item.kind === 'issue_say' || isIssueCloseEvent) &&
    Boolean(item.refId && /^I\d+$/i.test(item.refId));
  if (!isUserReport && !isIssueComment) {
    // A plain post to parent carries no issue ref. Only the worker's own
    // candidate binding can establish provenance for subsequent publication.
    if (item.kind === 'message' && item.targetActorId === item.rootId && item.text.includes('[[')) {
      const binding = db.prepare(`SELECT b.issue_id FROM actor_issue_sessions b JOIN actors a ON a.id=b.actor_id
        WHERE b.actor_id=? AND b.role='candidate' AND a.kind='worker'
          AND b.issue_id=COALESCE(?, a.issue_id) AND a.parent_id IN (?, 'root')`)
        .get(item.senderId, item.refId, item.targetActorId);
      if (binding) {
        const record = db.prepare(`INSERT INTO issue_draft_authors(issue_id,file_path,actor_id) VALUES(?,?,?)
          ON CONFLICT(issue_id,file_path) DO UPDATE SET actor_id=excluded.actor_id`);
        for (const file of extractLinks(item.text, extractOpts)) {
          const aliases = deliverableAttributionPathAliases(file.path);
          const canonicalPath = canonicalizeDeliverableAttributionPath(file.path);
          const aliasDelete = db.prepare(
            `DELETE FROM issue_draft_authors
             WHERE issue_id = ? AND file_path IN (${aliases.map(() => '?').join(',')})`,
          );
          aliasDelete.run(binding.issue_id, ...aliases);
          if (/^deliverables\/I\d+\//i.test(canonicalPath)) {
            const suffixDelete = db.prepare(`
              DELETE FROM issue_draft_authors
              WHERE issue_id = ? AND CASE
                WHEN instr(lower(file_path), '/deliverables/') > 0
                  THEN substr(file_path, instr(lower(file_path), '/deliverables/') + 1)
                WHEN instr(lower(file_path), 'deliverables/') = 1
                  THEN file_path
                ELSE NULL
              END = ?`);
            suffixDelete.run(binding.issue_id, canonicalPath);
          }
          record.run(binding.issue_id, canonicalPath, item.senderId);
        }
      }
    }
    return { count: 0, newOrUpdatedCount: 0 };
  }

  const isOwnerMsg = isOwnerInboxMessage({ senderId: item.senderId, kind: item.kind });
  const isHumanExposedComment = isIssueComment && (item.targetActorId === 'user' || isOwnerMsg);

  // Retroactive front-stage exposure latching (even if message contains no file links)
  if (isUserReport && item.text && item.text.includes('![[')) {
    for (const embeddedIssueId of extractEmbeddedIssueIds(item.text)) {
      latchIssueFrontStageDeliverablesExposedInTx(db, embeddedIssueId, item.createdAt);
    }
  }
  if (isHumanExposedComment && item.refId) {
    latchIssueFrontStageDeliverablesExposedInTx(db, item.refId.toUpperCase(), item.createdAt);
  }

  if (!item.text || !item.text.includes('[[')) return { count: 0, newOrUpdatedCount: 0 };
  const files = extractLinks(item.text, extractOpts);
  if (files.length === 0) return { count: 0, newOrUpdatedCount: 0 };

  const from = item.senderId === 'root' ? (item.rootId ?? 'root') : item.senderId;
  const title = firstLine(item.text, 80) ?? '';
  let indexed = 0;
  let newOrUpdatedCount = 0;

  if (isUserReport) {
    for (const file of files) {
      upsertDeliverableNonDestructiveInTx(db, {
        sourceKind: 'inbox',
        sourceId: String(item.seq),
        file,
        messageId: `inbox:${item.seq}`,
        fromActor: from,
        at: item.createdAt,
        fromFeed: 1,
        title,
        humanExposedAt: item.createdAt,
        versionHash: preHashedFiles?.get(file.path) ?? null,
        ...(preExtractedBodies?.has(file.path)
          ? { preExtractedBody: preExtractedBodies.get(file.path) ?? null }
          : {}),
      });
      indexed += 1;
    }
  }
  if (isIssueComment && item.refId) {
    const issueId = item.refId.toUpperCase();
    const issueRow = db
      .prepare(`SELECT title FROM issues WHERE id = ?`)
      .get(issueId) as { title?: string } | undefined;
    const baseN = 10_000 + item.seq * 1000;
    const commentExposedAt = isHumanExposedComment ? item.createdAt : null;
    const hasVersionHash = hasDeliverablesVersionHashCol(db);
    const stmtExistingIssueDeliverable = isIssueCloseEvent
      ? db.prepare(
          `SELECT at${hasVersionHash ? ', version_hash' : ''}
           FROM deliverables
           WHERE source_kind = 'issue'
             AND source_id = ?
             AND file_path = ?
             AND removed_from_source = 0
           ORDER BY at DESC, rowid DESC
           LIMIT 1`,
        )
      : null;

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!;
      const nextVersionHash = preHashedFiles?.get(file.path) ?? null;
      let effectiveAt = item.createdAt;
      let countsAsNewOrUpdated = true;
      if (stmtExistingIssueDeliverable) {
        const existingIssueRow = stmtExistingIssueDeliverable.get(issueId, file.path) as
          | { at?: number; version_hash?: string | null }
          | undefined;
        if (existingIssueRow) {
          const prevHash = hasVersionHash ? (existingIssueRow.version_hash ?? null) : null;
          const hashChanged = Boolean(
            nextVersionHash !== null && prevHash !== null && nextVersionHash !== prevHash,
          );
          if (!hashChanged) {
            const existingAt = Number(existingIssueRow.at ?? 0);
            if (Number.isFinite(existingAt) && existingAt > 0) {
              effectiveAt = existingAt;
            }
            countsAsNewOrUpdated = false;
          }
        }
      }
      if (countsAsNewOrUpdated) newOrUpdatedCount += 1;
      upsertDeliverableNonDestructiveInTx(db, {
        sourceKind: 'issue',
        sourceId: issueId,
        file,
        preferredFileN: baseN + i,
        messageId: `inbox:${item.seq}`,
        fromActor: from,
        at: effectiveAt,
        fromFeed: 0,
        title: issueRow?.title ?? title,
        humanExposedAt: commentExposedAt,
        versionHash: nextVersionHash,
        ...(preExtractedBodies?.has(file.path)
          ? { preExtractedBody: preExtractedBodies.get(file.path) ?? null }
          : {}),
      });
      indexed += 1;
    }
  }
  return { count: indexed, newOrUpdatedCount };
}

export function syncInboxDeliverablesInTx(
  db: DatabaseSync,
  item: {
    seq: number;
    senderId: string;
    targetActorId: string;
    kind: string;
    refId: string | null;
    text: string;
    createdAt: number;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): number {
  return syncInboxDeliverablesDetailedInTx(
    db,
    item,
    preExtractedBodies,
    extractOpts,
    preHashedFiles,
  ).count;
}

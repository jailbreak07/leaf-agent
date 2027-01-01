import type { DatabaseSync } from 'node:sqlite';
import { tryParseJsonObj } from '../../scheduler/time-parser.ts';
import {
  isClosedIssueStatus,
  normalizeIssueId,
  normalizeIssueStatus,
} from '../../../../store/src/index.ts';
import type { SkippedWorkerIssueBinding } from '../types.ts';
import { makeInvalidArgument, type KernelHandlerContext } from './handler-context.ts';

/**
 * Validates that `rawIssueId` is a valid issue ID referencing an existing, non-closed issue
 * (`todo` | `doing`). Fail-closed with `INVALID_ARGUMENT` before any DB write.
 */
export function assertOpenIssueExists(
  ctx: KernelHandlerContext,
  rawIssueId: unknown,
  contextLabel: string,
): string {
  const normalized = normalizeIssueId(rawIssueId);
  if (!normalized) {
    throw makeInvalidArgument(
      `${contextLabel} requires an explicit open issue ID (--issue Ixxxx, expected I<positive-int>); got ${JSON.stringify(rawIssueId ?? null)}`,
      { issueId: rawIssueId ?? null, reason: 'missing_or_invalid_issue' },
    );
  }
  const row = ctx.stmts.stmtSelectIssue.get(normalized) as
    | { id: string; status: string }
    | undefined;
  if (!row) {
    throw makeInvalidArgument(
      `${contextLabel} requires an existing open issue (--issue Ixxxx): issue ${normalized} not found`,
      { issueId: normalized, reason: 'issue_not_found' },
    );
  }
  const normStatus = normalizeIssueStatus(row.status);
  if (isClosedIssueStatus(row.status) || !normStatus || isClosedIssueStatus(normStatus)) {
    throw makeInvalidArgument(
      `${contextLabel} requires an open issue (todo|doing) via --issue Ixxxx: issue ${normalized} is closed (status=${row.status})`,
      { issueId: normalized, status: row.status, reason: 'issue_closed' },
    );
  }
  return row.id;
}

function hasExplicitValue(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  return true;
}

export function parseInboxPayloadObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') return raw.trimStart().startsWith('{') ? tryParseJsonObj(raw) : null;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}

/**
 * Resolves and validates the required open issue ID for an `inbox.post` with `kind === 'delegate'`.
 *
 * Precedence & strictness:
 * - Explicit `msg.refId`, `payload.issueId`, and `payload.issue` (supporting object or JSON-string payloads)
 *   are validated first (rejecting malformed values or conflicts across any supplied fields).
 * - Only explicit bindings on this message may initiate delegation.
 * - Enforces that the resolved issue exists and is non-closed (`todo` | `doing`).
 */
export function resolveAndValidateDelegateInboxIssue(
  ctx: KernelHandlerContext,
  input: {
    refId?: unknown;
    payload?: unknown;
  },
): string {
  const payloadObj = parseInboxPayloadObject(input.payload);
  const sources: Array<{ label: string; raw: unknown }> = [
    { label: 'refId', raw: input.refId },
    { label: 'payload.issueId', raw: payloadObj?.issueId },
    { label: 'payload.issue', raw: payloadObj?.issue },
  ];

  let resolvedExplicit: { label: string; issueId: string } | null = null;
  for (const src of sources) {
    if (!hasExplicitValue(src.raw)) continue;
    const norm = normalizeIssueId(src.raw);
    if (!norm) {
      throw makeInvalidArgument(
        `inbox.post(kind=delegate) has invalid ${src.label} ${JSON.stringify(src.raw)} (expected --issue Ixxxx)`,
        { field: src.label, value: src.raw, reason: 'invalid_issue_id' },
      );
    }
    if (resolvedExplicit && resolvedExplicit.issueId !== norm) {
      throw makeInvalidArgument(
        `inbox.post(kind=delegate) has conflicting issue IDs: ${resolvedExplicit.label}=${resolvedExplicit.issueId} vs ${src.label}=${norm}`,
        {
          leftField: resolvedExplicit.label,
          leftIssueId: resolvedExplicit.issueId,
          rightField: src.label,
          rightIssueId: norm,
          reason: 'conflicting_issue_id',
        },
      );
    }
    resolvedExplicit = { label: src.label, issueId: norm };
  }

  return assertOpenIssueExists(ctx, resolvedExplicit?.issueId, 'inbox.post(kind=delegate)');
}

function inspectSecondaryIssueForWorkerBinding(
  ctx: KernelHandlerContext,
  issueId: string,
): { eligible: true } | { eligible: false; skipped: SkippedWorkerIssueBinding } {
  try {
    const row = ctx.db.raw
      .prepare(
        `SELECT id, status, owner_signal
         FROM issues WHERE id = ? LIMIT 1`,
      )
      .get(issueId) as
      | {
          id: string;
          status: string;
          owner_signal: string | null;
        }
      | undefined;
    if (!row) {
      return { eligible: false, skipped: { issueId, reason: 'issue_not_found' } };
    }
    const normStatus = normalizeIssueStatus(row.status);
    if (isClosedIssueStatus(row.status) || !normStatus || isClosedIssueStatus(normStatus)) {
      return { eligible: false, skipped: { issueId, reason: 'issue_closed', status: row.status } };
    }
    if (typeof row.owner_signal === 'string' && row.owner_signal.trim().toLowerCase() === 'needs_decision') {
      return { eligible: false, skipped: { issueId, reason: 'needs_decision', status: row.status } };
    }
    return { eligible: true };
  } catch {
    return { eligible: false, skipped: { issueId, reason: 'issue_not_found' } };
  }
}

export function resolveAndValidateDelegateInboxIssues(
  ctx: KernelHandlerContext,
  input: {
    refId?: unknown;
    payload?: unknown;
  },
): { primaryIssueId: string; allIssueIds: string[] } {
  const primaryIssueId = resolveAndValidateDelegateInboxIssue(ctx, input);
  const allIssueIds: string[] = [primaryIssueId];
  const seen = new Set<string>([primaryIssueId]);

  const payloadObj = parseInboxPayloadObject(input.payload);
  if (payloadObj && Object.prototype.hasOwnProperty.call(payloadObj, 'issueIds') && payloadObj.issueIds !== undefined && payloadObj.issueIds !== null) {
    if (!Array.isArray(payloadObj.issueIds)) {
      throw makeInvalidArgument(
        `inbox.post(kind=delegate) has invalid payload.issueIds (expected string[])`,
        { field: 'payload.issueIds', reason: 'invalid_issue_ids' },
      );
    }
    for (const rawId of payloadObj.issueIds) {
      const validId = assertOpenIssueExists(ctx, rawId, 'inbox.post(kind=delegate)');
      if (!seen.has(validId)) {
        seen.add(validId);
        allIssueIds.push(validId);
      }
    }
  }

  return { primaryIssueId, allIssueIds };
}

/**
 * Inspects explicit issue IDs from a non-delegate parent->worker message
 * (`refId`, `payload.issueId`, `payload.issue`, `payload.issueIds`), partitioning them into
 * open delegatable issues vs skipped bindings (with explicit reason/status). Never throws on
 * unrelated non-issue `refId` values (e.g. replyTo message IDs).
 */
export function inspectExplicitIssueIdsForWorkerMessage(
  ctx: KernelHandlerContext,
  input: { refId?: unknown; payload?: unknown },
): { eligibleIssueIds: string[]; skipped: SkippedWorkerIssueBinding[] } {
  const payloadObj = parseInboxPayloadObject(input.payload);
  const rawCandidates: unknown[] = [
    input.refId,
    payloadObj?.issueId,
    payloadObj?.issue,
  ];
  if (Array.isArray(payloadObj?.issueIds)) {
    rawCandidates.push(...payloadObj.issueIds);
  }
  const eligibleIssueIds: string[] = [];
  const skipped: SkippedWorkerIssueBinding[] = [];
  const seen = new Set<string>();
  for (const raw of rawCandidates) {
    const norm = normalizeIssueId(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const inspection = inspectSecondaryIssueForWorkerBinding(ctx, norm);
    if (inspection.eligible) {
      eligibleIssueIds.push(norm);
    } else {
      skipped.push(inspection.skipped);
    }
  }
  return { eligibleIssueIds, skipped };
}

/**
 * Extracts explicit open delegatable issue IDs from a non-delegate parent->worker message
 * (`refId`, `payload.issueId`, `payload.issue`, `payload.issueIds`). Never throws on unrelated
 * non-issue `refId` values (e.g. replyTo message IDs).
 */
export function extractExplicitOpenIssueIdsForWorkerMessage(
  ctx: KernelHandlerContext,
  input: { refId?: unknown; payload?: unknown },
): string[] {
  return inspectExplicitIssueIdsForWorkerMessage(ctx, input).eligibleIssueIds;
}

export function bindActorIssuesInTx(
  db: DatabaseSync,
  actorId: string,
  issueIds: readonly string[],
  now: number,
  mode: 'add' | 'replace' = 'add',
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of issueIds) {
    const norm = normalizeIssueId(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  }
  if (mode === 'replace') {
    db.prepare('DELETE FROM actor_issues WHERE actor_id = ? AND issue_id NOT IN (SELECT value FROM json_each(?))')
      .run(actorId, JSON.stringify(unique));
    db.prepare('DELETE FROM actor_issue_sessions WHERE actor_id = ? AND issue_id NOT IN (SELECT value FROM json_each(?))')
      .run(actorId, JSON.stringify(unique));
  }
  const insert = db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES (?, ?, ?)
    ON CONFLICT(actor_id, issue_id) DO NOTHING`);
  // Ordinary delivery must never downgrade an existing session.
  const session = db.prepare(`INSERT INTO actor_issue_sessions (actor_id, issue_id, created_at)
    VALUES (?, ?, ?) ON CONFLICT(actor_id, issue_id) DO NOTHING`);
  return unique.filter(id => {
    const inserted = Number(insert.run(actorId, id, now).changes) > 0;
    session.run(actorId, id, now);
    return inserted;
  });
}

export function selectActorBoundIssueIds(
  db: DatabaseSync,
  actorId: string,
  primaryIssueId?: string | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const normPrimary = normalizeIssueId(primaryIssueId);
  if (normPrimary) {
    seen.add(normPrimary);
    out.push(normPrimary);
  }
  try {
    const rows = db
      .prepare(`SELECT issue_id FROM actor_issues WHERE actor_id = ? ORDER BY created_at ASC, issue_id ASC`)
      .all(actorId) as Array<{ issue_id: string }>;
    for (const r of rows) {
      const norm = normalizeIssueId(r.issue_id);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
  } catch {
    // Graceful fallback on minimal test fixtures without actor_issues table.
  }
  return out;
}

export function selectAllActorBoundIssueIds(db: DatabaseSync): Map<string, string[]> {
  const map = new Map<string, string[]>();
  try {
    const rows = db
      .prepare(`SELECT actor_id, issue_id FROM actor_issues ORDER BY created_at ASC, issue_id ASC`)
      .all() as Array<{ actor_id: string; issue_id: string }>;
    for (const r of rows) {
      const norm = normalizeIssueId(r.issue_id);
      if (!norm) continue;
      let list = map.get(r.actor_id);
      if (!list) {
        list = [];
        map.set(r.actor_id, list);
      }
      if (!list.includes(norm)) list.push(norm);
    }
  } catch {
    // Graceful fallback on minimal test fixtures without actor_issues table.
  }
  return map;
}

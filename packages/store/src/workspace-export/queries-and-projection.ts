import path from 'node:path';
import { isRelativeDeliverablePath } from '../../../platform/src/index.ts';
import type { TraceIndexRow } from '../cas-ro.ts';
import { parseJsonObject, safeParseJson } from '../db.ts';
import { workerReply, type WorkerReplyRow } from '../gateway-rounds-ro.ts';
import { extractFeedText } from '../record-helpers.ts';
import { parseTabSeenJson } from '../watermarks.ts';
import { clean } from './redaction.ts';
import {
  EMBEDDED_DELIVERABLE_FIELDS,
  EMBEDDED_DELIVERABLE_RE,
  remapBackupReportPaths,
  type MatchReport,
} from './report-paths.ts';

// Keep the order used by the spend writer: replay compares serialized usage.
const usageFields = new Set([
  'model', 'issueId', 'billingMode', 'subscriptionEstimatedCents', 'pricingUnknown',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'inputTokensIncludesCache',
]);

function spendMeta(raw: string): string {
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parseJsonObject(raw))) {
    if (!usageFields.has(key)) continue;
    if (typeof value === 'string') meta[key] = clean(value);
    else if (typeof value === 'boolean' || typeof value === 'number' || value === null) meta[key] = value;
  }
  return JSON.stringify(meta);
}

function portableSchedule(schedule: Record<string, unknown>) {
  const raw = typeof schedule.raw === 'string' ? clean(schedule.raw) : undefined;
  if (schedule.kind === 'periodic' && Number.isSafeInteger(schedule.everyMs)) {
    return { kind: schedule.kind, everyMs: schedule.everyMs, raw };
  }
  if (schedule.kind !== 'conditional') return;
  const condition = schedule.condition as Record<string, unknown> | undefined;
  if (!Array.isArray(condition?.clauses)) return;
  const clauses = condition.clauses.map(clause => {
    if (clause?.kind === 'agent_idle' && typeof clause.actorId === 'string') {
      return { kind: clause.kind, actorId: clean(clause.actorId) };
    }
    if ((clause?.kind === 'load1' || clause?.kind === 'load5') && typeof clause.op === 'string'
      && typeof clause.threshold === 'number') {
      return { kind: clause.kind, op: clean(clause.op), threshold: clause.threshold };
    }
  });
  const { holdMs, timeoutMs, timeoutAt } = condition;
  if (!Number.isFinite(holdMs) || (timeoutMs != null && !Number.isFinite(timeoutMs)) ||
      (timeoutAt != null && !Number.isFinite(timeoutAt))) return;
  return { kind: schedule.kind, raw, condition: { clauses, holdMs, timeoutMs, timeoutAt } };
}

export const exportTableQueries = (withUploads: boolean, includeCliHistory = false) => ({
  // Actor names are display labels except for commands, where the label can
  // contain an arbitrary shell command. Never serialize the execution context.
  ...(withUploads ? {
    actors: `SELECT id,kind,name,
      parent_id,project_id,issue_id,model,updated_at FROM actors WHERE kind!='root' ORDER BY rowid`,
    deletedRequestMax: `SELECT j.key AS issue_id, j.value AS num
      FROM kernel_meta m, json_each(CASE WHEN json_valid(m.val) THEN m.val ELSE '{}' END) j
      WHERE m.key='deleted_request_max' AND j.type='integer' AND j.value > 0`,
    apiSpend: `SELECT accounting_id,actor_id,cost_microcents,cost_cents,remainder,created_at,meta
      FROM api_spend ORDER BY rowid`,
    providerSpendAccounting: `SELECT accounting_id,actor_id,turn_id,lease_epoch,kind,cost_cents,input_tokens,output_tokens,created_at
      FROM provider_spend_accounting ORDER BY rowid`,
    actorSpendTombstones: 'SELECT actor_id,project_id,spent_cents,deleted_at FROM actor_spend_tombstones ORDER BY rowid',
  } : {}),
  issues: `SELECT id,num,title,body,status,priority,assignee_id,parent_id,
    created_by,created_at,updated_at,owner_exposed_at,owner_signal,notify_at,defer_until,meta
    FROM issues ORDER BY num`,
  ownerRequests: `SELECT inbox_seq,issue_id,request_num,sender_id,summary,created_at,
    resolved_at,resolved_reason,resolved_by,resolved_source_seq FROM owner_requests ORDER BY inbox_seq`,
  ownerIssueState: `SELECT issue_id,last_read_seq,last_read_at,manual_unread,starred,updated_at${withUploads ? ',tab_seen_json' : ''}
    FROM owner_issue_state ORDER BY issue_id`,
  closeEvents: `SELECT id,issue_id,status,summary,closed_by,inbox_seq,created_at
    FROM issue_close_events ORDER BY id`,
  dependencies: 'SELECT issue_id,blocked_by_id,created_at FROM issue_deps',
  inbox: `SELECT seq,target_actor_id,sender_id,kind,ref_id,created_at,deliver_at,drained_at,payload${withUploads ? ',delivered_at,console_seen_at' : ''}
    FROM inbox ORDER BY seq`,
  messages: `SELECT id,actor_id,turn_id,role,kind,summary,created_at,
    CASE WHEN json_type(meta,'$.issue')='text' THEN meta ->> '$.issue' END AS issue,
    CASE WHEN json_type(meta,'$.about')='text' THEN meta ->> '$.about' END AS about,
    CASE WHEN json_type(meta,'$.topic')='text' THEN meta ->> '$.topic' END AS topic,
    CASE WHEN json_type(meta,'$.topicSource')='text' THEN meta ->> '$.topicSource' END AS topicSource,
    CASE WHEN json_type(meta,'$.scope')='text' THEN meta ->> '$.scope' END AS scope,
    CASE WHEN meta ->> '$.kind'='report' THEN 'user' WHEN json_type(meta,'$.to')='text' THEN meta ->> '$.to' END AS "to",
    CASE WHEN json_type(meta,'$.replyTo')='text' THEN meta ->> '$.replyTo' END AS replyTo,
    CASE WHEN json_type(meta,'$.turnId')='text' THEN meta ->> '$.turnId' END AS turnId,
    CASE WHEN json_type(meta,'$.senderId')='text' THEN meta ->> '$.senderId' END AS senderId,
    CASE WHEN json_type(meta,'$.inboxKind')='text' THEN meta ->> '$.inboxKind' END AS inboxKind,
    json_type(meta,'$.systemPin')='true' AS pinned,
    CASE WHEN json_type(meta,'$.systemPin')='false' THEN 1 END AS unpinned,
    CASE WHEN json_type(meta,'$.pinnedBy')='text' THEN meta ->> '$.pinnedBy' END AS pinnedBy,
    CASE WHEN json_type(meta,'$.pinnedAt')='integer' THEN meta ->> '$.pinnedAt' END AS pinnedAt,
    CASE WHEN json_type(meta,'$.unpinnedBy')='text' THEN meta ->> '$.unpinnedBy' END AS unpinnedBy,
    CASE WHEN json_type(meta,'$.unpinnedAt')='integer' THEN meta ->> '$.unpinnedAt' END AS unpinnedAt,
    CASE WHEN json_type(meta,'$.unpinReason')='text' THEN meta ->> '$.unpinReason' END AS unpinReason,
    CASE WHEN json_type(meta,'$.validAt')='integer' THEN meta ->> '$.validAt' END AS validAt,
    CASE WHEN json_type(meta,'$.invalidAt')='integer' THEN meta ->> '$.invalidAt' END AS invalidAt,
    CASE WHEN json_type(meta,'$.supersededBy')='text' THEN meta ->> '$.supersededBy' END AS supersededBy,
    CASE WHEN json_type(meta,'$.supersededAt')='integer' THEN meta ->> '$.supersededAt' END AS supersededAt,
    CASE WHEN json_type(meta,'$.sources')='array' THEN meta -> '$.sources' END AS sources_json,
    CASE WHEN json_type(meta,'$.inboxSeq')='integer' THEN meta ->> '$.inboxSeq' END AS inboxSeq,
    CASE WHEN json_type(meta,'$.content')='text' THEN meta ->> '$.content' END AS content
    ${withUploads ? `,trace_id,
      CASE WHEN role='assistant' AND kind IN ('assistant','delegate') AND turn_id IS NOT NULL
        AND actor_id IN (SELECT id FROM actors WHERE kind='worker') THEN meta END AS worker_meta,
      json_object('images',meta -> '$.images','files',meta -> '$.files',
      'attachments',meta -> '$.attachments',
      'inboxPayloadMeta', CASE WHEN json_type(meta,'$.inboxPayloadMeta')='object'
        THEN json_object('images',meta -> '$.inboxPayloadMeta.images',
          'files',meta -> '$.inboxPayloadMeta.files',
          'attachments',meta -> '$.inboxPayloadMeta.attachments') END) AS upload_meta` : ''}
    FROM (SELECT rowid,id,actor_id,turn_id,role,kind,summary,created_at,trace_id,
      CASE WHEN json_valid(meta) THEN meta ELSE '{}' END AS meta FROM messages_meta
      WHERE ${includeCliHistory ? '1=1' : "kind != 'cli_history'"}) ORDER BY rowid`,
  deliverables: `SELECT source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
    message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source,
    content_mtime,content_hash,content_excerpt FROM deliverables ORDER BY rowid`,
});

export interface ExportRowProjectionContext {
  includeAttachments: boolean;
  directTurns: ReadonlySet<string>;
  replyContext: {
    tracesDir: string;
    lookupTraceIndex: (id: string) => TraceIndexRow | undefined;
  };
  renamed: ReadonlyMap<string, string>;
  renamedPaths: ReadonlySet<string>;
  matches: MatchReport;
  selected: ReadonlyMap<string, { root: string; mtime: bigint; sha256: string }>;
  embedded: Set<string>;
}

export function projectAndCleanExportRow(
  name: string,
  row: Record<string, unknown>,
  ctx: ExportRowProjectionContext,
): unknown {
  if (name === 'apiSpend') {
    row.meta = spendMeta(String(row.meta));
  } else if (name === 'ownerIssueState' && typeof row.tab_seen_json === 'string') {
    row.tab_seen_json = JSON.stringify(parseTabSeenJson(row.tab_seen_json));
  } else if (name === 'messages') {
    if (row.unpinned === 1) row.systemPin = false;
    delete row.unpinned;
    for (const optStrKey of ['topicSource', 'pinnedBy', 'unpinnedBy', 'unpinReason', 'supersededBy']) {
      if (typeof row[optStrKey] !== 'string') delete row[optStrKey];
    }
    for (const optTsKey of ['pinnedAt', 'unpinnedAt', 'validAt', 'invalidAt', 'supersededAt']) {
      const val = row[optTsKey];
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) delete row[optTsKey];
    }
    if (typeof row.sources_json === 'string') {
      const parsedSources = safeParseJson(row.sources_json);
      if (Array.isArray(parsedSources)) {
        const cleanedSources: string[] = [];
        for (const entry of parsedSources) {
          if (typeof entry === 'string') cleanedSources.push(clean(entry));
        }
        if (cleanedSources.length > 0) row.sources = cleanedSources;
      }
    }
    delete row.sources_json;
    if (ctx.includeAttachments) {
      // Store the same final answer shown by /rounds. Only its display text
      // goes through the normal redaction path, never the trace or raw meta.
      if (typeof row.worker_meta === 'string') {
        const meta = parseJsonObject(row.worker_meta);
        const message = row as unknown as WorkerReplyRow;
        const direct =
          meta.directReply === true ||
          (typeof message.actor_id === 'string' &&
            typeof message.turn_id === 'string' &&
            ctx.directTurns.has(`${message.actor_id}\0${message.turn_id}`));
        const reply = direct ? workerReply(ctx.replyContext, message, meta) : null;
        row.directReply = !!reply;
        if (reply && reply.text !== row.summary) row.content = reply.text;
      }
      delete row.worker_meta;
      delete row.trace_id;
    }
  } else if (name === 'issues') {
    const meta = parseJsonObject(String(row.meta));
    delete row.meta;
    row.result = typeof meta.result === 'string' ? meta.result : null;
    for (const key of ['stage', 'reason', 'deferReason', 'specState', 'decidedBy', 'note']) {
      if (typeof meta[key] === 'string') row[key] = meta[key];
    }
    for (const key of ['bodyUpdatedAt', 'validAt', 'invalidAt', 'cancelledAt', 'closedAt']) {
      const val = meta[key];
      if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) row[key] = val;
    }
    const revisit = meta.revisitAt;
    if (revisit && typeof revisit === 'object') {
      // Nested strings do not pass through the top-level redaction loop.
      const { at, reason } = revisit as Record<string, unknown>;
      if (typeof at === 'string' || Number.isSafeInteger(at)) {
        row.revisitAt = {
          at: typeof at === 'string' ? clean(at) : at,
          reason: typeof reason === 'string' ? clean(reason) : undefined,
        };
      }
    } else if (typeof revisit === 'string' || Number.isSafeInteger(revisit)) row.revisitAt = revisit;
  }

  const raw = row.payload ?? row.upload_meta;
  const payload = typeof raw === 'string' ? safeParseJson(raw) : undefined;
  if ('payload' in row) {
    row.text = extractFeedText(payload);
    const message = payload as Record<string, unknown> | undefined;
    for (const key of ['about', 'replyTo', 'status', 'turnId', 'signal', 'requestRef']) {
      const value = message?.[key];
      if (typeof value === 'string') row[key] = value;
    }
    if (message?.needsReply === true || message?.needsReply === 1) row.needsReply = true;
    if (ctx.includeAttachments && message) {
      // Only actual body posts count as parent reports. Text-only
      // delegate fallback deliveries must remain distinct.
      if (row.kind === 'message' && row.target_actor_id !== 'user' && typeof message.body === 'string') row.hasBody = true;
      if (typeof message.issueId === 'string') row.issueId = message.issueId;
      if (message.cc === true || message.cc === 1) row.cc = true;
      const schedule = message._schedule as Record<string, unknown> | undefined;
      if (message.cancelled === true || message.cancelled === 1 ||
        schedule?.cancelled === true || schedule?.cancelled === 1) row.cancelled = true;
      if (schedule && !row.cancelled && !schedule.rearmed && row.drained_at == null &&
          row.delivered_at == null && Number(row.deliver_at) > Number(row.created_at)) {
        row._schedule = portableSchedule(schedule);
      }
    }
    delete row.payload;
  }
  delete row.upload_meta;

  if (ctx.includeAttachments) remapBackupReportPaths(name, row, ctx.renamed, ctx.matches);
  const deliverablesFilePath =
    name === 'deliverables' && typeof row.file_path === 'string' && isRelativeDeliverablePath(row.file_path)
      ? row.file_path
      : null;
  const deliverablesFileName = deliverablesFilePath
    ? path.posix.basename(deliverablesFilePath.replaceAll('\\', '/'))
    : null;
  for (const [key, value] of Object.entries(row)) {
    if (typeof value !== 'string') continue;
    if (name === 'apiSpend' && key === 'meta') continue;
    const isDeliverableTextField = EMBEDDED_DELIVERABLE_FIELDS.has(key);
    if (ctx.includeAttachments && isDeliverableTextField) {
      for (const match of value.matchAll(EMBEDDED_DELIVERABLE_RE)) {
        const file = match[1]!.trim().replaceAll('\\', '/');
        if (isRelativeDeliverablePath(file) && !ctx.selected.has(file) && !ctx.renamedPaths.has(file)) ctx.embedded.add(file);
      }
    }
    if (
      name === 'deliverables' &&
      ((key === 'file_path' && value === deliverablesFilePath) || (key === 'file_name' && value === deliverablesFileName))
    ) {
      continue;
    }
    row[key] = clean(value, isDeliverableTextField);
  }
  return payload;
}

import { parseActorWorkspaceBindingJson } from '../../platform/src/index.ts';
import { parseJsonObject } from './db.ts';
import type {
  ActorRecord,
  InboxRecord,
  IssueRecord,
  MessageMetaRecord,
  TraceIndexRecord,
  ViewEntryRecord,
} from './types.ts';

export interface ActorRow {
  id: string;
  kind: 'root' | 'worker';
  name: string;
  parent_id: string | null;
  project_id: string | null;
  status: string;
  status_line?: string | null;
  model: string | null;
  work_dir: string | null;
  budget_cents: number;
  spent_cents: number;
  updated_at: number;
  issue_id?: string | null;
  workspace_json?: string | null;
  context_generation?: number | null;
}

export interface InboxRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  read_urgency: string;
  deliver_at: number;
  dedup_key: string | null;
  drained_at: number | null;
  created_at: number;
}

export interface MessageRow {
  id: string;
  actor_id: string;
  turn_id: string | null;
  role: string;
  kind: string;
  summary: string;
  trace_id: string | null;
  token_count: number;
  cost_cents: number;
  created_at: number;
  meta: string;
}

export interface ViewEntryRow {
  id: number;
  actor_id: string;
  entry_id: string;
  entry_kind: string;
  position: number;
  active: number;
  token_count: number;
  trace_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface TraceRow {
  id: string;
  sha256: string;
  bytes: number;
  compressed_bytes: number;
  codec: string;
  created_at: number;
  expires_at: number | null;
  pinned: number;
}

export interface IssueRow {
  id: string;
  num: number;
  title: string;
  body: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  parent_id: string | null;
  created_at: number;
  updated_at: number;
  meta: string;
}

export function mapActorRow(row: ActorRow): ActorRecord {
  const workspace = parseActorWorkspaceBindingJson(row.workspace_json);
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    parentId: row.parent_id,
    projectId: row.project_id,
    status: row.status,
    ...(row.status_line !== undefined ? { statusLine: row.status_line } : {}),
    model: row.model,
    workDir: row.work_dir,
    budgetCents: Number(row.budget_cents),
    spentCents: Number(row.spent_cents),
    ...(row.issue_id !== undefined ? { issueId: row.issue_id } : {}),
    ...(workspace !== null ? { workspace } : {}),
    ...(workspace?.kind === 'worktree' && row.workspace_json?.includes('"detachedHead"') &&
        JSON.parse(row.workspace_json).detachedHead ? { detachedWorkspaceJson: row.workspace_json } : {}),
    ...(Number(row.context_generation) > 0
      ? { contextGeneration: Number(row.context_generation) }
      : {}),
    updatedAt: Number(row.updated_at),
  };
}

export function mapInboxRow(r: InboxRow): InboxRecord {
  return {
    seq: Number(r.seq),
    targetActorId: r.target_actor_id,
    senderId: r.sender_id,
    kind: r.kind,
    refId: r.ref_id,
    payload: parseJsonObject(r.payload),
    readUrgency: r.read_urgency,
    deliverAt: Number(r.deliver_at),
    dedupKey: r.dedup_key,
    drainedAt: r.drained_at === null ? null : Number(r.drained_at),
    createdAt: Number(r.created_at),
  };
}

export function mapMessageRow(row: MessageRow): MessageMetaRecord {
  return {
    id: row.id,
    actorId: row.actor_id,
    turnId: row.turn_id,
    role: row.role,
    kind: row.kind,
    summary: row.summary,
    traceId: row.trace_id,
    tokenCount: Number(row.token_count),
    costCents: Number(row.cost_cents),
    createdAt: Number(row.created_at),
    meta: parseJsonObject(row.meta),
  };
}

export function mapViewEntryRow(r: ViewEntryRow): ViewEntryRecord {
  return {
    id: Number(r.id),
    actorId: r.actor_id,
    entryId: r.entry_id,
    entryKind: r.entry_kind,
    position: Number(r.position),
    active: Number(r.active) === 1,
    tokenCount: Number(r.token_count),
    traceId: r.trace_id,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export function mapTraceRow(row: TraceRow): TraceIndexRecord {
  return {
    id: row.id,
    sha256: row.sha256,
    bytes: Number(row.bytes),
    compressedBytes: Number(row.compressed_bytes),
    codec: row.codec,
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    pinned: Number(row.pinned) === 1,
  };
}

export function mapIssueRow(row: IssueRow): IssueRecord {
  return {
    id: row.id,
    num: Number(row.num),
    title: row.title,
    body: row.body,
    status: row.status,
    priority: Number(row.priority),
    assigneeId: row.assignee_id,
    parentId: row.parent_id,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    meta: parseJsonObject(row.meta),
  };
}

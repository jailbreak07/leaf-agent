import type { DatabaseSync } from 'node:sqlite';
import { formatInboxBody, inboxUploadRefs } from '../../platform/src/inbox-attachments.ts';
import { extractInboxPayloadText } from '../../platform/src/index.ts';
import { isOwnerInboxMessage } from '../../platform/src/owner-inbox.ts';
import type { EmbedResolver, EmbedTargetContent } from './embed.ts';
import { parseJsonObject } from './json.ts';
import { parseAndNormalizePinScope } from './pinned-notes.ts';
import { resolveCatEntry } from './queries.ts';
import type { ReadOnlyLocalStore } from './read-only-store.ts';
import type { InboxRecord } from './types.ts';

type Payload = Record<string, unknown>;
type Store = ReadOnlyLocalStore | { db: DatabaseSync; tracesDir?: string };

export function inboxReplayPayload(meta?: Payload | null, fallback?: Payload): Payload {
  const nested = meta?.inboxPayloadMeta;
  const payload = nested && typeof nested === 'object' && !Array.isArray(nested) ? nested as Payload : {};
  const merged = { ...fallback, ...payload, ...meta };
  for (const key of ['attachments', 'images', 'files']) {
    const lists = [meta?.[key], payload[key], fallback?.[key]].filter(Array.isArray);
    if (lists.length) merged[key] = lists.flat();
  }
  return merged;
}

export function readInboxReference(db: DatabaseSync, seq: number, targetId?: string) {
  const row = db.prepare(`SELECT target_actor_id, sender_id, kind, payload, ref_id, created_at, deliver_at
    FROM inbox WHERE seq = ? AND (? IS NULL OR target_actor_id = ?)`).get(seq, targetId ?? null, targetId ?? null);
  if (!row) return undefined;
  return {
    targetActorId: String(row.target_actor_id),
    senderId: String(row.sender_id),
    kind: String(row.kind),
    refId: typeof row.ref_id === 'string' ? row.ref_id : null,
    createdAt: Number(row.created_at),
    deliverAt: Number(row.deliver_at),
    payload: parseJsonObject(String(row.payload)),
  };
}

interface EmbedOptions {
  viewerActorId: string;
  env?: NodeJS.ProcessEnv;
  source?: Pick<InboxRecord, 'senderId' | 'kind' | 'payload'>;
}

interface MaterializedMessage {
  id: string;
  actorId: string;
  kind: string;
  summary: string;
  traceId: string | null;
  meta: Payload;
}

function readMaterializedMessage(store: Store, id: string): MaterializedMessage | undefined {
  if ('messages' in store) return store.messages.get(id);
  const row = store.db.prepare(
    `SELECT id, actor_id, kind, summary, trace_id, meta FROM messages_meta WHERE id = ? LIMIT 1`,
  ).get(id) as {
    id: string; actor_id: string; kind: string; summary: string; trace_id: string | null; meta: string;
  } | undefined;
  if (!row) return undefined;
  return {
    id: row.id,
    actorId: row.actor_id,
    kind: row.kind,
    summary: row.summary,
    traceId: row.trace_id,
    meta: parseJsonObject(row.meta),
  };
}

function findMaterializedInboxTarget(store: Store, seq: number): string | undefined {
  const rows = store.db.prepare(
    `SELECT actor_id FROM messages_meta WHERE id LIKE ? ORDER BY rowid ASC LIMIT 2`,
  ).all(`inbox:%:${seq}`) as Array<{ actor_id: string }>;
  const actors = [...new Set(rows.map(row => row.actor_id).filter(Boolean))];
  return actors.length === 1 ? actors[0] : undefined;
}

function privateActorScopeTargets(rawScope: unknown): string[] {
  if (typeof rawScope !== 'string' || !rawScope.trim()) return [];
  try {
    const parsed = parseAndNormalizePinScope(rawScope);
    // A role/global matcher makes the pin intentionally broader than one actor.
    // Only the exact actor:<id> form is treated as a private embed target here.
    if (parsed.hasWildcard) return [];
    const targets: string[] = [];
    const collect = (token: unknown) => {
      if (typeof token === 'string' && token.startsWith('actor:')) targets.push(token.slice('actor:'.length));
    };
    if (parsed.kind === 'string') collect(parsed.token);
    for (const item of parsed.rules ?? []) {
      if (typeof item === 'string') collect(item);
      else for (const token of item.include ?? []) collect(token);
    }
    return [...new Set(targets.filter(Boolean))];
  } catch {
    return [];
  }
}

function canReadPrivatePinnedNote(store: Store, msg: MaterializedMessage | undefined, opts: EmbedOptions): boolean {
  if (!msg || msg.kind !== 'note' || msg.meta.systemPin !== true) return true;
  const targets = privateActorScopeTargets(msg.meta.scope);
  if (targets.length === 0) return true;
  const viewer = opts.viewerActorId.trim();
  if (!viewer) return false;
  const actor = viewer === 'root'
    ? { kind: 'root', parentId: null }
    : 'actors' in store
      ? store.actors.get(viewer)
      : store.db.prepare('SELECT kind, parent_id AS parentId FROM actors WHERE id = ?').get(viewer) as
        { kind: string; parentId: string | null } | undefined;
  if (actor?.kind === 'root' || targets.includes(viewer)) return true;
  // A child may receive a parent-owned private pin only when the parent explicitly
  // delivered the source in this message. This grant is scoped to the current embed.
  if (actor?.kind === 'worker' && actor.parentId && targets.includes(actor.parentId) && canReadInbox(store, actor.parentId, opts)) return true;
  return false;
}

// Automatic expansion is narrower than interactive workspace search. A worker
// may expand its own inbox. Only a direct assignment or follow-up may also
// carry the actual coordinator's references. Never inherit that grant on replay.
function canReadInbox(store: Store, target: string, { viewerActorId, source }: EmbedOptions): boolean {
  if (!viewerActorId) return false;
  if (viewerActorId === target) return true;
  const actor = 'actors' in store
    ? store.actors.get(viewerActorId)
    : store.db.prepare('SELECT kind, parent_id AS parentId FROM actors WHERE id = ?').get(viewerActorId);
  if (actor?.kind === 'root') return true;
  if (actor?.kind !== 'worker' || !source || source.senderId !== actor.parentId || target !== actor.parentId ||
      source.payload.cc === true || source.payload.external === true ||
      !['delegate', 'goal', 'message', 'issue_say', 'remote_turn', 'task'].includes(source.kind)) return false;
  return store.db.prepare('SELECT kind FROM actors WHERE id = ?').get(target)?.kind === 'root';
}

function resolveInbox(store: Store, match: RegExpExecArray, opts: EmbedOptions): EmbedTargetContent | undefined {
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(seq) || seq <= 0) return;
  const explicit = match[1];
  const inboxTarget = store.db.prepare('SELECT target_actor_id FROM inbox WHERE seq = ?').get(seq)?.target_actor_id;
  const target = explicit ?? inboxTarget ?? findMaterializedInboxTarget(store, seq);
  if (typeof target !== 'string' || !canReadInbox(store, target, opts)) return;
  const id = `inbox:${target}:${seq}`;
  const row = readInboxReference(store.db, seq, target);
  const msg = readMaterializedMessage(store, id);
  if (msg && msg.actorId !== target) return;
  if (!row && !msg) return;
  const meta = msg?.meta;
  const payload = inboxReplayPayload(meta, row?.payload);
  const senderId = row?.senderId ?? String(meta?.senderId ?? '');
  const kind = row?.kind ?? String(meta?.inboxKind ?? '');
  const trusted = !payload.cc && !payload.external && !payload.dream && kind !== 'issue.revisit' &&
    (isOwnerInboxMessage({ senderId, kind }) || ['kernel', 'system', 'harness'].includes(senderId));
  const body = msg && 'messages' in store
    ? store.messages.readBody(id)
    : msg
      ? resolveCatEntry(store.db, store.tracesDir ?? '', id, undefined, { viewerActorId: opts.viewerActorId })
      : undefined;
  let text = body
    ? 'corrupt' in body
      ? (!body.expired && !body.corrupt ? body.text : '')
      : (body.found && !body.expired ? body.content : '')
    : '';
  if (!text && row) text = extractInboxPayloadText(row.payload);
  if ('messages' in store) {
    text = formatInboxBody(payload, text, { dbPath: store.dbPath, env: opts.env });
  } else {
    // Remote CAS materializes portable URLs on the node, never dispatch host paths.
    const urls = Object.values(inboxUploadRefs(payload)).flat().map(item => item.url);
    text = [text, ...new Set(urls.filter(url => !text.includes(url)))].join('\n');
  }
  return { id, kind: 'user', text, trusted };
}

/** Read from the runner's batch cache or the gateway's existing SQLite connection. */
export function createStoreEmbedResolver(
  store: Store,
  opts: EmbedOptions = { viewerActorId: '' },
): EmbedResolver {
  return {
    resolve(id) {
      const inbox = /^inbox:(?:(.+):)?(\d+)$/i.exec(id);
      if (inbox) return resolveInbox(store, inbox, opts);
      const materialized = readMaterializedMessage(store, id);
      if (!canReadPrivatePinnedNote(store, materialized, opts)) return;
      if (!('messages' in store)) {
        const hit = resolveCatEntry(store.db, store.tracesDir ?? '', id, undefined, {
          viewerActorId: opts.viewerActorId,
        });
        if (!hit) return;
        const kind = store.db.prepare('SELECT kind FROM messages_meta WHERE id = ?').get(hit.id)?.kind;
        return { id, kind: String(kind ?? (/^tool\d+$/.test(id) ? 'tool' : 'note')), text: hit.content, expired: hit.expired };
      }
      const msg = materialized;
      const body = msg ? store.messages.readBody(id) : store.traces.readBody(id);
      if (!msg && body.corrupt && !body.expired) return;
      return {
        id,
        kind: msg?.kind ?? (body.expired || /^tool\d+$/.test(id) ? 'tool' : 'note'),
        text: body.text,
        expired: body.expired,
      };
    },
  };
}

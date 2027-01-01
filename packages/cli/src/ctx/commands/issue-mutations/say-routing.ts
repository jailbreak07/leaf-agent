import { hasTableColumn, parseParticipants } from '../../../../../store/src/index.ts';
import {
  withReadOnlyDbOrProxy,
  type CtxEnv,
  type withReadOnlyDb,
} from '../../env.ts';

const TERMINAL_ACTOR_STATUSES = new Set(['exited', 'closed', 'killed']);

type ReadOnlyDbHandle = Parameters<Parameters<typeof withReadOnlyDb>[1]>[0];

export type ResolvedTarget = {
  canonicalId: string;
  status: string | null;
  found: boolean;
};

type SayIssueRow = {
  owner_exposed_at: number | null;
  assignee_id: string | null;
  lead_actor_id?: string | null;
  created_by: string | null;
  participants: string;
};

type ExistingSayDelivery = {
  seq: number;
  targetActorId: string;
  text: string | undefined;
  hasHandoff: boolean;
  handoffTo: string | null;
  addedParticipants: boolean;
  needsReply: boolean;
};

type IdempotencyInboxRow = {
  seq: number;
  target_actor_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
};

type ProxyActorRow = {
  id: string;
  kind: string;
  name: string;
  parentId: string | null;
  status: string;
};

export interface SayRoutingInput {
  ctxEnv: CtxEnv;
  id: string;
  text: string;
  trimmedTo?: string;
  rawHandoffTo?: string;
  handoffClear: boolean;
  rawHandoff?: string;
  ccList: string[];
  explicitNeedsReply: boolean;
  idempotencyKey?: string;
}

export interface SayRoutingPlan {
  participantsChanged: boolean;
  callerCanonicalId: string;
  rootCanonicalId: string;
  resolvedTo?: ResolvedTarget;
  resolvedHandoff?: ResolvedTarget;
  explicitTargets: Set<string>;
  implicitTargets: Set<string>;
  storedText?: string;
}

function throwCode(code: string, msg: string): never {
  const err = new Error(msg) as Error & { code?: string };
  err.code = code;
  throw err;
}

function parseExistingSayDelivery(r: { seq: number; target_actor_id: string; payload: string }): ExistingSayDelivery {
  let p: Record<string, unknown> = {};
  try {
    const parsedPayload = JSON.parse(r.payload) as unknown;
    if (parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)) {
      p = parsedPayload as Record<string, unknown>;
    }
  } catch {
    // fallback to empty object
  }
  const storedText =
    typeof p.text === 'string'
      ? p.text
      : typeof p.body === 'string'
        ? p.body
        : undefined;
  const hasHandoff = Object.prototype.hasOwnProperty.call(p, 'handoffTo') && p.handoffTo !== undefined;
  const handoffTo = hasHandoff
    ? typeof p.handoffTo === 'string'
      ? p.handoffTo.trim() || null
      : null
    : null;
  return {
    seq: Number(r.seq),
    targetActorId: r.target_actor_id,
    text: storedText,
    hasHandoff,
    handoffTo,
    addedParticipants: p.addedParticipants === true,
    needsReply: p.needsReply === true || p.needs_reply === true,
  };
}

function parseValidatedIdempotencyDeliveries(
  rows: readonly IdempotencyInboxRow[],
  idempotencyKey: string,
  issueId: string,
): ExistingSayDelivery[] {
  for (const r of rows) {
    if (r.kind !== 'issue_say') {
      throwCode(
        'CONFLICT',
        `CONFLICT: Idempotency key "${idempotencyKey}" already used for inbox kind "${r.kind}", cannot reuse on "ctx issue say"`,
      );
    }
    if (r.ref_id !== issueId) {
      throwCode(
        'CONFLICT',
        `CONFLICT: Idempotency key "${idempotencyKey}" already used on issue ${r.ref_id ?? 'none'}, cannot reuse on ${issueId}`,
      );
    }
  }
  return rows.map(parseExistingSayDelivery);
}

function resolveTargetInDb(
  db: ReadOnlyDbHandle,
  actorId: string,
  raw: string,
  depth = 0,
): ResolvedTarget {
  const t = raw.trim();
  if (!t) return { canonicalId: '', status: null, found: false };
  if (t === 'user') return { canonicalId: 'user', status: 'idle', found: true };
  if (t.toLowerCase() === 'parent' && depth < 4) {
    let caller = db.prepare(`SELECT kind, parent_id FROM actors WHERE id = ? LIMIT 1`).get(actorId) as { kind: string; parent_id: string | null } | undefined;
    if (!caller && actorId === 'root') {
      caller = db.prepare(`SELECT kind, parent_id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`).get() as { kind: string; parent_id: string | null } | undefined;
    }
    if (caller?.kind === 'root' && !caller.parent_id) throw new Error(`Cannot resolve parent: actor "${actorId}" has no parent`);
    return resolveTargetInDb(db, actorId, caller?.parent_id?.trim() || 'root', depth + 1);
  }
  const byId = db.prepare(`SELECT id, status FROM actors WHERE id = ? LIMIT 1`).get(t) as { id: string; status: string } | undefined;
  if (byId) return { canonicalId: byId.id, status: byId.status, found: true };
  if (t === 'root') {
    const rootRow = db.prepare(`SELECT id, status FROM actors WHERE kind = 'root' ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get() as { id: string; status: string } | undefined;
    return rootRow ? { canonicalId: rootRow.id, status: rootRow.status, found: true } : { canonicalId: 'root', status: null, found: false };
  }
  return { canonicalId: t, status: null, found: false };
}

function resolveTargetInActors(
  actors: readonly ProxyActorRow[],
  actorId: string,
  raw: string,
  depth = 0,
): ResolvedTarget {
  const t = raw.trim();
  if (!t) return { canonicalId: '', status: null, found: false };
  if (t === 'user') return { canonicalId: 'user', status: 'idle', found: true };
  if (t.toLowerCase() === 'parent' && depth < 4) {
    let caller = actors.find((a) => a.id === actorId);
    if (!caller && actorId === 'root') caller = actors.find((a) => a.kind === 'root');
    if (caller?.kind === 'root' && !caller.parentId) {
      throw new Error(`Cannot resolve parent: actor "${actorId}" has no parent`);
    }
    return resolveTargetInActors(actors, actorId, caller?.parentId?.trim() || 'root', depth + 1);
  }
  const byId = actors.find((a) => a.id === t);
  if (byId) return { canonicalId: byId.id, status: byId.status, found: true };
  if (t === 'root') {
    const rootRow = actors.find((a) => a.kind === 'root');
    return rootRow ? { canonicalId: rootRow.id, status: rootRow.status, found: true } : { canonicalId: 'root', status: null, found: false };
  }
  return { canonicalId: t, status: null, found: false };
}

function resolveSayRecipients(
  input: SayRoutingInput,
  row: SayIssueRow,
  resolve: (raw: string) => ResolvedTarget,
  existingDeliveries: ExistingSayDelivery[],
): SayRoutingPlan {
  const { ctxEnv, id, text, trimmedTo, rawHandoffTo, handoffClear, rawHandoff, ccList, explicitNeedsReply, idempotencyKey } = input;
  const callerId = resolve(ctxEnv.actorId).canonicalId || ctxEnv.actorId;
  const rootId = resolve('root').canonicalId || 'root';
  const rTo = trimmedTo ? resolve(trimmedTo) : undefined;
  const rHandoff = rawHandoff ? resolve(rawHandoff) : undefined;
  if (rHandoff && !rHandoff.found && rHandoff.canonicalId !== 'root') {
    throwCode('ACTOR_NOT_FOUND', `ACTOR_NOT_FOUND: Handoff target actor not found: ${rawHandoff}`);
  }
  const desiredHasHandoff = rawHandoffTo !== undefined;
  const desiredHandoffTo: string | null = handoffClear ? null : (rHandoff?.canonicalId ?? null);
  const desiredNeedsReply = explicitNeedsReply;
  const existingTargetSet = new Set(existingDeliveries.map((d) => d.targetActorId));
  if (existingDeliveries.length > 0) {
    const first = existingDeliveries[0]!;
    if (first.hasHandoff !== desiredHasHandoff || (desiredHasHandoff && first.handoffTo !== desiredHandoffTo)) {
      throwCode(
        'CONFLICT',
        `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with ${first.hasHandoff ? `--handoff ${first.handoffTo ?? 'none'}` : 'no --handoff'}`,
      );
    }
    if (rTo && !existingTargetSet.has(rTo.canonicalId)) {
      throwCode(
        'CONFLICT',
        `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with different --to target`,
      );
    }
    if (first.text !== undefined && first.text !== text) {
      throwCode(
        'CONFLICT',
        `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with different message text`,
      );
    }
    const existingHadNeedsReply = existingDeliveries.some((d) => d.needsReply);
    if (existingHadNeedsReply !== desiredNeedsReply) {
      throwCode(
        'CONFLICT',
        `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with ${existingHadNeedsReply ? '--needs-reply' : 'no --needs-reply'}`,
      );
    }
  }
  if (rTo?.status && TERMINAL_ACTOR_STATUSES.has(rTo.status) && !existingTargetSet.has(rTo.canonicalId)) {
    throwCode('FAILED_PRECONDITION', `FAILED_PRECONDITION: Cannot target terminal actor ${trimmedTo} (id=${rTo.canonicalId}, status=${rTo.status})`);
  }
  if (rHandoff?.status && TERMINAL_ACTOR_STATUSES.has(rHandoff.status) && existingDeliveries.length === 0) {
    throwCode('FAILED_PRECONDITION', `FAILED_PRECONDITION: Cannot target terminal actor ${rawHandoff} (id=${rHandoff.canonicalId}, status=${rHandoff.status})`);
  }
  const exp = new Set<string>();
  const imp = new Set<string>();
  const existingParticipants = parseParticipants(row.participants);
  const mergedParticipants = Array.from(new Set([...existingParticipants, ...ccList]));
  // A lead's question has one primary recipient. The kernel writes the
  // passive coordinator receipt atomically with that delivery.
  if (!rTo && explicitNeedsReply && row.lead_actor_id === callerId) {
    exp.add('user');
  } else if (rTo) {
    exp.add(rTo.canonicalId);
  } else {
    if (rHandoff && rHandoff.canonicalId !== callerId) exp.add(rHandoff.canonicalId);
    if (existingDeliveries.length > 0) {
      for (const d of existingDeliveries) {
        if (!exp.has(d.targetActorId)) imp.add(d.targetActorId);
      }
    } else {
      const implicitCandidates = [
        row.assignee_id,
        row.created_by,
        ...mergedParticipants,
      ];
      for (const c of implicitCandidates) {
        if (typeof c !== 'string' || !c.trim()) continue;
        const resolved = resolve(c);
        if (resolved.canonicalId && resolved.canonicalId !== callerId && !exp.has(resolved.canonicalId) && !(resolved.status && TERMINAL_ACTOR_STATUSES.has(resolved.status))) {
          imp.add(resolved.canonicalId);
        }
      }
    }
  }
  if (explicitNeedsReply && callerId !== 'user') {
    imp.delete('user');
    exp.add('user');
  }
  if (!rTo && exp.size === 0 && imp.size === 0) {
    const assigneeRes = row.assignee_id?.trim()
      ? resolve(row.assignee_id)
      : undefined;
    imp.add(assigneeRes?.canonicalId && !(assigneeRes.status && TERMINAL_ACTOR_STATUSES.has(assigneeRes.status)) ? assigneeRes.canonicalId : rootId);
  }
  if (existingDeliveries.length > 0 && rTo) {
    for (const priorTarget of existingTargetSet) {
      if (!exp.has(priorTarget) && !imp.has(priorTarget)) {
        throwCode(
          'CONFLICT',
          `CONFLICT: Idempotency key "${idempotencyKey}" already used on ${id} with different target set`,
        );
      }
    }
  }
  if (rTo?.canonicalId === 'user' && row.owner_exposed_at == null && row.created_by !== 'user' &&
      !desiredNeedsReply && !text.includes('deliverables/')) {
    process.stderr.write('提示：该工单此前未对用户公开；纯内部结单请直接用 ctx issue close，无需发 --to user。\n');
  }
  const rawParticipantsChanged = mergedParticipants.length !== existingParticipants.length;
  return {
    participantsChanged:
      existingDeliveries.length > 0
        ? existingDeliveries[0]!.addedParticipants && rawParticipantsChanged
        : rawParticipantsChanged,
    callerCanonicalId: callerId,
    rootCanonicalId: rootId,
    resolvedTo: rTo,
    resolvedHandoff: rHandoff,
    explicitTargets: exp,
    implicitTargets: imp,
    storedText: existingDeliveries[0]?.text,
  };
}

export async function loadSayRoutingPlan(input: SayRoutingInput): Promise<SayRoutingPlan> {
  const { ctxEnv, id, idempotencyKey } = input;
  return withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const lead = hasTableColumn(db, 'issues', 'lead_actor_id') ? ', lead_actor_id' : '';
      const row = db.prepare(`SELECT id, assignee_id, created_by, participants, owner_exposed_at${lead} FROM issues WHERE id = ?`).get(id) as SayIssueRow | undefined;
      if (!row) throw new Error(`Issue not found: ${id}`);
      const resolve = (raw: string) => resolveTargetInDb(db, ctxEnv.actorId, raw);
      const callerId = resolve(ctxEnv.actorId).canonicalId || ctxEnv.actorId;
      const rootId = resolve('root').canonicalId || 'root';
      let existingDeliveries: ExistingSayDelivery[] = [];
      if (idempotencyKey) {
        const allKeyRows = db
          .prepare(
            `SELECT seq, target_actor_id, kind, ref_id, payload
             FROM inbox
             WHERE dedup_key = ?
               AND (sender_id = ? OR (? = 1 AND sender_id = 'root'))
             ORDER BY seq ASC`,
          )
          .all(`cmid:${idempotencyKey}`, callerId, callerId === rootId ? 1 : 0) as IdempotencyInboxRow[];
        existingDeliveries = parseValidatedIdempotencyDeliveries(allKeyRows, idempotencyKey, id);
      }
      return resolveSayRecipients(input, row, resolve, existingDeliveries);
    },
    async (client) => {
      const [detail, listed] = await Promise.all([
        client.request<Omit<SayIssueRow, 'participants'> & { participants: string[] } | null>({
          op: 'issue.show', issueId: id, commentsLimit: 1,
        }),
        client.request<{ actors: ProxyActorRow[] }>({ op: 'actor.list' }),
      ]);
      if (!detail) throw new Error(`Issue not found: ${id}`);
      const actors = listed.actors ?? [];
      const resolveInActors = (raw: string) => resolveTargetInActors(actors, ctxEnv.actorId, raw);
      const callerId = resolveInActors(ctxEnv.actorId).canonicalId || ctxEnv.actorId;
      let existingDeliveries: ExistingSayDelivery[] = [];
      if (idempotencyKey) {
        const listedInbox = await client.request<Array<IdempotencyInboxRow & { dedup_key: string | null }>>({
          op: 'inbox.list',
          mode: 'history',
          fromActor: callerId,
          showAll: true,
          limit: 2000,
        });
        const matchingKeyRows = (listedInbox ?? [])
          .filter((r) => r.dedup_key === `cmid:${idempotencyKey}`)
          .sort((a, b) => Number(a.seq) - Number(b.seq));
        existingDeliveries = parseValidatedIdempotencyDeliveries(matchingKeyRows, idempotencyKey, id);
      }
      const row: SayIssueRow = {
        assignee_id: detail.assignee_id,
        lead_actor_id: detail.lead_actor_id,
        created_by: detail.created_by,
        owner_exposed_at: detail.owner_exposed_at,
        participants: JSON.stringify(Array.isArray(detail.participants) ? detail.participants : []),
      };
      return resolveSayRecipients(input, row, resolveInActors, existingDeliveries);
    },
  );
}

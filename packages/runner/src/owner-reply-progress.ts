import type { InboxPostInput, WaitRegisterInput } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/turn-target/model-specs.ts';
import { isIdempotentInboxDedup } from '../../store/src/owner-inbox.ts';
import { groupOwnerThreads } from './boundary-client.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from './store-ro.ts';
import { normalizeIssueRefId, ownerReplyThread, unansweredOwnerThreads } from './turn-retry-policy/turn-outcome.ts';

const LIVE_DISPATCH_ACTOR_STATUSES = new Set(['idle', 'running', 'waiting']);
const ASYNC_DISPATCH_KINDS = new Set(['delegate', 'message', 'issue_say']);

/**
 * API posts are written in order in the same boundary as the fallback.
 * Use the kernel's dedup queries before counting any of them. A replay
 * contributes only its original row (if sent during this turn), with the
 * original seq and thread. A replacement removes only superseded rows.
 */
function effectiveDeliveries(
  store: ReadOnlyLocalStore, actorId: string, sent: readonly InboxRecord[], outbound: readonly InboxPostInput[],
) {
  const superseded = new Set<number>();
  const keyed = new Map<string, InboxPostInput>();
  const pending: InboxPostInput[] = [];
  for (const post of outbound) {
    const payload = post.payload as Record<string, unknown> | undefined;
    const payloadId = typeof payload?.clientMutationId === 'string' ? payload.clientMutationId.trim() : '';
    const mutation = payloadId || post.clientMutationId?.trim();
    const key = post.dedupKey?.trim() || (mutation ? `cmid:${mutation}` : null);
    if (post.targetActorId.trim() !== 'user' || !key) {
      pending.push(post);
      continue;
    }
    const ref = post.refId?.trim();
    const refId = ref && /^I\d+$/i.test(ref) ? ref.toUpperCase() : ref;
    const dedup = store.inbox.userPostDedup(actorId, key, post.kind, refId);
    if (dedup.idempotent) {
      if (dedup.priorSeq !== null || keyed.has(key)) continue;
    } else {
      for (const seq of dedup.replaced) superseded.add(seq);
    }
    keyed.set(key, post);
  }
  return {
    superseded,
    sent: sent.filter(row => !superseded.has(row.seq) &&
      (row.kind.trim().toLowerCase() !== 'issue.closed' || store.inbox.isCloseNotification(row))),
    outbound: [...pending, ...keyed.values()],
  };
}

// Only defer the guard. A handoff is not a reply or an acknowledgement
// for a retry. Prefer an explicit issue over main chat in a mixed batch.
function deferredOwnerThreads(
  store: ReadOnlyLocalStore, actor: Pick<ActorRecord, 'id' | 'kind'>, threads: Map<string | null, InboxRecord[]>,
  sent: readonly InboxRecord[], outbound: readonly InboxPostInput[] = [], pendingWaits: readonly WaitRegisterInput[] = [],
) {
  const actorId = actor.id;
  // A worker with a literal 'root' parent is a sibling of the lead.
  const parentAlias = actor.kind === 'root' ? 'root' : actorId;
  const now = Date.now();
  const deferred = new Set<string | null>();
  const defer = (rawIssue: string | null | undefined) => {
    const issue = normalizeIssueRefId(rawIssue);
    if (issue && threads.has(issue)) deferred.add(issue);
    else if (threads.has(null)) deferred.add(null);
    else if (!issue && threads.size === 1) deferred.add(threads.keys().next().value!);
  };
  // A newly dispatched or freshly messaged worker may still be idle until its first claim.
  // Check both committed `sent` rows (CLI / earlier API steps) and final-step `outbound` posts.
  for (const row of [...sent, ...outbound]) {
    if (row.readUrgency === 'next') continue;
    if (typeof row.deliverAt === 'number' && row.deliverAt > now) continue;
    const payload = row.payload as Record<string, unknown> | undefined;
    if (payload?.cc || payload?.when || payload?._schedule || payload?.cancelled) continue;
    const kind = (row.kind ?? '').trim().toLowerCase();
    if (!ASYNC_DISPATCH_KINDS.has(kind)) continue;
    const targetId = row.targetActorId.trim();
    if (!targetId || targetId === 'user' || targetId === 'owner' || targetId === actorId ||
        targetId === 'root' || targetId === RELEASE_CANARY_ACTOR_ID) {
      continue;
    }
    const targetActor = store.actors.get(targetId);
    const isLiveWorker = Boolean(
      targetActor &&
      (targetActor.kind === 'worker') &&
      LIVE_DISPATCH_ACTOR_STATUSES.has(targetActor.status),
    );
    const isExplicitDelegate = kind === 'delegate' && typeof payload?.goal === 'string' && payload.goal.trim().length > 0;
    if (isLiveWorker || isExplicitDelegate) {
      defer(row.refId ?? targetActor?.issueId ?? null);
    }
  }
  // API post(end, waits) registers its waits in the same commit as the guard.
  for (const wait of pendingWaits) {
    if (wait.actorId !== actorId || wait.waitKind === 'owner') continue;
    if (wait.waitKind === 'until' && !(wait.untilAt && wait.untilAt > now)) continue;
    if (wait.waitKind === 'agent' && wait.targetId) {
      const attached = store.db.prepare('SELECT issue_id FROM actor_issues WHERE actor_id=?').all(wait.targetId);
      for (const binding of attached) defer(String(binding.issue_id));
      if (!attached.length) defer(store.actors.get(wait.targetId)?.issueId);
    } else defer(wait.targetId);
  }
  const work = store.db.prepare(`
    SELECT CASE WHEN w.wait_kind = 'issue' THEN w.target_id ELSE COALESCE(b.issue_id,a.issue_id) END AS issue_id
    FROM actor_waits w LEFT JOIN actors a ON w.wait_kind = 'agent' AND a.id = w.target_id
    LEFT JOIN actor_issues b ON b.actor_id=a.id
    WHERE w.actor_id = ? AND w.status = 'waiting' AND w.wait_kind != 'owner'
      AND (w.until_at IS NULL OR w.until_at > ?)
    UNION ALL
    SELECT COALESCE(i.ref_id,b.issue_id,a.issue_id) FROM actors a
    LEFT JOIN turn_attempt_inbox c ON c.actor_id=a.id AND c.status='running'
    LEFT JOIN inbox i ON i.seq=c.inbox_seq
    LEFT JOIN actor_issues b ON b.actor_id=a.id AND i.ref_id IS NULL
    WHERE a.parent_id IN (?, ?) AND a.kind = 'worker'
      AND a.status IN ('running', 'waiting') AND a.id != ?
      AND (i.seq IS NULL OR (i.read_urgency!='next' AND COALESCE(json_extract(i.payload,'$.cc'),0)=0))
    UNION ALL
    SELECT i.ref_id AS issue_id
    FROM inbox i JOIN actors a ON a.id = i.target_actor_id
    WHERE i.sender_id = ? AND i.ref_id IS NOT NULL AND i.drained_at IS NULL
      AND i.read_urgency != 'next' AND i.deliver_at <= ?
      AND LOWER(TRIM(i.kind)) IN ('delegate', 'message', 'issue_say')
      AND a.parent_id IN (?, ?) AND a.kind = 'worker'
      AND a.status IN ('idle', 'running', 'waiting') AND a.id != ?
  `).all(actorId, now, actorId, parentAlias, RELEASE_CANARY_ACTOR_ID,
    actorId, now, actorId, parentAlias, RELEASE_CANARY_ACTOR_ID);
  for (const row of work) defer(row.issue_id as string | null);
  return deferred;
}

/**
 * Account for the inputs actually observed by this attempt. Keep only seqs in
 * retry metadata. The inbox remains authoritative for sender and conversation.
 */
export function ownerReplyProgress(params: {
  store: ReadOnlyLocalStore;
  actor: Pick<ActorRecord, 'id' | 'kind'>;
  turnId: string;
  leaseEpoch?: number;
  startedAt: number;
  inputs: readonly InboxRecord[];
  retrySeqs?: readonly number[];
  sampledAfter?: ReadonlyMap<number, number>;
  sent: readonly InboxRecord[];
  outbound?: readonly InboxPostInput[];
  pendingWaits?: readonly WaitRegisterInput[];
  leadIssues?: ReadonlyMap<string, number>;
}) {
  const { store, actor, inputs, retrySeqs, leaseEpoch } = params;
  if (actor.kind !== 'root' && !params.leadIssues?.size) return undefined;
  const rows = new Map(inputs.map(row => [row.seq, row]));
  const answered = new Set<number>();
  const extra = new Set<number>();
  const priorKeyed = new Map<number, number[]>();
  if (retrySeqs?.length) {
    for (const state of store.inbox.retryReplyStates(actor.id, retrySeqs)) {
      for (const [seq, replies] of state.keyed ?? []) {
        priorKeyed.set(seq, replies);
        if (!rows.has(seq)) extra.add(seq);
      }
      for (const seq of state.answered) if (!priorKeyed.has(seq)) answered.add(seq);
      for (const seq of state.pending) if (!rows.has(seq)) extra.add(seq);
    }
  }
  const sampledAfter = new Map(params.sampledAfter);
  if (leaseEpoch !== undefined) {
    const taken = store.inbox.takenDuringTurn(actor.id, params.turnId, leaseEpoch, params.startedAt);
    for (const [seq, through] of taken) {
      if (!rows.has(seq) && !extra.has(seq) && !sampledAfter.has(seq)) sampledAfter.set(seq, through);
    }
  }
  for (const seq of sampledAfter.keys()) extra.add(seq);
  for (const row of store.inbox.getBySeqs(actor.id, [...extra], { includeDrained: true })) {
    // A retry may only carry already consumed inputs, never another live claim.
    if (row.drainedAt !== null || sampledAfter.has(row.seq)) rows.set(row.seq, row);
  }
  // Handoff notices keep the original author's immutable inbox address. Track
  // their new delivery seq locally so a retry cannot revive the former claim.
  if (rows.size) {
    const seqs = JSON.stringify([...rows.keys()]);
    const transferred = store.db.prepare(`SELECT input_seq,delivery_seq,issue_id,answered_seq FROM issue_reply_inputs
      WHERE input_seq IN (SELECT value FROM json_each(?)) OR delivery_seq IN (SELECT value FROM json_each(?))`)
      .all(seqs, seqs);
    for (const item of transferred) {
      const original = Number(item.input_seq);
      const delivery = Number(item.delivery_seq);
      if (original === delivery) continue;
      if (rows.has(original)) {
        rows.delete(original);
        answered.add(original);
      }
      const notice = rows.get(delivery);
      if (notice?.senderId === 'system' && notice.payload.issueHandoff && notice.refId === item.issue_id &&
          !notice.payload.cancelled && item.answered_seq === null) {
        rows.set(delivery, { ...notice, kind: 'issue_say', senderId: 'user' });
      }
    }
  }
  const ordered = [...rows.values()].sort((a, b) => a.seq - b.seq);
  const threads = groupOwnerThreads(ordered);
  if (actor.kind === 'worker') {
    for (const [issue, items] of threads) {
      if (!issue || !params.leadIssues?.has(issue)) threads.delete(issue);
      else {
        const direct = items.filter(row => row.kind === 'issue_say' && row.refId === issue &&
          row.targetActorId === actor.id && !row.payload.cancelled && row.payload.messageType !== 'system_recall_notice');
        if (direct.length) threads.set(issue, direct);
        else threads.delete(issue);
      }
    }
  }
  const direct = [...threads.values()].flat();
  const { superseded, ...deliveries } = effectiveDeliveries(store, actor.id, params.sent, params.outbound ?? []);
  // An unread keyed answer may disappear on a subsequent attempt. Keep its
  // exact links to sampled inputs so it cannot cover a later follow-up.
  const priorSeqs = [...priorKeyed.values()].flat();
  const surviving = new Set(store.inbox.getBySeqs('user', priorSeqs, { includeDrained: true })
    .filter(row => row.senderId === actor.id && !superseded.has(row.seq) && ownerReplyThread(row) !== undefined)
    .map(row => row.seq));
  const keyed = new Map<number, number[]>();
  const keyedReplies = new Map<string | null, number[]>();
  const stable: InboxRecord[] = [];
  for (const row of deliveries.sent) {
    if (!row.dedupKey || row.drainedAt !== null || isIdempotentInboxDedup(row.dedupKey, row.kind)) {
      stable.push(row);
      continue;
    }
    const thread = ownerReplyThread(row);
    if (thread === undefined) continue;
    const seqs = keyedReplies.get(thread) ?? [];
    seqs.push(row.seq);
    keyedReplies.set(thread, seqs);
  }
  const missing = unansweredOwnerThreads(
    direct.filter(row => !answered.has(row.seq)), [...stable, ...deliveries.outbound], sampledAfter,
  );
  for (const [thread, questions] of missing) {
    const unanswered = questions.filter(row => {
      const through = sampledAfter.get(row.seq) ?? row.seq;
      const replies = [
        ...(priorKeyed.get(row.seq) ?? []).filter(seq => surviving.has(seq)),
        ...(keyedReplies.get(thread) ?? []).filter(seq => seq > through),
      ];
      if (!replies.length) return true;
      keyed.set(row.seq, replies);
      return false;
    });
    if (unanswered.length) missing.set(thread, unanswered);
    else missing.delete(thread);
  }
  const pending = new Set([...missing.values()].flat().map(row => row.seq));
  for (const row of direct) if (!pending.has(row.seq)) answered.add(row.seq);
  return {
    ...deliveries,
    hasOwnerInput: direct.length > 0 || answered.size > 0,
    missing,
    deferredThreads: () => deferredOwnerThreads(
      store, actor, threads, deliveries.sent, deliveries.outbound, params.pendingWaits,
    ),
    // Still-live claims are reloaded by acquire. Only carry missing rows already
    // drained here, so splitting a retry batch cannot revive another live claim.
    state: {
      answered: [...answered], pending: [...pending].filter(seq => rows.get(seq)!.drainedAt !== null),
      ...(keyed.size ? { keyed: [...keyed] } : {}),
    },
  };
}

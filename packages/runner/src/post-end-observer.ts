import { parsePosInt } from './runner-primitives.ts';
import { verifyActiveTurnAttemptOwnership } from './session-watermark.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';
import {
  isImmediateCtxPostEndInboxRecord,
  isMeaningfulInboxDeliveryKind,
  isScheduledOrDelayedInboxRecord,
} from './turn-retry-policy/turn-outcome.ts';
import type { TurnTimeoutPolicy, TurnWatchdogHandle } from './turn-watchdog.ts';

function parseOptionalNonNegInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** One observation per turn, even across context segments or runtime failover. */
export function createPostEndObserver(opts: {
  actor: Pick<ActorRecord, 'id' | 'parentId'>;
  turnId: string;
  leaseEpoch?: number;
  turnStartedAt: number;
  preTurnSentMaxSeq: number;
  store: Pick<ReadOnlyLocalStore, 'inbox' | 'actors' | 'db'>;
  driver: string;
  policy: TurnTimeoutPolicy;
  env: NodeJS.ProcessEnv;
}) {
  const { actor, turnId, leaseEpoch, store, driver, policy } = opts;
  const parentId = actor.parentId ?? 'root';
  const reapMs = parsePosInt(opts.env.LEAF_TURN_POST_END_REAP_MS, 60_000);
  const thresholdMs = Math.min(reapMs, parsePosInt(opts.env.LEAF_TURN_POST_END_WARNING_MS, reapMs));
  // Sliding quiet grace window for parent reports that omitted `--end` (e.g. `ctx post --to parent`
  // or `ctx issue say --to parent`): only triggers when zero tools are in flight AND no runtime
  // frames arrive for the full quiet duration, so active multi-step work is never killed.
  const softReapMs = parseOptionalNonNegInt(opts.env.LEAF_TURN_POST_REPORT_IDLE_REAP_MS, 300_000);
  const pollMs = Math.min(1_000, thresholdMs, softReapMs > 0 ? softReapMs : thresholdMs);
  let afterSeq = opts.preTurnSentMaxSeq;
  let post: { seq: number; createdAt: number } | undefined;
  let softReport: { seq: number; createdAt: number; kind: string } | undefined;

  // The proxy stamps the current turn and Kernel fences the write. Read even
  // drained reports, independently of tool results, usage or other runtime frames.
  function scanParentReports() {
    for (const m of store.inbox.sentSince(actor.id, opts.turnStartedAt, afterSeq)) {
      if (m.seq <= afterSeq) continue;
      const { end, endTurn, ctxPostEnd, body, turnId: postedTurnId } = m.payload;
      afterSeq = m.seq;
      if (
        !isMeaningfulInboxDeliveryKind(m.kind) ||
        postedTurnId !== turnId ||
        typeof body !== 'string' ||
        body.trim().length === 0
      ) {
        continue;
      }
      const isEndPost = end === true || endTurn === true || ctxPostEnd === true;
      if (isEndPost) {
        if (
          isImmediateCtxPostEndInboxRecord(m, {
            senderActorId: actor.id,
            senderKind: 'worker',
            parentId,
            isRootActorId: (id) => store.actors.get(id)?.kind === 'root',
          })
        ) {
          return { seq: m.seq, createdAt: m.createdAt };
        }
        continue;
      }
      if (isScheduledOrDelayedInboxRecord(m) || m.targetActorId === actor.id) continue;
      const targetsParent =
        m.targetActorId === parentId ||
        (parentId === 'root' && store.actors.get(m.targetActorId)?.kind === 'root') ||
        (m.targetActorId === 'root' && store.actors.get(parentId)?.kind === 'root');
      if (!targetsParent) continue;
      if (!softReport || m.seq > softReport.seq) {
        softReport = { seq: m.seq, createdAt: m.createdAt, kind: m.kind };
      }
    }
    return undefined;
  }

  return function observe(
    watchdog: TurnWatchdogHandle,
    signal: AbortSignal,
    onStall?: () => void,
  ) {
    if (post || signal.aborted) return;
    let timer: NodeJS.Timeout | undefined;
    let closed = false;
    let warned = false;
    let softReaped = false;
    let lastBusyAtMs = 0;

    function log(stage: 'observed' | 'abort' | 'settled' | 'stall_warning') {
      if (!post) return;
      const postEndElapsedMs = Math.max(0, Date.now() - post.createdAt);
      try {
        const line = JSON.stringify({
          event: `turn.post_end_${stage}`, actorId: actor.id, turnId, leaseEpoch, driver, postSeq: post.seq,
          postedAtMs: post.createdAt, postEndElapsedMs, thresholdMs,
          hardTurnTimeoutMs: policy.hardTurnTimeoutMs, idleNoOutputTimeoutMs: policy.idleNoOutputTimeoutMs,
          activeToolGraceMs: policy.activeToolGraceMs, ...watchdog.postEndSnapshot?.(),
          ...(stage === 'settled' ? { postEndSettleMs: postEndElapsedMs, aborted: signal.aborted } : {}),
        });
        if (stage === 'stall_warning') console.warn(line);
        else console.info(line);
      } catch { /* A failed log sink must not affect the turn or rearm the warning. */ }
    }

    function logSoftIdleReap(report: { seq: number; createdAt: number; kind: string }, quietMs: number) {
      try {
        console.warn(JSON.stringify({
          event: 'turn.post_report_idle_reap',
          actorId: actor.id,
          turnId,
          leaseEpoch,
          driver,
          postSeq: report.seq,
          reportKind: report.kind,
          postedAtMs: report.createdAt,
          quietMs,
          softReapMs,
          ...watchdog.postEndSnapshot?.(),
        }));
      } catch { /* A failed log sink must not affect the turn. */ }
    }

    function schedule(delay: number) {
      timer = setTimeout(() => sample('timer'), Math.max(10, Math.min(delay, 2_147_483_647)));
      timer.unref();
    }

    function sample(stage: 'timer' | 'abort' | 'settle') {
      if (closed) return;
      if (stage !== 'timer') clearTimeout(timer);
      timer = undefined;
      if (stage === 'settle') {
        closed = true;
        signal.removeEventListener('abort', abort);
      }
      let delay = pollMs;
      try {
        const candidate = post ?? scanParentReports();
        if (candidate) {
          const ownership = verifyActiveTurnAttemptOwnership(store, actor.id, turnId, leaseEpoch);
          if (!ownership.owned) {
            if (stage === 'timer' && ownership.reason === 'unverifiable') schedule(pollMs);
            return;
          }
          if (!post) {
            post = candidate;
            log('observed');
          }
          if (stage === 'abort') return log('abort');
          if (stage === 'settle') return log('settled');
          // Anchor to insertion, not detection. Further activity cannot slide this deadline.
          const elapsed = Date.now() - post.createdAt;
          if (!warned && elapsed >= thresholdMs) {
            warned = true;
            log('stall_warning');
          }
          if (warned && !onStall) return;
          if (elapsed >= reapMs) {
            onStall?.();
            return;
          }
          delay = (warned ? reapMs : thresholdMs) - elapsed;
        } else if (stage === 'timer' && softReport && softReapMs > 0 && onStall && !softReaped) {
          const ownership = verifyActiveTurnAttemptOwnership(store, actor.id, turnId, leaseEpoch);
          if (ownership.owned) {
            const snap = watchdog.postEndSnapshot?.() as {
              inFlightTools?: number;
              lastRawFrameAtMs?: number | null;
              lastProgressAtMs?: number | null;
            } | undefined;
            const inFlightTools = typeof snap?.inFlightTools === 'number' ? snap.inFlightTools : watchdog.activeToolCount();
            if (inFlightTools > 0) {
              lastBusyAtMs = Date.now();
            } else {
              const lastActivityAt = Math.max(
                softReport.createdAt,
                typeof snap?.lastRawFrameAtMs === 'number' ? snap.lastRawFrameAtMs : 0,
                typeof snap?.lastProgressAtMs === 'number' ? snap.lastProgressAtMs : 0,
                lastBusyAtMs,
              );
              const quietMs = Math.max(0, Date.now() - lastActivityAt);
              if (quietMs >= softReapMs) {
                softReaped = true;
                logSoftIdleReap(softReport, quietMs);
                onStall();
                return;
              }
              delay = Math.min(pollMs, Math.max(10, softReapMs - quietMs));
            }
          }
        }
      } catch {
        // A transient read failure must neither abort the executor nor mask its result.
      }
      if (stage === 'timer' && !signal.aborted) schedule(delay);
    }
    const abort = () => sample('abort');
    signal.addEventListener('abort', abort, { once: true });
    schedule(pollMs);
    // Catch fast settlements before the first poll, before tool state is drained.
    return () => sample('settle');
  };
}

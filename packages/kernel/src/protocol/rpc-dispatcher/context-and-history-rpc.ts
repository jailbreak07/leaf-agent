import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { extractInboxPayloadText } from '../../store/schema.ts';
import { indexMessageMetaInTx } from '../../store/search-index-writer.ts';
import { restoreWorkspaceInTx } from '../../store/workspace-restore.ts';
import {
  assertCompactCommitAuthorized,
  execCompactCommit,
  execInboxDrain,
  execInboxPost,
  execInboxSeen,
  execNoteCreate,
  preWriteCompactNoteBlobs,
} from '../handlers/context.ts';
import { makeInvalidParams } from '../handlers/handler-context.ts';
import { deleteHistory, resetWorkspaceHistory } from '../handlers/history.ts';
import { execAtomicIssueSay } from '../handlers/issues.ts';
import {
  execNoteListPinnedAll,
  execNotePin,
  execNoteUnpin,
  preWriteNoteTraceBlob,
} from '../handlers/note-pin.ts';
import { prepareContentWrite } from '../handlers/state-db-quota.ts';
import { extractCallerIdentity, requirePlatformCaller } from '../handlers/subtree-authz.ts';
import { createTraceAnnotation, deleteTraceAnnotation } from '../handlers/trace-annotations.ts';
import type { KernelRequest } from '../types.ts';
import {
  UNHANDLED_RPC,
  prePrepareDeliverablesAsync,
  trackActorMutation,
  trackGlobalMutation,
  type RpcDispatchResult,
  type RpcDispatcherDeps,
} from './dispatcher-context.ts';

export function dispatchContextAndHistoryRpc(
  deps: RpcDispatcherDeps,
  req: KernelRequest,
  connId: string,
): RpcDispatchResult {
  switch (req.op) {
    case 'history.restore': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return trackGlobalMutation(
        deps,
        deps.queue.enqueue((db, tx) => {
          const { uploadsDir, attachmentsDir } = deps.ctx;
          const result = restoreWorkspaceInTx(db, { uploadsDir, attachmentsDir, ...req.target }, (hook) =>
            tx.onRollback!(hook),
          );
          tx.onCommit(() => {
            deps.scheduler.clearWorkspaceEpochState();
            deps.timers.onHistoryRestored();
          });
          return result;
        }),
      ).then(({ issues, messages, publish }) => {
        // GroupCommitQueue reports hook errors out of band. Surface a
        // publication failure to the caller and retain the journal for replay.
        publish?.();
        return { issues, messages };
      });
    }

    case 'cli_history.import': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      const segments = Array.isArray(req.input?.segments) ? req.input.segments : [];
      return deps.queue.enqueue((db) => {
        const insert = db.raw.prepare(`INSERT INTO messages_meta
          (id, actor_id, turn_id, role, kind, summary, created_at, meta)
          VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)
          ON CONFLICT(id) DO NOTHING`);
        let imported = 0;
        let skipped = 0;
        for (const segment of segments) {
          if (
            !segment ||
            (segment.source !== 'claude' && segment.source !== 'codex') ||
            typeof segment.projectPath !== 'string' ||
            typeof segment.projectName !== 'string' ||
            typeof segment.timestamp !== 'string' ||
            typeof segment.text !== 'string'
          ) {
            continue;
          }
          const text = redactSecrets(segment.text).slice(0, 64 * 1024);
          const id =
            'cli-history-' +
            createHash('sha256')
              .update(`${segment.source}\0${segment.sessionId ?? ''}\0${segment.timestamp}\0${text}`)
              .digest('hex')
              .slice(0, 40);
          const meta = JSON.stringify({
            source: segment.source,
            projectPath: segment.projectPath,
            projectName: segment.projectName,
            sessionId: segment.sessionId ?? null,
            content: text,
            importedAt: Date.now(),
          });
          const result = insert.run(
            id,
            `${segment.projectName}: ${text.slice(0, 180)}`,
            Date.parse(segment.timestamp) || Date.now(),
            meta,
          );
          if (result.changes) {
            imported += 1;
            try {
              indexMessageMetaInTx(db.raw, {
                rowid: Number(result.lastInsertRowid ?? 0),
                id,
                role: 'system',
                kind: 'cli_history',
                actorId: 'root',
                summary: `${segment.projectName}: ${text.slice(0, 180)}`,
                meta,
                isNew: true,
              });
            } catch {
              /* older stores rebuild lexical indexes during migration */
            }
          } else {
            skipped += 1;
          }
        }
        return { imported, skipped };
      });
    }

    case 'cli_history.delete': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue((db) => {
        const clauses = ["kind = 'cli_history'"];
        const args: (string | null)[] = [];
        if (req.input?.source) {
          clauses.push("json_extract(meta, '$.source') = ?");
          args.push(req.input.source);
        }
        if (req.input?.projectPath) {
          clauses.push("json_extract(meta, '$.projectPath') = ?");
          args.push(req.input.projectPath);
        }
        const result = db.raw.prepare(`DELETE FROM messages_meta WHERE ${clauses.join(' AND ')}`).run(...args);
        return { deleted: Number(result.changes ?? 0) };
      });
    }

    case 'trace_annotation.create':
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue((db) => createTraceAnnotation(db.raw, req.input));

    case 'trace_annotation.delete':
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      return deps.queue.enqueue((db) => deleteTraceAnnotation(db.raw, req.annotationId));

    case 'history.delete': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      if (!req.target || typeof req.target !== 'object' || Array.isArray(req.target)) {
        throw makeInvalidParams('history.delete requires a target object');
      }
      // Finish disk removal after commit and surface errors to the caller.
      return deps.queue
        .enqueue((db, tx) => deleteHistory(db, req.target, tx, deps.ctx.vaultDir?.trim() ?? null))
        .then((result) => (typeof result === 'function' ? result() : result));
    }

    case 'history.reset': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      if (!req.target || typeof req.target !== 'object' || Array.isArray(req.target)) {
        throw makeInvalidParams('history.reset requires a target object');
      }
      return trackGlobalMutation(
        deps,
        deps.queue.enqueue((db, tx) => {
          const { uploadsDir, attachmentsDir } = deps.ctx;
          const tracesDir = deps.ctx.tracesDir?.trim() || undefined;
          const outcome = resetWorkspaceHistory(
            db,
            { uploadsDir, attachmentsDir, ...(tracesDir ? { tracesDir } : {}), ...req.target },
            tx,
            {
              activeTurnCount: deps.scheduler.getMetrics().activeTurns,
              vaultDir: deps.ctx.vaultDir?.trim() ?? null,
            },
          );
          tx.onCommit(() => {
            deps.scheduler.clearWorkspaceEpochState();
            deps.timers.onHistoryReset();
            deps.ledger.hydrateFromDb(db);
          });
          return outcome;
        }),
      ).then((outcome) => {
        outcome.purge?.();
        return { issues: outcome.issues, messages: outcome.messages };
      });
    }

    case 'inbox.post': {
      const caller = extractCallerIdentity(req);
      const checkQuota = prepareContentWrite(deps.ctx, { create: req.message });
      const enqueue = (prepared?: Awaited<ReturnType<typeof prePrepareDeliverablesAsync>>) =>
        deps.queue.enqueue((_db, tx) => {
          checkQuota();
          const { preExtracted, preHashed, preCheckedLocalPaths } = prepared ?? {};
          return req.message?.issueMutation !== undefined
            ? execAtomicIssueSay(
                deps.ctx,
                req.message,
                Date.now(),
                tx,
                caller,
                preExtracted,
                preHashed,
                preCheckedLocalPaths,
              )
            : execInboxPost(
                deps.ctx,
                req.message,
                Date.now(),
                tx,
                'inbox',
                caller,
                preExtracted,
                preHashed,
                preCheckedLocalPaths,
                true,
              );
        });
      const payloadText = extractInboxPayloadText(req.message?.payload);
      return trackActorMutation(
        deps,
        req.message?.targetActorId,
        payloadText?.includes('[[')
          ? prePrepareDeliverablesAsync(deps, [payloadText], [payloadText]).then(enqueue)
          : enqueue(),
      );
    }

    case 'inbox.cancelTimer': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      if (!Number.isSafeInteger(req.seq) || req.seq < 1) throw makeInvalidParams('Invalid inbox timer sequence');
      return deps.queue.enqueue((_db, tx) =>
        execInboxDrain(deps.ctx, [req.seq], Date.now(), { cancellation: { tx, listed: true } }),
      );
    }

    case 'inbox.drain': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue((db, tx) => {
        const rawSeqs = Array.isArray(req.seqs) ? req.seqs : [];
        const uniqueSeqs: number[] = [];
        const seen = new Set<number>();
        for (const s of rawSeqs) {
          if (Number.isSafeInteger(s) && s > 0 && !seen.has(s)) {
            seen.add(s);
            uniqueSeqs.push(s);
          }
        }
        const querySeqSet = (seqsToQuery: readonly number[], predicateSql: string): Set<number> => {
          const out = new Set<number>();
          for (let i = 0; i < seqsToQuery.length; i += 500) {
            const chunk = seqsToQuery.slice(i, i + 500);
            const ph = chunk.map(() => '?').join(', ');
            const rows = db.raw
              .prepare(`SELECT seq FROM inbox WHERE seq IN (${ph}) AND ${predicateSql}`)
              .all(...chunk) as Array<{ seq: number | bigint }>;
            for (const row of rows) out.add(Number(row.seq));
          }
          return out;
        };
        const undrainedBefore =
          uniqueSeqs.length > 0 ? querySeqSet(uniqueSeqs, 'drained_at IS NULL') : new Set<number>();
        const res = execInboxDrain(deps.ctx, req.seqs, Date.now(), {
          ownerActorId: req.ownerActorId,
          caller,
          lease: req,
          tx,
          cancellation: req.cancelTimers === true ? { tx, listed: false } : undefined,
        });
        const drainedSeqs: number[] = [];
        if (res.drained > 0 && undrainedBefore.size > 0) {
          const nowDrained = querySeqSet([...undrainedBefore], 'drained_at IS NOT NULL');
          for (const s of uniqueSeqs) {
            if (nowDrained.has(s)) drainedSeqs.push(s);
          }
        }
        return { ...res, drainedSeqs };
      });
    }

    case 'inbox.seen': {
      const caller = extractCallerIdentity(req);
      requirePlatformCaller(deps.ctx.db.raw, caller, 'inbox.seen');
      return deps.queue.enqueue(() => execInboxSeen(deps.ctx, req.seqs, Date.now(), caller));
    }

    case 'note.create': {
      const caller = extractCallerIdentity(req);
      const checkQuota = prepareContentWrite(deps.ctx, { create: req.note });
      const preWrittenBlob = preWriteNoteTraceBlob(deps.ctx, req.note, Date.now(), caller);
      return deps.queue
        .enqueue(() => {
          checkQuota();
          return execNoteCreate(deps.ctx, req.note, Date.now(), caller, preWrittenBlob);
        })
        .catch((error: unknown) => {
          // Wait for the final queue result: a rolled-back group may be retried
          // individually. Only undo a new file that no committed trace uses.
          if (
            preWrittenBlob &&
            !preWrittenBlob.deduplicated &&
            (error as { code?: string })?.code === 'STATE_DB_QUOTA_EXCEEDED'
          ) {
            try {
              const ref = deps.ctx.db.raw.prepare('SELECT 1 FROM trace_index WHERE sha256 = ? LIMIT 1');
              if (!ref.get(preWrittenBlob.sha256)) unlinkSync(preWrittenBlob.blobPath);
            } catch {
              // Preserve the quota error. GC can reclaim any remaining orphan.
            }
          }
          throw error;
        });
    }

    case 'note.pin': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() =>
        execNotePin(
          deps.ctx,
          { noteId: req.noteId, actorId: req.actorId, scope: req.scope, topic: req.topic },
          Date.now(),
          caller,
        ),
      );
    }

    case 'note.unpin': {
      const caller = extractCallerIdentity(req);
      return deps.queue.enqueue(() =>
        execNoteUnpin(
          deps.ctx,
          {
            noteId: req.noteId,
            actorId: req.actorId,
            reason: req.reason,
            supersededBy: req.supersededBy,
            invalidAt: req.invalidAt,
          },
          Date.now(),
          caller,
        ),
      );
    }

    case 'note.list_pinned_all': {
      const caller = extractCallerIdentity(req);
      return execNoteListPinnedAll(deps.ctx, { limit: req.limit }, caller);
    }

    case 'compact.hint_ack': {
      requirePlatformCaller(deps.ctx.db.raw, extractCallerIdentity(req), req.op);
      const { actorId, messageId, inputId } = req;
      if (![actorId, messageId, inputId].every((id) => typeof id === 'string' && id.trim())) {
        throw makeInvalidParams('compact.hint_ack requires actorId, messageId and inputId');
      }
      // Only promote the exact reservation written by boundary.commit. A newer
      // turn or compact, a retry, and a second ACK must all be harmless.
      return trackActorMutation(
        deps,
        actorId,
        deps.queue.enqueue((db) => {
          const result = db.raw
            .prepare(
              `UPDATE messages_meta
                  SET meta = json_remove(json_set(meta, '$.compactHintLevel',
                        json_extract(meta, '$.pendingCompactHint.level')), '$.pendingCompactHint')
                WHERE id = ? AND actor_id = ? AND kind IN ('assistant', 'delegate')
                  AND json_valid(meta) AND json_extract(meta, '$.pendingCompactHint.inputId') = ?
                  AND json_extract(meta, '$.pendingCompactHint.level') IN ('hint_65', 'hint_80', 'hint_90')
                  AND id = (SELECT id FROM messages_meta WHERE actor_id = ? AND kind IN ('assistant', 'delegate', 'compact')
                            ORDER BY created_at DESC, rowid DESC LIMIT 1)`,
            )
            .run(messageId, actorId, inputId, actorId);
          return { updated: result.changes === 1 };
        }),
      );
    }

    case 'compact.commit': {
      const caller = extractCallerIdentity(req);
      const normalizedActorId = assertCompactCommitAuthorized(deps.ctx.db.raw, req.compact, caller);
      const compact =
        normalizedActorId && normalizedActorId !== req.compact.actorId
          ? { ...req.compact, actorId: normalizedActorId }
          : req.compact;
      if (compact.turnId !== undefined && compact.leaseEpoch !== undefined) {
        deps.scheduler.touchActiveTurn(compact.actorId, connId, Date.now(), {
          turnId: compact.turnId,
          leaseEpoch: compact.leaseEpoch,
        });
      }
      const preWrittenNoteBlobs = preWriteCompactNoteBlobs(deps.ctx, compact, Date.now(), caller);
      return deps.queue.enqueue(() =>
        execCompactCommit(deps.ctx, compact, Date.now(), caller, preWrittenNoteBlobs),
      );
    }

    default:
      return UNHANDLED_RPC;
  }
}

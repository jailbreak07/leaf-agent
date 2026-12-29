import { sendError, sendJson } from '../auth.ts';
import {
  assertOriginCsrfHeaders,
  checkAuth,
  handleKernelError,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteRequest,
} from './context.ts';
import { invalidateResponseCacheDomain, sendCachedJson } from './response-cache.ts';
import { invalidateSyncReadDomains } from './sync-and-sse.ts';
import { listAllPinnedNotes, queryUnpinnedNoteIds, type RoNoteView } from '../../../store/src/index.ts';

export async function handleOpsCatalog(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;

  // Timers (DB-backed list & cancel)
  if (method === 'GET' && pathname === '/api/timers') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    await sendCachedJson(ctx.store, res, 'timers', () => ctx.store.listTimers(), {
      req,
      domain: 'timers',
      maxAgeMs: 500,
    });
    return true;
  }

  const timerCancelMatch = /^\/api\/timers\/([^/]+)\/cancel$/.exec(pathname);
  if (timerCancelMatch && method === 'POST') {
    if (!checkAuth(ctx, req, res, 'owner')) return true;
    assertOriginCsrfHeaders(req);
    const timerId = safeDecodeURIComponent(timerCancelMatch[1]);
    let cancelled: boolean;
    try {
      if (timerId.startsWith('inbox:')) {
        const seq = Number(/^inbox:([1-9]\d*)$/.exec(timerId)?.[1]);
        if (!Number.isSafeInteger(seq)) {
          sendError(res, 400, 'BAD_REQUEST', 'Invalid inbox timer id');
          return true;
        }
        // Keep the owner action scoped to listed timers. The Kernel rechecks
        // the occurrence in its write transaction in case it fires meanwhile.
        const isListedInboxTimer = ctx.store
          .listTimers()
          .timers.some((t) => t.id === timerId && t.kind === 'alarm' && t.status === 'scheduled');
        if (!isListedInboxTimer) {
          sendError(res, 404, 'TIMER_NOT_FOUND', 'No active timer was cancelled');
          return true;
        }
        if (!ctx.bridge.cancelInboxTimer) {
          sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel bridge does not support inbox.cancelTimer');
          return true;
        }
        cancelled = (await ctx.bridge.cancelInboxTimer(seq)).cancelled;
        if (!cancelled) {
          invalidateResponseCacheDomain(ctx.store, 'timers');
          sendError(res, 409, 'TIMER_CHANGED', '提醒已到期或已变更，请刷新定时任务后重试');
          return true;
        }
      } else {
        if (!ctx.bridge.cancelWait) {
          sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel bridge does not support wait.cancel');
          return true;
        }
        cancelled = (await ctx.bridge.cancelWait(timerId)).cancelled;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        process.stderr.write(`${JSON.stringify({ event: 'gateway.wait_cancel.error', ts: Date.now(), timerId, message: msg })}\n`);
      } catch { /* ignore stderr write failure (e.g. EPIPE) */ }
      handleKernelError(res, err);
      return true;
    }
    if (cancelled !== true) {
      sendError(res, 404, 'TIMER_NOT_FOUND', 'No active timer was cancelled');
      return true;
    }
    invalidateResponseCacheDomain(ctx.store, 'timers');
    invalidateSyncReadDomains(ctx.store);
    sendJson(res, 200, { ok: true, id: timerId, action: 'cancel' });
    return true;
  }

  const pinMatch = /^\/api\/notes\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && pathname === '/api/notes') {
    if (!checkAuth(ctx, req, res, 'owner')) return true;
    if (url.searchParams.get('systemPin') !== 'true') {
      sendError(res, 400, 'BAD_REQUEST', 'Expected systemPin=true');
      return true;
    }
    if (url.searchParams.get('detail') === 'true') {
      const auditById = new Map(listAllPinnedNotes(ctx.store.db, 500).map((rec) => [rec.id, rec] as const));
      const notes = (ctx.store.listPinnedNotes() as Array<{ id: string; text: string }>).map((item) => {
        const detail = ctx.store.getNoteById(item.id) as RoNoteView | null;
        const audit = auditById.get(item.id);
        const rawLabel = detail?.scopeLabel ?? '全局可见';
        const orphanedTarget = Boolean(audit?.orphanedTarget);
        const scopeLabel =
          orphanedTarget && !rawLabel.endsWith('（已结束）') && rawLabel.startsWith('指定')
            ? `${rawLabel}（已结束）`
            : rawLabel;
        return {
          id: item.id,
          text: detail?.text ?? item.text,
          scopeLabel,
          workerVisible: audit?.workerVisible ?? detail?.workerVisible ?? true,
          ...(orphanedTarget ? { orphanedTarget: true } : {}),
        };
      });
      const unpinnedIds = queryUnpinnedNoteIds(ctx.store.db, 200);
      const unpinned = unpinnedIds.flatMap((id) => {
        const detail = ctx.store.getNoteById(id) as RoNoteView | null;
        if (!detail || detail.kind !== 'note') return [];
        return [
          {
            id: detail.id,
            text: detail.text,
            scopeLabel: detail.scopeLabel ?? '全局可见',
            wasPinned: Boolean(detail.wasPinned),
            unpinnedAt: detail.unpinnedAt ?? null,
            createdAt: detail.created_at,
          },
        ];
      });
      sendJson(res, 200, { notes, unpinned });
      return true;
    }
    sendJson(res, 200, { notes: ctx.store.listPinnedNotes() });
    return true;
  }

  if ((method === 'POST' && pathname === '/api/notes') || (pinMatch && (method === 'PUT' || method === 'DELETE'))) {
    if (!checkAuth(ctx, req, res, 'owner')) return true;
    assertOriginCsrfHeaders(req);
    const id = pinMatch ? safeDecodeURIComponent(pinMatch[1]) : undefined;
    const actorId = ctx.store.getRootActorId();
    try {
      const body = method === 'DELETE' ? null : await readJsonBody(req, ctx.config.maxBodyBytes);
      const isRepin = method === 'PUT' && Boolean(id) && body?.systemPin === true;
      const existing = isRepin && id ? (ctx.store.getNoteById(id) as RoNoteView | null) : null;
      const repinNote = existing && existing.kind === 'note' ? existing : null;
      const pin = id
        ? (ctx.store.getPinnedNoteMeta(id) ??
          (repinNote
            ? {
                actorId: repinNote.actor_id || actorId,
                scope: repinNote.scope ?? 'workspace',
                ...(repinNote.sources.length > 0 ? { sources: repinNote.sources } : {}),
                ...(repinNote.topic !== undefined ? { topic: repinNote.topic } : {}),
                pinnedBy: repinNote.pinnedBy ?? actorId,
              }
            : null))
        : null;
      if (id && !pin) {
        sendError(res, 404, 'NOTE_NOT_FOUND', '找不到这条置顶笔记');
        return true;
      }
      if (method === 'DELETE' && id) {
        if (!ctx.bridge.unpinNote) sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel bridge does not support note.unpin');
        else if (!(await ctx.bridge.unpinNote(id, actorId)).unpinned) sendError(res, 404, 'NOTE_NOT_FOUND', '找不到这条置顶笔记');
        else sendJson(res, 200, { ok: true, id });
      } else {
        const nextText =
          typeof body?.text === 'string' && body.text.trim()
            ? body.text
            : isRepin && repinNote?.text.trim()
              ? repinNote.text
              : '';
        if (nextText.length > 65_536) {
          sendError(res, 413, 'PAYLOAD_TOO_LARGE', '记忆内容不能超过 65536 个字符');
        } else if (!nextText.trim()) {
          sendError(res, 400, 'BAD_REQUEST', '记忆内容不能为空');
        } else if (!ctx.bridge.createNote) {
          sendError(res, 501, 'NOT_IMPLEMENTED', 'Kernel bridge does not support note.create');
        } else {
          const nextSystemPin = method === 'POST' ? true : body?.systemPin !== false;
          const note = await ctx.bridge.createNote({
            id: repinNote?.id ?? id,
            systemPin: nextSystemPin,
            content: nextText,
            ...(nextSystemPin
              ? (pin ?? { actorId, scope: 'workspace' })
              : { actorId: pin?.actorId ?? actorId, ...(pin?.sources?.length ? { sources: pin.sources } : {}) }),
          }, actorId);
          sendJson(res, 200, { ok: true, id: note.id });
        }
      }
    } catch (err) {
      handleKernelError(res, err);
    }
    return true;
  }

  const noteDetailMatch = /^\/api\/notes\/(.+)$/.exec(pathname);
  if (noteDetailMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const noteId = safeDecodeURIComponent(noteDetailMatch[1]);
    const note = ctx.store.getNoteById(noteId);
    if (!note) {
      sendError(res, 404, 'NOTE_NOT_FOUND', `Note not found: ${noteId}`);
      return true;
    }
    sendJson(res, 200, { note, chain: [], issues: [], backlinks: [] });
    return true;
  }

  return false;
}

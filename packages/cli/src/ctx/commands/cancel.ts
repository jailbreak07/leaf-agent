import {
  assertAllowedFlags,
  getBoolFlag,
  parseCliArgs,
  requireOptionalStringFlag,
  splitCsv,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import {
  killBgTask,
  mapRawActorWaitRow,
  queryActorWaitById,
  type RawActorWaitRow,
  type WaitListItem,
} from './wait-list.ts';

const WAIT_ID_RE = /^wait[-_]/i;
const BG_ID_RE = /^bg[-_]/i;
const TASK_ID_RE = /^task[-_]/i;

const CANCEL_FLAGS = new Set(['help', 'json', 'reason', 'note']);
const CANCEL_USAGE = 'Usage: ctx cancel <id[,id2...]> [--reason TEXT] [--json]';
const CANCEL_HELP = [
  CANCEL_USAGE,
  '  Cancels waits (wait-*), inbox timers (inbox:<seq>|<seq>|<dedup_key>),',
  '  or bg tasks (bg-*/bg_*/task-*).',
].join('\n');

interface CancelItemResult {
  target: string;
  kind: 'wait' | 'inbox' | 'bg';
  id: string;
  cancelled: boolean;
  seq?: number;
  status?: string;
  idempotent?: boolean;
  drained?: number;
  syncSeq?: number;
  pid?: number | null;
  exitCode?: number | null;
  signal?: string | null;
}

async function cancelInboxFallback(
  target: string,
  ctxEnv: CtxEnv,
  notFoundError?: string,
): Promise<{ items: CancelItemResult[]; lines: string[] }> {
  const { cancelInboxTimers } = await import('./inbox.ts');
  let res: { cancelled: string[]; seqs: number[]; drained: number; syncSeq: number };
  try {
    res = await cancelInboxTimers([target], ctxEnv);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (notFoundError && /^Timer not found:/i.test(msg)) {
      throw new Error(notFoundError);
    }
    throw err;
  }
  const cancelled = res.drained > 0;
  const items: CancelItemResult[] = res.seqs.map((seq) => ({
    target,
    kind: 'inbox',
    id: String(seq),
    seq,
    cancelled,
    drained: res.drained,
    syncSeq: res.syncSeq,
  }));
  return {
    items,
    lines: res.seqs.map((seq) =>
      cancelled ? `${seq} cancelled (inbox)` : `${seq} already drained (inbox)`,
    ),
  };
}

async function cancelSingleTarget(
  target: string,
  reason: string | undefined,
  ctxEnv: CtxEnv,
): Promise<{ items: CancelItemResult[]; lines: string[] }> {
  if (WAIT_ID_RE.test(target)) {
    const checkWaitOwner = (row: WaitListItem, kind?: string | null) => {
      const callerKind = kind?.trim().toLowerCase();
      if (
        ctxEnv.actorId !== 'root' &&
        callerKind !== 'root' &&
        row.actor_id !== ctxEnv.actorId
      ) {
        throw new Error(
          `Permission denied (PERMISSION_DENIED): actor "${ctxEnv.actorId}" cannot cancel wait "${row.id}" owned by "${row.actor_id}".`,
        );
      }
      return row;
    };
    const wait = await withReadOnlyDbOrProxy(
      ctxEnv,
      (db) => {
        const row = queryActorWaitById(db, ctxEnv.actorId, target);
        if (!row) return null;
        const callerRow = db
          .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
          .get(ctxEnv.actorId) as { kind: string | null } | undefined;
        return checkWaitOwner(row, callerRow?.kind);
      },
      async (client) => {
        const [rows, callerRow] = await Promise.all([
          client.request<RawActorWaitRow[]>({ op: 'wait.list', waitId: target, limit: 1 }),
          client
            .request<{ kind?: string | null } | null>({ op: 'actor.get', actorId: ctxEnv.actorId })
            .catch(() => null),
        ]);
        const row = rows[0] ? mapRawActorWaitRow(rows[0]) : null;
        if (!row) return null;
        return checkWaitOwner(row, callerRow?.kind);
      },
    );
    if (!wait) {
      return cancelInboxFallback(target, ctxEnv, `Wait not found: ${target}`);
    }
    const res = await withKernelClient(ctxEnv, (client) =>
      client.request<{ cancelled: boolean; seq: number }>({
        op: 'wait.cancel',
        waitId: target,
        callerActorId: ctxEnv.actorId,
      }),
    );
    const status = res.cancelled ? 'cancelled' : wait.status;
    return {
      items: [{ target, kind: 'wait', id: target, cancelled: res.cancelled, status, seq: res.seq }],
      lines: [res.cancelled ? `${target} cancelled (wait)` : `${target} already ${wait.status} (wait)`],
    };
  }

  async function cancelBg(): Promise<{ items: CancelItemResult[]; lines: string[] }> {
    const snap = await killBgTask(target, reason, ctxEnv);
    return {
      items: [{
        target,
        kind: 'bg',
        id: snap.taskId,
        cancelled: true,
        status: snap.status,
        pid: snap.pid,
        exitCode: snap.exitCode,
        signal: snap.signal,
      }],
      lines: [`${snap.taskId} cancelled (bg, status=${snap.status})`],
    };
  }

  if (BG_ID_RE.test(target) || TASK_ID_RE.test(target)) {
    return cancelBg();
  }

  // Inbox timer fallback: inbox:<seq>, inbox:<actor>:<seq>, timer:<seq>, <seq>, or dedup_key/ref_id
  return cancelInboxFallback(target, ctxEnv);
}

export async function cmdCancel(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${CANCEL_HELP}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, CANCEL_FLAGS, 'ctx cancel', CANCEL_USAGE, { inline: true });
  const asJson = getBoolFlag(parsed, 'json');
  const reason = requireOptionalStringFlag(parsed, ['reason', 'note'], '--reason')?.trim() || undefined;
  const targets = [...new Set(parsed.positionals.flatMap(splitCsv))];
  if (targets.length === 0) {
    throw new Error(CANCEL_USAGE);
  }

  const results: CancelItemResult[] = [];
  const lines: string[] = [];
  const failed: Array<{ target: string; error: string }> = [];
  for (const target of targets) {
    try {
      const out = await cancelSingleTarget(target, reason, ctxEnv);
      results.push(...out.items);
      lines.push(...out.lines);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      failed.push({ target, error });
    }
  }

  const cancelled = results.filter((r) => r.cancelled).map((r) => r.id);
  const payload = {
    cancelled,
    results,
    ...(failed.length > 0 ? { failed } : {}),
  };

  if (asJson) {
    writeOutput(payload, true);
    return failed.length > 0 ? 1 : 0;
  }

  if (lines.length > 0) {
    writeOutput(payload, false, lines.join('\n'));
  }
  if (failed.length > 0) {
    if (targets.length === 1) {
      process.stderr.write(`ctx error: ${failed[0]!.error}\n`);
    } else {
      for (const f of failed) {
        process.stderr.write(`failed ${f.target}: ${f.error}\n`);
      }
    }
    return 1;
  }
  return 0;
}

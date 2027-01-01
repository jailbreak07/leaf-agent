import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import {
  isGitWorkspace, isBackupReportPath, isRelativeDeliverablePath, isTrustedOwnerSenderId, portableUploadKey,
  resolveAttachmentsDir, resolveUpload, resolveUploadDir, validateExistingWritableMountDirSync,
} from '../../../platform/src/index.ts';
import { AUTOPILOT_HISTORY_KEYS, DISCOVERY_PROJECTS_KEY } from '../../../store/src/index.ts';
import { openKernelDb, type KernelDb } from './db.ts';
import {
  indexIssueByIdInTx, indexInboxInTx, indexMessageMetaInTx, indexDeliverableInTx, isIndexableDeliverablePath,
} from './search-index-writer.ts';
import { check, records, restoreDir, uploadKey, type BackupRow, type WorkspaceRestore } from './workspace-backup.ts';
import {
  beginWorkspaceStaging, canonicalizeExistingRootPrefix, markActiveRestoreToken, reconcileWorkspaceStaging,
} from './workspace-staging.ts';
import { DELETED_REQUEST_MAX_KEY, hasTable, readDeletedRequestMaxMap, upsertKernelMeta, recordDeletedIssueMax } from './schema.ts';
import { isClosedIssueStatus, normalizeOwnerSignal, normalizeDeferUntil, parseTabSeenJson } from '../../../store/src/index.ts';
import { MIN_PERIODIC_INTERVAL_MS, parsePositiveMs, validateInboxSchedule } from '../scheduler/time-parser.ts';

const schema = {
  actors: ['actors', 'id kind name parent_id project_id issue_id model updated_at status'],
  issues: ['issues', 'id num title body status priority assignee_id parent_id created_by created_at updated_at owner_exposed_at owner_signal notify_at defer_until meta'],
  ownerRequests: ['owner_requests', 'inbox_seq issue_id request_num sender_id summary created_at resolved_at resolved_reason resolved_by resolved_source_seq'],
  ownerIssueState: ['owner_issue_state', 'issue_id last_read_seq last_read_at manual_unread starred updated_at tab_seen_json'],
  closeEvents: ['issue_close_events', 'id issue_id status summary closed_by inbox_seq created_at'],
  dependencies: ['issue_deps', 'issue_id blocked_by_id created_at'],
  inbox: ['inbox', 'seq target_actor_id sender_id kind ref_id created_at deliver_at payload drained_at delivered_at console_seen_at'],
  messages: ['messages_meta', 'id actor_id turn_id role kind summary created_at meta'],
  deliverables: ['deliverables', 'source_kind source_id file_n file_path file_name file_format file_role message_id from_actor at from_feed title human_exposed_at removed_from_source content_mtime content_hash content_excerpt'],
} as const;

// Keep this list aligned with RESET_HISTORY_TABLES in history.ts. A restore
// creates a new db epoch, so reset-only state must not bleed into the imported
// workspace. Rows represented by the backup are cleared first and replayed
// below, which preserves explicitly supplied rows while dropping residual ones.
const RESTORE_RESET_TABLES = [
  'owner_requests',
  'owner_issue_state',
  'issue_close_events',
  'issue_deps',
  'deliverables',
  'deliverables_meta',
  'actor_issues', 'issue_draft_authors', 'actor_issue_sessions', 'issue_session_events',
  'actor_waits',
  'cancelled_chat_inputs',
  'workspace_budget_reservations',
  'turn_attempt_takes',
  'turn_attempt_inbox',
  'turn_attempts',
  'soon_batches',
  'soon_load',
  'boundary_batches',
  'view_entries',
  'inbox',
  'messages_meta',
  'trace_annotations',
  'trace_context_refs',
  'trace_index',
  'memories',
  'issues',
  'api_spend',
  'provider_spend_accounting',
  'worktree_leases',
  'release_turn_outcomes',
  'sync_actions',
  'search_edges',
  'search_temporal',
  'context_embeddings',
  'actor_spend_tombstones',
] as const;

const optionalSchema = {
  apiSpend: ['api_spend', 'accounting_id actor_id cost_microcents cost_cents remainder created_at meta'],
  providerSpendAccounting: [
    'provider_spend_accounting',
    'accounting_id actor_id turn_id lease_epoch kind cost_cents input_tokens output_tokens created_at',
  ],
  actorSpendTombstones: ['actor_spend_tombstones', 'actor_id project_id spent_cents deleted_at'],
} as const;

// Deleted issue/request watermarks stay outside this clear set so restore keeps
// their monotonic allocation guard. The deleted issue replay below uses the
// same max-preserving helper as normal deletion, and old v3 payloads may omit it.
const RESTORE_KERNEL_META_KEYS = [
  DISCOVERY_PROJECTS_KEY,
  ...AUTOPILOT_HISTORY_KEYS,
  'discovery_hint_state',
  'discovery_trigger_shadow',
  'next_note_num',
  'dream_git_state',
] as const;

function clearRestoreEpoch(sql: KernelDb['raw']): void {
  for (const table of RESTORE_RESET_TABLES) {
    if (hasTable(sql, table)) sql.prepare(`DELETE FROM ${table}`).run();
  }
  if (hasTable(sql, 'kernel_meta')) {
    const placeholders = RESTORE_KERNEL_META_KEYS.map(() => '?').join(',');
    sql.prepare(`DELETE FROM kernel_meta WHERE key IN (${placeholders})`).run(...RESTORE_KERNEL_META_KEYS);
  }
}

function displayMeta(row: BackupRow, inbox: boolean, schedule?: ReturnType<typeof validateInboxSchedule>) {
  const meta: BackupRow = {};
  const keys = inbox
    ? ['text', 'about', 'issueId', 'replyTo', 'status', 'turnId', 'signal', 'requestRef']
    : [
        'issue', 'about', 'topic', 'topicSource', 'scope', 'content', 'to', 'replyTo',
        'turnId', 'senderId', 'inboxKind', 'pinnedBy', 'unpinnedBy', 'unpinReason', 'supersededBy',
      ];
  for (const key of keys) {
    if (typeof row[key] === 'string') meta[key] = row[key];
  }
  if (inbox && row.needsReply === true) meta.needsReply = true;
  if (inbox && row.hasBody === true) meta.body = row.text;
  if (inbox && row.cc === true) meta.cc = true;
  if (inbox && row.cancelled === true) meta.cancelled = true;
  if (schedule) meta._schedule = schedule;
  if (!inbox && typeof row.directReply === 'boolean') meta.directReply = row.directReply;
  if (!inbox && row.pinned === 1) meta.systemPin = true;
  else if (!inbox && row.systemPin === false) meta.systemPin = false;
  if (!inbox && Number.isSafeInteger(row.inboxSeq)) meta.inboxSeq = row.inboxSeq;
  if (!inbox) {
    for (const tsKey of ['pinnedAt', 'unpinnedAt', 'validAt', 'invalidAt', 'supersededAt']) {
      if (row[tsKey] !== undefined && row[tsKey] !== null) {
        check(typeof row[tsKey] === 'number' && Number.isSafeInteger(row[tsKey]) && row[tsKey] >= 0);
        meta[tsKey] = row[tsKey];
      }
    }
    if (row.sources !== undefined && row.sources !== null) {
      check(Array.isArray(row.sources));
      const sources: string[] = [];
      for (const src of row.sources) {
        check(typeof src === 'string');
        sources.push(src);
      }
      meta.sources = sources;
    }
  }
  if (row.attachmentUrls !== undefined) {
    check(Array.isArray(row.attachmentUrls));
    const seen = new Set<string>();
    for (const url of row.attachmentUrls) {
      check(typeof url === 'string');
      // Preserve display links to omitted legacy files without interpreting them as paths.
      const kind = /^\/api\/(images|files|attachments)\/[^/]+$/.exec(url)?.[1];
      check(kind);
      const list = (meta[kind] ??= []) as string[];
      const canonical = portableUploadKey(url)?.url ?? url;
      if (!seen.has(canonical)) list.push(canonical);
      seen.add(canonical);
    }
  }
  return JSON.stringify(meta);
}

function conflict(): never {
  throw new Error('RESTORE_CONFLICT: restore requires empty history and unused filenames');
}

// Existing installations own their root's runtime settings. Rebind only
// identity fields in the imported history, never the user's prose.
const actorReferences = [
  'actor_id', 'project_id', 'assignee_id', 'created_by', 'sender_id', 'target_actor_id',
  'resolved_by', 'closed_by', 'from_actor', 'pinnedBy', 'unpinnedBy', 'senderId', 'to',
];

function checkActorId(id: unknown): asserts id is string {
  check(typeof id === 'string' && id && id.trim() === id && !/[\x00-\x1f]/.test(id) && !isTrustedOwnerSenderId(id));
}

export function restoreWorkspaceInTx(db: KernelDb, target: WorkspaceRestore,
  onRollback: (hook: () => void) => void, defaultRoot?: string) {
  check(target && path.resolve(target.workspace) === path.resolve(db.dbPath));
  db.ensureSoloBatch?.();
  const dir = restoreDir(target);
  check(fs.lstatSync(dir).isDirectory());
  const sql = db.raw;
  const assertDestinationHistoryEmpty = () => {
    for (const [key, [table]] of Object.entries(schema)) {
      // The destination owns its root and can already contain local actors.
      // Never overwrite one or bind imported history to a conflicting identity.
      if (key !== 'actors' && sql.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get()) conflict();
    }
  };
  assertDestinationHistoryEmpty();
  const selectRoot = sql.prepare("SELECT id,work_dir FROM actors WHERE kind='root' ORDER BY updated_at DESC, rowid LIMIT 1");
  const initialRoot = selectRoot.get();
  const workDir = initialRoot?.work_dir ?? defaultRoot;
  const uploads = canonicalizeExistingRootPrefix(resolveUploadDir({ dbPath: db.dbPath, uploadsDir: target.uploadsDir }));
  const legacy = canonicalizeExistingRootPrefix(
    resolveAttachmentsDir({ dbPath: db.dbPath, attachmentsDir: target.attachmentsDir }),
  );
  const releaseActiveToken = markActiveRestoreToken(target.token);
  const staging = beginWorkspaceStaging(
    db,
    'restore',
    (hook) => {
      onRollback(() => {
        try {
          hook();
        } finally {
          releaseActiveToken();
        }
      });
    },
    { dir, token: target.token },
  );
  let metaWriteCount = 0;
  const install = (file: string, source: string | Buffer) => {
    const staged = staging.stagePath(file);
    if (fs.lstatSync(file, { throwIfNoEntry: false }) || fs.lstatSync(staged, { throwIfNoEntry: false })) conflict();
    if (typeof source === 'string') {
      try {
        fs.linkSync(source, staged);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EMLINK' && code !== 'ENOSYS' && code !== 'ENOTSUP') {
          throw err;
        }
        fs.writeFileSync(staged, fs.readFileSync(source), { flag: 'wx', mode: 0o600, flush: true });
      }
    } else {
      metaWriteCount += 1;
      fs.writeFileSync(staged, source, { flag: 'wx', mode: 0o600, flush: metaWriteCount <= 128 });
    }
  };
  const reports = { root: '', paths: [] as string[] };
  const packagedReportPaths = new Set<string>();
  const sourceRoot: { id: string; name: string; model: string | null } = { id: 'root', name: 'Leaf', model: null };
  let hasSourceRoot = false;
  let files = 0, issues = 0, messages = 0;
  const restoreNow = Date.now();

  // Stage files outside BEGIN IMMEDIATE (using zero-copy same-dev hardlinks) so disk I/O
  // neither holds the SQLite write lock nor duplicates payload blocks on the same volume.
  const stageFilesOutsideLock = () => {
    let resolvedReportBase: string | null = null;
    for (const [key, row] of records(dir)) {
      if (key === 'rootActor') {
        check(!hasSourceRoot);
        checkActorId(row.id);
        check(typeof row.name === 'string' && (row.model == null || typeof row.model === 'string'));
        sourceRoot.id = row.id;
        sourceRoot.name = row.name;
        sourceRoot.model = row.model ?? null;
        hasSourceRoot = true;
        continue;
      }
      if (key !== 'reportFiles' && key !== 'attachments') continue;
      const source = path.join(dir, String(++files));
      const stat = fs.lstatSync(source);
      check(stat.isFile() && stat.nlink === 1 && stat.size === row.size && stat.size <= 25 * 1024 ** 2);
      if (key === 'reportFiles') {
        if (!resolvedReportBase) {
          const canonicalWorkDir =
            typeof workDir === 'string' && workDir ? canonicalizeExistingRootPrefix(workDir) : (workDir as string);
          const workspace = validateExistingWritableMountDirSync(canonicalWorkDir);
          const rawBase = workspace && isGitWorkspace(workspace) ? db.reportWorkspace('ensure') : workspace;
          check(rawBase);
          resolvedReportBase = canonicalizeExistingRootPrefix(rawBase);
        }
        check(isBackupReportPath(row.path));
        const normalizedRelPath = row.path.replaceAll('\\', '/');
        packagedReportPaths.add(normalizedRelPath);
        install(path.join(resolvedReportBase, row.path), source);
        if (isIndexableDeliverablePath(row.path)) {
          reports.root = resolvedReportBase;
          reports.paths.push(row.path);
        }
      } else {
        const { kind, id } = uploadKey(row.url);
        if (kind === 'attachments') install(path.join(legacy, id), source);
        else {
          if (resolveUpload(String(row.url), uploads)) conflict();
          check(typeof row.name === 'string' && typeof row.mime === 'string');
          const name = path.win32.basename(row.name).replace(/[\x00-\x1f]/g, '_').slice(0, 255);
          const meta = { id, name, size: stat.size, mime: row.mime, ext: '.bin', createdAt: Date.now() };
          install(path.join(uploads, kind, id + '.bin'), source);
          install(path.join(uploads, kind, id + '.meta.json'), Buffer.from(JSON.stringify(meta)));
        }
      }
    }
  };
  if (db.suspendCleanTransaction) {
    db.suspendCleanTransaction(stageFilesOutsideLock);
  } else {
    stageFilesOutsideLock();
  }

  // Re-verify empty destination tables and root workspace binding after re-acquiring BEGIN IMMEDIATE.
  assertDestinationHistoryEmpty();
  clearRestoreEpoch(sql);
  const root = selectRoot.get();
  if (root?.id !== initialRoot?.id || (root?.work_dir ?? defaultRoot) !== workDir) conflict();
  const rootId = typeof root?.id === 'string' ? root.id : sourceRoot.id;
  if (!root && (defaultRoot || hasSourceRoot)) {
    // The offline CLI can restore before the first kernel bootstrap. Keep
    // subsequent exports and first startup on this same local workspace.
    const inserted = sql.prepare("INSERT INTO actors(id,kind,name,model,work_dir,updated_at) VALUES (?,'root',?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(rootId, sourceRoot.name, sourceRoot.model, defaultRoot ?? null, Date.now());
    if (!inserted.changes) conflict();
  }
  const rebindRoot = hasSourceRoot && sourceRoot.id !== rootId;
  if (rebindRoot && sql.prepare('SELECT 1 FROM actors WHERE id=?').get(sourceRoot.id)) conflict();

  const statements = new Map<string, { fields: string[]; insert: StatementSync }>();
  const allSchema = { ...schema, ...optionalSchema };
  for (const [key, [table, columns]] of Object.entries(allSchema)) {
    const fields = columns.split(' ');
    statements.set(key, { fields, insert: sql.prepare(
      `INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})
       ${key === 'actors' ? 'ON CONFLICT(id) DO NOTHING' : ''}`) });
  }

  const legacyMemories: BackupRow[] = [];
  let requestMax: Map<string, number> | undefined;
  for (const [key, row] of records(dir)) {
    if (key === 'reportFiles' || key === 'attachments' || key === 'rootActor') {
      continue;
    }
    if (key === 'deletedIssueMax') {
      check(Number.isSafeInteger(row.num) && Number(row.num) > 0 && Number(row.num) < Number.MAX_SAFE_INTEGER);
      recordDeletedIssueMax(sql, Number(row.num));
      continue;
    }
    if (key === 'deletedRequestMax') {
      check(typeof row.issue_id === 'string' && /^I[1-9]\d*$/.test(row.issue_id));
      check(Number.isSafeInteger(row.num) && Number(row.num) > 0 && Number(row.num) < Number.MAX_SAFE_INTEGER);
      requestMax ??= readDeletedRequestMaxMap(sql);
      requestMax.set(row.issue_id, Math.max(requestMax.get(row.issue_id) ?? 0, Number(row.num)));
      continue;
    }
    if (rebindRoot) {
      for (const field of actorReferences) if (row[field] === sourceRoot.id) row[field] = rootId;
      if (key === 'actors' && row.parent_id === sourceRoot.id) row.parent_id = rootId;
    }
    if (key === 'memories') {
      check(
        typeof row.id === 'string' && row.id.length > 0 &&
        (row.scope == null || typeof row.scope === 'string') &&
        typeof row.topic === 'string' &&
        typeof row.content === 'string' &&
        Number.isSafeInteger(row.created_at) &&
        Number.isSafeInteger(row.updated_at),
      );
      legacyMemories.push(row);
      continue;
    }
    const statement = statements.get(key);
    check(statement);
    if (key === 'actors') {
      checkActorId(row.id);
      check(row.id.toLowerCase() !== 'root' && row.id !== sourceRoot.id);
      check(row.kind === 'worker' || row.kind === 'project' || row.kind === 'command');
      // v3 exports used project/command for non-root actors. Normalize those
      // historical roles to the current worker role while preserving the row.
      row.kind = 'worker';
      check(typeof row.name === 'string' && Number.isSafeInteger(row.updated_at));
      for (const field of ['parent_id', 'project_id', 'issue_id', 'model']) {
        check(row[field] == null || typeof row[field] === 'string');
      }
      row.status = 'exited';
    } else if (key === 'issues') {
      check(Number.isSafeInteger(row.num) && Number(row.num) > 0 && row.id === 'I' + row.num);
      row.notify_at ??= 0;
      check(Number.isSafeInteger(row.notify_at) && Number(row.notify_at) >= 0);
      check(row.owner_signal == null || normalizeOwnerSignal(row.owner_signal) === row.owner_signal);
      check(row.defer_until == null || (Number.isSafeInteger(row.defer_until) && normalizeDeferUntil(row.defer_until) === row.defer_until));
      const meta: BackupRow = {};
      for (const field of ['result', 'stage', 'reason', 'deferReason', 'specState', 'decidedBy', 'note']) {
        if (typeof row[field] === 'string') meta[field] = row[field];
      }
      for (const field of ['bodyUpdatedAt', 'validAt', 'invalidAt', 'cancelledAt', 'closedAt']) {
        if (row[field] !== undefined && row[field] !== null) {
          check(typeof row[field] === 'number' && Number.isSafeInteger(row[field]) && row[field] > 0);
          meta[field] = row[field];
        }
      }
      if (typeof row.revisitAt === 'string' || Number.isSafeInteger(row.revisitAt)) meta.revisitAt = row.revisitAt;
      else if (row.revisitAt && typeof row.revisitAt === 'object') {
        const { at, reason } = row.revisitAt as BackupRow;
        check(typeof at === 'string' || Number.isSafeInteger(at));
        meta.revisitAt = { at, reason: typeof reason === 'string' ? reason : undefined };
      }
      // Current exports flatten issue metadata into dedicated fields. Keep the
      // closed unread markers when a backup contains them directly, and let the
      // owner_issue_state reconciliation below restore the canonical manual
      // unread marker for normal v3 exports.
      if (isClosedIssueStatus(String(row.status))) {
        for (const field of ['closedUnread', 'closedManualUnread']) {
          const value = row[field];
          if (value === true || value === 1) meta[field] = true;
        }
        if (typeof row.meta === 'string') {
          try {
            const rawMeta = JSON.parse(row.meta) as unknown;
            if (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
              for (const field of ['closedUnread', 'closedManualUnread']) {
                const value = (rawMeta as Record<string, unknown>)[field];
                if (value === true || value === 1) meta[field] = true;
              }
            }
          } catch {
            // The exporter's selected fields remain authoritative when legacy
            // metadata is malformed.
          }
        }
      }
      row.meta = JSON.stringify(meta);
      issues++;
    } else if (key === 'ownerRequests') {
      check(Number.isSafeInteger(row.inbox_seq) && Number(row.inbox_seq) > 0 &&
        Number.isSafeInteger(row.request_num) && Number(row.request_num) > 0);
    } else if (key === 'ownerIssueState') {
      check(row.tab_seen_json == null || typeof row.tab_seen_json === 'string');
      row.tab_seen_json = JSON.stringify(parseTabSeenJson(row.tab_seen_json));
    } else if (key === 'inbox') {
      check(Number.isSafeInteger(row.seq) && Number(row.seq) > 0 && typeof row.text === 'string');
      check(row.deliver_at == null || Number.isSafeInteger(row.deliver_at));
      check(row.drained_at == null || Number.isSafeInteger(row.drained_at));
      check(row.delivered_at == null || Number.isSafeInteger(row.delivered_at));
      check(row.console_seen_at == null || Number.isSafeInteger(row.console_seen_at));
      // A restore must never enqueue an old command or already-due message.
      // Keep an undelivered future timer intact so it remains visible and can
      // fire after the restored workspace is reopened.
      const preserveFutureTimer =
        row.cancelled !== true &&
        row.drained_at == null &&
        row.delivered_at == null &&
        Number.isSafeInteger(row.deliver_at) &&
        Number(row.deliver_at) > restoreNow;
      let schedule;
      if (preserveFutureTimer) {
        if (row._schedule !== undefined) {
          try {
            schedule = validateInboxSchedule(row._schedule, restoreNow, {
              minPeriodMs: parsePositiveMs(process.env.LEAF_MIN_PERIOD_MS, MIN_PERIODIC_INTERVAL_MS),
            });
          } catch { check(false); }
          if (schedule.kind === 'periodic') check(Number.isSafeInteger(schedule.everyMs));
          if (rebindRoot && schedule.kind === 'conditional') {
            for (const clause of schedule.condition.clauses) {
              if (clause.kind === 'agent_idle' && clause.actorId === sourceRoot.id) clause.actorId = rootId;
            }
          }
        }
        row.delivered_at = null;
        row.console_seen_at = null;
      } else {
        row.delivered_at ??= restoreNow;
        // Explicit null is unread. Earlier backups omitted this column entirely.
        if (row.console_seen_at === undefined) row.console_seen_at = restoreNow;
        row.drained_at ??= row.delivered_at;
      }
      row.payload = displayMeta(row, true, schedule);
      messages++;
    } else if (key === 'messages') {
      row.meta = displayMeta(row, false);
      messages++;
    } else if (key === 'closeEvents') check(Number.isSafeInteger(row.id) && Number(row.id) > 0);
    else if (key === 'apiSpend') {
      check(typeof row.accounting_id === 'string' && row.accounting_id.trim() === row.accounting_id && row.accounting_id);
      check(typeof row.actor_id === 'string' && row.actor_id.trim() === row.actor_id && row.actor_id);
      check(Number.isSafeInteger(row.cost_microcents) && Number(row.cost_microcents) >= 0);
      check(Number.isSafeInteger(row.cost_cents) && Number(row.cost_cents) >= 0);
      check(Number.isSafeInteger(row.remainder) && Number(row.remainder) >= -500000 && Number(row.remainder) < 500000);
      check(Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
      check(typeof row.meta === 'string');
    } else if (key === 'providerSpendAccounting') {
      check(typeof row.accounting_id === 'string' && row.accounting_id.trim() === row.accounting_id && row.accounting_id);
      check(typeof row.actor_id === 'string' && row.actor_id.trim() === row.actor_id && row.actor_id);
      check(typeof row.turn_id === 'string' && row.turn_id.trim() === row.turn_id && row.turn_id);
      check(Number.isSafeInteger(row.lease_epoch) && Number(row.lease_epoch) >= 0);
      check(row.kind === 'main' || row.kind === 'discarded_stale' || row.kind === 'auto_compact');
      for (const field of ['cost_cents', 'input_tokens', 'output_tokens']) {
        check(Number.isSafeInteger(row[field]) && Number(row[field]) >= 0);
      }
      check(Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
    } else if (key === 'actorSpendTombstones') {
      check(typeof row.actor_id === 'string' && row.actor_id.trim() === row.actor_id && row.actor_id);
      check(row.project_id == null || typeof row.project_id === 'string');
      check(Number.isSafeInteger(row.spent_cents) && Number(row.spent_cents) >= 0);
      check(Number.isSafeInteger(row.deleted_at) && Number(row.deleted_at) >= 0);
    } else if (key === 'deliverables') {
      check(typeof row.file_path === 'string' && !/(?:^|[\\/])\.\.(?:[\\/]|$)|[\x00-\x1f]/.test(row.file_path));
      // F-01: Non-relative historical paths and unbundled relative paths must never trigger
      // startup backfill disk reads; packaged reportFiles are reindexed after publish.
      if (!isRelativeDeliverablePath(row.file_path)) {
        row.content_mtime = 0;
      } else if (row.content_excerpt || !packagedReportPaths.has(row.file_path.replaceAll('\\', '/'))) {
        row.content_mtime ??= 0;
      }
    }
    const result = statement.insert.run(...statement.fields.map(field => {
      const v = row[field] ?? null;
      check(v === null || typeof v === 'string' || typeof v === 'number' && Number.isSafeInteger(v));
      return v;
    }));
    if (key === 'actors' && !result.changes) conflict();
    const rowid = Number(result.lastInsertRowid);
    if (key === 'inbox') indexInboxInTx(sql, { seq: rowid, senderId: String(row.sender_id),
      targetActorId: String(row.target_actor_id), refId: row.ref_id as string | null,
      kind: String(row.kind), payload: String(row.payload), isNew: true });
    if (key === 'messages') indexMessageMetaInTx(sql, { rowid, id: String(row.id), role: String(row.role),
      kind: String(row.kind), actorId: String(row.actor_id), summary: String(row.summary), meta: String(row.meta), isNew: true });
    if (key === 'deliverables') indexDeliverableInTx(sql, { rowid, sourceKind: String(row.source_kind),
      sourceId: String(row.source_id), fileN: Number(row.file_n), filePath: String(row.file_path),
      fileName: String(row.file_name), fromActor: String(row.from_actor), title: String(row.title), preExtractedBody: null });
  }
  if (requestMax) upsertKernelMeta(sql, DELETED_REQUEST_MAX_KEY, JSON.stringify(Object.fromEntries(requestMax)), restoreNow);
  if (legacyMemories.length > 0) {
    const insLegacyNote = sql.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
       VALUES (?, ?, NULL, 'system', 'note', ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    );
    for (const mem of legacyMemories) {
      const id = String(mem.id);
      const scope = typeof mem.scope === 'string' && mem.scope.trim() ? mem.scope.trim() : 'global';
      const topic = String(mem.topic);
      const content = String(mem.content);
      const createdAt = Number(mem.created_at);
      const updatedAt = Number(mem.updated_at);
      const meta = JSON.stringify({
        topic,
        scope,
        content,
        systemPin: true,
        pinnedBy: rootId,
        pinnedAt: updatedAt,
      });
      const res = insLegacyNote.run(id, rootId, topic || content.slice(0, 80), createdAt, meta);
      if (res.changes) {
        messages++;
        indexMessageMetaInTx(sql, {
          rowid: Number(res.lastInsertRowid),
          id,
          role: 'system',
          kind: 'note',
          actorId: rootId,
          summary: topic || content.slice(0, 80),
          meta,
          isNew: true,
        });
      }
    }
  }
  // owner_issue_state is the source of truth for a manual unread pin. Closed
  // issues need the mirrored metadata flag for the Owner rail projection to
  // retain that pin across a restore.
  const closedManualUnreadRows = sql.prepare(`
    SELECT i.id, i.meta, i.status, s.manual_unread
    FROM issues i
    JOIN owner_issue_state s ON s.issue_id = i.id
    WHERE i.status IN ('done', 'cancelled')
  `).all() as Array<{ id: string; meta: string; status: string; manual_unread: number }>;
  for (const row of closedManualUnreadRows) {
    let meta: BackupRow;
    try {
      const parsed = JSON.parse(row.meta) as unknown;
      meta = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as BackupRow : {};
    } catch {
      meta = {};
    }
    const manualUnread = Number(row.manual_unread) === 1;
    const hasFlag = meta.closedManualUnread === true;
    if (manualUnread && !hasFlag) {
      meta.closedManualUnread = true;
    } else if (!manualUnread && Object.prototype.hasOwnProperty.call(meta, 'closedManualUnread')) {
      delete meta.closedManualUnread;
    } else {
      continue;
    }
    sql.prepare('UPDATE issues SET meta = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
  }
  for (const { id } of sql.prepare('SELECT id FROM issues').iterate()) indexIssueByIdInTx(sql, String(id));
  upsertKernelMeta(sql, 'db_epoch', randomUUID(), Date.now());
  const rawPublish = staging.seal(reports);
  if (!rawPublish) {
    releaseActiveToken();
    return { issues, messages, publish: rawPublish };
  }
  return {
    issues,
    messages,
    publish: () => {
      try {
        rawPublish();
      } finally {
        releaseActiveToken();
      }
    },
  };
}

export function restoreWorkspaceOffline(target: WorkspaceRestore, defaultRoot: string) {
  const db = openKernelDb(target.workspace);
  try {
    const errors = reconcileWorkspaceStaging(db, 'restore', target.token);
    if (errors.length) throw new Error(errors.join('\n'));
    let undo: (() => void) | undefined;
    let outcome: ReturnType<typeof restoreWorkspaceInTx>;
    try {
      outcome = db.inTransaction(() => restoreWorkspaceInTx(db, target, fn => { undo = fn; }, defaultRoot));
    } catch (err) {
      undo?.();
      throw err;
    }
    // Never run rollback after COMMIT, even if publication needs startup replay.
    outcome.publish?.();
    return { issues: outcome.issues, messages: outcome.messages };
  } finally { db.close(); }
}

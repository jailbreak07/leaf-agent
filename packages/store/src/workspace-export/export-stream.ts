import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  isWindowsPathLike,
  portableUploadKey,
  readFileSafelyForUpload,
  resolveAttachmentsDir,
  resolveConfiguredPath,
  resolveUploadDir,
  UploadSecurityError,
} from '../../../platform/src/index.ts';
import type { TraceIndexRow } from '../cas-ro.ts';
import { openReadOnlyDb } from '../db.ts';
import { DIRECT_WORKER_TURNS_SQL } from '../gateway-rounds-ro.ts';
import { databaseReportWorkspace } from '../host-deliverables.ts';
import { exportTableQueries, projectAndCleanExportRow } from './queries-and-projection.ts';
import { clean, redactExportPayloadBuffer } from './redaction.ts';
import {
  backupReportRenames,
  MAX_ATTACHMENTS,
  MAX_FILE_BYTES,
  normalizeWorkspaceRootKey,
  remapReportText,
  resolveRealDirectoryOrNull,
  samePlatformPath,
  type BackupReportScope,
  type ExportOptions,
  type MatchReport,
  type UploadRef,
} from './report-paths.ts';
import { queryBackupReportScope, scopeHasNewEntries, selectBackupReports } from './report-selection.ts';
import { ExportTableSpool } from './spool.ts';
import {
  disambiguateCaseCollidingUploadUrl,
  readAttachment,
  referencedUploads,
  rewriteRowUploadUrls,
} from './uploads.ts';

// Capture a consistent SQLite read snapshot into a bounded spool, COMMIT and close SQLite
// immediately so slow consumers never pin WAL aReadMark, then stream bounded chunks.
export async function* exportWorkspace(dbPath: string, options: ExportOptions = {}): AsyncGenerator<Buffer> {
  const db = openReadOnlyDb(dbPath);
  const spool = new ExportTableSpool();
  let txOpen = false;
  let dbClosed = false;
  try {
    const chunkBytes = 64 * 1024;
    const legacy = resolveAttachmentsDir({ dbPath, attachmentsDir: options.attachmentsDir });
    const realLegacy = resolveRealDirectoryOrNull(legacy);
    const uploads = options.includeAttachments
      ? resolveUploadDir({ dbPath, uploadsDir: options.uploadsDir })
      : '';
    const realUploads = uploads ? resolveRealDirectoryOrNull(uploads) : null;
    const urls = new Map<string, UploadRef>();
    const exportUrlByOriginal = new Map<string, string>();
    const claimedUploadLower = new Set<string>();
    const renamedUploads = new Map<string, string>();
    let unsupported = 0;
    const embedded = new Set<string>();
    let truncated = false;
    // Scan and hash report files on disk BEFORE opening the SQLite read snapshot
    // so filesystem traversal never pins WAL aReadMark or blocks checkpoints.
    const queryWorkDirs = () =>
      (
        db
          .prepare(
            `SELECT DISTINCT work_dir FROM actors
             WHERE kind='root' AND trim(work_dir)<>''`,
          )
          .all() as Array<{ work_dir: unknown }>
      ).map((row) => String(row.work_dir));
    const emptyScope: BackupReportScope = {
      issueIds: new Set(),
      nonIssuePaths: new Set(),
      nonIssueDirs: new Set(),
    };
    const preRoots = options.includeAttachments ? queryWorkDirs() : [];
    const sourceRoots = new Set<string>();
    const registerRoots = (roots: string[]) => {
      for (const root of roots) {
        if (!path.isAbsolute(root) && !isWindowsPathLike(root)) continue;
        const absolute = resolveConfiguredPath(root);
        const normAbs = normalizeWorkspaceRootKey(absolute);
        if (normAbs) sourceRoots.add(normAbs);
        const real = resolveRealDirectoryOrNull(absolute);
        if (real) {
          const normReal = normalizeWorkspaceRootKey(real);
          if (normReal) sourceRoots.add(normReal);
        }
      }
    };
    if (options.includeAttachments) {
      const managed = databaseReportWorkspace(db, options.env);
      registerRoots([...preRoots, ...(options.historicalWorkFileRoots ?? []), ...(managed ? [managed] : [])]);
    }
    const matches: MatchReport = root => sourceRoots.has(normalizeWorkspaceRootKey(root));
    const preScope = options.includeAttachments ? queryBackupReportScope(db, matches) : emptyScope;
    let { selected, omitted, complete: reportsComplete, directories } = await selectBackupReports(
      db,
      dbPath,
      options,
      preRoots,
      preScope,
    );

    db.exec('BEGIN');
    txOpen = true;
    if (options.includeAttachments) {
      const txRoots = queryWorkDirs();
      const txScope = queryBackupReportScope(db, matches);
      const preRootSet = new Set(preRoots);
      if (txRoots.some((r) => !preRootSet.has(r)) || scopeHasNewEntries(preScope, txScope)) {
        db.exec('ROLLBACK');
        txOpen = false;
        registerRoots(txRoots);
        ({ selected, omitted, complete: reportsComplete, directories } = await selectBackupReports(
          db,
          dbPath,
          options,
          txRoots,
          queryBackupReportScope(db, matches),
        ));
        db.exec('BEGIN');
        txOpen = true;
      }
    }
    // Phase 1: Strictly synchronous read snapshot inside BEGIN...COMMIT (zero awaits).
    // Spool raw rows into bounded memory/temp storage, then COMMIT and close SQLite
    // immediately so WAL aReadMark is never held across event-loop yields.
    const exportedAt = new Date().toISOString();
    const deleted = db.prepare("SELECT val FROM kernel_meta WHERE key='deleted_issue_max'").get();
    const deletedIssueMax = deleted ? Number(deleted.val) : null;
    const root = options.includeAttachments ? db.prepare(
      "SELECT id,name,model FROM actors WHERE kind='root' ORDER BY updated_at DESC, rowid LIMIT 1",
    ).get() : undefined;
    const tableEntries = Object.entries(exportTableQueries(!!options.includeAttachments, options.includeCliHistory === true));
    const tableNames = tableEntries.map(([name]) => name);
    let hasWorkerMeta = false;
    const neededTraceIds = new Set<string>();
    for (const [name, query] of tableEntries) {
      let batchJson = `["${name}",[`;
      let batchRows = 0;
      for (const result of db.prepare(query).iterate()) {
        if (options.includeAttachments && name === 'messages' && typeof result.worker_meta === 'string') {
          hasWorkerMeta = true;
          if (typeof result.trace_id === 'string' && result.trace_id) {
            neededTraceIds.add(result.trace_id);
          }
        }
        batchJson += (batchRows === 0 ? '' : ',') + JSON.stringify(result);
        batchRows++;
        if (batchJson.length >= chunkBytes || batchRows >= 256) {
          batchJson += ']]\n';
          spool.write(batchJson);
          batchJson = `["${name}",[`;
          batchRows = 0;
        }
      }
      if (batchRows > 0) {
        batchJson += ']]\n';
        spool.write(batchJson);
      }
    }
    const directTurns = new Set<string>();
    const traceIndexById = new Map<string, TraceIndexRow>();
    if (options.includeAttachments && hasWorkerMeta) {
      for (const row of db.prepare(`SELECT DISTINCT actor_id, turn_id FROM (${DIRECT_WORKER_TURNS_SQL})`).all() as Array<{
        actor_id: unknown;
        turn_id: unknown;
      }>) {
        if (typeof row.actor_id === 'string' && typeof row.turn_id === 'string') {
          directTurns.add(`${row.actor_id}\0${row.turn_id}`);
        }
      }
      if (
        neededTraceIds.size > 0 &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trace_index'").get()
      ) {
        const traceStmt = db.prepare(
          `SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
           FROM trace_index
           WHERE id = ?`,
        );
        for (const traceId of neededTraceIds) {
          const row = traceStmt.get(traceId) as TraceIndexRow | undefined;
          if (row) traceIndexById.set(traceId, row);
        }
      }
    }
    spool.finishWriting();
    db.exec('COMMIT');
    txOpen = false;
    db.close();
    dbClosed = true;

    // Phase 2: Async redaction, transformation, and bounded-chunk streaming outside SQLite.
    let pending = `{"version":${options.includeAttachments ? 3 : 1},"exportedAt":"${exportedAt}"`;
    if (root) {
      const rootActor = { id: clean(String(root.id)), name: clean(String(root.name)),
        model: typeof root.model === 'string' ? clean(root.model) : null };
      pending += ',"rootActor":' + JSON.stringify(rootActor);
    }
    if (deletedIssueMax !== null) pending += `,"deletedIssueMax":${JSON.stringify(deletedIssueMax)}`;
    let count = 0;
    async function* flush() {
      const bytes = Buffer.from(pending);
      pending = '';
      count = 0;
      for (let i = 0; i < bytes.length; i += chunkBytes) {
        yield bytes.subarray(i, i + chunkBytes);
        await setImmediate();
      }
    }
    const renamed = backupReportRenames(selected.keys(), directories);
    const renamedPaths = new Set(renamed.values());
    const projectionCtx = {
      includeAttachments: !!options.includeAttachments,
      directTurns,
      replyContext: {
        tracesDir: options.tracesDir ?? path.join(path.dirname(dbPath), 'traces'),
        lookupTraceIndex: (id: string) => traceIndexById.get(id),
      },
      renamed,
      renamedPaths,
      matches,
      selected,
      embedded,
    };
    let tableIdx = 0;
    let inTable = false;
    let first = true;
    for await (const [name, rows] of spool.readBatches(chunkBytes)) {
      while (tableIdx < tableNames.length && tableNames[tableIdx] !== name) {
        if (inTable) {
          pending += ']';
          inTable = false;
        } else {
          pending += `,"${tableNames[tableIdx]}":[]`;
        }
        tableIdx++;
      }
      if (!inTable) {
        pending += `,"${name}":[`;
        inTable = true;
        first = true;
      }
      for (const row of rows) {
        const payload = projectAndCleanExportRow(name, row, projectionCtx);
        if (options.includeAttachments && name !== 'deliverables') {
          const refs = new Set<string>();
          for (const ref of referencedUploads(row, payload, legacy, realLegacy, uploads, realUploads)) {
            const key = ref && portableUploadKey(ref.url);
            if (!ref || !key || clean(ref.url) !== ref.url || clean(key.id) !== key.id) {
              if (unsupported < MAX_ATTACHMENTS) unsupported++;
              else truncated = true;
              continue;
            }
            const { url } = key;
            let exportUrl = exportUrlByOriginal.get(url);
            if (!exportUrl && urls.size >= MAX_ATTACHMENTS) {
              truncated = true;
              continue;
            }
            if (!exportUrl) {
              exportUrl = disambiguateCaseCollidingUploadUrl(url, claimedUploadLower);
              exportUrlByOriginal.set(url, exportUrl);
              if (exportUrl !== url) {
                renamedUploads.set(url, exportUrl);
              }
            }
            const prev = urls.get(exportUrl);
            if (!prev || ref.source || ref.legacyDiskName || ref.sha256) {
              urls.set(exportUrl, {
                ...prev,
                ...ref,
                url: exportUrl,
                lookupUrl: url,
                sha256: key.kind === 'images' ? key.id : (ref.sha256 ?? prev?.sha256),
              });
            }
            refs.add(exportUrl);
          }
          if (refs.size) row.attachmentUrls = [...refs];
          rewriteRowUploadUrls(row, renamedUploads);
        }
        pending += (first ? '' : ',') + JSON.stringify(row);
        first = false;
        count++;
        if (pending.length >= chunkBytes || count >= 256) {
          yield* flush();
        }
      }
    }
    if (inTable) {
      pending += ']';
      inTable = false;
      tableIdx++;
    }
    while (tableIdx < tableNames.length) {
      pending += `,"${tableNames[tableIdx]}":[]`;
      tableIdx++;
    }
    spool.cleanup();

    if (options.includeAttachments) {
      let complete = !truncated && reportsComplete;
      let first = true;
      async function* append(
        fields: Record<string, unknown>,
        bytes?: Buffer,
        expectedHash?: string,
        redactOpts?: { filename?: string; preserveDeliverableRefs?: boolean },
      ) {
        let hash = bytes && expectedHash ? createHash('sha256').update(bytes).digest('hex') : undefined;
        if (hash && expectedHash && hash !== expectedHash) {
          fields.omitted = 'changed';
          bytes = undefined;
          hash = undefined;
        }
        if (bytes && redactOpts) {
          const redactedBytes = redactExportPayloadBuffer(
            bytes,
            redactOpts.filename,
            redactOpts.preserveDeliverableRefs ? text => remapReportText(text, renamed, matches) : undefined,
          );
          if (redactedBytes !== bytes) {
            if (redactedBytes.length > MAX_FILE_BYTES) {
              fields.omitted = 'file_limit';
              bytes = undefined;
              hash = undefined;
            } else {
              bytes = redactedBytes;
              hash = undefined;
            }
          }
        }
        if (bytes && !hash) {
          hash = createHash('sha256').update(bytes).digest('hex');
        }
        pending += (first ? '' : ',') + JSON.stringify(fields).slice(0, -1);
        first = false;
        if (bytes) {
          pending += `,"size":${bytes.length},"sha256":"${hash}","base64":"`;
          for (let i = 0; i < bytes.length; i += 48 * 1024) {
            pending += bytes.toString('base64', i, i + 48 * 1024);
            yield* flush();
          }
          pending += '"';
        } else complete = false;
        pending += '}';
        if (++count >= 16 || pending.length >= chunkBytes) yield* flush();
      }
      pending += ',"attachments":[';
      for (const [url, ref] of urls) {
        const { buffer, ...entry } = readAttachment(ref, uploads, legacy);
        const canRedactAttachment = !url.startsWith('/api/images/') && !url.startsWith('/api/attachments/');
        yield* append(
          { url, ...entry },
          buffer,
          ref.sha256,
          canRedactAttachment
            ? { filename: typeof entry.name === 'string' ? entry.name : undefined }
            : undefined,
        );
      }
      for (let i = 0; i < unsupported; i++) yield* append({ omitted: 'unsupported' });
      pending += '],"reportFiles":[';
      first = true;
      for (const entry of omitted) {
        embedded.delete(entry.path);
        if (entry.omitted === 'unsupported') entry.path = clean(entry.path);
        yield* append(entry);
      }
      for (const [file, { root, sha256: expectedSha256 }] of selected) {
        const destination = renamed.get(file) ?? file;
        let buffer: Buffer;
        try {
          const source = path.join(root, file);
          if (!samePlatformPath(fs.realpathSync(source), source)) throw new Error('Report path changed');
          ({ buffer } = readFileSafelyForUpload(source, {
            allowRoots: [path.join(root, 'deliverables')], maxBytes: MAX_FILE_BYTES,
          }));
        } catch (err) {
          const omittedReason =
            err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE' ? 'file_limit' : 'unavailable';
          yield* append({ path: destination, omitted: omittedReason });
          continue;
        }
        yield* append({ path: destination }, buffer, expectedSha256, {
          filename: destination,
          preserveDeliverableRefs: true,
        });
      }
      for (const file of embedded) yield* append({ path: file, omitted: 'unavailable' });
      // Keep the completion flag last so clients can inspect just the tail.
      pending += `],"attachmentListTruncated":${truncated},"attachmentsComplete":${complete}`;
      if (!complete) options.onIncomplete?.();
    }
    pending += '}\n';
    yield* flush();
  } finally {
    spool.cleanup();
    if (txOpen) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    if (!dbClosed) {
      db.close();
    }
  }
}

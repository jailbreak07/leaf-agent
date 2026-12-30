// Pass 2 persistent-home artifact inspection and lock-guarded atomic quarantine
// for `agy-homes` GC.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  isStrictlyInsideRoot,
  makeQuarantinePath,
  markQuarantineInFlight,
} from '../../../harness/src/index.ts';
import { getErrnoCode } from '../runner-primitives.ts';
import {
  readConversationLineageReadOnly,
  resolveSessionDisposition,
} from './lineage-and-scan.ts';
import {
  type ActorSessionSnapshot,
  computeDirSizeBytes,
  getDirNewestMtimeMs,
  type PlannedConversationPrune,
  type PlannedSummariesPrune,
  type ResolvedSessionDisposition,
} from './state-snapshot.ts';

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_DB_FILE_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i;
const CONVERSATION_SUMMARIES_FILES = [
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
] as const;

export function inspectPersistentHomeArtifacts(opts: {
  realActorHome: string;
  myUid: number | null;
  uid?: number;
  sessionSnap: ActorSessionSnapshot;
  nowMs: number;
  inactiveConversationMinAgeMs: number;
  summariesMaxBytes: number;
  pruneInactiveConversations: boolean;
  pruneBloatedSummaries: boolean;
}): {
  realCliDir: string | null;
  conversations: PlannedConversationPrune[];
  summaries: PlannedSummariesPrune | null;
} {
  const empty = { realCliDir: null, conversations: [] as PlannedConversationPrune[], summaries: null as PlannedSummariesPrune | null };
  const cliDir = path.join(opts.realActorHome, '.gemini', 'antigravity-cli');
  let realCliDir: string;
  try {
    const cliStat = fs.lstatSync(cliDir);
    if (cliStat.isSymbolicLink() || !cliStat.isDirectory()) return empty;
    if (opts.myUid !== null && cliStat.uid !== opts.myUid) return empty;
    realCliDir = fs.realpathSync(cliDir);
    if (!isStrictlyInsideRoot(realCliDir, opts.realActorHome)) return empty;
  } catch {
    return empty;
  }

  // Fail-closed lineage load: whenever conversations, brain dirs, or conversation_summaries.db
  // exist, require a clean read-only parse of `conversation_summaries.db`. If missing, corrupt,
  // unreadable, schema-mismatched, or blocked by UID 0 guard -> skip Pass 2 completely for this actor.
  const lineage = readConversationLineageReadOnly(realCliDir, opts.uid);
  if (!lineage) return empty;

  const disposition = resolveSessionDisposition(opts.sessionSnap, lineage);

  const conversations: PlannedConversationPrune[] = [];
  if (opts.pruneInactiveConversations && disposition.supersededIds.size > 0) {
    const byUuid = new Map<string, { dbFiles: string[]; brainDir: string | null; bytes: number; newestMtimeMs: number }>();
    const ensure = (uuid: string) => {
      let rec = byUuid.get(uuid);
      if (!rec) {
        rec = { dbFiles: [], brainDir: null, bytes: 0, newestMtimeMs: 0 };
        byUuid.set(uuid, rec);
      }
      return rec;
    };

    const convDir = path.join(realCliDir, 'conversations');
    try {
      const convStat = fs.lstatSync(convDir);
      if (!convStat.isSymbolicLink() && convStat.isDirectory()) {
        const realConvDir = fs.realpathSync(convDir);
        if (isStrictlyInsideRoot(realConvDir, realCliDir)) {
          for (const entry of fs.readdirSync(realConvDir, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isFile()) continue;
            const m = CONVERSATION_DB_FILE_RE.exec(entry.name);
            if (!m) continue;
            const uuid = m[1]!.toLowerCase();
            // Positive identification ONLY: skip anything not proven superseded or any protected UUID.
            if (!disposition.supersededIds.has(uuid) || disposition.protectedIds.has(uuid)) continue;
            const full = path.join(realConvDir, entry.name);
            try {
              const st = fs.lstatSync(full);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              const rec = ensure(uuid);
              rec.dbFiles.push(full);
              rec.bytes += st.size;
              if (st.mtimeMs > rec.newestMtimeMs) rec.newestMtimeMs = st.mtimeMs;
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* no conversations dir */ }

    const brainRoot = path.join(realCliDir, 'brain');
    try {
      const brainStat = fs.lstatSync(brainRoot);
      if (!brainStat.isSymbolicLink() && brainStat.isDirectory()) {
        const realBrainRoot = fs.realpathSync(brainRoot);
        if (isStrictlyInsideRoot(realBrainRoot, realCliDir)) {
          for (const entry of fs.readdirSync(realBrainRoot, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isDirectory() || !UUID_SEGMENT_RE.test(entry.name)) continue;
            const uuid = entry.name.toLowerCase();
            if (!disposition.supersededIds.has(uuid) || disposition.protectedIds.has(uuid)) continue;
            const full = path.join(realBrainRoot, entry.name);
            try {
              const st = fs.lstatSync(full);
              if (st.isSymbolicLink() || !st.isDirectory()) continue;
              const rec = ensure(uuid);
              rec.brainDir = full;
              rec.bytes += computeDirSizeBytes(full);
              const dirMtime = getDirNewestMtimeMs(full);
              if (dirMtime > rec.newestMtimeMs) rec.newestMtimeMs = dirMtime;
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* no brain dir */ }

    for (const [uuid, rec] of byUuid.entries()) {
      if ((rec.dbFiles.length > 0 || rec.brainDir) && opts.nowMs - rec.newestMtimeMs >= opts.inactiveConversationMinAgeMs) {
        conversations.push({
          sessionId: uuid,
          dbFiles: rec.dbFiles.sort(),
          brainDir: rec.brainDir,
          bytes: rec.bytes,
          newestMtimeMs: rec.newestMtimeMs,
        });
      }
    }
    conversations.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  let summaries: PlannedSummariesPrune | null = null;
  if (opts.pruneBloatedSummaries && opts.summariesMaxBytes > 0 && !disposition.protectedHasDescendants) {
    const files: string[] = [];
    let bytes = 0;
    let newestMtimeMs = 0;
    let hasNonEmptyWal = false;
    try {
      const wst = fs.lstatSync(path.join(realCliDir, 'conversation_summaries.db-wal'));
      hasNonEmptyWal = !wst.isSymbolicLink() && wst.isFile() && wst.size > 0;
    } catch { /* no wal */ }
    for (const fileName of CONVERSATION_SUMMARIES_FILES) {
      const full = path.join(realCliDir, fileName);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (opts.myUid !== null && st.uid !== opts.myUid) continue;
        files.push(full);
        bytes += st.size;
        // When a non-empty `-wal` exists, our own read-only WAL open creates/updates `-shm`
        // (WAL index) without touching `.db` or `-wal`; any real SQLite write updates `.db` or `-wal`.
        const ignoreShmMtime = hasNonEmptyWal && fileName === 'conversation_summaries.db-shm';
        if (!ignoreShmMtime && st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
      } catch { /* missing variant */ }
    }
    if (files.length > 0 && bytes > opts.summariesMaxBytes && opts.nowMs - newestMtimeMs >= opts.inactiveConversationMinAgeMs) {
      summaries = { files, bytes, newestMtimeMs };
    }
  }

  return { realCliDir, conversations, summaries };
}

/**
 * Pass 2 in-lock artifact quarantine: re-verifies positive superseded disposition,
 * sibling `-wal`/`-shm` freshness, symlink/UID containment, and atomically quarantine-renames
 * files & `brain/<uuid>` dirs into a single `<realHomesDir>/.gc-trash-*` staging directory.
 * Caller deletes `quarantineDir` asynchronously AFTER releasing the cross-process root lock.
 */
export async function quarantineArtifactsInsideLock(opts: {
  realHomesDir: string;
  realCliDir: string;
  myUid: number | null;
  conversations: readonly PlannedConversationPrune[];
  summaries: PlannedSummariesPrune | null;
  nowMs: number;
  inactiveConversationMinAgeMs: number;
  disposition: ResolvedSessionDisposition;
  doRename: (src: string, dst: string) => Promise<void>;
}): Promise<{
  deletedConvs: PlannedConversationPrune[];
  deletedSummaries: PlannedSummariesPrune | null;
  quarantineDir: string | null;
}> {
  const { realHomesDir, realCliDir, myUid, conversations, summaries, nowMs, inactiveConversationMinAgeMs, disposition, doRename } = opts;
  const deletedConvs: PlannedConversationPrune[] = [];
  let quarantineDir: string | null = null;
  let seq = 0;

  const ensureQuarantineDir = async (): Promise<string | null> => {
    if (quarantineDir) return quarantineDir;
    const cand = makeQuarantinePath(realHomesDir);
    try {
      await fsp.mkdir(cand, { mode: 0o700 });
      markQuarantineInFlight(cand);
      quarantineDir = cand;
      return cand;
    } catch {
      return null;
    }
  };

  const convDir = path.join(realCliDir, 'conversations');
  let realConvDir: string | null = null;
  let convDirEntries: fs.Dirent[] = [];
  try {
    const convStat = fs.lstatSync(convDir);
    if (!convStat.isSymbolicLink() && convStat.isDirectory()) {
      const resolved = fs.realpathSync(convDir);
      if (isStrictlyInsideRoot(resolved, realCliDir)) {
        realConvDir = resolved;
        convDirEntries = fs.readdirSync(resolved, { withFileTypes: true });
      }
    }
  } catch { /* missing conversations dir */ }

  const brainRoot = path.join(realCliDir, 'brain');
  let realBrainRoot: string | null = null;
  let brainDirEntries: fs.Dirent[] = [];
  try {
    const brainStat = fs.lstatSync(brainRoot);
    if (!brainStat.isSymbolicLink() && brainStat.isDirectory()) {
      const resolved = fs.realpathSync(brainRoot);
      if (isStrictlyInsideRoot(resolved, realCliDir)) {
        realBrainRoot = resolved;
        brainDirEntries = fs.readdirSync(resolved, { withFileTypes: true });
      }
    }
  } catch { /* missing brain dir */ }

  for (const conv of conversations) {
    const uuidLower = conv.sessionId.toLowerCase();
    if (!disposition.supersededIds.has(uuidLower) || disposition.protectedIds.has(uuidLower)) continue;

    // Re-discover ALL live sibling files on disk (`<uuid>.db`, `-wal`, `-shm`) inside the lock
    // so a freshly written `-wal` sidecar after the pre-lock scan blocks pruning `<uuid>.db`.
    const liveDbFileSet = new Set<string>(conv.dbFiles);
    if (realConvDir) {
      for (const entry of convDirEntries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const m = CONVERSATION_DB_FILE_RE.exec(entry.name);
        if (m && m[1]!.toLowerCase() === uuidLower) {
          liveDbFileSet.add(path.join(realConvDir, entry.name));
        }
      }
    }
    const liveDbFiles = [...liveDbFileSet].sort();

    let liveBrainDir: string | null = conv.brainDir;
    if (!liveBrainDir && realBrainRoot) {
      const matchedBrain = brainDirEntries.find(
        (e) => !e.isSymbolicLink() && e.isDirectory() && e.name.toLowerCase() === uuidLower,
      );
      if (matchedBrain) {
        liveBrainDir = path.join(realBrainRoot, matchedBrain.name);
      }
    }

    let ok = true;
    const existingDbFiles: string[] = [];
    for (const f of liveDbFiles) {
      try {
        const st = fs.lstatSync(f);
        if (st.isSymbolicLink() || !st.isFile()) {
          ok = false;
          break;
        }
        if ((myUid !== null && st.uid !== myUid) || nowMs - st.mtimeMs < inactiveConversationMinAgeMs) {
          ok = false;
          break;
        }
        if (!isStrictlyInsideRoot(fs.realpathSync(path.dirname(f)), realCliDir)) {
          ok = false;
          break;
        }
        existingDbFiles.push(f);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          ok = false;
          break;
        }
      }
    }
    let brainExists = false;
    if (ok && liveBrainDir) {
      try {
        const st = fs.lstatSync(liveBrainDir);
        if (
          st.isSymbolicLink() || !st.isDirectory() ||
          (myUid !== null && st.uid !== myUid) ||
          nowMs - getDirNewestMtimeMs(liveBrainDir) < inactiveConversationMinAgeMs ||
          !isStrictlyInsideRoot(fs.realpathSync(liveBrainDir), realCliDir)
        ) {
          ok = false;
        } else {
          brainExists = true;
        }
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') ok = false;
      }
    }
    if (!ok || (existingDbFiles.length === 0 && !brainExists)) continue;

    const qDir = await ensureQuarantineDir();
    if (!qDir) break;

    const movedDbFiles: string[] = [];
    let moveFailed = false;
    for (const f of existingDbFiles) {
      seq += 1;
      try {
        await doRename(f, path.join(qDir, `c-${seq}-${path.basename(f)}`));
        movedDbFiles.push(f);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          moveFailed = true;
          break;
        }
      }
    }
    let movedBrain: string | null = null;
    if (!moveFailed && brainExists && liveBrainDir) {
      seq += 1;
      try {
        await doRename(liveBrainDir, path.join(qDir, `b-${seq}-${path.basename(liveBrainDir)}`));
        movedBrain = liveBrainDir;
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          moveFailed = true;
        }
      }
    }
    if (movedDbFiles.length > 0 || movedBrain) {
      deletedConvs.push({
        ...conv,
        dbFiles: movedDbFiles,
        brainDir: movedBrain,
      });
    }
  }

  let deletedSummaries: PlannedSummariesPrune | null = null;
  if (summaries && !disposition.protectedHasDescendants) {
    // Re-stat ALL 3 `CONVERSATION_SUMMARIES_FILES` siblings on disk inside the lock so a fresh
    // `-wal` / `.db` written after the pre-lock scan blocks quarantining `conversation_summaries.db`.
    const liveSummaryFiles: string[] = [];
    let ok = true;
    let hasNonEmptyWal = false;
    try {
      const wst = fs.lstatSync(path.join(realCliDir, 'conversation_summaries.db-wal'));
      hasNonEmptyWal = !wst.isSymbolicLink() && wst.isFile() && wst.size > 0;
    } catch { /* no wal */ }
    for (const fileName of CONVERSATION_SUMMARIES_FILES) {
      const f = path.join(realCliDir, fileName);
      try {
        const st = fs.lstatSync(f);
        const ignoreShmMtime = hasNonEmptyWal && fileName === 'conversation_summaries.db-shm';
        if (
          st.isSymbolicLink() || !st.isFile() ||
          (myUid !== null && st.uid !== myUid) ||
          (!ignoreShmMtime && nowMs - st.mtimeMs < inactiveConversationMinAgeMs) ||
          fs.realpathSync(path.dirname(f)) !== realCliDir
        ) {
          ok = false;
          break;
        }
        liveSummaryFiles.push(f);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          ok = false;
          break;
        }
      }
    }
    if (ok && liveSummaryFiles.length > 0) {
      const qDir = await ensureQuarantineDir();
      if (qDir) {
        const movedSummaryFiles: string[] = [];
        for (const f of liveSummaryFiles) {
          seq += 1;
          try {
            await doRename(f, path.join(qDir, `s-${seq}-${path.basename(f)}`));
            movedSummaryFiles.push(f);
          } catch (err) {
            if (getErrnoCode(err) !== 'ENOENT') break;
          }
        }
        if (movedSummaryFiles.length > 0) {
          deletedSummaries = { ...summaries, files: movedSummaryFiles };
        }
      }
    }
  }

  return { deletedConvs, deletedSummaries, quarantineDir };
}

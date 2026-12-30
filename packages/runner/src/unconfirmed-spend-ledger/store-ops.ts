// Durable unconfirmed-spend ledger record writing, directory scanning, inspection, and quarantine.

import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, getErrnoCode } from '../runner-primitives.ts';
import {
  QUARANTINE_DIRNAME,
  resolveUnconfirmedSpendLedgerDbEpoch,
  resolveUnconfirmedSpendLedgerLocation,
  resolveUnconfirmedSpendLedgerPath,
  type ResolvedLedgerLocation,
} from './location-and-epoch.ts';
import {
  buildEntryIdentityKey,
  computeEntryHash,
  isValidLedgerEntry,
  isValidQuarantinedPayload,
  normalizeAndValidateLedgerRecord,
} from './schema-and-watermarks.ts';
import {
  resolveFsOps,
  unlinkSettledFileStrict,
  writeAtomicJsonFileStrict,
  type CorruptSpendLedgerFile,
  type InspectedUnconfirmedSpendLedger,
  type QuarantinedSpendLedgerEntry,
  type RecordUnconfirmedSpendResult,
  type ResolvedFsOps,
  type SpendLedgerFsHooks,
  type UnconfirmedSpendLedgerEntry,
  type UnconfirmedSpendLedgerTarget,
} from './storage.ts';

export interface ScannedRecordFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly entry: UnconfirmedSpendLedgerEntry;
}

export function recordUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
  entry: Omit<UnconfirmedSpendLedgerEntry, 'version' | 'recordedAt'>,
  opts?: { fsHooks?: SpendLedgerFsHooks },
): RecordUnconfirmedSpendResult {
  const location = resolveUnconfirmedSpendLedgerLocation(target);
  const dbEpoch = typeof entry.dbEpoch === 'string' && entry.dbEpoch.trim()
    ? entry.dbEpoch.trim()
    : resolveUnconfirmedSpendLedgerDbEpoch(target);
  const rawRecord: UnconfirmedSpendLedgerEntry = {
    version: 1,
    recordedAt: Date.now(),
    ...entry,
    ...(dbEpoch ? { dbEpoch } : {}),
  };
  const validated = normalizeAndValidateLedgerRecord(rawRecord);
  if (!validated.ok) {
    return {
      persisted: false,
      filePath: location.ledgerDir,
      error: validated.error,
    };
  }
  const record = validated.normalized;
  const hash = computeEntryHash(buildEntryIdentityKey(record));
  const finalPath = path.join(location.ledgerDir, `${hash}.json`);
  const ops = resolveFsOps(opts?.fsHooks);
  try {
    writeAtomicJsonFileStrict(
      location.durableRoot,
      location.segments,
      finalPath,
      JSON.stringify(record),
      ops,
    );
    return { persisted: true, filePath: finalPath };
  } catch (err) {
    return {
      persisted: false,
      filePath: finalPath,
      error: errorMessage(err),
    };
  }
}

function scanLedgerJsonDir<T>(opts: {
  readonly dirPath: string;
  readonly fileNamePrefix?: string;
  readonly trackOrphanedTmp?: boolean;
  readonly invalidSchemaReason: string;
  readonly parseValid: (parsed: unknown, fullPath: string, fileName: string) => T | null;
  readonly ops?: ResolvedFsOps;
}): {
  items: T[];
  corruptFiles: CorruptSpendLedgerFile[];
  orphanedTempFiles: string[];
  readError?: string;
} {
  const ops = opts.ops ?? resolveFsOps();
  const items: T[] = [];
  const corruptFiles: CorruptSpendLedgerFile[] = [];
  const orphanedTempFiles: string[] = [];

  let dirents: fs.Dirent[];
  try {
    dirents = ops.readdirSync(opts.dirPath, { withFileTypes: true });
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return { items, corruptFiles, orphanedTempFiles };
    }
    const msg = errorMessage(err);
    return { items, corruptFiles, orphanedTempFiles, readError: msg };
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    const fullPath = path.join(opts.dirPath, dirent.name);
    if (dirent.name.startsWith('.tmp.')) {
      if (opts.trackOrphanedTmp) orphanedTempFiles.push(fullPath);
      continue;
    }
    if (!dirent.name.endsWith('.json')) continue;
    const displayName = opts.fileNamePrefix ? `${opts.fileNamePrefix}/${dirent.name}` : dirent.name;
    let raw: string;
    try {
      raw = fs.readFileSync(fullPath, 'utf8');
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') continue;
      corruptFiles.push({
        filePath: fullPath,
        fileName: displayName,
        raw: '',
        reason: err instanceof Error ? err.message : 'read_failed',
      });
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw.trim());
      const valid = opts.parseValid(parsed, fullPath, dirent.name);
      if (valid !== null) {
        items.push(valid);
      } else {
        corruptFiles.push({
          filePath: fullPath,
          fileName: displayName,
          raw: raw.trim(),
          reason: opts.invalidSchemaReason,
        });
      }
    } catch (err) {
      corruptFiles.push({
        filePath: fullPath,
        fileName: displayName,
        raw: raw.trim(),
        reason: err instanceof Error ? err.message : 'invalid_json',
      });
    }
  }
  return { items, corruptFiles, orphanedTempFiles };
}

export function scanActiveLedgerDir(
  ledgerDir: string,
  ops: ResolvedFsOps = resolveFsOps(),
): {
  records: ScannedRecordFile[];
  corruptFiles: CorruptSpendLedgerFile[];
  orphanedTempFiles: string[];
  readError?: string;
} {
  const res = scanLedgerJsonDir<ScannedRecordFile>({
    dirPath: ledgerDir,
    trackOrphanedTmp: true,
    invalidSchemaReason: 'invalid_ledger_entry_schema',
    parseValid: (parsed, filePath, fileName) =>
      isValidLedgerEntry(parsed) ? { filePath, fileName, entry: parsed } : null,
    ops,
  });
  return {
    records: res.items,
    corruptFiles: res.corruptFiles,
    orphanedTempFiles: res.orphanedTempFiles,
    ...(res.readError ? { readError: res.readError } : {}),
  };
}

function scanQuarantineDir(
  ledgerDir: string,
  ops: ResolvedFsOps = resolveFsOps(),
): {
  quarantinedEntries: QuarantinedSpendLedgerEntry[];
  corruptFiles: CorruptSpendLedgerFile[];
  readError?: string;
} {
  const res = scanLedgerJsonDir<QuarantinedSpendLedgerEntry>({
    dirPath: path.join(ledgerDir, QUARANTINE_DIRNAME),
    fileNamePrefix: QUARANTINE_DIRNAME,
    invalidSchemaReason: 'invalid_quarantined_entry_schema',
    parseValid: (parsed, filePath) =>
      isValidQuarantinedPayload(parsed)
        ? {
            version: 1,
            quarantinedAt: parsed.quarantinedAt,
            quarantineReason: parsed.quarantineReason,
            filePath,
            entry: parsed.entry,
          }
        : null,
    ops,
  });
  return {
    quarantinedEntries: res.items,
    corruptFiles: res.corruptFiles,
    ...(res.readError ? { readError: res.readError } : {}),
  };
}

export function inspectUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
  opts?: { fsHooks?: SpendLedgerFsHooks },
): InspectedUnconfirmedSpendLedger {
  const ledgerDir = resolveUnconfirmedSpendLedgerPath(target);
  const ops = resolveFsOps(opts?.fsHooks);
  const active = scanActiveLedgerDir(ledgerDir, ops);
  const quarantined = scanQuarantineDir(ledgerDir, ops);
  const readErrors: string[] = [];
  if (active.readError) readErrors.push(`active:${ledgerDir}:${active.readError}`);
  if (quarantined.readError) {
    readErrors.push(`quarantine:${path.join(ledgerDir, QUARANTINE_DIRNAME)}:${quarantined.readError}`);
  }
  return {
    filePath: ledgerDir,
    ledgerDir,
    entries: active.records.map((r) => r.entry),
    quarantinedEntries: quarantined.quarantinedEntries,
    corruptFiles: [...active.corruptFiles, ...quarantined.corruptFiles],
    orphanedTempFiles: active.orphanedTempFiles,
    ...(readErrors.length > 0 ? { readErrors } : {}),
  };
}

export function readUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
): UnconfirmedSpendLedgerEntry[] {
  return inspectUnconfirmedSpendLedger(target).entries;
}

export function hasPendingUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
  opts?: { fsHooks?: SpendLedgerFsHooks },
): boolean {
  const ledgerDir = resolveUnconfirmedSpendLedgerPath(target);
  const ops = resolveFsOps(opts?.fsHooks);
  let dirents: fs.Dirent[];
  try {
    dirents = ops.readdirSync(ledgerDir, { withFileTypes: true });
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') return false;
    const msg = errorMessage(err);
    process.stderr.write(`[runner.unconfirmed-spend-ledger] readdirSync failed for ${ledgerDir}: ${msg}\n`);
    return true;
  }
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    if (dirent.name.startsWith('.tmp.')) continue;
    if (dirent.name.endsWith('.json')) return true;
  }
  return false;
}

export function quarantineRecordAtomically(
  location: ResolvedLedgerLocation,
  record: ScannedRecordFile,
  reason: string,
  ops: ResolvedFsOps,
): string {
  const quarantineSegments = [...location.segments, QUARANTINE_DIRNAME];
  const quarantineDir = path.join(location.ledgerDir, QUARANTINE_DIRNAME);
  const quarantinePath = path.join(quarantineDir, record.fileName);
  const payload = {
    version: 1 as const,
    quarantinedAt: Date.now(),
    quarantineReason: reason,
    entry: record.entry,
  };
  // Durably sync quarantined record FIRST (walking every segment from durableRoot and
  // unconditionally fsyncing each parent before quarantineDir/file); only unlink active record
  // after quarantine is fsynced!
  writeAtomicJsonFileStrict(
    location.durableRoot,
    quarantineSegments,
    quarantinePath,
    JSON.stringify(payload),
    ops,
  );
  unlinkSettledFileStrict(location.ledgerDir, record.filePath, ops);
  return quarantinePath;
}

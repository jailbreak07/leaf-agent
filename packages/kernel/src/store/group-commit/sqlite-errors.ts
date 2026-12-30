const SQLITE_INFRA_PRIMARY_ERRCODES = new Set<number>([
  5,  // SQLITE_BUSY
  8,  // SQLITE_READONLY
  10, // SQLITE_IOERR
  11, // SQLITE_CORRUPT
  13, // SQLITE_FULL
  14, // SQLITE_CANTOPEN
  26, // SQLITE_NOTADB
]);

const SQLITE_INFRA_CODE_RE =
  /^SQLITE_(?:BUSY|FULL|IOERR|CORRUPT|READONLY|CANTOPEN|NOTADB)(?:_|$)/i;

const SQLITE_INFRA_MSG_RE =
  /\bSQLITE_(?:BUSY|FULL|IOERR|CORRUPT|READONLY|CANTOPEN|NOTADB)\b|database is locked|database table is locked|database or disk is full|disk I\/O error|database disk image is malformed|attempt to write a readonly database|unable to open database file/i;

export function isSqliteInfraError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.errcode === 'number' && Number.isInteger(e.errcode) && e.errcode > 0) {
    // Trust node:sqlite's authoritative primary errcode so SQLITE_CONSTRAINT_TRIGGER (1811 -> 19)
    // or other per-item SQL errors are never misclassified via substring matches on e.message.
    return SQLITE_INFRA_PRIMARY_ERRCODES.has(e.errcode & 0xff);
  }
  if (typeof e.code === 'string' && SQLITE_INFRA_CODE_RE.test(e.code)) return true;
  if (typeof e.errstr === 'string' && SQLITE_INFRA_MSG_RE.test(e.errstr)) return true;
  if (typeof e.message === 'string' && SQLITE_INFRA_MSG_RE.test(e.message)) return true;
  return false;
}

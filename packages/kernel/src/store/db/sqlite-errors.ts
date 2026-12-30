function sqlitePrimaryErrcode(err: unknown): number | null {
  const errcode = (err as { errcode?: unknown } | null)?.errcode;
  return typeof errcode === 'number' && Number.isInteger(errcode) && errcode > 0
    ? (errcode & 0xff)
    : null;
}

export function isSqliteBusyError(err: unknown): boolean {
  return sqlitePrimaryErrcode(err) === 5;
}

export function isSqliteCorruptError(err: unknown): boolean {
  const code = sqlitePrimaryErrcode(err);
  if (code !== null) return code === 11 || code === 26;
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.code === 'string' && /^SQLITE_(?:CORRUPT|NOTADB)(?:_|$)/i.test(e.code)) return true;
  const msg = typeof e.errstr === 'string' ? e.errstr : typeof e.message === 'string' ? e.message : '';
  return /\bSQLITE_(?:CORRUPT|NOTADB)\b|database disk image is malformed|file is not a database/i.test(msg);
}

export function isSqliteFullError(err: unknown): boolean {
  const code = sqlitePrimaryErrcode(err);
  if (code !== null) return code === 13;
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.code === 'string' && /^SQLITE_FULL(?:_|$)/i.test(e.code)) return true;
  const msg = typeof e.errstr === 'string' ? e.errstr : typeof e.message === 'string' ? e.message : '';
  return /\bSQLITE_FULL\b|database or disk is full/i.test(msg);
}

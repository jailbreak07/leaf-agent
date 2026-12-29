// Zero-dependency JSON parsing and SQLite whitespace helpers shared across store subpaths
// without pulling `node:sqlite` into pure/lightweight callers.

// ECMAScript String.trim() whitespace. SQLite trim(x) alone only strips U+0020.
export const SQL_TRIM_CHARS =
  'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

export const EMPTY_OBJ: Readonly<Record<string, unknown>> = Object.freeze({});

export function safeParseJson<T = unknown>(raw: string | null | undefined): T | undefined;
export function safeParseJson<T>(raw: string | null | undefined, fallback: T): T;
export function safeParseJson<T = unknown>(
  raw: string | null | undefined,
  fallback?: T,
): T | undefined {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

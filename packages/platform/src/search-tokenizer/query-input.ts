// fts-query.ts re-exports makeSnippet from the tokenizer. Keep these input
// limits and UTF-16 truncation in sync without importing that barrel back.
export const MAX_SEARCH_TOKENS = 24;
const MAX_SEARCH_QUERY_CHARS = 2_048;

export function normalizeSearchQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (trimmed.length <= MAX_SEARCH_QUERY_CHARS) return trimmed;
  const lastCode = trimmed.charCodeAt(MAX_SEARCH_QUERY_CHARS - 1);
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? MAX_SEARCH_QUERY_CHARS - 1 : MAX_SEARCH_QUERY_CHARS;
  return trimmed.slice(0, end).trimEnd();
}

/** Matches explicit Leaf entity IDs (`I\d+`, `note\d+`, `inbox:\d+`) with clean boundaries. */
const EXPLICIT_ISSUE_ID_RE = /(?<![A-Za-z0-9_])I(\d+)(?![A-Za-z0-9_])/gi;
const EXPLICIT_NOTE_ID_RE = /(?<![A-Za-z0-9_])note(\d+)(?![A-Za-z0-9_])/gi;
const EXPLICIT_INBOX_ID_RE = /(?<![A-Za-z0-9_])inbox:(\d+)(?![A-Za-z0-9_])/gi;
export const EXACT_ENTITY_TOKEN_RE = /^(?:I\d+|note\d+|inbox:\d+)$/i;

export interface DetectedEntityId {
  kind: 'issue' | 'note' | 'inbox';
  /** Canonical normalized ID (e.g. `'note42'`, `'inbox:84586'`). */
  id: string;
  /** Numeric identifier (e.g. `42`, `145`, `84586`). */
  num: number;
}

/**
 * Extracts explicit Leaf entity IDs (`I\d+`, `note\d+`, `inbox:\d+`) from a raw query
 * in deterministic left-to-right appearance order (deduplicated).
 */
export function extractExplicitEntityIds(rawQuery: string): DetectedEntityId[] {
  const bounded = normalizeSearchQuery(rawQuery);
  if (!bounded) return [];
  const found: Array<{ index: number; item: DetectedEntityId }> = [];
  const seen = new Set<string>();

  const scan = (
    re: RegExp,
    kind: DetectedEntityId['kind'],
    formatId: (digits: string) => string,
  ) => {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(bounded)) !== null) {
      const digits = match[1]!;
      const num = Number.parseInt(digits, 10);
      if (!Number.isSafeInteger(num) || num <= 0) continue;
      const id = formatId(digits);
      const key = `${kind}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ index: match.index, item: { kind, id, num } });
    }
  };

  scan(EXPLICIT_ISSUE_ID_RE, 'issue', (d) => `I${d}`);
  scan(EXPLICIT_NOTE_ID_RE, 'note', (d) => `note${d}`);
  scan(EXPLICIT_INBOX_ID_RE, 'inbox', (d) => `inbox:${d}`);
  found.sort((a, b) => a.index - b.index);
  return found.map((entry) => entry.item);
}

/**
 * Parses a raw user query into quoted phrases and unquoted terms.
 */
export function parseQueryClauses(raw: string): Array<{ text: string; quoted: boolean }> {
  const clauses: Array<{ text: string; quoted: boolean }> = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i += 1;
    if (i >= n) break;
    if (raw[i] === '"') {
      i += 1;
      const start = i;
      while (i < n && raw[i] !== '"') i += 1;
      const phrase = raw.slice(start, i).trim();
      if (i < n && raw[i] === '"') i += 1;
      if (phrase) clauses.push({ text: phrase, quoted: true });
    } else {
      const start = i;
      while (i < n && !/\s/.test(raw[i]!) && raw[i] !== '"') i += 1;
      const word = raw.slice(start, i).trim();
      if (word) clauses.push({ text: word, quoted: false });
    }
  }
  return clauses;
}

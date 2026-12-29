/**
 * Shared SQLite FTS5 query helpers, safe LIKE fallback utilities, and search scopes.
 * Used across `@leaf/store`, `@leaf/gateway`, `@leaf/kernel`, and `@leaf/cli`.
 */

import { makeSnippet } from './search-tokenizer.ts';

export { makeSnippet };

export function escapeFtsToken(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

export function escapeLikePattern(term: string): string {
  return `%${term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
}

export const MAX_SEARCH_TOKENS = 24;
export const MAX_SEARCH_QUERY_CHARS = 2_048;
export const MAX_LIKE_PATTERN_CHARS = 256;

function sliceUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  const lastCode = text.charCodeAt(maxChars - 1);
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, end);
}

/**
 * Normalizes and bounds raw search query text at the entry/query-builder boundary.
 * Trims outer whitespace and caps pathological multi-KB queries without splitting
 * UTF-16 surrogate pairs, preserving normal 1–32 token English and CJK queries intact.
 */
export function normalizeSearchQuery(rawQuery: string, maxChars = MAX_SEARCH_QUERY_CHARS): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxChars) return trimmed;
  return sliceUtf16Safe(trimmed, maxChars).trimEnd();
}

export function buildFtsQuery(trimmed: string): string | null {
  const bounded = normalizeSearchQuery(trimmed);
  if (!bounded || bounded.includes('\0')) return null;
  const tokens = bounded.split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_TOKENS);
  if (tokens.length === 0) return null;
  // SQLite trigram tokenizer requires every MATCH token to have >= 3 Unicode codepoints
  if (tokens.every((t) => [...t].length >= 3)) {
    return tokens.map((t) => escapeFtsToken(sliceUtf16Safe(t, MAX_LIKE_PATTERN_CHARS))).join(' ');
  }
  return null;
}

export function buildMultiTokenLikeWhere(
  columns: readonly string[],
  tokens: readonly string[],
  maxTokens = MAX_SEARCH_TOKENS,
): { whereSql: string; params: string[] } {
  const limit = Math.max(1, maxTokens);
  const clauses: string[] = [];
  const params: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    const boundedTok = sliceUtf16Safe(tok, MAX_LIKE_PATTERN_CHARS);
    if (seen.has(boundedTok)) continue;
    seen.add(boundedTok);
    const pat = escapeLikePattern(boundedTok);
    clauses.push(`(${columns.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    for (let i = 0; i < columns.length; i += 1) params.push(pat);
    if (clauses.length >= limit) break;
  }
  return { whereSql: clauses.join(' AND '), params };
}

export type SearchScope = 'issues' | 'inbox' | 'memories' | 'deliverables' | 'docs' | 'messages';

const SCOPE_ALIASES: Record<string, SearchScope> = {
  issue: 'issues',
  issues: 'issues',
  inbox: 'inbox',
  comment: 'inbox',
  comments: 'inbox',
  memory: 'memories',
  memories: 'memories',
  deliverable: 'deliverables',
  deliverables: 'deliverables',
  doc: 'docs',
  docs: 'docs',
  file: 'docs',
  files: 'docs',
  message: 'messages',
  messages: 'messages',
};

export const ALL_SEARCH_SCOPES: readonly SearchScope[] = [
  'issues',
  'inbox',
  'memories',
  'deliverables',
  'docs',
  'messages',
];

export function parseSearchScopes(raw?: string | null): Set<SearchScope> {
  if (!raw || !raw.trim() || raw.trim().toLowerCase() === 'all') {
    return new Set(ALL_SEARCH_SCOPES);
  }
  const out = new Set<SearchScope>();
  for (const part of raw.split(',')) {
    const mapped = SCOPE_ALIASES[part.trim().toLowerCase()];
    if (mapped) out.add(mapped);
  }
  return out.size > 0 ? out : new Set(ALL_SEARCH_SCOPES);
}

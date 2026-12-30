/**
 * Deterministic O(N) entity-graph reference extraction (issues, notes, commits,
 * code file paths, and code symbols) and query-side code anchor extraction.
 */

import {
  EXPORTED_SYMBOL_RE,
  FULL_FILE_EXPORT_SCAN_MAX_CHARS,
  isMeaningfulCodeSymbol,
} from './code-symbols.ts';
import { normalizeGraphCodeFilePath } from './deliverable-paths.ts';

export type SearchGraphEntityKind =
  | 'issue'
  | 'note'
  | 'deliverable'
  | 'memory'
  | 'inbox'
  | 'message'
  | 'code_file'
  | 'symbol'
  | 'commit';

export type SearchGraphEdgeType =
  | 'child_of'
  | 'blocked_by'
  | 'deliverable_of'
  | 'mentions_issue'
  | 'mentions_note'
  | 'mentions_file'
  | 'mentions_symbol'
  | 'mentions_commit'
  | 'supersedes';

export interface ExtractedGraphRef {
  readonly dstKind: SearchGraphEntityKind;
  readonly dstId: string;
  readonly edgeType: SearchGraphEdgeType;
  readonly weight: number;
}

export interface ExtractGraphRefsOptions {
  readonly selfKind?: SearchGraphEntityKind;
  readonly selfId?: string;
  readonly maxRefsPerType?: number;
  readonly maxScanChars?: number;
}

const DEFAULT_MAX_REFS_PER_TYPE = 24;
const DEFAULT_MAX_SCAN_CHARS = 32_768;
const QUERY_MAX_SCAN_CHARS = 2_048;
const MAX_CODE_FILE_TOKEN_LEN = 260;

const ISSUE_REF_RE = /(?<![A-Za-z0-9_])I(\d{1,7})(?![A-Za-z0-9_])/gi;
const NOTE_REF_RE = /(?<![A-Za-z0-9_])note(\d{1,7})(?![A-Za-z0-9_])/gi;
const COMMIT_SHA_RE = /(?<![A-Za-z0-9_#/-])([0-9a-f]{7,40})(?![A-Za-z0-9_-])/g;
const HAS_DIGIT_RE = /[0-9]/;
const HAS_HEX_LETTER_RE = /[a-f]/;

const CODE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'sql',
  'md',
  'json',
  'py',
  'rs',
  'go',
  'sh',
]);

/** Matches backtick-wrapped code identifiers (`fooBar`, `fooBar()`, `obj.fooBar()`, `foo_bar`). */
const BACKTICK_SYMBOL_RE =
  /`(?:[A-Za-z_][A-Za-z0-9_]{0,40}\.)?([A-Za-z_][A-Za-z0-9_]{3,80})(?:\(\))?`/g;

/** Matches explicit non-backtick call expressions (`fooBar(` / `foo_bar(`). */
const CODE_CALL_SYMBOL_RE = /(?<![A-Za-z0-9_./-])([A-Za-z_][A-Za-z0-9_]{3,80})\(/g;

/** Matches explicit non-backtick member accesses (`obj.fooBar` / `Cls.foo_bar`). */
const CODE_MEMBER_SYMBOL_RE =
  /(?<![A-Za-z0-9_/-])[A-Za-z_][A-Za-z0-9_]{1,40}\.([A-Za-z_][A-Za-z0-9_]{3,80})(?![A-Za-z0-9_.])/g;

/** Matches distinctive camelCase/PascalCase code identifiers in prose (filtered by `isMeaningfulCodeSymbol`). */
const PROSE_CAMEL_SYMBOL_RE =
  /(?<![A-Za-z0-9_./-])([A-Za-z][a-z0-9]+[A-Z][A-Za-z0-9]{2,70})(?![A-Za-z0-9_])/g;

function isAsciiAlphaNum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isPathTokenChar(code: number): boolean {
  return (
    isAsciiAlphaNum(code) ||
    code === 95 /* _ */ ||
    code === 46 /* . */ ||
    code === 45 /* - */ ||
    code === 47 /* / */ ||
    code === 92 /* \ */
  );
}

/**
 * Deterministically extracts entity references (`I\d+`, `note\d+`, code file paths,
 * and exported / code symbol identifiers) from free text for `search_edges`.
 */
export function extractDeterministicGraphRefs(
  text: string,
  opts: ExtractGraphRefsOptions = {},
): ExtractedGraphRef[] {
  if (!text) return [];
  const maxPerType = opts.maxRefsPerType ?? DEFAULT_MAX_REFS_PER_TYPE;
  const maxScanChars =
    opts.maxScanChars !== undefined && opts.maxScanChars > 0
      ? opts.maxScanChars
      : DEFAULT_MAX_SCAN_CHARS;
  const scanText = text.length > maxScanChars ? text.slice(0, maxScanChars) : text;
  const refs: ExtractedGraphRef[] = [];
  const seen = new Set<string>();
  const counts = new Map<SearchGraphEdgeType, number>();

  const pushRef = (
    dstKind: SearchGraphEntityKind,
    dstId: string,
    edgeType: SearchGraphEdgeType,
    weight: number,
  ) => {
    if (!dstId) return;
    if (opts.selfKind === dstKind && opts.selfId === dstId) return;
    const key = `${edgeType}:${dstKind}:${dstId}`;
    if (seen.has(key)) return;
    const prevCount = counts.get(edgeType) ?? 0;
    if (prevCount >= maxPerType) return;
    seen.add(key);
    counts.set(edgeType, prevCount + 1);
    refs.push({ dstKind, dstId, edgeType, weight });
  };

  // 1. Issue references (`I\d+`)
  ISSUE_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ISSUE_REF_RE.exec(scanText)) !== null) {
    const num = Number.parseInt(m[1]!, 10);
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    pushRef('issue', `I${num}`, 'mentions_issue', 0.9);
    if ((counts.get('mentions_issue') ?? 0) >= maxPerType) break;
  }

  // 2. Note references (`note\d+`)
  NOTE_REF_RE.lastIndex = 0;
  while ((m = NOTE_REF_RE.exec(scanText)) !== null) {
    const num = Number.parseInt(m[1]!, 10);
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    pushRef('note', `note${num}`, 'mentions_note', 0.95);
    if ((counts.get('mentions_note') ?? 0) >= maxPerType) break;
  }

  // 2b. Git commit SHA references (7–40 lowercase hex chars containing both digit & [a-f],
  //     excluding UUID segments, #colors, 0x-prefixed literals, hyphenated IDs, and 64-char sha256)
  COMMIT_SHA_RE.lastIndex = 0;
  while ((m = COMMIT_SHA_RE.exec(scanText)) !== null) {
    const sha = m[1]!;
    if (!HAS_DIGIT_RE.test(sha) || !HAS_HEX_LETTER_RE.test(sha)) continue;
    pushRef('commit', sha, 'mentions_commit', 0.95);
    if ((counts.get('mentions_commit') ?? 0) >= maxPerType) break;
  }

  // 3. Code file path references — strictly O(N) single-pass token scanner (zero regex backtracking)
  const scanLen = scanText.length;
  let i = 0;
  while (i < scanLen) {
    if ((counts.get('mentions_file') ?? 0) >= maxPerType) break;
    while (i < scanLen && !isPathTokenChar(scanText.charCodeAt(i))) i += 1;
    if (i >= scanLen) break;
    const start = i;
    while (i < scanLen && isPathTokenChar(scanText.charCodeAt(i))) i += 1;

    if (start > 0 && scanText.charCodeAt(start - 1) === 64 /* '@' */) continue;

    let end = i;
    while (end > start && scanText.charCodeAt(end - 1) === 46 /* '.' */) end -= 1;
    const tokenLen = end - start;
    if (tokenLen < 4 || tokenLen > MAX_CODE_FILE_TOKEN_LEN) continue;

    // Skip protocol-relative URLs (`//example.com/foo.js`)
    if (
      scanText.charCodeAt(start) === 47 &&
      start + 1 < end &&
      scanText.charCodeAt(start + 1) === 47
    ) {
      continue;
    }

    let lastDot = -1;
    let lastSlash = -1;
    let slashCount = 0;
    for (let k = start; k < end; k += 1) {
      const ch = scanText.charCodeAt(k);
      if (ch === 46 /* '.' */) lastDot = k;
      else if (ch === 47 /* '/' */ || ch === 92 /* '\\' */) {
        lastSlash = k;
        slashCount += 1;
      }
    }
    if (lastDot <= start || lastDot <= lastSlash + 1 || slashCount > 12) continue;

    const ext = scanText.slice(lastDot + 1, end);
    if (!CODE_FILE_EXTENSIONS.has(ext)) continue;

    const baseStart = lastSlash >= 0 ? lastSlash + 1 : start;
    if (!isAsciiAlphaNum(scanText.charCodeAt(baseStart))) continue;

    const normalized = normalizeGraphCodeFilePath(scanText.slice(start, end));
    if (!normalized) continue;
    pushRef('code_file', normalized, 'mentions_file', 0.85);
    const slashIdx = normalized.lastIndexOf('/');
    if (slashIdx > 0) {
      const base = normalized.slice(slashIdx + 1);
      if (base && base !== 'index.ts' && base !== 'index.js' && base !== 'package.json') {
        pushRef('code_file', base, 'mentions_file', 0.7);
      }
    }
  }

  // 4. Exported & code symbol references (full-file exports -> backticks -> code call/member -> distinctive prose)
  // Full-file export scan prevents large import headers (e.g. >3.2KB imports in deliverables.ts)
  // from starving exported symbol extraction, while reserving budget so
  // backtick/call/prose symbols still get slots alongside exports.
  const exportScanText =
    opts.maxScanChars !== undefined && opts.maxScanChars > 0
      ? scanText
      : text.length > FULL_FILE_EXPORT_SCAN_MAX_CHARS
        ? text.slice(0, FULL_FILE_EXPORT_SCAN_MAX_CHARS)
        : text;
  const exportSymbolCap = Math.min(maxPerType, Math.max(8, Math.floor(maxPerType * 0.6)));
  EXPORTED_SYMBOL_RE.lastIndex = 0;
  while ((m = EXPORTED_SYMBOL_RE.exec(exportScanText)) !== null) {
    const sym = m[1]!;
    if (isMeaningfulCodeSymbol(sym)) {
      pushRef('symbol', sym, 'mentions_symbol', 0.95);
      if ((counts.get('mentions_symbol') ?? 0) >= exportSymbolCap) break;
    }
  }

  if ((counts.get('mentions_symbol') ?? 0) < maxPerType) {
    BACKTICK_SYMBOL_RE.lastIndex = 0;
    while ((m = BACKTICK_SYMBOL_RE.exec(scanText)) !== null) {
      const sym = m[1]!;
      if (isMeaningfulCodeSymbol(sym)) {
        pushRef('symbol', sym, 'mentions_symbol', 0.85);
        if ((counts.get('mentions_symbol') ?? 0) >= maxPerType) break;
      }
    }
  }

  if ((counts.get('mentions_symbol') ?? 0) < maxPerType) {
    CODE_CALL_SYMBOL_RE.lastIndex = 0;
    while ((m = CODE_CALL_SYMBOL_RE.exec(scanText)) !== null) {
      const sym = m[1]!;
      if (isMeaningfulCodeSymbol(sym)) {
        pushRef('symbol', sym, 'mentions_symbol', 0.8);
        if ((counts.get('mentions_symbol') ?? 0) >= maxPerType) break;
      }
    }
  }

  if ((counts.get('mentions_symbol') ?? 0) < maxPerType) {
    CODE_MEMBER_SYMBOL_RE.lastIndex = 0;
    while ((m = CODE_MEMBER_SYMBOL_RE.exec(scanText)) !== null) {
      const sym = m[1]!;
      if (isMeaningfulCodeSymbol(sym)) {
        pushRef('symbol', sym, 'mentions_symbol', 0.8);
        if ((counts.get('mentions_symbol') ?? 0) >= maxPerType) break;
      }
    }
  }

  if ((counts.get('mentions_symbol') ?? 0) < maxPerType) {
    PROSE_CAMEL_SYMBOL_RE.lastIndex = 0;
    while ((m = PROSE_CAMEL_SYMBOL_RE.exec(scanText)) !== null) {
      const sym = m[1]!;
      if (sym.length >= 8 && isMeaningfulCodeSymbol(sym)) {
        pushRef('symbol', sym, 'mentions_symbol', 0.75);
        if ((counts.get('mentions_symbol') ?? 0) >= maxPerType) break;
      }
    }
  }

  return refs;
}

/**
 * Extracts query-side `code_file`, `symbol`, and `commit` anchors for direct graph bridge lookup.
 */
export function extractQueryCodeAnchors(query: string): {
  readonly codeFiles: string[];
  readonly symbols: string[];
  readonly commits: string[];
} {
  const refs = extractDeterministicGraphRefs(query, {
    maxRefsPerType: 12,
    maxScanChars: QUERY_MAX_SCAN_CHARS,
  });
  const codeFiles: string[] = [];
  const symbols: string[] = [];
  const commits: string[] = [];
  for (const r of refs) {
    if (r.dstKind === 'code_file') codeFiles.push(r.dstId);
    else if (r.dstKind === 'symbol') symbols.push(r.dstId);
    else if (r.dstKind === 'commit') commits.push(r.dstId);
  }
  return { codeFiles, symbols, commits };
}

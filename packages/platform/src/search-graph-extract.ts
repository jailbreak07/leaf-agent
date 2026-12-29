/**
 * Deterministic entity-graph reference extraction and valid-time `[valid_at, invalid_at)`
 * interval helpers.
 *
 * Pure JS/TS with zero external dependencies, strictly linear-time O(N) scanning,
 * and zero static `isSuperseded` booleans.
 */

import { isSensitiveFilePath } from './security-policy.ts';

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

export interface BitemporalInterval {
  readonly validAt: number;
  readonly invalidAt: number | null;
  readonly supersededBy: string | null;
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

/** Matches explicit TS/JS exported symbol declarations in code/markdown snippets. */
const EXPORTED_SYMBOL_RE =
  /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]{2,80})\b/g;

/** Matches opening of named export lists (`export { ... }`, `export type { ... }`) in strict O(N) time. */
const EXPORTED_BRACE_OPEN_RE = /\bexport\s+(?:type\s+)?\{/g;
const MAX_EXPORTED_BRACE_BLOCK_CHARS = 4_096;

/** Matches CommonJS `module.exports.foo =` / `exports.foo =`. */
const CJS_EXPORT_SYMBOL_RE = /\b(?:module\.)?exports\.([A-Za-z_][A-Za-z0-9_]{2,80})\s*=/g;

const FULL_FILE_EXPORT_SCAN_MAX_CHARS = 1_048_576;
const DEFAULT_MAX_EXPORTED_SYMBOLS = 128;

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

const SYMBOL_NOISE_SET: ReadonlySet<string> = new Set([
  // JS/TS language built-ins & keywords
  'array',
  'async',
  'await',
  'bigint',
  'boolean',
  'buffer',
  'catch',
  'class',
  'const',
  'constructor',
  'date',
  'default',
  'delete',
  'document',
  'error',
  'export',
  'extends',
  'false',
  'finally',
  'function',
  'global',
  'globalthis',
  'implements',
  'import',
  'index',
  'interface',
  'javascript',
  'json',
  'markdown',
  'math',
  'module',
  'node',
  'nodejs',
  'null',
  'number',
  'object',
  'omit',
  'partial',
  'pick',
  'private',
  'process',
  'promise',
  'protected',
  'public',
  'readonly',
  'record',
  'regexp',
  'required',
  'return',
  'sqlite',
  'static',
  'string',
  'super',
  'symbol',
  'this',
  'throw',
  'true',
  'type',
  'typeof',
  'typescript',
  'uint8array',
  'undefined',
  'unknown',
  'value',
  'void',
  'weakmap',
  'weakset',
  'window',
  // Product, brand, AI model, OS, platform, browser, and infra proper nouns (Finding #9)
  'airpods',
  'alpine',
  'android',
  'ansible',
  'anthropic',
  'antigravity',
  'apple',
  'appstore',
  'aws',
  'azure',
  'babel',
  'bitbucket',
  'byteplus',
  'caddy',
  'chatgpt',
  'chrome',
  'chromium',
  'claude',
  'claudecode',
  'clickhouse',
  'cloudflare',
  'codebuddy',
  'copilot',
  'cursor',
  'datadog',
  'debian',
  'deepseek',
  'devin',
  'discord',
  'docker',
  'drizzle',
  'duckdb',
  'elasticsearch',
  'electron',
  'esbuild',
  'eslint',
  'fastapi',
  'fastlane',
  'fedora',
  'feishu',
  'figma',
  'filevault',
  'firebase',
  'firefox',
  'freehand',
  'gcp',
  'gemini',
  'github',
  'gitlab',
  'grafana',
  'graphql',
  'grpc',
  'helm',
  'homebrew',
  'hosthatch',
  'http2',
  'https',
  'huggingface',
  'icloud',
  'ipad',
  'iphone',
  'jest',
  'jira',
  'jwt',
  'keychain',
  'kubernetes',
  'langchain',
  'lark',
  'launchctl',
  'launchd',
  'leafagent',
  'linear',
  'linkedin',
  'linux',
  'litellm',
  'llamaindex',
  'localhost',
  'macbook',
  'macos',
  'medium',
  'mermaid',
  'minimax',
  'mistral',
  'mocha',
  'mongodb',
  'moonshot',
  'mysql',
  'netlify',
  'nextjs',
  'nginx',
  'notion',
  'nuxtjs',
  'oauth',
  'oauth2',
  'ollama',
  'openai',
  'openapi',
  'opencode',
  'openhands',
  'openrouter',
  'paypal',
  'perplexity',
  'playwright',
  'podman',
  'postgres',
  'postgresql',
  'powerpoint',
  'powershell',
  'prettier',
  'prisma',
  'prometheus',
  'protobuf',
  'puppeteer',
  'pytorch',
  'qwen',
  'reactjs',
  'reddit',
  'redis',
  'rollup',
  'safari',
  'saml',
  'selenium',
  'sentry',
  'sharepoint',
  'slack',
  'storybook',
  'stripe',
  'substack',
  'supabase',
  'sveltekit',
  'swagger',
  'systemd',
  'tailscale',
  'tailwind',
  'tailwindcss',
  'tauri',
  'telegram',
  'tensorflow',
  'terraform',
  'turbopack',
  'twitter',
  'ubuntu',
  'vercel',
  'vite',
  'vitest',
  'vllm',
  'volcengine',
  'vuejs',
  'webkit',
  'webpack',
  'websocket',
  'websockets',
  'wechat',
  'whatsapp',
  'win32',
  'windows',
  'windsurf',
  'wireguard',
  'workbuddy',
  'wordpress',
  'xcode',
  'youtube',
  'zhipu',
  // Non-symbol filesystem/placeholder tokens
  'issuen',
  'messagen',
  'node_modules',
  'noten',
  'tooln',
]);

const DELIVERABLE_WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const DELIVERABLE_HOST_PREFIX_RE = /^[A-Za-z0-9._-]{2,}:(~[\\/]|\/)/;
const DELIVERABLE_VIRTUAL_FS_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;
const DELIVERABLE_CONTROL_CHAR_RE = /[\0-\x1f\x7f]/;
const DELIVERABLE_SHELL_FLAG_RE = /^-[A-Za-z](?:\s|$)/;
const DELIVERABLE_SHELL_BINARY_OP_RE =
  /\s(?:&&|\|\||==|!=|=~|-eq|-ne|-lt|-le|-gt|-ge|-ef|-nt|-ot|-a|-o)\s/;
const DELIVERABLE_SHELL_META_CHAR_RE = /[;|<>`*]/;
const DELIVERABLE_SHELL_VAR_RE = /\$(?:\{|\(|[A-Za-z_])/;
const DELIVERABLE_SPACED_SLASH_RE = /\s\/\s/;
const DELIVERABLE_HTTP_URL_RE = /^https?:\/\//i;
const DELIVERABLE_QUOTED_SINGLE_TOKEN_RE = /(?:^|\s)'[^']*'(?=\s|$)/;
const DELIVERABLE_SHELL_SINGLE_QUOTE_VAR_RE = /'\$|\$'/;

function hasShellQuoting(s: string): boolean {
  if (s.includes('"')) return true;
  if (!s.includes("'")) return false;
  if (s.startsWith("'") || s.endsWith("'")) return true;
  if (DELIVERABLE_QUOTED_SINGLE_TOKEN_RE.test(s)) return true;
  if (DELIVERABLE_SHELL_SINGLE_QUOTE_VAR_RE.test(s)) return true;
  return false;
}
const DELIVERABLE_PLACEHOLDER_STEMS: ReadonlySet<string> = new Set([
  'bar',
  'baz',
  'demo',
  'doc',
  'docs',
  'draft',
  'example',
  'file',
  'filename',
  'filepath',
  'foo',
  'input',
  'my-file',
  'note',
  'notes',
  'output',
  'path',
  'placeholder',
  'report',
  'sample',
  'target',
  'temp',
  'test',
  'tmp',
  'xxx',
  'your-file',
]);

export interface SanitizeDeliverableTargetOptions {
  /** When true, requires an absolute (`/…`), tilde (`~/…`), or host-prefixed (`host:/…`, `host:~/…`) path. */
  readonly requireAbsoluteOrTilde?: boolean;
  /** Whether the match used the `![[...]]` embed prefix (vs bare `[[...]]`). */
  readonly isEmbed?: boolean;
  /** Raw untrimmed inner text inside `[[...]]` (used to reject bash `[[ expr ]]` spacing). */
  readonly rawInner?: string;
}

/**
 * Validates that a deliverable target extracted from `![[...]]` / `[[...]]` (or persisted in
 * `deliverables.file_path`) is a genuine deliverable path (absolute, tilde, host-prefixed,
 * real relative path, real directory, git-range filename, or filename with apostrophe) and NOT
 * a bash `[[ ... ]]` test expression, shell snippet, ellipsis placeholder (`...`), glob wildcard
 * (`*`/`?`), path traversal (`..` segment), sensitive path, or dummy filename (`a.md`, `path.md`).
 */
export function isSanitizedDeliverableTarget(
  target: string,
  opts: SanitizeDeliverableTargetOptions = {},
): boolean {
  if (!target) return false;
  if (
    opts.isEmbed === false &&
    typeof opts.rawInner === 'string' &&
    /^\s/.test(opts.rawInner) &&
    /\s$/.test(opts.rawInner)
  ) {
    return false;
  }
  const trimmed = target.trim();
  if (!trimmed || trimmed.length > 512) return false;
  if (DELIVERABLE_CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('[[') || trimmed.includes(']]')) return false;
  if (trimmed.startsWith('!')) return false;
  if (DELIVERABLE_SHELL_FLAG_RE.test(trimmed)) return false;
  if (DELIVERABLE_SHELL_BINARY_OP_RE.test(trimmed)) return false;
  if (DELIVERABLE_SHELL_META_CHAR_RE.test(trimmed)) return false;
  if (hasShellQuoting(trimmed)) return false;
  if (!DELIVERABLE_HTTP_URL_RE.test(trimmed) && trimmed.includes('?')) return false;
  if (DELIVERABLE_SHELL_VAR_RE.test(trimmed)) return false;
  if (DELIVERABLE_SPACED_SLASH_RE.test(trimmed)) return false;
  if (trimmed.includes('...') || trimmed.includes('…')) return false;

  const hostMatch = !DELIVERABLE_WINDOWS_DRIVE_RE.test(trimmed)
    ? DELIVERABLE_HOST_PREFIX_RE.exec(trimmed)
    : null;
  const stripped = hostMatch
    ? trimmed.slice(hostMatch[0].length - hostMatch[1]!.length)
    : trimmed;
  if (
    !stripped ||
    stripped === '/' ||
    stripped === '\\' ||
    stripped === '~' ||
    stripped === '~/' ||
    stripped === '~\\'
  ) {
    return false;
  }

  const normalizedSlashes = stripped.replaceAll('\\', '/');
  const withoutTrailingSlash = normalizedSlashes.replace(/\/+$/, '');
  if (!withoutTrailingSlash || withoutTrailingSlash === '~' || /^[A-Za-z]:$/.test(withoutTrailingSlash)) {
    return false;
  }

  // Reject path traversal (`..`) segments across both `/` and `\` while allowing `..` inside a real filename (e.g. git range `a..b.md`)
  const segments = withoutTrailingSlash.split('/');
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  const lastSeg = segments[segments.length - 1] ?? '';
  if (!lastSeg || lastSeg === '.' || lastSeg === '..') return false;

  if (DELIVERABLE_VIRTUAL_FS_RE.test(normalizedSlashes) || isSensitiveFilePath(stripped, { resolveSymlinks: false }).blocked) {
    return false;
  }

  const isWinDrive = DELIVERABLE_WINDOWS_DRIVE_RE.test(stripped);
  if (opts.requireAbsoluteOrTilde) {
    if (!normalizedSlashes.startsWith('/') && !normalizedSlashes.startsWith('~/') && !isWinDrive) {
      return false;
    }
    return true;
  }

  if (!normalizedSlashes.includes('/')) {
    if (!/\.[a-z0-9]{1,8}$/i.test(normalizedSlashes)) return false;
    const dotIdx = normalizedSlashes.lastIndexOf('.');
    const stem = dotIdx > 0 ? normalizedSlashes.slice(0, dotIdx) : '';
    if (stem.length < 2 || stem.endsWith('.') || DELIVERABLE_PLACEHOLDER_STEMS.has(stem.toLowerCase())) {
      return false;
    }
  }

  return true;
}

/**
 * Validator for deliverable entity nodes stored in `search_edges` / `search_temporal`:
 * rejects bash/shell syntax, globs, ellipses, `..` traversal segments, sensitive paths, and
 * bare dummy placeholders while preserving real relative deliverables, directories, git-range
 * filenames, and apostrophe filenames.
 */
export function isValidDeliverableGraphPath(rawPath: string): boolean {
  return isSanitizedDeliverableTarget(rawPath);
}

const SUPERSEDED_REASON_RE = /supersed|replac|obsolete|deprecat|outdated|取代|废弃|覆盖|替代/i;

/**
 * Normalizes a code file path reference for deterministic edge matching:
 * strips leading `./`, collapses redundant slashes, and trims anchored line numbers.
 */
export function normalizeGraphCodeFilePath(rawPath: string): string | null {
  if (!rawPath) return null;
  let cleaned = rawPath
    .trim()
    .replaceAll('\\', '/')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/{2,}/g, '/');

  // Strip workspace/worktree prefixes down to repo-relative `packages/`, `apps/`, `scripts/`, `test/` when present
  const anchorMatch = /(?:^|\/)((?:packages|apps|scripts|test|contracts|bin|skills)\/.+)$/.exec(cleaned);
  if (anchorMatch) {
    cleaned = anchorMatch[1]!;
  }

  if (!cleaned || cleaned.length > 240 || cleaned.includes('..') || cleaned.startsWith('/')) {
    // Keep only safe basename if absolute path outside known repo anchors
    if (cleaned.startsWith('/')) {
      const base = cleaned.slice(cleaned.lastIndexOf('/') + 1);
      if (base && base.length <= 120 && /\.[a-z0-9]+$/i.test(base)) {
        return base;
      }
    }
    return null;
  }
  return cleaned;
}

export function isMeaningfulCodeSymbol(raw: string): boolean {
  if (!raw || raw.length < 4 || raw.length > 80) return false;
  if (/^(?:I\d+|note\d+|v\d+)$/i.test(raw)) return false;
  const lower = raw.toLowerCase();
  if (SYMBOL_NOISE_SET.has(lower)) return false;
  const hasCamel = /[a-z0-9][A-Z]/.test(raw);
  const hasSnake = raw.includes('_') && /[A-Za-z]/.test(raw);
  return hasCamel || hasSnake;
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

export interface ExtractExportedSymbolsOptions {
  /** Max unique exported symbols to return (default: 128). */
  readonly maxSymbols?: number;
  /** Max characters to scan across the file (default: 1 MiB — never truncated at 3.2KB imports). */
  readonly maxScanChars?: number;
}

export interface CodeFileIndexSummary {
  readonly filePath: string;
  readonly symbols: readonly string[];
  readonly summaryText: string;
}

function isValidExportedSymbolName(raw: string): boolean {
  if (!raw || raw.length < 3 || raw.length > 80) return false;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) return false;
  return !SYMBOL_NOISE_SET.has(raw.toLowerCase());
}

/**
 * Extracts exported TS/JS symbols across the FULL source file in linear O(N) time
 * (never starved by leading import blocks exceeding 3.2KB).
 */
export function extractExportedCodeSymbols(
  sourceText: string,
  opts: ExtractExportedSymbolsOptions = {},
): string[] {
  if (!sourceText) return [];
  const maxSymbols = Math.max(1, opts.maxSymbols ?? DEFAULT_MAX_EXPORTED_SYMBOLS);
  const maxScanChars =
    opts.maxScanChars !== undefined && opts.maxScanChars > 0
      ? opts.maxScanChars
      : FULL_FILE_EXPORT_SCAN_MAX_CHARS;
  const text = sourceText.length > maxScanChars ? sourceText.slice(0, maxScanChars) : sourceText;

  const symbols: string[] = [];
  const seen = new Set<string>();
  const addSym = (raw: string): boolean => {
    const sym = raw.trim();
    if (!isValidExportedSymbolName(sym) || seen.has(sym)) return false;
    seen.add(sym);
    symbols.push(sym);
    return symbols.length >= maxSymbols;
  };

  EXPORTED_SYMBOL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXPORTED_SYMBOL_RE.exec(text)) !== null) {
    if (addSym(m[1]!)) return symbols;
  }

  // Strict linear O(N) brace-block scan (eliminates super-linear backtracking on unmatched `export {` runs)
  EXPORTED_BRACE_OPEN_RE.lastIndex = 0;
  while ((m = EXPORTED_BRACE_OPEN_RE.exec(text)) !== null) {
    const braceStart = m.index + m[0].length;
    const closeIdx = text.indexOf('}', braceStart);
    if (closeIdx === -1) break;
    EXPORTED_BRACE_OPEN_RE.lastIndex = closeIdx + 1;
    if (closeIdx - braceStart > MAX_EXPORTED_BRACE_BLOCK_CHARS) continue;
    const body = text.slice(braceStart, closeIdx);
    const parts = body.split(',');
    for (const part of parts) {
      const cleaned = part
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/[^\n]*/g, ' ')
        .replace(/^\s*type\s+/, '')
        .trim();
      if (!cleaned) continue;
      const asMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(cleaned);
      if (!asMatch) continue;
      const exportedName = asMatch[2] ?? asMatch[1]!;
      if (exportedName === 'default') continue;
      if (addSym(exportedName)) return symbols;
    }
  }

  CJS_EXPORT_SYMBOL_RE.lastIndex = 0;
  while ((m = CJS_EXPORT_SYMBOL_RE.exec(text)) !== null) {
    if (addSym(m[1]!)) return symbols;
  }

  return symbols;
}

/**
 * Builds a high-signal code file index summary combining normalized path, non-import
 * leading doc comments/declarations, and full-file exported symbols (eliminating 3.2KB
 * import-block starvation).
 */
export function extractCodeFileIndexSummary(
  filePath: string,
  sourceText: string,
  opts: ExtractExportedSymbolsOptions & { readonly maxBodyChars?: number } = {},
): CodeFileIndexSummary {
  const normPath = normalizeGraphCodeFilePath(filePath) ?? filePath.trim();
  const symbols = extractExportedCodeSymbols(sourceText, opts);
  const maxBodyChars = Math.max(256, opts.maxBodyChars ?? 2_400);

  // Skip leading import/blank lines to find doc comments and first real declarations
  const lines = sourceText.split(/\r?\n/);
  const keptLines: string[] = [];
  let inMultilineImport = false;
  let bodyChars = 0;
  for (let i = 0; i < lines.length && bodyChars < maxBodyChars; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (inMultilineImport) {
      if (/from\s+['"]/.test(trimmed) || trimmed.endsWith(';')) {
        inMultilineImport = false;
      }
      continue;
    }
    if (/^import\b/.test(trimmed)) {
      if (!/from\s+['"]/.test(trimmed) && !trimmed.endsWith(';') && !/^import\s+['"]/.test(trimmed)) {
        inMultilineImport = true;
      }
      continue;
    }
    keptLines.push(trimmed);
    bodyChars += trimmed.length + 1;
    if (keptLines.length >= 24) break;
  }

  const parts: string[] = [];
  if (normPath) parts.push(`file: ${normPath}`);
  if (symbols.length > 0) parts.push(`exports: ${symbols.join(' ')}`);
  if (keptLines.length > 0) parts.push(keptLines.join('\n').slice(0, maxBodyChars));

  return {
    filePath: normPath,
    symbols,
    summaryText: parts.join('\n'),
  };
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

function finitePositiveInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return null;
  return Math.trunc(val);
}

/**
 * Computes a bitemporal validity interval `[validAt, invalidAt)` for a `messages_meta` note row
 * without ever collapsing supersession into a static boolean flag.
 */
export function extractNoteTemporalInterval(
  createdAt: number,
  meta: Record<string, unknown> | null | undefined,
): BitemporalInterval {
  const validAt = finitePositiveInt(meta?.validAt) ?? Math.max(0, Math.trunc(createdAt || 0));

  // If the note is currently actively pinned in L0 (`systemPin === true`), ignore any stale
  // `invalidAt`/`supersededBy` metadata (e.g. left behind after an LKG rollback + re-pin).
  if (meta?.systemPin === true) {
    return { validAt, invalidAt: null, supersededBy: null };
  }

  const rawSupersededStr =
    typeof meta?.supersededBy === 'string' && meta.supersededBy.trim()
      ? meta.supersededBy.trim()
      : typeof meta?.replacedBy === 'string' && meta.replacedBy.trim()
        ? meta.replacedBy.trim()
        : null;
  const rawSupersededBy = rawSupersededStr
    ? /^I\d+$/i.test(rawSupersededStr)
      ? `I${rawSupersededStr.slice(1)}`
      : /^note\d+$/i.test(rawSupersededStr)
        ? `note${rawSupersededStr.slice(4)}`
        : rawSupersededStr
    : null;

  let invalidAt =
    finitePositiveInt(meta?.invalidAt) ??
    finitePositiveInt(meta?.supersededAt) ??
    finitePositiveInt(meta?.replacedAt);

  if (invalidAt === null && meta?.systemPin === false) {
    const unpinnedAt = finitePositiveInt(meta.unpinnedAt);
    const reason = typeof meta.unpinReason === 'string' ? meta.unpinReason : '';
    if (unpinnedAt !== null && (rawSupersededBy !== null || SUPERSEDED_REASON_RE.test(reason))) {
      invalidAt = unpinnedAt;
    }
  }

  return {
    validAt,
    invalidAt,
    supersededBy: rawSupersededBy,
  };
}

/**
 * Computes a bitemporal validity interval `[validAt, invalidAt)` for an `issues` row.
 * Active/done issues keep `invalidAt = null`; cancelled issues record their cancellation timestamp
 * so historical point-in-time queries (`asOfTs < invalidAt`) still see them as active!
 */
export function extractIssueTemporalInterval(
  createdAt: number,
  updatedAt: number,
  status: string,
  meta?: Record<string, unknown> | null,
): BitemporalInterval {
  const validAt = finitePositiveInt(meta?.validAt) ?? Math.max(0, Math.trunc(createdAt || 0));
  const explicitInvalid = finitePositiveInt(meta?.invalidAt);
  if (explicitInvalid !== null) {
    return { validAt, invalidAt: explicitInvalid, supersededBy: null };
  }
  if (status === 'cancelled') {
    const cancelledAt =
      finitePositiveInt(meta?.cancelledAt) ??
      finitePositiveInt(meta?.closedAt) ??
      Math.max(validAt, Math.trunc(updatedAt || 0));
    return { validAt, invalidAt: cancelledAt > 0 ? cancelledAt : null, supersededBy: null };
  }
  return { validAt, invalidAt: null, supersededBy: null };
}

/**
 * Returns true iff the entity/edge was already invalidated (superseded/cancelled) at or before `asOfTs`.
 */
export function isInvalidatedAtTimestamp(
  interval: { readonly validAt: number; readonly invalidAt: number | null },
  asOfTs: number,
): boolean {
  return interval.invalidAt !== null && interval.invalidAt <= asOfTs;
}

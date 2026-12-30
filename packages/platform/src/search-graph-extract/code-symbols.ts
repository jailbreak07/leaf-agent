/**
 * Linear-time O(N) TS/JS exported symbol extraction, code-symbol noise filtering,
 * and high-signal code file index summarization.
 */

import { normalizeGraphCodeFilePath } from './deliverable-paths.ts';

/** Matches explicit TS/JS exported symbol declarations in code/markdown snippets. */
export const EXPORTED_SYMBOL_RE =
  /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]{2,80})\b/g;

/** Matches opening of named export lists (`export { ... }`, `export type { ... }`) in strict O(N) time. */
const EXPORTED_BRACE_OPEN_RE = /\bexport\s+(?:type\s+)?\{/g;
const MAX_EXPORTED_BRACE_BLOCK_CHARS = 4_096;

/** Matches CommonJS `module.exports.foo =` / `exports.foo =`. */
const CJS_EXPORT_SYMBOL_RE = /\b(?:module\.)?exports\.([A-Za-z_][A-Za-z0-9_]{2,80})\s*=/g;

export const FULL_FILE_EXPORT_SCAN_MAX_CHARS = 1_048_576;
const DEFAULT_MAX_EXPORTED_SYMBOLS = 128;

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

export function isMeaningfulCodeSymbol(raw: string): boolean {
  if (!raw || raw.length < 4 || raw.length > 80) return false;
  if (/^(?:I\d+|note\d+|v\d+)$/i.test(raw)) return false;
  const lower = raw.toLowerCase();
  if (SYMBOL_NOISE_SET.has(lower)) return false;
  const hasCamel = /[a-z0-9][A-Z]/.test(raw);
  const hasSnake = raw.includes('_') && /[A-Za-z]/.test(raw);
  return hasCamel || hasSnake;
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

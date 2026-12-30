/**
 * Linear-time scanner extracting CJK and clean English technical string literals from JS/JSON
 * inside `<script>` data blocks while skipping JS comments, code boilerplate, CSS selectors,
 * data URIs/URLs, and base64/hex noise.
 */

import { MAX_HTML_SNIPPET_READ_BYTES, decodeHtmlEntities } from './lexer-helpers.ts';
import { stripHtmlTagsAndDecode } from './state-machine.ts';

const CJK_CHAR_TEST_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SCRIPT_ENTITY_ID_RE = /^(?:I\d+|note\d+|inbox:\d+)$/i;
const SCRIPT_COMMIT_SHA_RE = /^(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}$/;
const SCRIPT_CAMEL_IDENT_RE = /^[A-Za-z][A-Za-z0-9]*(?:[a-z0-9][A-Z]|[A-Z]{2,}[a-z])[A-Za-z0-9]*$/;
const SCRIPT_SNAKE_IDENT_RE = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/;
const SCRIPT_FILE_PATH_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|markdown|html?|css|scss|sql|rs|py|go|java|kt|swift|rb|php|sh|bash|zsh|yaml|yml|toml|ini|txt|csv|pdf|svg|xml|wasm)$/i;
const SCRIPT_REPO_PATH_RE = /^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@+-]+)+(?::\d+(?:-\d+)?)?$/;
const SCRIPT_FILE_NAME_RE = /^[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|markdown|html?|css|sql|rs|py|go|yaml|yml|toml|txt|csv|pdf|svg)$/i;
const SCRIPT_MIME_TYPE_RE = /^(?:application|text|image|audio|video|font|multipart)\/[a-z0-9.+-]+$/i;
const SCRIPT_URI_OR_URL_RE = /^(?:data:|javascript:|blob:|mailto:|about:|chrome:|file:|https?:\/\/|wss?:\/\/)/i;
const SCRIPT_CSS_SELECTOR_OR_COLOR_RE = /^[.#@:*[\]>+~]/;
const SCRIPT_CSS_DECL_RE = /^[a-z-]{2,32}\s*:\s*(?:none|block|inline|flex|grid|auto|inherit|initial|unset|solid|dashed|hidden|visible|relative|absolute|fixed|sticky|pointer|normal|bold|\d+(?:\.\d+)?(?:px|em|rem|vh|vw|%|ms|s|deg)|#[0-9a-f]{3,8}|rgba?\([^)]*\)|var\([^)]*\))$/i;
const SCRIPT_DOM_GLOBAL_RE =
  /^(?:window|document|globalThis|console|navigator|location|history|localStorage|sessionStorage|Math|Object|Array|JSON|Promise|Event|Element|Node|HTMLElement|RegExp|Date|Error)\.[A-Za-z_$][\w$.]*$/;
const SCRIPT_SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+-]+$/;
const SCRIPT_JS_NOISE_RE = /[{}[\];]|=>|===|!==|&&|\|\||\/\*|\*\/|\b[a-zA-Z_$][\w$]*\.[a-zA-Z_$][\w$]*\s*\(|\b(?:function|return|typeof|instanceof|const|let|var)\s+[A-Za-z_$]/;
const SCRIPT_BASE64_OR_HEX_BLOB_RE = /(?:^|[\s,=:])[A-Za-z0-9+/_-]{44,}={0,2}(?:$|[\s,;])/;
const SCRIPT_ENGLISH_WORD_RE = /[A-Za-z]{2,}/g;
const SCRIPT_MAX_ASCII_LITERAL_LEN = 1024;

function isCleanTechnicalAsciiScriptLiteral(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 3 || s.length > SCRIPT_MAX_ASCII_LITERAL_LEN) return false;
  if (SCRIPT_ENTITY_ID_RE.test(s)) return true;
  if (s.length < 4) return false;
  if (SCRIPT_URI_OR_URL_RE.test(s)) return false;
  if (SCRIPT_CSS_SELECTOR_OR_COLOR_RE.test(s)) return false;
  if (SCRIPT_CSS_DECL_RE.test(s)) return false;
  if (SCRIPT_DOM_GLOBAL_RE.test(s)) return false;
  if (SCRIPT_MIME_TYPE_RE.test(s)) return false;
  if (SCRIPT_JS_NOISE_RE.test(s)) return false;
  if (SCRIPT_SVG_PATH_RE.test(s)) return false;
  if (SCRIPT_BASE64_OR_HEX_BLOB_RE.test(s)) return false;

  // Single-token technical identifiers, commit SHAs, file names, and repo paths
  if (!/\s/.test(s)) {
    if (SCRIPT_COMMIT_SHA_RE.test(s)) return true;
    if (s.length <= 96 && (SCRIPT_CAMEL_IDENT_RE.test(s) || SCRIPT_SNAKE_IDENT_RE.test(s))) return true;
    if (s.length <= 240 && SCRIPT_FILE_NAME_RE.test(s)) return true;
    if (
      s.length <= 240 &&
      SCRIPT_REPO_PATH_RE.test(s) &&
      !s.startsWith('.') &&
      (s.split('/').length >= 3 || SCRIPT_FILE_PATH_EXT_RE.test(s))
    ) {
      return true;
    }
    return false;
  }

  // Multi-word readable English phrases, titles, and metrics (e.g. "2.08ms vs 7.07ms", "Gateway Diff Storm")
  if (s.includes('</') || s.includes('/>') || /<\/?[a-z][\w-]*[\s>]/i.test(s)) {
    return false;
  }
  const words = s.match(SCRIPT_ENGLISH_WORD_RE);
  if (!words || words.length < 2) return false;
  // Require mostly printable readable characters and avoid symbol-heavy code/expressions
  let alnumOrSpace = 0;
  for (let idx = 0; idx < s.length; idx += 1) {
    const code = s.charCodeAt(idx);
    if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 32 ||
      code === 45 || // '-'
      code === 46 || // '.'
      code === 47 || // '/'
      code === 95 || // '_'
      code === 37 || // '%'
      code === 58 || // ':'
      code === 40 || // '('
      code === 41 || // ')'
      code === 44 // ','
    ) {
      alnumOrSpace += 1;
    }
  }
  return alnumOrSpace / s.length >= 0.85;
}

export function extractCjkStringLiteralsFromScript(scriptBody: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const n = Math.min(scriptBody.length, MAX_HTML_SNIPPET_READ_BYTES);
  let i = 0;

  while (i < n) {
    const ch = scriptBody[i]!;
    if (ch === '/' && i + 1 < n) {
      const next = scriptBody[i + 1]!;
      if (next === '/') {
        i += 2;
        while (i < n && scriptBody[i] !== '\n') i += 1;
        continue;
      }
      if (next === '*') {
        i += 2;
        while (i + 1 < n && !(scriptBody[i] === '*' && scriptBody[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      let buf = '';
      while (i < n) {
        const c = scriptBody[i]!;
        if (c === '\\' && i + 1 < n) {
          const esc = scriptBody[i + 1]!;
          if (esc === 'n' || esc === 'r' || esc === 't') {
            buf += ' ';
            i += 2;
          } else if (esc === 'u' && i + 5 < n && /^[0-9a-fA-F]{4}$/.test(scriptBody.slice(i + 2, i + 6))) {
            buf += String.fromCharCode(Number.parseInt(scriptBody.slice(i + 2, i + 6), 16));
            i += 6;
          } else {
            buf += esc;
            i += 2;
          }
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === '\n' && quote !== '`') {
          i += 1;
          break;
        }
        buf += c;
        i += 1;
      }
      const noTemplateExpr = quote === '`' ? buf.replace(/\$\{[^}]*\}/g, ' ') : buf;
      const hasCjk = CJK_CHAR_TEST_RE.test(noTemplateExpr);
      if (hasCjk || isCleanTechnicalAsciiScriptLiteral(noTemplateExpr)) {
        const cleaned = hasCjk
          ? stripHtmlTagsAndDecode(noTemplateExpr)
          : decodeHtmlEntities(noTemplateExpr).replace(/\s+/g, ' ').trim();
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          out.push(cleaned);
        }
      }
      continue;
    }
    i += 1;
  }
  return out;
}

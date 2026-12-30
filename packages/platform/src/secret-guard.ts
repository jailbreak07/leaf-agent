// Shared secret detection & redaction guard for non-secret runtime policy, logs, and RPC payloads.
// Pure OSS: zero hardcoded private identifiers or host-specific paths.

import {
  PEM_PRIVATE_KEY,
  REDACTED_MARKER_SOURCE,
  REDACTED_VALUE_BOUNDARY_LOOKAHEAD,
  REDACTED_VALUE_BOUNDARY_RE,
  SECRET_KEY_HINT_RE,
  SECRET_RULES,
  allowsNumericSecretValue,
  detectEscapedQuoteTokenAt,
  hasCookieObjectValueSecret,
  isAuthorizationHeaderKey,
  isBenignSpaceFlagToken,
  isCookieHeaderKey,
  isPinSecretKey,
  isSecretKeyName,
  isSecretValue,
  matchQuotedKeyAssignedValue,
  redactCookieValueList,
  unquoteAssignmentValue,
} from './secret-guard/patterns-and-keys.ts';

export { isSecretKeyName, type SecretPatternRule } from './secret-guard/patterns-and-keys.ts';

const COOKIE_HEADER_KEY_SOURCE =
  '(?:(?<![A-Za-z0-9_-])(?:(--)?((?:set[-_]?)?cookie)([ \\t]*=[ \\t]*|[ \\t]*:(?!\\/\\/)[ \\t]*)|(--)((?:set[-_]?)?cookie)([ \\t]+))|(?<!\\\\)(?:"((?:set[-_]?)?cookie)"|\'((?:set[-_]?)?cookie)\')([ \\t]*:[ \\t]*)|(?:(\\\\+)"((?:set[-_]?)?cookie)\\10"|(\\\\+)\'((?:set[-_]?)?cookie)\\12\')([ \\t]*:[ \\t]*))';
const UNQUOTED_COOKIE_ITEM_SOURCE =
  `(?:expires=[^;\\r\\n|"'<>\\\\\`]+|[A-Za-z0-9_.~-]+=(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${REDACTED_MARKER_SOURCE}${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}|[^;\\s|"'<>\\\\\`,()]+)|[^\\s'",;|<>()[\\]{}\\\\\`]+)`;
const UNQUOTED_COOKIE_LIST_SOURCE = `${UNQUOTED_COOKIE_ITEM_SOURCE}(?:[ \\t]*;[ \\t]*${UNQUOTED_COOKIE_ITEM_SOURCE})*`;
const SECRET_ASSIGN_OR_FLAG_SOURCE =
  '(?:(?<![A-Za-z0-9_-])(?:(--)?([A-Za-z0-9][A-Za-z0-9_-]{2,})(\\s*=\\s*|\\s*:(?!\\/\\/)\\s*)|(--)([A-Za-z0-9][A-Za-z0-9_-]{2,})([ \\t]+))|(?<!\\\\)(?:"([A-Za-z0-9][A-Za-z0-9_-]{2,})"|\'([A-Za-z0-9][A-Za-z0-9_-]{2,})\')(\\s*:\\s*)|(?:(\\\\+)"([A-Za-z0-9][A-Za-z0-9_-]{2,})\\10"|(\\\\+)\'([A-Za-z0-9][A-Za-z0-9_-]{2,})\\12\')(\\s*:\\s*))';
const ENV_ASSIGN_VALUE_SOURCE =
  `("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${REDACTED_MARKER_SOURCE}${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}|(?:(?!\\\\+["'])[^\\s'",;&#|])+)`;
const HEADER_ASSIGN_VALUE_SOURCE =
  `("(?:[^"\\\\\\r\\n]|\\\\.)*"|'(?:[^'\\\\\\r\\n]|\\\\.)*'|${REDACTED_MARKER_SOURCE}${REDACTED_VALUE_BOUNDARY_LOOKAHEAD}|(?:(?!\\\\+["'])[^\\s'",;|])+)`;

function redactCookieObjectValue(val: string): string {
  const pass1 = redactSecrets(val);
  if (pass1.includes('=')) {
    const res = redactCookieValueList(pass1);
    return res.changed ? res.value : pass1;
  }
  return hasCookieObjectValueSecret(pass1) ? '[REDACTED]' : pass1;
}

function scanCookieHeaders(
  text: string,
  onSecret: (match: { index: number; prefix: string; redactedVal: string; endIndex: number }) => boolean,
): void {
  if (!/cookie/i.test(text)) return;
  const keyRe = new RegExp(COOKIE_HEADER_KEY_SOURCE, 'gi');
  const listRe = new RegExp(UNQUOTED_COOKIE_LIST_SOURCE, 'yi');
  let keyMatch: RegExpExecArray | null;
  while ((keyMatch = keyRe.exec(text)) !== null) {
    let quotedKeyQuote: string | null = null;
    if (keyMatch[7] !== undefined) quotedKeyQuote = '"';
    else if (keyMatch[8] !== undefined) quotedKeyQuote = "'";
    else if (keyMatch[11] !== undefined) quotedKeyQuote = `${keyMatch[10]!}"`;
    else if (keyMatch[13] !== undefined) quotedKeyQuote = `${keyMatch[12]!}'`;
    const isSpaceFlag = Boolean(keyMatch[4]);
    const isEqAssign = Boolean(keyMatch[3]?.includes('='));
    const nextChar = text[keyRe.lastIndex];
    const escapedValQuote = quotedKeyQuote ? null : detectEscapedQuoteTokenAt(text, keyRe.lastIndex);
    const directValQuote = !quotedKeyQuote && !escapedValQuote && (nextChar === '"' || nextChar === "'") ? nextChar : null;
    const effectiveValQuote = quotedKeyQuote ?? escapedValQuote ?? directValQuote;

    let rawVal: string;
    let endIndex: number;
    if (effectiveValQuote) {
      const matchedVal = matchQuotedKeyAssignedValue(text, keyRe.lastIndex, effectiveValQuote);
      if (!matchedVal) continue;
      rawVal = matchedVal;
      endIndex = keyRe.lastIndex + matchedVal.length;
    } else {
      listRe.lastIndex = keyRe.lastIndex;
      const listMatch = listRe.exec(text);
      if (!listMatch) continue;
      rawVal = listMatch[0]!;
      endIndex = listRe.lastIndex;
    }

    const inner = effectiveValQuote ? unquoteAssignmentValue(rawVal, effectiveValQuote) : rawVal;
    const isWrappedByQuote =
      Boolean(effectiveValQuote) &&
      rawVal.length >= effectiveValQuote!.length * 2 &&
      rawVal.startsWith(effectiveValQuote!) &&
      rawVal.endsWith(effectiveValQuote!);

    let redactedInner: string | null = null;
    if (inner.includes('=')) {
      const listResult = redactCookieValueList(inner);
      if (listResult.changed) {
        redactedInner = listResult.value;
      }
    } else if (isEqAssign && !isSpaceFlag) {
      if (isSecretValue(rawVal, true, 'cookie', effectiveValQuote)) {
        redactedInner = '[REDACTED]';
      }
    } else if (quotedKeyQuote && isWrappedByQuote && hasCookieObjectValueSecret(inner)) {
      redactedInner = '[REDACTED]';
    }

    if (redactedInner === null) continue;
    keyRe.lastIndex = endIndex;
    const redactedVal = isWrappedByQuote
      ? `${effectiveValQuote!}${redactedInner}${effectiveValQuote!}`
      : redactedInner;
    if (onSecret({ index: keyMatch.index, prefix: keyMatch[0], redactedVal, endIndex })) {
      return;
    }
  }
}

function hasCookieHeaderSecret(text: string): boolean {
  let found = false;
  scanCookieHeaders(text, () => {
    found = true;
    return true;
  });
  return found;
}

function redactCookieHeaders(text: string): string {
  let out = '';
  let cursor = 0;
  scanCookieHeaders(text, ({ index, prefix, redactedVal, endIndex }) => {
    out += text.slice(cursor, index) + `${prefix}${redactedVal}`;
    cursor = endIndex;
    return false;
  });
  return cursor === 0 ? text : out + text.slice(cursor);
}

function scanSecretEnvAssignments(
  text: string,
  onSecret: (match: {
    index: number;
    prefix: string;
    rawVal: string;
    endIndex: number;
    quotedKeyQuote: string | null;
    escapedValQuote: string | null;
  }) => boolean,
): void {
  if ((!text.includes('=') && !text.includes(':') && !text.includes('--')) || !SECRET_KEY_HINT_RE.test(text)) {
    return;
  }
  const keyRe = new RegExp(SECRET_ASSIGN_OR_FLAG_SOURCE, 'g');
  const valRe = new RegExp(ENV_ASSIGN_VALUE_SOURCE, 'yi');
  const headerValRe = new RegExp(HEADER_ASSIGN_VALUE_SOURCE, 'yi');
  let keyMatch: RegExpExecArray | null;
  while ((keyMatch = keyRe.exec(text)) !== null) {
    let quotedKeyQuote: string | null = null;
    if (keyMatch[7] !== undefined) quotedKeyQuote = '"';
    else if (keyMatch[8] !== undefined) quotedKeyQuote = "'";
    else if (keyMatch[11] !== undefined) quotedKeyQuote = `${keyMatch[10]!}"`;
    else if (keyMatch[13] !== undefined) quotedKeyQuote = `${keyMatch[12]!}'`;
    const key = (keyMatch[2] ?? keyMatch[5] ?? keyMatch[7] ?? keyMatch[8] ?? keyMatch[11] ?? keyMatch[13])!;
    const isSpaceFlag = Boolean(keyMatch[4]);
    if (isCookieHeaderKey(key) || !isSecretKeyName(key)) continue;
    // The assignment scanner also sees the first `=` in JavaScript equality
    // operators such as `pin === value`. Only a single assignment operator is
    // eligible for redaction. Without this guard, replacing the apparent
    // secret value corrupts executable HTML and causes a syntax error.
    if (!isSpaceFlag && keyMatch[3] !== undefined) {
      const afterOperator = text.slice(keyMatch.index + keyMatch[0].length);
      if (afterOperator.startsWith('=')) continue;
    }
    let rawVal: string;
    let endIndex: number;
    const escapedValQuote = quotedKeyQuote ? null : detectEscapedQuoteTokenAt(text, keyRe.lastIndex);
    const effectiveValQuote = quotedKeyQuote ?? escapedValQuote;
    if (effectiveValQuote) {
      const matchedVal = matchQuotedKeyAssignedValue(text, keyRe.lastIndex, effectiveValQuote);
      if (!matchedVal) continue;
      rawVal = matchedVal;
      endIndex = keyRe.lastIndex + matchedVal.length;
    } else {
      const activeValRe = !isSpaceFlag && Boolean(keyMatch[3]?.includes(':')) ? headerValRe : valRe;
      activeValRe.lastIndex = keyRe.lastIndex;
      const valMatch = activeValRe.exec(text);
      if (!valMatch) continue;
      rawVal = valMatch[1]!;
      endIndex = activeValRe.lastIndex;
    }
    if (isSpaceFlag && isBenignSpaceFlagToken(key, rawVal, escapedValQuote)) continue;
    keyRe.lastIndex = endIndex;
    // A JS router may assign its current fragment to a variable named token.
    // Recognize complete reads only, never quoted values, bare identifiers or flags.
    if (key === 'token' && !keyMatch[1] && keyMatch[3]?.includes('=')) {
      const declaration = /\b(?:const|let|var)\s+$/.test(text.slice(Math.max(0, keyMatch.index - 32), keyMatch.index));
      if (declaration && /^(?:[\w$]+\.)*[a-zA-Z_$][\w$]*\(\d*\)$/.test(rawVal)) continue;
      if ((declaration || text[endIndex] === ';' || text[endIndex] === ',') &&
          /^(?:(?:window|document)\.)?location\.(?:hash|search)(?:\.(?:slice|substring)\(1\))?$/.test(rawVal)) continue;
    }
    if (!isSecretValue(rawVal, true, key, effectiveValQuote)) continue;
    if (onSecret({ index: keyMatch.index, prefix: keyMatch[0], rawVal, endIndex, quotedKeyQuote, escapedValQuote })) {
      return;
    }
  }
}

function hasSecretEnvAssignment(text: string): boolean {
  let found = false;
  scanSecretEnvAssignments(text, () => {
    found = true;
    return true;
  });
  return found;
}

function redactSecretEnvAssignments(text: string): string {
  let out = '';
  let cursor = 0;
  scanSecretEnvAssignments(text, ({ index, prefix, rawVal, endIndex, quotedKeyQuote, escapedValQuote }) => {
    let redactedVal = '[REDACTED]';
    if (quotedKeyQuote) {
      if (quotedKeyQuote.length === 1 && rawVal.startsWith('"') && rawVal.endsWith('"')) redactedVal = '"[REDACTED]"';
      else if (quotedKeyQuote.length === 1 && rawVal.startsWith("'") && rawVal.endsWith("'")) redactedVal = "'[REDACTED]'";
      else redactedVal = `${quotedKeyQuote}[REDACTED]${quotedKeyQuote}`;
    } else if (!REDACTED_VALUE_BOUNDARY_RE.test(text.slice(endIndex))) {
      // Preserve outer quotes when a quoted value is immediately followed by non-boundary
      // characters (e.g. `api_key="foo"password="bar"` or `api_key="foo"/path`) so stripping
      // quotes cannot glue `[REDACTED]` into an unredacted-looking token on subsequent scans.
      if (escapedValQuote && rawVal.length >= escapedValQuote.length * 2 && rawVal.startsWith(escapedValQuote) && rawVal.endsWith(escapedValQuote)) {
        redactedVal = `${escapedValQuote}[REDACTED]${escapedValQuote}`;
      } else if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
        redactedVal = '"[REDACTED]"';
      } else if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
        redactedVal = "'[REDACTED]'";
      }
    }
    out += text.slice(cursor, index) + `${prefix}${redactedVal}`;
    cursor = endIndex;
    return false;
  });
  return cursor === 0 ? text : out + text.slice(cursor);
}

function findStringSecretRule(text: string): string | null {
  for (const rule of SECRET_RULES) {
    if (rule.requiredLiteral && !text.includes(rule.requiredLiteral)) continue;
    if (rule.detect.test(text)) {
      return rule.name;
    }
  }
  if (hasCookieHeaderSecret(text)) {
    return 'cookie_header';
  }
  if (hasSecretEnvAssignment(text)) {
    return 'secret_env_assignment';
  }
  return null;
}

/**
 * Recursively inspects strings, arrays, and plain objects for secret material
 * (API keys, OAuth/GitHub/Slack tokens, JWTs, PEM private keys, credentialed proxy URLs,
 * Leaf session tokens, Cookie/Set-Cookie headers, Authorization headers,
 * `*_SECRET=` / `*_TOKEN=` / `*_API_KEY=` assignments, and secret-named object keys with non-empty values).
 *
 * Returns a redacted violation message including the offending path (never the secret itself),
 * or `null` when clean.
 */
export function findSecretViolation(value: unknown, pathPrefix = '$'): string | null {
  const seen = new WeakSet<object>();

  const visit = (node: unknown, currentPath: string): string | null => {
    if (typeof node === 'string') {
      const ruleName = findStringSecretRule(node);
      if (ruleName) {
        return `Secret pattern "${ruleName}" forbidden at ${currentPath}`;
      }
      return null;
    }
    if (node === null || node === undefined || typeof node !== 'object') {
      return null;
    }
    if (seen.has(node)) return null;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const hit = visit(node[i], `${currentPath}[${i}]`);
        if (hit) return hit;
      }
      return null;
    }

    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      const keyHit = findStringSecretRule(key);
      if (keyHit) {
        return `Secret pattern "${keyHit}" forbidden in key at ${currentPath}`;
      }
      const nextPath = currentPath === '$' ? key : `${currentPath}.${key}`;
      if (isCookieHeaderKey(key)) {
        if (typeof val === 'string' && hasCookieObjectValueSecret(val)) {
          return `Secret key "${key}" forbidden at ${nextPath}`;
        }
        if (Array.isArray(val)) {
          for (let i = 0; i < val.length; i += 1) {
            if (typeof val[i] === 'string' && hasCookieObjectValueSecret(val[i] as string)) {
              return `Secret key "${key}" forbidden at ${nextPath}[${i}]`;
            }
          }
        }
      } else if (isAuthorizationHeaderKey(key) && typeof val === 'string') {
        const authHit = findStringSecretRule(`${key}: ${val}`);
        if (authHit) {
          return `Secret pattern "${authHit}" forbidden at ${nextPath}`;
        }
      } else if (typeof val === 'string' && isSecretKeyName(key) && isSecretValue(val, false, key)) {
        return `Secret key "${key}" forbidden at ${nextPath}`;
      }
      const valHit = visit(val, nextPath);
      if (valHit) return valHit;
    }
    return null;
  };

  return visit(value, pathPrefix);
}

/**
 * Redacts all known secret patterns from free-form text (logs, diagnostics, error output).
 * With preserveLines, keep one result line per input line for structured views such as patches.
 */
export function redactSecrets(text: string, options?: { preserveLines?: boolean }): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  for (const rule of SECRET_RULES) {
    if (rule.requiredLiteral && !out.includes(rule.requiredLiteral)) continue;
    if (options?.preserveLines && rule === PEM_PRIVATE_KEY) {
      out = out.replace(rule.redact, block => block.replace(/[^\r\n]+/g, PEM_PRIVATE_KEY.replacement));
    } else if (typeof rule.replacement === 'string') {
      out = out.replace(rule.redact, rule.replacement);
    } else {
      out = out.replace(rule.redact, rule.replacement);
    }
  }
  out = redactCookieHeaders(out);
  // An empty assignment must not consume the following line as its value.
  if (options?.preserveLines) return out.split('\n').map(redactSecretEnvAssignments).join('\n');
  return redactSecretEnvAssignments(out);
}

const MAX_REDACT_VALUE_DEPTH = 32;

/**
 * Recursively redacts secret strings and secret-bearing structured fields (including
 * Cookie/Set-Cookie/Authorization headers and secret-named keys) inside JSON-compatible values
 * without breaking JSON serialization or mutating non-secret structured metadata.
 */
export function redactSecretValue<T>(
  value: T,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  stringMemo?: Map<string, string>,
): T {
  if (typeof value === 'string') {
    const cached = stringMemo?.get(value);
    if (cached !== undefined) return cached as T;
    const redacted = redactSecrets(value);
    stringMemo?.set(value, redacted);
    return redacted as T;
  }
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_VALUE_DEPTH) return '[REDACTED_DEPTH_LIMIT]' as T;
  if (seen.has(value)) return '[REDACTED_CIRCULAR]' as T;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSecretValue(item, depth + 1, seen, stringMemo)) as T;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isCookieHeaderKey(k)) {
        if (typeof v === 'string') {
          out[k] = redactCookieObjectValue(v);
        } else if (Array.isArray(v)) {
          out[k] = v.map((item) =>
            typeof item === 'string' ? redactCookieObjectValue(item) : redactSecretValue(item, depth + 1, seen, stringMemo),
          );
        } else {
          out[k] = redactSecretValue(v, depth + 1, seen, stringMemo);
        }
      } else if (isAuthorizationHeaderKey(k) && typeof v === 'string') {
        const prefix = `${k}: `;
        const redacted = redactSecrets(prefix + v);
        out[k] = redacted.startsWith(prefix) ? redacted.slice(prefix.length) : redactSecrets(v);
      } else if (isSecretKeyName(k) && typeof v === 'string' && isSecretValue(v, false, k)) {
        out[k] = '[REDACTED]';
      } else if (
        isSecretKeyName(k) &&
        typeof v === 'number' &&
        (isPinSecretKey(k) ? isSecretValue(String(v), false, k) : allowsNumericSecretValue(k))
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecretValue(v, depth + 1, seen, stringMemo);
      }
    }
    return out as T;
  } finally {
    seen.delete(value);
  }
}

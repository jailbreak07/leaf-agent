import fs from 'node:fs';
import path from 'node:path';

export const WORKSPACE_SCOPE = '@leaf/';

export type WorkspaceDagViolationKind =
  | 'missing-package-json'
  | 'invalid-package-json'
  | 'invalid-package-name'
  | 'missing-exports'
  | 'broken-export-target'
  | 'invalid-dependencies'
  | 'undeclared-workspace-dep'
  | 'unused-workspace-dep'
  | 'unknown-workspace-dep'
  | 'actual-import-cycle'
  | 'declared-dependency-cycle';

export interface WorkspaceDagViolation {
  kind: WorkspaceDagViolationKind;
  pkg: string;
  message: string;
}

export interface WorkspaceImportRef {
  targetPkg: string;
  fromFile: string;
  specifier: string;
}

export interface WorkspacePackageInfo {
  dirName: string;
  name: string;
  declaredDeps: string[];
  actualDeps: string[];
  exportTargets: string[];
}

export interface WorkspaceDagReport {
  packages: WorkspacePackageInfo[];
  actualGraph: Record<string, string[]>;
  declaredGraph: Record<string, string[]>;
  actualCycles: string[][];
  declaredCycles: string[][];
  violations: WorkspaceDagViolation[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

export type TokenType =
  | 'ident'
  | 'string'
  | 'template'
  | 'template-head'
  | 'template-middle'
  | 'template-tail'
  | 'regex'
  | 'number'
  | 'punct';

export interface Token {
  type: TokenType;
  value: string;
  hasLineBreakBefore: boolean;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'of',
  'new',
  'else',
  'do',
  'export',
  'default',
  'extends',
  'as',
  'satisfies',
  'keyof',
  'readonly',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const THREE_CHAR_PUNCTS = new Set([
  '...',
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '**=',
  '&&=',
  '||=',
  '??=',
]);

const TWO_CHAR_PUNCTS = new Set([
  '=>',
  '++',
  '--',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '<<',
  '>>',
  '**',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
]);

const NON_CALL_REQUIRE_PRECEDERS = new Set(['function', 'new']);

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 || // ' '
    code === 9 || // '\t'
    code === 10 || // '\n'
    code === 13 || // '\r'
    code === 12 || // '\f'
    code === 11 || // '\v'
    code === 0x00a0 ||
    code === 0xfeff ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isLineTerminatorCode(code: number): boolean {
  return code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
}

function isLineTerminator(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function isIdentPartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function decodeEscape(source: string, backslashIdx: number): { char: string; nextIndex: number } {
  const next = source[backslashIdx + 1];
  if (next === undefined) return { char: '\\', nextIndex: backslashIdx + 1 };
  switch (next) {
    case 'n':
      return { char: '\n', nextIndex: backslashIdx + 2 };
    case 'r':
      return { char: '\r', nextIndex: backslashIdx + 2 };
    case 't':
      return { char: '\t', nextIndex: backslashIdx + 2 };
    case 'b':
      return { char: '\b', nextIndex: backslashIdx + 2 };
    case 'f':
      return { char: '\f', nextIndex: backslashIdx + 2 };
    case 'v':
      return { char: '\v', nextIndex: backslashIdx + 2 };
    case '0':
      return { char: '\0', nextIndex: backslashIdx + 2 };
    case '\n':
      return { char: '', nextIndex: backslashIdx + 2 };
    case '\r':
      return {
        char: '',
        nextIndex: source[backslashIdx + 2] === '\n' ? backslashIdx + 3 : backslashIdx + 2,
      };
    case 'x': {
      const hex = source.slice(backslashIdx + 2, backslashIdx + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: backslashIdx + 4 };
      }
      return { char: 'x', nextIndex: backslashIdx + 2 };
    }
    case 'u': {
      if (source[backslashIdx + 2] === '{') {
        const endBrace = source.indexOf('}', backslashIdx + 3);
        if (endBrace !== -1) {
          const hex = source.slice(backslashIdx + 3, endBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const cp = Number.parseInt(hex, 16);
            if (cp <= 0x10ffff) {
              return { char: String.fromCodePoint(cp), nextIndex: endBrace + 1 };
            }
          }
        }
      } else {
        const hex = source.slice(backslashIdx + 2, backslashIdx + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: backslashIdx + 6 };
        }
      }
      return { char: 'u', nextIndex: backslashIdx + 2 };
    }
    default:
      return { char: next, nextIndex: backslashIdx + 2 };
  }
}

function readQuotedString(source: string, startIdx: number): { value: string; nextIndex: number } {
  const quoteCode = source.charCodeAt(startIdx);
  let i = startIdx + 1;
  let chunkStart = i;
  let value = '';
  const n = source.length;
  while (i < n) {
    const code = source.charCodeAt(i);
    if (code === 92) { // '\\'
      if (i > chunkStart) value += source.slice(chunkStart, i);
      const decoded = decodeEscape(source, i);
      value += decoded.char;
      i = decoded.nextIndex;
      chunkStart = i;
      continue;
    }
    if (code === quoteCode) {
      if (i > chunkStart) value += source.slice(chunkStart, i);
      return { value, nextIndex: i + 1 };
    }
    if (isLineTerminatorCode(code)) {
      if (i > chunkStart) value += source.slice(chunkStart, i);
      return { value, nextIndex: i };
    }
    i += 1;
  }
  if (i > chunkStart) value += source.slice(chunkStart, i);
  return { value, nextIndex: i };
}

function readTemplateSegment(
  source: string,
  startIdx: number,
  isContinuation: boolean,
): { token: { type: TokenType; value: string }; openedInterpolation: boolean; nextIndex: number } {
  let i = startIdx + 1; // skip opening '`' or closing '}'
  let chunkStart = i;
  let value = '';
  const n = source.length;
  while (i < n) {
    const code = source.charCodeAt(i);
    if (code === 92) { // '\\'
      if (i > chunkStart) value += source.slice(chunkStart, i);
      const decoded = decodeEscape(source, i);
      value += decoded.char;
      i = decoded.nextIndex;
      chunkStart = i;
      continue;
    }
    if (code === 96) { // '`'
      if (i > chunkStart) value += source.slice(chunkStart, i);
      return {
        token: { type: isContinuation ? 'template-tail' : 'template', value },
        openedInterpolation: false,
        nextIndex: i + 1,
      };
    }
    if (code === 36 && source.charCodeAt(i + 1) === 123) { // '${'
      if (i > chunkStart) value += source.slice(chunkStart, i);
      return {
        token: { type: isContinuation ? 'template-middle' : 'template-head', value },
        openedInterpolation: true,
        nextIndex: i + 2,
      };
    }
    i += 1;
  }
  if (i > chunkStart) value += source.slice(chunkStart, i);
  return {
    token: { type: isContinuation ? 'template-tail' : 'template', value },
    openedInterpolation: false,
    nextIndex: i,
  };
}

function canStartRegex(tokens: readonly Token[], lastClosedParenWasControl: boolean): boolean {
  if (tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1]!;
  const prevPrev = tokens.length >= 2 ? tokens[tokens.length - 2] : undefined;

  if (
    prev.type === 'number' ||
    prev.type === 'string' ||
    prev.type === 'template' ||
    prev.type === 'template-tail' ||
    prev.type === 'regex'
  ) {
    return false;
  }
  if (prev.type === 'template-head' || prev.type === 'template-middle') {
    return true;
  }
  if (prev.type === 'ident') {
    if (prevPrev?.type === 'punct' && (prevPrev.value === '.' || prevPrev.value === '?.')) {
      return false;
    }
    return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  }
  // prev.type === 'punct'
  if (
    prev.value === ']' ||
    prev.value === '++' ||
    prev.value === '--' ||
    prev.value === '.' ||
    prev.value === '?.'
  ) {
    return false;
  }
  if (prev.value === ')') {
    return lastClosedParenWasControl;
  }
  return true;
}

function tryReadRegex(source: string, startIdx: number): { value: string; nextIndex: number } | null {
  const n = source.length;
  let i = startIdx + 1;
  let inCharClass = false;
  while (i < n) {
    const ch = source[i]!;
    if (isLineTerminator(ch)) return null;
    if (ch === '\\') {
      if (i + 1 >= n || isLineTerminator(source[i + 1])) return null;
      i += 2;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      i += 1;
      continue;
    }
    if (ch === '/' && !inCharClass) {
      i += 1;
      while (i < n && /[a-zA-Z]/.test(source[i]!)) {
        i += 1;
      }
      return { value: source.slice(startIdx, i), nextIndex: i };
    }
    i += 1;
  }
  return null;
}

export function tokenizeSource(
  source: string,
  onComment?: (start: number, end: number) => void,
): Token[] {
  const tokens: Token[] = [];
  const templateBraceStack: number[] = [];
  const parenControlStack: boolean[] = [];
  let lastClosedParenWasControl = false;
  let sawLineBreak = false;

  const pushToken = (type: TokenType, value: string): void => {
    tokens.push({ type, value, hasLineBreakBefore: sawLineBreak });
    sawLineBreak = false;
  };

  const n = source.length;
  let i = 0;

  // Optional hashbang at start of file
  if (n >= 2 && source.charCodeAt(0) === 35 && source.charCodeAt(1) === 33) {
    i = 2;
    while (i < n && !isLineTerminatorCode(source.charCodeAt(i))) i += 1;
  }

  while (i < n) {
    const code = source.charCodeAt(i);
    const nextCode = i + 1 < n ? source.charCodeAt(i + 1) : -1;

    if (isWhitespaceCode(code)) {
      if (isLineTerminatorCode(code)) sawLineBreak = true;
      i += 1;
      while (i < n) {
        const wsCode = source.charCodeAt(i);
        if (!isWhitespaceCode(wsCode)) break;
        if (isLineTerminatorCode(wsCode)) sawLineBreak = true;
        i += 1;
      }
      continue;
    }

    // Line comment
    if (code === 47 && nextCode === 47) { // '//'
      const start = i;
      i += 2;
      while (i < n && !isLineTerminatorCode(source.charCodeAt(i))) i += 1;
      onComment?.(start, i);
      continue;
    }

    // Block comment (acts as a token separator, never fuses adjacent tokens)
    if (code === 47 && nextCode === 42) { // '/*'
      const start = i;
      i += 2;
      while (i < n && !(source.charCodeAt(i) === 42 && i + 1 < n && source.charCodeAt(i + 1) === 47)) {
        if (isLineTerminatorCode(source.charCodeAt(i))) sawLineBreak = true;
        i += 1;
      }
      if (i < n) i += 2;
      onComment?.(start, i);
      continue;
    }

    // Quoted string literal
    if (code === 39 || code === 34) { // '\'' or '"'
      const { value, nextIndex } = readQuotedString(source, i);
      pushToken('string', value);
      i = nextIndex;
      continue;
    }

    // Template literal
    if (code === 96) { // '`'
      const { token, openedInterpolation, nextIndex } = readTemplateSegment(source, i, false);
      pushToken(token.type, token.value);
      if (openedInterpolation) {
        templateBraceStack.push(0);
      }
      i = nextIndex;
      continue;
    }

    // Brace tracking for template literal interpolations
    if (code === 123) { // '{'
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]! += 1;
      }
      pushToken('punct', '{');
      i += 1;
      continue;
    }

    if (code === 125) { // '}'
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1]!;
        if (top === 0) {
          const { token, openedInterpolation, nextIndex } = readTemplateSegment(source, i, true);
          pushToken(token.type, token.value);
          if (!openedInterpolation) {
            templateBraceStack.pop();
          }
          i = nextIndex;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
      }
      pushToken('punct', '}');
      i += 1;
      continue;
    }

    // Regex literal vs division operator
    if (code === 47) { // '/'
      if (canStartRegex(tokens, lastClosedParenWasControl)) {
        const regex = tryReadRegex(source, i);
        if (regex) {
          pushToken('regex', regex.value);
          i = regex.nextIndex;
          continue;
        }
      }
      if (nextCode === 61) { // '='
        pushToken('punct', '/=');
        i += 2;
      } else {
        pushToken('punct', '/');
        i += 1;
      }
      continue;
    }

    // Numeric literal
    if (isDigitCode(code) || (code === 46 && isDigitCode(nextCode))) {
      const start = i;
      let hasDot = code === 46;
      if (hasDot) i += 1;
      while (i < n) {
        const c = source.charCodeAt(i);
        if (isDigitCode(c) || c === 95) {
          i += 1;
        } else if (c === 46 && !hasDot) {
          hasDot = true;
          i += 1;
        } else if ((c === 101 || c === 69) && i + 1 < n && (source.charCodeAt(i + 1) === 43 || source.charCodeAt(i + 1) === 45)) {
          hasDot = true;
          i += 2;
        } else if (isIdentPartCode(c)) {
          i += 1;
        } else {
          break;
        }
      }
      pushToken('number', source.slice(start, i));
      continue;
    }

    // Identifier / keyword
    if (isIdentStartCode(code)) {
      const start = i;
      i += 1;
      while (i < n && isIdentPartCode(source.charCodeAt(i))) i += 1;
      pushToken('ident', source.slice(start, i));
      continue;
    }

    // Parentheses tracking for control-statement regex disambiguation
    if (code === 40) { // '('
      const prev = tokens[tokens.length - 1];
      const prevPrev = tokens.length >= 2 ? tokens[tokens.length - 2] : undefined;
      const isControl =
        prev?.type === 'ident' &&
        CONTROL_PAREN_KEYWORDS.has(prev.value) &&
        !(prevPrev?.type === 'punct' && (prevPrev.value === '.' || prevPrev.value === '?.'));
      parenControlStack.push(isControl);
      pushToken('punct', '(');
      i += 1;
      continue;
    }

    if (code === 41) { // ')'
      lastClosedParenWasControl = parenControlStack.pop() ?? false;
      pushToken('punct', ')');
      i += 1;
      continue;
    }

    // Multi-character punctuation
    if (code === 63 && nextCode === 46 && !(i + 2 < n && isDigitCode(source.charCodeAt(i + 2)))) {
      pushToken('punct', '?.');
      i += 2;
      continue;
    }

    const three = source.slice(i, i + 3);
    if (THREE_CHAR_PUNCTS.has(three)) {
      pushToken('punct', three);
      i += 3;
      continue;
    }

    const two = source.slice(i, i + 2);
    if (TWO_CHAR_PUNCTS.has(two)) {
      pushToken('punct', two);
      i += 2;
      continue;
    }

    pushToken('punct', source[i]!);
    i += 1;
  }

  return tokens;
}

function isMemberAccessPrev(prev: Token | undefined): boolean {
  return prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#');
}

function isStaticStringToken(token: Token | undefined): token is Token {
  return token !== undefined && (token.type === 'string' || token.type === 'template');
}

function skipBalancedBlock(
  tokens: readonly Token[],
  openIdx: number,
  openPunct: string,
  closePunct: string,
): number {
  let depth = 0;
  for (let j = openIdx; j < tokens.length; j += 1) {
    const t = tokens[j]!;
    if (t.type === 'punct' && t.value === openPunct) {
      depth += 1;
    } else if (t.type === 'punct' && t.value === closePunct) {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return -1;
}

const DISALLOWED_TS_TYPE_TOP_PUNCTS = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&&',
  '||',
  '??',
  '=',
  '==',
  '===',
  '!=',
  '!==',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '**=',
  '&&=',
  '||=',
  '??=',
  '&=',
  '|=',
  '^=',
  '<<=',
  '>>=',
  '>>>',
  '<<',
  '>>',
  '++',
  '--',
  '~',
  '^',
]);

function isPlausibleTsTypeSlice(tokens: readonly Token[], start: number, end: number): boolean {
  if (start >= end) return false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i]!;
    if (t.type === 'template-head' || t.type === 'template-middle' || t.type === 'template-tail' || t.type === 'regex') {
      return false;
    }
    if (t.type === 'punct') {
      if (t.value === '(') parenDepth += 1;
      else if (t.value === ')') {
        parenDepth -= 1;
        if (parenDepth < 0) return false;
      } else if (t.value === '[') bracketDepth += 1;
      else if (t.value === ']') {
        bracketDepth -= 1;
        if (bracketDepth < 0) return false;
      } else if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') {
        braceDepth -= 1;
        if (braceDepth < 0) return false;
      } else if (t.value === '<') angleDepth += 1;
      else if (t.value === '>') {
        if (angleDepth === 0) return false;
        angleDepth -= 1;
      } else if (t.value === '>>' && angleDepth > 0) {
        if (angleDepth < 2) return false;
        angleDepth -= 2;
      } else if (t.value === '>>>' && angleDepth > 0) {
        if (angleDepth < 3) return false;
        angleDepth -= 3;
      } else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        angleDepth === 0 &&
        DISALLOWED_TS_TYPE_TOP_PUNCTS.has(t.value)
      ) {
        return false;
      }
    }
  }
  return parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0;
}

function findMatchingAngleClose(tokens: readonly Token[], openIdx: number, endIdx: number): number {
  if (tokens[openIdx]?.type !== 'punct' || tokens[openIdx]?.value !== '<') return -1;
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let j = openIdx; j < endIdx; j += 1) {
    const t = tokens[j]!;
    if (t.type !== 'punct') continue;
    if (t.value === '(') parenDepth += 1;
    else if (t.value === ')') parenDepth -= 1;
    else if (t.value === '[') bracketDepth += 1;
    else if (t.value === ']') bracketDepth -= 1;
    else if (t.value === '{') braceDepth += 1;
    else if (t.value === '}') braceDepth -= 1;
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (t.value === '<') angleDepth += 1;
      else if (t.value === '>') {
        angleDepth -= 1;
        if (angleDepth === 0) return j;
      } else if (t.value === '>>' && angleDepth > 0) {
        angleDepth = Math.max(0, angleDepth - 2);
        if (angleDepth === 0) return j;
      } else if (t.value === '>>>' && angleDepth > 0) {
        angleDepth = Math.max(0, angleDepth - 3);
        if (angleDepth === 0) return j;
      }
    }
  }
  return -1;
}

function tryExtractStaticStringExpr(tokens: readonly Token[], start: number, end: number): string | null {
  if (start >= end) return null;

  // Base case: single string or no-substitution template literal
  if (end - start === 1) {
    const tok = tokens[start];
    return isStaticStringToken(tok) ? tok.value : null;
  }

  // Balanced outer grouping parentheses: `((...))`
  if (tokens[start]?.type === 'punct' && tokens[start]?.value === '(') {
    const closeIdx = skipBalancedBlock(tokens, start, '(', ')');
    if (closeIdx === end - 1) {
      return tryExtractStaticStringExpr(tokens, start + 1, end - 1);
    }
  }

  // Postfix TypeScript non-null assertion: `expr!`
  if (tokens[end - 1]?.type === 'punct' && tokens[end - 1]?.value === '!') {
    const inner = tryExtractStaticStringExpr(tokens, start, end - 1);
    if (inner !== null) return inner;
  }

  // Postfix TypeScript `as <Type>` / `satisfies <Type>` at top level
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let k = start; k < end; k += 1) {
    const t = tokens[k]!;
    if (t.type === 'punct') {
      if (t.value === '(') parenDepth += 1;
      else if (t.value === ')') parenDepth -= 1;
      else if (t.value === '[') bracketDepth += 1;
      else if (t.value === ']') bracketDepth -= 1;
      else if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth -= 1;
      continue;
    }
    if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      k > start &&
      k + 1 < end &&
      t.type === 'ident' &&
      (t.value === 'as' || t.value === 'satisfies')
    ) {
      if (isPlausibleTsTypeSlice(tokens, k + 1, end)) {
        const lhs = tryExtractStaticStringExpr(tokens, start, k);
        if (lhs !== null) return lhs;
      }
    }
  }

  // Prefix TypeScript angle-bracket assertion: `<string>expr`
  if (tokens[start]?.type === 'punct' && tokens[start]?.value === '<') {
    const closeAngle = findMatchingAngleClose(tokens, start, end);
    if (
      closeAngle !== -1 &&
      closeAngle + 1 < end &&
      isPlausibleTsTypeSlice(tokens, start + 1, closeAngle)
    ) {
      return tryExtractStaticStringExpr(tokens, closeAngle + 1, end);
    }
  }

  return null;
}

function tryReadSingleStaticArg(
  tokens: readonly Token[],
  openParenIdx: number,
  allowAdditionalArgs: boolean,
): { specifier: string; nextIndex: number } | null {
  if (tokens[openParenIdx]?.type !== 'punct' || tokens[openParenIdx]?.value !== '(') return null;
  const closeCallIdx = skipBalancedBlock(tokens, openParenIdx, '(', ')');
  if (closeCallIdx === -1) return null;

  // Locate first top-level argument separator comma inside `(...)`
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  let commaIdx = -1;
  for (let j = openParenIdx + 1; j < closeCallIdx; j += 1) {
    const t = tokens[j]!;
    if (t.type !== 'punct') continue;
    if (t.value === '(') parenDepth += 1;
    else if (t.value === ')') parenDepth -= 1;
    else if (t.value === '[') bracketDepth += 1;
    else if (t.value === ']') bracketDepth -= 1;
    else if (t.value === '{') braceDepth += 1;
    else if (t.value === '}') braceDepth -= 1;
    else if (t.value === '<') angleDepth += 1;
    else if (t.value === '>' && angleDepth > 0) angleDepth -= 1;
    else if (t.value === '>>' && angleDepth > 0) angleDepth = Math.max(0, angleDepth - 2);
    else if (t.value === '>>>' && angleDepth > 0) angleDepth = Math.max(0, angleDepth - 3);
    else if (
      t.value === ',' &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0
    ) {
      commaIdx = j;
      break;
    }
  }

  const firstArgEnd = commaIdx !== -1 ? commaIdx : closeCallIdx;
  if (commaIdx !== -1 && !allowAdditionalArgs && commaIdx + 1 !== closeCallIdx) {
    return null;
  }

  const specifier = tryExtractStaticStringExpr(tokens, openParenIdx + 1, firstArgEnd);
  if (specifier === null) return null;

  return {
    specifier,
    nextIndex: commaIdx !== -1 && allowAdditionalArgs ? commaIdx + 1 : closeCallIdx + 1,
  };
}

function tryParseStaticImport(
  tokens: readonly Token[],
  importIdx: number,
): { specifier: string; nextIndex: number } | null {
  let j = importIdx + 1;
  const first = tokens[j];
  if (!first) return null;

  // Bare side-effect import: `import '@leaf/side'` or `import'@leaf/side'`
  if (first.type === 'string') {
    return { specifier: first.value, nextIndex: j + 1 };
  }

  // Optional `type` modifier (distinguishing `import type from '...'` and `import type, { a } from '...'`)
  if (first.type === 'ident' && first.value === 'type') {
    const afterType = tokens[j + 1];
    const isModifier =
      afterType !== undefined &&
      ((afterType.type === 'punct' && (afterType.value === '{' || afterType.value === '*')) ||
        (afterType.type === 'ident' && afterType.value !== 'from'));
    if (isModifier) {
      j += 1;
    }
  } else if (first.type === 'ident' && first.value === 'defer') {
    const afterDefer = tokens[j + 1];
    if (afterDefer?.type === 'punct' && afterDefer.value === '*') {
      j += 1;
    }
  }

  const cur = tokens[j];
  if (!cur) return null;

  if (cur.type === 'punct' && cur.value === '*') {
    if (tokens[j + 1]?.type === 'ident' && tokens[j + 1]?.value === 'as' && tokens[j + 2]?.type === 'ident') {
      j += 3;
    } else {
      return null;
    }
  } else if (cur.type === 'punct' && cur.value === '{') {
    const closeIdx = skipBalancedBlock(tokens, j, '{', '}');
    if (closeIdx === -1) return null;
    j = closeIdx + 1;
  } else if (cur.type === 'ident') {
    j += 1;
    if (tokens[j]?.type === 'punct' && tokens[j]?.value === ',') {
      j += 1;
      const afterComma = tokens[j];
      if (afterComma?.type === 'punct' && afterComma.value === '*') {
        if (
          tokens[j + 1]?.type === 'ident' &&
          tokens[j + 1]?.value === 'as' &&
          tokens[j + 2]?.type === 'ident'
        ) {
          j += 3;
        } else {
          return null;
        }
      } else if (afterComma?.type === 'punct' && afterComma.value === '{') {
        const closeIdx = skipBalancedBlock(tokens, j, '{', '}');
        if (closeIdx === -1) return null;
        j = closeIdx + 1;
      } else {
        return null;
      }
    }
  } else {
    return null;
  }

  if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'from' && tokens[j + 1]?.type === 'string') {
    return { specifier: tokens[j + 1]!.value, nextIndex: j + 2 };
  }
  return null;
}

function tryParseStaticExport(
  tokens: readonly Token[],
  exportIdx: number,
): { specifier: string; nextIndex: number } | null {
  let j = exportIdx + 1;
  if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'type') {
    j += 1;
  }

  const cur = tokens[j];
  if (!cur) return null;

  if (cur.type === 'punct' && cur.value === '*') {
    j += 1;
    if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'as') {
      const alias = tokens[j + 1];
      if (alias && (alias.type === 'ident' || alias.type === 'string')) {
        j += 2;
      } else {
        return null;
      }
    }
  } else if (cur.type === 'punct' && cur.value === '{') {
    const closeIdx = skipBalancedBlock(tokens, j, '{', '}');
    if (closeIdx === -1) return null;
    j = closeIdx + 1;
  } else {
    return null;
  }

  if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'from' && tokens[j + 1]?.type === 'string') {
    return { specifier: tokens[j + 1]!.value, nextIndex: j + 2 };
  }
  return null;
}

function collectCreateRequireAliases(tokens: readonly Token[]): Set<string> {
  const aliases = new Set<string>(['require']);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type !== 'ident' || tok.value !== 'createRequire') continue;
    if (tokens[i + 1]?.type !== 'punct' || tokens[i + 1]?.value !== '(') continue;

    let assignIdx = i - 1;
    if (
      assignIdx >= 1 &&
      tokens[assignIdx]?.type === 'punct' &&
      (tokens[assignIdx]?.value === '.' || tokens[assignIdx]?.value === '?.') &&
      tokens[assignIdx - 1]?.type === 'ident'
    ) {
      assignIdx -= 2;
    }

    if (tokens[assignIdx]?.type !== 'punct' || tokens[assignIdx]?.value !== '=') continue;

    // `const req = createRequire(...)`
    const lhs = tokens[assignIdx - 1];
    const declKw = tokens[assignIdx - 2];
    if (
      lhs?.type === 'ident' &&
      declKw?.type === 'ident' &&
      (declKw.value === 'const' || declKw.value === 'let' || declKw.value === 'var')
    ) {
      aliases.add(lhs.value);
      continue;
    }

    // `const req: NodeRequire = createRequire(...)`
    const colon = tokens[assignIdx - 2];
    const typedLhs = tokens[assignIdx - 3];
    const typedDeclKw = tokens[assignIdx - 4];
    if (
      lhs?.type === 'ident' &&
      colon?.type === 'punct' &&
      colon.value === ':' &&
      typedLhs?.type === 'ident' &&
      typedDeclKw?.type === 'ident' &&
      (typedDeclKw.value === 'const' || typedDeclKw.value === 'let' || typedDeclKw.value === 'var')
    ) {
      aliases.add(typedLhs.value);
    }
  }
  return aliases;
}

export function extractModuleSpecifiersFromTokens(tokens: readonly Token[]): string[] {
  const requireNames = collectCreateRequireAliases(tokens);
  const specifiers = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type !== 'ident') continue;

    const prev = i > 0 ? tokens[i - 1] : undefined;

    if (tok.value === 'import' && !isMemberAccessPrev(prev)) {
      // Dynamic import: `import('@leaf/foo')`, `import(`@leaf/foo`)`, `import('@leaf/foo', { with: ... })`
      const dyn = tryReadSingleStaticArg(tokens, i + 1, true);
      if (dyn) {
        specifiers.add(dyn.specifier);
        i = dyn.nextIndex - 1;
        continue;
      }

      // Static import declaration or bare side-effect import
      const stat = tryParseStaticImport(tokens, i);
      if (stat) {
        specifiers.add(stat.specifier);
        i = stat.nextIndex - 1;
        continue;
      }
      continue;
    }

    if (tok.value === 'export' && !isMemberAccessPrev(prev)) {
      const stat = tryParseStaticExport(tokens, i);
      if (stat) {
        specifiers.add(stat.specifier);
        i = stat.nextIndex - 1;
        continue;
      }
      continue;
    }

    // Direct `createRequire(...)('...')` or `module.createRequire(...)('...')`
    if (tok.value === 'createRequire' && tokens[i + 1]?.type === 'punct' && tokens[i + 1]?.value === '(') {
      const closeOuter = skipBalancedBlock(tokens, i + 1, '(', ')');
      if (closeOuter !== -1) {
        const directCall = tryReadSingleStaticArg(tokens, closeOuter + 1, false);
        if (directCall) {
          specifiers.add(directCall.specifier);
        }
      }
      continue;
    }

    // Non-method `require('...')` or local `createRequire` alias call
    if (
      requireNames.has(tok.value) &&
      !isMemberAccessPrev(prev) &&
      !(prev?.type === 'ident' && NON_CALL_REQUIRE_PRECEDERS.has(prev.value))
    ) {
      const reqCall = tryReadSingleStaticArg(tokens, i + 1, false);
      if (reqCall) {
        specifiers.add(reqCall.specifier);
        i = reqCall.nextIndex - 1;
        continue;
      }
    }
  }

  return [...specifiers];
}

export function extractModuleSpecifiersFromSource(source: string): string[] {
  return extractModuleSpecifiersFromTokens(tokenizeSource(source));
}

export function extractWorkspaceImportsFromSource(
  source: string,
  filePath: string,
  currentPkgDirName: string,
  packagesDir: string,
  precomputedSpecifiers?: readonly string[],
): WorkspaceImportRef[] {
  const refs: WorkspaceImportRef[] = [];
  const absPackagesDir = path.resolve(packagesDir);
  const absFileDir = path.dirname(path.resolve(filePath));

  for (const specifier of precomputedSpecifiers ?? extractModuleSpecifiersFromSource(source)) {
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const resolved = path.resolve(absFileDir, specifier);
      const rel = path.relative(absPackagesDir, resolved);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const targetDir = rel.split(path.sep)[0];
      if (!targetDir || targetDir === currentPkgDirName) continue;
      refs.push({
        targetPkg: `${WORKSPACE_SCOPE}${targetDir}`,
        fromFile: filePath,
        specifier,
      });
    } else if (specifier.startsWith(WORKSPACE_SCOPE)) {
      const targetDir = specifier.slice(WORKSPACE_SCOPE.length).split('/')[0];
      if (!targetDir || targetDir === currentPkgDirName) continue;
      refs.push({
        targetPkg: `${WORKSPACE_SCOPE}${targetDir}`,
        fromFile: filePath,
        specifier,
      });
    }
  }

  return refs;
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function collectExportTargets(
  exportsField: unknown,
  keyPath: string,
  targets: Array<{ exportKey: string; target: string }>,
  invalidEntries: string[],
): void {
  if (typeof exportsField === 'string') {
    const trimmed = exportsField.trim();
    if (!trimmed) {
      invalidEntries.push(`${keyPath}: empty export target string`);
    } else {
      targets.push({ exportKey: keyPath, target: trimmed });
    }
    return;
  }

  if (isPlainObject(exportsField)) {
    const entries = Object.entries(exportsField);
    if (entries.length === 0) {
      invalidEntries.push(`${keyPath}: empty exports object`);
      return;
    }
    for (const [k, v] of entries) {
      collectExportTargets(v, `${keyPath}[${JSON.stringify(k)}]`, targets, invalidEntries);
    }
    return;
  }

  invalidEntries.push(`${keyPath}: unsupported export target value (${typeof exportsField})`);
}

function canonicalizeCycle(cycleCore: readonly string[]): string[] {
  if (cycleCore.length === 0) return [];
  let minIdx = 0;
  for (let i = 1; i < cycleCore.length; i += 1) {
    if (cycleCore[i]! < cycleCore[minIdx]!) {
      minIdx = i;
    }
  }
  const rotated = [...cycleCore.slice(minIdx), ...cycleCore.slice(0, minIdx)];
  return [...rotated, rotated[0]!];
}

export function formatCyclePath(cycle: readonly string[]): string {
  return cycle.join(' -> ');
}

/**
 * Pure 3-color DFS cycle detector for directed workspace dependency graphs.
 * Returns deterministically sorted, canonical cycle paths (e.g. `['@leaf/a', '@leaf/b', '@leaf/a']`).
 */
export function detectGraphCycles(
  graph: ReadonlyMap<string, ReadonlySet<string>> | Readonly<Record<string, readonly string[]>>,
): string[][] {
  const adjacency = new Map<string, string[]>();
  const allNodes = new Set<string>();

  if (graph instanceof Map) {
    for (const [node, deps] of graph.entries()) {
      allNodes.add(node);
      const sortedDeps = [...deps].sort();
      adjacency.set(node, sortedDeps);
      for (const dep of sortedDeps) allNodes.add(dep);
    }
  } else {
    for (const [node, deps] of Object.entries(graph)) {
      allNodes.add(node);
      const sortedDeps = [...new Set(deps)].sort();
      adjacency.set(node, sortedDeps);
      for (const dep of sortedDeps) allNodes.add(dep);
    }
  }

  const sortedNodes = [...allNodes].sort();
  const color = new Map<string, 0 | 1 | 2>();
  for (const node of sortedNodes) color.set(node, 0);

  const stack: string[] = [];
  const stackIndex = new Map<string, number>();
  const seenCycles = new Set<string>();
  const cycles: string[][] = [];

  const dfs = (node: string): void => {
    color.set(node, 1);
    stackIndex.set(node, stack.length);
    stack.push(node);

    const neighbors = adjacency.get(node) ?? [];
    for (const next of neighbors) {
      const nextColor = color.get(next) ?? 0;
      if (nextColor === 1) {
        const startIdx = stackIndex.get(next)!;
        const cycle = canonicalizeCycle(stack.slice(startIdx));
        const key = formatCyclePath(cycle);
        if (!seenCycles.has(key)) {
          seenCycles.add(key);
          cycles.push(cycle);
        }
      } else if (nextColor === 0) {
        dfs(next);
      }
    }

    stack.pop();
    stackIndex.delete(node);
    color.set(node, 2);
  };

  for (const node of sortedNodes) {
    if (color.get(node) === 0) {
      dfs(node);
    }
  }

  return cycles.sort((a, b) => formatCyclePath(a).localeCompare(formatCyclePath(b)));
}

export interface ValidateWorkspaceDagOptions {
  readFile?: (filePath: string) => string;
  extractSpecifiers?: (source: string, filePath: string) => readonly string[];
}

export function validateWorkspaceDag(
  packagesDir: string,
  opts?: ValidateWorkspaceDagOptions,
): WorkspaceDagReport {
  const readFile = opts?.readFile ?? ((filePath: string) => fs.readFileSync(filePath, 'utf8'));
  const extractSpecifiers = opts?.extractSpecifiers;
  const absPackagesDir = path.resolve(packagesDir);
  const violations: WorkspaceDagViolation[] = [];

  const dirNames = fs.existsSync(absPackagesDir)
    ? fs
        .readdirSync(absPackagesDir, { withFileTypes: true })
        .filter((entry) => {
          if (!entry.isDirectory() || entry.name.startsWith('.')) return false;
          const srcDir = path.join(absPackagesDir, entry.name, 'src');
          return fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory();
        })
        .map((entry) => entry.name)
        .sort()
    : [];

  const discoveredPackageNames = new Set(dirNames.map((dir) => `${WORKSPACE_SCOPE}${dir}`));
  const actualGraph: Record<string, string[]> = {};
  const declaredGraph: Record<string, string[]> = {};
  const packages: WorkspacePackageInfo[] = [];

  for (const dirName of dirNames) {
    const expectedName = `${WORKSPACE_SCOPE}${dirName}`;
    const pkgDir = path.join(absPackagesDir, dirName);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    const srcDir = path.join(pkgDir, 'src');

    // Scan actual cross-package imports across packages/<dir>/src/ (.ts/.mts/.cts/.js/.mjs/.cjs)
    const sourceFiles = walkSourceFiles(srcDir).sort();
    const actualDepRefs = new Map<string, WorkspaceImportRef[]>();
    for (const sourceFile of sourceFiles) {
      const content = readFile(sourceFile);
      const precomputed = extractSpecifiers ? extractSpecifiers(content, sourceFile) : undefined;
      for (const ref of extractWorkspaceImportsFromSource(content, sourceFile, dirName, absPackagesDir, precomputed)) {
        const list = actualDepRefs.get(ref.targetPkg);
        if (list) list.push(ref);
        else actualDepRefs.set(ref.targetPkg, [ref]);
      }
    }
    const actualDeps = [...actualDepRefs.keys()].sort();
    actualGraph[expectedName] = actualDeps;

    let pkgJson: Record<string, unknown> | null = null;
    if (!fs.existsSync(pkgJsonPath) || !fs.statSync(pkgJsonPath).isFile()) {
      violations.push({
        kind: 'missing-package-json',
        pkg: expectedName,
        message: `packages/${dirName}/package.json is missing`,
      });
    } else {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        if (!isPlainObject(parsed)) {
          violations.push({
            kind: 'invalid-package-json',
            pkg: expectedName,
            message: `packages/${dirName}/package.json must contain a JSON object`,
          });
        } else {
          pkgJson = parsed;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        violations.push({
          kind: 'invalid-package-json',
          pkg: expectedName,
          message: `packages/${dirName}/package.json is not valid JSON: ${msg}`,
        });
      }
    }

    const declaredDeps: string[] = [];
    const exportTargets: string[] = [];

    if (pkgJson) {
      // (a) Name + non-empty exports with existing file targets
      if (pkgJson.name !== expectedName) {
        violations.push({
          kind: 'invalid-package-name',
          pkg: expectedName,
          message: `packages/${dirName}/package.json must declare "name": "${expectedName}" (got ${JSON.stringify(pkgJson.name)})`,
        });
      }

      if (pkgJson.exports === undefined || pkgJson.exports === null) {
        violations.push({
          kind: 'missing-exports',
          pkg: expectedName,
          message: `packages/${dirName}/package.json must declare a non-empty "exports" field`,
        });
      } else {
        const collected: Array<{ exportKey: string; target: string }> = [];
        const invalidExportEntries: string[] = [];
        collectExportTargets(pkgJson.exports, 'exports', collected, invalidExportEntries);

        for (const msg of invalidExportEntries) {
          violations.push({
            kind: collected.length === 0 ? 'missing-exports' : 'broken-export-target',
            pkg: expectedName,
            message: `packages/${dirName}/package.json ${msg}`,
          });
        }

        if (collected.length === 0 && invalidExportEntries.length === 0) {
          violations.push({
            kind: 'missing-exports',
            pkg: expectedName,
            message: `packages/${dirName}/package.json "exports" declares no target files`,
          });
        }

        for (const { exportKey, target } of collected) {
          exportTargets.push(target);
          if (!target.startsWith('./')) {
            violations.push({
              kind: 'broken-export-target',
              pkg: expectedName,
              message: `packages/${dirName}/package.json ${exportKey} target "${target}" must be a relative "./..." path`,
            });
            continue;
          }
          const resolvedTarget = path.resolve(pkgDir, target);
          const relInsidePkg = path.relative(pkgDir, resolvedTarget);
          if (relInsidePkg.startsWith('..') || path.isAbsolute(relInsidePkg)) {
            violations.push({
              kind: 'broken-export-target',
              pkg: expectedName,
              message: `packages/${dirName}/package.json ${exportKey} target "${target}" escapes package directory`,
            });
            continue;
          }
          if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
            const distJsMatch = /^\.\/dist\/(.+)\.js$/.exec(target);
            const fallbackSrc = distJsMatch ? path.resolve(pkgDir, 'src', `${distJsMatch[1]}.ts`) : null;
            if (!fallbackSrc || !fs.existsSync(fallbackSrc) || !fs.statSync(fallbackSrc).isFile()) {
              violations.push({
                kind: 'broken-export-target',
                pkg: expectedName,
                message: `packages/${dirName}/package.json ${exportKey} target "${target}" does not exist on disk`,
              });
            }
          }
        }
      }

      // (b) & (c) Declared workspace dependencies vs actual imports
      const rawDeps = pkgJson.dependencies;
      const declaredSet = new Set<string>();
      if (rawDeps !== undefined) {
        if (!isPlainObject(rawDeps)) {
          violations.push({
            kind: 'invalid-dependencies',
            pkg: expectedName,
            message: `packages/${dirName}/package.json "dependencies" must be an object`,
          });
        } else {
          for (const depName of Object.keys(rawDeps).sort()) {
            if (!depName.startsWith(WORKSPACE_SCOPE)) continue;
            declaredSet.add(depName);
            declaredDeps.push(depName);

            if (!discoveredPackageNames.has(depName)) {
              violations.push({
                kind: 'unknown-workspace-dep',
                pkg: expectedName,
                message: `packages/${dirName}/package.json declares "${depName}", which does not match any package with src/ in packages/`,
              });
            } else if (!actualDepRefs.has(depName)) {
              violations.push({
                kind: 'unused-workspace-dep',
                pkg: expectedName,
                message: `packages/${dirName}/package.json declares stale/unused workspace dependency "${depName}" (not imported by packages/${dirName}/src/)`,
              });
            }
          }
        }
      }

      for (const actualDep of actualDeps) {
        if (!declaredSet.has(actualDep)) {
          const sample = actualDepRefs.get(actualDep)![0]!;
          const relFromFile = path.relative(absPackagesDir, sample.fromFile).replaceAll(path.sep, '/');
          violations.push({
            kind: 'undeclared-workspace-dep',
            pkg: expectedName,
            message: `packages/${relFromFile} imports "${actualDep}" ("${sample.specifier}") without declaring "${actualDep}" in packages/${dirName}/package.json dependencies`,
          });
        }
      }
    }

    declaredGraph[expectedName] = declaredDeps.sort();
    packages.push({
      dirName,
      name: expectedName,
      declaredDeps: [...declaredGraph[expectedName]!],
      actualDeps,
      exportTargets,
    });
  }

  // (d) Strict acyclic DAG check on BOTH actual import graph and declared manifest graph
  const actualCycles = detectGraphCycles(actualGraph);
  for (const cycle of actualCycles) {
    violations.push({
      kind: 'actual-import-cycle',
      pkg: cycle[0]!,
      message: `Actual workspace import cycle detected: ${formatCyclePath(cycle)}`,
    });
  }

  const declaredCycles = detectGraphCycles(declaredGraph);
  for (const cycle of declaredCycles) {
    violations.push({
      kind: 'declared-dependency-cycle',
      pkg: cycle[0]!,
      message: `Declared workspace dependency cycle detected: ${formatCyclePath(cycle)}`,
    });
  }

  return {
    packages,
    actualGraph,
    declaredGraph,
    actualCycles,
    declaredCycles,
    violations,
  };
}

export function formatWorkspaceDagViolations(violations: readonly WorkspaceDagViolation[]): string {
  return violations.map((v) => `  - [${v.kind}] (${v.pkg}): ${v.message}`).join('\n');
}

/**
 * Loads the declared `@leaf/*` workspace dependency graph from `packages/<pkg>/package.json`
 * without scanning every source file. Ratchet (p) enforces that this declared graph matches
 * actual cross-package imports and stays strictly acyclic.
 */
export function loadWorkspaceDeclaredGraph(packagesDir: string): Record<string, string[]> {
  const absPackagesDir = path.resolve(packagesDir);
  const declaredGraph: Record<string, string[]> = {};
  if (!fs.existsSync(absPackagesDir)) return declaredGraph;

  const dirNames = fs
    .readdirSync(absPackagesDir, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory() || entry.name.startsWith('.')) return false;
      const srcDir = path.join(absPackagesDir, entry.name, 'src');
      return fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory();
    })
    .map((entry) => entry.name)
    .sort();

  for (const dirName of dirNames) {
    const pkgName = `${WORKSPACE_SCOPE}${dirName}`;
    const pkgJsonPath = path.join(absPackagesDir, dirName, 'package.json');
    const deps: string[] = [];
    if (fs.existsSync(pkgJsonPath) && fs.statSync(pkgJsonPath).isFile()) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        if (isPlainObject(parsed) && isPlainObject(parsed.dependencies)) {
          for (const depName of Object.keys(parsed.dependencies).sort()) {
            if (depName.startsWith(WORKSPACE_SCOPE)) {
              deps.push(depName);
            }
          }
        }
      } catch {
        // Leave empty deps on unreadable manifest; full validation catches it.
      }
    }
    declaredGraph[pkgName] = deps;
  }

  return declaredGraph;
}

/**
 * Computes the transitive reverse dependency closure for a set of changed packages
 * against a forward dependency graph (`pkg -> deps[]`, where `A` depends on `B`).
 * Returns a deterministically sorted list containing all seeds and every package
 * that transitively depends on any seed.
 */
export function computeReverseDependencyClosure(
  graph: Readonly<Record<string, readonly string[]>>,
  seeds: Iterable<string>,
): string[] {
  const reverseAdj = new Map<string, Set<string>>();
  for (const [pkg, deps] of Object.entries(graph)) {
    if (!reverseAdj.has(pkg)) reverseAdj.set(pkg, new Set());
    for (const dep of deps) {
      let dependents = reverseAdj.get(dep);
      if (!dependents) {
        dependents = new Set();
        reverseAdj.set(dep, dependents);
      }
      dependents.add(pkg);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const rawSeed of seeds) {
    const seed = typeof rawSeed === 'string' ? rawSeed.trim() : '';
    if (!seed || visited.has(seed)) continue;
    visited.add(seed);
    queue.push(seed);
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const dependents = reverseAdj.get(cur);
    if (!dependents) continue;
    for (const dependent of dependents) {
      if (!visited.has(dependent)) {
        visited.add(dependent);
        queue.push(dependent);
      }
    }
  }

  return [...visited].sort();
}

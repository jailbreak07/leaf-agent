// Console HTTP/WebSocket API and installer guide contract
// 1. Verifies bidirectionally between `docs/console-api-contract.md` and `packages/gateway/src/`
//    (reachable from `server.ts` / `routes.ts`, including attached WS upgrade bridges):
//    (a) Every route documented in `docs/console-api-contract.md` (both numbered table rows and
//        inline `METHOD /path` prose references) is mounted with the documented method and is
//        NOT a `410` retired tombstone (`sendError(res, 410, ...)` or unconditional `writeHead(410)`).
//    (b) Every live `/healthz`, `/api/...`, `/v1/...`, and `/ws/...` route mounted in Gateway
//        (expanding regex alternations per branch) is documented in `docs/console-api-contract.md`.
// 2. Verifies the installer guide lists the canonical `DEFAULT_DISCOVERABLE_HARNESSES` CLI set
//    and never advertises deprecated/forbidden `ctx issue` signal flags (`--notify`, `--signal`,
//    `--quiet`, `--needs-decision`, or `--needs-reply` on `create`/`set`/`close`).
//
// Auto-discovered by `scripts/run-ratchets.mjs` (`npm run check:arch`).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DISCOVERABLE_HARNESSES,
  classifyGatewayRoute,
} from '../../packages/platform/src/index.ts';
import { tokenizeSource, type Token } from './workspace-dag.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GATEWAY_SRC_DIR = path.join(REPO_ROOT, 'packages', 'gateway', 'src');
const CONTRACT_DOC_PATH = path.join(REPO_ROOT, 'docs', 'console-api-contract.md');
const INSTALL_SKILL_PATH = path.join(REPO_ROOT, 'docs', 'install-skill.md');

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const ROUTE_METHODS = new Set([...HTTP_METHODS, 'WS']);

export interface DocumentedRoute {
  readonly source: string;
  readonly index?: number;
  readonly method: string;
  readonly path: string;
}

export interface GatewayPathMatcher {
  readonly kind: 'exact' | 'regex';
  readonly raw: string;
  readonly regex: RegExp;
  readonly minSegments: number;
  readonly maxSegments: number;
}

export interface ExtractedGatewayRoute {
  readonly file: string;
  readonly fnName: string;
  readonly method: string;
  readonly matcher: GatewayPathMatcher;
  readonly retired410: boolean;
}

interface FunctionRecord {
  readonly file: string;
  readonly name: string;
  readonly bodyTokens: readonly Token[];
}

interface ImportedSymbol {
  readonly targetFile: string;
  readonly exportedName: string;
}

interface PathVarBinding {
  readonly matchers: readonly GatewayPathMatcher[];
  readonly constrainedMethods: ReadonlySet<string> | null;
}

function unquoteStringToken(tok: Token): string {
  const raw = tok.value;
  if (
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith('`') && raw.endsWith('`'))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function isRoutePathLiteral(val: string): boolean {
  if (val === '/healthz') return true;
  if (!val.startsWith('/api/') && !val.startsWith('/v1/') && !val.startsWith('/ws/')) return false;
  if (val.endsWith('/')) return false;
  return true;
}

function isRoutePrefixLiteral(val: string): boolean {
  return val.startsWith('/api/') || val.startsWith('/v1/') || val.startsWith('/ws/');
}

function parseRegexTokenLiteral(raw: string): { pattern: string; flags: string } | null {
  if (!raw.startsWith('/')) return null;
  let lastSlash = -1;
  let inCharClass = false;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (ch === '/' && !inCharClass) {
      lastSlash = i;
      break;
    }
  }
  if (lastSlash <= 1) return null;
  return {
    pattern: raw.slice(1, lastSlash),
    flags: raw.slice(lastSlash + 1),
  };
}

function computeRegexSegmentBounds(pattern: string): { minSegments: number; maxSegments: number } {
  let body = pattern;
  if (body.startsWith('^')) body = body.slice(1);
  if (body.endsWith('$')) body = body.slice(0, -1);
  if (body.startsWith('\\/')) body = body.slice(2);
  else if (body.startsWith('/')) body = body.slice(1);

  if (body.length === 0) return { minSegments: 0, maxSegments: 0 };

  let inCharClass = false;
  const groupStack: Array<{ slashes: number }> = [];
  let topLevelSlashes = 0;
  let optionalSlashes = 0;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\') {
      const next = body[i + 1];
      if (next === '/' && !inCharClass) {
        if (groupStack.length > 0) groupStack[groupStack.length - 1]!.slashes += 1;
        else topLevelSlashes += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
    if (inCharClass) continue;

    if (ch === '(') {
      groupStack.push({ slashes: 0 });
      continue;
    }
    if (ch === ')' && groupStack.length > 0) {
      const popped = groupStack.pop()!;
      const quant = body[i + 1];
      const isOptional = quant === '?' || quant === '*';
      if (isOptional) {
        optionalSlashes += popped.slashes;
      } else if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.slashes += popped.slashes;
      } else {
        topLevelSlashes += popped.slashes;
      }
      continue;
    }
    if (ch === '/') {
      if (groupStack.length > 0) groupStack[groupStack.length - 1]!.slashes += 1;
      else topLevelSlashes += 1;
    }
  }

  const minSegments = 1 + topLevelSlashes;
  const maxSegments = minSegments + optionalSlashes;
  return { minSegments, maxSegments };
}

function makeExactPathMatcher(pathname: string): GatewayPathMatcher {
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const segs = pathname.split('/').filter(Boolean).length;
  return {
    kind: 'exact',
    raw: pathname,
    regex: new RegExp(`^${escaped}$`),
    minSegments: segs,
    maxSegments: segs,
  };
}

function tryMakeRegexPathMatcher(tok: Token): GatewayPathMatcher | null {
  if (tok.type !== 'regex') return null;
  const parsed = parseRegexTokenLiteral(tok.value);
  if (!parsed) return null;
  if (
    !parsed.pattern.startsWith('^\\/api\\/') &&
    !parsed.pattern.startsWith('^\\/v1\\/') &&
    !parsed.pattern.startsWith('^\\/ws\\/') &&
    !parsed.pattern.startsWith('^\\/healthz') &&
    !parsed.pattern.startsWith('^\\/(?:api|')
  ) {
    // Also support patterns like `/^\/api\/(?:actors|agents)\/...$/`
    if (!parsed.pattern.startsWith('^\\/')) return null;
    if (
      !parsed.pattern.includes('api') &&
      !parsed.pattern.includes('v1') &&
      !parsed.pattern.includes('ws') &&
      !parsed.pattern.includes('healthz')
    ) {
      return null;
    }
  }
  if (!parsed.pattern.endsWith('$')) return null;
  let compiled: RegExp;
  try {
    compiled = new RegExp(parsed.pattern, parsed.flags);
  } catch {
    return null;
  }
  const { minSegments, maxSegments } = computeRegexSegmentBounds(parsed.pattern);
  return {
    kind: 'regex',
    raw: tok.value,
    regex: compiled,
    minSegments,
    maxSegments,
  };
}

function makeSingleSegmentPrefixMatcher(prefix: string): GatewayPathMatcher {
  const cleanPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const escaped = cleanPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const segs = cleanPrefix.split('/').filter(Boolean).length + 1;
  return {
    kind: 'regex',
    raw: `${cleanPrefix}/:segment`,
    regex: new RegExp(`^${escaped}\\/([^/]+)$`),
    minSegments: segs,
    maxSegments: segs,
  };
}

function findMatchingCloseIndex(
  tokens: readonly Token[],
  openIndex: number,
  openPunct: string,
  closePunct: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.type === 'punct') {
      if (t.value === openPunct) depth += 1;
      else if (t.value === closePunct) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function resolveRelativeGatewayModule(fromAbsFile: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const baseAbs = path.resolve(path.dirname(fromAbsFile), specifier);
  const candidates = [
    baseAbs,
    `${baseAbs}.ts`,
    baseAbs.replace(/\.js$/, '.ts'),
    path.join(baseAbs, 'index.ts'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

function extractValueImports(
  tokens: readonly Token[],
  fromAbsFile: string,
  gatewaySrcDir: string,
): {
  valueImportFiles: string[];
  importedSymbols: Map<string, ImportedSymbol>;
} {
  const valueImportFiles = new Set<string>();
  const importedSymbols = new Map<string, ImportedSymbol>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type !== 'ident' || (tok.value !== 'import' && tok.value !== 'export')) continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev?.type === 'punct' && prev.value === '.') continue;

    // Dynamic import('./...')
    if (tok.value === 'import' && tokens[i + 1]?.type === 'punct' && tokens[i + 1]?.value === '(') {
      const strTok = tokens[i + 2];
      if (strTok && (strTok.type === 'string' || strTok.type === 'template')) {
        const resolved = resolveRelativeGatewayModule(fromAbsFile, unquoteStringToken(strTok));
        if (resolved && resolved.startsWith(gatewaySrcDir + path.sep)) {
          valueImportFiles.add(resolved);
        }
      }
      continue;
    }

    // `import type ...` or `export type ...` -> skip
    if (
      tokens[i + 1]?.type === 'ident' &&
      tokens[i + 1]?.value === 'type' &&
      tokens[i + 2] &&
      !(tokens[i + 2]?.type === 'ident' && tokens[i + 2]?.value === 'from') &&
      !(tokens[i + 2]?.type === 'punct' && tokens[i + 2]?.value === ',')
    ) {
      continue;
    }

    // Bare side-effect import `import './foo.ts'`
    if (tok.value === 'import' && tokens[i + 1]?.type === 'string') {
      const resolved = resolveRelativeGatewayModule(fromAbsFile, unquoteStringToken(tokens[i + 1]!));
      if (resolved && resolved.startsWith(gatewaySrcDir + path.sep)) {
        valueImportFiles.add(resolved);
      }
      continue;
    }

    // Scan forward to `from '<spec>'` before top-level `;`
    let braceDepth = 0;
    let fromIdx = -1;
    for (let j = i + 1; j < tokens.length && j < i + 120; j += 1) {
      const tj = tokens[j]!;
      if (tj.type === 'punct') {
        if (tj.value === '{') braceDepth += 1;
        else if (tj.value === '}') braceDepth -= 1;
        else if (tj.value === ';' && braceDepth === 0) break;
      } else if (
        braceDepth === 0 &&
        tj.type === 'ident' &&
        tj.value === 'from' &&
        tokens[j + 1]?.type === 'string'
      ) {
        fromIdx = j;
        break;
      }
    }
    if (fromIdx === -1) continue;

    const spec = unquoteStringToken(tokens[fromIdx + 1]!);
    const resolved = resolveRelativeGatewayModule(fromAbsFile, spec);
    if (!resolved || !resolved.startsWith(gatewaySrcDir + path.sep)) {
      i = fromIdx + 1;
      continue;
    }

    // Parse clause between `i + 1` and `fromIdx` to ensure at least one value specifier exists
    const clause = tokens.slice(i + 1, fromIdx);
    let hasValueOutsideBraces = false;
    let openBrace = -1;
    let closeBrace = -1;
    for (let k = 0; k < clause.length; k += 1) {
      const ck = clause[k]!;
      if (ck.type === 'punct' && ck.value === '{') {
        openBrace = k;
        closeBrace = findMatchingCloseIndex(clause, k, '{', '}');
        break;
      }
      if (ck.type === 'ident' || (ck.type === 'punct' && ck.value === '*')) {
        hasValueOutsideBraces = true;
      }
    }

    let hasValueInsideBraces = false;
    if (openBrace !== -1 && closeBrace > openBrace) {
      const inner = clause.slice(openBrace + 1, closeBrace);
      const parts: Token[][] = [];
      let cur: Token[] = [];
      for (const t of inner) {
        if (t.type === 'punct' && t.value === ',') {
          if (cur.length > 0) parts.push(cur);
          cur = [];
        } else {
          cur.push(t);
        }
      }
      if (cur.length > 0) parts.push(cur);

      for (const part of parts) {
        if (part.length >= 2 && part[0]!.type === 'ident' && part[0]!.value === 'type') {
          continue;
        }
        if (part.length === 0 || part[0]!.type !== 'ident') continue;
        hasValueInsideBraces = true;
        const exportedName = part[0]!.value;
        const localName =
          part.length >= 3 && part[1]!.type === 'ident' && part[1]!.value === 'as' && part[2]!.type === 'ident'
            ? part[2]!.value
            : exportedName;
        if (tok.value === 'import') {
          importedSymbols.set(localName, { targetFile: resolved, exportedName });
        }
      }
    }

    if (hasValueOutsideBraces || hasValueInsideBraces) {
      valueImportFiles.add(resolved);
    }
    i = fromIdx + 1;
  }

  return { valueImportFiles: [...valueImportFiles], importedSymbols };
}

export function discoverMountedGatewayFiles(gatewaySrcDir: string = GATEWAY_SRC_DIR): {
  mountedAbsFiles: string[];
  tokensByFile: Map<string, Token[]>;
  importsByFile: Map<string, Map<string, ImportedSymbol>>;
} {
  const roots = ['server.ts', 'routes.ts']
    .map((f) => path.join(gatewaySrcDir, f))
    .filter((f) => fs.existsSync(f));
  const visited = new Set<string>();
  const queue = [...roots];
  const tokensByFile = new Map<string, Token[]>();
  const importsByFile = new Map<string, Map<string, ImportedSymbol>>();

  while (queue.length > 0) {
    const absFile = queue.shift()!;
    if (visited.has(absFile)) continue;
    visited.add(absFile);

    const src = fs.readFileSync(absFile, 'utf8');
    const tokens = tokenizeSource(src);
    tokensByFile.set(absFile, tokens);

    const { valueImportFiles, importedSymbols } = extractValueImports(tokens, absFile, gatewaySrcDir);
    importsByFile.set(absFile, importedSymbols);
    for (const target of valueImportFiles) {
      if (!visited.has(target)) queue.push(target);
    }
  }

  return {
    mountedAbsFiles: [...visited].sort(),
    tokensByFile,
    importsByFile,
  };
}

function extractFunctionsInFile(absFile: string, tokens: readonly Token[]): Map<string, FunctionRecord> {
  const funcs = new Map<string, FunctionRecord>();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type === 'ident' && tok.value === 'function') {
      const nameTok = tokens[i + 1];
      if (!nameTok || nameTok.type !== 'ident') continue;
      const openParen = tokens[i + 2];
      if (!openParen || openParen.type !== 'punct' || openParen.value !== '(') continue;
      const closeParen = findMatchingCloseIndex(tokens, i + 2, '(', ')');
      if (closeParen === -1) continue;

      // Advance past optional return type annotation to function body `{`
      let angleDepth = 0;
      let parenDepth = 0;
      let bodyOpen = -1;
      for (let j = closeParen + 1; j < tokens.length && j < closeParen + 80; j += 1) {
        const tj = tokens[j]!;
        if (tj.type === 'punct') {
          if (tj.value === '<') angleDepth += 1;
          else if (tj.value === '>' && angleDepth > 0) angleDepth -= 1;
          else if (tj.value === '(') parenDepth += 1;
          else if (tj.value === ')' && parenDepth > 0) parenDepth -= 1;
          else if (tj.value === ';' && angleDepth === 0 && parenDepth === 0) break;
          else if (tj.value === '{' && angleDepth === 0 && parenDepth === 0) {
            // Distinguish `{` in object return type `: Promise<{ a: number }>` vs function body `{`
            // If preceded by `:` or `|` or `&` without a closing type, check if `{` is inside `: { ... }`
            const prev = tokens[j - 1];
            if (prev?.type === 'punct' && (prev.value === ':' || prev.value === '|' || prev.value === '&')) {
              const skipTypeObj = findMatchingCloseIndex(tokens, j, '{', '}');
              if (skipTypeObj !== -1) {
                j = skipTypeObj;
                continue;
              }
            }
            bodyOpen = j;
            break;
          }
        }
      }
      if (bodyOpen === -1) continue;
      const bodyClose = findMatchingCloseIndex(tokens, bodyOpen, '{', '}');
      if (bodyClose === -1) continue;

      funcs.set(nameTok.value, {
        file: absFile,
        name: nameTok.value,
        bodyTokens: tokens.slice(bodyOpen + 1, bodyClose),
      });
    }
  }
  return funcs;
}

function isPathnameExpr(tokens: readonly Token[], idx: number): { endIdx: number } | null {
  const t0 = tokens[idx];
  if (!t0 || t0.type !== 'ident') return null;
  if (t0.value === 'pathname' || t0.value === 'rawUrlPath') {
    return { endIdx: idx };
  }
  if (
    (t0.value === 'r' || t0.value === 'req' || t0.value === 'url' || t0.value === 'parsedUrl') &&
    tokens[idx + 1]?.type === 'punct' &&
    tokens[idx + 1]?.value === '.' &&
    tokens[idx + 2]?.type === 'ident' &&
    tokens[idx + 2]?.value === 'pathname'
  ) {
    return { endIdx: idx + 2 };
  }
  return null;
}

function isMethodExpr(tokens: readonly Token[], idx: number): { endIdx: number } | null {
  const t0 = tokens[idx];
  if (!t0 || t0.type !== 'ident') return null;
  if (t0.value === 'method') return { endIdx: idx };
  if (
    (t0.value === 'r' || t0.value === 'req') &&
    tokens[idx + 1]?.type === 'punct' &&
    tokens[idx + 1]?.value === '.' &&
    tokens[idx + 2]?.type === 'ident' &&
    tokens[idx + 2]?.value === 'method'
  ) {
    return { endIdx: idx + 2 };
  }
  return null;
}

function splitTopLevelLogical(tokens: readonly Token[], op: '||' | '&&'): Token[][] {
  const parts: Token[][] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let start = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.type === 'punct') {
      if (t.value === '(') depthParen += 1;
      else if (t.value === ')') depthParen -= 1;
      else if (t.value === '[') depthBracket += 1;
      else if (t.value === ']') depthBracket -= 1;
      else if (t.value === '{') depthBrace += 1;
      else if (t.value === '}') depthBrace -= 1;
      else if (t.value === op && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        parts.push(tokens.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(tokens.slice(start));
  return parts.filter((p) => p.length > 0);
}

function unwrapOuterParens(tokens: readonly Token[]): readonly Token[] {
  let cur = tokens;
  while (
    cur.length >= 2 &&
    cur[0]!.type === 'punct' &&
    cur[0]!.value === '(' &&
    findMatchingCloseIndex(cur, 0, '(', ')') === cur.length - 1
  ) {
    cur = cur.slice(1, -1);
  }
  return cur;
}

interface DnfAtomClause {
  methods: Set<string>;
  matchers: GatewayPathMatcher[];
  prefixMatchers: string[];
  negatedMethods: Set<string>;
  negatedMatchers: GatewayPathMatcher[];
  negatedPrefixMatchers: string[];
  negatedPathVarMatchers: GatewayPathMatcher[];
}

function emptyClause(): DnfAtomClause {
  return {
    methods: new Set(),
    matchers: [],
    prefixMatchers: [],
    negatedMethods: new Set(),
    negatedMatchers: [],
    negatedPrefixMatchers: [],
    negatedPathVarMatchers: [],
  };
}

function mergeClauses(a: DnfAtomClause, b: DnfAtomClause): DnfAtomClause {
  return {
    methods: new Set([...a.methods, ...b.methods]),
    matchers: [...a.matchers, ...b.matchers],
    prefixMatchers: [...a.prefixMatchers, ...b.prefixMatchers],
    negatedMethods: new Set([...a.negatedMethods, ...b.negatedMethods]),
    negatedMatchers: [...a.negatedMatchers, ...b.negatedMatchers],
    negatedPrefixMatchers: [...a.negatedPrefixMatchers, ...b.negatedPrefixMatchers],
    negatedPathVarMatchers: [...a.negatedPathVarMatchers, ...b.negatedPathVarMatchers],
  };
}

function extractNegatedMethodListIncludes(tokens: readonly Token[]): Set<string> | null {
  // Matches `!['GET', 'POST', 'DELETE'].includes(method)` (or `r.method` / `req.method`)
  if (tokens[0]?.type !== 'punct' || tokens[0]?.value !== '!') return null;
  const inner = unwrapOuterParens(tokens.slice(1));
  if (inner[0]?.type !== 'punct' || inner[0]?.value !== '[') return null;
  const closeBracket = findMatchingCloseIndex(inner, 0, '[', ']');
  if (closeBracket === -1) return null;
  if (
    inner[closeBracket + 1]?.type !== 'punct' ||
    inner[closeBracket + 1]?.value !== '.' ||
    inner[closeBracket + 2]?.type !== 'ident' ||
    inner[closeBracket + 2]?.value !== 'includes' ||
    inner[closeBracket + 3]?.type !== 'punct' ||
    inner[closeBracket + 3]?.value !== '('
  ) {
    return null;
  }
  const closeParen = findMatchingCloseIndex(inner, closeBracket + 3, '(', ')');
  if (closeParen === -1) return null;
  const argTokens = unwrapOuterParens(inner.slice(closeBracket + 4, closeParen));
  const mExpr = isMethodExpr(argTokens, 0);
  if (!mExpr || mExpr.endIdx !== argTokens.length - 1) return null;

  const methods = new Set<string>();
  for (const item of inner.slice(1, closeBracket)) {
    if (item.type === 'string') {
      const verb = unquoteStringToken(item);
      if (HTTP_METHODS.has(verb)) methods.add(verb);
    }
  }
  return methods.size > 0 ? methods : null;
}

function parseConditionToDnf(
  rawTokens: readonly Token[],
  pathVars: ReadonlyMap<string, PathVarBinding>,
): DnfAtomClause[] {
  const tokens = unwrapOuterParens(rawTokens);
  if (tokens.length === 0) return [emptyClause()];

  const orParts = splitTopLevelLogical(tokens, '||');
  if (orParts.length > 1) {
    const out: DnfAtomClause[] = [];
    for (const part of orParts) {
      out.push(...parseConditionToDnf(part, pathVars));
    }
    return out;
  }

  const andParts = splitTopLevelLogical(tokens, '&&');
  if (andParts.length > 1) {
    let acc: DnfAtomClause[] = [emptyClause()];
    for (const part of andParts) {
      const sub = parseConditionToDnf(part, pathVars);
      const next: DnfAtomClause[] = [];
      for (const left of acc) {
        for (const right of sub) {
          next.push(mergeClauses(left, right));
        }
      }
      acc = next;
    }
    return acc;
  }

  // Atomic condition
  const clause = emptyClause();
  if (tokens[0]?.type === 'punct' && tokens[0]?.value === '!') {
    const negIncludes = extractNegatedMethodListIncludes(tokens);
    if (negIncludes) {
      for (const m of negIncludes) clause.negatedMethods.add(m);
      return [clause];
    }
    const inner = unwrapOuterParens(tokens.slice(1));
    // `!pathVar`
    if (inner.length === 1 && inner[0]!.type === 'ident') {
      const binding = pathVars.get(inner[0]!.value);
      if (binding) {
        clause.negatedPathVarMatchers.push(...binding.matchers);
        if (binding.constrainedMethods) {
          for (const m of binding.constrainedMethods) clause.negatedMethods.add(m);
        }
      }
      return [clause];
    }
    // `!pathname.startsWith('/api/...')`
    const pNeg = isPathnameExpr(inner, 0);
    if (
      pNeg &&
      inner[pNeg.endIdx + 1]?.type === 'punct' &&
      inner[pNeg.endIdx + 1]?.value === '.' &&
      inner[pNeg.endIdx + 2]?.type === 'ident' &&
      inner[pNeg.endIdx + 2]?.value === 'startsWith' &&
      inner[pNeg.endIdx + 3]?.type === 'punct' &&
      inner[pNeg.endIdx + 3]?.value === '(' &&
      inner[pNeg.endIdx + 4]?.type === 'string'
    ) {
      const prefix = unquoteStringToken(inner[pNeg.endIdx + 4]!);
      if (isRoutePrefixLiteral(prefix)) {
        clause.negatedPrefixMatchers.push(prefix);
      }
    }
    return [clause];
  }

  // 1. Bare variable reference (`if (issueMatch)` or `if (leaving)`)
  if (tokens.length === 1 && tokens[0]!.type === 'ident') {
    const binding = pathVars.get(tokens[0]!.value);
    if (binding) {
      clause.matchers.push(...binding.matchers);
      if (binding.constrainedMethods) {
        for (const m of binding.constrainedMethods) clause.methods.add(m);
      }
    }
    return [clause];
  }

  // 2. `method === 'GET'` / `method !== 'GET'` / `'GET' === method`
  const mLeft = isMethodExpr(tokens, 0);
  if (mLeft) {
    const opTok = tokens[mLeft.endIdx + 1];
    const valTok = tokens[mLeft.endIdx + 2];
    if (
      opTok?.type === 'punct' &&
      (opTok.value === '===' || opTok.value === '!==') &&
      valTok?.type === 'string'
    ) {
      const verb = unquoteStringToken(valTok);
      if (HTTP_METHODS.has(verb)) {
        if (opTok.value === '===') clause.methods.add(verb);
        else clause.negatedMethods.add(verb);
      }
      return [clause];
    }
  }

  // 3. `pathname === '/api/...'` / `pathname !== '/api/...'` / `pathname.startsWith('/api/...')`
  const pLeft = isPathnameExpr(tokens, 0);
  if (pLeft) {
    const nextTok = tokens[pLeft.endIdx + 1];
    const valTok = tokens[pLeft.endIdx + 2];
    if (
      nextTok?.type === 'punct' &&
      (nextTok.value === '===' || nextTok.value === '!==') &&
      valTok?.type === 'string'
    ) {
      const str = unquoteStringToken(valTok);
      if (isRoutePathLiteral(str)) {
        if (nextTok.value === '===') clause.matchers.push(makeExactPathMatcher(str));
        else clause.negatedMatchers.push(makeExactPathMatcher(str));
      }
      return [clause];
    }
    if (
      nextTok?.type === 'punct' &&
      nextTok.value === '.' &&
      valTok?.type === 'ident' &&
      valTok.value === 'startsWith' &&
      tokens[pLeft.endIdx + 3]?.type === 'punct' &&
      tokens[pLeft.endIdx + 3]?.value === '(' &&
      tokens[pLeft.endIdx + 4]?.type === 'string'
    ) {
      const prefix = unquoteStringToken(tokens[pLeft.endIdx + 4]!);
      if (isRoutePrefixLiteral(prefix)) {
        clause.prefixMatchers.push(prefix);
      }
      return [clause];
    }
  }

  // 4. Direct regex test/exec in condition (`/^\/api\/...$/.test(pathname)` or `pathname.match(/^\/api\/...$/)`)
  for (const tok of tokens) {
    const rx = tryMakeRegexPathMatcher(tok);
    if (rx) clause.matchers.push(rx);
  }

  return [clause];
}

function readStatementAt(tokens: readonly Token[], startIdx: number): {
  stmtTokens: readonly Token[];
  nextIdx: number;
} {
  if (startIdx >= tokens.length) return { stmtTokens: [], nextIdx: tokens.length };
  const first = tokens[startIdx]!;
  if (first.type === 'punct' && first.value === '{') {
    const close = findMatchingCloseIndex(tokens, startIdx, '{', '}');
    if (close === -1) return { stmtTokens: tokens.slice(startIdx + 1), nextIdx: tokens.length };
    return { stmtTokens: tokens.slice(startIdx + 1, close), nextIdx: close + 1 };
  }

  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  for (let i = startIdx; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (t.type === 'punct') {
      if (t.value === '(') depthParen += 1;
      else if (t.value === ')') depthParen -= 1;
      else if (t.value === '{') depthBrace += 1;
      else if (t.value === '}') depthBrace -= 1;
      else if (t.value === '[') depthBracket += 1;
      else if (t.value === ']') depthBracket -= 1;
      else if (t.value === ';' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        return { stmtTokens: tokens.slice(startIdx, i + 1), nextIdx: i + 1 };
      }
    }
  }
  return { stmtTokens: tokens.slice(startIdx), nextIdx: tokens.length };
}

function isReturnBoolStmt(stmtTokens: readonly Token[], expectedBool: 'true' | 'false'): boolean {
  for (let i = 0; i < stmtTokens.length - 1; i += 1) {
    if (
      stmtTokens[i]!.type === 'ident' &&
      stmtTokens[i]!.value === 'return' &&
      stmtTokens[i + 1]!.type === 'ident' &&
      stmtTokens[i + 1]!.value === expectedBool
    ) {
      return true;
    }
  }
  return false;
}

function blockHas405SendError(stmtTokens: readonly Token[]): boolean {
  for (let i = 0; i < stmtTokens.length - 3; i += 1) {
    if (
      stmtTokens[i]!.type === 'ident' &&
      stmtTokens[i]!.value === 'sendError' &&
      stmtTokens[i + 1]!.type === 'punct' &&
      stmtTokens[i + 1]!.value === '('
    ) {
      const close = findMatchingCloseIndex(stmtTokens, i + 1, '(', ')');
      const slice = stmtTokens.slice(i + 2, close === -1 ? Math.min(stmtTokens.length, i + 12) : close);
      if (slice.some((t) => t.type === 'number' && t.value === '405')) return true;
    }
  }
  return false;
}

function isRetired410Block(blockTokens: readonly Token[]): boolean {
  let hasSendError410 = false;
  let hasWriteHead410 = false;
  let hasSuccessSend = false;

  for (let i = 0; i < blockTokens.length; i += 1) {
    const t = blockTokens[i]!;
    if (t.type === 'ident') {
      if (t.value === 'sendError' && blockTokens[i + 1]?.type === 'punct' && blockTokens[i + 1]?.value === '(') {
        const close = findMatchingCloseIndex(blockTokens, i + 1, '(', ')');
        const args = blockTokens.slice(i + 2, close === -1 ? Math.min(blockTokens.length, i + 12) : close);
        if (args.some((a) => a.type === 'number' && a.value === '410')) {
          hasSendError410 = true;
        }
      } else if (
        (t.value === 'sendJson' || t.value === 'sendCachedJson' || t.value === 'openSseStream') &&
        blockTokens[i + 1]?.type === 'punct' &&
        blockTokens[i + 1]?.value === '('
      ) {
        hasSuccessSend = true;
      } else if (
        t.value === 'writeHead' &&
        blockTokens[i + 1]?.type === 'punct' &&
        blockTokens[i + 1]?.value === '(' &&
        blockTokens[i + 2]?.type === 'number'
      ) {
        const status = blockTokens[i + 2]!.value;
        if (status === '410') hasWriteHead410 = true;
        else if (status === '200' || status === '201' || status === '204' || status === '206') {
          hasSuccessSend = true;
        }
      }
    }
  }

  if (hasSendError410) return true;
  if (hasWriteHead410 && !hasSuccessSend) return true;
  return false;
}

function conditionReferencesPath(
  condTokens: readonly Token[],
  pathVars: ReadonlyMap<string, PathVarBinding>,
): boolean {
  const dnf = parseConditionToDnf(condTokens, pathVars);
  return dnf.some(
    (c) =>
      c.matchers.length > 0 ||
      c.prefixMatchers.length > 0 ||
      c.negatedMatchers.length > 0 ||
      c.negatedPrefixMatchers.length > 0 ||
      c.negatedPathVarMatchers.length > 0,
  );
}

function functionHasOwnPathRouting(bodyTokens: readonly Token[]): boolean {
  const pathVars = collectPathVarsInBody(bodyTokens);
  if (pathVars.size > 0) return true;
  let idx = 0;
  while (idx < bodyTokens.length) {
    const tok = bodyTokens[idx]!;
    if (
      tok.type === 'ident' &&
      tok.value === 'if' &&
      bodyTokens[idx + 1]?.type === 'punct' &&
      bodyTokens[idx + 1]?.value === '('
    ) {
      const condClose = findMatchingCloseIndex(bodyTokens, idx + 1, '(', ')');
      if (condClose === -1) break;
      const condTokens = bodyTokens.slice(idx + 2, condClose);
      if (conditionReferencesPath(condTokens, pathVars)) return true;
      const { nextIdx } = readStatementAt(bodyTokens, condClose + 1);
      idx = nextIdx;
      continue;
    }
    idx += 1;
  }
  return false;
}

function extractDirectMethodGatesInBlock(
  blockTokens: readonly Token[],
  pathVars: ReadonlyMap<string, PathVarBinding> = new Map(),
): {
  methods: Set<string>;
  delegatedCalls: string[];
} {
  const methods = new Set<string>();
  const delegatedCalls: string[] = [];

  for (let i = 0; i < blockTokens.length; i += 1) {
    const tok = blockTokens[i]!;

    // Never descend into nested `if (...) { ... }` blocks that sub-route on a path
    if (
      tok.type === 'ident' &&
      tok.value === 'if' &&
      blockTokens[i + 1]?.type === 'punct' &&
      blockTokens[i + 1]?.value === '('
    ) {
      const condClose = findMatchingCloseIndex(blockTokens, i + 1, '(', ')');
      if (condClose !== -1) {
        const condTokens = blockTokens.slice(i + 2, condClose);
        if (conditionReferencesPath(condTokens, pathVars)) {
          const { nextIdx } = readStatementAt(blockTokens, condClose + 1);
          i = nextIdx - 1;
          continue;
        }
      }
    }

    // 1. `admitRoute(r, ['GET', 'POST'], ...)`
    if (
      tok.type === 'ident' &&
      tok.value === 'admitRoute' &&
      blockTokens[i + 1]?.type === 'punct' &&
      blockTokens[i + 1]?.value === '('
    ) {
      const close = findMatchingCloseIndex(blockTokens, i + 1, '(', ')');
      if (close !== -1) {
        const args = blockTokens.slice(i + 2, close);
        const openBracket = args.findIndex((t) => t.type === 'punct' && t.value === '[');
        if (openBracket !== -1) {
          const closeBracket = findMatchingCloseIndex(args, openBracket, '[', ']');
          for (const item of args.slice(openBracket + 1, closeBracket === -1 ? args.length : closeBracket)) {
            if (item.type === 'string') {
              const verb = unquoteStringToken(item);
              if (HTTP_METHODS.has(verb)) methods.add(verb);
            }
          }
        }
      }
      continue;
    }

    // 2. `requireMethod(res, method, 'POST')`
    if (
      tok.type === 'ident' &&
      tok.value === 'requireMethod' &&
      blockTokens[i + 1]?.type === 'punct' &&
      blockTokens[i + 1]?.value === '('
    ) {
      const close = findMatchingCloseIndex(blockTokens, i + 1, '(', ')');
      if (close !== -1) {
        for (const item of blockTokens.slice(i + 2, close)) {
          if (item.type === 'string') {
            const verb = unquoteStringToken(item);
            if (HTTP_METHODS.has(verb)) methods.add(verb);
          }
        }
      }
      continue;
    }

    // 3. `return [await] helperFn(r, ...)`
    if (tok.type === 'ident' && tok.value === 'return') {
      let callIdx = i + 1;
      if (blockTokens[callIdx]?.type === 'ident' && blockTokens[callIdx]?.value === 'await') {
        callIdx += 1;
      }
      const fnTok = blockTokens[callIdx];
      if (
        fnTok?.type === 'ident' &&
        fnTok.value !== 'true' &&
        fnTok.value !== 'false' &&
        blockTokens[callIdx + 1]?.type === 'punct' &&
        blockTokens[callIdx + 1]?.value === '('
      ) {
        delegatedCalls.push(fnTok.value);
      }
    }
  }

  return { methods, delegatedCalls };
}

function collectPathVarsInBody(tokens: readonly Token[]): Map<string, PathVarBinding> {
  const pathVars = new Map<string, PathVarBinding>();
  for (let i = 0; i < tokens.length - 4; i += 1) {
    const kw = tokens[i]!;
    if (kw.type !== 'ident' || (kw.value !== 'const' && kw.value !== 'let')) continue;
    const varTok = tokens[i + 1];
    const eqTok = tokens[i + 2];
    if (!varTok || varTok.type !== 'ident' || !eqTok || eqTok.type !== 'punct' || eqTok.value !== '=') {
      continue;
    }
    const { stmtTokens, nextIdx } = readStatementAt(tokens, i + 3);
    const matchers: GatewayPathMatcher[] = [];
    const constrainedMethods = new Set<string>();

    for (let j = 0; j < stmtTokens.length; j += 1) {
      const rx = tryMakeRegexPathMatcher(stmtTokens[j]!);
      if (rx) matchers.push(rx);

      const pExpr = isPathnameExpr(stmtTokens, j);
      if (
        pExpr &&
        stmtTokens[pExpr.endIdx + 1]?.type === 'punct' &&
        stmtTokens[pExpr.endIdx + 1]?.value === '===' &&
        stmtTokens[pExpr.endIdx + 2]?.type === 'string'
      ) {
        const str = unquoteStringToken(stmtTokens[pExpr.endIdx + 2]!);
        if (isRoutePathLiteral(str)) matchers.push(makeExactPathMatcher(str));
      }

      const mExpr = isMethodExpr(stmtTokens, j);
      if (
        mExpr &&
        stmtTokens[mExpr.endIdx + 1]?.type === 'punct' &&
        stmtTokens[mExpr.endIdx + 1]?.value === '===' &&
        stmtTokens[mExpr.endIdx + 2]?.type === 'string'
      ) {
        const verb = unquoteStringToken(stmtTokens[mExpr.endIdx + 2]!);
        if (HTTP_METHODS.has(verb)) constrainedMethods.add(verb);
      }
    }

    if (matchers.length > 0) {
      pathVars.set(varTok.value, {
        matchers,
        constrainedMethods: constrainedMethods.size > 0 ? constrainedMethods : null,
      });
    }
    i = nextIdx - 1;
  }
  return pathVars;
}

function extractNegativeMethodGuardMethods(condTokens: readonly Token[]): Set<string> | null {
  const unwrapped = unwrapOuterParens(condTokens);
  const negIncludes = extractNegatedMethodListIncludes(unwrapped);
  if (negIncludes) return negIncludes;

  const andParts = splitTopLevelLogical(unwrapped, '&&');
  if (andParts.length === 0) return null;
  const negMethods = new Set<string>();
  for (const part of andParts) {
    const p = unwrapOuterParens(part);
    const mExpr = isMethodExpr(p, 0);
    if (
      mExpr &&
      p[mExpr.endIdx + 1]?.type === 'punct' &&
      p[mExpr.endIdx + 1]?.value === '!==' &&
      p[mExpr.endIdx + 2]?.type === 'string'
    ) {
      const verb = unquoteStringToken(p[mExpr.endIdx + 2]!);
      if (HTTP_METHODS.has(verb)) {
        negMethods.add(verb);
        continue;
      }
    }
    return null;
  }
  return negMethods.size > 0 ? negMethods : null;
}

function resolveCrossPackageExportFile(
  fromAbsFile: string,
  symbolName: string,
  visited = new Set<string>(),
): string | null {
  if (visited.has(fromAbsFile) || !fs.existsSync(fromAbsFile)) return null;
  visited.add(fromAbsFile);
  const tokens = tokenizeSource(fs.readFileSync(fromAbsFile, 'utf8'));

  // Scan imports/re-exports for `symbolName`
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type !== 'ident' || (tok.value !== 'import' && tok.value !== 'export')) continue;
    if (tokens[i + 1]?.type === 'ident' && tokens[i + 1]?.value === 'type') continue;

    let braceDepth = 0;
    let fromIdx = -1;
    for (let j = i + 1; j < tokens.length && j < i + 120; j += 1) {
      const tj = tokens[j]!;
      if (tj.type === 'punct') {
        if (tj.value === '{') braceDepth += 1;
        else if (tj.value === '}') braceDepth -= 1;
        else if (tj.value === ';' && braceDepth === 0) break;
      } else if (
        braceDepth === 0 &&
        tj.type === 'ident' &&
        tj.value === 'from' &&
        tokens[j + 1]?.type === 'string'
      ) {
        fromIdx = j;
        break;
      }
    }
    if (fromIdx === -1) continue;

    const spec = unquoteStringToken(tokens[fromIdx + 1]!);
    const resolved = resolveRelativeGatewayModule(fromAbsFile, spec);
    if (!resolved) {
      i = fromIdx + 1;
      continue;
    }

    const clause = tokens.slice(i + 1, fromIdx);
    const hasStar = clause.some((t) => t.type === 'punct' && t.value === '*');
    const hasNamed = clause.some((t) => t.type === 'ident' && t.value === symbolName);
    if (hasNamed || (tok.value === 'export' && hasStar)) {
      const deeper = resolveCrossPackageExportFile(resolved, symbolName, visited);
      if (deeper) return deeper;
      if (hasNamed) return resolved;
    }
    i = fromIdx + 1;
  }

  // Declared locally in this file
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (
      tokens[i]!.type === 'ident' &&
      (tokens[i]!.value === 'function' || tokens[i]!.value === 'class' || tokens[i]!.value === 'const') &&
      tokens[i + 1]?.type === 'ident' &&
      tokens[i + 1]?.value === symbolName
    ) {
      return fromAbsFile;
    }
  }
  return null;
}

function extractAttachedWsUpgradeRoutes(
  gatewaySrcDir: string,
  tokensByFile: ReadonlyMap<string, readonly Token[]>,
): ExtractedGatewayRoute[] {
  const serverAbs = path.join(gatewaySrcDir, 'server.ts');
  const serverTokens = tokensByFile.get(serverAbs);
  if (!serverTokens) return [];

  const wsRoutes: ExtractedGatewayRoute[] = [];
  const seen = new Set<string>();
  const addWsRoute = (fileRel: string, fnName: string, matcher: GatewayPathMatcher) => {
    const key = `${matcher.raw}`;
    if (seen.has(key)) return;
    seen.add(key);
    wsRoutes.push({
      file: fileRel,
      fnName,
      method: 'WS',
      matcher,
      retired410: false,
    });
  };

  // 1. Direct `/ws/...` route literals/regexes inside `server.on('upgrade', ...)` in `server.ts`
  for (let i = 0; i < serverTokens.length - 4; i += 1) {
    if (
      serverTokens[i]!.type === 'ident' &&
      serverTokens[i]!.value === 'on' &&
      serverTokens[i + 1]?.type === 'punct' &&
      serverTokens[i + 1]?.value === '(' &&
      serverTokens[i + 2]?.type === 'string' &&
      unquoteStringToken(serverTokens[i + 2]!) === 'upgrade'
    ) {
      const closeParen = findMatchingCloseIndex(serverTokens, i + 1, '(', ')');
      if (closeParen === -1) continue;
      const bodySlice = serverTokens.slice(i + 3, closeParen);
      for (const tok of bodySlice) {
        if (tok.type === 'string') {
          const val = unquoteStringToken(tok);
          if (val.startsWith('/ws/') && !val.endsWith('/')) {
            addWsRoute('server.ts', 'upgrade', makeExactPathMatcher(val));
          }
        } else {
          const rx = tryMakeRegexPathMatcher(tok);
          if (rx && rx.raw.includes('ws')) {
            addWsRoute('server.ts', 'upgrade', rx);
          }
        }
      }
    }
  }

  // 2. Attached WS bridges (`this.<bridge>.attachToHttpServer(this.server)` -> trace factory import to `.path` default)
  const attachedFieldNames = new Set<string>();
  for (let i = 0; i < serverTokens.length - 3; i += 1) {
    if (
      serverTokens[i]!.type === 'ident' &&
      serverTokens[i]!.value === 'attachToHttpServer' &&
      serverTokens[i + 1]?.type === 'punct' &&
      serverTokens[i + 1]?.value === '(' &&
      i >= 2 &&
      serverTokens[i - 1]?.type === 'punct' &&
      serverTokens[i - 1]?.value === '.' &&
      serverTokens[i - 2]?.type === 'ident'
    ) {
      attachedFieldNames.add(serverTokens[i - 2]!.value);
    }
  }

  if (attachedFieldNames.size > 0) {
    // Collect factory calls assigned to `this.<field>` or `const <field>`
    const factoryNames = new Set<string>();
    for (let i = 0; i < serverTokens.length - 3; i += 1) {
      const tok = serverTokens[i]!;
      if (
        tok.type === 'ident' &&
        attachedFieldNames.has(tok.value) &&
        serverTokens[i + 1]?.type === 'punct' &&
        serverTokens[i + 1]?.value === '='
      ) {
        const { stmtTokens } = readStatementAt(serverTokens, i + 2);
        for (let j = 0; j < stmtTokens.length - 1; j += 1) {
          if (
            stmtTokens[j]!.type === 'ident' &&
            stmtTokens[j + 1]?.type === 'punct' &&
            stmtTokens[j + 1]?.value === '('
          ) {
            factoryNames.add(stmtTokens[j]!.value);
          }
        }
      }
    }

    for (const factoryName of factoryNames) {
      const targetAbs = resolveCrossPackageExportFile(serverAbs, factoryName);
      if (!targetAbs || !fs.existsSync(targetAbs)) continue;
      const targetTokens = tokenizeSource(fs.readFileSync(targetAbs, 'utf8'));
      const relDisplay = path.relative(gatewaySrcDir, targetAbs).replaceAll('\\', '/');
      for (let i = 0; i < targetTokens.length; i += 1) {
        const t = targetTokens[i]!;
        if (t.type === 'string') {
          const val = unquoteStringToken(t);
          if (val.startsWith('/ws/') && !val.endsWith('/')) {
            addWsRoute(relDisplay, factoryName, makeExactPathMatcher(val));
          }
        }
      }
    }
  }

  return wsRoutes;
}

export function extractMountedGatewayRoutes(gatewaySrcDir: string = GATEWAY_SRC_DIR): {
  mountedRelFiles: string[];
  routes: ExtractedGatewayRoute[];
} {
  const { mountedAbsFiles, tokensByFile, importsByFile } = discoverMountedGatewayFiles(gatewaySrcDir);
  const functionsByFile = new Map<string, Map<string, FunctionRecord>>();
  for (const absFile of mountedAbsFiles) {
    functionsByFile.set(absFile, extractFunctionsInFile(absFile, tokensByFile.get(absFile)!));
  }

  const resolveCallee = (fromAbsFile: string, fnName: string): FunctionRecord | null => {
    const local = functionsByFile.get(fromAbsFile)?.get(fnName);
    if (local) return local;
    const imp = importsByFile.get(fromAbsFile)?.get(fnName);
    if (imp) {
      return functionsByFile.get(imp.targetFile)?.get(imp.exportedName) ?? null;
    }
    return null;
  };

  const extracted: ExtractedGatewayRoute[] = [];

  const recordRoutes = (
    absFile: string,
    fnName: string,
    matchers: readonly GatewayPathMatcher[],
    methods: Iterable<string>,
    handlerTokens: readonly Token[],
  ) => {
    const relFile = path.relative(gatewaySrcDir, absFile).replaceAll('\\', '/');
    const retired410 = isRetired410Block(handlerTokens);
    for (const matcher of matchers) {
      for (const method of methods) {
        extracted.push({
          file: relFile,
          fnName,
          method,
          matcher,
          retired410,
        });
      }
    }
  };

  const extractMethodsFromPathScopedBlock = (
    absFile: string,
    fnName: string,
    matchers: readonly GatewayPathMatcher[],
    blockTokens: readonly Token[],
    visitedCallees: Set<string>,
  ) => {
    const blockPathVars = collectPathVarsInBody(blockTokens);
    let foundAnyMethod = false;

    // Scan top-level statements inside `blockTokens` for method-specific `if` branches or negative method guards
    let idx = 0;
    while (idx < blockTokens.length) {
      const tok = blockTokens[idx]!;
      if (
        tok.type === 'ident' &&
        tok.value === 'if' &&
        blockTokens[idx + 1]?.type === 'punct' &&
        blockTokens[idx + 1]?.value === '('
      ) {
        const condClose = findMatchingCloseIndex(blockTokens, idx + 1, '(', ')');
        if (condClose === -1) break;
        const condTokens = blockTokens.slice(idx + 2, condClose);
        const { stmtTokens: thenTokens, nextIdx } = readStatementAt(blockTokens, condClose + 1);

        // Skip nested path-routing `if` blocks so their methods never bleed into an outer path
        if (conditionReferencesPath(condTokens, blockPathVars)) {
          let cursor = nextIdx;
          while (blockTokens[cursor]?.type === 'ident' && blockTokens[cursor]?.value === 'else') {
            if (
              blockTokens[cursor + 1]?.type === 'ident' &&
              blockTokens[cursor + 1]?.value === 'if' &&
              blockTokens[cursor + 2]?.type === 'punct' &&
              blockTokens[cursor + 2]?.value === '('
            ) {
              const elseCondClose = findMatchingCloseIndex(blockTokens, cursor + 2, '(', ')');
              if (elseCondClose === -1) break;
              const { nextIdx: afterElse } = readStatementAt(blockTokens, elseCondClose + 1);
              cursor = afterElse;
            } else {
              const { nextIdx: afterElse } = readStatementAt(blockTokens, cursor + 1);
              cursor = afterElse;
              break;
            }
          }
          idx = cursor;
          continue;
        }

        // Check negative method guard (`if (method !== 'DELETE') { sendError(res, 405, ...); return true; }`,
        // `if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return false;`,
        // or `if (!['GET', 'POST', 'DELETE'].includes(method)) { sendError(res, 405, ...); return true; }`)
        const negMethods = extractNegativeMethodGuardMethods(condTokens);
        if (
          negMethods &&
          (blockHas405SendError(thenTokens) || isReturnBoolStmt(thenTokens, 'false') || isReturnBoolStmt(thenTokens, 'true'))
        ) {
          const restTokens = blockTokens.slice(nextIdx);
          recordRoutes(absFile, fnName, matchers, negMethods, restTokens);
          foundAnyMethod = true;
          idx = nextIdx;
          continue;
        }

        // Check positive method branches (`if (method === 'GET') { ... } else if (method === 'PUT' || method === 'PATCH') { ... }`)
        const dnf = parseConditionToDnf(condTokens, blockPathVars);
        const posMethods = new Set<string>();
        for (const c of dnf) {
          for (const m of c.methods) posMethods.add(m);
        }
        if (posMethods.size > 0) {
          recordRoutes(absFile, fnName, matchers, posMethods, thenTokens);
          foundAnyMethod = true;
        }

        // Follow `else if` / `else`
        let cursor = nextIdx;
        while (blockTokens[cursor]?.type === 'ident' && blockTokens[cursor]?.value === 'else') {
          if (
            blockTokens[cursor + 1]?.type === 'ident' &&
            blockTokens[cursor + 1]?.value === 'if' &&
            blockTokens[cursor + 2]?.type === 'punct' &&
            blockTokens[cursor + 2]?.value === '('
          ) {
            const elseCondClose = findMatchingCloseIndex(blockTokens, cursor + 2, '(', ')');
            if (elseCondClose === -1) break;
            const elseCond = blockTokens.slice(cursor + 3, elseCondClose);
            const { stmtTokens: elseThen, nextIdx: afterElse } = readStatementAt(
              blockTokens,
              elseCondClose + 1,
            );
            const elseNegMethods = extractNegativeMethodGuardMethods(elseCond);
            if (
              elseNegMethods &&
              (blockHas405SendError(elseThen) || isReturnBoolStmt(elseThen, 'false') || isReturnBoolStmt(elseThen, 'true'))
            ) {
              const restTokens = blockTokens.slice(afterElse);
              recordRoutes(absFile, fnName, matchers, elseNegMethods, restTokens);
              foundAnyMethod = true;
            } else {
              const elseDnf = parseConditionToDnf(elseCond, blockPathVars);
              const elsePos = new Set<string>();
              for (const c of elseDnf) {
                for (const m of c.methods) elsePos.add(m);
              }
              if (elsePos.size > 0) {
                recordRoutes(absFile, fnName, matchers, elsePos, elseThen);
                foundAnyMethod = true;
              }
            }
            cursor = afterElse;
          } else {
            const { nextIdx: afterElse } = readStatementAt(blockTokens, cursor + 1);
            cursor = afterElse;
            break;
          }
        }

        idx = cursor;
        continue;
      }
      idx += 1;
    }

    // Check `admitRoute` / `requireMethod` / delegated helper call inside `blockTokens`
    const { methods: directMethods, delegatedCalls } = extractDirectMethodGatesInBlock(blockTokens, blockPathVars);
    if (directMethods.size > 0) {
      recordRoutes(absFile, fnName, matchers, directMethods, blockTokens);
      foundAnyMethod = true;
    }

    if (!foundAnyMethod && delegatedCalls.length > 0) {
      for (const calleeName of delegatedCalls) {
        const callee = resolveCallee(absFile, calleeName);
        if (!callee) continue;
        // Skip callees that perform their own path routing (they are visited directly in the main loop)
        if (functionHasOwnPathRouting(callee.bodyTokens)) continue;
        const key = `${callee.file}::${callee.name}`;
        if (visitedCallees.has(key)) continue;
        visitedCallees.add(key);
        extractMethodsFromPathScopedBlock(
          callee.file,
          callee.name,
          matchers,
          callee.bodyTokens,
          visitedCallees,
        );
      }
    }
  };

  for (const absFile of mountedAbsFiles) {
    const funcs = functionsByFile.get(absFile)!;
    for (const fn of funcs.values()) {
      const tokens = fn.bodyTokens;
      const pathVars = collectPathVarsInBody(tokens);
      let activeNarrowedMethods: Set<string> | null = null;

      let idx = 0;
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (
          tok.type === 'ident' &&
          tok.value === 'if' &&
          tokens[idx + 1]?.type === 'punct' &&
          tokens[idx + 1]?.value === '('
        ) {
          const condClose = findMatchingCloseIndex(tokens, idx + 1, '(', ')');
          if (condClose === -1) break;
          const condTokens = tokens.slice(idx + 2, condClose);
          const { stmtTokens: thenTokens, nextIdx } = readStatementAt(tokens, condClose + 1);

          const dnf = parseConditionToDnf(condTokens, pathVars);

          // 1. Check early negative function guard:
          //    - `if (method !== 'DELETE') return false;` (narrows method for subsequent statements)
          //    - `if (!match) return false;` (scopes remainder to `match` pathVar)
          //    - `if (method !== 'GET' || pathname !== '/api/resources') return false;`
          //    - `if (pathname !== '/api/onboarding/cli-models') return false;`
          if (isReturnBoolStmt(thenTokens, 'false')) {
            const hasPrefixExclusion = dnf.some((c) => c.negatedPrefixMatchers.length > 0);
            const negPathMatchers: GatewayPathMatcher[] = [];
            const negMethods = new Set<string>();
            for (const c of dnf) {
              negPathMatchers.push(...c.negatedMatchers, ...c.negatedPathVarMatchers);
              for (const m of c.negatedMethods) negMethods.add(m);
            }
            if (!hasPrefixExclusion && negPathMatchers.length > 0) {
              const remainder = tokens.slice(nextIdx);
              const effectiveMethods =
                negMethods.size > 0 ? negMethods : activeNarrowedMethods ?? new Set<string>();
              if (effectiveMethods.size > 0) {
                recordRoutes(absFile, fn.name, negPathMatchers, effectiveMethods, remainder);
              } else {
                extractMethodsFromPathScopedBlock(
                  absFile,
                  fn.name,
                  negPathMatchers,
                  remainder,
                  new Set([`${absFile}::${fn.name}`]),
                );
              }
              idx = nextIdx;
              continue;
            }
            if (!hasPrefixExclusion && negPathMatchers.length === 0) {
              const pureNegMethods = extractNegativeMethodGuardMethods(condTokens);
              if (pureNegMethods && pureNegMethods.size > 0) {
                activeNarrowedMethods = pureNegMethods;
                idx = nextIdx;
                continue;
              }
            }
          }

          // 2. Positive route branches in `dnf` (skip `if (pathname === '...') return false;` exclusions)
          if (!isReturnBoolStmt(thenTokens, 'false')) {
            for (const clause of dnf) {
              if (clause.matchers.length > 0) {
                const effectiveMethods =
                  clause.methods.size > 0 ? clause.methods : activeNarrowedMethods;
                if (effectiveMethods && effectiveMethods.size > 0) {
                  recordRoutes(absFile, fn.name, clause.matchers, effectiveMethods, thenTokens);
                } else {
                  extractMethodsFromPathScopedBlock(
                    absFile,
                    fn.name,
                    clause.matchers,
                    thenTokens,
                    new Set([`${absFile}::${fn.name}`]),
                  );
                }
              } else if (clause.prefixMatchers.length > 0) {
                // Prefix delegation such as `pathname.startsWith('/api/node/cas/')` -> `handleNodeCasRoute`
                const singleSegMatchers = clause.prefixMatchers.map(makeSingleSegmentPrefixMatcher);
                const { delegatedCalls } = extractDirectMethodGatesInBlock(thenTokens, pathVars);
                for (const calleeName of delegatedCalls) {
                  const callee = resolveCallee(absFile, calleeName);
                  if (!callee) continue;
                  // Only apply prefix single-segment matcher when callee handles the prefix directly via
                  // a top-level method gate (e.g., `handleNodeCasRoute`), rather than sub-routing via its own regexes.
                  const calleeVars = collectPathVarsInBody(callee.bodyTokens);
                  if (calleeVars.size === 0) {
                    extractMethodsFromPathScopedBlock(
                      callee.file,
                      callee.name,
                      singleSegMatchers,
                      callee.bodyTokens,
                      new Set([`${absFile}::${fn.name}`, `${callee.file}::${callee.name}`]),
                    );
                  }
                }
              }
            }
          }

          idx = nextIdx;
          continue;
        }
        idx += 1;
      }
    }
  }

  for (const wsRoute of extractAttachedWsUpgradeRoutes(gatewaySrcDir, tokensByFile)) {
    extracted.push(wsRoute);
  }

  return {
    mountedRelFiles: mountedAbsFiles.map((f) => path.relative(gatewaySrcDir, f).replaceAll('\\', '/')),
    routes: extracted,
  };
}

export function parseDocumentedConsoleRoutes(markdown: string): {
  tableRoutes: DocumentedRoute[];
  proseRoutes: DocumentedRoute[];
  numberingErrors: string[];
  duplicateErrors: string[];
} {
  const tableRoutes: DocumentedRoute[] = [];
  const proseRoutes: DocumentedRoute[] = [];
  const numberingErrors: string[] = [];
  const duplicateErrors: string[] = [];
  const seenTableKeys = new Set<string>();

  const lines = markdown.split(/\r?\n/);
  let expectedIndex = 1;
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo]!.trim();
    const rowMatch = /^\|\s*(\d+)\s*\|\s*`([A-Z]+)`\s*\|\s*`([^`]+)`\s*\|$/.exec(line);
    if (rowMatch) {
      const idx = Number(rowMatch[1]);
      const method = rowMatch[2]!;
      const routePath = rowMatch[3]!;
      if (idx !== expectedIndex) {
        numberingErrors.push(
          `line ${lineNo + 1}: expected row #${expectedIndex}, got #${idx} (${method} ${routePath})`,
        );
      }
      expectedIndex = idx + 1;
      const key = `${method} ${routePath}`;
      if (seenTableKeys.has(key)) {
        duplicateErrors.push(`line ${lineNo + 1}: duplicate route "${key}"`);
      }
      seenTableKeys.add(key);
      tableRoutes.push({
        source: `table#${idx} (line ${lineNo + 1})`,
        index: idx,
        method,
        path: routePath,
      });
      continue;
    }

    // Inline backticked `METHOD /path` mentions in prose
    for (const inlineMatch of line.matchAll(/`(GET|POST|PUT|PATCH|DELETE|HEAD|WS)\s+(\/[^`\s…]+)`/g)) {
      proseRoutes.push({
        source: `prose (line ${lineNo + 1})`,
        method: inlineMatch[1]!,
        path: inlineMatch[2]!,
      });
    }
  }

  return { tableRoutes, proseRoutes, numberingErrors, duplicateErrors };
}

function materializeSamplePath(docPath: string): { samplePath: string; segmentCount: number } {
  const rawSegments = docPath.split('/').filter(Boolean);
  const sampleSegments = rawSegments.map((seg) => {
    if (!seg.startsWith(':')) return seg;
    const paramName = seg.slice(1).toLowerCase();
    if (paramName.includes('sha256')) return 'a'.repeat(64);
    if (paramName === 'round' || paramName === 'index' || paramName === 'version') return '1';
    if (paramName === 'provider') return 'openai';
    if (paramName === 'id') return docPath.includes('/issues/') ? 'I1' : 'sample-id';
    return 'sample-segment';
  });
  return {
    samplePath: `/${sampleSegments.join('/')}`,
    segmentCount: rawSegments.length,
  };
}

function docPathToRegex(docPath: string): { regex: RegExp; segmentCount: number } {
  const rawSegments = docPath.split('/').filter(Boolean);
  const patternParts = rawSegments.map((seg) => {
    if (seg.startsWith(':')) return '[^/]+';
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return {
    regex: new RegExp(`^\\/${patternParts.join('\\/')}$`),
    segmentCount: rawSegments.length,
  };
}

function splitRegexPatternSegments(pattern: string): string[] {
  let body = pattern;
  if (body.startsWith('^')) body = body.slice(1);
  if (body.endsWith('$')) body = body.slice(0, -1);
  if (body.startsWith('\\/')) body = body.slice(2);
  else if (body.startsWith('/')) body = body.slice(1);
  if (!body) return [];

  const segments: string[] = [];
  let cur = '';
  let parenDepth = 0;
  let inCharClass = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\') {
      const next = body[i + 1];
      if (next === '/' && parenDepth === 0 && !inCharClass) {
        segments.push(cur);
        cur = '';
        i += 1;
        continue;
      }
      cur += ch + (next ?? '');
      i += 1;
      continue;
    }
    if (ch === '[' && !inCharClass) {
      inCharClass = true;
      cur += ch;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      cur += ch;
      continue;
    }
    if (!inCharClass) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === '/' && parenDepth === 0) {
        segments.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  segments.push(cur);
  return segments;
}

export function expandMatcherBranches(matcher: GatewayPathMatcher): Array<{
  display: string;
  samplePath: string;
  segmentCount: number;
}> {
  if (matcher.kind === 'exact') {
    return [
      {
        display: matcher.raw,
        samplePath: matcher.raw,
        segmentCount: matcher.minSegments,
      },
    ];
  }

  // Synthetic single-segment prefix matcher (`/api/node/cas/:segment`)
  if (!matcher.raw.startsWith('/^')) {
    const rawSegs = matcher.raw.split('/').filter(Boolean);
    const sampleSegs = rawSegs.map((s) => (s.startsWith(':') ? 'sample-segment' : s));
    return [
      {
        display: matcher.raw,
        samplePath: `/${sampleSegs.join('/')}`,
        segmentCount: rawSegs.length,
      },
    ];
  }

  const parsed = parseRegexTokenLiteral(matcher.raw);
  if (!parsed) {
    return [{ display: matcher.raw, samplePath: matcher.raw, segmentCount: matcher.minSegments }];
  }

  const segs = splitRegexPatternSegments(parsed.pattern);
  const perSegChoices: Array<Array<{ display: string; sample: string }>> = segs.map((seg) => {
    const altMatch = /^\((?:\?:)?([a-z0-9_-]+(?:\|[a-z0-9_-]+)+)\)$/i.exec(seg);
    if (altMatch) {
      return altMatch[1]!.split('|').map((lit) => ({ display: lit, sample: lit }));
    }
    if (/^[a-z0-9_.-]+$/i.test(seg)) {
      return [{ display: seg, sample: seg }];
    }
    const sample = /\\d/.test(seg) ? '1' : 'sample-param';
    return [{ display: ':param', sample }];
  });

  let acc: Array<{ displayParts: string[]; sampleParts: string[] }> = [{ displayParts: [], sampleParts: [] }];
  for (const choices of perSegChoices) {
    const next: Array<{ displayParts: string[]; sampleParts: string[] }> = [];
    for (const prefix of acc) {
      for (const choice of choices) {
        next.push({
          displayParts: [...prefix.displayParts, choice.display],
          sampleParts: [...prefix.sampleParts, choice.sample],
        });
      }
    }
    acc = next;
  }

  return acc.map((entry) => ({
    display: `/${entry.displayParts.join('/')}`,
    samplePath: `/${entry.sampleParts.join('/')}`,
    segmentCount: entry.sampleParts.length,
  }));
}

export function verifyDocumentedRoutesAgainstGateway(
  documented: readonly DocumentedRoute[],
  extractedRoutes: readonly ExtractedGatewayRoute[],
): {
  missing404: string[];
  retired410: string[];
} {
  const missing404: string[] = [];
  const retired410: string[] = [];

  for (const doc of documented) {
    if (!ROUTE_METHODS.has(doc.method) || !doc.path.startsWith('/')) {
      missing404.push(`${doc.source}: invalid route syntax "${doc.method} ${doc.path}"`);
      continue;
    }
    const { samplePath, segmentCount } = materializeSamplePath(doc.path);
    const matching = extractedRoutes.filter(
      (r) =>
        r.method === doc.method &&
        segmentCount >= r.matcher.minSegments &&
        segmentCount <= r.matcher.maxSegments &&
        r.matcher.regex.test(samplePath),
    );

    if (matching.length === 0) {
      missing404.push(`${doc.source}: ${doc.method} ${doc.path} (no matching handler in packages/gateway/src/)`);
      continue;
    }

    const tombstone = matching.find((r) => r.retired410);
    if (tombstone) {
      retired410.push(
        `${doc.source}: ${doc.method} ${doc.path} is a 410 retired tombstone (${tombstone.file}#${tombstone.fnName})`,
      );
    }
  }

  return { missing404, retired410 };
}

export function verifyGatewayRoutesDocumented(
  extractedRoutes: readonly ExtractedGatewayRoute[],
  documented: readonly DocumentedRoute[],
): {
  undocumentedLive: string[];
} {
  const compiledDocs = documented
    .filter((doc) => ROUTE_METHODS.has(doc.method) && doc.path.startsWith('/'))
    .map((doc) => ({
      doc,
      ...docPathToRegex(doc.path),
      materialized: materializeSamplePath(doc.path),
    }));

  const undocumentedLive: string[] = [];
  const seenBranches = new Set<string>();

  for (const route of extractedRoutes) {
    if (route.retired410) continue;
    for (const branch of expandMatcherBranches(route.matcher)) {
      const dedupeKey = `${route.method} ${branch.display}`;
      if (seenBranches.has(dedupeKey)) continue;
      seenBranches.add(dedupeKey);

      const covered = compiledDocs.some(
        (entry) =>
          entry.doc.method === route.method &&
          entry.segmentCount === branch.segmentCount &&
          entry.regex.test(branch.samplePath) &&
          route.matcher.regex.test(entry.materialized.samplePath),
      );
      if (!covered) {
        undocumentedLive.push(`${route.method} ${branch.display} (${route.file}#${route.fnName})`);
      }
    }
  }

  return { undocumentedLive };
}

function extractMarkdownHeadingBlock(doc: string, headingLine: string): string {
  const lines = doc.split(/\r?\n/);
  const levelMatch = /^(#{2,6})\s+/.exec(headingLine);
  assert.ok(levelMatch, `Invalid heading "${headingLine}"`);
  const level = levelMatch[1]!.length;

  const startIdx = lines.findIndex((l) => l.trim() === headingLine.trim());
  assert.notEqual(startIdx, -1, `Expected heading "${headingLine}" to exist`);

  let endIdx = lines.length;
  const nextHeadingRe = new RegExp(`^#{2,${level}}\\s+`);
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (nextHeadingRe.test(lines[i]!)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join('\n').trim();
}

function auditInstallGuide(content: string): string[] {
  const label = 'docs/install-skill.md';
  const expectedHarnesses = DEFAULT_DISCOVERABLE_HARNESSES;
  const errors: string[] = [];
  if (/ctx\s+issue\s+(?:create|set|close)\b[^\n]*?(?:--notify|--signal|--quiet|--needs-decision|--needs-reply)\b/.test(content)) {
    errors.push(`${label}: ctx issue create/set/close must not pass --notify/--signal/--quiet/--needs-decision/--needs-reply`);
  }
  if (/--notify\b|--needs-decision\b|--signal\b/.test(content)) {
    errors.push(`${label}: must not advertise deprecated ctx issue signal flags (--notify / --signal / --needs-decision)`);
  }

  // 2. Verify all 3 CLI enumerations match `DEFAULT_DISCOVERABLE_HARNESSES`
  const outOfBoxSection = extractMarkdownHeadingBlock(content, '### 开箱即用');
  const cliLine = outOfBoxSection
    .split(/\r?\n/)
    .find((line) => line.includes('主推复用本机已登录 CLI 订阅'));
  if (!cliLine) {
    errors.push(`${label}: missing "主推复用本机已登录 CLI 订阅" line in "### 开箱即用"`);
  } else {
    const listedOutOfBox = [...cliLine.matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1]!);
    if (JSON.stringify(listedOutOfBox) !== JSON.stringify([...expectedHarnesses])) {
      errors.push(
        `${label}: "### 开箱即用" CLI list [${listedOutOfBox.join(', ')}] drifted from DEFAULT_DISCOVERABLE_HARNESSES [${expectedHarnesses.join(', ')}]`,
      );
    }
  }

  const runtimeMatch = /`--runtime`\s*支持\s*`([^`]+)`/.exec(content);
  if (!runtimeMatch) {
    errors.push(`${label}: missing "--runtime 支持 \`...\`" specification`);
  } else {
    const runtimeChoices = runtimeMatch[1]!
      .split('|')
      .map((s) => s.trim())
      .filter((s) => s !== 'auto' && s !== 'api');
    if (JSON.stringify(runtimeChoices) !== JSON.stringify([...expectedHarnesses])) {
      errors.push(
        `${label}: --runtime choices [${runtimeChoices.join(', ')}] drifted from DEFAULT_DISCOVERABLE_HARNESSES [${expectedHarnesses.join(', ')}]`,
      );
    }
  }

  const loginLine = content
    .split(/\r?\n/)
    .find((line) => line.includes('unauthenticated') && line.includes('登录命令'));
  if (!loginLine) {
    errors.push(`${label}: missing unauthenticated CLI login commands line`);
  } else {
    const loginClis = [...loginLine.matchAll(/`([a-z0-9-]+)\s+(?:auth\s+login(?:\s+<[a-z0-9-]+>)?|login|acp\s+--login)`/g)].map(
      (m) => m[1]!,
    );
    if (JSON.stringify(loginClis) !== JSON.stringify([...expectedHarnesses])) {
      errors.push(
        `${label}: unauthenticated login CLI list [${loginClis.join(', ')}] drifted from DEFAULT_DISCOVERABLE_HARNESSES [${expectedHarnesses.join(', ')}]`,
      );
    }
  }

  return errors;
}

describe('Ratchet: Console HTTP/WebSocket API Contract & Installer Guide', () => {
  it('docs/console-api-contract.md and mounted packages/gateway/src/ routes stay bidirectionally in sync (no 404s, no 410 tombstones, no undocumented live routes)', () => {
    const contractMd = fs.readFileSync(CONTRACT_DOC_PATH, 'utf8');
    const { tableRoutes, proseRoutes, numberingErrors, duplicateErrors } =
      parseDocumentedConsoleRoutes(contractMd);

    assert.ok(tableRoutes.length >= 110, `Expected >= 110 documented table routes, got ${tableRoutes.length}`);
    assert.deepEqual(numberingErrors, [], `Non-sequential numbering in docs/console-api-contract.md:\n${numberingErrors.join('\n')}`);
    assert.deepEqual(duplicateErrors, [], `Duplicate routes in docs/console-api-contract.md:\n${duplicateErrors.join('\n')}`);

    // Verify all relative markdown links in docs/console-api-contract.md resolve on disk
    for (const linkMatch of contractMd.matchAll(/\[[^\]]+\]\((\.\.[^)#]+)\)/g)) {
      const relLink = linkMatch[1]!;
      const resolvedLink = path.resolve(path.dirname(CONTRACT_DOC_PATH), relLink);
      assert.equal(
        fs.existsSync(resolvedLink),
        true,
        `Broken relative link "${relLink}" in docs/console-api-contract.md`,
      );
    }

    const { mountedRelFiles, routes: extractedRoutes } = extractMountedGatewayRoutes(GATEWAY_SRC_DIR);
    assert.ok(mountedRelFiles.includes('routes.ts'));
    assert.ok(mountedRelFiles.includes('server.ts'));

    const allDocumented = [...tableRoutes, ...proseRoutes];
    const { missing404, retired410 } = verifyDocumentedRoutesAgainstGateway(allDocumented, extractedRoutes);
    const { undocumentedLive } = verifyGatewayRoutesDocumented(extractedRoutes, tableRoutes);

    assert.deepEqual(
      { missing404, retired410, undocumentedLive },
      { missing404: [], retired410: [], undocumentedLive: [] },
      [
        missing404.length > 0
          ? `Documented routes missing from mounted packages/gateway/src/ handlers (404):\n${missing404.join('\n')}`
          : '',
        retired410.length > 0
          ? `Documented routes pointing to 410 retired tombstones:\n${retired410.join('\n')}`
          : '',
        undocumentedLive.length > 0
          ? `Live Gateway routes missing from docs/console-api-contract.md:\n${undocumentedLive.join('\n')}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
    );
  });

  it('classifyGatewayRoute does not maintain dead buckets for deleted /api/memory*, /api/usage*, /api/skills*, /api/replies*, or deleted issue routes', () => {
    for (const deletedSample of [
      '/api/memory/mem-123',
      '/api/memory/mem-123/drop',
      '/api/usage/proj-alpha',
      '/api/skills/issue',
      '/api/skills/issue/file',
      '/api/replies/inbox:1/seen',
      '/api/files/msg-1/0',
      '/api/issues/I1/snooze',
      '/api/issues/I1/rate',
      '/api/issues/I1/requests',
      '/api/issues/I1/requests/resolve',
    ]) {
      assert.equal(
        classifyGatewayRoute(deletedSample).route,
        deletedSample,
        `classifyGatewayRoute("${deletedSample}") should not normalize deleted route into a dead latency bucket`,
      );
    }
    assert.equal(classifyGatewayRoute('/api/feed/stream').skipSlowLog, undefined);
    assert.equal(classifyGatewayRoute('/api/agents/agent-1/rounds').route, '/api/agents/:id/rounds');
    assert.equal(classifyGatewayRoute('/api/agents/agent-1/interrupt').route, '/api/agents/:id/interrupt');
    assert.equal(classifyGatewayRoute('/api/agents/agent-1/stop').route, '/api/agents/:id/stop');
    assert.equal(classifyGatewayRoute('/api/deliverables/a/1/page/reply').route, '/api/deliverables/:actor/:id/page/reply');
    assert.equal(classifyGatewayRoute('/api/deliverables/a/1/raw').route, '/api/deliverables/:actor/:id/raw');
  });

  it('self-tests static Gateway route extractor fail-closed guards in both directions (404, wrong method, unmounted file, 410 tombstone, greedy segment arity, undocumented /api + /v1 + /ws + method + alternation branch)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-contract-ratchet-'));
    try {
      const gwSrc = path.join(tmpDir, 'src');
      const routesDir = path.join(gwSrc, 'routes');
      fs.mkdirSync(routesDir, { recursive: true });

      fs.writeFileSync(
        path.join(gwSrc, 'server.ts'),
        [
          `import { handleGatewayRequest } from './routes.ts';`,
          `export function boot(server: any) {`,
          `  server.on('upgrade', (req: any) => { if (req.url === '/ws/live') return true; return false; });`,
          `  return handleGatewayRequest;`,
          `}`,
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(gwSrc, 'routes.ts'),
        `import { handleLive } from './routes/live.ts';\nexport async function handleGatewayRequest(r: any) { return handleLive(r); }\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(routesDir, 'live.ts'),
        [
          `export async function handleLive(r: any) {`,
          `  const { res, method, pathname } = r;`,
          `  if (method === 'GET' && pathname === '/healthz') { sendJson(res, 200, { ok: true }); return true; }`,
          `  const noteMatch = /^\\/api\\/notes\\/(.+)$/.exec(pathname);`,
          `  if (noteMatch && method === 'GET') { sendJson(res, 200, {}); return true; }`,
          `  if (noteMatch && method === 'DELETE') { sendJson(res, 200, {}); return true; }`,
          `  const itemVerb = /^\\/api\\/items\\/([^/]+)\\/(open|archive)$/.exec(pathname);`,
          `  if (itemVerb && method === 'POST') { sendJson(res, 200, {}); return true; }`,
          `  if (method === 'POST' && pathname === '/v1/build') { sendJson(res, 200, {}); return true; }`,
          `  if (method === 'GET' && pathname === '/api/undocumented') { sendJson(res, 200, {}); return true; }`,
          `  if (pathname === '/api/not-handled-here') return false;`,
          `  const retiredAction = /^\\/api\\/legacy\\/([^/]+)\\/action$/.exec(pathname);`,
          `  if (retiredAction && method === 'POST') { sendError(res, 410, 'RETIRED', 'gone'); return true; }`,
          `  if (method === 'POST' && pathname === '/api/legacy-gone') { res.writeHead(410); res.end(); return true; }`,
          `  return false;`,
          `}`,
          `function sendJson(_res: any, _code: number, _body: any) {}`,
          `function sendError(_res: any, _code: number, _err: string, _msg: string) {}`,
        ].join('\n'),
        'utf8',
      );
      // Unmounted orphan route file — must NEVER be counted as live
      fs.writeFileSync(
        path.join(routesDir, 'orphan.ts'),
        `export async function handleOrphan(r: any) { if (r.method === 'GET' && r.pathname === '/api/orphan') return true; return false; }\n`,
        'utf8',
      );

      const { mountedRelFiles, routes } = extractMountedGatewayRoutes(gwSrc);
      assert.equal(mountedRelFiles.includes('routes/orphan.ts'), false);

      const docSubset: DocumentedRoute[] = [
        { source: 'ok-1', method: 'GET', path: '/healthz' },
        { source: 'ok-2', method: 'GET', path: '/api/notes/:id' },
        { source: 'ok-3', method: 'POST', path: '/api/items/:id/open' },
      ];

      const verdict = verifyDocumentedRoutesAgainstGateway(
        [
          ...docSubset,
          { source: 'missing-route', method: 'GET', path: '/api/overview' },
          { source: 'wrong-method', method: 'POST', path: '/healthz' },
          { source: 'unmounted-orphan', method: 'GET', path: '/api/orphan' },
          { source: 'extra-segment-on-greedy', method: 'GET', path: '/api/notes/:id/extra' },
          { source: 'tombstone-sendError', method: 'POST', path: '/api/legacy/:id/action' },
          { source: 'tombstone-writeHead', method: 'POST', path: '/api/legacy-gone' },
        ],
        routes,
      );

      assert.deepEqual(
        verdict.missing404.map((s) => s.split(':')[0]),
        ['missing-route', 'wrong-method', 'unmounted-orphan', 'extra-segment-on-greedy'],
      );
      assert.deepEqual(
        verdict.retired410.map((s) => s.split(':')[0]),
        ['tombstone-sendError', 'tombstone-writeHead'],
      );

      // Reverse direction: every live undocumented route/method/branch/v1/ws is caught (and 410 tombstones are excluded)
      const reverseVerdict = verifyGatewayRoutesDocumented(routes, docSubset);
      assert.deepEqual(
        reverseVerdict.undocumentedLive.map((s) => s.split(' (')[0]).sort(),
        [
          'DELETE /api/notes/:param',
          'GET /api/undocumented',
          'POST /api/items/:param/archive',
          'POST /v1/build',
          'WS /ws/live',
        ],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps docs/install-skill.md in sync with the CLI list and rejects deprecated issue flags', () => {
    const guide = fs.readFileSync(INSTALL_SKILL_PATH, 'utf8');
    assert.deepEqual(auditInstallGuide(guide), []);
    const obsoleteFlag = guide.replace('ctx issue create --status todo', 'ctx issue create --notify --status todo');
    assert.ok(auditInstallGuide(obsoleteFlag).some((e) => e.includes('--notify')));
    const missingCli = guide.replace('、Kimi Code (`kimi`) 和 Pi CLI (`pi`)', '');
    assert.ok(auditInstallGuide(missingCli).some((e) => e.includes('DEFAULT_DISCOVERABLE_HARNESSES')));
  });
});

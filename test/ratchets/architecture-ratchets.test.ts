import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  extractModuleSpecifiersFromSource,
  extractModuleSpecifiersFromTokens,
  formatWorkspaceDagViolations,
  tokenizeSource,
  validateWorkspaceDag,
  type Token,
} from './workspace-dag.ts';
import {
  SOFT_WATERMARK_LOC,
  countLinesOfCode,
  evaluateLongFileRatchet,
} from '../../scripts/run-ratchets.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_ROOT_PREFIX = `${REPO_ROOT}${path.sep}`;
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');
const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const KNOWN_RUNTIME_PACKAGES = new Set(['kernel', 'runner', 'gateway', 'execd', 'cli']);

// Single-pass in-process repo snapshot & parse caches, keyed strictly on paths inside REPO_ROOT.
// Temp-fixture directories outside REPO_ROOT always bypass caches so synthetic mutations read fresh disk state.
function isInsideRepoRoot(absPath: string): boolean {
  return absPath === REPO_ROOT || absPath.startsWith(REPO_ROOT_PREFIX);
}

const repoWalkCache = new Map<string, string[]>();
const repoFileTextCache = new Map<string, string>();
const repoTokensCache = new Map<string, Token[]>();
const repoCommentSpansCache = new Map<string, Array<[number, number]>>();
const repoStripCommentsCache = new Map<string, string>();
const repoModuleSpecifiersCache = new Map<string, string[]>();
const repoResolvedRelCache = new Map<string, string | null>();
let cachedPackageDirs: string[] | null = null;
let cachedAllPackageSrcFiles: string[] | null = null;
let cachedAllAppSrcFiles: string[] | null = null;
let cachedAllPackageSrcAndScriptTsFiles: string[] | null = null;
let cachedWorkspaceExportResolver: Map<string, string> | null = null;
let sharedRepoExportAnalyzer: ReturnType<typeof createStaticExportAnalyzer> | null = null;

function readFileUtf8(filePath: string): string {
  const resolved = path.resolve(filePath);
  if (!isInsideRepoRoot(resolved)) return fs.readFileSync(resolved, 'utf8');
  const cached = repoFileTextCache.get(resolved);
  if (cached !== undefined) return cached;
  const text = fs.readFileSync(resolved, 'utf8');
  repoFileTextCache.set(resolved, text);
  return text;
}

function applyCommentSpans(source: string, spans: ReadonlyArray<readonly [number, number]>): string {
  if (spans.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor) parts.push(source.slice(cursor, start));
    const seg = source.slice(start, end);
    if (seg.charCodeAt(1) === 47) {
      // Single-line `//...` comment contains no line breaks.
      parts.push(' '.repeat(end - start));
    } else {
      parts.push(seg.replace(/[^\r\n\u2028\u2029]/g, ' '));
    }
    cursor = end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts.join('');
}

function getFileTokens(filePath: string, source?: string): Token[] {
  const resolved = path.resolve(filePath);
  if (!isInsideRepoRoot(resolved)) return tokenizeSource(source ?? fs.readFileSync(resolved, 'utf8'));
  const cached = repoTokensCache.get(resolved);
  if (cached !== undefined) return cached;
  const raw = source ?? readFileUtf8(resolved);
  const spans: Array<[number, number]> = [];
  const tokens = tokenizeSource(raw, (start, end) => {
    spans.push([start, end]);
  });
  repoTokensCache.set(resolved, tokens);
  repoCommentSpansCache.set(resolved, spans);
  return tokens;
}

function getFileCommentSpans(filePath: string, source?: string): ReadonlyArray<readonly [number, number]> {
  const resolved = path.resolve(filePath);
  if (!isInsideRepoRoot(resolved)) {
    const raw = source ?? fs.readFileSync(resolved, 'utf8');
    const spans: Array<[number, number]> = [];
    tokenizeSource(raw, (start, end) => {
      spans.push([start, end]);
    });
    return spans;
  }
  let spans = repoCommentSpansCache.get(resolved);
  if (spans === undefined) {
    getFileTokens(resolved, source);
    spans = repoCommentSpansCache.get(resolved) ?? [];
  }
  return spans;
}

function getFileCommentStripped(filePath: string, source?: string): string {
  const resolved = path.resolve(filePath);
  if (!isInsideRepoRoot(resolved)) return stripComments(source ?? fs.readFileSync(resolved, 'utf8'));
  const cached = repoStripCommentsCache.get(resolved);
  if (cached !== undefined) return cached;
  const raw = source ?? readFileUtf8(resolved);
  const clean = applyCommentSpans(raw, getFileCommentSpans(resolved, raw));
  repoStripCommentsCache.set(resolved, clean);
  return clean;
}

function getFileModuleSpecifiers(filePath: string, source?: string): string[] {
  const resolved = path.resolve(filePath);
  if (!isInsideRepoRoot(resolved)) {
    return extractModuleSpecifiersFromSource(source ?? fs.readFileSync(resolved, 'utf8'));
  }
  const cached = repoModuleSpecifiersCache.get(resolved);
  if (cached !== undefined) return cached;
  const specs = extractModuleSpecifiersFromTokens(getFileTokens(resolved, source));
  repoModuleSpecifiersCache.set(resolved, specs);
  return specs;
}

function getSharedRepoExportAnalyzer() {
  if (!sharedRepoExportAnalyzer) sharedRepoExportAnalyzer = createStaticExportAnalyzer();
  return sharedRepoExportAnalyzer;
}

function walkCodeFilesUncached(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.git' ||
      entry.name === 'dist' ||
      entry.name === '.worktrees' ||
      entry.name === 'target'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkCodeFilesUncached(full, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function walkCodeFiles(dir: string, out?: string[]): string[] {
  const resolved = path.resolve(dir);
  if (isInsideRepoRoot(resolved)) {
    const cacheKey = `code:${resolved}`;
    let cached = repoWalkCache.get(cacheKey);
    if (!cached) {
      cached = walkCodeFilesUncached(resolved, []);
      repoWalkCache.set(cacheKey, cached);
    }
    if (out) {
      out.push(...cached);
      return out;
    }
    return [...cached];
  }
  return walkCodeFilesUncached(dir, out ?? []);
}

function listPackageDirs(): string[] {
  if (cachedPackageDirs) return [...cachedPackageDirs];
  if (!fs.existsSync(PACKAGES_DIR)) return [];
  cachedPackageDirs = fs
    .readdirSync(PACKAGES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();
  return [...cachedPackageDirs];
}

function listAllPackageSrcFiles(): string[] {
  if (cachedAllPackageSrcFiles) return [...cachedAllPackageSrcFiles];
  const files: string[] = [];
  for (const pkg of listPackageDirs()) {
    walkCodeFiles(path.join(PACKAGES_DIR, pkg, 'src'), files);
  }
  cachedAllPackageSrcFiles = files.sort();
  return [...cachedAllPackageSrcFiles];
}

function listAllAppSrcFiles(): string[] {
  if (cachedAllAppSrcFiles) return [...cachedAllAppSrcFiles];
  const appsDir = path.join(REPO_ROOT, 'apps');
  const appRoots = new Set<string>([
    path.join(appsDir, 'desktop', 'src'),
    path.join(appsDir, 'console', 'src'),
  ]);
  if (fs.existsSync(appsDir)) {
    for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        appRoots.add(path.join(appsDir, entry.name, 'src'));
      }
    }
  }
  const files: string[] = [];
  const walkTsAndTsx = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === 'dist' ||
        entry.name === '.worktrees'
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkTsAndTsx(full);
      } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
        files.push(full);
      }
    }
  };
  for (const root of appRoots) walkTsAndTsx(root);
  cachedAllAppSrcFiles = [...new Set(files)].sort();
  return [...cachedAllAppSrcFiles];
}

function listAllPackageSrcAndScriptTsFiles(): string[] {
  if (cachedAllPackageSrcAndScriptTsFiles) return [...cachedAllPackageSrcAndScriptTsFiles];
  const files = listAllPackageSrcFiles().filter((f) => f.endsWith('.ts'));
  for (const script of walkCodeFiles(path.join(REPO_ROOT, 'scripts'))) {
    if (script.endsWith('.ts')) files.push(script);
  }
  cachedAllPackageSrcAndScriptTsFiles = [...new Set(files.map((f) => path.resolve(f)))].sort();
  return [...cachedAllPackageSrcAndScriptTsFiles];
}

interface ModuleExportInfo {
  runtime: Set<string>;
  starRelative: string[];
  hasExternalStar: boolean;
}

function createStaticExportAnalyzer() {
  const strippedCache = new Map<string, string>();
  const cleanStrippedCache = new Map<string, string>();
  const exportCache = new Map<string, ModuleExportInfo>();

  const getStrippedSource = (filePath: string): string => {
    const resolved = path.resolve(filePath);
    const cached = strippedCache.get(resolved);
    if (cached !== undefined) return cached;
    const raw = readFileUtf8(resolved);
    const ext = path.extname(resolved);
    const stripped =
      ext === '.ts' || ext === '.mts' || ext === '.cts'
        ? stripTypeScriptTypes(raw, { mode: 'strip' })
        : raw;
    strippedCache.set(resolved, stripped);
    return stripped;
  };

  const getCleanStrippedSource = (filePath: string): string => {
    const resolved = path.resolve(filePath);
    const cached = cleanStrippedCache.get(resolved);
    if (cached !== undefined) return cached;
    const stripped = getStrippedSource(resolved);
    if (!stripped.includes('//') && !stripped.includes('/*')) {
      cleanStrippedCache.set(resolved, stripped);
      return stripped;
    }
    if (isInsideRepoRoot(resolved)) {
      const raw = readFileUtf8(resolved);
      // Node's stripTypeScriptTypes(..., { mode: 'strip' }) preserves 1:1 character
      // offsets with the original source (replacing TS syntax with spaces), so
      // precomputed raw comment spans apply directly in a single pass.
      if (stripped.length === raw.length) {
        const spans = getFileCommentSpans(resolved, raw);
        let spansAligned = true;
        for (const [start, end] of spans) {
          if (
            end > stripped.length ||
            stripped.charCodeAt(start) !== 47 ||
            (stripped.charCodeAt(start + 1) !== 47 && stripped.charCodeAt(start + 1) !== 42)
          ) {
            spansAligned = false;
            break;
          }
        }
        if (spansAligned) {
          const clean = applyCommentSpans(stripped, spans);
          cleanStrippedCache.set(resolved, clean);
          return clean;
        }
      }
    }
    const clean = stripComments(stripped);
    cleanStrippedCache.set(resolved, clean);
    return clean;
  };

  const analyzeRuntimeExports = (filePath: string): ModuleExportInfo => {
    const resolved = path.resolve(filePath);
    const cached = exportCache.get(resolved);
    if (cached) return cached;

    const clean = getCleanStrippedSource(resolved);
    const runtime = new Set<string>();
    const starRelative: string[] = [];
    let hasExternalStar = false;

    for (const m of clean.matchAll(
      /(?:^|[;\n])[ \t]*export\s+(?:async\s+)?function\s*\*?\s+([$\w]+)/gm,
    )) {
      runtime.add(m[1]);
    }
    for (const m of clean.matchAll(/(?:^|[;\n])[ \t]*export\s+class\s+([$\w]+)/gm)) {
      runtime.add(m[1]);
    }
    for (const m of clean.matchAll(/(?:^|[;\n])[ \t]*export\s+(?:const|let|var)\s+([$\w]+)/gm)) {
      runtime.add(m[1]);
    }
    for (const m of clean.matchAll(
      /(?:^|[;\n])[ \t]*export\s+(?:const|let|var)\s*\{([^}]*)\}\s*=/gm,
    )) {
      for (const rawItem of m[1].split(',')) {
        const item = rawItem.trim();
        if (!item) continue;
        const propMatch = /^(?:[$\w]+\s*:\s*)?([$\w]+)/.exec(item);
        if (propMatch) runtime.add(propMatch[1]);
      }
    }
    for (const m of clean.matchAll(/(?:^|[;\n])[ \t]*export\s+default\b/gm)) {
      runtime.add('default');
    }
    for (const m of clean.matchAll(
      /(?:^|[;\n])[ \t]*export\s+\*\s+as\s+([$\w]+)\s+from\s*['"]([^'"]+)['"]/gm,
    )) {
      runtime.add(m[1]);
    }
    for (const m of clean.matchAll(
      /(?:^|[;\n])[ \t]*export\s+\*\s+from\s*['"]([^'"]+)['"]/gm,
    )) {
      const spec = m[1];
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = resolveRelativeModule(resolved, spec);
        if (target) starRelative.push(target);
      } else {
        hasExternalStar = true;
      }
    }
    for (const m of clean.matchAll(
      /(?:^|[;\n])[ \t]*export\s*\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?/gm,
    )) {
      for (const rawItem of m[1].split(',')) {
        const item = rawItem.trim();
        if (!item) continue;
        const tm = /^([$\w]+)(?:\s+as\s+([$\w]+))?$/.exec(item);
        if (tm) runtime.add(tm[2] || tm[1]);
      }
    }

    const info: ModuleExportInfo = { runtime, starRelative, hasExternalStar };
    exportCache.set(resolved, info);
    return info;
  };

  const hasRuntimeExport = (
    filePath: string,
    symbolName: string,
    visited = new Set<string>(),
  ): boolean => {
    const resolved = path.resolve(filePath);
    if (visited.has(resolved)) return false;
    visited.add(resolved);

    const info = analyzeRuntimeExports(resolved);
    if (info.hasExternalStar) return true;
    if (info.runtime.has(symbolName)) return true;
    if (symbolName === 'default') return false;

    for (const starTarget of info.starRelative) {
      if (hasRuntimeExport(starTarget, symbolName, visited)) return true;
    }
    return false;
  };

  return { getStrippedSource, getCleanStrippedSource, hasRuntimeExport };
}

function relPath(abs: string): string {
  return path.relative(REPO_ROOT, abs).replaceAll(path.sep, '/');
}

interface Violation {
  file: string;
  line: number;
  rule: string;
  snippet: string;
}

function scanFiles(
  files: string[],
  rules: Array<{ name: string; pattern: RegExp }>,
): Violation[] {
  const violations: Violation[] = [];
  for (const file of files) {
    const content = readFileUtf8(file);
    const activeRules = rules.filter((rule) => rule.pattern.test(content));
    if (activeRules.length === 0) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      for (const rule of activeRules) {
        if (rule.pattern.test(lineText)) {
          violations.push({
            file: relPath(file),
            line: i + 1,
            rule: rule.name,
            snippet: lineText.trim().slice(0, 140),
          });
        }
      }
    }
  }
  return violations;
}

function formatViolations(violations: Violation[]): string {
  return violations
    .map((v) => `  - ${v.file}:${v.line} [${v.rule}]: ${v.snippet}`)
    .join('\n');
}

function stripComments(source: string): string {
  // Share the DAG tokenizer's regex/division handling and preserve source positions.
  let out = '';
  let cursor = 0;
  tokenizeSource(source, (start, end) => {
    out += source.slice(cursor, start) + source.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' ');
    cursor = end;
  });
  return out + source.slice(cursor);
}

function extractModuleSpecifiers(content: string): string[] {
  const clean = stripComments(content);
  const specifiers = new Set<string>();
  const patterns = [
    // Static import/export ... from 'spec' (includes `import type`, `export type`, `export *`, re-exports)
    /\b(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\}|[$\w]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[$\w]+))?)\s+from\s*['"]([^'"]+)['"]/gm,
    // Bare side-effect import: `import './side-effect.ts'`
    /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/gm,
    // Dynamic import: `import('./lazy.ts')`
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(clean)) !== null) {
      specifiers.add(match[1]);
    }
  }
  return [...specifiers];
}

function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const fromDir = path.dirname(path.resolve(fromFile));
  const useCache = isInsideRepoRoot(fromDir);
  const cacheKey = useCache ? `${fromDir}\0${specifier}` : '';
  if (useCache) {
    const cached = repoResolvedRelCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const base = path.resolve(fromDir, specifier);
  const candidates: string[] = [base];
  if (base.endsWith('.js')) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.mts`, `${base.slice(0, -3)}.tsx`);
  } else if (base.endsWith('.mjs')) {
    candidates.push(`${base.slice(0, -4)}.mts`, `${base.slice(0, -4)}.ts`);
  } else if (base.endsWith('.cjs')) {
    candidates.push(`${base.slice(0, -4)}.cts`, `${base.slice(0, -4)}.ts`);
  } else if (base.endsWith('.jsx')) {
    candidates.push(`${base.slice(0, -4)}.tsx`, `${base.slice(0, -4)}.ts`);
  } else if (!path.extname(base)) {
    candidates.push(
      `${base}.ts`,
      `${base}.mts`,
      `${base}.js`,
      `${base}.mjs`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.mts'),
      path.join(base, 'index.js'),
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const resolved = path.resolve(candidate);
      if (useCache) repoResolvedRelCache.set(cacheKey, resolved);
      return resolved;
    }
  }
  if (useCache) repoResolvedRelCache.set(cacheKey, null);
  return null;
}

const APP_CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

function walkAppAndScriptCodeFilesUncached(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.git' ||
      entry.name === 'dist' ||
      entry.name === '.worktrees' ||
      entry.name === 'target'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAppAndScriptCodeFilesUncached(full, out);
    } else if (entry.isFile() && APP_CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.resolve(full));
    }
  }
  return out;
}

function walkAppAndScriptCodeFiles(dir: string, out?: string[]): string[] {
  const resolved = path.resolve(dir);
  if (isInsideRepoRoot(resolved)) {
    const cacheKey = `app:${resolved}`;
    let cached = repoWalkCache.get(cacheKey);
    if (!cached) {
      cached = walkAppAndScriptCodeFilesUncached(resolved, []);
      repoWalkCache.set(cacheKey, cached);
    }
    if (out) {
      out.push(...cached);
      return out;
    }
    return [...cached];
  }
  return walkAppAndScriptCodeFilesUncached(dir, out ?? []);
}

const PURE_LIBRARY_BARRELS = [
  'packages/platform/src/index.ts',
  'packages/store/src/index.ts',
  'packages/harness/src/index.ts',
  'packages/node/src/index.ts',
  'packages/runner/src/index.ts',
  'packages/execd/src/index.ts',
] as const;

function buildWorkspaceExportResolver(): Map<string, string> {
  if (cachedWorkspaceExportResolver) return cachedWorkspaceExportResolver;
  const exportMap = new Map<string, string>();
  for (const pkg of listPackageDirs()) {
    const pjPath = path.join(PACKAGES_DIR, pkg, 'package.json');
    if (!fs.existsSync(pjPath)) continue;
    try {
      const pj = JSON.parse(readFileUtf8(pjPath)) as {
        name?: unknown;
        exports?: unknown;
      };
      if (typeof pj.name !== 'string') continue;
      if (typeof pj.exports === 'string') {
        exportMap.set(pj.name, path.resolve(PACKAGES_DIR, pkg, pj.exports));
      } else if (pj.exports && typeof pj.exports === 'object' && !Array.isArray(pj.exports)) {
        for (const [sub, rawTarget] of Object.entries(pj.exports as Record<string, unknown>)) {
          let target: string | null = null;
          if (typeof rawTarget === 'string') {
            target = rawTarget;
          } else if (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)) {
            const cond = rawTarget as Record<string, unknown>;
            for (const key of ['@leaf/source', 'import', 'node', 'default']) {
              if (typeof cond[key] === 'string') {
                target = cond[key] as string;
                break;
              }
            }
          }
          if (!target) continue;
          const key = sub === '.' ? pj.name : `${pj.name}/${sub.replace(/^\.\//, '')}`;
          exportMap.set(key, path.resolve(PACKAGES_DIR, pkg, target));
        }
      }
    } catch {
      // Malformed package.json is caught separately by ratchet (p)
    }
  }
  cachedWorkspaceExportResolver = exportMap;
  return exportMap;
}

function resolveModuleSpecifier(
  fromFile: string,
  specifier: string,
  workspaceExports: ReadonlyMap<string, string>,
): string | null {
  const wsTarget = workspaceExports.get(specifier);
  if (wsTarget && fs.existsSync(wsTarget) && fs.statSync(wsTarget).isFile()) {
    return wsTarget;
  }
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const resolved = resolveRelativeModule(fromFile, specifier);
  if (resolved) return resolved;
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const ext of ['.tsx', '.jsx']) {
    const cand = `${base}${ext}`;
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return path.resolve(cand);
  }
  return null;
}

function collectProductionEntrypoints(): string[] {
  const entrypoints = new Set<string>();
  const addIfFile = (absPath: string) => {
    const resolved = path.resolve(absPath);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      entrypoints.add(resolved);
    }
  };

  // 1. CLI bins (`packages/cli/bin/*`) — include executable `.mjs` scripts and extracted `packages/.../*.ts` targets
  const binDir = path.join(REPO_ROOT, 'packages/cli/bin');
  if (fs.existsSync(binDir)) {
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = path.join(binDir, entry.name);
      if (CODE_EXTENSIONS.has(path.extname(entry.name))) {
        addIfFile(full);
      }
      const content = fs.readFileSync(full, 'utf8');
      for (const match of content.matchAll(/\b(packages\/[^\s"'`]+\.ts)\b/g)) {
        addIfFile(path.join(REPO_ROOT, match[1]!));
      }
    }
  }

  // 2. Explicit production CLI, daemon, and dynamic plugin entrypoints ONLY
  //    (Pure library barrels `packages/{platform,store,harness,node,runner,execd}/src/index.ts`
  //     are deliberately excluded so dead barrel re-exports cannot shield orphan modules.)
  for (const rel of [
    'packages/cli/src/leaf.ts',
    'packages/cli/src/supervisor.ts',
    'packages/cli/src/runner-daemon.ts',
    'packages/cli/src/node-daemon.ts',
    'packages/cli/src/local-inline.ts',
    'packages/cli/src/ctx/index.ts',
    'packages/kernel/src/index.ts',
    'packages/execd/src/daemon.ts',
    'packages/harness/src/spawner/agy-ctx-body-hook.ts', // agy invokes this PreToolUse handler via sh -c
    'packages/gateway/src/index.ts',
    'packages/node/src/cli.ts',
    'packages/adapter-dingtalk/src/index.ts',
    'packages/adapter-feishu/src/index.ts',
  ]) {
    addIfFile(path.join(REPO_ROOT, rel));
  }

  // 3. Production frontend/desktop/extension apps (`apps/*/src/**`, `extension/src/**`, `native-host/**`)
  const appsDir = path.join(REPO_ROOT, 'apps');
  if (fs.existsSync(appsDir)) {
    for (const appEntry of fs.readdirSync(appsDir, { withFileTypes: true })) {
      if (!appEntry.isDirectory() || appEntry.name.startsWith('.')) continue;
      for (const sub of ['src', path.join('extension', 'src'), 'native-host']) {
        for (const file of walkAppAndScriptCodeFiles(path.join(appsDir, appEntry.name, sub))) {
          addIfFile(file);
        }
      }
    }
  }

  return [...entrypoints].sort();
}

interface SelectiveModuleGraphNode {
  directImports: Array<{ target: string; symbols: Set<string> | '*'; onlyIfDefined?: boolean }>;
  namedReexports: Map<string, { target: string; importedName: string; isTypeOnly: boolean }>;
  starReexports: Array<{ target: string; isTypeOnly: boolean }>;
  hasExternalStarReexport: boolean;
  localExports: Set<string>;
}

function skipBalancedTokens(
  tokens: readonly Token[],
  openIdx: number,
  openPunct: string,
  closePunct: string,
): number {
  let depth = 0;
  for (let j = openIdx; j < tokens.length; j += 1) {
    const t = tokens[j]!;
    if (t.type === 'punct' && t.value === openPunct) depth += 1;
    else if (t.type === 'punct' && t.value === closePunct) {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function skipBalancedAngles(tokens: readonly Token[], openIdx: number, endIdx = tokens.length): number {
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

const ASI_PREV_CONTINUATION_PUNCTS = new Set([
  '=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&&',
  '||',
  '??',
  '?',
  ':',
  '.',
  '?.',
  '=>',
  '|',
  '&',
  '^',
  '!',
  '~',
  '==',
  '===',
  '!=',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '<<',
  '>>',
  '>>>',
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
  '...',
  ',',
]);

const ASI_PREV_CONTINUATION_IDENTS = new Set([
  'await',
  'return',
  'typeof',
  'void',
  'delete',
  'new',
  'in',
  'instanceof',
  'as',
  'satisfies',
  'extends',
  'keyof',
  'readonly',
]);

const ASI_CUR_CONTINUATION_PUNCTS = new Set([
  '.',
  '?.',
  '?',
  ':',
  '&&',
  '||',
  '??',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '==',
  '===',
  '!=',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '|',
  '&',
  '^',
  '=>',
]);

const ASI_CUR_CONTINUATION_IDENTS = new Set(['as', 'satisfies', 'in', 'instanceof']);

function canContinueExpressionAcrossLineBreak(prev: Token, cur: Token): boolean {
  if (prev.type === 'template-head' || prev.type === 'template-middle') return true;
  if (prev.type === 'punct' && ASI_PREV_CONTINUATION_PUNCTS.has(prev.value)) return true;
  if (prev.type === 'ident' && ASI_PREV_CONTINUATION_IDENTS.has(prev.value)) return true;
  if (cur.type === 'punct' && ASI_CUR_CONTINUATION_PUNCTS.has(cur.value)) return true;
  if (cur.type === 'ident' && ASI_CUR_CONTINUATION_IDENTS.has(cur.value)) return true;
  return false;
}

function splitTopLevelCommas(tokens: readonly Token[], start: number, end: number): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let segStart = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i]!;
    if (t.type === 'punct') {
      if (t.value === '(') parenDepth += 1;
      else if (t.value === ')') parenDepth -= 1;
      else if (t.value === '[') bracketDepth += 1;
      else if (t.value === ']') bracketDepth -= 1;
      else if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth -= 1;
      else if (t.value === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        ranges.push([segStart, i]);
        segStart = i + 1;
      }
    }
  }
  if (segStart < end) ranges.push([segStart, end]);
  return ranges;
}

function extractBindingPatternNames(
  tokens: readonly Token[],
  start: number,
  end: number,
  out: Set<string>,
): void {
  if (start >= end) return;
  let s = start;
  if (tokens[s]?.type === 'punct' && tokens[s]?.value === '...') s += 1;
  if (s >= end) return;

  // Strip top-level default initializer `= <expr>`
  let effectiveEnd = end;
  let p = 0;
  let b = 0;
  let br = 0;
  for (let i = s; i < end; i += 1) {
    const t = tokens[i]!;
    if (t.type === 'punct') {
      if (t.value === '(') p += 1;
      else if (t.value === ')') p -= 1;
      else if (t.value === '[') b += 1;
      else if (t.value === ']') b -= 1;
      else if (t.value === '{') br += 1;
      else if (t.value === '}') br -= 1;
      else if (t.value === '=' && p === 0 && b === 0 && br === 0) {
        effectiveEnd = i;
        break;
      }
    }
  }
  if (s >= effectiveEnd) return;

  const first = tokens[s]!;
  if (first.type === 'ident' && effectiveEnd - s === 1) {
    out.add(first.value);
    return;
  }

  if (first.type === 'punct' && first.value === '{') {
    const closeIdx = skipBalancedTokens(tokens, s, '{', '}');
    if (closeIdx === -1) return;
    for (const [itemStart, itemEnd] of splitTopLevelCommas(tokens, s + 1, closeIdx)) {
      if (itemStart >= itemEnd) continue;
      if (tokens[itemStart]?.type === 'punct' && tokens[itemStart]?.value === '...') {
        extractBindingPatternNames(tokens, itemStart + 1, itemEnd, out);
        continue;
      }
      // Look for top-level `:` separating property name from binding target (`prop: localName` / `prop: { nested }`)
      let colonIdx = -1;
      let cp = 0;
      let cb = 0;
      let cbr = 0;
      for (let i = itemStart; i < itemEnd; i += 1) {
        const t = tokens[i]!;
        if (t.type === 'punct') {
          if (t.value === '(') cp += 1;
          else if (t.value === ')') cp -= 1;
          else if (t.value === '[') cb += 1;
          else if (t.value === ']') cb -= 1;
          else if (t.value === '{') cbr += 1;
          else if (t.value === '}') cbr -= 1;
          else if (t.value === ':' && cp === 0 && cb === 0 && cbr === 0) {
            colonIdx = i;
            break;
          } else if (t.value === '=' && cp === 0 && cb === 0 && cbr === 0) {
            break;
          }
        }
      }
      if (colonIdx !== -1) {
        extractBindingPatternNames(tokens, colonIdx + 1, itemEnd, out);
      } else {
        extractBindingPatternNames(tokens, itemStart, itemEnd, out);
      }
    }
    return;
  }

  if (first.type === 'punct' && first.value === '[') {
    const closeIdx = skipBalancedTokens(tokens, s, '[', ']');
    if (closeIdx === -1) return;
    for (const [itemStart, itemEnd] of splitTopLevelCommas(tokens, s + 1, closeIdx)) {
      if (itemStart >= itemEnd) continue;
      extractBindingPatternNames(tokens, itemStart, itemEnd, out);
    }
  }
}

function parseExportVarDeclarators(
  tokens: readonly Token[],
  startIdx: number,
  localExports: Set<string>,
): number {
  let j = startIdx;
  while (j < tokens.length) {
    const tok = tokens[j]!;
    if (tok.type === 'ident') {
      localExports.add(tok.value);
      j += 1;
    } else if (tok.type === 'punct' && (tok.value === '{' || tok.value === '[')) {
      const closeIdx = skipBalancedTokens(tokens, j, tok.value, tok.value === '{' ? '}' : ']');
      if (closeIdx === -1) return tokens.length;
      extractBindingPatternNames(tokens, j, closeIdx + 1, localExports);
      j = closeIdx + 1;
    } else {
      return j;
    }

    // Optional definite assignment assertion `!`
    if (tokens[j]?.type === 'punct' && tokens[j]?.value === '!') j += 1;

    // Optional `: <TypeAnnotation>` (track `()`, `[]`, `{}`, `<>` so commas in `Record<K, V>` stay nested)
    if (tokens[j]?.type === 'punct' && tokens[j]?.value === ':') {
      j += 1;
      let p = 0;
      let b = 0;
      let br = 0;
      let ang = 0;
      const typeStart = j;
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (p === 0 && b === 0 && br === 0 && ang === 0) {
          if (t.type === 'punct' && (t.value === '=' || t.value === ',' || t.value === ';')) break;
          if (j > typeStart && t.hasLineBreakBefore && !canContinueExpressionAcrossLineBreak(tokens[j - 1]!, t)) {
            break;
          }
        }
        if (t.type === 'punct') {
          if (t.value === '(') p += 1;
          else if (t.value === ')') p = Math.max(0, p - 1);
          else if (t.value === '[') b += 1;
          else if (t.value === ']') b = Math.max(0, b - 1);
          else if (t.value === '{') br += 1;
          else if (t.value === '}') br = Math.max(0, br - 1);
          else if (t.value === '<') ang += 1;
          else if (t.value === '>' && ang > 0) ang -= 1;
          else if (t.value === '>>' && ang > 0) ang = Math.max(0, ang - 2);
          else if (t.value === '>>>' && ang > 0) ang = Math.max(0, ang - 3);
        }
        j += 1;
      }
    }

    // Optional `= <Initializer>`
    if (tokens[j]?.type === 'punct' && tokens[j]?.value === '=') {
      j += 1;
      let p = 0;
      let b = 0;
      let br = 0;
      let tpl = 0;
      const initStart = j;
      while (j < tokens.length) {
        const t = tokens[j]!;
        if (p === 0 && b === 0 && br === 0 && tpl === 0) {
          if (t.type === 'punct' && (t.value === ',' || t.value === ';')) break;
          if (j > initStart && t.hasLineBreakBefore && !canContinueExpressionAcrossLineBreak(tokens[j - 1]!, t)) {
            break;
          }
        }
        if (t.type === 'template-head') {
          tpl += 1;
        } else if (t.type === 'template-tail') {
          tpl = Math.max(0, tpl - 1);
        } else if (t.type === 'punct') {
          if (t.value === '(') p += 1;
          else if (t.value === ')') p = Math.max(0, p - 1);
          else if (t.value === '[') b += 1;
          else if (t.value === ']') b = Math.max(0, b - 1);
          else if (t.value === '{') br += 1;
          else if (t.value === '}') br = Math.max(0, br - 1);
          else if (
            t.value === '<' &&
            p === 0 &&
            b === 0 &&
            br === 0 &&
            tpl === 0 &&
            j > initStart &&
            tokens[j - 1]?.type === 'ident'
          ) {
            // Skip generic call type arguments like `new Map<string, number>()` so their comma does not split declarators
            const closeAng = skipBalancedAngles(tokens, j);
            if (closeAng !== -1 && tokens[closeAng + 1]?.type === 'punct' && tokens[closeAng + 1]?.value === '(') {
              j = closeAng + 1;
              continue;
            }
          }
        }
        j += 1;
      }
    }

    if (tokens[j]?.type === 'punct' && tokens[j]?.value === ',') {
      j += 1;
      continue;
    }
    if (tokens[j]?.type === 'punct' && tokens[j]?.value === ';') {
      j += 1;
    }
    return j;
  }
  return j;
}

function collectNamespaceMemberAccesses(tokens: readonly Token[], nsName: string): Set<string> {
  const members = new Set<string>();
  for (let i = 0; i + 2 < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.type !== 'ident' || tok.value !== nsName) continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#')) {
      continue;
    }
    const dot = tokens[i + 1]!;
    const prop = tokens[i + 2]!;
    if (dot.type === 'punct' && (dot.value === '.' || dot.value === '?.') && prop.type === 'ident') {
      members.add(prop.value);
    }
  }
  return members;
}

function parseExportListItems(
  tokens: readonly Token[],
  openBraceIdx: number,
  closeBraceIdx: number,
  outerTypeOnly: boolean,
): Array<{ local: string; exported: string; isTypeOnly: boolean }> {
  const items: Array<{ local: string; exported: string; isTypeOnly: boolean }> = [];
  for (const [s, e] of splitTopLevelCommas(tokens, openBraceIdx + 1, closeBraceIdx)) {
    if (s >= e) continue;
    let idx = s;
    let isTypeOnly = outerTypeOnly;
    if (
      tokens[idx]?.type === 'ident' &&
      tokens[idx]?.value === 'type' &&
      idx + 1 < e &&
      !(tokens[idx + 1]?.type === 'ident' && tokens[idx + 1]?.value === 'as')
    ) {
      isTypeOnly = true;
      idx += 1;
    }
    const first = tokens[idx];
    if (!first || (first.type !== 'ident' && first.type !== 'string')) continue;
    let exported = first.value;
    if (
      idx + 2 < e &&
      tokens[idx + 1]?.type === 'ident' &&
      tokens[idx + 1]?.value === 'as' &&
      (tokens[idx + 2]?.type === 'ident' || tokens[idx + 2]?.type === 'string')
    ) {
      exported = tokens[idx + 2]!.value;
    }
    items.push({ local: first.value, exported, isTypeOnly });
  }
  return items;
}

function collectReachableModules(
  entrypoints: string[],
  workspaceExports: ReadonlyMap<string, string> = buildWorkspaceExportResolver(),
): Set<string> {
  const nodeCache = new Map<string, SelectiveModuleGraphNode>();

  const parseNode = (rawFile: string): SelectiveModuleGraphNode => {
    const file = path.resolve(rawFile);
    const cached = nodeCache.get(file);
    if (cached) return cached;

    const rawSource = readFileUtf8(file);
    const tokens = getFileTokens(file, rawSource);
    const directImports: Array<{ target: string; symbols: Set<string> | '*'; onlyIfDefined?: boolean }> = [];
    const namedReexports = new Map<string, { target: string; importedName: string; isTypeOnly: boolean }>();
    const starReexports: Array<{ target: string; isTypeOnly: boolean }> = [];
    let hasExternalStarReexport = false;
    const localExports = new Set<string>();

    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.type === 'punct') {
        if (tok.value === '{') braceDepth += 1;
        else if (tok.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (tok.value === '(') parenDepth += 1;
        else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (tok.value === '[') bracketDepth += 1;
        else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        continue;
      }

      const prev = i > 0 ? tokens[i - 1] : undefined;
      const isMember =
        prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#');
      if (isMember) continue;

      // Dynamic `import(...)` at any depth
      if (tok.type === 'ident' && tok.value === 'import' && tokens[i + 1]?.type === 'punct' && tokens[i + 1]?.value === '(') {
        const closeParen = skipBalancedTokens(tokens, i + 1, '(', ')');
        if (closeParen !== -1) {
          for (const spec of extractModuleSpecifiersFromTokens(tokens.slice(i, closeParen + 1))) {
            const target = resolveModuleSpecifier(file, spec, workspaceExports);
            if (target) directImports.push({ target, symbols: '*' });
          }
        }
        continue;
      }

      // A child-process entrypoint can be selected with `new URL('./worker.ts',
      // import.meta.url)` and passed to fork(). Treat that static URL as a
      // production graph edge without importing the worker into the parent.
      if (
        tok.type === 'ident' &&
        tok.value === 'new' &&
        tokens[i + 3]?.type === 'string' &&
        tokens[i + 1]?.type === 'ident' &&
        tokens[i + 1]?.value === 'URL' &&
        tokens[i + 2]?.type === 'punct' &&
        tokens[i + 2]?.value === '('
      ) {
        const target = resolveModuleSpecifier(file, tokens[i + 3]!.value, workspaceExports);
        if (target) directImports.push({ target, symbols: '*' });
        continue;
      }

      if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) continue;

      // Top-level `export ...`
      if (tok.type === 'ident' && tok.value === 'export') {
        let j = i + 1;
        if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'declare') {
          j += 1;
        }
        const kw = tokens[j];
        if (!kw) continue;

        if (kw.type === 'ident' && kw.value === 'default') {
          localExports.add('default');
          continue;
        }

        // `export [type] * [as Alias] from 'spec'` or `export [type] { ... } [from 'spec']`
        let isTypeOnly = false;
        let checkIdx = j;
        if (kw.type === 'ident' && kw.value === 'type') {
          const afterType = tokens[j + 1];
          if (afterType?.type === 'punct' && (afterType.value === '{' || afterType.value === '*')) {
            isTypeOnly = true;
            checkIdx = j + 1;
          } else if (afterType?.type === 'ident') {
            localExports.add(afterType.value);
            continue;
          }
        }

        const cur = tokens[checkIdx];
        if (cur?.type === 'punct' && cur.value === '*') {
          let k = checkIdx + 1;
          let aliasName: string | null = null;
          if (
            tokens[k]?.type === 'ident' &&
            tokens[k]?.value === 'as' &&
            (tokens[k + 1]?.type === 'ident' || tokens[k + 1]?.type === 'string')
          ) {
            aliasName = tokens[k + 1]!.value;
            k += 2;
          }
          if (tokens[k]?.type === 'ident' && tokens[k]?.value === 'from' && tokens[k + 1]?.type === 'string') {
            const spec = tokens[k + 1]!.value;
            const target = resolveModuleSpecifier(file, spec, workspaceExports);
            if (aliasName) {
              if (target) {
                namedReexports.set(aliasName, { target, importedName: '*', isTypeOnly });
              } else {
                localExports.add(aliasName);
              }
            } else if (target) {
              starReexports.push({ target, isTypeOnly });
            } else {
              hasExternalStarReexport = true;
            }
            i = k + 1;
          }
          continue;
        }

        if (cur?.type === 'punct' && cur.value === '{') {
          const closeBrace = skipBalancedTokens(tokens, checkIdx, '{', '}');
          if (closeBrace === -1) continue;
          const items = parseExportListItems(tokens, checkIdx, closeBrace, isTypeOnly);
          if (
            tokens[closeBrace + 1]?.type === 'ident' &&
            tokens[closeBrace + 1]?.value === 'from' &&
            tokens[closeBrace + 2]?.type === 'string'
          ) {
            const target = resolveModuleSpecifier(file, tokens[closeBrace + 2]!.value, workspaceExports);
            if (target) {
              for (const item of items) {
                namedReexports.set(item.exported, {
                  target,
                  importedName: item.local,
                  isTypeOnly: item.isTypeOnly,
                });
              }
            } else {
              for (const item of items) localExports.add(item.exported);
            }
            i = closeBrace + 2;
          } else {
            for (const item of items) localExports.add(item.exported);
            i = closeBrace;
          }
          continue;
        }

        // Local exported declarations:
        // `export [declare] [async] function [*] Foo`
        // `export [declare] [abstract] class Foo`
        // `export [declare] [const] enum Foo`
        // `export [declare] interface Foo` / `export [declare] namespace Foo` / `export [declare] module Foo`
        // `export [declare] const|let|var a = 1, b = 2, { c } = obj, [d] = arr`
        if (kw.type === 'ident') {
          if (kw.value === 'async' && tokens[j + 1]?.type === 'ident' && tokens[j + 1]?.value === 'function') {
            let k = j + 2;
            if (tokens[k]?.type === 'punct' && tokens[k]?.value === '*') k += 1;
            if (tokens[k]?.type === 'ident') localExports.add(tokens[k]!.value);
            continue;
          }
          if (kw.value === 'function') {
            let k = j + 1;
            if (tokens[k]?.type === 'punct' && tokens[k]?.value === '*') k += 1;
            if (tokens[k]?.type === 'ident') localExports.add(tokens[k]!.value);
            continue;
          }
          if (kw.value === 'abstract' && tokens[j + 1]?.type === 'ident' && tokens[j + 1]?.value === 'class') {
            if (tokens[j + 2]?.type === 'ident') localExports.add(tokens[j + 2]!.value);
            continue;
          }
          if (kw.value === 'const' && tokens[j + 1]?.type === 'ident' && tokens[j + 1]?.value === 'enum') {
            if (tokens[j + 2]?.type === 'ident') localExports.add(tokens[j + 2]!.value);
            continue;
          }
          if (
            kw.value === 'class' ||
            kw.value === 'enum' ||
            kw.value === 'interface' ||
            kw.value === 'namespace' ||
            kw.value === 'module'
          ) {
            if (tokens[j + 1]?.type === 'ident') localExports.add(tokens[j + 1]!.value);
            continue;
          }
          if (kw.value === 'const' || kw.value === 'let' || kw.value === 'var') {
            const nextIdx = parseExportVarDeclarators(tokens, j + 1, localExports);
            i = Math.max(i, nextIdx - 1);
            continue;
          }
        }
        continue;
      }

      // Top-level static `import ...`
      if (tok.type === 'ident' && tok.value === 'import') {
        let j = i + 1;
        const first = tokens[j];
        if (!first) continue;

        // Bare side-effect import: `import './side-effect.ts'`
        if (first.type === 'string') {
          const target = resolveModuleSpecifier(file, first.value, workspaceExports);
          if (target) directImports.push({ target, symbols: new Set() });
          i = j;
          continue;
        }

        let isTypeImport = false;
        if (first.type === 'ident' && first.value === 'type') {
          const afterType = tokens[j + 1];
          const isModifier =
            afterType !== undefined &&
            ((afterType.type === 'punct' && (afterType.value === '{' || afterType.value === '*')) ||
              (afterType.type === 'ident' && afterType.value !== 'from'));
          if (isModifier) {
            isTypeImport = true;
            j += 1;
          }
        } else if (first.type === 'ident' && first.value === 'defer') {
          if (tokens[j + 1]?.type === 'punct' && tokens[j + 1]?.value === '*') j += 1;
        }

        const syms = new Set<string>();
        let nsAlias: string | null = null;
        let cur = tokens[j];
        if (!cur) continue;

        if (cur.type === 'punct' && cur.value === '*') {
          if (tokens[j + 1]?.type === 'ident' && tokens[j + 1]?.value === 'as' && tokens[j + 2]?.type === 'ident') {
            nsAlias = tokens[j + 2]!.value;
            j += 3;
          } else {
            continue;
          }
        } else if (cur.type === 'punct' && cur.value === '{') {
          const closeBrace = skipBalancedTokens(tokens, j, '{', '}');
          if (closeBrace === -1) continue;
          for (const item of parseExportListItems(tokens, j, closeBrace, isTypeImport)) {
            syms.add(item.local);
          }
          j = closeBrace + 1;
        } else if (cur.type === 'ident') {
          syms.add('default');
          j += 1;
          if (tokens[j]?.type === 'punct' && tokens[j]?.value === ',') {
            j += 1;
            cur = tokens[j];
            if (cur?.type === 'punct' && cur.value === '*') {
              if (
                tokens[j + 1]?.type === 'ident' &&
                tokens[j + 1]?.value === 'as' &&
                tokens[j + 2]?.type === 'ident'
              ) {
                nsAlias = tokens[j + 2]!.value;
                j += 3;
              } else {
                continue;
              }
            } else if (cur?.type === 'punct' && cur.value === '{') {
              const closeBrace = skipBalancedTokens(tokens, j, '{', '}');
              if (closeBrace === -1) continue;
              for (const item of parseExportListItems(tokens, j, closeBrace, isTypeImport)) {
                syms.add(item.local);
              }
              j = closeBrace + 1;
            } else {
              continue;
            }
          }
        } else {
          continue;
        }

        if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'from' && tokens[j + 1]?.type === 'string') {
          const target = resolveModuleSpecifier(file, tokens[j + 1]!.value, workspaceExports);
          if (target) {
            if (nsAlias) {
              const referencedProps = collectNamespaceMemberAccesses(tokens, nsAlias);
              if (isTypeImport) {
                // `import type * as NS` MUST NOT blindly traverse `export type { ... } from './dead.ts'`
                for (const prop of referencedProps) syms.add(prop);
                directImports.push({ target, symbols: syms });
              } else {
                // Value namespace import activates value exports (`*`) + any explicitly referenced namespace members
                directImports.push({ target, symbols: '*' });
                if (syms.size > 0) directImports.push({ target, symbols: syms });
                if (referencedProps.size > 0) {
                  directImports.push({ target, symbols: referencedProps, onlyIfDefined: true });
                }
              }
            } else {
              directImports.push({ target, symbols: syms });
            }
          }
          i = j + 1;
        }
      }
    }

    const node: SelectiveModuleGraphNode = {
      directImports,
      namedReexports,
      starReexports,
      hasExternalStarReexport,
      localExports,
    };
    nodeCache.set(file, node);
    return node;
  };

  const definesOrReexportsSymbol = (
    file: string,
    sym: string,
    seen = new Set<string>(),
  ): boolean => {
    if (seen.has(file)) return false;
    seen.add(file);
    const node = parseNode(file);
    if (node.localExports.has(sym) || node.namedReexports.has(sym)) return true;
    for (const star of node.starReexports) {
      if (definesOrReexportsSymbol(star.target, sym, seen)) return true;
    }
    return false;
  };

  const hasTransitiveExternalStar = (
    file: string,
    seen = new Set<string>(),
  ): boolean => {
    if (seen.has(file)) return false;
    seen.add(file);
    const node = parseNode(file);
    if (node.hasExternalStarReexport) return true;
    for (const star of node.starReexports) {
      if (hasTransitiveExternalStar(star.target, seen)) return true;
    }
    return false;
  };

  const activeFiles = new Set<string>();
  const requestedSymbols = new Map<string, Set<string>>();
  const work: Array<
    { kind: 'file'; file: string } | { kind: 'symbol'; file: string; symbol: string; requestedBy: string }
  > = [];

  const activateFile = (rawFile: string) => {
    const file = path.resolve(rawFile);
    if (!activeFiles.has(file)) {
      activeFiles.add(file);
      work.push({ kind: 'file', file });
    }
  };

  const requestSymbol = (rawFile: string, symbol: string, requestedBy: string) => {
    const file = path.resolve(rawFile);
    activateFile(file);
    let set = requestedSymbols.get(file);
    if (!set) {
      set = new Set<string>();
      requestedSymbols.set(file, set);
    }
    if (symbol === '*') {
      if (set.has('*')) return;
      set.add('*');
      work.push({ kind: 'symbol', file, symbol: '*', requestedBy });
      return;
    }
    if (set.has(symbol)) return;
    set.add(symbol);
    work.push({ kind: 'symbol', file, symbol, requestedBy });
  };

  for (const ep of entrypoints) {
    activateFile(ep);
  }

  while (work.length > 0) {
    const item = work.shift()!;
    const node = parseNode(item.file);

    if (item.kind === 'file') {
      for (const imp of node.directImports) {
        activateFile(imp.target);
        if (imp.symbols === '*') {
          requestSymbol(imp.target, '*', item.file);
        } else {
          for (const sym of imp.symbols) {
            if (imp.onlyIfDefined && !definesOrReexportsSymbol(imp.target, sym)) continue;
            requestSymbol(imp.target, sym, item.file);
          }
        }
      }
    } else {
      const { symbol, requestedBy } = item;
      if (symbol === '*') {
        // Runtime namespace / dynamic `import()` only activates non-type-only re-exports
        for (const [, re] of node.namedReexports) {
          if (re.isTypeOnly) continue;
          requestSymbol(re.target, re.importedName, item.file);
        }
        for (const star of node.starReexports) {
          if (star.isTypeOnly) continue;
          requestSymbol(star.target, '*', item.file);
        }
      } else {
        const named = node.namedReexports.get(symbol);
        if (named) {
          requestSymbol(named.target, named.importedName, item.file);
        } else if (!node.localExports.has(symbol)) {
          let matchedStar = false;
          for (const star of node.starReexports) {
            if (definesOrReexportsSymbol(star.target, symbol)) {
              requestSymbol(star.target, symbol, item.file);
              matchedStar = true;
            }
          }
          if (!matchedStar && !hasTransitiveExternalStar(item.file)) {
            assert.fail(
              `Rule (e) selective barrel reachability could not resolve requested symbol "${symbol}" ` +
                `in ${relPath(item.file)} (requested by ${relPath(requestedBy)}). ` +
                `Either the import is broken or parseNode() missed an export syntax form.`,
            );
          }
        }
      }
    }
  }

  return activeFiles;
}

// Allow only public Gemini hostname classification in CLI and runner, aligned with
// `packages/platform/src/desktop-contracts/onboarding-probe.ts`. Still forbids URLs, HTTP/SSE calls,
// private endpoints, or any other `googleapis.com` usage anywhere in `packages/*/src/`.
const ALLOWED_PUBLIC_GEMINI_HOST_CLASSIFIER_FILES = new Set([
  'packages/cli/src/doctor-setup.ts',
  'packages/runner/src/provider-keys-resolver.ts',
]);
const ALLOWED_PUBLIC_GEMINI_HOST_CLASSIFIER_LINE_RE =
  /^\s*if\s*\(\s*host\s*===\s*['"]generativelanguage\.googleapis\.com['"]\s*\)\s*\{\s*$/;
const OFFICIAL_PROVIDER_HOST_RULES = new Set([
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
]);

function isAllowedPublicGeminiHostClassifierLine(relFile: string, lineText: string): boolean {
  return (
    (ALLOWED_PUBLIC_GEMINI_HOST_CLASSIFIER_FILES.has(relFile) &&
      ALLOWED_PUBLIC_GEMINI_HOST_CLASSIFIER_LINE_RE.test(lineText)) ||
    (relFile === 'packages/runner/src/pi-core/request-compression.ts' &&
      lineText.trim() === "return api === 'google-generative-ai' && url.host === 'generativelanguage.googleapis.com'") ||
    (relFile === 'packages/gateway/src/routes/onboarding.ts' &&
      /^\s*const\s+PUBLIC_GEMINI_API_HOST\s*=\s*['"]generativelanguage\.googleapis\.com['"];\s*$/.test(lineText))
  );
}

function isAllowedDesktopContractHostClassifier(relFile: string, ruleName: string, snippet: string): boolean {
  if (!OFFICIAL_PROVIDER_HOST_RULES.has(ruleName)) return false;
  // Pure browser-safe hostname classification in shared onboarding contracts (zero HTTP/SSE requests).
  if (relFile === 'packages/platform/src/desktop-contracts/onboarding-probe.ts') return true;
  if (
    relFile === 'packages/platform/src/desktop-contracts/workspace-path.ts' &&
    ruleName === 'api.openai.com' &&
    snippet.includes('https://api.openai.com/v1')
  ) {
    return true;
  }
  return false;
}

describe('Architecture mechanical ratchets', () => {
  it('(a) forbids hand-written LLM HTTP/SSE protocol endpoints in packages/*/src/', () => {
    const srcFiles = listAllPackageSrcFiles();
    const rules: Array<{ name: string; pattern: RegExp }> = [
      { name: 'api.anthropic.com', pattern: /api\.anthropic\.com/ },
      { name: 'api.openai.com', pattern: /api\.openai\.com/ },
      {
        name: 'generativelanguage.googleapis.com',
        pattern: /generativelanguage\.googleapis\.com/,
      },
      // Exclude Feishu IM Open API (`/im/v1/messages`) so only raw Anthropic `/v1/messages` is caught
      { name: '/v1/messages', pattern: /(?<!\/im)\/v1\/messages\b/ },
      { name: '/chat/completions', pattern: /\/chat\/completions\b/ },
      { name: 'streamGenerateContent', pattern: /\bstreamGenerateContent\b/ },
    ];

    const violations = scanFiles(srcFiles, rules).filter(
      (v) =>
        !(
          (v.rule === 'generativelanguage.googleapis.com' &&
            isAllowedPublicGeminiHostClassifierLine(v.file, v.snippet)) ||
          isAllowedDesktopContractHostClassifier(v.file, v.rule, v.snippet) ||
          // Exact checks on the URL supplied by pi-ai's fetch hook, never request construction.
          (v.file === 'packages/runner/src/pi-core/request-compression.ts' && (
            v.snippet === "return url.host === 'api.anthropic.com' && url.pathname === '/v1/messages';" ||
            v.snippet === String.raw`&& /^\/v1beta\/models\/[\w.-]+:(?:streamGenerateContent|generateContent)$/.test(url.pathname);`
          )) ||
          // Exact path allowlist on incoming bundled Pi SDK requests. The proxy
          // forwards the original body and never builds a model request.
          (v.file === 'packages/runner/src/controlled-provider-proxy.ts' && (
            v.snippet === "case 'anthropic-messages': return '/v1/messages';" ||
            v.snippet === "case 'openai-completions': return '/chat/completions';" ||
            v.snippet === "case 'google-generative-ai': return '/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse';"
          )) ||
          // Allow only onboarding 1-token connectivity probe path construction in onboarding.ts
          // (preserves SSRF preflight + redirect:'manual' + fetchImpl injection; never used for runtime LLM turns).
          (v.file === 'packages/gateway/src/routes/onboarding.ts' && (
            v.snippet === "? (base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`)" ||
            v.snippet === ': `${base}/chat/completions`;'
          ))
        ),
    );
    assert.equal(
      violations.length,
      0,
      `Found raw LLM HTTP/SSE endpoints in packages/*/src/ (must use @earendil-works/pi-ai):\n${formatViolations(violations)}`,
    );
  });

  it('(b) forbids hardcoded private IDs and host-specific paths in packages/*/src/', () => {
    const srcFiles = listAllPackageSrcFiles();
    const rules: Array<{ name: string; pattern: RegExp }> = [
      { name: 'private actor ID', pattern: new RegExp('\\bagent' + '2145350\\b') },
      { name: '/etc/leaf', pattern: /\/etc\/leaf(?:\/|\b)/ },
      { name: '/opt/piplus', pattern: /\/opt\/piplus(?:\/|\b)/ },
      { name: '/opt/leaf/releases', pattern: /\/opt\/leaf\/releases(?:\/|\b)/ },
      { name: 'agy-cli/gemini-4-neon', pattern: /agy-cli\/gemini-4-neon/ },
    ];

    const violations = scanFiles(srcFiles, rules);
    assert.equal(
      violations.length,
      0,
      `Found hardcoded private IDs/paths in packages/*/src/ (must come from env/config):\n${formatViolations(violations)}`,
    );
  });

  it('(c) forbids zero-import orphan packages in packages/', () => {
    const packages = listPackageDirs();
    const scanRoots = ['packages', 'scripts', 'test'].map((d) =>
      path.join(REPO_ROOT, d),
    );
    const allRepoCodeFiles = scanRoots.flatMap((root) => walkCodeFiles(root));

    const orphans: string[] = [];
    for (const pkg of packages) {
      if (KNOWN_RUNTIME_PACKAGES.has(pkg)) continue;

      const pkgDir = path.join(PACKAGES_DIR, pkg);
      const importPattern = new RegExp(
        `(?:from\\s+['"][^'"]*(?:packages\\/${pkg}\\/|\\.\\.\\/${pkg}\\/)|import\\s*\\(\\s*['"][^'"]*(?:packages\\/${pkg}\\/|\\.\\.\\/${pkg}\\/))`,
      );

      let importedExternally = false;
      for (const file of allRepoCodeFiles) {
        if (file.startsWith(`${pkgDir}${path.sep}`)) continue;
        const content = readFileUtf8(file);
        if (importPattern.test(content)) {
          importedExternally = true;
          break;
        }
      }

      if (!importedExternally) {
        orphans.push(pkg);
      }
    }

    assert.deepEqual(
      orphans,
      [],
      `Found zero-import orphan packages in packages/: ${orphans.join(', ')}`,
    );
  });

  it('(d) enforces pure non-blocking 800-LOC soft cohesion watermark with [ARCH-COHESION-HINT] (no hard cap, no exemptions JSON)', () => {
    const legacyManifestPath = path.join(REPO_ROOT, 'scripts', 'arch-long-file-exemptions.json');
    assert.equal(
      fs.existsSync(legacyManifestPath),
      false,
      'scripts/arch-long-file-exemptions.json must be removed under Option C de-mechanization',
    );

    // Self-test: <= 800 LOC emits 0 hints; > 800 LOC (including 950 and 1500 LOC) emits [ARCH-COHESION-HINT] and passes.
    const selfTestWarnings: string[] = [];
    const selfTestRes = evaluateLongFileRatchet(
      [
        { relPath: 'packages/kernel/src/at-watermark.ts', loc: SOFT_WATERMARK_LOC },
        { relPath: 'packages/kernel/src/cohesive-950.ts', loc: 950 },
        { relPath: 'packages/kernel/src/cohesive-1500.ts', loc: 1500 },
      ],
      { warn: (msg: string) => selfTestWarnings.push(msg) },
    );
    assert.equal(selfTestRes.ok, true);
    assert.equal(selfTestRes.violations.length, 0);
    assert.equal(selfTestRes.hints.length, 2);
    assert.equal(selfTestWarnings.length, 2);
    assert.ok(selfTestWarnings[0]?.includes('[ARCH-COHESION-HINT] packages/kernel/src/cohesive-950.ts (950 LOC'));
    assert.ok(selfTestWarnings[1]?.includes('[ARCH-COHESION-HINT] packages/kernel/src/cohesive-1500.ts (1500 LOC'));

    const srcFiles = [
      ...listAllPackageSrcFiles().filter((f) => f.endsWith('.ts')),
      ...listAllAppSrcFiles(),
    ];
    const fileInputs = srcFiles.map((file) => {
      const content = readFileUtf8(file);
      return {
        relPath: relPath(file),
        content,
        loc: countLinesOfCode(content),
      };
    });

    const result = evaluateLongFileRatchet(fileInputs);
    assert.equal(result.ok, true);
    assert.equal(result.violations.length, 0);
  });

  it('(e) forbids production-unreferenced orphan modules in packages/*/src/**/*.ts (anti-Goodhart selective barrel tracing)', () => {
    const entrypoints = collectProductionEntrypoints();
    assert.ok(entrypoints.length > 0, 'Expected at least one production entrypoint');

    const entrypointSet = new Set(entrypoints);
    for (const pureBarrelRel of PURE_LIBRARY_BARRELS) {
      assert.equal(
        entrypointSet.has(path.resolve(REPO_ROOT, pureBarrelRel)),
        false,
        `Pure library barrel "${pureBarrelRel}" must NOT have pseudo-entrypoint privilege in collectProductionEntrypoints()`,
      );
    }

    // Mechanical self-test: prove pure library barrels, `export *`, and daemon `index.ts` re-exports
    // never shield dead modules with zero production callers.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ratchet-e-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'lib'), { recursive: true });
      const entryFile = path.join(tmpDir, 'daemon-index.ts');
      const daemonDeadFile = path.join(tmpDir, 'daemon-dead.ts');
      const barrelFile = path.join(tmpDir, 'lib', 'index.ts');
      const liveSubFile = path.join(tmpDir, 'lib', 'live.ts');
      const deadSubFile = path.join(tmpDir, 'lib', 'dead.ts');
      const starLiveFile = path.join(tmpDir, 'lib', 'star-live.ts');
      const starDeadFile = path.join(tmpDir, 'lib', 'star-dead.ts');

      fs.writeFileSync(
        entryFile,
        `import { liveFn, starLiveFn } from './lib/index.ts';\n` +
          `export { daemonDeadFn } from './daemon-dead.ts';\n` +
          `void liveFn(); void starLiveFn();\n`,
      );
      fs.writeFileSync(daemonDeadFile, 'export function daemonDeadFn() { return 0; }\n');
      fs.writeFileSync(
        barrelFile,
        `export { liveFn } from './live.ts';\n` +
          `export { deadFn } from './dead.ts';\n` +
          `export * from './star-live.ts';\n` +
          `export * from './star-dead.ts';\n`,
      );
      fs.writeFileSync(liveSubFile, 'export function liveFn() { return 1; }\n');
      fs.writeFileSync(deadSubFile, 'export function deadFn() { return 2; }\n');
      fs.writeFileSync(starLiveFile, 'export function starLiveFn() { return 3; }\n');
      fs.writeFileSync(starDeadFile, 'export function starDeadFn() { return 4; }\n');

      const syntheticReachable = collectReachableModules([entryFile], new Map());
      assert.equal(syntheticReachable.has(path.resolve(liveSubFile)), true);
      assert.equal(syntheticReachable.has(path.resolve(starLiveFile)), true);
      assert.equal(
        syntheticReachable.has(path.resolve(deadSubFile)),
        false,
        'Unused named barrel re-export must NOT shield dead module',
      );
      assert.equal(
        syntheticReachable.has(path.resolve(starDeadFile)),
        false,
        'Unused export * barrel re-export must NOT shield dead module',
      );
      assert.equal(
        syntheticReachable.has(path.resolve(daemonDeadFile)),
        false,
        'Unused re-export inside a daemon root index.ts must NOT shield dead module',
      );

      // Additional anti-bypass self-tests:
      //  1) `export abstract class`, `export const enum`, `export declare`, `export namespace`,
      //     and multi-declarator `export const a = 1, b = 2, { c, d: e } = obj, [f] = arr`
      //     must resolve directly without activating dead sibling `export *` targets.
      //  2) `import type * as NS` must NOT blindly traverse `export type { ... } from './dead.ts'`.
      //  3) Unresolved requested symbol must fail loudly instead of broadcasting to sibling `export *`.
      const richDir = path.join(tmpDir, 'rich');
      fs.mkdirSync(richDir, { recursive: true });
      const richEntry = path.join(richDir, 'entry.ts');
      const richBarrel = path.join(richDir, 'barrel.ts');
      const richLive = path.join(richDir, 'live.ts');
      const richLiveType = path.join(richDir, 'live-type.ts');
      const richDeadStar = path.join(richDir, 'dead-star.ts');
      const richDeadType = path.join(richDir, 'dead-type.ts');

      fs.writeFileSync(
        richLive,
        `export abstract class AbstractBase {}\n` +
          `export const enum StatusCode { Ok = 1 }\n` +
          `export declare const DECLARED_TOKEN: string;\n` +
          `export namespace NestedNs { export const v = 1; }\n` +
          `export const multiA = 1, multiB = 2, { objC, rawD: aliasedE } = { objC: 3, rawD: 4 }, [arrF] = [5];\n`,
      );
      fs.writeFileSync(richLiveType, 'export interface LiveNsType { id: string }\n');
      fs.writeFileSync(richDeadStar, 'export const deadStarExport = 999;\n');
      fs.writeFileSync(richDeadType, 'export interface DeadNsType { secret: string }\n');
      fs.writeFileSync(
        richBarrel,
        `export * from './live.ts';\n` +
          `export * from './dead-star.ts';\n` +
          `export type { LiveNsType } from './live-type.ts';\n` +
          `export type { DeadNsType } from './dead-type.ts';\n`,
      );
      fs.writeFileSync(
        richEntry,
        `import { AbstractBase, StatusCode, DECLARED_TOKEN, NestedNs, multiB, aliasedE, arrF } from './barrel.ts';\n` +
          `import type * as NS from './barrel.ts';\n` +
          `export type Used = NS.LiveNsType;\n` +
          `void AbstractBase; void StatusCode; void DECLARED_TOKEN; void NestedNs; void multiB; void aliasedE; void arrF;\n`,
      );

      const richReachable = collectReachableModules([richEntry], new Map());
      assert.equal(richReachable.has(path.resolve(richLive)), true);
      assert.equal(richReachable.has(path.resolve(richLiveType)), true);
      assert.equal(
        richReachable.has(path.resolve(richDeadStar)),
        false,
        'Importing export abstract class / multi-declarator export const through barrel must NOT activate dead sibling export * target',
      );
      assert.equal(
        richReachable.has(path.resolve(richDeadType)),
        false,
        'import type * as NS must NOT blindly traverse unused export type { ... } from dead sibling',
      );

      const badEntry = path.join(richDir, 'bad-entry.ts');
      fs.writeFileSync(badEntry, `import { missingPhantomSymbol } from './barrel.ts';\nvoid missingPhantomSymbol;\n`);
      assert.throws(
        () => collectReachableModules([badEntry], new Map()),
        /missingPhantomSymbol/,
        'Unresolved requested symbol through barrel with export * must fail loudly naming the symbol',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Strictly shrinking (only-down) allowlist for pre-existing SDK/out-of-scope modules:
    // ZERO allowance across ALL packages (cas-http-client.ts and outbound-redaction-guard.ts are
    // both actively imported by production entrypoints in @leaf/cli, @leaf/desktop, and @leaf/node).
    const GRANDFATHERED_UNREFERENCED_MODULES = new Set<string>();

    const reachable = collectReachableModules(entrypoints);
    // Ambient declarations have no runtime import edges.
    const allSrcTsFiles = listAllPackageSrcFiles()
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
      .map((f) => path.resolve(f));

    const allOrphans = allSrcTsFiles
      .filter((file) => !reachable.has(file))
      .map((file) => relPath(file))
      .sort();

    const unexpectedOrphans = allOrphans.filter(
      (rel) => !GRANDFATHERED_UNREFERENCED_MODULES.has(rel),
    );

    assert.equal(
      unexpectedOrphans.length,
      0,
      `Found production-unreferenced orphan modules in packages/*/src/**/*.ts ` +
        `(not reachable from any real production entrypoint even through selective barrel imports):\n` +
        `${unexpectedOrphans.map((f) => `  - ${f}`).join('\n')}`,
    );
    assert.ok(
      allOrphans.length <= GRANDFATHERED_UNREFERENCED_MODULES.size,
      `Total unreferenced modules (${allOrphans.length}) exceeded only-down ceiling (${GRANDFATHERED_UNREFERENCED_MODULES.size})`,
    );
  });

  it('(f) verifies Node 24 strip-types syntax and static relative named exports across packages/*/src/**/*.ts and scripts/**/*.ts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-exports-'));
    try {
      const fixture = path.join(dir, 'patterns.ts');
      const patterns = String.raw`const trim = /\/+$/;
const repeated = /a\/*/;
const delimiters = /[/*]/;
const ratio = 4 / 2;`;
      assert.equal(stripComments(patterns), patterns);
      assert.equal(stripComments('4 / 2 // export const hidden = 1;').trim(), '4 / 2');
      fs.writeFileSync(fixture, `${patterns}
export function visible() {}
// export const lineOnly = 1;
/*
export const blockOnly = 2;
*/
`);
      const analyzer = createStaticExportAnalyzer();
      assert.equal(analyzer.hasRuntimeExport(fixture, 'visible'), true);
      assert.equal(analyzer.hasRuntimeExport(fixture, 'lineOnly'), false);
      assert.equal(analyzer.hasRuntimeExport(fixture, 'blockOnly'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const tsFiles = listAllPackageSrcAndScriptTsFiles();
    assert.ok(tsFiles.length > 0, 'Expected .ts files in packages/*/src/ or scripts/');

    const analyzer = getSharedRepoExportAnalyzer();
    const syntaxErrors: string[] = [];
    const exportErrors: string[] = [];
    const parsedFiles: string[] = [];

    for (const file of tsFiles) {
      try {
        analyzer.getStrippedSource(file);
        parsedFiles.push(file);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        syntaxErrors.push(`  - ${relPath(file)}: ${msg}`);
      }
    }

    const namedImportRe =
      /(?:^|[;\n])[ \t]*(?:import|export)\s+(?:[$\w]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"](\.\.?\/[^'"]+)['"]/gm;
    const starExportRe = /(?:^|[;\n])[ \t]*export\s+\*\s+from\s*['"](\.\.?\/[^'"]+)['"]/gm;

    for (const file of parsedFiles) {
      const stripped = analyzer.getStrippedSource(file);
      if (!stripped.includes('from')) continue;
      const clean = analyzer.getCleanStrippedSource(file);

      for (const m of clean.matchAll(starExportRe)) {
        const spec = m[1];
        const target = resolveRelativeModule(file, spec);
        if (!target) {
          exportErrors.push(`  - ${relPath(file)}: unresolved export * target "${spec}"`);
        }
      }

      for (const m of clean.matchAll(namedImportRe)) {
        const spec = m[2];
        const target = resolveRelativeModule(file, spec);
        if (!target) {
          exportErrors.push(`  - ${relPath(file)}: unresolved relative import "${spec}"`);
          continue;
        }
        for (const rawItem of m[1].split(',')) {
          const item = rawItem.trim();
          if (!item) continue;
          const tm = /^([$\w]+)(?:\s+as\s+([$\w]+))?$/.exec(item);
          if (!tm) continue;
          const importedName = tm[1];
          try {
            if (!analyzer.hasRuntimeExport(target, importedName)) {
              exportErrors.push(
                `  - ${relPath(file)}: missing export "${importedName}" in "${spec}" (${relPath(target)})`,
              );
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            syntaxErrors.push(`  - ${relPath(target)} (imported by ${relPath(file)}): ${msg}`);
          }
        }
      }
    }

    assert.equal(
      syntaxErrors.length,
      0,
      `Found Node 24 strip-types syntax errors:\n${syntaxErrors.join('\n')}`,
    );
    assert.equal(
      exportErrors.length,
      0,
      `Found unresolved relative imports or missing named exports:\n${exportErrors.join('\n')}`,
    );
  });

  it('(g) forbids runtime imports from packages/execd/src/ in packages/kernel/src/**/*.ts', () => {
    const kernelSrcFiles = walkCodeFiles(path.join(PACKAGES_DIR, 'kernel', 'src')).filter((f) =>
      f.endsWith('.ts'),
    );
    assert.ok(kernelSrcFiles.length > 0, 'Expected .ts files in packages/kernel/src/');

    const forbiddenExecdDir = path.join(PACKAGES_DIR, 'execd', 'src') + path.sep;
    const analyzer = getSharedRepoExportAnalyzer();
    const violations: string[] = [];

    for (const file of kernelSrcFiles) {
      const clean = analyzer.getCleanStrippedSource(file);
      const specifiers = new Set<string>();
      for (const pattern of [
        /\b(?:import|export)\s+(?:type\s+)?(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\}|[$\w]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[$\w]+))?)\s+from\s*['"]([^'"]+)['"]/gm,
        /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/gm,
        /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
      ]) {
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(clean)) !== null) {
          specifiers.add(match[1]!);
        }
      }
      for (const spec of specifiers) {
        const resolved = resolveRelativeModule(file, spec);
        const hitsForbiddenResolved = resolved !== null && resolved.startsWith(forbiddenExecdDir);
        const hitsForbiddenSpecifier = /(?:^|\/)execd\/src(?:\/|$)/.test(spec);
        if (hitsForbiddenResolved || hitsForbiddenSpecifier) {
          violations.push(
            `  - ${relPath(file)}: runtime import "${spec}"${resolved ? ` -> ${relPath(resolved)}` : ''}`,
          );
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found forbidden runtime imports from packages/execd/src/ in packages/kernel/src/:\n${violations.join('\n')}`,
    );
  });

  it('(j) forbids direct SQLite access (node:sqlite, DatabaseSync, openKernelDb, openReadOnlyDb) in packages/execd/src/**/*.ts', () => {
    const execdSrcFiles = walkCodeFiles(path.join(PACKAGES_DIR, 'execd', 'src')).filter((f) =>
      f.endsWith('.ts'),
    );
    assert.ok(execdSrcFiles.length > 0, 'Expected .ts files in packages/execd/src/');

    const violations: string[] = [];
    for (const file of execdSrcFiles) {
      const content = readFileUtf8(file);
      if (/\bnode:sqlite\b|\bDatabaseSync\b|\bopenKernelDb\b|\bopenReadOnlyDb\b|kernel\/src\/store\/db\b/.test(content)) {
        violations.push(`  - ${relPath(file)}`);
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found forbidden direct SQLite access in packages/execd/src/ (use Kernel RPC instead):\n${violations.join('\n')}`,
    );
  });

  it('(h) emits non-blocking soft watermark hint for Gateway total LOC across packages/gateway/src/**/*.ts', () => {
    // Mechanical LOC caps are non-blocking soft cohesion hints
    // rather than hard build blockers; real subtraction is tracked via periodic architectural cleanups.
    const GATEWAY_TOTAL_SOFT_WATERMARK_LOC = 16_600;

    const gatewaySrcFiles = walkCodeFiles(path.join(PACKAGES_DIR, 'gateway', 'src')).filter((f) =>
      f.endsWith('.ts'),
    );
    assert.ok(gatewaySrcFiles.length > 0, 'Expected .ts files in packages/gateway/src/');

    let totalLoc = 0;
    for (const file of gatewaySrcFiles) {
      const content = readFileUtf8(file);
      const loc =
        content.length === 0 ? 0 : content.replace(/\r?\n$/, '').split(/\r?\n/).length;
      totalLoc += loc;
    }

    if (totalLoc > GATEWAY_TOTAL_SOFT_WATERMARK_LOC) {
      console.warn(
        `[ARCH-COHESION-HINT] packages/gateway/src/**/*.ts total ${totalLoc} LOC across ${gatewaySrcFiles.length} files ` +
          `(> ${GATEWAY_TOTAL_SOFT_WATERMARK_LOC} soft watermark): prioritize Gateway subtraction rather than horizontal splitting`,
      );
    }
  });

  it('(i) enforces single-writer RW SQLite allowlist across packages/*/src/**/*.ts', () => {
    // Only these modules may open arbitrary read-write SQLite databases.
    const RW_SQLITE_ALLOWLIST = new Set([
      'packages/kernel/src/store/db.ts',
      'packages/kernel/src/store/wal-checkpointer.ts',
      'packages/gateway/src/adapters/im-state-store.ts',
      'packages/store/src/node-turn-results-rw.ts',
    ]);

    const extractBalancedParenContent = (source: string, openParenIdx: number): string => {
      let depth = 0;
      let i = openParenIdx;
      const n = source.length;
      while (i < n) {
        const ch = source[i];
        if (ch === "'" || ch === '"' || ch === '`') {
          const quote = ch;
          i += 1;
          while (i < n) {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            if (source[i] === quote) {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            return source.slice(openParenIdx + 1, i);
          }
        }
        i += 1;
      }
      return source.slice(openParenIdx + 1);
    };

    const srcFiles = listAllPackageSrcFiles().filter((f) => f.endsWith('.ts'));
    const violations: Violation[] = [];
    const dbCtorRe = /\bnew\s+(?:[$\w]+\.)*DatabaseSync\s*\(/g;

    for (const file of srcFiles) {
      const rel = relPath(file);
      if (RW_SQLITE_ALLOWLIST.has(rel)) continue;

      const content = readFileUtf8(file);
      if (!content.includes('DatabaseSync')) continue;
      const clean = getFileCommentStripped(file, content);
      let match: RegExpExecArray | null;
      dbCtorRe.lastIndex = 0;
      while ((match = dbCtorRe.exec(clean)) !== null) {
        const openParenIdx = match.index + match[0].length - 1;
        const argsText = extractBalancedParenContent(clean, openParenIdx);
        // The paired CLI and sidecar use SQLite transactions on empty files
        // for crash-released OS locks. Keep state.db and all other paths covered.
        if (rel === 'packages/cli/src/node-daemon.ts' &&
            (argsText.trim() === "prefix + '.cli.lock'" || argsText.trim() === "prefix + '.wss.lock'")) continue;
        if (!/\breadOnly\s*:\s*true\b/.test(argsText)) {
          const line = clean.slice(0, match.index).split('\n').length;
          const snippet = clean
            .slice(match.index, openParenIdx + Math.min(argsText.length + 2, 120))
            .replace(/\s+/g, ' ')
            .trim();
          violations.push({
            file: rel,
            line,
            rule: 'rw-sqlite-allowlist',
            snippet,
          });
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found read-write new DatabaseSync(...) calls without { readOnly: true } outside single-writer allowlist:\n${formatViolations(violations)}`,
    );
  });

  it('(k) enforces channel-agnostic Gateway core (zero case-insensitive feishu or dingtalk occurrences in packages/gateway/src/)', () => {
    const gatewaySrcFiles = walkCodeFiles(path.join(PACKAGES_DIR, 'gateway', 'src')).filter((f) =>
      f.endsWith('.ts'),
    );
    const analyzer = getSharedRepoExportAnalyzer();
    const violations: string[] = [];

    for (const file of gatewaySrcFiles) {
      const rel = relPath(file);
      const raw = readFileUtf8(file);
      if (/feishu|dingtalk/i.test(raw)) {
        const lines = raw.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (/feishu|dingtalk/i.test(lines[i]!)) {
            violations.push(`  - ${rel}:${i + 1}: forbidden vendor channel reference: ${lines[i]!.trim().slice(0, 120)}`);
          }
        }
      }
      if (/open\.larksuite\.com|\bLARKSUITE_CLI_/i.test(raw)) {
        violations.push(`  - ${rel}: forbidden Lark vendor URL/env coupling`);
      }
      if (/adapter-(?:feishu|dingtalk)/i.test(raw)) {
        const stripped = analyzer.getStrippedSource(file);
        const specs = new Set([
          ...extractModuleSpecifiers(raw),
          ...extractModuleSpecifiers(stripped),
        ]);
        for (const spec of specs) {
          if (/(?:^|\/)adapter-(?:feishu|dingtalk)(?:\/|$)/i.test(spec)) {
            violations.push(`  - ${rel}: forbidden import from channel adapter ("${spec}")`);
          }
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found vendor channel coupling leaking into Gateway core:\n${violations.join('\n')}`,
    );
  });

  it('(l) enforces cross-platform test hygiene in test/harness-conformance/**/*.ts and packages/harness/test/**/*.ts', () => {
    const harnessTestFiles: string[] = [];
    for (const dir of [
      path.join(REPO_ROOT, 'test', 'harness-conformance'),
      path.join(PACKAGES_DIR, 'harness', 'test'),
    ]) {
      walkCodeFiles(dir, harnessTestFiles);
    }
    const tsFiles = harnessTestFiles.filter((f) => f.endsWith('.ts')).sort();
    assert.ok(tsFiles.length > 0, 'Expected .ts test files in test/harness-conformance/ or packages/harness/test/');

    const SHEBANG_AND_CHMOD_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
      { name: 'posix-shebang-env', pattern: /#!\/usr\/bin\/env\b/ },
      { name: 'posix-shebang-sh', pattern: /#!\/bin\/(?:ba)?sh\b/ },
      {
        name: 'chmodSync-exec-bits',
        pattern: /\bchmodSync\s*\([^)]*(?:0o?[0-7]*[1357][0-7]{0,2}\b|\b493\b|0x1ed\b|\bS_IX(?:USR|GRP|OTH)\b)/,
      },
    ];
    const SKIP_CALL_RE = /\.\s*skip\s*\(/;
    const SKIP_ANNOTATION_RE = /\[(?:CAPABILITY_SKIP|PLATFORM_ONLY)\]/;

    const violations: Violation[] = [];
    for (const file of tsFiles) {
      const raw = readFileUtf8(file);
      const mayHit =
        raw.includes('#!') ||
        raw.includes('chmodSync') ||
        raw.includes('skip');
      if (!mayHit) continue;
      const rawLines = raw.split(/\r?\n/);
      const cleanLines = getFileCommentStripped(file, raw).split(/\r?\n/);

      for (let i = 0; i < cleanLines.length; i += 1) {
        const cleanLine = cleanLines[i];
        for (const rule of SHEBANG_AND_CHMOD_RULES) {
          if (rule.pattern.test(cleanLine)) {
            violations.push({
              file: relPath(file),
              line: i + 1,
              rule: rule.name,
              snippet: (rawLines[i] ?? cleanLine).trim().slice(0, 140),
            });
          }
        }
        if (SKIP_CALL_RE.test(cleanLine)) {
          const contextWindow = rawLines
            .slice(Math.max(0, i - 2), Math.min(rawLines.length, i + 3))
            .join('\n');
          if (!SKIP_ANNOTATION_RE.test(contextWindow)) {
            violations.push({
              file: relPath(file),
              line: i + 1,
              rule: 'bare-skip-without-annotation',
              snippet: (rawLines[i] ?? cleanLine).trim().slice(0, 140),
            });
          }
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found cross-platform test hygiene violations (forbids POSIX shebangs, chmodSync exec bits, and bare .skip() without [CAPABILITY_SKIP]/[PLATFORM_ONLY]):\n${formatViolations(violations)}`,
    );

    // Mechanical ratchet: forbid silent bare `if (...process.platform/getuid...) return;` bypasses
    // (which report 0-assertion PASS to TAP instead of explicit `t.skip(...)`) across every package/app
    // test file as well as the root test suite.
    const PLATFORM_OR_UID_RE = /\bprocess\s*\.\s*(?:platform|getuid)\b/;
    const findSilentPlatformEarlyReturns = (source: string, tokensOverride?: readonly Token[]): string[] => {
      if (!PLATFORM_OR_UID_RE.test(source)) return [];
      const tokens = tokensOverride ?? tokenizeSource(source);
      const hits: string[] = [];

      const hasPlatformOrUidCheck = (start: number, end: number): boolean => {
        for (let k = start; k + 2 < end; k += 1) {
          if (
            tokens[k]?.type === 'ident' &&
            tokens[k]?.value === 'process' &&
            tokens[k + 1]?.type === 'punct' &&
            tokens[k + 1]?.value === '.' &&
            tokens[k + 2]?.type === 'ident' &&
            (tokens[k + 2]?.value === 'platform' || tokens[k + 2]?.value === 'getuid')
          ) {
            return true;
          }
        }
        return false;
      };

      const isBareReturnAt = (idx: number, limit: number): boolean => {
        if (tokens[idx]?.type !== 'ident' || tokens[idx]?.value !== 'return') return false;
        const next = tokens[idx + 1];
        if (!next || idx + 1 >= limit) return true;
        if (next.type === 'punct' && (next.value === ';' || next.value === '}')) return true;
        return next.hasLineBreakBefore;
      };

      for (let i = 0; i < tokens.length; i += 1) {
        if (
          tokens[i]?.type !== 'ident' ||
          tokens[i]?.value !== 'if' ||
          tokens[i + 1]?.type !== 'punct' ||
          tokens[i + 1]?.value !== '('
        ) {
          continue;
        }
        const closeParen = skipBalancedTokens(tokens, i + 1, '(', ')');
        if (closeParen === -1) continue;
        if (!hasPlatformOrUidCheck(i + 2, closeParen)) continue;

        const thenStart = closeParen + 1;
        if (thenStart >= tokens.length) continue;

        if (isBareReturnAt(thenStart, tokens.length)) {
          const condPreview = tokens
            .slice(i, Math.min(tokens.length, thenStart + 2))
            .map((t) => t.value)
            .join(' ');
          hits.push(condPreview.slice(0, 140));
          continue;
        }

        if (tokens[thenStart]?.type === 'punct' && tokens[thenStart]?.value === '{') {
          const closeBrace = skipBalancedTokens(tokens, thenStart, '{', '}');
          if (closeBrace === -1) continue;
          let hasSkipCall = false;
          let hasBareReturn = false;
          let nestedDepth = 0;
          for (let k = thenStart + 1; k < closeBrace; k += 1) {
            const tok = tokens[k]!;
            if (tok.type === 'punct' && tok.value === '{') {
              nestedDepth += 1;
              continue;
            }
            if (tok.type === 'punct' && tok.value === '}') {
              nestedDepth = Math.max(0, nestedDepth - 1);
              continue;
            }
            if (
              tok.type === 'punct' &&
              tok.value === '.' &&
              tokens[k + 1]?.type === 'ident' &&
              tokens[k + 1]?.value === 'skip' &&
              tokens[k + 2]?.type === 'punct' &&
              tokens[k + 2]?.value === '('
            ) {
              hasSkipCall = true;
            }
            if (nestedDepth === 0 && isBareReturnAt(k, closeBrace)) {
              hasBareReturn = true;
            }
          }
          if (hasBareReturn && !hasSkipCall) {
            const condPreview = tokens
              .slice(i, Math.min(closeBrace + 1, closeParen + 8))
              .map((t) => t.value)
              .join(' ');
            hits.push(condPreview.slice(0, 140));
          }
        }
      }
      return hits;
    };

    // Self-tests for silent platform/uid early-return detection
    assert.equal(
      findSilentPlatformEarlyReturns("it('x', () => { if (process.platform === 'win32') return; });").length,
      1,
    );
    assert.equal(
      findSilentPlatformEarlyReturns(
        "it('x', () => { if (process.platform !== 'linux') {\n  return;\n} });",
      ).length,
      1,
    );
    assert.equal(
      findSilentPlatformEarlyReturns(
        "it('x', () => { if (typeof process.getuid === 'function' && process.getuid() === 0) return; });",
      ).length,
      1,
    );
    assert.equal(
      findSilentPlatformEarlyReturns(
        "it('x', (t) => { if (process.platform === 'win32') { t.skip('[PLATFORM_ONLY] posix only'); return; } });",
      ).length,
      0,
    );
    assert.equal(
      findSilentPlatformEarlyReturns(
        "it('x', () => { if (process.platform !== 'win32') { assert.ok(true); } });",
      ).length,
      0,
    );

    const silentReturnTargetFiles = [
      ...walkCodeFiles(path.join(REPO_ROOT, 'test')),
      ...listPackageDirs().flatMap((pkg) => walkCodeFiles(path.join(PACKAGES_DIR, pkg, 'test'))),
      ...walkCodeFiles(path.join(REPO_ROOT, 'apps')),
    ]
      .filter((f) => f.endsWith('.test.ts'))
      .sort();
    assert.ok(silentReturnTargetFiles.length > 0, 'Expected .test.ts files under test/');
    // These files are owned by parallel platform-migration work and remain outside this slice's write scope.
    // Keep the exception path-specific so new silent returns elsewhere fail closed.
    const SILENT_RETURN_FILE_ALLOWLIST = new Set([
      'packages/harness/test/agy-driver-contracts.test.ts',
      'packages/runner/test/runtime-auth-and-credentials.test.ts',
    ]);
    const silentReturnViolations: Violation[] = [];
    for (const file of silentReturnTargetFiles) {
      if (SILENT_RETURN_FILE_ALLOWLIST.has(relPath(file))) continue;
      const raw = readFileUtf8(file);
      if (!PLATFORM_OR_UID_RE.test(raw)) continue;
      for (const hit of findSilentPlatformEarlyReturns(raw, getFileTokens(file, raw))) {
        silentReturnViolations.push({
          file: relPath(file),
          line: 1,
          rule: 'silent-platform-early-return',
          snippet: hit,
        });
      }
    }
    assert.equal(
      silentReturnViolations.length,
      0,
      `Found silent platform/uid bare early-return test bypasses (use explicit t.skip('[PLATFORM_ONLY] ...') instead of bare return):\n${formatViolations(silentReturnViolations)}`,
    );
  });

  it('(m) forbids raw while-sleep/setTimeout polling loops in test/harness-conformance/**/*.ts and packages/harness/test/**/*.ts', () => {
    const harnessTestFiles: string[] = [];
    for (const dir of [
      path.join(REPO_ROOT, 'test', 'harness-conformance'),
      path.join(PACKAGES_DIR, 'harness', 'test'),
    ]) {
      walkCodeFiles(dir, harnessTestFiles);
    }
    const tsFiles = harnessTestFiles.filter((f) => f.endsWith('.ts')).sort();
    assert.ok(tsFiles.length > 0, 'Expected .ts test files in test/harness-conformance/ or packages/harness/test/');

    // Zero grandfathered polling loops across all harness tests.
    const GRANDFATHERED_POLLING_LOOPS: Readonly<Record<string, number>> = {};

    const findMatchingDelimiter = (
      source: string,
      openIdx: number,
      openCh: string,
      closeCh: string,
    ): number => {
      let depth = 0;
      let i = openIdx;
      const n = source.length;
      while (i < n) {
        const ch = source[i];
        if (ch === "'" || ch === '"' || ch === '`') {
          const quote = ch;
          i += 1;
          while (i < n) {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            if (source[i] === quote) {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        if (ch === openCh) {
          depth += 1;
        } else if (ch === closeCh) {
          depth -= 1;
          if (depth === 0) return i;
        }
        i += 1;
      }
      return -1;
    };

    const POLL_SLEEP_RE = /\b(?:setTimeout|setInterval|sleep)\s*\(/;
    const WHILE_RE = /\bwhile\s*\(/g;
    const DO_RE = /\bdo\s*\{/g;
    const violations: Violation[] = [];

    for (const file of tsFiles) {
      const rel = relPath(file);
      const raw = readFileUtf8(file);
      const clean = getFileCommentStripped(file, raw);
      const fileHits: Violation[] = [];

      let match: RegExpExecArray | null;
      WHILE_RE.lastIndex = 0;
      while ((match = WHILE_RE.exec(clean)) !== null) {
        const openParen = match.index + match[0].length - 1;
        const closeParen = findMatchingDelimiter(clean, openParen, '(', ')');
        if (closeParen === -1) continue;
        let bodyStart = closeParen + 1;
        while (bodyStart < clean.length && /\s/.test(clean[bodyStart])) bodyStart += 1;
        let body = '';
        if (clean[bodyStart] === '{') {
          const closeBrace = findMatchingDelimiter(clean, bodyStart, '{', '}');
          if (closeBrace === -1) continue;
          body = clean.slice(bodyStart + 1, closeBrace);
        } else {
          const stmtEnd = clean.indexOf(';', bodyStart);
          body = clean.slice(bodyStart, stmtEnd === -1 ? bodyStart + 200 : stmtEnd + 1);
        }
        if (POLL_SLEEP_RE.test(body)) {
          const line = clean.slice(0, match.index).split('\n').length;
          fileHits.push({
            file: rel,
            line,
            rule: 'while-polling-loop',
            snippet: clean.slice(match.index, closeParen + 1).replace(/\s+/g, ' ').trim(),
          });
        }
      }

      DO_RE.lastIndex = 0;
      while ((match = DO_RE.exec(clean)) !== null) {
        const openBrace = match.index + match[0].length - 1;
        const closeBrace = findMatchingDelimiter(clean, openBrace, '{', '}');
        if (closeBrace === -1) continue;
        const body = clean.slice(openBrace + 1, closeBrace);
        if (POLL_SLEEP_RE.test(body)) {
          const line = clean.slice(0, match.index).split('\n').length;
          fileHits.push({
            file: rel,
            line,
            rule: 'do-while-polling-loop',
            snippet: 'do { ... } while (...)',
          });
        }
      }

      const budget = GRANDFATHERED_POLLING_LOOPS[rel] ?? 0;
      if (fileHits.length > budget) {
        violations.push(...fileHits.slice(budget));
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found raw polling loops (while/do-while with setTimeout/sleep) in harness tests (use event notifications, promises, or AbortSignal instead):\n${formatViolations(violations)}`,
    );
  });

  // Split the private identifiers so these rules can also check their own source.
  const hostUser = 'pi' + 'worker';
  const coreUser = 'pi' + 'core';
  const operatorHost = 'c' + '823';
  const operatorName = 'xu' + 'hai';
  const privateIdentifiers = new RegExp([
    'work[.]' + 'noindex',
    'made' + 'MacBook', 'ci-worker-' + 'la', operatorName + '(?:1024|2048)',
    'hezi' + '8192', 'pro' + '10x', operatorHost, 'del-' + 'agy-', 'del-' + 'codex-',
    // Preserve case-sensitive substring detection below and avoid matching apiWorker.
    '(?<!a)' + hostUser, '(?<![a-z0-9])' + coreUser + '(?![a-z0-9])',
  ].join('|'), 'i');

  // Keep synthetic provider credentials out of source, including fixtures and docs.
  // Use explicit token shapes here so ordinary settings and header names remain valid.
  const credentialLiteral = new RegExp([
    /(?:[sr]k_(?:live|test)_|whsec_)[A-Za-z0-9_]{4,}/,
    /(?:xox[baprs]|xapp|xoxe)-[A-Za-z0-9_-]{8,}/,
    /https?:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/,
    /sk-(?:(?:or-v1|ant|proj|svcacct|admin|org|kimi)-[A-Za-z0-9_-]{8,}|[A-Za-z0-9]{20,})/,
    /gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat[-_][A-Za-z0-9_-]{8,}/,
    /(?:npm_|hf_|r8_)[A-Za-z0-9]{10,}|pypi-[A-Za-z0-9_-]{10,}/,
    /(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|SG\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+/,
    /-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/,
    /(?:ntn_|secret_|lin_api_)[A-Za-z0-9]{14,}|dapi[0-9a-fA-F]{16,}|SK[0-9a-fA-F]{32}/,
    /discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9_-]+|\d{6,12}:[A-Za-z0-9_-]{25,}/,
    /\b(?:[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{24,}|mfa\.[A-Za-z0-9_-]{30,})/,
    /(?:gsk_|xai-|pplx-|tvly-|LTAI|ya29\.|1\/\/|GOCSPX-|sbp_|pat-na1-|sqp_|shp[a-z]{2}_)[A-Za-z0-9_-]{16,}/,
    /https?:\/\/open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{12,}/,
    /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  ].map(pattern => pattern.source).join('|'));

  function listAuditRepoFiles(root: string, env = process.env): string[] {
    if (fs.existsSync(path.join(root, '.git'))) {
      const result = spawnSync('git', ['ls-files', '--cached', '-z'], {
        cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      const names = result.stdout.split('\0').filter(Boolean);
      assert.ok(names.length, 'Expected a nonempty Git index for the privacy check');
      return names;
    }

    // Exported source tarballs (e.g. `git archive` / GitHub Release archives) omit `.git`;
    // scan the equivalent source tree on disk while skipping dependency and build directories.
    const ARCHIVE_SKIP_DIRS = new Set([
      'node_modules',
      '.git',
      '.worktrees',
      'dist',
      'target',
      '.leaf-out',
      'coverage',
      '.turbo',
      '.vite',
      '.cache',
      '__pycache__',
    ]);
    const names: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ARCHIVE_SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else {
          if (entry.name === '.DS_Store' || entry.name.endsWith('.pyc')) continue;
          names.push(path.relative(root, full).split(path.sep).join('/'));
        }
      }
    };
    walk(root);
    names.sort();
    assert.ok(names.length, 'Expected a nonempty source tree for the privacy check');
    return names;
  }

  function trackedLeaks(root: string, env = process.env): string[] {
    const names = listAuditRepoFiles(root, env);
    const containsIdentifier = (text: string) => text.includes(hostUser) || privateIdentifiers.test(text);
    const leaks: string[] = [];
    for (const name of names) {
      const file = path.join(root, name);
      // Read every tracked file, including lockfiles and binary assets. Inspect
      // a symlink's stored target without following it outside the checkout.
      const content = fs.lstatSync(file).isSymbolicLink()
        ? fs.readlinkSync(file)
        : fs.readFileSync(file, 'latin1');
      if (containsIdentifier(name) || containsIdentifier(content)) leaks.push(name);
      const index = content.search(credentialLiteral);
      if (index !== -1) {
        // Never echo a possible secret in CI output.
        const line = content.slice(0, index).split('\n').length;
        leaks.push(`${name}:${line} contains a credential-like literal`);
      }
    }
    return leaks;
  }

  it('rejects private identifiers and credential-like literals across all tracked files', () => {
    assert.deepEqual(trackedLeaks(REPO_ROOT), []);
  });

  it('reports credential locations without revealing values and accepts split test fixtures', t => {
    const { root, env, git } = ossFixture(t);
    const file = path.join(root, 'example.md');
    const body = 'a'.repeat(36);
    const prefixes = ['sk_live_', 'rk_test_', 'whsec_', 'xoxb-', 'xapp-', 'sk-or-v1-', 'sk-ant-', 'sk-proj-',
      'sk-', 'ghp_', 'github_pat_', 'glpat-', 'npm_', 'pypi-', 'hf_', 'r8_', 'AIza', 'lin_api_', 'ntn_', 'secret_', 'dapi', 'SK'];
    for (const prefix of prefixes) {
      assert.ok(credentialLiteral.test(prefix + body), prefix);
      assert.ok(!credentialLiteral.test(`'${prefix}' + '${body}'`), prefix);
    }
    const header = '-----BEGIN ' + 'PRIVATE KEY-----';
    fs.writeFileSync(file, 'Example\n' + header);
    git('add', 'example.md');
    assert.deepEqual(trackedLeaks(root, env), ['example.md:2 contains a credential-like literal']);
    fs.writeFileSync(file, "const header = '-----BEGIN ' + 'PRIVATE KEY-----';");
    assert.deepEqual(trackedLeaks(root, env), []);
  });

  it('checks binary data and filenames and fails closed on an empty or incomplete checkout', t => {
    const { root, env, git } = ossFixture(t);
    const scan = () => trackedLeaks(root, env);
    assert.throws(scan, /nonempty Git index/);
    const name = 'del-' + 'codex-' + 'fixture.txt';
    fs.writeFileSync(path.join(root, name), '');
    fs.writeFileSync(path.join(root, 'asset.bin'), '\0' + 'made' + 'MacBook.local');
    fs.writeFileSync(path.join(root, 'example.lock'), 'apiWorker');
    git('add', '-f', name, 'asset.bin', 'example.lock');
    assert.deepEqual(scan(), ['asset.bin', name]);
    fs.writeFileSync(path.join(root, 'example.lock'), '/home/' + hostUser + '/project');
    assert.deepEqual(scan(), ['asset.bin', name, 'example.lock']);
    fs.unlinkSync(path.join(root, 'asset.bin'));
    assert.throws(scan, { code: 'ENOENT' });
  });

  it('scans source trees without .git metadata and skips node_modules in archive exports', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-oss-archive-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => trackedLeaks(root), /nonempty source tree/);
    fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'index.js'), '/home/' + hostUser + '/ignored');
    fs.writeFileSync(path.join(root, 'clean.txt'), 'ok\n');
    assert.deepEqual(trackedLeaks(root), []);
    fs.writeFileSync(path.join(root, 'leak.txt'), 'host=' + 'made' + 'MacBook.local');
    assert.deepEqual(trackedLeaks(root), ['leak.txt']);
  });

  function ossViolations(root: string, env = process.env): Violation[] {
    const BINARY_OR_LOCK_EXTS = new Set([
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.ico',
      '.icns',
      '.woff',
      '.woff2',
      '.ttf',
      '.svg',
      '.pdf',
      '.zip',
      '.gz',
      '.bin',
      '.db',
      '.webp',
      '.mp4',
      '.webm',
    ]);
    const SKIP_DIRS = new Set([
      'node_modules',
      '.git',
      'dist',
      '.worktrees',
      'target',
      'coverage',
      '.turbo',
      '.vite',
      '.cache',
      'build',
      'out',
    ]);
    const SKIP_FILES = new Set(['package-lock.json', 'Cargo.lock']);

    const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
    // A sidecar build bundles already checked sources. Force-added bundles still need scanning.
    const stagedNode = new Set([
      'apps/desktop/src-tauri/resources/runtime/node/bin/node',
      'apps/desktop/src-tauri/resources/runtime/node/node.exe',
    ]);
    const ignored = spawnSync('git', [
      'ls-files', '-z', '--others', '--ignored', '--exclude-per-directory=.gitignore',
      '--', 'apps/desktop/src-tauri/resources/sidecar/*.mjs', ...stagedNode,
    ], { cwd: root, env, encoding: 'utf8' });
    const ignoredArtifacts = new Set(ignored.status === 0 ? ignored.stdout.split('\0') : []);

    // Python embeds the local checkout path in bytecode. Keep indexed bytecode
    // even outside the source roots. Without an index, scan every candidate.
    const tracked = spawnSync('git', ['ls-files', '-z', '--cached', '--', '*.pyc'],
      { cwd: root, env, encoding: 'utf8' });
    const bytecode = new Set(tracked.status === 0 ? tracked.stdout.split('\0').filter(Boolean) : []);

    // npm's files allowlist can ship ignored files. Ask npm for the actual
    // pack list without building, running lifecycle hooks or writing a tarball.
    // pnpm and Yarn set npm_execpath to their own CLI, which has different pack flags.
    const launcher = process.env.npm_execpath;
    const npm = launcher && path.basename(launcher) === 'npm-cli.js' ? launcher : undefined;
    const pack = spawnSync(npm ? process.execPath : 'npm', [
      ...(npm ? [npm] : []), 'pack', '--dry-run', '--ignore-scripts', '--json',
    ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(pack.status, 0, pack.error?.message ?? pack.stderr);
    const [manifest] = JSON.parse(pack.stdout);
    for (const { path: name } of manifest.files) {
      ignoredArtifacts.delete(name);
      if (name.endsWith('.pyc')) bytecode.add(name);
    }

    // Probe only the header so large Node builds never get decoded as source.
    const isNodeBinary = (file: string): boolean => {
      const fd = fs.openSync(file, 'r');
      try {
        const header = Buffer.alloc(64);
        const size = fs.readSync(fd, header);
        if (size < 4 || !header.subarray(0, size).includes(0)) return false;
        // Windows PE, Linux ELF, macOS Mach-O (64-bit or universal).
        if (file.endsWith('.exe')) return header.readUInt16BE() === 0x4d5a;
        return [0x7f454c46, 0xcffaedfe, 0xcafebabe].includes(header.readUInt32BE());
      } finally {
        fs.closeSync(fd);
      }
    };

    const walkOssTextFiles = (dir: string, out: string[] = []): string[] => {
      if (!fs.existsSync(dir)) return out;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          walkOssTextFiles(path.join(dir, entry.name), out);
        } else if (entry.isFile()) {
          if (SKIP_FILES.has(entry.name)) continue;
          if (BINARY_OR_LOCK_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
          const file = path.join(dir, entry.name);
          if (entry.name.endsWith('.pyc') && (tracked.status === 0 || bytecode.has(relative(file)))) continue;
          const rel = relative(file);
          if (ignoredArtifacts.has(rel) && (!stagedNode.has(rel) || isNodeBinary(file))) continue;
          out.push(file);
        }
      }
      return out;
    };

    const ossFiles = [
      ...Array.from(bytecode, name => path.join(root, name)).filter(file => fs.existsSync(file)),
      ...['packages', 'apps', 'scripts', 'test', 'skills', 'docs', '.github']
        .flatMap((dir) => walkOssTextFiles(path.join(root, dir))),
      ...['README.md', 'Dockerfile', 'compose.yaml', '.env.example', '.dockerignore', '.gitignore', 'package.json']
        .map((p) => path.join(root, p))
        .filter((p) => fs.existsSync(p)),
    ].filter((file) => relative(file) !== 'test/ratchets/architecture-ratchets.test.ts').sort();
    assert.ok(ossFiles.some((file) => relative(file).startsWith('packages/')), 'Expected package sources');

    const OSS_BOUNDARY_RULES: ReadonlyArray<{ rule: string; re: RegExp }> = [
      {
        rule: 'vendor-ban-signature-or-ref',
        re: /\b(?:CLIProxyAPI|TOS_VIOLATION_CONTACT_SUPPORT|WORKSPACE_TOS_VIOLATION(?:_CONTACT_SUPPORT)?|LOCATION_NOT_ELIGIBLE|VALIDATION_REQUIRED)\b/i,
      },
      {
        rule: 'hardcoded-consumer-oauth-path',
        re: /antigravity-cli\/oauth_creds|oauth_creds\.json|antigravity\/credentials/i,
      },
      {
        rule: 'private-gateway-or-host-topology',
        re: /\bmagpie\b|MAGPIE_|\b3425\b/i,
      },
      { rule: 'private-worker-hostname', re: /ci-worker-[a-z0-9-]+/i },
      { rule: 'private-workspace-path', re: /\/srv\/leaf\/LeafAgent/i },
      {
        rule: 'private-host-user',
        re: new RegExp(`(?:^|[^a-z0-9]|%2f)(?:${hostUser}|${coreUser})(?=$|[^a-z0-9])`, 'i'),
      },
      {
        rule: 'private-proxy-port-or-exit-ip-wording',
        re: /\b(?:19101|19102|19103|7893)\b|protect host exit/i,
      },
      {
        rule: 'hardcoded-vendor-egress-domain',
        re: /googleapis\.com|accounts\.google\.com|googleusercontent\.com/i,
      },
      {
        rule: 'legacy-vendor-keypool-identifier',
        re: /\bdisabled_ban\b|\bLEAF_AISTUDIO_KEYS\b/,
      },
      {
        rule: 'private-operator-account-or-host-id',
        re: new RegExp(`${operatorName}|(?:^|[^a-z0-9])(?:${operatorHost}|la0[12])(?=$|[^a-z0-9])`, 'i'),
      },
      {
        rule: 'legacy-pi-plus-path-or-name',
        re: /pi-plus/i,
      },
      {
        rule: 'internal-production-history-phrase',
        re: new RegExp(
          [
            ['严厉', '纠偏'].join(''),
            ['ban', '1120'].join('-'),
            ['不因跨过 3 ', '分钟线'].join(''),
            ['优化回 ', 'Mac'].join(''),
            ['11-20 ', '被封'].join(''),
          ].join('|'),
        ),
      },
      {
        rule: 'internal-directive-note-ref',
        re: new RegExp(
          `\\b(?:${[
            ['note', '197'].join(''),
            ['note', '264'].join(''),
            ['note', '449'].join(''),
          ].join('|')})\\b`,
        ),
      },
    ];

    // Narrow non-debt exemptions for public official API hostnames, security blocklists,
    // and defensive env-scrubbing denylists (never private endpoints or operator identifiers).
    const STAGED_SKILL_CREATOR_PREFIX = 'apps/desktop/src-tauri/resources/runtime/skills/skill-creator/';
    const stagedSkillCreatorMatchesSourceCache = new Map<string, boolean>();
    const isByteIdenticalStagedSkillCreatorFile = (rel: string): boolean => {
      if (!rel.startsWith(STAGED_SKILL_CREATOR_PREFIX)) return false;
      const cached = stagedSkillCreatorMatchesSourceCache.get(rel);
      if (cached !== undefined) return cached;
      const subPath = rel.slice(STAGED_SKILL_CREATOR_PREFIX.length);
      if (!subPath || subPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
        stagedSkillCreatorMatchesSourceCache.set(rel, false);
        return false;
      }
      const stagedAbs = path.join(root, ...rel.split('/'));
      const sourceAbs = path.join(root, 'skills', 'skill-creator', ...subPath.split('/'));
      let matches = false;
      try {
        const stagedSt = fs.lstatSync(stagedAbs);
        const sourceSt = fs.lstatSync(sourceAbs);
        if (stagedSt.isFile() && sourceSt.isFile() && stagedSt.size === sourceSt.size) {
          matches = fs.readFileSync(stagedAbs).equals(fs.readFileSync(sourceAbs));
        }
      } catch {
        matches = false;
      }
      stagedSkillCreatorMatchesSourceCache.set(rel, matches);
      return matches;
    };

    const isAllowedNonDebtOssLine = (rel: string, rule: string, line: string): boolean => {
      // Test fixtures exercise vendor endpoints, credential paths and retired gateway
      // contracts. Never exempt host users, operator IDs or legacy names here.
      if (/^(?:(?:packages|apps)\/[^/]+\/test\/|test\/)/.test(rel) &&
          ['hardcoded-vendor-egress-domain', 'hardcoded-consumer-oauth-path', 'private-gateway-or-host-topology'].includes(rule)) {
        return true;
      }
      if (rule === 'private-gateway-or-host-topology' && rel.startsWith('scripts/') &&
          (line.includes('MAGPIE_') || line.includes('never reads /var/lib/magpie'))) return true;
      if (rule === 'hardcoded-vendor-egress-domain') {
        if (isAllowedPublicGeminiHostClassifierLine(rel, line)) return true;
        if (
          (rel === 'packages/platform/src/desktop-contracts/onboarding-probe.ts' ||
            rel === 'apps/console/src/data/runtime-config.ts' ||
            rel === 'apps/console/src/features/settings/onboarding/onboarding-model.ts' ||
            rel === 'apps/console/src/features/settings/ProviderKeysSection.tsx') &&
          /generativelanguage\.googleapis\.com/.test(line)
        ) {
          return true;
        }
        // Unmodified upstream Apache-2.0 skill-creator HTML templates load public Google Fonts
        // (including byte-identical desktop runtime copies staged by stage:runtime).
        if (
          (rel.startsWith('skills/skill-creator/') || isByteIdenticalStagedSkillCreatorFile(rel)) &&
          /fonts\.googleapis\.com/.test(line)
        ) {
          return true;
        }
      }
      return false;
    };

    // Existing runtime compatibility only. Stored artifact links still need identical
    // normalization in Console, Gateway and Kernel. GC and search handle old refs/caches.
    // Operator IDs have no allowance.
    const PUBLIC_SURFACE_BUDGETS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
      'packages/cli/src/local-worktree-gc.ts': { 'legacy-pi-plus-path-or-name': 1 },
      'packages/store/src/rg-search-fallback.ts': { 'legacy-pi-plus-path-or-name': 1 },
      'packages/store/src/rg-search-roots.ts': { 'legacy-pi-plus-path-or-name': 1 },
      'packages/runner/test/agy-cli-driver.test.ts': { 'private-proxy-port-or-exit-ip-wording': 6 },
      'packages/gateway/src/deliverables/paths.ts': { 'legacy-pi-plus-path-or-name': 10 },
      'packages/kernel/src/store/deliverables-sync.ts': { 'legacy-pi-plus-path-or-name': 7 },
    };
    assert.equal(
      Object.keys(PUBLIC_SURFACE_BUDGETS).some((rel) => rel.startsWith('scripts/bench/')),
      false,
      'scripts/bench/ must retain zero OSS-boundary/privacy exemptions in PUBLIC_SURFACE_BUDGETS',
    );

    const ossRulesWithFilePrecheck = OSS_BOUNDARY_RULES.map(({ rule, re }) => ({
      rule,
      re,
      fileRe: new RegExp(re.source, re.flags.includes('m') ? re.flags : `${re.flags}m`),
    }));
    const combinedOssPrecheckRe = new RegExp(
      OSS_BOUNDARY_RULES.map(({ re }) => `(?:${re.source})`).join('|'),
      'im',
    );
    const useRepoRead = path.resolve(root) === REPO_ROOT;
    const violations: Violation[] = [];
    for (const file of ossFiles) {
      const rel = relative(file);
      if (combinedOssPrecheckRe.test(rel)) {
        for (const { rule, re } of OSS_BOUNDARY_RULES) {
          if (re.test(rel)) violations.push({ file: rel, line: 1, rule, snippet: rel });
        }
      }
      const raw = useRepoRead ? readFileUtf8(file) : fs.readFileSync(file, 'utf8');
      if (!combinedOssPrecheckRe.test(raw)) continue;
      const activeRules = ossRulesWithFilePrecheck.filter(({ fileRe }) => fileRe.test(raw));
      if (activeRules.length === 0) continue;
      const lines = raw.split(/\r?\n/);
      const hitsByRule = new Map<string, Violation[]>();
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        for (const { rule, re } of activeRules) {
          if (!re.test(line)) continue;
          if (isAllowedNonDebtOssLine(rel, rule, line)) continue;
          const list = hitsByRule.get(rule) ?? [];
          list.push({
            file: rel,
            line: i + 1,
            rule,
            snippet: line.trim().slice(0, 140),
          });
          hitsByRule.set(rule, list);
        }
      }
      for (const [rule, fileHits] of hitsByRule) {
        const budget = PUBLIC_SURFACE_BUDGETS[rel]?.[rule] ?? 0;
        if (fileHits.length > budget) {
          violations.push(...fileHits.slice(budget));
        }
      }
    }

    return violations;
  }

  function ossFixture(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-oss-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    git('init', '-q');
    fs.copyFileSync(path.join(REPO_ROOT, '.gitignore'), path.join(root, '.gitignore'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'oss-fixture', version: '1.0.0', files: ['skills/'],
    }));
    return { root, env, git };
  }

  it('skips staged Node binaries but flags text at the same paths and nearby sources', (t) => {
    const { root, env, git } = ossFixture(t);
    const runtime = 'apps/desktop/src-tauri/resources/runtime';
    const unix = runtime + '/node/bin/node';
    const windows = runtime + '/node/node.exe';
    const source = runtime + '/node/loader.js';
    fs.mkdirSync(path.dirname(path.join(root, unix)), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, runtime, '.gitignore'), path.join(root, runtime, '.gitignore'));
    fs.mkdirSync(path.join(root, 'packages'));
    fs.writeFileSync(path.join(root, 'packages/example.js'), '');
    const leak = 'MAGPIE_HOST';
    fs.writeFileSync(path.join(root, unix), '\x7fELF\0' + leak);
    fs.writeFileSync(path.join(root, windows), 'MZ\0' + leak);
    fs.writeFileSync(path.join(root, source), 'export const host = "' + leak + '";');
    const hits = () => ossViolations(root, env).map(({ file, rule }) => [file, rule]);
    const rule = 'private-gateway-or-host-topology';
    assert.deepEqual(hits(), [[source, rule]]);

    fs.writeFileSync(path.join(root, unix), '#!/bin/sh\necho ' + leak);
    fs.writeFileSync(path.join(root, windows), 'MZ ' + leak);
    git('add', '-f', source);
    assert.deepEqual(hits(), [[unix, rule], [source, rule], [windows, rule]]);
  });

  it('exempts only local Python bytecode and flags tracked or packed leaks', (t) => {
    const { root, env, git } = ossFixture(t);
    const tracked = 'scripts/bench/__pycache__/tracked.pyc';
    const source = 'packages/example.py';
    const packed = 'skills/__pycache__/packed.pyc';
    for (const name of [tracked, source, packed, 'scripts/bench/__pycache__/local.pyc', 'scripts/bench/local.pyc']) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '/tmp/example-workspace/ci-worker-example/checkout/example.py');
    }
    git('check-ignore', 'scripts/bench/__pycache__/');
    git('check-ignore', 'scripts/bench/local.pyc');
    git('add', '-f', tracked, source);
    assert.deepEqual(ossViolations(root, env).map(({ file, rule }) => [file, rule]),
      [tracked, source, packed].sort().map(file => [file, 'private-worker-hostname']));
  });

  it('exempts byte-identical staged desktop skill-creator Google Fonts templates while flagging drifted copies or other staged skills', (t) => {
    const { root, env } = ossFixture(t);
    const fontHtml = '<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">\n';
    const srcTemplate = 'skills/skill-creator/eval-viewer/viewer.html';
    const stagedMatch = 'apps/desktop/src-tauri/resources/runtime/skills/skill-creator/eval-viewer/viewer.html';
    const stagedDrifted = 'apps/desktop/src-tauri/resources/runtime/skills/skill-creator/assets/drifted.html';
    const stagedOtherSkill = 'apps/desktop/src-tauri/resources/runtime/skills/issue/template.html';
    const stagedNonFont = 'apps/desktop/src-tauri/resources/runtime/skills/skill-creator/scripts/non-font.py';
    const srcNonFont = 'skills/skill-creator/scripts/non-font.py';

    fs.mkdirSync(path.join(root, 'packages'), { recursive: true });
    fs.writeFileSync(path.join(root, 'packages/example.js'), '');
    for (const [rel, body] of [
      [srcTemplate, fontHtml],
      [stagedMatch, fontHtml],
      [stagedDrifted, fontHtml],
      [stagedOtherSkill, fontHtml],
      [srcNonFont, 'URL = "https://accounts.google.com/o/oauth2/auth"\n'],
      [stagedNonFont, 'URL = "https://accounts.google.com/o/oauth2/auth"\n'],
    ] as const) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }

    const expectedHits = [
      [stagedOtherSkill, 'hardcoded-vendor-egress-domain'],
      [stagedDrifted, 'hardcoded-vendor-egress-domain'],
      [stagedNonFont, 'hardcoded-vendor-egress-domain'],
      [srcNonFont, 'hardcoded-vendor-egress-domain'],
    ];
    assert.deepEqual(ossViolations(root, env).map(({ file, rule }) => [file, rule]), expectedHits);

    // Same precision exemption must hold in tarball/source archives with no .git metadata.
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
    assert.deepEqual(ossViolations(root, env).map(({ file, rule }) => [file, rule]), expectedHits);
  });

  it('(n) enforces OSS boundary & privacy hygiene across packages/, apps/, scripts/, test/, skills/, docs/, README/CONTRIBUTING/SECURITY, and repo-wide operator IDs', () => {
    const violations = ossViolations(REPO_ROOT);
    assert.equal(
      violations.length,
      0,
      `Found forbidden OSS-boundary/privacy hardcodings in public/source surfaces (externalize to operator config/env or sanitize):\n${formatViolations(violations)}`,
    );
  });

  it('keeps private design catalogs out of every tracked file, including built-in skills', () => {
    const excludedNames = [
      ['top', 'seed'].join(''),
      ['Anti', 'Slop'].join(''),
    ];
    const tracked = listAuditRepoFiles(REPO_ROOT);
    assert.ok(tracked.some((file) => file.startsWith('skills/')), 'tracked built-in skills are required');
    const violations: string[] = [];
    for (const relative of tracked) {
      const normalized = relative.toLowerCase();
      for (const excluded of excludedNames) {
        if (normalized.includes(excluded.toLowerCase())) violations.push(`${relative} (path contains ${excluded})`);
      }
      const filePath = path.join(REPO_ROOT, relative);
      const bytes = fs.lstatSync(filePath).isSymbolicLink()
        ? Buffer.from(fs.readlinkSync(filePath), 'utf8')
        : fs.readFileSync(filePath);
      for (const excluded of excludedNames) {
        if (bytes.includes(Buffer.from(excluded, 'utf8'))) violations.push(`${relative} (content contains ${excluded})`);
      }
    }
    assert.deepEqual(violations, [], `Private design catalog traces found in tracked files:\n${violations.join('\n')}`);
  });

  it('ships root LICENSE and docs/THIRD_PARTY_NOTICES.md in npm, Docker, and Desktop bundles and blocks internal ticket/directive leaks', () => {
    for (const rel of ['LICENSE', 'docs/THIRD_PARTY_NOTICES.md']) {
      const abs = path.join(REPO_ROOT, ...rel.split('/'));
      assert.ok(fs.existsSync(abs) && fs.statSync(abs).size > 0, `Required legal file missing or empty: ${rel}`);
    }

    const rootPkg = JSON.parse(readFileUtf8(path.join(REPO_ROOT, 'package.json'))) as { files?: string[] };
    assert.ok(rootPkg.files?.includes('LICENSE'), 'package.json files must include LICENSE');
    assert.ok(
      rootPkg.files?.some((entry) => entry === 'docs/*.md' || entry === 'docs/THIRD_PARTY_NOTICES.md'),
      'package.json files must include docs/THIRD_PARTY_NOTICES.md',
    );

    const dockerfile = readFileUtf8(path.join(REPO_ROOT, 'Dockerfile'));
    assert.match(dockerfile, /^COPY\s+LICENSE\s+\/app\/LICENSE$/m, 'Dockerfile must ship /app/LICENSE');
    assert.match(
      dockerfile,
      /^COPY\s+docs\/THIRD_PARTY_NOTICES\.md\s+\/app\/(?:docs\/)?THIRD_PARTY_NOTICES\.md$/m,
      'Dockerfile must ship docs/THIRD_PARTY_NOTICES.md',
    );
    const dockerignore = readFileUtf8(path.join(REPO_ROOT, '.dockerignore'));
    assert.doesNotMatch(dockerignore, /^docs$/m, '.dockerignore must not exclude the entire docs directory without re-including THIRD_PARTY_NOTICES.md');
    assert.match(dockerignore, /^!docs\/THIRD_PARTY_NOTICES\.md$/m, '.dockerignore must allow docs/THIRD_PARTY_NOTICES.md');

    const stageScript = readFileUtf8(path.join(REPO_ROOT, 'apps', 'desktop', 'scripts', 'stage-local-runtime.mjs'));
    assert.match(stageScript, /\bREQUIRED_LEGAL_NOTICES\b/, 'stage-local-runtime.mjs must define REQUIRED_LEGAL_NOTICES');
    assert.match(stageScript, /docs\/THIRD_PARTY_NOTICES\.md/, 'stage-local-runtime.mjs must stage docs/THIRD_PARTY_NOTICES.md');
    assert.match(stageScript, /\bstageLegalNotices\s*\(/, 'stage-local-runtime.mjs must call stageLegalNotices');
    assert.match(stageScript, /\bverifyStagedLegalNotices\s*\(/, 'stage-local-runtime.mjs must verify staged legal notices');

    const directiveNoteRe = new RegExp(
      `\\b(?:${[
        ['note', '37'].join(''),
        ['note', '197'].join(''),
        ['note', '264'].join(''),
        ['note', '449'].join(''),
      ].join('|')})\\b`,
    );
    const testTitleTicketRe = /\b(?:describe|it|test|t\.test)\s*(?:\.each\s*\([^)]*\)\s*)?\(\s*(['"`])[^'"`]*\bI[1-9][0-9]{3,4}\b/;
    const nonTestTicketRe = /\bI[1-9][0-9]{3,4}\b/;
    const skipExtRe = /\.(?:png|jpe?g|webp|ico|woff2?|ttf|wasm|mp4|webm|pdf|icns|svg|lock)$/i;
    const violations: string[] = [];

    for (const rel of listAuditRepoFiles(REPO_ROOT)) {
      if (
        rel === 'test/ratchets/architecture-ratchets.test.ts' ||
        rel === 'package-lock.json' ||
        rel.endsWith('Cargo.lock') ||
        skipExtRe.test(rel)
      ) {
        continue;
      }
      const abs = path.join(REPO_ROOT, rel);
      if (fs.lstatSync(abs).isSymbolicLink()) continue;
      const raw = readFileUtf8(abs);
      const isTest = /(?:^|\/)test\/|\.test\.[tj]sx?$/.test(rel);
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (!isTest) {
          if (nonTestTicketRe.test(line)) {
            violations.push(`${rel}:${i + 1} [non-test-internal-ticket]: ${line.trim().slice(0, 120)}`);
          }
          if (directiveNoteRe.test(line)) {
            violations.push(`${rel}:${i + 1} [non-test-directive-note]: ${line.trim().slice(0, 120)}`);
          }
        } else {
          if (testTitleTicketRe.test(line)) {
            violations.push(`${rel}:${i + 1} [test-title-internal-ticket]: ${line.trim().slice(0, 120)}`);
          }
          if (
            directiveNoteRe.test(line) &&
            (/^\s*(?:\/\/|\/\*|\*)/.test(line) || /\b(?:describe|it|test|t\.test)\s*(?:\.[a-z]+)?\s*\(/.test(line))
          ) {
            violations.push(`${rel}:${i + 1} [test-comment-or-title-directive-note]: ${line.trim().slice(0, 120)}`);
          }
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Internal ticket/directive leaks found in tracked files:\n${violations.join('\n')}`,
    );
  });

  it('(o) enforces unified sensitive-path security policy convergence onto packages/platform/src/security-policy.ts', () => {
    const policyFile = path.resolve(PACKAGES_DIR, 'platform', 'src', 'security-policy.ts');
    const platformIndex = path.resolve(PACKAGES_DIR, 'platform', 'src', 'index.ts');
    assert.ok(
      fs.existsSync(policyFile),
      'Expected canonical security policy module at packages/platform/src/security-policy.ts',
    );

    const POLICY_SYMBOLS = [
      'DEFAULT_SENSITIVE_READ_PATTERNS',
      'DEFAULT_SENSITIVE_WRITE_PATTERNS',
      'isSensitiveFilePath',
      'isForbiddenUploadRootPath',
      'validateSafeUploadPath',
      'readFileSafelyForUpload',
      'globPatternToRegex',
      'UploadSecurityError',
    ] as const;
    const POLICY_SYMBOL_SET = new Set<string>(POLICY_SYMBOLS);

    const analyzer = getSharedRepoExportAnalyzer();
    for (const sym of POLICY_SYMBOLS) {
      assert.ok(
        analyzer.hasRuntimeExport(policyFile, sym),
        `packages/platform/src/security-policy.ts must export "${sym}"`,
      );
      assert.ok(
        analyzer.hasRuntimeExport(platformIndex, sym),
        `packages/platform/src/index.ts must re-export "${sym}"`,
      );
    }

    const ALLOWED_PLATFORM_TARGETS = new Set([
      policyFile,
      platformIndex,
      path.resolve(PACKAGES_DIR, 'platform', 'src', 'security-policy', 'sensitive-path-rules.ts'),
      path.resolve(PACKAGES_DIR, 'platform', 'src', 'security-policy', 'sensitive-paths.ts'),
      path.resolve(PACKAGES_DIR, 'platform', 'src', 'security-policy', 'upload-reader.ts'),
    ]);
    const CONVERGED_ENFORCEMENT_SITES = [
      'packages/adapter-feishu/src/api-media.ts',
      'packages/adapter-feishu/src/config.ts',
      'packages/gateway/src/outbound-dispatcher.ts',
      'packages/gateway/src/deliverables/paths.ts',
      'packages/execd/src/sandbox/env-sanitize.ts',
      'packages/kernel/src/store/deliverables-backfill.ts',
    ] as const;

    const DIVERGENT_POLICY_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
      { name: 'standalone-forbidden-upload-basenames', pattern: /\bFORBIDDEN_UPLOAD_BASENAMES\b/ },
      { name: 'standalone-secret-deliverable-re', pattern: /\bSECRET_DELIVERABLE_RE\b/ },
      { name: 'standalone-env-file-check', pattern: /\.(?:endsWith|startsWith|includes)\s*\(\s*['"]\.env\.?['"]\s*\)/ },
      { name: 'standalone-deny-read-array', pattern: /\bDEFAULT_DENY_READ\s*=\s*\[/ },
      { name: 'standalone-deny-write-array', pattern: /\bDEFAULT_DENY_WRITE\s*=\s*\[/ },
    ];

    const namedRuntimeImportRe =
      /(?:^|[;\n])\s*import\s+(?:[$\w]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gm;

    const violations: string[] = [];

    for (const rel of CONVERGED_ENFORCEMENT_SITES) {
      const abs = path.resolve(REPO_ROOT, rel);
      assert.ok(fs.existsSync(abs), `Expected enforcement site to exist: ${rel}`);
      const stripped = analyzer.getCleanStrippedSource(abs);

      let importsPolicySymbol = false;
      for (const m of stripped.matchAll(namedRuntimeImportRe)) {
        const spec = m[2]!;
        const resolved = resolveRelativeModule(abs, spec) ?? (
          spec.startsWith('@leaf/platform/security-policy/')
            ? path.resolve(
                PACKAGES_DIR,
                'platform',
                'src',
                'security-policy',
                `${spec.slice('@leaf/platform/security-policy/'.length)}.ts`,
              )
            : null
        );
        if (!resolved || !ALLOWED_PLATFORM_TARGETS.has(resolved)) continue;
        for (const rawItem of m[1]!.split(',')) {
          const item = rawItem.trim();
          if (!item) continue;
          const tm = /^([$\w]+)(?:\s+as\s+[$\w]+)?$/.exec(item);
          if (tm && POLICY_SYMBOL_SET.has(tm[1]!)) {
            importsPolicySymbol = true;
            break;
          }
        }
        if (importsPolicySymbol) break;
      }
      if (!importsPolicySymbol) {
        violations.push(
          `  - ${rel}: must have a named runtime import of a canonical security-policy symbol from packages/platform/src/`,
        );
      }
    }

    // Scan ALL packages/*/src/ (excluding security-policy.ts) to forbid standalone divergent deny logic
    for (const abs of listAllPackageSrcFiles()) {
      if (path.resolve(abs) === policyFile) continue;
      const raw = readFileUtf8(abs);
      if (!DIVERGENT_POLICY_RULES.some((rule) => rule.pattern.test(raw))) continue;
      const rel = relPath(abs);
      const cleanLines = getFileCommentStripped(abs, raw).split(/\r?\n/);
      for (let i = 0; i < cleanLines.length; i += 1) {
        const line = cleanLines[i]!;
        for (const rule of DIVERGENT_POLICY_RULES) {
          if (rule.pattern.test(line)) {
            violations.push(
              `  - ${rel}:${i + 1} [${rule.name}]: divergent standalone sensitive-file deny logic (${line.trim().slice(0, 120)})`,
            );
          }
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found security-policy convergence drift (all enforcement sites must consume packages/platform/src/security-policy.ts):\n${violations.join('\n')}`,
    );
  });

  it('(p) enforces declared workspace exports, @leaf/* dependency parity, and strict acyclic package DAG', () => {
    const report = validateWorkspaceDag(PACKAGES_DIR, {
      readFile: readFileUtf8,
      extractSpecifiers: (source, filePath) => getFileModuleSpecifiers(filePath, source),
    });
    assert.ok(
      report.packages.length > 0,
      'Expected at least one workspace package with a src/ directory under packages/',
    );
    assert.equal(
      report.violations.length,
      0,
      `Found workspace manifest / DAG violations across packages/*:\n${formatWorkspaceDagViolations(report.violations)}`,
    );
  });

  it('(q) enforces root vitest.config.ts .worktrees/** exclusion and verifies test walkers never scan .worktrees/', async () => {
    const vitestConfigPath = path.join(REPO_ROOT, 'vitest.config.ts');
    assert.ok(
      fs.existsSync(vitestConfigPath),
      'Expected root vitest.config.ts to exist and exclude .worktrees/**',
    );

    const loaded = (await import(pathToFileURL(vitestConfigPath).href)) as {
      default?: { test?: { exclude?: unknown } };
    };
    const excludeList = loaded.default?.test?.exclude;
    assert.ok(
      Array.isArray(excludeList),
      'Root vitest.config.ts must export default { test: { exclude: [...] } }',
    );
    for (const requiredPattern of ['.worktrees/**', '**/.worktrees/**', 'node_modules/**', 'dist/**']) {
      assert.ok(
        excludeList.includes(requiredPattern),
        `Root vitest.config.ts test.exclude must include "${requiredPattern}" (got: ${JSON.stringify(excludeList)})`,
      );
    }

    // Verify architecture walker itself skips `.worktrees/` directories at any depth
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ratchet-q-'));
    try {
      fs.mkdirSync(path.join(tmpDir, '.worktrees', 'stale-branch', 'test'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, '.worktrees', 'stale-branch', 'test', 'stale.test.ts'),
        'export const stale = true;\n',
      );
      fs.mkdirSync(path.join(tmpDir, 'pkg', '.worktrees'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'pkg', '.worktrees', 'nested.test.ts'), 'export const nested = true;\n');
      fs.writeFileSync(path.join(tmpDir, 'ok.ts'), 'export const ok = true;\n');

      const walked = walkCodeFiles(tmpDir).map((f) => path.relative(tmpDir, f).replaceAll(path.sep, '/'));
      assert.deepEqual(
        walked,
        ['ok.ts'],
        `walkCodeFiles must never descend into .worktrees/ directories (walked: ${JSON.stringify(walked)})`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Verify core test runner (`scripts/run-tests.mjs`) never scans `.worktrees/`
    const runTestsPath = path.join(REPO_ROOT, 'scripts', 'run-tests.mjs');
    assert.ok(fs.existsSync(runTestsPath), 'Expected scripts/run-tests.mjs to exist');
    const runTestsSource = fs.readFileSync(runTestsPath, 'utf8');
    assert.equal(
      /['"`][^'"`]*\.worktrees/.test(runTestsSource),
      false,
      'scripts/run-tests.mjs must not reference or scan .worktrees/ directories',
    );
    const dirsBlockMatch = /const\s+dirs\s*=\s*\[([\s\S]*?)\]/.exec(runTestsSource);
    assert.ok(dirsBlockMatch, 'Expected explicit dirs allowlist in scripts/run-tests.mjs');
    const configuredDirs = [...dirsBlockMatch[1]!.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]!);
    assert.ok(configuredDirs.length > 0, 'Expected non-empty dirs allowlist in scripts/run-tests.mjs');
    for (const d of configuredDirs) {
      assert.equal(
        d === '.' || d === '' || d.includes('.worktrees'),
        false,
        `scripts/run-tests.mjs dir entry "${d}" must not scan repo root or .worktrees/`,
      );
    }
  });

  it('(r) enforces Parnas package-barrel boundaries (forbids cross-package deep imports bypassing packages/<pkg>/src/index.ts)', () => {
    // Packages with STRICT ZERO cross-package deep-import allowance:
    const ZERO_DEEP_IMPORT_PACKAGES = new Set<string>([
      'adapter-dingtalk',
      'adapter-feishu',
      'gateway',
      'store',
      'node',
      'platform',
      'harness',
      'kernel',
    ]);

    // Strictly shrinking (only-down) per-file ceiling for legacy out-of-scope deep imports
    // (`cli`, `execd`, `runner`).
    const GRANDFATHERED_CROSS_PACKAGE_DEEP_IMPORTS: Readonly<Record<string, number>> = {
      'packages/cli/src/ctx/commands/diag.ts': 1,
      'packages/cli/src/ctx/commands/issue.ts': 1,
      'packages/cli/src/in-process-bridge.ts': 3,
      'packages/cli/src/leaf.ts': 1,
      'packages/cli/src/node-scan.ts': 1,
      'packages/execd/src/tool-executor.ts': 1,
      'packages/runner/src/boundary-client.ts': 4,
      'packages/runner/src/harness-turn-runner.ts': 1,
      'packages/runner/src/harness-turn-settlement.ts': 1,
      'packages/runner/src/host-turn-env.ts': 1,
      'packages/runner/src/local-runtime-env.ts': 1,
      'packages/runner/src/prompt-builder.ts': 1,
      'packages/runner/src/step-inbox-drain.ts': 1,
      'packages/runner/src/tools/builtin-tools.ts': 1,
      'packages/runner/src/tools/executor-bridge.ts': 2,
      'packages/runner/src/turn-retry-policy.ts': 1,
    };

    for (const allowlistedFile of Object.keys(GRANDFATHERED_CROSS_PACKAGE_DEEP_IMPORTS)) {
      const pkg = allowlistedFile.split('/')[1] ?? '';
      assert.equal(
        ZERO_DEEP_IMPORT_PACKAGES.has(pkg),
        false,
        `Package "${pkg}" has ZERO deep-import allowance and must never appear in GRANDFATHERED_CROSS_PACKAGE_DEEP_IMPORTS (${allowlistedFile})`,
      );
    }

    const packageDirs = listPackageDirs();
    const packageDirsSet = new Set(packageDirs);

    // Build the canonical public export surface directly from each package's explicit
    // `package.json#exports` map (forbidding wildcard exports and undeclared private `/src/*` paths).
    const declaredSubpathSpecs = new Set<string>();
    const declaredExportRelTargets = new Set<string>();
    for (const pkg of packageDirs) {
      declaredExportRelTargets.add(`${pkg}/src/index.ts`);
      const pkgJsonPath = path.join(PACKAGES_DIR, pkg, 'package.json');
      if (!fs.existsSync(pkgJsonPath)) continue;
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        name?: unknown;
        exports?: unknown;
      };
      const pkgName = typeof pkgJson.name === 'string' ? pkgJson.name : `@leaf/${pkg}`;
      const exportsObj =
        pkgJson.exports && typeof pkgJson.exports === 'object' && !Array.isArray(pkgJson.exports)
          ? (pkgJson.exports as Record<string, unknown>)
          : null;
      if (!exportsObj) continue;
      for (const [subpathKey, rawTarget] of Object.entries(exportsObj)) {
        assert.equal(
          subpathKey.includes('*'),
          false,
          `Wildcard package export key "${subpathKey}" in packages/${pkg}/package.json is forbidden`,
        );
        let sourceTarget: string | null = null;
        if (typeof rawTarget === 'string') {
          assert.equal(
            rawTarget.includes('*'),
            false,
            `Wildcard package export "${subpathKey}": "${rawTarget}" in packages/${pkg}/package.json is forbidden`,
          );
          sourceTarget = rawTarget;
        } else if (rawTarget && typeof rawTarget === 'object' && !Array.isArray(rawTarget)) {
          const cond = rawTarget as Record<string, unknown>;
          for (const [condKey, condVal] of Object.entries(cond)) {
            assert.equal(
              typeof condVal === 'string' && condVal.includes('*'),
              false,
              `Wildcard package export "${subpathKey}"["${condKey}"]: "${String(condVal)}" in packages/${pkg}/package.json is forbidden`,
            );
          }
          if (typeof cond['@leaf/source'] === 'string') {
            sourceTarget = cond['@leaf/source'];
            const srcMatch = /^\.\/src\/(.+)\.ts$/.exec(sourceTarget);
            if (srcMatch) {
              assert.equal(
                cond.default,
                `./dist/${srcMatch[1]}.js`,
                `Conditional export "${subpathKey}" in packages/${pkg}/package.json must pair "@leaf/source": "${sourceTarget}" with "default": "./dist/${srcMatch[1]}.js"`,
              );
            }
          } else if (typeof cond.default === 'string') {
            sourceTarget = cond.default;
          }
        }
        if (!sourceTarget) continue;
        const resolvedTarget = path.resolve(PACKAGES_DIR, pkg, sourceTarget);
        const pkgSrcRoot = path.join(PACKAGES_DIR, pkg, 'src') + path.sep;
        if (!resolvedTarget.startsWith(pkgSrcRoot)) continue;
        assert.ok(
          fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile(),
          `Declared export "${subpathKey}" -> "${sourceTarget}" in packages/${pkg}/package.json does not exist`,
        );
        const relToPkgs = path.relative(PACKAGES_DIR, resolvedTarget).replaceAll(path.sep, '/');
        declaredExportRelTargets.add(relToPkgs);
        if (subpathKey !== '.' && subpathKey.startsWith('./')) {
          declaredSubpathSpecs.add(`${pkgName}/${subpathKey.slice(2)}`);
        }
      }
    }

    // Explicitly declared browser-safe subpath exports required by browser apps (`apps/*`)
    // when a package root barrel pulls in Node.js built-ins.
    const BROWSER_APP_REQUIRED_SUBPATH_EXPORTS = new Set<string>([
      '@leaf/platform/ui-prefs',
      '@leaf/platform/model-effort',
      '@leaf/platform/onboarding-concurrency',
      '@leaf/platform/artifact-base-css',
      '@leaf/platform/artifact-bridge',
    ]);
    for (const requiredSpec of BROWSER_APP_REQUIRED_SUBPATH_EXPORTS) {
      assert.ok(
        declaredSubpathSpecs.has(requiredSpec),
        `Declared browser-safe subpath export "${requiredSpec}" must exist in package.json#exports`,
      );
    }

    const collectCrossPackageDeepImports = (
      fromFile: string,
      sourcePkg: string | null,
      sourceText: string,
      precomputedSpecifiers?: readonly string[],
    ): string[] => {
      const deepSpecs: string[] = [];
      for (const spec of precomputedSpecifiers ?? extractModuleSpecifiersFromSource(sourceText)) {
        if (spec.startsWith('@leaf/')) {
          const rest = spec.slice('@leaf/'.length);
          const slashIdx = rest.indexOf('/');
          if (slashIdx !== -1) {
            if (declaredSubpathSpecs.has(spec)) {
              continue;
            }
            const targetPkg = rest.slice(0, slashIdx);
            if (packageDirsSet.has(targetPkg) && targetPkg !== sourcePkg) {
              deepSpecs.push(
                `${spec} (must import root "@leaf/${targetPkg}", an explicitly declared package.json#exports subpath, or ".../${targetPkg}/src/index.ts")`,
              );
            }
          }
          continue;
        }
        if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
        const resolved =
          resolveRelativeModule(fromFile, spec) ?? path.resolve(path.dirname(fromFile), spec);
        if (!resolved.startsWith(PACKAGES_DIR + path.sep)) continue;
        const relToPkgs = path.relative(PACKAGES_DIR, resolved).replaceAll(path.sep, '/');
        const targetPkg = relToPkgs.split('/')[0]!;
        if (
          packageDirsSet.has(targetPkg) &&
          targetPkg !== sourcePkg &&
          !declaredExportRelTargets.has(relToPkgs)
        ) {
          deepSpecs.push(
            `${spec} -> packages/${relToPkgs} (must import packages/${targetPkg}/src/index.ts or a declared package.json#exports subpath)`,
          );
        }
      }
      return deepSpecs;
    };

    // Mechanical unit self-check for parenthesized/asserted dynamic import unwrapping & cross-package deep-import detector
    assert.deepEqual(
      extractModuleSpecifiersFromSource(
        'const m = await import(("../../platform/src/secret-guard.ts"));',
      ),
      ['../../platform/src/secret-guard.ts'],
      'extractModuleSpecifiersFromSource must unwrap parenthesized dynamic import specifiers',
    );
    assert.deepEqual(
      extractModuleSpecifiersFromSource(
        `const a = await import(((("../../platform/src/a.ts" as const)) satisfies string));\n` +
          `const b = await import(<string>"../../platform/src/b.ts");\n` +
          `const c = require(("../../platform/src/c.ts" as string));\n` +
          `const req = createRequire(import.meta.url); const d = req((\`../../platform/src/d.ts\`));\n` +
          `const dyn = await import("./x" + "/y");\n` +
          `const dyn2 = await import("./x" as string + "/y");\n`,
      ).sort(),
      [
        '../../platform/src/a.ts',
        '../../platform/src/b.ts',
        '../../platform/src/c.ts',
        '../../platform/src/d.ts',
      ],
      'extractModuleSpecifiersFromSource must unwrap nested parens & TS assertions while ignoring runtime concatenations',
    );

    const sampleFile = path.join(PACKAGES_DIR, 'gateway', 'src', 'routes', 'sample.ts');
    const sampleHits = collectCrossPackageDeepImports(
      sampleFile,
      'gateway',
      `import { a } from '../../../platform/src/index.ts';\n` +
        `import { ok1 } from '../../../platform/src/test-guard.ts';\n` +
        `import { ok2 } from '@leaf/platform/test-guard';\n` +
        `import { ok3 } from '@leaf/store/turn-telemetry-ro';\n` +
        `import { ok4 } from '@leaf/execd/daemon';\n` +
        `import { b } from '../../../platform/src/observability.ts';\n` +
        `import type { T } from '../../../kernel/src/protocol/types.ts';\n` +
        `import { c } from '@leaf/node/internal-private';\n` +
        `import { badSub } from '@leaf/platform/systemd-drift';\n` +
        `const d = await import(("../../../platform/src/systemd-drift.ts"));\n`,
    );
    assert.equal(
      sampleHits.length,
      5,
      'Detector must allow src/index.ts and declared package.json#exports subpaths while catching all undeclared deep imports',
    );

    const sampleAppFile = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'sample.ts');
    const sampleAppHits = collectCrossPackageDeepImports(
      sampleAppFile,
      null,
      `import { ok } from '../../../packages/node/src/index.ts';\n` +
        `import { okSub } from '@leaf/platform/model-effort';\n` +
        `import { ui } from '../../console/src/contracts.ts';\n` +
        `import { ui2 } from '@leaf/console/contracts';\n` +
        `import { bad1 } from '../../../packages/node/src/scan/local-probes.ts';\n` +
        `import { bad2 } from '@leaf/node/scan/local-probes';\n`,
    );
    assert.equal(
      sampleAppHits.length,
      2,
      'Detector must allow cross-app imports, packages/*/src/index.ts, and declared subpaths while catching undeclared apps/* deep imports',
    );

    const violations: string[] = [];
    let totalDeepImports = 0;
    const maxTotalCeiling = Object.values(GRANDFATHERED_CROSS_PACKAGE_DEEP_IMPORTS).reduce(
      (sum, n) => sum + n,
      0,
    );

    // 1. Scan ALL CODE_EXTENSIONS under packages/*/src
    for (const pkg of packageDirs) {
      const pkgSrcFiles = walkCodeFiles(path.join(PACKAGES_DIR, pkg, 'src')).sort();
      for (const file of pkgSrcFiles) {
        const rel = relPath(file);
        const source = readFileUtf8(file);
        const hits = collectCrossPackageDeepImports(file, pkg, source, getFileModuleSpecifiers(file, source));
        if (hits.length === 0) continue;
        totalDeepImports += hits.length;

        if (ZERO_DEEP_IMPORT_PACKAGES.has(pkg)) {
          for (const h of hits) {
            violations.push(`  - ${rel} [zero-allowance package "${pkg}"]: ${h}`);
          }
          continue;
        }

        const ceiling = GRANDFATHERED_CROSS_PACKAGE_DEEP_IMPORTS[rel] ?? 0;
        if (hits.length > ceiling) {
          violations.push(
            `  - ${rel}: ${hits.length} cross-package deep import(s) exceeds ceiling ${ceiling}:\n` +
              hits.map((h) => `      * ${h}`).join('\n'),
          );
        }
      }
    }

    // 2. Scan all production code files under apps/* (`apps/*/src`)
    //    enforcing ZERO cross-package deep imports into `packages/<pkg>/src/...`
    const appsDir = path.join(REPO_ROOT, 'apps');
    if (fs.existsSync(appsDir)) {
      const appNames = fs
        .readdirSync(appsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name)
        .sort();
      for (const appName of appNames) {
        const appSubDirs = [path.join(appsDir, appName, 'src')];
        const appProdFiles = appSubDirs
          .flatMap((dir) => walkAppAndScriptCodeFiles(dir))
          .filter((file) => {
            const relSegs = relPath(file).split('/');
            if (relSegs.some((seg) => seg === 'test' || seg === '__tests__')) return false;
            const base = relSegs.at(-1) ?? '';
            return !base.includes('.test.');
          })
          .sort();
        for (const file of appProdFiles) {
          const rel = relPath(file);
          const source = readFileUtf8(file);
          const hits = collectCrossPackageDeepImports(file, null, source, getFileModuleSpecifiers(file, source));
          for (const h of hits) {
            violations.push(`  - ${rel} [app production code]: ${h}`);
          }
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found forbidden cross-package deep imports bypassing package barrel src/index.ts:\n${violations.join('\n')}`,
    );
    assert.ok(
      totalDeepImports <= maxTotalCeiling,
      `Total legacy cross-package deep imports (${totalDeepImports}) exceeded only-down ceiling (${maxTotalCeiling})`,
    );

    // 3. Forbid top-level `await` (including `for await` and template interpolations) in `packages/*/src/index.ts`
    //    barrels AND their transitive static relative value imports/re-exports (TC39 InnerModuleEvaluation).
    const findFunctionBodyBrace = (tokens: readonly Token[], startIdx: number): number => {
      if (tokens[startIdx]?.type === 'punct' && tokens[startIdx]?.value === '{') {
        return startIdx;
      }
      if (tokens[startIdx]?.type !== 'punct' || tokens[startIdx]?.value !== ':') {
        return -1;
      }
      const OBJ_TYPE_PRECEDERS = new Set([':', '|', '&', '=>', '<', ',', '(', '[']);
      const OBJ_TYPE_IDENT_PRECEDERS = new Set(['extends', 'readonly', 'keyof', 'infer', 'is', 'asserts']);
      let p = 0;
      let b = 0;
      let br = 0;
      let ang = 0;
      for (let j = startIdx + 1; j < tokens.length; j += 1) {
        const t = tokens[j]!;
        if (p === 0 && b === 0 && br === 0 && ang === 0) {
          if (t.type === 'punct' && t.value === ';') return -1;
          if (t.type === 'punct' && t.value === '{') {
            const prev = tokens[j - 1];
            const isObjectTypeLiteral =
              (prev?.type === 'punct' && OBJ_TYPE_PRECEDERS.has(prev.value)) ||
              (prev?.type === 'ident' && OBJ_TYPE_IDENT_PRECEDERS.has(prev.value));
            if (isObjectTypeLiteral) {
              br += 1;
              continue;
            }
            return j;
          }
        }
        if (t.type === 'punct') {
          if (t.value === '(') p += 1;
          else if (t.value === ')') p = Math.max(0, p - 1);
          else if (t.value === '[') b += 1;
          else if (t.value === ']') b = Math.max(0, b - 1);
          else if (t.value === '{') br += 1;
          else if (t.value === '}') br = Math.max(0, br - 1);
          else if (t.value === '<') ang += 1;
          else if (t.value === '>' && ang > 0) ang -= 1;
          else if (t.value === '>>' && ang > 0) ang = Math.max(0, ang - 2);
          else if (t.value === '>>>' && ang > 0) ang = Math.max(0, ang - 3);
        }
      }
      return -1;
    };

    const findArrowAfterParams = (tokens: readonly Token[], startIdx: number): number => {
      if (tokens[startIdx]?.type === 'punct' && tokens[startIdx]?.value === '=>') {
        return startIdx;
      }
      if (tokens[startIdx]?.type !== 'punct' || tokens[startIdx]?.value !== ':') {
        return -1;
      }
      let p = 0;
      let b = 0;
      let br = 0;
      let ang = 0;
      for (let j = startIdx + 1; j < tokens.length; j += 1) {
        const t = tokens[j]!;
        if (p === 0 && b === 0 && br === 0 && ang === 0) {
          if (t.type === 'punct' && t.value === '=>') return j;
          if (t.type === 'punct' && (t.value === ';' || t.value === '}')) return -1;
        }
        if (t.type === 'punct') {
          if (t.value === '(') p += 1;
          else if (t.value === ')') p = Math.max(0, p - 1);
          else if (t.value === '[') b += 1;
          else if (t.value === ']') b = Math.max(0, b - 1);
          else if (t.value === '{') br += 1;
          else if (t.value === '}') br = Math.max(0, br - 1);
          else if (t.value === '<') ang += 1;
          else if (t.value === '>' && ang > 0) ang -= 1;
          else if (t.value === '>>' && ang > 0) ang = Math.max(0, ang - 2);
          else if (t.value === '>>>' && ang > 0) ang = Math.max(0, ang - 3);
        }
      }
      return -1;
    };

    const findConciseArrowBodyEnd = (tokens: readonly Token[], bodyStart: number): number => {
      let p = 0;
      let b = 0;
      let br = 0;
      let tpl = 0;
      for (let j = bodyStart; j < tokens.length; j += 1) {
        const t = tokens[j]!;
        if (p === 0 && b === 0 && br === 0 && tpl === 0) {
          if (
            (t.type === 'punct' &&
              (t.value === ';' || t.value === ',' || t.value === ')' || t.value === ']' || t.value === '}')) ||
            t.type === 'template-middle' ||
            t.type === 'template-tail'
          ) {
            return j - 1;
          }
          if (j > bodyStart && t.hasLineBreakBefore && !canContinueExpressionAcrossLineBreak(tokens[j - 1]!, t)) {
            return j - 1;
          }
        }
        if (t.type === 'template-head') tpl += 1;
        else if (t.type === 'template-tail') tpl = Math.max(0, tpl - 1);
        else if (t.type === 'punct') {
          if (t.value === '(') p += 1;
          else if (t.value === ')') p = Math.max(0, p - 1);
          else if (t.value === '[') b += 1;
          else if (t.value === ']') b = Math.max(0, b - 1);
          else if (t.value === '{') br += 1;
          else if (t.value === '}') br = Math.max(0, br - 1);
        }
      }
      return tokens.length - 1;
    };

    const findTopLevelAwaitViolationFromTokens = (tokens: readonly Token[]): string | null => {
      const asyncBlockBraceStarts = new Set<number>();
      const syncBlockBraceStarts = new Set<number>();
      const conciseStarts = new Map<number, { isAsync: boolean; endIdx: number }>();

      const registerArrowBody = (arrowIdx: number, isAsync: boolean) => {
        const bodyStart = arrowIdx + 1;
        if (bodyStart >= tokens.length) return;
        if (tokens[bodyStart]?.type === 'punct' && tokens[bodyStart]?.value === '{') {
          if (isAsync) asyncBlockBraceStarts.add(bodyStart);
          else syncBlockBraceStarts.add(bodyStart);
        } else if (isAsync) {
          conciseStarts.set(bodyStart, {
            isAsync: true,
            endIdx: findConciseArrowBodyEnd(tokens, bodyStart),
          });
        }
      };

      // Pre-pass: locate every `async` function / method / arrow body and sync `function` body
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (tok.type !== 'ident') continue;
        const prev = i > 0 ? tokens[i - 1] : undefined;
        const isMember =
          prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#');
        if (isMember) continue;

        if (tok.value === 'function') {
          const isAsyncFn =
            prev?.type === 'ident' && prev.value === 'async' && !tok.hasLineBreakBefore;
          let j = i + 1;
          if (tokens[j]?.type === 'punct' && tokens[j]?.value === '*') j += 1;
          if (tokens[j]?.type === 'ident') j += 1;
          if (tokens[j]?.type === 'punct' && tokens[j]?.value === '<') {
            const closeAng = skipBalancedAngles(tokens, j);
            if (closeAng !== -1) j = closeAng + 1;
          }
          if (tokens[j]?.type === 'punct' && tokens[j]?.value === '(') {
            const closeParen = skipBalancedTokens(tokens, j, '(', ')');
            if (closeParen !== -1) {
              const braceIdx = findFunctionBodyBrace(tokens, closeParen + 1);
              if (braceIdx !== -1) {
                if (isAsyncFn) asyncBlockBraceStarts.add(braceIdx);
                else syncBlockBraceStarts.add(braceIdx);
              }
            }
          }
          continue;
        }

        if (tok.value === 'async') {
          const next = tokens[i + 1];
          if (!next || next.hasLineBreakBefore) continue;
          if (next.type === 'ident' && next.value === 'function') continue; // handled above

          // 1. Single-param async arrow: `async x => ...`
          if (next.type === 'ident' && tokens[i + 2]?.type === 'punct' && tokens[i + 2]?.value === '=>') {
            registerArrowBody(i + 2, true);
            continue;
          }

          // 2. Parenthesized/generic async arrow: `async [<T>](...) [: Ret] => ...`
          let j = i + 1;
          if (tokens[j]?.type === 'punct' && tokens[j]?.value === '<') {
            const closeAng = skipBalancedAngles(tokens, j);
            if (closeAng !== -1) j = closeAng + 1;
          }
          if (tokens[j]?.type === 'punct' && tokens[j]?.value === '(') {
            const closeParen = skipBalancedTokens(tokens, j, '(', ')');
            if (closeParen !== -1) {
              const arrowIdx = findArrowAfterParams(tokens, closeParen + 1);
              if (arrowIdx !== -1) {
                registerArrowBody(arrowIdx, true);
                continue;
              }
            }
          }

          // 3. Class / object async method: `async [*] name [<T>](...) [: Ret] { ... }`
          let m = i + 1;
          if (tokens[m]?.type === 'punct' && tokens[m]?.value === '*') m += 1;
          if (tokens[m]?.type === 'punct' && tokens[m]?.value === '#' && tokens[m + 1]?.type === 'ident') {
            m += 2;
          } else if (tokens[m]?.type === 'punct' && tokens[m]?.value === '[') {
            const closeBrack = skipBalancedTokens(tokens, m, '[', ']');
            if (closeBrack === -1) continue;
            m = closeBrack + 1;
          } else if (tokens[m]?.type === 'ident' || tokens[m]?.type === 'string' || tokens[m]?.type === 'number') {
            m += 1;
          } else {
            continue;
          }
          if (tokens[m]?.type === 'punct' && tokens[m]?.value === '<') {
            const closeAng = skipBalancedAngles(tokens, m);
            if (closeAng !== -1) m = closeAng + 1;
          }
          if (tokens[m]?.type === 'punct' && tokens[m]?.value === '(') {
            const closeParen = skipBalancedTokens(tokens, m, '(', ')');
            if (closeParen !== -1) {
              const braceIdx = findFunctionBodyBrace(tokens, closeParen + 1);
              if (braceIdx !== -1) {
                asyncBlockBraceStarts.add(braceIdx);
              }
            }
          }
        }
      }

      // Main lexical scope walk
      const scopeStack: Array<{ kind: 'brace'; isAsync: boolean } | { kind: 'concise'; isAsync: boolean; endIdx: number }> = [];
      const currentIsAsync = (): boolean =>
        scopeStack.length > 0 ? scopeStack[scopeStack.length - 1]!.isAsync : false;

      for (let i = 0; i < tokens.length; i += 1) {
        while (
          scopeStack.length > 0 &&
          scopeStack[scopeStack.length - 1]!.kind === 'concise' &&
          i > (scopeStack[scopeStack.length - 1] as { kind: 'concise'; endIdx: number }).endIdx
        ) {
          scopeStack.pop();
        }

        const concise = conciseStarts.get(i);
        if (concise) {
          scopeStack.push({ kind: 'concise', isAsync: concise.isAsync, endIdx: concise.endIdx });
        }

        const tok = tokens[i]!;
        if (tok.type === 'punct' && tok.value === '{') {
          const isAsync = asyncBlockBraceStarts.has(i)
            ? true
            : syncBlockBraceStarts.has(i)
              ? false
              : currentIsAsync();
          scopeStack.push({ kind: 'brace', isAsync });
          continue;
        }
        if (tok.type === 'punct' && tok.value === '}') {
          if (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.kind === 'brace') {
            scopeStack.pop();
          }
          continue;
        }

        if (tok.type === 'ident' && tok.value === 'await') {
          const prev = i > 0 ? tokens[i - 1] : undefined;
          const next = tokens[i + 1];
          const isMember =
            prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#');
          const isPropertyKey = next?.type === 'punct' && next.value === ':';
          if (isMember || isPropertyKey) continue;

          if (!currentIsAsync()) {
            const snippet = tokens
              .slice(Math.max(0, i - 2), Math.min(tokens.length, i + 5))
              .map((t) => t.value)
              .join(' ');
            return `top-level await near "${snippet}"`;
          }
        }
      }

      return null;
    };

    const findTopLevelAwaitViolation = (source: string): string | null => {
      if (!source.includes('await')) return null;
      return findTopLevelAwaitViolationFromTokens(tokenizeSource(source));
    };

    const extractStaticRelativeValueDepsFromTokens = (filePath: string, tokens: readonly Token[]): string[] => {
      const deps = new Set<string>();
      let braceDepth = 0;
      let parenDepth = 0;
      let bracketDepth = 0;

      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (tok.type === 'punct') {
          if (tok.value === '{') braceDepth += 1;
          else if (tok.value === '}') braceDepth = Math.max(0, braceDepth - 1);
          else if (tok.value === '(') parenDepth += 1;
          else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
          else if (tok.value === '[') bracketDepth += 1;
          else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
          continue;
        }
        if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) continue;
        const prev = i > 0 ? tokens[i - 1] : undefined;
        if (prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === '#')) {
          continue;
        }

        if (tok.type === 'ident' && tok.value === 'import') {
          let j = i + 1;
          const first = tokens[j];
          if (!first) continue;
          if (first.type === 'punct' && first.value === '(') continue; // dynamic import
          if (first.type === 'string') {
            const target = resolveRelativeModule(filePath, first.value);
            if (target) deps.add(target);
            i = j;
            continue;
          }
          let isTypeOnly = false;
          if (first.type === 'ident' && first.value === 'type') {
            const after = tokens[j + 1];
            const isMod =
              after !== undefined &&
              ((after.type === 'punct' && (after.value === '{' || after.value === '*')) ||
                (after.type === 'ident' && after.value !== 'from'));
            if (isMod) {
              isTypeOnly = true;
              j += 1;
            }
          } else if (first.type === 'ident' && first.value === 'defer') {
            if (tokens[j + 1]?.type === 'punct' && tokens[j + 1]?.value === '*') j += 1;
          }
          let hasValueBinding = false;
          const cur = tokens[j];
          if (!cur) continue;
          if (cur.type === 'punct' && cur.value === '*') {
            hasValueBinding = !isTypeOnly;
            j += 3;
          } else if (cur.type === 'punct' && cur.value === '{') {
            const closeBrace = skipBalancedTokens(tokens, j, '{', '}');
            if (closeBrace === -1) continue;
            const items = parseExportListItems(tokens, j, closeBrace, isTypeOnly);
            hasValueBinding = items.some((it) => !it.isTypeOnly);
            j = closeBrace + 1;
          } else if (cur.type === 'ident') {
            hasValueBinding = !isTypeOnly;
            j += 1;
            if (tokens[j]?.type === 'punct' && tokens[j]?.value === ',') {
              j += 1;
              if (tokens[j]?.type === 'punct' && tokens[j]?.value === '*') {
                j += 3;
              } else if (tokens[j]?.type === 'punct' && tokens[j]?.value === '{') {
                const closeBrace = skipBalancedTokens(tokens, j, '{', '}');
                if (closeBrace === -1) continue;
                j = closeBrace + 1;
              }
            }
          } else {
            continue;
          }
          if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'from' && tokens[j + 1]?.type === 'string') {
            if (hasValueBinding) {
              const target = resolveRelativeModule(filePath, tokens[j + 1]!.value);
              if (target) deps.add(target);
            }
            i = j + 1;
          }
          continue;
        }

        if (tok.type === 'ident' && tok.value === 'export') {
          let j = i + 1;
          let isTypeOnly = false;
          if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'type') {
            const after = tokens[j + 1];
            if (after?.type === 'punct' && (after.value === '{' || after.value === '*')) {
              isTypeOnly = true;
              j += 1;
            }
          }
          const cur = tokens[j];
          if (!cur) continue;
          let hasValueBinding = false;
          if (cur.type === 'punct' && cur.value === '*') {
            hasValueBinding = !isTypeOnly;
            j += 1;
            if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'as') j += 2;
          } else if (cur.type === 'punct' && cur.value === '{') {
            const closeBrace = skipBalancedTokens(tokens, j, '{', '}');
            if (closeBrace === -1) continue;
            const items = parseExportListItems(tokens, j, closeBrace, isTypeOnly);
            hasValueBinding = items.some((it) => !it.isTypeOnly);
            j = closeBrace + 1;
          } else {
            continue;
          }
          if (tokens[j]?.type === 'ident' && tokens[j]?.value === 'from' && tokens[j + 1]?.type === 'string') {
            if (hasValueBinding) {
              const target = resolveRelativeModule(filePath, tokens[j + 1]!.value);
              if (target) deps.add(target);
            }
            i = j + 1;
          }
        }
      }

      return [...deps];
    };

    const repoTlaHitCache = new Map<string, string | null>();
    const repoStaticValueDepsCache = new Map<string, string[]>();

    const findTransitiveTopLevelAwaits = (
      barrelPath: string,
    ): Array<{ file: string; detail: string }> => {
      const visited = new Set<string>();
      const queue: string[] = [path.resolve(barrelPath)];
      const hits: Array<{ file: string; detail: string }> = [];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        const inRepo = isInsideRepoRoot(current);
        let hit: string | null;
        let deps: string[];
        if (inRepo && repoTlaHitCache.has(current) && repoStaticValueDepsCache.has(current)) {
          hit = repoTlaHitCache.get(current)!;
          deps = repoStaticValueDepsCache.get(current)!;
        } else {
          const src = readFileUtf8(current);
          const tokens = getFileTokens(current, src);
          hit = src.includes('await') ? findTopLevelAwaitViolationFromTokens(tokens) : null;
          deps = extractStaticRelativeValueDepsFromTokens(current, tokens);
          if (inRepo) {
            repoTlaHitCache.set(current, hit);
            repoStaticValueDepsCache.set(current, deps);
          }
        }
        if (hit) {
          hits.push({ file: current, detail: hit });
        }
        for (const dep of deps) {
          if (!visited.has(dep)) queue.push(dep);
        }
      }
      return hits;
    };

    // Unit self-checks proving all 4 top-level await bypasses are caught (and valid async forms pass)
    assert.ok(
      findTopLevelAwaitViolation('if (cond) { await boot(); }'),
      'Must detect top-level await inside control-flow block `if (cond) { await boot(); }`',
    );
    assert.ok(
      findTopLevelAwaitViolation('const msg = `${await boot()}`;'),
      'Must detect top-level await inside template literal interpolation `${await boot()}`',
    );
    assert.ok(
      findTopLevelAwaitViolation('if (isDirectEntry()) { onShutdown(async () => {}); await startGateway(); }'),
      'Must detect top-level await after an earlier inline async arrow inside if (isDirectEntry())',
    );
    assert.ok(
      findTopLevelAwaitViolation('for await (const x of stream) { console.log(x); }'),
      'Must detect top-level `for await (...)` outside an async function',
    );
    assert.ok(
      findTopLevelAwaitViolation('const f = async () => await ok()\nawait topLevel();'),
      'Must terminate concise async arrow at ASI newline and catch subsequent top-level await',
    );
    assert.equal(
      findTopLevelAwaitViolation(
        `export async function runDirectEntry(): Promise<void> { await startGateway(); }\n` +
          `export const arrowConcise = async () => await boot();\n` +
          `export const arrowSingle = async x => await boot(x);\n` +
          `export class Svc { async start(): Promise<{ ok: boolean }> { for await (const c of s) {} return { ok: true }; } }\n` +
          `export const cfg = { await: 1, label: 'await boot()' };\n`,
      ),
      null,
      'Valid async functions, concise arrows, async methods, property keys, and strings must not trigger false positives',
    );

    const tlaTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ratchet-r-tla-'));
    try {
      const barrel = path.join(tlaTmpDir, 'index.ts');
      const staticDep = path.join(tlaTmpDir, 'boot-dep.ts');
      const typeOnlyDep = path.join(tlaTmpDir, 'type-only-dep.ts');
      fs.writeFileSync(staticDep, 'export const booted = await initRuntime();\n');
      fs.writeFileSync(typeOnlyDep, 'export type T = string; await ignoredBecauseTypeOnly();\n');
      fs.writeFileSync(
        barrel,
        `import type { T } from './type-only-dep.ts';\nexport { booted } from './boot-dep.ts';\nexport type { T };\n`,
      );
      const transHits = findTransitiveTopLevelAwaits(barrel);
      assert.ok(
        transHits.some((h) => h.file === path.resolve(staticDep)),
        'Must detect top-level await inside transitive static relative value dependency of a barrel',
      );
      fs.writeFileSync(
        barrel,
        `import type { T } from './type-only-dep.ts';\nexport type { T };\nexport const lazy = () => import('./boot-dep.ts');\n`,
      );
      assert.deepEqual(
        findTransitiveTopLevelAwaits(barrel),
        [],
        'Type-only imports and dynamic import() must NOT trigger transitive static top-level await',
      );
    } finally {
      fs.rmSync(tlaTmpDir, { recursive: true, force: true });
    }

    const tlaViolations: string[] = [];
    for (const pkg of packageDirs) {
      const barrelPath = path.join(PACKAGES_DIR, pkg, 'src', 'index.ts');
      if (!fs.existsSync(barrelPath)) continue;
      const absBarrel = path.resolve(barrelPath);
      for (const tlaHit of findTransitiveTopLevelAwaits(barrelPath)) {
        const hitRel = relPath(tlaHit.file);
        const where =
          tlaHit.file === absBarrel
            ? relPath(barrelPath)
            : `${relPath(barrelPath)} -> static value dep ${hitRel}`;
        tlaViolations.push(`  - ${where}: ${tlaHit.detail}`);
      }
    }
    assert.equal(
      tlaViolations.length,
      0,
      `Found top-level await in package barrels or their transitive static value dependencies (causes ESM EvaluatingAsync cyclic plugin import deadlock); wrap direct entrypoints in an async function:\n${tlaViolations.join('\n')}`,
    );
  });

  it('(t) forbids raw SQLite .prepare( in Gateway routes and enforces zero SQL/SQLite handle leakage across all packages/node/src/**/*.ts', () => {
    const routesDir = path.join(PACKAGES_DIR, 'gateway', 'src', 'routes');
    const routeFiles = walkCodeFiles(routesDir).filter((f) => f.endsWith('.ts'));
    assert.ok(routeFiles.length > 0, 'Expected .ts files in packages/gateway/src/routes/');

    const nodeSrcDir = path.join(PACKAGES_DIR, 'node', 'src');
    const nodeFiles = walkCodeFiles(nodeSrcDir).filter((f) => f.endsWith('.ts'));
    assert.ok(nodeFiles.length > 0, 'Expected .ts files in packages/node/src/');

    const findRawPrepareCalls = (source: string): number[] => {
      const clean = stripComments(source);
      const lines: number[] = [];
      for (const m of clean.matchAll(/\.prepare\s*\(/g)) {
        if (m.index === undefined) continue;
        lines.push(clean.slice(0, m.index).split('\n').length);
      }
      return lines;
    };

    const NODE_FORBIDDEN_SQL_RULES: ReadonlyArray<{ readonly rule: string; readonly re: RegExp }> = [
      { rule: 'node-sqlite-import', re: /\bnode:sqlite\b|\bDatabaseSync\b|\bStatementSync\b/g },
      { rule: 'raw-prepare-call', re: /\.prepare\s*\(/g },
      { rule: 'raw-db-exec-call', re: /\b(?:db|raw|conn|sqlite)\s*\??\.\s*exec\s*\(/g },
      {
        rule: 'raw-sql-literal',
        re: /(['"`])(?:\\.|(?!\1)[^\\])*\b(?:CREATE\s+(?:TABLE|INDEX)\b|ALTER\s+TABLE\b|DROP\s+(?:TABLE|INDEX)\b|SELECT\s+.+\bFROM\b|INSERT\s+INTO\b|DELETE\s+FROM\b|UPDATE\s+\w+\s+SET\b|PRAGMA\s+\w+|BEGIN\s+IMMEDIATE\b)/gi,
      },
    ];

    const findNodeSqlViolations = (source: string): Array<{ line: number; rule: string }> => {
      const clean = stripComments(source);
      const hits: Array<{ line: number; rule: string }> = [];
      for (const { rule, re } of NODE_FORBIDDEN_SQL_RULES) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(clean)) !== null) {
          hits.push({ line: clean.slice(0, match.index).split('\n').length, rule });
        }
      }
      return hits;
    };

    const findCoreDbHandleLeaks = (source: string): number[] => {
      const clean = stripComments(source);
      const lines: number[] = [];
      for (const m of clean.matchAll(/(?:\?\.\s*db\b|\.\s*db\b|\breadonly\s+db\s*\??:)/g)) {
        if (m.index === undefined) continue;
        lines.push(clean.slice(0, m.index).split('\n').length);
      }
      return lines;
    };

    // Self-checks: catch single-line/multiline .prepare(, db.exec(, SQL DML/DDL, node:sqlite, and core .db handle leaks
    // while ignoring comments and legitimate RegExp.exec(...) calls.
    assert.deepEqual(findRawPrepareCalls('const x = db.prepare("SELECT 1");'), [1]);
    assert.deepEqual(findRawPrepareCalls('const x = store.db\n  .prepare(\n    "SELECT 1"\n  );'), [2]);
    assert.deepEqual(findRawPrepareCalls('// db.prepare("SELECT 1")\nconst ok = queryLiveDbEpoch(db);'), []);
    assert.deepEqual(
      findNodeSqlViolations("import type { DatabaseSync } from 'node:sqlite';").map((h) => h.rule),
      ['node-sqlite-import', 'node-sqlite-import'],
    );
    assert.deepEqual(
      findNodeSqlViolations('db.exec("BEGIN IMMEDIATE");').map((h) => h.rule),
      ['raw-db-exec-call', 'raw-sql-literal'],
    );
    assert.deepEqual(
      findNodeSqlViolations('const q = "INSERT INTO messages_meta VALUES (?)";').map((h) => h.rule),
      ['raw-sql-literal'],
    );
    assert.deepEqual(
      findNodeSqlViolations('// db.exec("DELETE FROM inbox")\nconst m = /^ok$/.exec(input);'),
      [],
    );
    assert.deepEqual(findCoreDbHandleLeaks('export interface S { readonly db: unknown; }\nconst x = runtime.store?.db;'), [1, 2]);
    assert.deepEqual(findCoreDbHandleLeaks('// runtime.store?.db\nconst reads = runtime.dispatchReads;'), []);

    const violations: string[] = [];
    for (const file of routeFiles) {
      const raw = readFileUtf8(file);
      if (!raw.includes('.prepare')) continue;
      for (const line of findRawPrepareCalls(raw)) {
        violations.push(`  - ${relPath(file)}:${line} [raw-prepare-call]`);
      }
    }

    for (const file of nodeFiles) {
      const raw = readFileUtf8(file);
      for (const hit of findNodeSqlViolations(raw)) {
        violations.push(`  - ${relPath(file)}:${hit.line} [${hit.rule}]`);
      }
    }

    const coreTurnFiles = [
      path.join(nodeSrcDir, 'node-turn-dispatcher.ts'),
      path.join(nodeSrcDir, 'node-turn-routing.ts'),
      path.join(nodeSrcDir, 'remote-cas-context.ts'),
      ...walkCodeFiles(path.join(nodeSrcDir, 'turn-runtime')).filter((f) => f.endsWith('.ts')),
    ];
    assert.ok(coreTurnFiles.length > 3, 'Expected turn-runtime files in packages/node/src/turn-runtime/');
    for (const file of coreTurnFiles) {
      const raw = readFileUtf8(file);
      for (const line of findCoreDbHandleLeaks(raw)) {
        violations.push(`  - ${relPath(file)}:${line} [core-db-handle-leak]`);
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found forbidden SQL/SQLite access or DB handle leakage (move SQL to @leaf/store and pass narrow typed repositories):\n${violations.join('\n')}`,
    );
  });

  it('(u) forbids node:sqlite and Kernel SQLite table queries in zero-dependency @leaf/platform (packages/platform/src/**/*.ts)', () => {
    const platformSrcDir = path.join(PACKAGES_DIR, 'platform', 'src');
    const platformFiles = walkCodeFiles(platformSrcDir).filter((f) => f.endsWith('.ts'));
    assert.ok(platformFiles.length > 0, 'Expected .ts files in packages/platform/src/');

    const findPlatformSqliteViolations = (source: string): Array<{ line: number; detail: string }> => {
      const clean = stripComments(source);
      const hits: Array<{ line: number; detail: string }> = [];
      for (const m of clean.matchAll(
        /\bnode:sqlite\b|\bDatabaseSync\b|\bopenKernelDb\b|\bopenReadOnlyDb\b|kernel\/src\/store\/db\b/g,
      )) {
        if (m.index === undefined) continue;
        hits.push({
          line: clean.slice(0, m.index).split('\n').length,
          detail: `forbidden SQLite binding "${m[0]}"`,
        });
      }
      // Only schema-agnostic `PRAGMA database_list` handle introspection is permitted on a
      // duck-typed SQLite handle in @leaf/platform; any other `.prepare(...)` couples @leaf/platform
      // to Kernel SQLite tables and belongs in @leaf/store.
      for (const m of clean.matchAll(/\.prepare\s*\(/g)) {
        if (m.index === undefined) continue;
        const tail = clean.slice(m.index);
        if (/^\.prepare\s*\(\s*['"]PRAGMA database_list['"]\s*\)/.test(tail)) {
          continue;
        }
        hits.push({
          line: clean.slice(0, m.index).split('\n').length,
          detail: 'forbidden raw SQLite .prepare(...) query',
        });
      }
      return hits;
    };

    // Self-check: catches node:sqlite imports, getBuiltinModule('node:sqlite'), and Kernel SQL .prepare(
    // while ignoring comments and schema-agnostic PRAGMA database_list introspection.
    assert.equal(findPlatformSqliteViolations("import type { DatabaseSync } from 'node:sqlite';").length, 2);
    assert.equal(
      findPlatformSqliteViolations("const mod = process.getBuiltinModule('node:sqlite');").length,
      1,
    );
    assert.equal(
      findPlatformSqliteViolations("db.prepare('SELECT id FROM actors').all();").length,
      1,
    );
    assert.equal(
      findPlatformSqliteViolations("db.prepare('PRAGMA database_list').all();").length,
      0,
    );
    assert.equal(
      findPlatformSqliteViolations("// DatabaseSync node:sqlite db.prepare('SELECT 1')\nexport const ok = 1;").length,
      0,
    );

    const violations: string[] = [];
    for (const file of platformFiles) {
      const raw = readFileUtf8(file);
      for (const hit of findPlatformSqliteViolations(raw)) {
        violations.push(`  - ${relPath(file)}:${hit.line} (${hit.detail})`);
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found forbidden SQLite/Kernel table access in packages/platform/src/ (relocate read-only SQL into @leaf/store):\n${violations.join('\n')}`,
    );
  });

  it('(u) forbids direct SQLite imports, .prepare( calls, and SQL literals in packages/node/src/node-turn-result-store.ts (SQL belongs in @leaf/store)', () => {
    const targetFile = path.join(PACKAGES_DIR, 'node', 'src', 'node-turn-result-store.ts');
    assert.ok(fs.existsSync(targetFile), 'Expected packages/node/src/node-turn-result-store.ts');

    const FORBIDDEN_PATTERNS: ReadonlyArray<{ readonly rule: string; readonly re: RegExp }> = [
      { rule: 'node-sqlite-import', re: /\bnode:sqlite\b|\bDatabaseSync\b|\bStatementSync\b/g },
      { rule: 'raw-prepare-call', re: /\.prepare\s*\(/g },
      {
        rule: 'raw-sql-literal',
        re: /(['"`])(?:\\.|(?!\1)[^\\])*\b(?:CREATE\s+(?:TABLE|INDEX)\b|SELECT\s+.+\bFROM\b|INSERT\s+INTO\b|DELETE\s+FROM\b|UPDATE\s+\w+\s+SET\b|PRAGMA\s+\w+|BEGIN\s+IMMEDIATE\b)/gi,
      },
    ];

    const findTurnResultStoreSqlViolations = (source: string): Array<{ line: number; rule: string }> => {
      const clean = stripComments(source);
      const hits: Array<{ line: number; rule: string }> = [];
      for (const { rule, re } of FORBIDDEN_PATTERNS) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(clean)) !== null) {
          hits.push({ line: clean.slice(0, match.index).split('\n').length, rule });
        }
      }
      return hits;
    };

    // Self-check: catches node:sqlite, .prepare(, and SQL literals while ignoring comments
    assert.deepEqual(
      findTurnResultStoreSqlViolations("import { DatabaseSync } from 'node:sqlite';").map((h) => h.rule),
      ['node-sqlite-import', 'node-sqlite-import'],
    );
    assert.deepEqual(
      findTurnResultStoreSqlViolations('const stmt = db\n  .prepare("SELECT value FROM node_turn_kv");'),
      [
        { line: 2, rule: 'raw-prepare-call' },
        { line: 2, rule: 'raw-sql-literal' },
      ],
    );
    assert.deepEqual(
      findTurnResultStoreSqlViolations('db.exec("PRAGMA wal_checkpoint(PASSIVE)");'),
      [{ line: 1, rule: 'raw-sql-literal' }],
    );
    assert.deepEqual(
      findTurnResultStoreSqlViolations('// PRAGMA wal_checkpoint(PASSIVE)\nconst ok = kv.checkpointWal("PASSIVE");'),
      [],
    );

    const raw = readFileUtf8(targetFile);
    const hits = findTurnResultStoreSqlViolations(raw);
    assert.equal(
      hits.length,
      0,
      `Found forbidden SQLite/SQL access in ${relPath(targetFile)} (keep SQL in packages/store/src/node-turn-results-rw.ts):\n` +
        hits.map((h) => `  - ${relPath(targetFile)}:${h.line} [${h.rule}]`).join('\n'),
    );
  });

  it('(v) forbids UNSUPPORTED_OP test-only error-swallowing branches and comments in packages/gateway/src/routes/**/*.ts', () => {
    const routesDir = path.join(PACKAGES_DIR, 'gateway', 'src', 'routes');
    const routeFiles = walkCodeFiles(routesDir).filter((f) => f.endsWith('.ts'));
    assert.ok(routeFiles.length > 0, 'Expected .ts files in packages/gateway/src/routes/');

    const findUnsupportedOpBackdoors = (source: string): Array<{ line: number; detail: string }> => {
      const hits: Array<{ line: number; detail: string }> = [];
      const lines = source.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? '';
        if (/\bUNSUPPORTED_OP\b/.test(lineText)) {
          hits.push({ line: i + 1, detail: `UNSUPPORTED_OP reference: ${lineText.trim().slice(0, 120)}` });
        } else if (/\blightweight\s+mock\s+tests?\b/i.test(lineText)) {
          hits.push({ line: i + 1, detail: `mock-test backdoor comment: ${lineText.trim().slice(0, 120)}` });
        }
      }
      return hits;
    };

    // Self-check: catches both UNSUPPORTED_OP branches and legacy mock-test comments while allowing normal error handling.
    assert.equal(
      findUnsupportedOpBackdoors("if (!canPatch && msg === 'UNSUPPORTED_OP') continue;").length,
      1,
    );
    assert.equal(
      findUnsupportedOpBackdoors('// Allow legacy lightweight mock tests where only upsertActor is stubbed').length,
      1,
    );
    assert.equal(
      findUnsupportedOpBackdoors(
        "const unsupportedOption = /unsupported_option/i;\nthrow makeSettingsError(502, 'ACTOR_SYNC_FAILED', msg);",
      ).length,
      0,
    );

    const violations: string[] = [];
    for (const file of routeFiles) {
      const raw = readFileUtf8(file);
      for (const hit of findUnsupportedOpBackdoors(raw)) {
        violations.push(`  - ${relPath(file)}:${hit.line} (${hit.detail})`);
      }
    }

    assert.equal(
      violations.length,
      0,
      `Found forbidden UNSUPPORTED_OP / mock-test error-swallowing backdoor in packages/gateway/src/routes/:\n${violations.join('\n')}`,
    );
  });

  it('(w) forbids double casts to runner contracts in Runner and CLI tests and helpers', () => {
    const contracts = new Set(['BoundaryClient', 'HarnessSessionSpi', 'HarnessDriver']);
    const findCasts = (tokens: Token[]) => {
      const hits: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].type !== 'ident' || tokens[i].value !== 'as' || tokens[i + 1]?.value !== 'unknown') continue;
        let j = i + 2;
        while (tokens[j]?.value === ')') j++;
        if (tokens[j++]?.value !== 'as') continue;
        if (['Pick', 'Partial', 'Omit'].includes(tokens[j]?.value) && tokens[j + 1]?.value === '<') j += 2;
        const target = tokens[j];
        if (target?.type === 'ident' && contracts.has(target.value)) hits.push(target.value);
      }
      return hits;
    };

    assert.deepEqual(findCasts(tokenizeSource(`
      const a = {} as unknown /* gap */ as BoundaryClient;
      const b = ({} as unknown) as HarnessSessionSpi;
      const c = {} as unknown as
        HarnessDriver;
      const d = {} as unknown as Pick<BoundaryClient, 'request'>;
    `)), ['BoundaryClient', 'HarnessSessionSpi', 'HarnessDriver', 'BoundaryClient']);
    assert.deepEqual(findCasts(tokenizeSource(`
      // {} as unknown as BoundaryClient
      const message = 'as unknown as HarnessSessionSpi';
      const driver = fixture satisfies HarnessDriver;
      const unrelated = value as unknown as OtherType;
    `)), []);

    const violations: string[] = [];
    for (const pkg of ['runner', 'cli']) {
      const files = walkCodeFiles(path.join(PACKAGES_DIR, pkg, 'test'));
      assert.ok(files.length > 0, `Expected tests for ${pkg}`);
      for (const file of files) {
        for (const target of findCasts(getFileTokens(file))) violations.push(`${relPath(file)}: ${target}`);
      }
    }
    assert.deepEqual(violations, [], 'Use typed fixtures from packages/runner/test/helpers/contracts.ts or drivers.ts');
  });
});

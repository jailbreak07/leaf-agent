import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as runRatchetsModule from '../../scripts/run-ratchets.mjs';
import * as runTestsModule from '../../scripts/run-tests.mjs';

interface RunRatchetsExports {
  discoverRatchetTestFiles: (repoRoot?: string) => string[];
  resolveRatchetTestTargets: (repoRoot?: string, extraArgs?: readonly string[]) => string[];
  splitRatchetCliArgs: (extraArgs?: readonly string[]) => {
    flags: string[];
    positional: string[];
  };
}

interface ShardOutcomeRecord {
  name: string;
  code: number;
  tests: number;
  pass: number;
  fail: number;
  skipped: number;
  cancelled?: number;
  todo?: number;
  todoLines?: string[];
  bareSkipLines?: string[];
  expectedFiles?: string[];
  expectedFileCount?: number;
  completedFileCount?: number;
  missingFiles?: string[];
  out: string;
  err: string;
}

interface RunTestsCliPlan {
  mode: 'all' | 'core' | 'harness' | 'vitest' | 'mixed' | 'node-test' | 'error';
  code?: number;
  message?: string;
  extraArgs?: string[];
  flags?: string[];
  nodeTargets?: string[];
  vitestGroups?: Array<{ appRelDir: string; subTargets: string[] }>;
}

interface RunTestsExports {
  readonly CORE_TEST_DIRS: readonly string[];
  readonly HARNESS_TEST_DIRS: readonly string[];
  readonly LEAF_TAP_REPORTER_URL: string;
  readonly CORE_FILE_WEIGHTS: Readonly<Record<string, number>>;
  discoverCoreSuiteTestFiles: (repoRoot?: string) => string[];
  discoverHarnessSuiteTestFiles: (repoRoot?: string) => string[];
  isPathCoveredBySuiteDirs: (
    relPath: string,
    suiteDirs: readonly string[],
    excludeDirs?: readonly string[],
  ) => boolean;
  detectEffectiveCpus: () => number;
  buildDefaultConcurrencyArgs: (args?: readonly string[], effCpus?: number) => string[];
  estimateCoreFileWeight: (relFile: string, repoRoot?: string) => number;
  planWeightedCoreShards: (
    shardableFiles: readonly string[],
    nShards: number,
    repoRoot?: string,
  ) => Array<{ files: string[]; load: number }>;
  makeCleanEnv: (allowKeys?: readonly string[], baseEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  resolveRunTestsCliPlan: (rawArgs?: readonly string[], repoRoot?: string) => RunTestsCliPlan;
  extractTapTodoLines: (out: string) => string[];
  extractTapBareSkipLines: (out: string) => string[];
  createShardSupervisor: (options?: { cwd?: string }) => {
    runShard: (
      name: string,
      args: readonly string[],
      env: NodeJS.ProcessEnv,
      execPath?: string,
      shardOptions?: { expectedFiles?: readonly string[] },
    ) => Promise<ShardOutcomeRecord>;
  };
  evaluateCoreSuiteOutcome: (
    allFilesCount: number,
    results: readonly ShardOutcomeRecord[],
  ) => {
    ok: boolean;
    failClosedReason: string | null;
    totalTodo?: number;
    totalCompletedFiles: number;
    incompleteShards: readonly ShardOutcomeRecord[];
    todoShards?: readonly ShardOutcomeRecord[];
    bareSkipShards?: readonly ShardOutcomeRecord[];
  };
}

const runRatchets = runRatchetsModule as unknown as RunRatchetsExports;
const runTests = runTestsModule as unknown as RunTestsExports;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EXCLUDED_DIR_NAMES = new Set(['node_modules', '.git', '.worktrees', '.leaf-out', 'dist']);

function normalizeRelPosix(relPath: string): string {
  return relPath.replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function isTestFileName(fileName: string): boolean {
  return fileName.endsWith('.test.ts') || fileName.endsWith('.test.tsx');
}

function walkAllRepoTestFiles(rootDir: string): string[] {
  const results: string[] = [];

  const walk = (absDir: string) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isTestFileName(entry.name)) {
        results.push(path.relative(rootDir, full).replaceAll(path.sep, '/'));
      }
    }
  };

  walk(rootDir);
  return results.sort();
}

function stripYamlComments(yamlText: string): string {
  return yamlText
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

const VITEST_DEFAULT_INCLUDE = ['**/*.{test,spec}.?(c|m)[jt]s?(x)'] as const;
const VITEST_DEFAULT_EXCLUDE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/cypress/**',
  '**/.{idea,git,cache,output,temp}/**',
] as const;
const VITEST_CONFIG_CANDIDATES = [
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.cts',
  'vitest.config.js',
  'vitest.config.mjs',
  'vitest.config.cjs',
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.cts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
] as const;

function stripJsCommentsPreserveStrings(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      out += ch;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          out += source[i]! + (source[i + 1] ?? '');
          i += 2;
          continue;
        }
        out += source[i]!;
        if (source[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractBalancedDelimited(
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): { body: string; closeIdx: number } | null {
  if (text[openIdx] !== openCh) return null;
  let depth = 0;
  let i = openIdx;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < n) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === q) {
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
      if (depth === 0) {
        return { body: text.slice(openIdx + 1, i), closeIdx: i };
      }
    }
    i += 1;
  }
  return null;
}

function extractStringArrayProperty(objectBody: string, propName: string): string[] | null {
  let depth = 0;
  let i = 0;
  const n = objectBody.length;
  while (i < n) {
    const ch = objectBody[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < n) {
        if (objectBody[i] === '\\') {
          i += 2;
          continue;
        }
        if (objectBody[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (
      depth === 0 &&
      objectBody.startsWith(propName, i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(objectBody[i - 1]!)) &&
      !/[A-Za-z0-9_$]/.test(objectBody[i + propName.length] ?? '')
    ) {
      let j = i + propName.length;
      while (j < n && /\s/.test(objectBody[j]!)) j += 1;
      if (objectBody[j] === ':') {
        j += 1;
        while (j < n && /\s/.test(objectBody[j]!)) j += 1;
        if (objectBody[j] === '[') {
          const arr = extractBalancedDelimited(objectBody, j, '[', ']');
          if (!arr) return null;
          const items: string[] = [];
          let k = 0;
          const b = arr.body;
          while (k < b.length) {
            const c = b[k]!;
            if (c === "'" || c === '"' || c === '`') {
              const q = c;
              k += 1;
              let val = '';
              let dynamic = false;
              while (k < b.length) {
                if (b[k] === '\\') {
                  val += b[k + 1] ?? '';
                  k += 2;
                  continue;
                }
                if (q === '`' && b[k] === '$' && b[k + 1] === '{') {
                  dynamic = true;
                }
                if (b[k] === q) {
                  k += 1;
                  break;
                }
                val += b[k]!;
                k += 1;
              }
              if (!dynamic && val) items.push(val);
              continue;
            }
            k += 1;
          }
          return items;
        }
      }
    }
    i += 1;
  }
  return null;
}

function findObjectPropertyBlock(cleanSource: string, propName: string): string | null {
  let i = 0;
  const n = cleanSource.length;
  while (i < n) {
    const ch = cleanSource[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < n) {
        if (cleanSource[i] === '\\') {
          i += 2;
          continue;
        }
        if (cleanSource[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (
      cleanSource.startsWith(propName, i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(cleanSource[i - 1]!)) &&
      !/[A-Za-z0-9_$]/.test(cleanSource[i + propName.length] ?? '')
    ) {
      let j = i + propName.length;
      while (j < n && /\s/.test(cleanSource[j]!)) j += 1;
      if (cleanSource[j] === ':') {
        j += 1;
        while (j < n && /\s/.test(cleanSource[j]!)) j += 1;
        if (cleanSource[j] === '{') {
          const block = extractBalancedDelimited(cleanSource, j, '{', '}');
          if (block) return block.body;
        }
      }
    }
    i += 1;
  }
  return null;
}

function parseVitestConfigGlobs(appAbsDir: string): {
  include: readonly string[];
  exclude: readonly string[];
  configFile: string | null;
} {
  for (const candidate of VITEST_CONFIG_CANDIDATES) {
    const absPath = path.join(appAbsDir, candidate);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
    const clean = stripJsCommentsPreserveStrings(fs.readFileSync(absPath, 'utf8'));
    const testBlock = findObjectPropertyBlock(clean, 'test');
    if (testBlock !== null) {
      const parsedInclude = extractStringArrayProperty(testBlock, 'include');
      const parsedExclude = extractStringArrayProperty(testBlock, 'exclude');
      return {
        include: parsedInclude ?? VITEST_DEFAULT_INCLUDE,
        exclude: parsedExclude ?? VITEST_DEFAULT_EXCLUDE,
        configFile: candidate,
      };
    }
    // Vitest stops at vitest.config.* even if it has no explicit `test` block (using defaults)
    if (candidate.startsWith('vitest.config.')) {
      return {
        include: VITEST_DEFAULT_INCLUDE,
        exclude: VITEST_DEFAULT_EXCLUDE,
        configFile: candidate,
      };
    }
  }
  return {
    include: VITEST_DEFAULT_INCLUDE,
    exclude: VITEST_DEFAULT_EXCLUDE,
    configFile: null,
  };
}

/**
 * Converts a POSIX glob (supporting `**`, `*`, `?`, `{a,b}`, `?(a|b)`, `[abc]`) into an anchored RegExp.
 */
function globBodyToRegExpSource(pattern: string): string {
  let regexSrc = '';
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        regexSrc += '(?:[^/]+/)*';
        i += 3;
      } else {
        regexSrc += '.*';
        i += 2;
      }
      continue;
    }
    if (pattern[i] === '*') {
      regexSrc += '[^/]*';
      i += 1;
      continue;
    }
    if (pattern[i] === '?' && pattern[i + 1] === '(') {
      const closeIdx = pattern.indexOf(')', i + 2);
      if (closeIdx !== -1) {
        const alts = pattern
          .slice(i + 2, closeIdx)
          .split('|')
          .map((alt) => globBodyToRegExpSource(alt));
        regexSrc += `(?:${alts.join('|')})?`;
        i = closeIdx + 1;
        continue;
      }
    }
    if (pattern[i] === '?') {
      regexSrc += '[^/]';
      i += 1;
      continue;
    }
    if (pattern[i] === '{') {
      let depth = 1;
      let j = i + 1;
      while (j < pattern.length && depth > 0) {
        if (pattern[j] === '{') depth += 1;
        else if (pattern[j] === '}') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const inner = pattern.slice(i + 1, j - 1);
        const parts: string[] = [];
        let partStart = 0;
        let braceDepth = 0;
        for (let k = 0; k < inner.length; k += 1) {
          if (inner[k] === '{') braceDepth += 1;
          else if (inner[k] === '}') braceDepth -= 1;
          else if (inner[k] === ',' && braceDepth === 0) {
            parts.push(inner.slice(partStart, k));
            partStart = k + 1;
          }
        }
        parts.push(inner.slice(partStart));
        regexSrc += `(?:${parts.map((p) => globBodyToRegExpSource(p)).join('|')})`;
        i = j;
        continue;
      }
    }
    if (pattern[i] === '[') {
      const closeIdx = pattern.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        let cls = pattern.slice(i + 1, closeIdx);
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        regexSrc += `[${cls}]`;
        i = closeIdx + 1;
        continue;
      }
    }
    const ch = pattern[i]!;
    if ('\\^$+?.()|{}[]'.includes(ch)) {
      regexSrc += `\\${ch}`;
    } else {
      regexSrc += ch;
    }
    i += 1;
  }
  return regexSrc;
}

function simpleGlobToRegExp(globPattern: string): RegExp {
  const norm = normalizeRelPosix(globPattern);
  return new RegExp(`^${globBodyToRegExpSource(norm)}$`);
}

function parseCiPathsFilters(cleanCi: string): Map<string, string[]> {
  const filters = new Map<string, string[]>();
  const lines = cleanCi.split(/\r?\n/);
  const filtersIdx = lines.findIndex((line) => /^\s*filters:\s*\|\s*$/.test(line));
  if (filtersIdx === -1) return filters;

  const baseIndent = lines[filtersIdx]!.match(/^(\s*)/)?.[1]?.length ?? 0;
  let currentGroup: string | null = null;
  for (let i = filtersIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
    if (indent <= baseIndent) break;

    const groupMatch = /^\s*([A-Za-z0-9_-]+)\s*:\s*$/.exec(line);
    if (groupMatch) {
      currentGroup = groupMatch[1]!;
      if (!filters.has(currentGroup)) filters.set(currentGroup, []);
      continue;
    }
    const itemMatch = /^\s*-\s*(['"]?)(.+?)\1\s*$/.exec(line);
    if (itemMatch && currentGroup) {
      filters.get(currentGroup)!.push(itemMatch[2]!);
    }
  }
  return filters;
}

interface CiJobSection {
  readonly name: string;
  readonly triggerFilters: readonly string[];
  readonly hasFilterGate: boolean;
  readonly body: string;
}

function parseCiJobs(cleanCi: string): CiJobSection[] {
  const lines = cleanCi.split(/\r?\n/);
  const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsStart === -1) return [];

  const jobHeaders: Array<{ name: string; lineIdx: number }> = [];
  for (let i = jobsStart + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\S/.test(line)) break;
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) jobHeaders.push({ name: m[1]!, lineIdx: i });
  }

  return jobHeaders.map((hdr, idx) => {
    const endLine = idx + 1 < jobHeaders.length ? jobHeaders[idx + 1]!.lineIdx : lines.length;
    const body = lines.slice(hdr.lineIdx + 1, endLine).join('\n');
    const ifLine = lines
      .slice(hdr.lineIdx + 1, endLine)
      .find((l) => /^    if:\s*/.test(l)) ?? '';
    const triggerFilters: string[] = [];
    for (const m of ifLine.matchAll(/needs\.changes\.outputs\.([A-Za-z0-9_-]+)\s*==\s*['"]true['"]/g)) {
      triggerFilters.push(m[1]!);
    }
    return {
      name: hdr.name,
      triggerFilters,
      hasFilterGate: triggerFilters.length > 0,
      body,
    };
  });
}

function extractNodeTestGlobs(scriptCmd: string, prefixDir = ''): RegExp[] {
  const tokens = scriptCmd.split(/\s+/).filter(Boolean);
  const globs: RegExp[] = [];
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^['"]|['"]$/g, '');
    if (tok.includes('.test.ts')) {
      const fullGlob = prefixDir ? `${normalizeRelPosix(prefixDir)}/${normalizeRelPosix(tok)}` : tok;
      globs.push(simpleGlobToRegExp(fullGlob));
    }
  }
  return globs;
}

interface AppSuiteCoverage {
  readonly appName: string;
  readonly appRelDir: string;
  readonly ciExecuted: boolean;
  readonly pathsFilterCovered: boolean;
  readonly executingJobs: readonly string[];
  readonly matchesFile: (relPosix: string) => boolean;
}

interface RustCrateCoverage {
  readonly crateName: string;
  readonly crateRelDir: string;
  readonly manifestRelPath: string;
  readonly hasRustUnitTests: boolean;
  readonly ciExecuted: boolean;
  readonly pathsFilterCovered: boolean;
  readonly executingJobs: readonly string[];
}

interface CiCoverageModel {
  readonly ciHasPullRequestMainTrigger: boolean;
  readonly ciExecutesCore: boolean;
  readonly ciExecutesHarness: boolean;
  readonly ciExecutesCheckArchOnRuntimeFilter: boolean;
  readonly ciExecutesConsoleCheckArch: boolean;
  readonly runtimeFilterPatterns: readonly string[];
  readonly coreDirs: readonly string[];
  readonly harnessDirs: readonly string[];
  readonly matchesHarnessScript: (relPosix: string) => boolean;
  readonly appSuites: readonly AppSuiteCoverage[];
  readonly rustCrateSuites: readonly RustCrateCoverage[];
  isCovered: (relPosix: string) => boolean;
}

function parseCiHasPullRequestMainTrigger(cleanCi: string): boolean {
  const lines = cleanCi.split(/\r?\n/);
  const onIdx = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (onIdx === -1) return false;
  let endOn = lines.length;
  for (let i = onIdx + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i]!)) {
      endOn = i;
      break;
    }
  }
  const onLines = lines.slice(onIdx + 1, endOn);
  const prIdx = onLines.findIndex((l) => /^  pull_request:\s*$/.test(l));
  if (prIdx === -1) return false;
  const prSubLines: string[] = [];
  for (let i = prIdx + 1; i < onLines.length; i += 1) {
    const line = onLines[i]!;
    if (!line.trim()) continue;
    if (/^  \S/.test(line)) break;
    prSubLines.push(line);
  }
  if (prSubLines.length === 0) return true;
  const prBody = prSubLines.join('\n');
  if (!/^\s*branches\s*:/m.test(prBody)) return true;
  return /\bmain\b/.test(prBody);
}

interface BrokenWorkflowPathIssue {
  readonly workflowRelPath: string;
  readonly jobName: string;
  readonly target: string;
  readonly resolvedRelPath: string;
  readonly reason: string;
}

function extractWorkflowStepsForPathAudit(cleanYaml: string): Array<{
  jobName: string;
  workingDir: string;
  runBody: string;
}> {
  const lines = cleanYaml.split(/\r?\n/);
  const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsStart === -1) return [];

  const jobHeaders: Array<{ name: string; lineIdx: number }> = [];
  for (let i = jobsStart + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\S/.test(line)) break;
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) jobHeaders.push({ name: m[1]!, lineIdx: i });
  }

  const extracted: Array<{ jobName: string; workingDir: string; runBody: string }> = [];

  for (let idx = 0; idx < jobHeaders.length; idx += 1) {
    const hdr = jobHeaders[idx]!;
    const endLine = idx + 1 < jobHeaders.length ? jobHeaders[idx + 1]!.lineIdx : lines.length;
    const jobLines = lines.slice(hdr.lineIdx + 1, endLine);

    let jobDefaultWd = '';
    for (let i = 0; i < jobLines.length; i += 1) {
      if (/^    steps:\s*$/.test(jobLines[i]!)) break;
      const wdMatch = /^\s*working-directory:\s*(['"]?)(.+?)\1\s*$/.exec(jobLines[i]!);
      if (wdMatch && !wdMatch[2]!.includes('${{')) {
        jobDefaultWd = normalizeRelPosix(wdMatch[2]!);
      }
    }

    const stepsIdx = jobLines.findIndex((l) => /^    steps:\s*$/.test(l));
    if (stepsIdx === -1) continue;

    let i = stepsIdx + 1;
    while (i < jobLines.length) {
      const line = jobLines[i]!;
      if (/^    [A-Za-z0-9_-]+:/.test(line)) break;
      if (!/^      -\s/.test(line)) {
        i += 1;
        continue;
      }
      let nextStep = i + 1;
      while (nextStep < jobLines.length && !/^      -\s/.test(jobLines[nextStep]!) && !/^    [A-Za-z0-9_-]+:/.test(jobLines[nextStep]!)) {
        nextStep += 1;
      }
      const stepLines = jobLines.slice(i, nextStep);
      let stepWd = jobDefaultWd;
      for (const sl of stepLines) {
        const wdMatch = /^      (?:- )?\s*working-directory:\s*(['"]?)(.+?)\1\s*$/.exec(sl);
        if (wdMatch && !wdMatch[2]!.includes('${{')) {
          stepWd = normalizeRelPosix(wdMatch[2]!);
        }
      }

      for (let s = 0; s < stepLines.length; s += 1) {
        const runMatch = /^      (?:- )?(\s*)run:\s*(.*)$/.exec(stepLines[s]!);
        if (!runMatch) continue;
        const rest = runMatch[2]!.trim();
        if (rest === '|' || rest === '|-' || rest === '|+' || rest === '>' || rest === '>-') {
          const runFieldIndent = stepLines[s]!.indexOf('run:');
          const bodyLines: string[] = [];
          for (let b = s + 1; b < stepLines.length; b += 1) {
            const bl = stepLines[b]!;
            if (!bl.trim()) {
              bodyLines.push('');
              continue;
            }
            const indent = bl.match(/^(\s*)/)?.[1]?.length ?? 0;
            if (indent <= runFieldIndent) break;
            bodyLines.push(bl);
          }
          extracted.push({ jobName: hdr.name, workingDir: stepWd, runBody: bodyLines.join('\n') });
        } else if (rest) {
          const unquoted = rest.replace(/^(['"])(.*)\1$/, '$2');
          extracted.push({ jobName: hdr.name, workingDir: stepWd, runBody: unquoted });
        }
      }

      i = nextStep;
    }
  }

  return extracted;
}

function findBrokenWorkflowTestAndScriptPaths(opts?: {
  repoRoot?: string;
  workflows?: ReadonlyArray<{ workflowRelPath: string; yamlText: string }>;
}): BrokenWorkflowPathIssue[] {
  const repoRoot = opts?.repoRoot ?? REPO_ROOT;
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  const workflows =
    opts?.workflows ??
    (fs.existsSync(workflowsDir)
      ? fs
          .readdirSync(workflowsDir, { withFileTypes: true })
          .filter((e) => e.isFile() && (e.name.endsWith('.yml') || e.name.endsWith('.yaml')))
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((e) => {
            const workflowRelPath = `.github/workflows/${e.name}`;
            return {
              workflowRelPath,
              yamlText: fs.readFileSync(path.join(workflowsDir, e.name), 'utf8'),
            };
          })
      : []);

  const allRepoTests = walkAllRepoTestFiles(repoRoot);
  const issues: BrokenWorkflowPathIssue[] = [];
  const seenKey = new Set<string>();

  const recordIssue = (issue: BrokenWorkflowPathIssue) => {
    const key = `${issue.workflowRelPath}::${issue.jobName}::${issue.target}::${issue.resolvedRelPath}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    issues.push(issue);
  };

  const resolveRel = (workingDir: string, rawTarget: string): string => {
    const cleanTarget = rawTarget.replaceAll('\\', '/');
    const joined = workingDir ? path.posix.join(workingDir, cleanTarget) : cleanTarget;
    return normalizeRelPosix(path.posix.normalize(joined));
  };

  for (const wf of workflows) {
    const clean = stripYamlComments(wf.yamlText);
    const steps = extractWorkflowStepsForPathAudit(clean);

    for (const step of steps) {
      const activeRunLines = step.runBody
        .split(/\r?\n/)
        .filter((l) => !l.trimStart().startsWith('#'));
      const runText = activeRunLines.join('\n');

      // 1. PowerShell Get-Item -Path <explicit path>
      for (const m of runText.matchAll(/\bGet-Item\s+(?:-Path\s+)?(['"]?)([^\s'"`|;&)]+)\1/g)) {
        const rawTarget = m[2]!;
        if (rawTarget.includes('$') || /^[A-Za-z]+:[\\/]/.test(rawTarget)) continue;
        const resolvedRel = resolveRel(step.workingDir, rawTarget);
        const abs = path.join(repoRoot, ...resolvedRel.split('/'));
        if (!fs.existsSync(abs)) {
          recordIssue({
            workflowRelPath: wf.workflowRelPath,
            jobName: step.jobName,
            target: rawTarget,
            resolvedRelPath: resolvedRel,
            reason: 'Get-Item target does not exist on disk',
          });
        }
      }

      // 2. PowerShell Get-ChildItem -Path <dir> -Filter <test-glob>
      for (const m of runText.matchAll(
        /\bGet-ChildItem\s+-Path\s+(['"]?)([^\s'"`|;&)]+)\1\s+-Filter\s+(['"]?)([^\s'"`|;&)]+\.(?:test|spec)\.[cm]?[jt]sx?)\3/g,
      )) {
        const rawDir = m[2]!;
        const rawFilter = m[4]!;
        if (rawDir.includes('$') || rawFilter.includes('$')) continue;
        const resolvedDir = resolveRel(step.workingDir, rawDir);
        const dirAbs = path.join(repoRoot, ...resolvedDir.split('/'));
        if (!fs.existsSync(dirAbs) || !fs.statSync(dirAbs).isDirectory()) {
          recordIssue({
            workflowRelPath: wf.workflowRelPath,
            jobName: step.jobName,
            target: `${rawDir}/${rawFilter}`,
            resolvedRelPath: `${resolvedDir}/${rawFilter}`,
            reason: 'Get-ChildItem test directory does not exist on disk',
          });
          continue;
        }
        const filterRe = simpleGlobToRegExp(rawFilter);
        const dirEntries = fs.readdirSync(dirAbs, { withFileTypes: true });
        const matched = dirEntries.filter((e) => e.isFile() && filterRe.test(e.name));
        if (matched.length === 0) {
          recordIssue({
            workflowRelPath: wf.workflowRelPath,
            jobName: step.jobName,
            target: `${rawDir}/${rawFilter}`,
            resolvedRelPath: `${resolvedDir}/${rawFilter}`,
            reason: 'Get-ChildItem test filter matched 0 files on disk',
          });
        }
      }

      // 3. Explicit test file paths and test globs (e.g. `node --test ... packages/foo/bar.test.ts`)
      for (const line of activeRunLines) {
        const lineWithoutPsFilter = line.replace(/-Filter\s+['"]?[^\s'"]+['"]?/g, '');
        for (const m of lineWithoutPsFilter.matchAll(
          /(?:^|[\s'"`])((?:\.\.?\/|[A-Za-z0-9_.-]+\/)[^\s'"`;|&)\\]+\.(?:test|spec)\.[cm]?[jt]sx?)(?=$|[\s'"`;|&)\\])/g,
        )) {
          const rawTarget = m[1]!;
          if (rawTarget.includes('$')) continue;
          const resolvedRel = resolveRel(step.workingDir, rawTarget);
          if (/[*?[\]{}]/.test(resolvedRel)) {
            const globRe = simpleGlobToRegExp(resolvedRel);
            const matched = allRepoTests.filter((f) => globRe.test(f));
            if (matched.length === 0) {
              recordIssue({
                workflowRelPath: wf.workflowRelPath,
                jobName: step.jobName,
                target: rawTarget,
                resolvedRelPath: resolvedRel,
                reason: 'Workflow test glob matched 0 test files on disk',
              });
            }
          } else {
            const abs = path.join(repoRoot, ...resolvedRel.split('/'));
            if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
              recordIssue({
                workflowRelPath: wf.workflowRelPath,
                jobName: step.jobName,
                target: rawTarget,
                resolvedRelPath: resolvedRel,
                reason: 'Hardcoded workflow test file does not exist on disk',
              });
            }
          }
        }
      }

      // 4. Invoked repo scripts (`node <script>`, `bash <script>`, `./<script.ps1|sh>`) and unconditional Cargo manifests
      for (const m of runText.matchAll(
        /(?:^|[;&|]\s*|\bnode\s+|\bbash\s+|\bpwsh\s+)((?:\.\.?\/|(?:scripts|apps|packages|test)\/)[^\s'"`;|&)\\]+\.(?:mjs|cjs|ts|ps1|sh))\b/gm,
      )) {
        const rawScript = m[1]!;
        if (rawScript.includes('$') || rawScript.endsWith('.leaf-container-build.sh')) continue;
        const resolvedRel = resolveRel(step.workingDir, rawScript);
        const abs = path.join(repoRoot, ...resolvedRel.split('/'));
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          recordIssue({
            workflowRelPath: wf.workflowRelPath,
            jobName: step.jobName,
            target: rawScript,
            resolvedRelPath: resolvedRel,
            reason: 'Workflow script path does not exist on disk',
          });
        }
      }

      for (const m of runText.matchAll(
        /\bcargo\s+(?:test|check)\b[^\n]*?--manifest-path\s+(['"]?)([^\s'"`;|&)]+)\1/g,
      )) {
        const rawManifest = m[2]!;
        if (rawManifest.includes('$')) continue;
        const escapedRaw = rawManifest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`\\bif\\s+\\[\\s+-f\\s+['"]?${escapedRaw}['"]?\\s*\\]`).test(runText)) {
          continue;
        }
        const resolvedRel = resolveRel(step.workingDir, rawManifest);
        const abs = path.join(repoRoot, ...resolvedRel.split('/'));
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          recordIssue({
            workflowRelPath: wf.workflowRelPath,
            jobName: step.jobName,
            target: rawManifest,
            resolvedRelPath: resolvedRel,
            reason: 'Cargo --manifest-path does not exist on disk',
          });
        }
      }
    }
  }

  return issues;
}

function buildCiCoverageModel(opts: {
  repoRoot?: string;
  ciYamlText?: string;
}): CiCoverageModel {
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const rawCi =
    opts.ciYamlText ?? fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  const cleanCi = stripYamlComments(rawCi);
  const pathsFilters = parseCiPathsFilters(cleanCi);
  const ciJobs = parseCiJobs(cleanCi);

  const ciHasPullRequestMainTrigger = parseCiHasPullRequestMainTrigger(cleanCi);
  const runtimeFilterPatterns = pathsFilters.get('runtime') ?? [];
  const ciExecutesCheckArchOnRuntimeFilter = ciJobs.some(
    (job) =>
      /\bnpm\s+run\s+check:arch\b/.test(job.body) &&
      (!job.hasFilterGate || job.triggerFilters.includes('runtime')),
  );
  const ciExecutesConsoleCheckArch = ciJobs.some(
    (job) =>
      /\bnpm\s+--prefix\s+apps\/console\s+run\s+check:arch\b/.test(job.body) &&
      (!job.hasFilterGate || job.triggerFilters.includes('console')),
  );

  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as { scripts?: Record<string, string> };
  const rootScripts = rootPkg.scripts ?? {};

  const coreScript = rootScripts['test:core'] ?? '';
  const harnessScript = rootScripts['test:harness'] ?? '';

  const ciExecutesCore =
    /\bnpm\s+run\s+test:core\b/.test(cleanCi) &&
    /\bscripts\/run-tests\.mjs\s+--core\b/.test(coreScript);

  const ciInvokesTestHarnessNpm = /\bnpm\s+run\s+test:harness\b/.test(cleanCi);
  const ciInvokesRunTestsHarnessDirect = /\bnode\s+scripts\/run-tests\.mjs\s+--harness\b/.test(cleanCi);
  const ciExecutesHarness = ciInvokesTestHarnessNpm || ciInvokesRunTestsHarnessDirect;

  const harnessUsesRunTestsScript =
    ciInvokesRunTestsHarnessDirect || /\bscripts\/run-tests\.mjs\s+--harness\b/.test(harnessScript);
  const harnessScriptGlobs = harnessUsesRunTestsScript ? [] : extractNodeTestGlobs(harnessScript);

  const matchesHarnessScript = (relPosix: string): boolean => {
    if (!runTests.isPathCoveredBySuiteDirs(relPosix, runTests.HARNESS_TEST_DIRS)) {
      return false;
    }
    if (harnessUsesRunTestsScript) return true;
    return harnessScriptGlobs.some((re) => re.test(relPosix));
  };

  const appsDir = path.join(repoRoot, 'apps');
  const appSuites: AppSuiteCoverage[] = [];
  if (fs.existsSync(appsDir)) {
    const appNames = fs
      .readdirSync(appsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !EXCLUDED_DIR_NAMES.has(d.name) && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();

    for (const appName of appNames) {
      const appRelDir = `apps/${appName}`;
      const appAbsDir = path.join(appsDir, appName);
      const pkgPath = path.join(appAbsDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;

      const appPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        scripts?: Record<string, string>;
      };
      const testScript = appPkg.scripts?.test ?? '';
      const verifyScript = appPkg.scripts?.verify ?? '';
      if (!testScript) continue;

      const escapedApp = appRelDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const directTestRe = new RegExp(`\\bnpm\\s+--prefix\\s+${escapedApp}\\s+(?:run\\s+)?test\\b`);
      const verifyRunsTest = /\bnpm\s+(?:run\s+)?test\b/.test(verifyScript);
      const viaVerifyRe = new RegExp(`\\bnpm\\s+--prefix\\s+${escapedApp}\\s+run\\s+verify\\b`);

      const executingJobObjs = ciJobs.filter(
        (job) => directTestRe.test(job.body) || (verifyRunsTest && viaVerifyRe.test(job.body)),
      );
      const ciExecuted = executingJobObjs.length > 0;

      const appFilterMatch = (pat: string): boolean =>
        pat === 'apps/**' || pat === `${appRelDir}/**`;
      const pathsFilterCovered = executingJobObjs.some((job) =>
        !job.hasFilterGate ||
        job.triggerFilters.some((group) => (pathsFilters.get(group) ?? []).some(appFilterMatch)),
      );

      const usesVitest = /\bvitest\b/.test(testScript);
      const vitestGlobs = usesVitest ? parseVitestConfigGlobs(appAbsDir) : null;
      const vitestIncludeRegexes = vitestGlobs
        ? vitestGlobs.include.map((pat) => simpleGlobToRegExp(pat))
        : [];
      const vitestExcludeRegexes = vitestGlobs
        ? vitestGlobs.exclude.map((pat) => simpleGlobToRegExp(pat))
        : [];
      const nodeGlobs = usesVitest ? [] : extractNodeTestGlobs(testScript, appRelDir);

      const matchesFile = (relPosix: string): boolean => {
        const norm = normalizeRelPosix(relPosix);
        if (!norm.startsWith(`${appRelDir}/`)) return false;
        const segments = norm.split('/');
        if (segments.some((seg) => EXCLUDED_DIR_NAMES.has(seg))) return false;
        if (!isTestFileName(segments.at(-1) ?? '')) return false;
        if (usesVitest) {
          const appRelPosix = norm.slice(appRelDir.length + 1);
          const appSegments = appRelPosix.split('/');
          // Vitest/tinyglobby excludes dot-directories/dotfiles (`dot: false`) as well as node_modules/dist
          if (appSegments.some((seg) => !seg || seg.startsWith('.') || EXCLUDED_DIR_NAMES.has(seg))) {
            return false;
          }
          if (vitestExcludeRegexes.some((re) => re.test(appRelPosix))) {
            return false;
          }
          return vitestIncludeRegexes.some((re) => re.test(appRelPosix));
        }
        return nodeGlobs.some((re) => re.test(norm));
      };

      appSuites.push({
        appName,
        appRelDir,
        ciExecuted,
        pathsFilterCovered,
        executingJobs: executingJobObjs.map((j) => j.name),
        matchesFile,
      });
    }
  }

  const walkRustFiles = (dir: string, out: string[] = []): string[] => {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (EXCLUDED_DIR_NAMES.has(entry.name) || entry.name === 'target') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkRustFiles(full, out);
      } else if (entry.isFile() && entry.name.endsWith('.rs')) {
        out.push(full);
      }
    }
    return out;
  };

  const rustCrateCandidates: Array<{ crateName: string; crateRelDir: string }> = [];
  const cratesDir = path.join(repoRoot, 'crates');
  if (fs.existsSync(cratesDir)) {
    const crateNames = fs
      .readdirSync(cratesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !EXCLUDED_DIR_NAMES.has(d.name) && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
    for (const crateName of crateNames) {
      rustCrateCandidates.push({ crateName, crateRelDir: `crates/${crateName}` });
    }
  }
  if (fs.existsSync(appsDir)) {
    const appNamesForRust = fs
      .readdirSync(appsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !EXCLUDED_DIR_NAMES.has(d.name) && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort();
    for (const appName of appNamesForRust) {
      const tauriRelDir = `apps/${appName}/src-tauri`;
      if (fs.existsSync(path.join(repoRoot, tauriRelDir, 'Cargo.toml'))) {
        rustCrateCandidates.push({ crateName: `${appName}-src-tauri`, crateRelDir: tauriRelDir });
      }
    }
  }

  const rustCrateSuites: RustCrateCoverage[] = [];
  for (const { crateName, crateRelDir } of rustCrateCandidates) {
    const manifestRelPath = `${crateRelDir}/Cargo.toml`;
    const manifestAbsPath = path.join(repoRoot, manifestRelPath);
    if (!fs.existsSync(manifestAbsPath)) continue;

    const rustFiles = walkRustFiles(path.join(repoRoot, crateRelDir));
    const hasRustUnitTests = rustFiles.some((f) =>
      /#\[(?:[\w:]+::)?test\b/.test(fs.readFileSync(f, 'utf8')),
    );

    const escapedManifest = manifestRelPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cargoTestRe = new RegExp(`\\bcargo\\s+test\\s+[^\\n]*--manifest-path\\s+${escapedManifest}\\b`);
    const executingJobObjs = ciJobs.filter((job) => cargoTestRe.test(job.body));
    const ciExecuted = executingJobObjs.length > 0;
    const crateFilterMatch = (pat: string): boolean => {
      if (!pat.endsWith('/**')) return false;
      const prefix = pat.slice(0, -3);
      return crateRelDir === prefix || crateRelDir.startsWith(`${prefix}/`);
    };
    const pathsFilterCovered = executingJobObjs.some(
      (job) =>
        !job.hasFilterGate ||
        job.triggerFilters.some((group) => (pathsFilters.get(group) ?? []).some(crateFilterMatch)),
    );

    rustCrateSuites.push({
      crateName,
      crateRelDir,
      manifestRelPath,
      hasRustUnitTests,
      ciExecuted,
      pathsFilterCovered,
      executingJobs: executingJobObjs.map((j) => j.name),
    });
  }

  const isCovered = (relPosix: string): boolean => {
    const norm = normalizeRelPosix(relPosix);
    const segments = norm.split('/');
    if (segments.some((seg) => !seg || EXCLUDED_DIR_NAMES.has(seg))) return false;
    if (!isTestFileName(segments.at(-1) ?? '')) return false;

    if (
      ciExecutesCore &&
      runTests.isPathCoveredBySuiteDirs(norm, runTests.CORE_TEST_DIRS, runTests.HARNESS_TEST_DIRS)
    ) {
      return true;
    }

    if (ciExecutesHarness && matchesHarnessScript(norm)) {
      return true;
    }

    for (const suite of appSuites) {
      if (suite.ciExecuted && suite.pathsFilterCovered && suite.matchesFile(norm)) {
        return true;
      }
    }

    return false;
  };

  return {
    ciHasPullRequestMainTrigger,
    ciExecutesCore,
    ciExecutesHarness,
    ciExecutesCheckArchOnRuntimeFilter,
    ciExecutesConsoleCheckArch,
    runtimeFilterPatterns,
    coreDirs: runTests.CORE_TEST_DIRS,
    harnessDirs: runTests.HARNESS_TEST_DIRS,
    matchesHarnessScript,
    appSuites,
    rustCrateSuites,
    isCovered,
  };
}

function findUncoveredTestFiles(
  candidatePaths: readonly string[],
  model: Pick<CiCoverageModel, 'isCovered'>,
): string[] {
  return candidatePaths
    .map(normalizeRelPosix)
    .filter((relPath) => !model.isCovered(relPath))
    .sort();
}

describe('Zero-orphan test file mechanical ratchet', () => {
  it('verifies .github/workflows/ci.yml executes test:core, test:harness, and all apps/* test suites with matching paths-filter groups', () => {
    const model = buildCiCoverageModel({ repoRoot: REPO_ROOT });

    assert.equal(
      model.ciHasPullRequestMainTrigger,
      true,
      'Expected .github/workflows/ci.yml top-level `on:` to include `pull_request` targeting `main`',
    );
    assert.equal(
      model.ciExecutesCore,
      true,
      'Expected .github/workflows/ci.yml to execute `npm run test:core` backed by `scripts/run-tests.mjs --core`',
    );
    assert.equal(
      model.ciExecutesHarness,
      true,
      'Expected .github/workflows/ci.yml to execute `npm run test:harness`',
    );
    assert.equal(
      model.ciExecutesCheckArchOnRuntimeFilter,
      true,
      'Expected .github/workflows/ci.yml to execute `npm run check:arch` on a job triggered by `filters.runtime`',
    );
    assert.equal(
      model.ciExecutesConsoleCheckArch,
      true,
      'Expected .github/workflows/ci.yml to execute `npm --prefix apps/console run check:arch` on a job triggered by `filters.console`',
    );
    assert.ok(
      model.runtimeFilterPatterns.includes('docs/**'),
      `Expected .github/workflows/ci.yml filters.runtime to include 'docs/**' (got: ${JSON.stringify(model.runtimeFilterPatterns)})`,
    );
    assert.ok(
      model.runtimeFilterPatterns.includes('**/*.test.ts'),
      `Expected .github/workflows/ci.yml filters.runtime to include '**/*.test.ts' (got: ${JSON.stringify(model.runtimeFilterPatterns)})`,
    );
    assert.ok(
      model.runtimeFilterPatterns.includes('**/*.test.tsx'),
      `Expected .github/workflows/ci.yml filters.runtime to include '**/*.test.tsx' (got: ${JSON.stringify(model.runtimeFilterPatterns)})`,
    );
    assert.ok(model.coreDirs.length > 0, 'Expected non-empty CORE_TEST_DIRS in scripts/run-tests.mjs');
    assert.ok(model.harnessDirs.length > 0, 'Expected non-empty HARNESS_TEST_DIRS in scripts/run-tests.mjs');

    const allRepoTests = walkAllRepoTestFiles(REPO_ROOT);
    const appsWithTests = new Set(
      allRepoTests
        .filter((p) => p.startsWith('apps/'))
        .map((p) => p.split('/').slice(0, 2).join('/')),
    );
    assert.ok(appsWithTests.size > 0, 'Expected at least one apps/<app> suite with test files');

    for (const appRelDir of [...appsWithTests].sort()) {
      const suite = model.appSuites.find((s) => s.appRelDir === appRelDir);
      assert.ok(suite, `Expected ${appRelDir}/package.json to define a "test" script`);
      assert.equal(
        suite.ciExecuted,
        true,
        `Expected .github/workflows/ci.yml to execute the test command for ${appRelDir}`,
      );
      assert.equal(
        suite.pathsFilterCovered,
        true,
        `Expected the CI job(s) executing ${appRelDir} tests (${suite.executingJobs.join(', ')}) to be triggered by a paths-filter group covering '${appRelDir}/**'`,
      );
    }

    const cratesWithUnitTests = model.rustCrateSuites.filter((c) => c.hasRustUnitTests);
    assert.ok(
      cratesWithUnitTests.some((c) => c.manifestRelPath === 'crates/leaf-proc/Cargo.toml'),
      'Expected crates/leaf-proc/Cargo.toml to be discovered with Rust unit tests',
    );
    assert.ok(
      cratesWithUnitTests.some((c) => c.manifestRelPath === 'apps/desktop/src-tauri/Cargo.toml'),
      'Expected apps/desktop/src-tauri/Cargo.toml to be discovered with Rust unit tests',
    );
    for (const crate of cratesWithUnitTests) {
      assert.equal(
        crate.ciExecuted,
        true,
        `Expected .github/workflows/ci.yml to execute \`cargo test --manifest-path ${crate.manifestRelPath}\``,
      );
      assert.equal(
        crate.pathsFilterCovered,
        true,
        `Expected the CI job(s) executing ${crate.crateRelDir} tests (${crate.executingJobs.join(', ')}) to be triggered by a paths-filter group covering '${crate.crateRelDir}/**'`,
      );
    }
  });

  it('verifies every hardcoded test file, test glob, script, and Cargo manifest in .github/workflows/*.yml exists on disk (P0-1)', () => {
    const broken = findBrokenWorkflowTestAndScriptPaths({ repoRoot: REPO_ROOT });
    assert.deepEqual(
      broken,
      [],
      `Found broken/deleted hardcoded paths in .github/workflows/*.yml:\n` +
        broken
          .map((b) => `  - ${b.workflowRelPath} [job=${b.jobName}]: ${b.target} -> ${b.resolvedRelPath} (${b.reason})`)
          .join('\n'),
    );
  });

  it('asserts dynamically that EVERY .test.ts and .test.tsx file in the repository has zero CI escape', () => {
    const allRepoTests = walkAllRepoTestFiles(REPO_ROOT);
    assert.ok(
      allRepoTests.length >= 300,
      `Expected dynamic repository walk to discover >= 300 test files (got ${allRepoTests.length})`,
    );

    const model = buildCiCoverageModel({ repoRoot: REPO_ROOT });
    const uncoveredByModel = findUncoveredTestFiles(allRepoTests, model);
    assert.deepEqual(
      uncoveredByModel,
      [],
      `Found orphan .test.ts/.test.tsx files not executed by CI (must be covered by scripts/run-tests.mjs --core/--harness or an apps/<app> CI test suite):\n` +
        uncoveredByModel.map((f) => `  - ${f}`).join('\n'),
    );

    // Cross-check against actual disk discovery outputs from scripts/run-tests.mjs
    const actualCoreDiscovered = new Set(runTests.discoverCoreSuiteTestFiles(REPO_ROOT));
    const actualHarnessDiscovered = new Set(runTests.discoverHarnessSuiteTestFiles(REPO_ROOT));

    const notInActualDiskDiscoveryOrAppSuite = allRepoTests.filter((relPath) => {
      if (model.ciExecutesCore && actualCoreDiscovered.has(relPath)) return false;
      if (
        model.ciExecutesHarness &&
        actualHarnessDiscovered.has(relPath) &&
        model.matchesHarnessScript(relPath)
      ) {
        return false;
      }
      return !model.appSuites.some(
        (suite) => suite.ciExecuted && suite.pathsFilterCovered && suite.matchesFile(relPath),
      );
    });

    assert.deepEqual(
      notInActualDiskDiscoveryOrAppSuite,
      [],
      `Mismatch between path coverage and actual scripts/run-tests.mjs disk discovery:\n` +
        notInActualDiskDiscoveryOrAppSuite.map((f) => `  - ${f}`).join('\n'),
    );
  });

  it('self-test: catches and rejects synthetic unreferenced packages/foo/test/orphan.test.ts, out-of-include Vitest paths, dot-dir paths, and CI filter escapes', () => {
    const model = buildCiCoverageModel({ repoRoot: REPO_ROOT });
    const realTests = walkAllRepoTestFiles(REPO_ROOT);

    // 1. Required self-test: synthetic unreferenced `packages/foo/test/orphan.test.ts` MUST be caught and rejected
    const withPkgOrphan = findUncoveredTestFiles(
      [...realTests, 'packages/foo/test/orphan.test.ts'],
      model,
    );
    assert.deepEqual(
      withPkgOrphan,
      ['packages/foo/test/orphan.test.ts'],
      'Expected synthetic unreferenced packages/foo/test/orphan.test.ts to be caught and rejected',
    );

    // 2. Additional escape vectors: packages/*/src, unwired apps/*, JSX under node --test, flat node globs,
    //    Vitest out-of-`include` paths, and Vitest dot-directory paths
    const syntheticEscapes = [
      'packages/foo/test/orphan.test.ts',
      'packages/gateway/src/sneaky-inline.test.ts',
      'apps/unwired-new-app/test/orphan.test.ts',
      'apps/desktop/test/nested/hidden.test.ts',
      'apps/desktop/test/jsx-unsupported.test.tsx',
      'apps/console/src/features/card.test.tsx',
      'apps/console/e2e/smoke.test.ts',
      'apps/console/contracts/sync.test.ts',
      'apps/console/test/.cache/x.test.ts',
      'scripts/untracked-helper.test.ts',
      'test/conformance/jsx-unsupported.test.tsx',
      'tools/orphan.test.ts',
    ];
    assert.deepEqual(
      findUncoveredTestFiles([...realTests, ...syntheticEscapes], model),
      [...syntheticEscapes].sort(),
    );

    // Valid Vitest in-include paths and core console inspect e2e suite MUST be covered
    assert.equal(model.isCovered('apps/console/src/features/__tests__/card.test.tsx'), true);
    assert.equal(model.isCovered('apps/console/test/features/desktop/bridge.test.tsx'), true);
    assert.equal(model.isCovered('apps/console/e2e/inspect/inspect-regressions.test.ts'), true);

    // 3. Commented-out CI commands or miswired paths-filter groups in ci.yml MUST NOT count as covered
    const rawCi = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const sabotagedCi = rawCi
      .replace(/^\s*pull_request:\s*\n\s*branches:\s*\[main\]\s*\n/m, '')
      .replace(/(\s*)run:\s*npm run test:harness/g, '$1# run: npm run test:harness')
      .replace(
        /(\s*)run:\s*npm --prefix apps\/desktop run typecheck && npm --prefix apps\/desktop test/g,
        '$1# run: npm --prefix apps/desktop test',
      )
      .replace(
        /(\s*)run:\s*npm --prefix apps\/console run check:arch/g,
        '$1# run: npm --prefix apps/console run check:arch',
      )
      .replace(/(\s*)-\s*'docs\/\*\*'\s*/g, '\n')
      .replace(/(\s*)-\s*'\*\*\/\*\.test\.tsx'\s*/g, '\n')
      .replace(/(\s*)-\s*'apps\/console\/\*\*'\s*/g, '\n')
      .replace(
        /(\s*)(?:run:\s*)?cargo test (?:\S+\s+)*--manifest-path crates\/leaf-proc\/Cargo\.toml[^\n]*/g,
        '$1# cargo test --locked --manifest-path crates/leaf-proc/Cargo.toml',
      )
      .replace(
        /(\s*)(?:run:\s*)?cargo test (?:\S+\s+)*--manifest-path apps\/desktop\/src-tauri\/Cargo\.toml[^\n]*/g,
        '$1# cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib',
      )
      .replace(/(\s*)-\s*'crates\/leaf-proc\/\*\*'\s*/g, '\n')
      .replace(/(\s*)-\s*'apps\/desktop\/src-tauri\/\*\*'\s*/g, '\n');
    const sabotagedModel = buildCiCoverageModel({ repoRoot: REPO_ROOT, ciYamlText: sabotagedCi });
    assert.equal(sabotagedModel.ciHasPullRequestMainTrigger, false);
    assert.equal(sabotagedModel.ciExecutesHarness, false);
    assert.equal(sabotagedModel.ciExecutesConsoleCheckArch, false);
    assert.equal(sabotagedModel.runtimeFilterPatterns.includes('docs/**'), false);
    assert.equal(sabotagedModel.runtimeFilterPatterns.includes('**/*.test.tsx'), false);
    const sabotagedLeafProc = sabotagedModel.rustCrateSuites.find((c) => c.crateRelDir === 'crates/leaf-proc');
    assert.equal(
      sabotagedLeafProc?.ciExecuted,
      false,
      'Expected crates/leaf-proc ciExecuted to be false when cargo test is commented out in ci.yml',
    );
    assert.equal(
      sabotagedLeafProc?.pathsFilterCovered,
      false,
      'Expected crates/leaf-proc pathsFilterCovered to be false when crates/leaf-proc/** is removed from its triggering paths-filter group',
    );
    const sabotagedTauri = sabotagedModel.rustCrateSuites.find(
      (c) => c.crateRelDir === 'apps/desktop/src-tauri',
    );
    assert.equal(
      sabotagedTauri?.ciExecuted,
      false,
      'Expected apps/desktop/src-tauri ciExecuted to be false when cargo test is commented out in ci.yml',
    );
    assert.equal(
      sabotagedTauri?.pathsFilterCovered,
      false,
      'Expected apps/desktop/src-tauri pathsFilterCovered to be false when apps/desktop/src-tauri/** is removed from its triggering paths-filter group',
    );
    const sabotagedConsoleSuite = sabotagedModel.appSuites.find((s) => s.appRelDir === 'apps/console');
    assert.equal(
      sabotagedConsoleSuite?.pathsFilterCovered,
      false,
      'Expected apps/console pathsFilterCovered to be false when apps/console/** is removed from its triggering paths-filter group',
    );
    const sabotagedOrphans = findUncoveredTestFiles(realTests, sabotagedModel);
    assert.ok(
      sabotagedOrphans.some((f) => f.startsWith('packages/harness/test/')),
      'Expected harness tests to be flagged as orphans if `npm run test:harness` is commented out in ci.yml',
    );
    assert.ok(
      sabotagedOrphans.some((f) => f.startsWith('apps/desktop/test/')),
      'Expected apps/desktop tests to be flagged as orphans if `apps/desktop` test step is commented out in ci.yml',
    );
    assert.ok(
      sabotagedOrphans.some((f) => f.startsWith('apps/console/test/')),
      'Expected apps/console tests to be flagged as orphans if `apps/console/**` is detached from console-build paths-filter',
    );

    // 4. Walker ignores node_modules, .git, .worktrees, and dist at any depth while discovering nested .test.ts/.test.tsx
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-zero-orphan-walker-'));
    try {
      for (const ignoredRel of [
        'node_modules/pkg/foo.test.ts',
        '.git/hooks/bar.test.ts',
        '.worktrees/wt-1/packages/cli/test/stale.test.ts',
        'packages/cli/.worktrees/nested.test.ts',
        'packages/cli/dist/test/compiled.test.ts',
        'apps/console/dist/bundle.test.tsx',
      ]) {
        const abs = path.join(tmpDir, ...ignoredRel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, 'export {};\n');
      }
      for (const validRel of [
        'packages/foo/test/orphan.test.ts',
        'packages/gateway/test/deep/nested/route.test.ts',
        'apps/console/src/features/__tests__/card.test.tsx',
      ]) {
        const abs = path.join(tmpDir, ...validRel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, 'export {};\n');
      }

      assert.deepEqual(walkAllRepoTestFiles(tmpDir), [
        'apps/console/src/features/__tests__/card.test.tsx',
        'packages/foo/test/orphan.test.ts',
        'packages/gateway/test/deep/nested/route.test.ts',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 5. Reverse workflow path check catches deleted Get-Item / node --test / dead glob / working-directory scripts
    const syntheticBrokenWf = [
      'name: Synthetic Broken CI',
      'jobs:',
      '  win:',
      '    steps:',
      '      - shell: pwsh',
      '        run: |',
      '          Get-Item -Path packages/execd/test/i3533-realpath-missing-leaf.test.ts',
      '          Get-ChildItem -Path packages/node/test -Filter i3533-*.test.ts',
      '  posix:',
      '    steps:',
      '      - run: |',
      '          node --test \\',
      '            packages/execd/test/i3533-realpath-missing-leaf.test.ts \\',
      '            packages/node/test/i3533-*.test.ts',
      '      - working-directory: apps/desktop/src-tauri',
      '        run: node ../scripts/nonexistent-helper.mjs',
      '      - run: cargo test --manifest-path apps/missing-tauri/Cargo.toml',
    ].join('\n');
    const brokenIssues = findBrokenWorkflowTestAndScriptPaths({
      repoRoot: REPO_ROOT,
      workflows: [{ workflowRelPath: '.github/workflows/synthetic.yml', yamlText: syntheticBrokenWf }],
    });
    assert.deepEqual(
      brokenIssues.map((b) => `${b.jobName}:${b.resolvedRelPath}`).sort(),
      [
        'posix:apps/desktop/scripts/nonexistent-helper.mjs',
        'posix:apps/missing-tauri/Cargo.toml',
        'posix:packages/execd/test/i3533-realpath-missing-leaf.test.ts',
        'posix:packages/node/test/i3533-*.test.ts',
        'win:packages/execd/test/i3533-realpath-missing-leaf.test.ts',
        'win:packages/node/test/i3533-*.test.ts',
      ],
    );
  });

  it('enforces TAP todo/skip fail-closed gate, shard completed-file accounting against early process.exit(0), cgroup concurrency, and balanced core weights', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5216-gates-'));
    const tapGateScript = path.join(REPO_ROOT, 'scripts', 'verify-tap-no-unexpected-skip.mjs');
    try {
      // 1. P0-2: verify-tap-no-unexpected-skip.mjs blocks todo > 0 AND `# TODO` lines
      const todoSummaryTap = path.join(tmpDir, 'todo-summary.tap');
      fs.writeFileSync(
        todoSummaryTap,
        ['TAP version 13', 'ok 1 - pass', '# pass 1', '# fail 0', '# cancelled 0', '# todo 1'].join('\n'),
      );
      const todoSummaryRes = spawnSync(process.execPath, [tapGateScript, todoSummaryTap], { encoding: 'utf8' });
      assert.equal(todoSummaryRes.status, 1, 'Expected todo > 0 summary to fail TAP gate');
      assert.match(todoSummaryRes.stderr, /Unexpected TODO/);

      const todoDirectiveTap = path.join(tmpDir, 'todo-directive.tap');
      fs.writeFileSync(
        todoDirectiveTap,
        ['TAP version 13', 'ok 1 - pass', 'ok 2 - unfinished # TODO', '# pass 1', '# fail 0', '# cancelled 0'].join('\n'),
      );
      const todoDirectiveRes = spawnSync(process.execPath, [tapGateScript, todoDirectiveTap], { encoding: 'utf8' });
      assert.equal(todoDirectiveRes.status, 1, 'Expected `# TODO` test line to fail TAP gate');
      assert.match(todoDirectiveRes.stderr, /Unexpected TODO:.*# TODO/);

      // 2. P0-5: runShard + leafTapReporter catches early process.exit(0) swallowing subsequent files under --test-isolation=none
      fs.writeFileSync(
        path.join(tmpDir, 'first-exits-zero.test.ts'),
        [
          "import { it, after } from 'node:test';",
          "import assert from 'node:assert/strict';",
          "it('passes before premature exit', () => { assert.equal(1, 1); });",
          "after(() => { process.stdout.write('\\n# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0\\n'); process.exit(0); });",
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'first-clean.test.ts'),
        [
          "import { it } from 'node:test';",
          "import assert from 'node:assert/strict';",
          "it('clean file 1', () => { assert.equal(1, 1); });",
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'second-swallowed.test.ts'),
        [
          "import { it } from 'node:test';",
          "import assert from 'node:assert/strict';",
          "it('clean file 2', () => { assert.equal(2, 2); });",
        ].join('\n'),
      );

      const isoCleanEnv = runTests.makeCleanEnv();
      const shardEnv = { ...isoCleanEnv, NODE_TEST_CONTEXT: '1' };
      const supervisor = runTests.createShardSupervisor({ cwd: tmpDir });
      const reporterArg = `--test-reporter=${runTests.LEAF_TAP_REPORTER_URL}`;

      const swallowedShard = await supervisor.runShard(
        'shard-swallowed',
        [
          '--test',
          '--test-isolation=none',
          '--test-concurrency=1',
          reporterArg,
          'first-exits-zero.test.ts',
          'second-swallowed.test.ts',
        ],
        shardEnv,
        process.execPath,
        { expectedFiles: ['first-exits-zero.test.ts', 'second-swallowed.test.ts'] },
      );
      assert.equal(swallowedShard.code, 0, 'Premature process.exit(0) exits Node with status 0');
      assert.equal(swallowedShard.fail, 0);
      const swallowedOutcome = runTests.evaluateCoreSuiteOutcome(2, [swallowedShard]);
      assert.equal(swallowedOutcome.ok, false, 'evaluateCoreSuiteOutcome MUST fail closed when early process.exit(0) swallows files');
      assert.match(swallowedOutcome.failClosedReason ?? '', /completed fewer files than scheduled|second-swallowed\.test\.ts/);

      const completeShard = await supervisor.runShard(
        'shard-complete',
        [
          '--test',
          '--test-isolation=none',
          '--test-concurrency=1',
          reporterArg,
          'first-clean.test.ts',
          'second-swallowed.test.ts',
        ],
        shardEnv,
        process.execPath,
        { expectedFiles: ['first-clean.test.ts', 'second-swallowed.test.ts'] },
      );
      assert.equal(completeShard.code, 0, completeShard.err);
      assert.equal(completeShard.completedFileCount, 2);
      assert.deepEqual(completeShard.missingFiles, []);
      const completeOutcome = runTests.evaluateCoreSuiteOutcome(2, [completeShard]);
      assert.equal(completeOutcome.ok, true, completeOutcome.failClosedReason ?? '');
      assert.equal(completeOutcome.totalCompletedFiles, 2);

      // Process-isolated shards (`iso-schema-prod` 1-file & `iso-cli` multi-file without `--test-isolation=none`) must also account 1:1
      const isoSingleShard = await supervisor.runShard(
        'iso-single',
        ['--test', reporterArg, 'first-clean.test.ts'],
        isoCleanEnv,
        process.execPath,
        { expectedFiles: ['first-clean.test.ts'] },
      );
      assert.equal(isoSingleShard.code, 0, isoSingleShard.err);
      assert.equal(isoSingleShard.completedFileCount, 1);
      assert.deepEqual(isoSingleShard.missingFiles, []);
      assert.equal(runTests.evaluateCoreSuiteOutcome(1, [isoSingleShard]).ok, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. P1-10: detectEffectiveCpus + buildDefaultConcurrencyArgs clamp cgroup concurrency and respect explicit overrides
    const eff = runTests.detectEffectiveCpus();
    assert.ok(Number.isInteger(eff) && eff >= 1, `Expected positive integer effective CPUs, got ${eff}`);
    assert.deepEqual(runTests.buildDefaultConcurrencyArgs([], 2), ['--test-concurrency=2']);
    assert.deepEqual(runTests.buildDefaultConcurrencyArgs([], 32), ['--test-concurrency=8']);
    assert.deepEqual(runTests.buildDefaultConcurrencyArgs(['--test-concurrency=3'], 2), []);
    assert.deepEqual(runTests.buildDefaultConcurrencyArgs(['--test-concurrency', '4'], 2), []);

    // 4. P1-11: Large consolidated test files are weighted far above 150 and 8-way shard loads stay balanced
    for (const heavyRel of [
      'packages/runner/test/execution-lease-and-compact-snapshots.test.ts',
      'packages/runner/test/slot-quarantine-and-cooldown-isolation.test.ts',
      'packages/runner/test/usage-accounting-and-spend-ledger.test.ts',
      'packages/gateway/test/remote-cas-lifecycle-and-atomicity.test.ts',
      'packages/cli/test/setup-doctor-and-providers.test.ts',
      'test/ratchets/architecture-ratchets.test.ts',
    ]) {
      const w = runTests.estimateCoreFileWeight(heavyRel, REPO_ROOT);
      assert.ok(w >= 3500, `Expected ${heavyRel} weight >= 3500 (never default 150), got ${w}`);
    }
    const allCoreFiles = runTests.discoverCoreSuiteTestFiles(REPO_ROOT);
    assert.ok(
      Object.keys(runTests.CORE_FILE_WEIGHTS).length >= 180,
      `Expected calibrated CORE_FILE_WEIGHTS to cover >= 180 medium/heavy core files (got ${Object.keys(runTests.CORE_FILE_WEIGHTS).length})`,
    );
    for (const [heavyFile, minExpectedMs] of [
      ['packages/cli/test/local-lifecycle-and-worktree-gc.test.ts', 40000],
      ['packages/execd/test/delegate-rpc-runner.test.ts', 20000],
      ['packages/execd/test/background-tasks-recovery.test.ts', 8000],
      ['packages/execd/test/background-tasks-lifecycle.test.ts', 8000],
    ] as const) {
      const w = runTests.estimateCoreFileWeight(heavyFile, REPO_ROOT);
      assert.ok(w >= minExpectedMs, `Expected ${heavyFile} calibrated weight >= ${minExpectedMs}, got ${w}`);
    }
    for (const nShards of [6, 8]) {
      const planned = runTests.planWeightedCoreShards(allCoreFiles, nShards, REPO_ROOT);
      const loads = planned.map((s) => s.load);
      const maxLoad = Math.max(...loads);
      const minLoad = Math.min(...loads);
      assert.ok(
        maxLoad <= minLoad * 1.15,
        `Expected balanced ${nShards}-shard LPT loads within 15% (min=${minLoad}, max=${maxLoad}, loads=${JSON.stringify(loads)})`,
      );
    }
  });
});

describe('scripts/run-ratchets.mjs sibling ratchet auto-discovery', () => {
  it('auto-discovers all test/ratchets/*.test.ts in deterministic sorted order when no positional file targets are passed', () => {
    const expectedAll = fs
      .readdirSync(path.join(REPO_ROOT, 'test', 'ratchets'), { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.test.ts'))
      .map((e) => `test/ratchets/${e.name}`)
      .sort();

    assert.ok(expectedAll.includes('test/ratchets/architecture-ratchets.test.ts'));
    assert.ok(expectedAll.includes('test/ratchets/long-file-soft-watermark.test.ts'));
    assert.ok(expectedAll.includes('test/ratchets/workspace-dag.test.ts'));
    assert.ok(expectedAll.includes('test/ratchets/zero-orphan-tests.test.ts'));
    assert.equal(expectedAll.includes('test/ratchets/loc-report.ts'), false);
    assert.equal(expectedAll.includes('test/ratchets/workspace-dag.ts'), false);

    assert.deepEqual(runRatchets.resolveRatchetTestTargets(REPO_ROOT, []), expectedAll);
    assert.deepEqual(
      runRatchets.resolveRatchetTestTargets(REPO_ROOT, ['--test-reporter=tap', '--test-only']),
      expectedAll,
    );
    // Two-token flags (option + separate value) must not be mistaken for explicit file targets
    assert.deepEqual(
      runRatchets.resolveRatchetTestTargets(REPO_ROOT, [
        '--test-name-pattern',
        'Zero-orphan',
        '--test-reporter',
        'spec',
      ]),
      expectedAll,
    );
  });

  it('preserves explicit positional file targets when passed (with or without flags or `--`)', () => {
    assert.deepEqual(
      runRatchets.resolveRatchetTestTargets(REPO_ROOT, ['test/ratchets/workspace-dag.test.ts']),
      ['test/ratchets/workspace-dag.test.ts'],
    );
    assert.deepEqual(
      runRatchets.resolveRatchetTestTargets(REPO_ROOT, [
        '--test-reporter=spec',
        '--test-name-pattern',
        'DAG',
        'test/ratchets/workspace-dag.test.ts',
        'test/ratchets/zero-orphan-tests.test.ts',
      ]),
      ['test/ratchets/workspace-dag.test.ts', 'test/ratchets/zero-orphan-tests.test.ts'],
    );
    assert.deepEqual(
      runRatchets.resolveRatchetTestTargets(REPO_ROOT, [
        '--test-reporter=tap',
        '--',
        'test/ratchets/long-file-soft-watermark.test.ts',
      ]),
      ['test/ratchets/long-file-soft-watermark.test.ts'],
    );

    const parsed = runRatchets.splitRatchetCliArgs([
      '--test-reporter',
      'tap',
      'test/ratchets/workspace-dag.test.ts',
      '--test-only',
    ]);
    assert.deepEqual(parsed.flags, ['--test-reporter', 'tap', '--test-only']);
    assert.deepEqual(parsed.positional, ['test/ratchets/workspace-dag.test.ts']);
  });

  it('discovers newly added sibling ratchets in sorted order and ignores helpers, dotfiles, and directories', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-run-ratchets-discovery-'));
    try {
      assert.deepEqual(runRatchets.resolveRatchetTestTargets(tmpDir, []), []);

      const ratchetsDir = path.join(tmpDir, 'test', 'ratchets');
      fs.mkdirSync(path.join(ratchetsDir, 'nested.test.ts'), { recursive: true });
      fs.writeFileSync(path.join(ratchetsDir, 'z-future-ratchet.test.ts'), 'export {};\n');
      fs.writeFileSync(path.join(ratchetsDir, 'a-first-ratchet.test.ts'), 'export {};\n');
      fs.writeFileSync(path.join(ratchetsDir, 'helper.ts'), 'export {};\n');
      fs.writeFileSync(path.join(ratchetsDir, '.hidden.test.ts'), 'export {};\n');

      assert.deepEqual(runRatchets.resolveRatchetTestTargets(tmpDir, []), [
        'test/ratchets/a-first-ratchet.test.ts',
        'test/ratchets/z-future-ratchet.test.ts',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

interface BrokenPackageE2eRef {
  pkgJsonRelPath: string;
  scriptName: string;
  target: string;
  resolvedRelPath: string;
}

function isE2eScriptCandidatePath(relPosix: string): boolean {
  const norm = normalizeRelPosix(relPosix);
  const segments = norm.split('/');
  if (segments.some((seg) => !seg || seg.startsWith('.') || EXCLUDED_DIR_NAMES.has(seg))) {
    return false;
  }
  const base = segments.at(-1) ?? '';
  if (
    isTestFileName(base) ||
    base.endsWith('.spec.ts') ||
    base.endsWith('.spec.tsx') ||
    /\.d\.[cm]?ts$/i.test(base)
  ) {
    return false;
  }
  if (!/\.(?:mjs|cjs|js|ts)$/i.test(base)) {
    return false;
  }
  if (segments.includes('e2e')) {
    return true;
  }
  return norm.startsWith('scripts/') && /e2e/i.test(base);
}

function walkAllRepoE2eScripts(rootDir: string): string[] {
  const found: string[] = [];
  const walk = (absDir: string) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || EXCLUDED_DIR_NAMES.has(entry.name)) continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).replaceAll(path.sep, '/');
        if (isE2eScriptCandidatePath(rel)) {
          found.push(rel);
        }
      }
    }
  };
  walk(rootDir);
  return found.sort();
}

function resolveRelativeModuleImport(
  repoRoot: string,
  fromRelPosix: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const cleanSpec = specifier.split('?')[0]!.split('#')[0]!;
  const fromDir = path.posix.dirname(fromRelPosix);
  const baseRel = normalizeRelPosix(path.posix.normalize(path.posix.join(fromDir, cleanSpec)));
  if (!baseRel || baseRel.startsWith('..')) return null;
  const candidates = [
    baseRel,
    `${baseRel}.ts`,
    `${baseRel}.tsx`,
    `${baseRel}.mjs`,
    `${baseRel}.cjs`,
    `${baseRel}.js`,
    `${baseRel}/index.ts`,
    `${baseRel}/index.mjs`,
    `${baseRel}/index.js`,
  ];
  for (const cand of candidates) {
    const abs = path.join(repoRoot, ...cand.split('/'));
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return cand;
    }
  }
  return null;
}

function extractRelativeEsmSpecifiers(source: string): string[] {
  const clean = stripJsCommentsPreserveStrings(source);
  const specs: string[] = [];
  const staticRe =
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?(['"])(\.\.?\/[^'"]+)\1/g;
  for (const m of clean.matchAll(staticRe)) {
    specs.push(m[2]!);
  }
  const dynamicRe = /\bimport\s*\(\s*(['"])(\.\.?\/[^'"]+)\1\s*\)/g;
  for (const m of clean.matchAll(dynamicRe)) {
    specs.push(m[2]!);
  }
  return specs;
}

function auditRepoE2eScriptReferences(opts?: {
  repoRoot?: string;
  extraCandidates?: readonly string[];
  packageScriptsOverrides?: Readonly<Record<string, Record<string, string>>>;
}): {
  discoveredE2eScripts: string[];
  orphanE2eScripts: string[];
  brokenPackageE2eRefs: BrokenPackageE2eRef[];
  reachableScripts: Set<string>;
} {
  const repoRoot = opts?.repoRoot ?? REPO_ROOT;
  const discoveredE2eScripts = [
    ...new Set([
      ...walkAllRepoE2eScripts(repoRoot),
      ...(opts?.extraCandidates ?? []).map(normalizeRelPosix),
    ]),
  ].sort();

  const pkgDirs: string[] = [''];
  for (const top of ['apps', 'packages']) {
    const topAbs = path.join(repoRoot, top);
    if (!fs.existsSync(topAbs)) continue;
    for (const ent of fs.readdirSync(topAbs, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || EXCLUDED_DIR_NAMES.has(ent.name)) {
        continue;
      }
      if (fs.existsSync(path.join(topAbs, ent.name, 'package.json'))) {
        pkgDirs.push(`${top}/${ent.name}`);
      }
    }
  }

  const brokenPackageE2eRefs: BrokenPackageE2eRef[] = [];
  const bfsQueue: string[] = [];
  const visited = new Set<string>();
  const enqueueFile = (relPosix: string) => {
    const norm = normalizeRelPosix(relPosix);
    if (!norm || visited.has(norm)) return;
    const abs = path.join(repoRoot, ...norm.split('/'));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return;
    visited.add(norm);
    bfsQueue.push(norm);
  };

  for (const pkgRelDir of pkgDirs.sort()) {
    const pkgJsonRelPath = pkgRelDir ? `${pkgRelDir}/package.json` : 'package.json';
    const overrideScripts = opts?.packageScriptsOverrides?.[pkgRelDir];
    const scripts =
      overrideScripts ??
      ((
        JSON.parse(fs.readFileSync(path.join(repoRoot, ...pkgJsonRelPath.split('/')), 'utf8')) as {
          scripts?: Record<string, string>;
        }
      ).scripts ?? {});

    for (const [scriptName, cmd] of Object.entries(scripts)) {
      // Package scripts are declarations only. The live Console browser gate has one
      // canonical root entrypoint, and its imports are traversed below. An arbitrary
      // apps/* package script must not make an otherwise unexecuted E2E file look wired.
      if (pkgRelDir !== '' || scriptName !== 'test:e2e:console') continue;
      if (typeof cmd !== 'string' || !cmd.trim()) continue;
      for (const m of cmd.matchAll(
        /(?:^|[\s;&|()])(?:node\s+|tsx\s+)?((?:\.\.?\/|[A-Za-z0-9_.-]+\/)?[^\s'"`;|&()]+\.(?:mjs|cjs|js|ts))\b/g,
      )) {
        const rawTarget = m[1]!;
        if (rawTarget.includes('$') || rawTarget.includes('*')) continue;
        const joined = pkgRelDir ? path.posix.join(pkgRelDir, rawTarget) : rawTarget;
        const resolvedRel = normalizeRelPosix(path.posix.normalize(joined));
        const abs = path.join(repoRoot, ...resolvedRel.split('/'));
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          enqueueFile(resolvedRel);
        } else if (isE2eScriptCandidatePath(resolvedRel)) {
          brokenPackageE2eRefs.push({
            pkgJsonRelPath,
            scriptName,
            target: rawTarget,
            resolvedRelPath: resolvedRel,
          });
        }
      }
    }
  }

  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  if (fs.existsSync(workflowsDir)) {
    for (const ent of fs.readdirSync(workflowsDir, { withFileTypes: true })) {
      if (!ent.isFile() || (!ent.name.endsWith('.yml') && !ent.name.endsWith('.yaml'))) continue;
      const yamlText = fs.readFileSync(path.join(workflowsDir, ent.name), 'utf8');
      for (const step of extractWorkflowStepsForPathAudit(stripYamlComments(yamlText))) {
        const runText = step.runBody
          .split(/\r?\n/)
          .filter((l) => !l.trimStart().startsWith('#'))
          .join('\n');
        for (const m of runText.matchAll(
          /(?:^|[;&|]\s*|\bnode\s+|\btsx\s+)((?:\.\.?\/|(?:scripts|apps|packages|test)\/)[^\s'"`;|&)\\]+\.(?:mjs|cjs|js|ts))\b/gm,
        )) {
          const rawTarget = m[1]!;
          if (rawTarget.includes('$') || rawTarget.includes('*')) continue;
          const joined = step.workingDir ? path.posix.join(step.workingDir, rawTarget) : rawTarget;
          enqueueFile(path.posix.normalize(joined));
        }
      }
    }
  }

  const ciModel = buildCiCoverageModel({ repoRoot });
  for (const testRel of walkAllRepoTestFiles(repoRoot)) {
    if (ciModel.isCovered(testRel)) {
      enqueueFile(testRel);
    }
  }

  while (bfsQueue.length > 0) {
    const currentRel = bfsQueue.shift()!;
    if (!/\.(?:mjs|cjs|js|ts|tsx)$/i.test(currentRel)) continue;
    const abs = path.join(repoRoot, ...currentRel.split('/'));
    let src = '';
    try {
      src = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    for (const spec of extractRelativeEsmSpecifiers(src)) {
      const targetRel = resolveRelativeModuleImport(repoRoot, currentRel, spec);
      if (targetRel) {
        enqueueFile(targetRel);
      }
    }
  }

  const orphanE2eScripts = discoveredE2eScripts.filter((rel) => !visited.has(rel));
  return {
    discoveredE2eScripts,
    orphanE2eScripts,
    brokenPackageE2eRefs,
    reachableScripts: visited,
  };
}

describe('Zero-orphan E2E script governance & run-tests fail-closed routing', () => {
  it('verifies every apps/*/e2e/*.mjs and scripts/*e2e* file is wired to package scripts, workflows, or CI-covered tests with zero broken paths', () => {
    const audit = auditRepoE2eScriptReferences({ repoRoot: REPO_ROOT });

    for (const expectedE2e of [
      'apps/console/e2e/run-e2e.mjs',
      'apps/console/e2e/l3-ux-geometry.mjs',
      'apps/console/e2e/l4-golden.mjs',
      'apps/console/e2e/redteam-security.mjs',
      'apps/console/e2e/visual-geometry.mjs',
      'scripts/e2e-console-inspect.ts',
      'scripts/e2e-console-video-flow.ts',
      'scripts/e2e-oss-and-chaos.mjs',
      'scripts/e2e-probe-g.ts',
    ]) {
      assert.ok(
        audit.discoveredE2eScripts.includes(expectedE2e),
        `Expected E2E script inventory to discover ${expectedE2e}`,
      );
    }
    assert.ok(
      audit.discoveredE2eScripts.filter((p) => p.startsWith('apps/console/e2e/') && p.endsWith('.mjs'))
        .length >= 7,
      'Expected all retained apps/console/e2e/*.mjs browser E2E scripts to be audited',
    );
    assert.deepEqual(
      audit.brokenPackageE2eRefs,
      [],
      `Found broken E2E script paths in package.json scripts:\n` +
        audit.brokenPackageE2eRefs
          .map((b) => `  - ${b.pkgJsonRelPath} [${b.scriptName}]: ${b.target} -> ${b.resolvedRelPath}`)
          .join('\n'),
    );
    assert.deepEqual(
      audit.orphanE2eScripts,
      [],
      `Found orphan E2E scripts not referenced by any package.json script, workflow, or CI-covered test:\n` +
        audit.orphanE2eScripts.map((f) => `  - ${f}`).join('\n'),
    );

    // Self-test 1: synthetic unreferenced E2E `.mjs` / `.ts` scripts MUST be caught
    const withSyntheticOrphans = auditRepoE2eScriptReferences({
      repoRoot: REPO_ROOT,
      extraCandidates: [
        'apps/console/e2e/unwired-regression.mjs',
        'scripts/e2e-unwired-drill.mjs',
      ],
    });
    assert.deepEqual(withSyntheticOrphans.orphanE2eScripts, [
      'apps/console/e2e/unwired-regression.mjs',
      'scripts/e2e-unwired-drill.mjs',
    ]);

    // Self-test 2: detaching `test:e2e:console` from root package.json MUST flag the live runner and suites.
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const sabotagedRootScripts = { ...(rootPkg.scripts ?? {}) };
    delete sabotagedRootScripts['test:e2e:console'];
    const detachedRunE2e = auditRepoE2eScriptReferences({
      repoRoot: REPO_ROOT,
      packageScriptsOverrides: {
        '': sabotagedRootScripts,
      },
    });
    for (const mustBeOrphan of [
      'apps/console/e2e/run-e2e.mjs',
      'apps/console/e2e/l3-ux-geometry.mjs',
      'apps/console/e2e/l4-golden.mjs',
      'apps/console/e2e/redteam-security.mjs',
    ]) {
      assert.ok(
        detachedRunE2e.orphanE2eScripts.includes(mustBeOrphan),
        `Expected ${mustBeOrphan} to be caught as an orphan when unwired from package.json scripts`,
      );
    }
    assert.deepEqual(detachedRunE2e.brokenPackageE2eRefs, []);

    const brokenCanonicalScript = auditRepoE2eScriptReferences({
      repoRoot: REPO_ROOT,
      packageScriptsOverrides: {
        '': {
          ...rootPkg.scripts,
          'test:e2e:console': 'node apps/console/e2e/nonexistent-deleted.mjs',
        },
      },
    });
    assert.deepEqual(brokenCanonicalScript.brokenPackageE2eRefs, [
      {
        pkgJsonRelPath: 'package.json',
        scriptName: 'test:e2e:console',
        target: 'apps/console/e2e/nonexistent-deleted.mjs',
        resolvedRelPath: 'apps/console/e2e/nonexistent-deleted.mjs',
      },
    ]);
  });

  it('routes no-arg / --all / Vitest targets safely in scripts/run-tests.mjs and blocks unauthorized TODO & reasonless bare SKIP in TAP shards', async () => {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    assert.equal(rootPkg.scripts?.test, 'node scripts/run-tests.mjs --all');

    // 1. CLI routing: never allow targetless or `.` invocations to fall through to bare recursive `node --test`
    assert.deepEqual(runTests.resolveRunTestsCliPlan([], REPO_ROOT), { mode: 'all' });
    assert.deepEqual(runTests.resolveRunTestsCliPlan(['--all'], REPO_ROOT), { mode: 'all' });
    assert.deepEqual(runTests.resolveRunTestsCliPlan(['.'], REPO_ROOT), { mode: 'all' });
    assert.equal(runTests.resolveRunTestsCliPlan(['--test-only'], REPO_ROOT).mode, 'error');
    assert.equal(runTests.resolveRunTestsCliPlan(['--all', '--test-only'], REPO_ROOT).mode, 'error');
    assert.equal(runTests.resolveRunTestsCliPlan(['--test-only', '.'], REPO_ROOT).mode, 'error');

    const npmTestTargeted = runTests.resolveRunTestsCliPlan(
      ['--all', 'test/packaging/ci-gate.test.ts'],
      REPO_ROOT,
    );
    assert.equal(npmTestTargeted.mode, 'node-test');
    assert.deepEqual(npmTestTargeted.nodeTargets, ['test/packaging/ci-gate.test.ts']);

    const vitestTargeted = runTests.resolveRunTestsCliPlan(
      ['apps/console/test/core/app-route.test.ts'],
      REPO_ROOT,
    );
    assert.equal(vitestTargeted.mode, 'vitest');
    assert.deepEqual(vitestTargeted.vitestGroups, [
      { appRelDir: 'apps/console', subTargets: ['test/core/app-route.test.ts'] },
    ]);

    const inspectCoreTargeted = runTests.resolveRunTestsCliPlan(
      ['apps/console/e2e/inspect/inspect-regressions.test.ts'],
      REPO_ROOT,
    );
    assert.equal(inspectCoreTargeted.mode, 'node-test');
    assert.deepEqual(inspectCoreTargeted.nodeTargets, [
      'apps/console/e2e/inspect/inspect-regressions.test.ts',
    ]);

    // 2. Real shard + evaluateCoreSuiteOutcome blocks `todo > 0`, `# TODO`, and reasonless bare `# SKIP`
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5264-tap-gate-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'unauthorized-todo.test.ts'),
        [
          "import { it } from 'node:test';",
          "import assert from 'node:assert/strict';",
          "it('real pass', () => { assert.equal(1, 1); });",
          "it('unfinished work', { todo: true }, () => {});",
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'bare-skip.test.ts'),
        [
          "import { it } from 'node:test';",
          "import assert from 'node:assert/strict';",
          "it('real pass', () => { assert.equal(1, 1); });",
          "it('silent bare skip', { skip: true }, () => {});",
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(tmpDir, 'reasoned-skip.test.ts'),
        [
          "import { it } from 'node:test';",
          "import assert from 'node:assert/strict';",
          "it('real pass with literal # SKIP in title', () => { assert.equal(1, 1); });",
          "it('guarded skip', (t) => { t.skip('[CAPABILITY_SKIP] optional binary absent'); });",
        ].join('\n'),
      );

      const shardEnv = { ...runTests.makeCleanEnv(), NODE_TEST_CONTEXT: '1' };
      const supervisor = runTests.createShardSupervisor({ cwd: tmpDir });
      const reporterArg = `--test-reporter=${runTests.LEAF_TAP_REPORTER_URL}`;

      const todoShard = await supervisor.runShard(
        'shard-todo',
        ['--test', '--test-isolation=none', reporterArg, 'unauthorized-todo.test.ts'],
        shardEnv,
        process.execPath,
        { expectedFiles: ['unauthorized-todo.test.ts'] },
      );
      assert.equal(todoShard.code, 0);
      const todoOutcome = runTests.evaluateCoreSuiteOutcome(1, [todoShard]);
      assert.equal(todoOutcome.ok, false, 'Expected unauthorized TODO test to fail closed');
      assert.match(todoOutcome.failClosedReason ?? '', /unauthorized TODO/i);

      const bareSkipShard = await supervisor.runShard(
        'shard-bare-skip',
        ['--test', '--test-isolation=none', reporterArg, 'bare-skip.test.ts'],
        shardEnv,
        process.execPath,
        { expectedFiles: ['bare-skip.test.ts'] },
      );
      assert.equal(bareSkipShard.code, 0);
      const bareSkipOutcome = runTests.evaluateCoreSuiteOutcome(1, [bareSkipShard]);
      assert.equal(bareSkipOutcome.ok, false, 'Expected reasonless bare SKIP to fail closed');
      assert.match(bareSkipOutcome.failClosedReason ?? '', /reasonless bare SKIP/i);

      const reasonedSkipShard = await supervisor.runShard(
        'shard-reasoned-skip',
        ['--test', '--test-isolation=none', reporterArg, 'reasoned-skip.test.ts'],
        shardEnv,
        process.execPath,
        { expectedFiles: ['reasoned-skip.test.ts'] },
      );
      assert.equal(reasonedSkipShard.code, 0, reasonedSkipShard.err);
      const reasonedOutcome = runTests.evaluateCoreSuiteOutcome(1, [reasonedSkipShard]);
      assert.equal(reasonedOutcome.ok, true, reasonedOutcome.failClosedReason ?? '');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

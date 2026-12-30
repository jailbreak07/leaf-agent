#!/usr/bin/env node
// Cross-platform test runner for `npm test` and `npm run test:core`.
// Strips inherited LEAF_*/FEISHU_* env vars and guards Linux-only cgroup CPU probing.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { tap } from 'node:test/reporters';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseRustTestArgs, runRustTests, selectRustTestTargets } from './run-rust-tests.mjs';
import { LIVE_LEAF_POLLUTION_ENV_KEYS, scrubLiveLeafEnv } from '../packages/platform/src/index.ts';
import {
  computeReverseDependencyClosure,
  loadWorkspaceDeclaredGraph,
  WORKSPACE_SCOPE,
} from '../test/ratchets/workspace-dag.ts';

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF_SCRIPT_PATH), '..');
const INITIAL_PLATFORM = process.platform;
export const LEAF_TAP_REPORTER_URL = pathToFileURL(SELF_SCRIPT_PATH).href;
// Reuse the same real PSI sample for runner children and standalone node --test fixtures.
const idlePsiPath = path.join(REPO_ROOT, 'packages/runner/test/helpers/idle-psi.txt');
export const IDLE_PSI_PATHS = Object.freeze({ psiCpuPath: idlePsiPath, psiMemoryPath: idlePsiPath });
export const IDLE_PSI_ENV = Object.freeze({ LEAF_PSI_CPU_PATH: idlePsiPath, LEAF_PSI_MEMORY_PATH: idlePsiPath });

const DRAIN_GUARD_URL = `${LEAF_TAP_REPORTER_URL}#drain`;
const DRAIN_GUARD_ARG = `--import=${DRAIN_GUARD_URL}`;
const SOURCE_CONDITION_ARG = '--conditions=@leaf/source';
const DRAIN_TIMEOUT_MS = 5_000;
const TAP_COMPLETED_FILES_RE = /^# leaf_completed_files \d+\r?$/m;
// Capture real timers before any test can install mock timers on globalThis.
const nativeSetTimeout = globalThis.setTimeout;
const nativeClearTimeout = globalThis.clearTimeout;

// Node waits for beforeExit to end the reporter stream, so a leaked server can
// prevent even the TAP summary. Preload a root hook in the actual test process
// (one per file under process isolation, one per shard otherwise).
if (import.meta.url === DRAIN_GUARD_URL) {
  const files = process.argv.slice(1);
  after(() => {
    nativeSetTimeout(() => {
      const resources = process.getActiveResourcesInfo().join(', ');
      const target = files.length === 1 ? files[0] : `${files.length} files`;
      try {
        fs.writeSync(2, `[run-tests] Handle drain timed out ${DRAIN_TIMEOUT_MS}ms after completing ${target}. ` +
          `Active resources: ${resources}\n`);
      } finally {
        process.exit(1);
      }
    }, DRAIN_TIMEOUT_MS).unref();
  });
}

const EXTRA_SCRUB_PREFIXES = ['FEISHU_'];
const PROXY_SCRUB_UPPER_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_USE_ENV_PROXY',
]);

// Every child launched by this runner shares one short-lived V8 compile-cache
// directory. Keeping it outside any per-test HOME is important because many
// CLI fixtures intentionally replace HOME for isolation.
const ownedCompileCacheDirs = new Map();

export function resolveSharedCompileCacheDir(baseEnv = process.env) {
  if (baseEnv.NODE_DISABLE_COMPILE_CACHE) return '';
  const inherited = baseEnv.NODE_COMPILE_CACHE?.trim();
  if (inherited) return inherited;
  const tmpRoot = baseEnv.TMPDIR?.trim() || os.tmpdir();
  const existing = ownedCompileCacheDirs.get(tmpRoot);
  if (existing) return existing;
  try {
    const ownedCompileCacheDir = fs.mkdtempSync(path.join(tmpRoot, `leaf-run-tests-v8-${process.pid}-`));
    ownedCompileCacheDirs.set(tmpRoot, ownedCompileCacheDir);
    process.once('exit', () => {
      try {
        fs.rmSync(ownedCompileCacheDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup. A cache left by an interrupted test run is harmless.
      }
    });
    return ownedCompileCacheDir;
  } catch {
    return '';
  }
}

function hasExplicitFastSqliteSetting(env = process.env) {
  return Object.prototype.hasOwnProperty.call(env, 'LEAF_TEST_FAST_SQLITE') &&
    env.LEAF_TEST_FAST_SQLITE !== undefined &&
    env.LEAF_TEST_FAST_SQLITE !== '1';
}

function withFastSqlite(env, inheritedEnv = process.env) {
  if (hasExplicitFastSqliteSetting(inheritedEnv) || hasExplicitFastSqliteSetting(env)) {
    return env;
  }
  return { ...env, LEAF_TEST_FAST_SQLITE: '1' };
}

export function makeCleanEnv(allowKeys = [], baseEnv = process.env) {
  const allow = new Set(allowKeys);
  const allowUpper = new Set([...allow].map((k) => String(k).toUpperCase()));
  const env = scrubLiveLeafEnv(baseEnv, allowKeys, EXTRA_SCRUB_PREFIXES);
  // Strip inherited host proxy variables (case-insensitively across POSIX & Windows)
  // so hermetic offline tests never leak local requests through ambient proxies.
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (PROXY_SCRUB_UPPER_KEYS.has(upper) && !allow.has(key) && !allowUpper.has(upper)) {
      delete env[key];
    }
  }
  // Strip inherited NODE_TEST_CONTEXT (e.g. 'child-v8' when nested inside `node --test`)
  // so process-isolated `node --test` spawns never hit Node's recursive-run skip warning.
  delete env.NODE_TEST_CONTEXT;
  // A nested test shell is not the live agent session. These markers
  // require bound instance routing in ctx even after LEAF_* was scrubbed.
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_SESSION_ID;
  for (const key of LIVE_LEAF_POLLUTION_ENV_KEYS) {
    if (key in env && !allow.has(key)) {
      throw new Error(`[run-tests] Fail-closed guard: live env var ${key} survived scrubbing`);
    }
  }
  if (!env.NODE_DISABLE_COMPILE_CACHE && !env.NODE_COMPILE_CACHE) {
    const sharedCompileCacheDir = resolveSharedCompileCacheDir(baseEnv);
    if (sharedCompileCacheDir) env.NODE_COMPILE_CACHE = sharedCompileCacheDir;
  }
  return { ...IDLE_PSI_ENV, ...env };
}

function hasNoTestIsolationArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--test-isolation=none') return true;
    if (args[i] === '--test-isolation' && args[i + 1] === 'none') return true;
  }
  return false;
}

export function hasTestConcurrencyArg(args = []) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
      return true;
    }
  }
  return false;
}

export function detectEffectiveCpus() {
  let effCpus = os.availableParallelism();
  if (process.platform !== 'linux') return effCpus;
  try {
    const cg = fs.readFileSync('/proc/self/cgroup', 'utf8').trim().split(':').pop();
    if (!cg) return effCpus;
    let cur = `/sys/fs/cgroup${cg}`;
    while (cur.startsWith('/sys/fs/cgroup')) {
      const p = `${cur}/cpu.max`;
      if (fs.existsSync(p)) {
        const [q, per] = fs.readFileSync(p, 'utf8').trim().split(' ');
        if (q !== 'max' && Number(per) > 0) {
          effCpus = Math.min(effCpus, Math.max(1, Math.floor(Number(q) / Number(per))));
        }
      }
      const next = cur.slice(0, cur.lastIndexOf('/'));
      if (next === cur) break;
      cur = next;
    }
  } catch {
    // Fallback to os.availableParallelism()
  }
  return effCpus;
}

const PI_AI_DEPENDENT_TESTS = new Set([
  'test/contracts/live-event-stream.contract.test.ts',
  'test/contracts/live-execution-e2e.contract.test.ts',
  'test/contracts/multi-turn-compact-memory.contract.test.ts',
  'packages/cli/test/runner-backoff-routing.test.ts',
  'packages/cli/test/runner-circuit-breaker.test.ts',
  'packages/runner/test/api-retry-spend.test.ts',
  'packages/runner/test/fix-pack-1.test.ts',
  'packages/runner/test/history-sanitizer.test.ts',
  'packages/runner/test/key-pool-failover.test.ts',
  'packages/runner/test/m4d-regressions.test.ts',
  'packages/runner/test/provider-multimodal.test.ts',
  'packages/runner/test/real-llm-tools.test.ts',
  'packages/runner/test/prompt-delivery-and-compact.test.ts',
  'packages/runner/test/prompt-compact-and-streaming.test.ts',
]);

function hasPiAiRuntime() {
  const envPath = process.env.LEAF_PI_AI_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return true;
  try {
    import.meta.resolve('@earendil-works/pi-ai');
    return true;
  } catch {
    return false;
  }
}

const dirs = [
  'apps/console/e2e/inspect',
  'packages/adapter-dingtalk/test',
  'packages/adapter-feishu/test',
  'packages/cli/test',
  'packages/execd/test',
  'packages/gateway/test',
  'packages/kernel/test',
  'packages/node/test',
  'packages/platform/test',
  'packages/runner/test',
  'packages/store/test',
  'test',
  'test/conformance',
];

export const CORE_TEST_DIRS = Object.freeze([...dirs]);

export const HARNESS_TEST_DIRS = Object.freeze([
  'packages/harness/test',
  'test/harness-conformance',
]);

export const RATCHET_TEST_DIRS = Object.freeze(['test/ratchets']);
const CORE_EXCLUDE_DIRS = Object.freeze([
  ...HARNESS_TEST_DIRS,
  ...RATCHET_TEST_DIRS,
]);

function normalizeRelPosix(relPath) {
  return relPath.replaceAll('\\', '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
}

function isIgnoredSegment(segment) {
  return segment.startsWith('.') || segment === 'node_modules' || segment === 'dist';
}

function isUnderDir(relPosix, dirPosix) {
  return relPosix === dirPosix || relPosix.startsWith(`${dirPosix}/`);
}

export function isPathCoveredBySuiteDirs(relPath, suiteDirs, excludeDirs = []) {
  const norm = normalizeRelPosix(relPath);
  if (!norm.endsWith('.test.ts')) return false;
  const segments = norm.split('/');
  if (segments.some((seg) => !seg || isIgnoredSegment(seg))) return false;
  const excluded = excludeDirs.map(normalizeRelPosix);
  if (excluded.some((ex) => isUnderDir(norm, ex))) return false;
  return suiteDirs.map(normalizeRelPosix).some((dir) => isUnderDir(norm, dir));
}

export function discoverSuiteTestFiles(repoRoot, suiteDirs, excludeDirs = []) {
  const excluded = excludeDirs.map(normalizeRelPosix);
  const found = new Set();

  const walk = (absDir, relDir) => {
    if (!fs.existsSync(absDir)) return;
    if (excluded.some((ex) => isUnderDir(relDir, ex))) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (isIgnoredSegment(entry.name)) continue;
      const childRel = `${relDir}/${entry.name}`;
      if (excluded.some((ex) => isUnderDir(childRel, ex))) continue;
      const childAbs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
      } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        found.add(childRel);
      }
    }
  };

  for (const rawDir of suiteDirs) {
    const relDir = normalizeRelPosix(rawDir);
    if (!relDir) continue;
    walk(path.join(repoRoot, ...relDir.split('/')), relDir);
  }

  return [...found].sort();
}

export function discoverCoreSuiteTestFiles(repoRoot = REPO_ROOT) {
  // Include the separately run ratchets so coverage tooling can account for every file.
  // executeCoreSuite uses discoverRunnableCoreSuiteTestFiles below.
  return discoverSuiteTestFiles(repoRoot, CORE_TEST_DIRS, HARNESS_TEST_DIRS);
}

function discoverRunnableCoreSuiteTestFiles(repoRoot = REPO_ROOT) {
  return discoverSuiteTestFiles(repoRoot, CORE_TEST_DIRS, CORE_EXCLUDE_DIRS);
}

export function discoverHarnessSuiteTestFiles(repoRoot = REPO_ROOT) {
  return discoverSuiteTestFiles(repoRoot, HARNESS_TEST_DIRS);
}

export function parseTapSummaryCount(out, key) {
  const re = new RegExp(`^# ${key} ([0-9]+)\\r?$`, 'gm');
  let last = 0;
  for (const match of out.matchAll(re)) {
    last = Number(match[1]);
  }
  return last;
}

export function resolveCoreShardCount(effCpus) {
  const normalized = Number.isFinite(effCpus) && effCpus >= 1 ? Math.floor(effCpus) : 1;
  return Math.max(1, Math.min(8, normalized));
}

/**
 * Parse the optional CI matrix shard selector. The selector is deliberately
 * independent from the in-process CPU shard count. `i/n` means that this
 * invocation owns the i-th weighted partition out of n, with both numbers
 * using the human-facing one-based form.
 */
export function parseCoreShardSpec(raw = process.env.LEAF_TEST_CORE_SHARD) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value === '1/1') return { index: 0, count: 1, raw: '1/1' };
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) {
    throw new Error(
      `[run-tests] Invalid LEAF_TEST_CORE_SHARD=${JSON.stringify(value)}; expected one-based i/n (for example 1/3)`,
    );
  }
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || count < 1 || index < 1 || index > count) {
    throw new Error(
      `[run-tests] Invalid LEAF_TEST_CORE_SHARD=${JSON.stringify(value)}; shard must satisfy 1 <= i <= n`,
    );
  }
  return { index: index - 1, count, raw: value };
}

export function buildDefaultConcurrencyArgs(args = [], effCpus = detectEffectiveCpus()) {
  if (hasTestConcurrencyArg(args)) return [];
  return [`--test-concurrency=${resolveCoreShardCount(effCpus)}`];
}

export function normalizeTestFileIdentity(rawFile, baseDir = process.cwd(), platform = INITIAL_PLATFORM) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) return '';
  let candidate = rawFile.trim();
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      // keep raw candidate if URL parsing fails
    }
  }
  const abs = path.isAbsolute(candidate) ? candidate : path.resolve(baseDir, candidate);
  let resolved = abs;
  try {
    resolved = fs.realpathSync(abs);
  } catch {
    resolved = path.resolve(abs);
  }
  const slashNormalized = resolved.replaceAll('\\', '/');
  return platform === 'win32' ? slashNormalized.toLowerCase() : slashNormalized;
}

export function parseTapCompletedFiles(out) {
  const files = new Set();
  for (const match of out.matchAll(/^# leaf_completed_file (.+?)\r?$/gm)) {
    const norm = match[1]?.trim();
    if (norm) files.add(norm);
  }
  return files;
}

export function parseTapFileDurations(out) {
  const durations = new Map();
  if (typeof out !== 'string' || !out) return durations;
  for (const match of out.matchAll(/^# leaf_file_duration_ms ([0-9]+) (.+?)\r?$/gm)) {
    const ms = Number(match[1]);
    const norm = match[2]?.trim();
    if (norm && Number.isFinite(ms) && ms >= 0) {
      durations.set(norm, ms);
    }
  }
  return durations;
}

export function extractTapTodoLines(out) {
  if (typeof out !== 'string' || !out) return [];
  return out
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:not )?ok \d+\b.*(?<!\\)# TODO\b/i.test(line));
}

export function extractTapBareSkipLines(out) {
  if (typeof out !== 'string' || !out) return [];
  return out
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:not )?ok \d+\b.*(?<!\\)# SKIP\s*$/i.test(line));
}

export default async function* leafTapReporter(source) {
  const enqueuedByFile = new Map();
  const settledByFile = new Map();
  const durationMsByFile = new Map();
  async function* tee() {
    for await (const ev of source) {
      const rawFile = ev?.data?.file;
      if (typeof rawFile === 'string' && rawFile.length > 0 && ev?.data?.nesting === 0) {
        const norm = normalizeTestFileIdentity(rawFile);
        if (norm) {
          if (ev.type === 'test:enqueue') {
            enqueuedByFile.set(norm, (enqueuedByFile.get(norm) ?? 0) + 1);
          } else if (ev.type === 'test:complete') {
            settledByFile.set(norm, (settledByFile.get(norm) ?? 0) + 1);
            const dur = Number(ev?.data?.details?.duration_ms);
            // Process isolation forwards inner events with entryFile. The outer
            // file completion already includes those suites and process startup.
            if (!ev.data.entryFile && Number.isFinite(dur) && dur >= 0) {
              durationMsByFile.set(norm, (durationMsByFile.get(norm) ?? 0) + dur);
            }
          }
        }
      }
      yield ev;
    }
  }
  for await (const chunk of tap(tee())) {
    yield chunk;
  }
  let completedCount = 0;
  for (const [normFile, enqueued] of enqueuedByFile.entries()) {
    const settled = settledByFile.get(normFile) ?? 0;
    if (enqueued > 0 && settled === enqueued) {
      completedCount += 1;
      const durMs = Math.round(durationMsByFile.get(normFile) ?? 0);
      yield `# leaf_completed_file ${normFile}\n`;
      yield `# leaf_file_duration_ms ${durMs} ${normFile}\n`;
    }
  }
  yield `# leaf_completed_files ${completedCount}\n`;
}

export function evaluateCoreSuiteOutcome(allFilesCount, results) {
  const sum = (k) => results.reduce((s, r) => s + (r[k] ?? 0), 0);
  const shardTodoCount = (r) => Math.max(r.todo ?? 0, parseTapSummaryCount(r.out ?? '', 'todo'));
  const shardTodoLines = (r) =>
    Array.isArray(r.todoLines) ? r.todoLines : extractTapTodoLines(r.out ?? '');
  const shardBareSkipLines = (r) =>
    Array.isArray(r.bareSkipLines) ? r.bareSkipLines : extractTapBareSkipLines(r.out ?? '');
  const totalTests = sum('tests');
  const totalPass = sum('pass');
  const totalFail = sum('fail');
  const totalSkipped = sum('skipped');
  const totalCancelled = sum('cancelled');
  const totalTodo = results.reduce((s, r) => s + shardTodoCount(r), 0);
  const todoShards = results.filter((r) => shardTodoCount(r) > 0 || shardTodoLines(r).length > 0);
  const bareSkipShards = results.filter((r) => shardBareSkipLines(r).length > 0);
  const todoShardSet = new Set(todoShards);
  const bareSkipShardSet = new Set(bareSkipShards);
  const incompleteShards = results.filter((r) => {
    if (Array.isArray(r.expectedFiles)) {
      const missingCount = Array.isArray(r.missingFiles)
        ? r.missingFiles.length
        : Math.max(0, r.expectedFiles.length - (r.completedFileCount ?? 0));
      return missingCount > 0 || (r.completedFileCount ?? 0) !== r.expectedFiles.length;
    }
    if (typeof r.expectedFileCount === 'number') {
      return (r.completedFileCount ?? 0) !== r.expectedFileCount;
    }
    return false;
  });
  const incompleteShardSet = new Set(incompleteShards);
  const allShardsTrackFiles =
    results.length > 0 &&
    results.every((r) => Array.isArray(r.expectedFiles) || typeof r.expectedFileCount === 'number');
  const totalCompletedFiles = sum('completedFileCount');
  const nonZeroExitShards = results.filter((r) => r.code !== 0);
  const failedShards = results.filter(
    (r) =>
      r.code !== 0 ||
      r.fail > 0 ||
      (r.cancelled ?? 0) > 0 ||
      todoShardSet.has(r) ||
      bareSkipShardSet.has(r) ||
      incompleteShardSet.has(r),
  );
  const emptyShards = results.filter((r) => r.tests === 0 || (r.pass === 0 && r.fail === 0));
  const formatIncompleteShards = () =>
    incompleteShards
      .map((s) => {
        const exp = Array.isArray(s.expectedFiles) ? s.expectedFiles.length : s.expectedFileCount;
        const done = s.completedFileCount ?? 0;
        const sample =
          Array.isArray(s.missingFiles) && s.missingFiles.length > 0
            ? ` [missing: ${s.missingFiles.slice(0, 3).join(', ')}${s.missingFiles.length > 3 ? ', ...' : ''}]`
            : '';
        return `${s.name} (${done}/${exp})${sample}`;
      })
      .join('; ');
  const firstTodoSample = todoShards.flatMap((s) => shardTodoLines(s))[0]?.trim() ?? '';
  const firstBareSkipSample = bareSkipShards.flatMap((s) => shardBareSkipLines(s))[0]?.trim() ?? '';
  const failClosedReason =
    allFilesCount === 0
      ? 'discovered 0 core test files'
      : results.length === 0
        ? 'executed 0 shards'
        : totalFail > 0
          ? `reported ${totalFail} failing test(s)`
          : totalCancelled > 0
            ? `reported ${totalCancelled} cancelled test(s)`
            : nonZeroExitShards.length > 0
              ? `${nonZeroExitShards.length} shard(s) exited non-zero`
              : todoShards.length > 0
                ? `reported unauthorized TODO test(s) across ${todoShards.length} shard(s) (todo=${totalTodo}${firstTodoSample ? `: ${firstTodoSample}` : ''})`
                : bareSkipShards.length > 0
                  ? `reported reasonless bare SKIP directive(s) across ${bareSkipShards.length} shard(s): ${firstBareSkipSample}`
                  : incompleteShards.length > 0
                    ? `${incompleteShards.length} shard(s) completed fewer files than scheduled (possible early process.exit(0)): ${formatIncompleteShards()}`
                    : allShardsTrackFiles && totalCompletedFiles !== allFilesCount
                      ? `completed ${totalCompletedFiles}/${allFilesCount} scheduled core test files`
                      : totalTests === 0
                        ? 'executed 0 tests across all shards'
                        : totalPass === 0
                          ? `passed 0 tests across all shards (${totalSkipped} skipped)`
                          : emptyShards.length > 0
                            ? `${emptyShards.length} empty/all-skipped shard(s): ${emptyShards.map((s) => s.name).join(', ')}`
                            : null;
  return {
    ok: failClosedReason === null,
    failClosedReason,
    totalTests,
    totalPass,
    totalFail,
    totalSkipped,
    totalCancelled,
    totalTodo,
    totalCompletedFiles,
    failedShards,
    emptyShards,
    incompleteShards,
    todoShards,
    bareSkipShards,
  };
}

function parseTestTimeoutArgMs(args = []) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg.startsWith('--test-timeout=')) {
      const n = Number(arg.slice('--test-timeout='.length));
      if (Number.isFinite(n) && n > 0) return n;
    } else if (arg === '--test-timeout' && i + 1 < args.length) {
      const n = Number(args[i + 1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return 0;
}

export function createShardSupervisor(options = {}) {
  const spawnFn = options.spawn ?? spawn;
  const cwd = options.cwd ?? REPO_ROOT;
  const killGraceMs =
    typeof options.killGraceMs === 'number' && Number.isFinite(options.killGraceMs) && options.killGraceMs >= 0
      ? options.killGraceMs
      : 500;
  const postTapDrainTimeoutMs =
    typeof options.postTapDrainTimeoutMs === 'number' &&
    Number.isFinite(options.postTapDrainTimeoutMs) &&
    options.postTapDrainTimeoutMs >= 0
      ? options.postTapDrainTimeoutMs
      : DRAIN_TIMEOUT_MS;
  const configuredIdleTimeoutMs =
    typeof options.idleTimeoutMs === 'number' && Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs >= 0
      ? options.idleTimeoutMs
      : null;
  const activeChildren = new Set();
  let shuttingDown = false;

  const killAll = (signal = 'SIGTERM') => {
    for (const child of [...activeChildren]) {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
      } catch {
        // Ignore already-exited child
      }
    }
  };

  const runShard = (name, args, env, execPath = process.execPath, shardOptions = {}) =>
    new Promise((resolve) => {
      const expectedFiles = Array.isArray(shardOptions?.expectedFiles)
        ? [...shardOptions.expectedFiles]
        : null;
      const buildFileAccounting = (tapOut) => {
        if (!expectedFiles) return {};
        const completedSet = parseTapCompletedFiles(tapOut);
        const missingFiles = expectedFiles.filter(
          (rel) => !completedSet.has(normalizeTestFileIdentity(rel, cwd)),
        );
        return {
          expectedFiles,
          expectedFileCount: expectedFiles.length,
          completedFileCount: expectedFiles.length - missingFiles.length,
          missingFiles,
        };
      };

      const shardStartedAt = performance.now();
      let settled = false;
      let pipeTimer;
      let postTapTimer;
      let idleTimer;
      let forceKillTimer;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        nativeClearTimeout(pipeTimer);
        nativeClearTimeout(postTapTimer);
        nativeClearTimeout(idleTimer);
        nativeClearTimeout(forceKillTimer);
        resolve({ ...result, wallMs: Math.round(performance.now() - shardStartedAt) });
      };

      let p;
      try {
        const guardedArgs = args.includes('--test') ? [SOURCE_CONDITION_ARG, DRAIN_GUARD_ARG, ...args] : args;
        p = spawnFn(execPath, guardedArgs, { cwd, env });
      } catch (spawnErr) {
        finish({
          name,
          code: 1,
          tests: 0,
          pass: 0,
          fail: 0,
          skipped: 0,
          cancelled: 0,
          todo: 0,
          todoLines: [],
          bareSkipLines: [],
          ...buildFileAccounting(''),
          out: '',
          err: spawnErr instanceof Error ? spawnErr.message : String(spawnErr),
        });
        return;
      }

      activeChildren.add(p);
      let out = '';
      let err = '';
      const parsedTestTimeoutMs = parseTestTimeoutArgMs(args);
      const effectiveIdleTimeoutMs =
        typeof shardOptions?.idleTimeoutMs === 'number' && Number.isFinite(shardOptions.idleTimeoutMs) && shardOptions.idleTimeoutMs >= 0
          ? shardOptions.idleTimeoutMs
          : configuredIdleTimeoutMs !== null
            ? configuredIdleTimeoutMs
            : parsedTestTimeoutMs > 0
              ? Math.max(120_000, parsedTestTimeoutMs * 2 + 15_000)
              : 0;

      const terminateLingeringShard = (diagnostic) => {
        if (settled) return;
        err += `\n${diagnostic}\n`;
        try {
          if (p.exitCode === null && p.signalCode === null) {
            p.kill('SIGTERM');
            forceKillTimer = nativeSetTimeout(() => {
              try {
                if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
              } catch {
                // Ignore already-exited child
              }
            }, killGraceMs);
            forceKillTimer.unref?.();
          }
        } catch {
          // Ignore already-exited child
        }
        p.stdout?.destroy();
        p.stderr?.destroy();
        onClose(1);
      };

      const resetIdleTimer = () => {
        if (settled || effectiveIdleTimeoutMs <= 0) return;
        nativeClearTimeout(idleTimer);
        idleTimer = nativeSetTimeout(() => {
          terminateLingeringShard(
            `[run-tests] ${name} produced no output for ${effectiveIdleTimeoutMs}ms. Check for deadlocked tests or child processes holding stdio pipes open.`,
          );
        }, effectiveIdleTimeoutMs);
      };

      const armPostTapDrainTimer = () => {
        if (settled || postTapTimer || postTapDrainTimeoutMs <= 0) return;
        postTapTimer = nativeSetTimeout(() => {
          terminateLingeringShard(
            `[run-tests] ${name} failed to close ${postTapDrainTimeoutMs}ms after TAP stream completed. Check for leaked handles or child processes holding pipes open.`,
          );
        }, postTapDrainTimeoutMs);
      };

      resetIdleTimer();

      p.stdout?.on('data', (d) => {
        out += d;
        resetIdleTimer();
        if (!postTapTimer && TAP_COMPLETED_FILES_RE.test(out)) {
          armPostTapDrainTimer();
        }
      });
      p.stderr?.on('data', (d) => {
        err += d;
        resetIdleTimer();
      });
      p.on('error', (spawnErr) => {
        activeChildren.delete(p);
        const msg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
        finish({
          name,
          code: 1,
          tests: 0,
          pass: 0,
          fail: 0,
          skipped: 0,
          cancelled: 0,
          todo: parseTapSummaryCount(out, 'todo'),
          todoLines: extractTapTodoLines(out),
          bareSkipLines: extractTapBareSkipLines(out),
          ...buildFileAccounting(out),
          out,
          err: err ? `${err}\n${msg}` : msg,
        });
      });
      const onClose = (code) => {
        if (settled) return;
        activeChildren.delete(p);
        finish({
          name,
          code: code ?? 1,
          tests: parseTapSummaryCount(out, 'tests'),
          pass: parseTapSummaryCount(out, 'pass'),
          fail: parseTapSummaryCount(out, 'fail'),
          skipped: parseTapSummaryCount(out, 'skipped'),
          cancelled: parseTapSummaryCount(out, 'cancelled'),
          todo: parseTapSummaryCount(out, 'todo'),
          todoLines: extractTapTodoLines(out),
          bareSkipLines: extractTapBareSkipLines(out),
          ...buildFileAccounting(out),
          out,
          err,
        });
      };
      p.once('close', onClose);
      // Descendants can inherit the pipes and keep 'close' pending even after
      // the test process exits. Allow queued TAP output to flush, then fail.
      p.once('exit', () => {
        if (settled) return;
        pipeTimer = nativeSetTimeout(() => {
          err += `\n[run-tests] ${name} stdio drain timed out ${DRAIN_TIMEOUT_MS}ms after exit. Check for child processes holding pipes open.\n`;
          p.stdout?.destroy();
          p.stderr?.destroy();
          onClose(1);
        }, DRAIN_TIMEOUT_MS);
      });

      if (shuttingDown) {
        killAll('SIGTERM');
      }
    });

  const installSignalHandlers = (proc = process, exitFn = (code) => proc.exit(code)) => {
    const onSignal = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      killAll(signal);
      const exitCode = signal === 'SIGINT' ? 130 : 143;
      if (activeChildren.size === 0) {
        exitFn(exitCode);
        return;
      }
      let exited = false;
      const done = () => {
        if (exited) return;
        exited = true;
        clearTimeout(forceTimer);
        exitFn(exitCode);
      };
      const forceTimer = setTimeout(() => {
        killAll('SIGKILL');
        done();
      }, killGraceMs);
      forceTimer.unref?.();
      const checkDone = () => {
        if (activeChildren.size === 0) done();
      };
      for (const child of [...activeChildren]) {
        child.once('close', checkDone);
        child.once('error', checkDone);
      }
    };

    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    proc.on('SIGINT', onSigint);
    proc.on('SIGTERM', onSigterm);
    return () => {
      proc.off('SIGINT', onSigint);
      proc.off('SIGTERM', onSigterm);
    };
  };

  return {
    activeChildren,
    runShard,
    killAll,
    installSignalHandlers,
  };
}

export const CORE_FILE_WEIGHTS = Object.freeze({
  'packages/cli/test/local-lifecycle-and-worktree-gc.test.ts': 85220,
  'packages/execd/test/delegate-provider-adapters.test.ts': 80290,
  'packages/cli/test/remote-cas-sync-and-deliverables.test.ts': 72410,
  'packages/gateway/test/remote-cas-lifecycle-and-atomicity.test.ts': 68160,
  'packages/gateway/test/issue-diff-route.test.ts': 52860,
  'packages/cli/test/coldstart-and-setup.test.ts': 51170,
  'packages/cli/test/setup-doctor-and-providers.test.ts': 49880,
  'packages/execd/test/delegate-rpc-runner.test.ts': 44010,
  'packages/cli/test/node-pairing-and-connect.test.ts': 41310,
  'packages/runner/test/owner-reply-progress.test.ts': 36320,
  'packages/gateway/test/onboarding-cli-models-and-cache.test.ts': 32750,
  'packages/runner/test/multiharness-driver-routing.test.ts': 31990,
  'packages/cli/test/remote-session-and-worktree-leases.test.ts': 30040,
  'packages/runner/test/persistent-session-and-contention.test.ts': 26940,
  'packages/cli/test/leaf-settings.test.ts': 24470,
  'packages/cli/test/ctx-bin-and-parity.test.ts': 22840,
  'apps/console/e2e/inspect/inspect-regressions.test.ts': 19510,
  'packages/cli/test/local-inline.test.ts': 19000,
  'test/e2e-oss-and-chaos.test.ts': 17800,
  'packages/execd/test/background-tasks-recovery.test.ts': 17040,
  'test/contracts/core-blackbox.contract.test.ts': 16940,
  'packages/execd/test/worktree-archive-and-remediation.test.ts': 13730,
  'packages/cli/test/runner-auth-slots-and-resilience.test.ts': 13620,
  'packages/execd/test/background-tasks-lifecycle.test.ts': 12730,
  'packages/cli/test/ctx-delegate-contracts.test.ts': 12250,
  'packages/runner/test/turn-settlement-and-watchdog.test.ts': 11440,
  'packages/execd/test/worktree-gc-and-scan.test.ts': 11300,
  'packages/cli/test/runner-dispatch-and-reconnect.test.ts': 10910,
  'packages/runner/test/execution-lease-and-compact-snapshots.test.ts': 10860,
  'test/ratchets/architecture-ratchets.test.ts': 10850,
  'packages/execd/test/worktree-checkout-and-trust.test.ts': 10830,
  'packages/cli/test/node-dispatch-cutover-and-leafsig.test.ts': 10730,
  'packages/runner/test/turn-telemetry-and-watchdog.test.ts': 10400,
  'packages/gateway/test/remote-cas-gitsync.test.ts': 9870,
  'packages/cli/test/ctx-cli-bg-polymorphic-and-capacity.test.ts': 9770,
  'packages/gateway/test/ui-prefs.test.ts': 9290,
  'test/walkthrough-recorder.test.ts': 8540,
  'packages/cli/test/leaf-export.test.ts': 8530,
  'test/contracts/full-system.contract.test.ts': 8160,
  'packages/gateway/test/remote-cas-policy-and-workspace.test.ts': 8040,
  'packages/kernel/test/scheduler-wakeup-and-draining.test.ts': 7870,
  'packages/gateway/test/workspace-lifecycle-and-discovery.test.ts': 7230,
  'packages/execd/test/delegate-persistent-pool.test.ts': 7120,
  'packages/execd/test/worktree.test.ts': 6910,
  'packages/gateway/test/workspace-history.test.ts': 6800,
  'packages/execd/test/worktree-locks-and-port-leases.test.ts': 6520,
  'packages/runner/test/usage-accounting-and-spend-ledger.test.ts': 6400,
  'packages/kernel/test/inbox-delivery-and-waits.test.ts': 6260,
  'packages/gateway/test/actor-bootstrap-and-feed.test.ts': 6200,
  'packages/execd/test/execd-daemon.test.ts': 5860,
  'packages/gateway/test/workspace-reset-and-history-epoch.test.ts': 5740,
  'packages/kernel/test/friction-digest.test.ts': 5660,
  'packages/kernel/test/actor-lifecycle-and-bootstrap.test.ts': 5410,
  'test/contracts/multi-turn-compact-memory.contract.test.ts': 5380,
  'packages/gateway/test/api-spend.test.ts': 5380,
  'packages/execd/test/sandbox-strict-admission-and-adversarial.test.ts': 5340,
  'packages/kernel/test/m4d-regressions.test.ts': 5250,
  'packages/runner/test/context-pressure-and-compact-guards.test.ts': 5140,
  'packages/gateway/test/uploads.test.ts': 5120,
  'packages/adapter-feishu/test/inbound-media-retry.test.ts': 5000,
  'packages/gateway/test/onboarding-provider-keys.test.ts': 4970,
  'packages/runner/test/slot-quarantine-and-cooldown-isolation.test.ts': 4920,
  'packages/runner/test/delegate-runner-wiring.test.ts': 4900,
  'packages/node/test/wss-reconnect-and-fencing.test.ts': 4890,
  'packages/runner/test/runner-e2e.test.ts': 4880,
  'packages/cli/test/ctx-post-and-issue-say.test.ts': 4850,
  'packages/cli/test/ctx-cli-timers.test.ts': 4840,
  'packages/gateway/test/deliverable-view.test.ts': 4800,
  'packages/kernel/test/turn-attempts-and-lease-epoch.test.ts': 4780,
  'test/conformance/conformance.test.ts': 4720,
  'packages/kernel/test/deterministic-state-machine-sim.test.ts': 4680,
  'packages/node/test/multi-node-reconnect-and-cas-stress.test.ts': 4630,
  'packages/adapter-feishu/test/websocket-and-pairing.test.ts': 4610,
  'packages/runner/test/worker-lifecycle-and-worktree-gc.test.ts': 4610,
  'packages/runner/test/persistent-worker-lifecycle.test.ts': 4560,
  'packages/cli/test/ctx-cli-ergonomics-and-hints.test.ts': 4520,
  'packages/cli/test/ctx-worktree-ownership-and-rollback.test.ts': 4490,
  'packages/kernel/test/wal-checkpointer.test.ts': 4480,
  'packages/gateway/test/lease-reconcile-and-reauth-lifecycle.test.ts': 4470,
  'packages/gateway/test/deliverables-access-and-streaming.test.ts': 4370,
  'packages/runner/test/agy-cli-driver.test.ts': 4370,
  'packages/gateway/test/owner-rail-and-issue-projections.test.ts': 4320,
  'packages/runner/test/delegate-routing-sandbox-and-world-prefix.test.ts': 4270,
  'packages/runner/test/sysprompt-fresh-session-invariant.test.ts': 4240,
  'packages/kernel/test/schema-db.test.ts': 4220,
  'packages/gateway/test/onboarding-provider-and-settings.test.ts': 4210,
  'packages/cli/test/lifecycle-signals-and-multi-parity.test.ts': 4200,
  'packages/kernel/test/owner-signal-and-inbox-ssot.test.ts': 4170,
  'packages/kernel/test/workspace-recovery.test.ts': 4130,
  'packages/adapter-feishu/test/event-delivery-and-recall-resilience.test.ts': 4110,
  'packages/kernel/test/core-model-and-left-rail.test.ts': 4110,
  'packages/gateway/test/owner-read-state-and-issue-routing.test.ts': 4100,
  'test/contracts/feishu-e2e.contract.test.ts': 4060,
  'packages/cli/test/ctx-policy.test.ts': 4050,
  'packages/gateway/test/host-and-rate-limit-security.test.ts': 4020,
  'packages/gateway/test/remote-cas-workspace-recovery.test.ts': 3900,
  'packages/gateway/test/console-parity.test.ts': 3890,
  'packages/gateway/test/local-provider-endpoints.test.ts': 3890,
  'packages/execd/test/delegate.test.ts': 3800,
  'packages/cli/test/runner-multislot-and-drain.test.ts': 3770,
  'packages/cli/test/ctx-cli-polish.test.ts': 3770,
  'packages/cli/test/coldstart-isolation-and-compat.test.ts': 3680,
  'packages/runner/test/api-retry-spend.test.ts': 3520,
  'packages/kernel/test/statemachine-and-state-races.test.ts': 3410,
  'packages/store/test/store.test.ts': 3380,
  'test/contracts/invariants.property.test.ts': 3370,
  'packages/node/test/history-takeover.test.ts': 3340,
  'test/ratchets/zero-orphan-tests.test.ts': 3340,
  'packages/execd/test/worktree-archive-race.test.ts': 3290,
  'packages/kernel/test/scheduler-timers.test.ts': 3210,
  'packages/runner/test/home-hygiene-and-sandbox-proxy.test.ts': 3140,
  'packages/runner/test/provider-multimodal.test.ts': 3140,
  'packages/cli/test/ctx-inbox-timers-parity.test.ts': 3010,
  'packages/gateway/test/http-compression-and-caching.test.ts': 2990,
  'packages/runner/test/turn-retry-preemption-and-settlement.test.ts': 2930,
  'packages/cli/test/runner-budget-switch.test.ts': 2880,
  'packages/gateway/test/deliverables-page-reply.test.ts': 2870,
  'packages/kernel/test/security-rbac-and-context-authz.test.ts': 2870,
  'packages/cli/test/remote-cas-and-security.test.ts': 2850,
  'packages/platform/test/process-envelope.test.ts': 2790,
  'packages/gateway/test/gateway-p1-security-and-ops-fixes.test.ts': 2770,
  'packages/node/test/wss-transport.test.ts': 2740,
  'test/contracts/scoped-chat-stop.contract.test.ts': 2730,
  'packages/gateway/test/remote-cas-dispatch-and-routing.test.ts': 2730,
  'packages/cli/test/ctx-worktree-lifecycle-kill-guard.test.ts': 2720,
  'packages/node/test/wss-kernel-bridge.test.ts': 2720,
  'packages/kernel/test/discovery-shadow.test.ts': 2690,
  'packages/cli/test/local-inline-and-bins.test.ts': 2650,
  'packages/gateway/test/node-pairing-and-status-routes.test.ts': 2590,
  'packages/kernel/test/ipc-transport-and-command-executors.test.ts': 2570,
  'packages/store/test/search-lexical-contracts.test.ts': 2550,
  'packages/adapter-feishu/test/api-and-transport-reliability.test.ts': 2510,
  'packages/kernel/test/turn-lease-and-recovery.test.ts': 2470,
  'packages/runner/test/oar-session-and-delegate-lifecycle.test.ts': 2470,
  'packages/kernel/test/fault-injection-sqlite-and-reset.test.ts': 2420,
  'packages/execd/test/ctx-proxy-issue-and-actor-policy.test.ts': 2370,
  'packages/kernel/test/engine-circuit-breaker.test.ts': 2370,
  'test/contracts/concurrency-worktree-merge-lease.contract.test.ts': 2360,
  'packages/runner/test/usage-telemetry-and-worklog-accounting.test.ts': 2360,
  'packages/gateway/test/auth-csrf-and-role-isolation.test.ts': 2340,
  'packages/cli/test/runner-backoff-routing.test.ts': 2330,
  'packages/gateway/test/console-vnext-sync.test.ts': 2330,
  'packages/gateway/test/issue-detail-and-replies.test.ts': 2300,
  'packages/execd/test/execd-security-hardening.test.ts': 2250,
  'packages/runner/test/prompt-delivery-and-compact.test.ts': 2220,
  'packages/runner/test/turn-lease-and-live-seq.test.ts': 2090,
  'packages/node/test/remote-cli-driver.test.ts': 2040,
  'packages/kernel/test/async-diagnostics-and-telemetry.test.ts': 2030,
  'packages/store/test/rg-search.test.ts': 2010,
  'packages/runner/test/turn-retry-and-recovery-policy.test.ts': 1990,
  'packages/execd/test/deliverables-sandbox-and-perms.test.ts': 1980,
  'test/contracts/live-execution-e2e.contract.test.ts': 1970,
  'packages/gateway/test/sse-catchup-backpressure-and-spin.test.ts': 1950,
  'packages/kernel/test/autopilot.test.ts': 1920,
  'packages/cli/test/cli-ergonomics-fail-closed.test.ts': 1910,
  'packages/execd/test/concurrency-ipc-f1-f2-f4-f5.test.ts': 1910,
  'packages/platform/test/file-lock.test.ts': 1900,
  'packages/kernel/test/cache-and-worker-signal.test.ts': 1840,
  'packages/node/test/shell-env-hydration.test.ts': 1810,
  'packages/kernel/test/history-vault-and-deliverables-sync.test.ts': 1790,
  'packages/kernel/test/system-diagnostics-and-self-audit.test.ts': 1790,
  'packages/cli/test/node-daemon-and-doctor-resilience.test.ts': 1750,
  'packages/store/test/query-plan-regressions.test.ts': 1750,
  'packages/store/test/search-vector-recall.test.ts': 1740,
  'packages/kernel/test/search-fts5-and-graph.test.ts': 1730,
  'packages/runner/test/delivery-guard-and-role-config.test.ts': 1700,
  'packages/cli/test/ctx-cli-visibility-and-proxy-read.test.ts': 1680,
  'packages/cli/test/cli-host-compat-and-packaging.test.ts': 1670,
  'packages/gateway/test/node-turn-ack-deadline.test.ts': 1670,
  'packages/kernel/test/scheduler-guards.test.ts': 1670,
  'packages/runner/test/kill-execd-delegate.test.ts': 1670,
  'packages/runner/test/runtime-auth-and-credentials.test.ts': 1670,
  'packages/cli/test/ctx-ps-and-waits.test.ts': 1630,
  'packages/platform/test/policy-store.test.ts': 1620,
  'packages/cli/test/runner-circuit-breaker.test.ts': 1590,
  'test/contracts/cli-subscription-spend.contract.test.ts': 1580,
  'packages/execd/test/sandbox-seatbelt-policy.test.ts': 1580,
  'packages/kernel/test/retention-gc.test.ts': 1580,
  'packages/gateway/test/outbound-dispatcher.test.ts': 1540,
  'packages/store/test/schema-upgrade-matrix.test.ts': 1520,
});

export function estimateCoreFileWeight(relFile, repoRoot = REPO_ROOT) {
  const norm = normalizeRelPosix(relFile);
  const staticWeight = CORE_FILE_WEIGHTS[norm];
  if (typeof staticWeight === 'number' && staticWeight > 0) {
    return Math.max(150, staticWeight);
  }
  let sizeWeight = 150;
  try {
    const bytes = fs.statSync(path.join(repoRoot, ...norm.split('/'))).size;
    sizeWeight = Math.max(150, Math.round(bytes / 40));
  } catch {
    // Fallback to default 150 if path does not exist on disk
  }
  return sizeWeight;
}

export function planWeightedCoreShards(shardableFiles, nShards, repoRoot = REPO_ROOT) {
  const count = Math.max(1, Math.floor(nShards) || 1);
  const shards = Array.from({ length: count }, () => ({ files: [], load: 0 }));
  const weighted = shardableFiles
    .map((f) => ({ file: f, weight: estimateCoreFileWeight(f, repoRoot) }))
    .sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  for (const { file, weight } of weighted) {
    shards.sort((a, b) => a.load - b.load || a.files.length - b.files.length);
    shards[0].files.push(file);
    shards[0].load += weight;
  }
  return shards;
}

// Keep latency tests serial in their own process group after regular shards drain.
const ISOLATED_BENCH_TEST_FILES = [
  'packages/kernel/test/async-diagnostics-and-telemetry.test.ts',
  'packages/kernel/test/cache-and-worker-signal.test.ts',
  'packages/kernel/test/friction-digest.test.ts',
  'packages/kernel/test/history-vault-and-deliverables-sync.test.ts',
  'packages/kernel/test/retention-and-cas-gc.test.ts',
  'packages/kernel/test/search-fts5-and-graph.test.ts',
  'packages/store/test/search-graph-and-temporal.test.ts',
  'packages/store/test/search-vector-hybrid.test.ts',
  'packages/store/test/search-vector-recall.test.ts',
  'packages/store/test/artifacts-and-rail-scale-cache.test.ts',
  'packages/store/test/feed-ro-contracts.test.ts',
  'packages/store/test/human-artifacts-pagination-cache.test.ts',
  'packages/store/test/query-plan-regressions.test.ts',
  'packages/kernel/test/diagnostics-invariants.test.ts',
  'packages/gateway/test/search-and-fts.test.ts',
];

export async function executeCoreSuite(opts = {}) {
  const explicitFiles = Array.isArray(opts.files)
    ? [...new Set(opts.files.map(normalizeRelPosix).filter(Boolean))].sort()
    : null;
  const suiteLabel = typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : 'test:core';
  const isoFast = [
    // Repeated global fetch mocks must not affect later Gateway/Runner tests.
    'packages/gateway/test/local-provider-endpoints.test.ts',
    'packages/cli/test/ctx-cli-timers.test.ts',
    'packages/cli/test/ctx-bin-and-parity.test.ts',
    'packages/cli/test/ctx-cli-polish.test.ts',
  ];
  const isoProd = ['packages/kernel/test/schema-db.test.ts'];
  const isoSet = new Set([...isoFast, ...isoProd, ...ISOLATED_BENCH_TEST_FILES]);
  const piAiAvailable = hasPiAiRuntime();

  const discovered = explicitFiles ?? discoverRunnableCoreSuiteTestFiles(REPO_ROOT);

  const skippedPiAi = piAiAvailable
    ? []
    : discovered.filter((f) => PI_AI_DEPENDENT_TESTS.has(f));
  if (skippedPiAi.length > 0) {
    console.log(
      `# [CAPABILITY_SKIP] @earendil-works/pi-ai unavailable (install package or set LEAF_PI_AI_PATH); skipping ${skippedPiAi.length} legacy pi-core test files`,
    );
  }
  const discoveredAll = piAiAvailable
    ? discovered
    : discovered.filter((f) => !PI_AI_DEPENDENT_TESTS.has(f));

  if (discoveredAll.length === 0) {
    console.error('[run-tests] Fail-closed guard: discovered 0 core test files');
    return {
      ok: false,
      outcome: evaluateCoreSuiteOutcome(0, []),
      allFiles: [],
      results: [],
      wallMs: 0,
    };
  }

  const effCpus = detectEffectiveCpus();
  const nShards = resolveCoreShardCount(effCpus);
  const matrixShard = explicitFiles ? { index: 0, count: 1, raw: '1/1' } : parseCoreShardSpec();
  const shardable = discoveredAll.filter((x) => !isoSet.has(x));
  const discoveredSet = new Set(discoveredAll);
  const matchingIsoFast = isoFast.filter((f) => discoveredSet.has(f));
  const matchingIsoProd = isoProd.filter((f) => discoveredSet.has(f));
  const matchingIsoBench = ISOLATED_BENCH_TEST_FILES.filter((f) => discoveredSet.has(f));
  const matrixPlan = planWeightedCoreShards(shardable, matrixShard.count, REPO_ROOT);
  const selectedMatrixShard = matrixPlan[matrixShard.index];
  // Keep the historical 1/1 behavior exactly as it was. For an explicit
  // matrix split, assign the isolated files deterministically so each file is
  // covered once across the matrix while retaining their process boundaries.
  const selectedShardable = matrixShard.count === 1 ? shardable : selectedMatrixShard.files;
  const selectedIso = (files) =>
    matrixShard.count === 1
      ? files
      : files.filter((_, i) => i % matrixShard.count === matrixShard.index);
  const all = [
    ...selectedShardable,
    ...selectedIso(matchingIsoFast),
    ...selectedIso(matchingIsoProd),
    ...selectedIso(matchingIsoBench),
  ];
  if (all.length === 0) {
    console.error(`[run-tests] Fail-closed guard: shard ${matrixShard.raw} discovered 0 core test files`);
    return {
      ok: false,
      outcome: evaluateCoreSuiteOutcome(0, []),
      allFiles: [],
      results: [],
      wallMs: 0,
    };
  }
  const shards = planWeightedCoreShards(selectedShardable, Math.min(nShards, Math.max(1, selectedShardable.length)), REPO_ROOT);

  const supervisor = createShardSupervisor({ cwd: REPO_ROOT });
  const uninstallSignalHandlers = supervisor.installSignalHandlers();
  const runShard = (name, args, env, expectedFiles) =>
    supervisor.runShard(name, args, env, process.execPath, { expectedFiles });

  const cleanEnv = makeCleanEnv(['LEAF_PI_AI_PATH', 'LEAF_TEST_FAST_SQLITE']);
  const fastEnv = withFastSqlite(cleanEnv);
  // `--test-isolation=none` runs test files in-process without Node's per-file child-v8 env;
  // propagate NODE_TEST_CONTEXT so all production-safety test guards stay active inside shards.
  const shardEnv = { ...fastEnv, NODE_TEST_CONTEXT: '1' };
  const prodEnv = { ...cleanEnv };
  delete prodEnv.LEAF_TEST_FAST_SQLITE;

  const allSet = new Set(all);
  const activeIsoFast = selectedIso(matchingIsoFast).filter((f) => allSet.has(f));
  const activeIsoProd = selectedIso(matchingIsoProd).filter((f) => allSet.has(f));
  const activeIsoBench = selectedIso(matchingIsoBench).filter((f) => allSet.has(f));

  const t0 = performance.now();
  let results;
  try {
    const reporterArg = `--test-reporter=${LEAF_TAP_REPORTER_URL}`;
    const tasks = [
      ...shards
        .filter((s) => s.files.length > 0)
        .map((s, i) =>
          runShard(
            `shard-${i}`,
            ['--test', '--test-isolation=none', '--test-concurrency=1', '--test-timeout=60000', reporterArg, ...s.files],
            shardEnv,
            s.files,
          ),
        ),
      ...(activeIsoFast.length > 0
        ? [
            runShard(
              'iso-cli',
              ['--test', '--test-concurrency=2', '--test-timeout=60000', reporterArg, ...activeIsoFast],
              fastEnv,
              activeIsoFast,
            ),
          ]
        : []),
    ];
    results = await Promise.all(tasks);
    // Production-schema and latency-sensitive benchmark suites measure
    // synchronous startup/query work. Run them only after every regular shard
    // has drained so unrelated test CPU cannot turn a healthy fast path into a
    // wall-clock timeout or median failure.
    if (activeIsoProd.length > 0) {
      results.push(await runShard(
        'iso-schema-prod',
        ['--test', '--test-timeout=60000', reporterArg, ...activeIsoProd],
        prodEnv,
        activeIsoProd,
      ));
    }
    if (activeIsoBench.length > 0) {
      results.push(await runShard(
        'iso-bench',
        ['--test', '--test-concurrency=1', '--test-timeout=60000', reporterArg, ...activeIsoBench],
        fastEnv,
        activeIsoBench,
      ));
    }
  } finally {
    uninstallSignalHandlers();
  }
  const wallNum = performance.now() - t0;
  const wall = wallNum.toFixed(1);
  const sum = (k) => results.reduce((s, r) => s + (r[k] ?? 0), 0);
  const outcome = evaluateCoreSuiteOutcome(all.length, results);

  for (const f of outcome.failedShards) {
    const fileNote =
      typeof f.expectedFileCount === 'number'
        ? `, files ${f.completedFileCount ?? 0}/${f.expectedFileCount}`
        : '';
    console.error(`--- FAILED ${f.name} (exit ${f.code}, fail ${f.fail}${fileNote}) ---\n${f.out}${f.err}`);
  }
  const mainShardWalls = results
    .filter((r) => r.name.startsWith('shard-'))
    .map((r) => `${r.name}=${r.wallMs ?? 0}ms`);
  if (mainShardWalls.length > 0) {
    console.log(`# ${suiteLabel} shard wallMs: ${mainShardWalls.join(', ')}`);
  }
  const activeShardCount = shards.filter((s) => s.files.length > 0).length;
  const activeIsoCount =
    (activeIsoFast.length > 0 ? 1 : 0) +
    (activeIsoProd.length > 0 ? 1 : 0) +
    (activeIsoBench.length > 0 ? 1 : 0);
  console.log(
    `${suiteLabel}: ${all.length} files, ${sum('tests')} tests, ${sum('pass')} pass, ` +
      `${sum('fail')} fail, ${sum('skipped')} skipped in ${wall}ms (${activeShardCount} shards + ${activeIsoCount} isolated, matrix ${matrixShard.raw})`,
  );
  const ok =
    all.length > 0 && sum('tests') > 0 && sum('pass') > 0 && sum('fail') === 0 && outcome.ok;
  if (!ok) {
    console.error(`[run-tests] Fail-closed guard: ${outcome.failClosedReason ?? 'core suite failed'}`);
  }
  return { ok, outcome, allFiles: all, results, wallMs: wallNum };
}

export async function runCoreSuite(extraArgs = []) {
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    console.error(
      `[run-tests] Error: --core does not accept extra arguments (${extraArgs.join(' ')}); omit --core to run specific test files or node --test flags.`,
    );
    process.exit(2);
  }
  const res = await executeCoreSuite();
  process.exit(res.ok ? 0 : 1);
}

function prepareRuntimeForTests() {
  const stageScript = path.join(REPO_ROOT, 'apps', 'desktop', 'scripts', 'stage-local-runtime.mjs');
  const stageRes = spawnSync(
    process.execPath,
    [stageScript, '--prepare-only'],
    { cwd: path.join(REPO_ROOT, 'apps', 'desktop'), env: makeCleanEnv(), stdio: 'inherit' },
  );
  return stageRes.status ?? 1;
}

export function executeRatchetSuite(extraArgs = []) {
  const runner = path.join(REPO_ROOT, 'scripts', 'run-ratchets.mjs');
  const env = makeCleanEnv();
  const res = spawnSync(process.execPath, [runner, ...extraArgs], {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  });
  return res.status ?? 1;
}

export function executeRustSuite(extraArgs = [], opts = {}) {
  const baseEnv = opts.env ?? process.env;
  const log = opts.log ?? ((msg) => console.log(msg));
  const errorLog = opts.errorLog ?? ((msg) => console.error(msg));
  const cleanEnv = makeCleanEnv(['LEAF_REQUIRE_RUST_TESTS', 'LEAF_REQUIRE_CARGO'], baseEnv);
  const env = { ...cleanEnv, CARGO_TERM_COLOR: 'never' };
  try {
    const parsed = parseRustTestArgs(extraArgs, env);
    const requireCargo =
      parsed.requireCargo ||
      env.LEAF_REQUIRE_CARGO === '1' ||
      env.LEAF_REQUIRE_CARGO === 'true';
    const targets = selectRustTestTargets(parsed.crateIds);
    const bufferedErrors = [];
    const res = runRustTests({
      ...parsed,
      requireCargo,
      cwd: opts.cwd ?? REPO_ROOT,
      env,
      log,
      errorLog: (msg) => bufferedErrors.push(msg),
      ...(opts.spawnSyncImpl ? { spawnSyncImpl: opts.spawnSyncImpl } : {}),
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.cargoBin ? { cargoBin: opts.cargoBin } : {}),
    });
    if (res.reason === 'cargo_missing') {
      if (requireCargo) {
        errorLog(
          '[test:rust] cargo is required (--require / LEAF_REQUIRE_CARGO=1 / LEAF_REQUIRE_RUST_TESTS=1) but was not found on PATH',
        );
      } else {
        const targetList = targets.map((t) => t.id).join(', ');
        errorLog(
          `[CAPABILITY_SKIP] cargo not found on PATH; skipping Rust test suites (${targetList}; set LEAF_REQUIRE_CARGO=1 or pass --require to fail closed)`,
        );
      }
    } else if (res.reason === 'linux_headers_missing' && !requireCargo) {
      for (const msg of bufferedErrors) {
        errorLog(msg.includes('[CAPABILITY_SKIP]') ? msg : `[CAPABILITY_SKIP] ${msg}`);
      }
    } else {
      for (const msg of bufferedErrors) {
        errorLog(msg);
      }
    }
    return res.exitCode;
  } catch (err) {
    errorLog(`[test:rust] ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

export async function runRatchetSuite(extraArgs = []) {
  process.exit(executeRatchetSuite(extraArgs));
}

export async function executeHarnessSuite(extraArgs = [], opts = {}) {
  const explicitFiles = Array.isArray(opts.files)
    ? [...new Set(opts.files.map(normalizeRelPosix).filter(Boolean))].sort()
    : null;
  const suiteLabel =
    typeof opts.label === 'string' && opts.label.trim() ? opts.label.trim() : 'test:harness';
  const files = explicitFiles ?? discoverHarnessSuiteTestFiles(REPO_ROOT);
  if (files.length === 0) {
    console.error('[run-tests] Fail-closed guard: discovered 0 harness test files');
    return 1;
  }
  const fastEnv = withFastSqlite(
    makeCleanEnv(['LEAF_PI_AI_PATH', 'LEAF_TEST_FAST_SQLITE']),
  );
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    const env = { ...fastEnv };
    if (hasNoTestIsolationArg(extraArgs)) {
      env.NODE_TEST_CONTEXT = '1';
    }
    const concurrencyArgs = buildDefaultConcurrencyArgs(extraArgs);
    const res = spawnSync(
      process.execPath,
      [SOURCE_CONDITION_ARG, DRAIN_GUARD_ARG, '--test', '--test-timeout=60000', ...concurrencyArgs, ...extraArgs, ...files],
      { cwd: REPO_ROOT, env, stdio: 'inherit' },
    );
    return res.status ?? 1;
  }

  const effCpus = detectEffectiveCpus();
  const nShards = Math.min(resolveCoreShardCount(effCpus), Math.max(1, files.length));
  const shards = planWeightedCoreShards(files, nShards, REPO_ROOT).filter((s) => s.files.length > 0);
  const supervisor = createShardSupervisor({ cwd: REPO_ROOT });
  const uninstallSignalHandlers = supervisor.installSignalHandlers();
  const shardEnv = { ...fastEnv, NODE_TEST_CONTEXT: '1' };
  const reporterArg = `--test-reporter=${LEAF_TAP_REPORTER_URL}`;

  const t0 = performance.now();
  let results;
  try {
    results = await Promise.all(
      shards.map((s, i) =>
        supervisor.runShard(
          `harness-shard-${i}`,
          ['--test', '--test-isolation=none', '--test-concurrency=1', '--test-timeout=60000', reporterArg, ...s.files],
          shardEnv,
          process.execPath,
          { expectedFiles: s.files },
        ),
      ),
    );
  } finally {
    uninstallSignalHandlers();
  }

  const wall = (performance.now() - t0).toFixed(1);
  const sum = (k) => results.reduce((acc, r) => acc + (r[k] ?? 0), 0);
  const outcome = evaluateCoreSuiteOutcome(files.length, results);

  for (const f of outcome.failedShards) {
    const fileNote =
      typeof f.expectedFileCount === 'number'
        ? `, files ${f.completedFileCount ?? 0}/${f.expectedFileCount}`
        : '';
    console.error(`--- FAILED ${f.name} (exit ${f.code}, fail ${f.fail}${fileNote}) ---\n${f.out}${f.err}`);
  }
  const shardWalls = results.map((r) => `${r.name}=${r.wallMs ?? 0}ms`);
  if (shardWalls.length > 0) {
    console.log(`# ${suiteLabel} shard wallMs: ${shardWalls.join(', ')}`);
  }
  console.log(
    `${suiteLabel}: ${files.length} files, ${sum('tests')} tests, ${sum('pass')} pass, ` +
      `${sum('fail')} fail, ${sum('skipped')} skipped in ${wall}ms (${shards.length} shards)`,
  );
  const ok =
    files.length > 0 && sum('tests') > 0 && sum('pass') > 0 && sum('fail') === 0 && outcome.ok;
  if (!ok) {
    console.error(`[run-tests] Fail-closed guard: ${outcome.failClosedReason ?? 'harness suite failed'}`);
  }
  return ok ? 0 : 1;
}

export async function runHarnessSuite(extraArgs = []) {
  process.exit(await executeHarnessSuite(extraArgs));
}

export const VITEST_APP_SUITES = Object.freeze(['apps/console']);
const NODE_TEST_EXCLUDE_DIRS = Object.freeze([
  'apps/console/src',
  'apps/console/test',
]);
const TWO_TOKEN_CLI_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-timeout',
  '--test-isolation',
  '--test-shard',
  '--test-global-setup',
  '-C',
  '--conditions',
  '--import',
  '-r',
  '--require',
]);

export function splitRunTestsCliArgs(rawArgs = []) {
  const flags = [];
  const positional = [];
  let afterDoubleDash = false;
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = String(rawArgs[i]);
    if (afterDoubleDash) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg.startsWith('-')) {
      flags.push(arg);
      if (TWO_TOKEN_CLI_FLAGS.has(arg) && i + 1 < rawArgs.length) {
        flags.push(String(rawArgs[i + 1]));
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  return { flags, positional };
}

const GLOB_META_RE = /[*?[\]{}]/;

function safeStatSync(absPath) {
  try {
    return fs.statSync(absPath);
  } catch {
    return null;
  }
}

function isVitestConsoleTestFile(relPosix) {
  const norm = normalizeRelPosix(relPosix);
  if (!norm.endsWith('.test.ts') && !norm.endsWith('.test.tsx')) return false;
  const segments = norm.split('/');
  if (segments.some((seg) => !seg || isIgnoredSegment(seg))) return false;
  return (
    isUnderDir(norm, 'apps/console/test') ||
    (isUnderDir(norm, 'apps/console/src') && segments.includes('__tests__'))
  );
}

function discoverVitestConsoleTestFiles(repoRoot, relDir) {
  const normDir = normalizeRelPosix(relDir);
  if (!normDir) return [];
  const absRoot = path.join(repoRoot, ...normDir.split('/'));
  const found = new Set();
  const walk = (absDir, curRel) => {
    if (!fs.existsSync(absDir)) return;
    if (isUnderDir(curRel, 'apps/console/e2e/inspect')) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (isIgnoredSegment(entry.name)) continue;
      const childRel = `${curRel}/${entry.name}`;
      if (isUnderDir(childRel, 'apps/console/e2e/inspect')) continue;
      const childAbs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
      } else if (entry.isFile() && isVitestConsoleTestFile(childRel)) {
        found.add(childRel);
      }
    }
  };
  walk(absRoot, normDir);
  return [...found].sort();
}

function discoverExternalNodeTestFiles(absDir) {
  const found = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (isIgnoredSegment(entry.name)) continue;
      const childAbs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(childAbs);
      } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        found.add(childAbs);
      }
    }
  };
  walk(absDir);
  return [...found].sort();
}

function expandGlobTarget(rawTarget, repoRoot) {
  const pattern = rawTarget.replaceAll('\\', '/');
  try {
    const matches = fs.globSync(pattern, { cwd: repoRoot });
    return [...new Set(matches.map((m) => String(m)))].sort();
  } catch {
    return [];
  }
}

function classifyPositionalTarget(rawTarget, repoRoot = REPO_ROOT, { allowGlob = true } = {}) {
  const trimmed = String(rawTarget).trim();
  if (!trimmed) {
    return [{ kind: 'missing', rawTarget: String(rawTarget), reason: 'empty path' }];
  }
  const abs = path.resolve(repoRoot, rawTarget);
  const relRaw = path.relative(repoRoot, abs).replaceAll('\\', '/');
  const rel = normalizeRelPosix(relRaw);
  if (!rel || rel === '.') {
    return [{ kind: 'repo-root', rel: '.' }];
  }

  const stat = safeStatSync(abs);
  if (!stat) {
    if (allowGlob && GLOB_META_RE.test(rawTarget)) {
      const matches = expandGlobTarget(rawTarget, repoRoot);
      if (matches.length > 0) {
        return matches.flatMap((m) => classifyPositionalTarget(m, repoRoot, { allowGlob: false }));
      }
      return [{ kind: 'missing', rawTarget, resolvedPath: abs, reason: 'glob matched 0 files' }];
    }
    return [{ kind: 'missing', rawTarget, resolvedPath: abs, reason: 'path does not exist' }];
  }

  if (!rel.startsWith('..') && isUnderDir(rel, 'apps/console') && !isUnderDir(rel, 'apps/console/e2e/inspect')) {
    if (stat.isDirectory()) {
      const vitestFiles = discoverVitestConsoleTestFiles(repoRoot, rel);
      if (vitestFiles.length === 0) {
        return [{ kind: 'empty-dir', rawTarget, sourceRel: rel, suite: 'vitest' }];
      }
    } else if (!stat.isFile()) {
      return [{ kind: 'missing', rawTarget, resolvedPath: abs, reason: 'not a regular file or directory' }];
    }
    const subTarget = rel === 'apps/console' ? '' : rel.slice('apps/console/'.length);
    return [{ kind: 'vitest', appRelDir: 'apps/console', subTarget }];
  }

  if (stat.isDirectory()) {
    const expanded = !rel.startsWith('..')
      ? discoverSuiteTestFiles(repoRoot, [rel], NODE_TEST_EXCLUDE_DIRS)
      : discoverExternalNodeTestFiles(abs);
    if (expanded.length === 0) {
      return [{ kind: 'empty-dir', rawTarget, sourceRel: !rel.startsWith('..') ? rel : rawTarget, suite: 'node:test' }];
    }
    return [{ kind: 'node-test', targets: expanded, sourceRel: !rel.startsWith('..') ? rel : rawTarget }];
  }

  if (!stat.isFile()) {
    return [{ kind: 'missing', rawTarget, resolvedPath: abs, reason: 'not a regular file or directory' }];
  }

  return [{ kind: 'node-test', targets: [rawTarget], sourceRel: rel || rawTarget }];
}

const DESKTOP_PKG_NAME = `${WORKSPACE_SCOPE}desktop`;
const CONSOLE_PKG_NAME = `${WORKSPACE_SCOPE}console`;
const ROOT_FAIL_CLOSED_FILE_RE = /^(?:package\.json|package-lock\.json|tsconfig[^/]*\.json|vitest\.config\.[^/]+)$/;

function readAppWorkspaceDeps(repoRoot, appRelDir) {
  const pkgPath = path.join(repoRoot, ...appRelDir.split('/'), 'package.json');
  const deps = new Set();
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    for (const field of ['dependencies', 'devDependencies']) {
      const obj = parsed?.[field];
      if (!obj || typeof obj !== 'object') continue;
      for (const name of Object.keys(obj)) {
        if (name.startsWith(WORKSPACE_SCOPE)) deps.add(name);
      }
    }
  } catch {
    // Missing or unreadable app manifest falls back to default wiring below.
  }
  return [...deps].sort();
}

export function buildAffectedWorkspaceGraph(repoRoot = REPO_ROOT, baseGraph = null) {
  const rawBase = baseGraph ?? loadWorkspaceDeclaredGraph(path.join(repoRoot, 'packages'));
  const graph = {};
  const knownPackages = new Set();
  for (const [pkg, deps] of Object.entries(rawBase)) {
    knownPackages.add(pkg);
    graph[pkg] = [...new Set(deps)].sort();
  }

  const desktopDeps = new Set(graph[DESKTOP_PKG_NAME] ?? []);
  for (const d of ['cli', 'node', 'platform']) {
    const scoped = `${WORKSPACE_SCOPE}${d}`;
    if (knownPackages.has(scoped)) desktopDeps.add(scoped);
  }
  if (!baseGraph) {
    for (const d of readAppWorkspaceDeps(repoRoot, 'apps/desktop')) {
      if (knownPackages.has(d)) desktopDeps.add(d);
    }
  }
  graph[DESKTOP_PKG_NAME] = [...desktopDeps].sort();

  const consoleDeps = new Set(graph[CONSOLE_PKG_NAME] ?? []);
  // Console depends on @leaf/platform directly and on @leaf/gateway + @leaf/store
  // across the HTTP/SSE JSON wire contract.
  for (const d of ['platform', 'gateway', 'store']) {
    const scoped = `${WORKSPACE_SCOPE}${d}`;
    if (knownPackages.has(scoped)) consoleDeps.add(scoped);
  }
  if (!baseGraph) {
    for (const d of readAppWorkspaceDeps(repoRoot, 'apps/console')) {
      if (knownPackages.has(d)) consoleDeps.add(d);
    }
  }
  graph[CONSOLE_PKG_NAME] = [...consoleDeps].sort();

  return graph;
}

export function collectAffectedChangedFiles(repoRoot = REPO_ROOT, baseRef = null, opts = {}) {
  const spawnSyncImpl = opts.spawnSyncImpl ?? spawnSync;
  const rev = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  const diffRes = spawnSyncImpl(
    'git',
    ['-c', 'core.quotePath=false', 'diff', '-z', '--name-only', rev],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (diffRes.error || diffRes.status !== 0) {
    const detail = diffRes.error?.message || String(diffRes.stderr ?? '').trim() || `exit ${diffRes.status ?? 1}`;
    return { ok: false, files: [], reason: `git diff --name-only ${rev} failed (${detail})` };
  }
  const untrackedRes = spawnSyncImpl(
    'git',
    ['-c', 'core.quotePath=false', 'ls-files', '-z', '--others', '--exclude-standard'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  if (untrackedRes.error || untrackedRes.status !== 0) {
    const detail = untrackedRes.error?.message || String(untrackedRes.stderr ?? '').trim() || `exit ${untrackedRes.status ?? 1}`;
    return { ok: false, files: [], reason: `git ls-files --others failed (${detail})` };
  }
  const changed = new Set();
  for (const rawOut of [diffRes.stdout ?? '', untrackedRes.stdout ?? '']) {
    for (const entry of String(rawOut).split('\0')) {
      const norm = normalizeRelPosix(entry);
      if (norm) changed.add(norm);
    }
  }
  return { ok: true, files: [...changed].sort(), reason: null };
}

export function planAffectedTestRun({
  changedFiles = [],
  repoRoot = REPO_ROOT,
  graph = null,
  includeUi = true,
} = {}) {
  const normalizedChanged = [...new Set(changedFiles.map(normalizeRelPosix).filter(Boolean))].sort();
  const basePackageGraph = graph ?? loadWorkspaceDeclaredGraph(path.join(repoRoot, 'packages'));
  const workspaceGraph = buildAffectedWorkspaceGraph(repoRoot, basePackageGraph);
  const knownPackageDirs = new Set(
    Object.keys(basePackageGraph)
      .filter((name) => name.startsWith(WORKSPACE_SCOPE) && name !== DESKTOP_PKG_NAME && name !== CONSOLE_PKG_NAME)
      .map((name) => name.slice(WORKSPACE_SCOPE.length)),
  );

  const fallbackReasons = [];
  const seedPackages = new Set();
  const directTestOnlyPackages = new Set();
  const directRootTestFiles = new Set();
  const affectedRootTestDirs = new Set();
  let includeInspectTests = false;
  let includeHarnessConformance = false;

  for (const rel of normalizedChanged) {
    if (ROOT_FAIL_CLOSED_FILE_RE.test(rel)) {
      fallbackReasons.push(`root build/config file changed: ${rel}`);
      continue;
    }
    if (isUnderDir(rel, 'scripts') || isUnderDir(rel, '.github')) {
      fallbackReasons.push(`build/test infra changed: ${rel}`);
      continue;
    }
    if (rel.startsWith('packages/')) {
      const segments = rel.split('/');
      const pkgDir = segments[1];
      if (!pkgDir || !knownPackageDirs.has(pkgDir)) {
        fallbackReasons.push(`unclassified package path: ${rel}`);
        continue;
      }
      const pkgName = `${WORKSPACE_SCOPE}${pkgDir}`;
      const subPath = segments.slice(2).join('/');
      if (
        subPath.startsWith('test/') &&
        !subPath.startsWith('test/helpers/') &&
        subPath.endsWith('.test.ts')
      ) {
        directTestOnlyPackages.add(pkgName);
      } else {
        seedPackages.add(pkgName);
      }
      continue;
    }
    if (isUnderDir(rel, 'apps/desktop')) {
      seedPackages.add(DESKTOP_PKG_NAME);
      continue;
    }
    if (isUnderDir(rel, 'apps/console')) {
      seedPackages.add(CONSOLE_PKG_NAME);
      if (isUnderDir(rel, 'apps/console/e2e/inspect')) {
        includeInspectTests = true;
      }
      continue;
    }
    if (isUnderDir(rel, 'test/ratchets')) {
      // Ratchets always execute on every `--affected` run.
      continue;
    }
    if (isUnderDir(rel, 'test/harness-conformance')) {
      includeHarnessConformance = true;
      continue;
    }
    if (isUnderDir(rel, 'test')) {
      if (rel.endsWith('.test.ts')) {
        const abs = path.join(repoRoot, ...rel.split('/'));
        if (fs.existsSync(abs)) {
          directRootTestFiles.add(rel);
        } else {
          const parentDir = normalizeRelPosix(path.posix.dirname(rel));
          if (parentDir && parentDir !== '.') affectedRootTestDirs.add(parentDir);
        }
      } else {
        const segments = rel.split('/');
        const targetDir = segments.length >= 3 ? `${segments[0]}/${segments[1]}` : 'test';
        affectedRootTestDirs.add(targetDir);
      }
      continue;
    }
    fallbackReasons.push(`unclassified root path: ${rel}`);
  }

  if (fallbackReasons.length > 0) {
    return {
      fallbackToAll: true,
      fallbackReasons,
      changedFiles: normalizedChanged,
      seedPackages: [],
      affectedPackages: [],
      coreFiles: [],
      harnessFiles: [],
      desktopFiles: [],
      runDesktopTests: true,
      runConsoleVitest: includeUi,
      runRatchets: true,
    };
  }

  const closedPackages = computeReverseDependencyClosure(workspaceGraph, seedPackages);
  const affectedPackages = [...new Set([...closedPackages, ...directTestOnlyPackages])].sort();
  const affectedSet = new Set(affectedPackages);

  const runDesktopTests = affectedSet.has(DESKTOP_PKG_NAME);
  const runConsoleVitest = includeUi && affectedSet.has(CONSOLE_PKG_NAME);

  const coreTestDirs = [];
  const harnessTestDirs = [];
  for (const pkgName of affectedPackages) {
    if (!pkgName.startsWith(WORKSPACE_SCOPE) || pkgName === DESKTOP_PKG_NAME || pkgName === CONSOLE_PKG_NAME) {
      continue;
    }
    const dirName = pkgName.slice(WORKSPACE_SCOPE.length);
    if (dirName === 'harness') {
      harnessTestDirs.push('packages/harness/test', 'test/harness-conformance');
    } else {
      coreTestDirs.push(`packages/${dirName}/test`);
    }
  }
  if (includeInspectTests) {
    coreTestDirs.push('apps/console/e2e/inspect');
  }
  for (const rootDir of affectedRootTestDirs) {
    coreTestDirs.push(rootDir);
  }
  if (includeHarnessConformance && !harnessTestDirs.includes('test/harness-conformance')) {
    harnessTestDirs.push('test/harness-conformance');
  }

  const coreFilesSet = new Set(
    coreTestDirs.length > 0 ? discoverSuiteTestFiles(repoRoot, coreTestDirs, CORE_EXCLUDE_DIRS) : [],
  );
  for (const f of directRootTestFiles) {
    if (!CORE_EXCLUDE_DIRS.some((ex) => isUnderDir(f, ex))) {
      coreFilesSet.add(f);
    }
  }
  const coreFiles = [...coreFilesSet].sort();
  const harnessFiles =
    harnessTestDirs.length > 0 ? discoverSuiteTestFiles(repoRoot, harnessTestDirs) : [];
  const desktopFiles = runDesktopTests
    ? discoverSuiteTestFiles(repoRoot, ['apps/desktop/test'])
    : [];

  return {
    fallbackToAll: false,
    fallbackReasons: [],
    changedFiles: normalizedChanged,
    seedPackages: [...seedPackages].sort(),
    affectedPackages,
    coreFiles,
    harnessFiles,
    desktopFiles,
    runDesktopTests,
    runConsoleVitest,
    runRatchets: true,
  };
}

export function resolveRunTestsCliPlan(rawArgs = [], repoRoot = REPO_ROOT) {
  if (rawArgs.length === 0) {
    return { mode: 'all' };
  }
  if (rawArgs[0] === '--affected') {
    let baseRef = null;
    let includeUi = true;
    let dryRun = false;
    for (let i = 1; i < rawArgs.length; i += 1) {
      const arg = String(rawArgs[i]);
      if (arg === '--base') {
        const next = rawArgs[i + 1];
        if (!next || String(next).startsWith('-')) {
          return {
            mode: 'error',
            code: 2,
            message: '[run-tests] Error: --base requires a git revision argument (for example --base main).',
          };
        }
        baseRef = String(next);
        i += 1;
      } else if (arg.startsWith('--base=')) {
        const val = arg.slice('--base='.length).trim();
        if (!val) {
          return {
            mode: 'error',
            code: 2,
            message: '[run-tests] Error: --base= requires a non-empty git revision argument.',
          };
        }
        baseRef = val;
      } else if (arg === '--no-ui') {
        includeUi = false;
      } else if (arg === '--dry-run') {
        dryRun = true;
      } else {
        return {
          mode: 'error',
          code: 2,
          message: `[run-tests] Error: --affected does not accept argument ${JSON.stringify(arg)}; supported flags are --base <rev>, --no-ui, --dry-run.`,
        };
      }
    }
    return { mode: 'affected', baseRef, includeUi, dryRun };
  }
  if (rawArgs[0] === '--core') {
    return { mode: 'core', extraArgs: rawArgs.slice(1) };
  }
  if (rawArgs[0] === '--harness') {
    return { mode: 'harness', extraArgs: rawArgs.slice(1) };
  }
  if (rawArgs[0] === '--ratchets') {
    return { mode: 'ratchets', extraArgs: rawArgs.slice(1) };
  }
  if (rawArgs[0] === '--rust') {
    return { mode: 'rust', extraArgs: rawArgs.slice(1) };
  }
  if (rawArgs.length === 1 && rawArgs[0] === '--no-ui') {
    return { mode: 'all', includeUi: false };
  }
  let effectiveArgs = rawArgs;
  if (rawArgs[0] === '--all') {
    if (rawArgs.length === 1) {
      return { mode: 'all' };
    }
    effectiveArgs = rawArgs.slice(1);
    if (effectiveArgs.length === 1 && effectiveArgs[0] === '--no-ui') {
      return { mode: 'all', includeUi: false };
    }
    const splitAfterAll = splitRunTestsCliArgs(effectiveArgs);
    if (splitAfterAll.positional.length === 0) {
      return {
        mode: 'error',
        code: 2,
        message: `[run-tests] Error: --all does not accept extra flags without explicit test file targets (${effectiveArgs.join(' ')}); run node scripts/run-tests.mjs <files...> for targeted runs.`,
      };
    }
  }

  const { flags, positional } = splitRunTestsCliArgs(effectiveArgs);
  if (positional.length === 0) {
    return {
      mode: 'error',
      code: 2,
      message:
        '[run-tests] Error: refusing to run bare `node --test` without explicit file targets (would scan frontend Vitest suites); run without flags for the full suite or pass --core, --harness, or test paths.',
    };
  }

  const classified = positional.flatMap((p) => classifyPositionalTarget(p, repoRoot));
  if (classified.every((c) => c.kind === 'repo-root') && flags.length === 0) {
    return { mode: 'all' };
  }
  if (classified.some((c) => c.kind === 'repo-root')) {
    return {
      mode: 'error',
      code: 2,
      message:
        '[run-tests] Error: refusing to pass repository root `.` to bare `node --test`; omit `.` to run the full protected suite or specify a package/test path.',
    };
  }

  const missingTargets = classified.filter((c) => c.kind === 'missing');
  const emptyDirTargets = classified.filter((c) => c.kind === 'empty-dir');
  if (missingTargets.length > 0 || emptyDirTargets.length > 0) {
    const lines = [];
    if (missingTargets.length > 0) {
      const formatted = missingTargets.map((m) =>
        m.reason && m.reason !== 'path does not exist'
          ? `${m.rawTarget} (${m.reason})`
          : m.rawTarget,
      );
      lines.push(
        `[run-tests] Error: test target path(s) not found (${missingTargets.length}): ${formatted.join(', ')}`,
      );
    }
    if (emptyDirTargets.length > 0) {
      const formatted = emptyDirTargets.map((d) => d.rawTarget);
      lines.push(
        `[run-tests] Error: discovered 0 matching test files under directory target(s) (${emptyDirTargets.length}): ${formatted.join(', ')}`,
      );
    }
    return {
      mode: 'error',
      code: 1,
      message: lines.join('\n'),
      missingTargets: missingTargets.map((m) => m.rawTarget),
      emptyDirTargets: emptyDirTargets.map((d) => d.rawTarget),
    };
  }

  const vitestMap = new Map();
  const vitestWholeApp = new Set();
  const seenNodeTargetIds = new Set();
  const nodeTargets = [];
  for (const item of classified) {
    if (item.kind === 'vitest') {
      const list = vitestMap.get(item.appRelDir) ?? [];
      if (!item.subTarget) {
        vitestWholeApp.add(item.appRelDir);
        list.length = 0;
      } else if (!vitestWholeApp.has(item.appRelDir) && !list.includes(item.subTarget)) {
        list.push(item.subTarget);
      }
      vitestMap.set(item.appRelDir, list);
    } else if (item.kind === 'node-test') {
      for (const target of item.targets) {
        const id = normalizeTestFileIdentity(target, repoRoot);
        if (id && seenNodeTargetIds.has(id)) continue;
        if (id) seenNodeTargetIds.add(id);
        nodeTargets.push(target);
      }
    }
  }
  const vitestGroups = [...vitestMap.entries()].map(([appRelDir, subTargets]) => ({
    appRelDir,
    subTargets,
  }));

  if (vitestGroups.length > 0 && nodeTargets.length === 0) {
    return { mode: 'vitest', flags, vitestGroups };
  }
  if (vitestGroups.length > 0 && nodeTargets.length > 0) {
    return { mode: 'mixed', flags, vitestGroups, nodeTargets };
  }
  if (nodeTargets.length === 0) {
    return {
      mode: 'error',
      code: 1,
      message: `[run-tests] Fail-closed guard: discovered 0 node:test files under ${positional.join(', ')}`,
    };
  }
  return { mode: 'node-test', flags, nodeTargets };
}

function runNodeTestTargets(nodeTargets, extraFlags = []) {
  const env = withFastSqlite(
    makeCleanEnv(['LEAF_PI_AI_PATH', 'LEAF_TEST_FAST_SQLITE']),
  );
  if (hasNoTestIsolationArg(extraFlags)) {
    env.NODE_TEST_CONTEXT = '1';
  }
  const isolated = new Set([
    ...ISOLATED_BENCH_TEST_FILES,
    'packages/kernel/test/schema-db.test.ts',
  ]);
  const isolatedTargets = nodeTargets.filter((target) => isolated.has(normalizeRelPosix(target)));
  const regularTargets = nodeTargets.filter((target) => !isolated.has(normalizeRelPosix(target)));
  const run = (targets, forcedConcurrency = null) => {
    if (targets.length === 0) return 0;
    const flags = [...extraFlags];
    if (forcedConcurrency !== null) {
      for (let i = flags.length - 1; i >= 0; i -= 1) {
        if (flags[i] === '--test-concurrency' || String(flags[i]).startsWith('--test-concurrency=')) {
          flags.splice(i, flags[i] === '--test-concurrency' ? 2 : 1);
        }
      }
      flags.push(`--test-concurrency=${forcedConcurrency}`);
    }
    const concurrencyArgs = buildDefaultConcurrencyArgs(flags);
    const res = spawnSync(
      process.execPath,
      [SOURCE_CONDITION_ARG, DRAIN_GUARD_ARG, '--test', '--test-timeout=60000', ...concurrencyArgs, ...flags, ...targets],
      { cwd: REPO_ROOT, env, stdio: 'inherit' },
    );
    return res.status ?? 1;
  };
  const regularStatus = run(regularTargets);
  if (regularStatus !== 0) return regularStatus;
  return run(isolatedTargets, 1);
}

function runVitestAppSuite(appRelDir, subTargets = []) {
  const appAbsDir = path.join(REPO_ROOT, ...appRelDir.split('/'));
  const vitestEntry = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  if (!fs.existsSync(vitestEntry)) {
    console.error('[run-tests] Missing workspace Vitest. Run npm ci at the repository root.');
    return 1;
  }
  const env = withFastSqlite(
    makeCleanEnv(['LEAF_TEST_FAST_SQLITE']),
  );
  const configName = 'vitest.config.ts';
  const configPath = path.join(appAbsDir, configName);
  if (!fs.existsSync(configPath)) {
    console.error(`[run-tests] Error: ${appRelDir}/${configName} not found; refusing an unscoped Vitest run.`);
    return 1;
  }
  const res = spawnSync(
    process.execPath,
    [vitestEntry, 'run', '--config', configPath, '--configLoader', 'native', ...subTargets],
    { cwd: appAbsDir, env, stdio: 'inherit' },
  );
  return res.status ?? 1;
}

export async function runAffectedSuite({ baseRef = null, includeUi = true, dryRun = false } = {}) {
  const changed = collectAffectedChangedFiles(REPO_ROOT, baseRef);
  if (!changed.ok) {
    console.log(`# [affected] ${changed.reason}; falling back to full suite (--all)`);
    if (dryRun) {
      console.log(JSON.stringify({ fallbackToAll: true, fallbackReasons: [changed.reason], includeUi }, null, 2));
      process.exit(0);
    }
    await runFullSuite({ includeUi });
    return;
  }

  const plan = planAffectedTestRun({
    changedFiles: changed.files,
    repoRoot: REPO_ROOT,
    includeUi,
  });

  if (dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  }

  if (plan.fallbackToAll) {
    console.log(
      `# [affected] fail-closed fallback to full suite (--all): ${plan.fallbackReasons.slice(0, 5).join('; ')}`,
    );
    await runFullSuite({ includeUi });
    return;
  }

  console.log(
    `# [affected] changed=${plan.changedFiles.length} packages=[${plan.affectedPackages.join(', ')}] ` +
      `coreFiles=${plan.coreFiles.length} harnessFiles=${plan.harnessFiles.length} ` +
      `desktopFiles=${plan.desktopFiles.length} consoleVitest=${plan.runConsoleVitest} ratchets=true`,
  );

  if (plan.coreFiles.length > 0) {
    const coreRes = await executeCoreSuite({ files: plan.coreFiles, label: 'test:affected:core' });
    if (!coreRes.ok) {
      process.exit(1);
    }
  }

  const ratchetCode = executeRatchetSuite();
  if (ratchetCode !== 0) {
    process.exit(ratchetCode);
  }

  if (plan.harnessFiles.length > 0) {
    const harnessCode = await executeHarnessSuite([], {
      files: plan.harnessFiles,
      label: 'test:affected:harness',
    });
    if (harnessCode !== 0) {
      process.exit(harnessCode);
    }
  }

  if (plan.runDesktopTests && plan.desktopFiles.length > 0) {
    const prepared = prepareRuntimeForTests();
    if (prepared !== 0) process.exit(prepared);
    const desktopCode = runNodeTestTargets(plan.desktopFiles);
    if (desktopCode !== 0) {
      process.exit(desktopCode);
    }
  }

  if (plan.runConsoleVitest) {
    for (const appRelDir of VITEST_APP_SUITES) {
      const vitestCode = runVitestAppSuite(appRelDir);
      if (vitestCode !== 0) {
        process.exit(vitestCode);
      }
    }
  }

  process.exit(0);
}

export async function runFullSuite({ includeUi = true } = {}) {
  const coreRes = await executeCoreSuite();
  if (!coreRes.ok) {
    process.exit(1);
  }

  const ratchetCode = executeRatchetSuite();
  if (ratchetCode !== 0) {
    process.exit(ratchetCode);
  }

  const harnessCode = await executeHarnessSuite();
  if (harnessCode !== 0) {
    process.exit(harnessCode);
  }

  const rustCode = executeRustSuite();
  if (rustCode !== 0) {
    process.exit(rustCode);
  }

  const desktopFiles = discoverSuiteTestFiles(REPO_ROOT, ['apps/desktop/test']);
  if (desktopFiles.length === 0) {
    console.error('[run-tests] Fail-closed guard: discovered 0 apps/desktop test files');
    process.exit(1);
  }
  const prepared = prepareRuntimeForTests();
  if (prepared !== 0) process.exit(prepared);
  const desktopCode = runNodeTestTargets(desktopFiles);
  if (desktopCode !== 0) {
    process.exit(desktopCode);
  }

  if (includeUi) {
    for (const appRelDir of VITEST_APP_SUITES) {
      const vitestCode = runVitestAppSuite(appRelDir);
      if (vitestCode !== 0) {
        process.exit(vitestCode);
      }
    }
  }

  process.exit(0);
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(SELF_SCRIPT_PATH);
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const plan = resolveRunTestsCliPlan(process.argv.slice(2), REPO_ROOT);
  if (plan.mode === 'error') {
    console.error(plan.message);
    process.exit(plan.code);
  } else if (plan.mode === 'affected') {
    await runAffectedSuite({
      baseRef: plan.baseRef,
      includeUi: plan.includeUi !== false,
      dryRun: plan.dryRun === true,
    });
  } else if (plan.mode === 'core') {
    await runCoreSuite(plan.extraArgs);
  } else if (plan.mode === 'harness') {
    await runHarnessSuite(plan.extraArgs);
  } else if (plan.mode === 'ratchets') {
    await runRatchetSuite(plan.extraArgs);
  } else if (plan.mode === 'rust') {
    process.exit(executeRustSuite(plan.extraArgs));
  } else if (plan.mode === 'all') {
    await runFullSuite({ includeUi: plan.includeUi !== false });
  } else if (plan.mode === 'vitest') {
    for (const group of plan.vitestGroups) {
      const code = runVitestAppSuite(group.appRelDir, group.subTargets);
      if (code !== 0) process.exit(code);
    }
    process.exit(0);
  } else if (plan.mode === 'mixed') {
    const nodeCode = runNodeTestTargets(plan.nodeTargets, plan.flags);
    if (nodeCode !== 0) process.exit(nodeCode);
    for (const group of plan.vitestGroups) {
      const code = runVitestAppSuite(group.appRelDir, group.subTargets);
      if (code !== 0) process.exit(code);
    }
    process.exit(0);
  } else {
    process.exit(runNodeTestTargets(plan.nodeTargets, plan.flags));
  }
}

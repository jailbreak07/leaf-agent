#!/usr/bin/env node
// Cross-platform runner for architecture ratchets (replaces POSIX `env -u`)
// and reusable evaluator for Ratchet (d): pure non-blocking 800-LOC soft cohesion watermark.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { resolveSharedCompileCacheDir } from './run-tests.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubLiveLeafEnv } from '../packages/platform/src/index.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SOFT_WATERMARK_LOC = 800;

const RATCHET_D_PACKAGE_SRC_RE = /^packages\/[^./][^/]*\/src\/.+\.ts$/;
const RATCHET_D_APP_SRC_RE = /^apps\/[^./][^/]*(?:\/[^/]+)*\/(?:src|native-host)\/.+\.(?:ts|tsx)$/;
const EXCLUDED_WALK_SEGMENTS = new Set(['node_modules', '.git', 'dist', '.worktrees']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function countLinesOfCode(content) {
  if (typeof content !== 'string' || content.length === 0) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

export function isNormalizedRepoRelPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false;
  if (CONTROL_CHAR_RE.test(rawPath)) return false;
  if (rawPath !== rawPath.trim()) return false;
  if (rawPath.includes('\\') || rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    return false;
  }
  if (rawPath.startsWith('./') || rawPath.includes('//')) return false;
  const segments = rawPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return false;
  return path.posix.normalize(rawPath) === rawPath;
}

export function isRatchetDSourceScopePath(relPath) {
  if (!isNormalizedRepoRelPath(relPath)) return false;
  const segments = relPath.split('/');
  if (segments.some((seg) => EXCLUDED_WALK_SEGMENTS.has(seg))) return false;
  return RATCHET_D_PACKAGE_SRC_RE.test(relPath) || RATCHET_D_APP_SRC_RE.test(relPath);
}

export function formatArchCohesionHint(relPath, loc, softWatermarkLoc = SOFT_WATERMARK_LOC) {
  return (
    `[ARCH-COHESION-HINT] ${relPath} (${loc} LOC > ${softWatermarkLoc} soft watermark): ` +
    `evaluate single-responsibility cohesion vs multi-responsibility bloat ` +
    `(keep cohesive deep modules unified rather than splitting into shallow *-helpers.ts / *-utils.ts)`
  );
}

/**
 * Evaluate Ratchet (d): pure non-blocking 800-LOC soft cohesion watermark.
 * Emits `[ARCH-COHESION-HINT]` for any production source file exceeding `softWatermarkLoc`,
 * and NEVER fails `npm run check:arch` on LOC count alone.
 */
export function evaluateLongFileRatchet(files, opts = {}) {
  const softWatermarkLoc =
    typeof opts.softWatermarkLoc === 'number' &&
    Number.isInteger(opts.softWatermarkLoc) &&
    opts.softWatermarkLoc > 0
      ? opts.softWatermarkLoc
      : SOFT_WATERMARK_LOC;
  const hasCustomWarn = typeof opts.warn === 'function';
  const warn = hasCustomWarn
    ? opts.warn
    : opts.silent === true
      ? () => {}
      : (msg) => console.warn(msg);
  const verbose =
    typeof opts.verbose === 'boolean'
      ? opts.verbose
      : hasCustomWarn || process.env.LEAF_ARCH_VERBOSE === '1';

  const hints = [];

  for (const file of files) {
    const relPath = String(file.relPath ?? '').replace(/\\/g, '/');
    let loc;
    if (typeof file.loc === 'number' && Number.isInteger(file.loc) && file.loc >= 0) {
      loc = file.loc;
    } else if (typeof file.content === 'string') {
      loc = countLinesOfCode(file.content);
    } else {
      continue;
    }

    if (loc <= softWatermarkLoc) {
      continue;
    }

    const message = formatArchCohesionHint(relPath, loc, softWatermarkLoc);
    hints.push({ relPath, loc, message });
    if (verbose) {
      warn(message);
    }
  }

  if (!verbose && hints.length > 0) {
    warn(
      `[ARCH-COHESION-HINT] ${hints.length} modules exceed ${softWatermarkLoc}-LOC soft watermark ` +
        `(set LEAF_ARCH_VERBOSE=1 to list all)`,
    );
  }

  return {
    ok: true,
    softWatermarkLoc,
    hints,
    violations: [],
  };
}

export function isSameFilePath(pathA, pathB, platform = process.platform) {
  if (platform === 'win32') {
    return pathA.toLowerCase() === pathB.toLowerCase();
  }
  return pathA === pathB;
}

export function isMainEntry(metaUrl, argv1 = process.argv[1], opts = {}) {
  if (!argv1) return false;
  const platform = opts.platform ?? process.platform;
  const realpath = opts.realpath ?? fs.realpathSync.native;
  const metaPath = fileURLToPath(metaUrl, { windows: platform === 'win32' });
  try {
    return isSameFilePath(realpath(argv1), realpath(metaPath), platform);
  } catch {
    const pathImpl = platform === 'win32' ? path.win32 : path;
    return isSameFilePath(pathImpl.resolve(argv1), pathImpl.resolve(metaPath), platform);
  }
}

const RATCHET_TESTS_REL_DIR = 'test/ratchets';
const NODE_TEST_VALUE_FLAGS = new Set([
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
  '--conditions',
  '-C',
  '--env-file',
  '--env-file-if-exists',
  '--import',
  '--loader',
  '--require',
  '-r',
]);

export function splitRatchetCliArgs(extraArgs = []) {
  const flags = [];
  const positional = [];
  let afterDoubleDash = false;

  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = String(extraArgs[i]);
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
      if (!arg.includes('=') && NODE_TEST_VALUE_FLAGS.has(arg) && i + 1 < extraArgs.length) {
        flags.push(String(extraArgs[i + 1]));
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }

  return { flags, positional };
}

export function discoverRatchetTestFiles(repoRoot = REPO_ROOT) {
  const ratchetsAbsDir = path.join(repoRoot, 'test', 'ratchets');
  if (!fs.existsSync(ratchetsAbsDir)) return [];
  return fs
    .readdirSync(ratchetsAbsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.test.ts'),
    )
    .map((entry) => `${RATCHET_TESTS_REL_DIR}/${entry.name}`)
    .sort();
}

export function resolveRatchetTestTargets(repoRoot = REPO_ROOT, extraArgs = []) {
  const { positional } = splitRatchetCliArgs(extraArgs);
  if (positional.length > 0) {
    return positional;
  }
  return discoverRatchetTestFiles(repoRoot);
}

export function buildRatchetEnv(baseEnv = process.env) {
  const env = scrubLiveLeafEnv(baseEnv);
  delete env.NODE_TEST_CONTEXT;
  if (!env.NODE_DISABLE_COMPILE_CACHE && !env.NODE_COMPILE_CACHE) {
    const cacheDir = resolveSharedCompileCacheDir(baseEnv);
    if (cacheDir) env.NODE_COMPILE_CACHE = cacheDir;
  }
  return env;
}

if (isMainEntry(import.meta.url)) {
  const env = buildRatchetEnv(process.env);

  const extraArgs = process.argv.slice(2);
  const { flags } = splitRatchetCliArgs(extraArgs);
  const targets = resolveRatchetTestTargets(REPO_ROOT, extraArgs);
  if (targets.length === 0) {
    console.error('[run-ratchets] Fail-closed guard: discovered 0 test/ratchets/*.test.ts files');
    process.exit(1);
  }

  const res = spawnSync(
    process.execPath,
    ['--conditions=@leaf/source', '--test', '--test-timeout=60000', ...flags, ...targets],
    {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
    },
  );

  process.exit(res.status ?? 1);
}

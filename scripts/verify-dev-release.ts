#!/usr/bin/env node
// Leaf Agent Transient Real-Config Preflight Gate.
// Executes in ~2-4s with 0 systemd units and 0 LLM quota:
//   1. Verifies release dist bundle (when --release-dir exists).
//   2. Online-clones state.db via SQLite `VACUUM INTO` into an ephemeral tmpdir,
//      runs candidate `openKernelDb()` migrations, and asserts `PRAGMA quick_check = ok`.
//   3. Boots an ephemeral candidate `startKernel` on temp UDS (+ ephemeral Gateway HTTP on
//      `127.0.0.1:0` unless `--skip-http-smoke`), probes core RPCs & `/healthz`, and shuts down.
//   4. Runs in-process production routing & credential preflight using the exact
//      `resolveTurnExecutionPlan()` SSoT + `PolicyStore` + `loadConfiguredLocalRuntimes()` + `driver.probe()`.
// Writes a structured JSON receipt to `--receipt-out` when provided.

import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openKernelDb, startKernel } from '../packages/kernel/src/index.ts';
import {
  assertRuntimeResource,
  isTestRuntime,
  PolicyStore,
  RELEASE_CANARY_ACTOR_ID,
  parseCliPrefixFromModel,
  parseTestForceDriver,
  resolveCurrentReleaseSha,
  resolveModelFromPolicyAndEnv,
  resolvePolicyFilePath,
  resolveTurnExecutionPlan,
  scrubLiveLeafEnv,
} from '../packages/platform/src/index.ts';
import { resolveApiProviderConfigFromEnv } from '../packages/runner/src/api-provider-config.ts';
import {
  createRunnerHarnessRegistry,
  resolveHandshakeExtraArgs,
  resolveNativeHarnessTarget,
} from '../packages/runner/src/harness-turn-executors.ts';
import { loadConfiguredLocalRuntimes, resolveModelProviderFromEnv } from '../packages/runner/src/host-turn-env.ts';
import { cloneStateDbSafely } from '../apps/console/e2e/inspect/seed.ts';
import { verifyReleaseDistFreshness } from './check-dist.mjs';
import { runFastBrowserSmoke } from './e2e-console-inspect.ts';
import { closeBrowserWithTimeout, isLocalChromiumAvailable } from './lib/playwright-resolver.ts';

const SCRIPT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function assertReleaseDirMatchesRepoRoot(
  releaseDir: string,
  repoRoot: string = SCRIPT_REPO_ROOT,
): void {
  if (!releaseDir || !fs.existsSync(releaseDir)) {
    throw new Error(`Invalid --release-dir: directory does not exist (${releaseDir || '(empty)'})`);
  }
  const releaseReal = fs.realpathSync(releaseDir);
  const repoReal = fs.realpathSync(repoRoot);
  if (releaseReal !== repoReal) {
    throw new Error(
      `Refusing cross-release preflight: --release-dir (${releaseReal}) does not match script repository root (${repoReal}). Invoke ${path.join(releaseReal, 'scripts', 'verify-dev-release.ts')} instead.`,
    );
  }
}

function hasAnyTsSourceUnderPackages(packagesDir: string): boolean {
  if (!fs.existsSync(packagesDir)) return false;
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const srcDir = path.join(packagesDir, entry.name, 'src');
    if (!fs.existsSync(srcDir)) continue;
    const stack = [srcDir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const child of fs.readdirSync(cur, { withFileTypes: true })) {
        if (child.isDirectory()) stack.push(path.join(cur, child.name));
        else if (child.isFile() && child.name.endsWith('.ts')) return true;
      }
    }
  }
  return false;
}

/**
 * True when `releaseDir` is an unpacked dist-only release (e.g. `npm pack` tarball)
 * containing compiled `packages/*\/dist/*.js` and `ctx-bundle/index.js`, with zero
 * `scripts/verify-dev-release.ts` and zero `packages/*\/src/*.ts` files.
 */
export function isStandaloneDistReleaseDir(releaseDir: string): boolean {
  if (!releaseDir || !fs.existsSync(releaseDir)) return false;
  try {
    if (!fs.statSync(releaseDir).isDirectory()) return false;
  } catch {
    return false;
  }
  if (fs.existsSync(path.join(releaseDir, 'scripts', 'verify-dev-release.ts'))) return false;
  const packagesDir = path.join(releaseDir, 'packages');
  if (!fs.existsSync(packagesDir) || hasAnyTsSourceUnderPackages(packagesDir)) return false;
  const requiredCompiled = [
    'packages/kernel/dist/index.js',
    'packages/gateway/dist/index.js',
    'packages/platform/dist/index.js',
    'packages/runner/dist/index.js',
    'packages/cli/dist/ctx-bundle/index.js',
  ];
  return requiredCompiled.every((rel) => fs.existsSync(path.join(releaseDir, rel)));
}

interface CandidateReleaseRuntime {
  openKernelDb: typeof openKernelDb;
  startKernel: typeof startKernel;
  PolicyStore: typeof PolicyStore;
  RELEASE_CANARY_ACTOR_ID: typeof RELEASE_CANARY_ACTOR_ID;
  parseCliPrefixFromModel: typeof parseCliPrefixFromModel;
  parseTestForceDriver: typeof parseTestForceDriver;
  resolveModelFromPolicyAndEnv: typeof resolveModelFromPolicyAndEnv;
  resolvePolicyFilePath: typeof resolvePolicyFilePath;
  resolveTurnExecutionPlan: typeof resolveTurnExecutionPlan;
  scrubLiveLeafEnv: typeof scrubLiveLeafEnv;
  resolveApiProviderConfigFromEnv: typeof resolveApiProviderConfigFromEnv;
  createRunnerHarnessRegistry: typeof createRunnerHarnessRegistry;
  resolveNativeHarnessTarget: typeof resolveNativeHarnessTarget;
  loadConfiguredLocalRuntimes: typeof loadConfiguredLocalRuntimes;
  resolveModelProviderFromEnv: typeof resolveModelProviderFromEnv;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  startGateway: (opts: Record<string, unknown>) => Promise<any>;
}

async function loadCandidateReleaseRuntime(releaseDir: string): Promise<CandidateReleaseRuntime> {
  const distFiles = {
    kernel: path.join(releaseDir, 'packages/kernel/dist/index.js'),
    platform: path.join(releaseDir, 'packages/platform/dist/index.js'),
    runner: path.join(releaseDir, 'packages/runner/dist/index.js'),
    harnessExecutors: path.join(releaseDir, 'packages/runner/dist/harness-turn-executors.js'),
    hostTurnEnv: path.join(releaseDir, 'packages/runner/dist/host-turn-env.js'),
    gateway: path.join(releaseDir, 'packages/gateway/dist/index.js'),
  };
  if (Object.values(distFiles).every((p) => fs.existsSync(p))) {
    const [kernelMod, platformMod, runnerMod, executorsMod, hostTurnMod, gwMod] = await Promise.all([
      import(pathToFileURL(distFiles.kernel).href),
      import(pathToFileURL(distFiles.platform).href),
      import(pathToFileURL(distFiles.runner).href),
      import(pathToFileURL(distFiles.harnessExecutors).href),
      import(pathToFileURL(distFiles.hostTurnEnv).href),
      import(pathToFileURL(distFiles.gateway).href),
    ]);
    return {
      openKernelDb: kernelMod.openKernelDb,
      startKernel: kernelMod.startKernel,
      PolicyStore: platformMod.PolicyStore,
      RELEASE_CANARY_ACTOR_ID: platformMod.RELEASE_CANARY_ACTOR_ID,
      parseCliPrefixFromModel: platformMod.parseCliPrefixFromModel,
      parseTestForceDriver: platformMod.parseTestForceDriver,
      resolveModelFromPolicyAndEnv: platformMod.resolveModelFromPolicyAndEnv,
      resolvePolicyFilePath: platformMod.resolvePolicyFilePath,
      resolveTurnExecutionPlan: platformMod.resolveTurnExecutionPlan,
      scrubLiveLeafEnv: platformMod.scrubLiveLeafEnv,
      resolveApiProviderConfigFromEnv: runnerMod.resolveApiProviderConfigFromEnv,
      createRunnerHarnessRegistry: executorsMod.createRunnerHarnessRegistry,
      resolveNativeHarnessTarget: executorsMod.resolveNativeHarnessTarget,
      loadConfiguredLocalRuntimes: hostTurnMod.loadConfiguredLocalRuntimes,
      resolveModelProviderFromEnv: hostTurnMod.resolveModelProviderFromEnv,
      startGateway: gwMod.startGateway,
    };
  }
  return {
    openKernelDb,
    startKernel,
    PolicyStore,
    RELEASE_CANARY_ACTOR_ID,
    parseCliPrefixFromModel,
    parseTestForceDriver,
    resolveModelFromPolicyAndEnv,
    resolvePolicyFilePath,
    resolveTurnExecutionPlan,
    scrubLiveLeafEnv,
    resolveApiProviderConfigFromEnv,
    createRunnerHarnessRegistry,
    resolveNativeHarnessTarget,
    loadConfiguredLocalRuntimes,
    resolveModelProviderFromEnv,
    startGateway: async (gwOpts) => {
      const gwMod = await import('../packages/gateway/src/index.ts');
      return gwMod.startGateway(gwOpts as Parameters<typeof gwMod.startGateway>[0]);
    },
  };
}

function resolvePlaywrightLookupRoot(releaseDir: string): string {
  if (
    releaseDir &&
    (fs.existsSync(path.join(releaseDir, 'node_modules', 'playwright-core')) ||
      fs.existsSync(path.join(releaseDir, 'node_modules', 'playwright')) ||
      fs.existsSync(path.join(releaseDir, '.git')))
  ) {
    return releaseDir;
  }
  return SCRIPT_REPO_ROOT;
}

export interface VerifyCheckResult {
  name: string;
  ok: boolean;
  skipped?: boolean;
  durationMs: number;
  detail: string;
  meta?: Record<string, unknown>;
}

export interface SqliteSchemaSnapshot {
  readonly userVersion: number;
  readonly tables: Readonly<Record<string, readonly string[]>>;
}

export interface SqliteSchemaMigrationDiff {
  readonly preUserVersion: number | null;
  readonly postUserVersion: number;
  readonly schemaMutated: boolean;
  readonly droppedTables: string[];
  readonly addedTables: string[];
  readonly droppedColumns: string[];
  readonly addedColumns: string[];
  readonly backwardCompatibleWithClonedSchema: boolean;
  readonly migrationDurationMs: number;
  readonly recommendedHealthTimeoutSec: number;
}

export interface VerifyReceipt {
  schemaVersion: 1;
  sha: string;
  verifiedAt: string;
  verifiedAtMs: number;
  passed: boolean;
  durationMs: number;
  realAgyProbe: boolean;
  schemaMutated: boolean;
  droppedTables: string[];
  droppedColumns: string[];
  backwardCompatibleWithClonedSchema: boolean;
  migrationDurationMs: number;
  recommendedHealthTimeoutSec: number;
  preUserVersion: number | null;
  postUserVersion: number | null;
  checks: VerifyCheckResult[];
}

export function computeRecommendedHealthTimeoutSec(migrationDurationMs: number): number {
  const safeMs = Number.isFinite(migrationDurationMs) && migrationDurationMs > 0 ? migrationDurationMs : 0;
  return Math.max(45, Math.ceil(safeMs / 1000) * 3 + 15);
}

export function captureSqliteSchemaSnapshot(db: DatabaseSync): SqliteSchemaSnapshot {
  const uvRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const userVersion = typeof uvRow?.user_version === 'number' && Number.isFinite(uvRow.user_version)
    ? uvRow.user_version
    : 0;
  const tableRows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`)
    .all() as Array<{ name?: string }>;
  const tables: Record<string, readonly string[]> = {};
  for (const row of tableRows) {
    const tableName = typeof row.name === 'string' ? row.name : '';
    if (!tableName) continue;
    const quoted = tableName.replaceAll('"', '""');
    try {
      const colRows = db.prepare(`PRAGMA table_info("${quoted}")`).all() as Array<{ name?: string }>;
      tables[tableName] = colRows
        .map((c) => (typeof c.name === 'string' ? c.name : ''))
        .filter((c) => c.length > 0)
        .sort();
    } catch {
      tables[tableName] = [];
    }
  }
  return { userVersion, tables };
}

export function diffSqliteSchemaSnapshots(
  pre: SqliteSchemaSnapshot | null,
  post: SqliteSchemaSnapshot,
  migrationDurationMs: number,
): SqliteSchemaMigrationDiff {
  const safeDurationMs = Number.isFinite(migrationDurationMs) && migrationDurationMs >= 0
    ? Math.round(migrationDurationMs)
    : 0;
  const recommendedHealthTimeoutSec = computeRecommendedHealthTimeoutSec(safeDurationMs);
  if (!pre) {
    return {
      preUserVersion: null,
      postUserVersion: post.userVersion,
      schemaMutated: false,
      droppedTables: [],
      addedTables: [],
      droppedColumns: [],
      addedColumns: [],
      backwardCompatibleWithClonedSchema: true,
      migrationDurationMs: safeDurationMs,
      recommendedHealthTimeoutSec,
    };
  }
  const preTables = new Set(Object.keys(pre.tables));
  const postTables = new Set(Object.keys(post.tables));
  const droppedTables = [...preTables].filter((t) => !postTables.has(t)).sort();
  const addedTables = [...postTables].filter((t) => !preTables.has(t)).sort();
  const droppedColumns: string[] = [];
  const addedColumns: string[] = [];

  for (const table of [...preTables].filter((t) => postTables.has(t)).sort()) {
    const preCols = new Set(pre.tables[table] ?? []);
    const postCols = new Set(post.tables[table] ?? []);
    for (const col of preCols) {
      if (!postCols.has(col)) droppedColumns.push(`${table}.${col}`);
    }
    for (const col of postCols) {
      if (!preCols.has(col)) addedColumns.push(`${table}.${col}`);
    }
  }
  droppedColumns.sort();
  addedColumns.sort();

  const schemaMutated =
    pre.userVersion !== post.userVersion ||
    droppedTables.length > 0 ||
    addedTables.length > 0 ||
    droppedColumns.length > 0 ||
    addedColumns.length > 0;
  const backwardCompatibleWithClonedSchema = droppedTables.length === 0 && droppedColumns.length === 0;

  return {
    preUserVersion: pre.userVersion,
    postUserVersion: post.userVersion,
    schemaMutated,
    droppedTables,
    addedTables,
    droppedColumns,
    addedColumns,
    backwardCompatibleWithClonedSchema,
    migrationDurationMs: safeDurationMs,
    recommendedHealthTimeoutSec,
  };
}

export interface VerifyDevOptions {
  sha: string;
  releaseDir: string;
  stateDb: string;
  prodEnvFile: string;
  receiptOut?: string;
  skipHttpSmoke: boolean;
  noAgyProbe: boolean;
  noBrowserE2e?: boolean;
  requireBrowserE2e?: boolean;
  explicitUiE2e?: boolean;
  explicitStateDb?: boolean;
  explicitProdEnvFile?: boolean;
  allowFreshDb?: boolean;
  enforceReleaseDirMatch?: boolean;
  json: boolean;
}

const REQUIRED_TABLES = [
  'actors',
  'issues',
  'inbox',
  'messages_meta',
  'sync_actions',
  'nodes',
  'worktree_leases',
  'release_turn_outcomes',
] as const;

const DEFAULT_PROD_SETTINGS_PATHS = [
  '/var/lib/leaf/cutover/current/settings.json',
  '/var/lib/leaf/v4/settings.json',
] as const;

export function parseVerifyArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): VerifyDevOptions {
  let sha = '';
  let releaseDir = env.LEAF_RELEASE_DIR?.trim() || env.LEAF_DEV_DIR?.trim() || process.cwd();
  let stateDb = env.LEAF_STATE_DB?.trim() || env.LEAF_DEV_STATE_DB?.trim() || '/var/lib/leaf/v4/state.db';
  let prodEnvFile = env.LEAF_PROD_ENV_FILE?.trim() || '/etc/leaf/leaf.env';
  let receiptOut: string | undefined;
  let skipHttpSmoke = false;
  let noAgyProbe = false;
  let noBrowserE2e = false;
  let requireBrowserE2e = false;
  let explicitUiE2e = false;
  let explicitNoBrowserE2e = false;
  let explicitStateDb = false;
  let explicitProdEnvFile = false;
  let allowFreshDb = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      i += 1;
      if (i >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[i]!;
    };
    switch (arg) {
      case '--sha':
        sha = next();
        break;
      case '--release-dir':
        releaseDir = next();
        break;
      case '--state-db':
        stateDb = next();
        explicitStateDb = true;
        break;
      case '--prod-env-file':
        prodEnvFile = next();
        explicitProdEnvFile = true;
        break;
      case '--allow-fresh-db':
        allowFreshDb = true;
        break;
      case '--receipt-out':
        receiptOut = next();
        break;
      case '--no-agy-probe':
        noAgyProbe = true;
        break;
      case '--skip-http-smoke':
        skipHttpSmoke = true;
        break;
      case '--no-browser-e2e':
        noBrowserE2e = true;
        explicitNoBrowserE2e = true;
        break;
      case '--ui-e2e':
      case '--browser-e2e':
        requireBrowserE2e = true;
        explicitUiE2e = true;
        noBrowserE2e = false;
        break;
      case '--json':
        json = true;
        break;
      // Backwards-compatible legacy flags (accepted cleanly as no-ops)
      case '--base-url':
      case '--kernel-sock':
      case '--execd-sock':
      case '--execd-auth-token':
      case '--work-dir':
      case '--runner-unit-prefix':
      case '--kernel-unit':
      case '--stable-kernel-sock':
      case '--auth-token':
        next();
        break;
      case '--real-agy-probe':
      case '--skip-systemd-restarts':
        break;
      case '-h':
      case '--help':
        process.stdout.write(
          'Usage: verify-dev-release.ts [--sha SHA] [--release-dir PATH] [--state-db PATH] ' +
            '[--prod-env-file PATH] [--receipt-out PATH] [--no-agy-probe] [--skip-http-smoke] [--no-browser-e2e] [--ui-e2e] [--json]\n',
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (explicitUiE2e && explicitNoBrowserE2e) {
    throw new Error('Cannot combine --ui-e2e / --browser-e2e with --no-browser-e2e');
  }
  if (skipHttpSmoke && requireBrowserE2e) {
    throw new Error('Cannot combine --skip-http-smoke with --ui-e2e / --browser-e2e');
  }

  // Default requireBrowserE2e=true whenever built Console dist (/assets) exists in releaseDir
  // and local headless Chromium is resolvable, unless explicitly disabled via --no-browser-e2e
  // or --skip-http-smoke.
  if (!explicitUiE2e && !noBrowserE2e && !skipHttpSmoke) {
    const distDir = resolveReleaseConsoleDistDir(releaseDir);
    if (
      distDir &&
      fs.existsSync(path.join(distDir, 'assets')) &&
      isLocalChromiumAvailable({ repoRoot: resolvePlaywrightLookupRoot(releaseDir), env }).available
    ) {
      requireBrowserE2e = true;
    }
  }

  return {
    sha: sha.trim() || resolveCurrentReleaseSha(env, releaseDir),
    releaseDir,
    stateDb,
    prodEnvFile,
    ...(receiptOut ? { receiptOut } : {}),
    skipHttpSmoke,
    noAgyProbe,
    noBrowserE2e,
    requireBrowserE2e,
    explicitUiE2e,
    explicitStateDb,
    explicitProdEnvFile,
    allowFreshDb,
    enforceReleaseDirMatch: true,
    json,
  };
}

export function udsRpc<T = Record<string, unknown>>(
  sockPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    assertRuntimeResource(sockPath, 'socket', 'client');
    const conn = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { conn.destroy(); } catch {}
      if (err) reject(err);
      else resolve(value as T);
    };
    const timer = setTimeout(
      () => finish(new Error(`UDS RPC timeout (${timeoutMs}ms) on ${sockPath}`)),
      timeoutMs,
    );
    timer.unref();
    conn.once('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    conn.once('connect', () => {
      conn.write(`${JSON.stringify(payload)}\n`);
    });
    conn.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as { stream?: boolean } & T;
            if (!parsed.stream) {
              finish(null, parsed);
              return;
            }
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        }
        nl = buf.indexOf('\n');
      }
    });
    conn.once('close', () => finish(new Error(`UDS socket closed before reply on ${sockPath}`)));
  });
}

async function kernelRpc<T = unknown>(
  sockPath: string,
  op: string,
  extra: Record<string, unknown> = {},
  timeoutMs = 5_000,
): Promise<T> {
  const id = `verify-${crypto.randomBytes(4).toString('hex')}`;
  const res = await udsRpc<{ ok: boolean; data?: T; error?: { code?: string; message?: string } }>(
    sockPath,
    { id, op, ...extra },
    timeoutMs,
  );
  if (!res.ok) {
    throw new Error(`kernel ${op} failed: ${res.error?.code ?? 'ERR'} ${res.error?.message ?? ''}`.trim());
  }
  return res.data as T;
}

function openRoDb(dbPath: string): DatabaseSync {
  assertRuntimeResource(dbPath, 'db', 'client');
  return new DatabaseSync(dbPath, { readOnly: true });
}

async function runCheck(
  name: string,
  fn: () => Promise<{ detail: string; meta?: Record<string, unknown>; skipped?: boolean }>,
): Promise<VerifyCheckResult> {
  const t0 = Date.now();
  try {
    const r = await fn();
    return {
      name,
      ok: true,
      ...(r.skipped ? { skipped: true } : {}),
      durationMs: Date.now() - t0,
      detail: r.detail,
      ...(r.meta ? { meta: r.meta } : {}),
    };
  } catch (err) {
    return {
      name,
      ok: false,
      durationMs: Date.now() - t0,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function checkBuildAndDist(releaseDir: string): Promise<VerifyCheckResult> {
  return runCheck('build_and_dist', async () => {
    const pkgPath = path.join(releaseDir, 'package.json');
    const primaryHtmlPath = path.join(releaseDir, 'apps', 'console', 'dist', 'index.html');
    const legacyHtmlPath = path.join(releaseDir, 'apps', 'console-vnext', 'dist', 'index.html');
    const htmlPath = fs.existsSync(primaryHtmlPath) ? primaryHtmlPath : legacyHtmlPath;
    if (!fs.existsSync(pkgPath)) throw new Error(`Missing ${pkgPath}`);
    if (!fs.existsSync(htmlPath)) throw new Error(`Missing Console dist bundle: ${primaryHtmlPath}`);
    const pkgRaw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    if (pkgRaw?.dependencies && typeof pkgRaw.dependencies['@botiverse/oar'] === 'string') {
      const oarPkgPath = path.join(releaseDir, 'node_modules', '@botiverse', 'oar', 'package.json');
      if (!fs.existsSync(oarPkgPath)) {
        throw new Error(
          `Missing required runtime dependency @botiverse/oar in staged release (${oarPkgPath}); run npm install --omit=optional before staging`,
        );
      }
    }
    const html = fs.readFileSync(htmlPath, 'utf8');
    if (!/<script\b/i.test(html)) throw new Error(`${htmlPath} does not contain a <script tag`);
    const distFreshness = verifyReleaseDistFreshness(releaseDir);
    const label = htmlPath === primaryHtmlPath ? 'console' : 'console-vnext';
    return {
      detail: `package.json, runtime deps, ${label} dist/index.html (${html.length} bytes), and ${distFreshness.detail}`,
      meta: {
        checkedPackages: distFreshness.checkedPackages,
        checkedFiles: distFreshness.checkedFiles,
        ctxBundleChecked: distFreshness.ctxBundleChecked,
        ctxBundleBytes: distFreshness.ctxBundleBytes,
      },
    };
  });
}

/** Fast guard for ACP flag drift before a release symlink is swapped. */
export async function checkAgyAcpCompatibility(
  env: NodeJS.ProcessEnv = process.env,
  skip = false,
): Promise<VerifyCheckResult> {
  return runCheck('agy_acp_compatibility', async () => {
    if (skip) return { detail: 'agy ACP probe disabled by --no-agy-probe', skipped: true };
    const handshakeArgs = resolveHandshakeExtraArgs('oar-agy', true);
    if (handshakeArgs && handshakeArgs.length > 0) {
      throw new Error(`oar-agy handshake still carries stream-json flags: ${handshakeArgs.join(' ')}`);
    }
    const command = env.LEAF_AGY_BIN?.trim() || 'agy';
    const help = spawnSync(command, ['acp', '--help'], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
      timeout: 5_000,
    });
    const output = `${help.stdout ?? ''}\n${help.stderr ?? ''}`;
    if (help.error) throw new Error(`Unable to run ${command} acp --help: ${help.error.message}`);
    if (help.status !== 0 || !/Usage:\s*agy acp \[flags\]/u.test(output)) {
      throw new Error(`${command} acp --help failed (status=${help.status ?? 'signal'}): ${output.trim().slice(-500)}`);
    }
    return { detail: `${command} acp --help passed and oar-agy handshake argv is ACP-safe` };
  });
}

export async function checkKernelAndDb(kernelSock: string, stateDb: string): Promise<VerifyCheckResult> {
  return runCheck('kernel_and_db', async () => {
    const ping = await kernelRpc<{ ts: number; seq: number }>(kernelSock, 'ping');
    const metrics = await kernelRpc<{ activeTurns: number; draining?: boolean }>(kernelSock, 'scheduler.metrics');
    if (typeof metrics?.activeTurns !== 'number') throw new Error('scheduler.metrics missing numeric activeTurns');
    const actorList = await kernelRpc<{ actors: unknown[] }>(kernelSock, 'actor.list');
    if (!Array.isArray(actorList?.actors)) throw new Error('actor.list missing actors array');
    const nodeList = await kernelRpc<{ nodes: unknown[]; summary?: Record<string, unknown> }>(kernelSock, 'node.list');
    if (!Array.isArray(nodeList?.nodes)) throw new Error('node.list missing nodes array');
    const outcomes = await kernelRpc<{ rows: unknown[]; summary: Record<string, unknown> }>(
      kernelSock,
      'release.query_turn_outcomes',
      { query: { limit: 1 } },
    );
    if (!Array.isArray(outcomes?.rows)) throw new Error('release.query_turn_outcomes missing rows array');

    const db = openRoDb(stateDb);
    try {
      const uvRow = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (typeof uvRow?.user_version !== 'number' || uvRow.user_version < 5) {
        throw new Error(`Expected SQLite schema user_version >= 5, got ${String(uvRow?.user_version)}`);
      }
      const qcRows = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
      if (qcRows.length !== 1 || qcRows[0]?.quick_check !== 'ok') {
        throw new Error(`PRAGMA quick_check failed: ${qcRows.map((r) => r.quick_check).join('; ')}`);
      }
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
      if (missing.length > 0) throw new Error(`Missing required DB tables: ${missing.join(', ')}`);
      return {
        detail: `kernel ping seq=${ping.seq}, user_version=${uvRow.user_version}, quick_check=ok, actors=${actorList.actors.length}, nodes=${nodeList.nodes.length}`,
        meta: {
          seq: ping.seq,
          userVersion: uvRow.user_version,
          activeTurns: metrics.activeTurns,
          draining: Boolean(metrics.draining),
          actorsCount: actorList.actors.length,
          nodesCount: nodeList.nodes.length,
        },
      };
    } finally {
      db.close();
    }
  });
}

export function parseDotEnvFile(filePath: string): Record<string, string> | null {
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const body = t.startsWith('export ') ? t.slice(7).trim() : t;
      const eq = body.indexOf('=');
      if (eq <= 0) continue;
      const key = body.slice(0, eq).trim();
      let val = body.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
    return out;
  } catch {
    return null;
  }
}

function defaultHostSettingsPaths(): readonly string[] {
  if (isTestRuntime() || process.env.LEAF_PREFLIGHT_NO_HOST_SETTINGS === '1') {
    return [];
  }
  return DEFAULT_PROD_SETTINGS_PATHS;
}

function loadProdSettings(
  stateDb: string,
  overridePaths?: readonly string[],
): { settings: Record<string, unknown>; source?: string } {
  const candidates =
    overridePaths ?? [...defaultHostSettingsPaths(), path.join(path.dirname(path.resolve(stateDb)), 'settings.json')];
  for (const p of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { settings: parsed as Record<string, unknown>, source: p };
      }
    } catch {
      // try next path
    }
  }
  return { settings: {} };
}

export interface CoordinatorRoutingParityOptions {
  settingsPaths?: readonly string[];
  prodEnvPath?: string;
  prodEnv?: NodeJS.ProcessEnv;
  policyFilePath?: string;
  probeCliBinaries?: boolean;
  releaseDir?: string;
}

/**
 * In-process production routing & credential preflight using the exact `resolveTurnExecutionPlan()` SSoT,
 * `PolicyStore`, `loadConfiguredLocalRuntimes()`, and `driver.probe()`.
 */
export async function checkCoordinatorRoutingParity(
  stateDb: string,
  opts: CoordinatorRoutingParityOptions = {},
): Promise<VerifyCheckResult> {
  return runCheck('coordinator_routing_parity', async () => {
    const rt = opts.releaseDir ? await loadCandidateReleaseRuntime(opts.releaseDir) : null;
    const PolicyStoreCtor = rt?.PolicyStore ?? PolicyStore;
    const canaryActorId = rt?.RELEASE_CANARY_ACTOR_ID ?? RELEASE_CANARY_ACTOR_ID;
    const parseCliPrefix = rt?.parseCliPrefixFromModel ?? parseCliPrefixFromModel;
    const parseForceDriver = rt?.parseTestForceDriver ?? parseTestForceDriver;
    const resolveModelPolicy = rt?.resolveModelFromPolicyAndEnv ?? resolveModelFromPolicyAndEnv;
    const resolvePolicyPath = rt?.resolvePolicyFilePath ?? resolvePolicyFilePath;
    const resolveExecutionPlan = rt?.resolveTurnExecutionPlan ?? resolveTurnExecutionPlan;
    const resolveApiConfig = rt?.resolveApiProviderConfigFromEnv ?? resolveApiProviderConfigFromEnv;
    const createRegistry = rt?.createRunnerHarnessRegistry ?? createRunnerHarnessRegistry;
    const resolveNativeTarget = rt?.resolveNativeHarnessTarget ?? resolveNativeHarnessTarget;
    const loadLocalRuntimes = rt?.loadConfiguredLocalRuntimes ?? loadConfiguredLocalRuntimes;
    const resolveProviderEnv = rt?.resolveModelProviderFromEnv ?? resolveModelProviderFromEnv;

    const { settings, source: settingsSource } = loadProdSettings(stateDb, opts.settingsPaths);
    const parsedProdEnv =
      opts.prodEnv !== undefined ? { ...opts.prodEnv } : parseDotEnvFile(opts.prodEnvPath ?? '/etc/leaf/leaf.env');
    const hasProdEnv = parsedProdEnv !== null;
    const prodEnv: NodeJS.ProcessEnv = parsedProdEnv ?? {};
    const geminiEnv: NodeJS.ProcessEnv = { ...prodEnv, LEAF_MODEL_PROVIDER: prodEnv.LEAF_MODEL_PROVIDER?.trim() || 'gemini' };
    const mockEnv: NodeJS.ProcessEnv = { ...prodEnv, LEAF_MODEL_PROVIDER: 'mock' };
    const policyPath = resolvePolicyPath({ policyFilePath: opts.policyFilePath, dbPath: stateDb, env: prodEnv });
    const policy = new PolicyStoreCtor({ policyFilePath: policyPath, env: prodEnv }).getSnapshot().policy;
    const prodRegistry = createRegistry(prodEnv);
    const geminiRegistry = createRegistry(geminiEnv);
    const mockRegistry = createRegistry(mockEnv);
    const forceTestMock = parseForceDriver(prodEnv.LEAF_TEST_FORCE_DRIVER)?.kind === 'mock';

    const db = openRoDb(stateDb);
    let actors: Array<{ id: string; kind: string; model: string | null }> = [];
    try {
      actors = db
        .prepare(
          `SELECT id, kind, model FROM actors
           WHERE status NOT IN ('closed', 'killed', 'exited')
             AND id != ?
             AND kind IN ('root', 'project')`,
        )
        .all(canaryActorId) as Array<{ id: string; kind: string; model: string | null }>;
    } finally {
      db.close();
    }

    const failures: string[] = [];

    // 1. Synthetic regression guard: explicit CLI prefixes MUST NEVER be hijacked by LEAF_MODEL_PROVIDER
    const syntheticSpecs = [
      'agy-cli/gemini-4-neon',
      'oar-agy/gemini-4-neon',
      'codex/gpt-5',
      'claude/claude-opus-4-6',
      'opencode/gpt-5',
    ] as const;
    for (const [envLabel, evalEnv, reg] of [
      ['gemini', geminiEnv, geminiRegistry],
      ['mock', mockEnv, mockRegistry],
    ] as const) {
      for (const spec of syntheticSpecs) {
        const plan = resolveExecutionPlan({
          actor: { id: '__preflight_root__', kind: 'root', model: spec },
          resolvedModel: spec,
          settings,
          env: evalEnv,
        });
        if (plan.transport !== 'native-cli') {
          failures.push(
            `synthetic ${spec} hijacked to transport='${plan.transport}' (${plan.reason}) under ${envLabel} (LEAF_MODEL_PROVIDER=${evalEnv.LEAF_MODEL_PROVIDER ?? ''})`,
          );
          continue;
        }
        const target = resolveNativeTarget({
          runtimeMode: plan.runtimeMode,
          harnessDriverId: plan.driverId,
          resolvedModelRaw: spec,
          harnessRegistry: reg,
          env: evalEnv,
        });
        const driver = reg.require({
          ...(target.driverId ? { driverId: target.driverId } : {}),
          model: spec,
          env: evalEnv,
        });
        if (driver.id === 'mock' || driver.id === 'api') {
          failures.push(`synthetic ${spec} resolved forbidden driver '${driver.id}' under ${envLabel}`);
        }
      }
    }

    // 2. Check every active root / project actor against production config
    let nativeChecked = 0;
    let apiChecked = 0;
    const probedDrivers = new Set<string>();
    const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...prodEnv };

    for (const actor of actors) {
      const prodResolvedModel = resolveModelPolicy(actor.model, policy, prodEnv, '');
      const plan = resolveExecutionPlan({
        actor,
        resolvedModel: prodResolvedModel,
        settings,
        env: prodEnv,
      });

      const explicitCliPrefix = parseCliPrefix(prodResolvedModel);
      if (explicitCliPrefix && plan.transport !== 'native-cli') {
        failures.push(
          `actor ${actor.id} (${actor.kind}, model=${prodResolvedModel}) has explicit CLI prefix '${explicitCliPrefix.matchedPrefix}' but resolved to transport='${plan.transport}'`,
        );
        continue;
      }

      if (plan.transport === 'in-process-mock' && !forceTestMock) {
        failures.push(
          `actor ${actor.id} (${actor.kind}, model=${prodResolvedModel || 'default'}) resolved to 'in-process-mock' (${plan.reason}) without LEAF_TEST_FORCE_DRIVER=mock`,
        );
        continue;
      }

      if (plan.transport === 'native-cli') {
        nativeChecked += 1;
        for (const [envLabel, evalEnv, reg] of [
          ['prod', prodEnv, prodRegistry],
          ['gemini', geminiEnv, geminiRegistry],
          ['mock', mockEnv, mockRegistry],
        ] as const) {
          const evalPlan =
            envLabel === 'prod'
              ? plan
              : resolveExecutionPlan({ actor, resolvedModel: prodResolvedModel, settings, env: evalEnv });
          if (evalPlan.transport !== 'native-cli' || evalPlan.rawCli !== plan.rawCli) {
            failures.push(
              `actor ${actor.id} (${actor.kind}, model=${prodResolvedModel}) drifted under ${envLabel}: expected native-cli/${plan.rawCli}, got ${evalPlan.transport}/${evalPlan.rawCli}`,
            );
            continue;
          }
          const target = resolveNativeTarget({
            runtimeMode: evalPlan.runtimeMode,
            harnessDriverId: evalPlan.driverId,
            resolvedModelRaw: prodResolvedModel,
            harnessRegistry: reg,
            env: evalEnv,
          });
          const driver = reg.require({
            ...(target.driverId ? { driverId: target.driverId } : {}),
            model: prodResolvedModel,
            env: evalEnv,
          });
          if (driver.id === 'mock' || driver.id === 'api') {
            failures.push(
              `actor ${actor.id} (${actor.kind}, model=${prodResolvedModel}) resolved forbidden driver '${driver.id}' under ${envLabel}`,
            );
          } else if (envLabel === 'prod' && opts.probeCliBinaries === true && !probedDrivers.has(driver.id)) {
            probedDrivers.add(driver.id);
            const install = await driver.probe(probeEnv);
            if (!install.available) {
              failures.push(
                `actor ${actor.id} native CLI driver '${driver.id}' unavailable (${install.missReason ?? 'probe failed'})`,
              );
            }
          }
        }
      } else if (plan.transport === 'http-api' && hasProdEnv) {
        apiChecked += 1;
        const apiEnv: NodeJS.ProcessEnv = process.env.LEAF_PI_AI_PATH && !prodEnv.LEAF_PI_AI_PATH
          ? { ...prodEnv, LEAF_PI_AI_PATH: process.env.LEAF_PI_AI_PATH }
          : prodEnv;
        const driverProbe = resolveApiConfig({ model: prodResolvedModel || undefined, env: apiEnv });
        const resolvedProv = resolveProviderEnv(apiEnv);
        if (!driverProbe.hasCredentials) {
          failures.push(
            `actor ${actor.id} (${actor.kind}, model=${prodResolvedModel || 'default'}) resolved to 'api' (provider=${resolvedProv.providerKind}) with missing credentials`,
          );
        }
      }
    }

    // 2b. Verify synthetic __leaf_release_canary__ routing parity with root actor (without inflating coordinator counts)
    const rootActor = actors.find((a) => a.id === 'agent1') ?? actors.find((a) => a.kind === 'root');
    if (rootActor) {
      const normalizedRootModel = rootActor.model?.trim() || null;
      const rootResolvedModel = resolveModelPolicy(normalizedRootModel, policy, prodEnv, '');
      const rootPlan = resolveExecutionPlan({
        actor: rootActor,
        resolvedModel: rootResolvedModel,
        settings,
        env: prodEnv,
      });
      const canaryActor = { id: canaryActorId, kind: 'worker', model: normalizedRootModel };
      const canaryPlan = resolveExecutionPlan({
        actor: canaryActor,
        resolvedModel: rootResolvedModel,
        settings,
        env: prodEnv,
      });
      if (canaryPlan.transport === 'in-process-mock' && !forceTestMock) {
        failures.push(
          `release canary ${canaryActorId} (model=${rootResolvedModel || 'default'}) resolved to 'in-process-mock' (${canaryPlan.reason})`,
        );
      } else if (canaryPlan.transport !== rootPlan.transport || canaryPlan.rawCli !== rootPlan.rawCli) {
        failures.push(
          `release canary ${canaryActorId} diverged from root ${rootActor.id}: expected ${rootPlan.transport}/${rootPlan.rawCli}, got ${canaryPlan.transport}/${canaryPlan.rawCli}`,
        );
      }
    }

    // 3. Validate LEAF_SLOT_POOLS_FILE JSON & seedHomeDir readability when configured
    let poolsValidated = 0;
    if (prodEnv.LEAF_SLOT_POOLS_FILE?.trim()) {
      const poolsPath = path.resolve(prodEnv.LEAF_SLOT_POOLS_FILE.trim());
      try {
        const loaded = loadLocalRuntimes(prodEnv);
        const enabled = loaded.accepted.filter((r) => r.enabled !== false);
        poolsValidated = enabled.length;
        if (enabled.length === 0) {
          failures.push(`LEAF_SLOT_POOLS_FILE (${poolsPath}) yielded 0 enabled runtimes`);
        }
        for (const rt of enabled) {
          if (rt.seedHomeDir) {
            try {
              fs.accessSync(rt.seedHomeDir, fs.constants.R_OK);
            } catch (err) {
              failures.push(
                `runtime ${rt.id} seedHomeDir unreadable (${rt.seedHomeDir}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      } catch (err) {
        failures.push(
          `LEAF_SLOT_POOLS_FILE (${poolsPath}) invalid: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (failures.length > 0) {
      throw new Error(`Production routing & credential preflight failed: ${failures.join('; ')}`);
    }

    return {
      detail: `checked ${actors.length} coordinator actors (native=${nativeChecked}, api=${apiChecked}, pools=${poolsValidated}, prodEnv=${hasProdEnv ? 'loaded' : 'unavailable'}, settings=${settingsSource ?? 'none'})`,
      meta: {
        coordinators: actors.length,
        nativeChecked,
        apiChecked,
        poolsValidated,
        hasProdEnv,
        settingsSource: settingsSource ?? null,
        probeCliBinaries: opts.probeCliBinaries === true,
        probedDrivers: [...probedDrivers],
      },
    };
  });
}

export interface CloneStateDbOnlineOptions {
  readonly allowFreshDb?: boolean;
}

export async function cloneStateDbOnline(
  sourceDbPath: string,
  destDbPath: string,
  opts: CloneStateDbOnlineOptions = {},
): Promise<{ cloned: boolean; sourceExists: boolean }> {
  const allowFreshDb = opts.allowFreshDb === true;
  const trimmedSource = sourceDbPath?.trim() ?? '';
  if (trimmedSource) assertRuntimeResource(trimmedSource, 'db', 'client');
  if (!trimmedSource || !fs.existsSync(trimmedSource)) {
    if (allowFreshDb) {
      return { cloned: false, sourceExists: false };
    }
    throw new Error(
      `Live state DB not found: ${trimmedSource || '(empty)'}. Pass a valid --state-db path or --allow-fresh-db to explicitly initialize an empty ephemeral DB.`,
    );
  }
  const srcStat = fs.statSync(trimmedSource);
  if (!srcStat.isFile()) {
    throw new Error(`Live state DB path is not a regular file: ${trimmedSource}`);
  }
  if (srcStat.size === 0) {
    throw new Error(
      `Live state DB is empty (0 bytes): ${trimmedSource}. Refusing to continue against an uninitialized DB (pass --allow-fresh-db with a nonexistent path if a fresh DB is intended).`,
    );
  }
  await cloneStateDbSafely(trimmedSource, destDbPath, path.dirname(path.resolve(destDbPath)));
  if (!fs.existsSync(destDbPath)) {
    throw new Error(`Cloned state DB missing after VACUUM INTO: ${destDbPath}`);
  }
  const destStat = fs.statSync(destDbPath);
  if (!destStat.isFile() || destStat.size === 0) {
    throw new Error(`Cloned state DB is empty (0 bytes) after VACUUM INTO: ${destDbPath}`);
  }
  const verifyDb = new DatabaseSync(destDbPath, { readOnly: true });
  try {
    const row = verifyDb
      .prepare(`SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
      .get() as { cnt?: number } | undefined;
    if (!row || Number(row.cnt ?? 0) === 0) {
      throw new Error(
        `Cloned state DB has no user tables (uninitialized/empty schema): source=${trimmedSource}, dest=${destDbPath}. Refusing to continue against an empty DB.`,
      );
    }
  } finally {
    verifyDb.close();
  }
  return { cloned: true, sourceExists: true };
}

function buildIsolatedEphemeralKernelEnv(
  baseEnv: NodeJS.ProcessEnv,
  settingsPath?: string,
): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv(baseEnv, ['LEAF_SETTINGS_PATH']);
  clean.LEAF_SANDBOX_MODE = 'strict';
  if (!clean.LEAF_SETTINGS_PATH && settingsPath) {
    clean.LEAF_SETTINGS_PATH = settingsPath;
  }
  return clean;
}

function resolveReleaseConsoleDistDir(releaseDir: string): string | null {
  const candidates = [
    path.join(releaseDir, 'apps', 'console', 'dist'),
    path.join(releaseDir, 'apps', 'console-vnext', 'dist'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return null;
}

async function runEphemeralGatewayHttpSmoke(opts: {
  tmpDir: string;
  clonedDbPath: string;
  tracesDir: string;
  kernelSock: string;
  releaseDir: string;
  candidateRuntime: CandidateReleaseRuntime;
  noBrowserE2e?: boolean;
  requireBrowserE2e?: boolean;
  explicitUiE2e?: boolean;
  playwrightEnv?: NodeJS.ProcessEnv;
  onRegisterGateway?: (gw: { close: () => Promise<void> } | null) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onRegisterBrowser?: (browser: any) => void;
}): Promise<{
  url: string;
  actorsCount: number;
  consoleDistDir: string | null;
  staticAssetsChecked: number;
  sseConnected: boolean;
  browserCheck: VerifyCheckResult;
}> {
  const consoleDistDir = resolveReleaseConsoleDistDir(opts.releaseDir);
  const gw = await opts.candidateRuntime.startGateway({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: opts.clonedDbPath,
    tracesDir: opts.tracesDir,
    attachmentsDir: path.join(opts.tmpDir, 'attachments'),
    uploadsDir: path.join(opts.tmpDir, 'uploads'),
    settingsPath: path.join(opts.tmpDir, 'gw-settings.json'),
    socketPath: opts.kernelSock,
    ...(consoleDistDir ? { consoleDistDir } : {}),
    autoDiscoverPlugins: false,
    pluginsConfigPath: null,
    consoleBaseUrl: null,
    requireAuth: false,
    authPassphrase: null,
    editorToken: null,
    env: {},
  });
  opts.onRegisterGateway?.(gw);
  try {
    const addr = gw.address();
    const hRes = await fetch(`${addr.url}/healthz`, { signal: AbortSignal.timeout(5_000) });
    if (hRes.status !== 200) throw new Error(`/healthz returned HTTP ${hRes.status}`);
    const hJson = (await hRes.json()) as { ok?: boolean; status?: string };
    if (hJson.ok !== true && hJson.status !== 'ok') {
      throw new Error(`/healthz not ok: ${JSON.stringify(hJson)}`);
    }

    // Verify `/` serves the real built Console HTML (not fallback stub) and static bundle assets return 200
    const rootRes = await fetch(`${addr.url}/`, { signal: AbortSignal.timeout(5_000) });
    if (rootRes.status !== 200) throw new Error(`/ returned HTTP ${rootRes.status}`);
    const rootCt = (rootRes.headers.get('content-type') ?? '').toLowerCase();
    if (!rootCt.includes('text/html')) throw new Error(`/ expected text/html, got "${rootCt}"`);
    const rootHtml = await rootRes.text();
    if (consoleDistDir && !/<script\b/i.test(rootHtml)) {
      throw new Error('/ served HTML without <script> tag (consoleDistDir fallback stub regression)');
    }

    let staticAssetsChecked = 0;
    const hasAssetsDir = Boolean(consoleDistDir && fs.existsSync(path.join(consoleDistDir, 'assets')));
    if (hasAssetsDir) {
      const assetRefs = [...new Set([...rootHtml.matchAll(/(?:src|href)=["'](\/assets\/[^"']+)["']/gi)].map((m) => m[1]!))];
      if (assetRefs.length === 0) {
        throw new Error('/ index.html references 0 static /assets/* bundles');
      }
      for (const assetPath of assetRefs.slice(0, 4)) {
        const aRes = await fetch(`${addr.url}${assetPath}`, { signal: AbortSignal.timeout(5_000) });
        if (aRes.status !== 200) throw new Error(`Static bundle ${assetPath} returned HTTP ${aRes.status}`);
        await aRes.arrayBuffer();
        staticAssetsChecked += 1;
      }
    }

    const bRes = await fetch(`${addr.url}/api/bootstrap`, { signal: AbortSignal.timeout(5_000) });
    if (bRes.status !== 200) throw new Error(`/api/bootstrap returned HTTP ${bRes.status}`);
    const bJson = (await bRes.json()) as { actors?: unknown[] };
    if (!Array.isArray(bJson.actors)) throw new Error('/api/bootstrap missing actors array');

    // Verify SSE /api/sync/stream handshake returns 200 text/event-stream
    const sseCtrl = new AbortController();
    const sseTimer = setTimeout(() => sseCtrl.abort(), 5_000);
    let sseConnected = false;
    try {
      const sseRes = await fetch(`${addr.url}/api/sync/stream?since=0`, { signal: sseCtrl.signal });
      if (sseRes.status !== 200) throw new Error(`/api/sync/stream returned HTTP ${sseRes.status}`);
      const sseCt = (sseRes.headers.get('content-type') ?? '').toLowerCase();
      if (!sseCt.includes('text/event-stream')) {
        throw new Error(`/api/sync/stream expected text/event-stream, got "${sseCt}"`);
      }
      sseConnected = true;
      sseCtrl.abort();
      await sseRes.body?.cancel().catch(() => {});
    } catch (err) {
      if (!sseConnected) throw err;
    } finally {
      clearTimeout(sseTimer);
    }

    const browserCheck = await runCheck('ephemeral_console_browser_e2e', async () => {
      if (opts.noBrowserE2e) {
        return { skipped: true, detail: 'skipped via --no-browser-e2e' };
      }
      if (!hasAssetsDir) {
        if (opts.requireBrowserE2e) {
          throw new Error(`--ui-e2e requested but built Console /assets bundle not found under ${opts.releaseDir}`);
        }
        return { skipped: true, detail: 'skipped (no built Console /assets bundle in releaseDir)' };
      }
      const pwRoot = resolvePlaywrightLookupRoot(opts.releaseDir);
      const avail = isLocalChromiumAvailable({ repoRoot: pwRoot, env: opts.playwrightEnv });
      const effectiveRequireBrowserE2e =
        Boolean(opts.requireBrowserE2e) || (Boolean(consoleDistDir) && hasAssetsDir && avail.available);
      if (!avail.available) {
        if (effectiveRequireBrowserE2e) {
          throw new Error(`--ui-e2e requested but local Chromium unavailable: ${avail.reason}`);
        }
        return { skipped: true, detail: `skipped (${avail.reason})` };
      }
      const smoke = await runFastBrowserSmoke({
        baseUrl: addr.url,
        repoRoot: pwRoot,
        env: opts.playwrightEnv,
        onRegisterBrowser: opts.onRegisterBrowser,
      });
      if (!smoke.ok) {
        throw new Error(smoke.detail);
      }
      return {
        detail: smoke.detail,
        meta: {
          chromiumVersion: smoke.chromiumVersion,
          durationMs: smoke.durationMs,
          consoleDistDir,
          requireBrowserE2e: effectiveRequireBrowserE2e,
          defaultOn: opts.explicitUiE2e !== undefined ? !opts.explicitUiE2e : !opts.requireBrowserE2e,
          probes: smoke.probes.map((p) => ({ id: p.id, ok: p.ok, durationMs: p.durationMs, summary: p.summary })),
        },
      };
    });

    return {
      url: addr.url,
      actorsCount: bJson.actors.length,
      consoleDistDir,
      staticAssetsChecked,
      sseConnected,
      browserCheck,
    };
  } finally {
    opts.onRegisterGateway?.(null);
    await gw.close();
  }
}

export function writeReceiptAtomic(receiptPath: string, receipt: VerifyReceipt): void {
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  const tmpPath = `${receiptPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmpPath, receiptPath);
}

export async function runVerifyDevRelease(opts: VerifyDevOptions): Promise<VerifyReceipt> {
  if (opts.noBrowserE2e && opts.requireBrowserE2e) {
    throw new Error('Cannot combine --ui-e2e / --browser-e2e with --no-browser-e2e');
  }
  if (opts.skipHttpSmoke && opts.requireBrowserE2e) {
    throw new Error('Cannot combine --skip-http-smoke with --ui-e2e / --browser-e2e');
  }
  const standaloneDistRelease = isStandaloneDistReleaseDir(opts.releaseDir);
  const hasRealCheckoutLayout =
    Boolean(opts.releaseDir) &&
    (fs.existsSync(path.join(opts.releaseDir, 'packages')) ||
      fs.existsSync(path.join(opts.releaseDir, 'scripts')));
  if (
    !standaloneDistRelease &&
    (opts.enforceReleaseDirMatch === true || (opts.enforceReleaseDirMatch !== false && hasRealCheckoutLayout))
  ) {
    assertReleaseDirMatchesRepoRoot(opts.releaseDir);
  }
  if (opts.stateDb) assertRuntimeResource(opts.stateDb, 'db', 'client');
  if (opts.explicitStateDb && !opts.allowFreshDb) {
    if (!opts.stateDb || !fs.existsSync(opts.stateDb)) {
      throw new Error(
        `Explicit --state-db does not exist: ${opts.stateDb || '(empty)'} (pass --allow-fresh-db to allow a fresh transient DB)`,
      );
    }
    try {
      fs.accessSync(opts.stateDb, fs.constants.R_OK);
    } catch (err) {
      throw new Error(
        `Explicit --state-db is unreadable (${opts.stateDb}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (opts.explicitProdEnvFile) {
    if (!opts.prodEnvFile || !fs.existsSync(opts.prodEnvFile)) {
      throw new Error(`Explicit --prod-env-file does not exist: ${opts.prodEnvFile || '(empty)'}`);
    }
    try {
      fs.accessSync(opts.prodEnvFile, fs.constants.R_OK);
    } catch (err) {
      throw new Error(
        `Explicit --prod-env-file is unreadable (${opts.prodEnvFile}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (parseDotEnvFile(opts.prodEnvFile) === null) {
      throw new Error(`Explicit --prod-env-file could not be read: ${opts.prodEnvFile}`);
    }
  }

  const startedAt = Date.now();
  const checks: VerifyCheckResult[] = [];
  let schemaDiff: SqliteSchemaMigrationDiff | null = null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-preflight-'));
  const clonedDbPath = path.join(tmpDir, 'state.db');
  const tmpTracesDir = path.join(tmpDir, 'traces');
  const tmpKernelSock = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tmpTracesDir, { recursive: true });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let activeBrowser: any = null;
  let activeGateway: { close: () => Promise<void> } | null = null;
  let activeKernel: { stop: () => Promise<void> } | null = null;
  let cleanupPromise: Promise<void> | null = null;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const b = activeBrowser;
      activeBrowser = null;
      if (b) await closeBrowserWithTimeout(b, 4_000);
      const gw = activeGateway;
      activeGateway = null;
      if (gw) {
        try { await gw.close(); } catch { /* ignore */ }
      }
      const k = activeKernel;
      activeKernel = null;
      if (k) {
        try { await k.stop(); } catch { /* ignore */ }
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    })();
    return cleanupPromise;
  };

  let signalHandled = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (signalHandled) return;
    signalHandled = true;
    const code = sig === 'SIGINT' ? 130 : 143;
    void cleanup().finally(() => process.exit(code));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const parsedFileEnv = parseDotEnvFile(opts.prodEnvFile);
  const mergedProdEnv: NodeJS.ProcessEnv = parsedFileEnv ? { ...parsedFileEnv } : { ...process.env };
  const playwrightEnv: NodeJS.ProcessEnv = { ...process.env };
  if (parsedFileEnv) {
    for (const key of [
      'PLAYWRIGHT_BROWSERS_PATH',
      'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH',
      'PLAYWRIGHT_MODULE',
      'LEAF_WORK_DIR',
    ] as const) {
      if (!playwrightEnv[key]?.trim() && parsedFileEnv[key]?.trim()) {
        playwrightEnv[key] = parsedFileEnv[key]!.trim();
      }
    }
  }
  const explicitEnvSettingsPath = mergedProdEnv.LEAF_SETTINGS_PATH?.trim()
    ? path.resolve(mergedProdEnv.LEAF_SETTINGS_PATH.trim())
    : null;
  const settingsCandidates = Array.from(
    new Set([
      ...(explicitEnvSettingsPath ? [explicitEnvSettingsPath] : []),
      ...(opts.stateDb ? [path.join(path.dirname(path.resolve(opts.stateDb)), 'settings.json')] : []),
      ...defaultHostSettingsPaths(),
    ]),
  );
  const resolvedSettingsPath = settingsCandidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  try {
    // 1. ACP CLI compatibility must pass before any release swap.
    checks.push(await checkAgyAcpCompatibility(mergedProdEnv, opts.noAgyProbe));

    // 2. Dist bundle verification
    checks.push(await checkBuildAndDist(opts.releaseDir));
    const candidateRuntime = await loadCandidateReleaseRuntime(opts.releaseDir);

    // 3. Online SQLite clone via VACUUM INTO + candidate openKernelDb() migrations + PRAGMA quick_check
    const isolatedKernelEnv = buildIsolatedEphemeralKernelEnv(mergedProdEnv, resolvedSettingsPath);
    let cloneOk = false;
    checks.push(
      await runCheck('sqlite_clone_and_migrate', async () => {
        const cloneInfo = await cloneStateDbOnline(opts.stateDb, clonedDbPath, {
          allowFreshDb: opts.allowFreshDb === true,
        });
        if (!cloneInfo.cloned && !opts.allowFreshDb) {
          throw new Error(
            `Expected cloned live state DB from ${opts.stateDb || '(empty)'}, but no clone was produced (pass --allow-fresh-db to explicitly allow a fresh ephemeral DB)`,
          );
        }
        let preSchema: SqliteSchemaSnapshot | null = null;
        if (cloneInfo.cloned) {
          const preDb = new DatabaseSync(clonedDbPath, { readOnly: true });
          try {
            preSchema = captureSqliteSchemaSnapshot(preDb);
          } finally {
            preDb.close();
          }
        }
        const migrateStartMs = Date.now();
        const db = candidateRuntime.openKernelDb(clonedDbPath, { env: isolatedKernelEnv });
        const migrationDurationMs = Date.now() - migrateStartMs;
        try {
          const postSchema = captureSqliteSchemaSnapshot(db.raw);
          schemaDiff = diffSqliteSchemaSnapshots(preSchema, postSchema, migrationDurationMs);
          // Neutralize any active periodic_commands in the transient clone so ephemeral preflight
          // can never execute recurring commands against live infrastructure (belt + suspenders with disableTimers: true).
          try {
            db.raw.prepare(`UPDATE periodic_commands SET status = 'stopped' WHERE status = 'active'`).run();
          } catch {
            // Table absent in minimal fixtures
          }
          const qc = db.raw.prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>;
          if (qc.length !== 1 || qc[0]?.quick_check !== 'ok') {
            throw new Error(`PRAGMA quick_check failed: ${qc.map((r) => r.quick_check).join('; ')}`);
          }
          cloneOk = true;
          const compatDetail = schemaDiff.backwardCompatibleWithClonedSchema
            ? 'backwardCompatible=true'
            : `backwardCompatible=false (droppedTables=${schemaDiff.droppedTables.length}, droppedColumns=${schemaDiff.droppedColumns.length})`;
          return {
            detail:
              `${cloneInfo.cloned ? `VACUUM INTO cloned ${opts.stateDb}` : 'initialized fresh ephemeral DB'}, ` +
              `migrations applied (${schemaDiff.preUserVersion ?? 'fresh'}->${schemaDiff.postUserVersion} in ${schemaDiff.migrationDurationMs}ms, ` +
              `schemaMutated=${schemaDiff.schemaMutated}, ${compatDetail}, recommendedHealthTimeoutSec=${schemaDiff.recommendedHealthTimeoutSec}), quick_check=ok`,
            meta: {
              cloned: cloneInfo.cloned,
              userVersion: schemaDiff.postUserVersion,
              preUserVersion: schemaDiff.preUserVersion,
              postUserVersion: schemaDiff.postUserVersion,
              schemaMutated: schemaDiff.schemaMutated,
              droppedTables: schemaDiff.droppedTables,
              addedTables: schemaDiff.addedTables,
              droppedColumns: schemaDiff.droppedColumns,
              addedColumns: schemaDiff.addedColumns,
              backwardCompatibleWithClonedSchema: schemaDiff.backwardCompatibleWithClonedSchema,
              migrationDurationMs: schemaDiff.migrationDurationMs,
              recommendedHealthTimeoutSec: schemaDiff.recommendedHealthTimeoutSec,
            },
          };
        } finally {
          db.close();
        }
      }),
    );

    // 3. Ephemeral candidate kernel (isolated from live execd/timers) + optional ephemeral Gateway HTTP smoke
    if (cloneOk) {
      const kernel = await candidateRuntime.startKernel(
        {
          stateDbPath: clonedDbPath,
          tracesDir: tmpTracesDir,
          socketPath: tmpKernelSock,
          execdSockPath: null,
          rootTokenSecret: null,
          disableTimers: true,
          idleSweepIntervalMs: 0,
          casGcIntervalMs: 0,
        },
        isolatedKernelEnv,
      );
      activeKernel = kernel;
      try {
        checks.push(await checkKernelAndDb(tmpKernelSock, clonedDbPath));
        if (!opts.skipHttpSmoke) {
          let browserCheckResult: VerifyCheckResult | null = null;
          checks.push(
            await runCheck('ephemeral_gateway_http_smoke', async () => {
              const info = await runEphemeralGatewayHttpSmoke({
                tmpDir,
                clonedDbPath,
                tracesDir: tmpTracesDir,
                kernelSock: tmpKernelSock,
                releaseDir: opts.releaseDir,
                candidateRuntime,
                noBrowserE2e: opts.noBrowserE2e,
                requireBrowserE2e: opts.requireBrowserE2e,
                explicitUiE2e: opts.explicitUiE2e,
                playwrightEnv,
                onRegisterGateway: (gw) => { activeGateway = gw; },
                onRegisterBrowser: (b) => { activeBrowser = b; },
              });
              browserCheckResult = info.browserCheck;
              return {
                detail: `ephemeral gateway ${info.url} /=200 (assets=${info.staticAssetsChecked}), /healthz=200, /api/bootstrap=200 (${info.actorsCount} actors), /api/sync/stream=200 SSE`,
                meta: {
                  url: info.url,
                  actorsCount: info.actorsCount,
                  consoleDistDir: info.consoleDistDir,
                  staticAssetsChecked: info.staticAssetsChecked,
                  sseConnected: info.sseConnected,
                },
              };
            }),
          );
          if (browserCheckResult) {
            checks.push(browserCheckResult);
          }
        }
      } finally {
        activeKernel = null;
        await kernel.stop();
      }
    }

    // 4. In-process production routing & credential preflight (0 LLM quota)
    if (cloneOk) {
      checks.push(
        await checkCoordinatorRoutingParity(clonedDbPath, {
          settingsPaths: settingsCandidates,
          ...(parsedFileEnv ? { prodEnv: parsedFileEnv } : { prodEnvPath: opts.prodEnvFile }),
          probeCliBinaries: !opts.noAgyProbe,
          releaseDir: opts.releaseDir,
        }),
      );
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }

  const passed = checks.every((c) => c.ok);
  const parityCheck = checks.find((c) => c.name === 'coordinator_routing_parity');
  const probedDrivers = Array.isArray(parityCheck?.meta?.probedDrivers)
    ? (parityCheck.meta.probedDrivers as unknown[]).filter((d): d is string => typeof d === 'string')
    : [];
  const realAgyProbe = !opts.noAgyProbe && Boolean(parityCheck?.ok) && probedDrivers.length > 0;
  const resolvedDiff = schemaDiff as SqliteSchemaMigrationDiff | null;
  const receipt: VerifyReceipt = {
    schemaVersion: 1,
    sha: opts.sha,
    verifiedAt: new Date().toISOString(),
    verifiedAtMs: Date.now(),
    passed,
    durationMs: Date.now() - startedAt,
    realAgyProbe,
    schemaMutated: resolvedDiff?.schemaMutated ?? false,
    droppedTables: resolvedDiff?.droppedTables ?? [],
    droppedColumns: resolvedDiff?.droppedColumns ?? [],
    backwardCompatibleWithClonedSchema: resolvedDiff?.backwardCompatibleWithClonedSchema ?? false,
    migrationDurationMs: resolvedDiff?.migrationDurationMs ?? 0,
    recommendedHealthTimeoutSec: resolvedDiff?.recommendedHealthTimeoutSec ?? computeRecommendedHealthTimeoutSec(0),
    preUserVersion: resolvedDiff?.preUserVersion ?? null,
    postUserVersion: resolvedDiff?.postUserVersion ?? null,
    checks,
  };
  if (opts.receiptOut) writeReceiptAtomic(opts.receiptOut, receipt);
  return receipt;
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const opts = parseVerifyArgs(process.argv.slice(2));
    if (!isStandaloneDistReleaseDir(opts.releaseDir)) {
      assertReleaseDirMatchesRepoRoot(opts.releaseDir);
    }
    const receipt = await runVerifyDevRelease(opts);
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    process.exit(receipt.passed ? 0 : 1);
  } catch (err) {
    process.stderr.write(`verify-dev-release error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}

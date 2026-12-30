import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isSameOrWithinDir,
  isWithinLeafOwnRuntimeInstall,
  readSafeConfiguredSettingsWorkspaceDir,
  resolveRealPathWithMissingLeaf,
  resolveSafeWorkspaceDir,
  safeRealpath,
  type WorkspacePathCheckOptions,
} from '../../platform/src/index.ts';
import type { KernelConfig } from './config.ts';
import type { KernelServer } from './protocol/server.ts';
import type { KernelDb } from './store/db.ts';

const TERMINAL_ROOT_STATUSES = new Set(['closed', 'exited', 'killed']);

export function parseBootstrapRootActorEnv(
  env: NodeJS.ProcessEnv,
  fallback: boolean,
): boolean {
  const raw = env.LEAF_BOOTSTRAP_ROOT_ACTOR?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === '1' || raw === 'true' || raw === 'yes') return true;
  if (raw === '0' || raw === 'false' || raw === 'no') return false;
  return fallback;
}

export function resolveBootstrapDataDir(
  stateDbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.LEAF_DATA_DIR?.trim()) {
    return path.resolve(env.LEAF_DATA_DIR.trim());
  }
  if (stateDbPath && stateDbPath !== ':memory:' && !stateDbPath.startsWith('file:')) {
    return path.dirname(path.resolve(stateDbPath));
  }
  return path.resolve(process.cwd(), 'data');
}

function buildWorkspaceCheckContext(opts: {
  homeDir: string;
  dataDir: string;
  dbDir?: string;
  settingsPath?: string;
  tracesDir?: string;
  attachmentsDir?: string;
  uploadsDir?: string;
  env?: NodeJS.ProcessEnv;
}): WorkspacePathCheckOptions {
  const absDataDir = path.resolve(opts.dataDir);
  const absDbDir = opts.dbDir ? path.resolve(opts.dbDir) : undefined;
  const baseDir = absDbDir ?? absDataDir;
  const protectedDirs = [absDataDir];
  const exemptSubdirs = [path.join(absDataDir, 'workspace')];
  if (absDbDir) {
    protectedDirs.push(absDbDir);
    exemptSubdirs.push(path.join(absDbDir, 'workspace'));
  }
  if (opts.settingsPath) {
    protectedDirs.push(path.dirname(path.resolve(opts.settingsPath)));
  }
  if (opts.env?.LEAF_PROVIDER_KEYS_FILE?.trim()) {
    protectedDirs.push(path.dirname(path.resolve(opts.env.LEAF_PROVIDER_KEYS_FILE.trim())));
  }
  if (opts.env?.LEAF_POLICY_FILE?.trim()) {
    protectedDirs.push(path.dirname(path.resolve(opts.env.LEAF_POLICY_FILE.trim())));
  }

  const tracesDir = opts.tracesDir?.trim()
    ? path.resolve(opts.tracesDir.trim())
    : opts.env?.LEAF_TRACES_DIR?.trim()
      ? path.resolve(opts.env.LEAF_TRACES_DIR.trim())
      : path.join(baseDir, 'traces');
  const attachmentsDir = opts.attachmentsDir?.trim()
    ? path.resolve(opts.attachmentsDir.trim())
    : opts.env?.LEAF_ATTACHMENTS_DIR?.trim()
      ? path.resolve(opts.env.LEAF_ATTACHMENTS_DIR.trim())
      : path.join(baseDir, 'attachments');
  const uploadsDir = opts.uploadsDir?.trim()
    ? path.resolve(opts.uploadsDir.trim())
    : opts.env?.LEAF_UPLOADS_DIR?.trim()
      ? path.resolve(opts.env.LEAF_UPLOADS_DIR.trim())
      : path.join(baseDir, 'uploads');

  return {
    home: opts.homeDir,
    protectedDirs: [...new Set(protectedDirs)],
    forbiddenSubtreeDirs: [...new Set([tracesDir, attachmentsDir, uploadsDir])],
    exemptSubdirs: [...new Set(exemptSubdirs)],
  };
}

export function readConfiguredSettingsWorkspaceDir(
  settingsPath: string,
  opts: {
    homeDir: string;
    dataDir: string;
    dbDir?: string;
    tracesDir?: string;
    attachmentsDir?: string;
    uploadsDir?: string;
    env?: NodeJS.ProcessEnv;
  },
): string | null {
  return readSafeConfiguredSettingsWorkspaceDir(
    settingsPath,
    buildWorkspaceCheckContext({ ...opts, settingsPath }),
    { ensureExists: true, resolveCanonical: true },
  );
}

const LAUNCH_PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'composer.json',
  'Gemfile',
  'tsconfig.json',
  'deno.json',
  'deno.jsonc',
  'flake.nix',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'requirements.txt',
] as const;

function normalizeBootstrapPathKey(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '') || p;
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function canonicalizeBootstrapPath(rawPath: string): string {
  const real = safeRealpath(rawPath);
  if (real) return real;
  try {
    return resolveRealPathWithMissingLeaf(rawPath);
  } catch {
    return path.resolve(rawPath);
  }
}

function isExistingLaunchProjectDir(canonicalDir: string, homeDir: string): boolean {
  const stopDirs = new Set<string>();
  for (const rawStop of [homeDir, os.homedir(), os.tmpdir()]) {
    if (!rawStop?.trim()) continue;
    stopDirs.add(normalizeBootstrapPathKey(rawStop));
    const realStop = safeRealpath(rawStop);
    if (realStop) stopDirs.add(normalizeBootstrapPathKey(realStop));
  }
  let current = path.resolve(canonicalDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (stopDirs.has(normalizeBootstrapPathKey(current))) break;
    try {
      const st = fs.lstatSync(path.join(current, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const marker of LAUNCH_PROJECT_MARKERS) {
    try {
      if (fs.lstatSync(path.join(canonicalDir, marker)).isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

function detectSafeLaunchProjectWorkDir(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  checkCtx: WorkspacePathCheckOptions,
): string | null {
  if (env.LEAF_ISOLATED_INSTANCE?.trim() === '1') return null;
  let rawCandidate = env.LEAF_LAUNCH_CWD?.trim();
  if (!rawCandidate) {
    try {
      rawCandidate = process.cwd().trim();
    } catch {
      rawCandidate = undefined;
    }
  }
  if (!rawCandidate) return null;
  const canonical = resolveSafeWorkspaceDir(rawCandidate, checkCtx, {
    ensureExists: false,
    resolveCanonical: true,
  });
  if (!canonical) return null;
  if (isWithinLeafOwnRuntimeInstall(canonical, import.meta.url, env)) return null;
  return isExistingLaunchProjectDir(canonical, homeDir) ? canonical : null;
}

function hasExplicitSavedWorkspaceDir(settingsPath: string): boolean {
  try {
    const stat = fs.lstatSync(settingsPath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    return typeof parsed.workspaceDir === 'string' && parsed.workspaceDir.trim().length > 0;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    // A malformed settings file is not safe to rewrite during bootstrap.
    return true;
  }
}

function persistWorkspaceDirIfUnconfigured(settingsPath: string, workspaceDir: string): boolean {
  if (hasExplicitSavedWorkspaceDir(settingsPath)) return false;
  let temp: string | null = null;
  try {
    let parsed: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      const currentStat = fs.lstatSync(settingsPath);
      // Never replace a symlink or a non-regular settings path during automatic
      // attachment. A symlink may point outside the Leaf data directory.
      if (currentStat.isSymbolicLink() || !currentStat.isFile()) return false;
      const raw = fs.readFileSync(settingsPath, 'utf8').trim();
      if (raw) {
        const candidate = JSON.parse(raw) as unknown;
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
        parsed = { ...(candidate as Record<string, unknown>) };
      }
    }
    parsed.workspaceDir = workspaceDir;
    const dir = path.dirname(settingsPath);
    fs.mkdirSync(dir, { recursive: true });
    temp = path.join(dir, `.settings.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, settingsPath);
    temp = null;
    return true;
  } catch {
    if (temp) {
      try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    }
    return false;
  }
}

/**
 * Resolves a safe default workspace directory for the root actor on a fresh DB:
 *  1. Honors safe `workspaceDir` already saved in `settings.json`.
 *  2. Honors safe explicit `LEAF_WORKSPACE_DIR` env override.
 *  3. Honors a safe, existing launched Git/project directory (`LEAF_LAUNCH_CWD` or `process.cwd()`,
 *     excluding Leaf's own runtime/install root).
 *  4. Reuses a safe, existing `<home>/LeafAgent`. Until the user confirms a new workspace,
 *     keep a usable root cwd in `<dataDir>/workspace` without creating the suggested directory.
 */
export function resolveDefaultRootWorkDir(opts: {
  env: NodeJS.ProcessEnv;
  settingsPath: string;
  dataDir: string;
  dbDir?: string;
  tracesDir?: string;
  attachmentsDir?: string;
  uploadsDir?: string;
}): string {
  const homeDir =
    opts.env.HOME?.trim() || opts.env.USERPROFILE?.trim() || os.homedir();
  const checkCtx = buildWorkspaceCheckContext({
    homeDir,
    dataDir: opts.dataDir,
    dbDir: opts.dbDir,
    settingsPath: opts.settingsPath,
    tracesDir: opts.tracesDir,
    attachmentsDir: opts.attachmentsDir,
    uploadsDir: opts.uploadsDir,
    env: opts.env,
  });

  const configuredDir = readSafeConfiguredSettingsWorkspaceDir(opts.settingsPath, checkCtx, {
    ensureExists: true,
    resolveCanonical: true,
  });
  if (configuredDir) return configuredDir;

  const envWorkspace = opts.env.LEAF_WORKSPACE_DIR?.trim();
  if (envWorkspace) {
    const ensuredEnv = resolveSafeWorkspaceDir(envWorkspace, checkCtx, {
      ensureExists: true,
      resolveCanonical: true,
    });
    if (ensuredEnv) return ensuredEnv;
  }

  const launchProjectDir = detectSafeLaunchProjectWorkDir(opts.env, homeDir, checkCtx);
  if (launchProjectDir) return launchProjectDir;

  const absDataDir = path.resolve(opts.dataDir);
  const fallbackDir = path.join(absDataDir, 'workspace');
  const defaultWorkspace = path.join(homeDir, 'LeafAgent');
  const defaultCandidates = [defaultWorkspace];
  const realHome = safeRealpath(homeDir);
  if (realHome) {
    const realHomeDefault = path.join(realHome, 'LeafAgent');
    if (!defaultCandidates.includes(realHomeDefault)) {
      defaultCandidates.push(realHomeDefault);
    }
  }
  const overlapsProtected = [
    ...(checkCtx.protectedDirs ?? []),
    ...(checkCtx.forbiddenSubtreeDirs ?? []),
  ].some((rawDir) => {
    const absDir = path.resolve(rawDir);
    const dirVariants = [absDir];
    const realDir = safeRealpath(absDir);
    if (realDir && !dirVariants.includes(realDir)) dirVariants.push(realDir);
    return defaultCandidates.some((cand) =>
      dirVariants.some((v) => isSameOrWithinDir(cand, v) || isSameOrWithinDir(v, cand)),
    );
  });

  if (!overlapsProtected) {
    try {
      const existing = fs.lstatSync(defaultWorkspace);
      if (!existing.isSymbolicLink() && existing.isDirectory()) {
        return defaultWorkspace;
      }
    } catch {
      // Missing or inaccessible home workspace. Only a settings write should create it.
    }
  }

  try {
    fs.mkdirSync(fallbackDir, { recursive: true });
  } catch {
    // Ignore if already exists or read-only
  }
  return fallbackDir;
}

export interface BootstrapRootActorResult {
  action: 'created' | 'reconciled' | 'noop';
  actorId: string | null;
  workDir: string | null;
}

/**
 * Idempotently ensures a unique healthy `root` actor exists on cold start and reconciles
 * an active root actor's `workDir` with a valid saved `settings.json` `workspaceDir`.
 *
 * Never creates a duplicate `root` actor or overwrites an existing `root` actor's identity/model/config.
 */
export async function ensureBootstrapRootActor(
  kernel: { db: KernelDb; server: KernelServer; config: KernelConfig },
  opts: { env?: NodeJS.ProcessEnv; settingsPath?: string; dataDir?: string } = {},
): Promise<BootstrapRootActorResult> {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir
    ? path.resolve(opts.dataDir)
    : resolveBootstrapDataDir(kernel.config.stateDbPath, env);
  const dbDir =
    kernel.config.stateDbPath !== ':memory:' && !kernel.config.stateDbPath.startsWith('file:')
      ? path.dirname(path.resolve(kernel.config.stateDbPath))
      : dataDir;
  const tracesDir = kernel.config.tracesDir?.trim()
    ? path.resolve(kernel.config.tracesDir.trim())
    : env.LEAF_TRACES_DIR?.trim()
      ? path.resolve(env.LEAF_TRACES_DIR.trim())
      : path.join(dbDir, 'traces');
  const settingsPath =
    opts.settingsPath?.trim()
      ? path.resolve(opts.settingsPath.trim())
      : env.LEAF_SETTINGS_PATH?.trim()
        ? path.resolve(env.LEAF_SETTINGS_PATH.trim())
        : path.join(dataDir, 'settings.json');
  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();

  const existingRoot = kernel.db.raw
    .prepare(
      `SELECT id, status, work_dir
       FROM actors
       WHERE kind = 'root'
       ORDER BY CASE WHEN status NOT IN ('closed', 'exited', 'killed') THEN 0 ELSE 1 END,
                updated_at DESC,
                rowid DESC
       LIMIT 1`,
    )
    .get() as { id: string; status: string; work_dir: string | null } | undefined;

  if (existingRoot) {
    if (!TERMINAL_ROOT_STATUSES.has(existingRoot.status)) {
      const configuredWorkDir = readConfiguredSettingsWorkspaceDir(settingsPath, {
        homeDir,
        dataDir,
        dbDir,
        tracesDir,
        env,
      });
      if (configuredWorkDir && existingRoot.work_dir !== configuredWorkDir) {
        await kernel.server.handleRequest(
          {
            id: 'kernel-reconcile-root-workdir',
            op: 'actor.patch',
            actorId: existingRoot.id,
            patch: { workDir: configuredWorkDir },
          },
          'inproc:bootstrap',
        );
        return { action: 'reconciled', actorId: existingRoot.id, workDir: configuredWorkDir };
      }

      // Finder/Dock first launches have no project cwd and therefore start at the private
      // data-dir fallback. When the same idle root is later started from a real project, bind
      // that project once and persist it. An existing settings workspace or explicit env override
      // remains pinned and is never replaced by a bare `leaf up`.
      if (
        existingRoot.status === 'idle' &&
        !hasExplicitSavedWorkspaceDir(settingsPath) &&
        !env.LEAF_WORKSPACE_DIR?.trim()
      ) {
        const fallbackWorkDir = canonicalizeBootstrapPath(path.join(path.resolve(dataDir), 'workspace'));
        const existingWorkDir = existingRoot.work_dir ? canonicalizeBootstrapPath(existingRoot.work_dir) : null;
        const launchProjectDir = detectSafeLaunchProjectWorkDir(env, homeDir, buildWorkspaceCheckContext({
          homeDir,
          dataDir,
          dbDir,
          settingsPath,
          tracesDir,
          env,
        }));
        if (
          existingWorkDir &&
          normalizeBootstrapPathKey(existingWorkDir) === normalizeBootstrapPathKey(fallbackWorkDir) &&
          launchProjectDir &&
          normalizeBootstrapPathKey(launchProjectDir) !== normalizeBootstrapPathKey(fallbackWorkDir) &&
          persistWorkspaceDirIfUnconfigured(settingsPath, launchProjectDir)
        ) {
          await kernel.server.handleRequest(
            {
              id: 'kernel-attach-launched-root-workdir',
              op: 'actor.patch',
              actorId: existingRoot.id,
              patch: { workDir: launchProjectDir },
            },
            'inproc:bootstrap',
          );
          return { action: 'reconciled', actorId: existingRoot.id, workDir: launchProjectDir };
        }
      }
    }
    return { action: 'noop', actorId: existingRoot.id, workDir: existingRoot.work_dir };
  }

  // Never clobber a pre-existing non-root actor occupying id='root'
  const existingIdConflict = kernel.db.raw
    .prepare(`SELECT id FROM actors WHERE id = 'root' LIMIT 1`)
    .get() as { id: string } | undefined;
  if (existingIdConflict) {
    return { action: 'noop', actorId: null, workDir: null };
  }

  const defaultWorkDir = resolveDefaultRootWorkDir({
    env,
    settingsPath,
    dataDir,
    dbDir,
    tracesDir,
  });
  await kernel.server.handleRequest(
    {
      id: 'kernel-bootstrap-root',
      op: 'actor.upsert',
      actor: {
        id: 'root',
        kind: 'root',
        name: 'Leaf',
        status: 'idle',
        workDir: defaultWorkDir,
      },
    },
    'inproc:bootstrap',
  );
  return { action: 'created', actorId: 'root', workDir: defaultWorkDir };
}

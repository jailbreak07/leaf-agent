import fs from 'node:fs';
import path from 'node:path';
import {
  checkForbiddenWorkspacePath,
  isFilesystemRootPath,
  isForbiddenUploadRootPath,
  isForeignWindowsPathOnPosix,
  normalizePathForCompare,
  readSafeConfiguredSettingsWorkspaceDir,
  resolveConfiguredPath,
  resolveProjectedRealpath,
  resolveSafeWorkspaceDir,
  safeRealpath,
  splitConfiguredPathList,
  validateWorkspaceDirCandidate,
  type PolicyStore,
  type WorkspacePathCheckOptions,
} from '../../../platform/src/index.ts';
import { resolveDbDir, resolveEnvHome, type GatewayConfig } from './types-and-env.ts';

/**
 * Splits a `LEAF_WORK_FILE_ROOTS` path list on `,`, `;`, and `:` while preserving
 * Windows drive-letter prefixes (`C:\...`, `D:/...`, `\\?\C:\...`, `//?/C:/...`) and UNC paths.
 */
export function splitWorkFileRoots(raw: string): string[] {
  return splitConfiguredPathList(raw);
}

export function expandHomeDir(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') return '';
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    const segments = trimmed.slice(2).split(path.sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean);
    if (segments.length === 0 || segments.some((s) => s === '..' || s === '.')) {
      return '';
    }
    return path.join(home, ...segments);
  }
  return trimmed;
}

export function canonicalizeConfiguredSymlinkDir(dir: string): string {
  try {
    const lst = fs.lstatSync(dir);
    if (!lst.isSymbolicLink()) return dir;
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return dir;
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export function resolveGatewayDataDir(env: NodeJS.ProcessEnv): string {
  return path.resolve(env.LEAF_DATA_DIR?.trim() || 'data');
}

export function buildWorkspacePathCheckOptions(
  config?: Pick<
    GatewayConfig,
    'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
  >,
  env: NodeJS.ProcessEnv = process.env,
): WorkspacePathCheckOptions {
  const home = resolveEnvHome(env);
  const rawDataDir = resolveGatewayDataDir(env);
  const dataDir = canonicalizeConfiguredSymlinkDir(rawDataDir);
  const protectedDirs: string[] = [rawDataDir, dataDir];
  const forbiddenSubtreeDirs: string[] = [];
  const exemptSubdirs: string[] = [path.join(rawDataDir, 'workspace'), path.join(dataDir, 'workspace')];

  if (config) {
    const rawDbDir = resolveDbDir(config.stateDbPath, rawDataDir);
    const dbDir = canonicalizeConfiguredSymlinkDir(rawDbDir);
    protectedDirs.push(rawDbDir, dbDir);
    if (config.settingsPath) protectedDirs.push(path.dirname(path.resolve(config.settingsPath)));
    if (config.providerKeysPath) protectedDirs.push(path.dirname(path.resolve(config.providerKeysPath)));
    if (config.policyFilePath) protectedDirs.push(path.dirname(path.resolve(config.policyFilePath)));
    if (config.tracesDir) forbiddenSubtreeDirs.push(path.resolve(config.tracesDir));
    if (config.attachmentsDir) forbiddenSubtreeDirs.push(path.resolve(config.attachmentsDir));
    if (config.uploadsDir) forbiddenSubtreeDirs.push(path.resolve(config.uploadsDir));
    exemptSubdirs.push(path.join(rawDbDir, 'workspace'), path.join(dbDir, 'workspace'));
  } else {
    if (env.LEAF_SETTINGS_PATH?.trim()) protectedDirs.push(path.dirname(path.resolve(env.LEAF_SETTINGS_PATH.trim())));
    if (env.LEAF_PROVIDER_KEYS_FILE?.trim()) protectedDirs.push(path.dirname(path.resolve(env.LEAF_PROVIDER_KEYS_FILE.trim())));
    if (env.LEAF_POLICY_FILE?.trim()) protectedDirs.push(path.dirname(path.resolve(env.LEAF_POLICY_FILE.trim())));
    if (env.LEAF_TRACES_DIR?.trim()) forbiddenSubtreeDirs.push(path.resolve(env.LEAF_TRACES_DIR.trim()));
    if (env.LEAF_ATTACHMENTS_DIR?.trim()) forbiddenSubtreeDirs.push(path.resolve(env.LEAF_ATTACHMENTS_DIR.trim()));
    if (env.LEAF_UPLOADS_DIR?.trim()) forbiddenSubtreeDirs.push(path.resolve(env.LEAF_UPLOADS_DIR.trim()));
  }

  return {
    home,
    protectedDirs: [...new Set(protectedDirs)],
    forbiddenSubtreeDirs: [...new Set(forbiddenSubtreeDirs)],
    exemptSubdirs: [...new Set(exemptSubdirs)],
  };
}

export function sameWorkspacePath(a: string, b: string): boolean {
  return a === b || (process.platform === 'win32' && normalizePathForCompare(a) === normalizePathForCompare(b));
}

export function sameWorkspaceRoot(a: string, b: string): boolean {
  if (sameWorkspacePath(a, b)) return true;
  // macOS can mount both case-sensitive and case-insensitive volumes.
  if (process.platform !== 'darwin' || a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const left = fs.statSync(a, { bigint: true });
    const right = fs.statSync(b, { bigint: true });
    return left.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

export function isSafeConfiguredWorkRoot(resolved: string, home: string): boolean {
  if (!resolved) return false;
  if (isForeignWindowsPathOnPosix(resolved)) {
    return !isFilesystemRootPath(resolved) && !isForbiddenUploadRootPath(resolved);
  }
  if (checkForbiddenWorkspacePath(resolved, { home })) return false;
  const proj = resolveProjectedRealpath(resolved);
  if (!proj.ok) return false;
  if (checkForbiddenWorkspacePath(proj.projected, { home })) return false;
  return true;
}

export function parseWorkFileRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const home = resolveEnvHome(env);
  const add = (p: string | undefined) => {
    const trimmed = p?.trim();
    if (!trimmed) return;
    const expanded = expandHomeDir(trimmed, home);
    if (!expanded) return;
    const resolved = resolveConfiguredPath(expanded);
    if (!resolved || !isSafeConfiguredWorkRoot(resolved, home)) return;
    if (!roots.includes(resolved)) roots.push(resolved);
  };

  const explicit = env.LEAF_WORK_FILE_ROOTS?.trim();
  if (explicit) {
    for (const part of splitWorkFileRoots(explicit)) add(part);
    // Even an entirely rejected list is an explicit deny-all.
    return roots;
  }

  const rawWorkspace = env.LEAF_WORKSPACE_DIR?.trim();
  if (rawWorkspace) {
    const checked = validateWorkspaceDirCandidate(rawWorkspace, { home });
    if (checked.ok) roots.push(checked.resolved);
  }
  add(env.LEAF_WORKTREE_BASE_DIR);
  add(env.LEAF_WORKTREE_ROOT);
  add(env.LEAF_COMMAND_WORKTREE_ROOT);
  const leafHome = env.LEAF_HOME?.trim();
  if (leafHome) {
    add(path.join(leafHome, 'work'));
    add(path.join(leafHome, 'deliver'));
  }
  add(path.join(env.LEAF_DATA_DIR?.trim() || 'data', 'deliverables'));
  add(path.join(home, 'LeafAgent'));

  return roots;
}

export function parseWorkPathAliases(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env.LEAF_WORK_PATH_ALIASES?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = resolveConfiguredPath(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export interface DynamicWorkRootResolverArgs {
  overrides: Partial<GatewayConfig>;
  envHome: string;
  policyStore: PolicyStore;
  settingsPath: string;
  settingsWorkspaceCheckOpts: WorkspacePathCheckOptions;
  getRootWorkDir?: () => string | null | undefined;
  hasExplicitEnvWorkFileRoots: boolean;
  baseWorkFileRoots: string[];
  baseWorkPathAliases: Record<string, string>;
}

export function createDynamicWorkRootResolvers(args: DynamicWorkRootResolverArgs) {
  const {
    overrides,
    envHome,
    policyStore,
    settingsPath,
    settingsWorkspaceCheckOpts,
    getRootWorkDir,
    hasExplicitEnvWorkFileRoots,
    baseWorkFileRoots,
    baseWorkPathAliases,
  } = args;

  const resolveWorkFileRoots = (forRead = false): string[] => {
    if (hasExplicitEnvWorkFileRoots || overrides.workFileRoots !== undefined) return baseWorkFileRoots;
    const pRoots = policyStore.getSnapshot().policy.workFileRoots;
    const resolvedRoots = pRoots
      ? pRoots
          .map((r) => expandHomeDir(r, envHome))
          .filter(Boolean)
          .map((r) => resolveConfiguredPath(r))
          .filter((r) => isSafeConfiguredWorkRoot(r, envHome))
      : baseWorkFileRoots;
    const settingsWorkspace = readSafeConfiguredSettingsWorkspaceDir(
      settingsPath,
      settingsWorkspaceCheckOpts,
    );
    if (settingsWorkspace) {
      const additions: string[] = [];
      const alreadyHasCanonical = resolvedRoots.some((r) => {
        if (sameWorkspaceRoot(r, settingsWorkspace)) return true;
        const real = safeRealpath(r);
        return Boolean(real && sameWorkspaceRoot(real, settingsWorkspace));
      });
      if (!alreadyHasCanonical) {
        additions.push(settingsWorkspace);
      }
      // Preserve the validated configured spelling when an ancestor (such as symlinked HOME/TMPDIR)
      // differs from realpath, without widening symlinked workspace leaf directories.
      const configuredWorkspace = readSafeConfiguredSettingsWorkspaceDir(
        settingsPath,
        settingsWorkspaceCheckOpts,
        { resolveCanonical: false },
      );
      if (
        configuredWorkspace &&
        !sameWorkspaceRoot(configuredWorkspace, settingsWorkspace) &&
        !resolvedRoots.some((r) => sameWorkspaceRoot(r, configuredWorkspace))
      ) {
        try {
          if (!fs.lstatSync(configuredWorkspace).isSymbolicLink() && safeRealpath(configuredWorkspace) === settingsWorkspace) {
            additions.push(configuredWorkspace);
          }
        } catch {
          // Ignore race if configuredWorkspace disappeared after validation.
        }
      }
      if (additions.length > 0) {
        return [...resolvedRoots, ...additions];
      }
    } else if (forRead && getRootWorkDir && !pRoots) {
      // Until a workspace is saved, follow the kernel's current default (e.g.
      // data/workspace). Never widen explicit roots or grant search access.
      const current = resolveSafeWorkspaceDir(getRootWorkDir(), settingsWorkspaceCheckOpts);
      if (current) return [current, ...resolvedRoots];
    }
    return resolvedRoots;
  };

  const resolveHistoricalWorkFileRoots = (): string[] => {
    if (overrides.workFileRoots !== undefined || hasExplicitEnvWorkFileRoots) return [];
    const history = policyStore.getSnapshot().policy.historicalWorkFileRoots ?? [];
    return history.map((root) => resolveConfiguredPath(root)).filter((root) => {
      if (isForeignWindowsPathOnPosix(root)) return false;
      const real = safeRealpath(root);
      // A symlink can point to a case variant with the same stat result.
      // Historical roots must still match their stored canonical spelling.
      return Boolean(real && sameWorkspacePath(real, root) && !checkForbiddenWorkspacePath(real, settingsWorkspaceCheckOpts));
    });
  };

  const resolveWorkPathAliases = (): Record<string, string> => {
    if (overrides.workPathAliases !== undefined) return baseWorkPathAliases;
    const pAliases = policyStore.getSnapshot().policy.workPathAliases;
    if (!pAliases) return baseWorkPathAliases;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(pAliases)) out[k] = resolveConfiguredPath(v);
    return out;
  };

  return {
    resolveWorkFileRoots,
    resolveHistoricalWorkFileRoots,
    resolveWorkPathAliases,
  };
}

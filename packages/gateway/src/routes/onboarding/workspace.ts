import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  checkForbiddenWorkspacePath,
  isSameOrWithinDir,
  resolveLeafRuntimeRoot,
  validateWorkspaceDirCandidate,
} from '../../../../platform/src/index.ts';
import { buildWorkspacePathCheckOptions, type GatewayConfig } from '../../config.ts';
import type { RouteContext } from '../context.ts';
import { resolveHomeDirFromEnv } from '../settings.ts';
import { nonEmpty } from './validation.ts';

async function safeRealpathAsync(targetPath: string): Promise<string | null> {
  try {
    return await fsp.realpath(targetPath);
  } catch {
    return null;
  }
}

export function resolveEnvHomeDir(
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveHomeDirFromEnv(env, platform);
}

export interface OnboardingWorkspaceStatus {
  readonly workspaceValid: boolean;
  readonly workspaceExists: boolean;
  readonly workspaceError: string | null;
}

export async function evaluateOnboardingWorkspaceStatus(
  candidatePath: string | null | undefined,
  opts: {
    env?: NodeJS.ProcessEnv;
    config?: Pick<
      GatewayConfig,
      'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
    >;
    probeExists?: boolean;
  } = {},
): Promise<OnboardingWorkspaceStatus> {
  const trimmed = typeof candidatePath === 'string' ? candidatePath.trim() : '';
  if (!trimmed) {
    return {
      workspaceValid: false,
      workspaceExists: false,
      workspaceError: '工作目录路径不能为空',
    };
  }

  const baseCheckOpts = buildWorkspacePathCheckOptions(opts.config, opts.env);
  const checkOpts = {
    ...baseCheckOpts,
    home: resolveEnvHomeDir(opts.env),
  };

  const checked = validateWorkspaceDirCandidate(trimmed, checkOpts);
  if (!checked.ok) {
    return {
      workspaceValid: false,
      workspaceExists: false,
      workspaceError: checked.reason,
    };
  }

  if (opts.probeExists === false) {
    return {
      workspaceValid: true,
      workspaceExists: false,
      workspaceError: null,
    };
  }

  let linkStat: Stats | null = null;
  try {
    linkStat = await fsp.lstat(checked.resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        workspaceValid: true,
        workspaceExists: false,
        workspaceError: null,
      };
    }
    return {
      workspaceValid: false,
      workspaceExists: false,
      workspaceError: `无法访问工作目录：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (linkStat) {
    let targetStat: Stats;
    try {
      targetStat = await fsp.stat(checked.resolved);
    } catch {
      return {
        workspaceValid: false,
        workspaceExists: false,
        workspaceError: '工作目录路径无效或指向损坏的符号链接',
      };
    }
    if (!targetStat.isDirectory()) {
      return {
        workspaceValid: false,
        workspaceExists: false,
        workspaceError: '所选路径是文件而非目录，请选择一个有效的文件夹',
      };
    }
    const canonical = await safeRealpathAsync(checked.resolved);
    if (!canonical || checkForbiddenWorkspacePath(canonical, checkOpts)) {
      return {
        workspaceValid: false,
        workspaceExists: false,
        workspaceError: '工作目录解析到受保护或不可用的目录，请更换其他路径',
      };
    }
    return {
      workspaceValid: true,
      workspaceExists: true,
      workspaceError: null,
    };
  }

  return {
    workspaceValid: true,
    workspaceExists: false,
    workspaceError: null,
  };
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

function normalizeWorkspacePathKey(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '') || p;
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

async function hasGitMarkerInDirOrAncestor(dir: string, stopDirs: ReadonlySet<string>): Promise<boolean> {
  let current = path.resolve(dir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (stopDirs.has(normalizeWorkspacePathKey(current))) return false;
    try {
      const st = await fsp.lstat(path.join(current, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

async function isExistingProjectDirectory(canonicalDir: string, homeDir: string): Promise<boolean> {
  const stopDirs = new Set<string>([
    normalizeWorkspacePathKey(homeDir),
    normalizeWorkspacePathKey(os.homedir()),
    normalizeWorkspacePathKey(os.tmpdir()),
  ]);
  for (const dir of [homeDir, os.homedir(), os.tmpdir()]) {
    const real = await safeRealpathAsync(dir);
    if (real) stopDirs.add(normalizeWorkspacePathKey(real));
  }
  if (await hasGitMarkerInDirOrAncestor(canonicalDir, stopDirs)) return true;
  for (const marker of LAUNCH_PROJECT_MARKERS) {
    try {
      const st = await fsp.lstat(path.join(canonicalDir, marker));
      if (st.isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

async function isWithinLeafOwnRuntimeRoot(candidateDir: string, env: NodeJS.ProcessEnv | undefined): Promise<boolean> {
  const effectiveEnv = env ?? process.env;
  const roots = [
    resolveLeafRuntimeRoot(import.meta.url, '../../../../..', {}),
    resolveLeafRuntimeRoot(import.meta.url, '../../../../..', effectiveEnv),
    nonEmpty(effectiveEnv.LEAF_DESKTOP_RUNTIME_ROOT),
  ].filter((v): v is string => Boolean(v));
  const candVariants = [path.resolve(candidateDir)];
  const realCand = await safeRealpathAsync(candidateDir);
  if (realCand && !candVariants.includes(realCand)) candVariants.push(realCand);
  for (const rawRoot of roots) {
    const absRoot = path.resolve(rawRoot);
    const rootVariants = [absRoot];
    const realRoot = await safeRealpathAsync(absRoot);
    if (realRoot && !rootVariants.includes(realRoot)) rootVariants.push(realRoot);
    for (const c of candVariants) {
      for (const r of rootVariants) {
        if (isSameOrWithinDir(c, r)) return true;
      }
    }
  }
  return false;
}

export async function detectLaunchProjectWorkspaceDir(ctx: RouteContext): Promise<string | null> {
  let rawCandidate = nonEmpty(ctx.env?.LEAF_LAUNCH_CWD);
  if (!rawCandidate) {
    try {
      rawCandidate = nonEmpty(process.cwd());
    } catch {
      rawCandidate = undefined;
    }
  }
  if (!rawCandidate) return null;

  const homeDir = resolveEnvHomeDir(ctx.env);
  const checkOpts = {
    ...buildWorkspacePathCheckOptions(ctx.config, ctx.env),
    home: homeDir,
  };
  const checked = validateWorkspaceDirCandidate(rawCandidate, checkOpts);
  if (!checked.ok) return null;

  const status = await evaluateOnboardingWorkspaceStatus(rawCandidate, {
    env: ctx.env,
    config: ctx.config,
    probeExists: true,
  });
  if (!status.workspaceValid || !status.workspaceExists) return null;

  const canonical = await safeRealpathAsync(checked.resolved);
  if (!canonical || checkForbiddenWorkspacePath(canonical, checkOpts)) return null;
  if (await isWithinLeafOwnRuntimeRoot(canonical, ctx.env)) return null;
  return (await isExistingProjectDirectory(canonical, homeDir)) ? canonical : null;
}

export async function containerWorkspaceDir(env: NodeJS.ProcessEnv, isolated: boolean): Promise<string | null> {
  const dataDir = nonEmpty(env.LEAF_DATA_DIR) ?? nonEmpty(process.env.LEAF_DATA_DIR) ?? '/var/lib/leaf';
  const root = path.resolve(dataDir, 'workspaces');
  if (!isolated && root !== '/var/lib/leaf/workspaces') return null;
  try {
    if (!(await fsp.lstat(root)).isDirectory()) return null;
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const projects = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort();
    return projects.length ? path.join(root, projects[0]!) : root;
  } catch {
    // A fresh volume may not have its workspace directory yet.
    return isolated ? root : null;
  }
}

export function buildWorkspaceQuickPaths(opts: {
  workspaceDir: string | null;
  isolatedWorkspace: string | null;
  launchProjectDir: string | null;
  defaultWorkspaceDir: string;
}): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = [];
  const seen = new Set<string>();
  const push = (label: string, candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const key = normalizeWorkspacePathKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label, path: trimmed });
  };
  if (opts.isolatedWorkspace) {
    push('当前工作目录', opts.workspaceDir);
    push('默认工作目录', opts.isolatedWorkspace);
    return out;
  }
  if (opts.workspaceDir) {
    push('当前工作目录', opts.workspaceDir);
    push('当前项目目录', opts.launchProjectDir);
    push('默认工作目录', opts.defaultWorkspaceDir);
    return out;
  }
  if (opts.launchProjectDir) {
    push('当前项目目录', opts.launchProjectDir);
  }
  push('默认工作目录', opts.defaultWorkspaceDir);
  return out;
}

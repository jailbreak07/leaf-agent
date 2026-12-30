import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureWindowsPathextWithPs1,
  resolveHomeDir,
  resolvePlatformScanEnv,
} from '../../../node/src/index.ts';
import {
  readEnvVar,
  readProxyEnvConfig,
  resolveDesktopRuntimeRoot,
  resolveLeafRuntimeRoot,
  syncProxyEnvToTarget,
} from '../../../platform/src/index.ts';
import { buildLeafStackEnv, type LeafUpConfig } from '../config.ts';
import { normalizePathForMatch } from './skills-sync.ts';

function resolveLocalInlineRuntimeBinDir(
  opts: { moduleUrl?: string; argv1?: string } = {},
): string | null {
  const candidates: string[] = [];
  const addCandidate = (dir: string | null | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  try {
    const metaUrl = opts.moduleUrl ?? import.meta.url;
    const modulePath = fileURLToPath(metaUrl);
    addCandidate(path.resolve(path.dirname(modulePath), '../bin'));
    addCandidate(path.resolve(path.dirname(modulePath), '../../bin'));
    const root = resolveLeafRuntimeRoot(metaUrl, opts.moduleUrl ? '../../..' : '../../../..');
    addCandidate(path.join(root, 'packages', 'cli', 'bin'));
    addCandidate(path.join(root, 'bin'));
  } catch {
    // Ignore non-file module URLs
  }
  const entryArg = opts.argv1 ?? process.argv[1];
  if (entryArg?.trim()) {
    const entryDir = path.dirname(path.resolve(entryArg.trim()));
    if (path.basename(entryDir) === 'bin') addCandidate(entryDir);
    addCandidate(path.resolve(entryDir, '../bin'));
  }

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'ctx')) ||
      fs.existsSync(path.join(dir, 'ctx.cmd')) ||
      fs.existsSync(path.join(dir, 'ctx.mjs'))
    ) {
      return dir;
    }
  }
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // skip nonexistent candidate
    }
  }
  return null;
}

export function buildEnrichedLocalInlinePath(
  baseEnv: NodeJS.ProcessEnv,
  opts: {
    runtimeBinDir?: string | null;
    nodeExecPath?: string;
    platform?: NodeJS.Platform;
    homeDir?: string;
    includeSystemDirs?: boolean;
  } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const homeDir = resolveHomeDir({ env: baseEnv, platform, homeDir: opts.homeDir });
  const runtimeDirs: string[] = [];
  if (opts.runtimeBinDir?.trim()) runtimeDirs.push(opts.runtimeBinDir.trim());
  const nodeExec = (opts.nodeExecPath ?? process.execPath).trim();
  const nodeDir = nodeExec ? (isWin ? path.win32 : path.posix).dirname(nodeExec) : '';
  const nodeSource = readEnvVar(baseEnv, 'LEAF_NODE_SOURCE', platform)?.trim().toLowerCase();
  const normalizedExec = nodeExec.replace(/\\/g, '/').toLowerCase();
  const isBundledNode =
    nodeSource === 'bundled' || normalizedExec.includes('/resources/runtime/node/');
  if (nodeDir && nodeDir !== '.' && !isBundledNode) {
    runtimeDirs.push(nodeDir);
  }
  // Keep standard install locations even before onboarding creates them.
  const enrichedPath =
    resolvePlatformScanEnv(baseEnv, homeDir, platform, {
      runtimeDirs,
      includeSystemDirs: opts.includeSystemDirs,
    }).PATH ?? '';
  if (!nodeDir || nodeDir === '.' || !isBundledNode) {
    return enrichedPath;
  }
  // Append Leaf's bundled Node 24 at the end of PATH as a fallback so user
  // nvm/fnm/Homebrew/volta/mise CLIs keep their own `#!/usr/bin/env node` ABI pairing.
  const sep = isWin ? ';' : ':';
  const normalizeEntry = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';
  const bundledKey = normalizeEntry(nodeDir);
  const parts = enrichedPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter((entry) => entry && normalizeEntry(entry) !== bundledKey);
  parts.push(nodeDir);
  return parts.join(sep);
}

export function buildLocalInlineEnv(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  opts: {
    runtimeBinDir?: string | null;
    nodeExecPath?: string;
    platform?: NodeJS.Platform;
    materializedSkillsDir?: string | null;
    bundledSourceSkillsDir?: string | null;
  } = {},
): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const runtimeBinDir =
    opts.runtimeBinDir !== undefined ? opts.runtimeBinDir : resolveLocalInlineRuntimeBinDir();
  const nodeExecPath = opts.nodeExecPath ?? process.execPath;
  const stackEnv = buildLeafStackEnv(config, baseEnv, { platform });
  // The packaged CLI can also be launched directly with --data-dir. Put
  // its own ctx ahead of older installations, including after shell hydration.
  const bundle = config.explicitDataDir ? resolveDesktopRuntimeRoot() : null;
  const isolated = stackEnv.LEAF_ISOLATED_INSTANCE === '1' || Boolean(bundle);
  const ctxDir = bundle ? path.join(bundle, 'bin') : runtimeBinDir;
  const pathEnv = { ...baseEnv };
  if (isolated && ctxDir) {
    pathEnv.PATH = [ctxDir, readEnvVar(baseEnv, 'PATH', platform)].filter(Boolean).join(isWin ? ';' : ':');
  }
  const rawSkills = readEnvVar(baseEnv, 'LEAF_SKILLS_DIR', platform)?.trim();
  const useMaterializedSkills =
    Boolean(opts.materializedSkillsDir) &&
    (!rawSkills ||
      (Boolean(opts.bundledSourceSkillsDir) &&
        normalizePathForMatch(rawSkills, platform) ===
          normalizePathForMatch(opts.bundledSourceSkillsDir!, platform)));
  const cleanedStackEnv: NodeJS.ProcessEnv = isWin
    ? Object.fromEntries(
        Object.entries(stackEnv).filter(
          ([k]) =>
            !/^(path|pathext|leaf_node_bin|leaf_runner_auto_dispatch)$/i.test(k) &&
            (!useMaterializedSkills || !/^leaf_skills_dir$/i.test(k)),
        ),
      )
    : stackEnv;
  const builtEnv: NodeJS.ProcessEnv = {
    ...cleanedStackEnv,
    LEAF_PROCESS_MODEL: config.processModel,
    ...(useMaterializedSkills ? { LEAF_SKILLS_DIR: opts.materializedSkillsDir! } : {}),
    ...(isolated
      ? { LEAF_ISOLATED_INSTANCE: '1', LEAF_WORKSPACE_DIR: path.join(config.dataDir, 'workspace') }
      : {}),
    // Versioned install directories (nvm, desktop bundles) can appear after startup.
    get PATH() {
      return buildEnrichedLocalInlinePath(pathEnv, { runtimeBinDir, nodeExecPath, platform });
    },
    ...(isWin
      ? { PATHEXT: ensureWindowsPathextWithPs1(readEnvVar(baseEnv, 'PATHEXT', 'win32')) }
      : {}),
    LEAF_NODE_BIN: readEnvVar(baseEnv, 'LEAF_NODE_BIN', platform)?.trim() || nodeExecPath,
    LEAF_RUNNER_AUTO_DISPATCH:
      readEnvVar(baseEnv, 'LEAF_RUNNER_AUTO_DISPATCH', platform) ?? '1',
  };
  const proxyConfig = readProxyEnvConfig(builtEnv, platform);
  if (proxyConfig.hasProxy) {
    syncProxyEnvToTarget(builtEnv, proxyConfig, platform);
  }
  return builtEnv;
}

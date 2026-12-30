import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalCliModelPrefix,
  formatApiWorkerModel,
  inferHarnessCli,
  isCanonicalCliFamily,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  resolveDelegateModelFromRolePolicy,
  resolveSafeWorkspaceDir,
  safeRealpath,
  type LeafRuntimePolicy,
} from '../../../../platform/src/index.ts';
import {
  buildWorkspacePathCheckOptions,
  checkForbiddenWorkspacePath,
  sameWorkspaceRoot,
  type GatewayConfig,
  validateWorkspaceDirCandidate,
} from '../../config.ts';
import { makeHttpError, readEffectiveSettings, type RouteContext } from '../context.ts';
import { readSettingStr } from './keys.ts';

export const makeSettingsError = makeHttpError;

function readTrimmedEnvKey(
  source: NodeJS.ProcessEnv | undefined,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (!source) return undefined;
  const direct = source[key];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(source)) {
    if (k.toLowerCase() === lower) {
      const value = source[k];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return undefined;
}

/**
 * Resolves the user home directory from `env` aligned with `packages/platform/src/paths.ts`:
 * on Windows (`win32`) prefers `USERPROFILE` over `HOME` so Git Bash / MSYS2 `HOME=/c/Users/...`
 * never hijacks Windows workspace expansion.
 */
export function resolveHomeDirFromEnv(
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return (
      readTrimmedEnvKey(env, 'USERPROFILE', platform) ??
      readTrimmedEnvKey(env, 'HOME', platform) ??
      readTrimmedEnvKey(process.env, 'USERPROFILE', platform) ??
      readTrimmedEnvKey(process.env, 'HOME', platform) ??
      os.homedir()
    );
  }
  return (
    readTrimmedEnvKey(env, 'HOME', platform) ??
    readTrimmedEnvKey(env, 'USERPROFILE', platform) ??
    readTrimmedEnvKey(process.env, 'HOME', platform) ??
    readTrimmedEnvKey(process.env, 'USERPROFILE', platform) ??
    os.homedir()
  );
}

/**
 * Host-side workspace validation and creation for settings and provider key saves.
 *  - Expands `~/<subpath>` against host HOME/USERPROFILE (preferring USERPROFILE on Windows; rejects bare `~` / `$HOME`)
 *  - Validates path syntax for the host OS (rejects control chars, relative paths, `.`/`..` segments)
 *  - Rejects filesystem roots, forbidden system/state roots (`isForbiddenUploadRootPath`), sensitive paths,
 *    protected data/state dirs, and symlinks targeting any forbidden location (including via existing ancestors before `fsp.mkdir`)
 *  - Rejects existing regular files / non-directories
 *  - Auto-creates missing directories (`fsp.mkdir(..., { recursive: true })`) as promised by UI
 *  - Canonicalizes via `fsp.realpath` and re-verifies the canonical path
 */
export async function ensureAndCanonicalizeWorkspaceDir(
  raw: unknown,
  env?: NodeJS.ProcessEnv,
  config?: Pick<
    GatewayConfig,
    'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
  >,
): Promise<string> {
  const baseCheckOpts = buildWorkspacePathCheckOptions(config, env);
  const checkOpts = {
    ...baseCheckOpts,
    home: resolveHomeDirFromEnv(env, process.platform),
  };

  const checked = validateWorkspaceDirCandidate(raw, checkOpts);
  if (!checked.ok) {
    throw makeSettingsError(400, 'INVALID_WORKSPACE_DIR', checked.reason);
  }
  const resolved = checked.resolved;

  let exists = false;
  try {
    const st = await fsp.stat(resolved);
    exists = true;
    if (!st.isDirectory()) {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `所选路径「${resolved}」是文件而非目录，请选择一个有效的文件夹`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof Error && 'status' in err) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `无法访问工作目录「${resolved}」：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!exists) {
    try {
      await fsp.mkdir(resolved, { recursive: true });
    } catch (err: unknown) {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `无法创建工作目录「${resolved}」：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    const finalSt = await fsp.stat(resolved);
    if (!finalSt.isDirectory()) {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `所选路径「${resolved}」不是有效目录`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof Error && 'status' in err) throw err;
    throw makeSettingsError(
      400,
      'INVALID_WORKSPACE_DIR',
      `工作目录不可用「${resolved}」：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let canonical = resolved;
  try {
    canonical = await fsp.realpath(resolved);
  } catch {
    canonical = resolved;
  }

  const finalErr = checkForbiddenWorkspacePath(canonical, checkOpts);
  if (finalErr) {
    throw makeSettingsError(400, 'INVALID_WORKSPACE_DIR', finalErr);
  }

  return canonical;
}

function workspacePolicyPatch(ctx: RouteContext, policy: LeafRuntimePolicy, previous: unknown, next: string, priorRoots: readonly string[]) {
  // An explicit host allowlist must never be widened by a settings change.
  if (ctx.env?.LEAF_WORK_FILE_ROOTS?.trim()) return;
  const roots = policy.workFileRoots;
  const canonical = (dir: string) => safeRealpath(dir) ?? dir;
  const oldDir = resolveSafeWorkspaceDir(previous, buildWorkspacePathCheckOptions(ctx.config, ctx.env));
  const newRoot = canonical(next);
  const updated = new Set<string>();
  for (const root of roots ?? []) {
    const dir = canonical(root);
    const replace = (oldDir && sameWorkspaceRoot(dir, oldDir)) || sameWorkspaceRoot(dir, newRoot);
    updated.add(replace ? next : root);
  }
  updated.add(next);
  const workFileRoots = [...updated];
  const history = policy.historicalWorkFileRoots;
  // Only retain an already authorized directory. An actor's work_dir alone
  // does not grant access. Store the real path so aliases cannot redirect it.
  const retired = oldDir && !sameWorkspaceRoot(oldDir, newRoot) && priorRoots.some(r => sameWorkspaceRoot(canonical(r), oldDir))
    ? oldDir : null;
  const historicalWorkFileRoots = [...new Set([
    ...(retired ? [retired] : []),
    ...(history ?? []).filter(root => !sameWorkspaceRoot(root, newRoot)),
  ])];
  if (roots && roots.length === updated.size && roots.every((r, i) => r === workFileRoots[i]) &&
      historicalWorkFileRoots.length === (history?.length ?? 0) && !retired) return;
  return { workFileRoots, historicalWorkFileRoots };
}

const ROOT_MODEL_POLICY_KEYS = ['model.root', 'defaultModel', 'rootRuntime', 'runtime.root', 'runtimeMode'] as const;

export function patchTouchesRootModelPolicy(patch: Record<string, unknown>): boolean {
  return patch.clearDefaultModel === true || ROOT_MODEL_POLICY_KEYS.some((key) => Object.hasOwn(patch, key));
}

function resolvePolicyToolModelTarget(
  rawToolModel: string,
  effectiveSettings: Record<string, unknown>,
): string {
  const trimmed = rawToolModel.trim();
  if (parseCliPrefixFromModel(trimmed) || /^(?:delegate:|api:|mock(?:\/|$))/i.test(trimmed)) {
    return trimmed;
  }
  const activeProvider = parseApiTargetSpec(
    readSettingStr(effectiveSettings, 'activeProviderKind', 'providerKind'),
  )?.provider;
  const parsedApi = parseApiTargetSpec(trimmed);
  if (parsedApi) {
    if (activeProvider === 'custom' && parsedApi.provider !== 'custom') {
      return formatApiWorkerModel('custom', trimmed);
    }
    return parsedApi.actorModel;
  }
  const rt = (
    readSettingStr(effectiveSettings, 'rootRuntime', 'runtime.root', 'projectRuntime', 'runtime.project', 'runtimeMode') ??
    'api'
  ).toLowerCase();
  if (rt === 'harness') {
    const inferredCli = inferHarnessCli(trimmed);
    if (inferredCli) return `${canonicalCliModelPrefix(inferredCli)}/${trimmed}`;
    return activeProvider ? formatApiWorkerModel(activeProvider, trimmed) : trimmed;
  }
  const cli = parseCanonicalCliDriverName(rt);
  if (isCanonicalCliFamily(cli)) {
    return resolveDelegateModelFromRolePolicy(trimmed, cli) !== undefined
      ? `${canonicalCliModelPrefix(cli)}/${trimmed}`
      : trimmed;
  }
  return activeProvider ? formatApiWorkerModel(activeProvider, trimmed) : trimmed;
}

// Publish policy fields in one revision so a later provider failure can undo all
// without rolling back another writer's policy changes.
export function syncSettingsPolicy(
  ctx: RouteContext, patch: Record<string, unknown>,
  workspace?: { previous: unknown; next: string; priorRoots: readonly string[] },
  effectiveSettings?: Record<string, unknown>,
): (() => void) | undefined {
  const store = ctx.config.policyStore;
  const clearStalePolicyDefault = patchTouchesRootModelPolicy(patch);
  const touchesToolModel = Object.hasOwn(patch, 'model.tool');
  if (!store || (!workspace && !Object.hasOwn(patch, 'maxConcurrent') && !clearStalePolicyDefault && !touchesToolModel)) return;
  const { policy, revision } = store.getSnapshot({ force: true });
  const changes: Record<string, unknown> = workspace
    ? workspacePolicyPatch(ctx, policy, workspace.previous, workspace.next, workspace.priorRoots) ?? {} : {};
  const unsetPaths: string[] = [];
  if (Object.hasOwn(patch, 'maxConcurrent') && patch.maxConcurrent !== policy.runnerMaxConcurrency) {
    if (patch.maxConcurrent === undefined) unsetPaths.push('runnerMaxConcurrency');
    else changes.runnerMaxConcurrency = patch.maxConcurrent;
  }
  if (clearStalePolicyDefault && policy.defaultModel !== undefined) {
    unsetPaths.push('defaultModel');
  }
  if (touchesToolModel) {
    const rawTool = typeof patch['model.tool'] === 'string' ? patch['model.tool'].trim() : '';
    const normalizedTool =
      rawTool && rawTool.toLowerCase() !== 'auto' && rawTool.toLowerCase() !== 'default' ? rawTool : '';
    const prevToolModel = policy.roleModels?.tool?.model?.trim() || undefined;
    if (normalizedTool) {
      const targetToolModel = resolvePolicyToolModelTarget(normalizedTool, effectiveSettings ?? readEffectiveSettings(ctx));
      if (targetToolModel !== prevToolModel) {
        changes.roleModels = { tool: { model: targetToolModel } };
      }
    } else {
      if (prevToolModel !== undefined) unsetPaths.push('roleModels.tool.model');
    }
  }
  const topLevelRestoreKeys = [...new Set([
    ...Object.keys(changes),
    ...unsetPaths.map((p) => p.split('.')[0]!),
  ])];
  if (!topLevelRestoreKeys.length) return;
  const actorId = 'settings';
  const result = store.update(changes, { actorId, expectedRevision: revision, unsetPaths });
  return () => {
    const restore: Record<string, unknown> = {};
    const remove: string[] = [];
    for (const key of topLevelRestoreKeys) {
      const value = policy[key as keyof LeafRuntimePolicy];
      if (value === undefined) {
        remove.push(key);
      } else {
        restore[key] = value;
        if (key === 'roleModels') {
          if (policy.roleModels?.tool?.model === undefined) remove.push('roleModels.tool.model');
        }
      }
    }
    store.update(restore, { actorId, expectedRevision: result.revision, unsetPaths: remove });
  };
}

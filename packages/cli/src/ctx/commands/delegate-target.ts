import fs from 'node:fs';
import path from 'node:path';
import { readCliDispatchBlockReason } from '../../../../node/src/index.ts';
import {
  detectInstalledCliOnPath, inspectConfiguredApiProviders, isSentinelMockModel, selectDelegateTarget,
  type DelegateTargetOptions, type ResolvedDelegateTarget,
} from '../../../../platform/src/index.ts';
import { nonEmptyString as nonEmpty, parseJsonSafe } from '../../cli-output.ts';
import {
  canUseLocalStateDb,
  canUseReadProxyFallback,
  hasExplicitLocalStateDb,
  withReadOnlyDb,
  type CtxEnv,
} from '../env.ts';

export type { ResolvedDelegateTarget };

function readJsonObjectSafe(filePath: string | null): Record<string, unknown> {
  if (!filePath) return {};
  try {
    const parsed = parseJsonSafe(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function resolveCtxDataFilePath(
  ctxEnv: CtxEnv,
  envKey: 'LEAF_SETTINGS_PATH' | 'LEAF_PROVIDER_KEYS_FILE',
  filename: string,
): string | null {
  const explicit = nonEmpty(ctxEnv.rawEnv[envKey]);
  if (explicit) return path.resolve(ctxEnv.cwd, explicit);
  const dataDir = nonEmpty(ctxEnv.rawEnv.LEAF_DATA_DIR);
  if (dataDir) return path.join(path.resolve(ctxEnv.cwd, dataDir), filename);
  if (canUseReadProxyFallback(ctxEnv) && !hasExplicitLocalStateDb(ctxEnv)) {
    return null;
  }
  if (ctxEnv.stateDbPath?.trim()) {
    return path.join(path.dirname(path.resolve(ctxEnv.stateDbPath)), filename);
  }
  return null;
}

function readCallerOrRootActorModelSafe(ctxEnv: CtxEnv): string | null {
  if (!canUseLocalStateDb(ctxEnv)) return null;
  try {
    return withReadOnlyDb(ctxEnv, (db) => {
      if (ctxEnv.actorId?.trim()) {
        const selfRow = db
          .prepare(`SELECT model FROM actors WHERE id = ? LIMIT 1`)
          .get(ctxEnv.actorId.trim()) as { model: string | null } | undefined;
        const selfModel = nonEmpty(selfRow?.model);
        if (selfModel && !isSentinelMockModel(selfModel)) return selfModel;
      }
      const rootRow = db
        .prepare(
          `SELECT model FROM actors
           WHERE kind = 'root' AND model IS NOT NULL AND TRIM(model) != ''
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get() as { model: string | null } | undefined;
      const rootModel = nonEmpty(rootRow?.model);
      return rootModel && !isSentinelMockModel(rootModel) ? rootModel : null;
    });
  } catch {
    return null;
  }
}

export function resolveDelegateTarget(opts: Omit<DelegateTargetOptions, 'settings' | 'getApiInfo' | 'getActorModel' | 'detectCli'> & {
  ctxEnv: CtxEnv;
  /** Optional pre-fetched actor model (e.g. via `actor.get` over capability proxy when local DB is unavailable). */
  actorModel?: string | null;
}): ResolvedDelegateTarget {
  const { ctxEnv } = opts;
  const settingsPath = resolveCtxDataFilePath(ctxEnv, 'LEAF_SETTINGS_PATH', 'settings.json');
  const target = selectDelegateTarget({
    ...opts,
    settings: readJsonObjectSafe(settingsPath),
    getApiInfo: () => inspectConfiguredApiProviders(
      readJsonObjectSafe(resolveCtxDataFilePath(ctxEnv, 'LEAF_PROVIDER_KEYS_FILE', 'provider-keys.json')),
      ctxEnv.rawEnv,
    ),
    getActorModel: () => {
      if (opts.actorModel !== undefined) {
        const trimmed = nonEmpty(opts.actorModel);
        return trimmed && !isSentinelMockModel(trimmed) ? trimmed : null;
      }
      return readCallerOrRootActorModelSafe(ctxEnv);
    },
    detectCli: () => detectInstalledCliOnPath(ctxEnv.rawEnv),
  });
  if (target.transport === 'cli') {
    const reason = readCliDispatchBlockReason(settingsPath, target.cliLabel);
    if (reason) throw new Error(reason);
  }
  return target;
}

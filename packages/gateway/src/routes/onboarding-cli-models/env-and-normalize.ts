import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getPassiveCliModelCatalog,
  resolveHomeDir,
  sanitizeCliModelId,
  sanitizeCliProbeEnv as sanitizeCliModelsProbeEnv,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import type { CliModelCatalogOption, CliModelsProbeResult } from './types.ts';

export { sanitizeCliModelsProbeEnv };

export interface OarModelEntryLike {
  readonly id?: unknown;
  readonly resolvedId?: unknown;
  readonly displayName?: unknown;
  readonly effortLevels?: unknown;
  readonly default?: unknown;
  readonly disabled?: { readonly reason?: unknown } | null;
}

export function resolveSafeOnboardingCwd(
  workspaceDir: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const homeDir = resolveHomeDir({ env, platform });
  if (typeof workspaceDir === 'string') {
    const trimmed = workspaceDir.trim();
    if (trimmed && !trimmed.includes('\0') && trimmed.length <= 1024) {
      let candidate = trimmed;
      if (candidate === '~') candidate = homeDir;
      else if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
        candidate = path.join(homeDir, candidate.slice(2));
      }
      try {
        const resolved = path.resolve(candidate);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          return resolved;
        }
      } catch {
        // fall through to safe dir
      }
    }
  }
  try {
    if (homeDir && fs.existsSync(homeDir) && fs.statSync(homeDir).isDirectory()) {
      return path.resolve(homeDir);
    }
  } catch {
    // fall through
  }
  return path.resolve(os.tmpdir());
}

export function resolveCliModelsCacheCwd(
  workspaceDir: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolvedCwd = resolveSafeOnboardingCwd(workspaceDir, env, platform);
  const fallbackCwd = resolveSafeOnboardingCwd(undefined, env, platform);
  const homeDir = resolveHomeDir({ env, platform });
  const normalize = (dir: string) => (platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir));
  const normalizedCwd = normalize(resolvedCwd);
  const defaultCandidates = [
    fallbackCwd,
    ...(homeDir ? [homeDir, path.join(homeDir, 'LeafAgent')] : []),
    ...(env.LEAF_ISOLATED_INSTANCE === '1' && env.LEAF_WORKSPACE_DIR?.trim()
      ? [env.LEAF_WORKSPACE_DIR.trim()]
      : []),
  ];
  if (defaultCandidates.some((candidate) => normalize(candidate) === normalizedCwd)) {
    return fallbackCwd;
  }
  return resolvedCwd;
}

/**
 * Builds an `@botiverse/oar` env overlay with explicit `null` tombstones for every
 * key present in `hostEnv` (`process.env`) that is absent from `sanitizedEnv`.
 *
 * OAR's `sessionEnvironment(overlay, process.env)` clones `process.env` first and
 * only removes inherited keys when `overlay[key] === null`. Emitting tombstones
 * before string entries ensures Windows case-insensitive aliases (e.g. `Path` vs
 * `PATH`) are removed before the canonical sanitized value is written.
 */
export function buildCliModelsProbeEnvOverlay(
  sanitizedEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};
  for (const key of Object.keys(hostEnv)) {
    if (!Object.hasOwn(sanitizedEnv, key) || sanitizedEnv[key] === undefined) {
      overlay[key] = null;
    }
  }
  for (const [key, value] of Object.entries(sanitizedEnv)) {
    if (typeof value === 'string') {
      overlay[key] = value;
    }
  }
  return overlay;
}

export function sanitizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = redactSecrets(raw).replace(/[\r\n\t]+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed;
}

export function sanitizeEffortLevels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().toLowerCase();
    if (trimmed && /^[a-z0-9_-]{1,32}$/.test(trimmed) && !levels.includes(trimmed)) {
      levels.push(trimmed);
    }
  }
  return levels.length > 0 ? levels : undefined;
}

export function normalizeModelOptions(
  rawModels: readonly CliModelCatalogOption[] | undefined,
  fallbackSource: 'live' | 'local_config' | 'curated',
): CliModelCatalogOption[] {
  if (!Array.isArray(rawModels)) return [];
  const out: CliModelCatalogOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object') continue;
    const id = sanitizeCliModelId(entry.id);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const label = sanitizeLabel(entry.label);
    const effortLevels = sanitizeEffortLevels(entry.effortLevels);
    const disabledReason = sanitizeLabel(entry.disabledReason);
    const source =
      entry.source === 'live' || entry.source === 'local_config' || entry.source === 'curated'
        ? entry.source
        : fallbackSource;
    out.push({
      id,
      ...(label && label !== id ? { label } : {}),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      source,
      ...(effortLevels ? { effortLevels } : {}),
      ...(disabledReason ? { disabledReason } : {}),
    });
    if (out.length >= 120) break;
  }
  return out;
}

export function normalizeOarEntries(entries: readonly OarModelEntryLike[] | undefined): CliModelCatalogOption[] {
  if (!Array.isArray(entries)) return [];
  const out: CliModelCatalogOption[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const id = sanitizeCliModelId(raw.id);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName = sanitizeLabel(raw.displayName);
    const resolvedId = sanitizeCliModelId(raw.resolvedId);
    const label =
      displayName && displayName !== id
        ? resolvedId && resolvedId !== id && !displayName.includes(resolvedId)
          ? `${displayName} (${resolvedId})`
          : displayName
        : resolvedId && resolvedId !== id
          ? `${id} (${resolvedId})`
          : undefined;
    const effortLevels = sanitizeEffortLevels(raw.effortLevels);
    const disabledReason = sanitizeLabel(raw.disabled?.reason);
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(raw.default === true ? { isDefault: true } : {}),
      source: 'live',
      ...(effortLevels ? { effortLevels } : {}),
      ...(disabledReason ? { disabledReason } : {}),
    });
    if (out.length >= 120) break;
  }
  return out;
}

export function hasEnvKeyCaseInsensitive(env: Readonly<Record<string, string | null>>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(env).some((k) => k.toLowerCase() === lower && env[k] !== null);
}

function sanitizeDiagnosticHints(raw: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = redactSecrets(item).replace(/[\r\n\t]+/g, ' ').trim();
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= 6) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeFallbackNoteForModels(note: string | undefined, hasModels: boolean): string | undefined {
  if (!note) return undefined;
  const cleaned = redactSecrets(note);
  if (hasModels) return cleaned;
  return cleaned
    .replace(/，当前展示常用模型预设/g, '，暂无可用模型预设')
    .replace(/当前展示常用模型预设/g, '暂无可用模型预设');
}

export function buildFallbackResult(
  cliId: CanonicalCliCatalogId,
  env: NodeJS.ProcessEnv,
  latencyMs: number,
  opts: {
    authState?: 'authenticated' | 'unauthenticated' | 'unknown';
    installationState?: 'available' | 'unsupported' | 'not_found';
    installationCode?: string;
    version?: string | null;
    binaryPath?: string | null;
    timedOut?: boolean;
    diagnosticHints?: readonly string[];
    note?: string;
  } = {},
): CliModelsProbeResult {
  const suppressFallbackModels = opts.installationState === 'unsupported';
  const passive = suppressFallbackModels ? null : getPassiveCliModelCatalog(cliId, { env });
  const models = passive?.suggestedModels ?? [];
  const configuredModel = passive?.configuredModel ?? null;
  const source: CliModelsProbeResult['source'] =
    models.length === 0 ? 'none' : configuredModel ? 'local_config' : 'curated';
  const hints = sanitizeDiagnosticHints(opts.diagnosticHints);
  const note = sanitizeFallbackNoteForModels(opts.note, models.length > 0);
  return {
    ok: true,
    cliId,
    source,
    authState: opts.authState ?? 'unknown',
    ...(opts.installationState ? { installationState: opts.installationState } : {}),
    ...(opts.installationCode ? { installationCode: opts.installationCode } : {}),
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...(opts.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
    defaultModel: configuredModel,
    models,
    cached: false,
    cacheSource: 'none',
    ...(opts.timedOut === true ? { timedOut: true } : {}),
    ...(hints ? { diagnosticHints: hints } : {}),
    latencyMs,
    ...(note ? { note } : {}),
  };
}

export function mergePassiveDefaultIntoLiveModels(
  liveModels: CliModelCatalogOption[],
  explicitDefault: string | null,
  passiveConfiguredModel: string | null,
): { models: CliModelCatalogOption[]; defaultModel: string | null } {
  const existingDefault = explicitDefault ?? liveModels.find((m) => m.isDefault)?.id ?? null;
  if (existingDefault) {
    const models = liveModels.map((m) =>
      m.id.toLowerCase() === existingDefault.toLowerCase() ? { ...m, isDefault: true } : m,
    );
    return { models, defaultModel: existingDefault };
  }
  if (!passiveConfiguredModel) {
    return { models: liveModels, defaultModel: null };
  }
  const idx = liveModels.findIndex((m) => m.id.toLowerCase() === passiveConfiguredModel.toLowerCase());
  if (idx >= 0) {
    const models = liveModels.map((m, i) => (i === idx ? { ...m, isDefault: true } : m));
    return { models, defaultModel: liveModels[idx]!.id };
  }
  return {
    models: [
      { id: passiveConfiguredModel, isDefault: true, source: 'local_config' },
      ...liveModels,
    ],
    defaultModel: passiveConfiguredModel,
  };
}

export async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<{ timedOut: false; value: T } | { timedOut: true; aborted?: boolean }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onParentAbort: (() => void) | null = null;
  if (parentSignal?.aborted) {
    controller.abort();
    return { timedOut: true, aborted: true };
  }
  try {
    return await Promise.race([
      work(controller.signal).then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true; aborted?: boolean }>((resolve) => {
        if (parentSignal) {
          onParentAbort = () => {
            controller.abort();
            resolve({ timedOut: true, aborted: true });
          };
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

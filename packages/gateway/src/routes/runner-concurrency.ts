import {
  onboardingDefaultLimit, parseCanonicalCliDriverName, RUNNER_MAX_CONCURRENCY_MAX, RUNNER_MAX_CONCURRENCY_MIN,
  type PolicyStore,
} from '../../../platform/src/index.ts';
import { isLocalModelId } from '@leaf/platform/provider-descriptors';
import { normalizeCliCatalogId } from '../../../node/src/index.ts';
import { makeHttpError } from './context.ts';

type Settings = Record<string, unknown>;

export function validMaxConcurrent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= RUNNER_MAX_CONCURRENCY_MIN && value <= RUNNER_MAX_CONCURRENCY_MAX;
}

export function validCliLimits(value: unknown): value is Record<string, number> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([id, limit]) => normalizeCliCatalogId(id) === id && validMaxConcurrent(limit));
}

export function validCliLimitsPatch(value: unknown): value is Record<string, number | null> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([id, limit]) => normalizeCliCatalogId(id) === id && (limit === null || validMaxConcurrent(limit)));
}

export function mergeCliMaxConcurrent(
  patch: Settings,
  previous: Settings,
  replace = false,
): void {
  if (!Object.hasOwn(patch, 'cliMaxConcurrent')) return;
  const raw = patch.cliMaxConcurrent;
  if (raw === undefined || raw === null || !validCliLimitsPatch(raw)) return;
  const imports = patch['desktop.imports'] as Settings | undefined;
  const entries = Object.entries(raw);
  // Preserve explicit empty `{}` clear, full `replace`, and `desktop.imports.codingCliIds` rebuilds.
  const base: Record<string, number> =
    replace || entries.length === 0 || Array.isArray(imports?.codingCliIds)
      ? {}
      : (validCliLimits(previous.cliMaxConcurrent) ? { ...previous.cliMaxConcurrent } : {});
  for (const [id, limit] of entries) {
    if (limit === null) delete base[id];
    else base[id] = limit;
  }
  patch.cliMaxConcurrent = base;
}

// Legacy single-engine onboarding. A plan hint from onboarding
// is transient. Never query a provider or infer subscriptions from model names.
export function defaultMaxConcurrent(settings: Settings, plan?: unknown): number {
  const runtime = settings.rootRuntime ?? settings['runtime.root'] ?? settings.projectRuntime ?? settings.runtimeMode;
  const cli = typeof runtime === 'string' ? parseCanonicalCliDriverName(runtime) : null;
  return onboardingDefaultLimit(cli ? { plan, cliId: cli } : {
    apiBaseUrl: settings.providerBaseUrl,
    localModel: isLocalModelId(settings.providerKind),
  });
}

export function initialMaxConcurrent(
  settings: Settings, previous: Settings, policyLimit?: number, plan?: unknown,
): number | undefined {
  if (policyLimit !== undefined) return;
  if (validMaxConcurrent(previous.maxConcurrent)) return previous.maxConcurrent;
  if (previous.onboardingCompleted === true) return;
  return cliTotal(settings.cliMaxConcurrent) ?? defaultMaxConcurrent(settings, plan);
}

function cliTotal(limits: unknown): number | undefined {
  if (!validCliLimits(limits)) return;
  const sum = Object.values(limits).reduce((a, b) => a + b, 0);
  return sum ? Math.min(RUNNER_MAX_CONCURRENCY_MAX, sum) : undefined;
}

export function applyConcurrencySettings(
  patch: Settings, previous: Settings, store?: PolicyStore, plan?: unknown,
): void {
  // Both desktop bridges send just the sanitized selection when adding tools.
  // Rebuild the active map in the same write, retaining caps for continuing tools.
  const imports = patch['desktop.imports'] as Settings | undefined;
  const ids = imports?.codingCliIds;
  if (!Array.isArray(ids) && !Object.hasOwn(patch, 'cliMaxConcurrent') && patch.onboardingCompleted !== true) return;
  const saved = validCliLimits(previous.cliMaxConcurrent) ? previous.cliMaxConcurrent : {};
  const submitted = validCliLimits(patch.cliMaxConcurrent) ? patch.cliMaxConcurrent : undefined;
  if (Array.isArray(ids) && (!Object.hasOwn(patch, 'cliMaxConcurrent') || submitted)) {
    const primary = imports?.primaryCodingCliId ?? ids[0];
    patch.cliMaxConcurrent = Object.fromEntries(ids.map(id => [
      id, submitted?.[id] ?? saved[id] ?? onboardingDefaultLimit({ cliId: id, plan: id === primary ? plan : undefined }),
    ]));
  }

  if (Object.hasOwn(patch, 'maxConcurrent')) return;
  const total = cliTotal(patch.cliMaxConcurrent);
  if (total === undefined && patch.onboardingCompleted !== true) return;
  const policyLimit = store?.getSnapshot({ force: true }).policy.runnerMaxConcurrency;
  if (total !== undefined) {
    // An independently edited policy wins. Without a fresh selection, also
    // preserve an explicit global override of the last allocation.
    if (policyLimit !== undefined && policyLimit !== previous.maxConcurrent) return;
    const oldTotal = cliTotal(saved);
    if (!Array.isArray(ids) && oldTotal !== undefined && validMaxConcurrent(previous.maxConcurrent)
        && previous.maxConcurrent !== oldTotal) return;
    patch.maxConcurrent = total;
    return;
  }
  const merged = { ...previous, ...patch };
  const oldTotal = cliTotal(saved);
  if (
    Array.isArray(ids) &&
    ids.length === 0 &&
    oldTotal !== undefined &&
    previous.maxConcurrent === oldTotal &&
    (policyLimit === undefined || policyLimit === previous.maxConcurrent)
  ) {
    // Switching away from CLI-allocated concurrency to a non-CLI engine (e.g. Ollama or Custom API)
    // without an explicit maxConcurrent must recompute the new engine's default instead of keeping the old CLI total.
    patch.maxConcurrent = defaultMaxConcurrent(merged, plan);
    return;
  }
  const limit = initialMaxConcurrent(merged, previous, policyLimit, plan);
  if (limit !== undefined) patch.maxConcurrent = limit;
}

export function onboardingConcurrency(body: Settings): Settings {
  const patch: Settings = {};
  if (Object.hasOwn(body, 'cliMaxConcurrent')) {
    if (!validCliLimits(body.cliMaxConcurrent)) {
      throw makeHttpError(400, 'BAD_REQUEST', 'cliMaxConcurrent requires CLI IDs and integer limits from 1 to 64');
    }
    patch.cliMaxConcurrent = body.cliMaxConcurrent;
  }
  if (!Object.hasOwn(body, 'maxConcurrent')) return patch;
  if (!validMaxConcurrent(body.maxConcurrent)) {
    throw makeHttpError(400, 'BAD_REQUEST', 'maxConcurrent must be an integer from 1 to 64');
  }
  return { ...patch, maxConcurrent: body.maxConcurrent };
}

// Older gateways saved an explicit setting without publishing it to the runner.
export function restoreSavedConcurrency(store: PolicyStore | undefined, value: unknown): void {
  if (!store || !validMaxConcurrent(value)) return;
  const snapshot = store.getSnapshot({ force: true });
  if (snapshot.stale || snapshot.policy.runnerMaxConcurrency !== undefined) return;
  try {
    store.update({ runnerMaxConcurrency: value }, { actorId: 'settings', expectedRevision: snapshot.revision });
  } catch {
    // A read-only policy or concurrent edit must not block gateway startup.
    console.warn('[gateway] Could not apply saved maxConcurrent to runner policy');
  }
}

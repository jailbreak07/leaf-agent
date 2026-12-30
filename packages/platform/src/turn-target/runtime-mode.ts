// Runtime mode normalization, test driver override parsing, and settings.json / desktop
// root CLI model inference.

import { listCliDescriptors } from '../provider-descriptors.ts';
import {
  RELEASE_CANARY_ACTOR_ID,
  asObj,
  canonicalCliModelPrefix,
  inferHarnessCli,
  isCanonicalCliFamily,
  nonEmpty,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  type CanonicalCliFamily,
  type TurnRuntimeMode,
} from './model-specs.ts';

const VALID_TURN_RUNTIME_MODES = new Set<string>([
  'api',
  ...listCliDescriptors('family').flatMap(row => row.aliasesByInput.turnRuntime),
  'harness',
]);

export interface ParsedTestForceDriver {
  readonly kind: 'mock' | 'api' | 'cli' | 'harness';
  readonly apiProviderHint?: string;
  readonly cli?: CanonicalCliFamily;
  readonly driverId?: string;
}

export function normalizeTurnRuntimeMode(raw: unknown): TurnRuntimeMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return VALID_TURN_RUNTIME_MODES.has(v) ? (v as TurnRuntimeMode) : undefined;
}

/**
 * Parses `LEAF_TEST_FORCE_DRIVER` (the sole canonical test override env knob):
 * - `'mock'` -> in-process mock
 * - `'api'` or `'api:<vendor>'` -> HTTP API (optional vendor hint, e.g. `'api:custom'`)
 * - `'agy'`/`'agy-cli'`/`'oar-agy'`/`'codex'`/`'codex-cli'`/`'claude'`/`'claude-cli'`/`'opencode'` -> native CLI
 * - `'harness'` -> generic native harness
 */
export function parseTestForceDriver(raw: string | null | undefined): ParsedTestForceDriver | null {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower === 'mock-driver' || lower === 'in-process') {
    return { kind: 'mock', driverId: 'mock' };
  }
  if (lower === 'api') {
    return { kind: 'api' };
  }
  if (lower.startsWith('api:')) {
    const vendor = lower.slice('api:'.length).trim();
    return { kind: 'api', ...(vendor ? { apiProviderHint: vendor } : {}) };
  }
  if (lower === 'harness') {
    return { kind: 'harness' };
  }
  const parsed = parseCliPrefixFromModel(lower);
  if (parsed) {
    return {
      kind: 'cli',
      cli: parsed.cli,
      ...(parsed.preferredDriverId ? { driverId: parsed.preferredDriverId } : {}),
    };
  }
  const driverCli = parseCanonicalCliDriverName(lower);
  if (isCanonicalCliFamily(driverCli)) {
    return { kind: 'cli', cli: driverCli, driverId: lower };
  }
  return null;
}

/**
 * Resolves a role/actor runtime mode solely from `settings.json` (zero legacy env knobs).
 */
export function resolveSettingsRuntimeMode(
  actor: { readonly id: string; readonly kind: string },
  settings: Record<string, unknown> | null | undefined,
): TurnRuntimeMode | undefined {
  if (!settings) return undefined;
  const actorRuntimes = asObj(settings.actorRuntimes);
  const actorOverride =
    normalizeTurnRuntimeMode(settings[`runtimeMode::${actor.id}`]) ??
    normalizeTurnRuntimeMode(settings[`runtime.${actor.id}`]) ??
    normalizeTurnRuntimeMode(actorRuntimes?.[actor.id]);
  if (actorOverride) return actorOverride;

  if (actor.kind === 'project') {
    return (
      normalizeTurnRuntimeMode(settings.projectRuntime) ??
      normalizeTurnRuntimeMode(settings['runtime.project']) ??
      normalizeTurnRuntimeMode(settings.runtimeMode)
    );
  }
  if (actor.kind === 'root' || actor.id === RELEASE_CANARY_ACTOR_ID) {
    return (
      normalizeTurnRuntimeMode(settings.rootRuntime) ??
      normalizeTurnRuntimeMode(settings['runtime.root']) ??
      normalizeTurnRuntimeMode(settings.runtimeMode)
    );
  }
  return undefined;
}

export function hasDesktopRuntimeSettings(settings: Record<string, unknown>): boolean {
  return Boolean(settings.onboardingCompleted || settings['desktop.imports'] ||
    settings.activeProviderKind === 'local_cli' || settings.providerKind === 'local_cli');
}

/** Older desktop saves and newly created roots may have no actor model yet. */
export function desktopRootCliModel(
  actor: { readonly id: string; readonly kind: string } | null | undefined,
  settings: Record<string, unknown> | null | undefined,
): string | undefined {
  if (actor?.kind !== 'root' || !settings || !hasDesktopRuntimeSettings(settings)) return;
  const mode = resolveSettingsRuntimeMode(actor, settings);
  const model = nonEmpty(settings['model.root']);
  if (mode === 'harness' && model && parseCliPrefixFromModel(model)) return model;
  const cli = mode === 'harness' ? inferHarnessCli(model) : parseCanonicalCliDriverName(mode);
  if (!isCanonicalCliFamily(cli)) return;
  const prefix = parseCliPrefixFromModel(model);
  const name = prefix ? (prefix.cli === cli ? prefix.strippedModel : undefined) : model;
  return canonicalCliModelPrefix(cli) + '/' + (name || 'default');
}

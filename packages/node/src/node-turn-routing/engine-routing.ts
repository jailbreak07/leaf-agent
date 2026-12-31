// Actor model/engine routing plan resolution, provider circuit-breaker matching,
// and channel-scoped halted-engine checks.

import {
  actorEngineCandidates,
  normalizeEngineId,
  normalizeProviderCircuitKey,
  resolveActorProviderCircuitKey,
} from '../../../kernel/src/scheduler/engine-health/normalization.ts';
import {
  parseCliPrefixFromModel,
  resolveModelFromPolicyAndEnv,
  resolveTurnExecutionPlan,
  validateDelegateModelSyntax,
  type LeafRuntimePolicy,
} from '../../../platform/src/index.ts';
import {
  AGY_FAMILY_SET,
  CLI_FAMILY_ALIASES,
  DEFAULT_FALLBACK_CANDIDATES,
  type ResolvedActorRoutingPlan,
  type RunnableActorCandidate,
} from './contracts.ts';

/** Derive ordered candidate `agentType` preferences via `@leaf/platform` SSoT (`parseCliPrefixFromModel`). */
export function resolveCandidateAgentTypes(
  rawModel: string | null | undefined, defaultModel?: string | null,
  policy?: LeafRuntimePolicy | null, env: NodeJS.ProcessEnv = process.env,
): { readonly candidates: readonly string[]; readonly explicit: boolean } {
  const resolved = policy
    ? resolveModelFromPolicyAndEnv(rawModel, policy, env, defaultModel?.trim() || '')
    : (rawModel?.trim() || defaultModel?.trim() || '').trim();
  if (!resolved) return { candidates: DEFAULT_FALLBACK_CANDIDATES, explicit: false };
  const delegate = validateDelegateModelSyntax(resolved);
  if (delegate?.ok) {
    const key = delegate.canonicalCli ?? delegate.engine;
    return { candidates: [...new Set([delegate.engine, ...(CLI_FAMILY_ALIASES[key] ?? [key]), 'default'])], explicit: true };
  }
  const cliPrefix = parseCliPrefixFromModel(resolved);
  if (cliPrefix) {
    const aliases = CLI_FAMILY_ALIASES[cliPrefix.matchedPrefix] ?? CLI_FAMILY_ALIASES[cliPrefix.cli] ?? [cliPrefix.cli];
    return { candidates: [...new Set([cliPrefix.matchedPrefix, cliPrefix.cli, ...aliases, 'default'])], explicit: true };
  }
  return { candidates: DEFAULT_FALLBACK_CANDIDATES, explicit: false };
}

type EngineTransportChannel = 'cli' | 'api' | 'other';

function engineTransportChannel(raw: string): EngineTransportChannel {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 'other';
  if (trimmed.startsWith('pool:') || trimmed.startsWith('cli:')) return 'cli';
  if (trimmed.startsWith('api:')) return 'api';
  const canonical = normalizeProviderCircuitKey(trimmed);
  if (trimmed.startsWith('delegate:')) {
    return canonical.startsWith('api:') ? 'api' : 'cli';
  }
  if (canonical.startsWith('pool:')) return 'cli';
  if (canonical.startsWith('api:')) return 'api';
  return 'other';
}

/** Mirror `HostTurnExecutor` SSoT: `policy.modelMap`/`defaultModel` -> `resolveTurnExecutionPlan` -> CLI family + engine keys. */
export function resolveActorRoutingPlan(
  candidate: RunnableActorCandidate,
  opts: { policy?: LeafRuntimePolicy | null; settings?: Record<string, unknown> | null; env?: NodeJS.ProcessEnv } = {},
): ResolvedActorRoutingPlan {
  const env = opts.env ?? process.env;
  const policy = opts.policy ?? null;
  const executionPlan = resolveTurnExecutionPlan({
    actor: { id: candidate.actorId, kind: candidate.kind, model: candidate.model ?? null },
    resolvedModel: resolveModelFromPolicyAndEnv(candidate.model, policy, env), policy, settings: opts.settings ?? null, env,
  });
  const effectiveModel = executionPlan.modelRaw;

  let candidates: readonly string[];
  let explicit: boolean;
  let familySet: ReadonlySet<string>;
  if (executionPlan.transport === 'native-cli' || executionPlan.transport === 'delegate-cli') {
    const rawCli = (executionPlan.rawCli ?? '').trim().toLowerCase();
    const parsed = parseCliPrefixFromModel(effectiveModel);
    const aliases = CLI_FAMILY_ALIASES[parsed?.matchedPrefix ?? rawCli] ?? CLI_FAMILY_ALIASES[rawCli] ?? (rawCli ? [rawCli] : []);
    const family = [...new Set([parsed?.matchedPrefix, rawCli, ...aliases].filter((v): v is string => Boolean(v)))];
    familySet = new Set(family);
    candidates = [...new Set([...family, 'default'])];
    explicit = true;
  } else {
    familySet = AGY_FAMILY_SET;
    candidates = DEFAULT_FALLBACK_CANDIDATES;
    explicit = false;
  }

  const defaultModel = policy?.defaultModel?.trim() || env.LEAF_DEFAULT_MODEL?.trim() || null;
  const providerKey = resolveActorProviderCircuitKey(
    { id: candidate.actorId, kind: candidate.kind, model: candidate.model ?? null },
    { resolvedModel: effectiveModel, defaultModel, policy, settings: opts.settings ?? null, env },
  );
  const planChannel: EngineTransportChannel =
    executionPlan.transport === 'native-cli' || executionPlan.transport === 'delegate-cli'
      ? 'cli'
      : executionPlan.transport === 'http-api'
        ? 'api'
        : engineTransportChannel(providerKey);
  const engineSet = new Set<string>();
  const addEngineCandidate = (raw: string | null | undefined): void => {
    if (!raw) return;
    const clean = raw.trim().toLowerCase();
    if (!clean) return;
    const candChannel = engineTransportChannel(clean);
    if (
      (planChannel === 'cli' && candChannel === 'api') ||
      (planChannel === 'api' && candChannel === 'cli')
    ) {
      return;
    }
    engineSet.add(clean);
  };
  for (const cand of actorEngineCandidates(providerKey, null)) {
    addEngineCandidate(cand);
  }
  addEngineCandidate(providerKey);
  if (executionPlan.engine) {
    addEngineCandidate(normalizeEngineId(executionPlan.engine));
    addEngineCandidate(executionPlan.engine);
  }
  if (executionPlan.rawCli && executionPlan.rawCli !== 'mock') {
    const cli = executionPlan.rawCli.trim().toLowerCase();
    addEngineCandidate(cli);
    addEngineCandidate(`pool:${cli}`);
    addEngineCandidate(`delegate:${cli}`);
    addEngineCandidate(`cli:${cli}`);
  }
  return { effectiveModel, executionPlan, candidates, explicit, familySet, engineCandidates: [...engineSet], providerKey };
}

export function isActorProviderCircuitOpen(
  providerKey: string,
  openProviderCircuits: readonly string[] | undefined,
): boolean {
  if (!openProviderCircuits || openProviderCircuits.length === 0) return false;
  const targetChannel = engineTransportChannel(providerKey);
  const normalizedTarget = normalizeProviderCircuitKey(providerKey);
  for (const raw of openProviderCircuits) {
    const rawChannel = engineTransportChannel(raw);
    if (
      (targetChannel === 'cli' && rawChannel === 'api') ||
      (targetChannel === 'api' && rawChannel === 'cli')
    ) {
      continue;
    }
    if (normalizeProviderCircuitKey(raw) === normalizedTarget) return true;
  }
  return false;
}

export function isActorEngineHalted(
  engineCandidatesOrPlan: readonly string[] | Pick<ResolvedActorRoutingPlan, 'engineCandidates'>,
  haltedEngines: readonly string[] | undefined,
): boolean {
  const engineCandidates =
    'engineCandidates' in engineCandidatesOrPlan
      ? engineCandidatesOrPlan.engineCandidates
      : engineCandidatesOrPlan;
  if (!haltedEngines || haltedEngines.length === 0 || engineCandidates.length === 0) return false;
  const haltedByChannel: Record<EngineTransportChannel, Set<string>> = {
    cli: new Set<string>(),
    api: new Set<string>(),
    other: new Set<string>(),
  };
  for (const raw of haltedEngines) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    const channel = engineTransportChannel(trimmed);
    const bucket = haltedByChannel[channel];
    bucket.add(trimmed);
    const norm = normalizeEngineId(trimmed);
    if (norm && engineTransportChannel(norm) === channel) {
      bucket.add(norm);
    }
    const canonical = normalizeProviderCircuitKey(trimmed);
    if (canonical && canonical !== 'default' && engineTransportChannel(canonical) === channel) {
      bucket.add(canonical);
    }
  }
  return engineCandidates.some((c) => {
    const trimmed = c.trim().toLowerCase();
    if (!trimmed) return false;
    const channel = engineTransportChannel(trimmed);
    const matchesBucket = (bucket: ReadonlySet<string>): boolean => {
      if (bucket.size === 0) return false;
      if (bucket.has(trimmed)) return true;
      const norm = normalizeEngineId(trimmed);
      if (norm && engineTransportChannel(norm) === channel && bucket.has(norm)) return true;
      const canonical = normalizeProviderCircuitKey(trimmed);
      return (
        Boolean(canonical) &&
        canonical !== 'default' &&
        engineTransportChannel(canonical) === channel &&
        bucket.has(canonical)
      );
    };
    if (channel === 'cli') {
      return matchesBucket(haltedByChannel.cli) || matchesBucket(haltedByChannel.other);
    }
    if (channel === 'api') {
      return matchesBucket(haltedByChannel.api) || matchesBucket(haltedByChannel.other);
    }
    return (
      matchesBucket(haltedByChannel.other) ||
      matchesBucket(haltedByChannel.cli) ||
      matchesBucket(haltedByChannel.api)
    );
  });
}

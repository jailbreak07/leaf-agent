import {
  DEFAULT_CANONICAL_ENGINE_KEY,
  normalizeCanonicalEngineKey,
  canonicalCliEngineAliases,
  isCanonicalCliFamily,
  resolveActorCanonicalEngineKey,
  type ResolveActorCanonicalEngineKeyOptions,
} from "../../../../platform/src/index.ts";
export function normalizeEngineId(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  for (const prefix of ["pool:", "delegate:", "cli:", "api:"]) {
    if (trimmed.startsWith(prefix)) {
      const provider = trimmed
        .slice(prefix.length)
        .trim()
        .split("/")[0]
        ?.trim();
      return provider ? `${prefix}${provider}` : null;
    }
  }
  return trimmed;
}
export function resolveActorEngine(
  model: string | null | undefined,
): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith("pool:")) {
    const provider = trimmed.slice("pool:".length).trim().split("/")[0]?.trim();
    return provider ? `pool:${provider}` : null;
  }
  if (trimmed.startsWith("delegate:")) {
    const canonicalDelegate = normalizeCanonicalEngineKey(trimmed);
    return canonicalDelegate?.startsWith("api:")
      ? canonicalDelegate
      : normalizeEngineId(trimmed);
  }
  if (trimmed.startsWith("cli:"))
    return normalizeCanonicalEngineKey(trimmed) ?? normalizeEngineId(trimmed);
  if (trimmed.startsWith("api:")) return normalizeEngineId(trimmed);
  const canonicalEngine = normalizeCanonicalEngineKey(trimmed);
  if (canonicalEngine?.startsWith("pool:")) return canonicalEngine;
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const provider = trimmed.slice(0, slashIdx).trim();
    return provider ? `api:${provider}` : null;
  }
  return trimmed;
}
export function actorEngineCandidates(
  model: string | null | undefined,
  defaultModel: string | null | undefined = process.env.LEAF_DEFAULT_MODEL,
): string[] {
  const effective =
    typeof model === "string" && model.trim().length > 0
      ? model.trim().toLowerCase()
      : typeof defaultModel === "string" && defaultModel.trim().length > 0
        ? defaultModel.trim().toLowerCase()
        : "";
  if (!effective) return [];
  const out = new Set<string>();
  const canonicalEngine = normalizeCanonicalEngineKey(effective);
  const isCliChannel = Boolean(canonicalEngine?.startsWith("pool:"));
  const isApiChannel = Boolean(canonicalEngine?.startsWith("api:"));
  const addCandidate = (cand: string | null | undefined): void => {
    if (!cand) return;
    const clean = cand.trim().toLowerCase();
    if (!clean) return;
    if (isCliChannel) {
      if (clean.startsWith("api:")) return;
      const canon = normalizeCanonicalEngineKey(clean);
      if (canon?.startsWith("api:")) return;
    } else if (isApiChannel) {
      if (clean.startsWith("pool:") || clean.startsWith("cli:")) return;
      const canon = normalizeCanonicalEngineKey(clean);
      if (canon?.startsWith("pool:")) return;
    }
    out.add(clean);
  };
  addCandidate(resolveActorEngine(effective));
  addCandidate(canonicalEngine);
  if (!effective.startsWith("delegate:")) {
    addCandidate(effective);
    const slashIdx = effective.indexOf("/");
    if (slashIdx > 0) {
      const provider = effective.slice(0, slashIdx).trim();
      if (provider) addCandidate(provider);
    }
  }
  if (isCliChannel && canonicalEngine) {
    const family = canonicalEngine.slice("pool:".length);
    if (family) {
      addCandidate(`pool:${family}`);
      addCandidate(`delegate:${family}`);
      addCandidate(`cli:${family}`);
      const aliases = isCanonicalCliFamily(family)
        ? canonicalCliEngineAliases(family)
        : [family, `${family}-cli`, `oar-${family}`];
      for (const alias of aliases) addCandidate(alias);
    }
  } else if (isApiChannel && canonicalEngine) {
    const provider = canonicalEngine.slice("api:".length);
    if (provider) {
      addCandidate(`api:${provider}`);
      addCandidate(provider);
      if (provider === "gemini") {
        addCandidate("api:google");
        addCandidate("api:aistudio");
        addCandidate("google");
        addCandidate("aistudio");
      }
    }
  }
  return [...out];
}
export const DEFAULT_PROVIDER_CIRCUIT_KEY = DEFAULT_CANONICAL_ENGINE_KEY;
export function normalizeProviderCircuitKey(
  raw: string | null | undefined,
): string {
  return normalizeCanonicalEngineKey(raw) ?? DEFAULT_PROVIDER_CIRCUIT_KEY;
}
export function resolveProviderCircuitKey(
  model: string | null | undefined,
  defaultModel: string | null | undefined = process.env.LEAF_DEFAULT_MODEL,
): string {
  const effective =
    typeof model === "string" && model.trim().length > 0
      ? model.trim()
      : typeof defaultModel === "string" && defaultModel.trim().length > 0
        ? defaultModel.trim()
        : "";
  return normalizeProviderCircuitKey(effective);
}
export function resolveActorProviderCircuitKey(
  actor: { id: string; kind: string; model?: string | null },
  opts: ResolveActorCanonicalEngineKeyOptions = {},
): string {
  return resolveActorCanonicalEngineKey(actor, opts);
}

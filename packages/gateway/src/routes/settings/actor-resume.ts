import { parseCanonicalCliDriverName, parseCliPrefixFromModel } from '../../../../platform/src/index.ts';
import { queryHeldOrActiveActorRows, type WireActor } from '../../../../store/src/index.ts';
import { readEffectiveSettings, type RouteContext } from '../context.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { invalidateSyncReadDomains } from '../sync-and-sse.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../sync-vnext-mappers.ts';
import { queryActiveRootActors } from './actor-sync.ts';
import { RUNTIME_SETTING_KEYS, decodeScopedSettingKey, readSettingStr } from './keys.ts';

const AUTO_UNHOLD_REASON_RE =
  /\b(?:circuit_breaker|model_not_configured|auth_required|cli_auth_required|delegate_auth_required|auth_error|auth_expired|unauthenticated|unauthorized|cli_not_authorized|cli_not_found|model_404|model_unavailable|fatal_4xx|circuit_open|turn_failed|turn_failed_exhausted|inference_failed|provider_circuit_open|account_fatal|runtime_unavailable|unsupported_option|invalid_config_option)\b/i;

export function isAutoUnholdEligibleHeldActor(actor: {
  status?: string | null;
  hold_reason?: string | null;
  status_line?: string | null;
} | null | undefined): boolean {
  if (!actor || typeof actor.status !== 'string' || actor.status.trim().toLowerCase() !== 'held') return false;
  const holdReason = typeof actor.hold_reason === 'string' ? actor.hold_reason.trim().toLowerCase() : '';
  if (holdReason === 'user' || holdReason === 'recovery_gate') return false;
  if (holdReason === 'circuit_breaker' || AUTO_UNHOLD_REASON_RE.test(holdReason)) return true;
  const statusLine = typeof actor.status_line === 'string' ? actor.status_line.trim() : '';
  if (statusLine && AUTO_UNHOLD_REASON_RE.test(statusLine)) return true;
  return false;
}

function queryHeldActors(store: RouteContext['store'], includeIdle = false): WireActor[] {
  const cols = typeof store.resolveActorSelectCols === 'function' ? store.resolveActorSelectCols() : '*';
  const rows = queryHeldOrActiveActorRows<WireActor>(store.db, includeIdle, cols);
  if (rows) {
    return rows.filter((a) => a && a.id && a.id !== RELEASE_CANARY_ACTOR_ID);
  }
  try {
    return (store.listAgents?.(
      includeIdle
        ? { excludeStatuses: ['closed', 'exited', 'killed'], limit: 500 }
        : { status: 'held', limit: 500 },
    )?.agents ?? []).filter(
      (a) => a && a.id && a.id !== RELEASE_CANARY_ACTOR_ID,
    );
  } catch {
    return [];
  }
}

function extractCanonicalCliFromModel(rawModel: string | null | undefined): string | null {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim().replace(/^delegate:/i, '').trim();
  if (!trimmed) return null;
  const parsed = parseCliPrefixFromModel(trimmed);
  if (parsed?.cli) return parsed.cli;
  return parseCanonicalCliDriverName(trimmed.toLowerCase()) ?? null;
}

function extractCanonicalCliFromHoldText(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const patterns = [
    /\b(?:delegate_auth_required|auth_required|cli_auth_required|cli_not_authorized)[:\s]+([a-z0-9._-]+)/i,
    /\b([a-z0-9_-]+)_cli_auth_required\b/i,
    /\bCLI\s+['"`]([a-z0-9._-]+)['"`]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    const token = m?.[1]?.trim().toLowerCase();
    if (!token) continue;
    const cli = parseCanonicalCliDriverName(token);
    if (cli) return cli;
  }
  return null;
}

function matchesReauthenticatedCli(ctx: RouteContext, actor: WireActor, targetCli: string): boolean {
  const canonicalTarget = parseCanonicalCliDriverName(targetCli.trim().toLowerCase()) ?? targetCli.trim().toLowerCase();
  if (!canonicalTarget) return false;
  const holdCli =
    extractCanonicalCliFromHoldText(actor.hold_reason) ?? extractCanonicalCliFromHoldText(actor.status_line);
  if (holdCli) return holdCli === canonicalTarget;

  const modelCli = extractCanonicalCliFromModel(actor.model);
  if (modelCli) return modelCli === canonicalTarget;

  if (actor.kind === 'root') {
    const mergedSettings = readEffectiveSettings(ctx);
    const configuredRoot =
      readSettingStr(mergedSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      readSettingStr(mergedSettings, 'model.root', 'defaultModel');
    const configuredCli = extractCanonicalCliFromModel(configuredRoot);
    if (configuredCli) return configuredCli === canonicalTarget;
    return true;
  }
  return false;
}

export function collectEngineSettingsAutoUnholdScope(
  patch: Record<string, unknown>,
  opts: { replace: boolean; hasStagedProviderKey: boolean },
): { includeRoot: boolean; targetedActorIds: string[] } {
  const targetedActorIds = new Set<string>();
  let includeRoot = opts.replace || opts.hasStagedProviderKey;

  for (const storageKey of Object.keys(patch)) {
    const { key, scope } = decodeScopedSettingKey(storageKey);
    const trimmed = key.trim();
    if (scope) {
      if (trimmed === 'runtimeMode' || trimmed === 'runtime' || trimmed === 'model' || trimmed === 'engine') {
        targetedActorIds.add(scope);
      }
      continue;
    }
    if (trimmed === 'actorRuntimes') {
      const map = patch[storageKey];
      if (map && typeof map === 'object' && !Array.isArray(map)) {
        for (const actorId of Object.keys(map as Record<string, unknown>)) {
          if (actorId.trim()) targetedActorIds.add(actorId.trim());
        }
      }
      continue;
    }
    if (trimmed.startsWith('runtime.') && trimmed !== 'runtime.root' && trimmed !== 'runtime.project') {
      const actorId = trimmed.slice('runtime.'.length).trim();
      if (actorId) targetedActorIds.add(actorId);
      continue;
    }
    if (
      RUNTIME_SETTING_KEYS.has(trimmed) ||
      trimmed === 'model' ||
      trimmed.startsWith('model.') ||
      trimmed === 'defaultModel' ||
      trimmed === 'clearDefaultModel' ||
      trimmed === 'worker' ||
      trimmed === 'engine' ||
      trimmed.startsWith('engine.') ||
      trimmed === 'activeProviderKind' ||
      trimmed === 'defaultProvider' ||
      trimmed === 'providerKind' ||
      trimmed === 'providerBaseUrl' ||
      trimmed === 'provider' ||
      trimmed.startsWith('provider.') ||
      trimmed === 'desktop.imports'
    ) {
      includeRoot = true;
    }
  }

  return { includeRoot, targetedActorIds: [...targetedActorIds] };
}

export async function autoResumeHeldActorsBestEffort(
  ctx: RouteContext,
  opts: {
    readonly trigger: 'settings_save' | 'slot_reauth' | 'slot_clear_auth';
    readonly actorIds?: readonly string[];
    readonly includeRoot?: boolean;
    readonly matchCli?: string | null;
    readonly resetCircuit?: boolean;
  },
): Promise<string[]> {
  if (typeof ctx.bridge?.resumeActor !== 'function') return [];

  const candidates = new Map<string, WireActor>();
  const addCandidate = (actor: WireActor | null | undefined) => {
    if (!actor || !actor.id || actor.id === RELEASE_CANARY_ACTOR_ID) return;
    const status = typeof actor.status === 'string' ? actor.status.trim().toLowerCase() : '';
    const resetIdleCircuit = opts.resetCircuit !== false && (status === 'idle' || status === 'running');
    if (!isAutoUnholdEligibleHeldActor(actor) && !resetIdleCircuit) return;
    candidates.set(actor.id, actor);
  };

  if (opts.matchCli) {
    for (const actor of queryHeldActors(ctx.store, true)) {
      if (matchesReauthenticatedCli(ctx, actor, opts.matchCli)) {
        addCandidate(actor);
      }
    }
  } else {
    if (opts.includeRoot) {
      for (const rootActor of queryActiveRootActors(ctx.store)) {
        addCandidate(rootActor);
      }
    }
    if (opts.actorIds) {
      for (const id of opts.actorIds) {
        if (!id) continue;
        try {
          addCandidate(ctx.store.getAgent?.(id) ?? null);
        } catch {
          // Ignore mock store lookup errors
        }
      }
    }
  }

  if (candidates.size === 0) return [];

  const resumedIds: string[] = [];
  for (const actor of candidates.values()) {
    try {
      const res = await ctx.bridge.resumeActor(actor.id, {
        resetCircuit: opts.resetCircuit ?? true,
      });
      if (res && (res.status === 'idle' || res.status === 'running')) {
        resumedIds.push(res.actorId ?? actor.id);
      }
    } catch (err: unknown) {
      try {
        process.stderr.write(
          `${JSON.stringify({
            event: 'gateway.actor.auto_resume_failed',
            trigger: opts.trigger,
            actorId: actor.id,
            ...(opts.matchCli ? { cli: opts.matchCli } : {}),
            error: err instanceof Error ? err.message : String(err),
            ts: Date.now(),
          })}\n`,
        );
      } catch {
        // Ignore stderr logging failure
      }
    }
  }

  if (resumedIds.length > 0) {
    invalidateResponseCacheDomain(ctx.store, 'agents');
    invalidateResponseCacheDomain(ctx.store, 'monitor');
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
    invalidateSyncReadDomains(ctx.store);
  }
  return resumedIds;
}

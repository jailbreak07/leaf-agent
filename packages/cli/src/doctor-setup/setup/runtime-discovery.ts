import type { CodingCliDiscovery, LocalModelEndpointDiscovery } from '../../../../node/src/index.ts';
import { localModels, type LocalModelId } from '../../../../platform/src/provider-descriptors.ts';
import {
  MAX_PROBE_TIMEOUT_MS,
  cliDispatchBlockReason,
  isCliVersionUnsupportedNote,
  pickPreferredApiProvider,
  scanLocalModels,
  type LeafSetupResult,
  type SetupApiProvider,
  type SetupRuntimeChoice,
} from '../shared.ts';
import { inspectReadiness } from '../diagnostics-readiness.ts';
import { collectAutoAuthorizedCliIds, scanSetupClis } from '../diagnostics-tools.ts';
import { inspectProviderCredentials } from '../providers.ts';
import { setupRecoveryGuidance } from '../setup-recovery.ts';
import type { SetupPreflightContext } from './preflight.ts';

export interface ResolvedSetupRuntime {
  readonly effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto'> | null;
  readonly autoCodingCliIds: string[];
  readonly round1AuthenticatedCliIds: ReadonlySet<CodingCliDiscovery['id']>;
  readonly detectedLocalModelBaseUrl: string | undefined;
  readonly detectedLocalModel: string | undefined;
  readonly detectedLocalModelProvider: LocalModelId | undefined;
  readonly autoDetectedApiProvider: SetupApiProvider | undefined;
}

function formatOpenAiCompatBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
}

export async function resolveSetupRuntime(
  preflight: SetupPreflightContext,
  warnings: string[],
): Promise<ResolvedSetupRuntime> {
  const {
    opts,
    env,
    platform,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    providerKeysPath,
    runtimeChoice,
    normalizedBaseUrl,
    previousSettings,
    previouslyBoundCli,
  } = preflight;

  let effectiveRuntime: Exclude<SetupRuntimeChoice, 'auto'> | null = null;
  let autoCodingCliIds: string[] = [];
  let round1AuthenticatedCliIds: ReadonlySet<CodingCliDiscovery['id']> = new Set();
  let detectedLocalModelBaseUrl: string | undefined;
  let detectedLocalModel: string | undefined;
  let detectedLocalModelProvider: LocalModelId | undefined;
  let autoDetectedApiProvider: SetupApiProvider | undefined;

  if (runtimeChoice !== 'auto') {
    effectiveRuntime = runtimeChoice;
  } else if (opts.apiKeyFromStdin || opts.apiKeyEnv || normalizedBaseUrl || opts.provider || opts.apiMode) {
    effectiveRuntime = 'api';
  } else {
    // Passive read-only CLI & local model discovery (never reads third-party OAuth tokens)
    const scannedClis = await scanSetupClis(opts, effectiveHomeDir, explicitDataDir ? dataDir : undefined);
    const foundSupported = scannedClis.filter((c) => c.found);
    const authenticatedClis = foundSupported.filter((c) => c.authStatus === 'authenticated');
    const unconfirmed = foundSupported.filter(
      (c) => c.authStatus === 'unknown' && !isCliVersionUnsupportedNote(c.detectionNote),
    );
    round1AuthenticatedCliIds = new Set(authenticatedClis.map((c) => c.id));
    // A timeout neither authorizes a new CLI nor revokes one the user already selected.
    const previousImports = previousSettings['desktop.imports'];
    const hasSelection =
      previousImports && typeof previousImports === 'object' && Object.hasOwn(previousImports, 'codingCliIds');
    const retained = unconfirmed.filter(
      (c) => c.id === previouslyBoundCli || (hasSelection && !cliDispatchBlockReason(previousSettings, c.id)),
    );

    if (authenticatedClis[0]) {
      effectiveRuntime = authenticatedClis[0].id;
      autoCodingCliIds = collectAutoAuthorizedCliIds(scannedClis, previousSettings, previouslyBoundCli);
    } else {
      const localModelTimeoutMs =
        opts.timeoutMs !== undefined
          ? Math.max(50, Math.min(opts.timeoutMs, MAX_PROBE_TIMEOUT_MS))
          : 350;
      const scannedLocalModels = await scanLocalModels({
        env,
        platform,
        skipLocalModels: Boolean(opts.skipLocalModels),
        localModelTimeoutMs,
        fetchFn: opts.fetchFn,
        now: opts.now,
      });
      const readyLocal = localModels
        .map((descriptor) =>
          scannedLocalModels.find((m) => m.provider === descriptor.id && m.reachable && m.models.length > 0),
        )
        .find((m): m is LocalModelEndpointDiscovery => m !== undefined);
      const existingCreds = inspectProviderCredentials(providerKeysPath, env, platform);
      // Local models share the custom provider. Even an unset apiKeyEnv reserves it.
      const custom = existingCreds.providers.find((p) => p.provider === 'custom');
      if (readyLocal && !custom) {
        effectiveRuntime = 'api';
        detectedLocalModelProvider = readyLocal.provider;
        detectedLocalModelBaseUrl = formatOpenAiCompatBaseUrl(readyLocal.baseUrl);
        detectedLocalModel = readyLocal.models[0];
      } else {
        for (const lm of scannedLocalModels) {
          if (lm.reachable && lm.models.length === 0) {
            warnings.push(
              lm.provider === 'ollama'
                ? 'Ollama server is running but has 0 models pulled; run `ollama pull llama3.2` to use it'
                : 'LM Studio server is running but has 0 models loaded; load a model in LM Studio to use it',
            );
          }
        }
        if (readyLocal && custom && !custom.configured) {
          warnings.push(
            'Kept the existing custom API. Restore its credentials or explicitly select a new --base-url.',
          );
        }
        const firstConfigured = pickPreferredApiProvider(
          existingCreds.providers.filter((p) => p.configured),
          env,
          existingCreds.fileData,
        );
        if (firstConfigured) {
          effectiveRuntime = 'api';
          autoDetectedApiProvider = firstConfigured.provider;
        } else if (foundSupported[0]) {
          const bound = retained.find((c) => c.id === previouslyBoundCli);
          const fallback = bound ?? retained[0] ?? unconfirmed[0] ?? foundSupported[0];
          effectiveRuntime = fallback.id;
          autoCodingCliIds = collectAutoAuthorizedCliIds(scannedClis, previousSettings, previouslyBoundCli);
        }
      }
    }
  }

  return {
    effectiveRuntime,
    autoCodingCliIds,
    round1AuthenticatedCliIds,
    detectedLocalModelBaseUrl,
    detectedLocalModel,
    detectedLocalModelProvider,
    autoDetectedApiProvider,
  };
}

export async function buildNoRuntimeSetupResult(
  preflight: SetupPreflightContext,
  filesWritten: string[],
  warnings: string[],
): Promise<LeafSetupResult> {
  const doctor = await inspectReadiness(preflight.doctorOpts);
  const guidance = setupRecoveryGuidance(doctor, {
    runtimeChoice: preflight.runtimeChoice,
    effectiveRuntime: null,
    provider: null,
    env: preflight.env,
    platform: preflight.platform,
  });
  return {
    schemaVersion: 1,
    ok: false,
    configured: false,
    selectedRuntime: null,
    rootRuntime: null,
    projectRuntime: null,
    provider: null,
    model: null,
    baseUrl: null,
    workspace: preflight.workspace,
    filesWritten,
    warnings: [
      ...warnings,
      'No runtime could be configured automatically. Install/login to a CLI or configure an API key / web wizard.',
    ],
    ...(guidance ?? {}),
    doctor,
  };
}

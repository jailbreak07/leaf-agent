import {
  RuntimeDriverRegistry,
  createDefaultRuntimeDriverRegistry,
  isCliProbeAuthCacheFresh,
  readCliProbeDiskCache,
  resolveHomeDir,
  resolvePlatformScanEnv,
  scanCodingClisAsync,
  shortIdToCliCatalogId,
  type CodingCliDiscovery,
  type DiscoveryContext,
  type RuntimeCandidate,
  type RuntimeDriver,
  type RuntimeEvidence,
  type TurnEvent,
  type TurnRequest,
} from '../../../node/src/index.ts';
import type { CanonicalCliFamily } from '../../../platform/src/index.ts';
import {
  cliLoginCommand,
  doctorOrder,
  listCliDescriptors,
  localModels,
  type LocalModelId,
} from '../../../platform/src/provider-descriptors.ts';
import { stripExplicitDataDirEnv } from '../config.ts';

export type SyncableNodeRuntimeId = CanonicalCliFamily | LocalModelId;

export const SUPPORTED_CLI_META: ReadonlyArray<{
  readonly id: CodingCliDiscovery['id'];
  readonly name: string;
  readonly binaryName: string;
  readonly loginHint: string;
}> = Object.freeze(
  listCliDescriptors('doctor').map((descriptor) => ({
    id: descriptor.id,
    name: descriptor.label,
    binaryName: descriptor.binaryName,
    loginHint: cliLoginCommand(descriptor),
  })),
);

export function formatRuntimeIdList(ids: readonly string[], style: 'comma' | 'or' | 'pipe'): string {
  if (style === 'comma') return ids.join(', ');
  if (style === 'pipe') return ids.join('|');
  if (ids.length <= 1) return ids[0] ?? '';
  if (ids.length === 2) return `${ids[0]} or ${ids[1]}`;
  return `${ids.slice(0, -1).join(', ')}, or ${ids[ids.length - 1]}`;
}

export function formatUnifiedNodeRuntimeIds(style: 'comma' | 'or' | 'pipe' = 'comma'): string {
  return formatRuntimeIdList(doctorOrder, style);
}

export interface CanonicalScannedCliInfo {
  readonly id: CodingCliDiscovery['id'];
  readonly name: string;
  readonly binaryName: string;
  readonly found: boolean;
  readonly binaryPath: string | null;
  readonly hasCredentialFile: boolean;
  readonly authStatus: CodingCliDiscovery['authStatus'];
  readonly ideDetected?: boolean;
  readonly ideInstallPath?: string | null;
  readonly detectionNote?: string;
}

export function isCliProbeCrashNote(note: string | undefined): boolean {
  return typeof note === 'string' && /^CLI probe (?:crashed|failed)\b/.test(note.trim());
}

/**
 * Shared read-only canonical CLI discovery & auth probe used by BOTH `leaf doctor` and
 * `leaf node doctor` / `leaf node setup` so both commands always agree on the same host.
 */
export async function scanCanonicalCodingClis(opts: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly explicitDataDir?: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}): Promise<CanonicalScannedCliInfo[]> {
  const platform = opts.platform ?? process.platform;
  const rawEnv = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir({ env: rawEnv, platform });
  const env = opts.explicitDataDir
    ? { ...stripExplicitDataDirEnv(rawEnv, platform), LEAF_DATA_DIR: opts.explicitDataDir }
    : rawEnv;
  const scanned = await scanCodingClisAsync({
    env: resolvePlatformScanEnv(env, homeDir, platform),
    platform,
    homeDir,
    ...(opts.timeoutMs !== undefined ? { cliAuthProbeTimeoutMs: opts.timeoutMs } : {}),
  });
  const now = opts.now ?? Date.now;
  return SUPPORTED_CLI_META.map(({ id, name, binaryName }) => {
    const cli = scanned.find((c) => c.id === id);
    let authStatus = cli?.authStatus ?? 'unknown';
    // Only a fresh positive for this executable and home can resolve an inconclusive live probe.
    // Doctor is read-only, and a live sign-out always wins.
    if (authStatus === 'unknown' && cli?.found && cli.binaryPath) {
      const { entry } = readCliProbeDiskCache<{ authState?: string }>({
        cliId: shortIdToCliCatalogId(id),
        cwd: homeDir,
        binaryPath: cli.binaryPath,
        env,
        homeDir,
        platform,
        now,
      });
      if (entry?.data?.authState === 'authenticated' && isCliProbeAuthCacheFresh(entry, now())) {
        authStatus = 'authenticated';
      }
    }
    return {
      id,
      name,
      authStatus,
      binaryName: cli?.binaryName ?? binaryName,
      found: cli?.found ?? false,
      binaryPath: cli?.binaryPath ?? null,
      hasCredentialFile: authStatus === 'authenticated',
      ...(cli?.ideDetected ? { ideDetected: true, ideInstallPath: cli.ideInstallPath ?? null } : {}),
      ...(cli?.detectionNote && authStatus !== 'authenticated' ? { detectionNote: cli.detectionNote } : {}),
    };
  });
}

/**
 * Builds a unified `RuntimeDriverRegistry` for `leaf node doctor` and `leaf node setup` backed by
 * the exact same 7-CLI discovery, auth probing, and canonical login hints as `leaf doctor`, while
 * preserving Ollama/LM Studio discovery and `--verify-inference` execution support.
 */
export function createUnifiedNodeRuntimeDriverRegistry(opts: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly explicitDataDir?: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
} = {}): RuntimeDriverRegistry {
  const defaultRegistry = createDefaultRuntimeDriverRegistry();
  let cachedScanPromise: Promise<CanonicalScannedCliInfo[]> | null = null;

  const getScannedClis = (ctx: DiscoveryContext): Promise<CanonicalScannedCliInfo[]> => {
    if (!cachedScanPromise) {
      cachedScanPromise = scanCanonicalCodingClis({
        env: opts.env ?? ctx.env,
        platform: opts.platform ?? ctx.platform,
        homeDir: opts.homeDir ?? ctx.homeDir,
        explicitDataDir: opts.explicitDataDir,
        timeoutMs: opts.timeoutMs ?? ctx.timeoutMs,
        now: opts.now ?? ctx.now,
      });
    }
    return cachedScanPromise;
  };

  const cliDrivers: RuntimeDriver[] = SUPPORTED_CLI_META.map((meta) => {
    const delegate = defaultRegistry.get(meta.id);
    return {
      id: meta.id,
      label: meta.name,
      kind: 'cli',
      ...(delegate?.sandboxModes ? { sandboxModes: delegate.sandboxModes } : {}),
      ...(delegate?.supportsCapabilityMount
        ? { supportsCapabilityMount: delegate.supportsCapabilityMount.bind(delegate) }
        : {}),
      async discover(ctx: DiscoveryContext): Promise<RuntimeCandidate[]> {
        const clis = await getScannedClis(ctx);
        const match = clis.find((c) => c.id === meta.id);
        if (!match?.found || !match.binaryPath) return [];
        return [
          {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            binaryPath: match.binaryPath,
          },
        ];
      },
      async inspect(candidate: RuntimeCandidate, ctx: DiscoveryContext): Promise<RuntimeEvidence> {
        const checkedAt = (opts.now ?? ctx.now ?? Date.now)();
        const clis = await getScannedClis(ctx);
        const match = clis.find((c) => c.id === meta.id);
        const binaryPath = match?.binaryPath ?? candidate.binaryPath;
        if (!match?.found || !binaryPath) {
          return {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            state: 'unavailable',
            checkedAt,
            inference: 'untested',
            reasonCode: 'NO_SUPPORTED_RUNTIME',
            nextAction: `Install ${meta.name} (\`${meta.id}\`) and run \`leaf node setup --apply\`.`,
          };
        }
        if (match.authStatus === 'unauthenticated') {
          return {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            binaryPath,
            state: 'needs_sign_in',
            checkedAt,
            inference: 'untested',
            reasonCode: 'AUTH_REQUIRED',
            nextAction: `Run \`${meta.loginHint}\` in your terminal to sign in.`,
          };
        }
        if (match.authStatus === 'unknown' && isCliProbeCrashNote(match.detectionNote)) {
          return {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            binaryPath,
            state: 'unavailable',
            checkedAt,
            inference: 'untested',
            reasonCode: 'CLI_UNAVAILABLE',
            nextAction: match.detectionNote!.trim(),
          };
        }
        return {
          runtimeId: meta.id,
          label: meta.name,
          kind: 'cli',
          binaryPath,
          state: 'unverified',
          ...(match.authStatus === 'authenticated' ? { authenticated: true } : {}),
          checkedAt,
          inference: 'untested',
          nextAction: `Run \`leaf node doctor --verify-inference\` or send your first message to verify ${meta.name}.`,
        };
      },
      async *execute(
        request: TurnRequest,
        signal: AbortSignal,
        rawContext?: Partial<DiscoveryContext>,
      ): AsyncIterable<TurnEvent> {
        if (delegate) {
          yield* delegate.execute(request, signal, rawContext);
          return;
        }
        yield {
          type: 'error',
          code: 'INFERENCE_NOT_SUPPORTED',
          message: `Direct --verify-inference probe is not implemented for ${meta.name} CLI in node doctor.`,
          timestamp: (opts.now ?? Date.now)(),
        };
      },
    };
  });

  const localModelDrivers = localModels
    .map((descriptor) => defaultRegistry.get(descriptor.id))
    .filter((d): d is RuntimeDriver => d !== undefined);

  return new RuntimeDriverRegistry([...cliDrivers, ...localModelDrivers]);
}

// Lazy @botiverse/oar installation version-policy check for local CLI discovery.
// Only invoked on demand for CLIs with OAR minimum-version policies (opencode, pi, agy)
// so cold-start load graphs stay lightweight and fake-binary unit tests remain untouched.

import { pathToFileURL } from 'node:url';
import {
  redactSecrets,
  resolveWorktreeFallbackOarEntry,
  stripAnsiEscapeSequences,
} from '../../../../platform/src/index.ts';
import type { CodingCliDiscovery } from '../types.ts';

const OAR_SPECIFIER = '@botiverse/oar';
const VERSION_CHECK_CLIS = new Set<CodingCliDiscovery['id']>(['opencode', 'pi', 'agy']);
const REPORTED_VERSION_RE =
  /(?:this installation reports|reports|installed(?: version)?|found)\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i;

interface OarInstallationLike {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly reason?: unknown;
  readonly version?: unknown;
  readonly installedVersion?: unknown;
  readonly requiredVersion?: unknown;
}

interface OarRuntimeLike {
  readonly installation?: (opts?: {
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }) => Promise<OarInstallationLike>;
}

interface OarModuleLike {
  readonly defaultRuntimes?: {
    get(id: string): OarRuntimeLike | undefined;
  };
  readonly createPiRuntime?: (opts: { execution: 'subprocess'; command: string }) => OarRuntimeLike | undefined;
}

export interface OarCliInstallationVersionCheck {
  readonly kind: 'available' | 'version_unsupported' | 'unknown';
  readonly version: string | null;
  readonly reason?: string;
  readonly requiredVersion?: string;
}

let cachedOarModulePromise: Promise<OarModuleLike | null> | null = null;

async function loadOarModuleLazy(): Promise<OarModuleLike | null> {
  if (cachedOarModulePromise) return cachedOarModulePromise;
  cachedOarModulePromise = (async () => {
    try {
      const mod = (await import(OAR_SPECIFIER)) as OarModuleLike;
      if (mod?.defaultRuntimes) return mod;
    } catch {
      // fall through to linked-worktree lookup
    }
    try {
      const fallbackPath = resolveWorktreeFallbackOarEntry(import.meta.url);
      if (fallbackPath) {
        const mod = (await import(pathToFileURL(fallbackPath).href)) as OarModuleLike;
        if (mod?.defaultRuntimes) return mod;
      }
    } catch {
      // OAR not installed in this environment
    }
    return null;
  })();
  return cachedOarModulePromise;
}

function cleanSingleLine(raw: unknown, maxLen = 220): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = redactSecrets(stripAnsiEscapeSequences(raw))
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function extractReportedVersionFromReason(reason: string | undefined): string | null {
  if (!reason) return null;
  const match = REPORTED_VERSION_RE.exec(reason);
  return match?.[1] ?? null;
}

export function formatCliVersionUnsupportedNote(
  version: string | null,
  reason: string | undefined,
): string {
  const cleanReason = cleanSingleLine(reason);
  if (version && cleanReason) {
    return `CLI version unsupported (${version}): ${cleanReason}`;
  }
  if (cleanReason) {
    return `CLI version unsupported: ${cleanReason}`;
  }
  if (version) {
    return `CLI version unsupported (${version})`;
  }
  return 'CLI version unsupported';
}

function buildIsolatedOarEnvOverlay(
  probeEnv: NodeJS.ProcessEnv,
  extras: Readonly<Record<string, string>>,
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(probeEnv, key) || probeEnv[key] === undefined) {
      overlay[key] = null;
    }
  }
  for (const [key, value] of Object.entries(probeEnv)) {
    if (typeof value === 'string') {
      overlay[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extras)) {
    overlay[key] = value;
  }
  return overlay;
}

export function shouldCheckOarCliInstallationVersion(cliId: CodingCliDiscovery['id']): boolean {
  return VERSION_CHECK_CLIS.has(cliId);
}

/**
 * Checks OAR's `runtime.installation()` version policy for a discovered CLI binary.
 * Only reports `'version_unsupported'` when OAR explicitly returns `code: 'version_unsupported'`,
 * leaving unrecognized/stub executables untouched (`'unknown'`) so minimal fake binaries in tests
 * and unrelated probe failures never produce false version errors.
 */
export async function probeOarCliInstallationVersion(
  cliId: CodingCliDiscovery['id'],
  binaryPath: string,
  opts: {
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<OarCliInstallationVersionCheck> {
  if (
    !VERSION_CHECK_CLIS.has(cliId) ||
    opts.platform !== process.platform ||
    opts.signal?.aborted ||
    !binaryPath.trim()
  ) {
    return { kind: 'unknown', version: null };
  }

  const oar = await loadOarModuleLazy();
  if (!oar?.defaultRuntimes || opts.signal?.aborted) {
    return { kind: 'unknown', version: null };
  }

  const runtime =
    cliId === 'pi' && typeof oar.createPiRuntime === 'function'
      ? oar.createPiRuntime({ execution: 'subprocess', command: binaryPath })
      : oar.defaultRuntimes.get(cliId === 'agy' ? 'antigravity' : cliId);
  if (!runtime || typeof runtime.installation !== 'function') {
    return { kind: 'unknown', version: null };
  }

  const extras: Record<string, string> = {};
  if (cliId === 'opencode') {
    extras.OAR_OPENCODE_BIN = binaryPath;
    extras.CI = '1';
    extras.NO_COLOR = '1';
    extras.OPENCODE_DISABLE_AUTOUPDATE = '1';
  } else if (cliId === 'agy') {
    extras.OAR_ANTIGRAVITY_BIN = binaryPath;
    extras.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }

  const overlay = buildIsolatedOarEnvOverlay(opts.env, extras);
  const boundedTimeoutMs = Math.max(100, Math.min(Math.floor(opts.timeoutMs), 2_500));

  let abortTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    const inst = await Promise.race<OarInstallationLike | null>([
      runtime.installation({ env: overlay, timeoutMs: boundedTimeoutMs }).catch(() => null),
      new Promise<null>((resolve) => {
        if (opts.signal) {
          onAbort = () => resolve(null);
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
        abortTimer = setTimeout(() => resolve(null), boundedTimeoutMs + 250);
        abortTimer.unref?.();
      }),
    ]);
    if (!inst || opts.signal?.aborted) {
      return { kind: 'unknown', version: null };
    }
    if (inst.kind === 'available') {
      const version = cleanSingleLine(inst.version, 64) ?? null;
      return { kind: 'available', version };
    }
    if (inst.kind === 'unsupported' && inst.code === 'version_unsupported') {
      const installedVersion = cleanSingleLine(inst.installedVersion, 64) ?? null;
      // Only treat `version_unsupported` as confirmed in passive discovery when OAR parsed
      // a real semver (`installedVersion`); unparseable `--version` output from non-CLI stubs
      // stays `'unknown'` so minimal test fakes are never misclassified as outdated CLIs.
      if (!installedVersion) {
        return { kind: 'unknown', version: null };
      }
      const reason = cleanSingleLine(inst.reason);
      const requiredVersion = cleanSingleLine(inst.requiredVersion, 120);
      return {
        kind: 'version_unsupported',
        version: installedVersion,
        ...(reason ? { reason } : {}),
        ...(requiredVersion ? { requiredVersion } : {}),
      };
    }
    return { kind: 'unknown', version: null };
  } catch {
    return { kind: 'unknown', version: null };
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
  }
}

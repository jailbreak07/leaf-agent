import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isWindowsExecutableFile,
  lookPath,
  prepareWindowsOarProbe,
  readEnvVar,
  resolveCanonicalBinPath,
  resolveWorktreeFallbackOarEntry,
  stripWindowsLongPathPrefix,
  type WindowsExecutableFsOps,
} from '../../../../platform/src/index.ts';
import type { ExternalOarSession } from '../oar-record-adapter.ts';

export interface ExternalOarInstallation {
  readonly kind: string;
  readonly via?: 'executable' | 'bundled';
  readonly command?: string;
  readonly version?: string;
  readonly reason?: string;
}

export interface ExternalOarRuntime {
  readonly id: string;
  installation?(options?: {
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }): Promise<ExternalOarInstallation>;
  session(
    installation: Record<string, unknown>,
    options: Record<string, unknown>,
  ): Promise<ExternalOarSession>;
}

export async function probeExternalOarInstallation(
  runtime: ExternalOarRuntime,
  runtimeId: string,
  env: NodeJS.ProcessEnv,
  overlay: Record<string, string | null>,
  platform: NodeJS.Platform = process.platform,
): Promise<ExternalOarInstallation> {
  await using shim = await prepareWindowsOarProbe(runtimeId, env, { platform });
  const installation = await runtime.installation!({
    env: shim ? { ...overlay, ...shim.installEnv } : overlay,
    timeoutMs: 10_000,
  });
  // The session has its own envelope launcher. Never retain a probe shim.
  return shim && installation.command === shim.command
    ? { ...installation, command: shim.binaryPath }
    : installation;
}

export interface ExternalOarModule {
  readonly defaultRuntimes?: {
    get(id: string): ExternalOarRuntime | undefined;
    list?(): readonly ExternalOarRuntime[];
  };
  readonly [key: string]: unknown;
}

export type ExternalOarLoader = () => Promise<ExternalOarModule | null>;

const OAR_SPECIFIER = '@botiverse/oar';

let cachedModulePromise: Promise<ExternalOarModule | null> | null = null;

/** Lazily imports `@botiverse/oar` with ext4 linked-worktree resolution fallback; zero top-level await. */
export async function tryLoadExternalOar(loader?: ExternalOarLoader): Promise<ExternalOarModule | null> {
  if (loader) {
    try {
      return await loader();
    } catch {
      return null;
    }
  }
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      try {
        const mod = (await import(OAR_SPECIFIER)) as ExternalOarModule;
        if (mod && typeof mod === 'object') return mod;
      } catch {
        // Fall through to linked-worktree resolution
      }
      const fallbackPath = resolveWorktreeFallbackOarEntry(import.meta.url);
      if (!fallbackPath) return null;
      try {
        const mod = (await import(pathToFileURL(fallbackPath).href)) as ExternalOarModule;
        return mod && typeof mod === 'object' ? mod : null;
      } catch {
        return null;
      }
    })();
  }
  return cachedModulePromise;
}

const cachedStandalonePiRuntimes = new WeakMap<ExternalOarModule, ExternalOarRuntime>();

/** Resolves any `@botiverse/oar` Runtime by id via `defaultRuntimes` or `<id>Runtime` named export. */
export function resolveExternalOarRuntime(
  mod: ExternalOarModule,
  runtimeId: string,
): ExternalOarRuntime | null {
  if (runtimeId === 'pi' && typeof mod.createPiRuntime === 'function') {
    let cached = cachedStandalonePiRuntimes.get(mod);
    if (!cached) {
      const created = (mod.createPiRuntime as (opts: Record<string, unknown>) => unknown)({
        execution: 'subprocess',
        command: 'pi',
      });
      if (created && typeof created === 'object' && typeof (created as ExternalOarRuntime).session === 'function') {
        cached = created as ExternalOarRuntime;
        cachedStandalonePiRuntimes.set(mod, cached);
      }
    }
    if (cached) return cached;
  }
  const fromRegistry = mod.defaultRuntimes?.get(runtimeId);
  if (fromRegistry) return fromRegistry;
  const named = mod[`${runtimeId}Runtime`];
  if (named && typeof named === 'object' && typeof (named as ExternalOarRuntime).session === 'function') {
    return named as ExternalOarRuntime;
  }
  return null;
}

export { isWindowsExecutableFile, type WindowsExecutableFsOps };

/**
 * Resolves an external OAR CLI binary across `PATH` with Windows parity:
 * - Supports `WindowsApps` App Execution Aliases via `isWindowsExecutableFile` (`lstatSync` fallback)
 * - Appends `.ps1` as a lowest-priority `PATHEXT` fallback on Windows when absent
 * - Rejects extensionless Unix shims on Windows
 */
export function resolveExternalOarBin(
  command: string,
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly fsOps?: WindowsExecutableFsOps;
  } = {},
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const plat = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (plat !== 'win32') {
    return lookPath(trimmed, { env, platform: plat });
  }

  const fsOps = opts.fsOps ?? fs;
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const pathRaw = readEnvVar(env, 'PATH', 'win32') ?? '';
  const dirs = hasSeparator
    ? ['']
    : pathRaw
        .split(';')
        .map((d) => d.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
  const pathextRaw = readEnvVar(env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD';
  const exts = pathextRaw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));
  if (!exts.includes('.ps1')) {
    exts.push('.ps1');
  }
  const cmdExt = path.win32.extname(trimmed).toLowerCase();
  const candidatesExt = cmdExt ? [''] : exts;
  const hostJoin = process.platform === 'win32' ? path.win32.join : path.join;

  for (const dir of dirs) {
    const base = hasSeparator ? trimmed : hostJoin(dir, trimmed);
    for (const ext of candidatesExt) {
      const full = stripWindowsLongPathPrefix(`${base}${ext}`);
      if (!path.win32.extname(full)) continue;
      if (isWindowsExecutableFile(full, fsOps)) {
        return opts.fsOps ? full : resolveCanonicalBinPath(full);
      }
    }
  }
  return null;
}

export function resolveExplicitInstallation(
  params: { bin: string; version?: string; driverId: string; runtimeId: string },
  sanitizedEnv: NodeJS.ProcessEnv,
  baseArgs: readonly string[],
  hasLaunchWrapper: boolean,
): { installation: ExternalOarInstallation; deferredBinLookup: boolean } {
  const { driverId, runtimeId } = params;
  let deferredBinLookup = false;
  const resolvedBin = resolveExternalOarBin(params.bin, {
    env: sanitizedEnv,
    platform: process.platform,
  });
  if (!resolvedBin) {
    const hasPathSeparator =
      params.bin.includes('/') || (process.platform === 'win32' && params.bin.includes('\\'));
    const hasExplicitPathEnv = readEnvVar(sanitizedEnv, 'PATH', process.platform) !== undefined;
    let existingRegularFileForWrapper = false;
    if (hasPathSeparator && hasLaunchWrapper) {
      if (process.platform === 'win32') {
        existingRegularFileForWrapper = isWindowsExecutableFile(params.bin);
      } else {
        try {
          existingRegularFileForWrapper = fs.statSync(params.bin).isFile();
        } catch {
          existingRegularFileForWrapper = false;
        }
      }
    }
    // When an outer launchWrapper (e.g. execd SandboxProcessSpawner with defaultEnv={}) supplies
    // the execution PATH, defer bare-command resolution until launchWrapper populates sanitizedEnv.
    // Also permit launchWrapper to wrap an existing non-executable script file (e.g. node <script.mjs>).
    if ((!hasPathSeparator && !hasExplicitPathEnv && hasLaunchWrapper) || existingRegularFileForWrapper) {
      deferredBinLookup = !hasPathSeparator;
    } else {
      throw new Error(`[${driverId}] Runtime "${runtimeId}" is unavailable (not_found)`);
    }
  }
  const inferredVersion =
    params.version ?? (runtimeId === 'opencode' && baseArgs.length > 0 ? '2.3.0' : undefined);
  const installation: ExternalOarInstallation = {
    kind: 'available',
    via: 'executable',
    command: resolvedBin ?? params.bin,
    ...(inferredVersion ? { version: inferredVersion } : {}),
  };
  return { installation, deferredBinLookup };
}

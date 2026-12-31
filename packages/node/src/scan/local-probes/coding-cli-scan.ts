// Passive Coding CLI binary discovery on PATH, companion IDE existence detection,
// and sync/async discovery record assembly.

import fs from 'node:fs';
import path from 'node:path';
import {
  listCliDescriptors,
  type CliFamilyDescriptor,
} from '@leaf/platform/provider-descriptors';
import {
  allowsLocalAmbientCliEnv,
  readPathEnv,
} from '../../../../platform/src/index.ts';
import {
  getPassiveCliModelCatalog,
  type PassiveCliModelOption,
} from '../cli-models.ts';
import {
  extractCrossPlatformBasename,
  getEnvVar,
  isWindowsExecutableFile,
  joinPathForHost,
  lookupBinaryOnPath,
  resolveHomeDir,
  resolvePlatformUserDirs,
  shouldScanSystemDirs,
  type PlatformUserDirs,
  type WindowsExecutableFsOps,
} from '../platform-paths.ts';
import type {
  CodingCliAuthStatus,
  CodingCliDiscovery,
  NodeScanOptions,
} from '../types.ts';
import { detectLocalCliAuthEnvVar } from './cli-auth-parser.ts';
import {
  probeOfficialCliAuthStatus,
  probeOfficialCliAuthStatusAsync,
  type OfficialCliAuthProbeOptions,
} from './cli-auth-probe.ts';

const DEFAULT_CLI_SCAN_DEADLINE_MS = 8_000;
const CLI_SCAN_MAX_CONCURRENCY = 3;

function isMisidentifiedAgyBinary(binaryPath: string): boolean {
  const lower = binaryPath.replace(/\\/g, '/').toLowerCase();
  const base = extractCrossPlatformBasename(binaryPath).toLowerCase();
  if (base === 'agy_acp_server' || base === 'agy_acp_server.exe') return true;
  if (base === 'antigravity' || base === 'antigravity.exe') return true;
  if (lower.includes('/antigravity.app/contents/macos/')) return true;
  return false;
}

interface CodingCliSpec {
  id: CodingCliDiscovery['id'];
  binaryName: string;
  fallbackBinaryNames?: readonly string[];
  binEnvKeys: readonly string[];
  detectCompanionIde?: (
    homeDir: string,
    dirs: PlatformUserDirs,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    includeSystemDirs: boolean,
  ) => string | null;
}

function fileExistsPassive(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExistsPassive(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function fileExistsNonEmptyPassive(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function detectAntigravityProfile(dir: string): string | null {
  const markers = [
    joinPathForHost(dir, 'User', 'globalStorage', 'state.vscdb'),
    joinPathForHost(dir, 'User', 'globalStorage', 'storage.json'),
    joinPathForHost(dir, 'Preferences'),
    joinPathForHost(dir, 'Local State'),
  ];
  return markers.some(fileExistsNonEmptyPassive) ? dir : null;
}

/**
 * Passive existence-only detection of Antigravity IDE (Electron desktop app / userData profile).
 * Strictly NEVER reads file contents or conflates IDE Electron state with `agy` CLI credentials.
 */
function detectAntigravityIdeInstall(
  homeDir: string,
  dirs: PlatformUserDirs,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  includeSystemDirs: boolean,
): string | null {
  if (platform === 'win32') {
    const programFiles = getEnvVar(env, 'ProgramFiles', 'win32')?.trim() || '';
    const programFilesX86 = getEnvVar(env, 'ProgramFiles(x86)', 'win32')?.trim() || '';
    const exeCandidates = [
      joinPathForHost(dirs.localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      ...(programFiles ? [joinPathForHost(programFiles, 'Antigravity', 'Antigravity.exe')] : []),
      ...(programFilesX86 ? [joinPathForHost(programFilesX86, 'Antigravity', 'Antigravity.exe')] : []),
    ];
    for (const exePath of exeCandidates) {
      if (isWindowsExecutableFile(exePath)) return exePath;
    }
    return detectAntigravityProfile(joinPathForHost(dirs.appData, 'Antigravity'));
  }

  if (platform === 'darwin') {
    const userAppBundle = joinPathForHost(homeDir, 'Applications', 'Antigravity.app');
    if (dirExistsPassive(userAppBundle)) return userAppBundle;
    if (includeSystemDirs && dirExistsPassive('/Applications/Antigravity.app')) {
      return '/Applications/Antigravity.app';
    }
    return detectAntigravityProfile(joinPathForHost(homeDir, 'Library', 'Application Support', 'Antigravity'));
  }

  // Linux: check user-local AppImage / Flatpak / bin installs, system packages, and XDG profile markers
  const linuxUserFileCandidates = [
    joinPathForHost(homeDir, '.local', 'bin', 'antigravity'),
    joinPathForHost(homeDir, 'Applications', 'Antigravity.AppImage'),
  ];
  for (const cand of linuxUserFileCandidates) {
    if (fileExistsPassive(cand)) return cand;
  }
  const userFlatpakDir = joinPathForHost(dirs.xdgData, 'flatpak', 'app', 'com.google.Antigravity');
  if (dirExistsPassive(userFlatpakDir)) return userFlatpakDir;

  if (includeSystemDirs) {
    if (fileExistsPassive('/usr/bin/antigravity')) return '/usr/bin/antigravity';
    for (const sysDir of [
      '/opt/Antigravity',
      '/opt/antigravity',
      '/var/lib/flatpak/app/com.google.Antigravity',
    ]) {
      if (dirExistsPassive(sysDir)) return sysDir;
    }
  }

  return detectAntigravityProfile(joinPathForHost(dirs.xdgConfig, 'Antigravity'));
}

type CompanionIdeId = Extract<CliFamilyDescriptor, { readonly companionIde: string }>['companionIde'];

const COMPANION_IDE_DETECTORS: Readonly<
  Record<CompanionIdeId, NonNullable<CodingCliSpec['detectCompanionIde']>>
> = {
  antigravity: detectAntigravityIdeInstall,
};

const CODING_CLI_SPECS: readonly CodingCliSpec[] = listCliDescriptors('scan').map((desc) => ({
  id: desc.id,
  binaryName: desc.binaryName,
  ...('fallbackBinaryNames' in desc && desc.fallbackBinaryNames
    ? { fallbackBinaryNames: desc.fallbackBinaryNames }
    : {}),
  binEnvKeys: desc.binEnvKeys,
  ...('companionIde' in desc && desc.companionIde
    ? { detectCompanionIde: COMPANION_IDE_DETECTORS[desc.companionIde] }
    : {}),
}));

const CODING_CLI_SPEC_BY_ID: Readonly<Record<CodingCliDiscovery['id'], CodingCliSpec>> =
  Object.fromEntries(CODING_CLI_SPECS.map((spec) => [spec.id, spec] as const)) as Readonly<
    Record<CodingCliDiscovery['id'], CodingCliSpec>
  >;

export function resolveExplicitCodingCliBinOverride(
  cliId: CodingCliDiscovery['id'],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  windowsFsOps?: WindowsExecutableFsOps,
): { readonly configured: boolean; readonly binaryPath: string | null } {
  const spec = CODING_CLI_SPEC_BY_ID[cliId];
  if (!spec) return { configured: false, binaryPath: null };
  for (const key of spec.binEnvKeys) {
    const val = getEnvVar(env, key, platform)?.trim();
    if (val) {
      return {
        configured: true,
        binaryPath: lookupBinaryOnPath(val, env, platform, windowsFsOps),
      };
    }
  }
  return { configured: false, binaryPath: null };
}

export function resolveCodingCliBinaryPath(
  cliId: CodingCliDiscovery['id'],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  windowsFsOps?: WindowsExecutableFsOps,
): string | null {
  const spec = CODING_CLI_SPEC_BY_ID[cliId];
  if (!spec) return lookupBinaryOnPath(cliId, env, platform, windowsFsOps);
  const override = resolveExplicitCodingCliBinOverride(cliId, env, platform, windowsFsOps);
  if (override.configured) return override.binaryPath;
  for (const binary of [spec.binaryName, ...(spec.fallbackBinaryNames ?? [])]) {
    const resolved = lookupBinaryOnPath(binary, env, platform, windowsFsOps);
    if (!resolved || (binary === 'agy' && isMisidentifiedAgyBinary(resolved))) continue;
    return resolved;
  }
  return null;
}

function buildCodingCliDiscoveryRecord(
  spec: CodingCliSpec,
  binaryPath: string | null,
  probeResult: {
    status: CodingCliAuthStatus;
    locator: string | null;
    probeError?: string;
    models?: readonly PassiveCliModelOption[];
  },
  ctx: {
    homeDir: string;
    dirs: PlatformUserDirs;
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    includeSystemDirs: boolean;
    preserveAmbientProviderKeys: boolean;
    deadline: number;
    findBinaries: (name: string, fallbackNames?: readonly string[], firstOnly?: boolean) => string[];
  },
): CodingCliDiscovery {
  const authStatus = binaryPath !== null ? probeResult.status : 'unknown';
  const credentialKind: CodingCliDiscovery['credentialKind'] =
    binaryPath !== null && probeResult.status === 'authenticated' && probeResult.locator
      ? 'cli_probe'
      : undefined;
  const credentialLocator =
    binaryPath !== null && probeResult.status === 'authenticated' && probeResult.locator
      ? probeResult.locator
      : undefined;

  const hasCredentialFile = authStatus === 'authenticated';
  const ideInstallPath = performance.now() < ctx.deadline
    ? spec.detectCompanionIde?.(ctx.homeDir, ctx.dirs, ctx.platform, ctx.env, ctx.includeSystemDirs) ?? null
    : null;
  const ideDetected = ideInstallPath !== null;
  const isolatedAuth = binaryPath && !hasCredentialFile && detectLocalCliAuthEnvVar(spec.id, ctx.env, ctx.platform);
  const authHint = isolatedAuth
    ? (ctx.preserveAmbientProviderKeys
      ? 'API-key or cloud-provider environment detected, but the official CLI status probe did not confirm it. Sign in via the CLI or verify its API-key/cloud configuration and re-check.'
      : 'Host API-key or cloud-provider variables are isolated from this CLI. Sign in via the CLI in your terminal and re-check.')
    : undefined;
  const baseDetectionNote = ideDetected
    ? binaryPath === null
      ? 'Detected Antigravity IDE, but standalone agy CLI was not found on PATH. Antigravity IDE login cannot be reused; install and sign in to agy CLI separately.'
      : !hasCredentialFile
        ? 'Detected Antigravity IDE alongside agy CLI. Antigravity IDE login is not shared with agy CLI; verify agy CLI sign-in on demand via the official agy CLI.'
        : undefined
    : authHint;
  // Gemini CLI has its own protocol. Never run it as an agy login probe or
  // offer its path to the runtime as an Antigravity executable.
  const geminiCliDetected = spec.id === 'agy' && !binaryPath &&
    ctx.findBinaries('gemini', [], true).length > 0;
  const probeCrashNote = binaryPath !== null && !hasCredentialFile ? probeResult.probeError : undefined;
  const detectionNote =
    probeCrashNote && baseDetectionNote
      ? `${probeCrashNote} ${baseDetectionNote}`
      : (probeCrashNote ?? baseDetectionNote);

  const modelCatalog =
    binaryPath !== null && performance.now() < ctx.deadline
      ? getPassiveCliModelCatalog(spec.id, { homeDir: ctx.homeDir, env: ctx.env, platform: ctx.platform })
      : null;
  const suggestedModels = (() => {
    const liveModels = probeResult.models ?? [];
    if (liveModels.length === 0) return modelCatalog?.suggestedModels;
    const configured = modelCatalog?.configuredModel ?? null;
    if (!configured) return [...liveModels];
    const idx = liveModels.findIndex((m) => m.id.toLowerCase() === configured.toLowerCase());
    if (idx >= 0) {
      return liveModels.map((m, i) => (i === idx ? { ...m, isDefault: true } : m));
    }
    return [{ id: configured, isDefault: true, source: 'local_config' as const }, ...liveModels];
  })();

  return {
    id: spec.id,
    binaryName: spec.binaryName,
    found: binaryPath !== null,
    binaryPath,
    hasCredentialFile,
    authStatus,
    ...(credentialKind ? { credentialKind } : {}),
    ...(credentialLocator ? { credentialLocator } : {}),
    tier: hasCredentialFile ? 'tier2LocalCredentials' : 'tier1Safe',
    ...(modelCatalog
      ? {
          configuredModel: modelCatalog.configuredModel,
          suggestedModels: suggestedModels ?? modelCatalog.suggestedModels,
        }
      : {}),
    ...(ideDetected ? { ideDetected: true, ideInstallPath } : {}),
    ...(geminiCliDetected ? {
      geminiCliDetected: true,
      detectionNote: 'Found Gemini CLI (gemini). Leaf requires Antigravity CLI (agy). Install agy and sign in, or choose another engine.',
    } : detectionNote ? { detectionNote } : {}),
  };
}

function deduplicateCliBinaryTargets(candidates: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    let key = candidate;
    try {
      key = fs.realpathSync(candidate);
    } catch { /* Keep the resolver's path when realpath is unavailable. */ }
    try {
      const stat = fs.statSync(candidate);
      if (Number.isInteger(stat.dev) && Number.isInteger(stat.ino) && stat.ino > 0) {
        key = `inode:${stat.dev}:${stat.ino}`;
      }
    } catch { /* A test seam or a disappearing binary may not stat. */ }
    const normalized = platform === 'win32' ? key.toLowerCase() : key;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(candidate);
  }
  return out;
}

function chooseBestCliProbeResult(
  results: readonly { binaryPath: string; probeResult: ReturnType<typeof probeOfficialCliAuthStatus> }[],
): { binaryPath: string; probeResult: ReturnType<typeof probeOfficialCliAuthStatus> } | null {
  const rank = (status: CodingCliAuthStatus): number =>
    status === 'authenticated' ? 3 : status === 'unauthenticated' ? 2 : 1;
  return results.reduce<{ binaryPath: string; probeResult: ReturnType<typeof probeOfficialCliAuthStatus> } | null>(
    (best, current) => (!best || rank(current.probeResult.status) > rank(best.probeResult.status) ? current : best),
    null,
  );
}

async function chooseBestCliProbeResultAsync(
  candidates: readonly string[],
  spec: CodingCliSpec,
  probeOpts: OfficialCliAuthProbeOptions,
  signal?: AbortSignal,
): Promise<{ binaryPath: string; probeResult: Awaited<ReturnType<typeof probeOfficialCliAuthStatusAsync>> } | null> {
  let best: { binaryPath: string; probeResult: Awaited<ReturnType<typeof probeOfficialCliAuthStatusAsync>> } | null = null;
  const rank = (
    probeResult: Awaited<ReturnType<typeof probeOfficialCliAuthStatusAsync>>,
  ): number =>
    probeResult.status === 'authenticated'
      ? 4
      : probeResult.status === 'unauthenticated'
        ? 3
        : probeResult.installationCode === 'version_unsupported'
          ? 2
          : 1;
  for (const binaryPath of deduplicateCliBinaryTargets(candidates, probeOpts.platform)) {
    if (signal?.aborted) break;
    const probeResult = await probeOfficialCliAuthStatusAsync(spec.id, binaryPath, { ...probeOpts, signal });
    if (!best || rank(probeResult) > rank(best.probeResult)) {
      best = { binaryPath, probeResult };
    }
    if (probeResult.status === 'authenticated') break;
  }
  return best;
}

type ScanCodingClisOptions = Pick<
  NodeScanOptions,
  'homeDir' | 'env' | 'platform' | 'includeSystemDirs' | 'cliAuthProbe' | 'skipCliAuthProbe' | 'cliAuthProbeTimeoutMs' | 'cliScanDeadlineMs'
> & {
  windowsFsOps?: WindowsExecutableFsOps;
  preserveAmbientProviderKeys?: boolean;
};

function withUserNpmInstallBinsOnPath(
  rawEnv: NodeJS.ProcessEnv,
  opts: ScanCodingClisOptions,
  homeDir: string,
  dirs: PlatformUserDirs,
  platform: NodeJS.Platform,
  includeSystemDirs: boolean,
): NodeJS.ProcessEnv {
  const extraDirs: string[] = [];
  const configuredPrefix = getEnvVar(rawEnv, 'NPM_CONFIG_PREFIX', platform)?.trim() || '';
  if (configuredPrefix) {
    if (platform === 'win32') {
      extraDirs.push(configuredPrefix);
    } else if (path.posix.isAbsolute(configuredPrefix)) {
      extraDirs.push(joinPathForHost(configuredPrefix, 'bin'));
    }
  }

  if (platform === 'win32') {
    const hasExplicitWinHome = Boolean(
      opts.homeDir?.trim() ||
        getEnvVar(rawEnv, 'APPDATA', 'win32')?.trim() ||
        getEnvVar(rawEnv, 'USERPROFILE', 'win32')?.trim(),
    );
    if ((hasExplicitWinHome || includeSystemDirs) && dirs.appData) {
      extraDirs.push(joinPathForHost(dirs.appData, 'npm'));
    }
  } else {
    const hasExplicitPosixHome = Boolean(
      opts.homeDir?.trim() || getEnvVar(rawEnv, 'HOME', platform)?.trim(),
    );
    if ((hasExplicitPosixHome || includeSystemDirs) && homeDir) {
      extraDirs.push(
        joinPathForHost(homeDir, '.npm-global', 'bin'),
        joinPathForHost(homeDir, '.local', 'bin'),
      );
    }
  }

  if (extraDirs.length === 0) return rawEnv;
  const sep = platform === 'win32' ? ';' : ':';
  const currentPath =
    platform === 'win32'
      ? readPathEnv(rawEnv, 'win32')
      : (getEnvVar(rawEnv, 'PATH', platform) ?? '');
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const entries = currentPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(entries.map(normalizeEntry));
  let added = false;
  for (const dir of extraDirs) {
    const key = normalizeEntry(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push(dir);
    added = true;
  }
  if (!added) return rawEnv;
  if (platform === 'win32') {
    const pathKey = Object.keys(rawEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    return { ...rawEnv, [pathKey]: entries.join(';') };
  }
  return { ...rawEnv, PATH: entries.join(':') };
}

function buildCodingCliScanContext(opts: ScanCodingClisOptions) {
  const deadline = performance.now() + (opts.cliScanDeadlineMs ?? Infinity);
  const rawEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const preserveAmbientProviderKeys =
    allowsLocalAmbientCliEnv(rawEnv) &&
    (opts.preserveAmbientProviderKeys ?? true);
  const homeDir = resolveHomeDir({ homeDir: opts.homeDir, env: rawEnv, platform });
  const dirs = resolvePlatformUserDirs(homeDir, rawEnv, platform);
  const includeSystemDirs = opts.includeSystemDirs ?? shouldScanSystemDirs(rawEnv, platform);
  const env = withUserNpmInstallBinsOnPath(rawEnv, opts, homeDir, dirs, platform, includeSystemDirs);
  // Resolve each directory once per name. Searching every suffix of PATH made
  // a missing tool quadratic, especially expensive with Windows directory listings.
  const entries = readPathEnv(env, platform).split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const PATHEXT = getEnvVar(env, 'PATHEXT', platform);
  function findBinaries(name: string, fallbackNames: readonly string[] = [], firstOnly = false): string[] {
    const found = new Set<string>();
    for (const binary of [name, ...fallbackNames]) {
      for (const dir of entries) {
        if (performance.now() >= deadline) return [...found];
        const resolved = lookupBinaryOnPath(binary, { PATH: dir, PATHEXT }, platform, opts.windowsFsOps);
        if (!resolved || (binary === 'agy' && isMisidentifiedAgyBinary(resolved))) continue;
        if (firstOnly) return [resolved];
        found.add(resolved);
      }
    }
    return [...found];
  }
  function findBinariesForSpec(spec: CodingCliSpec, firstOnly = false): string[] {
    if (performance.now() >= deadline) return [];
    const override = resolveExplicitCodingCliBinOverride(spec.id, env, platform, opts.windowsFsOps);
    if (override.configured) {
      return override.binaryPath ? [override.binaryPath] : [];
    }
    return findBinaries(spec.binaryName, spec.fallbackBinaryNames, firstOnly);
  }
  const probeOpts: OfficialCliAuthProbeOptions = {
    homeDir,
    env,
    platform,
    cliAuthProbe: opts.cliAuthProbe,
    skipCliAuthProbe: opts.skipCliAuthProbe,
    cliAuthProbeTimeoutMs: opts.cliAuthProbeTimeoutMs,
    deadline,
    preserveAmbientProviderKeys,
  };
  return {
    ctx: {
      homeDir,
      dirs,
      platform,
      env,
      includeSystemDirs,
      preserveAmbientProviderKeys,
      deadline,
      findBinaries,
      findBinariesForSpec,
    },
    probeOpts,
  };
}

/**
 * (a) Passive Coding CLI binary lookup on PATH + zero-credential-read auth status check.
 * Strictly NEVER reads, stats, copies, or parses third-party OAuth/Cookie/Keychain credential files.
 * Determines auth status ONLY via official CLI
 * read-only status subcommands; returns `authStatus: 'unknown'` honestly when unavailable.
 */
export function scanCodingClis(opts: ScanCodingClisOptions = {}): CodingCliDiscovery[] {
  const { ctx, probeOpts } = buildCodingCliScanContext(opts);
  return CODING_CLI_SPECS.map((spec) => {
    const candidates = ctx.findBinariesForSpec(spec, opts.skipCliAuthProbe);
    const selected = candidates.length > 0
      ? chooseBestCliProbeResult(candidates.map((binaryPath) => ({
          binaryPath,
          probeResult: probeOfficialCliAuthStatus(spec.id, binaryPath, probeOpts),
        })))
      : null;
    return buildCodingCliDiscoveryRecord(spec, selected?.binaryPath ?? null, selected?.probeResult ?? { status: 'unknown', locator: null }, ctx);
  });
}

/**
 * Non-blocking parallel async Coding CLI scanner.
 * Resolves binaries on PATH synchronously (<5ms) and runs all official CLI auth-status probes
 * concurrently via `Promise.all` without blocking the Node.js event loop.
 */
export async function scanCodingClisAsync(opts: ScanCodingClisOptions = {}): Promise<CodingCliDiscovery[]> {
  const { ctx, probeOpts } = buildCodingCliScanContext({
    ...opts,
    cliScanDeadlineMs: Math.min(opts.cliScanDeadlineMs ?? DEFAULT_CLI_SCAN_DEADLINE_MS, 15_000),
  });
  const candidates = CODING_CLI_SPECS.map((spec) => ({
    spec,
    binaries: deduplicateCliBinaryTargets(
      ctx.findBinariesForSpec(spec, opts.skipCliAuthProbe),
      ctx.platform,
    ),
  }));
  const results: Array<Awaited<ReturnType<typeof buildCodingCliDiscoveryRecord>> | undefined> = [];
  const controller = new AbortController();
  let next = 0;
  const runWorker = async (): Promise<void> => {
    while (!controller.signal.aborted && performance.now() < ctx.deadline) {
      const index = next++;
      const item = candidates[index];
      if (!item) return;
      const selected = item.binaries.length > 0
        ? await chooseBestCliProbeResultAsync(item.binaries, item.spec, probeOpts, controller.signal)
        : null;
      results[index] = buildCodingCliDiscoveryRecord(
        item.spec,
        selected?.binaryPath ?? item.binaries[0] ?? null,
        selected?.probeResult ?? { status: 'unknown', locator: null },
        ctx,
      );
    }
  };
  const workers = Array.from({ length: Math.min(CLI_SCAN_MAX_CONCURRENCY, candidates.length) }, () => runWorker());
  const expired = Promise.withResolvers<void>();
  const timer = setTimeout(expired.resolve, Math.max(0, ctx.deadline - performance.now()));
  try {
    await Promise.race([Promise.all(workers), expired.promise]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return candidates.map((item, index) => results[index] ?? buildCodingCliDiscoveryRecord(
    item.spec,
    item.binaries[0] ?? null,
    { status: 'unknown', locator: null },
    ctx,
  ));
}

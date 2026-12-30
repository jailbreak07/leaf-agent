// Canonical Windows and POSIX standard CLI directory resolution and scan environment PATH augmentation.

import path from 'node:path';
import { readEnvVar, readPathEnv } from '../../../../platform/src/index.ts';
import {
  findMacosClaudeDesktopCliDirs,
  findWindowsCodexDesktopBinDirs,
  findWindowsCodexMsixBinDirs,
} from './desktop-app-bins.ts';
import {
  ensureWindowsPathextWithPs1,
  joinPathForHost,
} from './host-paths.ts';
import {
  findAsdfNodeBinDirs,
  findFnmVersionedBinDirs,
  findMiseNodeBinDirs,
  findNvmBinDirs,
  findWindowsFnmVersionedBinDirs,
  findWindowsMiseNodeBinDirs,
} from './version-manager-bins.ts';

export function shouldScanSystemDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const skip = readEnvVar(env, 'LEAF_SCAN_SKIP_SYSTEM_DIRS', platform)?.trim();
  return !/^(?:1|true|yes|on)$/i.test(skip ?? '');
}

export interface ResolvePlatformScanEnvOptions {
  /**
   * Include OS-level system CLI directories (`/opt/homebrew/bin`, `/usr/local/bin`,
   * `/Applications/Antigravity.app/Contents/Resources/app/bin`).
   * Defaults to true unless LEAF_SCAN_SKIP_SYSTEM_DIRS is set to 1, true, yes or on.
   */
  includeSystemDirs?: boolean;
  /** Inline runtime and Node bins follow the inherited PATH, before standard fallbacks. */
  runtimeDirs?: readonly string[];
}

/**
 * Canonical Windows standard CLI & runtime install directories.
 * Single source of truth shared by passive capability scanning (`resolvePlatformScanEnv`),
 * inline runtime PATH enrichment (`buildEnrichedLocalInlinePath`), and Tauri Rust sidecar
 * PATH enrichment (`windows_standard_cli_dirs` in `apps/desktop/src-tauri/src/sidecar.rs`).
 */
export function resolveWindowsStandardCliDirs(
  env: NodeJS.ProcessEnv,
  homeDir?: string,
): string[] {
  const userProfile = homeDir?.trim() || readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || '';
  const appData =
    readEnvVar(env, 'APPDATA', 'win32')?.trim() ||
    (userProfile ? joinPathForHost(userProfile, 'AppData', 'Roaming') : '');
  const localAppData =
    readEnvVar(env, 'LOCALAPPDATA', 'win32')?.trim() ||
    (userProfile ? joinPathForHost(userProfile, 'AppData', 'Local') : '');
  const programFiles = readEnvVar(env, 'ProgramFiles', 'win32')?.trim() || '';
  const programFilesW6432 = readEnvVar(env, 'ProgramW6432', 'win32')?.trim() || '';
  const programFilesX86 = readEnvVar(env, 'ProgramFiles(x86)', 'win32')?.trim() || '';
  const programData = readEnvVar(env, 'ProgramData', 'win32')?.trim() || 'C:\\ProgramData';
  const codexInstallDir = readEnvVar(env, 'CODEX_INSTALL_DIR', 'win32')?.trim() || '';
  const kimiInstallDir = readEnvVar(env, 'KIMI_INSTALL_DIR', 'win32')?.trim() || '';
  const piAgentDir =
    readEnvVar(env, 'OAR_PI_AGENT_DIR', 'win32')?.trim() ||
    readEnvVar(env, 'PI_CODING_AGENT_DIR', 'win32')?.trim() ||
    (userProfile ? joinPathForHost(userProfile, '.pi', 'agent') : '');
  const nvmSymlink = readEnvVar(env, 'NVM_SYMLINK', 'win32')?.trim() || '';
  const fnmDir = readEnvVar(env, 'FNM_DIR', 'win32')?.trim() || '';
  const voltaHome = readEnvVar(env, 'VOLTA_HOME', 'win32')?.trim() || '';
  const pnpmHome = readEnvVar(env, 'PNPM_HOME', 'win32')?.trim() || '';
  const bunInstall = readEnvVar(env, 'BUN_INSTALL', 'win32')?.trim() || '';
  const miseDataDir = readEnvVar(env, 'MISE_DATA_DIR', 'win32')?.trim() || '';
  const scoop = readEnvVar(env, 'SCOOP', 'win32')?.trim() || '';
  const scoopGlobal = readEnvVar(env, 'SCOOP_GLOBAL', 'win32')?.trim() || '';

  return [
    appData ? joinPathForHost(appData, 'npm') : '',
    appData ? joinPathForHost(appData, 'pnpm') : '',
    // Windows fnm default alias stores node.exe/shims directly with no `bin` subdirectory
    appData ? joinPathForHost(appData, 'fnm', 'aliases', 'default') : '',
    localAppData ? joinPathForHost(localAppData, 'agy', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'devin', 'cli', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'claude') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'codex') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'OpenAI', 'Codex', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'agy') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Antigravity') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Antigravity', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Antigravity', 'resources', 'app', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'nodejs') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Git', 'cmd') : '',
    localAppData ? joinPathForHost(localAppData, 'Programs', 'Ollama') : '',
    localAppData ? joinPathForHost(localAppData, 'Microsoft', 'WinGet', 'Links') : '',
    localAppData ? joinPathForHost(localAppData, 'Microsoft', 'WindowsApps') : '',
    localAppData ? joinPathForHost(localAppData, 'pnpm') : '',
    localAppData ? joinPathForHost(localAppData, 'Yarn', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'Volta', 'bin') : '',
    localAppData ? joinPathForHost(localAppData, 'fnm', 'aliases', 'default') : '',
    localAppData ? joinPathForHost(localAppData, 'mise', 'shims') : '',
    programFiles ? joinPathForHost(programFiles, 'Ollama') : '',
    programFiles ? joinPathForHost(programFiles, 'nodejs') : '',
    programFiles ? joinPathForHost(programFiles, 'Git', 'cmd') : '',
    programFiles ? joinPathForHost(programFiles, 'Antigravity', 'bin') : '',
    programFiles ? joinPathForHost(programFiles, 'Antigravity', 'resources', 'app', 'bin') : '',
    programFilesW6432 && programFilesW6432.toLowerCase() !== programFiles.toLowerCase()
      ? joinPathForHost(programFilesW6432, 'Git', 'cmd')
      : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Ollama') : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Git', 'cmd') : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Antigravity', 'bin') : '',
    programFilesX86 ? joinPathForHost(programFilesX86, 'Antigravity', 'resources', 'app', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.local', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.gemini', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.claude', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.claude', 'local') : '',
    userProfile ? joinPathForHost(userProfile, '.opencode', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.kimi-code', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.antigravity', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.antigravity', 'antigravity', 'bin') : '',
    ...(piAgentDir
      ? [
          joinPathForHost(piAgentDir, 'install'),
          joinPathForHost(piAgentDir, 'install', 'bin'),
        ]
      : []),
    ...(kimiInstallDir ? [joinPathForHost(kimiInstallDir, 'bin'), kimiInstallDir] : []),
    userProfile ? joinPathForHost(userProfile, '.volta', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.fnm', 'aliases', 'default') : '',
    userProfile ? joinPathForHost(userProfile, '.bun', 'bin') : '',
    userProfile ? joinPathForHost(userProfile, '.cargo', 'bin') : '',
    scoop ? joinPathForHost(scoop, 'shims') : '',
    userProfile ? joinPathForHost(userProfile, 'scoop', 'shims') : '',
    codexInstallDir,
    nvmSymlink,
    'C:\\nvm4w\\nodejs',
    joinPathForHost(programData, 'chocolatey', 'bin'),
    scoopGlobal ? joinPathForHost(scoopGlobal, 'shims') : '',
    joinPathForHost(programData, 'scoop', 'shims'),
    voltaHome ? joinPathForHost(voltaHome, 'bin') : '',
    pnpmHome,
    bunInstall ? joinPathForHost(bunInstall, 'bin') : '',
    miseDataDir ? joinPathForHost(miseDataDir, 'shims') : '',
    ...(fnmDir ? [joinPathForHost(fnmDir, 'aliases', 'default')] : []),
    ...findWindowsFnmVersionedBinDirs([
      fnmDir,
      appData ? joinPathForHost(appData, 'fnm') : '',
      localAppData ? joinPathForHost(localAppData, 'fnm') : '',
      userProfile ? joinPathForHost(userProfile, '.fnm') : '',
    ]),
    ...findWindowsMiseNodeBinDirs([
      miseDataDir,
      localAppData ? joinPathForHost(localAppData, 'mise') : '',
    ]),
    ...(localAppData ? findWindowsCodexDesktopBinDirs(localAppData) : []),
    ...findWindowsCodexMsixBinDirs(
      localAppData,
      [programFilesW6432, programFiles].filter(Boolean),
      env,
    ),
  ].filter(Boolean);
}

/**
 * Canonical POSIX (macOS / Linux) standard CLI & runtime install directories.
 * Single source of truth shared by passive capability scanning (`resolvePlatformScanEnv`),
 * inline runtime PATH enrichment (`buildEnrichedLocalInlinePath`), and Tauri Rust sidecar
 * PATH enrichment (`posix_standard_cli_dirs` in `apps/desktop/src-tauri/src/sidecar.rs`).
 */
export function resolvePosixStandardCliDirs(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: Exclude<NodeJS.Platform, 'win32'>,
  opts: ResolvePlatformScanEnvOptions = {},
): string[] {
  const posixHome = homeDir?.trim() || readEnvVar(env, 'HOME', platform)?.trim() || '';
  const codexInstallDir = readEnvVar(env, 'CODEX_INSTALL_DIR', platform)?.trim() || '';
  const kimiInstallDir = readEnvVar(env, 'KIMI_INSTALL_DIR', platform)?.trim() || '';
  const piAgentDir =
    readEnvVar(env, 'OAR_PI_AGENT_DIR', platform)?.trim() ||
    readEnvVar(env, 'PI_CODING_AGENT_DIR', platform)?.trim() ||
    (posixHome ? joinPathForHost(posixHome, '.pi', 'agent') : '');
  const rawFnmDir = readEnvVar(env, 'FNM_DIR', platform)?.trim() || '';
  const fnmDir = rawFnmDir && path.posix.isAbsolute(rawFnmDir) ? rawFnmDir : '';
  const rawXdgDataHome = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim() || '';
  const xdgDataHome = rawXdgDataHome && path.posix.isAbsolute(rawXdgDataHome) ? rawXdgDataHome : '';
  const readAbsolutePosixEnvDir = (key: string): string => {
    const val = readEnvVar(env, key, platform)?.trim() || '';
    return val && path.posix.isAbsolute(val) ? val : '';
  };
  const miseDataDir = readAbsolutePosixEnvDir('MISE_DATA_DIR');
  const asdfDataDir = readAbsolutePosixEnvDir('ASDF_DATA_DIR');
  const asdfDir = readAbsolutePosixEnvDir('ASDF_DIR');
  const voltaHome = readAbsolutePosixEnvDir('VOLTA_HOME');
  const pnpmHome = readAbsolutePosixEnvDir('PNPM_HOME');
  const bunInstall = readAbsolutePosixEnvDir('BUN_INSTALL');
  const homebrewPrefix = readAbsolutePosixEnvDir('HOMEBREW_PREFIX');
  const dirs: string[] = [];

  if (posixHome) {
    dirs.push(
      joinPathForHost(posixHome, '.local', 'bin'),
      joinPathForHost(posixHome, '.gemini', 'bin'),
      joinPathForHost(posixHome, '.gemini', 'antigravity-cli', 'bin'),
      joinPathForHost(posixHome, '.npm-global', 'bin'),
      joinPathForHost(posixHome, '.claude', 'bin'),
      joinPathForHost(posixHome, '.claude', 'local'),
      joinPathForHost(posixHome, '.opencode', 'bin'),
      joinPathForHost(posixHome, '.kimi-code', 'bin'),
      joinPathForHost(posixHome, '.antigravity', 'bin'),
      joinPathForHost(posixHome, '.antigravity', 'antigravity', 'bin'),
      ...(piAgentDir
        ? [joinPathForHost(piAgentDir, 'install'), joinPathForHost(piAgentDir, 'install', 'bin')]
        : []),
      ...(platform === 'darwin'
        ? [
            joinPathForHost(posixHome, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin'),
            joinPathForHost(posixHome, 'Library', 'pnpm'),
          ]
        : []),
      joinPathForHost(posixHome, '.local', 'share', 'pnpm'),
      joinPathForHost(posixHome, '.volta', 'bin'),
      joinPathForHost(posixHome, '.asdf', 'shims'),
      joinPathForHost(posixHome, '.local', 'share', 'mise', 'shims'),
      joinPathForHost(posixHome, '.fnm', 'current', 'bin'),
      joinPathForHost(posixHome, '.fnm', 'aliases', 'default', 'bin'),
      joinPathForHost(posixHome, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
      ...(platform === 'darwin'
        ? [joinPathForHost(posixHome, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin')]
        : []),
      joinPathForHost(posixHome, '.bun', 'bin'),
      joinPathForHost(posixHome, '.cargo', 'bin'),
      joinPathForHost(posixHome, 'go', 'bin'),
      joinPathForHost(posixHome, '.yarn', 'bin'),
      joinPathForHost(posixHome, '.config', 'yarn', 'global', 'node_modules', '.bin'),
      joinPathForHost(posixHome, '.nix-profile', 'bin'),
      joinPathForHost(posixHome, 'bin'),
    );
  }
  dirs.push(
    ...findNvmBinDirs(posixHome, env, platform),
    ...findFnmVersionedBinDirs(posixHome, env, platform),
    ...findMiseNodeBinDirs(posixHome, env, platform),
    ...findAsdfNodeBinDirs(posixHome, env, platform),
  );
  if (miseDataDir) {
    dirs.push(joinPathForHost(miseDataDir, 'shims'));
  }
  if (asdfDataDir) {
    dirs.push(joinPathForHost(asdfDataDir, 'shims'));
  }
  if (asdfDir) {
    dirs.push(joinPathForHost(asdfDir, 'shims'));
  }
  if (voltaHome) {
    dirs.push(joinPathForHost(voltaHome, 'bin'));
  }
  if (pnpmHome) {
    dirs.push(pnpmHome);
  }
  if (bunInstall) {
    dirs.push(joinPathForHost(bunInstall, 'bin'));
  }
  if (homebrewPrefix) {
    dirs.push(joinPathForHost(homebrewPrefix, 'bin'), joinPathForHost(homebrewPrefix, 'sbin'));
  }
  if (fnmDir) {
    dirs.push(joinPathForHost(fnmDir, 'aliases', 'default', 'bin'));
  }
  if (xdgDataHome) {
    const xdgFnmDir = joinPathForHost(xdgDataHome, 'fnm', 'aliases', 'default', 'bin');
    if (!dirs.includes(xdgFnmDir)) {
      dirs.push(xdgFnmDir);
    }
  }
  if (codexInstallDir) {
    dirs.push(codexInstallDir);
  }
  if (kimiInstallDir) {
    dirs.push(joinPathForHost(kimiInstallDir, 'bin'), kimiInstallDir);
  }
  if (!posixHome && piAgentDir) {
    dirs.push(joinPathForHost(piAgentDir, 'install'), joinPathForHost(piAgentDir, 'install', 'bin'));
  }

  const includeSystemDirs = opts.includeSystemDirs ?? shouldScanSystemDirs(env, platform);
  if (includeSystemDirs) {
    if (platform === 'darwin') {
      dirs.push(
        '/opt/homebrew/opt/node@24/bin',
        '/opt/homebrew/opt/node@22/bin',
        '/opt/homebrew/opt/node@20/bin',
        '/usr/local/opt/node@24/bin',
        '/usr/local/opt/node@22/bin',
        '/usr/local/opt/node@20/bin',
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        '/opt/local/bin',
        '/nix/var/nix/profiles/default/bin',
        '/Applications/Antigravity.app/Contents/Resources/app/bin',
      );
    } else {
      dirs.push(
        '/usr/local/bin',
        '/snap/bin',
        '/home/linuxbrew/.linuxbrew/bin',
        '/nix/var/nix/profiles/default/bin',
      );
    }
  }

  // Bundled macOS desktop-app Codex & Claude Desktop CLI fallbacks placed after standalone/system
  // CLI dirs so standalone user/Homebrew/MacPorts/Nix installs always take precedence.
  if (platform === 'darwin') {
    if (posixHome) {
      dirs.push(
        joinPathForHost(posixHome, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex-cli', 'bin'),
        joinPathForHost(posixHome, 'Applications', 'Codex.app', 'Contents', 'Resources'),
        joinPathForHost(posixHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin'),
        joinPathForHost(posixHome, 'Applications', 'ChatGPT.app', 'Contents', 'Resources'),
        ...findMacosClaudeDesktopCliDirs(posixHome),
      );
    }
    if (includeSystemDirs) {
      dirs.push(
        '/Applications/Codex.app/Contents/Resources/codex-cli/bin',
        '/Applications/Codex.app/Contents/Resources',
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
        '/Applications/ChatGPT.app/Contents/Resources',
      );
    }
  }
  return dirs;
}

/**
 * Augments `env` with canonical per-user (and OS-standard) CLI install directories so GUI-launched
 * desktop shells and terminal CLI sessions discover identical local runtimes without mutating the
 * caller's environment object.
 *
 * - Windows (`win32`): appends canonical directories from `resolveWindowsStandardCliDirs`
 *   (including OAR-verified `%LOCALAPPDATA%\agy\bin`, `%LOCALAPPDATA%\devin\cli\bin`, `APPDATA\npm`,
 *   `Programs\*`, `WinGet\Links`, `pnpm`, `scoop\shims`, `.bun\bin`, `.cargo\bin`, `.volta\bin`,
 *   `CODEX_INSTALL_DIR`, `NVM_SYMLINK`) and ensures canonical `PATHEXT`.
 * - macOS (`darwin`) / Linux (`linux`): appends canonical directories from
 *   `resolvePosixStandardCliDirs` (including user-scoped home bin directories, up to 16 semver-sorted
 *   NVM node bin dirs, `CODEX_INSTALL_DIR`, and OS-standard Homebrew / `/usr/local/bin` /
 *   `Antigravity.app` directories regardless of minimal GUI `PATH`).
 */
export function resolvePlatformScanEnv(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform = process.platform,
  opts: ResolvePlatformScanEnvOptions = {},
): NodeJS.ProcessEnv {
  if (platform === 'win32') {
    const extraDirs = [...(opts.runtimeDirs ?? []), ...resolveWindowsStandardCliDirs(env, homeDir)];

    const existingPath = readPathEnv(env, 'win32');
    const existingEntries = existingPath
      .split(';')
      .map((entry) => entry.trim())
      .filter(Boolean);

    const seen = new Set<string>();
    const merged: string[] = [];
    for (const dir of [...existingEntries, ...extraDirs]) {
      const key = dir.replace(/[\\/]+$/, '').toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(dir);
    }

    const pathext = ensureWindowsPathextWithPs1(readEnvVar(env, 'PATHEXT', 'win32'));
    const cleanedEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(env)) {
      if (/^path$/i.test(k) || /^pathext$/i.test(k)) continue;
      cleanedEnv[k] = v;
    }
    return {
      ...cleanedEnv,
      PATH: merged.join(';'),
      PATHEXT: pathext,
    };
  }

  const existingPath = readEnvVar(env, 'PATH', platform) ?? '';
  const existingEntries = existingPath
    .split(':')
    .map((entry) => entry.trim())
    .filter(Boolean);

  const extraDirs = [...(opts.runtimeDirs ?? []), ...resolvePosixStandardCliDirs(env, homeDir, platform, opts)];
  if (extraDirs.length === 0) return env;

  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of [...existingEntries, ...extraDirs]) {
    const key = dir.replace(/\/+$/, '') || '/';
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(dir);
  }

  return {
    ...env,
    PATH: merged.join(':'),
  };
}

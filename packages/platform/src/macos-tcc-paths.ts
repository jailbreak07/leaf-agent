// Pure, zero-I/O macOS TCC-protected path guard.
// Single source of truth consumed by @leaf/node history-takeover
// and @leaf/gateway (discovery-snapshot) so passive/cold-start scans never trigger
// macOS TCC permission prompts on protected user or volume directories.

import path from 'node:path';

/**
 * Home-relative directories protected by macOS TCC (Transparency, Consent, and Control)
 * where even a single `stat`/`lstat`/`realpath`/`opendir` can trigger a blocking OS prompt.
 */
export const MACOS_TCC_PROTECTED_HOME_SUBPATHS: readonly string[] = Object.freeze([
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
  'Library/Mobile Documents',
  'Library/CloudStorage',
]);

/**
 * Absolute root prefixes protected by macOS TCC (Removable / Network Volumes).
 */
export const MACOS_TCC_PROTECTED_ABSOLUTE_PREFIXES: readonly string[] = Object.freeze([
  '/Volumes',
]);

function normalizePosixNoIo(rawPath: string): string {
  const unified = rawPath.trim().replace(/\\/g, '/');
  if (!unified) return '';
  const normalized = path.posix.normalize(unified);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

// Lexical comparison only. Keep the original spelling for I/O and display.
// Fold after NFC so composed and decomposed filenames have the same key.
export function normalizeMacosPathKey(value: string): string {
  return value.normalize('NFC').toLowerCase()
    // Lowercasing alone leaves sharp S and final sigma distinct from their folded forms.
    .replace(/ß/g, 'ss').replace(/ς/g, 'σ')
    .replace(/^\/private\/(?=(?:tmp|var)(?:\/|$))/, '/');
}

function tccPathKey(normalized: string): string {
  // Strip the data-volume prefix first, including for /System/Volumes/Data/private/var.
  return normalizeMacosPathKey(normalized.replace(/^\/System\/Volumes\/Data(?=\/|$)/i, '') || '/');
}

function isEqualOrSubpathLower(targetLower: string, rootLower: string): boolean {
  if (!rootLower) return false;
  if (rootLower === '/') return targetLower.startsWith('/');
  return targetLower === rootLower || targetLower.startsWith(`${rootLower}/`);
}

export interface MacosTccPathOptions {
  homeDir?: string;
  platform?: NodeJS.Platform;
}

/**
 * Returns `true` when `targetPath` falls inside a macOS TCC-protected directory
 * (such as `~/Desktop`, `~/Documents`, `~/Downloads`, `~/Pictures`, `~/Movies`,
 * `~/Music`, `~/Library/Mobile Documents`, `~/Library/CloudStorage`, or `/Volumes/*`).
 *
 * Strictly pure string/path normalization (zero filesystem syscalls), safe to call
 * BEFORE `statSync`/`lstatSync`/`realpathSync`/`readdirSync`/`opendir`.
 * Always returns `false` when `platform !== 'darwin'`.
 */
export function isMacosTccProtectedPath(
  targetPath: string,
  opts: MacosTccPathOptions = {},
): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return false;

  const trimmed = targetPath.trim();
  if (!trimmed) return false;

  const trimmedHome = opts.homeDir?.trim() ?? '';
  let candidate = trimmed;
  if (trimmedHome && (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\'))) {
    candidate = candidate === '~' ? trimmedHome : `${trimmedHome}/${candidate.slice(2)}`;
  }

  const normalized = normalizePosixNoIo(
    candidate.startsWith('/') ? candidate : path.resolve(candidate),
  );
  if (!normalized) return false;

  const targetLower = tccPathKey(normalized);

  for (const absPrefix of MACOS_TCC_PROTECTED_ABSOLUTE_PREFIXES) {
    const absLower = normalizePosixNoIo(absPrefix).toLowerCase();
    if (isEqualOrSubpathLower(targetLower, absLower)) {
      return true;
    }
  }

  if (trimmedHome) {
    const normHome = normalizePosixNoIo(
      trimmedHome.startsWith('/') ? trimmedHome : path.resolve(trimmedHome),
    );
    const homeLower = tccPathKey(normHome);
    if (homeLower && homeLower !== '/') {
      for (const sub of MACOS_TCC_PROTECTED_HOME_SUBPATHS) {
        const protectedLower = `${homeLower}/${sub.toLowerCase()}`;
        if (isEqualOrSubpathLower(targetLower, protectedLower)) {
          return true;
        }
      }
    }
  }

  return false;
}

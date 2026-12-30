// Bounded TTL quarantine for CLI runtime auth failures and CLI probe disk cache invalidation.

import fs from 'node:fs';
import path from 'node:path';
import { normalizeCliCatalogId } from '../../scan/cli-models.ts';
import { DEFAULT_CLI_AUTH_CACHE_TTL_MS, invalidateCliProbeDiskCache } from '../../scan/cli-probe-cache.ts';
import type { DiscoveryContext } from '../types.ts';
import type { CliDriverSpec } from './cli-contracts.ts';

const MAX_CLI_AUTH_QUARANTINE_ENTRIES = 64;
const cliRuntimeAuthFailureQuarantine = new Map<string, number>();

function canonicalizePathForQuarantineKey(rawPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const normalized = path.win32.normalize(rawPath);
    if (process.platform === 'win32') {
      try {
        return fs.realpathSync.native(normalized).toLowerCase();
      } catch {
        // Fall back to lexical normalization when path does not exist on host.
      }
    }
    return normalized.toLowerCase();
  }
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function buildCliAuthQuarantineKey(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
): string {
  const normBin = canonicalizePathForQuarantineKey(binaryPath, ctx.platform);
  const normHome = canonicalizePathForQuarantineKey(ctx.homeDir, ctx.platform);
  return `${driverId}|${ctx.platform}|${normBin}|${normHome}`;
}

export function recordCliRuntimeAuthFailure(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
  nowMs: number,
): void {
  for (const [k, exp] of cliRuntimeAuthFailureQuarantine) {
    if (exp <= nowMs) cliRuntimeAuthFailureQuarantine.delete(k);
  }
  const key = buildCliAuthQuarantineKey(driverId, binaryPath, ctx);
  cliRuntimeAuthFailureQuarantine.delete(key);
  if (cliRuntimeAuthFailureQuarantine.size >= MAX_CLI_AUTH_QUARANTINE_ENTRIES) {
    const oldest = cliRuntimeAuthFailureQuarantine.keys().next().value;
    if (oldest !== undefined) cliRuntimeAuthFailureQuarantine.delete(oldest);
  }
  cliRuntimeAuthFailureQuarantine.set(key, nowMs + DEFAULT_CLI_AUTH_CACHE_TTL_MS);
}

export function clearCliRuntimeAuthFailure(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
): void {
  cliRuntimeAuthFailureQuarantine.delete(buildCliAuthQuarantineKey(driverId, binaryPath, ctx));
}

export function isCliRuntimeAuthQuarantined(
  driverId: CliDriverSpec['id'],
  binaryPath: string,
  ctx: DiscoveryContext,
  nowMs: number,
): boolean {
  const key = buildCliAuthQuarantineKey(driverId, binaryPath, ctx);
  const expiresAt = cliRuntimeAuthFailureQuarantine.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= nowMs) {
    cliRuntimeAuthFailureQuarantine.delete(key);
    return false;
  }
  return true;
}

export function invalidateCliAuthProbeCaches(
  driverId: CliDriverSpec['id'],
  ctx: DiscoveryContext,
  nowMs: number,
): void {
  const candidateIds = new Set<string>([driverId, `cli-${driverId}`]);
  const canonical = normalizeCliCatalogId(driverId);
  if (canonical) candidateIds.add(canonical);
  for (const cliId of candidateIds) {
    invalidateCliProbeDiskCache({
      cliId,
      env: ctx.env,
      homeDir: ctx.homeDir,
      platform: ctx.platform,
      now: () => nowMs,
    });
  }
}

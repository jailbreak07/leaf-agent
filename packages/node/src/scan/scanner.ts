// Top-level <2s read-only passive local node capability scanner & manifest builder.

import os from 'node:os';
import { findSecretViolation } from '../../../platform/src/index.ts';
import { MAX_CAPABILITY_MANIFEST_BYTES } from '../protocol.ts';
import {
  scanCodingClisAsync,
  scanDesktopCapabilities,
  scanLocalModels,
} from './local-probes.ts';
import { resolveHomeDir } from './platform-paths.ts';
import type {
  NodeCapabilitiesConfig,
  NodeCapabilitySummary,
  NodeScanOptions,
  NodeScanSummary,
} from './types.ts';

export class ManifestSecurityError extends Error {
  readonly code: 'SECRET_VIOLATION' | 'MANIFEST_TOO_LARGE';

  constructor(code: 'SECRET_VIOLATION' | 'MANIFEST_TOO_LARGE', message: string) {
    super(message);
    this.name = 'ManifestSecurityError';
    this.code = code;
  }
}

/**
 * Runs the supported passive readiness probes. The scan intentionally stays within
 * Leaf-owned process and loopback state. It does not inspect third-party MCP files,
 * browser profile databases, or arbitrary Git repositories.
 */
export async function scanLocalNodeCapabilities(opts: NodeScanOptions = {}): Promise<NodeScanSummary> {
  const now = opts.now ?? (() => Date.now());
  const startedAt = now();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = resolveHomeDir({ homeDir: opts.homeDir, env, platform });
  const arch = opts.arch ?? process.arch;
  const hostName = opts.hostName ?? os.hostname();

  const localModelTimeoutMs = Math.min(
    opts.localModelTimeoutMs ?? 350,
    opts.timeoutMs !== undefined ? Math.max(50, Math.min(opts.timeoutMs, 400)) : 400,
  );

  // Start async local model & parallel CLI auth probes immediately while running fast synchronous passive fs scans
  const localModelsPromise = scanLocalModels({
    env,
    platform,
    skipLocalModels: opts.skipLocalModels,
    localModelTimeoutMs,
    fetchFn: opts.fetchFn,
    ollamaBaseUrl: opts.ollamaBaseUrl,
    lmStudioBaseUrl: opts.lmStudioBaseUrl,
    now,
  });

  const codingClisPromise = scanCodingClisAsync({
    homeDir,
    env,
    platform,
    includeSystemDirs: opts.includeSystemDirs,
    cliAuthProbe: opts.cliAuthProbe,
    skipCliAuthProbe: opts.skipCliAuthProbe,
    cliAuthProbeTimeoutMs: opts.cliAuthProbeTimeoutMs,
    cliScanDeadlineMs: opts.cliScanDeadlineMs,
    preserveAmbientProviderKeys: opts.preserveAmbientProviderKeys,
  });
  const desktopCapabilities = scanDesktopCapabilities({ platform, env });

  const [codingClis, localModels] = await Promise.all([codingClisPromise, localModelsPromise]);
  const durationMs = Math.max(0, now() - startedAt);

  return {
    schemaVersion: 1,
    scannedAt: startedAt,
    durationMs,
    platform,
    arch,
    hostName,
    codingClis,
    localModels,
    desktopCapabilities,
    errors: [],
  };
}

export function buildCapabilitySummaryFromScan(
  scan: NodeScanSummary,
): NodeCapabilitySummary {
  return {
    codingClis: scan.codingClis.map((c) => ({
      id: c.id,
      found: c.found,
      hasCredentialFile: c.hasCredentialFile,
      authStatus: c.authStatus,
      ...(c.ideDetected ? { ideDetected: true } : {}),
    })),
    localModels: scan.localModels.map((m) => ({
      provider: m.provider,
      reachable: m.reachable,
      models: [...m.models],
    })),
    desktopCapabilities: scan.desktopCapabilities
      .filter((d) => d.available)
      .map((d) => d.id)
      .sort(),
  };
}

export function localModelCapabilities(localModels: NodeCapabilitySummary['localModels']): string[] {
  const caps: string[] = [];
  for (const lm of localModels) {
    if (!lm.reachable || !lm.models.length) continue;
    caps.push(`local-model:${lm.provider}`);
    for (const modelName of lm.models.slice(0, 8)) {
      const clean = typeof modelName === 'string' ? modelName.trim() : '';
      if (clean) caps.push(`local-model:${lm.provider}:${clean}`);
    }
  }
  return caps;
}

export function extractAdvertisedCapabilities(config: NodeCapabilitiesConfig): string[] {
  const caps = new Set<string>();

  if (config.tiers.tier1Safe) {
    for (const cli of config.summary.codingClis) {
      if (cli.found) caps.add(`cli:${cli.id}`);
    }
    for (const cap of localModelCapabilities(config.summary.localModels)) caps.add(cap);
  }

  if (config.tiers.tier2LocalCredentials) {
    for (const cli of config.summary.codingClis) {
      if (cli.found && cli.hasCredentialFile) caps.add(`cli-auth:${cli.id}`);
    }
  }

  if (config.tiers.tier4DesktopControl) {
    caps.add('desktop:control');
    for (const capId of config.summary.desktopCapabilities) {
      caps.add(capId);
    }
  }

  return [...caps].sort();
}

/**
 * Builds a compact, verified `capabilityManifest` object ready for `node.hello` / `node.heartbeat`.
 * Fail-closed: rejects if `findSecretViolation()` detects any secret or if > 64 KiB.
 */
export function buildNodeCapabilityManifest(
  config: NodeCapabilitiesConfig,
  turnCapabilities?: Record<string, string[]>,
): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    ...(turnCapabilities ? { turnCapabilities } : {}),
    schemaVersion: 1,
    manifestRev: config.manifestRev,
    updatedAt: config.updatedAt,
    maxConcurrency: config.maxConcurrency,
    tiers: { ...config.tiers },
    codingClis: config.summary.codingClis.map((c) => ({ ...c })),
    localModels: config.summary.localModels.map((m) => ({ ...m, models: [...m.models] })),
    desktopCapabilities: config.tiers.tier4DesktopControl
      ? [...config.summary.desktopCapabilities]
      : [],
  };

  const secretHit = findSecretViolation(manifest, 'capabilityManifest');
  if (secretHit) {
    throw new ManifestSecurityError('SECRET_VIOLATION', secretHit);
  }
  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  if (bytes > MAX_CAPABILITY_MANIFEST_BYTES) {
    throw new ManifestSecurityError(
      'MANIFEST_TOO_LARGE',
      `capabilityManifest exceeds ${MAX_CAPABILITY_MANIFEST_BYTES} bytes (${bytes})`,
    );
  }
  return manifest;
}

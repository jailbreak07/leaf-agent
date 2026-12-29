import fs from 'node:fs';
import path from 'node:path';
import { isNormalizedRepoRelPath } from '../run-ratchets.mjs';

export const CRITICAL_CONTRACTS_MANIFEST_REL_PATH = 'test/ratchets/critical-contracts.json';

export interface CriticalContractEntry {
  readonly path: string;
  readonly why: string;
  readonly requiredInvariants: readonly string[];
}

export interface CriticalContractsManifest {
  readonly version: number;
  readonly files: readonly CriticalContractEntry[];
}

/**
 * Loads the repository's authoritative `test/ratchets/critical-contracts.json` manifest from `targetRepo`.
 * Returns `null` when no manifest exists (keeps external repos and dummy test repos friction-free),
 * and fails closed on malformed JSON or invalid schema so broken manifests never silently disarm checks.
 */
export function loadCriticalContractsManifest(targetRepo: string): CriticalContractsManifest | null {
  const manifestPath = path.join(targetRepo, CRITICAL_CONTRACTS_MANIFEST_REL_PATH);
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: expected top-level JSON object`);
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.version !== 'number' || !Number.isInteger(rec.version) || rec.version < 1) {
    throw new Error(`Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: expected positive integer "version"`);
  }
  if (!Array.isArray(rec.files)) {
    throw new Error(`Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: expected "files" array`);
  }
  const seen = new Set<string>();
  const files: CriticalContractEntry[] = [];
  for (let i = 0; i < rec.files.length; i += 1) {
    const item = rec.files[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: files[${i}] must be an object`);
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.path !== 'string' || !isNormalizedRepoRelPath(entry.path)) {
      throw new Error(
        `Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: files[${i}].path must be a normalized POSIX relative path`,
      );
    }
    if (seen.has(entry.path)) {
      throw new Error(
        `Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: duplicate protected path "${entry.path}"`,
      );
    }
    if (typeof entry.why !== 'string' || !entry.why.trim()) {
      throw new Error(
        `Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: files[${i}].why must be a non-empty string`,
      );
    }
    let requiredInvariants: string[] = [];
    if (entry.requiredInvariants !== undefined) {
      if (
        !Array.isArray(entry.requiredInvariants) ||
        entry.requiredInvariants.some((inv) => typeof inv !== 'string' || !inv.trim())
      ) {
        throw new Error(
          `Invalid ${CRITICAL_CONTRACTS_MANIFEST_REL_PATH}: files[${i}].requiredInvariants must be an array of non-empty strings`,
        );
      }
      requiredInvariants = entry.requiredInvariants.map((inv) => inv.trim());
    }
    seen.add(entry.path);
    files.push({
      path: entry.path,
      why: entry.why.trim(),
      requiredInvariants,
    });
  }
  return { version: rec.version, files };
}

export function matchCriticalContractPaths(
  changedPaths: readonly string[],
  manifest: CriticalContractsManifest | null,
): CriticalContractEntry[] {
  if (!manifest || manifest.files.length === 0 || changedPaths.length === 0) return [];
  const changed = new Set(changedPaths.map((p) => p.replaceAll('\\', '/')));
  return manifest.files
    .filter((entry) => changed.has(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path));
}

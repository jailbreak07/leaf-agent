import fs from 'node:fs';
import path from 'node:path';
import {
  PolicyStore,
  findSecretViolation,
  nonEmpty,
  readEnvVar,
  readJsonObjectSafe,
  redactSecrets,
  setDefaultProviderInKeyFile,
  upsertProviderKeyInFile,
  withFileLockSync,
  writeAtomicPrivateFileSync,
  type SetupApiMode,
  type SetupApiProvider,
} from '../shared.ts';

export function assertSafeParentDirForWriteSync(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to write inside symlink or non-directory "${dir}"`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

export function assertRegularOrMissingConfigTargetSync(filePath: string): void {
  assertSafeParentDirForWriteSync(path.dirname(filePath));
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to overwrite symlink or non-regular config file "${filePath}"`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

export interface CorruptSetupConfigEntry {
  readonly filePath: string;
  readonly basename: string;
  readonly error: string;
}

export function inspectCorruptSetupConfigFiles(opts: {
  providerKeysPath: string;
  settingsPath: string;
  policyPath: string;
  env: NodeJS.ProcessEnv;
}): CorruptSetupConfigEntry[] {
  const corrupt: CorruptSetupConfigEntry[] = [];

  const keysRes = readJsonObjectSafe(opts.providerKeysPath);
  const keysBadProviders =
    keysRes.exists &&
    keysRes.ok &&
    keysRes.data.providers !== undefined &&
    (typeof keysRes.data.providers !== 'object' ||
      keysRes.data.providers === null ||
      Array.isArray(keysRes.data.providers));
  if (keysRes.exists && (!keysRes.ok || keysBadProviders)) {
    corrupt.push({
      filePath: opts.providerKeysPath,
      basename: path.basename(opts.providerKeysPath),
      error: keysRes.error ?? 'invalid "providers" field',
    });
  }

  const settingsRes = readJsonObjectSafe(opts.settingsPath);
  if (settingsRes.exists && !settingsRes.ok) {
    corrupt.push({
      filePath: opts.settingsPath,
      basename: path.basename(opts.settingsPath),
      error: settingsRes.error ?? 'corrupt file',
    });
  }

  const policyRes = readJsonObjectSafe(opts.policyPath);
  if (policyRes.exists && !policyRes.ok) {
    corrupt.push({
      filePath: opts.policyPath,
      basename: path.basename(opts.policyPath),
      error: policyRes.error ?? 'corrupt file',
    });
  } else if (policyRes.exists && policyRes.ok) {
    const snap = new PolicyStore({
      policyFilePath: opts.policyPath,
      env: opts.env,
      warnStream: { write: () => true },
    }).getSnapshot();
    if (snap.lastError) {
      corrupt.push({
        filePath: opts.policyPath,
        basename: path.basename(opts.policyPath),
        error: redactSecrets(snap.lastError),
      });
    }
  }

  return corrupt;
}

export function applySettingsPatchInMemory(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  for (const [k, v] of Object.entries(patch)) {
    const violation = findSecretViolation(v, k);
    if (violation) throw new Error(`Refusing to write secret to settings.json: ${violation}`);
  }
  const next: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next;
}

export function writeSettingsPatchAtomic(settingsPath: string, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    const violation = findSecretViolation(v, k);
    if (violation) throw new Error(`Refusing to write secret to settings.json: ${violation}`);
  }
  const dir = path.dirname(settingsPath);
  assertSafeParentDirForWriteSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeParentDirForWriteSync(dir);
  withFileLockSync(`${settingsPath}.lock`, () => {
    const existing = readJsonObjectSafe(settingsPath);
    if (existing.exists && !existing.ok) {
      throw new Error(
        `Refusing to overwrite invalid settings.json (${existing.error ?? 'corrupt file'})`,
      );
    }
    const next: Record<string, unknown> = { ...existing.data };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    writeAtomicPrivateFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o644,
      dirMode: 0o700,
      ensureDir: true,
      verifyParentStrict: true,
    });
  });
}

export function upsertSetupProviderKeyFile(
  providerKeysPath: string,
  entry: {
    provider: SetupApiProvider;
    onlyIfAbsent?: boolean;
    apiKey?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
    clearBaseUrl?: boolean;
    apiMode?: SetupApiMode;
    model?: string;
  },
): void {
  upsertProviderKeyInFile(providerKeysPath, entry, {
    strictPermissions: false,
    setActive: true,
    onlyIfAbsent: Boolean(entry.onlyIfAbsent),
  });
}

export function setSetupDefaultProviderInKeyFile(providerKeysPath: string, provider: SetupApiProvider): boolean {
  return setDefaultProviderInKeyFile(providerKeysPath, provider, {
    strictPermissions: false,
    requireProviderEntry: false,
  });
}

export function assertNotSilentProductionOverwrite(opts: {
  explicitDataDir: boolean;
  force: boolean;
  dataDir: string;
  policyPath: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): void {
  if (opts.explicitDataDir || opts.force) return;

  const inheritedEnvVar = nonEmpty(readEnvVar(opts.env, 'LEAF_DATA_DIR', opts.platform))
    ? 'LEAF_DATA_DIR'
    : nonEmpty(readEnvVar(opts.env, 'LEAF_POLICY_FILE', opts.platform))
      ? 'LEAF_POLICY_FILE'
      : nonEmpty(readEnvVar(opts.env, 'LEAF_POLICY_PATH', opts.platform))
        ? 'LEAF_POLICY_PATH'
        : undefined;
  if (!inheritedEnvVar) return;

  const policyRes = readJsonObjectSafe(opts.policyPath);
  if (!policyRes.exists || !policyRes.ok) return;

  const rawRevision = policyRes.data.revision;
  const hasHighRevision = typeof rawRevision === 'number' && Number.isFinite(rawRevision) && rawRevision > 1;
  const rawRuntimePolicy = policyRes.data.runtimePolicy;
  const hasRuntimePolicy =
    rawRuntimePolicy !== undefined &&
    rawRuntimePolicy !== null &&
    typeof rawRuntimePolicy === 'object' &&
    !Array.isArray(rawRuntimePolicy) &&
    Object.keys(rawRuntimePolicy as Record<string, unknown>).length > 0;

  if (!hasHighRevision && !hasRuntimePolicy) return;

  const reasons: string[] = [];
  if (hasHighRevision) reasons.push(`revision=${rawRevision}`);
  if (hasRuntimePolicy) reasons.push('runtimePolicy configured');
  throw new Error(
    `Refusing to silently overwrite initialized config in "${opts.dataDir}" (inherited from ${inheritedEnvVar}; ${opts.policyPath} has ${reasons.join(', ')}). Pass --data-dir "${opts.dataDir}" to confirm this target, --data-dir <other-dir> to isolate, or --force to overwrite.`,
  );
}

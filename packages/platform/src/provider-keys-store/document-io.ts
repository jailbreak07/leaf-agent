// Hardened 0600 file I/O, symlink/lock verification, document hydration, and atomic persistence
// for provider-keys.json.

import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../file-lock.ts';
import {
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from '../fs-atomic-private.ts';
import { redactSecrets } from '../secret-guard.ts';
import { findProviderBlock } from './block-merge.ts';
import {
  MAX_PROVIDER_KEYS_FILE_BYTES,
  PROVIDER_KEYS_DIR_MODE,
  PROVIDER_KEYS_FILE_MODE,
  ProviderKeysStoreError,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  normalizeCustomProfileId,
  stripLeadingUtf8Bom,
  type ReadProviderKeysOptions,
  type StagedProviderEntry,
  type StoredProviderBlock,
  type StoredProviderKeysDocument,
} from './types-and-normalize.ts';

export function assertSafeProviderKeysParentDirSync(dir: string, allowMissing: boolean): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err: unknown) {
    if (allowMissing && (err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to verify provider-keys directory "${dir}"`, err);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to access symlink or non-regular provider-keys directory "${dir}"`,
    );
  }
}

export function prepareProviderKeysParentDirSync(filePath: string): void {
  const dir = path.dirname(filePath);
  assertSafeProviderKeysParentDirSync(dir, true);
  fs.mkdirSync(dir, { recursive: true, mode: PROVIDER_KEYS_DIR_MODE });
  assertSafeProviderKeysParentDirSync(dir, false);
}

export function withProviderKeysFileLockSync<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  try {
    const lockSt = fs.lstatSync(lockPath);
    if (lockSt.isSymbolicLink() || !lockSt.isFile()) {
      throw new ProviderKeysStoreError(
        409,
        'CONFLICT',
        `Refusing to use symlink or non-regular provider-keys lock file "${lockPath}"`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof ProviderKeysStoreError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to inspect provider-keys lock "${lockPath}"`, err);
    }
  }
  return withFileLockSync(lockPath, fn);
}

export function isRegularFileSync(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function extractPlainStagedRecord(
  staged: unknown,
): Record<string, StagedProviderEntry> | undefined {
  if (!isPlainRecord(staged)) return undefined;
  const out: Record<string, StagedProviderEntry> = {};
  for (const [k, v] of Object.entries(staged)) {
    if (!UNSAFE_OBJECT_KEYS.has(k) && isPlainRecord(v)) {
      out[k] = v as unknown as StagedProviderEntry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readProviderKeysDocumentStrictSync(
  filePath: string,
  opts: ReadProviderKeysOptions = {},
): { exists: boolean; doc: StoredProviderKeysDocument } {
  const strictPermissions = opts.strictPermissions !== false;
  let rawText: string;
  try {
    rawText = readRegularFileStrictSync(filePath, {
      maxBytes: opts.maxBytes ?? MAX_PROVIDER_KEYS_FILE_BYTES,
      forbidHardlinks: true,
      forbiddenModeMask: strictPermissions ? 0o077 : 0,
      ...(opts.platform ? { platform: opts.platform } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') {
      return { exists: false, doc: { version: 1, providers: {} } };
    }
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to modify unsafe or invalid provider-keys.json: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
      err,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripLeadingUtf8Bom(rawText));
  } catch (err: unknown) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (invalid JSON)',
      err,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (expected JSON object)',
    );
  }
  const doc = parsed as StoredProviderKeysDocument;
  if (doc.providers !== undefined && !isPlainRecord(doc.providers)) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (invalid "providers" field)',
    );
  }
  if (doc.customProfiles !== undefined && !isPlainRecord(doc.customProfiles)) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (invalid "customProfiles" field)',
    );
  }
  const providersCopy: Record<string, StoredProviderBlock> = {};
  if (doc.providers) {
    for (const [k, v] of Object.entries(doc.providers)) {
      if (!UNSAFE_OBJECT_KEYS.has(k) && isPlainRecord(v)) {
        providersCopy[k] = v;
      }
    }
  }
  const customProfilesCopy: Record<string, StoredProviderBlock> = {};
  if (doc.customProfiles) {
    for (const [k, v] of Object.entries(doc.customProfiles)) {
      const profileId = normalizeCustomProfileId(k);
      if (profileId && isPlainRecord(v)) {
        customProfilesCopy[profileId] = v;
      }
    }
  }
  const legacyCustomBlock = findProviderBlock(providersCopy, 'custom');
  if (Object.keys(customProfilesCopy).length === 0 && legacyCustomBlock) {
    customProfilesCopy.custom = legacyCustomBlock;
  }
  const rawActiveProfile = normalizeCustomProfileId(doc.activeCustomProfile);
  const activeCustomProfile =
    rawActiveProfile && Object.hasOwn(customProfilesCopy, rawActiveProfile)
      ? rawActiveProfile
      : Object.hasOwn(customProfilesCopy, 'custom')
        ? 'custom'
        : Object.keys(customProfilesCopy)[0];
  if (
    activeCustomProfile &&
    customProfilesCopy[activeCustomProfile] &&
    !findProviderBlock(providersCopy, 'custom')
  ) {
    providersCopy.custom = customProfilesCopy[activeCustomProfile]!;
  }
  const normalizedDoc: StoredProviderKeysDocument = {
    ...doc,
    version: typeof doc.version === 'number' ? doc.version : 1,
    providers: providersCopy,
  };
  if (Object.keys(customProfilesCopy).length > 0) {
    normalizedDoc.customProfiles = customProfilesCopy;
    if (activeCustomProfile) {
      normalizedDoc.activeCustomProfile = activeCustomProfile;
    } else {
      delete normalizedDoc.activeCustomProfile;
    }
  } else {
    delete normalizedDoc.customProfiles;
    delete normalizedDoc.activeCustomProfile;
  }
  return {
    exists: true,
    doc: normalizedDoc,
  };
}

export function readProviderKeysDocumentSafeSync(
  filePath: string,
  opts: ReadProviderKeysOptions = {},
): StoredProviderKeysDocument {
  try {
    return readProviderKeysDocumentStrictSync(filePath, opts).doc;
  } catch {
    return { version: 1, providers: {} };
  }
}

export function writeProviderKeysRawAtomicSync(
  filePath: string,
  raw: string,
  opts?: { readonly platform?: NodeJS.Platform },
): void {
  try {
    writeAtomicPrivateFileSync(filePath, raw, {
      mode: PROVIDER_KEYS_FILE_MODE,
      dirMode: PROVIDER_KEYS_DIR_MODE,
      ensureDir: true,
      verifyParentStrict: true,
      ...(opts?.platform ? { platform: opts.platform } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      throw new ProviderKeysStoreError(
        409,
        'CONFLICT',
        `Refusing to write unsafe or invalid provider-keys.json: ${redactSecrets(err.message)}`,
        err,
      );
    }
    throw err;
  }
}

export function writeProviderKeysDocumentAtomicSync(
  filePath: string,
  doc: StoredProviderKeysDocument,
  opts?: { readonly platform?: NodeJS.Platform },
): void {
  writeProviderKeysRawAtomicSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, opts);
}

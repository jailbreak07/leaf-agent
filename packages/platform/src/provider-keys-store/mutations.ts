// Locked transactional document mutations (upsert, default-provider switching,
// and rollback-capable removal) for provider-keys.json.

import fs from 'node:fs';
import path from 'node:path';
import type { CanonicalApiProviderKind } from '../turn-target.ts';
import {
  buildNextProviderBlock,
  findProviderBlock,
  resolveDeduplicatedProviderBlock,
} from './block-merge.ts';
import {
  extractPlainStagedRecord,
  isRegularFileSync,
  prepareProviderKeysParentDirSync,
  readProviderKeysDocumentStrictSync,
  withProviderKeysFileLockSync,
  writeProviderKeysDocumentAtomicSync,
} from './document-io.ts';
import {
  ProviderKeysStoreError,
  nonEmpty,
  normalizeCanonicalProviderKey,
  normalizeCustomProfileId,
  type ProviderKeyUpsertEntry,
  type RedactedProviderCredentialSummary,
  type RemoveProviderKeyOptions,
  type SetDefaultProviderInKeyFileOptions,
  type StoredProviderBlock,
  type StoredProviderKeysDocument,
  type UpsertProviderKeyOptions,
} from './types-and-normalize.ts';

export function upsertProviderKeyInFile(
  filePath: string,
  entry: ProviderKeyUpsertEntry,
  opts: UpsertProviderKeyOptions = {},
): RedactedProviderCredentialSummary {
  prepareProviderKeysParentDirSync(filePath);
  return withProviderKeysFileLockSync(filePath, () => {
    const { doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    opts.beforeWrite?.(doc);
    const customProfiles: Record<string, StoredProviderBlock> = { ...(doc.customProfiles ?? {}) };
    const currentActiveProfile = doc.activeCustomProfile;
    const { nextProviders: providers, existingBlock: dedupedExisting } = resolveDeduplicatedProviderBlock(
      doc.providers,
      entry.provider,
      { onlyIfAbsent: opts.onlyIfAbsent },
    );
    const existingDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider) ?? undefined;
    const nextDefaultProvider = opts.setActive ? entry.provider : existingDefault;
    const existingStaged = extractPlainStagedRecord(doc.staged);

    if (entry.provider === 'custom') {
      const explicitProfileId = normalizeCustomProfileId(entry.profileId);
      if (entry.profileId !== undefined && nonEmpty(entry.profileId) && !explicitProfileId) {
        throw new ProviderKeysStoreError(400, 'BAD_REQUEST', 'Invalid custom profileId');
      }
      const targetProfileId = explicitProfileId ?? currentActiveProfile ?? 'custom';
      const existingBlock = Object.hasOwn(customProfiles, targetProfileId)
        ? customProfiles[targetProfileId]
        : explicitProfileId
          ? undefined
          : dedupedExisting;
      const { nextBlock, summary } = buildNextProviderBlock(existingBlock, {
        ...entry,
        profileId: targetProfileId,
      });
      customProfiles[targetProfileId] = nextBlock;
      const nextActiveCustomProfile =
        opts.setActive || !currentActiveProfile || !Object.hasOwn(customProfiles, currentActiveProfile)
          ? targetProfileId
          : currentActiveProfile;
      providers.custom = customProfiles[nextActiveCustomProfile]!;
      writeProviderKeysDocumentAtomicSync(
        filePath,
        {
          version: 1,
          ...(nextDefaultProvider ? { defaultProvider: nextDefaultProvider } : {}),
          activeCustomProfile: nextActiveCustomProfile,
          customProfiles,
          providers,
          ...(existingStaged ? { staged: existingStaged } : {}),
        },
        opts,
      );
      return {
        ...summary,
        profileId: targetProfileId,
        isDefaultProfile: nextActiveCustomProfile === targetProfileId,
      };
    }

    const { nextBlock, summary } = buildNextProviderBlock(dedupedExisting, entry);
    providers[entry.provider] = nextBlock;
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    const preservedActiveCustom =
      hasCustomProfiles && currentActiveProfile && Object.hasOwn(customProfiles, currentActiveProfile)
        ? currentActiveProfile
        : hasCustomProfiles
          ? Object.keys(customProfiles)[0]
          : undefined;
    if (preservedActiveCustom && customProfiles[preservedActiveCustom]) {
      providers.custom = customProfiles[preservedActiveCustom]!;
    }
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        ...(nextDefaultProvider ? { defaultProvider: nextDefaultProvider } : {}),
        ...(preservedActiveCustom ? { activeCustomProfile: preservedActiveCustom } : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        ...(existingStaged ? { staged: existingStaged } : {}),
      },
      opts,
    );
    return summary;
  });
}

export function setDefaultProviderInKeyFile(
  filePath: string,
  provider: CanonicalApiProviderKind,
  opts: SetDefaultProviderInKeyFileOptions = {},
): boolean {
  const requireProviderEntry = opts.requireProviderEntry !== false;
  const dir = path.dirname(filePath);
  let dirSt: fs.Stats;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to verify provider-keys directory "${dir}"`, err);
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to access symlink or non-regular provider-keys directory "${dir}"`,
    );
  }
  if (requireProviderEntry && !isRegularFileSync(filePath)) return false;

  return withProviderKeysFileLockSync(filePath, () => {
    const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    if (!exists) return false;
    const providers = { ...(doc.providers ?? {}) };
    const customProfiles = { ...(doc.customProfiles ?? {}) };
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    let nextActiveCustomProfile = doc.activeCustomProfile;

    if (provider === 'custom') {
      const requestedProfile = normalizeCustomProfileId(opts.profileId);
      if (opts.profileId !== undefined && nonEmpty(opts.profileId) && !requestedProfile) {
        return false;
      }
      if (requestedProfile) {
        if (!Object.hasOwn(customProfiles, requestedProfile)) return false;
        nextActiveCustomProfile = requestedProfile;
      } else {
        nextActiveCustomProfile = doc.activeCustomProfile ?? Object.keys(customProfiles)[0];
      }
      if (nextActiveCustomProfile && customProfiles[nextActiveCustomProfile]) {
        providers.custom = customProfiles[nextActiveCustomProfile]!;
      }
    }

    if (
      requireProviderEntry &&
      !Object.keys(providers).some((k) => normalizeCanonicalProviderKey(k) === provider)
    ) {
      return false;
    }
    if (
      normalizeCanonicalProviderKey(doc.defaultProvider) === provider &&
      !doc.activeProvider &&
      nextActiveCustomProfile === doc.activeCustomProfile &&
      JSON.stringify(doc.providers?.custom) === JSON.stringify(providers.custom)
    ) {
      return true;
    }
    const existingStaged = extractPlainStagedRecord(doc.staged);
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        defaultProvider: provider,
        ...(hasCustomProfiles && nextActiveCustomProfile
          ? { activeCustomProfile: nextActiveCustomProfile }
          : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        ...(existingStaged ? { staged: existingStaged } : {}),
      },
      opts,
    );
    return true;
  });
}

export function removeProviderKeyFromFile(
  filePath: string,
  provider: CanonicalApiProviderKind,
  opts: RemoveProviderKeyOptions = {},
):
  | {
      doc: StoredProviderKeysDocument;
      removedBlock?: StoredProviderBlock;
      removedActiveCustomProfile?: boolean;
      nextActiveCustomProfile?: string;
      nextDefaultProvider: CanonicalApiProviderKind | undefined;
      rollback: () => void;
    }
  | undefined {
  const dir = path.dirname(filePath);
  let dirSt: fs.Stats;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to verify provider-keys directory "${dir}"`, err);
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to access symlink or non-regular provider-keys directory "${dir}"`,
    );
  }

  return withProviderKeysFileLockSync(filePath, () => {
    const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    if (!exists) return undefined;
    const providers = { ...(doc.providers ?? {}) };
    const customProfiles = { ...(doc.customProfiles ?? {}) };
    let nextActiveCustomProfile = doc.activeCustomProfile;
    let removed = false;
    let removedBlock: StoredProviderBlock | undefined;
    let removedActiveCustomProfile = false;

    const requestedProfile =
      provider === 'custom' ? normalizeCustomProfileId(opts.profileId) : undefined;
    if (provider === 'custom' && opts.profileId !== undefined && nonEmpty(opts.profileId) && !requestedProfile) {
      return undefined;
    }

    if (provider === 'custom' && requestedProfile) {
      if (!Object.hasOwn(customProfiles, requestedProfile)) return undefined;
      removedBlock = customProfiles[requestedProfile];
      removedActiveCustomProfile = doc.activeCustomProfile === requestedProfile;
      delete customProfiles[requestedProfile];
      removed = true;
      for (const k of Object.keys(providers)) {
        if (normalizeCanonicalProviderKey(k) === 'custom') {
          delete providers[k];
        }
      }
      const remainingIds = Object.keys(customProfiles);
      if (remainingIds.length > 0) {
        nextActiveCustomProfile =
          !removedActiveCustomProfile &&
          doc.activeCustomProfile &&
          Object.hasOwn(customProfiles, doc.activeCustomProfile)
            ? doc.activeCustomProfile
            : remainingIds[0]!;
        providers.custom = customProfiles[nextActiveCustomProfile]!;
      } else {
        nextActiveCustomProfile = undefined;
      }
    } else {
      if (provider === 'custom' && Object.keys(customProfiles).length > 0) {
        removedBlock =
          (doc.activeCustomProfile ? customProfiles[doc.activeCustomProfile] : undefined) ??
          findProviderBlock(providers, 'custom');
        removedActiveCustomProfile = true;
        for (const k of Object.keys(customProfiles)) {
          delete customProfiles[k];
        }
        nextActiveCustomProfile = undefined;
        removed = true;
      }
      for (const k of Object.keys(providers)) {
        if (normalizeCanonicalProviderKey(k) === provider) {
          removedBlock ??= providers[k];
          delete providers[k];
          removed = true;
        }
      }
    }

    if (!removed) return undefined;
    const prevDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider) ?? undefined;
    const hasRemainingCustom = Object.keys(customProfiles).length > 0;
    const nextDefaultProvider = opts.resolveNextDefaultProvider
      ? opts.resolveNextDefaultProvider(providers, prevDefault)
      : prevDefault && (prevDefault !== provider || (provider === 'custom' && hasRemainingCustom))
        ? prevDefault
        : undefined;
    const updated: StoredProviderKeysDocument = {
      ...doc,
      providers,
    };
    if (nextDefaultProvider) {
      updated.defaultProvider = nextDefaultProvider;
    } else {
      delete updated.defaultProvider;
    }
    if (hasRemainingCustom) {
      updated.customProfiles = customProfiles;
      if (nextActiveCustomProfile) {
        updated.activeCustomProfile = nextActiveCustomProfile;
      } else {
        delete updated.activeCustomProfile;
      }
    } else {
      delete updated.customProfiles;
      delete updated.activeCustomProfile;
    }
    delete updated.activeProvider;
    writeProviderKeysDocumentAtomicSync(filePath, updated, opts);
    const rollback = () =>
      withProviderKeysFileLockSync(filePath, () => {
        // Never undo another credential edit made concurrently while actors/settings were syncing.
        if (
          JSON.stringify(readProviderKeysDocumentStrictSync(filePath, opts).doc) ===
          JSON.stringify(updated)
        ) {
          writeProviderKeysDocumentAtomicSync(filePath, doc, opts);
        }
      });
    return {
      doc,
      removedBlock,
      removedActiveCustomProfile,
      nextActiveCustomProfile,
      nextDefaultProvider,
      rollback,
    };
  });
}

// Staged provider credential lifecycle (stage, inspect, TTL-prune, and commit)
// for provider-keys.json.

import crypto from 'node:crypto';
import path from 'node:path';
import type { CanonicalApiProviderKind } from '../turn-target.ts';
import {
  buildNextProviderBlock,
  findProviderBlock,
  providerBlockUrlError,
  resolveDeduplicatedProviderBlock,
} from './block-merge.ts';
import {
  assertSafeProviderKeysParentDirSync,
  extractPlainStagedRecord,
  isRegularFileSync,
  prepareProviderKeysParentDirSync,
  readProviderKeysDocumentStrictSync,
  withProviderKeysFileLockSync,
  writeProviderKeysDocumentAtomicSync,
} from './document-io.ts';
import {
  MAX_STAGED_ENTRIES,
  ProviderKeysStoreError,
  STAGED_ENTRY_TTL_MS,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  nonEmpty,
  normalizeCanonicalProviderKey,
  normalizeCustomProfileId,
  type CommitStagedProviderKeyOptions,
  type ProviderKeyUpsertEntry,
  type ReadProviderKeysOptions,
  type RedactedProviderCredentialSummary,
  type StageProviderKeyOptions,
  type StagedProviderEntry,
  type StoredProviderBlock,
} from './types-and-normalize.ts';

function pruneStagedEntries(
  staged: Record<string, StagedProviderEntry> | undefined,
  nowMs: number,
): Record<string, StagedProviderEntry> {
  if (!isPlainRecord(staged)) return {};
  const entries = Object.entries(staged)
    .filter(
      ([k, v]) =>
        !UNSAFE_OBJECT_KEYS.has(k) &&
        isPlainRecord(v) &&
        typeof v.createdAt === 'number' &&
        nowMs - v.createdAt <= STAGED_ENTRY_TTL_MS &&
        Boolean(normalizeCanonicalProviderKey(v.provider)),
    )
    .sort((a, b) => b[1].createdAt - a[1].createdAt)
    .slice(0, MAX_STAGED_ENTRIES - 1);
  return Object.fromEntries(entries);
}

export function stageProviderKeyInFile(
  filePath: string,
  entry: ProviderKeyUpsertEntry,
  opts: StageProviderKeyOptions = {},
): { stagingId: string; summary: RedactedProviderCredentialSummary } {
  prepareProviderKeysParentDirSync(filePath);
  return withProviderKeysFileLockSync(filePath, () => {
    const { doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    const providers = { ...(doc.providers ?? {}) };
    const customProfiles = { ...(doc.customProfiles ?? {}) };
    const explicitProfileId =
      entry.provider === 'custom' ? normalizeCustomProfileId(entry.profileId) : undefined;
    if (
      entry.provider === 'custom' &&
      entry.profileId !== undefined &&
      nonEmpty(entry.profileId) &&
      !explicitProfileId
    ) {
      throw new ProviderKeysStoreError(400, 'BAD_REQUEST', 'Invalid custom profileId');
    }
    const targetProfileId =
      entry.provider === 'custom'
        ? (explicitProfileId ?? doc.activeCustomProfile ?? 'custom')
        : undefined;
    const existingBlock =
      entry.provider === 'custom' && targetProfileId
        ? (Object.hasOwn(customProfiles, targetProfileId)
            ? customProfiles[targetProfileId]
            : explicitProfileId
              ? undefined
              : findProviderBlock(providers, 'custom'))
        : findProviderBlock(providers, entry.provider);
    const { nextBlock: candidateBlock, summary } = buildNextProviderBlock(existingBlock, {
      ...entry,
      ...(targetProfileId ? { profileId: targetProfileId } : {}),
    });
    const nowMs = opts.nowMs ?? Date.now();
    const stagingId = opts.stagingId ?? crypto.randomUUID();
    const nextStaged = pruneStagedEntries(doc.staged, nowMs);
    nextStaged[stagingId] = {
      provider: entry.provider,
      ...(targetProfileId ? { profileId: targetProfileId } : {}),
      block: candidateBlock,
      createdAt: nowMs,
    };
    const existingDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider) ?? undefined;
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        ...(existingDefault ? { defaultProvider: existingDefault } : {}),
        ...(hasCustomProfiles && doc.activeCustomProfile
          ? { activeCustomProfile: doc.activeCustomProfile }
          : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        staged: nextStaged,
      },
      opts,
    );
    return { stagingId, summary };
  });
}

export function hasStagedProviderKeyInFile(
  filePath: string,
  stagingId: string,
  opts: ReadProviderKeysOptions = {},
): boolean {
  if (UNSAFE_OBJECT_KEYS.has(stagingId) || !isRegularFileSync(filePath)) return false;
  const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
  if (!exists || !isPlainRecord(doc.staged)) return false;
  const entry = Object.hasOwn(doc.staged, stagingId) ? doc.staged[stagingId] : undefined;
  return Boolean(
    isPlainRecord(entry) &&
      normalizeCanonicalProviderKey(entry.provider) &&
      isPlainRecord(entry.block) &&
      !providerBlockUrlError(entry.block as StoredProviderBlock),
  );
}

export function commitStagedProviderKeyInFile(
  filePath: string,
  stagingId: string,
  expectedSlotOrOpts?: CanonicalApiProviderKind | CommitStagedProviderKeyOptions,
): { committed: boolean; provider?: CanonicalApiProviderKind } {
  if (UNSAFE_OBJECT_KEYS.has(stagingId)) return { committed: false };
  const opts: CommitStagedProviderKeyOptions =
    typeof expectedSlotOrOpts === 'string'
      ? { expectedSlot: expectedSlotOrOpts }
      : (expectedSlotOrOpts ?? {});
  assertSafeProviderKeysParentDirSync(path.dirname(filePath), true);
  if (!isRegularFileSync(filePath)) return { committed: false };
  return withProviderKeysFileLockSync(filePath, () => {
    const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    if (!exists || !isPlainRecord(doc.staged)) return { committed: false };
    const stagedEntry = Object.hasOwn(doc.staged, stagingId) ? doc.staged[stagingId] : undefined;
    const provider = normalizeCanonicalProviderKey(stagedEntry?.provider);
    if (!isPlainRecord(stagedEntry) || !provider || !isPlainRecord(stagedEntry.block)) {
      return { committed: false };
    }
    if (opts.expectedSlot && opts.expectedSlot !== provider) return { committed: false };
    const candidateBlock = stagedEntry.block as StoredProviderBlock;
    if (providerBlockUrlError(candidateBlock)) return { committed: false };

    const { nextProviders } = resolveDeduplicatedProviderBlock(doc.providers, provider);
    const customProfiles: Record<string, StoredProviderBlock> = { ...(doc.customProfiles ?? {}) };
    let nextActiveCustomProfile = doc.activeCustomProfile;
    if (provider === 'custom') {
      const targetProfileId =
        normalizeCustomProfileId(stagedEntry.profileId) ?? doc.activeCustomProfile ?? 'custom';
      customProfiles[targetProfileId] = candidateBlock;
      nextActiveCustomProfile = targetProfileId;
    }
    const providers: Record<string, StoredProviderBlock> = {
      ...nextProviders,
      [provider]: candidateBlock,
    };
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    if (hasCustomProfiles && nextActiveCustomProfile && customProfiles[nextActiveCustomProfile]) {
      providers.custom = customProfiles[nextActiveCustomProfile]!;
    }
    const nextStaged = { ...(extractPlainStagedRecord(doc.staged) ?? {}) };
    delete nextStaged[stagingId];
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
        ...(Object.keys(nextStaged).length > 0 ? { staged: nextStaged } : {}),
      },
      opts,
    );
    return { committed: true, provider };
  });
}

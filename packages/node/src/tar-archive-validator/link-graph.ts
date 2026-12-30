// Post-stream symlink and hardlink graph validation (Pass 1b & Pass 2):
// blocks 1-hop/2-hop/N-hop, out-of-order, Unicode/case-folded, and VFS-collapsed escapes.

import path from 'node:path';
import { DesktopBuildGuardrailError, type ParsedTarEntry } from './contract.ts';
import {
  assertSafeTarEntryPath,
  findAncestorInSet,
  isInsideDir,
  normalizePathKey,
} from './header-parser.ts';

export function validateParsedTarLinkGraph(
  parsedEntries: readonly ParsedTarEntry[],
  resolvedStagingDir: string,
  assertNoExistingDiskSymlink: (resolvedTarget: string, label: string) => void,
): void {
  // Pass 1b: index all symlinks with Unicode-normalized & case-folded keys (protects APFS/NTFS
  // unconditionally) and validate hardlink/symlink targets syntactically.
  const symlinkKeySet = new Set<string>();
  const symlinkEntries: Array<{ entryPath: string; resolvedEntry: string; target: string }> = [];
  const hardlinkEntries: Array<{ entryPath: string; resolvedEntry: string; target: string; resolvedTarget: string }> = [];

  for (const entry of parsedEntries) {
    if (entry.kind === 'symlink') {
      const target = entry.linkTarget;
      if (
        !target ||
        target.includes('\0') ||
        target.includes('\\') ||
        target.startsWith('/') ||
        target.startsWith('~') ||
        /^[A-Za-z]:/.test(target)
      ) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing unsafe symlink target "${target}" for "${entry.entryPath}"`,
        );
      }
      const key = normalizePathKey(entry.resolvedEntry);
      if (symlinkKeySet.has(key)) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing duplicate or colliding symlink entry "${entry.entryPath}"`,
        );
      }
      symlinkKeySet.add(key);
      symlinkEntries.push({ entryPath: entry.entryPath, resolvedEntry: entry.resolvedEntry, target });
    } else if (entry.kind === 'hardlink') {
      const resolvedTarget = assertSafeTarEntryPath(entry.linkTarget, resolvedStagingDir);
      if (resolvedTarget === resolvedStagingDir) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing hardlink "${entry.entryPath}" targeting stagingDir root`,
        );
      }
      hardlinkEntries.push({
        entryPath: entry.entryPath,
        resolvedEntry: entry.resolvedEntry,
        target: entry.linkTarget,
        resolvedTarget,
      });
    }
  }

  // Pass 2: eliminate 1-hop, 2-hop, N-hop, out-of-order, Unicode/case-colliding, and VFS-collapsed symlink-chain escapes across ALL entries
  for (const entry of parsedEntries) {
    if (entry.kind !== 'symlink' && symlinkKeySet.has(normalizePathKey(entry.resolvedEntry))) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing tar entry "${entry.entryPath}" colliding with symlink path (Unicode/case-folded)`,
      );
    }
    const ancestorSymlink = findAncestorInSet(
      entry.resolvedEntry,
      resolvedStagingDir,
      symlinkKeySet,
    );
    if (ancestorSymlink !== null) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing tar entry "${entry.entryPath}" traversing symlink ancestor "${ancestorSymlink}"`,
      );
    }
  }

  // R3-B2: VFS-faithful segment-by-segment symlink target walk (catches `sub/..`, `SUB/..`, Unicode NFC/NFD collisions, and step-out-and-back-in)
  for (const sym of symlinkEntries) {
    let cursor = path.dirname(sym.resolvedEntry);
    if (!isInsideDir(cursor, resolvedStagingDir) || symlinkKeySet.has(normalizePathKey(cursor))) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing symlink "${sym.entryPath} -> ${sym.target}" with unsafe parent directory`,
      );
    }
    const segments = sym.target.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        cursor = path.dirname(cursor);
        if (!isInsideDir(cursor, resolvedStagingDir)) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing escaping symlink "${sym.entryPath} -> ${sym.target}" stepping outside stagingDir`,
          );
        }
        if (symlinkKeySet.has(normalizePathKey(cursor))) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing chained symlink "${sym.entryPath} -> ${sym.target}" traversing symlink ancestor`,
          );
        }
        assertNoExistingDiskSymlink(cursor, `${sym.entryPath} -> ${sym.target}`);
      } else {
        cursor = path.join(cursor, seg);
        if (!isInsideDir(cursor, resolvedStagingDir)) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing escaping symlink "${sym.entryPath} -> ${sym.target}" resolving outside stagingDir`,
          );
        }
        if (symlinkKeySet.has(normalizePathKey(cursor))) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing chained symlink "${sym.entryPath} -> ${sym.target}" targeting or traversing another symlink`,
          );
        }
        assertNoExistingDiskSymlink(cursor, `${sym.entryPath} -> ${sym.target}`);
      }
    }
  }

  for (const hl of hardlinkEntries) {
    if (
      symlinkKeySet.has(normalizePathKey(hl.resolvedTarget)) ||
      findAncestorInSet(hl.resolvedTarget, resolvedStagingDir, symlinkKeySet) !== null
    ) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing hardlink "${hl.entryPath} -> ${hl.target}" targeting or traversing a symlink`,
      );
    }
    assertNoExistingDiskSymlink(hl.resolvedTarget, `${hl.entryPath} -> ${hl.target}`);
  }
}

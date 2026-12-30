// Git patch and manifest validation.

import fs from 'node:fs';
import path from 'node:path';
import type { GitSyncManifest, GitSyncUntrackedFile } from '../protocol.ts';
import { isPathWithinOrEqual } from '../../../platform/src/index.ts';
import {
  GIT_SYNC_MAX_PATCH_BYTES, GIT_SYNC_MAX_BUNDLE_CHUNKS, GIT_SYNC_MAX_BUNDLE_BYTES, SHA256_HEX_RE, SYMLINK_OR_SUBMODULE_MODE_RE,
  GIT_SYNC_MAX_UNTRACKED_FILES, isValidGitCommitSha, assertSafeGitRelPath,
} from './runtime.ts';

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) throw new Error('remote_cas_git_sync_unsafe_patch: malformed escape');
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(oct)) throw new Error('remote_cas_git_sync_unsafe_patch: malformed octal escape');
      bytes.push(Number.parseInt(oct, 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case 'a': bytes.push(0x07); break;
      case 'b': bytes.push(0x08); break;
      case 't': bytes.push(0x09); break;
      case 'n': bytes.push(0x0a); break;
      case 'v': bytes.push(0x0b); break;
      case 'f': bytes.push(0x0c); break;
      case 'r': bytes.push(0x0d); break;
      case '"': bytes.push(0x22); break;
      case '\\': bytes.push(0x5c); break;
      default:
        throw new Error(`remote_cas_git_sync_unsafe_patch: unsupported escape \\${next}`);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(rawPath: string, expectedPrefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') return '/dev/null';
  const stripped = unquoted.startsWith(expectedPrefix) ? unquoted.slice(expectedPrefix.length) : unquoted;
  return stripped;
}

function assertSafePatchTarget(rawPath: string, expectedPrefix: 'a/' | 'b/' | null, workspaceDir?: string): string {
  const candidate = expectedPrefix ? stripDiffPrefix(rawPath, expectedPrefix) : unquoteGitPath(rawPath);
  if (candidate === '/dev/null') return candidate;
  const safe = assertSafeGitRelPath(candidate);
  if (workspaceDir) {
    const resolvedRoot = path.resolve(workspaceDir);
    const resolvedTarget = path.resolve(resolvedRoot, safe);
    if (resolvedTarget === resolvedRoot || !isPathWithinOrEqual(resolvedTarget, resolvedRoot)) {
      throw new Error(`remote_cas_git_sync_unsafe_patch: escapes workspace "${safe}"`);
    }
  }
  return safe;
}

function assertSafeRelativeSymlinkTarget(targetPath: string, rawTarget: string, workspaceDir?: string): void {
  if (!rawTarget || rawTarget.includes('\\') || rawTarget.includes('\0') || rawTarget.includes('\r') || rawTarget.includes('\n') ||
      path.isAbsolute(rawTarget) || rawTarget.startsWith('~') || /^[A-Za-z]:/.test(rawTarget)) {
    throw new Error('remote_cas_git_sync_unsafe_patch: unsafe symlink target');
  }
  const base = workspaceDir ? path.resolve(workspaceDir) : undefined;
  if (!base) {
    return;
  }
  let realBase = base;
  try {
    realBase = fs.realpathSync.native(base);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const linkAbs = path.resolve(base, targetPath);
  const resolved = path.resolve(path.dirname(linkAbs), rawTarget);
  if (!isPathWithinOrEqual(resolved, base)) {
    throw new Error('remote_cas_git_sync_unsafe_patch: symlink target escapes workspace');
  }
  // Existing targets and symlinked ancestors must remain inside the workspace.
  try {
    const real = fs.realpathSync.native(resolved);
    if (!isPathWithinOrEqual(real, realBase)) throw new Error('remote_cas_git_sync_unsafe_patch: symlink target escapes workspace');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    let probe = path.dirname(resolved);
    while (isPathWithinOrEqual(probe, base)) {
      try {
        if (!isPathWithinOrEqual(fs.realpathSync.native(probe), realBase)) {
          throw new Error('remote_cas_git_sync_unsafe_patch: symlink target escapes workspace');
        }
        break;
      } catch (ancestorErr) {
        if ((ancestorErr as NodeJS.ErrnoException).code !== 'ENOENT') throw ancestorErr;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  }
}

/**
 * Validates a unified/binary git patch before passing it to `git apply`.
 * Rejects path traversal (`..`), absolute paths, `.git` edits, symlink mode `120000`,
 * submodule mode `160000`, and oversized patches.
 */
export function assertSafeGitPatch(
  patchBuf: Buffer,
  workspaceDir?: string,
  opts?: { readonly allowRelativeSymlinks?: boolean },
): void {
  if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
    throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
  }
  const text = patchBuf.toString('utf8');
  const lines = text.split('\n');
  let inHeader = false;
  let sawDiffHeader = false;
  let currentPath: string | undefined;
  let symlinkMode = false;
  let symlinkTarget: string | undefined;
  const finishSymlink = (): void => {
    if (!symlinkMode) return;
    if (!opts?.allowRelativeSymlinks || !currentPath || !symlinkTarget) {
      throw new Error('remote_cas_git_sync_unsafe_patch: symlink target missing or unsupported');
    }
    assertSafeRelativeSymlinkTarget(currentPath, symlinkTarget, workspaceDir);
    symlinkMode = false;
    symlinkTarget = undefined;
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      finishSymlink();
      sawDiffHeader = true;
      inHeader = true;
      const rest = line.slice('diff --git '.length);
      // Match either quoted or unquoted `a/... b/...`
      const quotedMatch = /^("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(rest);
      if (quotedMatch) {
        assertSafePatchTarget(quotedMatch[1]!, 'a/', workspaceDir);
        currentPath = assertSafePatchTarget(quotedMatch[2]!, 'b/', workspaceDir);
      } else {
        const splitIdx = rest.indexOf(' b/');
        if (splitIdx <= 0 || !rest.startsWith('a/')) {
          throw new Error('remote_cas_git_sync_unsafe_patch: malformed diff header');
        }
        assertSafePatchTarget(rest.slice(0, splitIdx), 'a/', workspaceDir);
        currentPath = assertSafePatchTarget(rest.slice(splitIdx + 1), 'b/', workspaceDir);
      }
      continue;
    }
    if (symlinkMode && line.startsWith('+') && !line.startsWith('+++ ')) {
      if (symlinkTarget !== undefined) throw new Error('remote_cas_git_sync_unsafe_patch: multiple symlink targets');
      symlinkTarget = line.slice(1);
      continue;
    }
    if (!inHeader) continue;
    if (line.startsWith('@@ ') || line === 'GIT binary patch') {
      inHeader = false;
      continue;
    }
    if (SYMLINK_OR_SUBMODULE_MODE_RE.test(line)) {
      if (/160000/.test(line) || !opts?.allowRelativeSymlinks) {
        throw new Error(`remote_cas_git_sync_unsafe_patch: forbidden file mode "${line}"`);
      }
      // An old/deleted 120000 mode does not require a symlink target. Only
      // modes describing the final tree entry (or an index whose final mode
      // remains 120000) should enter target validation. This permits safe
      // symlink deletion/conversion without weakening the default rejection.
      if (/^(?:new file mode|new mode|index [0-9a-f]+\.\.[0-9a-f]+) 120000$/.test(line)) {
        symlinkMode = true;
        symlinkTarget = undefined;
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4).split('\t')[0]!;
      assertSafePatchTarget(target, 'a/', workspaceDir);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).split('\t')[0]!;
      assertSafePatchTarget(target, 'b/', workspaceDir);
      continue;
    }
    if (line.startsWith('rename from ')) {
      assertSafePatchTarget(line.slice('rename from '.length), null, workspaceDir);
      continue;
    }
    if (line.startsWith('rename to ')) {
      assertSafePatchTarget(line.slice('rename to '.length), null, workspaceDir);
      continue;
    }
    if (line.startsWith('copy from ')) {
      assertSafePatchTarget(line.slice('copy from '.length), null, workspaceDir);
      continue;
    }
    if (line.startsWith('copy to ')) {
      assertSafePatchTarget(line.slice('copy to '.length), null, workspaceDir);
      continue;
    }
  }

  finishSymlink();

  if (patchBuf.byteLength > 0 && !sawDiffHeader) {
    throw new Error('remote_cas_git_sync_unsafe_patch: missing diff --git header');
  }
}

export function parseGitSyncManifest(raw: unknown): GitSyncManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.mode !== 'bundle') return null;
  if (!isValidGitCommitSha(obj.baseCommit)) return null;
  const out: GitSyncManifest = {
    mode: 'bundle',
    baseCommit: obj.baseCommit,
  };
  if (obj.workspaceSubdir !== undefined) {
    if (typeof obj.workspaceSubdir !== 'string' || !obj.workspaceSubdir || obj.workspaceSubdir === '.' ||
        obj.workspaceSubdir.startsWith('/') || obj.workspaceSubdir.includes('\\') ||
        obj.workspaceSubdir.split('/').some((part) => !part || part === '.' || part === '..')) return null;
    out.workspaceSubdir = obj.workspaceSubdir;
  }
  if (obj.checkoutEol !== undefined) {
    if (obj.checkoutEol !== 'autocrlf' && obj.checkoutEol !== 'input' && obj.checkoutEol !== 'crlf') return null;
    out.checkoutEol = obj.checkoutEol;
  }
  if (obj.shallow !== undefined) {
    if (typeof obj.shallow !== 'boolean') return null;
    out.shallow = obj.shallow;
  }
  if (obj.incremental !== undefined) {
    if (typeof obj.incremental !== 'boolean') return null;
    out.incremental = obj.incremental;
  }
  if (obj.parentCommit !== undefined) {
    if (!isValidGitCommitSha(obj.parentCommit)) return null;
    out.parentCommit = obj.parentCommit;
  }
  if (obj.bundleSha256 !== undefined && obj.bundleChunks !== undefined) {
    return null;
  }
  if (obj.bundleSha256 !== undefined) {
    if (typeof obj.bundleSha256 !== 'string' || !SHA256_HEX_RE.test(obj.bundleSha256)) return null;
    out.bundleSha256 = obj.bundleSha256;
  }
  if (obj.bundleChunks !== undefined) {
    if (
      !Array.isArray(obj.bundleChunks) ||
      obj.bundleChunks.length === 0 ||
      obj.bundleChunks.length > GIT_SYNC_MAX_BUNDLE_CHUNKS
    ) {
      return null;
    }
    const chunks: string[] = [];
    for (const chunkSha of obj.bundleChunks) {
      if (typeof chunkSha !== 'string' || !SHA256_HEX_RE.test(chunkSha)) return null;
      chunks.push(chunkSha);
    }
    out.bundleChunks = chunks;
  }
  if (obj.bundleBytes !== undefined) {
    if (
      typeof obj.bundleBytes !== 'number' ||
      !Number.isInteger(obj.bundleBytes) ||
      obj.bundleBytes <= 0 ||
      obj.bundleBytes > GIT_SYNC_MAX_BUNDLE_BYTES
    ) {
      return null;
    }
    out.bundleBytes = obj.bundleBytes;
  }
  if (obj.patchSha256 !== undefined) {
    if (typeof obj.patchSha256 !== 'string' || !SHA256_HEX_RE.test(obj.patchSha256)) return null;
    out.patchSha256 = obj.patchSha256;
  }
  if (obj.untrackedFiles !== undefined) {
    if (!Array.isArray(obj.untrackedFiles) || obj.untrackedFiles.length > GIT_SYNC_MAX_UNTRACKED_FILES) return null;
    const files: GitSyncUntrackedFile[] = [];
    for (const item of obj.untrackedFiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const e = item as Record<string, unknown>;
      if (typeof e.path !== 'string' || typeof e.sha256 !== 'string' || !SHA256_HEX_RE.test(e.sha256)) return null;
      try {
        assertSafeGitRelPath(e.path);
      } catch {
        return null;
      }
      if (e.executable !== undefined && typeof e.executable !== 'boolean') return null;
      files.push({
        path: e.path,
        sha256: e.sha256,
        ...(e.executable !== undefined ? { executable: e.executable } : {}),
      });
    }
    out.untrackedFiles = files;
  }
  return out;
}

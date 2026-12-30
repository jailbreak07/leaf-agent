import type { LocalCasBlobStore } from '../blob-store.ts';
import { GIT_SYNC_MAX_BUNDLE_CHUNKS, GIT_SYNC_MAX_UNTRACKED_FILES, isValidSha256Hex } from '../git-sync.ts';
import {
  DELIVERABLE_MAX_CHUNKS,
  deliverableInputBlobRefs,
  REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS,
} from '../protocol.ts';
import { MAX_FILES, MAX_OUTPUT } from './package.ts';

const MAX_MANIFEST_READ_BYTES = 2 * 1024 * 1024;

/**
 * Refreshes `atime`/`mtime` of an existing local CAS blob so Kernel's unreferenced-blob
 * GC (`DEFAULT_UNREFERENCED_BLOB_GRACE_MS = 30m`) never reclaims blobs still pinned by
 * active or pending-drain Remote-CAS turns. Symlink-safe (`O_NOFOLLOW`) and fail-soft.
 */
export function touchCasBlob(
  cas: LocalCasBlobStore,
  sha256: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!isValidSha256Hex(sha256)) return false;
  try {
    return cas.touch(sha256, nowMs);
  } catch {
    return false;
  }
}

function readBoundedCasJsonObjectSync(
  cas: LocalCasBlobStore,
  sha256: string,
  maxBytes: number,
): Record<string, unknown> | null {
  if (!isValidSha256Hex(sha256)) return null;
  try {
    const stat = cas.statSync(sha256);
    if (!stat || (stat.rawBytes !== null && stat.rawBytes > maxBytes)) return null;
    const blob = cas.getSync(sha256);
    if (!blob || blob.data.byteLength > maxBytes) return null;
    const parsed = JSON.parse(blob.data.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts all CAS blob SHA-256 references from an immutable Remote-CAS input manifest
 * (workspace files, issue reports, gitSync bundle/patch/untracked files, attachments, and archive).
 */
export function extractInputManifestBlobRefs(
  cas: LocalCasBlobStore,
  manifestSha256: string,
): string[] {
  const manifest = readBoundedCasJsonObjectSync(cas, manifestSha256, MAX_MANIFEST_READ_BYTES);
  if (!manifest) return [];
  const refs = new Set<string>();
  const archive = manifest.workspaceArchiveSha256 ?? manifest.workspace_archive_sha256;
  if (isValidSha256Hex(archive)) refs.add(archive);
  if (Array.isArray(manifest.files) && manifest.files.length <= MAX_FILES) {
    for (const file of manifest.files) if (isValidSha256Hex(file?.sha256)) refs.add(file.sha256);
  }
  const reports = (manifest.deliverables as { files?: unknown })?.files;
  if (Array.isArray(reports) && reports.length <= MAX_FILES) {
    for (const file of reports) for (const sha of deliverableInputBlobRefs(file) ?? []) refs.add(sha);
  }
  if (Array.isArray(manifest.attachments) && manifest.attachments.length <= 32) {
    for (const att of manifest.attachments) {
      if (att && typeof att === 'object' && isValidSha256Hex((att as { sha256?: unknown }).sha256)) {
        refs.add((att as { sha256: string }).sha256);
      }
    }
  }
  const gitSync = manifest.gitSync;
  if (gitSync && typeof gitSync === 'object' && !Array.isArray(gitSync)) {
    const gs = gitSync as Record<string, unknown>;
    if (isValidSha256Hex(gs.bundleSha256)) refs.add(gs.bundleSha256);
    if (Array.isArray(gs.bundleChunks) && gs.bundleChunks.length <= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
      for (const chunkSha of gs.bundleChunks) if (isValidSha256Hex(chunkSha)) refs.add(chunkSha);
    }
    if (isValidSha256Hex(gs.patchSha256)) refs.add(gs.patchSha256);
    if (Array.isArray(gs.untrackedFiles) && gs.untrackedFiles.length <= GIT_SYNC_MAX_UNTRACKED_FILES) {
      for (const file of gs.untrackedFiles) {
        if (file && typeof file === 'object' && isValidSha256Hex((file as { sha256?: unknown }).sha256)) {
          refs.add((file as { sha256: string }).sha256);
        }
      }
    }
  }
  return [...refs];
}

/**
 * Extracts all CAS blob SHA-256 references from an immutable Remote-CAS turn output
 * blob (`artifacts[].sha256` and `deliverables[].sha256`) needed during pending-drain retries.
 */
export function extractOutputBlobRefs(
  cas: LocalCasBlobStore,
  outputSha256: string,
): string[] {
  const output = readBoundedCasJsonObjectSync(cas, outputSha256, MAX_OUTPUT);
  if (!output) return [];
  const refs = new Set<string>();
  if (Array.isArray(output.artifacts) && output.artifacts.length <= REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS) {
    for (const art of output.artifacts) {
      if (art && typeof art === 'object' && isValidSha256Hex((art as { sha256?: unknown }).sha256)) {
        refs.add((art as { sha256: string }).sha256);
      }
    }
  }
  if (Array.isArray(output.deliverables) && output.deliverables.length <= MAX_FILES) {
    for (const deliv of output.deliverables) {
      if (!deliv || typeof deliv !== 'object') continue;
      const d = deliv as { sha256?: unknown; chunks?: unknown };
      if (Array.isArray(d.chunks) && d.chunks.length > 0 && d.chunks.length <= DELIVERABLE_MAX_CHUNKS) {
        for (const chunkSha of d.chunks) if (isValidSha256Hex(chunkSha)) refs.add(chunkSha);
      } else if (isValidSha256Hex(d.sha256)) {
        refs.add(d.sha256);
      }
    }
  }
  return [...refs];
}

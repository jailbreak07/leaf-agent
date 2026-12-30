import { LocalCasBlobStore } from '../blob-store.ts';
import { GIT_SYNC_MAX_BUNDLE_CHUNKS } from '../git-sync.ts';
import { deliverableInputBlobRefs } from '../protocol.ts';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

// Match the remote executor's explicit manifest fields. Never follow nested
// manifests or trust a file whose content does not match its dispatched digest.
export async function readManifestRefs(root: string, sha: string): Promise<Set<string>> {
  const refs = new Set<string>();
  if (!SHA256_HEX_RE.test(sha)) return refs;
  const limit = 2 * 1024 * 1024;
  try {
    const cas = new LocalCasBlobStore({ rootDir: root, maxDecompressBytes: limit });
    const blob = await cas.get(sha);
    if (!blob) return refs;
    const manifest = JSON.parse(blob.data.toString('utf8'));
    const archive = manifest?.workspaceArchiveSha256 ?? manifest?.workspace_archive_sha256;
    if (typeof archive === 'string') refs.add(archive);
    if (Array.isArray(manifest?.files) && manifest.files.length <= 256) {
      for (const file of manifest.files) if (typeof file?.sha256 === 'string') refs.add(file.sha256);
    }
    const reports = manifest?.deliverables?.files;
    if (Array.isArray(reports) && reports.length <= 256) {
      for (const file of reports) for (const refSha of deliverableInputBlobRefs(file) ?? []) refs.add(refSha);
    }
    if (Array.isArray(manifest?.attachments) && manifest.attachments.length <= 32) {
      for (const a of manifest.attachments) {
        if (typeof a?.sha256 === 'string' && SHA256_HEX_RE.test(a.sha256)) refs.add(a.sha256);
      }
    }
    const gitSync = manifest?.gitSync;
    if (gitSync && typeof gitSync === 'object' && !Array.isArray(gitSync) && gitSync.mode === 'bundle') {
      if (typeof gitSync.bundleSha256 === 'string' && SHA256_HEX_RE.test(gitSync.bundleSha256)) {
        refs.add(gitSync.bundleSha256);
      }
      if (Array.isArray(gitSync.bundleChunks) && gitSync.bundleChunks.length <= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
        for (const chunkSha of gitSync.bundleChunks) {
          if (typeof chunkSha === 'string' && SHA256_HEX_RE.test(chunkSha)) {
            refs.add(chunkSha);
          }
        }
      }
      if (typeof gitSync.patchSha256 === 'string' && SHA256_HEX_RE.test(gitSync.patchSha256)) {
        refs.add(gitSync.patchSha256);
      }
      if (Array.isArray(gitSync.untrackedFiles) && gitSync.untrackedFiles.length <= 2048) {
        for (const file of gitSync.untrackedFiles) {
          if (typeof file?.sha256 === 'string' && SHA256_HEX_RE.test(file.sha256)) {
            refs.add(file.sha256);
          }
        }
      }
    }
  } catch {
    // Missing, corrupt and oversized manifests confer no additional access.
  }
  return refs;
}

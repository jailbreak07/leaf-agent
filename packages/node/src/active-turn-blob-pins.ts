import type { LocalCasBlobStore } from './blob-store.ts';
import { GIT_SYNC_MAX_BUNDLE_CHUNKS, GIT_SYNC_MAX_UNTRACKED_FILES } from './git-sync.ts';
import { deliverableInputBlobRefs, type TurnAssignFrame } from './protocol.ts';

const MAX_ACTIVE_MANIFEST_BYTES = 2 * 1024 * 1024;

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/** Each invocation owns a separate pin, even for overlapping turns sharing the same inputs. */
export class ActiveTurnBlobPins {
  readonly #pins = new Set<{ manifest?: string; refs: string[] }>();

  pin(turn: Pick<TurnAssignFrame, 'inputManifestSha256' | 'blobRefs'>): () => void {
    const pin = { manifest: turn.inputManifestSha256, refs: (turn.blobRefs ?? []).filter(isSha256) };
    this.#pins.add(pin);
    return () => { this.#pins.delete(pin); };
  }

  collectProtectedSha256(store: LocalCasBlobStore): Set<string> {
    const manifests = new Set<string>();
    const protectedSet = new Set<string>();
    for (const { manifest, refs } of this.#pins) {
      if (isSha256(manifest)) manifests.add(manifest);
      for (const sha of refs) protectedSet.add(sha);
    }
    // A manifest may still be hydrating at pin time. Retry missing manifests on each sweep.
    for (const sha of manifests) {
      protectedSet.add(sha);
      try {
        const blob = store.getSync(sha);
        if (!blob || blob.data.byteLength > MAX_ACTIVE_MANIFEST_BYTES) continue;
        collectManifestRefs(JSON.parse(blob.data.toString('utf8')), protectedSet);
      } catch { /* Keep direct pins even if this manifest is unreadable. */ }
    }
    return protectedSet;
  }
}

function collectManifestRefs(manifest: Record<string, unknown>, protectedSet: Set<string>): void {
  function add(sha: unknown): void {
    if (isSha256(sha)) protectedSet.add(sha);
  }
  function addFiles(files: unknown, limit = 256): void {
    if (!Array.isArray(files) || files.length > limit) return;
    for (const file of files) add(file?.sha256);
  }

  add(manifest.workspaceArchiveSha256 ?? manifest.workspace_archive_sha256);
  addFiles(manifest.files);
  const reports = (manifest.deliverables as { files?: unknown } | undefined)?.files;
  if (Array.isArray(reports) && reports.length <= 256) {
    for (const file of reports) for (const sha of deliverableInputBlobRefs(file) ?? []) add(sha);
  }
  addFiles(manifest.attachments);
  const gitSync = manifest.gitSync as Record<string, unknown> | undefined;
  if (gitSync?.mode !== 'bundle') return;
  add(gitSync.bundleSha256);
  add(gitSync.patchSha256);
  if (Array.isArray(gitSync.bundleChunks) && gitSync.bundleChunks.length <= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
    for (const sha of gitSync.bundleChunks) add(sha);
  }
  addFiles(gitSync.untrackedFiles, GIT_SYNC_MAX_UNTRACKED_FILES);
}

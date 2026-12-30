import path from 'node:path';
import { isSensitiveFilePath } from '../../../../platform/src/index.ts';
import { sanitizeOutboundText } from '../../guardrails/index.ts';
import type { RemoteDeliverableArtifact } from '../../protocol.ts';
import {
  type GitWorkspaceFileState,
  isSafeWorkspaceRelPath,
  MAX_OUTPUT,
  type WorkspaceSymlinkInfo,
} from '../package.ts';

export const MAX_SNAPSHOT_BYTES = 2 * MAX_OUTPUT;

export type DeliverableBases = ReadonlyMap<string, { sha256: string; sizeBytes: number }>;
export type DeliverableArtifact = RemoteDeliverableArtifact;

export interface CollectDeliverablesOptions {
  readonly singleBlobMaxBytes?: number;
  readonly chunkBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  /**
   * When true, isolate per-file read/safety/upload failures and retry transient CAS PUT errors
   * instead of aborting the turn or dropping sibling valid deliverables.
   */
  readonly resilient?: boolean;
}

const DELIVERABLE_SCRATCH_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const DELIVERABLE_SCRATCH_EXTENSIONS = new Set([
  '.py', '.pyc', '.pyo', '.pyd',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.rb', '.pl', '.php',
  '.log', '.tmp', '.temp', '.swp', '.swo', '.bak', '.orig',
  '.part', '.partial', '.crdownload', '.pid', '.lck', '.lock',
  '.o', '.obj', '.rlib', '.rmeta', '.class',
]);
const DELIVERABLE_ROTATED_LOG_RE = /\.log\.\d+(?:\.gz)?$/i;

export type SkippedDeliverableReason = 'disallowed_path' | 'scratch_file';

export function classifySkippedDeliverablePath(
  relPath: string,
  targetAbs: string,
  canonicalRoot: string,
  hasBase = false,
): SkippedDeliverableReason | null {
  if (!isSafeWorkspaceRelPath(relPath) || isSensitiveFilePath(targetAbs, { workFileRoots: [canonicalRoot] }).blocked) {
    return 'disallowed_path';
  }
  if (hasBase) return null;
  const baseName = path.posix.basename(relPath);
  const lowerBase = baseName.toLowerCase();
  if (
    DELIVERABLE_SCRATCH_BASENAMES.has(lowerBase) ||
    baseName.startsWith('.#') ||
    (baseName.startsWith('#') && baseName.endsWith('#')) ||
    baseName.endsWith('~') ||
    DELIVERABLE_ROTATED_LOG_RE.test(lowerBase)
  ) {
    return 'scratch_file';
  }
  const ext = path.posix.extname(lowerBase);
  return ext && DELIVERABLE_SCRATCH_EXTENSIONS.has(ext) ? 'scratch_file' : null;
}

export type Snapshot = {
  canonicalRoot: string;
  files: Map<string, GitWorkspaceFileState>;
  skipped: Set<string>;
  symlinks: Map<string, WorkspaceSymlinkInfo>;
};

export interface GitWorkspaceArtifact {
  readonly path: string;
  readonly action: 'added' | 'modified' | 'deleted';
  readonly sha256: string | null;
  readonly sizeBytes: number;
  readonly baseSha256?: string;
  readonly baseExecutable?: boolean;
  readonly executable?: boolean;
}

export function describeArtifact(name: string, bytes: number): string {
  return `${JSON.stringify(sanitizeOutboundText(name))} (${bytes} bytes, ${(bytes / 1024 / 1024).toFixed(2)} MiB)`;
}

export class SnapshotTooLargeError extends Error {
  constructor(
    scope: 'file' | 'snapshot' | 'changes' | 'artifacts',
    name: string,
    size: number,
    limit: number,
    used = 0,
    prior: readonly { path: string; sizeBytes: number }[] = [],
  ) {
    let largest: (typeof prior)[number] | undefined;
    for (const entry of prior) {
      if (entry.sizeBytes > (largest?.sizeBytes ?? 0)) largest = entry;
    }
    super(scope === 'artifacts'
      ? `remote_cas_snapshot_too_large: ${scope} ${size} > ${limit} files at ${JSON.stringify(sanitizeOutboundText(name))}`
      : `remote_cas_snapshot_too_large: ${scope} ${used + size} > ${limit} bytes at ${describeArtifact(name, size)}`
      + (largest ? `, largest prior change ${describeArtifact(largest.path, largest.sizeBytes)}` : ''));
  }
}

export interface GitWorkspaceOmittedUntracked {
  readonly path: string;
  readonly sizeBytes: number;
  readonly reason: string;
}

export function formatUntrackedOmissionWarning(
  omitted: readonly GitWorkspaceOmittedUntracked[],
  committedPreserved: boolean,
): string {
  const examples = omitted
    .slice(0, 3)
    .map((entry) => entry.sizeBytes > 0 ? describeArtifact(entry.path, entry.sizeBytes) : `${JSON.stringify(sanitizeOutboundText(entry.path))} (${entry.reason})`);
  const suffix = omitted.length > 3 ? ` (+${omitted.length - 3} more)` : '';
  const tail = committedPreserved ? '; committed Git changes preserved' : '';
  return `remote_cas_untracked_truncated: omitted ${omitted.length} untracked artifact(s): ${examples.join(', ')}${suffix}${tail}`;
}

export interface UploadWorkspaceChangesOptions {
  readonly onSymlink?: (info: WorkspaceSymlinkInfo) => void;
  readonly rejectUnsafeSymlinks?: boolean;
  readonly explicitOutputPaths?: readonly string[];
}

export interface CollectedDeliverables {
  deliverables: DeliverableArtifact[];
  deletedDeliverables?: { path: string; baseSha256: string }[];
  overflow?: { message: string; omitted: { path: string; sizeBytes: number }[] };
  warning?: string;
}

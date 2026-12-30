import path from 'node:path';
import { ISSUE_DELIVERABLES_ID_RE, isPathWithinOrEqual, normalizePolicyEffort } from '../../../platform/src/index.ts';
import {
  deliverableInputBlobRefs,
  isValidSha256Hex,
  parseGitSyncManifest,
  sanitizeOutboundText,
  type WorkspaceSymlinkInfo,
  type WorkspaceTruncation,
} from '../../../node/src/index.ts';
import {
  MAX_REMOTE_PRIOR_TURNS,
  sanitizePriorTurnEntry,
  sanitizeRemoteSessionId,
  type RemoteWorkspacePriorTurn,
} from '../remote-cas-workspace-manager.ts';
import {
  GIT_REPO_KEY_RE,
  MAX_MANIFEST_FILES,
  UNSAFE_REL_SEGMENT_RE,
  type ManifestFile,
  type ParsedRemoteTurnManifest,
} from './types.ts';

export function assertSafeRelativeWorkspacePath(relPath: string, workspaceDir: string): string {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) {
    throw new Error('remote_cas_invalid_file_path: empty or NUL path');
  }
  if (
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.startsWith('~') ||
    /^[A-Za-z]:/.test(relPath) ||
    UNSAFE_REL_SEGMENT_RE.test(relPath)
  ) {
    throw new Error(`remote_cas_invalid_file_path: unsafe relative path "${relPath}"`);
  }
  const resolvedRoot = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath.replaceAll('\\', '/'));
  if (!isPathWithinOrEqual(resolvedTarget, resolvedRoot) || resolvedTarget === resolvedRoot) {
    throw new Error(`remote_cas_invalid_file_path: escapes workspace "${relPath}"`);
  }
  return resolvedTarget;
}

function parseNonNegativeInt(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

export function parseWorkspaceTruncation(raw: unknown): WorkspaceTruncation | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const wt = raw as Record<string, unknown>;
  if (typeof wt.truncated !== 'boolean') return undefined;
  const reason = typeof wt.reason === 'string' && wt.reason.trim() ? wt.reason.trim() : undefined;
  return {
    truncated: wt.truncated,
    omittedFiles: parseNonNegativeInt(wt.omittedFiles),
    ...(reason ? { reason } : {}),
    includedFiles: parseNonNegativeInt(wt.includedFiles),
    includedBytes: parseNonNegativeInt(wt.includedBytes),
  };
}

export function formatWorkspaceTruncationNotice(truncation: WorkspaceTruncation): string {
  const details = [
    `includedFiles=${truncation.includedFiles}`,
    `omittedFiles=${truncation.omittedFiles}`,
    `includedBytes=${truncation.includedBytes}`,
    ...(truncation.reason ? [`reason=${truncation.reason}`] : []),
  ];
  return [
    '<workspace-truncation>',
    `WARNING: This remote workspace snapshot is truncated (${details.join(', ')}).`,
    'Some files from the host workspace were omitted from this directory.',
    'Do not assume omitted files are missing on the host, and avoid destructive deletions or repo-wide rewrites based on this partial snapshot.',
    '</workspace-truncation>',
  ].join('\n');
}

export function tryParseManifestObject(buf: Buffer): ParsedRemoteTurnManifest | null {
  if (buf.byteLength === 0 || buf.byteLength > 2 * 1024 * 1024) return null;
  if (buf.includes(0)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const out: ParsedRemoteTurnManifest = {};
  if (obj.attachments !== undefined) {
    if (!Array.isArray(obj.attachments) || obj.attachments.length > 32) return null;
    out.attachments = [];
    for (const a of obj.attachments) {
      if ((a?.kind !== 'image' && a?.kind !== 'file') || typeof a.name !== 'string' ||
          !isValidSha256Hex(a.sha256)) return null;
      out.attachments.push({ kind: a.kind, name: a.name, sha256: a.sha256 });
    }
  }
  for (const key of ['prompt', 'text', 'task', 'instructions', 'message'] as const) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      out.prompt = obj[key];
      break;
    }
  }
  if (typeof obj.systemPrompt === 'string' && obj.systemPrompt.trim()) {
    out.systemPrompt = obj.systemPrompt;
  }
  if (typeof obj.runtimeId === 'string' && obj.runtimeId.trim()) {
    out.runtimeId = obj.runtimeId.trim();
  }
  if (typeof obj.model === 'string' && obj.model.trim()) {
    out.model = obj.model.trim();
  }
  if (obj.effort !== undefined) {
    const parsedEffort = normalizePolicyEffort(obj.effort);
    if (!parsedEffort) return null;
    out.effort = parsedEffort;
  }
  if (obj.subagents !== undefined) {
    if (typeof obj.subagents !== 'boolean') return null;
    out.subagents = obj.subagents;
  }
  if (typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs) && obj.timeoutMs > 0) {
    out.timeoutMs = obj.timeoutMs;
  }
  const parsedSessionId = sanitizeRemoteSessionId(obj.sessionId);
  if (parsedSessionId) {
    out.sessionId = parsedSessionId;
  }
  if (typeof obj.resumeSession === 'boolean') {
    out.resumeSession = obj.resumeSession;
  }
  if (typeof obj.sessionRuntimeId === 'string' && obj.sessionRuntimeId.trim()) {
    out.sessionRuntimeId = obj.sessionRuntimeId.trim();
  }
  if (Array.isArray(obj.priorTurns)) {
    const priorTurns = obj.priorTurns
      .map(sanitizePriorTurnEntry)
      .filter((x): x is RemoteWorkspacePriorTurn => x !== null)
      .slice(-MAX_REMOTE_PRIOR_TURNS);
    if (priorTurns.length > 0) out.priorTurns = priorTurns;
  }
  const parsedTruncation = parseWorkspaceTruncation(obj.workspaceTruncation);
  if (obj.workspaceTruncation !== undefined && !parsedTruncation) return null;
  if (parsedTruncation) {
    out.workspaceTruncation = parsedTruncation;
  }
  if (typeof obj.workspaceWarning === 'string' && obj.workspaceWarning.trim()) {
    out.workspaceWarning = sanitizeOutboundText(obj.workspaceWarning.trim(), 2_048);
  }
  if (obj.omittedUntracked !== undefined) {
    if (!Array.isArray(obj.omittedUntracked) || obj.omittedUntracked.length > 2_048) return null;
    const omitted: { path: string; sizeBytes: number; reason: string }[] = [];
    for (const entry of obj.omittedUntracked) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.path !== 'string' ||
          typeof entry.sizeBytes !== 'number' || !Number.isFinite(entry.sizeBytes) || typeof entry.reason !== 'string') return null;
      omitted.push({ path: sanitizeOutboundText(entry.path, 1_024), sizeBytes: Math.max(0, Math.trunc(entry.sizeBytes)), reason: sanitizeOutboundText(entry.reason, 256) });
    }
    out.omittedUntracked = omitted;
  }
  if (obj.skippedSymlinks !== undefined) {
    if (!Array.isArray(obj.skippedSymlinks) || obj.skippedSymlinks.length > 2_048) return null;
    const links: WorkspaceSymlinkInfo[] = [];
    for (const entry of obj.skippedSymlinks) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.path !== 'string' ||
          typeof entry.safe !== 'boolean' || typeof entry.kind !== 'string' || typeof entry.reason !== 'string') return null;
      links.push({
        path: sanitizeOutboundText(entry.path, 1_024), safe: entry.safe,
        kind: entry.kind as WorkspaceSymlinkInfo['kind'], reason: sanitizeOutboundText(entry.reason, 512),
        ...(typeof entry.target === 'string' ? { target: sanitizeOutboundText(entry.target, 1_024) } : {}),
      });
    }
    out.skippedSymlinks = links;
  }
  const rawArchiveSha = obj.workspaceArchiveSha256 ?? obj.workspace_archive_sha256;
  if (rawArchiveSha !== undefined) {
    if (!isValidSha256Hex(rawArchiveSha)) return null;
    out.workspaceArchiveSha256 = rawArchiveSha;
  }
  if (obj.gitSync !== undefined) {
    const parsedGitSync = parseGitSyncManifest(obj.gitSync);
    if (!parsedGitSync) return null;
    const rawRepoKey =
      obj.gitSync && typeof obj.gitSync === 'object' && !Array.isArray(obj.gitSync)
        ? (obj.gitSync as Record<string, unknown>).repoKey
        : undefined;
    if (typeof rawRepoKey === 'string' && GIT_REPO_KEY_RE.test(rawRepoKey.trim().toLowerCase())) {
      out.gitSync = { ...parsedGitSync, repoKey: rawRepoKey.trim().toLowerCase() };
    } else {
      out.gitSync = parsedGitSync;
    }
  }
  if (obj.deliverables !== undefined) {
    if (!obj.deliverables || typeof obj.deliverables !== 'object' || Array.isArray(obj.deliverables)) return null;
    const rawIssueId = (obj.deliverables as Record<string, unknown>).issueId;
    if (typeof rawIssueId !== 'string') return null;
    const normalizedIssueId = rawIssueId.trim().toUpperCase();
    if (!ISSUE_DELIVERABLES_ID_RE.test(normalizedIssueId)) return null;
    const { files = [], truncated } = obj.deliverables as Record<string, unknown>;
    if (!Array.isArray(files) || files.length > MAX_MANIFEST_FILES) return null;
    for (const file of files) {
      if (typeof file?.path !== 'string' || Buffer.byteLength(file.path) > 1024 ||
          /[\\:\0]/.test(file.path) || file.path.split('/').some((part: string) => !part || part === '.' || part === '..') ||
          !deliverableInputBlobRefs(file)) return null;
    }
    out.deliverables = { issueId: normalizedIssueId, files, truncated: truncated === true };
  }
  if (Array.isArray(obj.files)) {
    // Dropping invalid entries could turn a malformed snapshot into an authoritative empty list.
    const files: ManifestFile[] = [];
    for (const entry of obj.files) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const e = entry as Record<string, unknown>;
      if (typeof e.path !== 'string' || !e.path.trim()) return null;
      const item: ManifestFile = { path: e.path };
      if (e.sha256 !== undefined) {
        if (!isValidSha256Hex(e.sha256)) return null;
        item.sha256 = e.sha256;
      }
      if (typeof e.content === 'string') item.content = e.content;
      if (typeof e.executable === 'boolean') item.executable = e.executable;
      files.push(item);
    }
    out.files = files;
  }
  const hasAny =
    out.prompt !== undefined ||
    out.systemPrompt !== undefined ||
    out.runtimeId !== undefined ||
    out.model !== undefined ||
    out.effort !== undefined ||
    out.subagents !== undefined ||
    out.timeoutMs !== undefined ||
    out.sessionId !== undefined ||
    out.priorTurns !== undefined ||
    out.workspaceArchiveSha256 !== undefined ||
    out.gitSync !== undefined ||
    out.files !== undefined;
  return hasAny ? out : null;
}

// Default `executeRemoteTurn` implementation for `RemoteCasTurnTransportAdapter` (`--mode remote-cas`).
// Unified with local workers:
//   1. Ephemeral per-turn CAS input staging (`<dataDir>/remote-turns/<turn>-<rand>`, mode 0700, always cleaned up)
//      + persistent per-(actorId, issueId) workspace (`<dataDir>/remote-workspaces/<key>/workspace`, mode 0700)
//   2. Verified CAS input hydration (manifest JSON, validated tar archives via `assertSafeTarArchiveSync`, relative files)
//   3. Least-privilege capability enforcement via `computeTurnCapabilityMount` when node capabilities config is present
//   4. Runtime driver resolution & native session resume (or verified prior-turn context fallback) via `RuntimeDriverRegistry`
//   5. Timeout & AbortSignal cancellation propagation (`turn.cancel` / `cancel_stale` / `daemon.stop`)
//   6. Redacted progress streaming & CAS output persistence (auto-pushed by `RemoteCasTurnTransportAdapter.finalizeTurn`)

import { ISSUE_DELIVERABLES_ID_RE, isPathWithinOrEqual, normalizePolicyEffort } from '../../platform/src/index.ts';
import { errorMessage } from './cli-output.ts';
import { createTurnWatchdog, reconcileUsageAndCost, resolveTurnTimeoutPolicy } from '../../runner/src/index.ts';
import {
  DEFAULT_REMOTE_WORKSPACE_TTL_MS,
  MAX_REMOTE_PRIOR_TURNS,
  MAX_REMOTE_PRIOR_TURN_TEXT_CHARS,
  RemoteCasWorkspaceManager,
  ensureNonSymlinkDir,
  formatPriorTurnsContext,
  sanitizePriorTurnEntry,
  sanitizeRemoteSessionId,
  type AcquiredRemoteTurnStagingDir,
  type AcquiredRemoteWorkspace,
  type RemoteWorkspacePriorTurn,
} from './remote-cas-workspace-manager.ts';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import {
  readTurnUsage, type TurnTelemetry, type TurnUsage,
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  deliverableInputBlobRefs,
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  SnapshotTooLargeError,
  assertNotSymlinkChainSync,
  assertSafeTarArchiveSync,
  buildDiscoveryContext,
  buildTarCommand,
  normalizeExtractedTreePermissionsSync,
  captureGitWorkspaceBefore,
  collectDeliverables,
  collectGitWorkspaceChanges,
  computeSha256,
  deliverablesUnchanged,
  fetchMissingCasBlobsAsync,
  gitWorkspaceMatchesBefore,
  hydrateGitSyncWorkspace,
  isStaleRemoteSessionError,
  isValidSha256Hex,
  parseRemoteModel, remoteRuntimeId,
  parsePlatformTag, platformTag, type TurnCapabilityMount,
  pruneUnlistedWorkspaceFiles,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  computeTurnCapabilityMount,
  createDefaultRuntimeDriverRegistry,
  formatUnsupportedSandboxMessage,
  invalidateCliProbeDiskCache,
  loadNodeCapabilitiesConfig,
  loadNodeSetupPolicy,
  normalizeCliCatalogId,
  parseGitSyncManifest,
  resolveNodeCapabilitiesConfigPath,
  sanitizeCliExecuteEnv,
  sanitizeOutboundText,
  type CollectedDeliverables,
  type DiscoveryContext,
  type FetchLike,
  type GitSyncManifest,
  type GitSyncOutputMeta,
  type GitWorkspaceBeforeState,
  type NodeCapabilitiesConfig,
  type RuntimeCommandProbe,
  type RuntimeDriver,
  type RuntimeEvidence,
  type TurnAssignFrame,
  type TurnEffort,
  type TurnExecutionOutcome,
  type TurnProgressFrame,
  type TurnRequest,
  type TurnResultMetrics,
  type WorkspaceSymlinkInfo,
  type WorkspaceTruncation,
} from '../../node/src/index.ts';
import type { TurnTransportPrepareResult } from './node-transport-adapters.ts';

type RemoteTraceEvent = NonNullable<TurnProgressFrame['events']>[number];

interface PersistedRemoteTurnStep {
  kind: 'thinking' | 'tool';
  text?: string;
  toolName?: string;
  summary?: string;
  detail?: string;
  cwd?: string;
  output?: string;
  callId?: string;
  exitCode?: number;
  status: 'running' | 'done' | 'error';
  ts: number;
  endTs?: number;
}

export const DEFAULT_REMOTE_TURN_TIMEOUT_MS = 300_000;
export const MAX_REMOTE_TURN_TIMEOUT_MS = 3_600_000;
export const MAX_DELTA_BUFFER_BYTES = 8 * 1024 * 1024;
const MIN_REMOTE_TURN_TIMEOUT_MS = 100;
const MAX_MANIFEST_FILES = 8192;
const MAX_TOTAL_MATERIALIZED_BYTES = 32 * 1024 * 1024;
const MAX_REMOTE_WORKSPACE_TAR_ENTRIES = 32_768;
const MAX_INLINE_TEXT_PROMPT_BYTES = 256 * 1024;
const OUTPUT_TRUNCATION_NOTICE = '\n...[remote-cas output truncated]';
const PROGRESS_THROTTLE_MS = 250;
const MAX_PROGRESS_BATCH_EVENTS = 32;
const MAX_PERSISTED_REMOTE_STEPS = 200;
const MAX_PERSISTED_REMOTE_STEPS_BYTES = 256 * 1024;
const MAX_REMOTE_TRACE_TEXT_CHARS = 2_048;
const MAX_REMOTE_TRACE_DETAIL_CHARS = 1_024;
const MAX_REMOTE_STEP_OUTPUT_CHARS = 8_192;
const GIT_REPO_KEY_RE = /^[0-9a-f]{16,64}$/;
const UNSAFE_REL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export interface RemoteCasTurnExecutorOptions {
  readonly nodeId: string;
  readonly dataDir: string;
  readonly workspaceManager?: RemoteCasWorkspaceManager;
  readonly workspaceTtlMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly timeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly capabilitiesConfig?: NodeCapabilitiesConfig | null;
  readonly capabilitiesConfigPath?: string | false;
  readonly degradedCapabilities?: ReadonlySet<string>;
  readonly runtimeDrivers?: RuntimeDriverRegistry;
  readonly runCommand?: RuntimeCommandProbe;
  readonly fetchFn?: FetchLike;
  readonly now?: () => number;
}

export interface RemoteCasTurnHooks {
  readonly onProgress?: (
    status: 'running' | 'streaming',
    summary?: string,
    events?: readonly RemoteTraceEvent[],
    telemetry?: TurnTelemetry,
  ) => void;
  readonly deferUpload?: boolean;
  readonly isConnected?: () => boolean;
}

type ParentReport = 'end' | 'report';

// Remote drivers expose tool results, not the local runner's inbox. Only
// classify a successful direct shell command, never a search pattern or output.
function remoteParentReport(raw: string, toolName: string | undefined): ParentReport | undefined {
  if (toolName && !/^(?:bash|sh|shell|powershell|command_execution|exec_command|run_command|run_shell_command)$/i.test(toolName)) return;
  // Trace details may be truncated before the closing delimiter. Markdown in
  // the body is data, even when it includes shell operators or literal flags.
  const command = raw.trim().replace(/<<-?[ \t]*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1[ \t]*\r?\n[\s\S]*$/, '').trim();
  if (/[;&|\r\n]/.test(command)) return;
  const match = /^(?:(?:env\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:[^\s"']+|"[^"]*"|'[^']*')\s+)*ctx\s+(post|issue\s+say)\s+(.+)$/i.exec(command);
  if (!match) return;

  // Keep inline quoted messages together so their contents cannot supply flags.
  const args = match[2]!.match(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? [];
  let toParent = false;
  let end = false;
  for (const [i, arg] of args.entries()) {
    if (arg === '--' || arg.startsWith('#')) break;
    if (/^(?:-h|--help|--when)(?:=|$)/.test(arg)) return;
    if (arg === '--end' || arg === '--end=true') end = true;
    if (arg === '--to' || arg.startsWith('--to=')) {
      const value = arg === '--to' ? args[i + 1] : arg.slice(5);
      toParent ||= Boolean(value?.replace(/^(['"])(.*)\1$/, '$2').split(',').some((id) => id.trim() === 'parent'));
    }
  }
  if (!toParent) return;
  return end && match[1] === 'post' ? 'end' : 'report';
}

function parseRemoteNonNegInt(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function normalizeRemoteWorkspacePathsInText(
  raw: string,
  workspacePrefixes: readonly string[],
): string {
  let out = raw;
  for (const prefix of workspacePrefixes) {
    if (!prefix) continue;
    const slashPrefix = prefix.replaceAll('\\', '/');
    const candidates = slashPrefix === prefix ? [prefix] : [prefix, slashPrefix];
    for (const cand of candidates) {
      if (!out.includes(cand)) continue;
      out = out.replaceAll(`${cand}/`, '').replaceAll(`${cand}\\`, '').replaceAll(cand, '.');
    }
  }
  return out;
}

function normalizeRemoteStepCwd(
  rawCwd: string | undefined,
  workspaceDir: string,
  realWorkspaceDir: string,
): string | undefined {
  if (typeof rawCwd !== 'string') return undefined;
  const trimmed = rawCwd.trim();
  if (!trimmed) return undefined;
  if (trimmed === '.' || trimmed === './') return '.';
  if (!path.isAbsolute(trimmed)) {
    const cleanRel = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleanRel || cleanRel === '.') return '.';
    if (!UNSAFE_REL_SEGMENT_RE.test(cleanRel)) return cleanRel;
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  for (const root of [realWorkspaceDir, workspaceDir]) {
    if (!root) continue;
    const resolvedRoot = path.resolve(root);
    if (resolved === resolvedRoot) return '.';
    if (isPathWithinOrEqual(resolved, resolvedRoot)) {
      const rel = path.relative(resolvedRoot, resolved).replaceAll('\\', '/');
      return rel || '.';
    }
  }
  return undefined;
}

function formatTraceEventSummary(ev: RemoteTraceEvent): string | undefined {
  if (ev.kind === 'token' || ev.kind === 'thinking') {
    const text = ev.text?.trim();
    return text ? sanitizeOutboundText(text, 120) : undefined;
  }
  if (ev.kind === 'tool_start') {
    const label = ev.detail?.trim() || ev.toolName?.trim();
    return label ? sanitizeOutboundText(label, 120) : undefined;
  }
  if (ev.kind === 'tool_end') {
    const label = ev.toolName?.trim() || ev.text?.trim();
    return label ? sanitizeOutboundText(label, 120) : undefined;
  }
  if (ev.kind === 'tool_stdout') {
    const text = ev.text?.trim();
    return text ? sanitizeOutboundText(text, 120) : undefined;
  }
  return undefined;
}

function createRemoteTurnStepCollector(): {
  record(ev: RemoteTraceEvent): void;
  getSteps(): PersistedRemoteTurnStep[];
} {
  const steps: PersistedRemoteTurnStep[] = [];
  const toolIndexByCallId = new Map<string, number>();
  let totalBytes = 0;

  const canGrow = (extraBytes: number): boolean =>
    totalBytes + extraBytes <= MAX_PERSISTED_REMOTE_STEPS_BYTES;

  const appendOutput = (step: PersistedRemoteTurnStep, chunk: string): void => {
    if (!chunk) return;
    const existing = step.output ?? '';
    if (existing.length >= MAX_REMOTE_STEP_OUTPUT_CHARS) return;
    const remaining = MAX_REMOTE_STEP_OUTPUT_CHARS - existing.length;
    const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    const bytes = Buffer.byteLength(slice, 'utf8');
    if (!canGrow(bytes)) return;
    step.output = existing ? `${existing}${slice}` : slice;
    totalBytes += bytes;
  };

  return {
    record(ev: RemoteTraceEvent): void {
      if (ev.kind === 'token') return;
      const ts = Number.isFinite(ev.ts) ? Math.floor(ev.ts!) : Date.now();
      if (ev.kind === 'thinking') {
        const text = ev.text ?? '';
        if (!text) return;
        const last = steps[steps.length - 1];
        if (last && last.kind === 'thinking' && (last.text?.length ?? 0) < MAX_REMOTE_STEP_OUTPUT_CHARS) {
          const remaining = MAX_REMOTE_STEP_OUTPUT_CHARS - (last.text?.length ?? 0);
          const slice = text.length > remaining ? text.slice(0, remaining) : text;
          const bytes = Buffer.byteLength(slice, 'utf8');
          if (canGrow(bytes)) {
            last.text = `${last.text ?? ''}${slice}`;
            last.endTs = ts;
            totalBytes += bytes;
          }
          return;
        }
        if (steps.length >= MAX_PERSISTED_REMOTE_STEPS) return;
        const bounded = text.slice(0, MAX_REMOTE_STEP_OUTPUT_CHARS);
        const bytes = Buffer.byteLength(bounded, 'utf8') + 64;
        if (!canGrow(bytes)) return;
        steps.push({ kind: 'thinking', text: bounded, status: 'done', ts, endTs: ts });
        totalBytes += bytes;
        return;
      }

      if (ev.kind === 'tool_start') {
        if (steps.length >= MAX_PERSISTED_REMOTE_STEPS) return;
        const toolName = (ev.toolName?.trim() || 'tool').slice(0, 64);
        const detail = ev.detail?.trim() ? ev.detail.trim().slice(0, MAX_REMOTE_TRACE_DETAIL_CHARS) : undefined;
        const callId = ev.callId?.trim() ? ev.callId.trim().slice(0, 128) : undefined;
        const cwd = ev.cwd?.trim() ? ev.cwd.trim().slice(0, 256) : undefined;
        const existingIdx = callId ? toolIndexByCallId.get(callId) : undefined;
        if (existingIdx !== undefined) {
          const existing = steps[existingIdx];
          if (existing && existing.kind === 'tool') {
            if (detail && !existing.detail) existing.detail = detail;
            if (cwd && !existing.cwd) existing.cwd = cwd;
          }
          return;
        }
        const bytes = Buffer.byteLength(toolName, 'utf8') + Buffer.byteLength(detail ?? '', 'utf8') + 128;
        if (!canGrow(bytes)) return;
        const step: PersistedRemoteTurnStep = {
          kind: 'tool',
          toolName,
          ...(detail ? { detail } : {}),
          ...(cwd ? { cwd } : {}),
          ...(callId ? { callId } : {}),
          status: 'running',
          ts,
        };
        const idx = steps.length;
        steps.push(step);
        if (callId) toolIndexByCallId.set(callId, idx);
        totalBytes += bytes;
        return;
      }

      if (ev.kind === 'tool_stdout') {
        const text = ev.text ?? '';
        if (!text) return;
        const callId = ev.callId?.trim();
        let target: PersistedRemoteTurnStep | undefined =
          callId !== undefined ? steps[toolIndexByCallId.get(callId) ?? -1] : undefined;
        if (!target) {
          for (let i = steps.length - 1; i >= 0; i -= 1) {
            if (steps[i]?.kind === 'tool') {
              target = steps[i];
              break;
            }
          }
        }
        if (target) appendOutput(target, text);
        return;
      }

      if (ev.kind === 'tool_end') {
        const callId = ev.callId?.trim();
        let target: PersistedRemoteTurnStep | undefined =
          callId !== undefined ? steps[toolIndexByCallId.get(callId) ?? -1] : undefined;
        if (!target) {
          for (let i = steps.length - 1; i >= 0; i -= 1) {
            const candidate = steps[i];
            if (candidate?.kind === 'tool' && candidate.status === 'running') {
              target = candidate;
              break;
            }
          }
        }
        if (!target && steps.length < MAX_PERSISTED_REMOTE_STEPS) {
          const toolName = (ev.toolName?.trim() || 'tool').slice(0, 64);
          const bytes = Buffer.byteLength(toolName, 'utf8') + 128;
          if (canGrow(bytes)) {
            target = {
              kind: 'tool',
              toolName,
              ...(ev.detail?.trim() ? { detail: ev.detail.trim().slice(0, MAX_REMOTE_TRACE_DETAIL_CHARS) } : {}),
              ...(ev.cwd?.trim() ? { cwd: ev.cwd.trim().slice(0, 256) } : {}),
              ...(callId ? { callId: callId.slice(0, 128) } : {}),
              status: 'done',
              ts,
            };
            const idx = steps.length;
            steps.push(target);
            if (callId) toolIndexByCallId.set(callId, idx);
            totalBytes += bytes;
          }
        }
        if (!target) return;
        if (ev.text) appendOutput(target, ev.text);
        if (typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode)) {
          target.exitCode = Math.trunc(ev.exitCode);
        }
        const failed = ev.isError === true || (target.exitCode !== undefined && target.exitCode !== 0);
        target.status = failed ? 'error' : 'done';
        target.endTs = ts;
      }
    },
    getSteps(): PersistedRemoteTurnStep[] {
      return steps.map((step) => ({
        ...step,
        status: step.status === 'running' ? 'done' : step.status,
      }));
    },
  };
}

interface ManifestFile {
  path: string;
  sha256?: string;
  content?: string;
  executable?: boolean;
}

interface ParsedRemoteTurnManifest {
  prompt?: string;
  systemPrompt?: string;
  attachments?: { kind: 'image' | 'file'; name: string; sha256: string }[];
  runtimeId?: string;
  model?: string;
  effort?: TurnEffort;
  subagents?: boolean;
  timeoutMs?: number;
  sessionId?: string;
  resumeSession?: boolean;
  sessionRuntimeId?: string;
  priorTurns?: RemoteWorkspacePriorTurn[];
  workspaceTruncation?: WorkspaceTruncation;
  workspaceWarning?: string;
  omittedUntracked?: { path: string; sizeBytes: number; reason: string }[];
  skippedSymlinks?: WorkspaceSymlinkInfo[];
  workspaceArchiveSha256?: string;
  gitSync?: GitSyncManifest;
  deliverables?: { issueId: string; files: { path: string; sha256: string; chunks?: string[] }[]; truncated: boolean };
  files?: ManifestFile[];
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= MIN_REMOTE_TURN_TIMEOUT_MS
    ? Math.min(MAX_REMOTE_TURN_TIMEOUT_MS, parsed)
    : fallback;
}

function clampTimeoutMs(
  raw: number | undefined,
  fallback: number,
  maxMs: number = MAX_REMOTE_TURN_TIMEOUT_MS,
): number {
  const upper = Math.max(MIN_REMOTE_TURN_TIMEOUT_MS, Math.min(MAX_REMOTE_TURN_TIMEOUT_MS, Math.floor(maxMs)));
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return Math.max(MIN_REMOTE_TURN_TIMEOUT_MS, Math.min(upper, Math.floor(fallback)));
  }
  return Math.max(MIN_REMOTE_TURN_TIMEOUT_MS, Math.min(upper, Math.floor(raw)));
}

function assertSafeRelativeWorkspacePath(relPath: string, workspaceDir: string): string {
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

function parseWorkspaceTruncation(raw: unknown): WorkspaceTruncation | undefined {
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

function formatWorkspaceTruncationNotice(truncation: WorkspaceTruncation): string {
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

function tryParseManifestObject(buf: Buffer): ParsedRemoteTurnManifest | null {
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

function extractTarArchiveAsync(
  archivePath: string,
  destDir: string,
  isGzip: boolean,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('turn_cancelled_during_extract'));
      return;
    }
    const { args, cwd } = buildTarCommand(isGzip ? 'extract-gzip' : 'extract', archivePath, destDir);
    execFile('tar', args, { cwd, signal, timeout: 60_000, windowsHide: true }, (err) => {
      try {
        normalizeExtractedTreePermissionsSync(destDir);
      } catch {
        // Best-effort post-extract permission normalization; never mask tar failures.
      }
      if (err) {
        reject(new Error(`remote_cas_archive_extract_failed: ${err.message}`));
        return;
      }
      resolve();
    });
  });
}

type CapabilitiesConfigLoadResult =
  | { status: 'loaded'; config: NodeCapabilitiesConfig }
  | { status: 'missing'; path: string }
  | { status: 'error'; path: string; reason: string };

function loadCapabilitiesConfigStrict(
  opts: RemoteCasTurnExecutorOptions,
  env: NodeJS.ProcessEnv,
): CapabilitiesConfigLoadResult {
  if (opts.capabilitiesConfig !== undefined) {
    return opts.capabilitiesConfig === null
      ? { status: 'missing', path: '<inline:null>' }
      : { status: 'loaded', config: opts.capabilitiesConfig };
  }
  if (opts.capabilitiesConfigPath === false) return { status: 'missing', path: '<disabled>' };

  let configPath: string;
  if (typeof opts.capabilitiesConfigPath === 'string' && opts.capabilitiesConfigPath.trim()) {
    configPath = opts.capabilitiesConfigPath.trim();
  } else {
    const dataDirCapPath = path.join(path.resolve(opts.dataDir), 'node-capabilities.json');
    try {
      fs.lstatSync(dataDirCapPath);
      configPath = dataDirCapPath;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        configPath = resolveNodeCapabilitiesConfigPath({ env });
      } else {
        return { status: 'error', path: dataDirCapPath, reason: errorMessage(err) };
      }
    }
  }

  let st: fs.Stats;
  try {
    st = fs.lstatSync(configPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing', path: configPath };
    }
    return { status: 'error', path: configPath, reason: errorMessage(err) };
  }
  if (st.isSymbolicLink()) return { status: 'error', path: configPath, reason: 'symlink_not_allowed' };
  if (!st.isFile()) return { status: 'error', path: configPath, reason: 'not_regular_file' };
  try {
    const loaded = loadNodeCapabilitiesConfig({ configPath });
    return loaded ? { status: 'loaded', config: loaded } : { status: 'missing', path: configPath };
  } catch (err: unknown) {
    return { status: 'error', path: configPath, reason: errorMessage(err) };
  }
}

function isDriverEvidenceDispatchReady(evidence: RuntimeEvidence | undefined): boolean {
  if (!evidence) return false;
  if (evidence.state !== 'unverified' && evidence.state !== 'verified') return false;
  if (evidence.authenticated === false) return false;
  if (evidence.reasonCode === 'AUTH_REQUIRED') return false;
  return true;
}

function invalidateRuntimeProbeCaches(
  runtimeId: string,
  discoveryCtx: DiscoveryContext,
  platform: NodeJS.Platform,
  now: () => number,
): void {
  const shortId = remoteRuntimeId(runtimeId);
  if (!shortId) return;
  const candidateIds = new Set<string>([shortId, `cli-${shortId}`]);
  const canonical = normalizeCliCatalogId(shortId);
  if (canonical) candidateIds.add(canonical);
  for (const cliId of candidateIds) {
    invalidateCliProbeDiskCache({
      cliId,
      env: discoveryCtx.env,
      homeDir: discoveryCtx.homeDir,
      platform,
      now,
    });
  }
}

async function resolveDriverAndModel(input: {
  registry: RuntimeDriverRegistry;
  discoveryCtx: DiscoveryContext;
  capabilityMount?: TurnCapabilityMount;
  sandboxMode: NonNullable<TurnRequest['sandboxMode']>;
  turn: TurnAssignFrame;
  manifest: ParsedRemoteTurnManifest | null;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): Promise<{ driver: RuntimeDriver; model?: string } | null> {
  const { registry, discoveryCtx, turn, manifest, dataDir, env, platform } = input;
  const assigned = parseRemoteModel(turn.model);
  const parsedModel = manifest?.model ? parseRemoteModel(manifest.model) : assigned;
  const agent = remoteRuntimeId(turn.agentType);
  const pins = new Set([
    assigned.driverId, parsedModel.driverId,
    manifest?.runtimeId && remoteRuntimeId(manifest.runtimeId),
    agent === 'default' ? undefined : agent,
  ].filter((id): id is string => Boolean(id)));
  const [id] = pins;
  if (id) {
    const driver = registry.get(id);
    if (!driver || id === 'cursor') throw new Error(`unsupported_remote_runtime:${id}`);
    if (pins.size > 1) throw new Error(`conflicting_remote_runtimes:${[...pins].join(',')}`);
    if (driver.kind === 'cli' && driver.sandboxModes?.includes(input.sandboxMode)) {
      const candidates = await driver.discover(discoveryCtx);
      if (!candidates.length) throw new Error(`unsupported_remote_runtime:${id}`);
    }
    return { driver, ...(parsedModel.model ? { model: parsedModel.model } : {}) };
  }

  const evaluateUnpinnedDriver = async (
    driver: RuntimeDriver,
  ): Promise<'missing' | 'unsupported' | 'unready' | 'ready'> => {
    try {
      const candidates = await driver.discover(discoveryCtx);
      if (candidates.length === 0) return 'missing';
      if (
        !driver.sandboxModes?.includes(input.sandboxMode) ||
        (input.capabilityMount && !driver.supportsCapabilityMount?.(input.capabilityMount))
      ) {
        return 'unsupported';
      }
      for (const candidate of candidates) {
        try {
          const evidence = await driver.inspect(candidate, discoveryCtx);
          if (isDriverEvidenceDispatchReady(evidence)) {
            return 'ready';
          }
        } catch {
          // Treat inspection throw as unready candidate.
        }
      }
      return 'unready';
    } catch {
      return 'missing';
    }
  };

  let unsupported: RuntimeDriver | undefined;
  let unreadyFallback: { driver: RuntimeDriver; model?: string } | undefined;
  const tryCandidate = async (
    driver: RuntimeDriver,
    model?: string,
  ): Promise<{ driver: RuntimeDriver; model?: string } | null> => {
    const state = await evaluateUnpinnedDriver(driver);
    const resolved = { driver, ...(model ? { model } : {}) };
    if (state === 'ready') return resolved;
    if (state === 'unsupported') unsupported ??= driver;
    else if (state === 'unready') unreadyFallback ??= resolved;
    return null;
  };

  let evaluatedPolicyDriverId: string | undefined;
  try {
    const setupPolicy = loadNodeSetupPolicy({ configDir: dataDir, env, platform });
    const policyRuntimeId = setupPolicy?.defaultRuntimeId ? remoteRuntimeId(setupPolicy.defaultRuntimeId) : undefined;
    const driver = policyRuntimeId && policyRuntimeId !== 'cursor' ? registry.get(policyRuntimeId) : undefined;
    if (driver) {
      evaluatedPolicyDriverId = driver.id;
      const ready = await tryCandidate(driver, parsedModel.model ?? setupPolicy?.defaultModel ?? undefined);
      if (ready) return ready;
    }
  } catch { /* fall back to driver discovery */ }

  for (const candidateId of DEFAULT_RUNTIME_DRIVER_PRIORITY) {
    if (candidateId === 'cursor' || candidateId === evaluatedPolicyDriverId) continue;
    const driver = registry.get(candidateId);
    if (!driver) continue;
    const ready = await tryCandidate(driver, parsedModel.model);
    if (ready) return ready;
  }
  return unreadyFallback ?? (unsupported ? { driver: unsupported } : null);
}

/**
 * Builds the default `executeRemoteTurn` handler wired into `RemoteCasTurnTransportAdapter`
 * for `leaf node connect --mode remote-cas`.
 */
export function createDefaultRemoteCasTurnExecutor(
  opts: RemoteCasTurnExecutorOptions,
): (
  turn: TurnAssignFrame,
  prepared: TurnTransportPrepareResult,
  signal: AbortSignal,
  blobStore: LocalCasBlobStore,
  hooks?: RemoteCasTurnHooks,
) => Promise<TurnExecutionOutcome> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? (() => Date.now());
  const maxTimeoutMs =
    opts.maxTimeoutMs !== undefined
      ? clampTimeoutMs(opts.maxTimeoutMs, MAX_REMOTE_TURN_TIMEOUT_MS)
      : env.LEAF_REMOTE_TURN_MAX_TIMEOUT_MS?.trim()
        ? parsePositiveIntEnv(env.LEAF_REMOTE_TURN_MAX_TIMEOUT_MS, MAX_REMOTE_TURN_TIMEOUT_MS)
        : opts.timeoutMs !== undefined
          ? clampTimeoutMs(opts.timeoutMs, DEFAULT_REMOTE_TURN_TIMEOUT_MS)
          : MAX_REMOTE_TURN_TIMEOUT_MS;
  const defaultTimeoutMs = clampTimeoutMs(
    opts.timeoutMs,
    parsePositiveIntEnv(env.LEAF_REMOTE_TURN_TIMEOUT_MS, DEFAULT_REMOTE_TURN_TIMEOUT_MS),
    maxTimeoutMs,
  );
  const workspaceTtlMs = parsePositiveIntEnv(
    env.LEAF_REMOTE_WORKSPACE_TTL_MS,
    opts.workspaceTtlMs ?? DEFAULT_REMOTE_WORKSPACE_TTL_MS,
  );
  const workspaceManager = opts.workspaceManager ?? new RemoteCasWorkspaceManager(opts.dataDir, { ttlMs: workspaceTtlMs });
  try {
    workspaceManager.sweepOrphanTurnDirs(now());
  } catch { /* best-effort startup orphan turn staging GC */ }
  const registry = opts.runtimeDrivers ?? createDefaultRuntimeDriverRegistry();

  return async (
    turn: TurnAssignFrame,
    prepared: TurnTransportPrepareResult,
    signal: AbortSignal,
    blobStore: LocalCasBlobStore,
    hooks?: RemoteCasTurnHooks,
  ): Promise<TurnExecutionOutcome> => {
    const startedAt = now();
    const queueMs = Math.max(0, startedAt - turn.ts);
    const errorOutcome = (error: string, exitAttribution: string): TurnExecutionOutcome => ({
      outcome: 'error',
      error,
      telemetry: { queueMs, exitAttribution },
    });

    if (signal.aborted) {
      const reason = typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason.trim() : 'turn_cancelled';
      return {
        outcome: 'cancelled',
        error: sanitizeOutboundText(reason),
        telemetry: { queueMs, exitAttribution: 'cancelled_before_start' },
      };
    }

    // Fail-closed capability verification: corrupt/symlink config ALWAYS fails closed,
    // Only verified host facts may be requested without node-capabilities.json.
    const capLoad = loadCapabilitiesConfigStrict(opts, env);
    if (capLoad.status === 'error') {
      return errorOutcome(sanitizeOutboundText(`remote_cas_capability_config_invalid:${capLoad.reason}`), 'capability_config_invalid');
    }
    const arch = opts.arch ?? process.arch;
    const sandboxMode = turn.sandboxMode ?? 'full_access';
    const required = turn.requiredCapabilities ?? [];
    const mismatch = required.find((cap) => parsePlatformTag(cap) && parsePlatformTag(cap) !== platformTag(platform, arch));
    if (mismatch) {
      return errorOutcome(`remote_cas_platform_mismatch: ${mismatch} on ${platform}-${arch}`, 'platform_mismatch');
    }
    let capabilityMount: TurnCapabilityMount | undefined;
    if (required.some((cap) => !parsePlatformTag(cap))) {
      if (capLoad.status === 'missing') {
        return errorOutcome(
          'remote_cas_capability_config_missing: requiredCapabilities requested without node-capabilities.json',
          'capability_config_missing',
        );
      }
      if (capLoad.status === 'loaded') {
        const mountRes = computeTurnCapabilityMount(turn, capLoad.config, {
          platform, arch,
          ...(opts.degradedCapabilities !== undefined ? { degradedCapabilities: opts.degradedCapabilities } : {}),
        });
        capabilityMount = mountRes.mount;
        if (!mountRes.allowed) {
          const detail = mountRes.deniedCapabilities
            .map((d) => `${d.capability}:${d.reason}`)
            .join('; ');
          return errorOutcome(sanitizeOutboundText(`remote_cas_capability_denied:${detail}`), 'capability_denied');
        }
      }
    }

    let acquiredTurnDir: AcquiredRemoteTurnStagingDir | null = null;
    let turnDir: string | null = null;
    let acquiredWorkspace: AcquiredRemoteWorkspace | null = null;
    let shouldRemoveFreshWorkspaceOnFail = false;
    const execAbort = new AbortController();
    let timedOut = false;
    let watchdogTimeoutReason: string | null = null;
    let effectiveTimeoutMs = defaultTimeoutMs;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let driverMetrics: TurnTelemetry = {};
    let driverRuntimeId: string | undefined;
    let subscriptionEstimatedCents: number | undefined;
    let driverStderr: string | undefined;
    let partialText: () => string = () => '';
    const failureOutcome = (
      outcome: 'error' | 'cancelled', code: string, message: string, phase?: string,
    ): TurnExecutionOutcome => {
      const completedAt = now();
      const durationMs = driverMetrics.durationMs || Math.max(0, completedAt - startedAt);
      let outputSha256: string | undefined;
      try {
        const stdout = sanitizeOutboundText(partialText(), 4_096);
        const diagDoc = {
          schemaVersion: 1, turnId: turn.turnId, actorId: prepared.actorId, nodeId: opts.nodeId,
          runtimeId: driverRuntimeId ?? turn.agentType, outcome, phase, errorCode: code,
          ...driverMetrics, durationMs, subscriptionEstimatedCents,
          stderr: sanitizeOutboundText(driverStderr || message, 4_096),
          ...(stdout ? { stdout } : {}), completedAt, latencyMs: durationMs,
        };
        outputSha256 = blobStore.putSync(Buffer.from(JSON.stringify(diagDoc), 'utf8')).sha256;
      } catch {
        // Diagnostic failure must not mask the original outcome.
      }
      return {
        outcome,
        ...(driverRuntimeId ? { runtimeId: driverRuntimeId } : {}),
        ...(outputSha256 ? { outputSha256 } : {}),
        error: sanitizeOutboundText(message),
        telemetry: { queueMs, ...driverMetrics, durationMs, exitAttribution: code },
      };
    };
    const abortOutcome = (): TurnExecutionOutcome => {
      if (signal.aborted) {
        const reason = typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason.trim() : 'turn_cancelled';
        return failureOutcome('cancelled', 'cancelled', reason, 'cancelled');
      }
      const timeoutDetail = watchdogTimeoutReason
        ? `${watchdogTimeoutReason}:${effectiveTimeoutMs}ms`
        : `remote_turn_timeout:${effectiveTimeoutMs}ms`;
      return failureOutcome('error', watchdogTimeoutReason ?? 'remote_turn_timeout', timeoutDetail, 'timed_out');
    };
    const onExternalAbort = () => {
      if (!execAbort.signal.aborted) {
        execAbort.abort(signal.reason ?? 'turn_cancelled');
      }
    };
    signal.addEventListener('abort', onExternalAbort, { once: true });

    try {
      acquiredTurnDir = workspaceManager.acquireTurnStagingDir(turn.turnId, startedAt);
      turnDir = acquiredTurnDir.turnDir;
      const { inputsDir } = acquiredTurnDir;
      const workspaceActorId = turn.actorId?.trim() || prepared.actorId;
      const workspaceIssueId = turn.issueId?.trim() || undefined;
      acquiredWorkspace = workspaceManager.acquireWorkspace(workspaceActorId, workspaceIssueId, startedAt);
      shouldRemoveFreshWorkspaceOnFail = acquiredWorkspace.created && acquiredWorkspace.meta.turnCount === 0;
      const workspaceDir = acquiredWorkspace.workspaceDir;

      // 1. Materialize hydrated CAS blobs into isolated `<turnDir>/inputs/` and parse input manifest.
      const inputTooLarge = (bytes: number): TurnExecutionOutcome =>
        errorOutcome(`remote_cas_input_too_large:${bytes}`, 'input_too_large');
      let totalMaterializedBytes = 0;
      const blobBuffers = new Map<string, Buffer>();
      const orderedShas: string[] = [];
      if (isValidSha256Hex(turn.inputManifestSha256)) {
        orderedShas.push(turn.inputManifestSha256);
      }
      for (const sha of turn.blobRefs ?? []) {
        if (isValidSha256Hex(sha) && !orderedShas.includes(sha)) orderedShas.push(sha);
      }
      for (const sha of prepared.hydratedBlobPaths?.keys() ?? []) {
        if (isValidSha256Hex(sha) && !orderedShas.includes(sha)) orderedShas.push(sha);
      }

      if (orderedShas.length > 0) {
        if (execAbort.signal.aborted) {
          throw new Error('turn_cancelled_during_materialize');
        }
        const fetchedBlobs = await blobStore.getMany(orderedShas, { signal: execAbort.signal });
        for (const sha of orderedShas) {
          if (execAbort.signal.aborted) {
            throw new Error('turn_cancelled_during_materialize');
          }
          const fetched = fetchedBlobs.get(sha);
          if (!fetched) {
            return errorOutcome(`remote_cas_blob_missing:${sha}`, 'blob_missing');
          }
          totalMaterializedBytes += fetched.data.byteLength;
          if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
            return inputTooLarge(totalMaterializedBytes);
          }
          blobBuffers.set(sha, fetched.data);
          fs.writeFileSync(path.join(inputsDir, sha), fetched.data, { mode: 0o600 });
        }
      }

      // Parse manifest ONLY from explicit `turn.inputManifestSha256` (never blind-scan ordinary `blobRefs`).
      let manifest: ParsedRemoteTurnManifest | null = null;
      if (turn.inputManifestSha256 !== undefined) {
        if (!isValidSha256Hex(turn.inputManifestSha256)) {
          return errorOutcome('remote_cas_invalid_manifest_sha256', 'invalid_manifest_sha256');
        }
        const manifestBuf = blobBuffers.get(turn.inputManifestSha256);
        if (!manifestBuf) {
          return errorOutcome(`remote_cas_blob_missing:${turn.inputManifestSha256}`, 'manifest_blob_missing');
        }
        manifest = tryParseManifestObject(manifestBuf);
        if (!manifest) {
          return errorOutcome(`remote_cas_invalid_manifest:${turn.inputManifestSha256}`, 'invalid_manifest');
        }
      }

      // Arm per-turn timeout honoring caller timeout up to the configured ceiling (`maxTimeoutMs`, default 1h).
      effectiveTimeoutMs = clampTimeoutMs(manifest?.timeoutMs ?? turn.timeoutMs, defaultTimeoutMs, maxTimeoutMs);
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        if (!execAbort.signal.aborted) {
          execAbort.abort('remote_turn_timeout');
        }
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      // 2. Materialize workspace: prefer Git incremental sync when manifest.gitSync is present,
      //    otherwise fall back to optional workspace tar archive + explicit manifest files.
      const deliverablesDir = manifest?.deliverables
        ? path.join(turnDir, 'deliverables', manifest.deliverables.issueId)
        : undefined;
      const reportBases = new Map<string, { sha256: string; sizeBytes: number }>();
      if (deliverablesDir && manifest?.deliverables) {
        fs.mkdirSync(deliverablesDir, { recursive: true, mode: 0o700 });
        // Reports have their own bounded input/output budget, independent of
        // the project snapshot. Never reuse a previous turn's staging area.
        let bytes = 0;
        for (const { path: name, sha256, chunks } of manifest.deliverables.files) {
          execAbort.signal.throwIfAborted();
          const target = assertSafeRelativeWorkspacePath(name, deliverablesDir);
          assertNotSymlinkChainSync(target, deliverablesDir);
          fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          const fh = await fs.promises.open(target, 'wx', 0o600);
          const hash = chunks ? createHash('sha256') : undefined;
          let sizeBytes = 0;
          try {
            for (const sha of chunks ?? [sha256]) {
              execAbort.signal.throwIfAborted();
              const blob = await blobStore.get(sha, { signal: execAbort.signal });
              if (!blob) throw new Error('remote_cas_blob_missing:' + sha);
              const len = blob.data.length;
              sizeBytes += len;
              bytes += len;
              if ((chunks ? !len || len > DELIVERABLE_CHUNK_BYTES : len > DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES) ||
                  sizeBytes > DELIVERABLE_MAX_FILE_BYTES || bytes > DELIVERABLE_MAX_TOTAL_BYTES) return inputTooLarge(bytes);
              hash?.update(blob.data);
              await fh.writeFile(blob.data);
            }
          } finally {
            await fh.close();
          }
          if (hash && hash.digest('hex') !== sha256) throw new Error('remote_cas_invalid_deliverables:hash_mismatch');
          reportBases.set(name, { sha256, sizeBytes });
        }
      }
      const activeGitSync = manifest?.gitSync;
      const effectiveWorkspaceTruncation =
        manifest?.workspaceTruncation ?? parseWorkspaceTruncation(turn.workspaceTruncation);
      const executionCwd = activeGitSync?.workspaceSubdir
        ? assertSafeRelativeWorkspacePath(activeGitSync.workspaceSubdir, workspaceDir)
        : workspaceDir;
      const hasExplicitFileSnapshot = !activeGitSync && Array.isArray(manifest?.files);
      if (activeGitSync) {
        await hydrateGitSyncWorkspace({
          workspaceDir,
          turnDir,
          gitSync: activeGitSync,
          blobBuffers,
          blobStore,
          signal: execAbort.signal,
          poolRootDir: path.join(opts.dataDir, 'git-pools'),
          ...(activeGitSync.repoKey ? { repoKey: activeGitSync.repoKey } : {}),
        });
      } else {
        // 2a. Materialize optional workspace archive (validated fail-closed against tar-slip / symlink / gzip bombs & 32 MiB budget).
        if (manifest?.workspaceArchiveSha256) {
          const archiveSha = manifest.workspaceArchiveSha256;
          const alreadyAccounted = blobBuffers.has(archiveSha);
          const archiveBuf = blobBuffers.get(archiveSha) ?? (await blobStore.get(archiveSha, { signal: execAbort.signal }))?.data;
          if (!archiveBuf) {
            return errorOutcome(`remote_cas_blob_missing:${archiveSha}`, 'workspace_archive_missing');
          }
          const remainingBudget = MAX_TOTAL_MATERIALIZED_BYTES - totalMaterializedBytes;
          if (remainingBudget <= 0 || (!alreadyAccounted && archiveBuf.byteLength > remainingBudget)) {
            return inputTooLarge(totalMaterializedBytes + (alreadyAccounted ? 0 : archiveBuf.byteLength));
          }
          const isGzip = archiveBuf.byteLength >= 2 && archiveBuf[0] === 0x1f && archiveBuf[1] === 0x8b;
          const archivePath = path.join(turnDir, isGzip ? 'workspace.tar.gz' : 'workspace.tar');
          await fs.promises.writeFile(archivePath, archiveBuf, { mode: 0o600 });
          if (!acquiredWorkspace.created) {
            normalizeExtractedTreePermissionsSync(workspaceDir);
          }
          const validated = await assertSafeTarArchiveSync.async(archivePath, workspaceDir, {
            maxUncompressedBytes: remainingBudget,
            maxEntries: MAX_REMOTE_WORKSPACE_TAR_ENTRIES,
            signal: execAbort.signal,
          });
          await extractTarArchiveAsync(archivePath, workspaceDir, validated.isGzip, execAbort.signal);
          try { await fs.promises.rm(archivePath, { force: true }); } catch { /* ignore */ }
          totalMaterializedBytes += alreadyAccounted
            ? validated.uncompressedBytes
            : Math.max(archiveBuf.byteLength, validated.uncompressedBytes);
          if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
            return inputTooLarge(totalMaterializedBytes);
          }
        }

        // 2b. Materialize optional manifest files safely inside persistent `workspaceDir`.
        if (hasExplicitFileSnapshot && manifest?.files) {
          if (manifest.files.length > MAX_MANIFEST_FILES) {
            return errorOutcome(`remote_cas_too_many_files:${manifest.files.length}`, 'too_many_files');
          }
          const validatedManifestFiles: Array<{ file: ManifestFile; targetAbs: string }> = [];
          for (const f of manifest.files) {
            if (execAbort.signal.aborted) break;
            const targetAbs = assertSafeRelativeWorkspacePath(f.path, workspaceDir);
            assertNotSymlinkChainSync(targetAbs, workspaceDir);
            validatedManifestFiles.push({ file: f, targetAbs });
          }
          const fetchedFileBlobs = await fetchMissingCasBlobsAsync(
            validatedManifestFiles.flatMap(({ file }) => (file.sha256 ? [file.sha256] : [])),
            blobBuffers,
            blobStore,
            execAbort.signal,
          );
          const inputs: Array<{ targetAbs: string; fileBuf: Buffer; executable?: boolean }> = [];
          for (const { file: f, targetAbs } of validatedManifestFiles) {
            if (execAbort.signal.aborted) break;
            let fileBuf: Buffer;
            if (f.sha256) {
              const resolved = blobBuffers.get(f.sha256) ?? fetchedFileBlobs?.get(f.sha256)?.data;
              if (!resolved) {
                return errorOutcome(`remote_cas_blob_missing:${f.sha256}`, 'manifest_file_blob_missing');
              }
              fileBuf = resolved;
            } else {
              fileBuf = Buffer.from(f.content ?? '', 'utf8');
            }
            totalMaterializedBytes += fileBuf.byteLength;
            if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
              return inputTooLarge(totalMaterializedBytes);
            }
            inputs.push({ targetAbs, fileBuf, executable: f.executable });
          }
          if (execAbort.signal.aborted) return abortOutcome();
          // A truncated snapshot is a partial view of the persistent workspace.
          // Keep unlisted files so a later complete snapshot can reconcile them
          // and remote turns can continue editing omitted files safely.
          if (!acquiredWorkspace.created && !manifest.workspaceArchiveSha256 && !effectiveWorkspaceTruncation?.truncated) {
            pruneUnlistedWorkspaceFiles(workspaceDir, new Set(inputs.map(input => input.targetAbs)));
          }
          for (const { targetAbs, fileBuf, executable } of inputs) {
            fs.mkdirSync(path.dirname(targetAbs), { recursive: true, mode: 0o700 });
            assertNotSymlinkChainSync(targetAbs, workspaceDir);
            let needsWrite = true;
            try {
              const st = fs.lstatSync(targetAbs);
              if (st.isFile() && st.size === fileBuf.byteLength) {
                const existingBuf = fs.readFileSync(targetAbs);
                if (computeSha256(existingBuf) === computeSha256(fileBuf)) {
                  needsWrite = false;
                }
              }
            } catch { /* file does not exist yet */ }
            if (needsWrite) {
              fs.writeFileSync(targetAbs, fileBuf, { mode: 0o600 });
            }
            // Creation mode alone cannot override an existing archive entry or umask.
            if (process.platform !== 'win32' && executable !== undefined) {
              fs.chmodSync(targetAbs, executable ? 0o755 : 0o600);
            }
          }
        }
      }

      if (signal.aborted || execAbort.signal.aborted) return abortOutcome();

      // 4. actionScope is audit metadata. Only actual task inputs may become the prompt.
      let promptBody = manifest?.prompt ?? '';
      if (!promptBody && orderedShas.length > 0) {
        const parts: string[] = [];
        let accBytes = 0;
        for (const sha of orderedShas) {
          const buf = blobBuffers.get(sha);
          if (sha === turn.inputManifestSha256 || !buf || buf.includes(0) || !isUtf8(buf)) continue;
          const remaining = MAX_INLINE_TEXT_PROMPT_BYTES - accBytes;
          if (remaining <= 0) break;
          const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
          parts.push(slice.toString('utf8'));
          accBytes += slice.byteLength;
        }
        promptBody = parts.join('\n\n').trim();
      }
      if (!promptBody) {
        return errorOutcome('remote_cas_missing_prompt', 'missing_prompt');
      }
      // Persist turn attachments under the actor/session workspace root (outside `workspaceDir` so
      // artifact/git scans never touch them, and cleaned up automatically with workspace TTL / kill).
      const attachments = manifest?.attachments ?? [];
      const attachmentLines: string[] = [];
      if (attachments.length > 0) {
        ensureNonSymlinkDir(acquiredWorkspace.attachmentsDir, `workspace attachments ${acquiredWorkspace.workspaceKey}`);
      }
      const fetchedAttachments = await fetchMissingCasBlobsAsync(
        attachments.map((a) => a.sha256),
        blobBuffers,
        blobStore,
        execAbort.signal,
      );
      for (const a of attachments) {
        if (execAbort.signal.aborted) return abortOutcome();
        const data = blobBuffers.get(a.sha256) ?? fetchedAttachments?.get(a.sha256)?.data;
        if (!data) throw new Error('remote_cas_attachment_missing');
        totalMaterializedBytes += data.length;
        if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) return inputTooLarge(totalMaterializedBytes);
        const rawBase = path.win32.basename(a.name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
        const safeName = !rawBase || rawBase === '.' || rawBase === '..' ? 'attachment' : rawBase;
        const fileName = `${a.sha256.slice(0, 16)}-${safeName}`;
        const target = path.join(acquiredWorkspace.attachmentsDir, fileName);
        assertNotSymlinkChainSync(target, acquiredWorkspace.attachmentsDir);
        let needsWrite = true;
        try {
          const st = fs.lstatSync(target);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`remote_cas_symlink_denied: refusing non-file attachment target "${fileName}"`);
          }
          if (st.size === data.byteLength && computeSha256(fs.readFileSync(target)) === a.sha256) {
            needsWrite = false;
          }
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        if (needsWrite) {
          fs.writeFileSync(target, data, { mode: 0o600 });
        }
        attachmentLines.push(`[${a.kind}: ${JSON.stringify(a.name)}] (${target})`);
      }
      const body = attachmentLines.length ? promptBody + '\n\n' + attachmentLines.join('\n') : promptBody;
      const truncationNotice =
        !activeGitSync && effectiveWorkspaceTruncation?.truncated
          ? formatWorkspaceTruncationNotice(effectiveWorkspaceTruncation)
          : undefined;
      const deliverablesNote = deliverablesDir && manifest?.deliverables
        ? `[Deliverables dir: ${deliverablesDir} — write issue deliverables here (outside the code workspace) and cite them as deliverables/${manifest.deliverables.issueId}/<filename>]`
        : undefined;
      const prompt = [manifest?.systemPrompt?.trim(), truncationNotice, body, deliverablesNote,
        manifest?.deliverables?.truncated ? 'The deliverables snapshot is incomplete. Other files may exist on the host.' : undefined]
        .filter((part): part is string => Boolean(part))
        .join('\n\n');

      // 5. Resolve RuntimeDriver and execute in isolated `workspaceDir` with timeout & AbortSignal.
      const discoveryCtx = buildDiscoveryContext({
        env: deliverablesDir ? { ...env, LEAF_DELIVERABLES_DIR: deliverablesDir } : env,
        platform,
        timeoutMs: effectiveTimeoutMs,
        signal: execAbort.signal,
        ...(opts.runCommand ? { runCommand: opts.runCommand } : {}),
        ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
        now,
      });

      const resolved = await resolveDriverAndModel({
        registry,
        discoveryCtx,
        capabilityMount,
        sandboxMode,
        turn,
        manifest,
        dataDir: opts.dataDir,
        env,
        platform,
      });
      if (!resolved) {
        return errorOutcome(
          sanitizeOutboundText(
            `remote_cas_no_supported_runtime: no local runtime driver available for agentType="${turn.agentType}"`,
          ),
          'no_supported_runtime',
        );
      }

      const { driver } = resolved;
      if (!driver.sandboxModes?.includes(sandboxMode)) {
        return errorOutcome(
          sanitizeOutboundText(
            `remote_cas_unsupported_sandbox: ${formatUnsupportedSandboxMessage({
              driverId: driver.id,
              driverLabel: driver.label,
              sandboxMode,
              supportedModes: driver.sandboxModes,
            })}`,
          ),
          'unsupported_sandbox',
        );
      }
      if (capabilityMount && !driver.supportsCapabilityMount?.(capabilityMount)) {
        return errorOutcome(
          `remote_cas_unsupported_mount: ${driver.id} cannot enforce requested capabilities`,
          'unsupported_mount',
        );
      }
      if (hooks?.isConnected?.() ?? true) {
        hooks?.onProgress?.('running');
      }
      // 6. Session continuity: Gateway is the single authority for whether to resume.
      //    When resume is forbidden (e.g. A->B->A node hop), runtime mismatches, or driver lacks
      //    native resume, NEVER resurrect local meta.json sessionId — inject prior-turn history instead.
      const explicitNoResume = manifest?.resumeSession === false;
      const gatewayProvidedSessionId = sanitizeRemoteSessionId(turn.sessionId) ?? manifest?.sessionId;
      const manifestSessionRuntimeMismatch = Boolean(
        manifest?.sessionRuntimeId &&
        remoteRuntimeId(manifest.sessionRuntimeId) !== remoteRuntimeId(resolved.driver.id),
      );
      const localMetaMatchesDriver =
        Boolean(acquiredWorkspace.meta.runtimeId) &&
        remoteRuntimeId(acquiredWorkspace.meta.runtimeId!) === remoteRuntimeId(resolved.driver.id);
      const localMetaSessionMismatch = Boolean(
        !manifest?.sessionRuntimeId &&
        gatewayProvidedSessionId &&
        acquiredWorkspace.meta.sessionId === gatewayProvidedSessionId &&
        acquiredWorkspace.meta.runtimeId &&
        !localMetaMatchesDriver,
      );
      const allowLocalMetaFallback =
        !explicitNoResume &&
        !gatewayProvidedSessionId &&
        !(manifest?.priorTurns && manifest.priorTurns.length > 0) &&
        localMetaMatchesDriver;
      const candidateResumeSessionId =
        explicitNoResume || manifestSessionRuntimeMismatch || localMetaSessionMismatch
          ? undefined
          : (gatewayProvidedSessionId ?? (allowLocalMetaFallback ? acquiredWorkspace.meta.sessionId : undefined));
      const driverSupportsResume = resolved.driver.supportsSessionResume !== false;
      let activeResumeSessionId = driverSupportsResume ? candidateResumeSessionId : undefined;
      const priorTurns = manifest?.priorTurns?.length
        ? manifest.priorTurns
        : (acquiredWorkspace.meta.priorTurns ?? []);
      const buildAttemptPrompt = (resumeId: string | undefined): string =>
        !resumeId && priorTurns.length > 0
          ? `${formatPriorTurnsContext(priorTurns)}\n\n${prompt}`
          : prompt;

      // Driver execution is starting — preserve the persistent workspace even if interrupted.
      shouldRemoveFreshWorkspaceOnFail = false;

      const snapshotEquals = (
        a: ReturnType<typeof snapshotWorkspace>,
        b: ReturnType<typeof snapshotWorkspace>,
      ): boolean => {
        if (a.files.size !== b.files.size) return false;
        for (const [k, v] of a.files) {
          const bv = b.files.get(k);
          if (!bv || bv.sha256 !== v.sha256 || bv.executable !== v.executable) return false;
        }
        return true;
      };

      const effectiveEffort = manifest?.effort ?? turn.effort;
      const effectiveSubagents = manifest?.subagents ?? turn.subagents;

      const runDriverAttempt = async (resumeId: string | undefined) => {
        const turnReq: TurnRequest = {
          sandboxMode,
          ...(capabilityMount ? { capabilityMount } : {}),
          runtimeId: resolved.driver.id,
          prompt: buildAttemptPrompt(resumeId),
          ...(resolved.model ? { model: resolved.model } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(effectiveSubagents !== undefined ? { subagents: effectiveSubagents } : {}),
          ...(resumeId ? { resumeSessionId: resumeId } : {}),
          cwd: executionCwd,
          ...(deliverablesDir ? { deliverablesDir } : {}),
          timeoutMs: effectiveTimeoutMs,
        };
        let completedText = '';
        const deltaChunks: string[] = [];
        driverRuntimeId = resolved.driver.id;
        driverStderr = undefined;
        partialText = () => completedText || deltaChunks.join('');
        let deltaBufferBytes = 0;
        let deltaTruncated = false;
        let completedModel = resolved.model;
        let observedSessionId: string | undefined;
        let usage: TurnUsage | undefined;
        let stepUsage = false;
        let modelUsage: TurnResultMetrics['modelUsage'];
        let latencyMs = 0;
        let errorCode: string | undefined;
        let errorMessage: string | undefined;
        let lastProgressAt = 0;
        let realWorkspaceDir = workspaceDir;
        try {
          realWorkspaceDir = fs.realpathSync.native(workspaceDir);
        } catch {
          realWorkspaceDir = path.resolve(workspaceDir);
        }
        const workspacePrefixes = [...new Set([realWorkspaceDir, path.resolve(workspaceDir), workspaceDir])]
          .filter((p) => Boolean(p))
          .sort((a, b) => b.length - a.length);
        const stepCollector = createRemoteTurnStepCollector();
        const pendingTraceEvents: RemoteTraceEvent[] = [];
        let pendingTelemetry: TurnTelemetry | undefined;
        let progressFlushTimer: ReturnType<typeof setTimeout> | null = null;
        let parentReport: ParentReport | undefined;
        let reportIdleTimer: ReturnType<typeof setTimeout> | undefined;
        let reportReaped = false;
        const postEndReapMs = parseRemoteNonNegInt(env.LEAF_TURN_POST_END_REAP_MS, 60_000, 1);
        const postReportIdleReapMs = parseRemoteNonNegInt(env.LEAF_TURN_POST_REPORT_IDLE_REAP_MS, 300_000, 0);
        const pendingReports = new Map<string, ParentReport>();
        const watchdogPolicy = resolveTurnTimeoutPolicy(env, {
          hardTurnTimeoutMs: effectiveTimeoutMs,
          ...(effectiveEffort === 'persistent' ? { persistent: true } : {}),
        });
        const watchdog = createTurnWatchdog(
          watchdogPolicy,
          (reason) => {
            if (reportReaped || signal.aborted) return;
            timedOut = true;
            watchdogTimeoutReason = reason;
            if (!execAbort.signal.aborted) {
              execAbort.abort(reason);
            }
          },
          { checkIntervalMs: Math.min(1_000, Math.max(25, Math.floor(effectiveTimeoutMs / 4))) },
        );

        const driverAbort = new AbortController();
        const forwardExecAbort = (): void => {
          if (!driverAbort.signal.aborted) {
            driverAbort.abort(execAbort.signal.reason);
          }
        };
        if (execAbort.signal.aborted) {
          forwardExecAbort();
        } else {
          execAbort.signal.addEventListener('abort', forwardExecAbort, { once: true });
        }

        // Both kinds of report need a full quiet window after the last delta.
        // A successful --end takes precedence over any earlier ordinary report.
        const resetReportIdleTimer = (): void => {
          if (!parentReport) return;
          clearTimeout(reportIdleTimer);
          const terminal = parentReport === 'end';
          const delay = terminal ? postEndReapMs : postReportIdleReapMs;
          if (delay <= 0 || watchdog.activeToolCount() > 0 || driverAbort.signal.aborted) return;
          reportIdleTimer = setTimeout(() => {
            if (watchdog.activeToolCount() > 0 || driverAbort.signal.aborted || execAbort.signal.aborted || signal.aborted || timedOut) return;
            reportReaped = true;
            driverAbort.abort(terminal ? 'remote_post_end_reap' : 'remote_post_report_idle_reap');
          }, delay);
          reportIdleTimer.unref?.();
        };

        const clearProgressTimer = (): void => {
          if (progressFlushTimer !== null) {
            clearTimeout(progressFlushTimer);
            progressFlushTimer = null;
          }
        };

        const sanitizeTraceEvent = (rawEv: RemoteTraceEvent, fallbackTs: number): RemoteTraceEvent => {
          const evTs = Number.isFinite(rawEv.ts) ? Math.floor(rawEv.ts!) : fallbackTs;
          const normDetail = typeof rawEv.detail === 'string' && rawEv.detail.trim()
            ? sanitizeOutboundText(
                normalizeRemoteWorkspacePathsInText(rawEv.detail.trim(), workspacePrefixes),
                MAX_REMOTE_TRACE_DETAIL_CHARS,
              )
            : undefined;
          const normText = typeof rawEv.text === 'string' && rawEv.text.length > 0
            ? sanitizeOutboundText(
                normalizeRemoteWorkspacePathsInText(rawEv.text, workspacePrefixes),
                MAX_REMOTE_TRACE_TEXT_CHARS,
              )
            : undefined;
          const normCwd = normalizeRemoteStepCwd(rawEv.cwd, workspaceDir, realWorkspaceDir);
          return {
            kind: rawEv.kind,
            ...(rawEv.toolName?.trim() ? { toolName: rawEv.toolName.trim().slice(0, 64) } : {}),
            ...(rawEv.callId?.trim() ? { callId: rawEv.callId.trim().slice(0, 128) } : {}),
            ...(normDetail ? { detail: normDetail } : {}),
            ...(normText ? { text: normText } : {}),
            ...(normCwd ? { cwd: normCwd } : {}),
            ...(typeof rawEv.exitCode === 'number' && Number.isFinite(rawEv.exitCode)
              ? { exitCode: Math.trunc(rawEv.exitCode) }
              : {}),
            ...(rawEv.isError === true ? { isError: true } : {}),
            ts: evTs,
          };
        };

        const enqueueTraceEvent = (ev: RemoteTraceEvent): void => {
          const last = pendingTraceEvents[pendingTraceEvents.length - 1];
          if (
            last &&
            last.kind === ev.kind &&
            (ev.kind === 'token' || ev.kind === 'thinking' || (ev.kind === 'tool_stdout' && last.callId === ev.callId))
          ) {
            const merged = `${last.text ?? ''}${ev.text ?? ''}`;
            if (merged.length <= MAX_REMOTE_TRACE_TEXT_CHARS) {
              pendingTraceEvents[pendingTraceEvents.length - 1] = {
                ...last,
                text: merged,
                ts: ev.ts ?? last.ts,
              };
              return;
            }
          }
          pendingTraceEvents.push(ev);
        };

        const flushProgressEvents = (fallbackText?: string): void => {
          clearProgressTimer();
          const telemetryToSend = pendingTelemetry;
          pendingTelemetry = undefined;
          if (pendingTraceEvents.length === 0) {
            if ((fallbackText || telemetryToSend) && (hooks?.isConnected?.() ?? true)) {
              lastProgressAt = now();
              hooks?.onProgress?.(
                'streaming',
                fallbackText ? sanitizeOutboundText(fallbackText, 120) : undefined,
                undefined,
                telemetryToSend,
              );
            }
            return;
          }
          if (!(hooks?.isConnected?.() ?? true)) {
            pendingTraceEvents.length = 0;
            return;
          }
          const batch = pendingTraceEvents.splice(0, MAX_PROGRESS_BATCH_EVENTS);
          let summary: string | undefined;
          for (let i = batch.length - 1; i >= 0; i -= 1) {
            summary = formatTraceEventSummary(batch[i]!);
            if (summary) break;
          }
          if (!summary && fallbackText) {
            summary = sanitizeOutboundText(fallbackText, 120);
          }
          lastProgressAt = now();
          hooks?.onProgress?.('streaming', summary, batch, telemetryToSend);
          if (pendingTraceEvents.length > 0) {
            progressFlushTimer = setTimeout(() => flushProgressEvents(), PROGRESS_THROTTLE_MS);
            progressFlushTimer.unref?.();
          }
        };

        const gitBefore: GitWorkspaceBeforeState | null = activeGitSync
          ? await captureGitWorkspaceBefore(workspaceDir, execAbort.signal, activeGitSync.checkoutEol)
          : null;
        const before = activeGitSync ? null : snapshotWorkspace(workspaceDir);
        try {
          for await (const ev of resolved.driver.execute(turnReq, driverAbort.signal, discoveryCtx)) {
            if (ev.type === 'started') {
              watchdog.onActivity({ setupOnly: true });
              const sid = sanitizeRemoteSessionId(ev.sessionId);
              if (sid) observedSessionId = sid;
            } else if (ev.type === 'delta') {
              watchdog.onActivity();
              const rawDeltaTelemetry = (ev as { telemetry?: TurnTelemetry }).telemetry;
              if (rawDeltaTelemetry?.usage?.contextTokens) {
                pendingTelemetry = rawDeltaTelemetry;
              }
              if (!deltaTruncated && ev.text) {
                const chunkBytes = Buffer.byteLength(ev.text, 'utf8');
                const remaining = MAX_DELTA_BUFFER_BYTES - deltaBufferBytes;
                if (chunkBytes <= remaining) {
                  deltaChunks.push(ev.text);
                  deltaBufferBytes += chunkBytes;
                } else {
                  if (remaining > 0) {
                    deltaChunks.push(Buffer.from(ev.text, 'utf8').subarray(0, remaining).toString('utf8'));
                    deltaBufferBytes = MAX_DELTA_BUFFER_BYTES;
                  }
                  deltaTruncated = true;
                }
              }
              const ts = now();
              const rawTraceEvents = (ev as { traceEvents?: readonly RemoteTraceEvent[] }).traceEvents;
              if (Array.isArray(rawTraceEvents) && rawTraceEvents.length > 0) {
                for (const rawTraceEv of rawTraceEvents) {
                  const callKey = rawTraceEv.callId || rawTraceEv.toolName || 'tool';
                  if (rawTraceEv.kind === 'tool_start') {
                    const detail = rawTraceEv.detail ?? rawTraceEv.text;
                    const report = detail && remoteParentReport(detail, rawTraceEv.toolName);
                    if (report) pendingReports.set(callKey, report);
                    else pendingReports.delete(callKey);
                    watchdog.onToolStart(callKey, rawTraceEv.toolName, detail);
                  } else if (rawTraceEv.kind === 'tool_end') {
                    watchdog.onToolEnd(callKey);
                    const succeeded = rawTraceEv.isError !== true &&
                      (rawTraceEv.exitCode === 0 || (rawTraceEv.exitCode === undefined && rawTraceEv.isError === false));
                    if (succeeded && parentReport !== 'end') {
                      const report = rawTraceEv.detail
                        ? remoteParentReport(rawTraceEv.detail, rawTraceEv.toolName)
                        : pendingReports.get(callKey);
                      if (report) parentReport = report;
                    }
                    pendingReports.delete(callKey);
                  }
                  const sanitizedEv = sanitizeTraceEvent(rawTraceEv, ts);
                  stepCollector.record(sanitizedEv);
                  enqueueTraceEvent(sanitizedEv);
                }
                if (pendingTraceEvents.length >= MAX_PROGRESS_BATCH_EVENTS || ts - lastProgressAt >= PROGRESS_THROTTLE_MS) {
                  flushProgressEvents(ev.text);
                } else if (progressFlushTimer === null) {
                  const waitMs = Math.max(1, PROGRESS_THROTTLE_MS - (ts - lastProgressAt));
                  progressFlushTimer = setTimeout(() => flushProgressEvents(), waitMs);
                  progressFlushTimer.unref?.();
                }
              } else if (ev.text || pendingTelemetry) {
                if (ts - lastProgressAt >= PROGRESS_THROTTLE_MS && (hooks?.isConnected?.() ?? true)) {
                  const telemetryToSend = pendingTelemetry;
                  pendingTelemetry = undefined;
                  lastProgressAt = ts;
                  const normalizedSummary = ev.text
                    ? sanitizeOutboundText(normalizeRemoteWorkspacePathsInText(ev.text, workspacePrefixes), 120)
                    : undefined;
                  hooks?.onProgress?.('streaming', normalizedSummary, undefined, telemetryToSend);
                } else if (pendingTelemetry && progressFlushTimer === null) {
                  const waitMs = Math.max(1, PROGRESS_THROTTLE_MS - (ts - lastProgressAt));
                  progressFlushTimer = setTimeout(() => flushProgressEvents(), waitMs);
                  progressFlushTimer.unref?.();
                }
              }
              resetReportIdleTimer();
            } else {
              completedModel = ev.model ?? completedModel;
              if (ev.usage) {
                usage = ev.usage;
                stepUsage = ev.type === 'error' && ev.stepUsage === true;
                modelUsage = ev.modelUsage;
              }
              if (ev.type === 'completed') {
                completedText = ev.text;
                const sid = sanitizeRemoteSessionId(ev.sessionId);
                if (sid) observedSessionId = sid;
                latencyMs = ev.latencyMs;
              } else {
                // Only suppress a cancellation caused by a report timer that
                // already fired. A late reap cannot erase an earlier failure.
                if (reportReaped && !signal.aborted && !timedOut && (ev.code === 'CANCELLED' || ev.code === 'VERIFY_TIMEOUT')) continue;
                errorCode = ev.code;
                errorMessage = ev.message;
                driverStderr = ev.stderr || ev.message;
              }
            }
          }
          while (pendingTraceEvents.length > 0 || pendingTelemetry) {
            flushProgressEvents();
          }
        } finally {
          execAbort.signal.removeEventListener('abort', forwardExecAbort);
          clearProgressTimer();
          clearTimeout(reportIdleTimer);
          watchdog.dispose();
        }
        return {
          before,
          gitBefore,
          completedText,
          deltaChunks,
          deltaTruncated,
          steps: stepCollector.getSteps(),
          completedModel,
          observedSessionId,
          usage,
          stepUsage,
          modelUsage,
          latencyMs,
          errorCode,
          errorMessage,
        };
      };

      let sessionWasReset = false;
      let attempt = await runDriverAttempt(activeResumeSessionId);
      if (
        attempt.errorCode &&
        activeResumeSessionId &&
        !signal.aborted &&
        !timedOut &&
        isStaleRemoteSessionError(attempt.errorCode, attempt.errorMessage)
      ) {
        // Clear dead cached sessionId on the node immediately so it can never be resurrected.
        const { sessionId: _droppedSessionId, ...metaWithoutSession } = acquiredWorkspace.meta;
        workspaceManager.saveMeta(acquiredWorkspace.workspaceKey, {
          ...metaWithoutSession,
          lastUsedAt: now(),
        });
        sessionWasReset = true;
        const workspaceUnchanged = activeGitSync && attempt.gitBefore
          ? await gitWorkspaceMatchesBefore(workspaceDir, attempt.gitBefore, execAbort.signal)
          : Boolean(attempt.before && snapshotEquals(attempt.before, snapshotWorkspace(workspaceDir)));
        const definitelyUnexecuted =
          !attempt.completedText &&
          !attempt.usage?.inputTokens && !attempt.usage?.outputTokens && !attempt.usage?.costUsd &&
          !attempt.usage?.cacheReadTokens && !attempt.usage?.cacheWriteTokens &&
          attempt.deltaChunks.length === 0 &&
          !execAbort.signal.aborted &&
          workspaceUnchanged &&
          (!deliverablesDir || deliverablesUnchanged(deliverablesDir, reportBases));
        if (definitelyUnexecuted) {
          activeResumeSessionId = undefined;
          attempt = await runDriverAttempt(undefined);
        }
      }

      const interrupted = signal.aborted || timedOut;
      const effectiveSessionId = attempt.observedSessionId ?? activeResumeSessionId;
      const runtimeId = resolved.driver.id;
      const raw = readTurnUsage(attempt.usage);
      const prior = acquiredWorkspace.meta;
      // AGY result counters span the native session. Never apply a watermark
      // from another runtime or a session abandoned during stale-resume retry.
      const accounting = raw && reconcileUsageAndCost({
        rawUsage: {
          ...raw, costCents: raw.costUsd === undefined ? undefined : raw.costUsd * 100,
          ...(attempt.stepUsage && runtimeId === 'agy' ? { usageKind: 'step' } : {}),
        },
        rawCli: runtimeId, model: attempt.completedModel ?? runtimeId, targetContinuationKey: runtimeId,
        modelUsage: attempt.modelUsage,
        // Only credentials visible to the CLI affect billing. Pricing stays on the node.
        env: resolved.driver.kind === 'cli'
          ? { ...sanitizeCliExecuteEnv(discoveryCtx.env), LEAF_MODEL_PRICING_JSON: env.LEAF_MODEL_PRICING_JSON }
          : env,
        ownerSessionId: effectiveSessionId ?? null, turnSucceeded: !attempt.errorCode && !interrupted, sawStepUsage: attempt.stepUsage,
        lookupPriorWatermark: sid => sid === activeResumeSessionId && sid === prior.sessionId && prior.runtimeId === runtimeId
          ? prior.sessionCumulativeUsage ?? null : null,
        runningWatermarks: new Map(),
      });
      // A failed cumulative result may be rolled back to zero by reconciliation.
      // Keep upstream sub-cent precision on ordinary per-turn charges.
      let costUsd: number | undefined;
      if (accounting?.billingMode === 'billed' && raw?.costUsd !== undefined) {
        const useDelta = accounting.deltaApplied || (!attempt.stepUsage && (attempt.errorCode || interrupted) && accounting.computedWatermark);
        costUsd = useDelta ? accounting.costCents / 100 : raw.costUsd;
      }
      const usage = accounting && readTurnUsage({ ...accounting.usage, costUsd });

      const turnMetrics: TurnTelemetry = {
        ...(attempt.completedModel ? { model: sanitizeOutboundText(attempt.completedModel, 256) } : {}),
        ...(usage ? { usage } : {}),
      };
      driverMetrics = { ...turnMetrics, durationMs: attempt.latencyMs };
      subscriptionEstimatedCents = accounting?.subscriptionEstimatedCents;
      if (attempt.errorCode || interrupted) {
        // A failed resumed AGY turn can still advance its session counters.
        if (accounting?.computedWatermark && !sessionWasReset && effectiveSessionId &&
            effectiveSessionId === prior.sessionId && prior.runtimeId === runtimeId) {
          workspaceManager.saveMeta(acquiredWorkspace.workspaceKey, {
            ...prior, sessionCumulativeUsage: accounting.computedWatermark,
          });
        }
        if (interrupted || !attempt.errorCode) return abortOutcome();
        const effectiveCode =
          sessionWasReset && isStaleRemoteSessionError(attempt.errorCode, attempt.errorMessage)
            ? 'SESSION_RESUME_INVALID'
            : attempt.errorCode;
        if (
          resolved.driver.kind === 'cli' &&
          (effectiveCode === 'AUTH_REQUIRED' || effectiveCode === 'NO_SUPPORTED_RUNTIME')
        ) {
          invalidateRuntimeProbeCaches(resolved.driver.id, discoveryCtx, platform, now);
        }
        return failureOutcome(
          'error', effectiveCode, `${effectiveCode}: ${attempt.errorMessage || 'remote execution failed'}`,
          effectiveCode === 'VERIFY_TIMEOUT' ? 'timed_out' : undefined,
        );
      }

      const rawOutputText =
        attempt.completedText || `${attempt.deltaChunks.join('')}${attempt.deltaTruncated ? OUTPUT_TRUNCATION_NOTICE : ''}`;
      const boundedOutputText =
        Buffer.byteLength(rawOutputText, 'utf8') > MAX_DELTA_BUFFER_BYTES
          ? `${Buffer.from(rawOutputText, 'utf8').subarray(0, MAX_DELTA_BUFFER_BYTES).toString('utf8')}${OUTPUT_TRUNCATION_NOTICE}`
          : rawOutputText;
      const finalText = sanitizeOutboundText(boundedOutputText);
      let gitSyncOutput: GitSyncOutputMeta | undefined;
      const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
      let omittedUntracked: readonly { path: string; sizeBytes: number; reason: string }[] = [];
      let workspaceWarning: string | undefined = manifest?.workspaceWarning;
      if (manifest?.omittedUntracked?.length) omittedUntracked = manifest.omittedUntracked;
      if (manifest?.skippedSymlinks?.length) skippedSymlinks.push(...manifest.skippedSymlinks);
      let artifacts: Awaited<ReturnType<typeof uploadWorkspaceChanges>> = [];
      let overflowError: string | undefined;
      try {
        if (activeGitSync && attempt.gitBefore) {
          const collected = await collectGitWorkspaceChanges(
            workspaceDir, attempt.gitBefore, blobStore, execAbort.signal, hooks?.deferUpload,
            { onSymlink: (info) => skippedSymlinks.push(info) },
          );
          gitSyncOutput = {
            baseCommit: activeGitSync.baseCommit,
            syncedCommit: activeGitSync.baseCommit,
            headCommit: collected.headCommit,
          };
          artifacts = collected.artifacts;
          if (collected.omittedUntracked?.length) omittedUntracked = collected.omittedUntracked;
          if (collected.warning) workspaceWarning = sanitizeOutboundText(collected.warning);
        } else {
          artifacts = await uploadWorkspaceChanges(
            workspaceDir, attempt.before!, blobStore, execAbort.signal, hooks?.deferUpload,
            { onSymlink: (info) => skippedSymlinks.push(info) },
          );
        }
      } catch (err) {
        // The driver completed. Keep its answer and independent reports even if
        // workspace synchronization rejects one artifact. The warning remains in
        // the immutable output so the coordinator can surface the exact failure.
        const message = sanitizeOutboundText(err instanceof Error ? err.message : String(err), 2_048);
        workspaceWarning = workspaceWarning ? `${workspaceWarning}; ${message}` : message;
        if (err instanceof SnapshotTooLargeError) overflowError = message;
      }
      let reports: CollectedDeliverables = { deliverables: [] };
      const uploadReportsNow =
        Boolean(deliverablesDir) &&
        typeof blobStore.syncManyToRemote === 'function' &&
        (await blobStore.syncManyToRemote([], { signal: execAbort.signal }).catch(() => false));
      if (deliverablesDir) {
        try {
          // Upload optional reports before publishing the completion frame when the
          // node owns the remote CAS connection. `resilient: true` filters disallowed/scratch
          // files, retries transient PUT failures, and isolates per-file rejections so one
          // rejected deliverable never drops sibling reports or discards committed git work.
          reports = await collectDeliverables(
            deliverablesDir, blobStore, execAbort.signal,
            uploadReportsNow ? false : hooks?.deferUpload,
            reportBases,
            { resilient: true },
          );
        } catch (err) {
          if (execAbort.signal.aborted) throw err;
          // The model and workspace collection already completed. Keep the answer, usage,
          // and committed workspace changes intact while surfacing the deliverable warning.
          const sanitizedErr = sanitizeOutboundText(errorMessage(err), 512);
          if (overflowError) {
            overflowError += `, deliverables: ${sanitizedErr}`;
          } else {
            reports = { deliverables: [], warning: `deliverables collection failed: ${sanitizedErr}` };
          }
        }
      }
      execAbort.signal.throwIfAborted();
      const { deliverables, deletedDeliverables, overflow } = reports;
      const deliverablesWarning = reports.warning || (overflow ? sanitizeOutboundText(overflow.message) : undefined);
      if (overflow && overflowError) {
        // Workspace already overflowed (`artifacts` is empty and `gitSyncOutput` is unset).
        // Combine deliverable omission details onto the existing workspace overflow error.
        overflowError = `${overflowError}, ${overflow.message}`;
      }
      const outcome: RemoteWorkspacePriorTurn['outcome'] = overflowError ? 'error' : 'ok';
      const completedAt = now();
      const nextLastSyncedCommit = activeGitSync?.baseCommit ?? acquiredWorkspace.meta.lastSyncedCommit;
      const nextPriorTurns: RemoteWorkspacePriorTurn[] = [
        ...priorTurns,
        {
          turnId: turn.turnId,
          prompt: sanitizeOutboundText(body, MAX_REMOTE_PRIOR_TURN_TEXT_CHARS),
          ...(finalText ? { response: sanitizeOutboundText(finalText, MAX_REMOTE_PRIOR_TURN_TEXT_CHARS) } : {}),
          outcome,
          completedAt,
        },
      ].slice(-MAX_REMOTE_PRIOR_TURNS);
      workspaceManager.saveMeta(acquiredWorkspace.workspaceKey, {
        sessionCumulativeUsage: accounting?.computedWatermark,
        schemaVersion: acquiredWorkspace.meta.schemaVersion,
        workspaceKey: acquiredWorkspace.meta.workspaceKey,
        actorId: acquiredWorkspace.meta.actorId,
        ...(acquiredWorkspace.meta.issueId ? { issueId: acquiredWorkspace.meta.issueId } : {}),
        createdAt: acquiredWorkspace.meta.createdAt,
        runtimeId: resolved.driver.id,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        supportsSessionResume: driverSupportsResume,
        turnCount: acquiredWorkspace.meta.turnCount + 1,
        lastUsedAt: completedAt,
        ...(nextLastSyncedCommit ? { lastSyncedCommit: nextLastSyncedCommit } : {}),
        priorTurns: nextPriorTurns,
      });

      const durationMs = attempt.latencyMs || Math.max(0, completedAt - startedAt);
      // Keep the reconciled usage (including the undifferenced contextTokens)
      // identical in the immutable CAS output and the live completion frame.
      const metrics: TurnTelemetry = {
        durationMs,
        ...turnMetrics,
      };
      const outputDoc = {
        ...(overflowError ? { outcome, errorCode: 'remote_cas_snapshot_too_large', error: overflowError } : {}),
        artifacts,
        ...(deliverables.length > 0 ? { deliverables } : {}),
        ...(deletedDeliverables?.length ? { deletedDeliverables } : {}),
        ...(overflow ? { omittedDeliverables: overflow.omitted } : {}),
        ...(deliverablesWarning ? { deliverablesWarning } : {}),
        ...(workspaceWarning ? { workspaceWarning } : {}),
        ...(omittedUntracked.length > 0 ? { omittedUntracked } : {}),
        ...(gitSyncOutput ? { gitSync: gitSyncOutput } : {}),
        ...(effectiveWorkspaceTruncation?.truncated ? { workspaceTruncation: effectiveWorkspaceTruncation } : {}),
        ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
        schemaVersion: 1,
        turnId: turn.turnId,
        actorId: prepared.actorId,
        nodeId: opts.nodeId,
        runtimeId,
        ...metrics,
        subscriptionEstimatedCents: accounting?.subscriptionEstimatedCents,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(sessionWasReset ? { sessionReset: true } : {}),
        supportsSessionResume: driverSupportsResume,
        workspaceKey: acquiredWorkspace.workspaceKey,
        ...(attempt.steps.length > 0 ? { steps: attempt.steps } : {}),
        text: finalText,
        inputBlobRefs: orderedShas,
        completedAt,
        latencyMs: durationMs,
      };
      const outputBuf = Buffer.from(JSON.stringify(outputDoc), 'utf8');
      const putRes = typeof blobStore.put === 'function' ? await blobStore.put(outputBuf) : blobStore.putSync(outputBuf);
      const artifactPaths: Record<string, string> = {};
      if (hooks?.deferUpload) {
        for (const a of artifacts) {
          if (a.sha256 && !artifactPaths[a.sha256]) artifactPaths[a.sha256] = a.path;
        }
        if (!uploadReportsNow) {
          for (const d of deliverables) {
            const label = `deliverables/${manifest?.deliverables?.issueId ?? 'issue'}/${d.path}`;
            for (const sha of d.chunks?.length ? d.chunks : [d.sha256]) {
              if (!artifactPaths[sha]) artifactPaths[sha] = label;
            }
          }
        }
      }
      return {
        outcome,
        runtimeId,
        ...(overflowError ? { error: overflowError } : {}),
        outputSha256: putRes.sha256,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        ...(hooks?.deferUpload ? {
          artifactDigests: [...new Set([
            ...artifacts.flatMap((a) => a.sha256 ? [a.sha256] : []),
            ...(uploadReportsNow
              ? []
              : deliverables.flatMap((d) => (d.chunks?.length ? d.chunks : [d.sha256]))),
          ])],
          ...(Object.keys(artifactPaths).length > 0 ? { artifactPaths } : {}),
        } : {}),
        telemetry: {
          queueMs,
          ...metrics,
          exitAttribution: overflowError ? 'remote_cas_snapshot_too_large' : 'completed',
        },
      };
    } catch (err: unknown) {
      if (signal.aborted || timedOut) return abortOutcome();
      return errorOutcome(sanitizeOutboundText(errorMessage(err)), 'remote_cas_executor_error');
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal.removeEventListener('abort', onExternalAbort);
      if (acquiredWorkspace) {
        acquiredWorkspace.release({ remove: shouldRemoveFreshWorkspaceOnFail });
      }
      if (acquiredTurnDir) {
        acquiredTurnDir.release();
      }
    }
  };
}

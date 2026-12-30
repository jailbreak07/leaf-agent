import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isPathWithinOrEqual } from '../../../../platform/src/index.ts';
import type { IssueDiffTestMessageRow } from '../../../../store/src/index.ts';
import { analyzeShellCommand, classifyStepOutcome } from './shell-analysis.ts';
import type { TimelineEvent } from './timeline.ts';

export interface ResolveIssueDiffTestsParams {
  db: DatabaseSync;
  tracesDir: string | null | undefined;
  issueId: string;
  actorId: string;
  head: string;
  headCommitMs: number | null;
  dirty: boolean;
  worktreeReal: string;
  repoTopLevel: string;
  rawWorktree?: string;
  rawRepo?: string;
  knownRoots: readonly string[];
}

export type MessageMetaRow = IssueDiffTestMessageRow;

interface IndexedToolCallSpec {
  tool: string;
  args: Record<string, unknown> | null;
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const GIT_SHA_PREFIX_RE = /^[0-9a-f]{7,64}$/i;

const REMOTE_WORKSPACE_PATH_RE = /^.*?\/remote-workspaces\/[^/]+\/workspace(?:\/(.*))?$/;
const REDACTED_PATH_PREFIX_RE = /^\[REDACTED_PATH\](?:\/(.*))?$/;
const REMOTE_WORKSPACE_IN_CMD_RE = /[^\s"'`]*\/remote-workspaces\/[^/\s"'`]+\/workspace(?:\/([^\s"'`]*))?/g;
const REDACTED_PATH_IN_CMD_RE = /\[REDACTED_PATH\](?:\/([^\s"'`]*))?/g;

const SHELL_TOOLS = new Set([
  'run_command',
  'run_shell_command',
  'execute_command',
  'bash',
  'bash_tool',
  'exec_command',
  'shell',
  'shell_command',
  'command_execution',
  'terminal',
]);

const FILE_MUTATING_TOOLS = new Set([
  'edit_file',
  'edit_file_content',
  'write_file',
  'edit',
  'write',
  'multi_edit',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
  'write_to_file',
  'apply_patch',
  'patch_file',
  'create_file',
  'delete_file',
  'file_change',
  'notebook_edit',
]);

export function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function toFiniteTimestamp(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return Math.trunc(val);
}

function toFiniteExitCode(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Math.trunc(val);
}

function extractObservedShaFromMeta(meta: Record<string, unknown>): string | null {
  for (const key of ['gitHead', 'headSha', 'commitSha', 'head'] as const) {
    const raw = meta[key];
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (GIT_SHA_PREFIX_RE.test(trimmed)) return trimmed.toLowerCase();
    }
  }
  return null;
}

function normalizeRemoteWorkspacePath(rawPath: string, worktree: string): string {
  const trimmed = rawPath.trim().replaceAll('\\', '/');
  if (!trimmed || trimmed === '.' || trimmed === './') return worktree;
  const remoteMatch = REMOTE_WORKSPACE_PATH_RE.exec(trimmed);
  if (remoteMatch) {
    const sub = remoteMatch[1]?.replace(/^\/+/, '') ?? '';
    return sub ? path.resolve(worktree, sub) : worktree;
  }
  const redactedMatch = REDACTED_PATH_PREFIX_RE.exec(trimmed);
  if (redactedMatch) {
    const sub = redactedMatch[1]?.replace(/^\/+/, '') ?? '';
    return sub ? path.resolve(worktree, sub) : worktree;
  }
  return path.resolve(worktree, trimmed);
}

function normalizeRemoteCommandDetail(command: string): string {
  if (!command.includes('/remote-workspaces/') && !command.includes('[REDACTED_PATH]')) return command;
  return command
    .replace(REMOTE_WORKSPACE_IN_CMD_RE, (_m, sub?: string) => (sub ? sub : '.'))
    .replace(REDACTED_PATH_IN_CMD_RE, (_m, sub?: string) => (sub ? sub : '.'));
}

function isWriteOutsideRepo(
  rawPath: string | null,
  repoAndWorktreeRoots: readonly string[],
): boolean {
  if (!rawPath) return false;
  const firstLine = rawPath.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine) return false;
  const slashPath = firstLine.replaceAll('\\', '/');
  if (REMOTE_WORKSPACE_PATH_RE.test(slashPath) || REDACTED_PATH_PREFIX_RE.test(slashPath)) {
    return false;
  }
  if (!path.isAbsolute(firstLine)) return false;
  const normalized = path.resolve(firstLine);
  return !repoAndWorktreeRoots.some((root) => root && isPathWithinOrEqual(normalized, root));
}

function shellWorkingDirectory(worktree: string, args: Record<string, unknown>): string {
  const cwd = args.cwd ?? args.workdir ?? args.Cwd;
  return typeof cwd === 'string' && cwd.trim() ? normalizeRemoteWorkspacePath(cwd, worktree) : worktree;
}

function extractCommandDetailFromArgs(args: Record<string, unknown> | null): string {
  if (!args) return '';
  for (const key of ['CommandLine', 'command', 'commandLine', 'command_line', 'cmd'] as const) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function extractPathFromArgs(args: Record<string, unknown> | null): string | null {
  if (!args) return null;
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'target_file'] as const) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function extractDiffTestTimelineEvents(
  orderedRows: readonly MessageMetaRow[],
  params: ResolveIssueDiffTestsParams,
  parsedMetaByRowIdx: readonly Record<string, unknown>[],
  preResolvedStepsByRowIdx: ReadonlyMap<number, unknown[] | undefined>,
): TimelineEvent[] {
  const {
    issueId,
    worktreeReal,
    repoTopLevel,
    rawWorktree,
    rawRepo,
    knownRoots,
  } = params;
  const repoAndWorktreeRoots = [worktreeReal, repoTopLevel, rawWorktree ?? '', rawRepo ?? ''].filter(Boolean);

  const normalizedIssueId = issueId.trim().toUpperCase();
  const excludedAssistantIds = new Set<string>();
  const apiToolCallsByKey = new Map<string, IndexedToolCallSpec>();
  const seenCallIds = new Set<string>();
  const events: TimelineEvent[] = [];

  for (let rowIdx = 0; rowIdx < orderedRows.length; rowIdx += 1) {
    const row = orderedRows[rowIdx]!;
    const meta = parsedMetaByRowIdx[rowIdx]!;
    const rowCreatedAt = toFiniteTimestamp(row.created_at) ?? 0;

    // Cross-issue isolation: skip rows explicitly attributed to another issue
    const rowIssueRaw =
      typeof meta.issueId === 'string'
        ? meta.issueId
        : typeof meta.issue === 'string'
          ? meta.issue
          : null;
    if (rowIssueRaw && rowIssueRaw.trim() && rowIssueRaw.trim().toUpperCase() !== normalizedIssueId) {
      if (row.role === 'assistant') excludedAssistantIds.add(row.id);
      continue;
    }

    // Index API-runner tool call specs from assistant rows so matching role='tool' rows know their command args
    if (row.role === 'assistant' && Array.isArray(meta.toolCalls)) {
      for (const rawTc of meta.toolCalls) {
        const tc = asObj(rawTc);
        if (!tc) continue;
        const callId = typeof tc.callId === 'string' ? tc.callId.trim() : '';
        const tool = typeof tc.tool === 'string' ? tc.tool.trim().toLowerCase() : '';
        if (!callId || !tool) continue;
        const spec: IndexedToolCallSpec = { tool, args: asObj(tc.args) };
        apiToolCallsByKey.set(`${row.id}\0${callId}`, spec);
        apiToolCallsByKey.set(callId, spec);
      }
    }

    // Format B: API-runner `role='tool', kind='tool'` rows
    if (row.role === 'tool' || row.kind === 'tool') {
      const assistantId = typeof meta.assistantId === 'string' ? meta.assistantId : '';
      if (assistantId && excludedAssistantIds.has(assistantId)) continue;
      const callId = typeof meta.callId === 'string' ? meta.callId.trim() : '';
      if (callId && seenCallIds.has(callId)) continue;
      if (callId) seenCallIds.add(callId);

      const spec =
        (assistantId && callId ? apiToolCallsByKey.get(`${assistantId}\0${callId}`) : undefined) ??
        (callId ? apiToolCallsByKey.get(callId) : undefined);

      const toolName = String(meta.tool ?? meta.toolName ?? meta.name ?? spec?.tool ?? '')
        .trim()
        .toLowerCase();
      if (!toolName) continue;

      if (FILE_MUTATING_TOOLS.has(toolName)) {
        const targetPath =
          extractPathFromArgs(spec?.args ?? null) ??
          (typeof meta.path === 'string' ? meta.path : typeof meta.detail === 'string' ? meta.detail : null);
        if (!isWriteOutsideRepo(targetPath, repoAndWorktreeRoots)) {
          events.push({ kind: 'mutation', ts: rowCreatedAt });
        }
        continue;
      }

      if (!SHELL_TOOLS.has(toolName)) continue;

      const detail =
        extractCommandDetailFromArgs(spec?.args ?? null) ||
        extractCommandDetailFromArgs(meta) ||
        (typeof meta.detail === 'string' ? meta.detail.trim() : '') ||
        (typeof meta.input === 'string' ? meta.input.trim() : '');
      if (!detail) continue;

      const output = typeof row.summary === 'string' ? row.summary : '';
      const outcome = typeof meta.outcome === 'string' ? meta.outcome.trim().toLowerCase() : '';
      const status = typeof meta.status === 'string' ? meta.status.trim().toLowerCase() : '';
      const explicitExitCode = toFiniteExitCode(meta.exitCode ?? meta.exit_code);
      const { execStatus, exitCode, hasReliableExitCode } = classifyStepOutcome({
        status,
        outcome,
        isError: meta.isError === true || meta.ok === false,
        explicitExitCode,
        output,
        interrupted: meta.interrupted === true,
        aborted: meta.aborted === true,
        backgrounded: meta.backgrounded === true,
        missingEndSignal: false,
      });

      analyzeShellCommand(
        normalizeRemoteCommandDetail(detail),
        shellWorkingDirectory(worktreeReal, spec?.args ?? meta),
        output,
        execStatus,
        exitCode,
        rowCreatedAt,
        rowCreatedAt,
        knownRoots,
        events,
        hasReliableExitCode,
      );
      continue;
    }

    // Format A: Harness / Delegate / Native CLI persisted turn steps (`meta.steps` or CAS `meta.stepsCasSha256`)
    const turnObservedSha = extractObservedShaFromMeta(meta);
    if (turnObservedSha) {
      events.push({ kind: 'head_observed', ts: rowCreatedAt, shaPrefix: turnObservedSha });
    }

    const steps = preResolvedStepsByRowIdx.get(rowIdx);
    if (!steps || steps.length === 0) {
      // Fail-closed: if a later turn had externalized steps whose CAS blob expired/missing,
      // invalidate earlier tests rather than preserving a stale green badge.
      const sha256 = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
      if (sha256 && SHA256_HEX_RE.test(sha256) && events.some((e) => e.kind === 'test')) {
        events.push({ kind: 'mutation', ts: rowCreatedAt });
      }
      continue;
    }

    const turnAbortedOrTimedOut = meta.aborted === true || meta.timedOut === true;
    for (let stepIdx = 0; stepIdx < steps.length; stepIdx += 1) {
      const step = asObj(steps[stepIdx]);
      if (!step) continue;
      const stepKind = typeof step.kind === 'string' ? step.kind.trim().toLowerCase() : '';
      if (stepKind && stepKind !== 'tool') continue;

      const callId = typeof step.callId === 'string' ? step.callId.trim() : '';
      if (callId && seenCallIds.has(callId)) continue;
      if (callId) seenCallIds.add(callId);

      const toolName = String(step.toolName ?? step.name ?? '').trim().toLowerCase();
      if (!toolName) continue;

      const startedAt = toFiniteTimestamp(step.ts) ?? rowCreatedAt;
      const finishedAt = toFiniteTimestamp(step.endTs) ?? startedAt;
      const detail =
        (typeof step.detail === 'string' ? step.detail.trim() : '') ||
        extractCommandDetailFromArgs(step) ||
        (typeof step.input === 'string' ? step.input.trim() : '');

      if (FILE_MUTATING_TOOLS.has(toolName)) {
        const targetPath = detail || extractPathFromArgs(step);
        if (!isWriteOutsideRepo(targetPath, repoAndWorktreeRoots)) {
          events.push({ kind: 'mutation', ts: finishedAt });
        }
        continue;
      }

      if (!SHELL_TOOLS.has(toolName)) continue;
      if (!detail) continue;

      const output = typeof step.output === 'string' ? step.output : '';
      const status = typeof step.status === 'string' ? step.status.trim().toLowerCase() : '';
      const outcome = typeof step.outcome === 'string' ? step.outcome.trim().toLowerCase() : '';
      const explicitExitCode = toFiniteExitCode(step.exitCode ?? step.exit_code);
      const isLastStep = stepIdx === steps.length - 1;
      const hasStartTs = typeof step.ts === 'number' && Number.isFinite(step.ts);
      const hasEndTs = typeof step.endTs === 'number' && Number.isFinite(step.endTs);
      // `TurnStepCollector.onToolStart` initializes `status: 'done'` without `endTs` or `output`.
      // If a turn crashes/aborts before `onToolEnd`, the step lacks `endTs`, `output`, and `exitCode`.
      const missingEndSignal =
        (hasStartTs && !hasEndTs && !output && explicitExitCode === null) ||
        (turnAbortedOrTimedOut && isLastStep && !hasEndTs && explicitExitCode === null);

      const { execStatus, exitCode, hasReliableExitCode } = classifyStepOutcome({
        status,
        outcome,
        isError: step.isError === true || step.ok === false,
        explicitExitCode,
        output,
        interrupted: step.interrupted === true,
        aborted: step.aborted === true,
        backgrounded: step.backgrounded === true,
        missingEndSignal,
      });

      analyzeShellCommand(
        normalizeRemoteCommandDetail(detail),
        shellWorkingDirectory(worktreeReal, step),
        output,
        execStatus,
        exitCode,
        startedAt,
        finishedAt,
        knownRoots,
        events,
        hasReliableExitCode,
      );
    }
  }

  return events;
}

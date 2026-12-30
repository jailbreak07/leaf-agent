import type { RemoteCasWorkspaceManager, RemoteWorkspacePriorTurn } from '../remote-cas-workspace-manager.ts';
import type {
  FetchLike,
  GitSyncManifest,
  NodeCapabilitiesConfig,
  RuntimeCommandProbe,
  RuntimeDriverRegistry,
  TurnEffort,
  TurnProgressFrame,
  TurnTelemetry,
  WorkspaceSymlinkInfo,
  WorkspaceTruncation,
} from '../../../node/src/index.ts';

export type RemoteTraceEvent = NonNullable<TurnProgressFrame['events']>[number];

export interface PersistedRemoteTurnStep {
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
export const MIN_REMOTE_TURN_TIMEOUT_MS = 100;
export const MAX_MANIFEST_FILES = 8192;
export const MAX_TOTAL_MATERIALIZED_BYTES = 32 * 1024 * 1024;
export const MAX_REMOTE_WORKSPACE_TAR_ENTRIES = 32_768;
export const MAX_INLINE_TEXT_PROMPT_BYTES = 256 * 1024;
export const OUTPUT_TRUNCATION_NOTICE = '\n...[remote-cas output truncated]';
export const PROGRESS_THROTTLE_MS = 250;
export const MAX_PROGRESS_BATCH_EVENTS = 32;
export const MAX_PERSISTED_REMOTE_STEPS = 200;
export const MAX_PERSISTED_REMOTE_STEPS_BYTES = 256 * 1024;
export const MAX_REMOTE_TRACE_TEXT_CHARS = 2_048;
export const MAX_REMOTE_TRACE_DETAIL_CHARS = 1_024;
export const MAX_REMOTE_STEP_OUTPUT_CHARS = 8_192;
export const GIT_REPO_KEY_RE = /^[0-9a-f]{16,64}$/;
export const UNSAFE_REL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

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

export type ParentReport = 'end' | 'report';

export interface ManifestFile {
  path: string;
  sha256?: string;
  content?: string;
  executable?: boolean;
}

export interface ParsedRemoteTurnManifest {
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

export interface ReportBaseEntry {
  sha256: string;
  sizeBytes: number;
}

export function parseRemoteNonNegInt(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= MIN_REMOTE_TURN_TIMEOUT_MS
    ? Math.min(MAX_REMOTE_TURN_TIMEOUT_MS, parsed)
    : fallback;
}

export function clampTimeoutMs(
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

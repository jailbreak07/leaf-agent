export type ProbeId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L';

export interface EphemeralKernelMutator {
  readonly kernelSockPath: string;
  createIssue: (issue: {
    title: string;
    body?: string;
    status?: 'todo' | 'doing' | 'done' | 'cancelled';
    exposeToOwner?: boolean;
    needsReply?: boolean;
    priority?: number;
    projectId?: string | null;
    assigneeId?: string | null;
    createdBy?: string;
    participants?: string[];
  }) => Promise<{ id: string; num: number; seq: number }>;
  postIssueSay: (input: {
    issueId: string;
    text: string;
    senderId?: string;
    targetActorId?: string;
  }) => Promise<{ inboxSeq: number; syncSeq: number; targetActorId: string }>;
  postInbox: (message: {
    targetActorId: string;
    senderId: string;
    kind: string;
    refId?: string | null;
    readUrgency?: 'now' | 'normal' | 'next';
    payload: Record<string, unknown>;
  }) => Promise<{ inboxSeq: number; syncSeq: number; targetActorId: string }>;
  upsertActor: (actor: {
    id: string;
    kind: 'root' | 'project' | 'worker' | 'command';
    name: string;
    parentId?: string | null;
    projectId?: string | null;
    status?: string;
    model?: string | null;
    statusLine?: string | null;
    issueId?: string | null;
  }) => Promise<{ id: string; seq: number }>;
  patchActor: (
    actorId: string,
    patch: {
      name?: string;
      status?: string;
      model?: string | null;
      statusLine?: string | null;
      issueId?: string | null;
    },
  ) => Promise<{ id: string; seq: number }>;
}

export type InjectFaultKind =
  | 'console-error'
  | 'overflow-360'
  | 'bridge-disconnect'
  | 'dead-click';

export interface ProbeResult {
  id: ProbeId;
  name: string;
  ok: boolean;
  skipped?: boolean;
  durationMs: number;
  summary: string;
  diagnostics: Record<string, unknown>;
  failures: string[];
  screenshots?: string[];
}

export interface InspectOptions {
  mode: 'seed' | 'clone';
  fromStateDb?: string;
  consoleDistDir?: string;
  outDir?: string;
  json: boolean;
  probes: readonly ProbeId[];
  injectFault?: InjectFaultKind;
  timeoutMs?: number;
  repoRoot?: string;
  /** Reuse an already-running Gateway URL (used by verify-dev-release fast smoke). */
  existingBaseUrl?: string;
}

export interface InspectReport {
  schemaVersion: 1;
  passed: boolean;
  mode: 'seed' | 'clone' | 'external';
  baseUrl: string;
  consoleDistDir: string;
  consoleDistFallback: boolean;
  chromium: {
    executablePath: string | null;
    kind: string | null;
    version: string;
    playwrightModule: string;
  };
  injectFault: InjectFaultKind | null;
  startedAt: string;
  totalMs: number;
  probes: ProbeResult[];
  screenshots: string[];
}

export interface EphemeralStack {
  baseUrl: string;
  tmpDir: string;
  stateDbPath: string;
  kernelSockPath: string;
  deliverDir: string;
  settingsPath: string;
  providerKeysPath: string;
  consoleDistDir: string;
  consoleDistFallback: boolean;
  seededIssueWithHtml: string;
  seededPlainIssue: string;
  seededTurnTraceMessageId: string;
  authHeaders?: Record<string, string>;
  mutate: EphemeralKernelMutator;
  close: () => Promise<void>;
}

export interface ProbeContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  browser: any;
  baseUrl: string;
  outDir?: string;
  injectFault?: InjectFaultKind;
  seededIssueWithHtml: string;
  seededPlainIssue: string;
  seededTurnTraceMessageId: string;
  mode: 'seed' | 'clone' | 'external';
  authHeaders?: Record<string, string>;
  /** Present ONLY in ephemeral 'seed' / 'clone' runs; strictly undefined in 'external' mode. */
  mutate?: EphemeralKernelMutator;
  /** Ephemeral deliverables directory mapped to `~/LeafAgent/deliver` in seed/clone mode. */
  deliverDir?: string;
  /** Ephemeral SQLite DB path in seed/clone mode (undefined in external mode). */
  stateDbPath?: string;
  /** Ephemeral settings.json path in seed/clone mode (undefined in external mode). */
  settingsPath?: string;
  /** Ephemeral provider-keys.json path in seed/clone mode (undefined in external mode). */
  providerKeysPath?: string;
  /**
   * When inspecting a DB-only `VACUUM INTO` clone (where binary `attachments/` and `uploads/`
   * directories are intentionally left empty in an ephemeral temp dir), tolerate HTTP 404s
   * strictly on `/api/attachments/<id>` and `/api/images/<id>` while still failing on >=500,
   * any non-media 4xx, or any real JS `console.error`.
   */
  allowUnclonedMedia404?: boolean;
}

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  buildCleanGitEnv,
  normalizeGatewayConnectUrl,
  redactSecrets,
  resolveDefaultLocalDataDir,
  safeRealpathOrResolve,
  validateTaskCwd,
} from '../../platform/src/index.ts';
import {
  cliErrorWriter,
  DATA_DIR_HELP,
  errorMessage,
  extractIssueBoundWorkDir,
  nonEmptyString,
  parseJsonSafe,
  parseStrictUint,
} from './cli-output.ts';

export { extractIssueBoundWorkDir };
import { inspectLocalRuntime } from './local-lifecycle.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const GIT_PROBE_TIMEOUT_MS = 2_000;
const FOLLOW_POLL_INTERVAL_MS = 600;
const MAX_TITLE_CHARS = 96;
const MAX_STDIN_PROMPT_BYTES = 256 * 1024;

const PRIORITY_ALIASES: Readonly<Record<string, number>> = {
  urgent: 0,
  p0: 0,
  '0': 0,
  high: 1,
  p1: 1,
  '1': 1,
  normal: 2,
  medium: 2,
  p2: 2,
  '2': 2,
  low: 3,
  p3: 3,
  '3': 3,
};

const CLOSED_ISSUE_STATUSES = new Set(['done', 'cancelled', 'closed']);

export const LEAF_RUN_HELP = `leaf run — Submit a task directly from your terminal bound to the current project workspace

Usage:
  leaf "<task>" [options]
  leaf run "<task>" [options]
  echo "<task>" | leaf run - [options]

Options:
  --cwd <dir>            Project or repository directory to bind (default: current directory)
  --repo <dir>           Alias for --cwd
  --workspace <dir>      Alias for --cwd
  --title <text>         Explicit issue title (default: derived from prompt)
  --priority <level>     Issue priority: 0..3, p0..p3, urgent|high|normal|low (default: 2)
  --issue <Ixxxx>        Send follow-up message to an existing issue instead of creating one
  -f, --follow           Stream live agent replies and status changes until completion or input needed
  --timeout-ms <ms>      Maximum wait time in ms when using --follow (50–3600000)
  --data-dir <dir>       Leaf data directory (${DATA_DIR_HELP})
  --gateway-url <url>    Gateway base URL (default: running local Gateway or LEAF_GATEWAY_URL)
  --token <secret>       Bearer session/editor token (or LEAF_SESSION_TOKEN / LEAF_EDITOR_TOKEN)
  --passphrase <secret>  Owner passphrase for auth-enabled Gateways (or LEAF_AUTH_PASSPHRASE)
  --json                 Emit machine-readable JSON (NDJSON events when combined with --follow)
  -h, --help             Show this help
`;

export interface TaskWorkspaceInfo {
  readonly workDir: string;
  readonly cwd: string;
  readonly relativeCwd?: string;
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
}

export interface RunLeafTaskCliOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly readStdin?: () => Promise<string>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

interface ParsedTaskArgs {
  readonly help: boolean;
  readonly asJson: boolean;
  readonly follow: boolean;
  readonly promptParts: string[];
  readonly cwd?: string;
  readonly title?: string;
  readonly priority: number;
  readonly issueId?: string;
  readonly timeoutMs?: number;
  readonly dataDir?: string;
  readonly gatewayUrl?: string;
  readonly token?: string;
  readonly passphrase?: string;
}

class TaskUsageError extends Error {
  readonly exitCode = 2;
}

class TaskRuntimeError extends Error {
  readonly exitCode = 1;
}

const VALUE_FLAGS = new Set([
  'cwd',
  'repo',
  'workspace',
  'title',
  'priority',
  'issue',
  'timeout-ms',
  'data-dir',
  'gateway-url',
  'url',
  'token',
  'passphrase',
]);

function parsePriorityValue(raw: string): number {
  const norm = raw.trim().toLowerCase();
  if (Object.hasOwn(PRIORITY_ALIASES, norm)) return PRIORITY_ALIASES[norm]!;
  throw new TaskUsageError(`Invalid --priority "${raw}" (expected 0..3, p0..p3, urgent|high|normal|low)`);
}

function parseTaskArgs(argv: readonly string[]): ParsedTaskArgs {
  let help = false;
  let asJson = false;
  let follow = false;
  const cwdCandidates: Array<{ flag: string; value: string }> = [];
  let title: string | undefined;
  let priority = 2;
  let issueId: string | undefined;
  let timeoutMs: number | undefined;
  let dataDir: string | undefined;
  let gatewayUrl: string | undefined;
  let token: string | undefined;
  let passphrase: string | undefined;
  const promptParts: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      promptParts.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '-f' || arg === '--follow') {
      follow = true;
      continue;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
      if (!VALUE_FLAGS.has(key)) {
        throw new TaskUsageError(`Unknown option for "leaf run": --${key}. Run \`leaf run --help\` for usage.`);
      }
      let value: string;
      if (eqIdx >= 0) {
        value = arg.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new TaskUsageError(`Missing value for --${key}`);
        }
        value = next;
        i += 1;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        throw new TaskUsageError(`Empty value for --${key}`);
      }
      if (key === 'cwd' || key === 'repo' || key === 'workspace') {
        cwdCandidates.push({ flag: `--${key}`, value: trimmed });
      } else if (key === 'title') {
        title = trimmed;
      } else if (key === 'priority') {
        priority = parsePriorityValue(trimmed);
      } else if (key === 'issue') {
        issueId = trimmed;
      } else if (key === 'timeout-ms') {
        const parsed = parseStrictUint(trimmed, 50, 3_600_000);
        if (parsed === null) {
          throw new TaskUsageError(`Invalid --timeout-ms "${value}" (expected integer between 50 and 3600000)`);
        }
        timeoutMs = parsed;
      } else if (key === 'data-dir') {
        dataDir = trimmed;
      } else if (key === 'gateway-url' || key === 'url') {
        if (gatewayUrl && gatewayUrl !== trimmed) {
          throw new TaskUsageError('Cannot specify conflicting --gateway-url and --url');
        }
        gatewayUrl = trimmed;
      } else if (key === 'token') {
        token = trimmed;
      } else if (key === 'passphrase') {
        passphrase = trimmed;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      throw new TaskUsageError(`Unknown option for "leaf run": ${arg}. Run \`leaf run --help\` for usage.`);
    }
    promptParts.push(arg);
  }

  let resolvedCwd: string | undefined;
  for (const item of cwdCandidates) {
    const abs = path.resolve(item.value);
    if (resolvedCwd && path.resolve(resolvedCwd) !== abs) {
      throw new TaskUsageError(`Conflicting workspace directory flags (${cwdCandidates.map((c) => c.flag).join(', ')})`);
    }
    resolvedCwd = item.value;
  }
  if (token && passphrase) {
    throw new TaskUsageError('Cannot combine --token and --passphrase');
  }

  return {
    help,
    asJson,
    follow,
    promptParts,
    ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
    ...(title !== undefined ? { title } : {}),
    priority,
    ...(issueId !== undefined ? { issueId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(passphrase !== undefined ? { passphrase } : {}),
  };
}

export function deriveTaskTitle(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? prompt.trim();
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_TITLE_CHARS) return collapsed || 'Terminal task';
  return `${collapsed.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

export function formatTaskDispatchText(prompt: string, workspace: TaskWorkspaceInfo): string {
  const cleanPrompt = prompt.trim();
  if (cleanPrompt.includes(workspace.workDir)) return cleanPrompt;
  const qualifiers = [
    workspace.gitBranch ? `branch=${workspace.gitBranch}` : null,
    workspace.relativeCwd ? `cwd=${workspace.relativeCwd}` : null,
  ].filter(Boolean);
  const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(', ')})` : '';
  return `[workspace: ${workspace.workDir}${suffix}]\n\n${cleanPrompt}`;
}

export async function resolveTaskWorkspace(
  rawDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TaskWorkspaceInfo> {
  const resolved = path.resolve(rawDir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new TaskUsageError(`Workspace directory does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new TaskUsageError(`Workspace path is not a directory: ${resolved}`);
  }
  const canonicalCwd = safeRealpathOrResolve(resolved);
  const gitEnv = buildCleanGitEnv(env, { stripLeafEnv: true });

  let repoRoot: string | null = null;
  let gitBranch: string | undefined;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: canonicalCwd,
      env: gitEnv,
      timeout: GIT_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
    });
    const top = stdout.trim();
    if (top) {
      repoRoot = safeRealpathOrResolve(top);
    }
  } catch {
    repoRoot = null;
  }

  if (repoRoot) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
        env: gitEnv,
        timeout: GIT_PROBE_TIMEOUT_MS,
        encoding: 'utf8',
      });
      const branch = stdout.trim();
      if (branch && branch !== 'HEAD') gitBranch = branch;
    } catch {
      // Detached or unborn HEAD: omit branch name.
    }
    const rel = path.relative(repoRoot, canonicalCwd).replaceAll('\\', '/');
    const relativeCwd = rel && rel !== '.' && !rel.startsWith('..') ? rel : undefined;
    return {
      workDir: repoRoot,
      cwd: canonicalCwd,
      ...(relativeCwd ? { relativeCwd } : {}),
      isGitRepo: true,
      ...(gitBranch ? { gitBranch } : {}),
    };
  }

  return {
    workDir: canonicalCwd,
    cwd: canonicalCwd,
    isGitRepo: false,
  };
}

async function resolveTaskGatewayUrl(opts: {
  explicitGatewayUrl?: string;
  explicitDataDir?: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<string> {
  if (opts.explicitGatewayUrl) {
    return normalizeGatewayConnectUrl(opts.explicitGatewayUrl);
  }
  if (!opts.explicitDataDir) {
    const fromEnv =
      nonEmptyString(opts.env.LEAF_GATEWAY_URL) ??
      nonEmptyString(opts.env.LEAF_GATEWAY_BASE_URL);
    if (fromEnv) return normalizeGatewayConnectUrl(fromEnv);
  }
  const runtime = await inspectLocalRuntime({
    dataDir: opts.dataDir,
    hasExplicitDataDir: Boolean(opts.explicitDataDir),
    env: opts.env,
    timeoutMs: 1_500,
  });
  if (runtime.gatewayUrl && (runtime.pidAlive || runtime.desktopAlive || runtime.kernelReachable)) {
    return normalizeGatewayConnectUrl(runtime.gatewayUrl);
  }
  throw new TaskRuntimeError(
    `No running Leaf Gateway found for data dir "${opts.dataDir}". Start Leaf with \`leaf up\` or pass --gateway-url <http(s)://...>.`,
  );
}

function resolveAuthCredential(
  parsed: ParsedTaskArgs,
  env: NodeJS.ProcessEnv,
  hasExplicitDataDir: boolean,
): string | undefined {
  if (parsed.token) return parsed.token;
  if (parsed.passphrase) return parsed.passphrase;
  if (hasExplicitDataDir) return undefined;
  return (
    nonEmptyString(env.LEAF_SESSION_TOKEN) ??
    nonEmptyString(env.LEAF_AUTH_PASSPHRASE) ??
    nonEmptyString(env.LEAF_EDITOR_TOKEN)
  );
}

async function readPromptStdinDefault(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new TaskUsageError('Cannot read prompt from stdin ("-") when stdin is an interactive TTY.');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_STDIN_PROMPT_BYTES) {
      throw new TaskUsageError(`Prompt from stdin exceeds ${MAX_STDIN_PROMPT_BYTES} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchGatewayJson<T>(
  fetchImpl: typeof fetch,
  baseUrl: string,
  routePath: string,
  opts: {
    method?: 'GET' | 'POST';
    authCredential?: string;
    body?: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const url = `${baseUrl.replace(/\/+$/, '')}${routePath}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.authCredential) {
    headers.authorization = `Bearer ${opts.authCredential}`;
  }
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: opts.method ?? 'GET',
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal,
    });
  } catch (err: unknown) {
    throw new TaskRuntimeError(`Failed to reach Leaf Gateway at ${baseUrl}: ${redactSecrets(errorMessage(err))}`);
  }

  const rawText = await response.text();
  const parsed = parseJsonSafe<Record<string, unknown>>(rawText);
  if (!response.ok) {
    if (response.status === 401) {
      throw new TaskRuntimeError(
        `Leaf Gateway at ${baseUrl} requires authentication (HTTP 401). Set LEAF_AUTH_PASSPHRASE or pass --passphrase / --token.`,
      );
    }
    const detail =
      nonEmptyString(parsed?.error) ??
      nonEmptyString(parsed?.message) ??
      (rawText.trim().slice(0, 240) || `HTTP ${response.status}`);
    const code = nonEmptyString(parsed?.code);
    throw new TaskRuntimeError(
      `Gateway request ${opts.method ?? 'GET'} ${routePath} failed (HTTP ${response.status}${code ? ` [${code}]` : ''}): ${redactSecrets(detail)}`,
    );
  }
  if (!parsed) {
    throw new TaskRuntimeError(`Gateway returned invalid JSON for ${routePath}`);
  }
  return parsed as T;
}

interface OnboardingStatusWire {
  readonly ok?: boolean;
  readonly configured?: boolean;
  readonly onboardingCompleted?: boolean;
  readonly configuredRuntimeCount?: number;
  readonly managedRuntime?: boolean;
}

async function assertGatewayExecutionBackendConfigured(opts: {
  fetchImpl: typeof fetch;
  gatewayUrl: string;
  authCredential?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const url = `${opts.gatewayUrl.replace(/\/+$/, '')}/api/onboarding/status`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.authCredential) {
    headers.authorization = `Bearer ${opts.authCredential}`;
  }
  const timeoutSignal = AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await opts.fetchImpl(url, { method: 'GET', headers, signal });
  } catch (err: unknown) {
    throw new TaskRuntimeError(
      `Failed to reach Leaf Gateway at ${opts.gatewayUrl}: ${redactSecrets(errorMessage(err))}`,
    );
  }

  if (response.status === 401) {
    throw new TaskRuntimeError(
      `Leaf Gateway at ${opts.gatewayUrl} requires authentication (HTTP 401). Set LEAF_AUTH_PASSPHRASE or pass --passphrase / --token.`,
    );
  }
  if (response.status === 404 || response.status === 405 || response.status === 501 || !response.ok) {
    return;
  }

  const parsed = parseJsonSafe<OnboardingStatusWire>(await response.text());
  if (
    parsed &&
    parsed.managedRuntime !== true &&
    parsed.configured === false &&
    (typeof parsed.configuredRuntimeCount !== 'number' || parsed.configuredRuntimeCount === 0)
  ) {
    throw new TaskRuntimeError(
      `No execution backend configured for this Leaf workspace. Run \`leaf setup\` or open ${opts.gatewayUrl} to connect a local CLI or API key, then retry.`,
    );
  }
}

interface IssueReplyWire {
  readonly seq?: number;
  readonly from?: string;
  readonly sender_id?: string;
  readonly kind?: string;
  readonly text?: string;
  readonly created_at?: number;
  readonly payload?: Record<string, unknown>;
}

interface IssueDetailWire {
  readonly id?: string;
  readonly status?: string;
  readonly state?: string;
  readonly ownerSignal?: string | null;
  readonly owner_signal?: string | null;
  readonly replies?: ReadonlyArray<IssueReplyWire>;
}

interface AgentRecordWire {
  readonly id?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly holdReason?: string | null;
  readonly hold_reason?: string | null;
  readonly statusLine?: string | null;
  readonly status_line?: string | null;
  readonly runtimeState?: {
    readonly kind?: string;
    readonly reason?: string | null;
    readonly holdReason?: string | null;
  } | null;
}

const TERMINAL_FAILURE_TAGS = new Set([
  'model_not_configured',
  'auth_required',
  'auth_error',
  'model_access_denied',
  'model_404',
  'spend_checkpoint_failed',
  'billing_required',
  'circuit_breaker',
]);

const INACTIVE_ACTOR_STATUSES = new Set(['stopped', 'killed', 'dead', 'exited', 'terminated']);

function detectTerminalFailureReply(rep: IssueReplyWire, from: string, text: string): { reason: string; detail: string } | null {
  if (from.toLowerCase() === 'user') return null;
  const payload = rep.payload && typeof rep.payload === 'object' && !Array.isArray(rep.payload)
    ? rep.payload
    : undefined;
  const kind = typeof rep.kind === 'string' ? rep.kind.trim().toLowerCase() : '';
  const tag = typeof payload?.tag === 'string' ? payload.tag.trim().toLowerCase() : '';
  const reason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
  const event = typeof payload?.event === 'string' ? payload.event.trim().toLowerCase() : '';
  const terminalFlag = payload?.terminalFailure === true || payload?.held === true;

  if (
    terminalFlag ||
    kind === 'alert' ||
    event === 'turn.retry_exhausted' ||
    event === 'runner.actor.fatal_held' ||
    (tag && TERMINAL_FAILURE_TAGS.has(tag)) ||
    reason === 'model_not_configured' ||
    /尚未完成模型或编程助手配置/.test(text)
  ) {
    const resolvedReason =
      tag ||
      (reason === 'model_not_configured' ? 'model_not_configured' : '') ||
      (event === 'runner.actor.fatal_held' ? 'actor_held' : '') ||
      (/尚未完成模型或编程助手配置/.test(text) ? 'model_not_configured' : '') ||
      'turn_failed';
    return {
      reason: resolvedReason,
      detail: text || reason || resolvedReason,
    };
  }
  return null;
}

async function probeTargetActorBlockedState(opts: {
  fetchImpl: typeof fetch;
  gatewayUrl: string;
  authCredential?: string;
  targetActorId: string;
  signal?: AbortSignal;
}): Promise<{ reason: string; detail: string } | null> {
  try {
    const data = await fetchGatewayJson<{ agents?: ReadonlyArray<AgentRecordWire> }>(
      opts.fetchImpl,
      opts.gatewayUrl,
      '/api/agents?limit=50',
      { authCredential: opts.authCredential, signal: opts.signal },
    );
    const agents = Array.isArray(data.agents) ? data.agents : [];
    const targetLower = opts.targetActorId.trim().toLowerCase();
    const actor =
      agents.find((a) => typeof a.id === 'string' && a.id.trim().toLowerCase() === targetLower) ??
      (targetLower === 'root' ? agents.find((a) => a.kind === 'root') : undefined);
    if (!actor) return null;

    const status = typeof actor.status === 'string' ? actor.status.trim().toLowerCase() : '';
    const rtKind = typeof actor.runtimeState?.kind === 'string' ? actor.runtimeState.kind.trim().toLowerCase() : '';
    const rawHoldReason =
      nonEmptyString(actor.holdReason) ??
      nonEmptyString(actor.hold_reason) ??
      nonEmptyString(actor.runtimeState?.holdReason) ??
      nonEmptyString(actor.runtimeState?.reason);

    if (status === 'held' || rtKind === 'held') {
      const reason = rawHoldReason ?? 'actor_held';
      const statusLine = nonEmptyString(actor.statusLine) ?? nonEmptyString(actor.status_line);
      const isSetupOrAuth = /model_not_configured|auth_required|circuit_breaker|billing_required/i.test(reason);
      const detail = isSetupOrAuth
        ? `执行已暂停（${reason}）：当前尚未配置可用模型或运行器已熔断暂停。请先运行 \`leaf setup\` 或 \`leaf doctor\` 修复配置后重试。`
        : statusLine
          ? `执行已暂停（${reason}）：${statusLine}`
          : `执行已暂停（${reason}），需要人工介入后重试。`;
      return { reason, detail };
    }
    if (INACTIVE_ACTOR_STATUSES.has(status)) {
      return {
        reason: `actor_${status}`,
        detail: `目标执行器当前处于 ${status} 状态，无法继续处理本次任务。`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function cancelFailedCliPendingInputBestEffort(opts: {
  fetchImpl: typeof fetch;
  gatewayUrl: string;
  authCredential?: string;
  targetActorId: string;
  issueId: string;
  inboxSeq: number;
}): Promise<void> {
  if (opts.inboxSeq <= 0) return;
  try {
    await fetchGatewayJson(
      opts.fetchImpl,
      opts.gatewayUrl,
      `/api/agents/${encodeURIComponent(opts.targetActorId)}/interrupt`,
      {
        method: 'POST',
        authCredential: opts.authCredential,
        body: {
          issueId: opts.issueId,
          throughInboxSeq: opts.inboxSeq,
          reason: 'cli_follow_failed',
        },
      },
    );
  } catch {
    // best-effort cleanup: mock gateways or older servers may not expose /interrupt
  }
}

async function followIssueProgress(opts: {
  fetchImpl: typeof fetch;
  gatewayUrl: string;
  authCredential?: string;
  issueId: string;
  targetActorId: string;
  initialInboxSeq: number;
  asJson: boolean;
  timeoutMs?: number;
  stdout: (chunk: string) => void;
  signal?: AbortSignal;
}): Promise<{
  finalStatus: string;
  seenReplies: number;
  timedOut: boolean;
  failed: boolean;
  failureReason?: string;
  failureDetail?: string;
}> {
  const seenSeqs = new Set<number>([opts.initialInboxSeq]);
  const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : null;
  let lastStatus = 'todo';
  let seenReplies = 0;

  while (true) {
    if (opts.signal?.aborted) {
      return { finalStatus: lastStatus, seenReplies, timedOut: false, failed: false };
    }
    if (deadline !== null && Date.now() >= deadline) {
      return { finalStatus: lastStatus, seenReplies, timedOut: true, failed: false };
    }

    const detail = await fetchGatewayJson<IssueDetailWire>(
      opts.fetchImpl,
      opts.gatewayUrl,
      `/api/issues/${encodeURIComponent(opts.issueId)}`,
      { authCredential: opts.authCredential, signal: opts.signal },
    );

    const status = String(detail.status ?? detail.state ?? lastStatus).toLowerCase();
    if (status !== lastStatus) {
      lastStatus = status;
      if (opts.asJson) {
        opts.stdout(`${JSON.stringify({ event: 'issue.status', issueId: opts.issueId, status })}\n`);
      } else {
        opts.stdout(`[${opts.issueId}] status -> ${status}\n`);
      }
    }

    let terminalFailure: { reason: string; detail: string } | null = null;
    const replies = Array.isArray(detail.replies) ? detail.replies : [];
    for (const rep of replies) {
      const seq = typeof rep.seq === 'number' ? rep.seq : 0;
      if (seq > 0 && seenSeqs.has(seq)) continue;
      // `seq` is the shared inbox cursor. A follow started after submitting
      // an issue reply must never replay assistant messages from before that
      // cursor, even though those messages are still present in the issue
      // detail response.
      if (seq > 0 && seq <= opts.initialInboxSeq) continue;
      if (seq > 0) seenSeqs.add(seq);
      const from = nonEmptyString(rep.from) ?? nonEmptyString(rep.sender_id) ?? 'agent';
      const text = typeof rep.text === 'string' ? rep.text.trim() : '';
      if (!text) continue;
      seenReplies += 1;
      if (opts.asJson) {
        opts.stdout(
          `${JSON.stringify({
            event: 'issue.reply',
            issueId: opts.issueId,
            seq,
            from,
            kind: rep.kind ?? 'reply',
            text,
          })}\n`,
        );
      } else {
        opts.stdout(`\n[${from}] ${text}\n`);
      }
      const detected = detectTerminalFailureReply(rep, from, text);
      if (detected) terminalFailure = detected;
    }

    if (terminalFailure) {
      return {
        finalStatus: status,
        seenReplies,
        timedOut: false,
        failed: true,
        failureReason: terminalFailure.reason,
        failureDetail: terminalFailure.detail,
      };
    }

    const ownerSignal = String(detail.ownerSignal ?? detail.owner_signal ?? '').toLowerCase();
    if (CLOSED_ISSUE_STATUSES.has(status) || ownerSignal === 'needs_decision') {
      return { finalStatus: status, seenReplies, timedOut: false, failed: false };
    }

    const blockedActor = await probeTargetActorBlockedState({
      fetchImpl: opts.fetchImpl,
      gatewayUrl: opts.gatewayUrl,
      authCredential: opts.authCredential,
      targetActorId: opts.targetActorId,
      signal: opts.signal,
    });
    if (blockedActor) {
      return {
        finalStatus: status,
        seenReplies,
        timedOut: false,
        failed: true,
        failureReason: blockedActor.reason,
        failureDetail: blockedActor.detail,
      };
    }

    const remainingMs = deadline !== null ? Math.max(0, deadline - Date.now()) : FOLLOW_POLL_INTERVAL_MS;
    if (remainingMs <= 0) {
      return { finalStatus: lastStatus, seenReplies, timedOut: true, failed: false };
    }
    try {
      await delay(Math.min(FOLLOW_POLL_INTERVAL_MS, remainingMs), undefined, { signal: opts.signal });
    } catch {
      return { finalStatus: lastStatus, seenReplies, timedOut: false, failed: false };
    }
  }
}

export async function runLeafTaskCli(
  argv: readonly string[],
  opts: RunLeafTaskCliOptions = {},
): Promise<number> {
  const stdout = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = cliErrorWriter([...argv], opts.stderr);
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  let parsed: ParsedTaskArgs;
  try {
    parsed = parseTaskArgs(argv);
  } catch (err: unknown) {
    stderr(`leaf run: ${errorMessage(err)}\n`);
    return err instanceof TaskUsageError ? err.exitCode : 2;
  }

  if (parsed.help) {
    stdout(LEAF_RUN_HELP);
    return 0;
  }

  let prompt: string;
  try {
    if (parsed.promptParts.length === 1 && parsed.promptParts[0] === '-') {
      prompt = (await (opts.readStdin ?? readPromptStdinDefault)()).trim();
    } else {
      prompt = parsed.promptParts.join(' ').trim();
    }
    if (!prompt) {
      throw new TaskUsageError('Task prompt is required. Usage: leaf "<task>" or leaf run "<task>"');
    }
  } catch (err: unknown) {
    stderr(`leaf run: ${errorMessage(err)}\n`);
    return err instanceof TaskUsageError ? err.exitCode : 2;
  }

  try {
    const rawWorkspaceDir = parsed.cwd ?? opts.cwd ?? process.cwd();
    const workspace = await resolveTaskWorkspace(rawWorkspaceDir, env);
    if (!parsed.issueId || parsed.cwd) {
      const checked = validateTaskCwd(workspace.cwd, env);
      if (!checked.ok) throw new TaskRuntimeError(checked.reason);
    }
    const dataDir =
      parsed.dataDir ??
      resolveDefaultLocalDataDir({
        env,
        platform,
        ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      });
    const gatewayUrl = await resolveTaskGatewayUrl({
      explicitGatewayUrl: parsed.gatewayUrl,
      explicitDataDir: parsed.dataDir,
      dataDir,
      env,
    });
    const authCredential = resolveAuthCredential(parsed, env, Boolean(parsed.dataDir));
    await assertGatewayExecutionBackendConfigured({
      fetchImpl,
      gatewayUrl,
      authCredential,
      signal: opts.signal,
    });

    let issueId = parsed.issueId;
    let created = false;
    let title = parsed.title ?? deriveTaskTitle(prompt);
    let status = 'todo';
    let createSeq = 0;

    if (!issueId) {
      const createRes = await fetchGatewayJson<{
        ok?: boolean;
        seq?: number;
        issue?: { id?: string; title?: string; status?: string };
      }>(fetchImpl, gatewayUrl, '/api/issues', {
        method: 'POST',
        authCredential,
        signal: opts.signal,
        body: {
          title,
          taskCwd: workspace.cwd,
          body: prompt,
          priority: parsed.priority,
          meta: {
            workDir: workspace.workDir,
            workspaceDir: workspace.workDir,
            workspace: {
              kind: workspace.isGitRepo ? 'git' : 'dir',
              root: workspace.workDir,
              cwd: workspace.cwd,
              ...(workspace.relativeCwd ? { relativeCwd: workspace.relativeCwd } : {}),
              ...(workspace.gitBranch ? { branch: workspace.gitBranch } : {}),
            },
            source: 'cli',
          },
        },
      });
      issueId = nonEmptyString(createRes.issue?.id);
      if (!issueId) {
        throw new TaskRuntimeError('Gateway created an issue but returned no issue id.');
      }
      title = nonEmptyString(createRes.issue?.title) ?? title;
      status = nonEmptyString(createRes.issue?.status) ?? 'todo';
      createSeq = typeof createRes.seq === 'number' ? createRes.seq : 0;
      created = true;
    }

    const sayText = created || parsed.cwd ? formatTaskDispatchText(prompt, workspace) : prompt;
    const sayRes = await fetchGatewayJson<{
      ok?: boolean;
      seq?: number;
      input?: { seq?: number; targetActorId?: string };
    }>(fetchImpl, gatewayUrl, `/api/issues/${encodeURIComponent(issueId)}/say`, {
      method: 'POST',
      authCredential,
      signal: opts.signal,
      // The Git root in issue metadata is for display and delegation. The
      // current directory (including a subdirectory) belongs to this turn.
      body: { text: sayText, source: 'cli', ...(created || parsed.cwd ? { taskCwd: workspace.cwd } : {}) },
    });

    const inboxSeq = typeof sayRes.input?.seq === 'number' ? sayRes.input.seq : 0;
    const seq = typeof sayRes.seq === 'number' ? sayRes.seq : createSeq;
    const targetActorId = nonEmptyString(sayRes.input?.targetActorId) ?? 'root';
    const consoleUrl = `${gatewayUrl.replace(/\/+$/, '')}/issue/${encodeURIComponent(issueId)}`;

    const payload = {
      ok: true,
      ...(parsed.follow ? { event: 'task.submitted' } : {}),
      created,
      issueId,
      title,
      priority: parsed.priority,
      status,
      seq,
      inboxSeq,
      targetActorId,
      gatewayUrl,
      consoleUrl,
      workspace,
    };

    if (parsed.asJson) {
      stdout(`${JSON.stringify(payload)}\n`);
    } else {
      const repoLabel = workspace.isGitRepo
        ? `${workspace.workDir}${workspace.gitBranch ? ` (git: ${workspace.gitBranch})` : ' (git)'}`
        : workspace.workDir;
      const heading = created ? `Created ${issueId}: ${title}` : `Sent to ${issueId}`;
      stdout(
        `${heading}\n` +
          `  Workspace: ${repoLabel}\n` +
          `${workspace.relativeCwd ? `  Subdir:    ${workspace.relativeCwd}\n` : ''}` +
          `  Console:   ${consoleUrl}\n`,
      );
    }

    if (parsed.follow) {
      const followResult = await followIssueProgress({
        fetchImpl,
        gatewayUrl,
        authCredential,
        issueId,
        targetActorId,
        initialInboxSeq: inboxSeq,
        asJson: parsed.asJson,
        timeoutMs: parsed.timeoutMs,
        stdout,
        signal: opts.signal,
      });
      if (followResult.failed) {
        await cancelFailedCliPendingInputBestEffort({
          fetchImpl,
          gatewayUrl,
          authCredential,
          targetActorId,
          issueId,
          inboxSeq,
        });
        const reason = followResult.failureReason ?? 'turn_failed';
        const detail = followResult.failureDetail ?? reason;
        if (parsed.asJson) {
          stdout(
            `${JSON.stringify({
              event: 'follow.failed',
              issueId,
              status: followResult.finalStatus,
              reason,
              detail: redactSecrets(detail),
              replies: followResult.seenReplies,
            })}\n`,
          );
        } else {
          stderr(`leaf run: ${redactSecrets(detail)}\n`);
        }
        return 1;
      }
      if (followResult.timedOut) {
        if (parsed.asJson) {
          stdout(
            `${JSON.stringify({
              event: 'follow.timeout',
              issueId,
              status: followResult.finalStatus,
              replies: followResult.seenReplies,
            })}\n`,
          );
        } else {
          stderr(`leaf run: timed out waiting for ${issueId} (status=${followResult.finalStatus})\n`);
        }
        return 124;
      }
    }

    return 0;
  } catch (err: unknown) {
    stderr(`leaf run: ${redactSecrets(errorMessage(err))}\n`);
    if (err instanceof TaskUsageError) return err.exitCode;
    return 1;
  }
}

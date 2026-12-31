import {
  cliErrorWriter, DATA_DIR_HELP, errorMessage,
} from './cli-output.ts';
import {
  assertGatewayExecutionBackendConfigured, fetchGatewayJson, readPromptStdinDefault, resolveAuthCredential,
  resolveTaskGatewayUrl, resolveTaskWorkspace, TaskRuntimeError, resolveDefaultLocalDataDir, validateTaskCwd,
  redactSecrets,
} from './leaf-run/workspace.ts';
import {
  deriveTaskTitle, formatTaskDispatchText, parseTaskArgs, TaskUsageError,
  type ParsedTaskArgs, type TaskWorkspaceInfo,
} from './leaf-run/args.ts';
import { cancelFailedCliPendingInputBestEffort, followIssueProgress } from './leaf-run/follow.ts';

export { extractIssueBoundWorkDir } from './cli-output.ts';
export { deriveTaskTitle, formatTaskDispatchText } from './leaf-run/args.ts';
export { resolveTaskWorkspace } from './leaf-run/workspace.ts';
export type { TaskWorkspaceInfo } from './leaf-run/args.ts';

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
  --until-reply          Exit 0 once the first agent reply arrives (implies --follow)
  --timeout-ms <ms>      Maximum wait time in ms when using --follow (50–3600000)
  --data-dir <dir>       Leaf data directory (${DATA_DIR_HELP})
  --gateway-url <url>    Gateway base URL (default: running local Gateway or LEAF_GATEWAY_URL)
  --token <secret>       Bearer session/editor token (or LEAF_SESSION_TOKEN / LEAF_EDITOR_TOKEN)
  --passphrase <secret>  Owner passphrase for auth-enabled Gateways (or LEAF_AUTH_PASSPHRASE)
  --json                 Emit machine-readable JSON (NDJSON events when combined with --follow)
  -h, --help             Show this help
`;

export async function runLeafTaskCli(argv: readonly string[], opts: RunLeafTaskCliOptions = {}): Promise<number> {
  const stdout = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = cliErrorWriter([...argv], opts.stderr);
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  let parsed: ParsedTaskArgs;
  try { parsed = parseTaskArgs(argv); }
  catch (err: unknown) { stderr(`leaf run: ${errorMessage(err)}\n`); return err instanceof TaskUsageError ? err.exitCode : 2; }
  if (parsed.help) { stdout(LEAF_RUN_HELP); return 0; }

  let prompt: string;
  try {
    prompt = parsed.promptParts.length === 1 && parsed.promptParts[0] === '-'
      ? (await (opts.readStdin ?? readPromptStdinDefault)()).trim()
      : parsed.promptParts.join(' ').trim();
    if (!prompt) throw new TaskUsageError('Task prompt is required. Usage: leaf "<task>" or leaf run "<task>"');
  } catch (err: unknown) { stderr(`leaf run: ${errorMessage(err)}\n`); return err instanceof TaskUsageError ? err.exitCode : 2; }

  try {
    const rawWorkspaceDir = parsed.cwd ?? opts.cwd ?? process.cwd();
    const workspace = await resolveTaskWorkspace(rawWorkspaceDir, env);
    if (!parsed.issueId || parsed.cwd) {
      const checked = validateTaskCwd(workspace.cwd, env);
      if (!checked.ok) throw new TaskRuntimeError(checked.reason);
    }
    const dataDir = parsed.dataDir ?? resolveDefaultLocalDataDir({ env, platform, ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}) });
    const gatewayUrl = await resolveTaskGatewayUrl({ explicitGatewayUrl: parsed.gatewayUrl, explicitDataDir: parsed.dataDir, dataDir, env });
    const authCredential = resolveAuthCredential(parsed, env, Boolean(parsed.dataDir));
    await assertGatewayExecutionBackendConfigured({ fetchImpl, gatewayUrl, authCredential, signal: opts.signal });

    let issueId = parsed.issueId;
    let created = false;
    let title = parsed.title ?? deriveTaskTitle(prompt);
    let status = 'todo';
    let createSeq = 0;
    if (!issueId) {
      const createRes = await fetchGatewayJson<{ seq?: number; issue?: { id?: string; title?: string; status?: string } }>(fetchImpl, gatewayUrl, '/api/issues', {
        method: 'POST', authCredential, signal: opts.signal,
        body: { title, taskCwd: workspace.cwd, body: prompt, priority: parsed.priority, meta: { workDir: workspace.workDir, workspaceDir: workspace.workDir, workspace: { kind: workspace.isGitRepo ? 'git' : 'dir', root: workspace.workDir, cwd: workspace.cwd, ...(workspace.relativeCwd ? { relativeCwd: workspace.relativeCwd } : {}), ...(workspace.gitBranch ? { branch: workspace.gitBranch } : {}) }, source: 'cli' } },
      });
      issueId = createRes.issue?.id?.trim();
      if (!issueId) throw new TaskRuntimeError('Gateway created an issue but returned no issue id.');
      title = createRes.issue?.title?.trim() || title;
      status = createRes.issue?.status?.trim() || 'todo';
      createSeq = typeof createRes.seq === 'number' ? createRes.seq : 0;
      created = true;
    }
    const sayText = created || parsed.cwd ? formatTaskDispatchText(prompt, workspace) : prompt;
    const sayRes = await fetchGatewayJson<{ seq?: number; input?: { seq?: number; targetActorId?: string } }>(fetchImpl, gatewayUrl, `/api/issues/${encodeURIComponent(issueId)}/say`, { method: 'POST', authCredential, signal: opts.signal, body: { text: sayText, source: 'cli', ...(created || parsed.cwd ? { taskCwd: workspace.cwd } : {}) } });
    const inboxSeq = typeof sayRes.input?.seq === 'number' ? sayRes.input.seq : 0;
    const seq = typeof sayRes.seq === 'number' ? sayRes.seq : createSeq;
    const targetActorId = sayRes.input?.targetActorId?.trim() || 'root';
    const consoleUrl = `${gatewayUrl.replace(/\/+$/, '')}/issue/${encodeURIComponent(issueId)}`;
    const payload = { ok: true, ...(parsed.follow ? { event: 'task.submitted' } : {}), created, issueId, title, priority: parsed.priority, status, seq, inboxSeq, targetActorId, gatewayUrl, consoleUrl, workspace };
    if (parsed.asJson) stdout(`${JSON.stringify(payload)}\n`);
    else {
      const repoLabel = workspace.isGitRepo ? `${workspace.workDir}${workspace.gitBranch ? ` (git: ${workspace.gitBranch})` : ' (git)'}` : workspace.workDir;
      stdout(`${created ? `Created ${issueId}: ${title}` : `Sent to ${issueId}`}\n  Workspace: ${repoLabel}\n${workspace.relativeCwd ? `  Subdir:    ${workspace.relativeCwd}\n` : ''}  Console:   ${consoleUrl}\n`);
    }
    if (parsed.follow) {
      const followResult = await followIssueProgress({ fetchImpl, gatewayUrl, authCredential, issueId, targetActorId, initialInboxSeq: inboxSeq, asJson: parsed.asJson, untilReply: parsed.untilReply, timeoutMs: parsed.timeoutMs, stdout, signal: opts.signal });
      if (followResult.failed) {
        await cancelFailedCliPendingInputBestEffort({ fetchImpl, gatewayUrl, authCredential, targetActorId, issueId, inboxSeq });
        const reason = followResult.failureReason ?? 'turn_failed';
        const detail = followResult.failureDetail ?? reason;
        if (parsed.asJson) stdout(`${JSON.stringify({ event: 'follow.failed', issueId, status: followResult.finalStatus, reason, detail: redactSecrets(detail), replies: followResult.seenReplies })}\n`);
        else stderr(`leaf run: ${redactSecrets(detail)}\n`);
        return 1;
      }
      if (followResult.timedOut) {
        if (parsed.asJson) stdout(`${JSON.stringify({ event: 'follow.timeout', issueId, status: followResult.finalStatus, replies: followResult.seenReplies })}\n`);
        else stderr(`leaf run: timed out waiting for ${issueId} (status=${followResult.finalStatus})\n`);
        return 124;
      }
    }
    return 0;
  } catch (err: unknown) {
    stderr(`leaf run: ${redactSecrets(errorMessage(err))}\n`);
    return err instanceof TaskUsageError ? err.exitCode : 1;
  }
}

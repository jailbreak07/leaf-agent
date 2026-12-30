// Official Codex CLI execute invocation, subagents flag capability probe,
// rollout context recovery, stream-json line extractor, and final output parser.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getEnvVar } from '../../scan/platform-paths.ts';
import type { DiscoveryContext } from '../types.ts';
import {
  CODEX_SANDBOX,
  shouldDeliverPromptViaStdin,
  type CliExecuteAdapterSpec,
  type CliStreamLineContext,
  type ParsedCliExecuteOutput,
} from './cli-contracts.ts';
import { prepareCliLaunch } from './command-probe.ts';
import {
  asRecord,
  cliErrorMessage,
  extractContentBlockText,
  extractNonEmptyString,
  parseJsonObjectsFromStdout,
  positiveTokens,
  resultMetrics,
} from './output-metrics.ts';
import {
  TRACE_EVENT_MAX_TEXT_BYTES,
  extractToolExitCode,
  sanitizeTraceText,
} from './stream-progress.ts';

const CODEX_EXEC_SUBAGENTS_MIN_VERSION: readonly [number, number, number] = [0, 179, 0];
const MAX_CODEX_EXEC_CAPABILITY_CACHE_ENTRIES = 64;
const codexExecSubagentsSupportCache = new Map<string, boolean>();

export function clearCodexExecCapabilityCacheForTests(): void {
  codexExecSubagentsSupportCache.clear();
}

function supportsCodexExecSubagentsFlag(
  binaryPath: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!binaryPath) return true;
  let fingerprint = '';
  try {
    const st = fs.statSync(binaryPath);
    fingerprint = `${st.mtimeMs}:${st.size}`;
  } catch {
    return true;
  }
  const cacheKey = `${platform}|${binaryPath}|${fingerprint}`;
  const cached = codexExecSubagentsSupportCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const store = (supported: boolean): boolean => {
    if (codexExecSubagentsSupportCache.size >= MAX_CODEX_EXEC_CAPABILITY_CACHE_ENTRIES) {
      const oldest = codexExecSubagentsSupportCache.keys().next().value;
      if (oldest !== undefined) codexExecSubagentsSupportCache.delete(oldest);
    }
    codexExecSubagentsSupportCache.set(cacheKey, supported);
    return supported;
  };

  const probeEnv: NodeJS.ProcessEnv = env ? { ...env } : { ...process.env };
  const codexHomeKey = Object.keys(probeEnv).find((k) => k.toUpperCase() === 'CODEX_HOME');
  if (codexHomeKey) {
    const val = probeEnv[codexHomeKey]?.trim();
    if (!val || !fs.existsSync(val)) delete probeEnv[codexHomeKey];
  }

  const runSyncProbe = (args: readonly string[]): { stdout: string; stderr: string } | null => {
    try {
      const launch = prepareCliLaunch(binaryPath, args, probeEnv, platform);
      const stdout = execFileSync(launch.bin, [...launch.args], {
        env: launch.env,
        encoding: 'utf8',
        timeout: 3_000,
        maxBuffer: 256 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      return { stdout: stdout ?? '', stderr: '' };
    } catch (err: unknown) {
      const rec = err as { status?: unknown; stdout?: unknown; stderr?: unknown };
      if (typeof rec.status === 'number') {
        return {
          stdout: typeof rec.stdout === 'string' ? rec.stdout : Buffer.isBuffer(rec.stdout) ? rec.stdout.toString('utf8') : '',
          stderr: typeof rec.stderr === 'string' ? rec.stderr : Buffer.isBuffer(rec.stderr) ? rec.stderr.toString('utf8') : '',
        };
      }
      return null;
    }
  };

  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

  const helpRes = runSyncProbe(['exec', '--help']);
  if (helpRes) {
    const combinedHelp = stripAnsi(`${helpRes.stdout}\n${helpRes.stderr}`);
    if (/--subagents\b/.test(combinedHelp) && /--no-subagents\b/.test(combinedHelp)) {
      return store(true);
    }
    if (/\bUsage:\s+codex(?:\.exe)?\s+exec\b/i.test(combinedHelp)) {
      return store(false);
    }
  }

  const verRes = runSyncProbe(['--version']);
  if (verRes) {
    const combinedVer = stripAnsi(`${verRes.stdout}\n${verRes.stderr}`);
    const m = /\bcodex(?:-cli)?\s+(\d+)\.(\d+)\.(\d+)\b/i.exec(combinedVer);
    if (m) {
      const triple: readonly [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const cmp =
        triple[0] !== CODEX_EXEC_SUBAGENTS_MIN_VERSION[0]
          ? triple[0] - CODEX_EXEC_SUBAGENTS_MIN_VERSION[0]
          : triple[1] !== CODEX_EXEC_SUBAGENTS_MIN_VERSION[1]
            ? triple[1] - CODEX_EXEC_SUBAGENTS_MIN_VERSION[1]
            : triple[2] - CODEX_EXEC_SUBAGENTS_MIN_VERSION[2];
      return store(cmp >= 0);
    }
  }

  return store(true);
}

// `codex exec --json` can expose only turn totals. Match the local OAR
// reading (last.totalTokens) using just this thread's latest token_count.
// The UUIDv7 creation date locates resumed threads without scanning history.
async function codexLastContext(
  ctx: DiscoveryContext, threadId: string, startedAt: number, finishedAt: number,
): Promise<number | undefined> {
  if (!/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[\da-f]{4}-[\da-f]{12}$/i.test(threadId)) return;
  const created = new Date(Number.parseInt(threadId.slice(0, 13).replace('-', ''), 16));
  const home = getEnvVar(ctx.env, 'CODEX_HOME', ctx.platform) || path.join(ctx.homeDir, '.codex');
  if (!path.isAbsolute(home)) return;
  const dir = path.join(home, 'sessions', String(created.getFullYear()),
    String(created.getMonth() + 1).padStart(2, '0'), String(created.getDate()).padStart(2, '0'));
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const file = entries.find(e => e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith(`-${threadId}.jsonl`));
    if (!file) return;
    const handle = await fs.promises.open(path.join(dir, file.name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const { size } = await handle.stat();
      const tail = Buffer.alloc(Math.min(size, 256 * 1024));
      const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
      const lines = tail.toString('utf8', 0, bytesRead).split('\n');
      if (size > tail.length) lines.shift();
      for (const line of lines.reverse()) {
        if (!line.includes('"token_count"')) continue;
        const event = asRecord(JSON.parse(line));
        const payload = asRecord(event?.payload);
        if (event?.type !== 'event_msg' || payload?.type !== 'token_count') continue;
        const timestamp = typeof event.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
        if (!Number.isFinite(timestamp) || timestamp > finishedAt) continue;
        if (timestamp < startedAt) return;
        if (!payload.info) continue; // Rate-limit-only update.
        const last = asRecord(asRecord(payload.info)?.last_token_usage);
        return positiveTokens(last?.total_tokens);
      }
    } finally {
      await handle.close();
    }
  } catch { /* Missing or incomplete telemetry must not fail a completed turn. */ }
}

function parseCodexExecuteOutput(stdout: string): ParsedCliExecuteOutput {
  const objs = parseJsonObjectsFromStdout(stdout);
  if (objs.length === 0) return { text: stdout.trim() };
  let sessionId: string | undefined;
  let isError = false;
  let errorMessage: string | undefined;
  const completedMessages: string[] = [];
  const deltaMessages: string[] = [];
  for (const obj of objs) {
    const tid = extractNonEmptyString(obj, ['thread_id', 'threadId', 'session_id', 'sessionId']);
    if (tid) sessionId = tid;
    const kind = typeof obj.type === 'string' ? obj.type : '';
    if (kind === 'item.completed' || kind === 'item.updated') {
      const item = asRecord(obj.item);
      if (!item) continue;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'agent_message' || itemType === 'message') {
        const role = typeof item.role === 'string' ? item.role.toLowerCase() : '';
        if (role === 'user' || role === 'system') continue;
        if (kind === 'item.completed') {
          const t = typeof item.text === 'string' ? item.text : extractContentBlockText(item.content);
          if (t.trim()) completedMessages.push(t);
        } else if (typeof item.delta === 'string' && item.delta) {
          deltaMessages.push(item.delta);
        }
      }
    } else if (kind === 'error' || kind === 'turn.failed') {
      isError = true;
      errorMessage = cliErrorMessage(obj) ?? errorMessage;
    }
  }
  const text = (completedMessages.join('\n').trim() || deltaMessages.join('').trim());
  return {
    text,
    ...resultMetrics(objs),
    ...(sessionId ? { sessionId } : {}),
    ...(isError ? { isError: true, ...(errorMessage ? { errorMessage } : {}) } : {}),
  };
}

function extractCodexStreamLine({
  obj,
  kind,
  ts,
  events,
  pushAssistantText,
  pushThinking,
  makeToolStart,
  makeToolEnd,
}: CliStreamLineContext): boolean | void {
  if (kind === 'item.started' || kind === 'item.updated' || kind === 'item.completed') {
    const item = asRecord(obj.item);
    if (!item) return false;
    const itemType = typeof item.type === 'string' ? item.type : '';
    const callId = extractNonEmptyString(item, ['id', 'call_id', 'callId']);
    if (itemType === 'agent_message' || itemType === 'message') {
      const role = typeof item.role === 'string' ? item.role.toLowerCase() : '';
      if (role === 'user' || role === 'system') return false;
      if (kind === 'item.updated' && typeof item.delta === 'string' && item.delta) {
        pushAssistantText(item.delta);
      } else if (kind === 'item.completed') {
        const t = typeof item.text === 'string' ? item.text : extractContentBlockText(item.content);
        if (t.trim()) pushAssistantText(t, true);
      }
    } else if (itemType === 'command_execution') {
      const cmd = typeof item.command === 'string' ? item.command.trim() : '';
      const cwd = extractNonEmptyString(item, ['cwd', 'workdir']);
      if (kind === 'item.started') {
        const ev = makeToolStart('command_execution', callId, cmd ? { command: cmd, ...(cwd ? { cwd } : {}) } : undefined, cwd);
        if (ev) events.push(ev);
      } else if (kind === 'item.updated') {
        const outChunk = extractNonEmptyString(item, ['delta', 'stdout', 'output', 'aggregated_output']);
        if (outChunk) {
          events.push({
            kind: 'tool_stdout',
            ts,
            toolName: 'command_execution',
            ...(callId ? { callId } : {}),
            text: sanitizeTraceText(outChunk, TRACE_EVENT_MAX_TEXT_BYTES),
          });
        }
      } else if (kind === 'item.completed') {
        const exitCode = extractToolExitCode(item);
        const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
        const isError = status === 'failed' || status === 'error' || (exitCode !== undefined && exitCode !== 0);
        const ev = makeToolEnd(
          'command_execution',
          callId,
          item.aggregated_output ?? item.output ?? item.stdout,
          { ...(cmd ? { detail: cmd } : {}), ...(cwd ? { cwd } : {}), exitCode, isError },
        );
        if (ev) events.push(ev);
      }
    } else if (itemType === 'reasoning') {
      const t = typeof item.delta === 'string' && item.delta ? item.delta : typeof item.text === 'string' ? item.text : '';
      if (t.trim()) pushThinking(t);
    } else if (itemType === 'file_change' || itemType === 'mcp_tool_call' || itemType === 'tool_call' || itemType === 'web_search') {
      const toolName = extractNonEmptyString(item, ['tool_name', 'toolName', 'name']) ?? itemType;
      if (kind === 'item.started') {
        const ev = makeToolStart(toolName, callId, item.arguments ?? item.input ?? item.changes ?? item.path ?? item.query);
        if (ev) events.push(ev);
      } else if (kind === 'item.completed') {
        const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
        const isError = status === 'failed' || status === 'error' || item.is_error === true;
        const ev = makeToolEnd(toolName, callId, item.result ?? item.output ?? item.changes, {
          exitCode: extractToolExitCode(item),
          isError,
        });
        if (ev) events.push(ev);
      }
    }
  }
}

export const codexExecuteAdapter: CliExecuteAdapterSpec = {
  versionArgs: ['--version'],
  buildExecuteInvocation: ({ prompt, model, mode, effort, subagents, resumeSessionId, deliverablesDir, binaryPath, env, platform }) => {
    const subagentArgs =
      subagents !== undefined && supportsCodexExecSubagentsFlag(binaryPath, env, platform)
        ? (subagents === true ? ['--subagents'] : ['--no-subagents'])
        : [];
    const base = [
      'exec',
      '--json',
      '-c', 'approval_policy="never"',
      ...(mode ? ['--sandbox', CODEX_SANDBOX[mode]] : []),
      ...(mode === 'workspace_write' && deliverablesDir
        ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([deliverablesDir])}`]
        : []),
      '--skip-git-repo-check',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      ...subagentArgs,
      ...(resumeSessionId ? ['resume', resumeSessionId] : []),
    ];
    return shouldDeliverPromptViaStdin(prompt)
      ? { args: [...base, '-'], stdin: prompt }
      : { args: [...base, '--', prompt] };
  },
  parseExecuteOutput: parseCodexExecuteOutput,
  createStreamLineExtractor: () => extractCodexStreamLine,
  postResultReclaimMs: 5_000,
  resolvePostTurnContext: codexLastContext,
  signInAction: 'Run `codex login` in your terminal to sign in with your official OpenAI account.',
};

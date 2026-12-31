/**
 * Workspace and Gateway transport primitives used by `leaf run`.
 *
 * Keeping this boundary separate prevents the command entrypoint from pulling
 * follow-up polling and issue rendering into simple workspace probes. The
 * functions here are also intentionally injectable through `fetchImpl` and
 * environment arguments so tests never need a running user Gateway.
 */
import { execFile } from 'node:child_process';

/*
 * Workspace resolution contract
 *
 * 1. Resolve and validate the caller's directory.
 * 2. Probe Git with a cleaned environment.
 * 3. Preserve the repository root and subdirectory separately.
 * 4. Resolve the Gateway from explicit flags, environment, or local runtime.
 * 5. Keep credentials out of explicit data-directory instances.
 *
 * These steps are intentionally independent. A non-Git directory is a valid
 * task workspace, while a missing Gateway is a runtime error only after the
 * prompt and workspace have passed usage validation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  buildCleanGitEnv, normalizeGatewayConnectUrl, redactSecrets, resolveDefaultLocalDataDir,
  safeRealpathOrResolve, validateTaskCwd,
} from '../../../platform/src/index.ts';
import { errorMessage, nonEmptyString, parseJsonSafe } from '../cli-output.ts';
import { inspectLocalRuntime } from '../local-lifecycle.ts';
import { TaskUsageError, type ParsedTaskArgs, type TaskWorkspaceInfo } from './args.ts';

// Probe commands have a short deadline. A broken repository must degrade to
// a directory workspace instead of making the CLI appear hung.
const execFileAsync = promisify(execFile);
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const GIT_PROBE_TIMEOUT_MS = 2_000;
const MAX_STDIN_PROMPT_BYTES = 256 * 1024;

/** Runtime failures are reported with exit code 1 after usage parsing. */
export class TaskRuntimeError extends Error { readonly exitCode = 1; }

// The timeout is shared by all Gateway requests. Callers may still shorten it
// for a particular probe through fetchGatewayJson's options.


export async function resolveTaskWorkspace(rawDir: string, env: NodeJS.ProcessEnv = process.env): Promise<TaskWorkspaceInfo> {
  const resolved = path.resolve(rawDir);
  let stat: fs.Stats;
  try { stat = fs.statSync(resolved); } catch { throw new TaskUsageError(`Workspace directory does not exist: ${resolved}`); }
  if (!stat.isDirectory()) throw new TaskUsageError(`Workspace path is not a directory: ${resolved}`);
  const canonicalCwd = safeRealpathOrResolve(resolved);
  const gitEnv = buildCleanGitEnv(env, { stripLeafEnv: true });
  let repoRoot: string | null = null;
  let gitBranch: string | undefined;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: canonicalCwd, env: gitEnv, timeout: GIT_PROBE_TIMEOUT_MS, encoding: 'utf8' });
    if (stdout.trim()) repoRoot = safeRealpathOrResolve(stdout.trim());
  } catch { repoRoot = null; }
  if (repoRoot) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, env: gitEnv, timeout: GIT_PROBE_TIMEOUT_MS, encoding: 'utf8' });
      const branch = stdout.trim();
      if (branch && branch !== 'HEAD') gitBranch = branch;
    } catch { /* detached or unborn HEAD */ }
    const rel = path.relative(repoRoot, canonicalCwd).replaceAll('\\', '/');
    const relativeCwd = rel && rel !== '.' && !rel.startsWith('..') ? rel : undefined;
    return { workDir: repoRoot, cwd: canonicalCwd, ...(relativeCwd ? { relativeCwd } : {}), isGitRepo: true, ...(gitBranch ? { gitBranch } : {}) };
  }
  return { workDir: canonicalCwd, cwd: canonicalCwd, isGitRepo: false };
}

export async function resolveTaskGatewayUrl(opts: { explicitGatewayUrl?: string; explicitDataDir?: string; dataDir: string; env: NodeJS.ProcessEnv }): Promise<string> {
  if (opts.explicitGatewayUrl) return normalizeGatewayConnectUrl(opts.explicitGatewayUrl);
  if (!opts.explicitDataDir) {
    const fromEnv = nonEmptyString(opts.env.LEAF_GATEWAY_URL) ?? nonEmptyString(opts.env.LEAF_GATEWAY_BASE_URL);
    if (fromEnv) return normalizeGatewayConnectUrl(fromEnv);
  }
  const runtime = await inspectLocalRuntime({ dataDir: opts.dataDir, hasExplicitDataDir: Boolean(opts.explicitDataDir), env: opts.env, timeoutMs: 1_500 });
  if (runtime.gatewayUrl && (runtime.pidAlive || runtime.desktopAlive || runtime.kernelReachable)) return normalizeGatewayConnectUrl(runtime.gatewayUrl);
  throw new TaskRuntimeError(`No running Leaf Gateway found for data dir "${opts.dataDir}". Start Leaf with \`leaf up\` or pass --gateway-url <http(s)://...>.`);
}

export function resolveAuthCredential(parsed: ParsedTaskArgs, env: NodeJS.ProcessEnv, hasExplicitDataDir: boolean): string | undefined {
  if (parsed.token) return parsed.token;
  if (parsed.passphrase) return parsed.passphrase;
  if (hasExplicitDataDir) return undefined;
  return nonEmptyString(env.LEAF_SESSION_TOKEN) ?? nonEmptyString(env.LEAF_AUTH_PASSPHRASE) ?? nonEmptyString(env.LEAF_EDITOR_TOKEN);
}

export async function readPromptStdinDefault(): Promise<string> {
  if (process.stdin.isTTY) throw new TaskUsageError('Cannot read prompt from stdin ("-") when stdin is an interactive TTY.');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_STDIN_PROMPT_BYTES) throw new TaskUsageError(`Prompt from stdin exceeds ${MAX_STDIN_PROMPT_BYTES} bytes.`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchGatewayJson<T>(fetchImpl: typeof fetch, baseUrl: string, routePath: string, opts: { method?: 'GET' | 'POST'; authCredential?: string; body?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
  const url = `${baseUrl.replace(/\/+$/, '')}${routePath}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.authCredential) headers.authorization = `Bearer ${opts.authCredential}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const timeoutSignal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await fetchImpl(url, { method: opts.method ?? 'GET', headers, ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}), signal });
  } catch (err: unknown) { throw new TaskRuntimeError(`Failed to reach Leaf Gateway at ${baseUrl}: ${redactSecrets(errorMessage(err))}`); }
  const rawText = await response.text();
  const parsed = parseJsonSafe<Record<string, unknown>>(rawText);
  if (!response.ok) {
    if (response.status === 401) throw new TaskRuntimeError(`Leaf Gateway at ${baseUrl} requires authentication (HTTP 401). Set LEAF_AUTH_PASSPHRASE or pass --passphrase / --token.`);
    const detail = nonEmptyString(parsed?.error) ?? nonEmptyString(parsed?.message) ?? (rawText.trim().slice(0, 240) || `HTTP ${response.status}`);
    const code = nonEmptyString(parsed?.code);
    throw new TaskRuntimeError(`Gateway request ${opts.method ?? 'GET'} ${routePath} failed (HTTP ${response.status}${code ? ` [${code}]` : ''}): ${redactSecrets(detail)}`);
  }
  if (!parsed) throw new TaskRuntimeError(`Gateway returned invalid JSON for ${routePath}`);
  return parsed as T;
}

interface OnboardingStatusWire { readonly configured?: boolean; readonly runtimeConfigured?: boolean; readonly configuredRuntimeCount?: number; readonly managedRuntime?: boolean; }
export async function assertGatewayExecutionBackendConfigured(opts: { fetchImpl: typeof fetch; gatewayUrl: string; authCredential?: string; signal?: AbortSignal }): Promise<void> {
  const url = `${opts.gatewayUrl.replace(/\/+$/, '')}/api/onboarding/status`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.authCredential) headers.authorization = `Bearer ${opts.authCredential}`;
  const timeoutSignal = AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try { response = await opts.fetchImpl(url, { method: 'GET', headers, signal }); }
  catch (err: unknown) { throw new TaskRuntimeError(`Failed to reach Leaf Gateway at ${opts.gatewayUrl}: ${redactSecrets(errorMessage(err))}`); }
  if (response.status === 401) throw new TaskRuntimeError(`Leaf Gateway at ${opts.gatewayUrl} requires authentication (HTTP 401). Set LEAF_AUTH_PASSPHRASE or pass --passphrase / --token.`);
  if (response.status === 404 || response.status === 405 || response.status === 501 || !response.ok) return;
  const parsed = parseJsonSafe<OnboardingStatusWire>(await response.text());
  if (parsed && parsed.managedRuntime !== true && parsed.runtimeConfigured !== true && parsed.configured === false && (typeof parsed.configuredRuntimeCount !== 'number' || parsed.configuredRuntimeCount === 0)) throw new TaskRuntimeError(`No execution backend configured for this Leaf workspace. Run \`leaf setup\` or open ${opts.gatewayUrl} to connect a local CLI or API key, then retry.`);
}

export { resolveDefaultLocalDataDir, validateTaskCwd, delay, DEFAULT_HTTP_TIMEOUT_MS, nonEmptyString, redactSecrets, errorMessage };

/*
 * Transport errors deliberately include the route and a redacted detail. This
 * gives terminal users a useful recovery hint while avoiding accidental token
 * disclosure in shell logs. The helper remains generic because issue creation,
 * issue replies, and actor probes all use the same Gateway response envelope.
 */

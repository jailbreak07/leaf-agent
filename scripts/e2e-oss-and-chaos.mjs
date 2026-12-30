#!/usr/bin/env node
// Aggregated offline self-contained E2E & Chaos verification suite (Phase 1 Line 2):
//   C1 — Clean $HOME 5-minute cold start (`leaf doctor`, `leaf setup`, `leaf up`, `leaf ctx`, SIGTERM)
//   C2 — Tarball pack & clean install smoke (reuses `scripts/smoke-pack-install.mjs`, supports `--skip-pack`)
//   D2 — Missing `@earendil-works/pi-ai` guard + local Mock OpenAI SSE pipeline + 401 immediate auth_required
//   D3 — 429 single-family cooldown isolation full-stack chaos (Kernel + Runner/RuntimeRegistry + 2 slots + Mock Proxy)
//   D4 — Cross-runner `<world>` snapshot dedup via shared `state.db` `messages_meta` + dual-session isolation
//   D5 — CLI compact hints and native fallback
//
// 100% offline, zero external API quota, deterministic structured JSON report on stdout.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { AgyStreamJsonDriver, createHarnessDriverRegistry } from '../packages/harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, readTraceText } from '../packages/kernel/src/index.ts';
import { scrubLiveLeafEnv } from '../packages/platform/src/index.ts';
import {
  ApiHarnessDriver,
  BoundaryClient,
  DefaultFirstEnabledPolicy,
  LiveEventPublisher,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  createApiHarnessSession,
  createModelProvider,
  runAgyCliTurn,
  runDelegateTurn,
  runTurnLoop,
} from '../packages/runner/src/index.ts';
import {
  createInjectedWorldCache,
  readPriorInjectedWorldFromStore,
} from '../packages/runner/src/harness-turn-settlement.ts';
import { clearEmittedCompactHints } from '../packages/runner/src/pi-core/compact.ts';
import { buildWorldSnapshotWithDigest } from '../packages/runner/src/world-snapshot.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');
const LEAF_BIN_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const SMOKE_PACK_MJS = path.join(REPO_ROOT, 'scripts', 'smoke-pack-install.mjs');
const IS_WIN = process.platform === 'win32';

export const ALL_PROBES = Object.freeze(['c1', 'c2', 'd2', 'd3', 'd4', 'd5']);

const PROBE_TITLES = Object.freeze({
  c1: 'Clean $HOME 5-Minute Cold Start',
  c2: 'Tarball Pack & Clean Install Smoke',
  d2: 'Missing @earendil-works/pi-ai Guard & Local Mock SSE 401',
  d3: '429 Single-Family Cooldown Isolation Full-Stack Chaos',
  d4: 'Cross-Runner <world> Snapshot Deduplication',
  d5: 'CLI compact hints and native fallback',
});

const EXTERNAL_KEY_AND_PROXY_PREFIXES = [
  'LEAF_',
  'FEISHU_',
  'OPENAI_',
  'ANTHROPIC_',
  'GEMINI_',
  'GOOGLE_',
  'OPENROUTER_',
  'DEEPSEEK_',
  'DASHSCOPE_',
  'MISTRAL_',
  'GROQ_',
  'TOGETHER_',
  'FIREWORKS_',
  'XAI_',
  'PERPLEXITY_',
  'AZURE_OPENAI_',
  'CUSTOM_',
  'OLLAMA_',
  'LM_STUDIO_',
  'CLAUDE_',
  'CODEX_',
  'AGY_',
];

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_TEST_CONTEXT',
];

const HELP_TEXT = `e2e-oss-and-chaos.mjs — Offline self-contained OSS & Chaos E2E verification suite

Usage:
  node scripts/e2e-oss-and-chaos.mjs [options]

Options:
  --only=c1,c2,d2,d3,d4,d5  Run a comma-separated subset of probes (default: all)
  --skip-pack               Skip C2 tarball pack/install smoke (fast mode)
  --ignore-scripts          Pass --ignore-scripts to scripts/smoke-pack-install.mjs in C2
  --output <path>           Also write the JSON acceptance report to <path>
  --verbose                 Log per-probe progress lines to stderr (stdout remains pure JSON)
  -h, --help                Show this help
`;

export function parseCliArgs(argv = []) {
  let onlyRaw = null;
  let skipPack = false;
  let ignoreScripts = false;
  let outputPath = null;
  let verbose = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--skip-pack') {
      skipPack = true;
    } else if (arg === '--ignore-scripts') {
      ignoreScripts = true;
    } else if (arg === '--verbose' || arg === '-v') {
      verbose = true;
    } else if (arg === '--json') {
      // stdout is always structured JSON
    } else if (arg.startsWith('--only=')) {
      onlyRaw = arg.slice('--only='.length);
    } else if (arg === '--only') {
      if (i + 1 >= argv.length) {
        throw new Error('Missing value for --only (expected comma-separated list of c1,c2,d2,d3,d4,d5)');
      }
      onlyRaw = String(argv[++i]);
    } else if (arg.startsWith('--output=') || arg.startsWith('--out=')) {
      outputPath = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--output' || arg === '--out') {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      outputPath = String(argv[++i]);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  let selectedProbes = [...ALL_PROBES];
  if (onlyRaw !== null) {
    const parts = onlyRaw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length === 0) {
      throw new Error(`--only requires at least one probe id (${ALL_PROBES.join(',')})`);
    }
    const unknown = parts.filter((id) => !ALL_PROBES.includes(id));
    if (unknown.length > 0) {
      throw new Error(`Unknown probe id(s) in --only: ${unknown.join(', ')} (valid: ${ALL_PROBES.join(',')})`);
    }
    // Deduplicate while preserving canonical order or requested order (preserve requested order)
    selectedProbes = [...new Set(parts)];
  }

  return {
    selectedProbes,
    skipPack,
    ignoreScripts,
    outputPath,
    verbose,
    help,
  };
}

export function buildCleanEnv(baseEnv = process.env, opts = {}) {
  const env = scrubLiveLeafEnv(baseEnv, [], EXTERNAL_KEY_AND_PROXY_PREFIXES);
  for (const key of Object.keys(env)) {
    if (EXTERNAL_KEY_AND_PROXY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete env[key];
    }
  }
  for (const key of PROXY_ENV_KEYS) {
    delete env[key];
  }
  if (opts.homeDir) {
    const resolvedHome = path.resolve(opts.homeDir);
    env.HOME = resolvedHome;
    env.USERPROFILE = resolvedHome;
    env.XDG_DATA_HOME = path.resolve(opts.xdgDataHome ?? path.join(resolvedHome, '.local', 'share'));
    env.XDG_CONFIG_HOME = path.resolve(opts.xdgConfigHome ?? path.join(resolvedHome, '.config'));
    env.LOCALAPPDATA = env.XDG_DATA_HOME;
    env.APPDATA = env.XDG_CONFIG_HOME;
  }
  if (opts.tmpDir) {
    const resolvedTmp = path.resolve(opts.tmpDir);
    env.TMPDIR = resolvedTmp;
    env.TEMP = resolvedTmp;
    env.TMP = resolvedTmp;
    env.LEAF_WORKER_TMP_ROOT = path.resolve(opts.workerTmpRoot ?? path.join(resolvedTmp, 'w'));
    env.LEAF_DELEGATE_HOMES_DIR = path.resolve(opts.delegateHomesDir ?? path.join(resolvedTmp, 'dh'));
    env.LEAF_CTX_PROXY_DIR = path.resolve(opts.ctxProxyDir ?? path.join(resolvedTmp, 'p'));
  } else {
    if (opts.workerTmpRoot) env.LEAF_WORKER_TMP_ROOT = path.resolve(opts.workerTmpRoot);
    if (opts.delegateHomesDir) env.LEAF_DELEGATE_HOMES_DIR = path.resolve(opts.delegateHomesDir);
    if (opts.ctxProxyDir) env.LEAF_CTX_PROXY_DIR = path.resolve(opts.ctxProxyDir);
  }
  if (opts.extra) {
    Object.assign(env, opts.extra);
  }
  return env;
}

const POSIX_SUN_PATH_MAX_BYTES = process.platform === 'darwin' ? 103 : 107;
const COMPACT_PROXY_SOCK_BYTES = Buffer.byteLength(`cp-${'0'.repeat(32)}.sock`, 'utf8');

export function makeIsolatedProbeWorkspace(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `le-${tag}-`));
  const homeDir = path.join(root, 'h');
  const xdgDataHome = path.join(homeDir, '.local', 'share');
  const xdgConfigHome = path.join(homeDir, '.config');
  const tmpDir = path.join(root, 't');
  const workerTmpRoot = path.join(tmpDir, 'w');
  const delegateHomesDir = path.join(tmpDir, 'dh');
  const preferredProxyDir = path.join(tmpDir, 'p');

  let ctxProxyDir = preferredProxyDir;
  let externalProxyDir = null;
  if (!IS_WIN && Buffer.byteLength(preferredProxyDir, 'utf8') + 1 + COMPACT_PROXY_SOCK_BYTES > POSIX_SUN_PATH_MAX_BYTES) {
    externalProxyDir = fs.mkdtempSync(path.join('/tmp', 'lpx-'));
    ctxProxyDir = externalProxyDir;
  }

  for (const dirPath of [homeDir, xdgDataHome, xdgConfigHome, tmpDir, workerTmpRoot, delegateHomesDir, ctxProxyDir]) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }

  return {
    root,
    homeDir,
    xdgDataHome,
    xdgConfigHome,
    tmpDir,
    workerTmpRoot,
    delegateHomesDir,
    ctxProxyDir,
    makeCleanEnv(extra = undefined, baseEnv = process.env) {
      return buildCleanEnv(baseEnv, {
        homeDir,
        xdgDataHome,
        xdgConfigHome,
        tmpDir,
        workerTmpRoot,
        delegateHomesDir,
        ctxProxyDir,
        extra,
      });
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
      if (externalProxyDir) {
        fs.rmSync(externalProxyDir, { recursive: true, force: true });
      }
    },
  };
}

async function allocateUnusedLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function killProcessTree(child, signal = 'SIGKILL') {
  if (!child || !child.pid) return;
  if (!IS_WIN) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if not a process group leader
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore already-exited child
  }
}

async function waitForChildExit(child, exitPromise, timeoutMs = 3_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  let timer = null;
  await Promise.race([
    exitPromise.catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function runCommandAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const useGroup = Boolean(opts.killProcessGroup) && !IS_WIN;
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? REPO_ROOT,
      env: opts.env ?? process.env,
      detached: useGroup,
      shell: IS_WIN && cmd.endsWith('.cmd'),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    if (opts.input !== undefined) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
    const exitPromise = new Promise((res) => {
      child.once('close', (code, signal) => res({ code, signal }));
    });
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      killProcessTree(child, 'SIGTERM');
      await waitForChildExit(child, exitPromise, 1_500);
      killProcessTree(child, 'SIGKILL');
      await waitForChildExit(child, exitPromise, 1_500);
      reject(new Error(`Timed out after ${timeoutMs}ms: ${cmd} ${args.join(' ')}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    exitPromise.then(({ code, signal }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (useGroup) {
        // Reap any lingering grandchild (e.g. orphaned leaf up) in the child process group
        killProcessTree(child, 'SIGKILL');
      }
      resolve({ status: code ?? 1, signal, stdout, stderr });
    });
  });
}

function runNodeAsync(scriptPath, args, opts = {}) {
  return runCommandAsync(process.execPath, [scriptPath, ...args], opts);
}

function parseJsonStrict(raw, label) {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label}: expected JSON stdout, got empty output`);
  }
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`${label}: invalid JSON (${err instanceof Error ? err.message : String(err)}):\n${trimmed.slice(0, 600)}`);
  }
}

function readHttpBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function createMockOpenAiServer(opts = {}) {
  const validApiKey = opts.validApiKey ?? 'sk-e2e-local-valid-key-998877';
  const replyChunks = opts.replyChunks ?? ['Hello ', 'from local ', 'Mock SSE!'];
  const stats = {
    totalRequests: 0,
    modelsHits: 0,
    chatHits: 0,
    goodAuthHits: 0,
    badAuthHits: 0,
    requests: [],
  };

  const server = http.createServer(async (req, res) => {
    stats.totalRequests += 1;
    const urlPath = (req.url ?? '/').split('?')[0];
    const authHeader = String(req.headers.authorization ?? '');
    const bodyText = req.method === 'POST' ? await readHttpBody(req) : '';

    if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
      stats.modelsHits += 1;
      stats.requests.push({ method: 'GET', path: urlPath, status: 200 });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'mock-gpt-5', object: 'model', owned_by: 'leaf-e2e-mock' }],
        }),
      );
      return;
    }

    if (req.method === 'POST' && (urlPath === '/v1/chat/completions' || urlPath === '/chat/completions')) {
      stats.chatHits += 1;
      const expectedAuth = `Bearer ${validApiKey}`;
      if (authHeader !== expectedAuth) {
        stats.badAuthHits += 1;
        stats.requests.push({ method: 'POST', path: urlPath, status: 401 });
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: 'Invalid API key provided (unauthorized)',
              type: 'authentication_error',
              code: 'invalid_api_key',
            },
          }),
        );
        return;
      }

      stats.goodAuthHits += 1;
      let parsedBody = {};
      try {
        parsedBody = JSON.parse(bodyText || '{}');
      } catch {
        parsedBody = {};
      }
      const modelId = typeof parsedBody.model === 'string' && parsedBody.model ? parsedBody.model : 'mock-gpt-5';
      const wantsStream = parsedBody.stream !== false;
      stats.requests.push({ method: 'POST', path: urlPath, status: 200, stream: wantsStream, model: modelId });

      if (!wantsStream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-local-1',
            object: 'chat.completion',
            model: modelId,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: replyChunks.join('') },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 11, total_tokens: 53 },
          }),
        );
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      for (let idx = 0; idx < replyChunks.length; idx += 1) {
        const chunkPayload = {
          id: 'chatcmpl-local-sse-1',
          object: 'chat.completion.chunk',
          model: modelId,
          choices: [
            {
              index: 0,
              delta: idx === 0 ? { role: 'assistant', content: replyChunks[idx] } : { content: replyChunks[idx] },
              finish_reason: null,
            },
          ],
        };
        res.write(`data: ${JSON.stringify(chunkPayload)}\n\n`);
      }
      const finalChunk = {
        id: 'chatcmpl-local-sse-1',
        object: 'chat.completion.chunk',
        model: modelId,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 48, completion_tokens: 12, total_tokens: 60 },
      };
      res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    stats.requests.push({ method: req.method, path: urlPath, status: 404 });
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Not found: ${urlPath}` } }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  return {
    server,
    port,
    baseUrl,
    validApiKey,
    stats,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Loopback-only OpenAI Chat Completions PiAiRuntime adapter for offline E2E SSE verification.
 * Strictly refuses any non-loopback target URL.
 */
function createLoopbackOpenAiSseRuntime() {
  const isLoopback = (rawUrl) => {
    try {
      const u = new URL(rawUrl);
      return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
    } catch {
      return false;
    }
  };

  return {
    normalizeContext: (ctx) => ctx,
    loadApi: async (api) => {
      if (api !== 'openai-completions') {
        throw new Error(`Loopback OpenAI SSE runtime only supports openai-completions, got ${api}`);
      }
      return {
        stream(model, ctx, opts = {}) {
          const base = String(model?.baseUrl || '').replace(/\/+$/, '');
          const endpoint = base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
          let resolveResult;
          const resultPromise = new Promise((r) => {
            resolveResult = r;
          });

          async function* run() {
            const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            if (!isLoopback(endpoint)) {
              resolveResult({
                content: [],
                usage: emptyUsage,
                stopReason: 'error',
                errorMessage: `Loopback OpenAI SSE runtime refuses non-loopback endpoint: ${endpoint}`,
              });
              return;
            }

            const messages = [];
            if (ctx?.systemPrompt) {
              messages.push({ role: 'system', content: String(ctx.systemPrompt) });
            }
            for (const m of ctx?.messages ?? []) {
              if (!m || typeof m !== 'object') continue;
              const text = Array.isArray(m.content)
                ? m.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('')
                : typeof m.content === 'string'
                  ? m.content
                  : '';
              messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: text });
            }

            let res;
            try {
              res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  ...(opts.apiKey ? { authorization: `Bearer ${String(opts.apiKey)}` } : {}),
                  ...(model?.headers ?? {}),
                  ...(opts.headers ?? {}),
                },
                body: JSON.stringify({
                  model: model?.id || 'mock-gpt-5',
                  stream: true,
                  messages,
                }),
                signal: opts.signal,
              });
            } catch (err) {
              resolveResult({
                content: [],
                usage: emptyUsage,
                stopReason: opts.signal?.aborted ? 'aborted' : 'error',
                errorMessage: err instanceof Error ? err.message : String(err),
              });
              return;
            }

            yield { type: 'start' };

            if (!res.ok) {
              const errText = await res.text().catch(() => '');
              resolveResult({
                content: [],
                usage: emptyUsage,
                stopReason: 'error',
                errorMessage: `HTTP ${res.status} ${errText || res.statusText || 'HTTP error'}`,
              });
              return;
            }

            const rawSse = await res.text();
            let textAcc = '';
            const usage = { ...emptyUsage };
            let stopReason = 'stop';

            for (const block of rawSse.split(/\r?\n\r?\n/)) {
              const dataLines = block
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim());
              if (dataLines.length === 0) continue;
              const payloadStr = dataLines.join('\n');
              if (!payloadStr || payloadStr === '[DONE]') continue;
              let frame;
              try {
                frame = JSON.parse(payloadStr);
              } catch {
                continue;
              }
              const deltaContent = frame?.choices?.[0]?.delta?.content;
              if (typeof deltaContent === 'string' && deltaContent.length > 0) {
                textAcc += deltaContent;
                yield { type: 'text_delta', delta: deltaContent };
              }
              if (frame?.usage) {
                if (typeof frame.usage.prompt_tokens === 'number') usage.input = frame.usage.prompt_tokens;
                if (typeof frame.usage.completion_tokens === 'number') usage.output = frame.usage.completion_tokens;
              }
              const finish = frame?.choices?.[0]?.finish_reason;
              if (finish === 'length') stopReason = 'length';
            }

            resolveResult({
              content: textAcc ? [{ type: 'text', text: textAcc }] : [],
              usage,
              stopReason,
            });
          }

          const iter = run();
          return {
            [Symbol.asyncIterator]() {
              return iter;
            },
            result() {
              return resultPromise;
            },
          };
        },
      };
    },
  };
}

export async function createMockProxyServer(opts) {
  const slotId = opts.slotId;
  const rateLimitFamilies = new Set(opts.rateLimitFamilies ?? []);
  const retryAfterSeconds = opts.retryAfterSeconds ?? 120;
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const family = String(req.headers['x-leaf-family'] ?? 'unknown').toLowerCase();
    await readHttpBody(req);
    if (rateLimitFamilies.has(family)) {
      requests.push({ slotId, family, status: 429, ts: Date.now() });
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': String(retryAfterSeconds),
      });
      res.end(
        JSON.stringify({
          error: `HTTP 429 RESOURCE_EXHAUSTED Retry-After: ${retryAfterSeconds}`,
          slotId,
          family,
        }),
      );
      return;
    }

    requests.push({ slotId, family, status: 200, ts: Date.now() });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, slotId, family }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ---------------------------------------------------------------------------
// Probe C1 — Clean $HOME 5-Minute Cold Start
// ---------------------------------------------------------------------------
export async function runProbeC1() {
  const ws = makeIsolatedProbeWorkspace('c1');
  const fakeHome = ws.homeDir;
  const dataDir = path.join(ws.root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const secretKey = 'sk-c1-coldstart-super-secret-424242';
  const mockServer = await createMockOpenAiServer({ validApiKey: secretKey });
  const unusedGatewayPort = await allocateUnusedLoopbackPort();
  const unusedGatewayUrl = `http://127.0.0.1:${unusedGatewayPort}`;
  const cleanEnv = ws.makeCleanEnv();
  const assertions = [];
  let upChild = null;
  let upChildExitPromise = null;

  try {
    // 1. Unconfigured `leaf doctor --json` -> exit 1, ready: false (isolated --gateway-url)
    const docBefore = await runNodeAsync(
      LEAF_BIN_MJS,
      [
        'doctor',
        '--json',
        '--data-dir',
        dataDir,
        '--home',
        fakeHome,
        '--gateway-url',
        unusedGatewayUrl,
        '--skip-local-models',
      ],
      { env: cleanEnv },
    );
    assert.equal(
      docBefore.status,
      1,
      `Unconfigured leaf doctor expected exit 1, got ${docBefore.status}\nSTDERR:\n${docBefore.stderr}`,
    );
    const docBeforeJson = parseJsonStrict(docBefore.stdout, 'C1 unconfigured leaf doctor');
    assert.equal(docBeforeJson.ready, false, 'Unconfigured leaf doctor must report ready=false');
    assert.equal(docBeforeJson.gateway?.url, unusedGatewayUrl, 'doctor must probe isolated --gateway-url');
    assert.equal(docBeforeJson.gateway?.running, false, 'isolated unused --gateway-url must not be running');
    assertions.push(`unconfigured leaf doctor exited 1 with ready=false (isolated gateway ${unusedGatewayUrl})`);

    // 2. Reject plaintext `--api-key` on argv
    const rejectArgv = await runNodeAsync(
      LEAF_BIN_MJS,
      [
        'setup',
        '--runtime',
        'api',
        '--provider',
        'custom',
        '--base-url',
        mockServer.baseUrl,
        '--api-key',
        secretKey,
        '--data-dir',
        dataDir,
        '--home',
        fakeHome,
        '--gateway-url',
        unusedGatewayUrl,
        '--skip-local-models',
        '--json',
      ],
      { env: cleanEnv },
    );
    assert.notEqual(rejectArgv.status, 0, 'Plaintext --api-key must be rejected with non-zero exit');
    assert.match(rejectArgv.stderr, /--api-key/i, 'Rejection stderr must explain --api-key is forbidden');
    assert.equal(rejectArgv.stdout.includes(secretKey), false, 'Rejection stdout must never echo plaintext key');
    assert.equal(rejectArgv.stderr.includes(secretKey), false, 'Rejection stderr must never echo plaintext key');
    assert.equal(
      fs.existsSync(path.join(dataDir, 'provider-keys.json')),
      false,
      'Rejected setup must not create provider-keys.json',
    );
    assertions.push('leaf setup rejected plaintext --api-key without echoing secret or creating provider-keys.json');

    // 3. Configure via `--api-key-stdin`
    const setupRes = await runNodeAsync(
      LEAF_BIN_MJS,
      [
        'setup',
        '--runtime',
        'api',
        '--provider',
        'custom',
        '--model',
        'mock-gpt-5',
        '--base-url',
        mockServer.baseUrl,
        '--api-key-stdin',
        '--data-dir',
        dataDir,
        '--home',
        fakeHome,
        '--gateway-url',
        unusedGatewayUrl,
        '--skip-local-models',
        '--json',
      ],
      { env: cleanEnv, input: `${secretKey}\n` },
    );
    assert.equal(
      setupRes.status,
      0,
      `leaf setup --api-key-stdin expected exit 0, got ${setupRes.status}\nSTDOUT:\n${setupRes.stdout}\nSTDERR:\n${setupRes.stderr}`,
    );
    assert.equal(setupRes.stdout.includes(secretKey), false, 'leaf setup stdout must never echo plaintext key');
    assert.equal(setupRes.stderr.includes(secretKey), false, 'leaf setup stderr must never echo plaintext key');
    const setupJson = parseJsonStrict(setupRes.stdout, 'C1 leaf setup');
    assert.equal(setupJson.ok, true);
    assert.equal(setupJson.configured, true);
    assert.equal(setupJson.provider, 'custom');
    assert.equal(setupJson.baseUrl, mockServer.baseUrl);

    const providerKeysPath = path.join(dataDir, 'provider-keys.json');
    const settingsPath = path.join(dataDir, 'settings.json');
    assert.equal(fs.existsSync(providerKeysPath), true, 'provider-keys.json must exist after setup');
    assert.equal(fs.existsSync(settingsPath), true, 'settings.json must exist after setup');

    if (!IS_WIN) {
      const mode = fs.statSync(providerKeysPath).mode & 0o777;
      assert.equal(mode, 0o600, `provider-keys.json mode must be 0600, got 0${mode.toString(8)}`);
    }
    const settingsRaw = fs.readFileSync(settingsPath, 'utf8');
    assert.equal(settingsRaw.includes(secretKey), false, 'settings.json must contain ZERO plaintext API keys');
    const policyPath = path.join(dataDir, 'policy.json');
    if (fs.existsSync(policyPath)) {
      assert.equal(
        fs.readFileSync(policyPath, 'utf8').includes(secretKey),
        false,
        'policy.json must contain ZERO plaintext API keys',
      );
    }
    assertions.push('leaf setup --api-key-stdin wrote 0600 provider-keys.json with zero plaintext key in settings.json/stdout/stderr');

    // 4. Configured `leaf doctor --json` -> exit 0, ready: true (isolated --gateway-url)
    const docAfter = await runNodeAsync(
      LEAF_BIN_MJS,
      [
        'doctor',
        '--json',
        '--data-dir',
        dataDir,
        '--home',
        fakeHome,
        '--gateway-url',
        unusedGatewayUrl,
        '--skip-local-models',
      ],
      { env: cleanEnv },
    );
    assert.equal(
      docAfter.status,
      0,
      `Configured leaf doctor expected exit 0, got ${docAfter.status}\nSTDOUT:\n${docAfter.stdout}\nSTDERR:\n${docAfter.stderr}`,
    );
    assert.equal(docAfter.stdout.includes(secretKey), false, 'doctor JSON must never leak plaintext key');
    const docAfterJson = parseJsonStrict(docAfter.stdout, 'C1 configured leaf doctor');
    assert.equal(docAfterJson.ready, true, 'Configured leaf doctor must report ready=true');
    assert.equal(docAfterJson.gateway?.url, unusedGatewayUrl);
    assert.equal(docAfterJson.runtimes?.configured?.rootRuntime, 'api');
    assertions.push('configured leaf doctor exited 0 with ready=true');

    // 5. Boot `leaf up --mode local --port 0 --data-dir <dataDir> --json` -> wait for `leaf.ready`
    const bootStartedMs = performance.now();
    upChild = spawn(
      process.execPath,
      [LEAF_BIN_MJS, 'up', '--mode', 'local', '--port', '0', '--data-dir', dataDir, '--json'],
      {
        cwd: REPO_ROOT,
        env: cleanEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    upChildExitPromise = new Promise((resolve) => {
      upChild.once('exit', (code, signal) => resolve({ code, signal }));
    });
    let upStderr = '';
    upChild.stderr.on('data', (chunk) => {
      upStderr += chunk.toString('utf8');
    });

    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        upChild.kill('SIGKILL');
        reject(new Error(`Timed out waiting for leaf.ready\nSTDERR:\n${upStderr}`));
      }, 15_000);
      const rl = readline.createInterface({ input: upChild.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const ev = JSON.parse(trimmed);
          if (ev.event === 'leaf.ready') {
            clearTimeout(timer);
            rl.close();
            resolve(ev);
          }
        } catch {
          // ignore non-json boot line
        }
      });
      upChildExitPromise.then(({ code, signal }) => {
        clearTimeout(timer);
        rl.close();
        reject(new Error(`leaf up exited before leaf.ready (code=${code}, signal=${signal})\nSTDERR:\n${upStderr}`));
      });
    });
    const bootReadyMs = Math.round(performance.now() - bootStartedMs);

    assert.ok(ready.gateway?.url, 'leaf.ready must include gateway.url');
    assert.ok(ready.kernel?.socketPath, 'leaf.ready must include kernel.socketPath');
    assert.ok(ready.kernel?.stateDbPath, 'leaf.ready must include kernel.stateDbPath');

    const healthRes = await fetch(`${ready.gateway.url}/healthz`, { signal: AbortSignal.timeout(3_000) });
    assert.equal(healthRes.ok, true, `/healthz returned HTTP ${healthRes.status}`);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true, '/healthz JSON must report ok=true');
    assertions.push(`leaf up emitted leaf.ready (${bootReadyMs}ms) and /healthz returned 200 ok`);

    // 6. Run `leaf ctx status`, `leaf ctx issue create`, `leaf ctx post`
    const ctxEnv = {
      ...cleanEnv,
      LEAF_DATA_DIR: dataDir,
      LEAF_KERNEL_SOCK: ready.kernel.socketPath,
      LEAF_STATE_DB: ready.kernel.stateDbPath,
      LEAF_TRACES_DIR: ready.kernel.tracesDir,
      LEAF_ACTOR_ID: 'root',
    };

    const statusRes = await runNodeAsync(LEAF_BIN_MJS, ['ctx', 'status', '--json'], { env: ctxEnv });
    assert.equal(
      statusRes.status,
      0,
      `leaf ctx status failed (${statusRes.status}): ${statusRes.stderr}`,
    );
    const statusJson = parseJsonStrict(statusRes.stdout, 'C1 leaf ctx status');
    assert.ok(statusJson && typeof statusJson === 'object', 'leaf ctx status --json must return an object');

    const issueRes = await runNodeAsync(
      LEAF_BIN_MJS,
      ['ctx', 'issue', 'create', '--title', 'C1 cold-start verification issue', '--json'],
      { env: ctxEnv },
    );
    assert.equal(
      issueRes.status,
      0,
      `leaf ctx issue create failed (${issueRes.status}): ${issueRes.stderr}`,
    );
    const issueJson = parseJsonStrict(issueRes.stdout, 'C1 leaf ctx issue create');
    const createdIssueId = issueJson.id ?? issueJson.issue?.id;
    assert.ok(typeof createdIssueId === 'string' && createdIssueId.length > 0, 'leaf ctx issue create must return issue id');

    const postRes = await runNodeAsync(
      LEAF_BIN_MJS,
      ['ctx', 'post', '--to', 'user', '--json', '-m', `C1 cold-start verified (${createdIssueId})`],
      { env: ctxEnv },
    );
    assert.equal(
      postRes.status,
      0,
      `leaf ctx post failed (${postRes.status}): ${postRes.stderr}`,
    );
    parseJsonStrict(postRes.stdout, 'C1 leaf ctx post');
    assertions.push(`leaf ctx status / issue create (${createdIssueId}) / post all succeeded`);

    // 7. Graceful shutdown via SIGTERM -> exit 0
    if (IS_WIN) {
      upChild.stdin.write(`${JSON.stringify({ cmd: 'shutdown', reason: 'e2e_c1' })}\n`);
      upChild.stdin.end();
    } else {
      upChild.kill('SIGTERM');
    }
    let exitTimer = null;
    const exitOutcome = await Promise.race([
      upChildExitPromise,
      new Promise((_, reject) => {
        exitTimer = setTimeout(() => {
          if (upChild && upChild.exitCode === null && upChild.signalCode === null) {
            upChild.kill('SIGKILL');
          }
          reject(new Error('leaf up did not exit gracefully within 5s after SIGTERM'));
        }, 5_000);
      }),
    ]).finally(() => {
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
    });
    assert.equal(
      exitOutcome.code,
      0,
      `leaf up expected exit 0 on SIGTERM, got code=${exitOutcome.code} signal=${exitOutcome.signal}\nSTDERR:\n${upStderr}`,
    );
    upChild = null;
    assertions.push('leaf up exited cleanly with code 0 on SIGTERM');

    return {
      assertions,
      metrics: {
        bootReadyMs,
        unusedGatewayUrl,
        gatewayUrl: ready.gateway.url,
        createdIssueId,
        providerKeysMode: IS_WIN ? 'win32' : '0600',
      },
    };
  } finally {
    if (upChild && upChild.exitCode === null && upChild.signalCode === null) {
      try {
        upChild.kill('SIGKILL');
      } catch {
        // ignore
      }
      if (upChildExitPromise) {
        await waitForChildExit(upChild, upChildExitPromise, 3_000);
      }
    }
    await mockServer.close();
    ws.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Probe C2 — Tarball Pack & Clean Install Smoke (100% offline loopback cache)
// ---------------------------------------------------------------------------
function encodeTarHeader(entryPath, size, mode = 0o644) {
  const buf = Buffer.alloc(512, 0);
  let name = entryPath;
  let prefix = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const slashIdx = name.lastIndexOf('/');
    if (slashIdx > 0) {
      prefix = name.slice(0, slashIdx);
      name = name.slice(slashIdx + 1);
    }
  }
  buf.write(name, 0, 100, 'utf8');
  buf.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  buf.write('0000000\0', 108, 8, 'ascii');
  buf.write('0000000\0', 116, 8, 'ascii');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  buf.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write('0', 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  if (prefix) {
    buf.write(prefix, 345, 155, 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += buf[i];
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return buf;
}

function createTgzFromFiles(files) {
  const chunks = [];
  for (const file of files) {
    const data = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8');
    chunks.push(encodeTarHeader(`package/${file.relPath}`, data.length, file.mode ?? 0o644));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 1 });
}

function createTgzFromDirectory(pkgDir) {
  const files = [];
  const walk = (absDir, relPrefix) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const fullPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        const st = fs.statSync(fullPath);
        files.push({
          relPath,
          content: fs.readFileSync(fullPath),
          mode: st.mode & 0o777,
        });
      }
    }
  };
  walk(pkgDir, '');
  return createTgzFromFiles(files);
}

function resolveLocalNodeModulesRoots() {
  const roots = [REPO_ROOT];
  const gitCommon = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (gitCommon.status === 0 && gitCommon.stdout.trim()) {
    const commonDir = path.resolve(REPO_ROOT, gitCommon.stdout.trim());
    const mainRepoRoot = path.dirname(commonDir);
    if (!roots.includes(mainRepoRoot)) {
      roots.push(mainRepoRoot);
    }
  }
  return roots;
}

function findInstalledPackageDir(pkgName, startDirs) {
  for (const startDir of startDirs) {
    let cur = path.resolve(startDir);
    while (true) {
      const candidate = path.join(cur, 'node_modules', ...pkgName.split('/'));
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        return candidate;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

function collectOfflineRuntimePackages() {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const rootDeps = Object.entries(rootPkg.dependencies ?? {});
  const searchRoots = resolveLocalNodeModulesRoots();
  const byName = new Map();
  const visited = new Set();

  const walkDep = (pkgName, fromDir) => {
    const pkgDir = findInstalledPackageDir(pkgName, [fromDir, ...searchRoots]);
    if (!pkgDir) return false;
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const version = String(pkgJson.version);
    const key = `${pkgJson.name}@${version}`;
    if (visited.has(key)) return true;
    visited.add(key);

    const tgz = createTgzFromDirectory(pkgDir);
    const shasum = crypto.createHash('sha1').update(tgz).digest('hex');
    const integrity = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
    const versionEntry = {
      name: pkgJson.name,
      version,
      ...(pkgJson.dependencies ? { dependencies: pkgJson.dependencies } : {}),
      ...(pkgJson.bin ? { bin: pkgJson.bin } : {}),
      ...(pkgJson.main ? { main: pkgJson.main } : {}),
      ...(pkgJson.exports ? { exports: pkgJson.exports } : {}),
      ...(pkgJson.type ? { type: pkgJson.type } : {}),
      ...(pkgJson.engines ? { engines: pkgJson.engines } : {}),
      tgz,
      shasum,
      integrity,
    };
    if (!byName.has(pkgJson.name)) byName.set(pkgJson.name, new Map());
    byName.get(pkgJson.name).set(version, versionEntry);

    for (const depName of Object.keys(pkgJson.dependencies ?? {})) {
      walkDep(depName, pkgDir);
    }
    return true;
  };

  for (const [depName, depRange] of rootDeps) {
    const found = walkDep(depName, REPO_ROOT);
    if (!found) {
      // Fallback: synthesize a zero-dep stub package matching the declared semver range
      const synthVersion = String(depRange).replace(/^[~^>=<\s]+/, '') || '0.0.0';
      const stubPkg = { name: depName, version: synthVersion, type: 'module', main: 'index.js' };
      const tgz = createTgzFromFiles([
        { relPath: 'package.json', content: JSON.stringify(stubPkg, null, 2) },
        { relPath: 'index.js', content: 'export const defaultRuntimes = {};\n' },
      ]);
      const shasum = crypto.createHash('sha1').update(tgz).digest('hex');
      const integrity = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
      byName.set(
        depName,
        new Map([[synthVersion, { ...stubPkg, tgz, shasum, integrity }]]),
      );
    }
  }

  return { rootDeps: Object.fromEntries(rootDeps), byName };
}

export async function createOfflineLoopbackNpmRegistry() {
  const { rootDeps, byName } = collectOfflineRuntimePackages();
  const tarballs = new Map();
  const stats = { packumentHits: 0, tarballHits: 0 };

  const server = http.createServer((req, res) => {
    const rawUrl = (req.url ?? '/').split('?')[0];
    if (rawUrl.startsWith('/-/tarballs/')) {
      const id = decodeURIComponent(rawUrl.slice('/-/tarballs/'.length));
      const tgz = tarballs.get(id);
      if (!tgz) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'tarball not found' }));
        return;
      }
      stats.tarballHits += 1;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(tgz.length),
      });
      res.end(tgz);
      return;
    }

    const pkgName = decodeURIComponent(rawUrl.replace(/^\/+/, ''));
    const versionsMap = byName.get(pkgName);
    if (!versionsMap) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Not found: ${pkgName}` }));
      return;
    }

    stats.packumentHits += 1;
    const versions = {};
    let latest = '';
    for (const [ver, entry] of versionsMap.entries()) {
      latest = ver;
      const tbKey = `${pkgName.replace('/', '__')}-${ver}.tgz`;
      tarballs.set(tbKey, entry.tgz);
      versions[ver] = {
        name: entry.name,
        version: entry.version,
        ...(entry.dependencies ? { dependencies: entry.dependencies } : {}),
        ...(entry.bin ? { bin: entry.bin } : {}),
        ...(entry.main ? { main: entry.main } : {}),
        ...(entry.exports ? { exports: entry.exports } : {}),
        ...(entry.type ? { type: entry.type } : {}),
        ...(entry.engines ? { engines: entry.engines } : {}),
        dist: {
          shasum: entry.shasum,
          integrity: entry.integrity,
          tarball: `http://127.0.0.1:${port}/-/tarballs/${encodeURIComponent(tbKey)}`,
        },
      };
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        name: pkgName,
        'dist-tags': { latest },
        versions,
      }),
    );
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  let closed = false;

  return {
    url: `http://127.0.0.1:${port}`,
    packageCount: byName.size,
    rootDeps,
    stats,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function makeIsolatedNpmEnv(ws, extra = {}) {
  const env = ws.makeCleanEnv();
  for (const key of Object.keys(env)) {
    if (/^npm_config_/i.test(key)) {
      delete env[key];
    }
  }
  return {
    ...env,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    ...extra,
  };
}

export async function runProbeC2(opts = {}) {
  if (opts.skipPack) {
    return {
      skipped: true,
      reason: 'Skipped via --skip-pack',
      assertions: [],
      metrics: { skipPack: true },
    };
  }

  const ws = makeIsolatedProbeWorkspace('c2');
  const npmCacheDir = path.join(ws.root, 'npm-cache');
  const primeDir = path.join(ws.root, 'prime');
  fs.mkdirSync(npmCacheDir, { recursive: true });
  fs.mkdirSync(primeDir, { recursive: true });

  const localRegistry = await createOfflineLoopbackNpmRegistry();
  const npmBin = IS_WIN ? 'npm.cmd' : 'npm';

  try {
    // 1. Prime isolated npm_config_cache strictly from local loopback registry (zero external network)
    if (Object.keys(localRegistry.rootDeps).length > 0) {
      fs.writeFileSync(
        path.join(primeDir, 'package.json'),
        JSON.stringify({ name: 'leaf-c2-cache-prime', private: true, dependencies: localRegistry.rootDeps }, null, 2),
        'utf8',
      );
      const primeEnv = makeIsolatedNpmEnv(ws, {
        npm_config_cache: npmCacheDir,
        npm_config_registry: localRegistry.url,
        npm_config_offline: 'false',
      });
      const primeRes = await runCommandAsync(
        npmBin,
        ['install', '--omit=optional', '--ignore-scripts', '--no-audit', '--no-fund'],
        {
          cwd: primeDir,
          env: primeEnv,
          timeoutMs: 120_000,
          killProcessGroup: true,
        },
      );
      assert.equal(
        primeRes.status,
        0,
        `C2 loopback npm cache prime failed (exit ${primeRes.status}):\nSTDOUT:\n${primeRes.stdout}\nSTDERR:\n${primeRes.stderr}`,
      );
    }

    // 2. Shut down loopback registry BEFORE smoke-pack-install so the install phase is 100% network-disabled
    const primedPackuments = localRegistry.stats.packumentHits;
    const primedTarballs = localRegistry.stats.tarballHits;
    await localRegistry.close();

    // 3. Execute scripts/smoke-pack-install.mjs strictly offline (`npm_config_offline=true`) in isolated HOME/TMPDIR/cache
    const offlineEnv = makeIsolatedNpmEnv(ws, {
      npm_config_cache: npmCacheDir,
      npm_config_registry: localRegistry.url,
      npm_config_offline: 'true',
    });
    const args = opts.ignoreScripts ? ['--ignore-scripts'] : [];
    const res = await runNodeAsync(SMOKE_PACK_MJS, args, {
      cwd: REPO_ROOT,
      env: offlineEnv,
      timeoutMs: 180_000,
      killProcessGroup: true,
    });
    assert.equal(
      res.status,
      0,
      `scripts/smoke-pack-install.mjs failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
    assert.match(res.stdout, /smoke-pack-install PASS:/, 'smoke-pack-install must print PASS summary');
    const passLine = res.stdout.split(/\r?\n/).find((l) => l.includes('smoke-pack-install PASS:')) ?? '';

    return {
      assertions: [
        `primed isolated npm cache from loopback registry (${localRegistry.packageCount} local packages, 0 external network)`,
        'scripts/smoke-pack-install.mjs passed with npm_config_offline=true and closed loopback registry (0 network requests)',
      ],
      metrics: {
        ignoreScripts: Boolean(opts.ignoreScripts),
        offline: true,
        localPackageCount: localRegistry.packageCount,
        primedPackuments,
        primedTarballs,
        summaryLine: passLine.trim(),
      },
    };
  } finally {
    await localRegistry.close();
    ws.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Probe D2 — Missing @earendil-works/pi-ai Guard + Local Mock SSE + 401 auth_required
// ---------------------------------------------------------------------------
export async function runProbeD2() {
  const ws = makeIsolatedProbeWorkspace('d2');
  const tmpDir = ws.root;
  const emptyCwd = path.join(tmpDir, 'empty-cwd');
  fs.mkdirSync(emptyCwd, { recursive: true });
  const goodKey = 'sk-d2-local-sse-good-key';
  const badKey = 'sk-d2-local-sse-bad-key';
  const mockServer = await createMockOpenAiServer({
    validApiKey: goodKey,
    replyChunks: ['D2 ', 'local SSE ', 'stream OK!'],
  });
  const assertions = [];

  let kdb = null;
  let server = null;
  let kClient = null;
  try {
    // Part 1: Deterministic missing `@earendil-works/pi-ai` guard via isolated Node child + module.registerHooks
    // Guarantees real ERR_MODULE_NOT_FOUND execution even on hosts where optional @earendil-works/pi-ai is installed.
    const runnerIndexUrl = pathToFileURL(path.join(REPO_ROOT, 'packages', 'runner', 'src', 'index.ts')).href;
    const childProbeScript = path.join(tmpDir, 'd2-missing-piai-child.mjs');
    fs.writeFileSync(
      childProbeScript,
      [
        'import assert from "node:assert/strict";',
        'import { registerHooks } from "node:module";',
        'import path from "node:path";',
        '',
        'registerHooks({',
        '  resolve(specifier, context, nextResolve) {',
        '    if (specifier === "@earendil-works/pi-ai" || specifier.startsWith("@earendil-works/pi-ai/")) {',
        '      const err = new Error(`Cannot find package \'${specifier}\'`);',
        '      err.code = "ERR_MODULE_NOT_FOUND";',
        '      throw err;',
        '    }',
        '    return nextResolve(specifier, context);',
        '  },',
        '});',
        '',
        `const runner = await import(${JSON.stringify(runnerIndexUrl)});`,
        'const {',
        '  ApiHarnessDriver,',
        '  classifyError,',
        '  createApiHarnessSession,',
        '  createModelProvider,',
        '  probePiAiAvailable,',
        '  resetPiAiLoaderCacheForTest,',
        '  resolvePiAiEntrypoint,',
        '} = runner;',
        '',
        `const emptyCwd = ${JSON.stringify(emptyCwd)};`,
        `const goodKey = ${JSON.stringify(goodKey)};`,
        `const mockBaseUrl = ${JSON.stringify(mockServer.baseUrl)};`,
        'const invalidPiAiPath = path.join(emptyCwd, "nonexistent-pi-ai-entry");',
        '',
        'resetPiAiLoaderCacheForTest();',
        'assert.equal(resolvePiAiEntrypoint({}, emptyCwd), null, "resolvePiAiEntrypoint({}, emptyCwd) must return null");',
        'assert.equal(probePiAiAvailable({}, emptyCwd), false, "probePiAiAvailable({}, emptyCwd) must return false");',
        'assert.equal(resolvePiAiEntrypoint({ LEAF_PI_AI_PATH: invalidPiAiPath }, emptyCwd), null, "invalid LEAF_PI_AI_PATH must return null");',
        'assert.equal(probePiAiAvailable({ LEAF_PI_AI_PATH: invalidPiAiPath }, emptyCwd), false, "invalid LEAF_PI_AI_PATH must probe false");',
        '',
        '// Startup probe must succeed without crashing',
        'const probeDriver = new ApiHarnessDriver({',
        '  defaultEnv: {',
        '    LEAF_CUSTOM_GATEWAY_API_KEY: goodKey,',
        '    LEAF_CUSTOM_GATEWAY_BASE_URL: mockBaseUrl,',
        '    LEAF_CUSTOM_GATEWAY_API_MODE: "chat",',
        '  },',
        '});',
        'const installInfo = await probeDriver.probe();',
        'assert.equal(installInfo.available, true, "ApiHarnessDriver.probe() must succeed without crashing startup");',
        '',
        'let missingRetryCount = 0;',
        'const verifyMissingProvider = async (envObj, label) => {',
        '  resetPiAiLoaderCacheForTest();',
        '  const provider = createModelProvider({',
        '    kind: "custom",',
        '    apiKey: goodKey,',
        '    baseUrl: mockBaseUrl,',
        '    apiMode: "chat",',
        '    env: envObj,',
        '    retry: { maxRetries: 3, baseDelayMs: 5, onRetry: () => { missingRetryCount += 1; } },',
        '  });',
        '  let caughtErr = null;',
        '  try {',
        '    await provider.generate({ model: "mock-gpt-5", system: "test", messages: [{ role: "user", content: "hello" }], tools: [] });',
        '  } catch (err) {',
        '    caughtErr = err;',
        '  }',
        '  assert.ok(caughtErr instanceof Error, `${label}: must reject cleanly with an Error`);',
        '  assert.match(caughtErr.message, /@earendil-works\\/pi-ai/i, `${label}: error must name @earendil-works/pi-ai`);',
        '  assert.match(caughtErr.message, /LEAF_PI_AI_PATH/i, `${label}: error must guide install or LEAF_PI_AI_PATH`);',
        '  const classified = classifyError(caughtErr, "custom");',
        '  assert.equal(classified.retryable, false, `${label}: missing optional package must NOT be retryable`);',
        '  assert.equal(classified.rule, "never");',
        '  assert.equal(missingRetryCount, 0, `${label}: must trigger ZERO retries`);',
        '  return caughtErr.message;',
        '};',
        '',
        'const missingErrMsg = await verifyMissingProvider({}, "missing-pkg");',
        'const invalidPathErrMsg = await verifyMissingProvider({ LEAF_PI_AI_PATH: invalidPiAiPath }, "invalid-path");',
        '',
        '// Verify ApiHarnessSession degrades cleanly (turn_ended outcome=failed, retryable=false, 0 retries)',
        'resetPiAiLoaderCacheForTest();',
        'const session = await createApiHarnessSession(',
        '  { cwd: emptyCwd, model: "api:custom/mock-gpt-5" },',
        '  {',
        '    defaultEnv: {',
        '      LEAF_CUSTOM_GATEWAY_API_KEY: goodKey,',
        '      LEAF_CUSTOM_GATEWAY_BASE_URL: mockBaseUrl,',
        '      LEAF_CUSTOM_GATEWAY_API_MODE: "chat",',
        '    },',
        '    retry: { maxRetries: 2, baseDelayMs: 5, onRetry: () => { missingRetryCount += 1; } },',
        '  },',
        ');',
        'const events = [];',
        'const unsub = session.events((ev) => events.push(ev));',
        'await session.prompt({ inputId: "d2-missing-1", text: "hello" });',
        'const deadline = Date.now() + 5000;',
        'while (Date.now() < deadline && !events.some((e) => e.type === "turn_ended")) {',
        '  await new Promise((r) => setTimeout(r, 10));',
        '}',
        'unsub();',
        'await session.dispose();',
        'const turnEnded = events.find((e) => e.type === "turn_ended");',
        'assert.equal(turnEnded?.outcome, "failed");',
        'assert.equal(turnEnded?.failure?.retryable, false);',
        'assert.match(String(turnEnded?.failure?.message ?? ""), /@earendil-works\\/pi-ai/i);',
        'assert.equal(missingRetryCount, 0, "ApiHarnessSession missing pi-ai must trigger ZERO retries");',
        '',
        'process.stdout.write(JSON.stringify({ ok: true, missingRetryCount, missingErrMsg, invalidPathErrMsg }) + "\\n");',
      ].join('\n'),
      'utf8',
    );

    const missingChildRes = await runNodeAsync(childProbeScript, [], {
      cwd: emptyCwd,
      env: ws.makeCleanEnv(),
      timeoutMs: 30_000,
      killProcessGroup: true,
    });
    assert.equal(
      missingChildRes.status,
      0,
      `D2 missing @earendil-works/pi-ai isolated child failed (exit ${missingChildRes.status}):\nSTDOUT:\n${missingChildRes.stdout}\nSTDERR:\n${missingChildRes.stderr}`,
    );
    const missingChildJson = parseJsonStrict(missingChildRes.stdout, 'D2 missing pi-ai child');
    assert.equal(missingChildJson.ok, true);
    assert.equal(missingChildJson.missingRetryCount, 0);
    assert.equal(mockServer.stats.totalRequests, 0, 'Missing pi-ai guard must fail before making any HTTP requests');
    assertions.push(
      'isolated loader-hook child deterministically verified missing @earendil-works/pi-ai + invalid LEAF_PI_AI_PATH (no crash, clear error, 0 retries, 0 HTTP requests)',
    );

    // Part 2: Local Mock OpenAI SSE happy path (real HTTP SSE chunk streaming)
    const loopbackRuntime = createLoopbackOpenAiSseRuntime();
    let sseRetryCount = 0;
    const goodSession = await createApiHarnessSession(
      { cwd: emptyCwd, model: 'api:custom/mock-gpt-5' },
      {
        defaultEnv: ws.makeCleanEnv({
          LEAF_CUSTOM_GATEWAY_API_KEY: goodKey,
          LEAF_CUSTOM_GATEWAY_BASE_URL: mockServer.baseUrl,
          LEAF_CUSTOM_GATEWAY_API_MODE: 'chat',
        }),
        piAiRuntime: loopbackRuntime,
        retry: {
          maxRetries: 3,
          baseDelayMs: 5,
          onRetry: () => {
            sseRetryCount += 1;
          },
        },
      },
    );
    const goodEvents = [];
    const unsubGood = goodSession.events((ev) => goodEvents.push(ev));
    await goodSession.prompt({ inputId: 'd2-sse-ok', text: 'stream test' });
    await waitForCondition(
      () => goodEvents.some((e) => e.type === 'turn_ended'),
      5_000,
      'ApiHarnessSession SSE ok turn_ended',
    );
    unsubGood();
    await goodSession.dispose();

    const textDeltas = goodEvents.filter((e) => e.type === 'text_delta').map((e) => e.text);
    const goodTurnEnd = goodEvents.find((e) => e.type === 'turn_ended');
    assert.equal(goodTurnEnd?.outcome, 'completed');
    assert.equal(goodTurnEnd?.finalText, 'D2 local SSE stream OK!');
    assert.equal(textDeltas.length, 3, `Expected 3 streamed SSE text_delta chunks, got ${textDeltas.length}`);
    assert.equal(mockServer.stats.goodAuthHits, 1);
    assert.equal(sseRetryCount, 0);
    assertions.push(`local Mock OpenAI SSE streamed ${textDeltas.length} chunks to completion (0 retries)`);

    // Part 3: Bad Key HTTP 401 -> immediate auth failure with ZERO retries (ApiHarnessSession + full Kernel runTurnLoop state.db verification)
    let badRetryCount = 0;
    const badSession = await createApiHarnessSession(
      { cwd: emptyCwd, model: 'api:custom/mock-gpt-5' },
      {
        defaultEnv: ws.makeCleanEnv({
          LEAF_CUSTOM_GATEWAY_API_KEY: badKey,
          LEAF_CUSTOM_GATEWAY_BASE_URL: mockServer.baseUrl,
          LEAF_CUSTOM_GATEWAY_API_MODE: 'chat',
        }),
        piAiRuntime: loopbackRuntime,
        retry: {
          maxRetries: 3,
          baseDelayMs: 5,
          onRetry: () => {
            badRetryCount += 1;
          },
        },
      },
    );
    const badEvents = [];
    const unsubBad = badSession.events((ev) => badEvents.push(ev));
    await badSession.prompt({ inputId: 'd2-sse-401', text: 'bad key test' });
    await waitForCondition(
      () => badEvents.some((e) => e.type === 'turn_ended'),
      5_000,
      'ApiHarnessSession SSE 401 turn_ended',
    );
    unsubBad();
    await badSession.dispose();

    const badTurnEnd = badEvents.find((e) => e.type === 'turn_ended');
    assert.equal(badTurnEnd?.outcome, 'failed');
    assert.equal(badTurnEnd?.failure?.kind, 'auth', 'HTTP 401 must classify as failure.kind=auth');
    assert.equal(badTurnEnd?.failure?.retryable, false, 'HTTP 401 must be non-retryable');
    assert.equal(badRetryCount, 0, 'HTTP 401 must trigger ZERO retries in withRetry');
    assert.equal(mockServer.stats.badAuthHits, 1, 'Mock SSE server must see strictly 1 request for bad key (no spin)');

    // Full-stack Kernel + runTurnLoop API path with bad key HTTP 401 -> persisted auth outcome in state.db & 0 retries
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const policyFilePath = path.join(tmpDir, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'api' }), 'utf8');

    const badEnv = ws.makeCleanEnv({
      LEAF_CUSTOM_GATEWAY_API_KEY: badKey,
      LEAF_CUSTOM_GATEWAY_BASE_URL: mockServer.baseUrl,
      LEAF_CUSTOM_GATEWAY_API_MODE: 'chat',
    });

    kdb = openKernelDb(dbPath);
    server = new KernelServer(kdb, {
      socketPath: sockPath,
      tracesDir,
      dataDir: tmpDir,
      policyFilePath,
      env: badEnv,
      execdSockPath: null,
    });
    await server.start();
    kClient = new KernelClient(sockPath);
    await kClient.connect();
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'root-actor', kind: 'root', name: 'coordinator', status: 'idle', model: 'api:custom/mock-gpt-5', workDir: tmpDir },
    });
    const { inboxSeq } = await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'input', payload: { text: 'trigger 401' } },
    });

    const badProvider = createModelProvider({
      kind: 'custom',
      apiKey: badKey,
      baseUrl: mockServer.baseUrl,
      apiMode: 'chat',
      piAiRuntime: loopbackRuntime,
      env: badEnv,
      retry: {
        maxRetries: 3,
        baseDelayMs: 5,
        onRetry: () => {
          badRetryCount += 1;
        },
      },
    });

    const badHitsBeforeTurn = mockServer.stats.badAuthHits;
    const turnRes = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'root-actor',
      sessionId: 'd2-401-turn',
      settingsPath,
      policyFilePath,
      env: badEnv,
      provider: badProvider,
    });
    assert.equal(turnRes.status, 'failed');
    assert.match(String(turnRes.reason ?? ''), /auth_error|auth_required|401/i, `Expected auth failure reason, got ${turnRes.reason}`);
    // A rejected root credential ends the input on its first attempt. The
    // attempt number counts the initial call, not a scheduled retry.
    assert.equal(turnRes.retryAttempt, 1);
    assert.equal(turnRes.retryExhausted, true);
    assert.equal(turnRes.retryAfterMs, undefined);
    assert.deepEqual(turnRes.drainedInboxSeqs, [inboxSeq]);
    assert.equal(badRetryCount, 0, 'runTurnLoop 401 must trigger ZERO provider retries');
    assert.equal(
      mockServer.stats.badAuthHits - badHitsBeforeTurn,
      1,
      'runTurnLoop 401 must hit server strictly once (zero spin)',
    );

    // Directly inspect state.db `release_turn_outcomes` & `messages_meta` written by `runTurnLoop`
    const outcomeRow = kdb.raw
      .prepare(
        `SELECT actor_id, outcome_class, failure_kind, reply_excerpt
         FROM release_turn_outcomes
         WHERE actor_id = 'root-actor'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get();
    assert.ok(outcomeRow, 'runTurnLoop must persist a release_turn_outcomes row in state.db');
    assert.equal(
      outcomeRow.outcome_class,
      'upstream_fault',
      `Expected persisted outcome_class=upstream_fault, got ${outcomeRow.outcome_class}`,
    );
    assert.equal(
      outcomeRow.failure_kind,
      'auth',
      `Expected persisted failure_kind=auth, got ${outcomeRow.failure_kind}`,
    );

    const msgRows = kdb.raw
      .prepare(`SELECT id, role, kind, meta FROM messages_meta WHERE actor_id = 'root-actor'`)
      .all();
    for (const row of msgRows) {
      const parsedMeta = row.meta ? JSON.parse(String(row.meta)) : null;
      assert.equal(
        parsedMeta?.turnRetry,
        undefined,
        `messages_meta row ${row.id} must NOT record turnRetry on HTTP 401`,
      );
    }
    assertions.push(
      `bad key HTTP 401 persisted release_turn_outcomes(outcome_class=${outcomeRow.outcome_class}, failure_kind=${outcomeRow.failure_kind}) in state.db with 0 turnRetry rows and 0 retries (1 HTTP hit)`,
    );

    return {
      assertions,
      metrics: {
        missingRetryCount: missingChildJson.missingRetryCount,
        sseChunks: textDeltas.length,
        goodAuthHits: mockServer.stats.goodAuthHits,
        badAuthHits: mockServer.stats.badAuthHits,
        persistedOutcomeClass: outcomeRow.outcome_class,
        persistedFailureKind: outcomeRow.failure_kind,
        turn401Reason: turnRes.reason,
      },
    };
  } finally {
    if (kClient) await kClient.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (kdb) kdb.close();
    await mockServer.close();
    ws.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Probe D3 — 429 Single-Family Cooldown Isolation Full-Stack Chaos
// ---------------------------------------------------------------------------
export async function runProbeD3() {
  const ws = makeIsolatedProbeWorkspace('d3');
  const tmpDir = ws.root;
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const d3Env = ws.makeCleanEnv({ LEAF_HOME: ws.homeDir });

  const proxy1 = await createMockProxyServer({
    slotId: 'agy-01',
    rateLimitFamilies: ['claude'],
    retryAfterSeconds: 120,
  });
  const proxy2 = await createMockProxyServer({
    slotId: 'agy-02',
    rateLimitFamilies: [],
    retryAfterSeconds: 120,
  });

  const seed1 = path.join(tmpDir, 'seed-agy-01');
  const seed2 = path.join(tmpDir, 'seed-agy-02');
  fs.mkdirSync(path.join(seed1, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(seed2, '.gemini'), { recursive: true });
  fs.writeFileSync(path.join(seed1, '.gemini', 'settings.json'), JSON.stringify({ runtime: 'agy-01' }));
  fs.writeFileSync(path.join(seed2, '.gemini', 'settings.json'), JSON.stringify({ runtime: 'agy-02' }));

  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    dataDir: tmpDir,
    policyFilePath: path.join(tmpDir, 'policy.json'),
    env: d3Env,
    logStream: process.stderr,
    execdSockPath: null,
    groupCommitMs: 1,
    idleSweepIntervalMs: 0,
  });
  const kClient = new KernelClient(sockPath);
  const client = new BoundaryClient(sockPath);
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  const assertions = [];

  try {
    await server.start();
    await kClient.connect();
    await client.connect();

    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'root-actor', kind: 'root', name: 'coordinator', status: 'idle', model: 'agy/gemini-2.5-pro', workDir: tmpDir },
    });
    await kClient.request({
      op: 'issue.create',
      issue: { id: 'I127', num: 127, title: 'D3 family cooldown chaos', status: 'doing', projectId: 'root-actor' },
    });
    await kClient.request({
      op: 'actor.upsert',
      actor: {
        id: 'del-sim-claude-1',
        kind: 'worker',
        name: 'ClaudeWorker',
        parentId: 'root-actor',
        status: 'idle',
        model: 'delegate:agy/claude-sonnet-4',
        workDir: tmpDir,
        issueId: 'I127',
      },
    });
    await kClient.request({
      op: 'actor.upsert',
      actor: {
        id: 'del-sim-gpt-1',
        kind: 'worker',
        name: 'GptWorker',
        parentId: 'root-actor',
        status: 'idle',
        model: 'delegate:agy/gpt-5.4',
        workDir: tmpDir,
        issueId: 'I127',
      },
    });

    const registry = new RuntimeRegistry({
      profiles: [
        {
          id: 'agy-01',
          agentType: 'agy',
          enabled: true,
          seedHomeDir: seed1,
          upstreamProxyUrl: proxy1.url,
          maxConcurrency: 4,
          weight: 1,
        },
        {
          id: 'agy-02',
          agentType: 'agy',
          enabled: true,
          seedHomeDir: seed2,
          upstreamProxyUrl: proxy2.url,
          maxConcurrency: 4,
          weight: 1,
        },
      ],
      policy: new DefaultFirstEnabledPolicy(),
      dataDir: tmpDir,
      env: d3Env,
    });

    const callProxyForFamily = async (proxyUrl, family) => {
      const resp = await fetch(`${proxyUrl}/probe`, {
        method: 'POST',
        headers: { 'x-leaf-family': family },
        body: JSON.stringify({ family }),
        signal: AbortSignal.timeout(3_000),
      });
      const text = await resp.text();
      return {
        status: resp.status,
        retryAfter: resp.headers.get('retry-after'),
        text,
      };
    };

    // 1. Claude turn on agy-01 hits local Mock Proxy -> HTTP 429 Retry-After: 120
    await kClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'del-sim-claude-1',
        senderId: 'root-actor',
        kind: 'delegate',
        refId: 'I127',
        payload: { goal: 'claude task 1' },
      },
    });
    const claudeSeenRuntimes = [];
    const acqC1 = await client.acquireTurn('del-sim-claude-1', 'd3-claude-1');
    assert.ok(acqC1.ok, JSON.stringify(acqC1));
    const resC1 = await runDelegateTurn({
      actor: store.actors.get('del-sim-claude-1'),
      peekedInbox: store.inbox.peek('del-sim-claude-1'),
      store,
      client,
      tracesDir,
      sessionId: 'd3-s-claude-1',
      turnId: 'd3-claude-1',
      leaseEpoch: acqC1.leaseEpoch,
      reserveCents: 10,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      runtimeRegistry: registry,
      delegateExecutor: {
        async runDelegate(req) {
          claudeSeenRuntimes.push(req.runtimeId ?? '');
          const proxyUrl = req.upstreamProxyUrl ?? req.runtimeEnv?.HTTPS_PROXY;
          assert.ok(proxyUrl, 'DelegateExecutionRequest must include upstreamProxyUrl');
          const proxyRes = await callProxyForFamily(proxyUrl, 'claude');
          if (proxyRes.status === 429) {
            return {
              exitCode: 1,
              text: '',
              stderr: `HTTP 429 RESOURCE_EXHAUSTED Retry-After: ${proxyRes.retryAfter ?? '120'}`,
            };
          }
          return { exitCode: 0, text: `claude-ok:${req.runtimeId}`, stderr: '' };
        },
      },
      env: d3Env,
    });
    await client.releaseTurn('del-sim-claude-1', 'd3-claude-1', acqC1.leaseEpoch);
    assert.equal(resC1.status, 'failed');
    assert.equal(resC1.reason, 'delegate_rate_limited_429:agy');
    assert.equal(resC1.quarantinedAtCommit, true);
    assert.ok(resC1.retryAfterMs > 0 && resC1.retryAfterMs < 5_000, 'healthy alternate slot must allow prompt failover');
    assert.deepEqual(resC1.drainedInboxSeqs, []);
    assert.deepEqual(claudeSeenRuntimes, ['agy-01']);

    const snapClaudeAfter429 = registry.observeSnapshots('agy', Date.now(), 'claude');
    assert.equal(snapClaudeAfter429.find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
    assert.equal(snapClaudeAfter429.find((s) => s.profile.id === 'agy-02')?.state, 'active');
    assertions.push('agy-01 claude family entered 120s cooldown after Mock Proxy 429 Retry-After: 120');

    // 2. Immediately run same-slot `gemini` on `agy-01` -> 0-delay pass!
    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'user', payload: { text: 'gemini ping' } },
    });
    const geminiStart = performance.now();
    const geminiSlots = [];
    const acqGem = await client.acquireTurn('root-actor', 'd3-gemini-1');
    assert.ok(acqGem.ok, JSON.stringify(acqGem));
    const resGem = await runAgyCliTurn({
      actor: store.actors.get('root-actor'),
      peekedInbox: store.inbox.peek('root-actor'),
      store,
      client,
      tracesDir,
      sessionId: 'd3-s-gemini-1',
      turnId: 'd3-gemini-1',
      leaseEpoch: acqGem.leaseEpoch,
      reserveCents: 10,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      live: new LiveEventPublisher(client, 'root-actor', 'd3-gemini-1'),
      runtimeMode: 'agy-cli',
      runtimeRegistry: registry,
      executor: async (req) => {
        geminiSlots.push(req.env.HTTPS_PROXY);
        const proxyRes = await callProxyForFamily(req.env.HTTPS_PROXY, 'gemini');
        assert.equal(proxyRes.status, 200);
        req.onEvent({ type: 'session', sessionId: 'sess-d3-gemini' });
        req.onEvent({ type: 'result', text: 'gemini-ok-on-agy-01', sessionId: 'sess-d3-gemini' });
        return { exitCode: 0, stderr: '', durationMs: 2 };
      },
      env: d3Env,
    });
    const geminiLatencyMs = Math.round(performance.now() - geminiStart);
    await client.releaseTurn('root-actor', 'd3-gemini-1', acqGem.leaseEpoch);
    assert.equal(resGem.status, 'completed');
    assert.deepEqual(geminiSlots, [proxy1.url], 'gemini must pass through agy-01 with zero delay');
    assert.ok(geminiLatencyMs < 5_000, `gemini latency unexpectedly high (${geminiLatencyMs}ms)`);
    assertions.push(`same-slot gemini passed on agy-01 with 0 cooldown delay (${geminiLatencyMs}ms)`);

    // 3. Immediately run same-slot `gpt` on `agy-01` -> 0-delay pass!
    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'del-sim-gpt-1', senderId: 'root-actor', kind: 'delegate', refId: 'I127', payload: { goal: 'gpt task' } },
    });
    const gptStart = performance.now();
    const gptSlots = [];
    const acqGpt = await client.acquireTurn('del-sim-gpt-1', 'd3-gpt-1');
    assert.ok(acqGpt.ok, JSON.stringify(acqGpt));
    const resGpt = await runDelegateTurn({
      actor: store.actors.get('del-sim-gpt-1'),
      peekedInbox: store.inbox.peek('del-sim-gpt-1'),
      store,
      client,
      tracesDir,
      sessionId: 'd3-s-gpt-1',
      turnId: 'd3-gpt-1',
      leaseEpoch: acqGpt.leaseEpoch,
      reserveCents: 10,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      runtimeRegistry: registry,
      delegateExecutor: {
        async runDelegate(req) {
          const proxyUrl = req.upstreamProxyUrl ?? req.runtimeEnv?.HTTPS_PROXY;
          assert.ok(proxyUrl, 'GPT delegate request must include upstreamProxyUrl');
          gptSlots.push({ runtimeId: req.runtimeId, proxy: proxyUrl });
          const proxyRes = await callProxyForFamily(proxyUrl, 'gpt');
          assert.equal(proxyRes.status, 200);
          return { exitCode: 0, text: `gpt-ok:${req.runtimeId}`, stderr: '' };
        },
      },
      env: d3Env,
    });
    const gptLatencyMs = Math.round(performance.now() - gptStart);
    await client.releaseTurn('del-sim-gpt-1', 'd3-gpt-1', acqGpt.leaseEpoch);
    assert.equal(resGpt.status, 'completed');
    assert.equal(gptSlots[0]?.runtimeId, 'agy-01', 'gpt must pass through agy-01 with zero delay');
    assert.equal(gptSlots[0]?.proxy, proxy1.url);
    assert.ok(gptLatencyMs < 5_000, `gpt latency unexpectedly high (${gptLatencyMs}ms)`);
    assertions.push(`same-slot gpt passed on agy-01 with 0 cooldown delay (${gptLatencyMs}ms)`);

    // 4. Next `claude` turn automatically fails over to `agy-02` (same-family failover!)
    const claudeFailoverStart = performance.now();
    let acqC2 = await client.acquireTurn('del-sim-claude-1', 'd3-claude-2');
    // The kernel briefly quarantines this actor even with a healthy standby.
    // Respect its remaining delay without waiting out the 120s slot cooldown.
    if (!acqC2.ok && acqC2.reason === 'actor_quarantined') {
      assert.equal(acqC2.quarantineReason, resC1.reason);
      assert.ok(acqC2.retryAfterMs > 0 && acqC2.retryAfterMs <= resC1.retryAfterMs);
      const resumeAt = Date.now() + acqC2.retryAfterMs;
      await waitForCondition(() => Date.now() >= resumeAt, 5_000, 'Claude actor backoff');
      acqC2 = await client.acquireTurn('del-sim-claude-1', 'd3-claude-2');
    }
    assert.ok(acqC2.ok, JSON.stringify(acqC2));
    const resC2 = await runDelegateTurn({
      actor: store.actors.get('del-sim-claude-1'),
      peekedInbox: store.inbox.peek('del-sim-claude-1'),
      store,
      client,
      tracesDir,
      sessionId: 'd3-s-claude-2',
      turnId: 'd3-claude-2',
      leaseEpoch: acqC2.leaseEpoch,
      reserveCents: 10,
      committedSeq: 0,
      sealedCalls: 0,
      readTraceBodies: {},
      turnAbort: new AbortController(),
      getInterrupted: () => ({ interrupted: false }),
      runtimeRegistry: registry,
      delegateExecutor: {
        async runDelegate(req) {
          claudeSeenRuntimes.push(req.runtimeId ?? '');
          const proxyUrl = req.upstreamProxyUrl ?? req.runtimeEnv?.HTTPS_PROXY;
          assert.ok(proxyUrl, 'Claude failover delegate request must include upstreamProxyUrl');
          const proxyRes = await callProxyForFamily(proxyUrl, 'claude');
          assert.equal(proxyRes.status, 200);
          return { exitCode: 0, text: `claude-failover-ok:${req.runtimeId}`, stderr: '' };
        },
      },
      env: d3Env,
    });
    const claudeFailoverMs = Math.round(performance.now() - claudeFailoverStart);
    await client.releaseTurn('del-sim-claude-1', 'd3-claude-2', acqC2.leaseEpoch);
    assert.equal(resC2.status, 'completed');
    assert.deepEqual(resC2.drainedInboxSeqs, acqC1.claimedInboxSeqs);
    assert.deepEqual(claudeSeenRuntimes, ['agy-01', 'agy-02'], 'claude must automatically fail over to agy-02');
    assertions.push(`claude family automatically failed over to agy-02 and completed (${claudeFailoverMs}ms)`);

    // 5. Verify agy-01 claude cooldown was NOT wiped by gemini/gpt successes
    const finalClaudeSnaps = registry.observeSnapshots('agy', Date.now(), 'claude');
    const finalGeminiSnaps = registry.observeSnapshots('agy', Date.now(), 'gemini');
    const finalGptSnaps = registry.observeSnapshots('agy', Date.now(), 'gpt');
    assert.equal(finalClaudeSnaps.find((s) => s.profile.id === 'agy-01')?.state, 'cooldown');
    assert.equal(finalClaudeSnaps.find((s) => s.profile.id === 'agy-02')?.state, 'active');
    assert.equal(finalGeminiSnaps.find((s) => s.profile.id === 'agy-01')?.state, 'active');
    assert.equal(finalGptSnaps.find((s) => s.profile.id === 'agy-01')?.state, 'active');
    assert.deepEqual(
      proxy1.requests.map((r) => `${r.family}:${r.status}`),
      ['claude:429', 'gemini:200', 'gpt:200'],
    );
    assert.deepEqual(
      proxy2.requests.map((r) => `${r.family}:${r.status}`),
      ['claude:200'],
    );
    assertions.push('agy-01 claude cooldown stayed isolated while gemini/gpt remained active and proxy traffic matched expectations');

    return {
      assertions,
      metrics: {
        geminiLatencyMs,
        gptLatencyMs,
        claudeFailoverMs,
        proxy1Requests: proxy1.requests.map((r) => `${r.family}:${r.status}`),
        proxy2Requests: proxy2.requests.map((r) => `${r.family}:${r.status}`),
      },
    };
  } finally {
    store.close();
    await client.close().catch(() => {});
    await kClient.close().catch(() => {});
    await server.close().catch(() => {});
    kdb.close();
    await proxy1.close();
    await proxy2.close();
    ws.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Probe D4 — Cross-Runner <world> Snapshot Deduplication
// ---------------------------------------------------------------------------
export async function runProbeD4() {
  const ws = makeIsolatedProbeWorkspace('d4');
  const dir = ws.root;
  const dbPath = path.join(dir, 'state.db');
  const sockPath = path.join(dir, 'kernel.sock');
  const tracesDir = path.join(dir, 'traces');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const d4Env = ws.makeCleanEnv({ LEAF_STATE_DB: dbPath, LEAF_HOME: ws.homeDir });

  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath: sockPath,
    tracesDir,
    dataDir: dir,
    policyFilePath: path.join(dir, 'policy.json'),
    env: d4Env,
    execdSockPath: null,
    groupCommitMs: 2,
  });
  const client = new BoundaryClient(sockPath);
  const runnerA = {
    store: new ReadOnlyLocalStore({ dbPath, tracesDir }),
    cache: createInjectedWorldCache(),
  };
  const runnerB = {
    store: new ReadOnlyLocalStore({ dbPath, tracesDir }),
    cache: createInjectedWorldCache(),
  };
  const assertions = [];

  const extractPrompt = (stdin) => {
    if (!stdin) return '';
    const line = stdin.trim().split('\n')[0] ?? '';
    try {
      const parsed = JSON.parse(line);
      const content = parsed.message?.content;
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
    } catch {
      // fallback
    }
    return stdin;
  };

  let turnSeq = 0;
  const committedByActor = new Map();

  const runOnRunner = async (runner, actorId, externalSid, userText) => {
    turnSeq += 1;
    const posted = await client.postInbox({
      targetActorId: actorId,
      senderId: 'user',
      kind: 'user_message',
      payload: { text: userText },
    });
    const turnId = `d4-turn-${turnSeq}`;
    const acq = await client.acquireTurn(actorId, turnId, { inboxSeqs: [posted.inboxSeq] });
    assert.equal(acq.ok, true, `Failed to acquire turn ${turnId}`);

    const actor = runner.store.actors.get(actorId);
    const peekedInbox = runner.store.inbox.peek(actorId, 20);
    let capturedPrompt = '';
    let capturedResumeArg = null;

    try {
      const summary = await runAgyCliTurn({
        actor,
        peekedInbox,
        store: runner.store,
        client,
        tracesDir,
        sessionId: `local-${turnSeq}`,
        turnId,
        leaseEpoch: acq.leaseEpoch,
        reserveCents: 0,
        committedSeq: committedByActor.get(actorId) ?? 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, actorId, turnId),
        env: d4Env,
        dbPath,
        runtimeMode: 'agy-cli',
        worldCache: runner.cache,
        executor: async (req) => {
          capturedPrompt = extractPrompt(req.stdin);
          const idx = req.args.indexOf('--resume');
          capturedResumeArg = idx >= 0 ? (req.args[idx + 1] ?? null) : null;
          req.onEvent({ type: 'session', sessionId: externalSid });
          req.onEvent({ type: 'assistant_text', text: `ack:${turnId}` });
          req.onEvent({
            type: 'result',
            sessionId: externalSid,
            text: `ack:${turnId}`,
            usage: { inputTokens: 120, outputTokens: 25, contextTokens: 145 },
          });
          return { exitCode: 0, stderr: '' };
        },
      });
      committedByActor.set(actorId, summary.committedSeq);
      return { summary, prompt: capturedPrompt, resumeArg: capturedResumeArg };
    } finally {
      await client.releaseTurn(actorId, turnId, acq.leaseEpoch, { outcome: 'released' });
    }
  };

  try {
    await server.start();
    await client.connect();

    await client.upsertActor({
      id: 'root-actor',
      kind: 'root',
      name: 'coordinator',
      status: 'idle',
      model: 'agy/gemini-2.5-pro',
      workDir,
    });
    await client.upsertActor({
      id: 'w-alpha',
      kind: 'worker',
      name: 'Alpha',
      parentId: 'root-actor',
      status: 'running',
    });
    // Second root actor sharing the exact same state.db for dual-session isolation verification
    await client.upsertActor({
      id: 'root-actor-2',
      kind: 'root',
      name: 'coordinator-2',
      status: 'idle',
      model: 'agy/gemini-2.5-pro',
      workDir,
    });
    await client.upsertActor({
      id: 'w-beta',
      kind: 'worker',
      name: 'Beta',
      parentId: 'root-actor-2',
      status: 'running',
    });

    const digestA = buildWorldSnapshotWithDigest(runnerA.store, runnerA.store.actors.get('root-actor')).digest;
    assert.ok(digestA, 'State A must produce a non-empty digest');

    // Turn 1 on Runner A (fresh session): injects <world> State A and persists digest in messages_meta
    const t1 = await runOnRunner(runnerA, 'root-actor', 'sess-shared-1', 'turn-1-state-A');
    assert.equal(t1.summary.status, 'completed');
    assert.equal(t1.resumeArg, null);
    assert.ok(t1.prompt.includes('<world>') && t1.prompt.includes('id="w-alpha"'));
    assert.equal(runnerB.cache.size, 0, 'Runner B process-local cache must start cold (size 0)');

    const persistedAfterT1 = readPriorInjectedWorldFromStore(runnerB.store, 'root-actor', 'genesis', 'sess-shared-1');
    assert.equal(persistedAfterT1.status, 'known', 'Turn 1 must persist worldSnapshot in messages_meta');
    assert.equal(persistedAfterT1.entry.digest, digestA, 'Turn 1 must persist worldSnapshot digest in messages_meta');
    assertions.push('Turn 1 on Runner A injected <world> State A and persisted digest in state.db messages_meta');

    // Turn 2 on Runner B (cold in-memory cache, same session, UNCHANGED State A): MUST hit messages_meta dedup!
    const t2 = await runOnRunner(runnerB, 'root-actor', 'sess-shared-1', 'turn-2-unchanged-A');
    assert.equal(t2.summary.status, 'completed');
    assert.equal(t2.resumeArg, 'sess-shared-1');
    assert.equal(t2.prompt.includes('<world>'), false, 'Turn 2 on Runner B must skip redundant <world> via messages_meta');
    assert.equal(t2.prompt.includes('<world />'), false);
    assert.ok(t2.prompt.includes('turn-2-unchanged-A'));
    assertions.push('Turn 2 on Runner B hit messages_meta dedup and skipped duplicate <world> injection');

    // Mutate world State A -> State B (worker finishes + active wait registered)
    await client.request({
      op: 'wait.register',
      wait: {
        actorId: 'root-actor',
        waitKind: 'agent',
        targetId: 'w-alpha',
        nextHint: 'verify alpha output',
      },
    });
    const digestB = buildWorldSnapshotWithDigest(runnerB.store, runnerB.store.actors.get('root-actor')).digest;
    assert.notEqual(digestB, digestA, 'Mutated world State B must produce a distinct digest');

    // Turn 3 on Runner B (CHANGED State B): MUST refresh and re-inject <world>
    const t3 = await runOnRunner(runnerB, 'root-actor', 'sess-shared-1', 'turn-3-changed-B');
    assert.equal(t3.summary.status, 'completed');
    assert.equal(t3.resumeArg, 'sess-shared-1');
    assert.ok(t3.prompt.includes('<world>') && t3.prompt.includes('verify alpha output'), 'Turn 3 must inject refreshed <world> State B');

    const persistedAfterT3 = readPriorInjectedWorldFromStore(runnerA.store, 'root-actor', 'genesis', 'sess-shared-1');
    assert.equal(persistedAfterT3.status, 'known', 'Turn 3 must persist updated worldSnapshot in messages_meta');
    assert.equal(persistedAfterT3.entry.digest, digestB, 'Turn 3 must update worldSnapshot digest in messages_meta');
    assertions.push('Turn 3 on Runner B detected State B mutation, refreshed <world>, and updated messages_meta');

    // Dual-session check on shared state.db: Session 2 (`root-actor-2` / `sess-shared-2`) starts fresh and injects its own <world>
    const s2t1 = await runOnRunner(runnerA, 'root-actor-2', 'sess-shared-2', 'session2-turn-1');
    assert.equal(s2t1.summary.status, 'completed');
    assert.ok(s2t1.prompt.includes('<world>') && s2t1.prompt.includes('id="w-beta"'));
    const s2t2 = await runOnRunner(runnerB, 'root-actor-2', 'sess-shared-2', 'session2-turn-2');
    assert.equal(s2t2.summary.status, 'completed');
    assert.equal(s2t2.prompt.includes('<world>'), false, 'Session 2 Turn 2 on Runner B must independently dedup via messages_meta');
    assertions.push('Dual-session shared state.db independently tracked and deduped sess-shared-1 and sess-shared-2');

    return {
      assertions,
      metrics: {
        digestA,
        digestB,
        turn1InjectedWorld: true,
        turn2DedupSkippedWorld: true,
        turn3RefreshedWorld: true,
        session2DedupSkippedWorld: true,
      },
    };
  } finally {
    runnerA.store.close();
    runnerB.store.close();
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    db.close();
    ws.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Probe D5 — CLI compact hints and native fallback
// ---------------------------------------------------------------------------
function makeFakeHarnessEnv(ws, extra = {}) {
  return ws.makeCleanEnv({
    LEAF_HOME: ws.homeDir,
    LEAF_COMPACT_AT_TOKENS: '100000',
    LEAF_COMPACT_HARD_INTERRUPT_STEP_GRACE_MS: '1500',
    ...extra,
  });
}

async function runD5Sub65() {
  const ws = makeIsolatedProbeWorkspace('d5-65');
  const tmpDir = ws.root;
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const mockBin = path.join(tmpDir, 'mock-agy-65.mjs');
  const logPath = path.join(tmpDir, 'calls.jsonl');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

  fs.writeFileSync(
    mockBin,
    [
      '#!/usr/bin/env node',
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.once("line", (line) => {',
      '  const parsed = JSON.parse(line);',
      '  fs.appendFileSync(logPath, JSON.stringify({ argv: process.argv.slice(2), content: parsed.message?.content ?? "" }) + "\\n");',
      '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-d5-65", init: { model: "gemini-2.5-pro" } }));',
      '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-65", step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "bash", call_id: "c65-1", input: { command: "echo hi" }, usage: { input_tokens: 2000, output_tokens: 30, cache_read_tokens: 66000 } } }));',
      '  setTimeout(() => {',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-65", step_index: 1, state: "DONE", step_type: "tool", tool_name: "bash", call_id: "c65-1", output: "hi" } }));',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-65", step_index: 2, state: "DONE", step_type: "agent_response", usage: { input_tokens: 3000, output_tokens: 50, cache_read_tokens: 67000 } } }));',
      '    console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-65", status: "SUCCESS", response: "DONE_65", usage: { input_tokens: 5000, output_tokens: 80, cache_read_tokens: 133000 } } }));',
      '  }, 30);',
      '});',
    ].join('\n'),
    { mode: 0o755 },
  );

  const env = makeFakeHarnessEnv(ws, { LEAF_AGY_BIN: mockBin });
  const policyFilePath = path.join(tmpDir, 'policy.json');
  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    dataDir: tmpDir,
    policyFilePath,
    env,
    execdSockPath: null,
  });
  const kClient = new KernelClient(sockPath);
  try {
    await server.start();
    await kClient.connect();
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'root-actor', kind: 'root', name: 'coordinator', status: 'idle', model: 'agy/gemini-2.5-pro', workDir: tmpDir },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
    harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), ['agy']);

    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'input', payload: { text: 'd5 turn 1 (70%)' } },
    });
    const r1 = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'root-actor',
      sessionId: 'd5-65-1',
      settingsPath,
      policyFilePath,
      env,
      harnessRegistry,
      compactAtTokens: 100_000,
    });
    assert.equal(r1.status, 'completed');
    const calls1 = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls1.length, 1, '65% pressure must NOT interrupt mid-turn');

    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'input', payload: { text: 'd5 turn 2' } },
    });
    const r2 = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'root-actor',
      sessionId: 'd5-65-2',
      settingsPath,
      policyFilePath,
      env,
      harnessRegistry,
      compactAtTokens: 100_000,
    });
    assert.equal(r2.status, 'completed');
    const calls2 = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls2.length, 2);
    assert.ok(calls2[1].argv.includes('--resume'));
    assert.ok(
      calls2[1].content.includes('<sys kind="compact_hint" level="65%" used="70k" cap="100k"'),
      'Turn 2 must receive gentle between-turn 65% compact_hint',
    );
  } finally {
    clearEmittedCompactHints(`${dbPath}::root-actor`);
    await kClient.close().catch(() => {});
    await server.close().catch(() => {});
    kdb.close();
    ws.cleanup();
  }
}

async function runD5Sub80() {
  const ws = makeIsolatedProbeWorkspace('d5-80');
  const tmpDir = ws.root;
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const mockBin = path.join(tmpDir, 'mock-agy-80.mjs');
  const logPath = path.join(tmpDir, 'calls.jsonl');
  const timelinePath = path.join(tmpDir, 'timeline.jsonl');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

  fs.writeFileSync(
    mockBin,
    [
      '#!/usr/bin/env node',
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      `const timelinePath = ${JSON.stringify(timelinePath)};`,
      'const argv = process.argv.slice(2);',
      'const isResumed = argv.includes("--resume");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'process.on("SIGTERM", () => {',
      '  fs.appendFileSync(timelinePath, JSON.stringify({ ev: "sigterm", isResumed, ts: Date.now() }) + "\\n");',
      '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-80", status: "ERROR", finished_reason: "interrupted", usage: { input_tokens: 4000, output_tokens: 120, cache_read_tokens: 82000 } } }));',
      '  process.exit(1);',
      '});',
      'rl.once("line", (line) => {',
      '  const parsed = JSON.parse(line);',
      '  fs.appendFileSync(logPath, JSON.stringify({ argv, content: parsed.message?.content ?? "" }) + "\\n");',
      '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-d5-80", init: { model: "gemini-2.5-pro" } }));',
      '  if (!isResumed) {',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-80", step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "read_file", call_id: "c80-1", input: { path: "a.ts" }, usage: { input_tokens: 2000, output_tokens: 60, cache_read_tokens: 80000 } } }));',
      '    setTimeout(() => {',
      '      fs.appendFileSync(timelinePath, JSON.stringify({ ev: "tool_done", ts: Date.now() }) + "\\n");',
      '      console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-80", step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", call_id: "c80-1", output: "ok" } }));',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-80", step_index: 2, state: "RUNNING", step_type: "tool", tool_name: "write_file", call_id: "c80-2", input: { path: "b.ts" }, usage: { input_tokens: 2000, output_tokens: 50, cache_read_tokens: 82000 } } }));',
      '    setTimeout(() => {',
      '      console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-80", step_index: 2, state: "DONE", step_type: "tool", tool_name: "write_file", call_id: "c80-2", output: "written" } }));',
      '      console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-80", status: "SUCCESS", response: "CONTINUED_80_OK", usage: { input_tokens: 6000, output_tokens: 170, cache_read_tokens: 164000 } } }));',
      '      process.exit(0);',
      '    }, 30);',
      '    }, 80);',
      '  }',
      '});',
    ].join('\n'),
    { mode: 0o755 },
  );

  const env = makeFakeHarnessEnv(ws, { LEAF_AGY_BIN: mockBin });
  const policyFilePath = path.join(tmpDir, 'policy.json');
  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    dataDir: tmpDir,
    policyFilePath,
    env,
    execdSockPath: null,
  });
  const kClient = new KernelClient(sockPath);
  try {
    await server.start();
    await kClient.connect();
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'root-actor', kind: 'root', name: 'coordinator', status: 'idle', model: 'agy/gemini-2.5-pro', workDir: tmpDir },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
    harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), ['agy']);

    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'input', payload: { text: 'd5 80% task' } },
    });
    const res = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'root-actor',
      sessionId: 'd5-80-1',
      settingsPath,
      policyFilePath,
      env,
      harnessRegistry,
      compactAtTokens: 100_000,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.finalReplyText, 'CONTINUED_80_OK');
    assert.equal(res.externalSessionId, 'sid-d5-80');

    const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
    const timeline = fs.readFileSync(timelinePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(timeline.map(t => t.ev), ['tool_done']);

    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      const msg = ro.messages.listByActor('root-actor').find((m) => m.role === 'assistant');
      assert.ok(msg?.meta);
      assert.equal(msg.meta.stepsCount, 2);
      const stepsBlob = readTraceText(kdb, tracesDir, `steps:${msg.id}`);
      assert.ok(stepsBlob && stepsBlob.includes('read_file') && stepsBlob.includes('write_file'));
      assert.equal(msg.meta.turnRetry, undefined);
      assert.equal(msg.meta.accountFatal, undefined);
    } finally {
      ro.close();
    }
  } finally {
    clearEmittedCompactHints(`${dbPath}::root-actor`);
    await kClient.close().catch(() => {});
    await server.close().catch(() => {});
    kdb.close();
    ws.cleanup();
  }
}

async function runD5Sub100Recover() {
  const ws = makeIsolatedProbeWorkspace('d5-100ok');
  const tmpDir = ws.root;
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const mockBin = path.join(tmpDir, 'mock-agy-100-ok.mjs');
  const logPath = path.join(tmpDir, 'calls.jsonl');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

  fs.writeFileSync(
    mockBin,
    [
      '#!/usr/bin/env node',
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'const argv = process.argv.slice(2);',
      'const isResumed = argv.includes("--resume");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'process.on("SIGTERM", () => {',
      '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-100-ok", status: "ERROR", finished_reason: "interrupted" } }));',
      '  process.exit(1);',
      '});',
      'rl.once("line", async (line) => {',
      '  const parsed = JSON.parse(line);',
      '  fs.appendFileSync(logPath, JSON.stringify({ argv, content: parsed.message?.content ?? "" }) + "\\n");',
      '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-d5-100-ok", init: { model: "gemini-2.5-pro" } }));',
      '  if (!isResumed) {',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-100-ok", step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 5000, output_tokens: 40, cache_read_tokens: 100000 } } }));',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-100-ok", step_index: 2, state: "RUNNING", step_type: "tool", tool_name: "bash", call_id: "c-cmp", input: { command: "ctx compact" }, usage: { input_tokens: 6000, output_tokens: 60, cache_read_tokens: 100000 } } }));',
      '    const { KernelClient } = await import(process.env.LEAF_KERNEL_CLIENT_MOD);',
      '    const kc = new KernelClient(process.env.LEAF_TEST_KERNEL_SOCK);',
      '    await kc.connect();',
      '    await kc.request({ op: "compact.commit", compact: { actorId: "root-actor", notes: [{ content: "D5 handoff summary", sources: [] }], idempotencyKey: "d5-cmp-100-ok", turnId: process.env.LEAF_TURN_ID, leaseEpoch: Number(process.env.LEAF_LEASE_EPOCH) } });',
      '    await kc.close();',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-100-ok", step_index: 2, state: "DONE", step_type: "tool", tool_name: "bash", call_id: "c-cmp", output: "compacted" } }));',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-100-ok", step_index: 3, state: "DONE", step_type: "agent_response", usage: { input_tokens: 6200, output_tokens: 20, cache_read_tokens: 100000 } } }));',
      '    console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-100-ok", status: "SUCCESS", response: "COMPACTED_CLEANLY" } }));',
      '    process.exit(0);',
      '  }',
      '});',
    ].join('\n'),
    { mode: 0o755 },
  );

  const kernelModUrl = pathToFileURL(path.join(REPO_ROOT, 'packages', 'kernel', 'src', 'index.ts')).href;
  const env = makeFakeHarnessEnv(ws, {
    LEAF_AGY_BIN: mockBin,
    LEAF_TEST_KERNEL_SOCK: sockPath,
    LEAF_KERNEL_CLIENT_MOD: kernelModUrl,
  });
  const policyFilePath = path.join(tmpDir, 'policy.json');
  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    dataDir: tmpDir,
    policyFilePath,
    env,
    execdSockPath: null,
  });
  const kClient = new KernelClient(sockPath);
  try {
    await server.start();
    await kClient.connect();
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'root-actor', kind: 'root', name: 'coordinator', status: 'idle', model: 'agy/gemini-2.5-pro', workDir: tmpDir },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
    harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), ['agy']);

    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'input', payload: { text: 'd5 100% recover' } },
    });
    const res = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'root-actor',
      sessionId: 'd5-100-ok-1',
      settingsPath,
      policyFilePath,
      env,
      harnessRegistry,
      compactAtTokens: 100_000,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.finalReplyText, 'COMPACTED_CLEANLY');
    assert.equal(res.externalSessionId, undefined, 'Session ID must be cleared after in-turn ctx compact');

    const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);
  } finally {
    clearEmittedCompactHints(`${dbPath}::root-actor`);
    await kClient.close().catch(() => {});
    await server.close().catch(() => {});
    kdb.close();
    ws.cleanup();
  }
}

async function runD5Sub100Refuse() {
  const ws = makeIsolatedProbeWorkspace('d5-100no');
  const tmpDir = ws.root;
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  const settingsPath = path.join(tmpDir, 'settings.json');
  const mockBin = path.join(tmpDir, 'mock-agy-100-stop.mjs');
  const logPath = path.join(tmpDir, 'calls.jsonl');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

  fs.writeFileSync(
    mockBin,
    [
      '#!/usr/bin/env node',
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'const argv = process.argv.slice(2);',
      'const isResumed = argv.includes("--resume");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'process.on("SIGTERM", () => {',
      '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-100-stop", status: "ERROR", finished_reason: "interrupted" } }));',
      '  process.exit(1);',
      '});',
      'rl.once("line", (line) => {',
      '  const parsed = JSON.parse(line);',
      '  fs.appendFileSync(logPath, JSON.stringify({ argv, content: parsed.message?.content ?? "" }) + "\\n");',
      '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-d5-100-stop", init: { model: "gemini-2.5-pro" } }));',
      '  if (!isResumed) {',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-100-stop", step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 4000, output_tokens: 20, cache_read_tokens: 100000 } } }));',
      '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-d5-100-stop", step_index: 2, state: "DONE", step_type: "agent_response", usage: { input_tokens: 4500, output_tokens: 20, cache_read_tokens: 100000 } } }));',
      '    console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-d5-100-stop", status: "SUCCESS", response: "REFUSED_COMPACT" } }));',
      '    process.exit(0);',
      '  }',
      '});',
    ].join('\n'),
    { mode: 0o755 },
  );

  const env = makeFakeHarnessEnv(ws, { LEAF_AGY_BIN: mockBin });
  const policyFilePath = path.join(tmpDir, 'policy.json');
  const slotADir = path.join(tmpDir, 'slot-a');
  const slotBDir = path.join(tmpDir, 'slot-b');
  fs.mkdirSync(slotADir, { recursive: true });
  fs.mkdirSync(slotBDir, { recursive: true });
  const runtimeRegistry = new RuntimeRegistry({
    profiles: [
      { id: 'slot-a', agentType: 'agy', enabled: true, maxConcurrency: 4, seedHomeDir: slotADir, upstreamProxyUrl: 'http://127.0.0.1:18101' },
      { id: 'slot-b', agentType: 'agy', enabled: true, maxConcurrency: 4, seedHomeDir: slotBDir, upstreamProxyUrl: 'http://127.0.0.1:18102' },
    ],
    dataDir: tmpDir,
    env,
  });

  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    dataDir: tmpDir,
    policyFilePath,
    env,
    execdSockPath: null,
  });
  const kClient = new KernelClient(sockPath);
  try {
    await server.start();
    await kClient.connect();
    await kClient.request({
      op: 'actor.upsert',
      actor: { id: 'root-actor', kind: 'root', name: 'coordinator', status: 'idle', model: 'agy/gemini-2.5-pro', workDir: tmpDir },
    });
    const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
    harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), ['agy']);

    await kClient.request({
      op: 'inbox.post',
      message: { targetActorId: 'root-actor', senderId: 'user', kind: 'input', payload: { text: 'd5 100% refuse' } },
    });
    const res = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId: 'root-actor',
      sessionId: 'd5-100-stop-1',
      settingsPath,
      policyFilePath,
      env,
      harnessRegistry,
      runtimeRegistry,
      compactAtTokens: 100_000,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.finalReplyText, 'REFUSED_COMPACT');
    assert.equal(res.retryAttempt, undefined);
    const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 1);

    for (const rt of runtimeRegistry.getRedactedTelemetry().runtimes) {
      assert.equal(rt.state, 'active', `Runtime slot ${rt.id} must suffer ZERO penalty (got ${rt.state})`);
    }

    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      const msg = ro.messages.listByActor('root-actor').find((m) => m.role === 'assistant');
      assert.ok(msg?.meta);
      assert.equal(msg.meta.errorCode, undefined);
      assert.equal(msg.meta.accountFatal, undefined);
      assert.equal(msg.meta.turnRetry, undefined);
    } finally {
      ro.close();
    }
  } finally {
    clearEmittedCompactHints(`${dbPath}::root-actor`);
    await kClient.close().catch(() => {});
    await server.close().catch(() => {});
    kdb.close();
    ws.cleanup();
  }
}

export async function runProbeD5() {
  const timings = {};
  const assertions = [];

  const t65 = performance.now();
  await runD5Sub65();
  timings.hint65Ms = Math.round(performance.now() - t65);
  assertions.push('65% threshold did not interrupt mid-turn and emitted gentle between-turn compact_hint on Turn 2');

  const t80 = performance.now();
  await runD5Sub80();
  timings.boundary80Ms = Math.round(performance.now() - t80);
  assertions.push('80% threshold preserved the running process and both tool steps');

  const t100Ok = performance.now();
  await runD5Sub100Recover();
  timings.recover100Ms = Math.round(performance.now() - t100Ok);
  assertions.push('ctx compact above the CLI policy cap cleared externalSessionId');

  const t100Refuse = performance.now();
  await runD5Sub100Refuse();
  timings.refuse100Ms = Math.round(performance.now() - t100Refuse);
  assertions.push('CLI continued above the policy cap without interruption or a runtime pool penalty');

  return { assertions, metrics: timings };
}

async function waitForCondition(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

const DEFAULT_PROBE_RUNNERS = Object.freeze({
  c1: runProbeC1,
  c2: runProbeC2,
  d2: runProbeD2,
  d3: runProbeD3,
  d4: runProbeD4,
  d5: runProbeD5,
});

export async function runProbeSuite(options = {}, runners = DEFAULT_PROBE_RUNNERS) {
  const selectedProbes = options.selectedProbes ?? [...ALL_PROBES];
  const skipPack = Boolean(options.skipPack);
  const ignoreScripts = Boolean(options.ignoreScripts);
  const verbose = Boolean(options.verbose);

  const startedAt = new Date().toISOString();
  const suiteT0 = performance.now();
  const probes = [];

  for (const id of selectedProbes) {
    const name = PROBE_TITLES[id] ?? id;
    const fn = runners[id];
    const t0 = performance.now();
    if (verbose) {
      process.stderr.write(`[e2e-oss-and-chaos] running ${id} (${name})...\n`);
    }
    try {
      const outcome = await fn({ skipPack, ignoreScripts });
      const durationMs = Math.round(performance.now() - t0);
      if (outcome?.skipped) {
        probes.push({
          id,
          name,
          status: 'skipped',
          durationMs,
          reason: outcome.reason ?? 'skipped',
          assertions: outcome.assertions ?? [],
          metrics: outcome.metrics ?? {},
        });
      } else {
        probes.push({
          id,
          name,
          status: 'pass',
          durationMs,
          assertions: outcome?.assertions ?? [],
          metrics: outcome?.metrics ?? {},
        });
      }
      if (verbose) {
        const st = probes[probes.length - 1].status.toUpperCase();
        process.stderr.write(`[e2e-oss-and-chaos] ${id}: ${st} (${durationMs}ms)\n`);
      }
    } catch (err) {
      const durationMs = Math.round(performance.now() - t0);
      const message = err instanceof Error ? err.message : String(err);
      probes.push({
        id,
        name,
        status: 'fail',
        durationMs,
        error: message,
        ...(err instanceof Error && err.stack ? { stack: err.stack.split('\n').slice(0, 8).join('\n') } : {}),
        assertions: [],
        metrics: {},
      });
      if (verbose) {
        process.stderr.write(`[e2e-oss-and-chaos] ${id}: FAIL (${durationMs}ms) — ${message}\n`);
      }
    }
  }

  const durationMs = Math.round(performance.now() - suiteT0);
  const passed = probes.filter((p) => p.status === 'pass').length;
  const failed = probes.filter((p) => p.status === 'fail').length;
  const skipped = probes.filter((p) => p.status === 'skipped').length;

  return {
    schemaVersion: 1,
    suite: 'e2e-oss-and-chaos',
    ok: failed === 0 && probes.length > 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs,
    nodeVersion: process.version,
    platform: process.platform,
    options: {
      selectedProbes,
      skipPack,
      ignoreScripts,
    },
    summary: {
      total: probes.length,
      passed,
      failed,
      skipped,
    },
    probes,
  };
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectEntry()) {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`e2e-oss-and-chaos: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  const report = await runProbeSuite(parsed);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (parsed.outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(parsed.outputPath)), { recursive: true });
    fs.writeFileSync(parsed.outputPath, serialized, 'utf8');
  }
  process.stdout.write(serialized);
  process.exit(report.ok ? 0 : 1);
}

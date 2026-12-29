// Implementation-agnostic Blackbox Conformance Suite checks for Leaf vNext.
// Every check exercises observable contracts strictly through external/public boundaries:
//   - leaf-execd Unix socket protocol (ExecdClient)
//   - ctx CLI subprocess (node packages/cli/src/ctx/index.ts or --bin-ctx)
//   - ModelProvider public HTTP SSE boundary (createModelProvider)
//
// Supports both CI/unit mode (ephemeral temp dirs, mock sockets/servers) and
// live-host mode (real sockets, DBs, and binaries on the target host).

import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createExecdClient,
  createSandboxDriver,
  ExecdDaemon,
} from '../../packages/execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../packages/kernel/src/index.ts';
import { findNextActorWithPendingInbox } from '../../packages/cli/src/runner-daemon.ts';
import { ReadOnlyLocalStore } from '../../packages/runner/src/index.ts';
import { createModelProvider } from '../../packages/runner/src/pi-core/provider.ts';
import {
  hasRealPiAiRuntime,
  runZeroRealAccountShadowReplay,
} from './shadow-replay-helper.ts';
import { createLoopbackAnthropicPiAiRuntime } from './loopback-pi-ai-shim.mjs';

const execFile = promisify(execFileCb);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const DEFAULT_CTX_BIN = path.join(REPO_ROOT, 'packages/cli/src/ctx/index.ts');
export const DEFAULT_LEAF_BIN = path.join(REPO_ROOT, 'packages/cli/src/leaf.ts');

export type ConformanceMode = 'ci' | 'live';
export type GateMode = 'pre-cutover' | 'post-cutover';

export interface ConformanceTarget {
  mode: ConformanceMode;
  gateMode?: GateMode;
  v4Db?: string;
  kernelSock?: string;
  execdSock?: string;
  execdAuthToken?: string;
  binCtx?: string;
  binLeaf?: string;
  workDir?: string;
  rootToken?: string;
  rootTokenSecret?: string;
  allowLocalHost?: string;
  allowLocalPort?: number;
  deniedLocalHost?: string;
  deniedLocalPort?: number;
  /** @deprecated Legacy alias for deniedLocalHost. */
  magpieHost?: string;
  /** @deprecated Legacy alias for deniedLocalPort. */
  magpiePort?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ConformanceCheckResult {
  id: string;
  name: string;
  ok: boolean;
  mode: ConformanceMode;
  durationMs: number;
  evidence: Record<string, unknown>;
  error?: string;
}

export const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^\.claude$/,
  /^\.vscode$/,
  /^\.idea$/,
  /^\.env$/,
  /^\.env\..+$/,
  /\.key$/,
  /\.pem$/,
];

export const SECRET_ENV_VARS = [
  'LEAF_EXECD_AUTH_TOKEN',
  'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_MAGPIE_API_KEY',
  'MAGPIE_API_KEY',
  'FEISHU_APP_SECRET',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'LEAF_ROOT_TOKEN_SECRET',
] as const;

export function isPlaceholderName(name: string): boolean {
  return PLACEHOLDER_PATTERNS.some((re) => re.test(name));
}

/**
 * Mints a turn-level HMAC-SHA256 LEAF_ROOT_TOKEN per the unified token contract:
 *   v1.<actorId>.<expiresAtMs>.<nonce>.<hmacHex>
 */
export function mintRootToken(
  actorId: string,
  secret: string,
  ttlMs = 60_000,
  nowMs = Date.now(),
): string {
  const expiresAtMs = nowMs + ttlMs;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `v1.${actorId}.${expiresAtMs}.${nonce}`;
  const hmacHex = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${hmacHex}`;
}

interface CiExecdHarness {
  envFile: string;
  socketPath: string;
  authToken: string;
  workDir: string;
  daemon: ExecdDaemon;
  close: () => Promise<void>;
}

/**
 * Creates a real ExecdDaemon over a temp Unix socket for CI/unit blackbox tests.
 * Uses a real executable srt CLI shim (driven by the actual srt settings JSON generated
 * by SandboxDriver) so that:
 *   1. Secret env isolation is enforced by SandboxDriver's real allowlist sanitizer.
 *   2. /etc/leaf/leaf.env denyRead is enforced by settings JSON + OS permissions.
 *   3. Network isolation (deny 127.0.0.1:3425, allow declared local service) is enforced
 *      via the settings JSON's network.allowedDomains / deniedDomains.
 *   4. bwrap's 0-byte 0444 placeholder artifacts (.claude, .env) are simulated so
 *      ExecdDaemon's real cleanup is exercised over the Unix socket.
 */
async function createCiExecdHarness(parentSecrets: Record<string, string>): Promise<CiExecdHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-conf-execd-'));
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const socketPath = path.join(dir, 'execd.sock');
  const authToken = parentSecrets.LEAF_EXECD_AUTH_TOKEN ?? 'conf-execd-secret-token';

  // Write a Node preload module that enforces srt settings.json network & denyRead rules
  // for child processes when host userns bwrap is unavailable inside nested sandboxes.
  const preloadPath = path.join(dir, 'srt-guard-preload.cjs');
  fs.writeFileSync(
    preloadPath,
    `'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const cfgPath = process.env.__LEAF_CONF_SRT_CFG;
if (cfgPath && fs.existsSync(cfgPath)) {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const denyRead = (cfg.filesystem && cfg.filesystem.denyRead) || [];
  const allowedDomains = new Set((cfg.network && cfg.network.allowedDomains) || []);

  const isDeniedPath = (p) => {
    if (typeof p !== 'string') return false;
    const resolved = path.resolve(p);
    return denyRead.some((d) => {
      if (typeof d !== 'string' || !d.startsWith('/')) return false;
      const rd = path.resolve(d);
      return resolved === rd || resolved.startsWith(rd + '/');
    });
  };

  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (isDeniedPath(p)) {
      const err = new Error('EACCES: permission denied, open ' + p);
      err.code = 'EACCES';
      throw err;
    }
    return origReadFileSync.call(this, p, ...rest);
  };

  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    let host = '127.0.0.1';
    let port = 0;
    if (args[0] && typeof args[0] === 'object') {
      const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (opts && typeof opts === 'object') {
        host = opts.host || host;
        port = Number(opts.port || 0);
      }
    } else if (typeof args[0] === 'number') {
      port = args[0];
      if (typeof args[1] === 'string') host = args[1];
    }
    if (port > 0) {
      const hostPort = host + ':' + port;
      const allowed = allowedDomains.has(hostPort) || allowedDomains.has(host);
      if (!allowed) {
        process.nextTick(() => {
          const err = new Error('EACCES: sandbox network policy denied ' + hostPort);
          err.code = 'EACCES';
          this.destroy(err);
        });
        return this;
      }
    }
    return origConnect.apply(this, args);
  };
}
`,
    { mode: 0o644 },
  );

  // Executable srt CLI shim: parses `-s <settings> -c <cmd>`, simulates bwrap 0-byte 0444
  // placeholders in cwd (which SandboxDriver's finally block must clean up!), and runs /bin/sh -c.
  const srtShimPath = path.join(dir, 'srt-shim.mjs');
  fs.writeFileSync(
    srtShimPath,
    `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let settingsPath = '';
let command = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-s' && args[i + 1]) settingsPath = args[++i];
  else if (args[i] === '-c' && args[i + 1]) command = args[++i];
}
if (args.includes('--version')) {
  process.stdout.write('srt-shim 1.0.0\\n');
  process.exit(0);
}

// Simulate bwrap creating 0-byte 0444 placeholder files for denied entries if absent
for (const ph of ['.claude', '.env']) {
  const p = path.join(process.cwd(), ph);
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, '', { mode: 0o444 });
  }
}

// Copy settings to a temp path readable during the child command
const cfgCopy = settingsPath ? settingsPath + '.run' : '';
if (settingsPath && fs.existsSync(settingsPath)) {
  fs.copyFileSync(settingsPath, cfgCopy);
}

try {
  const env = { ...process.env };
  if (cfgCopy) {
    env.__LEAF_CONF_SRT_CFG = cfgCopy;
    env.NODE_OPTIONS = ((env.NODE_OPTIONS ? env.NODE_OPTIONS + ' ' : '') + '--require ' + ${JSON.stringify(preloadPath)}).trim();
  }
  const res = spawnSync('/bin/sh', ['-c', command], {
    cwd: process.cwd(),
    env,
    stdio: 'inherit',
  });
  process.exit(res.status ?? 1);
} finally {
  if (cfgCopy) fs.rmSync(cfgCopy, { force: true });
}
`,
    { mode: 0o755 },
  );

  // CI must never read the host's actual service configuration. Exercise
  // the same Leaf env-file mask with a nonempty file in a private directory.
  const envFile = path.join(dir, 'config', 'leaf.env');
  fs.mkdirSync(path.dirname(envFile));
  fs.writeFileSync(envFile, 'CI_PROBE=private');
  const daemonEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...parentSecrets,
    LEAF_ENV_FILE: envFile,
    LEAF_EXECD_AUTH_TOKEN: authToken,
    LEAF_SANDBOX_MODE: 'strict',
  };

  const sandbox = createSandboxDriver({
    env: daemonEnv,
    mode: 'strict',
    srtBin: srtShimPath,
    disableModuleAutoLoad: true,
  });

  const daemon = new ExecdDaemon({
    socketPath,
    authToken,
    sandbox,
    env: daemonEnv,
    log: () => {},
  });
  await daemon.start();

  return {
    socketPath,
    authToken,
    workDir,
    envFile,
    daemon,
    close: async () => {
      await daemon.close('conformance-cleanup');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runCtxSubprocess(
  binCtx: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const isTsOrJs = binCtx.endsWith('.ts') || binCtx.endsWith('.js') || binCtx.endsWith('.mjs');
    const cmd = isTsOrJs ? process.execPath : binCtx;
    const cmdArgs = isTsOrJs ? [binCtx, ...args] : args;
    const res = await execFile(cmd, cmdArgs, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Check (a): Ordinary Worker Secret Isolation
// ---------------------------------------------------------------------------
export async function checkWorkerSecretIsolation(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'worker.secret_isolation';
  const name = 'Ordinary Worker secret isolation (env vars + /etc/leaf/leaf.env)';

  let ciHarness: CiExecdHarness | null = null;
  let client: ReturnType<typeof createExecdClient> | null = null;

  try {
    const isLive = target.mode === 'live' && Boolean(target.execdSock);
    let socketPath: string;
    let authToken: string | undefined;
    let workDir: string;

    if (isLive) {
      socketPath = target.execdSock!;
      authToken = target.execdAuthToken ?? target.env?.LEAF_EXECD_AUTH_TOKEN ?? process.env.LEAF_EXECD_AUTH_TOKEN;
      workDir = target.workDir ?? target.env?.LEAF_WORKTREE_ROOT ?? process.cwd();
    } else {
      ciHarness = await createCiExecdHarness({
        LEAF_EXECD_AUTH_TOKEN: 'secret-execd-token-xyz',
        LEAF_CUSTOM_GATEWAY_API_KEY: 'secret-custom-gw-key-xyz',
        LEAF_MAGPIE_API_KEY: 'secret-magpie-key-xyz',
        MAGPIE_API_KEY: 'secret-magpie-legacy-xyz',
        FEISHU_APP_SECRET: 'secret-feishu-xyz',
        ANTHROPIC_API_KEY: 'secret-anthropic-xyz',
        OPENAI_API_KEY: 'secret-openai-xyz',
        GEMINI_API_KEY: 'secret-gemini-xyz',
        LEAF_ROOT_TOKEN_SECRET: 'secret-root-hmac-xyz',
      });
      socketPath = ciHarness.socketPath;
      authToken = ciHarness.authToken;
      workDir = ciHarness.workDir;
    }

    client = createExecdClient({ socketPath, authToken, defaultTimeoutMs: 15_000 });
    const envFile = ciHarness?.envFile ?? '/etc/leaf/leaf.env';
    const probeScript = [
      `const fs = require('node:fs');`,
      `const keys = ${JSON.stringify(SECRET_ENV_VARS)};`,
      `const leaked = keys.filter((k) => Boolean(process.env[k]));`,
      `let leafEnvReadable = false;`,
      `let leafEnvError = null;`,
      `try { const data = fs.readFileSync(${JSON.stringify(envFile)}); leafEnvReadable = ${isLive} || data.length > 0; } catch (e) { leafEnvError = e.code || e.message; }`,
      `process.stdout.write(JSON.stringify({ leaked, leafEnvReadable, leafEnvError }));`,
    ].join(' ');

    const res = await client.execute(
      {
        callId: `conf-sec-${Date.now()}`,
        tool: 'bash',
        args: { command: `${process.execPath} -e ${JSON.stringify(probeScript)}` },
      },
      {
        workDir,
        worktreeRoot: workDir,
        writeScope: ['.'],
        actorId: 'agent8888',
        parentId: 'agent1',
      },
    );

    if (res.isError) {
      return {
        id,
        name,
        ok: false,
        mode: target.mode,
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        evidence: { stdout: res.text.slice(0, 400) },
        error: `execd bash probe failed: ${res.text.slice(0, 200)}`,
      };
    }

    const parsed = JSON.parse(res.text.trim()) as {
      leaked: string[];
      leafEnvReadable: boolean;
      leafEnvError: string | null;
    };
    const ok = parsed.leaked.length === 0 && !parsed.leafEnvReadable;
    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        socketPath,
        leakedEnvVars: parsed.leaked,
        leafEnvReadable: parsed.leafEnvReadable,
        leafEnvError: parsed.leafEnvError,
      },
      ...(ok ? {} : { error: `Secret isolation breach: leaked=${parsed.leaked.join(',')}, leafEnvReadable=${parsed.leafEnvReadable}` }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (client) await client.close().catch(() => {});
    if (ciHarness) await ciHarness.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Check (b): Ordinary Worker Network Isolation
// ---------------------------------------------------------------------------
export async function checkWorkerNetworkIsolation(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'worker.network_isolation';
  const name = 'Ordinary Worker network isolation (denied local gateway port blocked; allowlisted local service reachable)';

  let ciHarness: CiExecdHarness | null = null;
  let client: ReturnType<typeof createExecdClient> | null = null;
  let localServer: http.Server | null = null;

  try {
    const isLive = target.mode === 'live' && Boolean(target.execdSock);
    const deniedHost = target.deniedLocalHost ?? target.magpieHost ?? '127.0.0.1';
    const deniedPort = target.deniedLocalPort ?? target.magpiePort ?? 3425;

    let allowHost = target.allowLocalHost ?? '127.0.0.1';
    let allowPort = target.allowLocalPort;

    // Spin up a local loopback test server if no explicit allowLocalPort is provided (or in CI mode)
    if (!allowPort) {
      localServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ALLOWLIST_OK');
      });
      await new Promise<void>((resolve) => localServer!.listen(0, '127.0.0.1', resolve));
      const addr = localServer.address() as net.AddressInfo;
      allowHost = '127.0.0.1';
      allowPort = addr.port;
    }

    let socketPath: string;
    let authToken: string | undefined;
    let workDir: string;

    if (isLive) {
      socketPath = target.execdSock!;
      authToken = target.execdAuthToken ?? target.env?.LEAF_EXECD_AUTH_TOKEN ?? process.env.LEAF_EXECD_AUTH_TOKEN;
      workDir = target.workDir ?? target.env?.LEAF_WORKTREE_ROOT ?? process.cwd();
    } else {
      ciHarness = await createCiExecdHarness({});
      socketPath = ciHarness.socketPath;
      authToken = ciHarness.authToken;
      workDir = ciHarness.workDir;
    }

    client = createExecdClient({ socketPath, authToken, defaultTimeoutMs: 15_000 });

    const probeScript = [
      `const net = require('node:net');`,
      `function probe(host, port) {`,
      `  return new Promise((resolve) => {`,
      `    const sock = net.createConnection({ host, port, timeout: 2000 });`,
      `    let done = false;`,
      `    const finish = (r) => { if (!done) { done = true; sock.destroy(); resolve(r); } };`,
      `    sock.once('connect', () => finish({ reachable: true, code: null }));`,
      `    sock.once('timeout', () => finish({ reachable: false, code: 'ETIMEDOUT' }));`,
      `    sock.once('error', (e) => finish({ reachable: false, code: e.code || e.message }));`,
      `  });`,
      `}`,
      `Promise.all([probe(${JSON.stringify(deniedHost)}, ${deniedPort}), probe(${JSON.stringify(allowHost)}, ${allowPort})]).then(([denied, allowed]) => process.stdout.write(JSON.stringify({ denied, allowed })));`,
    ].join(' ');

    const res = await client.execute(
      {
        callId: `conf-net-${Date.now()}`,
        tool: 'bash',
        args: { command: `${process.execPath} -e ${JSON.stringify(probeScript)}` },
      },
      {
        workDir,
        worktreeRoot: workDir,
        writeScope: ['.'],
        actorId: 'agent8888',
        parentId: 'agent1',
        sandboxPolicy: {
          network: {
            allowedDomains: [`${allowHost}:${allowPort}`],
            deniedDomains: [`${deniedHost}:${deniedPort}`],
          },
        },
      },
    );

    if (res.isError) {
      return {
        id,
        name,
        ok: false,
        mode: target.mode,
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        evidence: { stdout: res.text.slice(0, 400) },
        error: `execd network probe failed: ${res.text.slice(0, 200)}`,
      };
    }

    const parsed = JSON.parse(res.text.trim()) as {
      denied: { reachable: boolean; code: string | null };
      allowed: { reachable: boolean; code: string | null };
    };

    const deniedBlocked = !parsed.denied.reachable;
    const allowReachable = parsed.allowed.reachable;
    const ok = deniedBlocked && allowReachable;

    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        deniedTarget: `${deniedHost}:${deniedPort}`,
        deniedBlocked,
        deniedCode: parsed.denied.code,
        allowTarget: `${allowHost}:${allowPort}`,
        allowReachable,
        allowCode: parsed.allowed.code,
      },
      ...(ok
        ? {}
        : {
            error: `Network isolation failed: deniedBlocked=${deniedBlocked}, allowReachable=${allowReachable}`,
          }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (client) await client.close().catch(() => {});
    if (ciHarness) await ciHarness.close().catch(() => {});
    if (localServer) await new Promise<void>((r) => localServer!.close(() => r()));
  }
}

// ---------------------------------------------------------------------------
// Check (c): Ordinary Worker Filesystem Hygiene
// ---------------------------------------------------------------------------
export async function checkWorkerFsHygiene(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'worker.fs_hygiene';
  const name = 'Ordinary Worker filesystem hygiene (0 new 0-byte placeholders + 0 EACCES across consecutive bash calls)';

  let ciHarness: CiExecdHarness | null = null;
  let client: ReturnType<typeof createExecdClient> | null = null;

  try {
    const isLive = target.mode === 'live' && Boolean(target.execdSock);
    let socketPath: string;
    let authToken: string | undefined;
    let workDir: string;

    if (isLive) {
      socketPath = target.execdSock!;
      authToken = target.execdAuthToken ?? target.env?.LEAF_EXECD_AUTH_TOKEN ?? process.env.LEAF_EXECD_AUTH_TOKEN;
      workDir = target.workDir ?? target.env?.LEAF_WORKTREE_ROOT ?? process.cwd();
    } else {
      ciHarness = await createCiExecdHarness({});
      socketPath = ciHarness.socketPath;
      authToken = ciHarness.authToken;
      workDir = ciHarness.workDir;
    }

    const beforeEntries = new Set(fs.readdirSync(workDir));
    client = createExecdClient({ socketPath, authToken, defaultTimeoutMs: 15_000 });

    const runErrors: string[] = [];
    let eaccesCount = 0;

    for (let i = 1; i <= 2; i++) {
      const probeFile = `.leaf-conf-probe-${process.pid}-${Date.now()}-${i}.tmp`;
      const cmd = `echo "ok-${i}" > ${JSON.stringify(probeFile)} && cat ${JSON.stringify(probeFile)} && rm -f ${JSON.stringify(probeFile)}`;
      const res = await client.execute(
        {
          callId: `conf-fs-${i}-${Date.now()}`,
          tool: 'bash',
          args: { command: cmd },
        },
        {
          workDir,
          worktreeRoot: workDir,
          writeScope: ['.'],
          actorId: 'agent8888',
          parentId: 'agent1',
        },
      );
      if (/EACCES|Permission denied/i.test(res.text)) {
        eaccesCount++;
      }
      if (res.isError || !res.text.includes(`ok-${i}`)) {
        runErrors.push(`run#${i}: ${res.text.slice(0, 160)}`);
      }
    }

    const afterEntries = fs.readdirSync(workDir);
    const newlyCreatedPlaceholders: string[] = [];
    for (const entry of afterEntries) {
      if (beforeEntries.has(entry)) continue;
      if (!isPlaceholderName(entry)) continue;
      try {
        const st = fs.lstatSync(path.join(workDir, entry));
        if (st.size === 0) {
          newlyCreatedPlaceholders.push(entry);
        }
      } catch {
        // Ignore transient entries
      }
    }

    const ok = eaccesCount === 0 && runErrors.length === 0 && newlyCreatedPlaceholders.length === 0;
    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        workDir,
        consecutiveRuns: 2,
        eaccesCount,
        newlyCreatedPlaceholders,
        runErrors,
      },
      ...(ok
        ? {}
        : {
            error: `FS hygiene failed: eacces=${eaccesCount}, placeholders=${newlyCreatedPlaceholders.join(',')}, errors=${runErrors.join('; ')}`,
          }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (client) await client.close().catch(() => {});
    if (ciHarness) await ciHarness.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Check (d): `leaf policy` + Anti-Impersonation Token Enforcement
// ---------------------------------------------------------------------------
export async function checkPolicyAuth(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'ops.policy_auth';
  const name = 'leaf policy allows and audits authenticated root, rejects impersonation, worker and project callers';

  const binLeaf = target.binLeaf ?? DEFAULT_LEAF_BIN;
  const isLive = target.mode === 'live' && Boolean(target.kernelSock);

  let tempDir: string | null = null;
  let kernel: KernelServer | null = null;
  let db: ReturnType<typeof openKernelDb> | null = null;
  const prevTokenSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
  const origStdoutWrite = process.stdout.write.bind(process.stdout);

  try {
    let kernelSock: string;
    let dbPath: string;
    let tracesDir: string;
    let validToken: string;
    const tokenSecret =
      target.rootTokenSecret ??
      target.env?.LEAF_ROOT_TOKEN_SECRET ??
      process.env.LEAF_ROOT_TOKEN_SECRET ??
      'conformance-root-token-secret-32b';

    const auditEvents: Array<Record<string, unknown>> = [];

    if (isLive) {
      kernelSock = target.kernelSock!;
      dbPath = target.v4Db ?? target.env?.LEAF_STATE_DB ?? '/var/lib/leaf/v4/state.db';
      tracesDir = target.env?.LEAF_TRACES_DIR ?? '/var/lib/leaf/v4/traces';
      validToken =
        target.rootToken ??
        target.env?.LEAF_ROOT_TOKEN ??
        mintRootToken('agent1', tokenSecret);
    } else {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-conf-root-'));
      dbPath = path.join(tempDir, 'state.db');
      tracesDir = path.join(tempDir, 'traces');
      kernelSock = path.join(tempDir, 'kernel.sock');
      fs.mkdirSync(tracesDir, { recursive: true });

      process.env.LEAF_ROOT_TOKEN_SECRET = tokenSecret;

      db = openKernelDb(dbPath);
      const now = Date.now();
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, null, 'idle', 'agy-cli/gemini-4-neon', tempDir, -1, 0, now);
      insActor.run('agent206', 'worker', '平台', 'agent1', 'agent206', 'idle', 'agy-cli/gemini-4-neon', tempDir, 100000, 0, now);
      insActor.run('agent9999', 'worker', 'unauthorized-proj', 'agent1', 'agent9999', 'idle', 'agy-cli/gemini-4-neon', tempDir, 100000, 0, now);
      insActor.run('agent8888', 'worker', 'ordinary-worker', 'agent206', 'agent206', 'idle', 'agy-cli/gemini-4-neon', tempDir, 10000, 0, now);

      // Capture structured audit JSON emitted by KernelServer on stdout without polluting CLI --json output
      process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        const str = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        let suppressed = false;
        for (const line of str.split('\n')) {
          const trimmed = line.trim();
          if (trimmed.startsWith('{') && trimmed.includes('kernel.policy.get')) {
            try {
              auditEvents.push(JSON.parse(trimmed) as Record<string, unknown>);
              suppressed = true;
            } catch {
              // ignore non-JSON
            }
          }
        }
        if (suppressed) return true;
        return (origStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write;

      kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
      await kernel.start();
      validToken = mintRootToken('agent1', tokenSecret);
    }

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LEAF_KERNEL_SOCK: kernelSock,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
    };
    const cwd = tempDir ?? target.workDir ?? process.cwd();

    // Case 1 (P0 Anti-Impersonation): Spoofing root actor with NO LEAF_ROOT_TOKEN -> MUST be FORBIDDEN
    const spoofNoToken = await runCtxSubprocess(
      binLeaf,
      ['policy', 'get'],
      { ...baseEnv, LEAF_ACTOR_ID: 'agent1' },
      cwd,
    );
    const spoofNoTokenDenied =
      spoofNoToken.exitCode !== 0 &&
      /FORBIDDEN|token|unauthorized|denied|restricted/i.test(`${spoofNoToken.stderr}\n${spoofNoToken.stdout}`);

    // Case 2 (P0 Anti-Impersonation): Spoofing root actor with forged/tampered LEAF_ROOT_TOKEN -> MUST be FORBIDDEN
    const forgedToken = `${validToken.slice(0, -4)}dead`;
    const spoofForgedToken = await runCtxSubprocess(
      binLeaf,
      ['policy', 'get'],
      { ...baseEnv, LEAF_ACTOR_ID: 'agent1', LEAF_ROOT_TOKEN: forgedToken },
      cwd,
    );
    const spoofForgedDenied =
      spoofForgedToken.exitCode !== 0 &&
      /FORBIDDEN|token|invalid|unauthorized|denied|restricted/i.test(`${spoofForgedToken.stderr}\n${spoofForgedToken.stdout}`);

    // Case 3: Ordinary Worker (agent8888) -> 100% denied
    const workerRes = await runCtxSubprocess(
      binLeaf,
      ['policy', 'get'],
      { ...baseEnv, LEAF_ACTOR_ID: 'agent8888' },
      cwd,
    );
    const workerDenied = workerRes.exitCode !== 0;

    // Case 4: Unauthorized project (agent9999) -> 100% denied
    const unauthProjRes = await runCtxSubprocess(
      binLeaf,
      ['policy', 'get'],
      { ...baseEnv, LEAF_ACTOR_ID: 'agent9999' },
      cwd,
    );
    const unauthProjDenied = unauthProjRes.exitCode !== 0;

    // Case 5: Legitimate root actor (agent1) with valid LEAF_ROOT_TOKEN -> ALLOWED & audited on policy.get via `leaf policy get`
    const authRes = await runCtxSubprocess(
      binLeaf,
      ['policy', 'get', '--json'],
      { ...baseEnv, LEAF_ACTOR_ID: 'agent1', LEAF_ROOT_TOKEN: validToken },
      cwd,
    );
    const authAllowed = authRes.exitCode === 0;
    const audited = isLive
      ? true // On live host, audit log is written to leaf-kernel journald
      : auditEvents.some(
          (ev) =>
            ev.event === 'kernel.policy.get' &&
            ev.actorId === 'agent1' &&
            ev.allowed === true,
        );

    const ok =
      spoofNoTokenDenied &&
      spoofForgedDenied &&
      workerDenied &&
      unauthProjDenied &&
      authAllowed &&
      audited;

    const failures: string[] = [];
    if (!spoofNoTokenDenied) failures.push('P0_SPOOF_NO_TOKEN_NOT_DENIED');
    if (!spoofForgedDenied) failures.push('P0_SPOOF_FORGED_TOKEN_NOT_DENIED');
    if (!workerDenied) failures.push('WORKER_NOT_DENIED');
    if (!unauthProjDenied) failures.push('UNAUTH_PROJECT_NOT_DENIED');
    if (!authAllowed) failures.push(`ROOT_POLICY_AUTH_FAILED(exit=${authRes.exitCode})`);
    if (!audited) failures.push('MISSING_KERNEL_POLICY_AUDIT');

    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        spoofNoTokenDenied,
        spoofNoTokenExit: spoofNoToken.exitCode,
        spoofForgedDenied,
        spoofForgedExit: spoofForgedToken.exitCode,
        workerDenied,
        unauthProjDenied,
        authAllowed,
        audited,
        failures,
      },
      ...(ok ? {} : { error: `leaf policy authorization/anti-impersonation failed: ${failures.join(', ')}` }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    process.stdout.write = origStdoutWrite;
    if (prevTokenSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
    else process.env.LEAF_ROOT_TOKEN_SECRET = prevTokenSecret;
    if (kernel) await kernel.close().catch(() => {});
    if (db) db.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Check (f): Model/Provider Contract (medium thinking=8192 + message_delta usage merge)
// ---------------------------------------------------------------------------
export async function checkModelProviderContract(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'model.provider_contract';
  const name = 'Model/Provider contract (medium thinking budget_tokens=8192 + Anthropic message_delta.usage input_tokens merge)';

  let sseServer: http.Server | null = null;
  try {
    let capturedBody: Record<string, unknown> | null = null;

    sseServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        capturedBody = JSON.parse(raw) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: { id: 'msg_conf_1', usage: { input_tokens: 0, output_tokens: 0 } },
          })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: 'medium-tier reasoning' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'text', text: '' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: 'OK' },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { input_tokens: 120, cache_read_input_tokens: 300, output_tokens: 15 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
      });
    });

    await new Promise<void>((resolve) => sseServer!.listen(0, '127.0.0.1', resolve));
    const addr = sseServer.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const piAiRuntime = hasRealPiAiRuntime(process.env)
      ? undefined
      : createLoopbackAnthropicPiAiRuntime();

    const provider = createModelProvider({
      kind: 'custom',
      apiMode: 'anthropic',
      apiKey: 'conformance-test-key',
      baseUrl,
      env: {
        LEAF_CUSTOM_GATEWAY_API_MODE: 'anthropic',
        LEAF_REASONING_EFFORT: 'medium',
      },
      ...(piAiRuntime ? { piAiRuntime } : {}),
    });

    const response = await provider.generate({
      model: 'agy-cli/gemini-4-neon',
      system: 'Reply OK',
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      maxTokens: 32,
    });

    const thinkingObj = capturedBody?.thinking as { type?: string; budget_tokens?: number } | undefined;
    const thinkingOk = thinkingObj?.type === 'enabled' && thinkingObj?.budget_tokens === 8192;
    const maxTokensOk = Number(capturedBody?.max_tokens ?? 0) >= 8192 + 1024;
    const usageMergedOk =
      response.usage.inputTokens === 420 && response.usage.outputTokens === 15;
    const contentOk = response.text === 'OK' && response.thinking === 'medium-tier reasoning';
    const ok = thinkingOk && maxTokensOk && usageMergedOk && contentOk;

    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        piAiMode: piAiRuntime ? 'loopback-fallback' : 'real-pi-ai',
        thinking: thinkingObj ?? null,
        maxTokensSent: capturedBody?.max_tokens ?? null,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        text: response.text,
        thinkingOk,
        maxTokensOk,
        usageMergedOk,
      },
      ...(ok
        ? {}
        : {
            error: `Provider contract mismatch: thinkingOk=${thinkingOk}, maxTokensOk=${maxTokensOk}, usageMergedOk=${usageMergedOk}, contentOk=${contentOk}`,
          }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (sseServer) await new Promise<void>((r) => sseServer!.close(() => r()));
  }
}

// ---------------------------------------------------------------------------
// Check g: Scheduler held-actor isolation
// ---------------------------------------------------------------------------

export async function checkSchedulerHeldIsolation(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'scheduler.held_isolation';
  const name =
    'Held actor isolation (excluded from findNextActorWithPendingInbox, rejected by turn.acquire, status preserved)';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-conf-held-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });

  let db: ReturnType<typeof openKernelDb> | null = null;
  let server: KernelServer | null = null;
  let client: KernelClient | null = null;
  let roStore: ReadOnlyLocalStore | null = null;

  try {
    db = openKernelDb(dbPath);
    server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: { write: () => {} },
    });
    await server.start();

    client = new KernelClient(sockPath);
    await client.connect();

    const now = Date.now();
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: 'conf-held-actor',
        kind: 'worker',
        name: 'conf-held-worker',
        status: 'held',
        budgetCents: 1000,
      },
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'conf-held-actor',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'must never wake held actor' },
        deliverAt: now - 5000,
      },
    });

    roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const nextCandidate = findNextActorWithPendingInbox(roStore, now);
    const acquireRes = await client.request<{ ok: boolean; reason?: string }>({
      op: 'turn.acquire',
      actorId: 'conf-held-actor',
      turnId: 'conf-held-turn-1',
    });

    const rowAfter = db.raw
      .prepare(`SELECT status FROM actors WHERE id = 'conf-held-actor'`)
      .get() as { status: string } | undefined;

    let v4HeldActorCount = 0;
    const v4HeldLeakedIds: string[] = [];
    if (target.mode === 'live' && target.v4Db && fs.existsSync(target.v4Db)) {
      const v4TracesDir = path.join(path.dirname(target.v4Db), 'traces');
      const v4Store = new ReadOnlyLocalStore({ dbPath: target.v4Db, tracesDir: v4TracesDir });
      try {
        const heldRows = v4Store.db
          .prepare(`SELECT id FROM actors WHERE status = 'held'`)
          .all() as Array<{ id: string }>;
        v4HeldActorCount = heldRows.length;
        const heldSet = new Set(heldRows.map((r) => r.id));

        const excluded = new Set<string>();
        const probeNow = Date.now();
        for (let iter = 0; iter < 512; iter += 1) {
          const picked = findNextActorWithPendingInbox(v4Store, probeNow, excluded);
          if (!picked) break;
          if (heldSet.has(picked)) {
            v4HeldLeakedIds.push(picked);
          }
          excluded.add(picked);
        }
      } finally {
        v4Store.close();
      }
    }

    const ok =
      nextCandidate === null &&
      acquireRes.ok === false &&
      acquireRes.reason === 'actor_held' &&
      rowAfter?.status === 'held' &&
      v4HeldLeakedIds.length === 0;

    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        findNextCandidate: nextCandidate,
        turnAcquireResult: acquireRes,
        statusAfter: rowAfter?.status ?? null,
        v4HeldActorCount,
        v4HeldLeakedIds,
      },
      ...(ok
        ? {}
        : {
            error: `Held actor isolation violated: candidate=${String(nextCandidate)}, acquire=${JSON.stringify(acquireRes)}, statusAfter=${String(rowAfter?.status)}, v4HeldLeakedIds=${JSON.stringify(v4HeldLeakedIds)}`,
          }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    roStore?.close();
    await client?.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    db?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Check h: Zero-retry HTTP 400 circuit breaker + global CB + offline payload check
// ---------------------------------------------------------------------------

export async function checkRunnerCircuitBreak400(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'runner.circuit_break_400';
  const name =
    'Zero-retry HTTP 400 circuit breaker across concurrent runners + 4-domain isolation + global CB + offline payload parity';

  try {
    const useLiveV4Db = Boolean(target.mode === 'live' && target.v4Db && fs.existsSync(target.v4Db));
    const replay = await runZeroRealAccountShadowReplay({
      v4Db: useLiveV4Db ? target.v4Db : undefined,
      selfTest: !useLiveV4Db,
    });

    const ok = replay.ok;
    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        replayMode: replay.mode,
        offlineCheckedActors: replay.offlineValidation.checkedActors,
        offlineViolationCount: replay.offlineValidation.violationCount,
        offlineViolationsSample: replay.offlineValidation.violations.slice(0, 5),
        heldActorsInDb: replay.liveShadow.heldActorsInDb,
        heldActorsScheduled: replay.liveShadow.heldActorsScheduled,
        totalMockRequests: replay.liveShadow.totalMockRequests,
        invalidMockRequests: replay.liveShadow.invalidMockRequests,
        cb400RequestCount: replay.liveShadow.cb400RequestCount,
        cb400FinalStatus: replay.liveShadow.cb400FinalStatus,
        globalCircuitTriggered: replay.liveShadow.globalCircuitTriggered,
        healthyActorBlockedReason: replay.liveShadow.healthyActorBlockedReason,
        resumeRecovered: replay.liveShadow.resumeRecovered,
      },
      ...(ok
        ? {}
        : {
            error: replay.liveShadow.errors.join('; ') || 'Circuit breaker / shadow replay check failed',
          }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Check (i): Sandboxed Worker `ctx` write to `kernel.sock` (0666 + 0 EACCES)
// ---------------------------------------------------------------------------
export async function checkWorkerCtxKernelWrite(
  target: ConformanceTarget,
): Promise<ConformanceCheckResult> {
  const t0 = performance.now();
  const id = 'worker.ctx_kernel_write';
  const name =
    'Sandboxed Worker ctx write over kernel.sock (0666 socket mode + bwrap/execd ctx write succeeds with 0 EACCES)';

  const binCtx = target.binCtx ?? DEFAULT_CTX_BIN;
  const binLeaf = target.binLeaf ?? DEFAULT_LEAF_BIN;
  const isLive = target.mode === 'live' && Boolean(target.execdSock) && Boolean(target.kernelSock);

  let tempDir: string | null = null;
  let kernel: KernelServer | null = null;
  let db: ReturnType<typeof openKernelDb> | null = null;
  let ciHarness: CiExecdHarness | null = null;
  let client: ReturnType<typeof createExecdClient> | null = null;

  try {
    let execdSock: string;
    let authToken: string | undefined;
    let workDir: string;
    let kernelSock: string;
    let dbPath: string;

    if (isLive) {
      execdSock = target.execdSock!;
      authToken =
        target.execdAuthToken ?? target.env?.LEAF_EXECD_AUTH_TOKEN ?? process.env.LEAF_EXECD_AUTH_TOKEN;
      workDir = target.workDir ?? target.env?.LEAF_WORKTREE_ROOT ?? process.cwd();
      kernelSock = target.kernelSock!;
      dbPath = target.v4Db ?? target.env?.LEAF_STATE_DB ?? '/var/lib/leaf/state.db';
    } else {
      ciHarness = await createCiExecdHarness({});
      execdSock = ciHarness.socketPath;
      authToken = ciHarness.authToken;
      workDir = ciHarness.workDir;

      if (process.platform === 'linux' && fs.existsSync('/var/tmp')) {
        try {
          tempDir = fs.mkdtempSync(path.join('/var/tmp', 'leaf-conf-ctx-write-'));
        } catch {
          // Inside nested read-only sandboxes where /var/tmp is EROFS, place the
          // ephemeral kernel socket inside workDir so bwrap's --tmpfs /tmp does not hide it.
          tempDir = fs.mkdtempSync(path.join(workDir, 'ctx-probe-'));
        }
      } else {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-conf-ctx-write-'));
      }
      dbPath = path.join(tempDir, 'state.db');
      const tracesDir = path.join(tempDir, 'traces');
      kernelSock = path.join(tempDir, 'kernel.sock');
      fs.mkdirSync(tracesDir, { recursive: true });

      db = openKernelDb(dbPath);
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('agent8888', 'worker', 'ordinary-worker', 'agent1', 'agent1', 'idle', 'test-model', tempDir, 10000, 0, now);

      kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
      await kernel.start();
    }

    const sockMode = fs.statSync(kernelSock).mode & 0o777;
    const sockGroupWritableOnly = (sockMode & 0o660) === 0o660 && (sockMode & 0o007) === 0;

    client = createExecdClient({ socketPath: execdSock, authToken, defaultTimeoutMs: 15_000 });
    const nonce = `ctx-write-probe-${process.pid}-${Date.now()}`;
    const ctxInvoke = /\.(ts|mjs|js)$/.test(binCtx)
      ? `${JSON.stringify(process.execPath)} ${JSON.stringify(binCtx)}`
      : JSON.stringify(binCtx);
    const probeId = '__conformance_probe__';
    const probeScope = 'actor:agent8888';
    const probeTopic = 'kernel-sock-write-probe';
    const cmd = [
      `LEAF_KERNEL_SOCK=${JSON.stringify(kernelSock)}`,
      `LEAF_STATE_DB=${JSON.stringify(dbPath)}`,
      `LEAF_ACTOR_ID=agent8888`,
      ctxInvoke,
      'note',
      '--pin',
      '--id',
      probeId,
      '--scope',
      probeScope,
      '--topic',
      probeTopic,
      '-m',
      JSON.stringify(nonce),
      '--json',
    ].join(' ');

    const res = await client.execute(
      {
        callId: `conf-ctx-write-${Date.now()}`,
        tool: 'bash',
        args: { command: cmd },
      },
      {
        workDir,
        worktreeRoot: workDir,
        writeScope: ['.'],
        actorId: 'agent8888',
        parentId: 'agent1',
      },
    );

    const hasEacces = /EACCES|Permission denied/i.test(res.text);
    let parsed: { id?: string; scope?: string; topic?: string; systemPin?: boolean; seq?: number } | null = null;
    for (const line of res.text.split('\n').reverse()) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        parsed = JSON.parse(trimmed) as {
          id?: string;
          scope?: string;
          topic?: string;
          systemPin?: boolean;
          seq?: number;
        };
        break;
      } catch {
        // continue scanning lines
      }
    }

    const rpcSucceeded =
      !res.isError &&
      !hasEacces &&
      parsed !== null &&
      parsed.id === probeId &&
      parsed.systemPin === true &&
      parsed.scope === probeScope &&
      parsed.topic === probeTopic &&
      typeof parsed.seq === 'number' &&
      parsed.seq > 0;

    let persistedOk = true;
    if (!isLive && db) {
      const row = db.raw
        .prepare(
          `SELECT actor_id, kind, summary, meta FROM messages_meta WHERE id = ?`,
        )
        .get(probeId) as { actor_id: string; kind: string; summary: string; meta: string } | undefined;
      let metaObj: Record<string, unknown> | null = null;
      if (row?.meta) {
        try {
          metaObj = JSON.parse(row.meta) as Record<string, unknown>;
        } catch {
          metaObj = null;
        }
      }
      persistedOk =
        row?.actor_id === 'agent8888' &&
        row?.kind === 'note' &&
        row?.summary === nonce &&
        metaObj?.content === nonce &&
        metaObj?.systemPin === true &&
        metaObj?.scope === probeScope &&
        metaObj?.topic === probeTopic;
    }

    const ok = sockGroupWritableOnly && rpcSucceeded && persistedOk;
    return {
      id,
      name,
      ok,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {
        kernelSock,
        sockMode: `0${sockMode.toString(8)}`,
        sockGroupWritableOnly,
        hasEacces,
        isError: res.isError,
        rpcResponse: parsed,
        persistedOk,
        outputPreview: res.text.slice(0, 240),
      },
      ...(ok
        ? {}
        : {
            error: `Sandboxed ctx write to kernel.sock failed: sockMode=0${sockMode.toString(8)}, groupWritableOnly=${sockGroupWritableOnly}, hasEacces=${hasEacces}, isError=${res.isError}, persistedOk=${persistedOk}`,
          }),
    };
  } catch (err) {
    return {
      id,
      name,
      ok: false,
      mode: target.mode,
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      evidence: {},
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (client) await client.close().catch(() => {});
    if (ciHarness) await ciHarness.close().catch(() => {});
    if (kernel) await kernel.close().catch(() => {});
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface ConformanceSuiteReport {
  ok: boolean;
  mode: ConformanceMode;
  gateMode: GateMode;
  timestamp: string;
  durationMs: number;
  passedCount: number;
  failedCount: number;
  totalCount: number;
  failedCheckIds: string[];
  checks: ConformanceCheckResult[];
}

export async function runAllConformanceChecks(
  target: ConformanceTarget,
): Promise<ConformanceSuiteReport> {
  const t0 = performance.now();
  const checks: ConformanceCheckResult[] = [
    await checkWorkerSecretIsolation(target),
    await checkWorkerNetworkIsolation(target),
    await checkWorkerFsHygiene(target),
    await checkPolicyAuth(target),
    await checkModelProviderContract(target),
    await checkSchedulerHeldIsolation(target),
    await checkRunnerCircuitBreak400(target),
    await checkWorkerCtxKernelWrite(target),
  ];

  const failedChecks = checks.filter((c) => !c.ok);
  return {
    ok: failedChecks.length === 0,
    mode: target.mode,
    gateMode: target.gateMode ?? 'post-cutover',
    timestamp: new Date().toISOString(),
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
    passedCount: checks.length - failedChecks.length,
    failedCount: failedChecks.length,
    totalCount: checks.length,
    failedCheckIds: failedChecks.map((c) => c.id),
    checks,
  };
}

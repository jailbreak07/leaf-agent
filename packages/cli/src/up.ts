import { statSync } from 'node:fs';
import path from 'node:path';
import {
  assertRuntimeResource,
  installGracefulShutdownListener,
  isSameOrWithinDir,
  readDesktopLanPassphrase,
  readEnvVar,
  type GracefulShutdownProcess,
} from '../../platform/src/index.ts';
import {
  buildLeafStackEnv,
  hasForeignLeafInstanceEnv,
  loadLeafUpConfig,
  type LeafUpOverrides,
} from './config.ts';
import type { LocalInlineReadyInfo } from './local-inline.ts';
import type { RunningLeafStack } from './supervisor.ts';

const PAIRED_STDIN_SIGTERM_GRACE_MS = 250;

export function installUpEscalatingShutdownListener(
  onStop: (signal: string, isEscalation: boolean) => void,
  opts: {
    now?: () => number;
    pairedSigTermGraceMs?: number;
    env?: NodeJS.ProcessEnv;
    proc?: GracefulShutdownProcess;
  } = {},
): () => void {
  const proc: GracefulShutdownProcess = opts.proc ?? process;
  const now = opts.now ?? Date.now;
  const pairedGraceMs = opts.pairedSigTermGraceMs ?? PAIRED_STDIN_SIGTERM_GRACE_MS;
  let drainStartedAt = 0;
  let startedByStdin = false;
  let pairedSigTermIgnored = false;
  let escalationAttached = false;

  const onEscalation = (sig: 'SIGTERM' | 'SIGINT') => {
    if (
      startedByStdin &&
      !pairedSigTermIgnored &&
      sig === 'SIGTERM' &&
      now() - drainStartedAt < pairedGraceMs
    ) {
      pairedSigTermIgnored = true;
      return;
    }
    onStop(sig, true);
  };
  const onSigTermEscalate = () => onEscalation('SIGTERM');
  const onSigIntEscalate = () => onEscalation('SIGINT');

  const uninstall = installGracefulShutdownListener(
    (sig) => {
      drainStartedAt = now();
      startedByStdin = sig !== 'SIGTERM' && sig !== 'SIGINT';
      pairedSigTermIgnored = false;
      if (!escalationAttached) {
        escalationAttached = true;
        proc.on('SIGTERM', onSigTermEscalate);
        proc.on('SIGINT', onSigIntEscalate);
      }
      onStop(sig, false);
    },
    {
      ...(opts.env ? { env: opts.env } : {}),
      proc,
    },
  );

  return () => {
    uninstall();
    if (escalationAttached) {
      proc.off('SIGTERM', onSigTermEscalate);
      proc.off('SIGINT', onSigIntEscalate);
    }
  };
}

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function isLoopbackGatewayHost(address: string | undefined | null): boolean {
  if (!address) return false;
  let normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized.startsWith('::ffff:')) {
    normalized = normalized.slice(7);
  }
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    IPV4_LOOPBACK_RE.test(normalized)
  );
}

function parseRequireAuthEnv(env: NodeJS.ProcessEnv, fallback: boolean): boolean {
  const raw = readEnvVar(env, 'LEAF_REQUIRE_AUTH');
  if (raw === undefined || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  throw new Error(`Invalid env LEAF_REQUIRE_AUTH=${JSON.stringify(raw)} (expected boolean)`);
}

export async function startLeafStack(
  overrides: LeafUpOverrides = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
  bootStartMs = performance.now(),
  opts: { signal?: AbortSignal } = {},
): Promise<RunningLeafStack> {
  const config = loadLeafUpConfig(overrides, baseEnv);
  assertRuntimeResource(config.dataDir, 'data_dir', 'server');
  assertRuntimeResource(config.stateDbPath, 'db', 'server');
  assertRuntimeResource(config.tracesDir, 'data_dir', 'server');
  assertRuntimeResource(config.socketPath, 'socket', 'server');

  // Use the exact environment that inline and multi-process stacks hand to Gateway. Reading
  // credentials or LEAF_REQUIRE_AUTH from the raw parent environment here would let a foreign
  // instance's stripped values change the preflight result and reintroduce either a guaranteed
  // 401 startup or an unauthenticated loopback server.
  const stackEnv = buildLeafStackEnv(config, baseEnv);
  const foreignInstanceEnv =
    config.explicitDataDir &&
    hasForeignLeafInstanceEnv(
      baseEnv,
      {
        dataDir: config.dataDir,
        stateDbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
      },
    );
  const isLoopbackHost = isLoopbackGatewayHost(config.gatewayHost);
  const persistedLocalLanPassphrase =
    config.mode === 'local' && !isLoopbackHost
      ? readDesktopLanPassphrase(config.dataDir)
      : undefined;
  const hasAuthCredential = Boolean(
    readEnvVar(stackEnv, 'LEAF_AUTH_PASSPHRASE')?.trim() ||
      readEnvVar(stackEnv, 'LEAF_EDITOR_TOKEN')?.trim() ||
      persistedLocalLanPassphrase,
  );
  const defaultRequireAuth =
    (config.mode === 'server' && foreignInstanceEnv) || !isLoopbackHost || hasAuthCredential;
  const requireAuth = parseRequireAuthEnv(stackEnv, defaultRequireAuth);
  if (requireAuth && !hasAuthCredential) {
    const modeCmd = `leaf up --mode ${config.mode}`;
    const localLanHint =
      config.mode === 'local' ? ' (or configure a local LAN passphrase via `leaf settings lan`)' : '';
    const err = Object.assign(
      new Error(
        `Refusing to start \`${modeCmd}\` on ${config.gatewayHost} without authentication credentials: ` +
          `Gateway enforces authentication and would reject all HTTP requests with 401. ` +
          `Set LEAF_AUTH_PASSPHRASE="<strong-passphrase>" (recommended, >= 16 characters) or LEAF_EDITOR_TOKEN${localLanHint} before starting, ` +
          `or bind locally with \`--host 127.0.0.1\` (use \`leaf up --mode local\` on 127.0.0.1 for single-machine zero-passphrase setup).`,
      ),
      { code: 'LEAF_SERVER_AUTH_REQUIRED', exitCode: 1 },
    );
    throw err;
  }

  try {
    if (config.processModel === 'inline') {
      const { startLocalInlineStack } = await import('./local-inline.ts');
      return await startLocalInlineStack(config, baseEnv, config.explicitGatewayPort, {
        bootStartMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    }

    const { startMultiProcessStack } = await import('./supervisor.ts');
    return await startMultiProcessStack(config, baseEnv, opts.signal ? { signal: opts.signal } : undefined);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    const { code, path: failedPath } = err as NodeJS.ErrnoException;
    const uid = process.getuid?.();
    if (uid === undefined || (code !== 'EACCES' && code !== 'EPERM') || !failedPath) throw err;
    if (!isSameOrWithinDir(failedPath, config.dataDir) && failedPath !== config.stateDbPath &&
        failedPath !== path.dirname(config.stateDbPath)) throw err;

    let owner: string | undefined;
    try {
      const stat = statSync(config.dataDir);
      owner = `${stat.uid}:${stat.gid}`;
    } catch { /* The parent directory may itself be inaccessible. */ }
    const identity = `${uid}:${process.getgid?.()}`;
    const container = stackEnv.LEAF_CONTAINER_ISOLATED === '1';
    const hint = container && owner !== identity
      ? 'Set LEAF_UID and LEAF_GID in .env to match the non-root volume owner and rebuild, or update volume ownership (docs/self-hosting.md).'
      : 'Check directory write and search permissions and database ownership and permissions for this account.';
    err.message += `. Data directory ${config.dataDir} owner UID:GID ${owner ?? 'unknown'}, ${container ? 'container' : 'process'} UID:GID ${identity}. ${hint}`;
    throw err;
  }
}

export async function runLeafUpCli(overrides: LeafUpOverrides = {}): Promise<number> {
  const bootAbort = new AbortController();
  let stack: RunningLeafStack | null = null;
  let earlyStopSignal: string | null = null;
  let settled = false;
  let finishRuntime: (() => void) | null = null;

  const uninstall = installUpEscalatingShutdownListener((sig, isEscalation) => {
    if (settled) return;
    if (!stack) {
      earlyStopSignal = sig;
      if (!bootAbort.signal.aborted) {
        bootAbort.abort(sig);
      }
      return;
    }
    if (isEscalation) {
      if (!overrides.json && process.stderr.isTTY) {
        process.stderr.write(`\nReceived second ${sig}, aborting in-flight turns...\n`);
      }
      void stack.stop(sig).catch(() => {});
      return;
    }
    void stack.stop(sig).then(
      () => finishRuntime?.(),
      () => finishRuntime?.(),
    );
  });

  try {
    // Node performance.now() starts at process creation, before bin/leaf.mjs and all imports.
    stack = await startLeafStack(overrides, process.env, 0, { signal: bootAbort.signal });
  } catch (err) {
    settled = true;
    uninstall();
    if (earlyStopSignal !== null || (err as { code?: unknown } | null)?.code === 'LEAF_STARTUP_ABORTED') {
      return earlyStopSignal === 'SIGINT' ? 130 : 0;
    }
    throw err;
  }

  if (earlyStopSignal !== null) {
    settled = true;
    try {
      await stack.stop(earlyStopSignal);
    } finally {
      uninstall();
    }
    return earlyStopSignal === 'SIGINT' ? 130 : 0;
  }

  const activeStack = stack;
  const useHumanBanner =
    !overrides.json &&
    Boolean(process.stdout.isTTY) &&
    'processModel' in activeStack.ready &&
    (activeStack.ready as LocalInlineReadyInfo).processModel === 'inline';

  if (!useHumanBanner && 'warnings' in activeStack.ready && Array.isArray((activeStack.ready as LocalInlineReadyInfo).warnings)) {
    for (const w of (activeStack.ready as LocalInlineReadyInfo).warnings) {
      process.stderr.write(`leaf up warning: ${w}\n`);
    }
  }
  if (useHumanBanner) {
    const { formatLocalReadyBanner } = await import('./local-inline.ts');
    process.stdout.write(formatLocalReadyBanner(activeStack.ready as LocalInlineReadyInfo));
  } else {
    process.stdout.write(`${JSON.stringify(activeStack.ready)}\n`);
  }

  let exitCode = 0;
  await new Promise<void>((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      uninstall();
      resolve();
    };
    finishRuntime = finish;
    if (activeStack.exited) {
      void activeStack.exited.then((info) => {
        if (settled) return;
        if (info.unexpected) {
          exitCode = 1;
          process.exitCode = 1;
        }
        finish();
      });
    }
  });
  return exitCode;
}

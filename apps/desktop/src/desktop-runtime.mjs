// Native IPC needs its own environment (login shell, proxy and WSS settings),
// but shares the lifetime and process group of the inline Gateway.
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.LEAF_RUNTIME_ROOT;
const entry = process.env.LEAF_DESKTOP_IPC_ENTRY;
const socket = process.env.LEAF_DESKTOP_SIDECAR_SOCK;
delete process.env.LEAF_DESKTOP_IPC_ENTRY;
delete process.env.LEAF_DESKTOP_SIDECAR_SOCK;
delete process.env.LEAF_DESKTOP_SIDECAR_AUTH_TOKEN;
if (!root || !entry || !socket) throw new Error('Missing desktop runtime resources');

const cacheHelper = path.join(root, 'bin/cli-runtime.mjs');
const { enableCliCompileCache } = await import(pathToFileURL(cacheHelper).href);
enableCliCompileCache();

const env = {
  ...process.env,
  LEAF_DESKTOP_EXIT_ON_STDIN_EOF: '1',
  // The main inline runtime performs the one login-shell probe. The IPC Worker receives its
  // completed snapshot below instead of starting a second PowerShell/zsh storm.
  LEAF_SKIP_SHELL_ENV_HYDRATE: '1',
};
delete env.LEAF_AUTH_PASSPHRASE;
delete env.LEAF_SHUTDOWN_ON_STDIN_EOF;

// Only consume the initial frame. The CLI owns subsequent shutdown messages and EOF.
async function readBootFrame() {
  const timeout = AbortSignal.timeout(10_000);
  for (;;) {
    const frame = process.stdin.read(65);
    if (frame) {
      if (!/^[a-f0-9]{64}\n$/.test(frame.toString('utf8'))) break;
      return frame;
    }
    if (process.stdin.readableEnded) break;
    await once(process.stdin, 'readable', { signal: timeout });
  }
  throw new Error('Invalid desktop IPC bootstrap frame');
}

// Strictly above ipc-transport's aligned shutdown watchdog (1s stop-accepting + 3s flush + 1s margin = 5s)
// with 500ms thread-exit headroom; idle exits still resolve immediately (<50ms) when supervision returns.
const DESKTOP_RUNTIME_SHUTDOWN_DRAIN_MS = 5_500;
const DESKTOP_RUNTIME_SHUTDOWN_MIN_TAIL_MS = 500;
const frame = await readBootFrame();
let worker;
let stopping = false;
let stoppedAt = 0;
let hardExitWatchdog;
// The first attempt can finish with a fallback, then recover minutes later. Keep the
// latest filtered snapshot for worker restarts, including updates during backoff.
const envReady = channel('leaf.inline.env.ready');
let latestSnapshot;
function forwardHydratedEnvToWorker() {
  const snapshot = { ...process.env };
  delete snapshot.LEAF_AUTH_PASSPHRASE;
  delete snapshot.LEAF_SHUTDOWN_ON_STDIN_EOF;
  latestSnapshot = { type: 'leaf.env.snapshot', env: snapshot };
  worker?.postMessage(latestSnapshot);
}
envReady.subscribe(forwardHydratedEnvToWorker);
function stop() {
  if (stopping) return;
  stopping = true;
  stoppedAt = Date.now();
  worker?.stdin.end();
  // Parent force-quit can leave runCli awaiting an unbounded operation. Arm the watchdog at the
  // first shutdown signal instead of waiting for the normal runCli finally block to execute.
  hardExitWatchdog = setTimeout(() => process.exit(1), DESKTOP_RUNTIME_SHUTDOWN_DRAIN_MS + 750);
  hardExitWatchdog.unref?.();
  envReady.unsubscribe(forwardHydratedEnvToWorker);
}
async function supervise() {
  let backoff = 200;
  while (!stopping) {
    const started = Date.now();
    const entryUrl = entry.startsWith('file:') ? new URL(entry) : pathToFileURL(entry);
    worker = new Worker(entryUrl, { env, stdin: true, argv: ['--socket', socket, '--auth-stdin'] });
    if (latestSnapshot) worker.postMessage(latestSnapshot);
    worker.on('error', err => console.error('Desktop IPC worker failed:', err.message));
    const exited = new Promise(resolve => worker.once('exit', resolve));
    worker.stdin.write(frame);
    const code = await exited;
    worker = undefined;
    if (stopping) return;
    console.error('Desktop IPC worker exited:', code);
    if (Date.now() - started > 30_000) backoff = 200;
    await delay(backoff, undefined, { ref: false });
    backoff = Math.min(5_000, backoff * 2);
  }
}
// A parent process dying closes the stdin pipe only after it is flowing. Without resume(), an
// otherwise idle readable stream can remain paused and never emit end/close.
process.stdin.resume();

const supervision = supervise();
process.stdin.once('end', stop);
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => {
    stop();
    // Preserve default termination if a signal arrives before leaf up installs its handlers.
    if (!process.listenerCount(signal)) process.exit(0);
  });
}
try {
  const { runCli } = await import(pathToFileURL(path.join(root, 'packages/cli/dist/leaf.js')).href);
  process.exitCode = await runCli(process.argv.slice(2));
} catch (err) {
  console.error(JSON.stringify({ event: 'cli.fatal', ts: Date.now(), error: err.message }));
  process.exitCode = 1;
} finally {
  stop();
  const remainingDrainMs = Math.max(
    DESKTOP_RUNTIME_SHUTDOWN_MIN_TAIL_MS,
    DESKTOP_RUNTIME_SHUTDOWN_DRAIN_MS - (Date.now() - stoppedAt),
  );
  await Promise.race([supervision, delay(remainingDrainMs, undefined, { ref: false })]);
  process.exit();
}

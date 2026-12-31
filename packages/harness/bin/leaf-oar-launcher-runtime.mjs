// Lightweight pure-ESM runtime launcher for `@botiverse/oar` ProcessEnvelope isolation.
// Keeps steady-state per-worker RSS minimal by avoiding Node 24 TypeScript type-stripping
// (`amaro` WASM) and the full `@leaf/platform` barrel on the hot path, using only `node:*`
// built-ins while preserving ProcessEnvelope identity-verified teardown, ACP NDJSON filtering,
// parent-death watchdog, and lazy fallback to full sandbox builders when needed.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function generateEnvelopeUuid() {
  const bytes = Buffer.allocUnsafe(16);
  let filled = false;
  if (process.platform !== 'win32') {
    let fd = null;
    try {
      fd = fs.openSync('/dev/urandom', 'r');
      filled = fs.readSync(fd, bytes, 0, 16, null) === 16;
    } catch {
      filled = false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }
  if (!filled) {
    const t = process.hrtime.bigint();
    bytes.writeBigUInt64BE(t, 0);
    bytes.writeUInt32BE(process.pid >>> 0, 8);
    bytes.writeUInt32BE((Math.random() * 0x100000000) >>> 0, 12);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const LEAF_OAR_ENVELOPE_SPEC_ENV = 'LEAF_OAR_ENVELOPE_SPEC';
const LEAF_OAR_NODE_BIN_ENV = 'LEAF_OAR_NODE_BIN';
const LEAF_OAR_LAUNCHER_PATH_ENV = 'LEAF_OAR_LAUNCHER_PATH';
const LEAF_ENVELOPE_ID_ENV = 'LEAF_ENVELOPE_ID';

const PARENT_POLL_INTERVAL_MS = 500;
const STDOUT_DRAIN_TIMEOUT_MS = 500;
const DEFAULT_GRACE_MS = 1_500;
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;
const FULL_RESCAN_INTERVAL_MS = 100;
const MAX_PROC_ENVIRON_BYTES = 256 * 1024;

const OAR_TEMP_FILE_FLAGS = new Set([
  '--mcp-config',
  '--system-prompt-file',
  '--append-system-prompt-file',
]);

const BWRAP_BIN_RE = /(?:^|[\/\\])bwrap(?:\.exe)?$/i;
const WINDOWS_FILE_TYPE_MASK = 0xf000;
const WINDOWS_FILE_TYPE_PIPE = 0x1000;

const INLINE_SECRET_PATTERNS = [
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
];

function redactSecretsInline(text) {
  let out = String(text ?? '');
  for (const re of INLINE_SECRET_PATTERNS) {
    out = out.replace(re, (m, prefix) => (prefix && m.startsWith(prefix) && prefix !== m ? `${prefix}[REDACTED]` : '[REDACTED]'));
  }
  return out;
}

function writeLauncherError(error) {
  const message = redactSecretsInline(error instanceof Error ? error.message : String(error));
  fs.writeSync(2, `[leaf-oar-envelope-launcher] ${message.replace(/\s+/g, ' ').slice(0, 320)}\n`);
}

function isMainModuleUrl(metaUrl) {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const metaPath = fileURLToPath(metaUrl);
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  try {
    return same(fs.realpathSync.native(argv1), fs.realpathSync.native(metaPath));
  } catch {
    return same(path.resolve(argv1), path.resolve(metaPath));
  }
}

function hasOarRpcPipe(env) {
  if (!env.OAR_PI_RPC_DIRECTORY) return false;
  try {
    const fd = fs.fstatSync(3);
    // Match @leaf/platform. Darwin uses a socket pair for RPC and a FIFO for
    // libuv wakeups. Node 24 reports isFIFO()/isSocket() as false for Windows
    // Named Pipes, while the fstat mode retains FILE_TYPE_PIPE (0x1000).
    const isWindowsNamedPipe = process.platform === 'win32' &&
      (fd.mode & WINDOWS_FILE_TYPE_MASK) === WINDOWS_FILE_TYPE_PIPE &&
      !fd.isFile() && !fd.isDirectory() && !fd.isCharacterDevice() && !fd.isSymbolicLink();
    return fd.isSocket() || (process.platform !== 'darwin' && (fd.isFIFO() || isWindowsNamedPipe));
  } catch {
    return false;
  }
}

function hasPotentialOarTempArgs(args, env) {
  if (env.OPENCODE_CONFIG_CONTENT?.trim() || env.OAR_PI_RPC_DIRECTORY?.trim()) return true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (OAR_TEMP_FILE_FLAGS.has(flag)) return true;
  }
  return false;
}

function writeMetaAtomic(metaPath, meta) {
  try {
    const tmp = `${metaPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(meta), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, metaPath);
  } catch {
    // Best-effort diagnostics write
  }
}

function writeAtomicPrivateFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now().toString(36)}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, targetPath);
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Ignore parent dir fsync errors on unsupported filesystems
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function signalExitCode(signal) {
  if (!signal) return 1;
  const sigNum = os.constants.signals[signal];
  return typeof sigNum === 'number' ? 128 + sigNum : 143;
}

function isParentDead(initialPpid) {
  if (process.ppid !== initialPpid) return true;
  if (process.platform !== 'win32' && process.ppid <= 1) return true;
  if (initialPpid > 1) {
    try {
      process.kill(initialPpid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') return true;
    }
  }
  return false;
}

export function filterAcpOutboundLine(line, filter) {
  // JSON can spell any method character with a Unicode escape.
  if (!filter.disableHostTerminal || (!line.includes('"initialize"') && !line.includes('\\u'))) return line;
  try {
    const parsed = JSON.parse(line);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.method === 'initialize' &&
      parsed.params &&
      typeof parsed.params === 'object' &&
      !Array.isArray(parsed.params)
    ) {
      const params = { ...parsed.params };
      const existingCaps =
        params.clientCapabilities &&
        typeof params.clientCapabilities === 'object' &&
        !Array.isArray(params.clientCapabilities)
          ? { ...params.clientCapabilities }
          : {};
      existingCaps.terminal = false;
      params.clientCapabilities = existingCaps;
      return JSON.stringify({ ...parsed, params });
    }
  } catch {
    // Non-JSON or malformed line — forward verbatim
  }
  return line;
}

export function filterAcpInboundLine(line, filter) {
  // Keep escaped slashes and Unicode escapes on the full JSON policy path.
  const mayCreateTerminal = filter.disableHostTerminal &&
    (line.includes('"terminal/create"') || line.includes('"terminal\\/create"'));
  const mayRequestPermission = filter.cancelPermissions &&
    (line.includes('"session/request_permission"') || line.includes('"session\\/request_permission"'));
  if (!mayCreateTerminal && !mayRequestPermission && !line.includes('\\u')) return { forwardLine: line };
  try {
    const parsed = JSON.parse(line);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.id !== undefined &&
      typeof parsed.method === 'string'
    ) {
      if (filter.disableHostTerminal && parsed.method === 'terminal/create') {
        return {
          interceptedReply: JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32601, message: 'Host terminal disabled by sandbox policy' },
          }),
        };
      }
      if (filter.cancelPermissions && parsed.method === 'session/request_permission') {
        return {
          interceptedReply: JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { outcome: { outcome: 'cancelled' } },
          }),
        };
      }
    }
  } catch {
    // Non-JSON line — forward verbatim
  }
  return { forwardLine: line };
}

// Mirror platform's createUtf8LineDecoder without loading TypeScript or the platform barrel.
const DEFAULT_MAX_STREAM_LINE_BYTES = 32 * 1024 * 1024;

// A chunk can contain several frames. Child stdout can also feed two
// destinations when we intercept permission requests and reply locally.
export function createLineForwarder(source) {
  const blocked = new Set();
  return (destination, line) => {
    if (destination.destroyed || destination.writableEnded) return;
    if (destination.write(`${line}\n`) || blocked.has(destination)) return;
    blocked.add(destination);
    source.pause();
    const resume = () => {
      destination.off('drain', resume);
      destination.off('close', resume);
      blocked.delete(destination);
      if (!blocked.size) source.resume();
    };
    destination.once('drain', resume);
    destination.once('close', resume);
  };
}

export function wireLineSplitter(stream, onLine, onEnd, options = {}) {
  const maxLineBytes = Math.max(1024, options.maxLineBytes ?? DEFAULT_MAX_STREAM_LINE_BYTES);
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let bytes = 0;
  let ended = false;

  const emit = (hasLf) => {
    if (bytes > maxLineBytes) {
      options.onOversizedLine?.(bytes + (hasLf ? 1 : 0));
    } else {
      onLine(buf.endsWith('\r') ? buf.slice(0, -1) : buf);
    }
    buf = '';
    bytes = 0;
  };
  const consume = (text) => {
    // Only scan the newly decoded chunk. Keep counting an oversized frame
    // through its LF, but never retain or forward any of its fragments.
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      const part = text.slice(start, nl === -1 ? text.length : nl);
      bytes += Buffer.byteLength(part, 'utf8');
      buf = bytes > maxLineBytes ? '' : buf + part;
      if (nl === -1) return;
      emit(true);
      start = nl + 1;
    }
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    consume(decoder.end());
    if (bytes > 0) emit(false);
    onEnd();
  };
  stream.on('data', (chunk) => {
    if (!ended) consume(typeof chunk === 'string' ? chunk : decoder.write(chunk));
  });
  stream.on('end', finish);
  stream.on('close', finish);
  stream.on('error', finish);
}

// --- Native `leaf-proc` resolution (POSIX / cross-platform) ---

export function resolveLeafProcBinary(env = process.env, platform = process.platform) {
  const exeName = platform === 'win32' ? 'leaf-proc.exe' : 'leaf-proc';
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const explicitRoot = env?.LEAF_RUNTIME_ROOT?.trim();
  const repoRoot = explicitRoot ? path.resolve(explicitRoot) : path.resolve(selfDir, '../../..');
  const candidates = [
    env?.LEAF_PROC_BIN?.trim(),
    path.join(repoRoot, 'crates', 'leaf-proc', 'target', 'release', exeName),
    path.join(repoRoot, 'crates', 'leaf-proc', 'target', 'debug', exeName),
    path.join(repoRoot, 'bin', exeName),
  ].filter(Boolean);
  const mode = platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, mode);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function normalizeNativeStdio(stdio) {
  if (!stdio || stdio === 'pipe') return { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], ownerFd: 3 };
  if (stdio === 'inherit') return { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], ownerFd: 3 };
  if (stdio === 'ignore') return { stdio: ['ignore', 'ignore', 'ignore', 'pipe'], ownerFd: 3 };
  if (Array.isArray(stdio)) {
    const padded = [...stdio];
    while (padded.length < 3) padded.push('pipe');
    const ownerFd = padded.length;
    padded.push('pipe');
    return { stdio: padded, ownerFd };
  }
  return { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], ownerFd: 3 };
}

// --- Pure-Node Linux `/proc` identity-verified envelope sweep ---

function isZombieState(state) {
  return Boolean(state && state.startsWith('Z'));
}

function parseLinuxProcStat(pid, statContent) {
  if (!Number.isInteger(pid) || pid <= 0 || !statContent) return null;
  const rparen = statContent.lastIndexOf(')');
  if (rparen === -1) return null;
  const fields = statContent.slice(rparen + 1).trim().split(/\s+/);
  if (fields.length <= 19) return null;
  const state = fields[0];
  const ppid = Number.parseInt(fields[1] ?? '', 10);
  const pgid = Number.parseInt(fields[2] ?? '', 10);
  const startTime = fields[19];
  if (!state || !Number.isFinite(ppid) || !Number.isFinite(pgid) || !startTime) return null;
  return { pid, startTime, ppid, pgid, state };
}

function readLinuxProcIdentity(pid) {
  try {
    return parseLinuxProcStat(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return null;
  }
}

function verifyIdentity(expected, current) {
  return Boolean(
    current &&
      !isZombieState(current.state) &&
      current.pid === expected.pid &&
      current.startTime === expected.startTime,
  );
}

function linuxProcHasEnvelopeId(pid, needleBytes) {
  let fd = null;
  try {
    fd = fs.openSync(`/proc/${pid}/environ`, 'r');
    const buf = Buffer.allocUnsafe(MAX_PROC_ENVIRON_BYTES);
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const raw = buf.subarray(0, offset);
    for (let start = 0; start < raw.length; ) {
      let end = raw.indexOf(0, start);
      if (end === -1) end = raw.length;
      if (end - start === needleBytes.length && raw.subarray(start, end).equals(needleBytes)) {
        return true;
      }
      start = end + 1;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function listLinuxEnvelopeMembers({ rootPid, rootPgid, rootIdentity, envelopeId, selfPid }) {
  const all = new Map();
  const taggedPids = new Set();
  const needleBytes = envelopeId ? Buffer.from(`${LEAF_ENVELOPE_ID_ENV}=${envelopeId}`, 'utf8') : null;
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    entries = [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid <= 1 || pid === selfPid) continue;
    const ident = readLinuxProcIdentity(pid);
    if (!ident || isZombieState(ident.state)) continue;
    all.set(pid, ident);
    if (needleBytes && linuxProcHasEnvelopeId(pid, needleBytes)) {
      taggedPids.add(pid);
    }
  }

  let rootRecycled = false;
  if (rootIdentity) {
    const liveRoot = all.get(rootIdentity.pid);
    if (liveRoot && liveRoot.startTime !== rootIdentity.startTime) {
      if (rootPid === undefined || rootPid === rootIdentity.pid) {
        rootRecycled = true;
      }
    }
  }

  const recycledRootPid = rootRecycled ? (rootIdentity?.pid ?? rootPid) : undefined;
  const allowRootTree = !rootRecycled;
  const allowPgid = !rootRecycled || (rootPgid !== undefined && rootPgid !== (rootIdentity?.pid ?? rootPid));

  const matched = new Set();
  for (const [pid, ident] of all) {
    if (recycledRootPid !== undefined && pid === recycledRootPid) continue;
    if (
      (allowRootTree && rootPid !== undefined && (pid === rootPid || ident.ppid === rootPid)) ||
      (allowPgid && rootPgid !== undefined && ident.pgid === rootPgid) ||
      taggedPids.has(pid)
    ) {
      matched.add(pid);
    }
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ident] of all) {
      if (matched.has(pid) || (recycledRootPid !== undefined && pid === recycledRootPid)) continue;
      if (
        ident.ppid !== undefined &&
        (matched.has(ident.ppid) || (allowRootTree && rootPid !== undefined && ident.ppid === rootPid))
      ) {
        matched.add(pid);
        grew = true;
      }
    }
  }

  const targets = [];
  for (const pid of matched) {
    const ident = all.get(pid);
    if (ident) targets.push(ident);
  }
  return targets;
}

function signalLinuxVerified(expected, signal) {
  const current = readLinuxProcIdentity(expected.pid);
  if (!current || isZombieState(current.state)) return 'exited';
  if (current.startTime !== expected.startTime) return 'recycled';
  try {
    process.kill(expected.pid, signal);
    return 'signaled';
  } catch (err) {
    return err?.code === 'ESRCH' ? 'exited' : 'error';
  }
}

async function sweepLinuxEnvelope({ envelopeId, rootPid, rootPgid, rootIdentity, graceMs, drainTimeoutMs }) {
  const selfPid = process.pid;
  const tracked = new Map();
  const recycled = new Set();

  const recordTargets = (targets) => {
    for (const ident of targets) {
      if (rootIdentity && ident.pid === rootIdentity.pid && ident.startTime !== rootIdentity.startTime) {
        recycled.add(ident.pid);
        continue;
      }
      if (!tracked.has(ident.pid)) tracked.set(ident.pid, ident);
    }
  };

  recordTargets(listLinuxEnvelopeMembers({ rootPid, rootPgid, rootIdentity, envelopeId, selfPid }));
  if (rootIdentity && rootIdentity.pid !== selfPid && !tracked.has(rootIdentity.pid)) {
    const liveRoot = readLinuxProcIdentity(rootIdentity.pid);
    if (liveRoot && !isZombieState(liveRoot.state)) {
      if (liveRoot.startTime === rootIdentity.startTime) {
        tracked.set(rootIdentity.pid, rootIdentity);
      } else {
        recycled.add(rootIdentity.pid);
      }
    }
  }

  if (tracked.size === 0) return;

  for (const ident of tracked.values()) {
    if (signalLinuxVerified(ident, 'SIGTERM') === 'recycled') recycled.add(ident.pid);
  }

  if (graceMs > 0) {
    const graceDeadline = Date.now() + graceMs;
    while (Date.now() < graceDeadline) {
      let anyAlive = false;
      for (const ident of tracked.values()) {
        if (verifyIdentity(ident, readLinuxProcIdentity(ident.pid))) {
          anyAlive = true;
          break;
        }
      }
      if (!anyAlive) break;
      await delay(25);
    }
  }

  recordTargets(listLinuxEnvelopeMembers({ rootPid, rootPgid, rootIdentity, envelopeId, selfPid }));
  for (const ident of tracked.values()) {
    if (signalLinuxVerified(ident, 'SIGKILL') === 'recycled') recycled.add(ident.pid);
  }

  const drainDeadline = Date.now() + drainTimeoutMs;
  let lastFullScanAt = 0;
  while (true) {
    const now = Date.now();
    const stillAlive = new Map();
    if (lastFullScanAt === 0 || now - lastFullScanAt >= FULL_RESCAN_INTERVAL_MS || now >= drainDeadline) {
      const check = listLinuxEnvelopeMembers({ rootPid, rootPgid, rootIdentity, envelopeId, selfPid });
      lastFullScanAt = now;
      recordTargets(check);
      for (const ident of check) {
        if (!recycled.has(ident.pid)) stillAlive.set(ident.pid, ident);
      }
    }
    for (const ident of tracked.values()) {
      if (stillAlive.has(ident.pid) || recycled.has(ident.pid)) continue;
      if (verifyIdentity(ident, readLinuxProcIdentity(ident.pid))) {
        stillAlive.set(ident.pid, ident);
      }
    }
    let remaining = [...stillAlive.values()];
    if (remaining.length === 0) {
      if (lastFullScanAt !== now) {
        const finalCheck = listLinuxEnvelopeMembers({ rootPid, rootPgid, rootIdentity, envelopeId, selfPid });
        lastFullScanAt = now;
        recordTargets(finalCheck);
        remaining = finalCheck.filter((ident) => !recycled.has(ident.pid));
      }
      if (remaining.length === 0) break;
    }
    if (Date.now() >= drainDeadline) break;
    for (const ident of remaining) {
      if (signalLinuxVerified(ident, 'SIGKILL') === 'recycled') recycled.add(ident.pid);
    }
    await delay(25);
  }
}

// --- Cold-path lazy loaders (prefer compiled dist/*.js over src/*.ts) ---

let cachedHarnessModPromise = null;
function loadHarnessLauncherModule() {
  if (cachedHarnessModPromise) return cachedHarnessModPromise;
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, '..', 'dist', 'oar', 'envelope-launcher.js'),
    path.resolve(selfDir, '..', 'src', 'oar', 'envelope-launcher.ts'),
  ];
  const target = candidates.find((p) => fs.existsSync(p));
  if (!target) {
    return Promise.reject(new Error('Missing harness envelope-launcher module for sandbox fallback'));
  }
  cachedHarnessModPromise = import(pathToFileURL(target).href);
  return cachedHarnessModPromise;
}

let cachedPlatformEnvelopePromise = null;
function loadPlatformProcessEnvelopeModule() {
  if (cachedPlatformEnvelopePromise) return cachedPlatformEnvelopePromise;
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, '..', '..', 'platform', 'dist', 'process-envelope.js'),
    path.resolve(selfDir, '..', '..', 'platform', 'src', 'process-envelope.ts'),
  ];
  const target = candidates.find((p) => fs.existsSync(p));
  if (!target) {
    return Promise.reject(new Error('Missing platform process-envelope module'));
  }
  cachedPlatformEnvelopePromise = import(pathToFileURL(target).href);
  return cachedPlatformEnvelopePromise;
}

let cachedForegroundModulePromise = null;
function loadForegroundModule() {
  if (cachedForegroundModulePromise) return cachedForegroundModulePromise;
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(selfDir, '..', '..', 'platform', 'dist', 'index.js'),
    path.resolve(selfDir, '..', '..', 'platform', 'src', 'index.ts'),
  ];
  const target = candidates.find((p) => fs.existsSync(p));
  if (!target) return Promise.reject(new Error('Missing platform foreground-group module'));
  cachedForegroundModulePromise = import(pathToFileURL(target).href);
  return cachedForegroundModulePromise;
}

async function waitForPromiseWithTimeout(promise, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function createLightweightEnvelope({ bin, args, cwd, env, stdio, graceMs }) {
  if (process.platform === 'win32') {
    const { ProcessEnvelope } = await loadPlatformProcessEnvelopeModule();
    return new ProcessEnvelope({
      bin,
      args,
      cwd,
      env,
      stdio,
      graceMs,
      sweepOnNaturalExit: true,
      registerHostShutdown: false,
    });
  }

  const envelopeId = `leaf-env-${generateEnvelopeUuid()}`;
  const effectiveGraceMs = Math.max(25, graceMs ?? DEFAULT_GRACE_MS);
  const drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS;
  const baseEnv = { ...env, [LEAF_ENVELOPE_ID_ENV]: envelopeId };
  delete baseEnv.XPC_SERVICE_NAME;

  const nativeBin = resolveLeafProcBinary(baseEnv);
  let child;
  let ownerPipeStream = null;
  let backend;

  if (nativeBin) {
    backend = 'leaf-proc-native';
    const normalized = normalizeNativeStdio(stdio);
    const nativeArgs = [
      '--envelope-id', envelopeId,
      '--grace-ms', String(effectiveGraceMs),
      '--drain-timeout-ms', String(drainTimeoutMs),
    ];
    if (cwd) nativeArgs.push('--cwd', cwd);
    nativeArgs.push('--owner-fd', String(normalized.ownerFd), '--', bin, ...args);
    child = spawn(nativeBin, nativeArgs, {
      cwd,
      env: baseEnv,
      stdio: normalized.stdio,
      // Keep the supervisor outside the CLI process group so desktop stop can
      // terminate the launcher while the registered CLI group remains reaped.
      detached: true,
      windowsHide: true,
    });
    const stream = child.stdio[normalized.ownerFd];
    if (stream && typeof stream.write === 'function') {
      ownerPipeStream = stream;
      ownerPipeStream.on('error', () => {});
    }
  } else {
    backend = 'node-fallback';
    child = spawn(bin, args, {
      cwd,
      env: baseEnv,
      stdio,
      detached: true,
      windowsHide: true,
    });
  }

  const pid = child.pid;
  const rootIdentity = process.platform === 'linux' && pid ? readLinuxProcIdentity(pid) : null;

  let teardownPromise = null;
  let exitPromise;

  const closeOwnerChannel = () => {
    try {
      if (ownerPipeStream && !ownerPipeStream.destroyed) ownerPipeStream.destroy();
    } catch {
      // Ignore pipe close errors
    }
  };

  const runTeardown = async (reason) => {
    try {
      if (backend === 'leaf-proc-native' && reason !== 'child-exit') {
        let signaledViaChannel = false;
        try {
          if (ownerPipeStream && !ownerPipeStream.destroyed && !ownerPipeStream.writableEnded) {
            ownerPipeStream.end('STOP\n');
            signaledViaChannel = true;
          } else if (pid) {
            process.kill(pid, 'SIGTERM');
          }
        } catch {
          // Supervisor may have already exited
        }
        const exited = await waitForPromiseWithTimeout(exitPromise, effectiveGraceMs + drainTimeoutMs);
        if (!exited && signaledViaChannel && pid) {
          try { process.kill(pid, 'SIGTERM'); } catch {}
          await waitForPromiseWithTimeout(exitPromise, 250);
        }
      }

      const sweepGrace = backend === 'leaf-proc-native' ? Math.min(effectiveGraceMs, 250) : effectiveGraceMs;
      const sweepDrain = backend === 'leaf-proc-native' ? Math.min(drainTimeoutMs, 1_000) : drainTimeoutMs;

      if (process.platform === 'linux') {
        await sweepLinuxEnvelope({
          envelopeId,
          rootPid: pid,
          rootPgid: pid,
          rootIdentity,
          graceMs: sweepGrace,
          drainTimeoutMs: sweepDrain,
        });
      } else {
        const { sweepProcessEnvelopeFallback } = await loadPlatformProcessEnvelopeModule();
        await sweepProcessEnvelopeFallback({
          envelopeId,
          rootPid: pid,
          rootPgid: pid,
          reason,
          graceMs: sweepGrace,
          drainTimeoutMs: sweepDrain,
        });
      }
    } finally {
      closeOwnerChannel();
    }
  };

  exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      if (!teardownPromise) teardownPromise = runTeardown('child-exit');
      resolve({ code, signal });
    });
    child.once('error', () => {
      if (!teardownPromise) teardownPromise = runTeardown('child-exit');
      resolve({ code: null, signal: null });
    });
  });

  return {
    id: envelopeId,
    child,
    pid,
    rootIdentity,
    stop(opts = {}) {
      if (!teardownPromise) teardownPromise = runTeardown(opts.reason ?? 'explicit-stop');
      return teardownPromise;
    },
    waitForExit() {
      return exitPromise;
    },
    async waitForTeardown() {
      if (teardownPromise) return teardownPromise;
      await exitPromise;
      if (!teardownPromise) teardownPromise = runTeardown('child-exit');
      return teardownPromise;
    },
  };
}

const HEADLESS_PAGER_ENV_KEYS = ['GIT_PAGER', 'PAGER', 'GH_PAGER', 'MANPAGER', 'SYSTEMD_PAGER'];
const SAFE_NON_INTERACTIVE_PAGER_RE = /^(?:(?:\/(?:usr\/)?bin\/)?(?:cat|true)|:)$/i;

function applyHeadlessPagerEnv(env) {
  const keysByUpper = new Map();
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    const bucket = keysByUpper.get(upper);
    if (bucket) bucket.push(key);
    else keysByUpper.set(upper, [key]);
  }
  for (const pagerKey of HEADLESS_PAGER_ENV_KEYS) {
    const existingKeys = keysByUpper.get(pagerKey) ?? [];
    const definedKeys = existingKeys.filter((k) => env[k] !== undefined);
    if (definedKeys.length === 1 && typeof env[definedKeys[0]] === 'string' && SAFE_NON_INTERACTIVE_PAGER_RE.test(env[definedKeys[0]].trim())) {
      continue;
    }
    for (const k of existingKeys) delete env[k];
    env[pagerKey] = 'cat';
  }
  const promptKeys = keysByUpper.get('GIT_TERMINAL_PROMPT') ?? [];
  const hasPrompt = promptKeys.some((k) => typeof env[k] === 'string' && env[k].trim().length > 0);
  if (!hasPrompt) {
    for (const k of promptKeys) delete env[k];
    env.GIT_TERMINAL_PROMPT = '0';
  }
}

async function runLauncher() {
  const initialPpid = process.ppid;
  const specPath = process.env[LEAF_OAR_ENVELOPE_SPEC_ENV]?.trim();
  if (!specPath) {
    process.stderr.write(`[leaf-oar-envelope-launcher] Missing ${LEAF_OAR_ENVELOPE_SPEC_ENV}\n`);
    process.exit(126);
  }

  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
  } catch (err) {
    process.stderr.write(
      `[leaf-oar-envelope-launcher] Failed to read launch spec: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(126);
  }

  const childEnv = { ...process.env };
  delete childEnv[LEAF_OAR_ENVELOPE_SPEC_ENV];
  delete childEnv[LEAF_OAR_NODE_BIN_ENV];
  delete childEnv[LEAF_OAR_LAUNCHER_PATH_ENV];
  applyHeadlessPagerEnv(childEnv);

  // Match envelope-launcher.ts. OAR inserts this switch after session setup.
  const forwardedArgs = spec.acpFilter?.stripAgyPermissionBypass
    ? process.argv.slice(2).filter((arg) => arg.split('=', 1)[0] !== '--dangerously-skip-permissions')
    : process.argv.slice(2);
  const needsPolicy = spec.bwrapReadOnly || (
    (spec.seatbeltReadOnly?.options || BWRAP_BIN_RE.test(spec.targetBin)) &&
    hasPotentialOarTempArgs(forwardedArgs, childEnv)
  );
  const mod = needsPolicy ? await loadHarnessLauncherModule() : null;
  const { sandboxForwardedArgs, extraOarRoFiles, extraOarRpcDirectories } = mod
    ? mod.prepareOarSandboxPaths(forwardedArgs, childEnv, spec.hostTmpDir)
    : { sandboxForwardedArgs: forwardedArgs, extraOarRoFiles: [], extraOarRpcDirectories: [] };
  let spawnBin;
  let spawnArgs;

  if (spec.bwrapReadOnly) {
    const built = mod.buildStandaloneBwrapCommand(spec, sandboxForwardedArgs, extraOarRoFiles, childEnv, extraOarRpcDirectories);
    spawnBin = built.bin;
    spawnArgs = built.args;
  } else if (spec.seatbeltReadOnly) {
    spawnBin = spec.seatbeltReadOnly.sandboxExecBin;
    let effectiveProfilePath = spec.seatbeltReadOnly.profilePath;
    if (spec.seatbeltReadOnly.options && (extraOarRoFiles.length > 0 || extraOarRpcDirectories.length > 0)) {
      const mergedOptions = {
        ...spec.seatbeltReadOnly.options,
        readOnlyPaths: [
          ...(spec.seatbeltReadOnly.options.readOnlyPaths ?? []),
          ...extraOarRoFiles,
        ],
        env: childEnv,
      };
      const updatedProfile = mod.buildStandaloneReadOnlySeatbeltProfile(
        [...(spec.seatbeltReadOnly.writablePaths ?? []), ...extraOarRpcDirectories],
        mergedOptions,
      );
      effectiveProfilePath = path.join(path.dirname(spec.seatbeltReadOnly.profilePath), 'readonly-exec.sb');
      writeAtomicPrivateFileSync(effectiveProfilePath, updatedProfile);
    }
    spawnArgs = ['-f', effectiveProfilePath, '--', spec.targetBin, ...spec.prefixArgs, ...sandboxForwardedArgs];
  } else {
    spawnBin = spec.targetBin;
    const rawArgs = [...spec.prefixArgs, ...sandboxForwardedArgs];
    if (mod && BWRAP_BIN_RE.test(spawnBin)) {
      const rwArgs = mod.injectRwBindsIntoExistingBwrap(spawnBin, rawArgs, extraOarRpcDirectories);
      spawnArgs = mod.injectRoBindsIntoExistingBwrap(spawnBin, rwArgs, extraOarRoFiles);
    } else {
      spawnArgs = rawArgs;
    }
  }

  const extraFd3 = hasOarRpcPipe(process.env);
  const relayPiStdin = extraFd3 && spec.relayPiStdin;
  const useAcpFilter = Boolean(
    spec.acpFilter && (spec.acpFilter.disableHostTerminal || spec.acpFilter.cancelPermissions),
  );
  const stdio = useAcpFilter
    ? (extraFd3 ? ['pipe', 'pipe', 'inherit', 3] : ['pipe', 'pipe', 'inherit'])
    : (extraFd3 ? [relayPiStdin ? 'pipe' : 'inherit', 'inherit', 'inherit', 3] : 'inherit');

  const envelope = await createLightweightEnvelope({
    bin: spawnBin,
    args: spawnArgs,
    cwd: spec.cwd ?? process.cwd(),
    env: childEnv,
    stdio,
    graceMs: spec.graceMs ?? DEFAULT_GRACE_MS,
  });

  envelope.child.once('error', (err) => {
    if (!envelope.pid) writeLauncherError(err);
  });

  if (spec.metaPath) {
    const launcherIdentity = process.platform === 'linux' ? readLinuxProcIdentity(process.pid) : null;
    writeMetaAtomic(spec.metaPath, {
      pid: envelope.pid ?? null,
      startTime: envelope.rootIdentity?.startTime ?? null,
      launcherPid: process.pid,
      launcherStartTime: launcherIdentity?.startTime ?? null,
      envelopeId: envelope.id,
      args: forwardedArgs,
      spawnedBin: spawnBin,
      spawnedArgs: spawnArgs,
    });
  }

  let unregisterForeground = () => {};
  const rawForegroundDataDir = childEnv.LEAF_DATA_DIR?.trim();
  if (process.platform !== 'win32' && envelope.pid && rawForegroundDataDir) {
    try {
      const mod = await loadForegroundModule();
      const skipProdInTest =
        (mod.isTestRuntime?.(childEnv) || mod.isTestRuntime?.(process.env)) &&
        mod.isProductionResourcePath?.(rawForegroundDataDir, 'path');
      if (!skipProdInTest && envelope.child.exitCode === null && envelope.child.signalCode === null) {
        unregisterForeground = mod.registerForegroundGroup(
          path.join(path.resolve(rawForegroundDataDir), 'run', 'foreground'),
          envelope.pid,
          { envelopeId: envelope.id },
        );
      }
    } catch {
      // Marker registration is best effort. The envelope still performs its
      // normal parent-death teardown when the launcher remains alive.
    }
  }

  let stopping = false;
  const triggerStop = (reason) => {
    if (stopping) return;
    stopping = true;
    void envelope.stop({ reason });
  };

  const cleanupForeground = () => {
    const fn = unregisterForeground;
    unregisterForeground = () => {};
    fn();
  };
  if (envelope.child.exitCode !== null || envelope.child.signalCode !== null) {
    cleanupForeground();
  } else {
    envelope.child.once('exit', cleanupForeground);
  }

  let stdoutDone = Promise.resolve();
  const childStdout = useAcpFilter ? envelope.child.stdout : null;
  if (useAcpFilter && spec.acpFilter && envelope.child.stdin && childStdout) {
    const filter = spec.acpFilter;
    const childStdin = envelope.child.stdin;
    childStdin.on('error', () => {});
    // ACP children use freshly-created pipes, so touching the launcher's host
    // streams cannot alter the child's descriptors. The non-ACP branch below
    // deliberately does not touch process.stdout because its child inherits
    // the same open file description for fd 1.
    process.stdout.on('error', (err) => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
        triggerStop('host-shutdown');
      }
    });

    const fromHost = createLineForwarder(process.stdin);
    const fromChild = createLineForwarder(childStdout);
    wireLineSplitter(
      process.stdin,
      (line) => fromHost(childStdin, filterAcpOutboundLine(line, filter)),
      () => {
        if (!childStdin.destroyed && !childStdin.writableEnded) childStdin.end();
      },
    );

    stdoutDone = new Promise((resolve) => {
      wireLineSplitter(
        childStdout,
        (line) => {
          const outcome = filterAcpInboundLine(line, filter);
          if ('interceptedReply' in outcome) {
            fromChild(childStdin, outcome.interceptedReply);
          } else {
            fromChild(process.stdout, outcome.forwardLine);
          }
        },
        () => resolve(),
      );
    });
  }

  const onStopSignal = () => triggerStop('explicit-stop');
  process.on('SIGTERM', onStopSignal);
  process.on('SIGINT', onStopSignal);
  process.on('SIGHUP', onStopSignal);

  // OAR keeps its stdin open during process discovery. Relay only the
  // controlled Pi RPC input so the host can deliver EOF independently.
  const piInput = relayPiStdin && !useAcpFilter ? envelope.child.stdin : null;
  const endPiInput = () => {
    if (piInput && !piInput.writableEnded && fs.existsSync(specPath + '.eof')) {
      process.stdin.unpipe(piInput);
      // Release the Windows pipe handle as soon as pending RPC writes flush.
      piInput.end(() => piInput.destroy());
    }
  };
  if (piInput) {
    piInput.on('error', () => {});
    process.stdin.pipe(piInput);
    try {
      fs.watch(path.dirname(specPath), { persistent: false }, endPiInput).on('error', () => {});
    } catch {
      // The parent watchdog also checks the marker if notifications are unavailable.
    }
    endPiInput();
  }
  const parentWatchTimer = setInterval(() => {
    endPiInput();
    if (isParentDead(initialPpid)) {
      triggerStop('host-shutdown');
    }
  }, PARENT_POLL_INTERVAL_MS);
  parentWatchTimer.unref();

  if (isParentDead(initialPpid)) {
    triggerStop('host-shutdown');
  }

  const { code, signal } = await envelope.waitForExit();
  // Run ProcessEnvelope teardown BEFORE awaiting stdout drain so lingering grandchildren
  // holding the stdout pipe open are reaped first and never deadlock launcher exit.
  await envelope.waitForTeardown();
  cleanupForeground();

  if (childStdout) {
    let drainTimer = null;
    try {
      await Promise.race([
        stdoutDone,
        new Promise((resolve) => {
          drainTimer = setTimeout(() => {
            try { childStdout.destroy(); } catch {}
            resolve();
          }, STDOUT_DRAIN_TIMEOUT_MS);
          drainTimer.unref?.();
        }),
      ]);
    } finally {
      if (drainTimer) clearTimeout(drainTimer);
    }
  } else {
    await stdoutDone;
  }

  clearInterval(parentWatchTimer);
  process.off('SIGTERM', onStopSignal);
  process.off('SIGINT', onStopSignal);
  process.off('SIGHUP', onStopSignal);

  const exitCode = code !== null ? code : signalExitCode(signal);
  process.exit(exitCode);
}

if (isMainModuleUrl(import.meta.url)) {
  void runLauncher().catch((error) => {
    writeLauncherError(error);
    process.exit(1);
  });
}

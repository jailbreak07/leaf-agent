// Deterministic zero-quota CLI replay agent for Leaf Harness Conformance tests.
// Zero external dependencies (pure Node 24).
//
// Speaks:
//   --mode stream-json  (line-delimited JSON with step_update, tool_use/tool_result,
//                        warm-cache usage, result, error, SIGTERM cancel, and chunked
//                        UTF-8 multi-byte CJK tear simulation)
//
// Driven by 4-line-type bidirectional Golden Trace JSONL files:
//   - in     (expected inbound stdin frame or signal)
//   - out    (emitted stdout frame, optional afterMs / chunkSplitBytes / crlf / replyTo)
//   - stderr (emitted stderr diagnostic text)
//   - exit   (process exit boundary; supports cross-process resume via --status-file)
//
// Also accepts spec alias types: transcript_start, expect_outbound, emit_inbound, runtime_exit.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const ANY_TOKEN = '<any>';
const WORKSPACE_TOKEN = '<workspace>';
const HOME_TOKEN = '<home>';

function parseCliArgs(argv) {
  const opts = {
    mode: process.env.LEAF_REPLAY_MODE || '',
    trace: process.env.LEAF_REPLAY_TRACE || '',
    statusFile: process.env.LEAF_REPLAY_STATUS_PATH || '',
    workspace: process.env.LEAF_REPLAY_WORKSPACE || process.cwd(),
    home: process.env.LEAF_REPLAY_HOME || os.homedir(),
    chunkSplitBytes: process.env.LEAF_REPLAY_CHUNK_SPLIT_BYTES
      ? Number(process.env.LEAF_REPLAY_CHUNK_SPLIT_BYTES)
      : 0,
    chunkDelayMs: process.env.LEAF_REPLAY_CHUNK_DELAY_MS
      ? Number(process.env.LEAF_REPLAY_CHUNK_DELAY_MS)
      : 0,
    crlf: process.env.LEAF_REPLAY_CRLF === '1',
    segment: process.env.LEAF_REPLAY_SEGMENT !== undefined && process.env.LEAF_REPLAY_SEGMENT !== ''
      ? Number(process.env.LEAF_REPLAY_SEGMENT)
      : null,
    scenario: process.env.LEAF_REPLAY_SCENARIO || '',
    prompt: null,
    noStdin: false,
    extraArgs: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--mode' && next !== undefined) {
      opts.mode = next;
      i += 1;
    } else if (arg.startsWith('--mode=')) {
      opts.mode = arg.slice('--mode='.length);
    } else if (arg === '--output-format' && next !== undefined) {
      if (!opts.mode && next === 'stream-json') opts.mode = 'stream-json';
      i += 1;
    } else if (arg === '--trace' && next !== undefined) {
      opts.trace = next;
      i += 1;
    } else if (arg.startsWith('--trace=')) {
      opts.trace = arg.slice('--trace='.length);
    } else if (arg === '--status-file' && next !== undefined) {
      opts.statusFile = next;
      i += 1;
    } else if (arg.startsWith('--status-file=')) {
      opts.statusFile = arg.slice('--status-file='.length);
    } else if (arg === '--workspace' && next !== undefined) {
      opts.workspace = next;
      i += 1;
    } else if (arg.startsWith('--workspace=')) {
      opts.workspace = arg.slice('--workspace='.length);
    } else if (arg === '--chunk-split-bytes' && next !== undefined) {
      opts.chunkSplitBytes = Number(next);
      i += 1;
    } else if (arg.startsWith('--chunk-split-bytes=')) {
      opts.chunkSplitBytes = Number(arg.slice('--chunk-split-bytes='.length));
    } else if (arg === '--chunk-delay-ms' && next !== undefined) {
      opts.chunkDelayMs = Number(next);
      i += 1;
    } else if (arg.startsWith('--chunk-delay-ms=')) {
      opts.chunkDelayMs = Number(arg.slice('--chunk-delay-ms='.length));
    } else if (arg === '--crlf') {
      opts.crlf = true;
    } else if (arg === '--segment' && next !== undefined) {
      opts.segment = Number(next);
      i += 1;
    } else if (arg.startsWith('--segment=')) {
      opts.segment = Number(arg.slice('--segment='.length));
    } else if (arg === '--scenario' && next !== undefined) {
      opts.scenario = next;
      i += 1;
    } else if (arg.startsWith('--scenario=')) {
      opts.scenario = arg.slice('--scenario='.length);
    } else if ((arg === '--prompt' || arg === '-p') && next !== undefined) {
      opts.prompt = next;
      i += 1;
    } else if (arg === '--no-stdin') {
      opts.noStdin = true;
    } else {
      opts.extraArgs.push(arg);
    }
  }

  return opts;
}

function normalizePathSeparators(value) {
  return value.replaceAll('\\', '/');
}

function expandTokens(value, ctx) {
  if (typeof value === 'string') {
    return value
      .replaceAll(WORKSPACE_TOKEN, ctx.workspace)
      .replaceAll(HOME_TOKEN, ctx.home);
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandTokens(item, ctx));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = expandTokens(v, ctx);
    }
    return out;
  }
  return value;
}

function matchStringWithWildcard(expected, actual, ctx) {
  if (expected === ANY_TOKEN) return true;
  const expanded = expected
    .replaceAll(WORKSPACE_TOKEN, ctx.workspace)
    .replaceAll(HOME_TOKEN, ctx.home);

  const normExp = normalizePathSeparators(expanded);
  const normAct = normalizePathSeparators(actual);

  if (!normExp.includes(ANY_TOKEN)) {
    return normExp === normAct;
  }

  const parts = normExp.split(ANY_TOKEN);
  let pos = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '') continue;
    if (i === 0) {
      if (!normAct.startsWith(part)) return false;
      pos = part.length;
    } else if (i === parts.length - 1) {
      if (!normAct.endsWith(part) || normAct.length - part.length < pos) return false;
      pos = normAct.length;
    } else {
      const idx = normAct.indexOf(part, pos);
      if (idx === -1) return false;
      pos = idx + part.length;
    }
  }
  return true;
}

function matchValue(expected, actual, ctx, pathPrefix = '$', subset = false) {
  if (expected === ANY_TOKEN) {
    return actual !== undefined ? null : `${pathPrefix}: expected any defined value, got undefined`;
  }
  if (expected === null || actual === null) {
    return expected === actual
      ? null
      : `${pathPrefix}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (typeof expected === 'string') {
    if (typeof actual !== 'string') {
      return `${pathPrefix}: expected string ${JSON.stringify(expected)}, got ${typeof actual} (${JSON.stringify(actual)})`;
    }
    return matchStringWithWildcard(expected, actual, ctx)
      ? null
      : `${pathPrefix}: string mismatch; expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (typeof expected !== 'object') {
    return expected === actual
      ? null
      : `${pathPrefix}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      return `${pathPrefix}: expected array, got ${typeof actual}`;
    }
    if (expected.length !== actual.length) {
      return `${pathPrefix}: array length mismatch; expected ${expected.length}, got ${actual.length}`;
    }
    for (let i = 0; i < expected.length; i += 1) {
      const diff = matchValue(expected[i], actual[i], ctx, `${pathPrefix}[${i}]`, subset);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof actual !== 'object' || Array.isArray(actual)) {
    return `${pathPrefix}: expected object, got ${Array.isArray(actual) ? 'array' : typeof actual}`;
  }

  const expKeys = Object.keys(expected).sort();
  const actKeys = Object.keys(actual).sort();

  if (!subset) {
    const expSet = new Set(expKeys);
    const actSet = new Set(actKeys);
    for (const k of expKeys) {
      if (!actSet.has(k)) {
        return `${pathPrefix}: missing expected key "${k}" (actual keys: ${actKeys.join(', ')})`;
      }
    }
    for (const k of actKeys) {
      if (!expSet.has(k)) {
        return `${pathPrefix}: unexpected key "${k}" (expected keys: ${expKeys.join(', ')})`;
      }
    }
  } else {
    for (const k of expKeys) {
      if (!(k in actual)) {
        return `${pathPrefix}: missing expected key "${k}"`;
      }
    }
  }

  for (const k of expKeys) {
    const diff = matchValue(expected[k], actual[k], ctx, `${pathPrefix}.${k}`, subset);
    if (diff) return diff;
  }
  return null;
}

function normalizeWireFrame(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  // Normalize spec §2.1 ReplayWireFrame wrappers if present
  if (raw.kind === 'jsonrpc_request') {
    return {
      jsonrpc: '2.0',
      id: raw.id ?? ANY_TOKEN,
      method: raw.method,
      ...(raw.params !== undefined ? { params: raw.params } : {}),
    };
  }
  if (raw.kind === 'jsonrpc_notification') {
    return {
      jsonrpc: '2.0',
      method: raw.method,
      ...(raw.params !== undefined ? { params: raw.params } : {}),
    };
  }
  if (raw.kind === 'jsonrpc_response') {
    return {
      jsonrpc: '2.0',
      id: raw.id ?? REPLY_TOKEN,
      ...(raw.result !== undefined ? { result: raw.result } : {}),
      ...(raw.error !== undefined ? { error: raw.error } : {}),
    };
  }
  if (raw.kind === 'ndjson_line') {
    return raw.payload;
  }
  if (raw.kind === 'raw_stdin_line') {
    return raw.text;
  }
  return raw;
}

function normalizeTraceLine(parsed, lineNum) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Golden trace line ${lineNum}: expected JSON object`);
  }

  const rawType = parsed.type;
  if (rawType === 'transcript_start') {
    return {
      type: 'meta',
      driver: parsed.driver,
      protocol: parsed.protocol,
      scenario: parsed.scenario,
      raw: parsed,
    };
  }
  if (rawType === 'in' || rawType === 'expect_outbound') {
    return {
      type: 'in',
      label: typeof parsed.label === 'string' ? parsed.label : `in#${lineNum}`,
      scenario: typeof parsed.scenario === 'string' ? parsed.scenario : undefined,
      signal: typeof parsed.signal === 'string' ? parsed.signal : undefined,
      match: parsed.match === 'subset' ? 'subset' : 'exact',
      frame: parsed.frame !== undefined
        ? normalizeWireFrame(parsed.frame)
        : parsed.data !== undefined
          ? parsed.data
          : parsed.text !== undefined
            ? parsed.text
            : ANY_TOKEN,
    };
  }
  if (rawType === 'out' || rawType === 'emit_inbound') {
    const rawFrame = parsed.frame !== undefined
      ? parsed.frame
      : parsed.data !== undefined
        ? parsed.data
        : parsed.payload;
    const replyTo = typeof parsed.replyTo === 'string'
      ? parsed.replyTo
      : (rawFrame && typeof rawFrame === 'object' && rawFrame.kind === 'jsonrpc_response' && typeof rawFrame.method === 'string')
        ? rawFrame.method
        : undefined;
    return {
      type: 'out',
      label: typeof parsed.label === 'string' ? parsed.label : `out#${lineNum}`,
      scenario: typeof parsed.scenario === 'string' ? parsed.scenario : undefined,
      afterMs: typeof parsed.afterMs === 'number' && parsed.afterMs > 0 ? parsed.afterMs : 0,
      chunkSplitBytes:
        typeof parsed.chunkSplitBytes === 'number' && parsed.chunkSplitBytes > 0
          ? Math.floor(parsed.chunkSplitBytes)
          : 0,
      crlf: Boolean(parsed.crlf),
      replyTo,
      frame: normalizeWireFrame(rawFrame),
    };
  }
  if (rawType === 'stderr') {
    return {
      type: 'stderr',
      label: typeof parsed.label === 'string' ? parsed.label : `stderr#${lineNum}`,
      scenario: typeof parsed.scenario === 'string' ? parsed.scenario : undefined,
      afterMs: typeof parsed.afterMs === 'number' && parsed.afterMs > 0 ? parsed.afterMs : 0,
      text: typeof parsed.text === 'string' ? parsed.text : String(parsed.message ?? ''),
      raw: Boolean(parsed.raw),
    };
  }
  if (rawType === 'exit' || rawType === 'runtime_exit') {
    const code = typeof parsed.code === 'number'
      ? parsed.code
      : typeof parsed.exitCode === 'number'
        ? parsed.exitCode
        : 0;
    return {
      type: 'exit',
      label: typeof parsed.label === 'string' ? parsed.label : `exit#${lineNum}`,
      scenario: typeof parsed.scenario === 'string' ? parsed.scenario : undefined,
      code,
      status: typeof parsed.status === 'string' ? parsed.status : (code === 0 ? 'success' : 'error'),
      reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
      stderr: typeof parsed.stderr === 'string' ? parsed.stderr : undefined,
    };
  }
  throw new Error(`Golden trace line ${lineNum}: unsupported type "${String(rawType)}"`);
}

function loadTrace(tracePath) {
  const raw = fs.readFileSync(tracePath, 'utf8');
  const lines = [];
  const rawLines = raw.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed);
    const normalized = normalizeTraceLine(parsed, i + 1);
    if (normalized.type !== 'meta') {
      lines.push(normalized);
    }
  }
  return lines;
}

function splitSegments(steps) {
  const segments = [];
  let start = 0;
  for (let i = 0; i < steps.length; i += 1) {
    if (steps[i].type === 'exit') {
      segments.push({ start, end: i + 1, steps: steps.slice(start, i + 1) });
      start = i + 1;
    }
  }
  if (start < steps.length) {
    segments.push({ start, end: steps.length, steps: steps.slice(start) });
  }
  return segments;
}

function resolveStartCursor(steps, opts, statusState) {
  const segments = splitSegments(steps);
  if (opts.scenario) {
    for (const seg of segments) {
      const hit = seg.steps.some(
        (s) => s.scenario === opts.scenario || s.reason === opts.scenario || s.label === opts.scenario,
      );
      if (hit) return seg.start;
    }
    throw new Error(`Scenario "${opts.scenario}" not found in trace ${opts.trace}`);
  }
  if (opts.segment !== null && Number.isInteger(opts.segment)) {
    if (opts.segment < 0 || opts.segment >= segments.length) {
      throw new Error(`Segment index ${opts.segment} out of range (0..${segments.length - 1})`);
    }
    return segments[opts.segment].start;
  }
  if (statusState && statusState.failure === null && typeof statusState.cursor === 'number') {
    const prev = steps[statusState.cursor - 1];
    if (prev && prev.type === 'exit' && statusState.cursor < steps.length) {
      return statusState.cursor;
    }
  }
  return 0;
}

let statusWriteSeq = 0;
function writeStatusAtomic(statusFile, payload) {
  if (!statusFile) return;
  statusWriteSeq += 1;
  fs.mkdirSync(path.dirname(path.resolve(statusFile)), { recursive: true });
  const tmpPath = `${statusFile}.${process.pid}.${statusWriteSeq}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statusFile);
}

function readStatus(statusFile) {
  if (!statusFile || !fs.existsSync(statusFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextTickYield(delayMs) {
  if (delayMs > 0) return sleep(delayMs);
  return new Promise((resolve) => setImmediate(resolve));
}

async function writeChunked(stream, text, chunkSplitBytes, chunkDelayMs) {
  if (!chunkSplitBytes || chunkSplitBytes <= 0) {
    await new Promise((resolve, reject) => {
      const ok = stream.write(text, 'utf8', (err) => (err ? reject(err) : resolve()));
      if (!ok) {
        stream.once('drain', resolve);
      }
    });
    return;
  }

  const buf = Buffer.from(text, 'utf8');
  for (let offset = 0; offset < buf.length; offset += chunkSplitBytes) {
    const slice = buf.subarray(offset, Math.min(offset + chunkSplitBytes, buf.length));
    await new Promise((resolve, reject) => {
      stream.write(slice, (err) => (err ? reject(err) : resolve()));
    });
    if (offset + chunkSplitBytes < buf.length) {
      await nextTickYield(chunkDelayMs);
    }
  }
}

function createStdinLineReader() {
  const decoder = new StringDecoder('utf8');
  let remainder = '';
  const queue = [];
  const waiters = [];
  let ended = false;

  const pushLine = (line) => {
    if (waiters.length > 0) {
      const w = waiters.shift();
      w.resolve(line);
    } else {
      queue.push(line);
    }
  };

  process.stdin.on('data', (chunk) => {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    remainder += text;
    let nlIdx = remainder.indexOf('\n');
    while (nlIdx !== -1) {
      const rawLine = remainder.slice(0, nlIdx).replace(/\r$/, '');
      remainder = remainder.slice(nlIdx + 1);
      if (rawLine.trim() !== '') {
        pushLine(rawLine);
      }
      nlIdx = remainder.indexOf('\n');
    }
  });

  process.stdin.on('end', () => {
    const tail = remainder + decoder.end();
    remainder = '';
    if (tail.trim() !== '') {
      pushLine(tail.replace(/\r$/, ''));
    }
    ended = true;
    while (waiters.length > 0) {
      const w = waiters.shift();
      w.resolve(null);
    }
  });

  process.stdin.resume();

  return {
    pushSynthetic(line) {
      pushLine(line);
    },
    nextLine(abortSignal) {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift());
      }
      if (ended) {
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        const entry = { resolve };
        waiters.push(entry);
        if (abortSignal) {
          const onAbort = () => {
            const idx = waiters.indexOf(entry);
            if (idx !== -1) waiters.splice(idx, 1);
            resolve(null);
          };
          if (abortSignal.aborted) {
            onAbort();
          } else {
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }
        }
      });
    },
  };
}

function matchInboundFrame(step, rawLine, ctx) {
  let actual = rawLine;
  let parsedOk = false;
  try {
    actual = JSON.parse(rawLine);
    parsedOk = true;
  } catch {
    parsedOk = false;
  }

  const diff = matchValue(step.frame, actual, ctx, '$', step.match === 'subset');
  return { diff, actual, parsedOk };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.trace) {
    process.stderr.write('replay-agent.mjs: missing --trace <path> (or LEAF_REPLAY_TRACE)\n');
    process.exit(2);
  }
  const mode = opts.mode || 'stream-json';
  if (mode !== 'stream-json') {
    process.stderr.write(`replay-agent.mjs: unsupported --mode "${mode}" (expected "stream-json")\n`);
    process.exit(2);
  }

  const steps = loadTrace(opts.trace);
  const prevStatus = readStatus(opts.statusFile);
  let cursor = resolveStartCursor(steps, opts, prevStatus);
  const matchedLabels = Array.isArray(prevStatus?.matchedLabels) ? [...prevStatus.matchedLabels] : [];
  let emittedCount = typeof prevStatus?.emittedCount === 'number' ? prevStatus.emittedCount : 0;

  const ctx = {
    workspace: path.resolve(opts.workspace),
    home: path.resolve(opts.home),
  };

  const statusSnapshot = (overrides = {}) => ({
    mode,
    trace: path.basename(opts.trace),
    cursor,
    totalSteps: steps.length,
    emittedCount,
    matchedLabels,
    failure: null,
    pid: process.pid,
    ...overrides,
  });

  writeStatusAtomic(opts.statusFile, statusSnapshot({ phase: 'started' }));

  const reader = createStdinLineReader();
  if (opts.prompt !== null && mode === 'stream-json') {
    reader.pushSynthetic(
      JSON.stringify({ event: 'user', message: { role: 'user', content: opts.prompt } }),
    );
  }

  const receivedSignals = [];
  const signalWaiters = [];
  const interruptAbort = new AbortController();
  let exited = false;

  const recordSignal = (sig) => {
    receivedSignals.push(sig);
    while (signalWaiters.length > 0) {
      const resolve = signalWaiters.shift();
      resolve(sig);
    }
    // Check if current step is waiting on stdin instead of a signal step
    const cur = steps[cursor];
    if (!cur || cur.type !== 'in' || !cur.signal) {
      interruptAbort.abort(sig);
    }
  };

  process.on('SIGTERM', () => recordSignal('SIGTERM'));
  process.on('SIGINT', () => recordSignal('SIGINT'));

  const waitForSignal = (expectedSignal) => {
    const idx = receivedSignals.findIndex(
      (s) => expectedSignal === ANY_TOKEN || s === expectedSignal || (expectedSignal === 'SIGTERM' && s === 'SIGINT'),
    );
    if (idx !== -1) {
      return Promise.resolve(receivedSignals.splice(idx, 1)[0]);
    }
    return new Promise((resolve) => {
      signalWaiters.push((sig) => {
        if (expectedSignal === ANY_TOKEN || sig === expectedSignal || (expectedSignal === 'SIGTERM' && sig === 'SIGINT')) {
          resolve(sig);
        }
      });
    });
  };

  const failAndExit = async (step, message, actualObj) => {
    const failure = {
      label: step.label,
      cursor,
      message,
      expected: step.frame,
      actual: actualObj,
    };
    writeStatusAtomic(opts.statusFile, statusSnapshot({ phase: 'failed', failure }));
    process.stderr.write(`replay-agent mismatch at ${step.label}: ${message}\n`);
    exited = true;
    process.exit(2);
  };

  const handleUnexpectedInterrupt = async (sig) => {
    if (exited) return;
    exited = true;
    writeStatusAtomic(
      opts.statusFile,
      statusSnapshot({ phase: 'interrupted', signal: sig, exitCode: 0 }),
    );
    if (mode === 'stream-json') {
      const frame = {
        event: 'result',
        result: {
          stop_reason: 'cancelled',
          cancelled: true,
          signal: sig,
        },
      };
      await writeChunked(process.stdout, `${JSON.stringify(frame)}\n`, 0, 0);
    }
    process.stderr.write(`replay-agent interrupted by ${sig}\n`);
    process.exit(0);
  };

  while (cursor < steps.length) {
    if (interruptAbort.signal.aborted && steps[cursor]?.type !== 'in') {
      await handleUnexpectedInterrupt(String(interruptAbort.signal.reason || 'SIGTERM'));
      return;
    }

    const step = steps[cursor];

    if (step.type === 'in') {
      if (step.signal) {
        const sig = await waitForSignal(step.signal);
        matchedLabels.push(`${step.label}:${sig}`);
        cursor += 1;
        writeStatusAtomic(opts.statusFile, statusSnapshot({ phase: 'running' }));
        continue;
      }

      if (opts.noStdin && mode === 'stream-json') {
        matchedLabels.push(`${step.label}:skipped-no-stdin`);
        cursor += 1;
        writeStatusAtomic(opts.statusFile, statusSnapshot({ phase: 'running' }));
        continue;
      }

      const rawLine = await reader.nextLine(interruptAbort.signal);
      if (rawLine === null) {
        if (interruptAbort.signal.aborted) {
          await handleUnexpectedInterrupt(String(interruptAbort.signal.reason || 'SIGTERM'));
          return;
        }
        await failAndExit(step, 'unexpected EOF on stdin while waiting for inbound frame', null);
        return;
      }

      const { diff, actual } = matchInboundFrame(step, rawLine, ctx);
      if (diff) {
        await failAndExit(step, diff, actual);
        return;
      }

      matchedLabels.push(step.label);
      cursor += 1;
      writeStatusAtomic(opts.statusFile, statusSnapshot({ phase: 'running' }));
      continue;
    }

    // Batch consecutive out / stderr steps (and trailing exit) so status is persisted
    // atomically BEFORE emitting frames (prevents state loss if host SIGKILLs on final frame).
    const batch = [];
    let nextCursor = cursor;
    let trailingExit = null;
    while (nextCursor < steps.length) {
      const s = steps[nextCursor];
      if (s.type === 'out' || s.type === 'stderr') {
        batch.push(s);
        nextCursor += 1;
      } else if (s.type === 'exit') {
        trailingExit = s;
        nextCursor += 1;
        break;
      } else {
        break;
      }
    }

    const batchOutCount = batch.filter((s) => s.type === 'out').length;
    cursor = nextCursor;
    emittedCount += batchOutCount;
    writeStatusAtomic(
      opts.statusFile,
      statusSnapshot({
        phase: trailingExit ? 'exiting' : 'running',
        ...(trailingExit ? { exitCode: trailingExit.code, exitStatus: trailingExit.status } : {}),
      }),
    );

    for (const s of batch) {
      if (s.afterMs > 0) {
        await sleep(s.afterMs);
      }
      if (s.type === 'out') {
        const resolvedFrame = expandTokens(s.frame, ctx);
        const eol = opts.crlf || s.crlf ? '\r\n' : '\n';
        const serialized =
          typeof resolvedFrame === 'string'
            ? `${resolvedFrame}${eol}`
            : `${JSON.stringify(resolvedFrame)}${eol}`;
        const splitBytes = opts.chunkSplitBytes > 0 ? opts.chunkSplitBytes : s.chunkSplitBytes;
        await writeChunked(process.stdout, serialized, splitBytes, opts.chunkDelayMs);
      } else if (s.type === 'stderr') {
        const text = expandTokens(s.text, ctx);
        const outText = s.raw || text.endsWith('\n') ? text : `${text}\n`;
        process.stderr.write(outText);
      }
    }

    if (trailingExit) {
      if (trailingExit.stderr) {
        const errText = expandTokens(trailingExit.stderr, ctx);
        process.stderr.write(errText.endsWith('\n') ? errText : `${errText}\n`);
      }
      exited = true;
      process.exit(trailingExit.code);
    }
  }

  writeStatusAtomic(opts.statusFile, statusSnapshot({ phase: 'completed', exitCode: 0 }));
  exited = true;
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`replay-agent fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(2);
});

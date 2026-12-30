// Default LocalProcessSpawner-backed Agy CLI executor for backwards-compatible
// AgyCliProcessExecutor injection in @leaf/runner tests.

import {
  createNdjsonLineParser,
  DEFAULT_LOCAL_SPAWNER,
  parseAgyStreamLine,
  type RuntimeEventBody,
} from '../../harness/src/index.ts';
import {
  createBoundedStderrBuffer,
  resolveTurnStderrMaxBytes,
  type AgyCliExecOutcome,
  type AgyCliProcessExecutor,
  type AgyParsedEvent,
} from './harness-turn-helpers.ts';

function toAgyParsedEvents(
  events: readonly RuntimeEventBody[],
  scope: 'step' | 'result' | undefined,
  explicitCtx: boolean | undefined,
  ts: number,
): AgyParsedEvent[] {
  const out: AgyParsedEvent[] = [];
  for (const ev of events) {
    if (ev.type === 'session_opened') out.push({ type: 'session', sessionId: ev.externalSessionId, ts });
    else if (ev.type === 'thinking_delta') out.push({ type: 'thinking', text: ev.text, ts });
    else if (ev.type === 'text_delta' && !ev.provisional) out.push({ type: 'text_delta', text: ev.text, ts });
    else if (ev.type === 'tool_started') out.push({ type: 'tool_start', toolName: ev.toolName, callId: ev.callId, input: ev.input?.raw, ts });
    else if (ev.type === 'tool_ended') out.push({ type: 'tool_end', toolName: ev.toolName, callId: ev.callId, output: ev.output?.raw, isError: ev.output?.isError, ts });
    else if (ev.type === 'usage_updated') {
      const baseUsage = scope === 'result' && !explicitCtx ? (({ contextTokens: _, ...rest }) => rest)(ev.usage) : ev.usage;
      const usage = scope === 'result' ? { ...baseUsage, usageKind: 'cumulative_session' as const } : baseUsage;
      out.push({ type: 'usage', usage, ...(scope ? { scope } : {}), ts });
    } else if (ev.type === 'turn_ended') {
      if (ev.failure?.kind === 'account_fatal') out.push({ type: 'account_fatal', message: ev.failure.message, statusCode: ev.failure.httpStatus, code: ev.failure.code, ts });
      else if (ev.failure) out.push({ type: 'error', message: ev.failure.message, statusCode: ev.failure.httpStatus, code: ev.failure.code, ts });
      else out.push({ type: 'result', ...(ev.finalText !== undefined ? { text: ev.finalText } : {}), ts });
    }
  }
  return out;
}

export const defaultAgyCliExecutor: AgyCliProcessExecutor = async (req) => {
  const startedAt = Date.now();
  if (req.signal?.aborted) return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 0 };
  const handle = await DEFAULT_LOCAL_SPAWNER.spawn({
    bin: req.bin, args: req.args, cwd: req.cwd, env: req.env,
    stdio: req.stdin !== undefined ? 'pipe-all' : 'stdin-ignore', signal: req.signal,
  });
  const { child } = handle;
  if (req.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(req.stdin);
  }
  let timedOut = false, aborted = false, sawStructured = false, sawActivity = false, rawBytes = 0;
  const rawParts: string[] = [];
  const stderrBuf = createBoundedStderrBuffer(resolveTurnStderrMaxBytes(req.env));
  const lineParser = createNdjsonLineParser((rawLine) => {
    const parsed = parseAgyStreamLine(rawLine);
    const isEmpty = parsed.frameType === 'agy/empty' || rawLine.trim().length === 0;
    const isRaw = parsed.frameType === 'agy/text' && typeof parsed.native === 'string';
    if (!isEmpty && !isRaw) sawStructured = true;
    for (const ev of parsed.events) {
      if (ev.type === 'turn_ended' && ev.outcome === 'cancelled' && !timedOut) aborted = true;
      if (ev.type === 'session_opened' || ev.type === 'thinking_delta' || ev.type === 'tool_started' || ev.type === 'tool_updated' || ev.type === 'tool_ended') sawActivity = true;
    }
    if (isRaw && !sawStructured && !sawActivity && rawBytes < 2048) {
      const trimmed = rawLine.trim();
      if (trimmed) { rawParts.push(trimmed); rawBytes += Buffer.byteLength(trimmed, 'utf8'); }
    }
    for (const ev of toAgyParsedEvents(parsed.events, parsed.usageScope, parsed.explicitContextTokens, Date.now())) req.onEvent(ev);
  });
  const killGrace = req.killGraceMs ?? 1_500;
  const timeoutHandle = req.timeoutMs && req.timeoutMs > 0
    ? setTimeout(() => { timedOut = true; void handle.killTree(killGrace); }, req.timeoutMs).unref()
    : undefined;
  const onAbort = () => { aborted = true; void handle.killTree(killGrace); };
  req.signal?.addEventListener('abort', onAbort, { once: true });
  child.stdout?.on('data', (chunk: Buffer) => { req.onRawActivity?.(); lineParser.push(chunk); });
  child.stderr?.on('data', (chunk: Buffer) => { req.onRawActivity?.(); stderrBuf.push(chunk.toString('utf8')); });
  return await new Promise<AgyCliExecOutcome>((resolve) => {
    child.once('close', (exitCode, signal) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      req.signal?.removeEventListener('abort', onAbort);
      lineParser.flush();
      const stderr = stderrBuf.toString();
      const rawUnstructuredStdout =
        exitCode !== 0 && !stderr.trim() && !sawStructured && !sawActivity && rawParts.length > 0
          ? rawParts.join('\n').trim().slice(0, 2000)
          : undefined;
      void handle.cleanup().finally(() => resolve({
        exitCode, signal, timedOut, aborted, stderr,
        ...(rawUnstructuredStdout ? { rawUnstructuredStdout } : {}),
        durationMs: Date.now() - startedAt,
      }));
    });
  });
};

import { Worker } from 'node:worker_threads';

export interface StallCapture {
  readonly fn: string;
  readonly file: string;
  readonly line: number;
  readonly selfMs: number;
  readonly stack?: string;
}

export interface StallSamplerOptions {
  readonly thresholdMs?: number;
  readonly sampleIntervalMs?: number;
  readonly burst?: number;
  readonly onCapture?: (capture: StallCapture) => void;
  readonly enabled?: boolean;
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { Session } = require('node:inspector/promises');
const heartbeat = new Int32Array(workerData.heartbeat);
let last = Atomics.load(heartbeat, 0);
let lastAt = Date.now();
let inFlight = false;
setInterval(async () => {
  const now = Date.now();
  const current = Atomics.load(heartbeat, 0);
  if (current !== last) { last = current; lastAt = now; return; }
  if (inFlight || now - lastAt < workerData.thresholdMs) return;
  inFlight = true;
  try {
    const session = new Session();
    await session.connectToMainThread();
    const result = await session.post('Runtime.evaluate', { expression: 'new Error().stack', returnByValue: true });
    await session.disconnect();
    const evaluated = result?.result?.value ?? result?.result?.result?.value;
    parentPort.postMessage({ stack: evaluated, selfMs: now - lastAt });
  } catch {}
  inFlight = false;
  lastAt = Date.now();
}, Math.max(10, workerData.sampleIntervalMs));
`;

function parseCapture(stack: unknown, selfMs: number): StallCapture {
  const first = typeof stack === 'string' ? stack.split('\n').find(line => /at\s+/.test(line)) ?? '' : '';
  const named = /at\s+([^ (]+).*?\((.*):(\d+):\d+\)/.exec(first);
  const anonymous = /at\s+(.*):(\d+):\d+/.exec(first);
  return {
    fn: named?.[1] ?? '<anonymous>',
    file: named?.[2] ?? anonymous?.[1] ?? 'unknown',
    line: Number(named?.[3] ?? anonymous?.[2] ?? 0) || 0,
    selfMs: Math.max(0, Math.round(selfMs)),
    ...(typeof stack === 'string' ? { stack: stack.slice(0, 4096) } : {}),
  };
}

export class StallSampler {
  private readonly thresholdMs: number;
  private readonly sampleIntervalMs: number;
  private readonly burst: number;
  private readonly onCapture?: (capture: StallCapture) => void;
  private readonly enabledByOptions: boolean;
  private heartbeat?: Int32Array;
  private heartbeatTimer?: NodeJS.Timeout;
  private worker?: Worker;
  private captures = 0;

  constructor(opts: StallSamplerOptions = {}) {
    this.thresholdMs = Math.max(50, Math.floor(opts.thresholdMs ?? 300));
    this.sampleIntervalMs = Math.max(10, Math.floor(opts.sampleIntervalMs ?? 50));
    this.burst = Math.max(1, Math.floor(opts.burst ?? 3));
    this.onCapture = opts.onCapture;
    const testEnvironment = Boolean(process.env.VITEST || process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test');
    this.enabledByOptions = opts.enabled ?? !testEnvironment;
  }

  start(): boolean {
    if (!this.enabledByOptions) return false;
    if (this.worker) return true;
    this.heartbeat = new Int32Array(new SharedArrayBuffer(4));
    try {
      this.worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { heartbeat: this.heartbeat.buffer, thresholdMs: this.thresholdMs, sampleIntervalMs: this.sampleIntervalMs } });
    } catch {
      this.heartbeat = undefined;
      return false;
    }
    this.worker.on('message', (msg: { stack?: unknown; selfMs?: number }) => {
      if (this.captures >= this.burst) return;
      this.captures += 1;
      this.onCapture?.(parseCapture(msg.stack, msg.selfMs ?? this.thresholdMs));
    });
    this.worker.on('error', () => {});
    this.heartbeatTimer = setInterval(() => {
      if (this.heartbeat) Atomics.add(this.heartbeat, 0, 1);
    }, this.sampleIntervalMs);
    this.heartbeatTimer.unref?.();
    this.worker.unref();
    return true;
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    const worker = this.worker;
    this.worker = undefined;
    this.heartbeat = undefined;
    this.captures = 0;
    void worker?.terminate();
  }
}

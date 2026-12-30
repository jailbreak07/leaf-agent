import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import threads, { type WorkerOptions } from 'node:worker_threads';
import { waitFor } from './async.ts';

// Stop inside the real worker after it has written its blobs but before the
// dispatcher sees the reply. No timing assumptions about how long hashing takes.
export function pausePrepReplies(t: TestContext) {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const preload = `
    import { parentPort, workerData } from 'node:worker_threads';
    const post = parentPort.postMessage.bind(parentPort);
    const gate = workerData.gate;
    parentPort.postMessage = reply => {
      if (reply.result) {
        Atomics.add(gate, 0, 1);
        if (Atomics.wait(gate, 1, 0, 15000) === 'timed-out') throw Error('stuck test gate');
      }
      post(reply);
    };
  `;
  const original = threads.Worker;
  const workers: InstanceType<typeof original>[] = [];
  const urls: string[] = [];
  let cancelled = false;
  threads.Worker = class extends original {
    constructor(url: string | URL, options?: WorkerOptions) {
      if (options?.name !== 'leaf-cas-prep') {
        super(url, options);
        return;
      }
      super(url, {
        ...options,
        workerData: { ...options.workerData, gate },
        execArgv: [...(options.execArgv ?? []), '--import=data:text/javascript,' + encodeURIComponent(preload)],
      });
      workers.push(this);
      urls.push(String(url));
      const post = this.postMessage.bind(this);
      this.postMessage = (message, transferList) => {
        if (message.cancel) cancelled = true;
        post(message, transferList);
      };
    }
  };
  syncBuiltinESMExports();
  const release = () => {
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1);
  };
  t.after(() => {
    release();
    threads.Worker = original;
    syncBuiltinESMExports();
  });
  return {
    workers, urls, release,
    wait: () => waitFor(() => Atomics.load(gate, 0) > 0, 8_000, 'CAS worker reply'),
    waitForCancellation: () => waitFor(() => cancelled, 4000, 'CAS cancellation'),
  };
}

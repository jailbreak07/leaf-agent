// One-shot worker. Keep synchronous PATH traversal and package resolution off Gateway's event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { discoverCliHarnesses, type DiscoveredHarness } from '../../platform/src/index.ts';

export interface InlineProbeResult {
  harnesses: DiscoveredHarness[];
  missingPi: boolean;
}

if (parentPort) {
  const { env, checkPi } = workerData;
  const harnesses = discoverCliHarnesses({ env });
  const missingPi = checkPi && !(await import('../../platform/src/pi-ai-entrypoint.ts')).probePiAiAvailable(env);
  parentPort.postMessage({ harnesses, missingPi } satisfies InlineProbeResult);
}

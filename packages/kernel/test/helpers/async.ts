import assert from 'node:assert/strict';

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pollUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 15,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return Boolean(await predicate());
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 15,
): Promise<void> {
  assert.ok(await pollUntil(predicate, timeoutMs, stepMs), `waitFor timed out after ${timeoutMs}ms`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T = boolean>(
  predicate: () => T | Promise<T>,
  timeoutMs = 4_000,
  stepMsOrLabel: number | string = 20,
): Promise<Exclude<T, false | null | undefined>> {
  const stepMs = typeof stepMsOrLabel === 'number' ? stepMsOrLabel : 20;
  const label = typeof stepMsOrLabel === 'string' ? stepMsOrLabel : 'condition';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val as Exclude<T, false | null | undefined>;
    await sleep(stepMs);
  }
  const finalVal = await predicate();
  if (finalVal) return finalVal as Exclude<T, false | null | undefined>;
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

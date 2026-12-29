export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(15);
  }
  if (await predicate()) return;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

export function cstMs(isoLocal: string): number {
  return Date.parse(`${isoLocal}+08:00`);
}

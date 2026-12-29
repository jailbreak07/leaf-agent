// Keep stable ordering without scheduling a promise (or an OS request) per directory.
export async function mapScanBatch<T, R>(
  items: readonly T[], limit: number, probe: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await probe(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, worker));
  return results;
}

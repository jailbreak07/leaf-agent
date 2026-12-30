import { HostBridgeError, type NodeScanSnapshot } from '../../../../packages/platform/src/desktop-contracts/contracts.ts';

export async function awaitEnvReady(host: any, signal?: AbortSignal): Promise<void> {
  if (!host._envReady || host._envReadySettled || host._envReadyTimedOut || host._closed || signal?.aborted) return;
  if (host._envReadyTimeoutMs <= 0) { host._envReadyTimedOut = true; return; }
  const outcome = await new Promise<'ready' | 'timeout' | 'aborted'>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => { if (timer !== undefined) clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
    const onAbort = () => { cleanup(); resolve('aborted'); };
    const onSettled = () => { cleanup(); resolve('ready'); };
    timer = setTimeout(() => { cleanup(); resolve('timeout'); }, host._envReadyTimeoutMs);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    void host._envReady.then(onSettled, onSettled);
  });
  if (outcome === 'ready') host._envReadySettled = true;
  else if (outcome === 'timeout' && !host._envReadySettled) host._envReadyTimedOut = true;
}

export function notifyEnvHydrated(host: any): void {
  if (!host._scanStarted || host._closed) return;
  host._sync.invalidateScan();
  host._envRefresh = host.scanLocalTools({ quick: false });
  void host._envRefresh.catch(() => {});
}

export async function scanLocalTools(host: any, options?: { signal?: AbortSignal; quick?: boolean }): Promise<NodeScanSnapshot> {
  host._assertOpen();
  if (options?.signal?.aborted) throw new HostBridgeError('unavailable', '扫描已取消');
  await awaitEnvReady(host, options?.signal);
  host._assertOpen();
  if (options?.signal?.aborted) throw new HostBridgeError('unavailable', '扫描已取消');
  host._scanStarted = true;
  const refresh = host._envRefresh;
  const quick = options?.quick ?? false;
  const { scan, snapshot } = await host._sync.runFullScan(quick);
  host._assertOpen();
  if (options?.signal?.aborted) throw new HostBridgeError('unavailable', '扫描已取消');
  if (host._envRefresh && refresh !== host._envRefresh) return host._envRefresh;
  host._sync.acceptScan(scan, quick);
  host._persistNodeConfig();
  host._recordAudit('scan', 'info', `扫描本机工具，用时 ${(snapshot.scanLatencyMs / 1000).toFixed(1)} 秒`);
  host._emit({ type: 'scan', snapshot });
  return snapshot;
}

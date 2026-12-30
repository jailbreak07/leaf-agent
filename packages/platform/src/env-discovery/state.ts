export const discoveryCache: {
  cachedShellEnv: { fingerprint: string; expiresAt: number; env: Record<string, string> } | null;
  cachedSystemProxy: { platform: NodeJS.Platform; expiresAt: number; result: import('./proxy.ts').SystemProxyDiscoveryResult } | null;
} = { cachedShellEnv: null, cachedSystemProxy: null };

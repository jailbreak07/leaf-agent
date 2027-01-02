// Shared outbound address checks for model probes and node pairing.
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { DnsPin } from './fetch-proxy.ts';

function expandIpv6Groups(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  if (!lower.includes(':')) return null;
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(':');
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parts = tail.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
    const octets = parts.map((p) => Number.parseInt(p, 10));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups.length === 8 ? groups : null;
}

type AddressPolicy = 'public' | 'probe' | 'provider' | 'pairing';

function findBlockedIpv4OctetsReason(a: number, b: number, c: number, d: number, policy: AddressPolicy): string | null {
  if (a === 169 && b === 254) {
    return 'link-local / cloud metadata IPv4 (169.254.0.0/16) is forbidden';
  }
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return 'Alibaba Cloud metadata IPv4 (100.100.100.200) is forbidden';
  }
  // Pairing needs LAN, overlay, and wildcard normalization.
  if (policy === 'pairing') return null;
  if (a === 0) {
    return 'unspecified IPv4 (0.0.0.0/8) is forbidden';
  }
  if (a === 127) {
    if (policy === 'public') {
      return 'loopback IPv4 (127.0.0.0/8) is forbidden';
    }
    // Allow local loopback (127.0.0.1 / local Ollama & LM Studio services).
    return null;
  }
  if (a === 192 && b === 0 && c === 0) {
    return 'reserved IPv4 (192.0.0.0/24) is forbidden';
  }
  if (a >= 224) {
    return 'multicast / reserved IPv4 (224.0.0.0/4) is forbidden';
  }
  // Allow 198.18.0.0/15 (RFC 2544 benchmark pool) because Clash/Mihomo/Surge/Sing-box
  // TUN Fake-IP mode maps public provider hostnames into this range.
  if (a === 198 && (b === 18 || b === 19)) {
    return null;
  }
  // User-configured model endpoints may legitimately live on LAN GPU servers (RFC1918)
  // or Tailscale/overlay networks (100.64.0.0/10, excluding 100.100.100.200 blocked above).
  if (policy === 'provider') return null;
  if (a === 100 && b >= 64 && b <= 127) {
    return 'CGNAT / shared address IPv4 (100.64.0.0/10) is forbidden';
  }
  if (a === 10) {
    return 'private network IPv4 (10.0.0.0/8) is forbidden';
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return 'private network IPv4 (172.16.0.0/12) is forbidden';
  }
  if (a === 192 && b === 168) {
    return 'private network IPv4 (192.168.0.0/16) is forbidden';
  }
  return null;
}

/** Strict outbound SSRF check for public-only fetches (blocks loopback, RFC1918, CGNAT, ULA, metadata). */
export function findBlockedPublicAddressReason(hostnameOrIp: string): string | null {
  return findBlockedAddressReason(hostnameOrIp, 'public');
}

/** Strict outbound SSRF check for untrusted/probe fetches (blocks RFC1918, CGNAT, ULA, metadata; allows loopback). */
export function findBlockedProbeAddressReason(hostnameOrIp: string): string | null {
  return findBlockedAddressReason(hostnameOrIp, 'probe');
}

/**
 * SSRF check for user-configured model provider endpoints: blocks cloud metadata,
 * link-local, unspecified (0.0.0.0/8, ::), multicast, and IPv6 transition bypasses,
 * while permitting loopback, TUN Fake-IP (198.18.0.0/15), LAN RFC1918, Tailscale
 * CGNAT (100.64.0.0/10 except 100.100.100.200), and IPv6 ULA (except fd00:ec2::254).
 */
export function findBlockedProviderAddressReason(hostnameOrIp: string): string | null {
  return findBlockedAddressReason(hostnameOrIp, 'provider');
}

export function findBlockedPairingAddressReason(hostnameOrIp: string): string | null {
  return findBlockedAddressReason(hostnameOrIp, 'pairing');
}

function findBlockedAddressReason(hostnameOrIp: string, policy: AddressPolicy): string | null {
  const cleaned = hostnameOrIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .replace(/\.+$/, '');
  if (!cleaned) return 'empty hostname';
  if (
    cleaned === 'metadata.google.internal' ||
    cleaned.endsWith('.metadata.google.internal') ||
    cleaned === 'metadata.goog' ||
    cleaned === 'instance-data' ||
    cleaned === 'instance-data.ec2.internal' ||
    cleaned === 'metadata.azure.internal' ||
    cleaned === 'metadata.tencentyun.com' ||
    cleaned === 'metadata.aliyuncs.com'
  ) {
    return `cloud metadata host "${cleaned}" is forbidden`;
  }
  if (policy === 'public' && (cleaned === 'localhost' || cleaned.endsWith('.localhost'))) {
    return `loopback host "${cleaned}" is forbidden`;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned);
  if (v4) {
    const a = Number.parseInt(v4[1]!, 10);
    const b = Number.parseInt(v4[2]!, 10);
    const c = Number.parseInt(v4[3]!, 10);
    const d = Number.parseInt(v4[4]!, 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) {
      return `invalid IPv4 address "${cleaned}"`;
    }
    return findBlockedIpv4OctetsReason(a, b, c, d, policy);
  }
  const groups = expandIpv6Groups(cleaned);
  if (groups) {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if ((g0 & 0xffc0) === 0xfe80) {
      return 'link-local IPv6 (fe80::/10) is forbidden';
    }
    if (g0 === 0xfd00 && g1 === 0x0ec2 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0x0254) {
      return 'AWS EC2 metadata IPv6 (fd00:ec2::254) is forbidden';
    }
    // Keep wildcard-to-loopback normalization and IPv6 LAN pairing working.
    const strictProbe = policy === 'probe' || policy === 'public';
    const enforceSpecialAndTransition = policy !== 'pairing';
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) {
      if (g7 === 0) return enforceSpecialAndTransition ? 'unspecified IPv6 (::) is forbidden' : null;
      return policy === 'public' ? 'loopback IPv6 (::1) is forbidden' : null;
    }
    if (enforceSpecialAndTransition && (g0 & 0xffc0) === 0xfec0) {
      return 'site-local IPv6 (fec0::/10) is forbidden';
    }
    if (enforceSpecialAndTransition && (g0 & 0xff00) === 0xff00) {
      return 'multicast IPv6 (ff00::/8) is forbidden';
    }
    if (strictProbe && (g0 & 0xfe00) === 0xfc00) {
      return 'unique local IPv6 (fc00::/7) is forbidden';
    }
    // Check embedded metadata addresses under all policies. Probe and provider policies
    // also forbid whole transition prefixes regardless of the embedded address.
    function embeddedIpv4(hi: number, lo: number, label: string, prefixReason?: string): string | null {
      const reason = findBlockedIpv4OctetsReason(hi >> 8, hi & 0xff, lo >> 8, lo & 0xff, policy);
      return reason ? `${label} (${reason})` : enforceSpecialAndTransition ? prefixReason ?? null : null;
    }
    // IPv4-mapped IPv6 ::ffff:a.b.c.d (RFC 4291)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return embeddedIpv4(g6, g7, 'IPv4-mapped address');
    }
    // IPv4-translated IPv6 ::ffff:0:a.b.c.d (RFC 2765)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return embeddedIpv4(g6, g7, 'IPv4-translated IPv6 address', 'IPv4-translated IPv6 (::ffff:0:0:0/96) is forbidden');
    }
    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return embeddedIpv4(g6, g7, 'NAT64 embedded-IPv4 address', 'NAT64 embedded-IPv4 IPv6 (64:ff9b::/96) is forbidden');
    }
    // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
    if (enforceSpecialAndTransition && g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
      return 'NAT64 local-use IPv6 (64:ff9b:1::/48) is forbidden';
    }
    // 6to4 prefix 2002::/16 (RFC 3056, embeds IPv4 in g1:g2)
    if (g0 === 0x2002) {
      return embeddedIpv4(g1, g2, '6to4 embedded-IPv4 address', '6to4 embedded-IPv4 IPv6 (2002::/16) is forbidden');
    }
    // Deprecated IPv4-compatible IPv6 ::a.b.c.d (::/96 excluding :: and ::1)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return embeddedIpv4(g6, g7, 'IPv4-compatible IPv6 address', 'IPv4-compatible IPv6 (::/96) is forbidden');
    }
    // Teredo tunneling 2001::/32 (embeds obfuscated IPv4 in g6^ffff:g7^ffff)
    if (g0 === 0x2001 && g1 === 0) {
      const hi = g6 ^ 0xffff;
      const lo = g7 ^ 0xffff;
      return embeddedIpv4(hi, lo, 'Teredo IPv6 address', 'Teredo tunneling IPv6 (2001::/32) is forbidden');
    }
  }
  return null;
}

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export async function checkResolvedDnsForSsrf(
  host: string,
  deadline: number,
  lookupImpl: DnsLookupAllFn = (hostname, options) => dns.lookup(hostname, options),
  blockedReason: (address: string) => string | null = findBlockedProbeAddressReason,
): Promise<
  | { status: 'ok'; pin?: DnsPin }
  | { status: 'blocked'; reason: string }
  | { status: 'timeout' }
  | { status: 'error'; reason: string }
> {
  const rawHost = host.replace(/^\[|\]$/g, '');
  if (net.isIP(rawHost) !== 0) {
    const ipBlocked = blockedReason(rawHost);
    return ipBlocked ? { status: 'blocked', reason: ipBlocked } : { status: 'ok' };
  }
  const remainingDnsMs = Math.max(1, deadline - Date.now());
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resolved = await Promise.race([
      lookupImpl(rawHost, { all: true }),
      new Promise<never>((_, reject) => {
        dnsTimer = setTimeout(
          () => reject(Object.assign(new Error('DNS_TIMEOUT'), { code: 'ETIMEDOUT' })),
          remainingDnsMs,
        );
        dnsTimer.unref?.();
      }),
    ]);
    if (!Array.isArray(resolved) || resolved.length === 0) {
      return { status: 'error', reason: 'DNS lookup returned no IP addresses' };
    }
    const addresses: LookupAddress[] = [];
    for (const { address, family } of resolved) {
      if ((family !== 4 && family !== 6) || net.isIP(address) !== family) {
        return { status: 'error', reason: 'DNS lookup returned an invalid address' };
      }
      const dnsBlocked = blockedReason(address);
      if (dnsBlocked) return { status: 'blocked', reason: dnsBlocked };
      addresses.push({ address, family });
    }
    return { status: 'ok', pin: { host: rawHost, addresses } };
  } catch (dnsErr: unknown) {
    const code = typeof (dnsErr as { code?: unknown } | null)?.code === 'string'
      ? (dnsErr as { code: string }).code
      : '';
    if (code === 'ETIMEDOUT') {
      return { status: 'timeout' };
    }
    const msg = dnsErr instanceof Error ? dnsErr.message : String(dnsErr ?? 'DNS lookup failed');
    return { status: 'error', reason: code || msg || 'DNS lookup failed' };
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
}

export type SsrfErrorCode = 'SSRF_BLOCKED' | 'SSRF_REDIRECT_BLOCKED';

export class SsrfBlockedError extends Error {
  readonly code: SsrfErrorCode;
  readonly reason: string;

  constructor(code: SsrfErrorCode, reason: string, message?: string) {
    super(message ?? `Outbound request blocked by SSRF policy: ${reason}`);
    this.name = 'SsrfBlockedError';
    this.code = code;
    this.reason = reason;
  }
}

export interface FetchWithSsrfGuardOptions {
  readonly fetchImpl?: typeof fetch;
  readonly lookupImpl?: DnsLookupAllFn;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly dnsTimeoutMs?: number;
  readonly addressPolicy?: AddressPolicy;
  /** Permit loopback on the initial request only (e.g. local test/custom API base). Redirects from non-loopback never permit loopback. */
  readonly allowInitialLoopback?: boolean;
  /** Require https: on the initial request. Downgrading https: -> http: on redirects is always blocked. */
  readonly httpsOnly?: boolean;
  /** Max 3xx redirect hops to validate and follow (default 0: fail on any redirect). */
  readonly maxRedirects?: number;
  /** Optional per-hop URL policy hook; return a reason string to reject. */
  readonly validateUrl?: (url: URL, hop: number) => string | null | undefined;
}

export interface GuardedFetchResult extends AsyncDisposable {
  readonly response: Response;
  readonly finalUrl: string;
  readonly redirectCount: number;
}

const DEFAULT_SSRF_DNS_TIMEOUT_MS = 5_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function isLoopbackHostOrIp(hostname: string): boolean {
  const cleaned = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!.replace(/\.+$/, '');
  if (!cleaned) return false;
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost')) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleaned)) return true;
  const groups = expandIpv6Groups(cleaned);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff && (g6 >> 8) === 127) return true;
  return false;
}

function isLoopbackProxyUrl(proxyUrl: string | undefined): boolean {
  if (!proxyUrl) return false;
  try {
    return isLoopbackHostOrIp(new URL(proxyUrl).hostname);
  } catch {
    return false;
  }
}

function policyChecker(policy: AddressPolicy): (hostOrIp: string) => string | null {
  switch (policy) {
    case 'public': return findBlockedPublicAddressReason;
    case 'probe': return findBlockedProbeAddressReason;
    case 'provider': return findBlockedProviderAddressReason;
    case 'pairing': return findBlockedPairingAddressReason;
  }
}

function isRedirectResponse(res: Response): boolean {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
}

/**
 * Outbound HTTP(S) fetch with static SSRF checks, DNS rebinding protection via
 * `checkResolvedDnsForSsrf` + `createPinnedFetch`, and hop-by-hop redirect validation.
 * Callers MUST dispose the returned handle (`await using`) after consuming `response.body`.
 */
export async function fetchWithSsrfGuard(
  url: string | URL,
  init: RequestInit = {},
  opts: FetchWithSsrfGuardOptions = {},
): Promise<GuardedFetchResult> {
  let currentUrl: URL;
  try {
    currentUrl = typeof url === 'string' ? new URL(url) : new URL(url.toString());
  } catch {
    throw new SsrfBlockedError('SSRF_BLOCKED', 'invalid URL');
  }

  const baseFetch = opts.fetchImpl ?? globalThis.fetch;
  const env = opts.env ?? process.env;
  const maxRedirects = Math.max(0, Math.trunc(opts.maxRedirects ?? 0));
  const dnsTimeoutMs = Math.max(100, Math.trunc(opts.dnsTimeoutMs ?? DEFAULT_SSRF_DNS_TIMEOUT_MS));
  const basePolicy: AddressPolicy = opts.addressPolicy ?? 'public';
  const initialWasHttps = currentUrl.protocol === 'https:';
  const initialWasLoopback = isLoopbackHostOrIp(currentUrl.hostname);

  let currentMethod = (init.method ?? 'GET').toUpperCase();
  const currentHeaders = new Headers(init.headers);
  let currentBody = init.body;

  for (let hop = 0; ; hop += 1) {
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new SsrfBlockedError('SSRF_BLOCKED', `unsupported protocol "${currentUrl.protocol}"`);
    }
    if ((opts.httpsOnly || (hop > 0 && initialWasHttps)) && currentUrl.protocol !== 'https:') {
      throw new SsrfBlockedError(
        hop > 0 ? 'SSRF_REDIRECT_BLOCKED' : 'SSRF_BLOCKED',
        hop > 0 ? 'HTTPS-to-HTTP redirect downgrade is forbidden' : 'HTTPS protocol is required',
      );
    }
    if (currentUrl.username || currentUrl.password) {
      throw new SsrfBlockedError('SSRF_BLOCKED', 'embedded URL credentials are forbidden');
    }

    const customRejection = opts.validateUrl?.(currentUrl, hop);
    if (customRejection) {
      throw new SsrfBlockedError(hop > 0 ? 'SSRF_REDIRECT_BLOCKED' : 'SSRF_BLOCKED', customRejection);
    }

    let hopPolicy: AddressPolicy = basePolicy;
    if (hop === 0 && opts.allowInitialLoopback && initialWasLoopback && basePolicy === 'public') {
      hopPolicy = 'probe';
    } else if (hop > 0 && !initialWasLoopback && basePolicy === 'probe') {
      hopPolicy = 'public';
    }
    const blockedFn = policyChecker(hopPolicy);
    const host = currentUrl.hostname.toLowerCase();
    const staticBlocked = blockedFn(host);
    if (staticBlocked) {
      throw new SsrfBlockedError(hop > 0 ? 'SSRF_REDIRECT_BLOCKED' : 'SSRF_BLOCKED', staticBlocked);
    }

    const needsTransport = baseFetch === globalThis.fetch || Boolean(opts.lookupImpl);
    let response: Response;
    let disposeTransport: (() => Promise<void>) | null = null;

    if (!needsTransport) {
      const reqInit: RequestInit = {
        ...init,
        method: currentMethod,
        headers: currentHeaders,
        redirect: maxRedirects === 0 ? 'error' : 'manual',
      };
      if (currentBody !== undefined) {
        reqInit.body = currentBody;
      } else {
        delete reqInit.body;
      }
      response = await baseFetch(currentUrl.toString(), reqInit);
    } else {
      const { createPinnedFetch, readProxyEnvConfig, shouldProxyUrl } = await import('./fetch-proxy.ts');
      const isProxied = shouldProxyUrl(currentUrl, env, opts.platform);
      let skipLiveDns = false;
      if (isProxied) {
        const proxyCfg = readProxyEnvConfig(env);
        const effectiveProxy =
          currentUrl.protocol === 'https:'
            ? (proxyCfg.httpsProxy ?? proxyCfg.httpProxy)
            : proxyCfg.httpProxy;
        if (!isLoopbackProxyUrl(effectiveProxy)) {
          skipLiveDns = true;
        }
      }

      let pin: DnsPin | undefined;
      if (!skipLiveDns) {
        const dnsCheck = await checkResolvedDnsForSsrf(
          host,
          Date.now() + dnsTimeoutMs,
          opts.lookupImpl,
          blockedFn,
        );
        if (dnsCheck.status === 'blocked') {
          throw new SsrfBlockedError(hop > 0 ? 'SSRF_REDIRECT_BLOCKED' : 'SSRF_BLOCKED', dnsCheck.reason);
        }
        if (dnsCheck.status === 'timeout') {
          throw Object.assign(new Error(`DNS lookup timed out for "${host}"`), { code: 'ETIMEDOUT' });
        }
        if (dnsCheck.status === 'error') {
          throw Object.assign(new Error(`DNS lookup failed for "${host}": ${dnsCheck.reason}`), { code: 'ENOTFOUND' });
        }
        if (!isProxied && baseFetch === globalThis.fetch && dnsCheck.pin) {
          pin = dnsCheck.pin;
        }
      }

      const transport = await createPinnedFetch(pin, baseFetch, { env, platform: opts.platform });
      disposeTransport = async () => {
        await transport[Symbol.asyncDispose]();
      };
      try {
        const reqInit: RequestInit = {
          ...init,
          method: currentMethod,
          headers: currentHeaders,
          redirect: maxRedirects === 0 ? 'error' : 'manual',
        };
        if (currentBody !== undefined) {
          reqInit.body = currentBody;
        } else {
          delete reqInit.body;
        }
        response = await transport.fetchFn(currentUrl.toString(), reqInit);
      } catch (err) {
        try { await disposeTransport(); } catch { /* ignore */ }
        throw err;
      }
    }

    if (!isRedirectResponse(response)) {
      return {
        response,
        finalUrl: currentUrl.toString(),
        redirectCount: hop,
        async [Symbol.asyncDispose]() {
          if (disposeTransport) await disposeTransport();
        },
      };
    }

    // Redirect handling: always cancel body and dispose current hop's pinned transport.
    const location = response.headers.get('location')?.trim() ?? '';
    const status = response.status;
    await response.body?.cancel().catch(() => {});
    if (disposeTransport) {
      try { await disposeTransport(); } catch { /* ignore */ }
    }

    if (maxRedirects === 0) {
      throw new SsrfBlockedError('SSRF_REDIRECT_BLOCKED', `unexpected HTTP ${status} redirect is forbidden`);
    }
    if (!REDIRECT_STATUS_CODES.has(status) || !location) {
      throw new SsrfBlockedError('SSRF_REDIRECT_BLOCKED', `redirect HTTP ${status} missing valid Location header`);
    }
    if (hop >= maxRedirects) {
      throw new SsrfBlockedError('SSRF_REDIRECT_BLOCKED', `redirect limit (${maxRedirects}) exceeded`);
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new SsrfBlockedError('SSRF_REDIRECT_BLOCKED', 'redirect Location is not a valid URL');
    }

    // Strip credentials when crossing origin boundaries so tokens never leak to CDN/third-party targets.
    if (nextUrl.origin !== currentUrl.origin) {
      currentHeaders.delete('authorization');
      currentHeaders.delete('proxy-authorization');
      currentHeaders.delete('cookie');
    }
    if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      currentHeaders.delete('content-length');
      currentHeaders.delete('content-type');
    }
    currentUrl = nextUrl;
  }
}

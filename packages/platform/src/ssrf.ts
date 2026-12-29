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

type AddressPolicy = 'probe' | 'provider' | 'pairing';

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

/** Strict outbound SSRF check for untrusted/public-only fetches (blocks RFC1918, CGNAT, ULA, metadata). */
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
    const strictProbe = policy === 'probe';
    const enforceSpecialAndTransition = policy !== 'pairing';
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) {
      return enforceSpecialAndTransition && g7 === 0 ? 'unspecified IPv6 (::) is forbidden' : null;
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

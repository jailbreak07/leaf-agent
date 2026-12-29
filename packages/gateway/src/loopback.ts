const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

export function isLoopbackAddress(address: string | undefined | null): boolean {
  if (!address) return false;
  let normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized.startsWith('::ffff:')) {
    normalized = normalized.slice(7);
  }
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    IPV4_LOOPBACK_RE.test(normalized)
  );
}

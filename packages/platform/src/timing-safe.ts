import crypto from 'node:crypto';

/**
 * Constant-time UTF-8 string equality check that does not short-circuit or leak
 * byte-length timing mismatches (hashes both UTF-8 strings to fixed 32-byte SHA-256
 * digests before comparing with `crypto.timingSafeEqual`).
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  const hashesMatch = crypto.timingSafeEqual(digestA, digestB);
  return hashesMatch && a.length === b.length;
}

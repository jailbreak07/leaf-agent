// Shared by the HOME seeder and the read-only trace viewer. A lookup must
// resolve the same slot and actor segments without running a seeder or lease.
import crypto from 'node:crypto';

const CLEAN_PERSISTENT_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

/**
 * Injective, traversal-proof persistent home segment sanitizer.
 * Rejects NUL bytes; keeps clean single-segment IDs readable and appends a SHA-256 suffix
 * whenever sanitization or truncation occurs so distinct inputs (e.g. `a/b` vs `a_b`, `../x` vs `x`)
 * can never collide or escape the root directory.
 */
export function sanitizePersistentHomeSegment(raw: string | undefined, fallback: string): string {
  if (raw !== undefined && raw.includes('\0')) {
    throw new Error('Invalid persistent home segment: NUL byte is forbidden');
  }
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  if (CLEAN_PERSISTENT_SEGMENT_RE.test(trimmed) && !trimmed.includes('..') && !trimmed.includes('__h_')) {
    return trimmed;
  }
  const hash = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
  const base =
    trimmed
      .replace(/\.\./g, '_')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^[._]+/, '')
      .slice(0, 28) || fallback;
  return `${base}__h_${hash}`;
}

export function localAgySlotId(loginDir: string, runtimeId?: string): string {
  const profile = crypto.createHash('sha256').update(JSON.stringify([loginDir, runtimeId])).digest('hex').slice(0, 16);
  return `local-agy-${profile}`;
}

// Shared internal primitives for @leaf/runner modules (error formatting, errno extraction,
// plain-object narrowing, and positive-integer parsing). Not part of the public package API.

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function getErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = (err as NodeJS.ErrnoException).code;
  if (typeof code !== 'string') return undefined;
  const trimmed = code.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function extractFsErrnoCode(err: unknown): string {
  return getErrnoCode(err) ?? 'FS_ERROR';
}

export function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

export function parsePosInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

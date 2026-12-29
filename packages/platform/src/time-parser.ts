// Pure, zero-dependency time and duration expression parser shared across leaf packages.
// Supports relative durations ("500ms", "10s", "30m", "2h", "1d"), 10/13-digit Unix timestamps,
// 24h local clock times ("09:00", "14:30:00"), and ISO / "YYYY-MM-DD HH:MM(:SS)?" timestamps.

const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

export function parseDurationMs(expr: string): number | null {
  const m = expr.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i);
  if (!m) return null;
  const value = Number.parseFloat(m[1]!);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = m[2]!.toLowerCase();
  const mult =
    unit === 'ms'
      ? 1
      : unit === 's'
        ? 1_000
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 86_400_000;
  return Math.round(value * mult);
}

export function nextLocalClockTime(now: number, hours: number, mins: number, secs = 0): number {
  const target = new Date(now);
  target.setHours(hours, mins, secs, 0);
  if (target.getTime() <= now) {
    // Reapply the requested wall time, since today's DST gap may have shifted it.
    target.setHours(hours + 24, mins, secs, 0);
  }
  return target.getTime();
}

/** Never let Date.parse guess numeric units or silently roll invalid calendar dates. */
export function parseAbsoluteTime(value: string): number | undefined {
  if (/^\d{10}$/.test(value)) return Number(value) * 1_000;
  if (/^\d{13}$/.test(value)) return Number(value);
  if (!Number.isNaN(Number(value))) return undefined;

  const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(value);
  if (date) {
    const year = Number(date[1]);
    const month = Number(date[2]);
    const day = Number(date[3]);
    const calendar = new Date(0);
    calendar.setUTCFullYear(year, month - 1, day);
    if (calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parse a `when` or `until` expression into an epoch millisecond timestamp.
 * Supports:
 *  - Unix seconds (10 digits) or milliseconds (13 digits)
 *  - relative durations: "500ms", "10s", "30m", "2h", "1d"
 *  - 24h clock time: "09:00", "14:30:00" (today or tomorrow if already past)
 *  - ISO / "YYYY-MM-DD HH:MM(:SS)?" timestamps
 */
export function parseWhenTime(expr: string | number, now: number = Date.now()): number {
  const trimmed = String(expr).trim();
  if (!trimmed) {
    throw new Error('Empty time expression');
  }
  const relMs = parseDurationMs(trimmed);
  if (relMs !== null) {
    return now + relMs;
  }
  const clockMatch = trimmed.match(CLOCK_RE);
  if (clockMatch) {
    const hours = Number.parseInt(clockMatch[1]!, 10);
    const mins = Number.parseInt(clockMatch[2]!, 10);
    const secs = clockMatch[3] ? Number.parseInt(clockMatch[3], 10) : 0;
    if (hours > 23 || mins > 59 || secs > 59) {
      throw new Error(`Invalid clock time: ${expr}`);
    }
    return nextLocalClockTime(now, hours, mins, secs);
  }
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = parseAbsoluteTime(normalized);
  if (parsed !== undefined) {
    return parsed;
  }
  throw new Error(`Unsupported time expression: ${JSON.stringify(expr)}`);
}

// Depth-8 OAR-to-Leaf secret scrubber and primitive object/number guards.
// Zero top-level await.

import { isSecretKeyName } from '../../../../platform/src/index.ts';
import type { HarnessOpenOptions } from '../../contracts/driver.ts';
import { redactSecrets } from '../../contracts/failure.ts';

export interface SecretScrubber {
  redactText(text: string): string;
  redact<T>(value: T): T;
}

const SECRET_ENV_NAME_RE = /(?:TOKEN|SECRET|KEY|PASS|PASSWORD|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER|HEADER)/i;
const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|x[-_]?api[-_]?key|api[-_]?key|access[-_]?key|secret[-_]?key|signing[-_]?key|session[-_]?key|refresh[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|secret|password|passwd|passphrase|pin|credential|credentials|private[-_]?key|session[-_]?token)$/i;

function extractUrlPassword(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    return u.password && u.password.length >= 6 ? decodeURIComponent(u.password) : null;
  } catch {
    return null;
  }
}

/** Creates a depth-8 secret scrubber redacting sensitive keys and session credential literals without premature truncation. */
export function createSecretScrubber(options: Pick<HarnessOpenOptions, 'env' | 'mcpServers'>): SecretScrubber {
  const literals = new Set<string>();
  const addLiteral = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed.length >= 8 && !trimmed.startsWith('/') && !trimmed.includes('\n')) {
      literals.add(trimmed);
    }
    const bearer = /\bBearer\s+([^\s"',;]+)/i.exec(trimmed);
    if (bearer?.[1] && bearer[1].length >= 8) literals.add(bearer[1]);
    const urlPass = extractUrlPassword(trimmed);
    if (urlPass) literals.add(urlPass);
  };

  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (SECRET_ENV_NAME_RE.test(k) || /_URL$/i.test(k)) addLiteral(v);
    }
  }
  if (options.mcpServers) {
    for (const srv of options.mcpServers) {
      if (srv.url) addLiteral(srv.url);
      if (srv.env) {
        for (const v of Object.values(srv.env)) addLiteral(v);
      }
      if (srv.headers) {
        for (const v of Object.values(srv.headers)) addLiteral(v);
      }
    }
  }
  const sortedLiterals = [...literals].sort((a, b) => b.length - a.length);

  const redactText = (input: string): string => {
    let out = redactSecrets(input);
    for (const lit of sortedLiterals) {
      if (out.includes(lit)) out = out.replaceAll(lit, '[REDACTED]');
    }
    return out;
  };

  const scrub = (val: unknown, seen: WeakSet<object>, depth: number): unknown => {
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return redactText(val);
    if (typeof val !== 'object') return val;
    if (depth <= 0) return '[TRUNCATED]';
    if (seen.has(val)) return '[CIRCULAR]';
    seen.add(val);
    if (Array.isArray(val)) {
      return val.map((item) => scrub(item, seen, depth - 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) || isSecretKeyName(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrub(v, seen, depth - 1);
      }
    }
    return out;
  };

  return {
    redactText,
    redact<T>(value: T): T {
      return scrub(value, new WeakSet<object>(), 8) as T;
    },
  };
}

export function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asNonNegNum(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

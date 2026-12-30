import { parseArgs } from 'node:util';
import { findSecretViolation, redactSecrets } from '../../../platform/src/index.ts';
import type { NodePlacement, RuntimeCapability } from '../protocol.ts';
import { sanitizeUrlForError } from '../remote-pairing.ts';
import { TOKEN_FORBIDDEN_CHAR_RE, type NodeCliMode } from './contracts.ts';

export function parseRuntimes(specs: string[]): RuntimeCapability[] {
  return (specs.length > 0 ? specs : ['default:2']).map((spec) => {
    const parts = spec.split(':');
    const agentType = (parts[0] ?? '').trim();
    const max = parts[1] !== undefined ? Number(parts[1]) : 2;
    if (parts.length > 2 || !agentType || !Number.isInteger(max) || max < 1) {
      throw new Error(`Invalid --agent "${spec}" (expected <agentType>:<maxConcurrency>)`);
    }
    return { agentType, maxConcurrency: max, availableConcurrency: max, health: 'healthy' as const };
  });
}

export function parseCapabilities(cliCaps: readonly string[], envRaw: string | undefined): string[] | undefined {
  const rawList: string[] = [];
  if (envRaw && envRaw.trim()) {
    for (const part of envRaw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) rawList.push(trimmed);
    }
  }
  for (const raw of cliCaps) {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('Invalid --capability: tag must not be empty');
    }
    rawList.push(trimmed);
  }
  if (rawList.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of rawList) {
    if (findSecretViolation(tag, 'capability')) {
      throw new Error('Invalid --capability: secret-like values are forbidden');
    }
    if (TOKEN_FORBIDDEN_CHAR_RE.test(tag) || tag.length > 64) {
      throw new Error(`Invalid --capability "${redactSecrets(tag)}" (must be 1..64 chars with no whitespace/control chars)`);
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

export function parseNodeMode(raw: string | undefined, defaultMode: NodeCliMode = 'local'): NodeCliMode {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return defaultMode;
  if (norm === 'local' || norm === 'local-fs') return 'local';
  if (norm === 'remote-cas') return 'remote-cas';
  throw new Error(`Invalid --mode "${raw}" (expected local | remote-cas)`);
}

export function parseNodePlacement(raw: string | undefined, mode: NodeCliMode): NodePlacement {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return mode === 'remote-cas' ? 'desktop' : 'server';
  if (norm === 'server' || norm === 'desktop') return norm;
  throw new Error(`Invalid --placement "${raw}" (expected server | desktop)`);
}

export function parseOptionalNonNegInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}" (expected non-negative integer)`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flagName} "${raw}" (expected non-negative integer)`);
  }
  return parsed;
}

export function validateWsUrl(raw: string): string {
  let parsed: URL;
  try {
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
      throw new Error('missing scheme');
    }
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (expected ws:// or wss:// URL)`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (protocol must be ws: or wss:)`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (missing hostname)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (embedded credentials are forbidden)`);
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (query strings and fragments are forbidden)`);
  }
  return raw;
}

export type ParseNodeCliArgvResult =
  | {
      ok: true;
      parsed: ReturnType<typeof parseArgs>;
      inlineApplyPlanId: string | undefined;
    }
  | {
      ok: false;
      errorLine: string;
    };

export function parseNodeCliArgv(argv: string[]): ParseNodeCliArgvResult {
  // Support `--apply=<plan-id>` alongside `--apply <plan-id>` and bare `--apply` (B3).
  let inlineApplyPlanId: string | undefined;
  const normalizedArgv: string[] = [];
  let afterDoubleDash = false;
  for (const arg of argv) {
    if (arg === '--') {
      afterDoubleDash = true;
      normalizedArgv.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('--apply=')) {
      const val = arg.slice('--apply='.length).trim();
      if (!val) {
        return {
          ok: false,
          errorLine: 'leaf node: option --apply must not be empty when given a value\n',
        };
      }
      inlineApplyPlanId = val;
      normalizedArgv.push('--apply');
      continue;
    }
    normalizedArgv.push(arg);
  }

  try {
    const parsed = parseArgs({
      args: normalizedArgv,
      strict: true,
      allowPositionals: true,
      options: {
        'node-id': { type: 'string' },
        url: { type: 'string' },
        code: { type: 'string' },
        'code-file': { type: 'string' },
        label: { type: 'string' },
        'identity-file': { type: 'string' },
        token: { type: 'string' },
        passphrase: { type: 'string' },
        'token-file': { type: 'string' },
        'private-key-file': { type: 'string' },
        mode: { type: 'string' },
        placement: { type: 'string' },
        agent: { type: 'string', multiple: true },
        capability: { type: 'string', multiple: true },
        'data-dir': { type: 'string' },
        'state-db': { type: 'string' },
        'traces-dir': { type: 'string' },
        socket: { type: 'string' },
        'policy-file': { type: 'string' },
        'drain-ms': { type: 'string' },
        plan: { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        runtime: { type: 'string' },
        model: { type: 'string' },
        'config-dir': { type: 'string' },
        'verify-inference': { type: 'boolean', default: false },
        'timeout-ms': { type: 'string' },
        'ttl-ms': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    return { ok: true, parsed, inlineApplyPlanId };
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    return { ok: false, errorLine: `leaf node: ${msg}\n` };
  }
}

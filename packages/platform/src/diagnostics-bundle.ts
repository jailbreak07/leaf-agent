import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './secret-guard.ts';

export interface DiagnosticsBundleOptions {
  readonly dataDir?: string;
  readonly sections?: Readonly<Record<string, string | readonly string[]>>;
  readonly logNames?: readonly string[];
  readonly maxTailBytes?: number;
  readonly maxLines?: number;
}

const DEFAULT_LOGS = [
  'gateway.log', 'kernel.log', 'runner.log', 'execd.log', 'desktop.log', 'boot-fatal.log',
  'cli-stderr.log', 'rum-ring.json',
];

const DIAGNOSTICS_BEARER_FALLBACK_RE =
  /(?<![A-Za-z0-9])(Bearer[ \t]+)(?!\[REDACTED(?:[:_][^\]]+)?\]|(?:true|false|none|null|unset|required|optional|present|missing|configured|expected|invalid|expired|rejected|disabled|enabled|placeholder|authentication|authorization|credentials?|token|header|scheme|auth)(?=[\s'"`\\,;|<>()[\]{}]|$)|\$[A-Za-z_][A-Za-z0-9_]*(?=[\s'"`\\,;|<>()[\]{}]|$)|(?:•{3,}|\*{3,})(?=[\s'"`\\,;|<>()[\]{}]|$))([^\s'"`\\,;|<>()[\]{}]{4,})/gi;
const DIAGNOSTICS_TRUNCATED_JWT_RE = /\beyJ[A-Za-z0-9_.-]{10,}\b/g;

export function redactDiagnosticsText(input: string): string {
  let out = redactSecrets(input)
    .replace(DIAGNOSTICS_BEARER_FALLBACK_RE, '$1[REDACTED]')
    .replace(DIAGNOSTICS_TRUNCATED_JWT_RE, '[REDACTED]');
  for (const candidate of [process.env.HOME, process.env.USERPROFILE, os.hostname()]) {
    if (candidate?.trim()) out = out.split(candidate).join('[local]');
  }
  try {
    const user = os.userInfo().username;
    if (user) out = out.replace(new RegExp(user.replace(/[.*+?^${}()|[\[\]\\]/g, '\\$&'), 'g'), '[user]');
  } catch { /* minimal containers may not expose userInfo */ }
  return out.replace(/[\r\n]+/g, '\n').slice(0, 512 * 1024);
}

export async function buildDiagnosticsBundle(opts: DiagnosticsBundleOptions = {}): Promise<string> {
  const lines: string[] = [];
  const sections = opts.sections ?? {};
  for (const [name, value] of Object.entries(sections)) {
    lines.push(`[${name}]`);
    lines.push(...(Array.isArray(value) ? value : [value]));
  }
  if (opts.dataDir) {
    const dir = path.join(opts.dataDir, 'logs');
    const maxBytes = Math.max(1024, opts.maxTailBytes ?? 128 * 1024);
    for (const name of opts.logNames ?? DEFAULT_LOGS) {
      try {
        const raw = await fs.readFile(path.join(dir, name), 'utf8');
        const tail = Buffer.from(raw, 'utf8').subarray(Math.max(0, Buffer.byteLength(raw) - maxBytes)).toString('utf8');
        lines.push(`[log:${name}]`, ...tail.split('\n').filter(Boolean).slice(-(opts.maxLines ?? 120)));
      } catch { /* absent logs are expected */ }
    }
  }
  return redactDiagnosticsText(lines.join('\n'));
}

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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

export function redactDiagnosticsText(input: string): string {
  let out = input.replace(/Bearer\s+[^\s,;}]+/gi, 'Bearer [redacted]')
    .replace(/(\b(?:api[_-]?key|token|secret|password|passphrase|cookie|authorization)\s*[:=])\s*[^\s,;}]+/gi, '$1 [redacted]')
    .replace(/\b(?:sk|ghp|xox[baprs])-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_.-]{10,}\b/g, '[redacted]');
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

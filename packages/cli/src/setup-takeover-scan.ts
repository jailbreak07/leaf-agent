// `leaf setup scan-work` — Explicit, read-only local user-history & active-project scanner.
// Zero credential reads, deterministic secret redaction, strict UTF-8 byte ceiling.

import {
  cliErrorWriter,
  errorMessage,
  parseStrictCliArgs,
  parseStrictUint,
} from './cli-output.ts';
import { expandLeadingTilde } from './doctor-setup.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_DEFAULT_SOURCES,
  DEFAULT_TAKEOVER_DAYS,
  DEFAULT_TAKEOVER_MAX_BYTES,
  DEFAULT_TAKEOVER_MAX_PROJECTS,
  MAX_TAKEOVER_MAX_BYTES,
  MIN_TAKEOVER_MAX_BYTES,
  TAKEOVER_HISTORY_SOURCES,
  resolveHomeDir,
  scanLocalHistoryTakeover,
  truncateUnicodeSafe,
  type HistoryTakeoverScanOptions,
  type HistoryTakeoverScanResult,
  type TakeoverGitSummary,
  type TakeoverHistorySource,
} from '../../node/src/index.ts';
import { redactSecrets } from '../../platform/src/index.ts';

const VALID_TAKEOVER_SOURCE_SET = new Set<string>(TAKEOVER_HISTORY_SOURCES);

const SETUP_TAKEOVER_SCAN_HELP = `leaf setup scan-work — Read-only local user-question & active-project scanner

Usage:
  leaf setup scan-work [options]

Options:
  --days <N>            Lookback window in days (1..90, default: ${DEFAULT_TAKEOVER_DAYS})
  --max-bytes <N>       Hard UTF-8 JSON byte cap (${MIN_TAKEOVER_MAX_BYTES}..${MAX_TAKEOVER_MAX_BYTES}, default: ${DEFAULT_TAKEOVER_MAX_BYTES})
  --max-projects <N>    Max active projects to include (1..32, default: ${DEFAULT_TAKEOVER_MAX_PROJECTS})
  --roots <dir>         Additional project root directory to inspect (repeatable or comma-separated)
  --sources <list>      CLI history sources to scan (repeatable or comma-separated; default: ${CLI_DEFAULT_SOURCES.join(',')})
                        Valid: ${TAKEOVER_HISTORY_SOURCES.join(', ')}
  --home <dir>          Override home directory for local CLI session discovery
  --json                Emit compact machine-readable JSON (strictly bounded by --max-bytes)
  -h, --help            Show this help

Security:
  Strictly read-only. Extracts only human-authored user messages (skips assistant output & tool
  results), git branch/status/recent commit titles, and project rule excerpts (CLAUDE.md /
  AGENTS.md / .cursorrules). Never reads OAuth tokens, Cookies, Keychains, SSH keys, or .env files.
`;

export interface RunSetupTakeoverScanCliOptions {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly scanOverrides?: Partial<HistoryTakeoverScanOptions>;
}

function parseBoundedIntFlag(raw: string, flagName: string, min: number, max: number): number {
  const parsed = parseStrictUint(raw, min, max);
  if (parsed === null) {
    throw new Error(`invalid ${flagName} "${raw}" (expected integer ${min}..${max})`);
  }
  return parsed;
}

function parseSourcesArgs(rawSources: readonly string[] | undefined): TakeoverHistorySource[] | undefined {
  if (!rawSources || rawSources.length === 0) return undefined;
  const out: TakeoverHistorySource[] = [];
  const seen = new Set<string>();
  for (const item of rawSources) {
    for (const part of item.split(',')) {
      const clean = part.trim().toLowerCase();
      if (!clean) continue;
      if (!VALID_TAKEOVER_SOURCE_SET.has(clean)) {
        throw new Error(
          `invalid --sources entry "${part.trim()}" (expected one of: ${TAKEOVER_HISTORY_SOURCES.join(', ')})`,
        );
      }
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean as TakeoverHistorySource);
      }
    }
  }
  if (out.length === 0) {
    throw new Error(`--sources requires at least one source (${TAKEOVER_HISTORY_SOURCES.join(', ')})`);
  }
  return out;
}

function expandRootArgs(
  rawRoots: readonly string[] | undefined,
  homeDir: string,
  platform: NodeJS.Platform,
): string[] | undefined {
  if (!rawRoots || rawRoots.length === 0) return undefined;
  const out: string[] = [];
  for (const item of rawRoots) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.includes(',') && !fs.existsSync(expandLeadingTilde(trimmed, homeDir, platform))) {
      for (const part of trimmed.split(',')) {
        const clean = part.trim();
        if (clean) out.push(expandLeadingTilde(clean, homeDir, platform));
      }
    } else {
      out.push(expandLeadingTilde(trimmed, homeDir, platform));
    }
  }
  return out.length > 0 ? out : undefined;
}

function formatGitLabel(git: TakeoverGitSummary): string {
  if (!git.isGitRepo) return 'non-git';
  const branch = git.branch ?? 'HEAD';
  const totalObserved = git.stagedCount + git.unstagedCount + git.untrackedCount;
  const counts = `+${git.stagedCount} ~${git.unstagedCount} ?${git.untrackedCount}`;
  const errorNote = git.statusError ? redactSecrets(git.statusError) : null;

  if (git.dirty || git.statusTruncated) {
    const details: string[] = [];
    if (totalObserved > 0) details.push(counts);
    if (git.statusTruncated) details.push('truncated');
    if (errorNote) details.push(errorNote);
    return `git:${branch} [dirty: ${details.join(', ') || counts}]`;
  }
  if (errorNote) {
    return `git:${branch} [status unavailable: ${errorNote}]`;
  }
  return `git:${branch} [clean]`;
}

export function formatTakeoverScanHuman(result: HistoryTakeoverScanResult): string {
  const lines: string[] = [];
  lines.push(
    `Leaf Work Takeover Scan (last ${result.windowDays}d, ${result.meta.durationMs}ms, ${result.meta.actualBytes}/${result.meta.maxBytes} bytes${result.meta.truncated ? ', truncated' : ''})`,
  );

  const sourceParts = result.meta.sources.map(
    (s) => `${s.source}:${s.matchedMessages}msg/${s.scannedFiles}files`,
  );
  if (sourceParts.length > 0) {
    lines.push(`  Sources: ${sourceParts.join(', ')}`);
  }
  lines.push(
    `  Projects: ${result.projects.length} shown / ${result.meta.totalProjectsDiscovered} discovered`,
  );

  for (const proj of result.projects) {
    lines.push('');
    const gitLabel = formatGitLabel(proj.git);
    lines.push(`- ${proj.name} (${proj.path})`);
    lines.push(
      `  ${gitLabel} | sources=[${proj.sources.join(',')}] | messages=${proj.messageCount}`,
    );
    if (proj.git.changedFiles.length > 0) {
      lines.push(`  Changed: ${proj.git.changedFiles.join(', ')}`);
    }
    if (proj.git.recentCommits.length > 0) {
      lines.push(`  Commits: ${proj.git.recentCommits.join(' | ')}`);
    }
    if (proj.rules.length > 0) {
      lines.push(`  Rules: ${proj.rules.map((r) => r.file).join(', ')}`);
    }
    for (const msg of proj.recentUserMessages.slice(0, 5)) {
      const preview = truncateUnicodeSafe(msg.text.replace(/\s+/g, ' '), 120);
      lines.push(`  [${msg.source} ${msg.timestamp.slice(0, 10)}] ${preview}`);
    }
  }

  if (result.unassignedMessages.length > 0) {
    lines.push('');
    lines.push(`Unassigned Recent Messages (${result.unassignedMessages.length}):`);
    for (const msg of result.unassignedMessages.slice(0, 5)) {
      const preview = truncateUnicodeSafe(msg.text.replace(/\s+/g, ' '), 120);
      lines.push(`  [${msg.source} ${msg.timestamp.slice(0, 10)}] ${preview}`);
    }
  }

  if (result.meta.warnings.length > 0) {
    lines.push('');
    lines.push(`Warnings (${result.meta.warnings.length}):`);
    for (const w of result.meta.warnings) {
      lines.push(`  - ${redactSecrets(w)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function runSetupTakeoverScanCli(
  argv: string[],
  io: RunSetupTakeoverScanCliOptions = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = cliErrorWriter(argv, io.stderr);

  const parsed = parseStrictCliArgs(
    argv,
    'leaf setup scan-work',
    stderr,
    {
      days: { type: 'string' },
      'max-bytes': { type: 'string' },
      'max-projects': { type: 'string' },
      roots: { type: 'string', multiple: true },
      sources: { type: 'string', multiple: true },
      home: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    true,
  );
  if (!parsed) return 2;

  const v = parsed.values;
  if (v.help) {
    stdout(SETUP_TAKEOVER_SCAN_HELP);
    return 0;
  }

  let days: number | undefined;
  let maxBytes: number | undefined;
  let maxProjects: number | undefined;
  let sources: TakeoverHistorySource[] | undefined;
  try {
    if (typeof v.days === 'string') {
      days = parseBoundedIntFlag(v.days, '--days', 1, 90);
    }
    if (typeof v['max-bytes'] === 'string') {
      maxBytes = parseBoundedIntFlag(
        v['max-bytes'],
        '--max-bytes',
        MIN_TAKEOVER_MAX_BYTES,
        MAX_TAKEOVER_MAX_BYTES,
      );
    }
    if (typeof v['max-projects'] === 'string') {
      maxProjects = parseBoundedIntFlag(v['max-projects'], '--max-projects', 1, 32);
    }
    if (Array.isArray(v.sources)) {
      sources = parseSourcesArgs(v.sources as string[]);
    }
  } catch (err: unknown) {
    stderr(`leaf setup scan-work: ${errorMessage(err)}\n`);
    return 2;
  }

  const effectiveEnv = io.env ?? process.env;
  const effectivePlatform = io.platform ?? process.platform;
  const ambientHome = resolveHomeDir({ env: effectiveEnv, platform: effectivePlatform });
  const homeDir =
    typeof v.home === 'string' && v.home.trim()
      ? expandLeadingTilde(v.home.trim(), ambientHome, effectivePlatform)
      : undefined;
  const effectiveHome = homeDir ?? ambientHome;
  const roots = expandRootArgs(
    Array.isArray(v.roots) ? (v.roots as string[]) : undefined,
    effectiveHome,
    effectivePlatform,
  );

  try {
    const result = await scanLocalHistoryTakeover({
      ...io.scanOverrides,
      ...(days !== undefined ? { days } : {}),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
      ...(maxProjects !== undefined ? { maxProjects } : {}),
      ...(roots !== undefined ? { roots } : {}),
      ...(sources !== undefined ? { sources } : {}),
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(io.env !== undefined ? { env: io.env } : {}),
      ...(io.platform !== undefined ? { platform: io.platform } : {}),
      ...(io.now !== undefined ? { now: io.now } : {}),
    });

    if (v.json) {
      stdout(`${JSON.stringify(result)}\n`);
    } else {
      stdout(formatTakeoverScanHuman(result));
    }
    return 0;
  } catch (err: unknown) {
    stderr(`leaf setup scan-work: ${errorMessage(err)}\n`);
    return 1;
  }
}

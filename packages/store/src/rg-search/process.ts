import { spawn } from 'node:child_process';
import { createUtf8LineDecoder } from '../../../platform/src/index.ts';
import {
  collectDefaultRgExcludeGlobs,
  isBlockedSensitivePath,
} from '../rg-search-fallback.ts';
import {
  DEFAULT_RG_MAX_FILE_SIZE,
  DEFAULT_RG_MAX_MATCHES_PER_FILE,
  trimTrailingNewline,
  type BuildRgArgsInternalOptions,
  type RgFilesWithMatchesResult,
  type RgProcessOutcome,
  type RgSearchOptions,
} from './types.ts';

export function appendRgGlobArgs(args: string[], globs?: readonly string[]): void {
  for (const excludeGlob of collectDefaultRgExcludeGlobs(globs)) {
    args.push('-g', excludeGlob);
  }
  if (globs) {
    for (const glob of globs) {
      if (glob.trim()) args.push('-g', glob.trim());
    }
  }
}

export function buildRgArgs(
  patterns: readonly string[],
  opts: RgSearchOptions,
  targets: readonly string[],
  internal: BuildRgArgsInternalOptions = {},
): string[] {
  const maxMatchesPerFile = Math.max(
    1,
    Math.min(internal.maxMatchesOverride ?? opts.maxMatchesPerFile ?? DEFAULT_RG_MAX_MATCHES_PER_FILE, 20),
  );
  const maxFileSize = opts.maxFileSize ?? DEFAULT_RG_MAX_FILE_SIZE;
  const args: string[] = [
    '--json',
    '--no-messages',
    '--max-filesize',
    maxFileSize,
    '--max-columns',
    '4096',
    '--max-columns-preview',
    '-m',
    String(maxMatchesPerFile),
    internal.caseFlagOverride ?? (opts.ignoreCase ? '-i' : '-S'),
  ];

  if (opts.word) args.push('-w');
  if (opts.fixed) args.push('-F');
  if (opts.context !== undefined && opts.context > 0) {
    args.push('-C', String(Math.min(10, Math.floor(opts.context))));
  }

  if (!internal.skipGlobs) {
    appendRgGlobArgs(args, opts.globs);
  }
  for (const pat of patterns) {
    args.push('-e', pat);
  }
  args.push('--', ...targets);
  return args;
}

export function runRgProcess(
  rgBin: string,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  maxLineBytes: number,
  onLine: (line: string, stopEarly: () => void) => void,
): Promise<RgProcessOutcome> {
  return new Promise((resolve) => {
    let truncated = false;
    let earlyStopped = false;
    let timedOut = false;
    let settled = false;
    let stderrText = '';
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rgBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      resolve({
        truncated: false,
        earlyStopped: false,
        timedOut: false,
        partial: code !== 'ENOENT',
        rgMissing: code === 'ENOENT',
        stderrText: '',
        exitCode: null,
        warnings: code === 'ENOENT' ? [] : [err instanceof Error ? err.message : String(err)],
      });
      return;
    }

    const terminateChild = () => {
      if (child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore already-exited child
      }
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 250);
        killEscalationTimer.unref?.();
      }
    };

    const stopEarly = () => {
      truncated = true;
      earlyStopped = true;
      terminateChild();
    };

    const wallTimer = setTimeout(() => {
      timedOut = true;
      truncated = true;
      terminateChild();
    }, Math.max(50, timeoutMs));
    wallTimer.unref?.();

    if (signal) {
      if (signal.aborted) stopEarly();
      else signal.addEventListener('abort', stopEarly, { once: true });
    }

    const cleanupTimers = () => {
      clearTimeout(wallTimer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      signal?.removeEventListener('abort', stopEarly);
    };

    const decoder = createUtf8LineDecoder((rawLine) => onLine(rawLine, stopEarly), { maxLineBytes });
    child.stdout?.on('data', (chunk: Buffer) => {
      if (!earlyStopped && !timedOut) decoder.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 8192) stderrText += chunk.toString('utf8');
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        truncated,
        earlyStopped,
        timedOut,
        partial: err.code !== 'ENOENT',
        rgMissing: err.code === 'ENOENT',
        stderrText,
        exitCode: null,
        warnings: err.code === 'ENOENT' ? [] : [err.message],
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (!earlyStopped && !timedOut) decoder.flush();
      const warnings: string[] = [];
      const trimmedErr = stderrText.trim();
      if (trimmedErr) warnings.push(...trimmedErr.split(/\r?\n/).slice(0, 5));
      resolve({
        truncated,
        earlyStopped,
        timedOut,
        partial: code === 2 && !earlyStopped && !timedOut,
        rgMissing: false,
        stderrText,
        exitCode: code,
        warnings,
      });
    });
  });
}

export async function runRgFilesWithMatches(
  term: string,
  targets: readonly string[],
  opts: RgSearchOptions,
  caseFlag: '-i' | '-s',
  maxCandidateFiles: number,
  timeoutMs: number,
  applyGlobs: boolean,
): Promise<RgFilesWithMatchesResult> {
  const rgBin = opts.rgBin ?? 'rg';
  const maxFileSize = opts.maxFileSize ?? DEFAULT_RG_MAX_FILE_SIZE;
  const args: string[] = [
    '--files-with-matches',
    '--no-messages',
    '--max-filesize',
    maxFileSize,
    caseFlag,
    '-F',
  ];
  if (opts.word) args.push('-w');
  if (applyGlobs) {
    appendRgGlobArgs(args, opts.globs);
  }
  args.push('-e', term, '--', ...targets);

  const files: string[] = [];
  const seen = new Set<string>();
  const proc = await runRgProcess(rgBin, args, timeoutMs, opts.signal, 64 * 1024, (rawLine, stopEarly) => {
    const filePath = trimTrailingNewline(rawLine).trim();
    if (!filePath || seen.has(filePath) || isBlockedSensitivePath(filePath)) return;
    if (files.length >= maxCandidateFiles) {
      stopEarly();
      return;
    }
    seen.add(filePath);
    files.push(filePath);
  });

  return {
    files,
    truncated: proc.truncated,
    earlyStopped: proc.earlyStopped,
    timedOut: proc.timedOut,
    partial: proc.partial,
    rgMissing: proc.rgMissing,
    warnings: proc.warnings,
  };
}

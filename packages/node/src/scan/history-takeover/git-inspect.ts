import { execFile, spawn, type ExecFileException } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import {
  buildNeutralizedGitDriverConfigArgs,
  isSensitiveFilePath,
  resolveSafeNoopBinary,
} from '../../../../platform/src/index.ts';
import { hasGitMarker } from './project-discovery.ts';
import { normalizeTextSnippet, pushWarning } from './redaction.ts';
import {
  MAX_CHANGED_FILES,
  MAX_COMMIT_TITLE_CHARS,
  MAX_GIT_STATUS_LINE_CHARS,
  MAX_RECENT_COMMITS,
  type TakeoverGitSummary,
} from './types.ts';

const execFileAsync = promisify(execFile);
const MAX_NEUTRALIZED_GIT_DRIVERS = 64;

function buildSanitizedGitEnv(env: NodeJS.ProcessEnv, nullDevice: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(env)) {
    if (/^GIT_/i.test(key)) continue;
    clean[key] = val;
  }
  clean.GIT_NO_LAZY_FETCH = '1';
  clean.GIT_OPTIONAL_LOCKS = '0';
  clean.GIT_TERMINAL_PROMPT = '0';
  clean.GIT_CONFIG_NOSYSTEM = '1';
  clean.GIT_CONFIG_GLOBAL = nullDevice;
  return clean;
}

function buildSafeGitConfigArgs(platform: NodeJS.Platform): string[] {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeGpgProgram = resolveSafeNoopBinary(platform);
  return [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', `core.hooksPath=${nullDevice}`,
    '-c', 'protocol.allow=never',
    '-c', 'protocol.ext.allow=never',
    '-c', 'log.showSignature=false',
    '-c', `gpg.program=${safeGpgProgram}`,
    '-c', `gpg.openpgp.program=${safeGpgProgram}`,
    '-c', `gpg.x509.program=${safeGpgProgram}`,
    '-c', `gpg.ssh.program=${safeGpgProgram}`,
    '-c', 'diff.external=',
  ];
}

interface GitReadOnlyResult {
  stdout: string | null;
  timedOut: boolean;
  detail?: string;
}

async function runGitReadOnly(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraConfigArgs: readonly string[] = [],
): Promise<GitReadOnlyResult> {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeArgs = [
    ...buildSafeGitConfigArgs(platform),
    ...extraConfigArgs,
    '--no-pager',
    '--no-optional-locks',
    '--git-dir=.git', // Never let Git rediscover an ancestor if the marker is invalid.
    '--work-tree=.', // Ignore a repository-local core.worktree redirect.
    ...args,
  ];
  try {
    const { stdout } = await execFileAsync('git', safeArgs, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: buildSanitizedGitEnv(env, nullDevice),
    });
    return {
      stdout: typeof stdout === 'string' ? stdout : String(stdout),
      timedOut: false,
    };
  } catch (err) {
    const e = err as ExecFileException | null;
    const timedOut = Boolean(e?.killed || e?.signal || e?.code === 'ETIMEDOUT');
    if (timedOut) {
      const subcommand = args[0] ?? 'command';
      return {
        stdout: null,
        timedOut: true,
        detail: `git ${subcommand} timed out after ${timeoutMs}ms (${e?.signal ?? e?.code ?? 'killed'})`,
      };
    }
    return { stdout: null, timedOut: false };
  }
}

interface GitDriverNeutralization {
  safeToRunStatus: boolean;
  configArgs: string[];
  skipReason?: 'unsafe-driver' | 'config-error';
  timedOut?: boolean;
  detail?: string;
}

interface GitStatusStreamResult {
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  bytesRead: number;
  truncated: boolean;
  timedOut: boolean;
  error: string | null;
}

function runGitStatusStream(
  cwd: string,
  homeDir: string,
  timeoutMs: number,
  maxBytes: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraConfigArgs: readonly string[] = [],
): Promise<GitStatusStreamResult> {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const safeArgs = [
    ...buildSafeGitConfigArgs(platform),
    ...extraConfigArgs,
    '--no-pager',
    '--no-optional-locks',
    '--git-dir=.git', // Never let Git rediscover an ancestor if the marker is invalid.
    '--work-tree=.', // Ignore a repository-local core.worktree redirect.
    'status',
    '--porcelain=v1',
    '--ignore-submodules=all',
  ];

  return new Promise<GitStatusStreamResult>((resolve) => {
    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;
    const trackedChangedFiles: string[] = [];
    const untrackedChangedFiles: string[] = [];
    let bytesRead = 0;
    let truncated = false;
    let timedOut = false;
    let spawnError: string | null = null;
    let stderrText = '';
    let settled = false;

    const decoder = new StringDecoder('utf8');
    let pendingLine = '';
    let pendingLineDiscarding = false;

    const processStatusLine = (rawLine: string) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length < 3) return;
      const x = line[0]!;
      const y = line[1]!;
      const filePart = line.slice(3).trim();
      const isUntracked = x === '?' && y === '?';
      if (isUntracked) {
        untrackedCount += 1;
      } else {
        if (x !== ' ' && x !== '?') stagedCount += 1;
        if (y !== ' ' && y !== '?') unstagedCount += 1;
      }
      const targetList = isUntracked ? untrackedChangedFiles : trackedChangedFiles;
      if (filePart && targetList.length < MAX_CHANGED_FILES) {
        const candidatePath = path.join(cwd, filePart);
        const sensitivity = isSensitiveFilePath(candidatePath, {
          homeDir,
          workFileRoots: [cwd],
        });
        const isSafeChanged =
          !sensitivity.blocked ||
          (path.basename(filePart) === '.cursorrules' && sensitivity.reason === 'hidden dotfile (.cursorrules)');
        if (isSafeChanged) {
          targetList.push(normalizeTextSnippet(filePart, 120));
        }
      }
    };

    const appendText = (text: string) => {
      let start = 0;
      while (start < text.length) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          if (!pendingLineDiscarding) {
            const avail = MAX_GIT_STATUS_LINE_CHARS - pendingLine.length;
            if (avail > 0) {
              pendingLine += text.slice(start, start + avail);
            }
            if (text.length - start > avail) {
              pendingLineDiscarding = true;
            }
          }
          break;
        }
        if (!pendingLineDiscarding) {
          const avail = MAX_GIT_STATUS_LINE_CHARS - pendingLine.length;
          if (avail > 0) {
            pendingLine += text.slice(start, Math.min(nl, start + avail));
          }
        }
        processStatusLine(pendingLine);
        pendingLine = '';
        pendingLineDiscarding = false;
        start = nl + 1;
      }
    };

    const useDetachedGroup = process.platform !== 'win32';
    const child = spawn('git', safeArgs, {
      cwd,
      env: buildSanitizedGitEnv(env, nullDevice),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: useDetachedGroup,
    });

    const killChild = (sig: NodeJS.Signals) => {
      if (useDetachedGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fallback to direct child kill if group already exited.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // ignore if already exited
      }
    };

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const terminateChild = () => {
      killChild('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          killChild('SIGKILL');
        }, 200);
        killTimer.unref();
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      child.stdout.destroy();
      child.stderr.destroy();
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref();

    const finish = (error: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      const changedFiles = [...trackedChangedFiles, ...untrackedChangedFiles].slice(0, MAX_CHANGED_FILES);
      resolve({
        stagedCount,
        unstagedCount,
        untrackedCount,
        changedFiles,
        bytesRead,
        truncated,
        timedOut,
        error,
      });
    };

    child.stdout.on('data', (rawChunk: Buffer | string) => {
      if (truncated || timedOut || settled) return;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
      if (bytesRead + buf.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - bytesRead);
        if (remaining > 0) {
          bytesRead += remaining;
          appendText(decoder.write(buf.subarray(0, remaining)));
        }
        truncated = true;
        child.stdout.destroy();
        terminateChild();
        return;
      }
      bytesRead += buf.length;
      appendText(decoder.write(buf));
    });

    child.stdout.on('error', () => {
      // Ignore stream destroy errors triggered when stopping after truncation.
    });

    child.stderr.on('data', (rawChunk: Buffer | string) => {
      if (stderrText.length >= 512) return;
      const chunkStr = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8');
      stderrText += chunkStr.slice(0, 512 - stderrText.length);
    });

    child.stderr.on('error', () => {
      // ignore
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = err.code ? `git status spawn error (${err.code})` : 'git status spawn error';
      finish(spawnError);
    });

    child.on('close', (code, signal) => {
      if (spawnError) {
        finish(spawnError);
        return;
      }
      if (!truncated && !timedOut && code === 0 && !signal) {
        const tail = decoder.end();
        if (tail) appendText(tail);
        if (pendingLine) {
          processStatusLine(pendingLine);
          pendingLine = '';
        }
        finish(null);
        return;
      }
      if (truncated) {
        finish(null);
        return;
      }
      if (timedOut) {
        finish(`git status timed out after ${timeoutMs}ms`);
        return;
      }
      const stderrSummary = normalizeTextSnippet(stderrText, 80);
      const baseErr = signal
        ? `git status terminated by ${signal}`
        : `git status failed (exit ${code ?? 'unknown'})`;
      finish(stderrSummary ? `${baseErr}: ${stderrSummary}` : baseErr);
    });
  });
}

async function collectNeutralizedGitDriverArgs(
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<GitDriverNeutralization> {
  const nullDevice = platform === 'win32' ? 'NUL' : '/dev/null';
  const args = [
    ...buildSafeGitConfigArgs(platform),
    '--no-pager',
    '--no-optional-locks',
    '--git-dir=.git', // Never let Git rediscover an ancestor if the marker is invalid.
    '--work-tree=.', // Ignore a repository-local core.worktree redirect.
    'config',
    '--includes',
    '--name-only',
    '--null',
    '--get-regexp',
    '^(filter|diff)\\.',
  ];

  let rawKeys = '';
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env: buildSanitizedGitEnv(env, nullDevice),
    });
    rawKeys = typeof stdout === 'string' ? stdout : String(stdout);
  } catch (err) {
    const e = err as ExecFileException | null;
    // `git config --get-regexp` exits with code 1 when no keys match.
    if (e && e.code === 1 && !e.killed && !e.signal) {
      return { safeToRunStatus: true, configArgs: [] };
    }
    // Fail closed if config inspection itself fails, times out, or exceeds maxBuffer.
    const timedOut = Boolean(e?.killed || e?.signal || e?.code === 'ETIMEDOUT');
    const detail = timedOut
      ? `git config inspection timed out after ${timeoutMs}ms (${e?.signal ?? e?.code ?? 'killed'})`
      : e?.code
        ? `git config inspection failed (${String(e.code)})`
        : 'git config inspection failed';
    return { safeToRunStatus: false, configArgs: [], skipReason: 'config-error', timedOut, detail };
  }

  const parsed = buildNeutralizedGitDriverConfigArgs(rawKeys, MAX_NEUTRALIZED_GIT_DRIVERS);
  if (!parsed.ok) {
    return {
      safeToRunStatus: false,
      configArgs: [],
      skipReason: 'unsafe-driver',
      detail:
        parsed.reason === 'too-many-drivers'
          ? 'git status skipped (too many git filter/diff drivers)'
          : 'git status skipped (unsafe git driver config)',
    };
  }
  return { safeToRunStatus: true, configArgs: parsed.configArgs };
}

export async function inspectProjectGit(
  projectPath: string,
  projectName: string,
  homeDir: string,
  timeoutMs: number,
  gitStatusMaxBytes: number,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  warnings: string[],
): Promise<TakeoverGitSummary> {
  const empty: TakeoverGitSummary = {
    isGitRepo: false,
    branch: null,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    changedFiles: [],
    recentCommits: [],
  };

  if (!(await hasGitMarker(projectPath))) return empty;

  const [branchRes, driverNeutralization, logRes] = await Promise.all([
    runGitReadOnly(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs, env, platform),
    collectNeutralizedGitDriverArgs(projectPath, timeoutMs, env, platform),
    runGitReadOnly(
      projectPath,
      ['log', '--no-show-signature', `-n${MAX_RECENT_COMMITS}`, '--pretty=format:%s'],
      timeoutMs,
      env,
      platform,
    ),
  ]);

  const recentCommits = (logRes.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => normalizeTextSnippet(line, MAX_COMMIT_TITLE_CHARS))
    .filter(Boolean)
    .slice(0, MAX_RECENT_COMMITS);

  const branch = branchRes.stdout ? normalizeTextSnippet(branchRes.stdout, 80) : null;

  const earlyTimeoutDetail =
    (driverNeutralization.timedOut ? driverNeutralization.detail : undefined) ??
    (branchRes.timedOut ? branchRes.detail : undefined) ??
    (logRes.timedOut ? logRes.detail : undefined);

  if (!driverNeutralization.safeToRunStatus || earlyTimeoutDetail) {
    const isConfigError = driverNeutralization.skipReason === 'config-error';
    const statusTruncated = Boolean(earlyTimeoutDetail);
    const statusError = normalizeTextSnippet(
      earlyTimeoutDetail ?? driverNeutralization.detail ?? 'git status skipped',
      120,
    );
    pushWarning(
      warnings,
      statusTruncated || isConfigError
        ? `Git status unavailable for ${projectName}: ${statusError}`
        : `Skipped git status for ${projectName}: ${statusError}`,
    );
    return {
      isGitRepo: true,
      branch,
      dirty: isConfigError || statusTruncated,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      changedFiles: [],
      recentCommits,
      ...(statusTruncated ? { statusTruncated: true } : {}),
      statusError,
    };
  }

  const statusRes = await runGitStatusStream(
    projectPath,
    homeDir,
    timeoutMs,
    gitStatusMaxBytes,
    env,
    platform,
    driverNeutralization.configArgs,
  );

  const totalObserved = statusRes.stagedCount + statusRes.unstagedCount + statusRes.untrackedCount;
  const statusTruncated = statusRes.truncated || statusRes.timedOut;
  const statusError = statusRes.error ? normalizeTextSnippet(statusRes.error, 120) : undefined;
  // Fail-closed: never report a git repo as clean when status was truncated, timed out, or failed.
  const dirty = totalObserved > 0 || statusTruncated || statusError !== undefined;

  if (statusRes.truncated) {
    pushWarning(
      warnings,
      `Git status truncated for ${projectName} after ${statusRes.bytesRead} bytes (partial counts: +${statusRes.stagedCount} ~${statusRes.unstagedCount} ?${statusRes.untrackedCount})`,
    );
  } else if (statusRes.timedOut) {
    pushWarning(
      warnings,
      totalObserved > 0
        ? `Git status timed out for ${projectName} after ${timeoutMs}ms (partial counts: +${statusRes.stagedCount} ~${statusRes.unstagedCount} ?${statusRes.untrackedCount})`
        : `Git status timed out for ${projectName} after ${timeoutMs}ms`,
    );
  } else if (statusError) {
    pushWarning(warnings, `Git status failed for ${projectName}: ${statusError}`);
  }

  return {
    isGitRepo: true,
    branch,
    dirty,
    stagedCount: statusRes.stagedCount,
    unstagedCount: statusRes.unstagedCount,
    untrackedCount: statusRes.untrackedCount,
    changedFiles: statusRes.changedFiles,
    recentCommits,
    ...(statusTruncated ? { statusTruncated: true } : {}),
    ...(statusError ? { statusError } : {}),
  };
}

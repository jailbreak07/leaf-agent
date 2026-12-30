// Git process execution, limits, and path primitives for incremental sync.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GitSyncManifest } from '../protocol.ts';
import { buildCleanGitEnv } from '../../../platform/src/index.ts';

export const GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES = 32 * 1024 * 1024;
export const GIT_SYNC_BUNDLE_CHUNK_BYTES = 8 * 1024 * 1024;
export const GIT_SYNC_MAX_BUNDLE_CHUNKS = 128;
export const GIT_SYNC_MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const GIT_SYNC_MAX_PATCH_BYTES = 16 * 1024 * 1024;
export const GIT_SYNC_MAX_UNTRACKED_FILES = 2048;
export const GIT_SYNC_MAX_UNTRACKED_BYTES = 24 * 1024 * 1024;
export const DEFAULT_GIT_SYNC_TIMEOUT_MS = 60_000;

const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const SYMLINK_OR_SUBMODULE_MODE_RE = /^(?:(?:(?:new|old|deleted) file mode|(?:new|old) mode) (?:120000|160000)|index [0-9a-f]+\.\.[0-9a-f]+ (?:120000|160000))$/;

export function safeGitConfigArgs(platform: NodeJS.Platform = process.platform): readonly string[] {
  return [
    '-c', 'core.hooksPath=' + (platform === 'win32' ? 'NUL' : '/dev/null'),
    '-c', 'core.fsmonitor=false',
    '-c', 'core.quotepath=false',
  ];
}

// Never inherit the remote machine's native EOL. Git still applies per-path attributes.
function gitEolArgs(eol: GitSyncManifest['checkoutEol']): readonly string[] {
  const autocrlf = eol === 'autocrlf' ? 'true' : eol === 'input' ? 'input' : 'false';
  return [
    '-c', 'core.autocrlf=' + autocrlf,
    '-c', eol === 'crlf' ? 'core.eol=crlf' : 'core.eol=lf',
  ];
}

export function isValidGitCommitSha(raw: unknown): raw is string {
  return typeof raw === 'string' && GIT_COMMIT_SHA_RE.test(raw);
}

export function isValidSha256Hex(raw: unknown): raw is string {
  return typeof raw === 'string' && SHA256_HEX_RE.test(raw);
}


export function buildSafeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildCleanGitEnv(baseEnv, {
    overrides: {
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_CONFIG_GLOBAL: baseEnv.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_SYSTEM: baseEnv.GIT_CONFIG_SYSTEM,
      GIT_ASKPASS: '',
      LC_ALL: 'C',
    },
  });
}

export interface ExecGitAsyncOptions {
  readonly cwd: string;
  readonly checkoutEol?: GitSyncManifest['checkoutEol'];
  readonly indexFile?: string;
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

export function execGitAsync(
  args: readonly string[],
  opts: ExecGitAsyncOptions,
): Promise<string> {
  return execGitText([...gitEolArgs(opts.checkoutEol), ...args], opts, buildSafeGitEnv(opts.env), process.platform);
}

export function execGitAsyncForPlatform(
  args: readonly string[], opts: ExecGitAsyncOptions, platform: NodeJS.Platform,
): Promise<string> {
  return execGitText([...gitEolArgs(opts.checkoutEol), ...args], opts, buildSafeGitEnv(opts.env), platform);
}

export async function readGitCheckoutEol(
  { cwd, signal, env: hostEnv = process.env }: Pick<ExecGitAsyncOptions, 'cwd' | 'signal' | 'env'>,
): Promise<GitSyncManifest['checkoutEol']> {
  // Git for Windows commonly sets autocrlf at system scope. Only these fixed
  // config queries may consult it, never diff, status or checkout.
  const env = buildSafeGitEnv(hostEnv);
  env.GIT_CONFIG_NOSYSTEM = hostEnv.GIT_CONFIG_NOSYSTEM ?? '0';
  const read = async (key: string, fallback: string) => (await execGitText(
    ['config', '--type=bool-or-str', '--get', '--default', fallback, key], { cwd, signal }, env,
  )).trim().toLowerCase();
  const auto = await read('core.autocrlf', 'false');
  if (auto === 'true') return 'autocrlf';
  if (auto === 'input') return 'input';
  const eol = await read('core.eol', 'native');
  return eol === 'crlf' || (eol === 'native' && process.platform === 'win32') ? 'crlf' : undefined;
}

function execGitProcess<TEncoding extends 'utf8' | 'buffer'>(
  args: readonly string[],
  opts: ExecGitAsyncOptions,
  env: NodeJS.ProcessEnv,
  encoding: TEncoding,
  defaultMaxBuffer: number,
  platform: NodeJS.Platform = process.platform,
): Promise<TEncoding extends 'buffer' ? Buffer : string> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('git_sync_aborted'));
      return;
    }
    if (opts.indexFile) env.GIT_INDEX_FILE = opts.indexFile;
    const child = execFile(
      'git',
      [...safeGitConfigArgs(platform), ...args],
      {
        cwd: opts.cwd,
        env,
        timeout: opts.timeoutMs ?? DEFAULT_GIT_SYNC_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? defaultMaxBuffer,
        signal: opts.signal,
        windowsHide: true,
        encoding,
      },
      (err, stdout, stderr) => {
        if (err) {
          const stderrText = Buffer.isBuffer(stderr)
            ? stderr.toString('utf8').trim()
            : typeof stderr === 'string'
              ? stderr.trim()
              : '';
          const wrapped = new Error(`git_sync_cmd_failed: ${stderrText || err.message}`);
          (wrapped as Error & { cause?: unknown; code?: unknown }).cause = err;
          (wrapped as Error & { code?: unknown }).code = (err as NodeJS.ErrnoException).code;
          reject(wrapped);
          return;
        }
        const out = encoding === 'buffer'
          ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
          : stdout;
        resolve(out as TEncoding extends 'buffer' ? Buffer : string);
      },
    );
    if (opts.input !== undefined) {
      child.stdin?.on('error', reject);
      child.stdin?.end(opts.input);
    }
  });
}

function execGitText(
  args: readonly string[],
  opts: ExecGitAsyncOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  return execGitProcess(args, opts, env, 'utf8', 16 * 1024 * 1024, platform);
}

export function execGitBufferAsync(
  args: readonly string[],
  opts: ExecGitAsyncOptions,
): Promise<Buffer> {
  return execGitProcess(
    [...gitEolArgs(opts.checkoutEol), ...args],
    opts,
    buildSafeGitEnv(opts.env),
    'buffer',
    GIT_SYNC_MAX_PATCH_BYTES + 1024 * 1024,
    process.platform,
  );
}

export function assertSafeGitRelPath(relPath: string): string {
  if (typeof relPath !== 'string' || !relPath.length || relPath.includes('\0') || relPath.includes('\r') || relPath.includes('\n')) {
    throw new Error('remote_cas_git_sync_unsafe_path: empty or control char');
  }
  if (Buffer.byteLength(relPath, 'utf8') > 1024) {
    throw new Error('remote_cas_git_sync_unsafe_path: path too long');
  }
  if (
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.startsWith('~') ||
    /^[A-Za-z]:/.test(relPath) ||
    relPath.includes('\\') ||
    relPath.includes('\uFFFD')
  ) {
    throw new Error(`remote_cas_git_sync_unsafe_path: unsafe path "${relPath}"`);
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git') {
      throw new Error(`remote_cas_git_sync_unsafe_path: forbidden segment in "${relPath}"`);
    }
  }
  return relPath;
}

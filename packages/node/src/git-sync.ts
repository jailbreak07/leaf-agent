// Shared Git incremental sync primitives & security validators for remote-cas.
// Enforces non-blocking async git execution, hook/fsmonitor suppression, path traversal defense,
// and fail-closed patch/manifest validation across Gateway and remote nodes.

import { createInterface } from 'node:readline';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { writeAllToHandleAsync } from './blob-store.ts';
import type { GitSyncManifest, GitSyncUntrackedFile } from './protocol.ts';
import {
  buildCleanGitEnv,
  buildNeutralizedGitDriverConfigArgs,
  isPathWithinOrEqual,
  parseGitStatusPorcelainZ,
  type GitStatusEntry,
} from '../../platform/src/index.ts';
export { buildNeutralizedGitDriverConfigArgs, parseGitStatusPorcelainZ, writeAllToHandleAsync, type GitStatusEntry };

export const GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES = 32 * 1024 * 1024;
export const GIT_SYNC_BUNDLE_CHUNK_BYTES = 8 * 1024 * 1024;
export const GIT_SYNC_MAX_BUNDLE_CHUNKS = 128;
export const GIT_SYNC_MAX_BUNDLE_BYTES = 512 * 1024 * 1024;
export const GIT_SYNC_MAX_PATCH_BYTES = 16 * 1024 * 1024;
export const GIT_SYNC_MAX_UNTRACKED_FILES = 2048;
export const GIT_SYNC_MAX_UNTRACKED_BYTES = 24 * 1024 * 1024;
export const DEFAULT_GIT_SYNC_TIMEOUT_MS = 60_000;

const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SYMLINK_OR_SUBMODULE_MODE_RE = /^(?:(?:(?:new|old|deleted) file mode|(?:new|old) mode) (?:120000|160000)|index [0-9a-f]+\.\.[0-9a-f]+ (?:120000|160000))$/;

const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
  '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
  '-c', 'core.fsmonitor=false',
  '-c', 'core.quotepath=false',
];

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

export function assertNotSymlinkChainSync(
  targetAbs: string,
  canonicalRoot: string,
  replacements?: ReadonlySet<string>,
): 'blocked' | undefined {
  const resolvedRoot = path.resolve(canonicalRoot);
  const parts = path.relative(resolvedRoot, targetAbs).split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const st = fs.lstatSync(cursor);
      // A validated file written earlier in path order replaces this entire subtree.
      if (cursor !== targetAbs && st.isFile() && st.nlink === 1 && replacements?.has(cursor)) return 'blocked';
      if (st.isSymbolicLink()) {
        throw new Error(`remote_cas_symlink_denied: refusing symlink at "${part}"`);
      }
      if (cursor !== targetAbs && !st.isDirectory()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
}

function buildSafeGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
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
  return execGitText([...gitEolArgs(opts.checkoutEol), ...args], opts, buildSafeGitEnv(opts.env));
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
): Promise<TEncoding extends 'buffer' ? Buffer : string> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('git_sync_aborted'));
      return;
    }
    if (opts.indexFile) env.GIT_INDEX_FILE = opts.indexFile;
    const child = execFile(
      'git',
      [...SAFE_GIT_CONFIG_ARGS, ...args],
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
): Promise<string> {
  return execGitProcess(args, opts, env, 'utf8', 16 * 1024 * 1024);
}

// A clean status omits ignored files. Check the actual paths the inverse
// checkout would recreate. Only tracked entries removed by this same diff
// can give way to a file/directory transition, even inside ignored trees.
async function guardCheckoutAdditions(cwd: string, from: string, to: string) {
  const diff = await execGitAsync(['diff', '--no-renames', '--diff-filter=AD', '--name-status', '-z', from, to, '--'], { cwd });
  const fields = diff.split('\0');
  const additions = new Set<string>();
  const deferred = new Set<string>();
  const removals = new Set<string>();
  const removedParents = new Set<string>();
  for (let i = 0; i < fields.length - 1; i += 2) {
    const file = assertSafeGitRelPath(fields[i + 1]!);
    if (fields[i] === 'A') additions.add(file);
    else {
      removals.add(file);
      for (let parent = path.posix.dirname(file); parent !== '.'; parent = path.posix.dirname(parent)) {
        removedParents.add(parent);
      }
    }
  }
  const conflict = (file: string) => new Error('remote_cas_workspace_conflict:checkout:' + file);
  // On case-insensitive filesystems a case-only rename is reported by Git as
  // an addition and a removal with differently cased spellings.  `lstat` on
  // the addition therefore finds the old removal inode and must not be
  // mistaken for an unrelated untracked collision.  Keep the identity check
  // inode-based so a replacement file at the same folded path still fails
  // closed.
  const removalStats = new Map<string, fs.Stats>();
  for (const removal of removals) {
    const stat = await fsp.lstat(path.join(cwd, removal)).catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return null;
    });
    if (stat) removalStats.set(removal, stat);
  }
  const normalizeCasePathKey = (file: string) => file.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
  const isCaseOnlyRemoval = async (file: string, stat: fs.Stats): Promise<boolean> => {
    for (const [removal, removalStat] of removalStats) {
      if (removal === file || normalizeCasePathKey(removal) !== normalizeCasePathKey(file)) continue;
      if (stat.dev === removalStat.dev && stat.ino === removalStat.ino) return true;
    }
    return false;
  };
  const checkDirectory = async (dir: string): Promise<void> => {
    if (!removedParents.has(dir)) throw conflict(dir);
    for (const entry of await fsp.readdir(path.join(cwd, dir), { withFileTypes: true })) {
      const file = dir + '/' + entry.name;
      if (entry.isDirectory()) await checkDirectory(file);
      else if (!removals.has(file)) throw conflict(file);
    }
  };
  for (const file of additions) {
    let current = '';
    for (const name of file.split('/')) {
      current = current ? current + '/' + name : name;
      const stat = await fsp.lstat(path.join(cwd, current)).catch(err => {
        if (err.code !== 'ENOENT') throw err;
        return null;
      });
      if (!stat) break;
      if (!stat.isDirectory()) {
        if (!removals.has(current) && !(await isCaseOnlyRemoval(current, stat))) throw conflict(current);
        deferred.add(file);
        break;
      }
      if (current === file) {
        await checkDirectory(file);
        deferred.add(file);
      }
    }
  }
  return { additions, deferred };
}

// Never pass an inverse addition to unpack-trees with -u. It may overwrite
// ignored paths appearing after preflight. Stage the original bytes privately,
// publish by exclusive link, and add them to the real index without checkout.
async function checkoutRollback(cwd: string, commit: string, head: string, assertOwner: () => void): Promise<void> {
  const checkoutEol = await readGitCheckoutEol({ cwd });
  const { additions, deferred } = await guardCheckoutAdditions(cwd, commit, head);
  if (!additions.size) {
    assertOwner();
    await execGitAsync(['read-tree', '-m', '-u', commit, head], { cwd, checkoutEol });
    return;
  }
  const scratch = await fsp.mkdtemp(path.join(cwd, '.leaf-rb-git-'));
  try {
    const indexFile = path.join(scratch, 'index');
    const prefix = path.join(scratch, 'files') + path.sep;
    const input = [...additions].join('\0') + '\0';
    await execGitAsync(['read-tree', head], { cwd, indexFile });
    await execGitAsync(['checkout-index', '--prefix=' + prefix, '-z', '--stdin'], { cwd, checkoutEol, indexFile, input });
    await execGitAsync(['update-index', '--force-remove', '-z', '--stdin'], { cwd, indexFile, input });
    const tracked = (await execGitAsync(['write-tree'], { cwd, indexFile })).trim();

    const installed = new Map<string, fs.Stats>();
    const publish = async (file: string) => {
      const target = path.join(cwd, file);
      const staged = path.join(prefix, file);
      const conflict = () => new Error('remote_cas_workspace_conflict:checkout:' + file);
      let parent = cwd;
      for (const part of file.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        assertOwner();
        await fsp.mkdir(parent).catch(err => {
          if (err.code !== 'EEXIST') throw err;
        });
        if (!(await fsp.lstat(parent)).isDirectory()) throw conflict();
      }
      const before = await fsp.lstat(staged);
      if (!before.isFile() || before.nlink !== 1) throw conflict();
      assertOwner();
      await fsp.link(staged, target).catch(err => {
        if (err.code === 'EEXIST' || err.code === 'EISDIR') throw conflict();
        throw err;
      });
      await fsp.unlink(staged);
      const after = await fsp.lstat(target);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs || after.nlink !== 1) throw conflict();
      installed.set(file, after);
    };
    for (const file of additions) if (!deferred.has(file)) await publish(file);
    assertOwner();
    await execGitAsync(['read-tree', '-m', '-u', commit, tracked], { cwd, checkoutEol });
    // File/directory conversions must wait for the tracked side to disappear.
    for (const file of deferred) await publish(file);
    for (const [file, expected] of installed) {
      const actual = await fsp.lstat(path.join(cwd, file));
      if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.ctimeMs !== expected.ctimeMs) {
        throw new Error('remote_cas_workspace_conflict:checkout:' + file);
      }
    }
    assertOwner();
    await execGitAsync(['read-tree', '-i', '-m', tracked, head], { cwd });
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

/** Keep Git's own expected-old-value ref lock through checkout. No index
 * or worktree mutation may run after making the new HEAD visible. */
export async function rollbackGitCheckout(
  cwd: string, branch: string, commit: string, head: string, assertOwner: () => void,
): Promise<void> {
  if (!isValidGitCommitSha(commit) || !isValidGitCommitSha(head) || /[\s\0]/.test(branch)) {
    throw new Error('remote_cas_workspace_conflict:ref');
  }
  const child = spawn('git', [...SAFE_GIT_CONFIG_ARGS, 'update-ref', '--stdin'], {
    cwd, env: buildSafeGitEnv(), windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let error = '';
  child.stderr.on('data', data => { error += data; });
  child.stdin.on('error', err => { error ||= err.message; });
  const closed = new Promise<number | null>(resolve => {
    child.on('error', err => { error ||= err.message; });
    child.once('close', resolve);
  });
  const expect = async (action: string) => {
    if ((await lines.next()).value !== action + ': ok') {
      throw new Error('remote_cas_workspace_conflict:ref ' + error.trim());
    }
  };
  try {
    child.stdin.write(`start\nupdate HEAD ${head} ${commit}\nprepare\n`);
    await expect('start');
    await expect('prepare');
    // Dereferencing HEAD locks both HEAD and its target. Verify the branch
    // while prepared, including a switch to a sibling at the same commit.
    if ((await execGitAsync(['symbolic-ref', 'HEAD'], { cwd })).trim() !== 'refs/heads/' + branch) {
      throw new Error('remote_cas_workspace_conflict:branch');
    }
    await checkoutRollback(cwd, commit, head, assertOwner);
    assertOwner();
    child.stdin.end('commit\n');
    await expect('commit');
    if (await closed !== 0) throw new Error('git_sync_cmd_failed: ' + error.trim());
  } finally {
    // EOF aborts a prepared transaction if checkout failed.
    if (!child.stdin.writableEnded) child.stdin.end();
    await closed;
  }
}

export interface CreateShallowGitBundleOptions {
  readonly cwd: string;
  readonly baseCommit: string;
  readonly bundlePath: string;
  readonly maxBundleBytes?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Streams a self-contained depth-1 shallow Git v2 bundle for `baseCommit` directly to `bundlePath`
 * without packing ancestor commit history or modifying the source repository's `.git/shallow`.
 * Aborts immediately if the output exceeds `maxBundleBytes` to avoid OOM/disk bloat on huge trees.
 */
export async function createShallowGitBundleAsync(
  opts: CreateShallowGitBundleOptions,
): Promise<{ readonly sizeBytes: number }> {
  if (!isValidGitCommitSha(opts.baseCommit)) {
    throw new Error('remote_cas_git_sync_invalid_head');
  }
  if (opts.signal?.aborted) {
    throw new Error('git_sync_aborted');
  }

  const maxBundleBytes = opts.maxBundleBytes ?? GIT_SYNC_MAX_BUNDLE_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GIT_SYNC_TIMEOUT_MS;
  const env = buildSafeGitEnv(opts.env);
  const shallowFile = `${opts.bundlePath}.shallow`;
  await fsp.writeFile(shallowFile, `${opts.baseCommit}\n`, { mode: 0o600 });

  const headerBuf = Buffer.from(`# v2 git bundle\n${opts.baseCommit} HEAD\n\n`, 'utf8');
  if (headerBuf.byteLength > maxBundleBytes) {
    await fsp.rm(shallowFile, { force: true }).catch(() => {});
    throw new Error(`remote_cas_git_sync_bundle_too_large:${headerBuf.byteLength}`);
  }

  try {
    // Cancellation can land while the shallow file is being written, before
    // the child processes exist and their abort listener has been attached.
    if (opts.signal?.aborted) throw new Error('git_sync_aborted');
    return await new Promise<{ readonly sizeBytes: number }>((resolve, reject) => {
      let settled = false;
      let writtenBytes = headerBuf.byteLength;
      let revListDone = false;
      let packDone = false;
      let outClosed = false;
      const revListStderr: Buffer[] = [];
      const packStderr: Buffer[] = [];
      let revListStderrBytes = 0;
      let packStderrBytes = 0;

      const revList = spawn(
        'git',
        [...SAFE_GIT_CONFIG_ARGS, '--shallow-file', shallowFile, 'rev-list', '--objects', opts.baseCommit],
        { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      const packObjects = spawn(
        'git',
        [...SAFE_GIT_CONFIG_ARGS, 'pack-objects', '--stdout', '--delta-base-offset', '-q'],
        { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
      );
      const outStream = fs.createWriteStream(opts.bundlePath, { mode: 0o600 });

      const killChildren = () => {
        try { revList.kill('SIGKILL'); } catch { /* ignore */ }
        try { packObjects.kill('SIGKILL'); } catch { /* ignore */ }
      };

      const cleanupListeners = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        killChildren();
        outStream.destroy();
        reject(err);
      };

      const maybeFinish = () => {
        if (settled || !revListDone || !packDone || !outClosed) return;
        settled = true;
        cleanupListeners();
        resolve({ sizeBytes: writtenBytes });
      };

      const onAbort = () => fail(new Error('git_sync_aborted'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => fail(new Error('git_sync_cmd_failed: shallow bundle timed out')), timeoutMs);

      revList.stderr.on('data', (chunk: Buffer) => {
        if (revListStderrBytes < 4096) {
          revListStderr.push(chunk);
          revListStderrBytes += chunk.byteLength;
        }
      });
      packObjects.stderr.on('data', (chunk: Buffer) => {
        if (packStderrBytes < 4096) {
          packStderr.push(chunk);
          packStderrBytes += chunk.byteLength;
        }
      });

      revList.on('error', (err) => fail(new Error(`git_sync_cmd_failed: ${err.message}`)));
      packObjects.on('error', (err) => fail(new Error(`git_sync_cmd_failed: ${err.message}`)));
      packObjects.stdin.on('error', () => { /* EPIPE expected when pack-objects exits early */ });
      revList.stdout.on('error', () => { /* ignore after abort */ });
      outStream.on('error', (err) => fail(new Error(`git_sync_cmd_failed: ${err.message}`)));

      revList.stdout.pipe(packObjects.stdin);
      outStream.write(headerBuf);

      packObjects.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        writtenBytes += chunk.byteLength;
        if (writtenBytes > maxBundleBytes) {
          fail(new Error(`remote_cas_git_sync_bundle_too_large:${writtenBytes}`));
          return;
        }
        if (!outStream.write(chunk)) {
          packObjects.stdout.pause();
          outStream.once('drain', () => {
            if (!settled) packObjects.stdout.resume();
          });
        }
      });

      packObjects.stdout.on('end', () => {
        if (!settled) outStream.end();
      });

      outStream.on('finish', () => {
        outClosed = true;
        maybeFinish();
      });

      revList.on('close', (code, sig) => {
        if (settled) return;
        if (code !== 0) {
          const detail = Buffer.concat(revListStderr).toString('utf8').trim() || `rev-list exited ${code ?? sig}`;
          fail(new Error(`git_sync_cmd_failed: ${detail}`));
          return;
        }
        revListDone = true;
        maybeFinish();
      });

      packObjects.on('close', (code, sig) => {
        if (settled) return;
        if (code !== 0) {
          const detail = Buffer.concat(packStderr).toString('utf8').trim() || `pack-objects exited ${code ?? sig}`;
          fail(new Error(`git_sync_cmd_failed: ${detail}`));
          return;
        }
        packDone = true;
        maybeFinish();
      });
    });
  } finally {
    await fsp.rm(shallowFile, { force: true }).catch(() => {});
  }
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

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      const encoded = Buffer.from(ch, 'utf8');
      for (const b of encoded) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) throw new Error('remote_cas_git_sync_unsafe_patch: malformed escape');
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(oct)) throw new Error('remote_cas_git_sync_unsafe_patch: malformed octal escape');
      bytes.push(Number.parseInt(oct, 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case 'a': bytes.push(0x07); break;
      case 'b': bytes.push(0x08); break;
      case 't': bytes.push(0x09); break;
      case 'n': bytes.push(0x0a); break;
      case 'v': bytes.push(0x0b); break;
      case 'f': bytes.push(0x0c); break;
      case 'r': bytes.push(0x0d); break;
      case '"': bytes.push(0x22); break;
      case '\\': bytes.push(0x5c); break;
      default:
        throw new Error(`remote_cas_git_sync_unsafe_patch: unsupported escape \\${next}`);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(rawPath: string, expectedPrefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') return '/dev/null';
  const stripped = unquoted.startsWith(expectedPrefix) ? unquoted.slice(expectedPrefix.length) : unquoted;
  return stripped;
}

function assertSafePatchTarget(rawPath: string, expectedPrefix: 'a/' | 'b/' | null, workspaceDir?: string): string {
  const candidate = expectedPrefix ? stripDiffPrefix(rawPath, expectedPrefix) : unquoteGitPath(rawPath);
  if (candidate === '/dev/null') return candidate;
  const safe = assertSafeGitRelPath(candidate);
  if (workspaceDir) {
    const resolvedRoot = path.resolve(workspaceDir);
    const resolvedTarget = path.resolve(resolvedRoot, safe);
    if (resolvedTarget === resolvedRoot || !isPathWithinOrEqual(resolvedTarget, resolvedRoot)) {
      throw new Error(`remote_cas_git_sync_unsafe_patch: escapes workspace "${safe}"`);
    }
  }
  return safe;
}

function assertSafeRelativeSymlinkTarget(targetPath: string, rawTarget: string, workspaceDir?: string): void {
  if (!rawTarget || rawTarget.includes('\\') || rawTarget.includes('\0') || rawTarget.includes('\r') || rawTarget.includes('\n') ||
      path.isAbsolute(rawTarget) || rawTarget.startsWith('~') || /^[A-Za-z]:/.test(rawTarget)) {
    throw new Error('remote_cas_git_sync_unsafe_patch: unsafe symlink target');
  }
  const base = workspaceDir ? path.resolve(workspaceDir) : undefined;
  if (!base) {
    return;
  }
  let realBase = base;
  try {
    realBase = fs.realpathSync.native(base);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const linkAbs = path.resolve(base, targetPath);
  const resolved = path.resolve(path.dirname(linkAbs), rawTarget);
  if (!isPathWithinOrEqual(resolved, base)) {
    throw new Error('remote_cas_git_sync_unsafe_patch: symlink target escapes workspace');
  }
  // Existing targets and symlinked ancestors must remain inside the workspace.
  try {
    const real = fs.realpathSync.native(resolved);
    if (!isPathWithinOrEqual(real, realBase)) throw new Error('remote_cas_git_sync_unsafe_patch: symlink target escapes workspace');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    let probe = path.dirname(resolved);
    while (isPathWithinOrEqual(probe, base)) {
      try {
        if (!isPathWithinOrEqual(fs.realpathSync.native(probe), realBase)) {
          throw new Error('remote_cas_git_sync_unsafe_patch: symlink target escapes workspace');
        }
        break;
      } catch (ancestorErr) {
        if ((ancestorErr as NodeJS.ErrnoException).code !== 'ENOENT') throw ancestorErr;
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  }
}

/**
 * Validates a unified/binary git patch before passing it to `git apply`.
 * Rejects path traversal (`..`), absolute paths, `.git` edits, symlink mode `120000`,
 * submodule mode `160000`, and oversized patches.
 */
export function assertSafeGitPatch(
  patchBuf: Buffer,
  workspaceDir?: string,
  opts?: { readonly allowRelativeSymlinks?: boolean },
): void {
  if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
    throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
  }
  const text = patchBuf.toString('utf8');
  const lines = text.split('\n');
  let inHeader = false;
  let sawDiffHeader = false;
  let currentPath: string | undefined;
  let symlinkMode = false;
  let symlinkTarget: string | undefined;
  const finishSymlink = (): void => {
    if (!symlinkMode) return;
    if (!opts?.allowRelativeSymlinks || !currentPath || !symlinkTarget) {
      throw new Error('remote_cas_git_sync_unsafe_patch: symlink target missing or unsupported');
    }
    assertSafeRelativeSymlinkTarget(currentPath, symlinkTarget, workspaceDir);
    symlinkMode = false;
    symlinkTarget = undefined;
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      finishSymlink();
      sawDiffHeader = true;
      inHeader = true;
      const rest = line.slice('diff --git '.length);
      // Match either quoted or unquoted `a/... b/...`
      const quotedMatch = /^("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(rest);
      if (quotedMatch) {
        assertSafePatchTarget(quotedMatch[1]!, 'a/', workspaceDir);
        currentPath = assertSafePatchTarget(quotedMatch[2]!, 'b/', workspaceDir);
      } else {
        const splitIdx = rest.indexOf(' b/');
        if (splitIdx <= 0 || !rest.startsWith('a/')) {
          throw new Error('remote_cas_git_sync_unsafe_patch: malformed diff header');
        }
        assertSafePatchTarget(rest.slice(0, splitIdx), 'a/', workspaceDir);
        currentPath = assertSafePatchTarget(rest.slice(splitIdx + 1), 'b/', workspaceDir);
      }
      continue;
    }
    if (symlinkMode && line.startsWith('+') && !line.startsWith('+++ ')) {
      if (symlinkTarget !== undefined) throw new Error('remote_cas_git_sync_unsafe_patch: multiple symlink targets');
      symlinkTarget = line.slice(1);
      continue;
    }
    if (!inHeader) continue;
    if (line.startsWith('@@ ') || line === 'GIT binary patch') {
      inHeader = false;
      continue;
    }
    if (SYMLINK_OR_SUBMODULE_MODE_RE.test(line)) {
      if (/160000/.test(line) || !opts?.allowRelativeSymlinks) {
        throw new Error(`remote_cas_git_sync_unsafe_patch: forbidden file mode "${line}"`);
      }
      // An old/deleted 120000 mode does not require a symlink target. Only
      // modes describing the final tree entry (or an index whose final mode
      // remains 120000) should enter target validation. This permits safe
      // symlink deletion/conversion without weakening the default rejection.
      if (/^(?:new file mode|new mode|index [0-9a-f]+\.\.[0-9a-f]+) 120000$/.test(line)) {
        symlinkMode = true;
        symlinkTarget = undefined;
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4).split('\t')[0]!;
      assertSafePatchTarget(target, 'a/', workspaceDir);
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).split('\t')[0]!;
      assertSafePatchTarget(target, 'b/', workspaceDir);
      continue;
    }
    if (line.startsWith('rename from ')) {
      assertSafePatchTarget(line.slice('rename from '.length), null, workspaceDir);
      continue;
    }
    if (line.startsWith('rename to ')) {
      assertSafePatchTarget(line.slice('rename to '.length), null, workspaceDir);
      continue;
    }
    if (line.startsWith('copy from ')) {
      assertSafePatchTarget(line.slice('copy from '.length), null, workspaceDir);
      continue;
    }
    if (line.startsWith('copy to ')) {
      assertSafePatchTarget(line.slice('copy to '.length), null, workspaceDir);
      continue;
    }
  }

  finishSymlink();

  if (patchBuf.byteLength > 0 && !sawDiffHeader) {
    throw new Error('remote_cas_git_sync_unsafe_patch: missing diff --git header');
  }
}

export function parseGitSyncManifest(raw: unknown): GitSyncManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.mode !== 'bundle') return null;
  if (!isValidGitCommitSha(obj.baseCommit)) return null;
  const out: GitSyncManifest = {
    mode: 'bundle',
    baseCommit: obj.baseCommit,
  };
  if (obj.workspaceSubdir !== undefined) {
    if (typeof obj.workspaceSubdir !== 'string' || !obj.workspaceSubdir || obj.workspaceSubdir === '.' ||
        obj.workspaceSubdir.startsWith('/') || obj.workspaceSubdir.includes('\\') ||
        obj.workspaceSubdir.split('/').some((part) => !part || part === '.' || part === '..')) return null;
    out.workspaceSubdir = obj.workspaceSubdir;
  }
  if (obj.checkoutEol !== undefined) {
    if (obj.checkoutEol !== 'autocrlf' && obj.checkoutEol !== 'input' && obj.checkoutEol !== 'crlf') return null;
    out.checkoutEol = obj.checkoutEol;
  }
  if (obj.shallow !== undefined) {
    if (typeof obj.shallow !== 'boolean') return null;
    out.shallow = obj.shallow;
  }
  if (obj.incremental !== undefined) {
    if (typeof obj.incremental !== 'boolean') return null;
    out.incremental = obj.incremental;
  }
  if (obj.parentCommit !== undefined) {
    if (!isValidGitCommitSha(obj.parentCommit)) return null;
    out.parentCommit = obj.parentCommit;
  }
  if (obj.bundleSha256 !== undefined && obj.bundleChunks !== undefined) {
    return null;
  }
  if (obj.bundleSha256 !== undefined) {
    if (typeof obj.bundleSha256 !== 'string' || !SHA256_HEX_RE.test(obj.bundleSha256)) return null;
    out.bundleSha256 = obj.bundleSha256;
  }
  if (obj.bundleChunks !== undefined) {
    if (
      !Array.isArray(obj.bundleChunks) ||
      obj.bundleChunks.length === 0 ||
      obj.bundleChunks.length > GIT_SYNC_MAX_BUNDLE_CHUNKS
    ) {
      return null;
    }
    const chunks: string[] = [];
    for (const chunkSha of obj.bundleChunks) {
      if (typeof chunkSha !== 'string' || !SHA256_HEX_RE.test(chunkSha)) return null;
      chunks.push(chunkSha);
    }
    out.bundleChunks = chunks;
  }
  if (obj.bundleBytes !== undefined) {
    if (
      typeof obj.bundleBytes !== 'number' ||
      !Number.isInteger(obj.bundleBytes) ||
      obj.bundleBytes <= 0 ||
      obj.bundleBytes > GIT_SYNC_MAX_BUNDLE_BYTES
    ) {
      return null;
    }
    out.bundleBytes = obj.bundleBytes;
  }
  if (obj.patchSha256 !== undefined) {
    if (typeof obj.patchSha256 !== 'string' || !SHA256_HEX_RE.test(obj.patchSha256)) return null;
    out.patchSha256 = obj.patchSha256;
  }
  if (obj.untrackedFiles !== undefined) {
    if (!Array.isArray(obj.untrackedFiles) || obj.untrackedFiles.length > GIT_SYNC_MAX_UNTRACKED_FILES) return null;
    const files: GitSyncUntrackedFile[] = [];
    for (const item of obj.untrackedFiles) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const e = item as Record<string, unknown>;
      if (typeof e.path !== 'string' || typeof e.sha256 !== 'string' || !SHA256_HEX_RE.test(e.sha256)) return null;
      try {
        assertSafeGitRelPath(e.path);
      } catch {
        return null;
      }
      if (e.executable !== undefined && typeof e.executable !== 'boolean') return null;
      files.push({
        path: e.path,
        sha256: e.sha256,
        ...(e.executable !== undefined ? { executable: e.executable } : {}),
      });
    }
    out.untrackedFiles = files;
  }
  return out;
}

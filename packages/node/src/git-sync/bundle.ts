// Streaming shallow bundle creation.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import {
  safeGitConfigArgs, buildSafeGitEnv, isValidGitCommitSha,
  DEFAULT_GIT_SYNC_TIMEOUT_MS, GIT_SYNC_MAX_BUNDLE_BYTES,
} from './runtime.ts';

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
        [...safeGitConfigArgs(), '--shallow-file', shallowFile, 'rev-list', '--objects', opts.baseCommit],
        { cwd: opts.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      const packObjects = spawn(
        'git',
        [...safeGitConfigArgs(), 'pack-objects', '--stdout', '--delta-base-offset', '-q'],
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

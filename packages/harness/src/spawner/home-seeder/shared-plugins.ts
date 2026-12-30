import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry, rmWithRetry, withFileLock } from '../../../../platform/src/index.ts';
import { ensureOwnedPrivateDir } from '../persistent-home-gc.ts';

export const SHARED_CODEX_PLUGINS_REL_PATH = '.codex/plugins';
const SHARED_STATIC_CACHE_DIR_NAME = '.shared-static';

async function fingerprintStaticDirectory(sourceDir: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        hash.update(`d:${rel}\0`);
        await walk(full, rel);
      } else if (entry.isFile()) {
        const st = await fsp.lstat(full);
        hash.update(`f:${rel}:${st.size}:${Math.floor(st.mtimeMs)}\0`);
      }
    }
  };
  await walk(sourceDir, '');
  return hash.digest('hex').slice(0, 32);
}

async function copyStaticDirectoryReadOnly(sourceDir: string, targetDir: string): Promise<void> {
  await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  const entries = await fsp.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyStaticDirectoryReadOnly(src, dst);
      await fsp.chmod(dst, 0o700).catch(() => {});
    } else if (entry.isFile()) {
      await fsp.copyFile(src, dst);
      await fsp.chmod(dst, 0o444).catch(() => {});
    }
  }
  await fsp.chmod(targetDir, 0o700).catch(() => {});
}

export async function ensureSharedCodexPlugins(sourceDir: string, sharedRoot: string): Promise<string> {
  const realSource = await fsp.realpath(sourceDir);
  const fingerprint = await fingerprintStaticDirectory(realSource);
  const cacheRoot = await ensureOwnedPrivateDir(path.join(path.resolve(sharedRoot), SHARED_STATIC_CACHE_DIR_NAME));
  const cacheDir = path.join(cacheRoot, `codex-plugins-${fingerprint}`);
  const lockPath = path.join(cacheRoot, '.codex-plugins.lock');
  await withFileLock(lockPath, async () => {
    try {
      const marker = await fsp.lstat(path.join(cacheDir, '.leaf-static-ready'));
      if (marker.isFile()) return;
    } catch {
      // Build the cache below.
    }
    const tempDir = `${cacheDir}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    await rmWithRetry(tempDir, { recursive: true, force: true }).catch(() => {});
    try {
      await copyStaticDirectoryReadOnly(realSource, tempDir);
      await fsp.chmod(tempDir, 0o700).catch(() => {});
      await fsp.writeFile(path.join(tempDir, '.leaf-static-ready'), '1\n', { mode: 0o400, flag: 'wx' });
      await fsp.chmod(tempDir, 0o700).catch(() => {});
      await renameWithRetry(tempDir, cacheDir);
    } catch (err) {
      await rmWithRetry(tempDir, { recursive: true, force: true }).catch(() => {});
      // Another process may have completed the same fingerprint between the checks.
      try {
        const marker = await fsp.lstat(path.join(cacheDir, '.leaf-static-ready'));
        if (!marker.isFile()) throw err;
      } catch {
        throw err;
      }
    }
  }, { mode: 0o600 });
  return cacheDir;
}

export async function linkStaticDirectoryIntoHome(sourceDir: string, targetDir: string): Promise<number> {
  try {
    const existing = await fsp.lstat(targetDir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) return 0;
    if ((await fsp.readdir(targetDir)).length > 0) return 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return 0;
    await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  }
  let linked = 0;
  const walk = async (src: string, dst: string): Promise<void> => {
    const entries = await fsp.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.leaf-static-ready' || entry.isSymbolicLink()) continue;
      const srcEntry = path.join(src, entry.name);
      const dstEntry = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        // Keep the destination writable while hard-linking. Individual shared files are
        // read-only, while writable directories allow a provider to replace a plugin safely.
        await fsp.mkdir(dstEntry, { recursive: true, mode: 0o700 });
        await walk(srcEntry, dstEntry);
        await fsp.chmod(dstEntry, 0o700).catch(() => {});
      } else if (entry.isFile()) {
        try {
          await fsp.link(srcEntry, dstEntry);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EOPNOTSUPP') throw err;
          await fsp.copyFile(srcEntry, dstEntry);
        }
        await fsp.chmod(dstEntry, 0o444).catch(() => {});
        linked += 1;
      }
    }
  };
  await walk(sourceDir, targetDir);
  await fsp.chmod(targetDir, 0o700).catch(() => {});
  return linked;
}

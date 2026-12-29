// For synchronous settings and page state persistence only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetrySync } from '../../platform/src/index.ts';

function isStrictlyWithinDir(target: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget !== resolvedRoot && resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

const uploadError = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

export function atomicWriteFile(
  baseDir: string,
  fileName: string,
  data: Buffer | string,
  opts: { writeOnce?: boolean; mode?: number } = {},
): boolean {
  if (!fileName || /[/\\\0]/.test(fileName) || path.basename(fileName) !== fileName) throw uploadError(400, 'BAD_REQUEST', 'Invalid upload target filename');
  let preDir: fs.Stats | null = null;
  try { preDir = fs.lstatSync(baseDir); } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    fs.mkdirSync(baseDir, { recursive: true });
  }
  const dirStat = preDir ?? fs.lstatSync(baseDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw uploadError(403, 'FORBIDDEN', 'Refusing symlink directory');
  const realDir = fs.realpathSync(baseDir);
  const targetPath = path.resolve(realDir, fileName);
  if (!isStrictlyWithinDir(targetPath, realDir)) throw uploadError(403, 'FORBIDDEN', 'Target path outside root directory');
  const inspectTarget = (): 'missing' | 'skip' | 'replace' => {
    let st: fs.Stats;
    try { st = fs.lstatSync(targetPath); } catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing'; throw err; }
    if (st.isSymbolicLink() || !st.isFile()) throw uploadError(403, 'FORBIDDEN', 'Refusing to overwrite symlink or non-regular file');
    return opts.writeOnce && st.nlink === 1 ? 'skip' : 'replace';
  };
  if (inspectTarget() === 'skip') return false;
  const tmpPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fileMode = opts.mode ?? 0o600;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, openFlags, fileMode);
    // Apply explicit mode on the open fd before rename so process umask cannot strip requested read bits.
    fs.fchmodSync(fd, fileMode);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    for (let off = 0; off < buf.byteLength;) {
      const n = fs.writeSync(fd, buf, off, buf.byteLength - off);
      if (n <= 0) throw new Error('Short write to temporary file');
      off += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (inspectTarget() === 'skip') { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } return false; }
    renameWithRetrySync(tmpPath, targetPath);
    return true;
  } catch (err) {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

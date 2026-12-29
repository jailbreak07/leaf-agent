import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isForbiddenUploadRootPath, isSensitiveFilePath, renameWithRetry } from '../../../platform/src/index.ts';

function isStrictlyWithinDir(target: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget !== resolvedRoot && resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

export type ReadFailure = { ok: false; status: number; code: string; message: string };
export type OpenUpload = { ok: true; handle: fsp.FileHandle; stat: fs.BigIntStats; size: number };
type ReadOptions = { notFoundCode?: string; notFoundMessage?: string; label?: string; requireRealDir?: boolean; denySensitivePaths?: boolean };

export async function openUpload(
  baseDir: string,
  fileName: string,
  maxBytes: number,
  opts: ReadOptions = {},
): Promise<OpenUpload | ReadFailure> {
  const nfCode = opts.notFoundCode ?? 'NOT_FOUND';
  const nfMsg = opts.notFoundMessage ?? 'File not found';
  const label = opts.label ?? 'File';
  const fail = (status: number, code: string, message: string): ReadFailure => ({ ok: false, status, code, message });
  const isMissing = (err: unknown) => { const c = (err as NodeJS.ErrnoException)?.code; return c === 'ENOENT' || c === 'ENOTDIR'; };

  if (!fileName || /[/\\\0]/.test(fileName) || path.basename(fileName) !== fileName) return fail(403, 'FORBIDDEN', `${label} path invalid`);
  let realDir: string;
  try {
    const dir = await fsp.lstat(baseDir, { bigint: true });
    if (dir.isSymbolicLink()) return fail(403, 'FORBIDDEN', `${label} directory redirected`);
    if (!dir.isDirectory()) return fail(404, nfCode, nfMsg);
    realDir = await fsp.realpath(baseDir);
    const resolved = await fsp.lstat(realDir, { bigint: true });
    if ((opts.requireRealDir && realDir !== baseDir) || dir.dev !== resolved.dev || dir.ino !== resolved.ino) {
      return fail(403, 'FORBIDDEN', `${label} directory changed`);
    }
  } catch { return fail(404, nfCode, nfMsg); }

  const targetPath = path.resolve(realDir, fileName);
  if (!isStrictlyWithinDir(targetPath, realDir)) return fail(403, 'FORBIDDEN', `${label} path outside root`);
  if (opts.denySensitivePaths && [baseDir, realDir].some(root =>
    isForbiddenUploadRootPath(root) || isSensitiveFilePath(path.join(root, fileName), { workFileRoots: [root] }).blocked
  )) return fail(403, 'FORBIDDEN', `${label} path denied`);
  let lstat: fs.BigIntStats;
  try { lstat = await fsp.lstat(targetPath, { bigint: true }); } catch (err) {
    return isMissing(err) ? fail(404, nfCode, nfMsg) : fail(403, 'FORBIDDEN', `${label} access denied`);
  }
  if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.nlink !== 1n) return fail(403, 'FORBIDDEN', `${label} must be a regular unlinked file`);
  if (lstat.size > maxBytes) return fail(413, 'PAYLOAD_TOO_LARGE', `${label} exceeds size limit`);
  try {
    if (!isStrictlyWithinDir(await fsp.realpath(targetPath), realDir)) return fail(403, 'FORBIDDEN', `${label} escaped root directory`);
  } catch { return fail(404, nfCode, nfMsg); }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let handle: fsp.FileHandle;
  try { handle = await fsp.open(targetPath, openFlags); } catch (err) {
    return isMissing(err) ? fail(404, nfCode, nfMsg) : fail(403, 'FORBIDDEN', `Refusing to open unsafe ${label.toLowerCase()}`);
  }
  let keepOpen = false;
  try {
    const fstat = await handle.stat({ bigint: true });
    if (!fstat.isFile() || fstat.nlink !== 1n || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) return fail(403, 'FORBIDDEN', `${label} inode verification failed`);
    if (fstat.size > maxBytes) return fail(413, 'PAYLOAD_TOO_LARGE', `${label} exceeds size limit`);
    let post: fs.BigIntStats;
    try { post = await fsp.lstat(targetPath, { bigint: true }); } catch { return fail(404, nfCode, `${label} disappeared`); }
    if (!post.isFile() || post.isSymbolicLink() || post.nlink !== 1n || post.dev !== fstat.dev || post.ino !== fstat.ino) {
      return fail(403, 'FORBIDDEN', `${label} changed during open`);
    }
    if (post.size > maxBytes) return fail(413, 'PAYLOAD_TOO_LARGE', `${label} exceeds size limit`);
    keepOpen = true;
    return { ok: true, handle, stat: fstat, size: Number(fstat.size) };
  } finally {
    if (!keepOpen) await handle.close().catch(() => {});
  }
}

// Use positional reads throughout. A file growing after validation must never
// extend the response, and a premature EOF must abort it rather than hang HTTP.
async function readExactly(handle: fsp.FileHandle, size: number, start: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await handle.read(buf, offset, size - offset, start + offset);
    if (!bytesRead) throw new Error('Upload truncated during read');
    offset += bytesRead;
  }
  return buf;
}

export function readImageHeader(file: OpenUpload): Promise<Buffer> {
  // AVIF compatible brands are the longest signature we inspect.
  return readExactly(file.handle, Math.min(file.size, 64), 0);
}

export async function readBoundedRegularFileNoFollow(
  baseDir: string, fileName: string, maxBytes: number, opts: ReadOptions = {},
): Promise<{ ok: true; data: Buffer } | ReadFailure> {
  const file = await openUpload(baseDir, fileName, maxBytes, opts);
  if (!file.ok) return file;
  try {
    return { ok: true, data: await readExactly(file.handle, file.size, 0) };
  } finally {
    await file.handle.close();
  }
}

async function* chunks(file: OpenUpload, res?: ServerResponse) {
  const chunkSize = 64 * 1024;
  for (let pos = 0; pos < file.size; pos += chunkSize) {
    if (res?.destroyed) return;
    yield await readExactly(file.handle, Math.min(chunkSize, file.size - pos), pos);
  }
}

// A download query contains the expected digest, never proof of the bytes
// behind a reusable name. Only HEAD may reuse a verified digest. A GET always
// verifies its own opened handle before streaming it.
const headHashes = new Map<string, Promise<string | null>>();
const MAX_HEAD_HASHES = 256;

function uploadFingerprint(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.nlink}`;
}

async function hashUpload(file: OpenUpload, key: string, res?: ServerResponse): Promise<string | null> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of chunks(file, res)) hash.update(chunk);
  if (res?.destroyed || uploadFingerprint(await file.handle.stat({ bigint: true })) !== key) return null;
  return hash.digest('hex');
}

export async function verifyUploadHash(
  file: OpenUpload, res: ServerResponse, sha256: string, head: boolean,
): Promise<boolean> {
  const key = uploadFingerprint(file.stat);
  const { mtimeNs, ctimeNs } = file.stat;
  const settled = BigInt(Date.now()) * 1_000_000n - (mtimeNs > ctimeNs ? mtimeNs : ctimeNs) >= 50_000_000n;
  if (head) {
    const hit = headHashes.get(key);
    if (hit) return await hit === sha256 && !res.destroyed;
  }
  // A disconnected HEAD requester must not cancel a shared verification.
  // For fresh files only share work while the read is in progress.
  const pending = hashUpload(file, key, head ? undefined : res);
  if (head) rememberHash(key, pending);
  let digest: string | null = null;
  try {
    digest = await pending;
    if (digest && settled && !head) rememberHash(key, pending);
    return digest === sha256 && !res.destroyed;
  } finally {
    if ((!digest || !settled) && headHashes.get(key) === pending) headHashes.delete(key);
  }
}

function rememberHash(key: string, digest: Promise<string | null>): void {
  if (!headHashes.has(key) && headHashes.size >= MAX_HEAD_HASHES) headHashes.delete(headHashes.keys().next().value!);
  headHashes.set(key, digest);
}

export async function streamUpload(file: OpenUpload, res: ServerResponse): Promise<void> {
  await pipeline(chunks(file, res), res);
}

export const uploadError = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

export async function lstatIfPresent(target: string): Promise<fs.Stats | undefined> {
  try { return await fsp.lstat(target); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export async function writeUploadPart(
  baseDir: string, fileName: string, data: Buffer[] | Buffer | string, writeOnce: boolean, mode: 0o600 = 0o600,
): Promise<boolean> {
  if (!fileName || /[/\\\0]/.test(fileName) || path.basename(fileName) !== fileName) throw uploadError(400, 'BAD_REQUEST', 'Invalid upload target filename');
  const parent = await lstatIfPresent(path.dirname(baseDir));
  if (parent && !parent.isDirectory()) throw uploadError(403, 'FORBIDDEN', 'Refusing redirected upload root');
  await fsp.mkdir(baseDir, { recursive: true });
  const dir = await fsp.lstat(baseDir, { bigint: true });
  if (!dir.isDirectory()) throw uploadError(403, 'FORBIDDEN', 'Refusing symlink directory');
  const realDir = await fsp.realpath(baseDir);
  const target = path.resolve(realDir, fileName);
  if (!isStrictlyWithinDir(target, realDir)) throw uploadError(403, 'FORBIDDEN', 'Target path outside root directory');
  const skip = async () => {
    const st = await lstatIfPresent(target);
    if (st && !st.isFile()) throw uploadError(403, 'FORBIDDEN', 'Refusing to overwrite symlink or non-regular file');
    return writeOnce && st?.nlink === 1;
  };
  if (await skip()) return false;
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fsp.open(tmp, flags, 0o600);
  let committed = false;
  try {
    try {
      await handle.writeFile(data);
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    const current = await fsp.lstat(realDir, { bigint: true });
    if (!current.isDirectory() || current.dev !== dir.dev || current.ino !== dir.ino) {
      throw uploadError(403, 'FORBIDDEN', 'Upload directory changed');
    }
    if (await skip()) return false;
    await renameWithRetry(tmp, target);
    committed = true;
    return true;
  } finally {
    if (!committed) await fsp.unlink(tmp).catch(() => {});
  }
}

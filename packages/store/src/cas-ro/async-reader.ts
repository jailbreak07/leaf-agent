import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import type { OversizedTraceBlobInfo, ReadTraceBlobOptions, StrictTraceReaderDeps, TraceCodec } from './types.ts';

const ZSTD_FRAME_MAGIC_LE = 0xfd2fb528;
const ZSTD_FRAME_HEADER_MAX_BYTES = 18;

export function parseZstdFrameContentSize(header: Buffer): number | undefined {
  if (header.length < 5 || header.readUInt32LE(0) !== ZSTD_FRAME_MAGIC_LE) return undefined;
  const fhd = header[4]!;
  const fcsFlag = (fhd >> 6) & 0x03;
  const singleSegment = (fhd >> 5) & 0x01;
  const dictIdFlag = fhd & 0x03;
  const windowDescBytes = singleSegment ? 0 : 1;
  const dictIdBytes = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
  const fcsOffset = 5 + windowDescBytes + dictIdBytes;
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (fcsBytes === 0 || header.length < fcsOffset + fcsBytes) return undefined;
  if (fcsBytes === 1) return header.readUInt8(fcsOffset);
  if (fcsBytes === 2) return header.readUInt16LE(fcsOffset) + 256;
  if (fcsBytes === 4) return header.readUInt32LE(fcsOffset);
  const raw = header.readBigUInt64LE(fcsOffset);
  return raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : undefined;
}

const zstdDecompressAsync = promisify(zstdDecompress);

async function tryEnoentAsync<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function readLinuxFdRealPathAsync(fd: number): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    return (await fs.promises.readlink(`/proc/self/fd/${fd}`)) || null;
  } catch {
    return null;
  }
}

async function readRegularTraceFileStrictAsync(
  resolvedRoot: string,
  validSha: string,
  validCodec: TraceCodec,
  maxDiskBytes: number,
  deps: StrictTraceReaderDeps,
): Promise<Buffer | undefined> {
  const realTracesDir = await tryEnoentAsync(() => fs.promises.realpath(resolvedRoot));
  if (realTracesDir === undefined) return undefined;
  if (!(await fs.promises.stat(realTracesDir)).isDirectory()) {
    throw deps.makeTraceError('ERR_INVALID_TRACES_DIR', 'tracesDir is not a directory');
  }

  const prefix = validSha.slice(0, 2);
  const ext = validCodec === 'raw' ? 'raw' : 'zst';
  const prefixDir = path.resolve(realTracesDir, prefix);
  deps.assertWithinRoots(
    prefixDir,
    [realTracesDir],
    `Trace shard directory escapes tracesDir boundary: ${validSha}`,
  );

  const prefixPreStat = await tryEnoentAsync(() => fs.promises.lstat(prefixDir));
  if (prefixPreStat === undefined) return undefined;
  deps.validatePrefixDirStat(prefixPreStat, prefix);

  const realPrefixDir = await tryEnoentAsync(() => fs.promises.realpath(prefixDir));
  if (realPrefixDir === undefined) return undefined;
  deps.assertWithinRoots(
    realPrefixDir,
    [realTracesDir],
    `Resolved trace shard directory escapes tracesDir boundary: ${validSha}`,
  );

  const targetFilePath = path.resolve(realPrefixDir, `${validSha}.${ext}`);
  deps.assertWithinRoots(
    targetFilePath,
    [realPrefixDir, realTracesDir],
    `Trace blob path escapes tracesDir boundary: ${validSha}`,
  );

  const preStat = await tryEnoentAsync(() => fs.promises.lstat(targetFilePath));
  if (preStat === undefined) return undefined;
  deps.validateBlobPreStat(preStat, validSha, maxDiskBytes);

  const realFilePath = await tryEnoentAsync(() => fs.promises.realpath(targetFilePath));
  if (realFilePath === undefined) return undefined;
  deps.assertWithinRoots(
    realFilePath,
    [realPrefixDir, realTracesDir],
    `Resolved trace blob path escapes tracesDir boundary: ${validSha}`,
  );

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(targetFilePath, deps.openTraceReadFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw deps.makeTraceError('ERR_TRACE_SYMLINK', `Refusing to follow symlink trace blob: ${validSha}`);
    }
    throw err;
  }

  try {
    const fdStat = await fh.stat();
    deps.validateOpenedFdStat(fdStat, preStat, validSha, maxDiskBytes);

    let prefixPostStat: fs.Stats;
    let filePostStat: fs.Stats;
    try {
      [prefixPostStat, filePostStat] = await Promise.all([
        fs.promises.lstat(prefixDir),
        fs.promises.lstat(targetFilePath),
      ]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw deps.makeTraceError(
          'ERR_TRACE_CONCURRENT_SWAP',
          `Trace blob disappeared during open verification: ${validSha}`,
        );
      }
      throw err;
    }
    deps.validatePostOpenInodes(prefixPreStat, prefixPostStat, fdStat, filePostStat, validSha);

    const fdReal = await readLinuxFdRealPathAsync(fh.fd);
    deps.validateFdRealPath(fdReal, realFilePath, realPrefixDir, realTracesDir, validSha);

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(fdStat.size || 4096, 4096), 65_536);
    while (true) {
      const toRead = Math.min(chunkSize, maxDiskBytes - total + 1);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxDiskBytes) {
        throw deps.makeTraceError(
          'ERR_TRACE_BLOB_TOO_LARGE',
          `Trace blob exceeds max disk size (${total} > ${maxDiskBytes} bytes): ${validSha}`,
        );
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }
    return deps.concatReadChunks(chunks, total);
  } finally {
    try {
      await fh.close();
    } catch {
      // ignore close error
    }
  }
}

export async function readTraceBlobAsyncWithDeps(
  tracesDir: string,
  sha256: string,
  codec: string,
  opts: ReadTraceBlobOptions | undefined,
  deps: StrictTraceReaderDeps,
): Promise<Buffer | undefined> {
  const { maxDiskBytes, maxDecompressedBytes } = deps.normalizeReadBlobLimits(opts);
  const resolvedRoot = deps.assertValidTracesDir(tracesDir);
  const validSha = deps.assertValidTraceSha256(sha256);
  const validCodec = deps.assertValidTraceCodec(codec);
  deps.traceFilePath(resolvedRoot, validSha, validCodec);

  const compressed = await readRegularTraceFileStrictAsync(
    resolvedRoot,
    validSha,
    validCodec,
    maxDiskBytes,
    deps,
  );
  if (compressed === undefined) return undefined;

  if (validCodec === 'raw') {
    deps.assertRawOutputSize(compressed, maxDecompressedBytes, validSha);
    return compressed;
  }
  return await zstdDecompressAsync(compressed, { maxOutputLength: maxDecompressedBytes });
}

export async function inspectOversizedTraceBlobAsyncWithDeps(
  tracesDir: string,
  sha256: string,
  codec: string,
  deps: StrictTraceReaderDeps,
): Promise<OversizedTraceBlobInfo | undefined> {
  const resolvedRoot = deps.assertValidTracesDir(tracesDir);
  const validSha = deps.assertValidTraceSha256(sha256);
  const validCodec = deps.assertValidTraceCodec(codec);
  deps.traceFilePath(resolvedRoot, validSha, validCodec);

  const realTracesDir = await tryEnoentAsync(() => fs.promises.realpath(resolvedRoot));
  if (realTracesDir === undefined) return undefined;
  if (!(await fs.promises.stat(realTracesDir)).isDirectory()) {
    throw deps.makeTraceError('ERR_INVALID_TRACES_DIR', 'tracesDir is not a directory');
  }

  const prefix = validSha.slice(0, 2);
  const ext = validCodec === 'raw' ? 'raw' : 'zst';
  const prefixDir = path.resolve(realTracesDir, prefix);
  deps.assertWithinRoots(prefixDir, [realTracesDir], `Trace shard directory escapes tracesDir boundary: ${validSha}`);

  const prefixPreStat = await tryEnoentAsync(() => fs.promises.lstat(prefixDir));
  if (prefixPreStat === undefined) return undefined;
  deps.validatePrefixDirStat(prefixPreStat, prefix);

  const realPrefixDir = await tryEnoentAsync(() => fs.promises.realpath(prefixDir));
  if (realPrefixDir === undefined) return undefined;
  deps.assertWithinRoots(realPrefixDir, [realTracesDir], `Resolved trace shard directory escapes tracesDir boundary: ${validSha}`);

  const targetFilePath = path.resolve(realPrefixDir, `${validSha}.${ext}`);
  deps.assertWithinRoots(targetFilePath, [realPrefixDir, realTracesDir], `Trace blob path escapes tracesDir boundary: ${validSha}`);

  const preStat = await tryEnoentAsync(() => fs.promises.lstat(targetFilePath));
  if (preStat === undefined) return undefined;
  deps.validateBlobPreStat(preStat, validSha, Number.MAX_SAFE_INTEGER);

  const realFilePath = await tryEnoentAsync(() => fs.promises.realpath(targetFilePath));
  if (realFilePath === undefined) return undefined;
  deps.assertWithinRoots(realFilePath, [realPrefixDir, realTracesDir], `Resolved trace blob path escapes tracesDir boundary: ${validSha}`);

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(targetFilePath, deps.openTraceReadFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw deps.makeTraceError('ERR_TRACE_SYMLINK', `Refusing to follow symlink trace blob: ${validSha}`);
    }
    throw err;
  }

  try {
    const fdStat = await fh.stat();
    deps.validateOpenedFdStat(fdStat, preStat, validSha, Number.MAX_SAFE_INTEGER);
    let prefixPostStat: fs.Stats;
    let filePostStat: fs.Stats;
    try {
      [prefixPostStat, filePostStat] = await Promise.all([
        fs.promises.lstat(prefixDir),
        fs.promises.lstat(targetFilePath),
      ]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw deps.makeTraceError('ERR_TRACE_CONCURRENT_SWAP', `Trace blob disappeared during open verification: ${validSha}`);
      }
      throw err;
    }
    deps.validatePostOpenInodes(prefixPreStat, prefixPostStat, fdStat, filePostStat, validSha);
    const fdReal = await readLinuxFdRealPathAsync(fh.fd);
    deps.validateFdRealPath(fdReal, realFilePath, realPrefixDir, realTracesDir, validSha);

    if (validCodec === 'raw') {
      return { diskBytes: fdStat.size, uncompressedBytes: fdStat.size };
    }
    const headerBuf = Buffer.allocUnsafe(ZSTD_FRAME_HEADER_MAX_BYTES);
    const { bytesRead } = await fh.read(headerBuf, 0, ZSTD_FRAME_HEADER_MAX_BYTES, 0);
    const uncompressedBytes = parseZstdFrameContentSize(headerBuf.subarray(0, bytesRead));
    return {
      diskBytes: fdStat.size,
      ...(uncompressedBytes !== undefined ? { uncompressedBytes } : {}),
    };
  } finally {
    try {
      await fh.close();
    } catch {
      // ignore close error
    }
  }
}

export async function resolveMetaStepsAsyncWithDeps(
  sha256: string,
  tracesDir: string,
  opts: ReadTraceBlobOptions | undefined,
  deps: StrictTraceReaderDeps,
): Promise<unknown[] | undefined> {
  try {
    const buf = await readTraceBlobAsyncWithDeps(
      tracesDir,
      sha256,
      deps.casCodec,
      {
        maxDiskBytes: opts?.maxDiskBytes ?? deps.maxDiskBytesDefault,
        maxDecompressedBytes: opts?.maxDecompressedBytes ?? deps.maxDecompressedBytesDefault,
      },
      deps,
    );
    return buf ? deps.parseResolvedMetaSteps(buf) : undefined;
  } catch {
    return undefined;
  }
}

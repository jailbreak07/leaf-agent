// Local-first content-addressed (`sha256`) BlobStore aligned with `@leaf/kernel` CAS.
// Layout: `<root>/<aa>/<sha256>.zst` (zstd) or `<root>/<aa>/<sha256>` (raw) — zero sidecars.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CAS_PULL_CONCURRENCY,
  DEFAULT_CAS_PULL_MAX_RETRIES,
  DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS,
  DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS,
  DEFAULT_MAX_DECOMPRESS_BYTES,
  SHA256_RE,
  assertSha256,
  isCorruptBlobError,
  normalizeNonNegativeInt,
  normalizePositiveInt,
  type BlobCodec,
  type BlobStore,
  type GetBlobResult,
  type HydrateBlobResult,
  type LocalCasBlobStoreOptions,
  type LocalCasGcOptions,
  type LocalCasGcStats,
  type PutBlobOptions,
  type PutBlobResult,
  type RemotePullManyOptions,
  type RemotePullOptions,
  type RemoteSyncManyOptions,
  type RemoteSyncOptions,
  type StatBlobResult,
} from './contract.ts';
import { sweepLocalCasGc } from './gc.ts';
import {
  getBlobWithRemote,
  getManyBlobsWithRemote,
  hydrateBlob,
  hydrateManyBlobs,
  probeMissingRemoteBlobs,
  syncBlobToRemote,
  syncManyBlobsToRemote,
  type LocalCasRemoteSyncContext,
} from './remote-sync.ts';
import {
  MAX_TRACE_REF_BYTES,
  OPEN_READ_FLAGS,
  WIN_RESERVED_RE,
  assertNotSymlinkIfExists,
  assertNotSymlinkIfExistsAsync,
  checkSize,
  computeSha256,
  computeSha256Async,
  decodeBlobAsync,
  decodeBlobSync,
  encodeBlobAsync,
  encodeBlobSync,
  readBounded,
  readBoundedAsync,
  readFileNoFollowAsync,
  readFileNoFollowSync,
  storedLimit,
  writeAtomicAsync,
  writeAtomicSync,
} from './storage-io.ts';

export class LocalCasBlobStore implements BlobStore {
  readonly rootDir: string;
  private readonly resolvedRoot: string;
  private readonly defaultCodec: BlobCodec;
  private readonly maxDecompressBytes: number;
  private readonly cfg: LocalCasBlobStoreOptions;
  private readonly pullTimeoutMs?: number;
  private readonly pullMaxRetriesExplicit?: number;
  private readonly pullMaxRetries: number;
  private readonly pullRetryBaseDelayMs: number;
  private readonly pullRetryMaxDelayMs: number;
  private readonly pullConcurrency: number;
  private readonly inFlightTmpPaths = new Set<string>();

  // Only trust objects written or verified by this store. Cold or changed files
  // still need full validation so same-size corruption is healed on retransmit.
  private readonly verified = new Map<string, fs.BigIntStats>();

  private rememberVerified(file: string, stat: fs.BigIntStats): void {
    this.verified.delete(file);
    if (stat.mtimeNs === stat.ctimeNs) return;
    if (this.verified.size >= 4096) this.verified.delete(this.verified.keys().next().value!);
    this.verified.set(file, stat);
  }

  constructor(opts: LocalCasBlobStoreOptions | string) {
    const cfg = typeof opts === 'string' ? { rootDir: opts } : opts;
    if (typeof cfg.rootDir !== 'string' || !cfg.rootDir.trim()) throw new Error('LocalCasBlobStore requires rootDir');
    const maxBytes = cfg.maxDecompressBytes ?? DEFAULT_MAX_DECOMPRESS_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('maxDecompressBytes must be positive int');
    this.cfg = cfg;
    this.rootDir = cfg.rootDir;
    this.resolvedRoot = path.resolve(cfg.rootDir);
    this.defaultCodec = cfg.defaultCodec ?? 'raw';
    this.maxDecompressBytes = maxBytes;
    this.pullTimeoutMs = cfg.pullTimeoutMs !== undefined && Number.isFinite(cfg.pullTimeoutMs)
      ? Math.max(10, Math.trunc(cfg.pullTimeoutMs))
      : undefined;
    this.pullMaxRetriesExplicit = cfg.pullMaxRetries !== undefined && Number.isFinite(cfg.pullMaxRetries)
      ? Math.max(0, Math.trunc(cfg.pullMaxRetries))
      : undefined;
    this.pullMaxRetries = this.pullMaxRetriesExplicit ?? DEFAULT_CAS_PULL_MAX_RETRIES;
    this.pullRetryBaseDelayMs = normalizeNonNegativeInt(cfg.pullRetryBaseDelayMs, DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS);
    this.pullRetryMaxDelayMs = normalizeNonNegativeInt(cfg.pullRetryMaxDelayMs, DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS);
    this.pullConcurrency = normalizePositiveInt(cfg.pullConcurrency, DEFAULT_CAS_PULL_CONCURRENCY);
  }

  private createRemoteSyncContext(): LocalCasRemoteSyncContext {
    return {
      defaultCodec: this.defaultCodec,
      maxDecompressBytes: this.maxDecompressBytes,
      remoteSync: this.cfg.remoteSync,
      pullTimeoutMs: this.pullTimeoutMs,
      pullMaxRetriesExplicit: this.pullMaxRetriesExplicit,
      pullMaxRetries: this.pullMaxRetries,
      pullRetryBaseDelayMs: this.pullRetryBaseDelayMs,
      pullRetryMaxDelayMs: this.pullRetryMaxDelayMs,
      pullConcurrency: this.pullConcurrency,
      inFlightTmpPaths: this.inFlightTmpPaths,
      resolveBlobPath: (sha256, codec) => this.resolveBlobPath(sha256, codec),
      rememberVerified: (file, stat) => this.rememberVerified(file, stat),
      putLocalAsync: (content, opts) => this.putLocalAsync(content, opts),
      getLocalAsync: (sha256) => this.getLocalAsync(sha256),
      stat: (sha256) => this.stat(sha256),
      get: (sha256, opts) => this.get(sha256, opts),
      hydrate: (sha256, opts) => this.hydrate(sha256, opts),
      probeMissingRemote: (sha256s, opts) => this.probeMissingRemote(sha256s, opts),
      syncToRemote: (sha256, contentType, opts) => this.syncToRemote(sha256, contentType, opts),
    };
  }

  /** Only a plain disk store can be reopened by a workspace packaging thread.
   * Keep injected stores and remote synchronization callbacks with their owner. */
  workspaceWorkerOptions(): Pick<LocalCasBlobStoreOptions, 'rootDir' | 'defaultCodec' | 'maxDecompressBytes'> | null {
    if (Object.getPrototypeOf(this) !== LocalCasBlobStore.prototype ||
        this.cfg.remoteSync || this.cfg.onBackgroundSyncError ||
        this.put !== LocalCasBlobStore.prototype.put || this.stat !== LocalCasBlobStore.prototype.stat ||
        this.touch !== LocalCasBlobStore.prototype.touch) return null;
    return { rootDir: this.resolvedRoot, defaultCodec: this.defaultCodec, maxDecompressBytes: this.maxDecompressBytes };
  }

  resolveBlobPath(sha256: string, codec: BlobCodec = this.defaultCodec): string {
    const valid = assertSha256(sha256);
    return path.join(this.resolvedRoot, valid.slice(0, 2), codec === 'zstd' ? `${valid}.zst` : valid);
  }

  private codecOrder(): readonly BlobCodec[] {
    return this.defaultCodec === 'zstd' ? ['zstd', 'raw'] : ['raw', 'zstd'];
  }

  private isVerifiedStatMatch(blobPath: string, st: fs.BigIntStats): boolean {
    const prior = this.verified.get(blobPath);
    return prior?.dev === st.dev && prior.ino === st.ino && prior.size === st.size &&
      prior.ctimeNs === st.ctimeNs && prior.mtimeNs === st.mtimeNs;
  }

  private findLocalBlob(sha256: string): { path: string; codec: BlobCodec } | null {
    const shardDir = path.join(this.resolvedRoot, sha256.slice(0, 2));
    try {
      const dst = fs.lstatSync(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(sha256, codec);
      try {
        const st = fs.lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile()) return { path: p, codec };
      } catch { /* next */ }
    }
    return null;
  }

  private resolveTraceRefPath(traceId: string): string {
    if (typeof traceId !== 'string' || !traceId.trim() || /[\0/\\:]/.test(traceId) ||
      traceId === '.' || traceId === '..' || traceId.includes('..') || WIN_RESERVED_RE.test(traceId)) {
      throw new Error(`Invalid traceId: ${traceId}`);
    }
    const dir = path.join(this.resolvedRoot, 'traces');
    const resolved = path.resolve(dir, `${traceId}.ref`);
    if (!resolved.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)) throw new Error(`Invalid traceId: ${traceId}`);
    return resolved;
  }

  has(sha256: string): boolean { return SHA256_RE.test(sha256) && this.findLocalBlob(sha256) !== null; }
  getLocalPath(sha256: string): string | null { return this.findLocalBlob(assertSha256(sha256))?.path ?? null; }

  statSync(sha256: string): StatBlobResult | null {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = fs.lstatSync(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    const statOpenFlags = OPEN_READ_FLAGS | (fs.constants.O_NONBLOCK ?? 0);
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      let fd: number | null = null;
      try {
        fd = fs.openSync(p, statOpenFlags);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) continue;
        return { sha256: valid, localPath: p, codec, storedBytes: st.size, rawBytes: codec === 'raw' ? st.size : null };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
        throw err;
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      }
    }
    return null;
  }

  async stat(sha256: string): Promise<StatBlobResult | null> {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = await fsp.lstat(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    const statOpenFlags = OPEN_READ_FLAGS | (fs.constants.O_NONBLOCK ?? 0);
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      let fh: fsp.FileHandle | null = null;
      try {
        fh = await fsp.open(p, statOpenFlags);
        const st = await fh.stat();
        if (!st.isFile()) continue;
        return { sha256: valid, localPath: p, codec, storedBytes: st.size, rawBytes: codec === 'raw' ? st.size : null };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
        throw err;
      } finally {
        if (fh !== null) await fh.close().catch(() => {});
      }
    }
    return null;
  }

  putSync(content: string | Buffer, opts: PutBlobOptions = {}): PutBlobResult {
    const rawBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    checkSize(rawBuf.byteLength, this.maxDecompressBytes);
    const sha256 = computeSha256(rawBuf);
    const codec: BlobCodec = opts.codec ?? this.defaultCodec;
    const blobPath = this.resolveBlobPath(sha256, codec);
    const now = opts.now ?? Date.now();
    assertNotSymlinkIfExists(path.dirname(blobPath));
    let existingFd: number | null = null;
    try {
      existingFd = fs.openSync(blobPath, OPEN_READ_FLAGS);
      const st = fs.fstatSync(existingFd, { bigint: true });
      const size = Number(st.size);
      if (!st.isFile()) throw new Error(`Refusing non-regular file in CAS path: ${path.basename(blobPath)}`);
      const limit = storedLimit(codec, this.maxDecompressBytes);
      if (size <= limit && (codec !== 'raw' || size === rawBuf.byteLength)) {
        let valid = this.isVerifiedStatMatch(blobPath, st);
        if (!valid) {
          try {
            const stored = readBounded(existingFd, size, limit);
            valid = decodeBlobSync(stored, codec, sha256, this.maxDecompressBytes).byteLength === rawBuf.byteLength;
          } catch (err) {
            if (!isCorruptBlobError(err)) throw err;
            // Replace corrupt content atomically below.
          }
        }
        if (valid) {
          try { fs.futimesSync(existingFd, new Date(now), new Date(now)); } catch { /* ignore */ }
          this.rememberVerified(blobPath, fs.fstatSync(existingFd, { bigint: true }));
          return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: size, deduplicated: true, remoteSynced: false };
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`Refusing symlink in CAS path: ${path.basename(blobPath)}`);
      if (code !== 'ENOENT') throw err;
    } finally {
      if (existingFd !== null) {
        try { fs.closeSync(existingFd); } catch { /* ignore */ }
      }
    }

    const storedBuf = encodeBlobSync(rawBuf, codec);
    const won = writeAtomicSync(blobPath, storedBuf, true);
    if (!won) {
      const committed = readFileNoFollowSync(blobPath, storedLimit(codec, this.maxDecompressBytes));
      decodeBlobSync(committed, codec, sha256, this.maxDecompressBytes);
      return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: committed.byteLength, deduplicated: true, remoteSynced: false };
    }
    this.rememberVerified(blobPath, won);
    return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: storedBuf.byteLength, deduplicated: false, remoteSynced: false };
  }

  private async putLocalAsync(content: string | Buffer, opts: PutBlobOptions = {}): Promise<PutBlobResult> {
    const rawBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    checkSize(rawBuf.byteLength, this.maxDecompressBytes);
    const sha256 = await computeSha256Async(rawBuf);
    const codec: BlobCodec = opts.codec ?? this.defaultCodec;
    const blobPath = this.resolveBlobPath(sha256, codec);
    const now = opts.now ?? Date.now();
    await assertNotSymlinkIfExistsAsync(path.dirname(blobPath));
    let existingFh: fsp.FileHandle | null = null;
    try {
      existingFh = await fsp.open(blobPath, OPEN_READ_FLAGS);
      const st = await existingFh.stat({ bigint: true });
      const size = Number(st.size);
      if (!st.isFile()) throw new Error(`Refusing non-regular file in CAS path: ${path.basename(blobPath)}`);
      const limit = storedLimit(codec, this.maxDecompressBytes);
      if (size <= limit && (codec !== 'raw' || size === rawBuf.byteLength)) {
        let valid = this.isVerifiedStatMatch(blobPath, st);
        if (!valid) {
          try {
            const stored = await readBoundedAsync(existingFh, size, limit);
            valid = (await decodeBlobAsync(stored, codec, sha256, this.maxDecompressBytes)).byteLength === rawBuf.byteLength;
          } catch (err) {
            if (!isCorruptBlobError(err)) throw err;
            // Replace corrupt content atomically below.
          }
        }
        if (valid) {
          await existingFh.utimes(new Date(now), new Date(now)).catch(() => {});
          this.rememberVerified(blobPath, await existingFh.stat({ bigint: true }));
          return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: size, deduplicated: true, remoteSynced: false };
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`Refusing symlink in CAS path: ${path.basename(blobPath)}`);
      if (code !== 'ENOENT') throw err;
    } finally {
      if (existingFh !== null) {
        await existingFh.close().catch(() => {});
      }
    }

    const storedBuf = await encodeBlobAsync(rawBuf, codec);
    const won = await writeAtomicAsync(blobPath, storedBuf, true);
    if (!won) {
      const committed = await readFileNoFollowAsync(blobPath, storedLimit(codec, this.maxDecompressBytes));
      await decodeBlobAsync(committed, codec, sha256, this.maxDecompressBytes);
      return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: committed.byteLength, deduplicated: true, remoteSynced: false };
    }
    this.rememberVerified(blobPath, won);
    return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: storedBuf.byteLength, deduplicated: false, remoteSynced: false };
  }

  async put(content: string | Buffer, opts: PutBlobOptions = {}): Promise<PutBlobResult> {
    const res = await this.putLocalAsync(content, opts);
    if (opts.syncDeliverable && this.cfg.remoteSync) {
      if (opts.backgroundSync) this.syncToRemote(res.sha256, opts.contentType).catch((e) => this.cfg.onBackgroundSyncError?.(res.sha256, e));
      else res.remoteSynced = await this.syncToRemote(res.sha256, opts.contentType);
    }
    return res;
  }

  private async getLocalAsync(sha256: string): Promise<GetBlobResult | null> {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = await fsp.lstat(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      try {
        const stored = await readFileNoFollowAsync(p, storedLimit(codec, this.maxDecompressBytes));
        return { sha256: valid, data: await decodeBlobAsync(stored, codec, valid, this.maxDecompressBytes), localPath: p, codec, source: 'local' };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTREG') continue;
        throw err;
      }
    }
    return null;
  }

  getSync(sha256: string): GetBlobResult | null {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = fs.lstatSync(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      try {
        const stored = readFileNoFollowSync(p, storedLimit(codec, this.maxDecompressBytes));
        return { sha256: valid, data: decodeBlobSync(stored, codec, valid, this.maxDecompressBytes), localPath: p, codec, source: 'local' };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTREG') continue;
        throw err;
      }
    }
    return null;
  }

  async get(sha256: string, opts?: RemotePullOptions): Promise<GetBlobResult | null> {
    return getBlobWithRemote(this.createRemoteSyncContext(), sha256, opts);
  }

  async getMany(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>> {
    return getManyBlobsWithRemote(this.createRemoteSyncContext(), sha256s, opts);
  }

  async pullMany(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>> {
    return this.getMany(sha256s, opts);
  }

  /**
   * Hydrate a single blob to local CAS on disk and return only its path & metadata (no payload Buffer retained).
   * Streams directly to disk when the configured `RemoteBlobSyncAdapter` supports `pullToFile`.
   */
  async hydrate(sha256: string, opts?: RemotePullOptions): Promise<HydrateBlobResult | null> {
    return hydrateBlob(this.createRemoteSyncContext(), sha256, opts);
  }

  /**
   * Hydrate a batch of blobs directly to local CAS on disk with bounded concurrency,
   * returning only path & metadata (zero batch Buffer residency in V8 heap).
   */
  async hydrateMany(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, HydrateBlobResult | null>> {
    return hydrateManyBlobs(this.createRemoteSyncContext(), sha256s, opts);
  }

  async getText(sha256: string): Promise<string | null> {
    return (await this.get(sha256))?.data.toString('utf8') ?? null;
  }

  async probeMissingRemote(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<string[]> {
    return probeMissingRemoteBlobs(this.createRemoteSyncContext(), sha256s, opts);
  }

  async syncToRemote(sha256: string, contentType?: string, opts?: RemoteSyncOptions): Promise<boolean> {
    return syncBlobToRemote(this.createRemoteSyncContext(), sha256, contentType, opts);
  }

  async syncManyToRemote(sha256s: Iterable<string>, opts?: RemoteSyncManyOptions): Promise<boolean> {
    return syncManyBlobsToRemote(this.createRemoteSyncContext(), sha256s, opts);
  }

  /** Atomically stores UTF-8 trace text in local CAS (`<root>/<aa>/<sha256>[.zst]`) and updates `<root>/traces/<traceId>.ref`. */
  writeTraceAtomic(traceId: string, content: string): string {
    const refPath = this.resolveTraceRefPath(traceId);
    const written = this.putSync(content);
    writeAtomicSync(refPath, written.sha256, false);
    return written.localPath;
  }

  /** Reads UTF-8 trace text directly from local CAS without any remote hairpin. */
  readTrace(traceId: string): string | null {
    const refPath = this.resolveTraceRefPath(traceId);
    assertNotSymlinkIfExists(path.dirname(refPath));
    let sha256: string | null = null;
    try {
      sha256 = readFileNoFollowSync(refPath, MAX_TRACE_REF_BYTES).toString('utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (SHA256_RE.test(traceId)) sha256 = traceId;
    }
    return sha256 && SHA256_RE.test(sha256) ? (this.getSync(sha256)?.data.toString('utf8') ?? null) : null;
  }

  /**
   * Best-effort mtime refresh for a cached local blob so active reuse updates LRU order
   * and keeps the blob inside `sweepGc`'s in-flight grace window.
   */
  touch(sha256: string, now: number = Date.now()): boolean {
    const valid = assertSha256(sha256);
    const found = this.findLocalBlob(valid);
    if (!found) return false;
    const tsMs = Number.isFinite(now) && now > 0 ? now : Date.now();
    const d = new Date(tsMs);
    let fd: number | null = null;
    try {
      fd = fs.openSync(found.path, OPEN_READ_FLAGS);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return false;
      try {
        fs.futimesSync(fd, d, d);
      } catch {
        if (process.platform !== 'win32') return false;
        const lst = fs.lstatSync(found.path);
        if (lst.isSymbolicLink() || !lst.isFile()) return false;
        fs.utimesSync(found.path, d, d);
      }
      if (this.verified.has(found.path)) {
        this.rememberVerified(found.path, fs.fstatSync(fd, { bigint: true }));
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  /**
   * Safe TTL + capacity (oldest-mtime-first) GC for local CAS blobs (`<root>/<aa>/<sha256>[.zst]`).
   */
  sweepGc(opts: LocalCasGcOptions = {}): LocalCasGcStats {
    return sweepLocalCasGc(
      {
        resolvedRoot: this.resolvedRoot,
        inFlightTmpPaths: this.inFlightTmpPaths,
        verified: this.verified,
      },
      opts,
    );
  }
}

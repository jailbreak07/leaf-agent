import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import zlib from 'node:zlib';

export type ContentEncoding = 'br' | 'gzip' | 'identity';

export const DEFAULT_COMPRESS_MIN_BYTES = 1024;
export const DEFAULT_GZIP_LEVEL = 5;
export const DEFAULT_BROTLI_QUALITY = 4;

export const STATIC_MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.svg',
  '.json',
  '.webmanifest',
  '.map',
  '.txt',
]);

export function isCompressibleExtension(ext: string): boolean {
  return COMPRESSIBLE_EXTENSIONS.has(ext.toLowerCase());
}

function parseQuality(params: string[]): number | null {
  for (let i = 1; i < params.length; i += 1) {
    const part = params[i]!.trim();
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key !== 'q') continue;
    const rawVal = part.slice(eq + 1).trim();
    if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(rawVal)) {
      return null;
    }
    return Number(rawVal);
  }
  return 1;
}

/**
 * Negotiates Content-Encoding (`br` > `gzip` > `identity`) per RFC 9110,
 * respecting q-values, explicit `q=0` exclusions, and `*` wildcards.
 */
export function negotiateEncoding(
  acceptEncoding: string | string[] | undefined,
): ContentEncoding {
  if (!acceptEncoding) return 'identity';
  const raw = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : acceptEncoding;
  if (!raw.trim()) return 'identity';

  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let identityQ: number | undefined;
  let starQ: number | undefined;

  for (const item of raw.split(',')) {
    const parts = item.split(';');
    const coding = parts[0]?.trim().toLowerCase();
    if (!coding) continue;
    const q = parseQuality(parts);
    if (q === null) continue;

    if (coding === 'br') {
      brQ = brQ === undefined ? q : Math.max(brQ, q);
    } else if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (coding === 'identity') {
      identityQ = identityQ === undefined ? q : Math.max(identityQ, q);
    } else if (coding === '*') {
      starQ = starQ === undefined ? q : Math.max(starQ, q);
    }
  }

  const effBr = brQ !== undefined ? brQ : (starQ ?? 0);
  const effGzip = gzipQ !== undefined ? gzipQ : (starQ ?? 0);
  const effIdentity = identityQ !== undefined ? identityQ : (starQ ?? 0);

  if (effBr <= 0 && effGzip <= 0) return 'identity';
  if (effIdentity > Math.max(effBr, effGzip)) return 'identity';
  if (effBr >= effGzip && effBr > 0) return 'br';
  if (effGzip > 0) return 'gzip';
  return 'identity';
}

export interface EtagOptions {
  weak?: boolean;
  prefix?: string;
}

/**
 * Computes a deterministic strong (`"<hash>-<len>"`) or weak (`W/"<prefix>-<hash>-<len>"`) ETag.
 */
export function computeEtag(buf: Buffer, opts?: EtagOptions): string {
  const digest = createHash('sha1').update(buf).digest('base64url').slice(0, 16);
  const body = opts?.prefix
    ? `"${opts.prefix}-${digest}-${buf.byteLength}"`
    : `"${digest}-${buf.byteLength}"`;
  return opts?.weak ? `W/${body}` : body;
}

function isWeakEtag(tag: string): boolean {
  const trimmed = tag.trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/');
}

/**
 * Produces an RFC 9110 §8.8.3.3 compliant ETag for the selected Content-Encoding:
 * strong ETags receive an encoding suffix (`"<hash>-<len>-br"`, `"<hash>-<len>-gzip"`),
 * while weak ETags remain unchanged across content-codings.
 */
export function formatVariantEtag(baseEtag: string, encoding: ContentEncoding): string {
  if (encoding === 'identity' || isWeakEtag(baseEtag) || !baseEtag.endsWith('"')) {
    return baseEtag;
  }
  return `${baseEtag.slice(0, -1)}-${encoding}"`;
}

function stripWeakPrefix(tag: string): string {
  const trimmed = tag.trim();
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return trimmed.slice(2).trim();
  }
  return trimmed;
}

/**
 * Checks whether an `If-None-Match` header matches the given ETag using RFC 9110 weak comparison.
 */
export function matchesIfNoneMatch(
  ifNoneMatch: string | string[] | undefined,
  etag: string,
): boolean {
  if (!ifNoneMatch) return false;
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  if (!raw.trim()) return false;
  if (raw.trim() === '*') return true;
  const target = stripWeakPrefix(etag);
  for (const part of raw.split(',')) {
    if (stripWeakPrefix(part) === target) {
      return true;
    }
  }
  return false;
}

export interface CompressOptions {
  gzipLevel?: number;
  brotliQuality?: number;
}

function brotliOptions(buf: Buffer, opts?: CompressOptions): zlib.BrotliOptions {
  return {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: opts?.brotliQuality ?? DEFAULT_BROTLI_QUALITY,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.byteLength,
    },
  };
}

/**
 * Synchronously compresses `buf` with `br` or `gzip`.
 * Returns `null` for `identity` or when compression does not reduce byte length.
 */
export function compressBufferSync(
  buf: Buffer,
  encoding: ContentEncoding,
  opts?: CompressOptions,
): Buffer | null {
  if (encoding === 'identity') return null;
  const compressed =
    encoding === 'br'
      ? zlib.brotliCompressSync(buf, brotliOptions(buf, opts))
      : zlib.gzipSync(buf, { level: opts?.gzipLevel ?? DEFAULT_GZIP_LEVEL });
  return compressed.byteLength < buf.byteLength ? compressed : null;
}

/**
 * Asynchronously compresses `buf` with `br` or `gzip` on the libuv threadpool,
 * keeping the main event loop non-blocking for single-process Gateway deployments.
 * Returns `null` for `identity` or when compression does not reduce byte length.
 */
export function compressBufferAsync(
  buf: Buffer,
  encoding: ContentEncoding,
  opts?: CompressOptions,
): Promise<Buffer | null> {
  if (encoding === 'identity') return Promise.resolve(null);
  return new Promise<Buffer | null>((resolve, reject) => {
    const onDone = (err: Error | null, compressed: Buffer) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(compressed.byteLength < buf.byteLength ? compressed : null);
    };
    if (encoding === 'br') {
      zlib.brotliCompress(buf, brotliOptions(buf, opts), onDone);
    } else {
      zlib.gzip(buf, { level: opts?.gzipLevel ?? DEFAULT_GZIP_LEVEL }, onDone);
    }
  });
}

export interface CompressedPayload {
  raw: Buffer;
  etag: string;
  /** `undefined` = not yet computed; `null` = computed and not smaller than `raw`. */
  gzip?: Buffer | null;
  /** `undefined` = not yet computed; `null` = computed and not smaller than `raw`. */
  br?: Buffer | null;
  /** In-flight async compression promise for deduplicating concurrent cold hits. */
  gzipPending?: Promise<Buffer | null>;
  /** In-flight async compression promise for deduplicating concurrent cold hits. */
  brPending?: Promise<Buffer | null>;
}

export function createCompressedPayload(
  raw: Buffer,
  opts?: EtagOptions,
): CompressedPayload {
  return {
    raw,
    etag: computeEtag(raw, opts),
  };
}

export interface SelectEncodedOptions extends CompressOptions {
  minBytes?: number;
  compressible?: boolean;
  onCompressed?: (durMs: number) => void;
}

export function selectEncodedBuffer(
  payload: CompressedPayload,
  acceptEncoding: string | string[] | undefined,
  opts?: SelectEncodedOptions,
): { encoding: ContentEncoding; body: Buffer } {
  const minBytes = opts?.minBytes ?? DEFAULT_COMPRESS_MIN_BYTES;
  if (opts?.compressible === false || payload.raw.byteLength < minBytes) {
    opts?.onCompressed?.(0);
    return { encoding: 'identity', body: payload.raw };
  }

  const negotiated = negotiateEncoding(acceptEncoding);
  if (negotiated === 'br' || negotiated === 'gzip') {
    if (payload[negotiated] === undefined) {
      const t0 = performance.now();
      payload[negotiated] = compressBufferSync(payload.raw, negotiated, opts);
      opts?.onCompressed?.(performance.now() - t0);
    } else {
      opts?.onCompressed?.(0);
    }
    const encoded = payload[negotiated];
    if (encoded !== null && encoded !== undefined) {
      return { encoding: negotiated, body: encoded };
    }
  } else {
    opts?.onCompressed?.(0);
  }

  return { encoding: 'identity', body: payload.raw };
}

function trySelectCachedEncodedBuffer(
  payload: CompressedPayload,
  acceptEncoding: string | string[] | undefined,
  opts?: SelectEncodedOptions,
): { encoding: ContentEncoding; body: Buffer } | null {
  const minBytes = opts?.minBytes ?? DEFAULT_COMPRESS_MIN_BYTES;
  if (opts?.compressible === false || payload.raw.byteLength < minBytes) {
    opts?.onCompressed?.(0);
    return { encoding: 'identity', body: payload.raw };
  }

  const negotiated = negotiateEncoding(acceptEncoding);
  if (negotiated === 'identity') {
    opts?.onCompressed?.(0);
    return { encoding: 'identity', body: payload.raw };
  }

  const cached = payload[negotiated];
  if (cached !== undefined) {
    opts?.onCompressed?.(0);
    return cached !== null
      ? { encoding: negotiated, body: cached }
      : { encoding: 'identity', body: payload.raw };
  }

  return null;
}

function getOrStartCompressionAsync(
  payload: CompressedPayload,
  encoding: 'br' | 'gzip',
  opts?: CompressOptions,
): Promise<Buffer | null> {
  const pendingKey = encoding === 'br' ? 'brPending' : 'gzipPending';
  const existing = payload[pendingKey];
  if (existing) return existing;

  const pending = compressBufferAsync(payload.raw, encoding, opts).then(
    (compressed) => {
      payload[encoding] = compressed;
      if (payload[pendingKey] === pending) payload[pendingKey] = undefined;
      return compressed;
    },
    (err) => {
      if (payload[pendingKey] === pending) payload[pendingKey] = undefined;
      throw err;
    },
  );
  payload[pendingKey] = pending;
  return pending;
}

export async function selectEncodedBufferAsync(
  payload: CompressedPayload,
  acceptEncoding: string | string[] | undefined,
  opts?: SelectEncodedOptions,
): Promise<{ encoding: ContentEncoding; body: Buffer }> {
  const cached = trySelectCachedEncodedBuffer(payload, acceptEncoding, opts);
  if (cached) return cached;

  const negotiated = negotiateEncoding(acceptEncoding);
  if (negotiated === 'br' || negotiated === 'gzip') {
    const t0 = performance.now();
    const compressed = await getOrStartCompressionAsync(payload, negotiated, opts);
    opts?.onCompressed?.(performance.now() - t0);
    return compressed !== null
      ? { encoding: negotiated, body: compressed }
      : { encoding: 'identity', body: payload.raw };
  }

  opts?.onCompressed?.(0);
  return { encoding: 'identity', body: payload.raw };
}

export interface SendCompressedOptions extends SelectEncodedOptions {
  contentType: string;
  cacheControl: string;
  method?: string;
}

// A negotiated response must retain any earlier variation, including Origin on CORS requests.
export function varyByEncoding(res: ServerResponse): string {
  const current = res.getHeader?.('Vary');
  if (!current) return 'Accept-Encoding';
  const value = Array.isArray(current) ? current.join(', ') : String(current);
  return /(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/i.test(value) ? value : value + ', Accept-Encoding';
}

function writeNotModified(
  res: ServerResponse,
  etag: string,
  cacheControl: string,
  compressible: boolean,
): void {
  res.writeHead(304, {
    ETag: etag,
    'Cache-Control': cacheControl,
    ...(compressible ? { Vary: varyByEncoding(res) } : {}),
  });
  res.end();
}

function writeEncodedPayloadResponse(
  res: ServerResponse,
  payload: CompressedPayload,
  weak: boolean,
  ifNoneMatch: string | string[] | undefined,
  encoding: ContentEncoding,
  body: Buffer,
  opts: SendCompressedOptions,
  compressible: boolean,
): void {
  const etag = formatVariantEtag(payload.etag, encoding);

  if (!weak && matchesIfNoneMatch(ifNoneMatch, etag)) {
    writeNotModified(res, etag, opts.cacheControl, compressible);
    return;
  }

  const headers: Record<string, string> = {
    'Content-Type': opts.contentType,
    'Content-Length': String(body.byteLength),
    'Cache-Control': opts.cacheControl,
    ETag: etag,
    ...(compressible ? { Vary: varyByEncoding(res) } : {}),
    ...(encoding !== 'identity' ? { 'Content-Encoding': encoding } : {}),
  };

  res.writeHead(200, headers);
  if (opts.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

/**
 * Writes either `304 Not Modified` (when `If-None-Match` matches) or `200 OK`
 * with negotiated `br`/`gzip`/`identity` body, RFC 9110 §8.8.3.3 compliant `ETag`,
 * `Cache-Control`, and `Vary: Accept-Encoding`.
 */
export function sendCompressedPayload(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  payload: CompressedPayload,
  opts: SendCompressedOptions,
): void {
  const compressible = opts.compressible !== false;
  const ifNoneMatch = req?.headers['if-none-match'];
  const weak = isWeakEtag(payload.etag);

  if (weak && matchesIfNoneMatch(ifNoneMatch, payload.etag)) {
    opts.onCompressed?.(0);
    writeNotModified(res, payload.etag, opts.cacheControl, compressible);
    return;
  }

  const { encoding, body } = selectEncodedBuffer(
    payload,
    req?.headers['accept-encoding'],
    opts,
  );
  writeEncodedPayloadResponse(res, payload, weak, ifNoneMatch, encoding, body, opts, compressible);
}

/**
 * Async variant of {@link sendCompressedPayload} that offloads cold `br`/`gzip` compression
 * to the libuv threadpool while preserving a zero-await fast path for small, uncompressible,
 * `304`, or already-cached payloads.
 */
export async function sendCompressedPayloadAsync(
  req: IncomingMessage | undefined,
  res: ServerResponse,
  payload: CompressedPayload,
  opts: SendCompressedOptions,
): Promise<void> {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const compressible = opts.compressible !== false;
  const ifNoneMatch = req?.headers['if-none-match'];
  const weak = isWeakEtag(payload.etag);

  if (weak && matchesIfNoneMatch(ifNoneMatch, payload.etag)) {
    opts.onCompressed?.(0);
    writeNotModified(res, payload.etag, opts.cacheControl, compressible);
    return;
  }

  const cached = trySelectCachedEncodedBuffer(
    payload,
    req?.headers['accept-encoding'],
    opts,
  );
  const { encoding, body } = cached ?? await selectEncodedBufferAsync(
    payload,
    req?.headers['accept-encoding'],
    opts,
  );

  if (res.writableEnded || res.destroyed || res.headersSent) return;
  writeEncodedPayloadResponse(res, payload, weak, ifNoneMatch, encoding, body, opts, compressible);
}

interface StaticCacheEntry {
  mtimeMs: number;
  size: number;
  payload: CompressedPayload;
}

export interface StaticAssetCacheOptions {
  maxEntries?: number;
  maxTotalBytes?: number;
}

/**
 * Bounded LRU cache for static file buffers, strong ETags, and lazily populated `gzip`/`br` variants.
 * Revalidates against file `mtimeMs` and `size` on every lookup so rebuilt files are served immediately.
 */
export class StaticAssetCache {
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly entries = new Map<string, StaticCacheEntry>();
  private readonly inFlightLoads = new Map<string, Promise<CompressedPayload>>();
  private totalRawBytes = 0;

  constructor(opts?: StaticAssetCacheOptions) {
    this.maxEntries = Math.max(1, opts?.maxEntries ?? 128);
    this.maxTotalBytes = Math.max(1024, opts?.maxTotalBytes ?? 16 * 1024 * 1024);
  }

  get size(): number {
    return this.entries.size;
  }

  private lookupFresh(realFilePath: string, stat: Pick<fs.Stats, 'mtimeMs' | 'size'>): CompressedPayload | null {
    const hit = this.entries.get(realFilePath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      // Refresh LRU recency
      this.entries.delete(realFilePath);
      this.entries.set(realFilePath, hit);
      return hit.payload;
    }
    if (hit) {
      this.totalRawBytes -= hit.payload.raw.byteLength;
      this.entries.delete(realFilePath);
    }
    return null;
  }

  private storePayload(realFilePath: string, stat: Pick<fs.Stats, 'mtimeMs' | 'size'>, raw: Buffer): CompressedPayload {
    const existing = this.entries.get(realFilePath);
    if (existing) {
      this.totalRawBytes -= existing.payload.raw.byteLength;
      this.entries.delete(realFilePath);
    }
    const payload = createCompressedPayload(raw);
    if (raw.byteLength <= this.maxTotalBytes) {
      while (
        this.entries.size >= this.maxEntries ||
        (this.entries.size > 0 && this.totalRawBytes + raw.byteLength > this.maxTotalBytes)
      ) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.entries.get(oldestKey);
        if (oldest) this.totalRawBytes -= oldest.payload.raw.byteLength;
        this.entries.delete(oldestKey);
      }
      this.entries.set(realFilePath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        payload,
      });
      this.totalRawBytes += raw.byteLength;
    }
    return payload;
  }

  getOrLoad(realFilePath: string, st?: fs.Stats): CompressedPayload {
    const stat = st ?? fs.statSync(realFilePath);
    const hit = this.lookupFresh(realFilePath, stat);
    if (hit) return hit;
    const raw = fs.readFileSync(realFilePath);
    return this.storePayload(realFilePath, stat, raw);
  }

  async getOrLoadAsync(realFilePath: string, st?: fs.Stats): Promise<CompressedPayload> {
    const stat = st ?? (await fs.promises.stat(realFilePath));
    const hit = this.lookupFresh(realFilePath, stat);
    if (hit) return hit;
    const loadKey = `${realFilePath}\0${stat.mtimeMs}\0${stat.size}`;
    const existingLoad = this.inFlightLoads.get(loadKey);
    if (existingLoad) return existingLoad;
    const loadPromise = fs.promises
      .readFile(realFilePath)
      .then((raw) => this.storePayload(realFilePath, stat, raw))
      .finally(() => {
        this.inFlightLoads.delete(loadKey);
      });
    this.inFlightLoads.set(loadKey, loadPromise);
    return loadPromise;
  }
}

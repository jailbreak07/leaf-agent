/**
 * Lightweight 384d Int8 vector quantization, dequantization, and fast cosine similarity
 * primitives for optional dense vector search.
 *
 * Pure JS/TS with zero external dependencies.
 * Blob wire format:
 *   - Canonical: 4-byte little-endian Float32 scale header + `dims` signed Int8 bytes (`4 + dims` bytes, 388 bytes for 384d).
 *   - Raw fallback: `dims` signed Int8 bytes (scale = `1 / 127`) for compatibility with raw Int8 buffers.
 */

import crypto from 'node:crypto';

export const DEFAULT_EMBEDDING_DIMS = 384;
export const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';
export const ONLINE_EMBEDDING_TIMEOUT_MS = 400;
export const OWNER_MSG_HIGH_DENSE_SIM = 0.72;

const HEADER_BYTES = 4;
const INT8_MAX = 127;

/**
 * Computes a deterministic 16-hex-char SHA-256 content hash for incremental embedding updates.
 */
export function computeEmbeddingContentHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * L2-normalizes a numeric vector and quantizes it symmetrically into a compact
 * `[Float32LE scale (4B) | Int8 values (dims B)]` buffer.
 */
export function quantizeFloat32ToInt8Blob(vec: ArrayLike<number>): Uint8Array {
  const dims = vec.length;
  if (dims <= 0) {
    throw new Error('Cannot quantize empty vector');
  }

  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) {
      throw new Error(`Non-finite vector component at index ${i}`);
    }
    normSq += v * v;
  }

  const out = new Uint8Array(HEADER_BYTES + dims);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  if (normSq === 0) {
    view.setFloat32(0, 1, true);
    return out;
  }

  const invNorm = 1 / Math.sqrt(normSq);
  let maxAbs = 0;
  for (let i = 0; i < dims; i += 1) {
    const a = Math.abs(Number(vec[i]) * invNorm);
    if (a > maxAbs) maxAbs = a;
  }

  const scale = maxAbs > 0 ? maxAbs / INT8_MAX : 1;
  const invScale = 1 / scale;
  view.setFloat32(0, scale, true);

  const int8View = new Int8Array(out.buffer, out.byteOffset + HEADER_BYTES, dims);
  for (let i = 0; i < dims; i += 1) {
    const scaled = Math.round(Number(vec[i]) * invNorm * invScale);
    int8View[i] = scaled > INT8_MAX ? INT8_MAX : scaled < -INT8_MAX ? -INT8_MAX : scaled;
  }

  return out;
}

function resolveInt8Payload(
  blob: Uint8Array,
  expectedDims?: number,
): { int8: Int8Array; scale: number } | null {
  const len = blob.byteLength;
  if (len === 0) return null;

  if (expectedDims !== undefined) {
    if (len === HEADER_BYTES + expectedDims) {
      const view = new DataView(blob.buffer, blob.byteOffset, HEADER_BYTES);
      const scale = view.getFloat32(0, true);
      if (!Number.isFinite(scale) || scale <= 0) return null;
      return {
        int8: new Int8Array(blob.buffer, blob.byteOffset + HEADER_BYTES, expectedDims),
        scale,
      };
    }
    if (len === expectedDims) {
      return {
        int8: new Int8Array(blob.buffer, blob.byteOffset, expectedDims),
        scale: 1 / INT8_MAX,
      };
    }
    return null;
  }

  if (len > HEADER_BYTES) {
    const view = new DataView(blob.buffer, blob.byteOffset, HEADER_BYTES);
    const scale = view.getFloat32(0, true);
    if (Number.isFinite(scale) && scale > 0) {
      return {
        int8: new Int8Array(blob.buffer, blob.byteOffset + HEADER_BYTES, len - HEADER_BYTES),
        scale,
      };
    }
  }
  return {
    int8: new Int8Array(blob.buffer, blob.byteOffset, len),
    scale: 1 / INT8_MAX,
  };
}

/**
 * Dequantizes a compact Int8 vector blob back into a Float32Array.
 */
export function dequantizeInt8Blob(blob: Uint8Array, expectedDims?: number): Float32Array {
  const resolved = resolveInt8Payload(blob, expectedDims);
  if (!resolved) {
    throw new Error(
      `Invalid Int8 vector blob length (${blob.byteLength}${expectedDims !== undefined ? `, expected ${expectedDims} or ${expectedDims + HEADER_BYTES}` : ''})`,
    );
  }
  const { int8, scale } = resolved;
  const out = new Float32Array(int8.length);
  for (let i = 0; i < int8.length; i += 1) {
    out[i] = int8[i]! * scale;
  }
  return out;
}

/**
 * Precomputed query Int8 payload for tight zero-allocation cosine scoring across thousands of docs.
 */
export interface PreparedInt8Query {
  readonly dims: number;
  readonly int8: Int8Array;
  readonly norm: number;
  readonly invNorm: number;
}

export function prepareInt8Query(queryVec: ArrayLike<number>): PreparedInt8Query {
  const blob = quantizeFloat32ToInt8Blob(queryVec);
  const int8 = new Int8Array(blob.buffer, blob.byteOffset + HEADER_BYTES, queryVec.length);
  let normSq = 0;
  for (let i = 0; i < int8.length; i += 1) {
    const v = int8[i]!;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  return {
    dims: int8.length,
    int8,
    norm,
    invNorm: norm > 0 ? 1 / norm : 0,
  };
}

/**
 * Copies the signed Int8 payload from a stored blob (`[4B scale | dims B]` or raw `dims B`)
 * directly into a contiguous packed `Int8Array` matrix at `targetOffset`, returning its
 * precomputed `1 / L2_norm` (or `0` for zero / malformed blobs).
 */
export function extractNormalizedInt8Into(
  docBlob: Uint8Array,
  dims: number,
  target: Int8Array,
  targetOffset: number,
): number {
  const len = docBlob.byteLength;
  let srcOffset: number;
  if (len === HEADER_BYTES + dims) {
    srcOffset = HEADER_BYTES;
  } else if (len === dims) {
    srcOffset = 0;
  } else {
    return 0;
  }
  const src = new Int8Array(docBlob.buffer, docBlob.byteOffset + srcOffset, dims);
  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const v = src[i]!;
    target[targetOffset + i] = v;
    normSq += v * v;
  }
  return normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
}

/**
 * Zero-allocation cosine similarity between a prepared Int8 query and a single row inside a
 * contiguous packed `Int8Array` matrix with precomputed `rowInvNorm` (`1 / ||row||_2`).
 * Uses 4x unrolled integer accumulation with zero per-document allocations or `Math.sqrt`.
 */
export function cosineSimilarityPreparedPackedInt8(
  query: PreparedInt8Query,
  matrix: Int8Array,
  rowOffset: number,
  rowInvNorm: number,
): number {
  const dims = query.dims;
  if (
    !Number.isFinite(query.invNorm) ||
    query.invNorm <= 0 ||
    !Number.isFinite(rowInvNorm) ||
    rowInvNorm <= 0 ||
    !Number.isInteger(rowOffset) ||
    rowOffset < 0 ||
    rowOffset + dims > matrix.length
  ) {
    return 0;
  }
  const q = query.int8;
  let dot = 0;
  let i = 0;
  const limit4 = dims - 3;
  for (; i < limit4; i += 4) {
    const o = rowOffset + i;
    dot +=
      q[i]! * matrix[o]! +
      q[i + 1]! * matrix[o + 1]! +
      q[i + 2]! * matrix[o + 2]! +
      q[i + 3]! * matrix[o + 3]!;
  }
  for (; i < dims; i += 1) {
    dot += q[i]! * matrix[rowOffset + i]!;
  }
  return dot * query.invNorm * rowInvNorm;
}

/**
 * Fast zero-allocation integer cosine similarity between a prepared query vector and a stored Int8 blob.
 * Because cosine similarity is scale-invariant, the float scale factor cancels out completely.
 */
export function cosineSimilarityPreparedInt8(
  query: PreparedInt8Query,
  docBlob: Uint8Array,
): number {
  if (query.norm === 0) return 0;
  const len = docBlob.byteLength;
  const dims = query.dims;
  let offset: number;
  if (len === HEADER_BYTES + dims) {
    offset = HEADER_BYTES;
  } else if (len === dims) {
    offset = 0;
  } else {
    return 0;
  }

  const q = query.int8;
  const d = new Int8Array(docBlob.buffer, docBlob.byteOffset + offset, dims);
  let dot = 0;
  let dNormSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const qv = q[i]!;
    const dv = d[i]!;
    dot += qv * dv;
    dNormSq += dv * dv;
  }
  if (dNormSq === 0) return 0;
  return dot / (query.norm * Math.sqrt(dNormSq));
}

/**
 * Fast cosine similarity between two quantized Int8 vector blobs.
 */
export function cosineSimilarityInt8Blobs(
  a: Uint8Array,
  b: Uint8Array,
  expectedDims?: number,
): number {
  const pa = resolveInt8Payload(a, expectedDims);
  const pb = resolveInt8Payload(b, expectedDims ?? pa?.int8.length);
  if (!pa || !pb || pa.int8.length !== pb.int8.length || pa.int8.length === 0) return 0;

  const qa = pa.int8;
  const qb = pb.int8;
  const dims = qa.length;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < dims; i += 1) {
    const va = qa[i]!;
    const vb = qb[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

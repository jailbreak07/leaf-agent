// Binary/magic stream sniffing, UTF-8 boundary trimming, and JSON wire-size
// estimation shared by sandbox output buffering and file read tools.

export const BINARY_SNIFF_BYTES = 8 * 1024;
export const BINARY_HEADER_BYTES = 512;
const MIN_RATIO_SNIFF_BYTES = 64;
const BINARY_NON_TEXT_RATIO = 0.3;

/** Skips 1–3 leading UTF-8 continuation bytes (`0x80..0xBF`) at a sliced buffer start. */
export function trimIncompleteUtf8Head(buf: Buffer): Buffer {
	let idx = 0;
	while (idx < buf.byteLength && idx < 3 && (buf[idx]! & 0xc0) === 0x80) {
		idx += 1;
	}
	return idx === 0 ? buf : buf.subarray(idx);
}

/** Trims 1–3 trailing bytes if they form an incomplete multi-byte UTF-8 sequence. */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
	const len = buf.byteLength;
	if (len === 0) return buf;
	let leadIdx = len - 1;
	let contCount = 0;
	while (leadIdx >= 0 && contCount < 3 && (buf[leadIdx]! & 0xc0) === 0x80) {
		leadIdx -= 1;
		contCount += 1;
	}
	if (leadIdx < 0) {
		return buf.subarray(0, 0);
	}
	if (contCount === 3) {
		const b4 = buf[leadIdx]!;
		return (b4 & 0xf8) === 0xf0 ? buf : buf.subarray(0, len - 3);
	}
	const lead = buf[leadIdx]!;
	const avail = len - leadIdx;
	if ((lead & 0x80) === 0) return buf;
	const expected =
		(lead & 0xe0) === 0xc0
			? 2
			: (lead & 0xf0) === 0xe0
				? 3
				: (lead & 0xf8) === 0xf0
					? 4
					: 1;
	return avail < expected ? buf.subarray(0, leadIdx) : buf;
}

/**
 * Returns the length (2, 3, or 4) of a valid UTF-8 multibyte sequence starting at `buf[index]`,
 * or `0` if the byte at `index` does not begin a valid complete sequence within `buf`.
 */
function validUtf8MultibyteLength(buf: Buffer, index: number): number {
	const b0 = buf[index]!;
	const len = buf.byteLength;
	if (b0 >= 0xc2 && b0 <= 0xdf) {
		if (index + 1 < len && (buf[index + 1]! & 0xc0) === 0x80) return 2;
		return 0;
	}
	if (b0 >= 0xe0 && b0 <= 0xef) {
		if (index + 2 >= len) return 0;
		const b1 = buf[index + 1]!;
		const b2 = buf[index + 2]!;
		if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return 0;
		if (b0 === 0xe0 && b1 < 0xa0) return 0; // overlong
		if (b0 === 0xed && b1 >= 0xa0) return 0; // UTF-16 surrogate
		return 3;
	}
	if (b0 >= 0xf0 && b0 <= 0xf4) {
		if (index + 3 >= len) return 0;
		const b1 = buf[index + 1]!;
		const b2 = buf[index + 2]!;
		const b3 = buf[index + 3]!;
		if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return 0;
		if (b0 === 0xf0 && b1 < 0x90) return 0; // overlong
		if (b0 === 0xf4 && b1 > 0x8f) return 0; // > U+10FFFF
		return 4;
	}
	return 0;
}

export function detectBinaryMime(header: Buffer): string {
	const len = header.byteLength;
	if (len >= 4) {
		if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) {
			return "application/x-elf";
		}
		if (
			(header[0] === 0xfe && header[1] === 0xed && header[2] === 0xfa && (header[3] === 0xce || header[3] === 0xcf)) ||
			((header[0] === 0xce || header[0] === 0xcf) && header[1] === 0xfa && header[2] === 0xed && header[3] === 0xfe) ||
			(header[0] === 0xca && header[1] === 0xfe && header[2] === 0xba && header[3] === 0xbe)
		) {
			return "application/x-mach-binary";
		}
		if (header[0] === 0x00 && header[1] === 0x61 && header[2] === 0x73 && header[3] === 0x6d) {
			return "application/wasm";
		}
		if (header[0] === 0x28 && header[1] === 0xb5 && header[2] === 0x2f && header[3] === 0xfd) {
			return "application/zstd";
		}
		if (
			header[0] === 0x50 &&
			header[1] === 0x4b &&
			((header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x05 && header[3] === 0x06))
		) {
			return "application/zip";
		}
	}
	if (len >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return "image/png";
	}
	if (len >= 6) {
		const ascii6 = header.subarray(0, 6).toString("ascii");
		if (ascii6 === "GIF87a" || ascii6 === "GIF89a") return "image/gif";
		if (
			header[0] === 0xfd &&
			header[1] === 0x37 &&
			header[2] === 0x7a &&
			header[3] === 0x58 &&
			header[4] === 0x5a &&
			header[5] === 0x00
		) {
			return "application/x-xz";
		}
	}
	if (len >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
		return "image/jpeg";
	}
	if (len >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") {
		return "image/webp";
	}
	if (len >= 5 && header.subarray(0, 5).toString("ascii") === "%PDF-") {
		return "application/pdf";
	}
	if (len >= 16 && header.subarray(0, 16).equals(Buffer.from("SQLite format 3\0", "ascii"))) {
		return "application/vnd.sqlite3";
	}
	if (len >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
		return "application/gzip";
	}
	if (len >= 3 && header[0] === 0x42 && header[1] === 0x5a && header[2] === 0x68) {
		return "application/x-bzip2";
	}
	if (len >= 262 && header.subarray(257, 262).toString("ascii") === "ustar") {
		return "application/x-tar";
	}
	if (len >= 2 && header[0] === 0x4d && header[1] === 0x5a) {
		return "application/vnd.microsoft.portable-executable";
	}
	return "application/octet-stream";
}

export interface BinarySniffResult {
	readonly mime: string;
	readonly reason: "contains NUL bytes" | "non-text binary data";
}

/**
 * Inspects a sample buffer (typically up to the first 8 KiB) for binary content:
 * any NUL byte (`0x00`), or >30% suspicious non-text control / invalid UTF-8 bytes
 * once at least 64 bytes are available.
 */
export function inspectBinarySample(sample: Buffer, header: Buffer = sample): BinarySniffResult | null {
	if (sample.byteLength === 0) return null;
	if (sample.includes(0x00)) {
		return { mime: detectBinaryMime(header), reason: "contains NUL bytes" };
	}
	const checkBuf = trimIncompleteUtf8Tail(sample);
	if (checkBuf.byteLength < MIN_RATIO_SNIFF_BYTES) return null;
	let nonTextBytes = 0;
	for (let i = 0; i < checkBuf.byteLength; ) {
		const b = checkBuf[i]!;
		if (b < 0x80) {
			if (
				(b < 0x20 && b !== 0x08 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d && b !== 0x1b) ||
				b === 0x7f
			) {
				nonTextBytes += 1;
			}
			i += 1;
			continue;
		}
		const seqLen = validUtf8MultibyteLength(checkBuf, i);
		if (seqLen > 0) {
			i += seqLen;
		} else {
			nonTextBytes += 1;
			i += 1;
		}
	}
	if (nonTextBytes / checkBuf.byteLength > BINARY_NON_TEXT_RATIO) {
		return { mime: detectBinaryMime(header), reason: "non-text binary data" };
	}
	return null;
}

/**
 * Conservative upper-bound estimate of the UTF-8 byte length that `chunk` will occupy
 * after UTF-8 decoding and `JSON.stringify(...)` escaping (without quotes).
 * Accounts for 6x `\u00XX` control-char escaping, 2x `\"`/`\\`/`\n` escaping,
 * and 3x `U+FFFD` replacement on invalid UTF-8 bytes.
 */
export function estimateJsonEscapedBytes(chunk: Buffer): number {
	let bytes = 0;
	const len = chunk.byteLength;
	for (let i = 0; i < len; ) {
		const b = chunk[i]!;
		if (b >= 0x20 && b <= 0x7f) {
			bytes += b === 0x22 || b === 0x5c ? 2 : 1;
			i += 1;
		} else if (b < 0x20) {
			bytes += b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d ? 2 : 6;
			i += 1;
		} else {
			const seqLen = validUtf8MultibyteLength(chunk, i);
			if (seqLen > 0) {
				bytes += seqLen;
				i += seqLen;
			} else {
				bytes += 3; // worst-case U+FFFD replacement in UTF-8
				i += 1;
			}
		}
	}
	return bytes;
}

/**
 * Computes the exact UTF-8 byte length of a JS string after `JSON.stringify` escaping
 * (excluding surrounding quotes) without allocating a serialized string.
 */
export function estimateStringJsonEscapedBytes(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7f) {
			bytes += code === 0x22 || code === 0x5c ? 2 : 1;
		} else if (code < 0x20) {
			bytes += code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
		} else if (code <= 0x7ff) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i += 1;
			} else {
				bytes += 6; // lone surrogate escaped as \uXXXX
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			bytes += 6; // lone surrogate escaped as \uXXXX
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

// Contained streaming file reader (`runRead`) with binary/image header inspection
// and bounded raw/JSON output budgeting.

import fs from "node:fs";
import {
	BINARY_SNIFF_BYTES,
	detectBinaryMime,
	estimateJsonEscapedBytes,
	inspectBinarySample,
	trimIncompleteUtf8Tail,
} from "../../sandbox/binary-sniff.ts";
import { openContainedRegularFile } from "../safe-file-open.ts";
import { verifyFileAccessPolicy } from "./access-policy.ts";
import {
	assertTargetReadable,
	expandTilde,
	resolveToolPath,
	type SharedToolResult,
	type SharedToolRuntimeContext,
} from "./path-scope.ts";

const MAX_READ_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_READ_JSON_BYTES = 8 * 1024 * 1024;
const READ_STREAM_CHUNK_BYTES = 64 * 1024;

function inspectBinaryImage(header: Buffer): { mime: string; width?: number; height?: number } | null {
	if (header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		return { mime: "image/png", ...(header.length >= 24 ? { width: header.readUInt32BE(16), height: header.readUInt32BE(20) } : {}) };
	}
	if (header.subarray(0, 6).toString("ascii") === "GIF87a" || header.subarray(0, 6).toString("ascii") === "GIF89a") {
		return { mime: "image/gif", ...(header.length >= 10 ? { width: header.readUInt16LE(6), height: header.readUInt16LE(8) } : {}) };
	}
	if (header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
		for (let offset = 2; offset + 9 < header.length;) {
			if (header[offset] !== 0xff) { offset += 1; continue; }
			const marker = header[offset + 1]!;
			if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) { offset += 2; continue; }
			const length = header.readUInt16BE(offset + 2);
			if (length < 2 || offset + 2 + length > header.length) break;
			if (marker >= 0xc0 && marker <= 0xc3 || marker >= 0xc5 && marker <= 0xc7 || marker >= 0xc9 && marker <= 0xcb || marker >= 0xcd && marker <= 0xcf) {
				return { mime: "image/jpeg", height: header.readUInt16BE(offset + 5), width: header.readUInt16BE(offset + 7) };
			}
			offset += 2 + length;
		}
		return { mime: "image/jpeg" };
	}
	if (header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") {
		let width: number | undefined, height: number | undefined;
		if (header.subarray(12, 16).toString("ascii") === "VP8X" && header.length >= 30) {
			width = 1 + header[24]! + (header[25]! << 8) + (header[26]! << 16);
			height = 1 + header[27]! + (header[28]! << 8) + (header[29]! << 16);
		}
		return { mime: "image/webp", ...(width !== undefined && height !== undefined ? { width, height } : {}) };
	}
	return null;
}

function slicePrefixWithinJsonBudget(buf: Buffer, maxJsonBytes: number): Buffer {
	if (maxJsonBytes <= 0 || buf.byteLength === 0) return buf.subarray(0, 0);
	let jsonBytes = 0;
	let end = 0;
	while (end < buf.byteLength) {
		const b = buf[end]!;
		let stepRaw = 1;
		let stepJson = 1;
		if (b >= 0x20 && b <= 0x7f) {
			stepJson = b === 0x22 || b === 0x5c ? 2 : 1;
		} else if (b < 0x20) {
			stepJson = b === 0x08 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d ? 2 : 6;
		} else if (b >= 0xc2 && b <= 0xdf && end + 1 < buf.byteLength && (buf[end + 1]! & 0xc0) === 0x80) {
			stepRaw = 2;
			stepJson = 2;
		} else if (
			b >= 0xe0 &&
			b <= 0xef &&
			end + 2 < buf.byteLength &&
			(buf[end + 1]! & 0xc0) === 0x80 &&
			(buf[end + 2]! & 0xc0) === 0x80 &&
			!(b === 0xe0 && buf[end + 1]! < 0xa0) &&
			!(b === 0xed && buf[end + 1]! >= 0xa0)
		) {
			stepRaw = 3;
			stepJson = 3;
		} else if (
			b >= 0xf0 &&
			b <= 0xf4 &&
			end + 3 < buf.byteLength &&
			(buf[end + 1]! & 0xc0) === 0x80 &&
			(buf[end + 2]! & 0xc0) === 0x80 &&
			(buf[end + 3]! & 0xc0) === 0x80 &&
			!(b === 0xf0 && buf[end + 1]! < 0x90) &&
			!(b === 0xf4 && buf[end + 1]! > 0x8f)
		) {
			stepRaw = 4;
			stepJson = 4;
		} else {
			stepJson = 3;
		}
		if (jsonBytes + stepJson > maxJsonBytes) break;
		jsonBytes += stepJson;
		end += stepRaw;
	}
	return buf.subarray(0, end);
}

export async function runRead(
	args: Record<string, unknown>,
	ctx: SharedToolRuntimeContext,
): Promise<SharedToolResult> {
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (!rawPath.trim()) {
		return { text: 'read: missing required "path" string', isError: true };
	}

	const target = resolveToolPath(ctx, expandTilde(rawPath));
	const preDenied = verifyFileAccessPolicy("read", target, rawPath, ctx);
	if (preDenied) return preDenied;

	try {
		const anchored = assertTargetReadable(ctx, target);
		const realTarget = fs.realpathSync(anchored.targetPath);
		const realDenied = verifyFileAccessPolicy("read", realTarget, rawPath, ctx, anchored.anchorRoot);
		if (realDenied) return realDenied;

		const openRes = await openContainedRegularFile({
			op: "read",
			rawPath,
			anchorRoot: anchored.anchorRoot,
			canonicalTarget: realTarget,
			openFlags: fs.constants.O_RDONLY,
			createMissingDirs: false,
			verifyCanonicalPolicy: (resolvedPath) =>
				verifyFileAccessPolicy("read", resolvedPath, rawPath, ctx, anchored.anchorRoot),
		});
		if (!openRes.ok) return openRes.denial;

		const startLine =
			typeof args.offset === "number" && Number.isFinite(args.offset) && args.offset >= 1
				? Math.floor(args.offset)
				: 1;
		const hasLimit =
			typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0;
		const endLineExclusive = hasLimit ? startLine + Math.floor(args.limit as number) : Number.POSITIVE_INFINITY;

		try {
			const fh = openRes.opened.fh;
			const fileSize = (await fh.stat()).size;
			const sniffLen = Math.min(fileSize, BINARY_SNIFF_BYTES);
			const sniffBuf = Buffer.allocUnsafe(sniffLen);
			let sniffRead = 0;
			while (sniffRead < sniffLen) {
				const { bytesRead } = await fh.read(sniffBuf, sniffRead, sniffLen - sniffRead, sniffRead);
				if (bytesRead === 0) break;
				sniffRead += bytesRead;
			}
			const sample = sniffBuf.subarray(0, sniffRead);

			const image = inspectBinaryImage(sample);
			if (image) {
				const dimensions =
					image.width !== undefined && image.height !== undefined
						? `, ${image.width}x${image.height}`
						: "";
				return { text: `[Binary image: ${image.mime}, ${fileSize} bytes${dimensions}]`, isError: false };
			}

			const binary = inspectBinarySample(sample);
			if (binary) {
				return {
					text: `[Binary file: ${binary.mime}, ${fileSize} bytes (${binary.reason})] — cannot read binary file as UTF-8 text`,
					isError: true,
				};
			}

			if (sniffRead === 0) {
				return { text: "", isError: false };
			}

			const outChunks: Buffer[] = [];
			let outBytes = 0;
			let outJsonBytes = 0;
			let currentLine = 1;
			let lastEmittedLine = startLine - 1;
			let done = false;
			let truncated = false;

			const appendSlice = (slice: Buffer): boolean => {
				if (slice.byteLength === 0) return true;
				const remainingRaw = MAX_READ_TEXT_BYTES - outBytes;
				const remainingJson = MAX_READ_JSON_BYTES - outJsonBytes;
				if (remainingRaw <= 0 || remainingJson <= 0) {
					truncated = true;
					return false;
				}
				const rawBounded = slice.byteLength <= remainingRaw ? slice : slice.subarray(0, remainingRaw);
				const candJson = estimateJsonEscapedBytes(rawBounded);
				if (candJson <= remainingJson) {
					outChunks.push(Buffer.from(rawBounded));
					outBytes += rawBounded.byteLength;
					outJsonBytes += candJson;
					if (rawBounded.byteLength < slice.byteLength) {
						truncated = true;
						return false;
					}
					return true;
				}
				const jsonBounded = slicePrefixWithinJsonBudget(rawBounded, remainingJson);
				if (jsonBounded.byteLength > 0) {
					outChunks.push(Buffer.from(jsonBounded));
					outBytes += jsonBounded.byteLength;
					outJsonBytes += estimateJsonEscapedBytes(jsonBounded);
				}
				truncated = true;
				return false;
			};

			const processChunk = (chunk: Buffer): void => {
				let pos = 0;
				while (pos < chunk.byteLength && !done && !truncated) {
					const nl = chunk.indexOf(0x0a, pos);
					if (currentLine < startLine) {
						if (nl === -1) return;
						currentLine += 1;
						pos = nl + 1;
						continue;
					}
					lastEmittedLine = currentLine;
					if (nl === -1) {
						appendSlice(chunk.subarray(pos));
						return;
					}
					const includeNewline = currentLine + 1 < endLineExclusive;
					const sliceEnd = includeNewline ? nl + 1 : nl;
					if (!appendSlice(chunk.subarray(pos, sliceEnd))) return;
					currentLine += 1;
					pos = nl + 1;
					if (currentLine >= endLineExclusive) {
						done = true;
						return;
					}
				}
			};

			processChunk(sample);

			if (!done && !truncated && sniffRead < fileSize) {
				const chunkBuf = Buffer.allocUnsafe(READ_STREAM_CHUNK_BYTES);
				let filePos = sniffRead;
				while (!done && !truncated) {
					const { bytesRead } = await fh.read(chunkBuf, 0, READ_STREAM_CHUNK_BYTES, filePos);
					if (bytesRead === 0) break;
					filePos += bytesRead;
					const chunk = chunkBuf.subarray(0, bytesRead);
					if (chunk.includes(0x00)) {
						return {
							text: `[Binary file: ${detectBinaryMime(sample)}, ${fileSize} bytes (contains NUL bytes)] — cannot read binary file as UTF-8 text`,
							isError: true,
						};
					}
					processChunk(chunk);
				}
			}

			const combined = outChunks.length > 0 ? Buffer.concat(outChunks, outBytes) : Buffer.alloc(0);
			const text = (truncated ? trimIncompleteUtf8Tail(combined) : combined).toString("utf8");
			if (truncated) {
				const endLineShown = Math.max(startLine, lastEmittedLine);
				return {
					text: `${text}\n...[truncated: output capped at ${outBytes} bytes of ${fileSize}-byte file (lines ${startLine}-${endLineShown}); pass offset/limit to read further]...`,
					isError: false,
				};
			}
			return { text, isError: false };
		} finally {
			await openRes.opened.close();
		}
	} catch (err) {
		return {
			text: `read failed for "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}
}

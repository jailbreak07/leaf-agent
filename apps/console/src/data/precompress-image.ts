import { isNativeImageFile, type LocalImageDimensions } from "@/core/state/local-blob-cache.ts";
import { raceWithAbort } from "@/core/state/utils.ts";

const PRECOMPRESS_MAX_EDGE = 2048;
const PRECOMPRESS_MIN_EDGE = 256;
const MAX_ENCODE_PASSES = 3;
const ENCODE_QUALITIES = [0.86, 0.72, 0.62] as const;

async function hasAnimatedContainer(file: File): Promise<boolean> {
	if (/^image\/(gif|apng)(;|$)/i.test(file.type) || /\.(gif|apng)$/i.test(file.name)) return true;
	try {
		// Check container headers even when clipboard MIME and filename disagree.
		const bytes = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
		const view = new DataView(bytes.buffer);
		if (bytes.length < 20) return false;
		if (view.getUint32(0) === 0x47494638) return true; // GIF8
		if (view.getUint32(12) === 0x56503858) return Boolean(bytes[20]! & 0x02); // VP8X
		if (view.getUint32(0) === 0x89504e47) {
			for (let i = 8; i + 8 <= bytes.length; i += view.getUint32(i) + 12) {
				const chunk = view.getUint32(i + 4);
				if (chunk === 0x6163544c) return true; // acTL
				if (chunk === 0x49444154) break; // IDAT
			}
		}
	} catch { /* Browser lacks Blob.arrayBuffer. */ }
	return false;
}

interface EncodeSurface {
	draw: (w: number, h: number) => void;
	toBlob: (mime: string, quality: number, signal: AbortSignal) => Promise<Blob | null>;
	dispose: () => void;
}
function createEncodeSurface(image: ImageBitmap | HTMLImageElement): EncodeSurface | null {
	if (typeof OffscreenCanvas === "function") {
		try {
			const offscreen = new OffscreenCanvas(1, 1);
			const ctx = offscreen.getContext("2d");
			if (ctx && typeof offscreen.convertToBlob === "function") {
				return {
					draw(w, h) {
						offscreen.width = w; offscreen.height = h;
						ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
						ctx.drawImage(image, 0, 0, w, h);
					},
					toBlob: (type, quality, signal) => raceWithAbort(offscreen.convertToBlob({ type, quality }), signal),
					dispose: () => { offscreen.width = offscreen.height = 0; },
				};
			}
		} catch { /* Fall back to DOM canvas when OffscreenCanvas 2D is unavailable. */ }
	}
	if (typeof document === "undefined") return null;
	const canvas = document.createElement("canvas");
	const ctx = canvas.getContext("2d");
	if (!ctx || !canvas.toBlob) return null;
	return {
		draw(w, h) {
			canvas.width = w; canvas.height = h;
			ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = "high";
			ctx.drawImage(image, 0, 0, w, h);
		},
		toBlob: (mime, quality, signal) => raceWithAbort(new Promise<Blob | null>(resolve => canvas.toBlob(resolve, mime, quality)), signal),
		dispose: () => { canvas.width = canvas.height = 0; },
	};
}

interface PrecompressedImage { file: File; dimensions?: LocalImageDimensions; }

async function encodeComposerImage(file: File, image: ImageBitmap | HTMLImageElement, signal: AbortSignal, maxBytes: number): Promise<PrecompressedImage> {
	const width = "naturalWidth" in image ? image.naturalWidth : image.width;
	const height = "naturalHeight" in image ? image.naturalHeight : image.height;
	const edge = Math.max(width, height);
	if (!width || !height) return { file };
	const naturalDims: LocalImageDimensions = { width, height };
	if (isNativeImageFile(file) && edge <= PRECOMPRESS_MAX_EDGE && file.size <= maxBytes) return { file, dimensions: naturalDims };
	const surface = createEncodeSurface(image);
	if (!surface) return { file, dimensions: naturalDims };
	let mime = "image/webp", target = Math.min(edge, PRECOMPRESS_MAX_EDGE);
	try {
		for (let pass = 0; pass < MAX_ENCODE_PASSES; pass++) {
			if (signal.aborted) return { file, dimensions: naturalDims };
			const drawW = Math.max(1, Math.round(width * target / edge));
			const drawH = Math.max(1, Math.round(height * target / edge));
			surface.draw(drawW, drawH);
			const quality = ENCODE_QUALITIES[pass] ?? 0.62;
			const blob = await surface.toBlob(mime, quality, signal);
			// Safari may silently return PNG for unsupported WebP. Keep alpha.
			if (!blob || !blob.size || !/^image\/(webp|jpeg|png)$/.test(blob.type)) return { file, dimensions: naturalDims };
			if (blob.size <= maxBytes) {
				const base = file.name.replace(/\.[^.]+$/, "") || "image";
				return {
					file: new File([blob], `${base}.${blob.type.slice(6)}`, { type: blob.type, lastModified: file.lastModified }),
					dimensions: { width: drawW, height: drawH },
				};
			}
			if (blob.type === "image/png") mime = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
			if (target <= PRECOMPRESS_MIN_EDGE) break;
			// Direct byte-ratio area estimation: compressed bytes scale roughly linearly with pixel area.
			const areaScale = Math.sqrt((maxBytes * 0.85) / blob.size);
			const nextTarget = Math.max(PRECOMPRESS_MIN_EDGE, Math.floor(target * Math.min(0.85, Math.max(0.25, areaScale))));
			target = nextTarget < target ? nextTarget : Math.max(PRECOMPRESS_MIN_EDGE, Math.floor(target * 0.75));
		}
		return { file, dimensions: naturalDims };
	} finally { surface.dispose(); }
}

export async function maybePrecompressComposerImage(file: File, signal: AbortSignal, maxBytes: number): Promise<PrecompressedImage> {
	if (file.size <= 25 * 1024 * 1024 && await hasAnimatedContainer(file)) return { file };
	if (typeof createImageBitmap === "function") {
		try {
			const decoded = createImageBitmap(file);
			const bitmap = await raceWithAbort(decoded, signal, () => { void decoded.then(b => b.close(), () => {}); });
			try { return await encodeComposerImage(file, bitmap, signal, maxBytes); }
			finally { bitmap.close(); }
		} catch { /* Try the browser's image decoder before sending original bytes. */ }
	}
	if (signal.aborted || typeof URL.createObjectURL !== "function") return { file };
	const image = new Image(), url = URL.createObjectURL(file);
	try {
		const loaded = new Promise<void>((resolve, reject) => {
			image.onload = () => resolve();
			image.onerror = reject;
			image.src = url;
		});
		await raceWithAbort(loaded, signal);
		return await encodeComposerImage(file, image, signal, maxBytes);
	} finally {
		image.onload = image.onerror = null;
		image.removeAttribute("src");
		URL.revokeObjectURL(url);
	}
}

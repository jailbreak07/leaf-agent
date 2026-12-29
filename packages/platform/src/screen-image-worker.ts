import { parentPort, Worker, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import type { PhotonImage } from '@silvia-odwyer/photon-node';
import type { ScreenImageProfile } from './screen-image.ts';

export type RenderedImage = { data: string; mimeType: string };

// Keep expensive decode/encode off the runner event loop and release WASM
// memory after each miss. import.meta.url works in both source and dist.
export async function resizeInWorker(
  bytes: Buffer, mimeType: string, maxEdge: number, maxBytes: number, profile: ScreenImageProfile | 'normalize',
): Promise<RenderedImage | null> {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { kind: 'screen-image', bytes, mimeType, maxEdge, maxBytes, profile }, execArgv: [],
  });
  // A stalled decoder must not hold an upload or a render slot indefinitely.
  const watchdog = setTimeout(() => void worker.terminate(), 15_000);
  try {
    return await new Promise<RenderedImage | null>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`Image worker exited with ${code}`)));
    });
  } finally {
    clearTimeout(watchdog);
    await worker.terminate();
  }
}

// Load the same scalar encoder from disk on every OS. No PATH lookup, network
// fetch or architecture-dependent SIMD dispatch during history replay.
async function webpEncoder() {
  const { default: createModule } = await import('@jsquash/webp/codec/enc/webp_enc.js');
  const { defaultOptions } = await import('@jsquash/webp/meta.js');
  const wasmBinary = readFileSync(new URL(import.meta.resolve('@jsquash/webp/codec/enc/webp_enc.wasm')));
  const codec = await createModule({ wasmBinary });
  return (image: PhotonImage, quality: number) => codec.encode(
    image.get_raw_pixels(), image.get_width(), image.get_height(), { ...defaultOptions, quality, use_sharp_yuv: 1 },
  );
}

// Load the codec from the installed package. One isolated worker owns the
// pixel cache, handles at most one frame and never spills to a temporary file.
async function normalize() {
  const { ImageMagick, initializeImageMagick, MagickFormat, MagickImageInfo, MagickReadSettings, ResourceLimits } =
    await import('@imagemagick/magick-wasm');
  await initializeImageMagick(readFileSync(new URL(import.meta.resolve('@imagemagick/magick-wasm/magick.wasm'))));
  ResourceLimits.disk = 0n;
  ResourceLimits.memory = 384n * 1024n * 1024n;
  ResourceLimits.width = ResourceLimits.height = 32768n;
  const { bytes, mimeType: format, maxEdge, maxBytes } = workerData;
  const settings = new MagickReadSettings({ format, frameIndex: 0, frameCount: 1 });
  try {
    const info = new MagickImageInfo();
    info.read(bytes, settings);
    if (!info.width || !info.height || info.width * info.height > 50_000_000) return null;
    return ImageMagick.read(bytes, settings, image => {
      image.autoOrient();
      image.strip();
      for (let edge = maxEdge; edge >= 256; edge = Math.floor(edge * 0.75)) {
        if (Math.max(image.width, image.height) > edge) image.resize(edge, edge);
        for (const quality of [88, 72]) {
          image.quality = quality;
          const result = image.write(MagickFormat.WebP, data =>
            data.length && data.length <= maxBytes ? encode(data, 'image/webp') : null);
          if (result) return result;
        }
      }
      return null;
    });
  } catch { return null; }
}

async function render() {
  const { bytes, mimeType, maxEdge, maxBytes, profile } = workerData;
  const photon = await import('@silvia-odwyer/photon-node');
  const webp = profile === 'screen-v2' ? await webpEncoder().catch(() => null) : null;
  const image = photon.PhotonImage.new_from_byteslice(bytes);
  try {
    const width = image.get_width();
    const height = image.get_height();
    let scale = Math.min(1, maxEdge / Math.max(width, height));
    // Always sample from the original. Do not expose hidden RGB channels
    // by dropping transparency.
    for (let attempt = 0; attempt < 7; attempt++, scale *= 0.8) {
      const frame = photon.resize(
        image, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)),
        photon.SamplingFilter.Lanczos3,
      );
      try {
        if (webp) {
          // Use the first full-size result that fits. Never shrink further just
          // to beat an already efficient source. WebP keeps the alpha channel.
          const encoded = webp(frame, 86);
          if (encoded && encoded.length <= maxBytes) return encode(encoded, 'image/webp');
          if (bytes.length <= maxBytes) return null;
          if (encoded) continue;
        }
        // Pinned v1 history and fallback if the WebP codec isn't installed.
        const png = mimeType === 'image/png' ? frame.get_bytes() : null;
        if (png) {
          if (png.length <= Math.min(maxBytes, bytes.length)) return encode(png, mimeType);
          if (hasTransparency(frame)) {
            if (png.length <= maxBytes) return encode(png, mimeType);
            continue;
          }
        }
        for (const quality of [90, 78]) {
          const jpg = frame.get_bytes_jpeg(quality);
          if (png && png.length <= maxBytes && png.length <= jpg.length) return encode(png, mimeType);
          if (jpg.length <= maxBytes) return encode(jpg, 'image/jpeg');
        }
      } finally {
        frame.free();
      }
    }
    return null;
  } finally {
    image.free();
  }
}

function encode(bytes: Uint8Array, mimeType: string): RenderedImage {
  return { data: Buffer.from(bytes).toString('base64'), mimeType };
}

function hasTransparency(image: PhotonImage): boolean {
  const pixels = image.get_raw_pixels();
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] < 255) return true;
  return false;
}

if (parentPort && workerData?.kind === 'screen-image') {
  if (workerData.profile === 'normalize') {
    normalize().then(result => parentPort!.postMessage(result));
  } else render().then(result => {
    const marginal = workerData.profile === 'screen-v2' && result &&
      Buffer.byteLength(result.data, 'base64') > workerData.bytes.length * 0.9;
    parentPort!.postMessage(marginal ? null : result);
  }, () => parentPort!.postMessage(null));
}

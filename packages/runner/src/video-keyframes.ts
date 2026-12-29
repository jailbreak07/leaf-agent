import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_FRAME_COUNT = 4;
const EXTRACTION_TIMEOUT_MS = 7_000;
const PROBE_TIMEOUT_MS = 2_000;
const MIN_TIMED_DURATION_SEC = 0.25;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function manifestPath(uploadsDir: string, safeId: string): string {
  return path.join(uploadsDir, '.video-frames', `${safeId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

function isReadableRegularFileSync(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size > 0;
  } catch {
    return false;
  }
}

export function readVideoFrameManifest(uploadsDir: string, safeId: string): string[] {
  try {
    if (!SAFE_ID_RE.test(safeId)) return [];
    const parsed = JSON.parse(fs.readFileSync(manifestPath(uploadsDir, safeId), 'utf8')) as { imageUrls?: unknown };
    if (!Array.isArray(parsed.imageUrls)) return [];
    const urls = parsed.imageUrls
      .filter((url): url is string => typeof url === 'string' && /^\/api\/images\/[a-f0-9]{64}$/.test(url))
      .slice(0, MAX_FRAME_COUNT);
    if (!urls.length) return [];
    const imagesDir = path.join(uploadsDir, 'images');
    for (const url of urls) {
      const hash = url.slice('/api/images/'.length);
      if (
        !isReadableRegularFileSync(path.join(imagesDir, `${hash}.png`)) ||
        !isReadableRegularFileSync(path.join(imagesDir, `${hash}.meta.json`))
      ) {
        return [];
      }
    }
    return urls;
  } catch { return []; }
}

async function probeVideoDurationSec(videoPath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      videoPath,
    ], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4096 });
    const parsed = Number.parseFloat(stdout.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function writeFileAtomically(targetPath: string, data: Buffer | string, writeOnce: boolean): Promise<void> {
  try {
    const existing = await fsp.lstat(targetPath);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error('Refusing to overwrite non-regular target');
    }
    if (writeOnce && existing.nlink === 1 && existing.size > 0) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fsp.open(tmpPath, flags, 0o600);
  let committed = false;
  try {
    try {
      await handle.writeFile(data);
      await handle.chmod(0o600);
    } finally {
      await handle.close();
    }
    if (writeOnce) {
      try {
        const existing = await fsp.lstat(targetPath);
        if (existing.isFile() && !existing.isSymbolicLink() && existing.nlink === 1 && existing.size > 0) {
          return;
        }
      } catch { /* ENOENT -> rename into place */ }
    }
    await fsp.rename(tmpPath, targetPath);
    committed = true;
  } finally {
    if (!committed) await fsp.unlink(tmpPath).catch(() => {});
  }
}

async function runFfmpegExtract(videoPath: string, filter: string, output: string): Promise<string[]> {
  await execFileAsync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath,
    '-vf', filter, '-fps_mode', 'vfr', '-frames:v', String(MAX_FRAME_COUNT), output,
  ], { timeout: EXTRACTION_TIMEOUT_MS, maxBuffer: 8192 });
  const tempDir = path.dirname(output);
  return (await fsp.readdir(tempDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /^frame-\d{2}\.png$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export async function extractVideoKeyframes(videoPath: string, uploadsDir: string, safeId: string): Promise<string[]> {
  if (!SAFE_ID_RE.test(safeId)) return [];
  const cached = readVideoFrameManifest(uploadsDir, safeId);
  if (cached.length) return cached;
  const tempDir = await fsp.mkdtemp(path.join(uploadsDir, '.video-frames-tmp-')).catch(() => null);
  if (!tempDir) return [];
  try {
    const imagesDir = path.join(uploadsDir, 'images');
    await fsp.mkdir(imagesDir, { recursive: true, mode: 0o700 });
    const output = path.join(tempDir, 'frame-%02d.png');
    const durationSec = await probeVideoDurationSec(videoPath);
    const timedFilter = durationSec !== null && durationSec >= MIN_TIMED_DURATION_SEC
      ? `fps=${MAX_FRAME_COUNT}/${durationSec.toFixed(3)},scale='min(1280,iw)':-2`
      : null;
    let entryNames = timedFilter
      ? await runFfmpegExtract(videoPath, timedFilter, output).catch(() => [] as string[])
      : [];
    if (!entryNames.length) {
      entryNames = await runFfmpegExtract(videoPath, "thumbnail,scale='min(1280,iw)':-2", output);
    }
    const imageUrls: string[] = [];
    const seenHashes = new Set<string>();
    const createdAt = Date.now();
    for (const entryName of entryNames.slice(0, MAX_FRAME_COUNT)) {
      const bytes = await fsp.readFile(path.join(tempDir, entryName));
      if (!bytes.length) continue;
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      const imagePath = path.join(imagesDir, `${hash}.png`);
      const metaPath = path.join(imagesDir, `${hash}.meta.json`);
      const metaJson = JSON.stringify({
        id: hash,
        name: `${hash}.png`,
        mime: 'image/png',
        ext: '.png',
        size: bytes.length,
        createdAt,
        source: 'video-keyframe',
        sourceVideoId: safeId,
      });
      await writeFileAtomically(imagePath, bytes, true);
      await writeFileAtomically(metaPath, metaJson, true);
      imageUrls.push(`/api/images/${hash}`);
    }
    if (!imageUrls.length) return [];
    await fsp.mkdir(path.join(uploadsDir, '.video-frames'), { recursive: true, mode: 0o700 });
    await writeFileAtomically(manifestPath(uploadsDir, safeId), JSON.stringify({ imageUrls }), false);
    return imageUrls;
  } catch {
    return [];
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

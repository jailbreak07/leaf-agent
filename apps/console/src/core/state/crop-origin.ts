import { detectAccidentalSecret } from "../security/secret-detect.ts";
import { BoundedMap } from "./bounded-map.ts";
import { RETRY_PREFIX, onWorkspaceDraftsReset, type DraftAttachment } from "./draft-attachments.ts";
import { readStorage, writeStorage } from "./drafts.ts";
import { createLocalBlobUrl, evictLocalBlob, isNativeImageFile, registerLocalBlob, revokeLocalBlobUrl } from "./local-blob-cache.ts";
import { pickString } from "./utils.ts";

/** Non-destructive image crop lineage store (Layer 0, pure TS). */
export interface CropRect { x: number; y: number; w: number; h: number; }
export interface CropOriginRecord { originalUrl: string; originalName: string; originalMime?: string; originalSize?: number; cropRect?: CropRect; }
type CropResultTag = { mode: "replace" | "copy"; cropRect: CropRect } | { mode: "restore"; origin: CropOriginRecord };

const CROP_ORIGIN_KEY = `${RETRY_PREFIX}crop-origin`, MAX_ORIGINS = 32, MAX_SOURCE_FILES = 16, MAX_SOURCE_FILE_BYTES = 32 * 1024 * 1024, API_IMAGE_PATH_RE = /\/api\/images\/[^/\s?#]+$/;
const origins = new BoundedMap<string, CropOriginRecord>(MAX_ORIGINS), blobToCanonical = new BoundedMap<string, string>(MAX_ORIGINS * 2);
const managedUrls = new BoundedMap<string, true>(MAX_ORIGINS * 2), resultTags = new WeakMap<File, CropResultTag>();
let totalSourceFileBytes = 0;
interface CropSource { file: File; thumbnail?: string; }
function disposeSource(source: CropSource) {
	totalSourceFileBytes -= source.file.size;
	revokeLocalBlobUrl(source.thumbnail);
}
const sourceFiles = new BoundedMap<string, CropSource>(MAX_SOURCE_FILES, disposeSource);
let storageSynced = false, memoryOnly = false, resetBound = false;

function storeSourceFile(key: string, file: File, thumbnail?: string): void {
	const size = Math.max(0, file.size || 0);
	const prev = sourceFiles.get(key);
	if (prev?.file === file && !thumbnail) { sourceFiles.set(key, prev); return; }
	if (prev) deleteSourceFile(key);
	if (size > MAX_SOURCE_FILE_BYTES) return;
	sourceFiles.set(key, { file, thumbnail });
	totalSourceFileBytes += size;
	while (totalSourceFileBytes > MAX_SOURCE_FILE_BYTES && sourceFiles.size > 1) {
		deleteSourceFile(sourceFiles.keys().next().value!);
	}
}
function deleteSourceFile(key: string): void {
	const prev = sourceFiles.get(key);
	if (prev) { disposeSource(prev); sourceFiles.delete(key); }
}

function clearMemory(): void { sourceFiles.forEach(disposeSource); origins.clear(); blobToCanonical.clear(); managedUrls.clear(); sourceFiles.clear(); totalSourceFileBytes = 0; storageSynced = false; memoryOnly = false; }
function ensureResetListener(): void { if (resetBound) return; resetBound = true; onWorkspaceDraftsReset(() => { clearMemory(); writeStorage(CROP_ORIGIN_KEY, ""); }); }

function sanitizeRect(raw: unknown): CropRect | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>, x = Number(r.x), y = Number(r.y), w = Number(r.w), h = Number(r.h);
	if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w < 0.02 || h < 0.02 || x > 1 || y > 1 || x + w > 1.001 || y + h > 1.001) return undefined;
	return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)), w: Math.min(1 - x, w), h: Math.min(1 - y, h) };
}

function canonicalImagePath(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const aliased = blobToCanonical.get(trimmed);
	if (aliased) return aliased;
	if (trimmed.startsWith("blob:") || trimmed.startsWith("data:")) return trimmed;
	const noHash = trimmed.split(/[?#]/, 1)[0] ?? trimmed, direct = API_IMAGE_PATH_RE.exec(noHash);
	if (direct) return direct[0];
	try { const m = API_IMAGE_PATH_RE.exec(new URL(trimmed, "http://leaf.invalid").pathname); if (m) return m[0]; } catch { /* ignore */ }
	return noHash;
}

function sanitizeOrigin(raw: unknown): CropOriginRecord | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>, originalUrl = canonicalImagePath(pickString(r.originalUrl) ?? ""), originalName = pickString(r.originalName);
	if (!originalUrl || !API_IMAGE_PATH_RE.test(originalUrl) || !originalName || detectAccidentalSecret(originalName)) return null;
	const originalMime = pickString(r.originalMime), cropRect = sanitizeRect(r.cropRect);
	const originalSize = typeof r.originalSize === "number" && Number.isFinite(r.originalSize) && r.originalSize >= 0 ? r.originalSize : undefined;
	return { originalUrl, originalName, ...(originalMime ? { originalMime } : {}), ...(originalSize !== undefined ? { originalSize } : {}), ...(cropRect ? { cropRect } : {}) };
}

function readStoredOrigins(): Map<string, CropOriginRecord> {
	const out = new Map<string, CropOriginRecord>(), raw = readStorage(CROP_ORIGIN_KEY);
	if (!raw) return out;
	if (detectAccidentalSecret(raw)) { writeStorage(CROP_ORIGIN_KEY, ""); return out; }
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { writeStorage(CROP_ORIGIN_KEY, ""); return out; }
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			const key = canonicalImagePath(k), clean = sanitizeOrigin(v);
			if (key && API_IMAGE_PATH_RE.test(key) && clean && clean.originalUrl !== key) out.set(key, clean);
		}
	} catch { writeStorage(CROP_ORIGIN_KEY, ""); }
	return out;
}

function persistOrigins(): void {
	const payload: Record<string, CropOriginRecord> = {};
	let count = 0;
	for (const [key, rec] of origins) {
		if (!API_IMAGE_PATH_RE.test(key) || !API_IMAGE_PATH_RE.test(rec.originalUrl) || rec.originalUrl === key || detectAccidentalSecret(rec.originalName)) continue;
		payload[key] = rec; count += 1;
	}
	if (count === 0) { memoryOnly = !writeStorage(CROP_ORIGIN_KEY, ""); storageSynced = false; return; }
	const raw = JSON.stringify(payload);
	if (detectAccidentalSecret(raw)) { writeStorage(CROP_ORIGIN_KEY, ""); memoryOnly = true; return; }
	const ok = writeStorage(CROP_ORIGIN_KEY, raw);
	memoryOnly = !ok; storageSynced = ok;
}

function syncIfCleared(): void { if (storageSynced && !memoryOnly && readStorage(CROP_ORIGIN_KEY) === null) clearMemory(); }
function hydrateStored(): void {
	if (storageSynced || memoryOnly) return;
	const stored = readStoredOrigins();
	for (const [k, v] of stored) if (!origins.has(k)) origins.set(k, v);
	if (stored.size > 0) storageSynced = true;
}

export function registerManagedCropUrl(url: string, localBlobUrl?: string | null): void {
	ensureResetListener(); syncIfCleared();
	const key = canonicalImagePath(url);
	if (key) managedUrls.set(key, true);
	if (localBlobUrl) { managedUrls.set(localBlobUrl, true); if (key) blobToCanonical.set(localBlobUrl, key); }
}

export function registerCropSource(url: string, opts?: { localBlobUrl?: string | null; file?: File; thumbnail?: string }): void {
	registerManagedCropUrl(url, opts?.localBlobUrl);
	const key = canonicalImagePath(url);
	if (key && opts?.file && isNativeImageFile(opts.file)) storeSourceFile(key, opts.file, opts.thumbnail);
}

/** Keep the original thumbnail for the draft while the lightbox uses only
 * the exact upload. Return whether the store took ownership of the URL. */
export function cacheComposerImage(url: string, file: File, thumbnail: string | null, preview?: File, origin?: CropOriginRecord): boolean {
	const localBlobUrl = preview && preview === file && thumbnail ? thumbnail : preview ? createLocalBlobUrl(preview) : null;
	if (localBlobUrl) registerLocalBlob(url, localBlobUrl, undefined, preview?.size);
	if (origin && origin.originalUrl !== url) recordCropOrigin(url, origin, { localBlobUrl });
	else registerCropSource(url, { localBlobUrl, file, thumbnail: thumbnail && thumbnail !== localBlobUrl ? thumbnail : undefined });
	return localBlobUrl === thumbnail || cropThumbnail(url) === thumbnail;
}

export function releaseComposerImages(removed: readonly DraftAttachment[], remaining: readonly DraftAttachment[]) {
	const used = new Set(remaining.flatMap(a => [a.url, lookupCropOrigin(a.url)?.originalUrl]));
	for (const { url } of removed) {
		const original = lookupCropOrigin(url)?.originalUrl;
		if (!used.has(url)) { evictLocalBlob(url); clearCropOrigin(url); }
		if (original && original !== url && !used.has(original)) { evictLocalBlob(original); clearCropOrigin(original); }
	}
}

export function isManagedCropSource(src: string): boolean {
	ensureResetListener(); syncIfCleared();
	const trimmed = src.trim();
	if (!trimmed) return false;
	if (managedUrls.has(trimmed)) return true;
	const key = canonicalImagePath(trimmed);
	return Boolean((key && managedUrls.has(key)) || lookupCropOrigin(trimmed));
}

export function recordCropOrigin(croppedUrl: string, origin: CropOriginRecord, opts?: { localBlobUrl?: string | null; originalFile?: File }): void {
	ensureResetListener(); syncIfCleared(); hydrateStored();
	const key = canonicalImagePath(croppedUrl), origKey = canonicalImagePath(origin.originalUrl);
	if (!key || !origKey || key === origKey) return;
	const rect = sanitizeRect(origin.cropRect);
	const clean: CropOriginRecord = { originalUrl: origKey, originalName: origin.originalName, ...(origin.originalMime ? { originalMime: origin.originalMime } : {}), ...(origin.originalSize !== undefined ? { originalSize: origin.originalSize } : {}), ...(rect ? { cropRect: rect } : {}) };
	origins.set(key, clean); managedUrls.set(key, true); managedUrls.set(origKey, true);
	if (opts?.localBlobUrl) { blobToCanonical.set(opts.localBlobUrl, key); managedUrls.set(opts.localBlobUrl, true); }
	if (opts?.originalFile) storeSourceFile(origKey, opts.originalFile);
	persistOrigins();
}

export function lookupCropOrigin(src: string): CropOriginRecord | null {
	ensureResetListener(); syncIfCleared();
	const key = canonicalImagePath(src);
	if (!key) return null;
	const inMem = origins.get(key);
	if (inMem) return inMem;
	if (!API_IMAGE_PATH_RE.test(key)) return null;
	const hit = readStoredOrigins().get(key) ?? null;
	if (hit) { origins.set(key, hit); managedUrls.set(key, true); managedUrls.set(hit.originalUrl, true); storageSynced = true; }
	return hit;
}

export function lookupCropSourceFile(url: string): File | undefined { syncIfCleared(); const key = canonicalImagePath(url); return key ? sourceFiles.get(key)?.file : undefined; }
// Only the composer uses this original. A lightbox still shows exactly what was posted.
export function cropThumbnail(url: string): string | undefined {
	return sourceFiles.get(canonicalImagePath(url))?.thumbnail;
}
export function clearCropOrigin(url: string): void {
	syncIfCleared();
	const key = canonicalImagePath(url);
	if (!key) return;
	origins.delete(key);
	deleteSourceFile(key);
	managedUrls.delete(key);
	for (const [blob, target] of [...blobToCanonical]) if (target === key) { blobToCanonical.delete(blob); managedUrls.delete(blob); }
	const stored = readStoredOrigins();
	if (stored.delete(key)) for (const [k, v] of stored) if (!origins.has(k)) origins.set(k, v);
	persistOrigins();
}
export function tagCropResult(file: File, tag: CropResultTag): void { resultTags.set(file, tag); }
export function readCropResultTag(file: File): CropResultTag | undefined { return resultTags.get(file); }

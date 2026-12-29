/** Reuse local blob URLs and natural dimensions for uploaded/loaded images to avoid refetches and layout jumps. */
import { BoundedMap } from "./bounded-map.ts";

export interface LocalImageDimensions { width: number; height: number; }
interface LocalBlobEntry { url: string; bytes: number; }
const MAX_LOCAL_BLOB_ENTRIES = 64, MAX_LOCAL_BLOB_BYTES = 48 * 1024 * 1024;
let totalLocalBlobBytes = 0;
const localBlobMap = new BoundedMap<string, LocalBlobEntry>(MAX_LOCAL_BLOB_ENTRIES, (entry) => {
	totalLocalBlobBytes = Math.max(0, totalLocalBlobBytes - entry.bytes);
	revokeLocalBlobUrl(entry.url);
});
const localDimsMap = new BoundedMap<string, LocalImageDimensions>(128);

const normalizeDims = (dims: LocalImageDimensions | null | undefined): LocalImageDimensions | null => {
	if (!dims || !Number.isFinite(dims.width) || !Number.isFinite(dims.height)) return null;
	const width = Math.round(dims.width), height = Math.round(dims.height);
	return width > 0 && height > 0 ? { width, height } : null;
};

// Other raster formats may be decodable only by Gateway. Use the converted
// URL for those previews and edits instead of shadowing it with the original.
export const isNativeImageFile = (file: File): boolean => /^image\/(?:jpeg|png|gif|webp)(?:;|$)/i.test(file.type);
export function createLocalBlobUrl(file: File): string | null {
	if (!isNativeImageFile(file)) return null;
	try { return URL.createObjectURL(file); } catch { return null; }
}
export function revokeLocalBlobUrl(blobUrl: string | null | undefined): void { if (blobUrl?.startsWith("blob:")) try { URL.revokeObjectURL(blobUrl); } catch { /* detached/test env */ } }
export function registerLocalImageDimensions(serverUrl: string, dims: LocalImageDimensions | null | undefined): void {
	const clean = normalizeDims(dims);
	if (serverUrl && clean) localDimsMap.set(serverUrl, clean);
}
export function resolveLocalImageDimensions(url: string): LocalImageDimensions | null {
	if (!url) return null;
	const direct = localDimsMap.get(url);
	if (direct) return direct;
	try {
		const path = new URL(url, "http://leaf.invalid").pathname;
		return path !== url ? (localDimsMap.get(path) ?? null) : null;
	} catch { return null; }
}
export function registerLocalBlob(serverUrl: string, blobUrl: string, dims?: LocalImageDimensions | null, sizeBytes?: number): void {
	if (!serverUrl || !blobUrl) return;
	const existing = localBlobMap.get(serverUrl);
	if (existing) {
		totalLocalBlobBytes = Math.max(0, totalLocalBlobBytes - existing.bytes);
		if (existing.url !== blobUrl) revokeLocalBlobUrl(existing.url);
		localBlobMap.delete(serverUrl);
	}
	const bytes = typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes > 0 ? Math.trunc(sizeBytes) : 0;
	localBlobMap.set(serverUrl, { url: blobUrl, bytes });
	totalLocalBlobBytes += bytes;
	while (totalLocalBlobBytes > MAX_LOCAL_BLOB_BYTES && localBlobMap.size > 1) {
		const [oldestKey, oldest] = localBlobMap.entries().next().value!;
		localBlobMap.delete(oldestKey);
		totalLocalBlobBytes = Math.max(0, totalLocalBlobBytes - oldest.bytes);
		revokeLocalBlobUrl(oldest.url);
	}
	if (dims) registerLocalImageDimensions(serverUrl, dims);
}
export function evictLocalBlob(serverUrl: string | null | undefined): void {
	if (!serverUrl) return;
	const existing = localBlobMap.get(serverUrl);
	if (existing) {
		totalLocalBlobBytes = Math.max(0, totalLocalBlobBytes - existing.bytes);
		revokeLocalBlobUrl(existing.url);
		localBlobMap.delete(serverUrl);
	}
	localDimsMap.delete(serverUrl);
}
export const resolveLocalBlobUrl = (url: string): string => localBlobMap.get(url)?.url ?? url;
export function clearLocalBlobCache(): void {
	for (const entry of localBlobMap.values()) revokeLocalBlobUrl(entry.url);
	localBlobMap.clear(); localDimsMap.clear(); totalLocalBlobBytes = 0;
}

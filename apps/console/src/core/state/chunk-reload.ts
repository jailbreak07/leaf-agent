import { asRecord, pickString } from "./utils.ts";

export const CHUNK_RELOAD_STORAGE_KEY = "leaf:console:chunk-reload:v1";
const DEFAULT_RELOAD_GUARD_WINDOW_MS = 15_000;

interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; }
export interface ChunkReloadOptions {
	storage?: StorageLike | null; getPath?: () => string; now?: () => number;
	reload?: () => void; windowMs?: number; force?: boolean;
}
interface VitePreloadHandlerOptions extends Omit<ChunkReloadOptions, "force"> {
	target?: Pick<Window, "addEventListener" | "removeEventListener">;
}

const CHUNK_ERROR_RE = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css|loading (?:css )?chunk \S+ failed|is not a valid javascript mime type|blocked because of a disallowed mime type/i;
let reloadInFlight = false;

export function resetChunkReloadStateForTest(): void { reloadInFlight = false; }

function extractErrorInfo(error: unknown): { name: string; message: string } {
	if (typeof error === "string") return { name: "", message: error };
	if (error instanceof Error) return { name: error.name || "", message: error.message || "" };
	const rec = asRecord(error);
	if (!rec) return { name: "", message: "" };
	if ("payload" in rec && rec.payload !== error) {
		const nested = extractErrorInfo(rec.payload);
		if (nested.name || nested.message) return nested;
	}
	return { name: pickString(rec.name) ?? "", message: pickString(rec.message) ?? "" };
}

export function isChunkLoadError(error: unknown): boolean {
	const { name, message } = extractErrorInfo(error);
	return name === "ChunkLoadError" || (Boolean(message) && CHUNK_ERROR_RE.test(message));
}

/** One-shot page reload on stale/missing Vite chunk with anti-loop sessionStorage guard. */
export function tryReloadForChunkError(error: unknown, options: ChunkReloadOptions = {}): boolean {
	if (reloadInFlight) return true;
	if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
	if (!options.force && !isChunkLoadError(error)) return false;
	try {
		const storage = options.storage === undefined ? window.sessionStorage : options.storage;
		if (!storage) return false;
		const currentPath = options.getPath?.() ?? (typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}${window.location.hash}` : "/");
		const now = (options.now ?? Date.now)(), windowMs = options.windowMs ?? DEFAULT_RELOAD_GUARD_WINDOW_MS;
		const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
		if (raw) {
			try {
				const prev = JSON.parse(raw) as { path?: unknown; ts?: unknown };
				if (prev.path === currentPath && typeof prev.ts === "number" && Number.isFinite(prev.ts) && now - prev.ts >= 0 && now - prev.ts < windowMs) return false;
			} catch { /* corrupted entry; overwrite */ }
		}
		storage.setItem(CHUNK_RELOAD_STORAGE_KEY, JSON.stringify({ path: currentPath, ts: now }));
	} catch { return false; }

	reloadInFlight = true;
	(options.reload ?? (() => { if (typeof window !== "undefined") window.location.reload(); }))();
	return true;
}

export function installVitePreloadErrorHandler(options: VitePreloadHandlerOptions = {}): () => void {
	const target = options.target ?? (typeof window !== "undefined" ? window : null);
	if (!target) return () => {};
	const onPreloadError = (event: Event): void => {
		const payload = (event as Event & { payload?: unknown }).payload;
		// Never call preventDefault(): Vite's __vitePreload would swallow the error and resolve to undefined before reload() completes.
		tryReloadForChunkError(payload ?? event, { ...options, force: true });
	};
	target.addEventListener("vite:preloadError", onPreloadError);
	return () => target.removeEventListener("vite:preloadError", onPreloadError);
}

/** LRU with ETag revalidation and shared flights that callers can abort independently. */
import { ApiError } from "../core/protocol/types.ts";
import { BoundedMap } from "../core/state/bounded-map.ts";
import { asRecord, createAbortError, pickNumber, pickString, subscribeByKey } from "../core/state/utils.ts";
import { resolveApiUrl, throwHttpError } from "./api.ts";

export const COLD_CACHE_MAX_ENTRIES = 64;
const COLD_CACHE_MAX_BYTES = 20 * 1024 * 1024;
interface CacheEntry<T = unknown> { value: T; bytes: number; etag?: string; version?: string | number; stale?: boolean; expiresAt?: number; }
const MAX_ESTIMATE_DEPTH = 6, MAX_ESTIMATE_NODES = 2048;
function estimateCacheBytes(root: unknown): number {
	if (typeof root === "string") return root.length * 2;
	if (!root || typeof root !== "object") return 8;
	let bytes = 0, nodes = 0;
	const seen = new Set<object>();
	const visit = (v: unknown, depth: number): void => {
		if (typeof v === "string") { bytes += v.length * 2; return; }
		if (!v || typeof v !== "object") { bytes += 8; return; }
		if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) { bytes += v.byteLength; return; }
		if (seen.has(v)) return;
		if (depth >= MAX_ESTIMATE_DEPTH || ++nodes > MAX_ESTIMATE_NODES) { bytes += 64; return; }
		seen.add(v);
		if (Array.isArray(v)) {
			bytes += 32;
			for (let i = 0; i < v.length && nodes <= MAX_ESTIMATE_NODES; i += 1) visit(v[i], depth + 1);
			return;
		}
		bytes += 32;
		for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
			bytes += k.length * 2;
			visit(val, depth + 1);
			if (nodes > MAX_ESTIMATE_NODES) break;
		}
	};
	visit(root, 0);
	return bytes;
}
interface InFlightEntry<T = unknown> { promise: Promise<T>; controller: AbortController; waiters: number; version?: string | number; path: string; }
interface ColdFetchOptions { signal?: AbortSignal; bypassCache?: boolean; revalidate?: boolean; version?: string | number; reauth?: boolean; fetchImpl?: typeof fetch; }

/** A caller can leave a shared request without cancelling other consumers. */
export function waitForFlight<T>(flight: Pick<InFlightEntry<T>, "waiters" | "controller" | "promise">, signal: AbortSignal, remove: () => void): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let released = false;
		const release = () => { if (released) return; released = true; flight.waiters = Math.max(0, flight.waiters - 1); };
		const onAbort = () => {
			release();
			if (flight.waiters === 0) { remove(); flight.controller.abort(); }
			reject(createAbortError());
		};
		if (signal.aborted) { onAbort(); return; }
		signal.addEventListener("abort", onAbort, { once: true });
		const cleanup = () => { signal.removeEventListener("abort", onAbort); release(); };
		flight.promise.then(
			(value) => { cleanup(); resolve(value); },
			(error) => { cleanup(); reject(error); },
		);
	});
}

export class ColdCache {
	private readonly entries: BoundedMap<string, CacheEntry>;
	private readonly inFlight = new Map<string, InFlightEntry>();
	private readonly listeners = new Map<string, Set<() => void>>();
	private totalBytes = 0;
	private clearGen = 0;

	getClearGen(): number { return this.clearGen; }

	subscribe(key: string, fn: () => void): () => void { return subscribeByKey(this.listeners, key, fn); }
	private emit(key: string): void { const set = this.listeners.get(key); if (set) for (const fn of [...set]) { try { fn(); } catch { /* isolate */ } } }
	constructor(maxEntries = COLD_CACHE_MAX_ENTRIES, private readonly maxBytes = COLD_CACHE_MAX_BYTES) { this.entries = new BoundedMap(maxEntries, (e) => { this.totalBytes = Math.max(0, this.totalBytes - e.bytes); }); }
	get size(): number { return this.entries.size; }
	get byteSize(): number { return this.totalBytes; }
	private readEntry(key: string): CacheEntry | undefined {
		const entry = this.entries.get(key);
		if (entry?.expiresAt !== undefined && entry.expiresAt <= Date.now()) { this.deleteEntry(key); return undefined; }
		return entry;
	}
	getEtag(key: string): string | undefined { return this.readEntry(key)?.etag; }
	getVersion(key: string): string | number | undefined { return this.readEntry(key)?.version; }
	private deleteEntry(key: string): void { const prev = this.entries.get(key); if (prev) { this.entries.delete(key); this.totalBytes = Math.max(0, this.totalBytes - prev.bytes); } }
	peek<T>(key: string): T | undefined { const hit = this.readEntry(key); if (!hit || hit.stale) return undefined; this.entries.set(key, hit); return hit.value as T; }
	set<T>(key: string, value: T, etag?: string, version?: string | number, maxAgeMs?: number): void {
		const bytes = estimateCacheBytes(value); this.deleteEntry(key);
		const expiresAt = maxAgeMs === undefined ? undefined : Date.now() + maxAgeMs;
		if (bytes <= this.maxBytes) { this.entries.set(key, { value, bytes, etag, version, expiresAt }); this.totalBytes += bytes; while (this.totalBytes > this.maxBytes && this.entries.size > 0) this.deleteEntry(this.entries.keys().next().value!); }
		this.emit(key);
	}
	invalidate(key: string): void { this.deleteEntry(key); this.inFlight.delete(key); this.emit(key); }
	invalidateIfStale(key: string, version: string | number): boolean { const hit = this.entries.get(key); if (!hit || (!hit.stale && hit.version === version)) return false; if (hit.etag) hit.stale = true; else this.deleteEntry(key); return true; }

	prefetchJson<T>(key: string, path: string, opts: ColdFetchOptions = {}): Promise<void> {
		if (opts.signal?.aborted || typeof (opts.fetchImpl ?? globalThis.fetch) !== "function") return Promise.resolve();
		const existing = this.readEntry(key), versionMatches = opts.version === undefined || existing?.version === opts.version;
		if (existing && !existing.stale && versionMatches && !opts.bypassCache && !opts.revalidate) return Promise.resolve();
		const flight = this.inFlight.get(key);
		const compat = flight && (flight.version === opts.version || flight.version === undefined || opts.version === undefined);
		if (compat && !flight.controller.signal.aborted && !opts.bypassCache && !opts.revalidate && flight.path === path) return Promise.resolve();
		return this.fetchJson<T>(key, path, opts).then(() => undefined, () => undefined);
	}

	clear(): void {
		this.clearGen += 1;
		this.entries.clear(); this.totalBytes = 0;
		for (const flight of this.inFlight.values()) flight.controller.abort();
		this.inFlight.clear();
	}

	async fetchJson<T>(key: string, path: string, opts: ColdFetchOptions = {}): Promise<T> {
		if (opts.signal?.aborted) throw createAbortError();
		const existing = this.readEntry(key), versionMatches = opts.version === undefined || existing?.version === opts.version;
		if (existing && !existing.stale && versionMatches && !opts.bypassCache && !opts.revalidate) {
			this.entries.set(key, existing);
			return existing.value as T;
		}
		let flight = this.inFlight.get(key) as InFlightEntry<T> | undefined;
		if (flight?.controller.signal.aborted) { this.inFlight.delete(key); flight = undefined; }
		const verMismatch = flight !== undefined && flight.version !== undefined && opts.version !== undefined && flight.version !== opts.version;
		if (!flight || opts.bypassCache || opts.revalidate || verMismatch || flight.path !== path) {
			const controller = new AbortController(), fetchImpl = opts.fetchImpl ?? fetch;
			const headers: Record<string, string> = { accept: "application/json" };
			if (existing?.etag && !opts.bypassCache) headers["if-none-match"] = existing.etag;
			const currentFlight: InFlightEntry<T> = { promise: undefined as unknown as Promise<T>, controller, waiters: 0, version: opts.version, path };
			this.inFlight.set(key, currentFlight);
			currentFlight.promise = (async () => {
				try {
					const res = await fetchImpl(resolveApiUrl(path), { method: "GET", credentials: "include", headers, signal: controller.signal });
					if (res.status === 304 && existing) {
						if (this.inFlight.get(key) === currentFlight) this.set(key, existing.value, existing.etag, currentFlight.version ?? existing.version);
						return existing.value as T;
					}
					const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
					if (!res.ok) throwHttpError(res, data, `Cold fetch failed (${res.status})`, opts.reauth !== false);
					const etag = res.headers.get("etag") ?? undefined;
					if (this.inFlight.get(key) === currentFlight) this.set(key, data as T, etag, currentFlight.version);
					return data as T;
				} finally { if (this.inFlight.get(key) === currentFlight) this.inFlight.delete(key); }
			})();
			flight = currentFlight;
		}
		const activeFlight = flight;
		activeFlight.waiters++;
		const callerSignal = opts.signal;
		if (!callerSignal) {
			try { return await activeFlight.promise; } finally { activeFlight.waiters = Math.max(0, activeFlight.waiters - 1); }
		}
		return waitForFlight(activeFlight, callerSignal, () => { if (this.inFlight.get(key) === activeFlight) this.inFlight.delete(key); });
	}
}

export const coldCache = new ColdCache();

export interface ColdRecordPayload {
	name: string; kind: string; text: string; summary?: string; expired?: boolean;
	from?: number | string; author?: string; title?: string; at?: number; start?: number; next?: number | null; total?: number;
	refs?: { source?: string; projectPath?: string; projectName?: string };
}
export function adaptColdRecord(name: string, raw: unknown): ColdRecordPayload {
	const data = asRecord(raw), quote = asRecord(data?.quote), rawRefs = asRecord(data?.refs), rawFrom = data?.from, author = pickString(rawFrom);
	const start = pickNumber(data?.start, rawFrom), total = pickNumber(data?.total, data?.size), title = pickString(data?.title), at = pickNumber(data?.at, quote?.at);
	const summary = pickString(data?.summary, quote?.text);
	const refSource = pickString(rawRefs?.source), refProjectPath = pickString(rawRefs?.projectPath), refProjectName = pickString(rawRefs?.projectName);
	const refs = refSource || refProjectPath || refProjectName
		? { ...(refSource ? { source: refSource } : {}), ...(refProjectPath ? { projectPath: refProjectPath } : {}), ...(refProjectName ? { projectName: refProjectName } : {}) }
		: undefined;
	return {
		name: pickString(data?.name) ?? name, kind: pickString(data?.kind) ?? "record", text: typeof data?.text === "string" ? data.text : "", expired: Boolean(data?.expired),
		from: typeof rawFrom === "number" || typeof rawFrom === "string" ? rawFrom : undefined,
		...(author ? { author } : {}), ...(title ? { title } : {}), ...(summary ? { summary } : {}), ...(at !== undefined ? { at } : {}),
		...(start !== undefined ? { start } : {}), next: typeof data?.next === "number" || data?.next === null ? (data.next as number | null) : undefined, ...(total !== undefined ? { total } : {}),
		...(refs ? { refs } : {}),
	};
}
export async function fetchColdRecord(rawName: string, cache: ColdCache = coldCache, opts: ColdFetchOptions & { noteFallback?: boolean } = {}): Promise<ColdRecordPayload | null> {
	const name = rawName.split("#")[0]?.trim() || rawName.trim();
	if (!name) return null;
	try {
		const raw = await cache.fetchJson<unknown>(`artifact:record:${name}`, `/api/record/${encodeURIComponent(name)}`, opts);
		return raw && typeof raw === "object" ? adaptColdRecord(name, raw) : null;
	} catch (err) {
		if (opts.noteFallback && err instanceof ApiError && err.status === 404 && !name.startsWith("tool") && !opts.signal?.aborted) {
			try {
				const noteObj = asRecord((await cache.fetchJson<Record<string, unknown>>(`artifact:note:${name}`, `/api/notes/${encodeURIComponent(name)}`, opts))?.note);
				if (noteObj) {
					const text = typeof noteObj.text === "string" ? noteObj.text : typeof noteObj.summary === "string" ? noteObj.summary : "";
					return adaptColdRecord(name, { name: noteObj.id, kind: "note", text, expired: false, from: noteObj.actor_id, title: noteObj.summary, at: noteObj.created_at, total: text.length });
				}
			} catch { /* fall through to original /api/record/:name error */ }
		}
		throw err;
	}
}

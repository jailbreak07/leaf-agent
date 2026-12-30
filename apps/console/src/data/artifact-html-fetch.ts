import { ApiError, type WireArtifactTab } from "@/core/protocol/types.ts";
import { asRecord, createAbortError, errorMessage, isAbortError, isTrustedApiUrl, resolveApiFetchCredentials } from "@/core/state/utils.ts";
import { notifyAuthIf401, readResponseText, resolveApiUrl } from "./api.ts";
import { getTitleStore, htmlDocCacheKey, recordCachedArtifactTitle } from "./artifact-titles.ts";
import { coldCache, waitForFlight, type ColdCache } from "./cold-cache.ts";

type HtmlDocFetchResult = { status: "ready"; srcDoc?: string } | { status: "not_found" | "error"; error: string; isDirectory?: boolean };
const MAX_PREFETCH_HTML_BYTES = 512 * 1024, MAX_INJECT_BYTES = 4 * 1024 * 1024, DIR_ERROR_RE = /not a regular file|is a directory|eisdir/i;
// Injected relative links depend on the gateway’s ten-minute capability URL.
const HTML_DOC_MAX_AGE_MS = 8 * 60_000;
export const htmlProbeCacheKey = (url: string) => `artifact:probe:${url}`;

export function resolveTabUrl(rawUrl: string): string {
	const t = rawUrl.trim();
	return t.startsWith("//") || (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) && !/^https?:\/\//i.test(t)) ? t : resolveApiUrl(t);
}
export const resolveHtmlArtifactUrl = (tab: WireArtifactTab): string | null =>
	tab.url ? resolveTabUrl(tab.url) : tab.path ? resolveApiUrl(`/api/deliverables/${encodeURIComponent(tab.path)}/1/page`) : null;

export function isNotFoundError(err: unknown): boolean {
	if (err instanceof ApiError) return err.status === 404 || /^(?:file_)?not_found$/i.test(err.code);
	return err instanceof Error && /not found|enoent|not retained|404/i.test(err.message);
}

async function parseHtmlHttpError(res: Response): Promise<{ error: string; authReason?: string; isDirectory: boolean }> {
	const raw = typeof res.text === "function" ? await res.text().catch(() => "") : "";
	let parsed: Record<string, unknown> | null = null;
	if (raw.trim().startsWith("{")) try { parsed = asRecord(JSON.parse(raw)); } catch { /* ignore */ }
	const code = typeof parsed?.code === "string" ? parsed.code : "";
	const msg = typeof parsed?.error === "string" ? parsed.error : typeof parsed?.message === "string" ? parsed.message : "";
	return { error: res.status === 404 ? "未找到该交付物文件" : "交付物加载失败，请稍后重试", authReason: msg || undefined, isDirectory: code.toUpperCase() === "NOT_REGULAR_FILE" || DIR_ERROR_RE.test(msg || raw) };
}

function formatHtmlFetchError(err: unknown): string {
	const raw = errorMessage(err, "").trim();
	return !raw ? "网络连接异常，无法加载交付物，请点击重试" : /[\u4e00-\u9fff]/.test(raw) ? raw : `网络连接异常，无法加载交付物（${raw}）`;
}

function isTrustedHtmlResp(reqUrl: string, finalUrl: string | undefined): boolean {
	if (!finalUrl) return true;
	if (!isTrustedApiUrl(finalUrl)) return false;
	try {
		const base = typeof location !== "undefined" ? location.href : undefined;
		const reqOrigin = /^https?:\/\//i.test(reqUrl) ? new URL(reqUrl).origin : base ? new URL(reqUrl, base).origin : "";
		const resOrigin = /^https?:\/\//i.test(finalUrl) ? new URL(finalUrl).origin : base ? new URL(finalUrl, base).origin : "";
		return Boolean(reqOrigin && resOrigin && reqOrigin === resOrigin);
	} catch { return false; }
}

interface HtmlFlight { promise: Promise<HtmlDocFetchResult>; controller: AbortController; waiters: number; fetcher: typeof fetch; version?: string | number; prefetch?: boolean; }
const flightsByCache = new WeakMap<ColdCache, Map<string, HtmlFlight>>();
const getFlightMap = (cache: ColdCache) => { let m = flightsByCache.get(cache); if (!m) flightsByCache.set(cache, (m = new Map())); return m; };
export const isHtmlVersionFresh = (cache: ColdCache, key: string, version?: string | number) => Boolean(version) && cache.getVersion(key) === version;
const isFlightReusable = (f: HtmlFlight | undefined, fetcher: typeof fetch, version?: string | number): f is HtmlFlight =>
	Boolean(f && !f.controller.signal.aborted && f.fetcher === fetcher && f.version === version);

export function fetchArtifactHtmlDoc(
	htmlUrl: string,
	opts: { cache?: ColdCache; fetchImpl?: typeof fetch; signal?: AbortSignal; bypassInFlight?: boolean; version?: string | number; prefetch?: boolean; inject?: (html: string, o?: { baseHref?: string }) => string | null } = {},
): Promise<HtmlDocFetchResult> {
	const cache = opts.cache ?? coldCache, fetcher = opts.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined), isPrefetch = Boolean(opts.prefetch);
	if (!fetcher) return Promise.resolve({ status: "error", error: "网络连接异常，无法加载交付物，请点击重试" });
	if (opts.signal?.aborted) return Promise.reject(createAbortError());
	const flights = getFlightMap(cache);
	let flight = !opts.bypassInFlight && isFlightReusable(flights.get(htmlUrl), fetcher, opts.version) ? flights.get(htmlUrl) : undefined;
	if (flight && !isPrefetch) flight.prefetch = false;
	if (!flight) {
		const controller = new AbortController(), { requests } = getTitleStore(cache);
		requests.add(controller);
		const current: HtmlFlight = { controller, waiters: 0, fetcher, version: opts.version, prefetch: isPrefetch, promise: undefined as unknown as Promise<HtmlDocFetchResult> };
		const isCurrent = () => flights.get(htmlUrl) === current && !controller.signal.aborted;
		flights.set(htmlUrl, current);
		current.promise = (async (): Promise<HtmlDocFetchResult> => {
			try {
				const injectPromise = opts.inject || isPrefetch ? null : import("@/core/security/artifact-host-inject.ts").catch(() => null);
				const res = await fetcher(htmlUrl, { method: "GET", cache: "no-cache", credentials: resolveApiFetchCredentials(htmlUrl), signal: controller.signal });
				if (controller.signal.aborted) throw createAbortError();
				if (!res.ok) {
					if (isCurrent()) cache.invalidate(htmlDocCacheKey(htmlUrl));
					const { error, authReason, isDirectory } = await parseHtmlHttpError(res);
					if (controller.signal.aborted) throw createAbortError();
					notifyAuthIf401(res.status, htmlUrl, authReason);
					return { status: res.status === 404 ? "not_found" : "error", error, ...(isDirectory ? { isDirectory } : {}) };
				}
				let srcDoc: string | undefined;
				const ct = res.headers?.get?.("content-type") ?? "", len = Number(res.headers?.get?.("content-length") ?? "");
				const finalUrl = typeof res.url === "string" && res.url ? res.url : undefined;
				if (/html/i.test(ct) && isTrustedHtmlResp(htmlUrl, finalUrl) && !(Number.isFinite(len) && len > MAX_INJECT_BYTES)) {
					if (current.prefetch && Number.isFinite(len) && len > MAX_PREFETCH_HTML_BYTES && current.waiters <= 1) {
						// Retire the probe flight before publishing the probe result. A cache
						// listener may synchronously open the artifact, and must start a
						// demand flight instead of joining this srcDoc-less result.
						const stillCurrent = isCurrent();
						if (stillCurrent) flights.delete(htmlUrl);
						void res.body?.cancel?.().catch(() => {});
						if (stillCurrent) cache.set(htmlProbeCacheKey(htmlUrl), "large", undefined, opts.version);
						return { status: "ready" };
					}
					const raw = await readResponseText(res);
					if (controller.signal.aborted) throw createAbortError();
					const recordTitle = () => { const m = /\/api\/deliverables\/([^/?#]+)\//.exec(htmlUrl); if (m?.[1]) try { recordCachedArtifactTitle(decodeURIComponent(m[1]), raw, "html", cache); } catch { /* ignore */ } };
					if (current.prefetch && raw.length > MAX_PREFETCH_HTML_BYTES && current.waiters <= 1) {
						const stillCurrent = isCurrent();
						if (stillCurrent) flights.delete(htmlUrl);
						if (stillCurrent) { cache.set(htmlProbeCacheKey(htmlUrl), "large", undefined, opts.version); recordTitle(); }
						return { status: "ready" };
					}
					if (raw.trim() && raw.length <= MAX_INJECT_BYTES) {
						let baseHref: string | undefined;
						try { const target = finalUrl ?? htmlUrl; baseHref = /^https?:\/\//i.test(target) ? new URL(target).href : typeof location !== "undefined" ? new URL(target, location.href).href : undefined; } catch { /* ignore */ }
						const injectFn = opts.inject ?? (await (injectPromise ?? import("@/core/security/artifact-host-inject.ts").catch(() => null)))?.injectArtifactHostRuntime;
						if (controller.signal.aborted) throw createAbortError();
						srcDoc = injectFn?.(raw, { baseHref }) ?? undefined;
						if (srcDoc && isCurrent()) { cache.set(htmlDocCacheKey(htmlUrl), srcDoc, undefined, opts.version, HTML_DOC_MAX_AGE_MS); recordTitle(); }
					}
				}
				return { status: "ready", ...(srcDoc ? { srcDoc } : {}) };
			} catch (err) {
				if (controller.signal.aborted || isAbortError(err)) throw err;
				if (isCurrent()) cache.invalidate(htmlDocCacheKey(htmlUrl));
				return { status: isNotFoundError(err) ? "not_found" : "error", error: formatHtmlFetchError(err) };
			} finally {
				requests.delete(controller);
				if (flights.get(htmlUrl) === current) flights.delete(htmlUrl);
			}
		})();
		flight = current;
	}
	const active = flight;
	active.waiters += 1;
	return !opts.signal
		? active.promise.finally(() => { active.waiters = Math.max(0, active.waiters - 1); })
		: waitForFlight(active, opts.signal, () => { if (flights.get(htmlUrl) === active) flights.delete(htmlUrl); });
}

export function prefetchArtifactHtmlDoc(htmlUrl: string | null | undefined, opts: { cache?: ColdCache; fetchImpl?: typeof fetch; version?: string | number; signal?: AbortSignal } = {}): Promise<void> {
	const fetcher = htmlUrl && isTrustedApiUrl(htmlUrl) ? (opts.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined)) : undefined;
	if (!htmlUrl || !fetcher || opts.signal?.aborted) return Promise.resolve();
	const cache = opts.cache ?? coldCache, docKey = htmlDocCacheKey(htmlUrl), probeKey = htmlProbeCacheKey(htmlUrl), flights = getFlightMap(cache), probe = cache.peek<string>(probeKey);
	if ((cache.peek<string>(docKey) && isHtmlVersionFresh(cache, docKey, opts.version)) || ((probe === "not_found" || probe === "large") && isHtmlVersionFresh(cache, probeKey, opts.version)) || isFlightReusable(flights.get(htmlUrl), fetcher, opts.version)) return Promise.resolve();
	return fetchArtifactHtmlDoc(htmlUrl, { cache, fetchImpl: fetcher, version: opts.version, prefetch: true, signal: opts.signal }).then((res) => {
		if (res.status === "not_found" && !flights.has(htmlUrl) && !(cache.peek<string>(docKey) && cache.getVersion(docKey) === opts.version) && !(cache.peek<string>(probeKey) === "ok" && cache.getVersion(probeKey) === opts.version)) {
			cache.set(probeKey, "not_found", undefined, opts.version);
		}
	}, () => undefined).then(() => undefined);
}

export function getPendingHtmlDocPromise(cache: ColdCache, htmlUrl: string | null | undefined): Promise<unknown> | null {
	const flight = htmlUrl && flightsByCache.get(cache)?.get(htmlUrl);
	return flight && !flight.controller.signal.aborted ? flight.promise : null;
}

/** Passive Console RUM collector (Layer 0 — zero React/DOM-render side effects). */
interface RumApiSample { route: string; clientMs: number; serverTotalMs?: number; }
export type RumUxOp = "artifact.open" | "issue.switch" | "bootstrap";
export type RumSizeTier = "xs" | "s" | "m" | "l" | "xl";
interface RumUxSample { op: RumUxOp; ms: number; kind?: string; size?: RumSizeTier; }
export type SseCause = "transport" | "heartbeat_timeout" | "offline" | "server_drain" | "wake";
interface SseIncident { stream: string; cause: SseCause; at: number; }
interface RumBatch {
	v: 1; coldBoot?: { ttfbMs?: number; domInteractiveMs?: number; loadMs?: number }; lcpMs?: number; inpMs?: number;
	longTasks?: { count: number; maxDurationMs: number; totalDurationMs: number }; api?: RumApiSample[]; ux?: RumUxSample[];
	sse?: { disconnects?: number; reconnectLatenciesMs?: number[]; visibleBanners?: number; last?: SseIncident; lastBanner?: SseIncident }; errors?: Array<{ fingerprint: string; count: number }>;
}
interface RumOptions { resolveUrl?: (path: string) => string; flushIntervalMs?: number; }
declare global { interface Window { __LEAF_RUM__?: { flush: () => Promise<boolean> }; } }

const FLUSH_INTERVAL_MS = 60_000, UX_FLUSH_DELAY_MS = 10_000, UX_FLUSH_BATCH = 12, MAX_UX_SAMPLES = 32;
const MAX_PAYLOAD_BYTES = 3900, MAX_API_SAMPLES = 40, MAX_ERR_KEYS = 24, MAX_RECONN = 32, MAX_SEEN_KEYS = 512;
const SKIP_API = new Set(["/api/telemetry/client", "/api/sync/stream", "/api/feed/stream", "/api/events", "/api/stream"]);
const round2 = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0);
const sizeTier = (b?: number): RumSizeTier | undefined =>
	typeof b === "number" && Number.isFinite(b) && b >= 0
		? b < 16384 ? "xs" : b < 65536 ? "s" : b < 262144 ? "m" : b < 1048576 ? "l" : "xl"
		: undefined;

const ROUTE_RULES: ReadonlyArray<readonly [RegExp, string | ((p: string) => string)]> = [
	[/^\/api\/issues\/owner-rail$/, "/api/issues/owner-rail"],
	[/^\/api\/nodes\/pair\/(start|exchange)$/, (p) => p],
	[/^\/api\/issues\/[^/]+(\/(say|close|reopen|read|diff))?$/, (p) => p.replace(/^\/api\/issues\/[^/]+/, "/api/issues/:id")],
	[/^\/api\/actors\/[^/]+\/[a-z-]+$/, (p) => p.replace(/^\/api\/actors\/[^/]+\//, "/api/actors/:id/")],
	[/^\/api\/actors\/.+/, "/api/actors/:id"],
	[/^\/api\/agents\/[^/]+\/(interrupt|stop|rounds)$/, (p) => p.replace(/^\/api\/agents\/[^/]+\//, "/api/agents/:id/")],
	[/^\/api\/agents\/[^/]+$/, "/api/agents/:id"],
	[/^\/api\/node\/cas\/.+/, "/api/node/cas/:sha256"],
	[/^\/api\/nodes\/[^/]+\/revoke$/, "/api/nodes/:id/revoke"],
	[/^\/api\/runtime-pools\/reauth\/[^/]+\/(cancel|input)$/, (p) => p.replace(/^\/api\/runtime-pools\/reauth\/[^/]+\//, "/api/runtime-pools/reauth/:jobId/")],
	[/^\/api\/runtime-pools\/reauth\/[^/]+$/, "/api/runtime-pools/reauth/:jobId"],
	[/^\/api\/runtime-pools\/[^/]+\/[^/]+\/(clear-auth|reauth)$/, (p) => p.replace(/^\/api\/runtime-pools\/[^/]+\/[^/]+\//, "/api/runtime-pools/:nodeId/:slotId/")],
	[/^\/api\/runtime-pools\/.+/, "/api/runtime-pools/_invalid"],
	[/^\/api\/onboarding\/cli-action\/[^/]+\/(cancel|input)$/, (p) => p.replace(/^\/api\/onboarding\/cli-action\/[^/]+\//, "/api/onboarding/cli-action/:jobId/")],
	[/^\/api\/onboarding\/cli-action\/[^/]+$/, "/api/onboarding/cli-action/:jobId"],
	[/^\/api\/settings\/provider-keys\/[^/]+$/, "/api/settings/provider-keys/:provider"],
	[/^\/api\/deliverables\/[^/]+\/[^/]+\/page\/(reply|state)$/, (p) => p.replace(/^\/api\/deliverables\/[^/]+\/[^/]+\/page\//, "/api/deliverables/:actor/:id/page/")],
	[/^\/api\/deliverables\/[^/]+\/[^/]+\/page\/.+/, "/api/deliverables/:actor/:id/page/:asset"],
	[/^\/api\/deliverables\/[^/]+\/[^/]+\/(page|raw)$/, (p) => p.replace(/^\/api\/deliverables\/[^/]+\/[^/]+\//, "/api/deliverables/:actor/:id/")],
	[/^\/api\/deliverables\/[^/]+\/[^/]+$/, "/api/deliverables/:actor/:id"],
	[/^\/api\/record\/[^/]+$/, "/api/record/:name"],
	[/^\/api\/notes\/.+/, "/api/notes/:id"],
	[/^\/api\/timers\/[^/]+\/cancel$/, "/api/timers/:id/cancel"],
	[/^\/api\/attachments\/[^/]+$/, "/api/attachments/:id"],
	[/^\/api\/files\/[^/]+$/, "/api/files/:id"],
	[/^\/api\/images\/[^/]+$/, "/api/images/:blob"],
];

function normalizeClientRumRoute(raw: string): string | null {
	let p = raw.trim();
	if (/^https?:\/\//i.test(p)) { try { p = new URL(p).pathname; } catch { return null; } }
	const q = p.search(/[?#]/);
	if (q >= 0) p = p.slice(0, q);
	p = p.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
	if (!p.startsWith("/api/") || SKIP_API.has(p)) return null;
	for (const [re, rep] of ROUTE_RULES) if (re.test(p)) return (typeof rep === "function" ? rep(p) : rep).slice(0, 80);
	return p.split("/").map((seg, i) =>
		i < 2 || !seg ? seg : (/^(?:I\d+|del-[^/]+|\d+|[0-9a-f]{8}-[0-9a-f-]{27}|(?:sk|tok|ghp|eyJ)[A-Za-z0-9_.-]+)$/i.test(seg) || (seg.length >= 16 && /[0-9]/.test(seg))) ? ":id" : seg,
	).join("/").slice(0, 80);
}

function buildErrorFingerprint(source: string, err: unknown, filename?: string, lineno?: number): string {
	const name = err instanceof Error && err.name ? err.name.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) : typeof err === "object" && err && "name" in err && typeof (err as { name: unknown }).name === "string" ? String((err as { name: string }).name).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) : "Error";
	let loc = "";
	if (filename) {
		const clean = filename.split(/[?#]/)[0] ?? "";
		const base = clean.slice(clean.lastIndexOf("/") + 1).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32);
		if (base) loc = `@${base}${typeof lineno === "number" && lineno > 0 ? `:${lineno}` : ""}`;
	}
	return `${source}:${name}${loc}`.slice(0, 80);
}

let initialized = false, authAllowed = true, coldBootSent = false, sweptResourceIdx = 0;
let resolveEndpoint: (p: string) => string = (p) => p;
let pendingLcp: number | null = null, pendingInp: number | null = null;
let ltCount = 0, ltMaxMs = 0, ltTotalMs = 0;
let visibleBanners = 0, lastDisconnect: SseIncident | undefined;
let activeDisconnect: SseIncident | undefined, lastBanner: SseIncident | undefined;
let sseDisconnects = 0, sseDisconnectedAt: number | null = null, sseTimerPaused = false;
const sseReconnects: number[] = [], apiSamples: RumApiSample[] = [], uxSamples: RumUxSample[] = [];
const errCounts = new Map<string, number>(), seenResourceKeys = new Set<string>();
let seenEntryObjs = new WeakSet<PerformanceEntry>();
const observers: PerformanceObserver[] = [];
let flushTimer: ReturnType<typeof setInterval> | null = null, uxTimer: ReturnType<typeof setTimeout> | null = null;
let issueSwitchMark: { id: string; t0: number } | null = null;

/** Keep the most useful samples when a tab is busy. A cold request must survive
 * a run of short requests, while retaining bounded payload size. */
function addApiSample(sample: RumApiSample): void {
	if (apiSamples.length < MAX_API_SAMPLES) {
		apiSamples.push(sample);
		return;
	}
	let sameRoute = -1;
	let lowest = 0;
	for (let i = 0; i < apiSamples.length; i += 1) {
		const current = apiSamples[i]!;
		if (current.route === sample.route && (sameRoute < 0 || current.clientMs < apiSamples[sameRoute]!.clientMs)) sameRoute = i;
		if (current.clientMs < apiSamples[lowest]!.clientMs) lowest = i;
	}
	if (sameRoute >= 0) {
		if (sample.clientMs > apiSamples[sameRoute]!.clientMs) apiSamples[sameRoute] = sample;
		return;
	}
	if (sample.clientMs > apiSamples[lowest]!.clientMs) apiSamples[lowest] = sample;
}

function restoreRumBatch(batch: RumBatch): void {
	if (batch.coldBoot && coldBootSent) coldBootSent = false;
	if (batch.lcpMs !== undefined) pendingLcp = pendingLcp === null ? batch.lcpMs : Math.max(pendingLcp, batch.lcpMs);
	if (batch.inpMs !== undefined) pendingInp = pendingInp === null ? batch.inpMs : Math.max(pendingInp, batch.inpMs);
	if (batch.longTasks) {
		ltCount = Math.min(10_000, ltCount + Math.max(0, batch.longTasks.count));
		ltMaxMs = Math.max(ltMaxMs, batch.longTasks.maxDurationMs);
		ltTotalMs = Math.min(600_000, ltTotalMs + batch.longTasks.totalDurationMs);
	}
	for (const sample of batch.api ?? []) addApiSample(sample);
	for (const sample of batch.ux ?? []) if (uxSamples.length < MAX_UX_SAMPLES) uxSamples.push(sample);
	if (batch.sse) {
		visibleBanners += batch.sse.visibleBanners ?? 0;
		lastDisconnect ??= batch.sse.last;
		lastBanner ??= batch.sse.lastBanner;
		sseDisconnects = Math.min(10_000, sseDisconnects + (batch.sse.disconnects ?? 0));
		for (const latency of batch.sse.reconnectLatenciesMs ?? []) if (sseReconnects.length < MAX_RECONN) sseReconnects.push(latency);
	}
	for (const error of batch.errors ?? []) {
		const previous = errCounts.get(error.fingerprint);
		if (previous !== undefined) errCounts.set(error.fingerprint, Math.min(10_000, previous + error.count));
		else if (errCounts.size < MAX_ERR_KEYS) errCounts.set(error.fingerprint, Math.min(10_000, error.count));
	}
}

function ingestResourceEntry(entry: PerformanceEntry): void {
	if (seenEntryObjs.has(entry)) return;
	seenEntryObjs.add(entry);
	const res = entry as PerformanceResourceTiming;
	const route = normalizeClientRumRoute(res.name);
	if (!route) return;
	const key = `${Math.round(res.startTime * 10)}|${res.name}`;
	if (seenResourceKeys.has(key)) return;
	if (seenResourceKeys.size >= MAX_SEEN_KEYS) { const oldest = seenResourceKeys.values().next().value; if (oldest !== undefined) seenResourceKeys.delete(oldest); }
	seenResourceKeys.add(key);
	let serverTotalMs: number | undefined;
	const st = (res as PerformanceResourceTiming & { serverTiming?: ReadonlyArray<{ name: string; duration: number }> }).serverTiming;
	if (Array.isArray(st)) {
		const tot = st.find((m) => m?.name === "total" && typeof m.duration === "number" && Number.isFinite(m.duration));
		if (tot) serverTotalMs = round2(tot.duration);
	}
	addApiSample({ route, clientMs: round2(res.duration), ...(serverTotalMs !== undefined ? { serverTotalMs } : {}) });
}

function sweepPerformanceEntries(): void {
	if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return;
	try {
		const entries = performance.getEntriesByType("resource");
		if (entries.length < sweptResourceIdx) sweptResourceIdx = 0;
		for (let i = sweptResourceIdx; i < entries.length; i += 1) ingestResourceEntry(entries[i]!);
		sweptResourceIdx = entries.length;
	} catch { /* ignore */ }
}

function readColdBoot(): RumBatch["coldBoot"] | undefined {
	if (coldBootSent || typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") return undefined;
	try {
		const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
		if (!nav) return undefined;
		const ttfbMs = round2(nav.responseStart - nav.startTime);
		const domInteractiveMs = nav.domInteractive > 0 ? round2(nav.domInteractive - nav.startTime) : undefined;
		const loadMs = nav.loadEventEnd > 0 ? round2(nav.loadEventEnd - nav.startTime) : undefined;
		if (ttfbMs === 0 && domInteractiveMs === undefined && loadMs === undefined) return undefined;
		coldBootSent = true;
		return { ttfbMs, ...(domInteractiveMs !== undefined ? { domInteractiveMs } : {}), ...(loadMs !== undefined ? { loadMs } : {}) };
	} catch { return undefined; }
}

function takeBatchJson(): { json: string; batch: RumBatch } | null {
	sweepPerformanceEntries();
	const batch: RumBatch = { v: 1 };
	let nonEmpty = false;
	const cb = readColdBoot();
	if (cb) { batch.coldBoot = cb; nonEmpty = true; }
	if (pendingLcp !== null) { batch.lcpMs = pendingLcp; pendingLcp = null; nonEmpty = true; }
	if (pendingInp !== null) { batch.inpMs = pendingInp; pendingInp = null; nonEmpty = true; }
	if (ltCount > 0) { batch.longTasks = { count: ltCount, maxDurationMs: ltMaxMs, totalDurationMs: round2(ltTotalMs) }; ltCount = 0; ltMaxMs = 0; ltTotalMs = 0; nonEmpty = true; }
	if (apiSamples.length > 0) { batch.api = apiSamples.splice(0, apiSamples.length); nonEmpty = true; }
	if (uxSamples.length > 0) { batch.ux = uxSamples.splice(0, uxSamples.length); nonEmpty = true; }
	if (sseDisconnects > 0 || sseReconnects.length > 0 || visibleBanners > 0) {
		batch.sse = { ...(sseDisconnects > 0 ? { disconnects: sseDisconnects } : {}), ...(sseReconnects.length > 0 ? { reconnectLatenciesMs: sseReconnects.splice(0, sseReconnects.length) } : {}) };
		if (visibleBanners) {
			batch.sse.visibleBanners = visibleBanners;
			batch.sse.lastBanner = lastBanner;
		}
		if (lastDisconnect) batch.sse.last = lastDisconnect;
		visibleBanners = sseDisconnects = 0; lastBanner = lastDisconnect = undefined; nonEmpty = true;
	}
	if (errCounts.size > 0) { batch.errors = [...errCounts.entries()].map(([fingerprint, count]) => ({ fingerprint, count })); errCounts.clear(); nonEmpty = true; }
	if (!nonEmpty) return null;
	let json = JSON.stringify(batch);
	const byteLen = (s: string) => (typeof TextEncoder !== "undefined" ? new TextEncoder().encode(s).byteLength : s.length * 2);
	while (byteLen(json) > MAX_PAYLOAD_BYTES) {
		if (batch.api && batch.api.length > 1) batch.api.pop();
		else if (batch.ux && batch.ux.length > 1) batch.ux.pop();
		else if (batch.errors && batch.errors.length > 1) batch.errors.pop();
		else if (batch.sse?.reconnectLatenciesMs && batch.sse.reconnectLatenciesMs.length > 1) batch.sse.reconnectLatenciesMs.pop();
		else break;
		json = JSON.stringify(batch);
	}
	return byteLen(json) <= MAX_PAYLOAD_BYTES ? { json, batch } : null;
}

export function setRumAuthState(authed: boolean): void {
	authAllowed = authed;
	if (!authed) { sseDisconnectedAt = null; sseTimerPaused = false; activeDisconnect = undefined; }
}
export function recordRumReconnectBanner(): void {
	visibleBanners += 1;
	lastBanner = activeDisconnect && { ...activeDisconnect, at: Date.now() };
}
export function recordRumSseDisconnect(stream?: string, cause: SseCause = "transport"): void {
	// Repeated failed handshakes belong to the same interruption.
	if (sseDisconnectedAt !== null || sseTimerPaused) return;
	if (stream) activeDisconnect = lastDisconnect = { stream, cause, at: Date.now() };
	sseDisconnects += 1;
	if (typeof document !== "undefined" && document.visibilityState === "hidden") sseTimerPaused = true;
	else if (typeof performance !== "undefined") sseDisconnectedAt = performance.now();
}
export function recordRumSseOpen(): void {
	activeDisconnect = undefined;
	sseTimerPaused = false;
	if (sseDisconnectedAt !== null && typeof performance !== "undefined") {
		if (sseReconnects.length < MAX_RECONN) sseReconnects.push(round2(performance.now() - sseDisconnectedAt));
		sseDisconnectedAt = null;
	}
}
export function recordRumError(source: string, err: unknown, filename?: string, lineno?: number): void {
	const fp = buildErrorFingerprint(source, err, filename, lineno);
	const prev = errCounts.get(fp);
	if (prev !== undefined) errCounts.set(fp, prev + 1);
	else if (errCounts.size < MAX_ERR_KEYS) errCounts.set(fp, 1);
}
export function markRumIssueSwitch(issueId: string): void {
	if (issueId && typeof performance !== "undefined") issueSwitchMark = { id: issueId, t0: performance.now() };
}
export function consumeRumIssueSwitch(issueId: string): number | null {
	if (!issueSwitchMark || issueSwitchMark.id !== issueId || typeof performance === "undefined") return null;
	const dt = performance.now() - issueSwitchMark.t0;
	issueSwitchMark = null;
	return dt >= 0 && dt < 60_000 ? dt : null;
}
export function recordRumUx(op: RumUxOp, ms: number, kind?: string, bytes?: number): void {
	if (!initialized) return;
	const dur = round2(ms);
	const size = sizeTier(bytes);
	const sample: RumUxSample = { op, ms: dur, ...(kind ? { kind } : {}), ...(size ? { size } : {}) };
	if (uxSamples.length < MAX_UX_SAMPLES) uxSamples.push(sample);
	else {
		let lo = 0;
		for (let i = 1; i < uxSamples.length; i += 1) if (uxSamples[i]!.ms < uxSamples[lo]!.ms) lo = i;
		if (dur > uxSamples[lo]!.ms) uxSamples[lo] = sample;
	}
	if (!initialized || !authAllowed) return;
	if (uxSamples.length >= UX_FLUSH_BATCH) { void flushConsoleRumNow(false); return; }
	if (uxTimer === null) uxTimer = setTimeout(() => { uxTimer = null; void flushConsoleRumNow(false); }, UX_FLUSH_DELAY_MS);
}

export async function flushConsoleRumNow(useBeacon = false): Promise<boolean> {
	if (uxTimer !== null) { clearTimeout(uxTimer); uxTimer = null; }
	if (!authAllowed) return false;
	const pending = takeBatchJson();
	if (!pending) return false;
	const { json } = pending;
	const url = resolveEndpoint("/api/telemetry/client");
	try {
		if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
			const accepted = navigator.sendBeacon(url, new Blob([json], { type: "application/json" }));
			if (!accepted) restoreRumBatch(pending.batch);
			return accepted;
		}
		if (typeof fetch !== "function") { restoreRumBatch(pending.batch); return false; }
		const res = await fetch(url, { method: "POST", credentials: "include", keepalive: true, headers: { "content-type": "application/json" }, body: json });
		if (res.status === 401) authAllowed = false;
		if (!res.ok && res.status !== 401 && res.status !== 400) restoreRumBatch(pending.batch);
		return res.ok;
	} catch { restoreRumBatch(pending.batch); return false; }
}

const BENIGN_WINDOW_ERROR_RE = /^ResizeObserver loop\b/i;

function isBenignWindowErrorEvent(ev: ErrorEvent): boolean {
	const msg = typeof ev?.message === "string" ? ev.message.trim() : "";
	if (BENIGN_WINDOW_ERROR_RE.test(msg)) return true;
	return !ev?.error && !msg;
}

function observe(opts: PerformanceObserverInit, cb: (list: PerformanceObserverEntryList) => void): void {
	if (typeof PerformanceObserver === "undefined") return;
	try { const po = new PerformanceObserver(cb); po.observe(opts); observers.push(po); } catch { /* unsupported entry type */ }
}

export function initConsoleRum(opts: RumOptions = {}): () => void {
	if (typeof window === "undefined") return () => {};
	if (opts.resolveUrl) resolveEndpoint = opts.resolveUrl;
	if (initialized) return () => {};
	initialized = true;
	observe({ type: "largest-contentful-paint", buffered: true }, (l) => { const e = l.getEntries(); const last = e[e.length - 1]; if (last) pendingLcp = round2(last.startTime); });
	observe({ type: "event", buffered: true, durationThreshold: 40 } as PerformanceObserverInit, (l) => {
		for (const e of l.getEntries()) {
			const ev = e as PerformanceEntry & { interactionId?: number };
			if (ev.duration > 0 && (ev.interactionId === undefined || ev.interactionId > 0)) { const d = round2(ev.duration); if (pendingInp === null || d > pendingInp) pendingInp = d; }
		}
	});
	observe({ type: "longtask", buffered: true }, (l) => {
		for (const e of l.getEntries()) { if (e.duration > 50) { ltCount += 1; const d = round2(e.duration); if (d > ltMaxMs) ltMaxMs = d; ltTotalMs += d; } }
	});
	observe({ type: "resource", buffered: true }, (l) => { for (const e of l.getEntries()) ingestResourceEntry(e); });
	const onErr = (ev: ErrorEvent) => {
		if (!isBenignWindowErrorEvent(ev)) recordRumError("window.error", ev.error ?? ev.message, ev.filename, ev.lineno);
	};
	const onRej = (ev: PromiseRejectionEvent) => recordRumError("unhandledrejection", ev.reason);
	const onVis = () => {
		if (document.visibilityState === "hidden") {
			if (sseDisconnectedAt !== null) { sseDisconnectedAt = null; sseTimerPaused = true; }
			void flushConsoleRumNow(true);
		} else if (sseTimerPaused && typeof performance !== "undefined") {
			// Background suspension is outside the user's active wait. Restart the
			// reconnect stopwatch when the tab is usable again.
			sseDisconnectedAt = performance.now();
			sseTimerPaused = false;
		}
	};
	window.addEventListener("error", onErr); window.addEventListener("unhandledrejection", onRej); document.addEventListener("visibilitychange", onVis);
	flushTimer = setInterval(() => { void flushConsoleRumNow(false); }, opts.flushIntervalMs ?? FLUSH_INTERVAL_MS);
	return () => {
		if (flushTimer !== null) { clearInterval(flushTimer); flushTimer = null; }
		if (uxTimer !== null) { clearTimeout(uxTimer); uxTimer = null; }
		for (const po of observers.splice(0)) { try { po.disconnect(); } catch { /* ignore */ } }
		window.removeEventListener("error", onErr); window.removeEventListener("unhandledrejection", onRej); document.removeEventListener("visibilitychange", onVis);
		initialized = false; coldBootSent = false; sweptResourceIdx = 0; pendingLcp = null; pendingInp = null;
		ltCount = 0; ltMaxMs = 0; ltTotalMs = 0; visibleBanners = sseDisconnects = 0; activeDisconnect = lastBanner = lastDisconnect = undefined; sseDisconnectedAt = null; sseTimerPaused = false;
		issueSwitchMark = null;
		sseReconnects.length = 0; apiSamples.length = 0; uxSamples.length = 0; errCounts.clear(); seenResourceKeys.clear(); seenEntryObjs = new WeakSet();
	};
}

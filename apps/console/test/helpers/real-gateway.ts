import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const ISOLATED_ENV_KEYS = ["LEAF_STATE_DB", "LEAF_DATA_DIR", "LEAF_TRACES_DIR", "LEAF_KERNEL_SOCK", "LEAF_KERNEL_SOCKET", "LEAF_CTX_PROXY_SOCK", "LEAF_CTX_KERNEL_SOCK", "LEAF_SLOT_POOLS_FILE"] as const;

export type SqlParam = string | number | bigint | Uint8Array | null;
export interface KernelDbLike { raw: { prepare: (sql: string) => { run: (...p: SqlParam[]) => unknown; get: (...p: SqlParam[]) => unknown; all: (...p: SqlParam[]) => unknown[] } }; close: () => void; }
export interface GatewayStackPaths { dir: string; tmpDir: string; dbPath: string; tracesDir: string; uploadsDir: string; settingsPath: string; workDir: string; socketPath: string; }
export type CliOnboardingActionRunner = (spec: unknown, opts: unknown, callbacks: { onOutput: (chunk: string) => void; onFinish: (res: { ok: boolean; exitCode?: number | null }) => void }) => { cancel: () => void };
export interface StartRealGatewayOptions { prefix?: string; dir?: string; createWorkDir?: boolean; browserOrigin?: boolean; seed?: (db: KernelDbLike, paths: GatewayStackPaths) => void; gatewayOptions?: Record<string, unknown> | ((paths: GatewayStackPaths) => Record<string, unknown>); }
export interface GatewayStackLike extends GatewayStackPaths { db: KernelDbLike; baseUrl: string; port: number; cleanup: () => Promise<void>; }
export interface ActorRow { id: string; kind: string; name: string; status: string; hold_reason: string | null; status_line: string | null; model: string | null; updated_at: number; }
export interface InboxRow { seq: number; target_actor_id: string; sender_id: string; kind: string; ref_id: string | null; payload: string; dedup_key: string | null; drained_at: number | null; delivered_at: number | null; created_at: number; }
export type KernelActorKind = "root" | "worker" | "command";
export type KernelActorStatus = "idle" | "running" | "waiting" | "held" | "paused" | "stopped" | "exited" | "killed" | "closed";
export interface SeedActorInput { id: string; kind: KernelActorKind; name: string; status: KernelActorStatus; parentId?: string | null; holdReason?: string | null; statusLine?: string | null; model?: string | null; workDir?: string | null; issueId?: string | null; }
export interface HeldRequest { method: string; pathname: string; url: string; release: () => void; reject: (err: unknown) => void; }
export interface RouteHoldHandle { waitForRequest: (index?: number) => Promise<HeldRequest>; releaseNext: () => boolean; releaseAll: () => void; readonly pending: number; readonly count: number; dispose: () => void; }
export interface RealGatewayHarness {
	stack: GatewayStackLike; db: KernelDbLike; dir: string; homeDir: string; baseUrl: string; fetch: typeof fetch;
	requests: { method: string; pathname: string; status: number }[];
	holdRoute: (method: string, pathPattern: string | RegExp, opts?: { phase?: "request" | "response" }) => RouteHoldHandle;
	seedActor: (row: SeedActorInput) => void;
	getActor: (id: string) => ActorRow | undefined;
	listInbox: (opts?: { targetActorId?: string; refId?: string | null }) => InboxRow[];
	queryAll: <T = Record<string, unknown>>(sql: string, ...params: SqlParam[]) => T[];
	queryOne: <T = Record<string, unknown>>(sql: string, ...params: SqlParam[]) => T | undefined;
	clearOnboardingActions: () => void;
	cleanup: () => Promise<void>;
}

interface InternalHold { method: string; pattern: string | RegExp; phase: "request" | "response"; active: boolean; entries: { req: HeldRequest; settled: boolean }[]; waiters: { index: number; resolve: (req: HeldRequest) => void }[]; }

// Load the server graph with Node's native TypeScript loader after isolating
// the environment. Routing it through Vite's jsdom transforms can consume
// the entire test timeout before the first HTTP request.
const load = createRequire(path.resolve(import.meta.dirname, "../../../../package.json"));
function loadGatewayModules(): {
	startGatewayStack: (options: StartRealGatewayOptions & { kernelOptions?: Record<string, unknown> }) => Promise<GatewayStackLike>;
	clearCliOnboardingActionsForTests: () => void;
} {
	const { startGatewayStack } = load("./packages/gateway/test/helpers/stack.ts");
	const { clearCliOnboardingActionsForTests } = load("./packages/gateway/src/index.ts");
	return { startGatewayStack, clearCliOnboardingActionsForTests };
}

function assertIsolated(target: string): void {
	const norm = path.resolve(target);
	if (norm.startsWith("/var/lib/leaf") || norm.startsWith("/run/leaf")) throw new Error(`Live Leaf path forbidden in tests: ${norm}`);
}

async function sendToGateway(baseUrl: string, input: RequestInfo | URL, init?: RequestInit, browserOrigin = false): Promise<Response> {
	const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
	const parsed = new URL(raw, baseUrl), target = new URL(`${parsed.pathname}${parsed.search}`, baseUrl);
	const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
	const headers: Record<string, string> = {};
	const srcHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (srcHeaders) new Headers(srcHeaders).forEach((v, k) => { headers[k] = v; });
	if (browserOrigin) {
		if (!headers.origin) headers.origin = new URL(baseUrl).origin;
		if (!headers["sec-fetch-site"]) headers["sec-fetch-site"] = "same-origin";
	}
	const bodyBuf = init?.body == null ? undefined : typeof init.body === "string" ? Buffer.from(init.body, "utf8") : init.body instanceof Uint8Array ? Buffer.from(init.body) : init.body instanceof ArrayBuffer ? Buffer.from(init.body) : Buffer.from(await new Response(init.body).arrayBuffer());
	if (bodyBuf && !headers["content-length"]) headers["content-length"] = String(bodyBuf.byteLength);
	return new Promise<Response>((resolve, reject) => {
		const signal = init?.signal;
		if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
		const req = http.request(target, { method, headers }, (res) => {
			const chunks: Buffer[] = [];
			res.on("data", (c: Buffer) => chunks.push(c));
			res.on("end", () => {
				const outHeaders = new Headers();
				for (const [k, v] of Object.entries(res.headers)) { if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x)); else if (v !== undefined) outHeaders.set(k, v); }
				const status = res.statusCode ?? 500;
				resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: outHeaders }));
			});
			res.on("error", reject);
		});
		const onAbort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
		signal?.addEventListener("abort", onAbort, { once: true });
		req.on("error", (err) => { signal?.removeEventListener("abort", onAbort); reject(err); });
		req.on("close", () => signal?.removeEventListener("abort", onAbort));
		if (bodyBuf) req.write(bodyBuf);
		req.end();
	});
}

export async function startRealGatewayHarness(opts: StartRealGatewayOptions = {}): Promise<RealGatewayHarness> {
	const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix ?? "leaf-console-real-gw-"));
	const homeDir = path.join(dir, "home"), dbPath = path.join(dir, "state.db"), tracesDir = path.join(dir, "traces"), socketPath = path.join(dir, "kernel.sock");
	fs.mkdirSync(homeDir, { recursive: true });
	assertIsolated(dir); assertIsolated(dbPath); assertIsolated(socketPath);
	const savedEnv = new Map<string, string | undefined>();
	for (const key of Object.keys(process.env)) {
		if (key.startsWith("LEAF_")) {
			savedEnv.set(key, process.env[key]);
			delete process.env[key];
		}
	}
	for (const key of ISOLATED_ENV_KEYS) {
		if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
		delete process.env[key];
	}
	const restoreEnv = () => { for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
	const isolatedLeafEnv = { LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: socketPath, LEAF_KERNEL_SOCKET: socketPath };
	Object.assign(process.env, isolatedLeafEnv);

	let stack: GatewayStackLike, clearOnboardingActions: () => void;
	try {
		const mods = loadGatewayModules();
		clearOnboardingActions = mods.clearCliOnboardingActionsForTests;
		const baseEnv = { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin", ...isolatedLeafEnv };
		stack = await mods.startGatewayStack({
			...opts, dir, createWorkDir: opts.createWorkDir ?? true,
			kernelOptions: { dataDir: dir, authToken: null, env: baseEnv },
			gatewayOptions: (paths) => {
				const extra = typeof opts.gatewayOptions === "function" ? opts.gatewayOptions(paths) : (opts.gatewayOptions ?? {});
				const extraEnv = (extra.env && typeof extra.env === "object" ? extra.env : {}) as Record<string, string | undefined>;
				return { requireAuth: false, authToken: null, ...extra, env: { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin", LEAF_DATA_DIR: paths.dir, LEAF_STATE_DB: paths.dbPath, LEAF_TRACES_DIR: paths.tracesDir, LEAF_KERNEL_SOCK: paths.socketPath, LEAF_KERNEL_SOCKET: paths.socketPath, ...extraEnv } };
			},
		});
	} catch (err) { restoreEnv(); if (!opts.dir) fs.rmSync(dir, { recursive: true, force: true }); throw err; }

	const holds: InternalHold[] = [], requests: { method: string; pathname: string; status: number }[] = [];
	const matchHold = (method: string, pathname: string, phase: "request" | "response") =>
		holds.find((h) => h.active && h.phase === phase && (h.method === "*" || h.method === method) && (typeof h.pattern === "string" ? pathname === h.pattern : h.pattern.test(pathname)));
	const waitHold = (hold: InternalHold, method: string, pathname: string, url: string, signal?: AbortSignal | null) =>
		new Promise<void>((resolve, reject) => {
			if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
			const entry = { req: null as unknown as HeldRequest, settled: false };
			const done = (fn: () => void) => { if (!entry.settled) { entry.settled = true; signal?.removeEventListener("abort", onAbort); fn(); } };
			const onAbort = () => done(() => reject(signal?.reason ?? new DOMException("Aborted", "AbortError")));
			entry.req = { method, pathname, url, release: () => done(resolve), reject: (err) => done(() => reject(err)) };
			signal?.addEventListener("abort", onAbort, { once: true });
			const idx = hold.entries.push(entry) - 1;
			for (let i = hold.waiters.length - 1; i >= 0; i -= 1) if (hold.waiters[i]!.index === idx) hold.waiters.splice(i, 1)[0]!.resolve(entry.req);
		});

	const gwFetch: typeof fetch = async (input, init) => {
		const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const parsed = new URL(raw, stack.baseUrl), method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		const reqHold = matchHold(method, parsed.pathname, "request");
		if (reqHold) await waitHold(reqHold, method, parsed.pathname, parsed.href, init?.signal);
		const res = await sendToGateway(stack.baseUrl, input, init, opts.browserOrigin === true);
		requests.push({ method, pathname: parsed.pathname, status: res.status });
		const resHold = matchHold(method, parsed.pathname, "response");
		if (resHold) await waitHold(resHold, method, parsed.pathname, parsed.href, init?.signal);
		return res;
	};

	return {
		stack, db: stack.db, dir, homeDir, baseUrl: stack.baseUrl, fetch: gwFetch, requests, clearOnboardingActions,
		holdRoute: (method, pattern, holdOpts) => {
			const hold: InternalHold = { method: method.toUpperCase(), pattern, phase: holdOpts?.phase ?? "request", entries: [], waiters: [], active: true };
			holds.push(hold);
			return {
				waitForRequest: (index = 0) => hold.entries[index] ? Promise.resolve(hold.entries[index]!.req) : new Promise<HeldRequest>((resolve) => { hold.waiters.push({ index, resolve }); }),
				releaseNext: () => { const next = hold.entries.find((e) => !e.settled); if (!next) return false; next.req.release(); return true; },
				releaseAll: () => { for (const e of hold.entries) if (!e.settled) e.req.release(); },
				get pending() { return hold.entries.filter((e) => !e.settled).length; },
				get count() { return hold.entries.length; },
				dispose: () => { hold.active = false; for (const e of hold.entries) if (!e.settled) e.req.release(); },
			};
		},
		seedActor: (r) => { stack.db.raw.prepare("INSERT OR REPLACE INTO actors (id, kind, name, parent_id, project_id, status, hold_reason, status_line, model, work_dir, issue_id, budget_cents, spent_cents, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 0, 0, ?)").run(r.id, r.kind, r.name, r.parentId ?? null, r.status, r.holdReason ?? null, r.statusLine ?? null, r.model ?? null, r.workDir ?? stack.workDir, r.issueId ?? null, Date.now()); },
		getActor: (id) => stack.db.raw.prepare("SELECT id, kind, name, status, hold_reason, status_line, model, updated_at FROM actors WHERE id = ?").get(id) as ActorRow | undefined,
		listInbox: (f) => {
			const c: string[] = [], p: SqlParam[] = [];
			if (f?.targetActorId !== undefined) { c.push("target_actor_id = ?"); p.push(f.targetActorId); }
			if (f?.refId !== undefined) { c.push(f.refId === null ? "ref_id IS NULL" : "ref_id = ?"); if (f.refId !== null) p.push(f.refId); }
			return stack.db.raw.prepare(`SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, dedup_key, drained_at, delivered_at, created_at FROM inbox ${c.length ? `WHERE ${c.join(" AND ")}` : ""} ORDER BY seq ASC`).all(...p) as InboxRow[];
		},
		queryAll: <T = Record<string, unknown>>(sql: string, ...params: SqlParam[]) => stack.db.raw.prepare(sql).all(...params) as T[],
		queryOne: <T = Record<string, unknown>>(sql: string, ...params: SqlParam[]) => stack.db.raw.prepare(sql).get(...params) as T | undefined,
		cleanup: async () => { for (const h of holds) { h.active = false; for (const e of h.entries) if (!e.settled) e.req.release(); } clearOnboardingActions(); await stack.cleanup(); restoreEnv(); if (!opts.dir) fs.rmSync(dir, { recursive: true, force: true }); },
	};
}

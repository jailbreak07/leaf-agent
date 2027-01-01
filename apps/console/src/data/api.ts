/** Gateway HTTP client (Layer 1): supports embedded same-origin and decoupled `leaf-api-base` / `VITE_API_BASE`. */
import { ApiError } from "../core/protocol/types.ts";
import { asRecord, createAbortError, errorMessage, isLoopbackApiTarget, raceWithAbort, resolveApiFetchCredentials, resolveApiUrl } from "../core/state/utils.ts";
import { downloadText } from "./download.ts";
export { resolveApiUrl };

interface ApiFetchInit {
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal;
	dbEpoch?: string; keepalive?: boolean; click?: string; reauth?: boolean; fetchImpl?: typeof fetch; onResponse?: (res: Response) => void;
	timeoutMs?: number;
}
type AuthRequiredHandler = (reason?: string) => void;
let authRequiredHandler: AuthRequiredHandler | null = null;
const onWinAuth = (ev: Event) => authRequiredHandler?.((ev as CustomEvent<string | undefined>).detail);
export function setAuthRequiredHandler(handler: AuthRequiredHandler | null): void {
	authRequiredHandler = handler;
	if (typeof window !== "undefined") { window.removeEventListener("leaf:auth-required", onWinAuth); if (handler) window.addEventListener("leaf:auth-required", onWinAuth); }
}
export function clearAuthRequiredHandler(handler?: AuthRequiredHandler | null): void { if (!handler || authRequiredHandler === handler) setAuthRequiredHandler(null); }
export function notifyAuthIf401(status: number, url?: string, reason?: string): void {
	if (status === 401 && (!url || typeof location === "undefined" || resolveApiFetchCredentials(url) !== "omit")) authRequiredHandler?.(reason);
}

// Translate at the presentation boundary. Retry/cancellation logic still needs
// the original status, code and message from the server.
export function composerRequestError(err: unknown, fallback: string): string {
	if (!(err instanceof ApiError)) return errorMessage(err, fallback);
	if (err.status === 401) return "登录状态已失效，请刷新页面重新登录后重试";
	if (err.status === 403 && !["FORBIDDEN", "PERMISSION_DENIED"].includes(err.code.toUpperCase())) return "请求被网关安全策略拦截（403），请检查反向代理配置或刷新页面重试";
	if (err.status === 409 && err.code !== "WORKSPACE_BUDGET_EXCEEDED") return "页面状态已更新，请刷新页面后重试";
	if (err.status === 413) return "文件超出服务端上限，请重试";
	if (err.status >= 500 && !/[\u4e00-\u9fff]/.test(err.message)) return "服务暂时不可用，请稍后重试";
	const message = errorMessage(err, fallback);
	return /[\u4e00-\u9fff]/.test(message) ? message : fallback;
}

export function parseRetryAfterMs(raw: string | null | undefined): number | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const sec = Number(trimmed);
	const ms = Number.isFinite(sec) ? sec * 1000 : Date.parse(trimmed) - Date.now();
	return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export function throwHttpError(res: Response, parsed: unknown, fallbackMessage: string, reauth = true): never {
	const obj = asRecord(parsed), errObj = asRecord(obj?.error), str = (...v: unknown[]) => v.find((x): x is string => typeof x === "string" && x.length > 0);
	const code = str(obj?.code, errObj?.code) ?? `http_${res.status}`, message = str(obj?.error, errObj?.message, obj?.message, obj?.detail, obj?.reason) ?? fallbackMessage;
	if (res.status === 401 && reauth) authRequiredHandler?.(message);
	const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
	throw new ApiError(message, { status: res.status, code, details: obj ?? parsed, retryAfterMs });
}

// Fetch's Response.text() always uses UTF-8, even for a raw file with a declared charset.
export async function readResponseText(res: Response): Promise<string> {
	const charset = /;\s*charset\s*=\s*"?([^\s;"]+)/i.exec(res.headers.get("content-type") ?? "")?.[1];
	if (!charset || charset.toLowerCase() === "utf-8") return res.text();
	return new TextDecoder(charset).decode(await res.arrayBuffer());
}

export async function readResponseBody(res: Response, isJson: boolean, signal?: AbortSignal): Promise<unknown> {
	const cancel = () => { void res.body?.cancel().catch(() => {}); };
	if (signal?.aborted) { cancel(); throw signal.reason ?? createAbortError(); }
	const read = (isJson ? res.json() : readResponseText(res)).catch(() => (isJson ? null : ""));
	return signal ? raceWithAbort(read, signal, cancel) : read;
}

export async function apiFetch<T>(path: string, init: ApiFetchInit = {}): Promise<T> {
	const headers: Record<string, string> = { accept: "application/json", ...(init.headers ?? {}) };
	if ((init.method ?? "GET") !== "GET")
		try {
			// A send belongs to the workspace that produced its draft, even if a
			// different tab has already changed (or disabled) shared storage.
			const dbEpoch = init.dbEpoch ?? globalThis.localStorage?.getItem("leaf.workspace.dbEpoch");
			if (dbEpoch && !Object.keys(headers).some(k => k.toLowerCase() === "x-leaf-db-epoch")) headers["x-leaf-db-epoch"] = dbEpoch;
		} catch { /* storage can be unavailable in embedded or privacy modes */ }
	let bodyPayload: BodyInit | undefined;
	if (init.body !== undefined) {
		if (typeof init.body === "string" || init.body instanceof FormData || init.body instanceof Blob) bodyPayload = init.body;
		else { headers["content-type"] = headers["content-type"] ?? "application/json"; bodyPayload = JSON.stringify(init.body); }
	}
	if (init.click) headers["x-leaf-click"] = init.click;
	const method = init.method ?? "GET";
	// Preserve the caller's dispatch and upload deadlines, including the retry UI.
	const binaryUpload = bodyPayload instanceof Blob || bodyPayload instanceof FormData;
	const timeoutMs = init.timeoutMs ?? (binaryUpload ? 60_000 : 30_000);
	const mutation = method !== "GET" ? new AbortController() : undefined;
	const parentAbort = () => mutation?.abort(init.signal?.reason);
	const offline = () => mutation?.abort(new Error("Network request failed (offline)"));
	let timer: ReturnType<typeof setTimeout> | undefined;
	const network = mutation && typeof window !== "undefined" && !isLoopbackApiTarget(path) ? window : undefined;
	if (mutation) {
		if (init.signal?.aborted) parentAbort();
		else init.signal?.addEventListener("abort", parentAbort, { once: true });
		network?.addEventListener("offline", offline);
		if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
			timer = setTimeout(() => mutation.abort(new Error(`Network request failed: timed out after ${timeoutMs}ms`)), timeoutMs);
		}
	}
	const requestSignal = mutation?.signal ?? init.signal;
	try {
		mutation?.signal.throwIfAborted();
		const request = (init.fetchImpl ?? fetch)(resolveApiUrl(path), {
			method, credentials: "include", keepalive: init.keepalive, signal: requestSignal, headers, body: bodyPayload,
		});
		const res = mutation ? await raceWithAbort(request, mutation.signal) : await request;
		init.onResponse?.(res);
		if (res.status === 204) return undefined as T;
		const ct = res.headers.get("content-type") ?? "", parsed = await readResponseBody(res, ct.includes("application/json"), requestSignal);
		if (!res.ok) throwHttpError(res, parsed, `Request failed (${res.status})`, init.reauth !== false);
		return parsed as T;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (mutation) init.signal?.removeEventListener("abort", parentAbort);
		network?.removeEventListener("offline", offline);
	}
}

interface SessionInfo { signedIn: boolean; needSignIn: boolean; mode: string; role: string; }
interface SignInResponse { ok: true; session?: SessionInfo; token?: string; key?: string; expiresAt?: number; }
export const fetchSession = (fetchImpl?: typeof fetch, signal?: AbortSignal) => apiFetch<SessionInfo>("/api/session", { reauth: false, fetchImpl, signal });
export const signInWithPassphrase = (passphrase: string) => apiFetch<SignInResponse>("/api/session", { method: "POST", reauth: false, keepalive: true, body: { passphrase: passphrase.trim() } });
export const signOutSession = (fetchImpl?: typeof fetch) => apiFetch<{ ok: boolean }>("/api/session", { method: "DELETE", reauth: false, keepalive: true, click: "signout", fetchImpl });

export async function fetchDiagnostics(fetchImpl?: typeof fetch) {
	const result = await apiFetch<{ text: string }>("/api/diagnostics/export", { fetchImpl });
	if (typeof result?.text !== "string" || !result.text) throw new Error("诊断日志为空");
	return result.text;
}

export async function downloadDiagnostics(fetchImpl?: typeof fetch) {
	const now = new Date(), two = (n: number) => String(n).padStart(2, "0");
	const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(two).join("");
	const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join("");
	return downloadText(`leaf-diagnostics-${date}-${time}.txt`, await fetchDiagnostics(fetchImpl));
}

// Issue detail uses bare inbox sequences, while the feed prefixes them with "inbox:".
export const historyInboxSeq = (id: string) => /^(?:inbox:)?([1-9]\d*)$/.exec(id)?.[1];
export const dbEpochQuery = (dbEpoch?: string) => dbEpoch ? `&dbEpoch=${encodeURIComponent(dbEpoch)}` : "";
export async function deleteHistory(kind: "issue" | "message", id: string, dbEpoch: string | undefined, fetchImpl?: typeof fetch) {
	const seq = kind === "message" && historyInboxSeq(id), path = seq ? `inbox/${seq}` : `${kind}s/${encodeURIComponent(id)}`;
	try {
		const result = await apiFetch<{ ok: boolean }>(`/api/${path}?confirm=true${dbEpochQuery(dbEpoch)}`, { method: "DELETE", fetchImpl });
		if (result?.ok !== true) throw new Error();
	} catch (err) {
		const status = err instanceof ApiError ? err.status : 0;
		if (status === 409) throw new Error("工作区已变更，请刷新后重新确认删除");
		throw new Error(status === 403 ? "无权删除或该记录受系统保护" : status === 404 ? "记录不存在" : "删除失败，请稍后重试");
	}
}

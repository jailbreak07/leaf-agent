import { ApiError } from "@/core/protocol/types.ts";
import type { LocalImageDimensions } from "@/core/state/local-blob-cache.ts";
import { createAbortError, raceWithAbort } from "@/core/state/utils.ts";
import { notifyAuthIf401, parseRetryAfterMs, resolveApiUrl } from "./api.ts";
import { maybePrecompressComposerImage } from "./precompress-image.ts";
import { PRECOMPRESS_MAX_BYTES } from "./upload-attachment.ts";

function createDecodePool(max: number) {
	let active = 0;
	const waiters = new Set<() => void>();
	return async function run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T | undefined> {
		if (signal.aborted) return;
		if (active < max) active++;
		else {
			const acquired = await new Promise<boolean>(resolve => {
				const cancel = () => { waiters.delete(start); resolve(false); };
				const start = () => { waiters.delete(start); signal.removeEventListener("abort", cancel); resolve(true); };
				waiters.add(start);
				signal.addEventListener("abort", cancel, { once: true });
			});
			if (!acquired) return;
		}
		try { if (!signal.aborted) return await work(); }
		finally { const next = waiters.values().next().value; if (next) next(); else active--; }
	};
}

const touchDecode = createDecodePool(1), desktopDecode = createDecodePool(2);
function isCoarsePointerDevice(): boolean {
	try { return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches; } catch { return false; }
}
async function precompress(file: File, signal: AbortSignal) {
	if (!signal.aborted) return maybePrecompressComposerImage(file, signal, PRECOMPRESS_MAX_BYTES);
}

export async function decodeComposerImage(file: File, parentSignal: AbortSignal): Promise<{ file: File; dimensions?: LocalImageDimensions } | undefined> {
	const decode = new AbortController(), cancel = () => decode.abort();
	parentSignal.addEventListener("abort", cancel);
	const deadline = setTimeout(cancel, 10_000);
	try {
		const work = () => raceWithAbort(precompress(file, decode.signal), decode.signal);
		return await (isCoarsePointerDevice() ? touchDecode : desktopDecode)(decode.signal, work).catch(() => undefined);
	} finally {
		clearTimeout(deadline);
		parentSignal.removeEventListener("abort", cancel);
	}
}

export function uploadWithProgressXhr(endpoint: string, headers: Record<string, string>, body: File, signal: AbortSignal, onProgress: () => void): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const url = resolveApiUrl(endpoint), xhr = new XMLHttpRequest();
		let settled = false;
		const finish = (fn: (value?: unknown) => void, value?: unknown) => { if (settled) return; settled = true; signal.removeEventListener("abort", abort); fn(value); };
		const abort = () => { try { xhr.abort(); } catch { /* already closed */ } finish(reject, signal.reason ?? createAbortError()); };
		xhr.open("POST", url, true);
		xhr.withCredentials = true;
		xhr.setRequestHeader("accept", "application/json");
		try {
			const dbEpoch = globalThis.localStorage?.getItem("leaf.workspace.dbEpoch");
			if (dbEpoch) xhr.setRequestHeader("x-leaf-db-epoch", dbEpoch);
		} catch { /* storage unavailable */ }
		for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
		xhr.upload.onprogress = (event) => { if (event.lengthComputable ? event.loaded > 0 : true) onProgress(); };
		xhr.onload = () => {
			const text = xhr.responseText || "";
			let parsed: unknown = text;
			try { parsed = text ? JSON.parse(text) : null; } catch { /* preserve text for error mapper */ }
			if (xhr.status >= 200 && xhr.status < 300) finish(resolve, parsed);
			else {
				const details = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
				const code = typeof details?.code === "string" ? details.code : `http_${xhr.status}`;
				const message = typeof details?.error === "string" ? details.error : typeof details?.message === "string" ? details.message : `HTTP ${xhr.status}`;
				let retryAfterHeader: string | null = null;
				try { retryAfterHeader = xhr.getResponseHeader?.("retry-after") ?? null; } catch { /* header inaccessible */ }
				const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
				finish(reject, new ApiError(message, { status: xhr.status, code, details, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }));
				notifyAuthIf401(xhr.status, url, message);
			}
		};
		xhr.onerror = () => finish(reject, new Error("network error"));
		xhr.onabort = () => { if (!signal.aborted) finish(reject, new Error("upload aborted")); };
		signal.addEventListener("abort", abort, { once: true });
		try { xhr.send(body); } catch (err) { finish(reject, err); }
	});
}

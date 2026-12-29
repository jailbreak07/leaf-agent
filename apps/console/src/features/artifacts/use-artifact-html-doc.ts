import { injectArtifactHostRuntime, refreshArtifactTheme } from "@/core/security/artifact-host-inject.ts";
import { isAbortError, isTrustedApiUrl } from "@/core/state/utils.ts";
import { fetchArtifactHtmlDoc, htmlProbeCacheKey, isHtmlVersionFresh } from "@/data/artifact-html-fetch.ts";
import { htmlDocCacheKey } from "@/data/artifact-titles.ts";
import type { ColdCache } from "@/data/cold-cache.ts";
import { useEffect, useMemo, useState } from "react";

type HtmlDocState = { status: "idle" }
	| { status: "loading" | "not_found"; url: string; nonce: number; version?: string | number }
	| { status: "error"; url: string; nonce: number; version?: string | number; error: string; isDirectory?: boolean }
	| { status: "ready"; url: string; nonce: number; version?: string | number; srcDoc?: string };

export function useArtifactHtmlDoc(
	htmlUrl: string | null,
	opts: { cache: ColdCache; fetchImpl?: typeof fetch; reloadNonce?: number; version?: string | number; detectNotFound?: boolean },
): { pending: boolean; srcDoc?: string; notFound?: boolean; error?: string; isDirectory?: boolean } {
	const { cache, fetchImpl, reloadNonce = 0, version, detectNotFound = false } = opts;
	const [state, setState] = useState<HtmlDocState>({ status: "idle" });
	const fetcher = fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
	const canFetch = Boolean(htmlUrl && fetcher && isTrustedApiUrl(htmlUrl));
	const docKey = htmlUrl ? htmlDocCacheKey(htmlUrl) : "", probeKey = htmlUrl ? htmlProbeCacheKey(htmlUrl) : "";
	const cached = canFetch && reloadNonce === 0 && isHtmlVersionFresh(cache, docKey, version) ? cache.peek<string>(docKey) : undefined;
	const syncCachedDoc = useMemo(() => cached && refreshArtifactTheme(cached), [cached]);
	const syncNotFound = canFetch && reloadNonce === 0 && !syncCachedDoc && detectNotFound && isHtmlVersionFresh(cache, probeKey, version) && cache.peek<"ok" | "not_found">(probeKey) === "not_found";
	useEffect(() => {
		if (!htmlUrl || !canFetch || !fetcher) { setState({ status: "idle" }); return; }
		if (syncCachedDoc) {
			if (cached && syncCachedDoc !== cached) cache.set(docKey, syncCachedDoc, cache.getEtag(docKey), version, 8 * 60_000);
			setState((prev) => (prev.status === "ready" && prev.url === htmlUrl && prev.nonce === reloadNonce && prev.version === version && prev.srcDoc === syncCachedDoc
				? prev : { status: "ready", url: htmlUrl, nonce: reloadNonce, version, srcDoc: syncCachedDoc }));
			return;
		}
		if (syncNotFound) { setState({ status: "not_found", url: htmlUrl, nonce: reloadNonce, version }); return; }
		const controller = new AbortController();
		setState((prev) => prev.status === "ready" && prev.url === htmlUrl && prev.version !== version && !reloadNonce
			? prev : { status: "loading", url: htmlUrl, nonce: reloadNonce, version });
		fetchArtifactHtmlDoc(htmlUrl, { cache, fetchImpl: fetcher, signal: controller.signal, bypassInFlight: reloadNonce > 0, version, inject: injectArtifactHostRuntime })
			.then((res) => {
				if (controller.signal.aborted) return;
				if (res.status === "not_found" && detectNotFound) { cache.set(probeKey, "not_found", undefined, version); setState({ status: "not_found", url: htmlUrl, nonce: reloadNonce, version }); return; }
				if (res.status !== "ready") { setState({ status: "error", url: htmlUrl, nonce: reloadNonce, version, error: res.error, ...(res.isDirectory ? { isDirectory: res.isDirectory } : {}) }); return; }
				if (detectNotFound) cache.set(probeKey, "ok", undefined, version);
				setState({ status: "ready", url: htmlUrl, nonce: reloadNonce, version, ...(res.srcDoc ? { srcDoc: res.srcDoc } : {}) });
			})
			.catch((err: unknown) => {
				if (!controller.signal.aborted && !isAbortError(err)) setState({ status: "error", url: htmlUrl, nonce: reloadNonce, version, error: "网络连接异常，无法加载交付物，请点击重试" });
			});
		return () => controller.abort();
	}, [htmlUrl, canFetch, fetcher, cache, docKey, cached, reloadNonce, version, detectNotFound, syncCachedDoc, syncNotFound, probeKey]);

	if (!htmlUrl || !canFetch) return { pending: false };
	if (syncCachedDoc) return { pending: false, srcDoc: syncCachedDoc };
	if (syncNotFound) return { pending: false, notFound: true };
	if (state.status !== "idle" && state.status !== "loading" && state.url === htmlUrl && state.nonce === reloadNonce && state.version === version) {
		if (state.status === "not_found") return { pending: false, notFound: true };
		if (state.status === "error") return { pending: false, error: state.error, isDirectory: state.isDirectory };
		return { pending: false, srcDoc: state.status === "ready" ? state.srcDoc : undefined };
	}
	return { pending: true, srcDoc: state.status === "ready" && state.url === htmlUrl && state.version !== version && !reloadNonce ? state.srcDoc : undefined };
}

// @vitest-environment jsdom
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { validateOpenLink } from "@/core/security/frame-bridge.ts";
import { clearLocalBlobCache, registerLocalBlob } from "@/core/state/local-blob-cache.ts";
import {
	getApiBase,
	isTrustedApiUrl,
	isTrustedDeliverableUrl,
	resolveApiFetchCredentials,
	resolveApiPathUrl,
	resolveApiUrl,
} from "@/core/state/utils.ts";
import { htmlDocCacheKey, prefetchArtifactHtmlDoc } from "@/data/artifact-html-cache.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const GATEWAY_BASE = "https://gw.example.com";
const RAW_HTML_WITH_CAP_BASE =
	"<!doctype html><html><head><base href=\"/api/deliverables/deliver%2Fboard.html/1/page/" +
		"cap_abc123/\"><title>决策板</title></head><body><h1>独立部署交付物</h1></body></html>";

function setApiBaseMeta(content: string | null) {
	document.querySelector('meta[name="leaf-api-base"]')?.remove();
	if (content !== null) {
		const meta = document.createElement("meta");
		meta.name = "leaf-api-base";
		meta.content = content;
		document.head.appendChild(meta);
	}
}

async function flush(rounds = 8) {
	for (let i = 0; i < rounds; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
}

describe("Console decoupled API base (leaf-api-base / VITE_API_BASE) regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		setApiBaseMeta(null);
		clearLocalBlobCache();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		setApiBaseMeta(null);
		clearLocalBlobCache();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("validates API base config (leaf-api-base & VITE_API_BASE) and enforces strict origin/subpath security boundaries",
		() => {
		setApiBaseMeta("https://gw.example.com/");
		expect(getApiBase()).toBe("https://gw.example.com");
		expect(resolveApiUrl("/api/deliverables/a/1/page")).toBe("https://gw.example.com/api/deliverables/a/1/page");
		expect(isTrustedApiUrl("https://gw.example.com/api/deliverables/a/1/page")).toBe(true);
		expect(isTrustedDeliverableUrl("https://gw.example.com/api/deliverables/a/1/page")).toBe(true);
		expect(resolveApiFetchCredentials("https://gw.example.com/api/deliverables/a/1/page")).toBe("include");
		expect(resolveApiFetchCredentials("/api/deliverables/a/1/page")).toBe("same-origin");

		// Untrusted origins, subdomain spoofing, scheme downgrade, port mismatch, and path traversal MUST fail closed
		for (const bad of [
			"https://evil.example/api/deliverables/a/1/page",
			"https://gw.example.com.evil.com/api/deliverables/a/1/page",
			"http://gw.example.com/api/deliverables/a/1/page",
			"https://gw.example.com:8443/api/deliverables/a/1/page",
			"javascript:alert(1)",
			"//evil.example/api/deliverables/a/1/page",
			"/\\evil.example/api/deliverables/a/1/page",
		]) {
			expect(isTrustedApiUrl(bad)).toBe(false);
			expect(isTrustedDeliverableUrl(bad)).toBe(false);
			expect(resolveApiFetchCredentials(bad)).toBe("omit");
		}
		expect(isTrustedDeliverableUrl("https://gw.example.com/api/deliverables/../../secrets")).toBe(false);
		expect(isTrustedDeliverableUrl("/api/deliverables/../../secrets")).toBe(false);

		// Subpath gateway deployment restricts trusted URLs to the configured subpath
		setApiBaseMeta("https://gw.example.com/leaf/");
		expect(getApiBase()).toBe("https://gw.example.com/leaf");
		expect(isTrustedApiUrl("https://gw.example.com/leaf/api/deliverables/a/1/page")).toBe(true);
		expect(isTrustedDeliverableUrl("https://gw.example.com/leaf/api/deliverables/a/1/page")).toBe(true);
		expect(isTrustedApiUrl("https://gw.example.com/other/api/deliverables/a/1/page")).toBe(false);
		expect(isTrustedApiUrl("https://gw.example.com/leaf-other/api/deliverables/a/1/page")).toBe(false);
		expect(isTrustedDeliverableUrl("https://gw.example.com/api/deliverables/a/1/page")).toBe(false);

		// Malformed / unsafe leaf-api-base meta values fail closed to ""
		for (const unsafeBase of ["javascript:alert(1)", "//evil.example", "/\\evil.example",
			"https://gw.example.com?q=1", "data:text/html,x"]) {
			setApiBaseMeta(unsafeBase);
			expect(getApiBase()).toBe("");
		}

		// Falls back to VITE_API_BASE when meta tag is absent
		setApiBaseMeta(null);
		vi.stubEnv("VITE_API_BASE", "https://vite-gw.example.com/");
		expect(getApiBase()).toBe("https://vite-gw.example.com");
		expect(resolveApiPathUrl("/api/attachments/shot.png")).toBe("https://vite-gw.example.com/api/attachments/shot.png");
		expect(resolveApiPathUrl("/assets/logo.png")).toBe("/assets/logo.png");
		expect(resolveApiPathUrl("/api/../secret")).toBe("/api/../secret");
	});

	it(
		"resolves Markdown file new-tab links, legacy/uploaded attachment images, API links, and " +
			"composer thumbnails via apiBase",
		() => {
		setApiBaseMeta(`${GATEWAY_BASE}/`);
		registerLocalBlob("/api/images/local-blob", "blob:https://console.local/uuid-1");

		const source = [
			"![[/tmp/example-workspace/deliver/report.html]]",
			"![[docs/spec.md]]",
			"[image: legacy-shot.png](attachments/legacy-shot.png)",
			"![server-img](/api/images/sha-remote)",
			"![local-img](/api/images/local-blob)",
			"![console-asset](/assets/logo.png)",
			"[uploaded-file](/api/files/file-42)",
			"[console-route](/about)",
			"[external](https://example.com/docs)",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={source} />);
		});

		const htmlOpenTab = container.querySelector<HTMLAnchorElement>(
			'[data-ref-embed-card="/tmp/example-workspace/deliver/report.html"] [data-ref-action="open-tab"]');
		const mdOpenTab = container.querySelector<HTMLAnchorElement>(
			'[data-ref-embed-card="docs/spec.md"] [data-ref-action="open-tab"]');
		expect(htmlOpenTab?.getAttribute("href")).toBe(
			`${GATEWAY_BASE}/api/deliverables/%2Ftmp%2Fexample-workspace%2Fdeliver%2Freport.html/1/page?standalone=1`);
		expect(mdOpenTab?.getAttribute("href")).toBe(`${GATEWAY_BASE}/api/deliverables/docs%2Fspec.md/1/page?standalone=1`);

		const imgs = [...container.querySelectorAll<HTMLImageElement>("img")].map((el) => ({ alt: el.alt,
			src: el.getAttribute("src") }));
		expect(imgs).toEqual([
			{ alt: "legacy-shot.png", src: `${GATEWAY_BASE}/api/attachments/legacy-shot.png` },
			{ alt: "server-img", src: `${GATEWAY_BASE}/api/images/sha-remote` },
			{ alt: "local-img", src: "blob:https://console.local/uuid-1" },
			{ alt: "console-asset", src: "/assets/logo.png" },
		]);

		const anchors = [...container.querySelectorAll<HTMLAnchorElement>("p a")].map((el) => ({
			text: el.textContent, href: el.getAttribute("href") }));
		expect(anchors).toEqual([
			{ text: "uploaded-file", href: `${GATEWAY_BASE}/api/files/file-42` },
			{ text: "console-route", href: "/about" },
			{ text: "external", href: "https://example.com/docs" },
		]);

		// Persisted ChatComposer image attachment thumbnail also resolves /api/images/... against apiBase
		act(() => {
			root.render(
				<ChatComposer
					textareaRef={createRef<HTMLTextAreaElement>()}
					draft=""
					issueTag={null}
					error={null}
					attachments={[{ id: "att-1", kind: "image", name: "shot.png", url: "/api/images/sha-persisted" }]}
					onDraftChange={() => {}}
					onSend={() => {}}
				/>,
			);
		});
		const thumb = container.querySelector<HTMLImageElement>('[data-composer-attachment="att-1"] img');
		expect(thumb?.getAttribute("src")).toBe(`${GATEWAY_BASE}/api/images/sha-persisted`);
	});

	it("probes deliverable images and HTML 404/directory states with include credentials in decoupled mode", async () => {
		setApiBaseMeta(GATEWAY_BASE);
		const calls: Array<{ url: string; method?: string; credentials?: RequestCredentials }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, method: init?.method, credentials: init?.credentials });
			if (url.includes("missing.png")) return new Response("", { status: 404 });
			if (url.includes("ok.png")) return new Response("", { status: 200 });
			if (url.includes("missing.html")) {
				return new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404, headers: {
					"content-type": "application/json" } });
			}
			if (url.includes("sub-dir")) {
				return new Response(JSON.stringify({ code: "NOT_REGULAR_FILE", error: "is a directory" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(RAW_HTML_WITH_CAP_BASE, { status: 200, headers: {
				"content-type": "text/html; charset=utf-8" } });
		}) as unknown as typeof fetch;

		// 1. Missing image deliverable -> HEAD probe fires with credentials: "include" -> renders not_found state
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "img-404", kind: "image", label: "missing.png", path: "deliver/missing.png" }}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(calls[0]).toEqual({
			url: `${GATEWAY_BASE}/api/deliverables/deliver%2Fmissing.png/1/raw`,
			method: "HEAD",
			credentials: "include",
		});
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

		// 2. Existing image deliverable -> HEAD probe succeeds -> renders resolved cross-origin Gateway <img>
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "img-ok", kind: "image", label: "ok.png", path: "deliver/ok.png" }}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(container.querySelector("img")?.getAttribute("src")).toBe(
			`${GATEWAY_BASE}/api/deliverables/deliver%2Fok.png/1/raw`);

		// 3. Missing HTML deliverable -> GET with credentials: "include" -> renders not_found state
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "html-404", kind: "html", label: "missing.html", path: "deliver/missing.html" }}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(calls.find((c) => c.url.includes("missing.html"))).toEqual({
			url: `${GATEWAY_BASE}/api/deliverables/deliver%2Fmissing.html/1/page`,
			method: "GET",
			credentials: "include",
		});
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

		// 4. Directory HTML deliverable -> renders directory state instead of broken iframe
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "html-dir", kind: "html", label: "sub-dir", path: "deliver/sub-dir" }}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(container.querySelector("[data-artifact-directory]")).not.toBeNull();
		expect(container.querySelector("iframe")).toBeNull();
	});

	it(
		"injects sandboxed HTML host runtime (srcDoc + leafBridge + Gateway base/CSP) in decoupled " +
			"mode and blocks untrusted origins/redirects",
		async () => {
		setApiBaseMeta(GATEWAY_BASE);
		const cache = new ColdCache();
		const requests: Array<{ url: string; credentials?: RequestCredentials }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			requests.push({ url, credentials: init?.credentials });
			if (url.includes("redirect-evil.html")) {
				const res = new Response(RAW_HTML_WITH_CAP_BASE, { status: 200, headers: { "content-type": "text/html" } });
				Object.defineProperty(res, "url", { value: "https://evil.invalid/phish.html" });
				return res;
			}
			const res = new Response(RAW_HTML_WITH_CAP_BASE, { status: 200, headers: {
				"content-type": "text/html; charset=utf-8" } });
			Object.defineProperty(res, "url", { value: url });
			return res;
		}) as unknown as typeof fetch;

		const tab: WireArtifactTab = { id: "h-decoupled", kind: "html", label: "board.html", path: "deliver/board.html" };
		act(() => {
			root.render(<ArtifactViewer tab={tab} issueId="I4272" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flush();

		const iframe = container.querySelector("iframe")!;
		expect(iframe).not.toBeNull();
		expect(iframe.hasAttribute("src")).toBe(false);
		expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
		expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
		const srcdoc = iframe.getAttribute("srcdoc") ?? "";
		expect(srcdoc).toContain('<script data-leaf-artifact-bridge="1">');
		expect(srcdoc).toContain("window.leafBridge");
		expect(srcdoc).toContain('<style data-leaf-artifact-base="1">');
		expect(srcdoc).toContain(
			`script-src 'unsafe-inline' ${GATEWAY_BASE}/api/deliverables/deliver%2Fboard.html/1/page/cap_abc123/ ${GATEWAY_BASE}/artifact-libs/`,
		);
		expect(srcdoc).not.toMatch(new RegExp(`script-src[^;]*${GATEWAY_BASE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|;|$)`));
		expect(srcdoc).toContain("connect-src 'none'");
		expect(srcdoc).toContain(`<base href="${GATEWAY_BASE}/api/deliverables/deliver%2Fboard.html/1/page/cap_abc123/">`);
		expect(srcdoc).toContain("<h1>独立部署交付物</h1>");
		expect(requests[0]).toEqual({
			url: `${GATEWAY_BASE}/api/deliverables/deliver%2Fboard.html/1/page`,
			credentials: "include",
		});

		// Copy raw HTML uses credentials: "include" against trusted Gateway raw URL
		const clipboardWrite = vi.fn(async () => undefined);
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboardWrite } });
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-artifact-copy]")?.click();
		});
		await flush();
		expect(requests.find((r) => r.url.endsWith("/1/raw"))).toEqual({
			url: `${GATEWAY_BASE}/api/deliverables/deliver%2Fboard.html/1/raw`,
			credentials: "include",
		});

		// Prefetch works for configured Gateway origin and ignores untrusted third-party URLs
		const prefetchUrl = `${GATEWAY_BASE}/api/deliverables/deliver%2Fprefetch.html/1/page`;
		prefetchArtifactHtmlDoc(prefetchUrl, { cache, fetchImpl });
		prefetchArtifactHtmlDoc("https://evil.example/api/deliverables/deliver%2Fx.html/1/page", { cache, fetchImpl });
		await flush();
		expect(cache.peek<string>(htmlDocCacheKey(prefetchUrl))).toContain("window.leafBridge");
		expect(requests.some((r) => r.url.includes("evil.example"))).toBe(false);

		// Redirect from Gateway to untrusted origin MUST NOT inline srcDoc
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "h-redir", kind: "html", label: "redirect-evil.html", path: "deliver/redirect-evil.html" }}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		const redirFrame = container.querySelector("iframe")!;
		expect(redirFrame.hasAttribute("srcdoc")).toBe(false);
		expect(redirFrame.getAttribute("src")).toBe(`${GATEWAY_BASE}/api/deliverables/deliver%2Fredirect-evil.html/1/page?frame=1`);

		// Untrusted third-party URL tab with /api/deliverables/ in its path MUST NOT be fetched or injected
		const beforeCount = requests.length;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "h-evil", kind: "html", label: "evil.html", url: "https://evil.example/api/deliverables/x/1/page" }}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(requests.length).toBe(beforeCount);
		expect(container.querySelector("iframe")?.getAttribute("src")).toBe("https://evil.example/api/deliverables/x/1/page?frame=1");
		expect(container.querySelector("iframe")?.hasAttribute("srcdoc")).toBe(false);
	});

	it("preserves Gateway subpath in injected <base> and resolves relative openLink deliverable URLs against apiBase",
		() => {
		setApiBaseMeta("https://gw.example.com/leaf/");
		const injected = injectArtifactHostRuntime(RAW_HTML_WITH_CAP_BASE, {
			baseHref: "https://gw.example.com/leaf/api/deliverables/deliver%2Fboard.html/1/page",
		});
		expect(injected).toContain(
			'<base href="https://gw.example.com/leaf/api/deliverables/deliver%2Fboard.html/1/page/cap_abc123/">');

		// Malicious <base> pointing outside the Gateway subpath is stripped and falls back to hostBase
		const injectedEvilBase = injectArtifactHostRuntime(
			"<!doctype html><html><head><base href=\"/other/api/deliverables/deliver%2Fboard.html/1/page/" +
				"cap_abc123/\"></head><body>x</body></html>",
			{ baseHref: "https://gw.example.com/leaf/api/deliverables/deliver%2Fboard.html/1/page" },
		);
		expect(injectedEvilBase).toContain(
			'<base href="https://gw.example.com/leaf/api/deliverables/deliver%2Fboard.html/1/page">');

		// Relative /api/deliverables/... openLink resolves against configured apiBase while keeping path/gesture
		// guards intact
		expect(validateOpenLink("/api/deliverables/deliver%2Frelease.html/1/page/cap_123/pkg.dmg", {
			userActivationActive: true })).toEqual({
			ok: true,
			url: "https://gw.example.com/leaf/api/deliverables/deliver%2Frelease.html/1/page/cap_123/pkg.dmg",
		});
		expect(validateOpenLink("/api/deliverables/../../api/secrets", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "invalid_url",
		});
		expect(validateOpenLink("/settings", { userActivationActive: true })).toEqual({
			ok: false,
			reason: "invalid_url",
		});
	});
});

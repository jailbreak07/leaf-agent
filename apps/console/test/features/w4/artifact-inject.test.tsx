// @vitest-environment jsdom
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { getActiveComposerDraftKey, injectComposerDraft } from "@/core/state/draft-injection.ts";
import { draftKeyForIssue } from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { makeBootstrap, makeIssue } from "../../helpers/fixtures.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const RAW_HTML = '<!doctype html><html><head><title>决策板</title></head><body><h1>方案</h1><button id="fill">填入回复</button></body></html>';

function htmlFetch(body = RAW_HTML, contentType = "text/html; charset=utf-8") {
	return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method === "HEAD") return new Response("", { status: 200, headers: { "content-type": contentType } });
		return new Response(body, { status: 200, headers: { "content-type": contentType } });
	}) as unknown as typeof fetch;
}

async function flush(rounds = 8, ms = 0) {
	for (let i = 0; i < rounds; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, ms));
		});
	}
}

describe("ArtifactViewer host injection (srcDoc) + draft wiring", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	/** Simulates a real click INSIDE the artifact: user activation is live and the iframe owns host focus. */
	function grantInFrameGesture(iframe: HTMLIFrameElement) {
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
		act(() => iframe.focus());
		expect(document.activeElement).toBe(iframe);
	}

	const tab: WireArtifactTab = { id: "h", kind: "html", label: "board.html", path: "deliver/board.html" };

	it("fetches same-origin HTML and renders injected srcDoc with sandbox isolation intact", async () => {
		const fetchImpl = htmlFetch();
		act(() => {
			root.render(<ArtifactViewer tab={tab} issueId="I3514" cache={new ColdCache()} fetchImpl={fetchImpl} />);
		});
		await flush();
		const iframe = container.querySelector("iframe")!;
		expect(iframe).not.toBeNull();
		expect(iframe.hasAttribute("src")).toBe(false);
		const srcdoc = iframe.getAttribute("srcdoc") ?? "";
		expect(srcdoc.startsWith('<!doctype html>\n<html><head><meta http-equiv="Content-Security-Policy"')).toBe(true);
		expect(srcdoc).toContain("connect-src 'none'");
		expect(srcdoc).toContain('<style data-leaf-artifact-base="1">');
		expect(srcdoc).toContain('<script data-leaf-artifact-bridge="1">');
		expect(srcdoc).toContain("window.leafBridge");
		expect(srcdoc).toContain('<base href="http://');
		expect(srcdoc).toContain("/api/deliverables/deliver%2Fboard.html/1/page");
		expect(srcdoc).toContain("<h1>方案</h1>");
		expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
		expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
		const getCall = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
			(c) => (c[1] as RequestInit | undefined)?.method === "GET",
		);
		expect(getCall?.[0]).toBe("/api/deliverables/deliver%2Fboard.html/1/page");
		expect((getCall?.[1] as RequestInit).credentials).toBe("same-origin");
		// single GET only — zero redundant HEAD pre-probe waterfall!
		const allCalls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
		expect(allCalls).toHaveLength(1);
		expect((allCalls[0]?.[1] as RequestInit | undefined)?.method).toBe("GET");
	});

	it("seeds the host theme before load and refreshes cached HTML only on reopen", async () => {
		const cache = new ColdCache(), fetchImpl = htmlFetch(RAW_HTML.replace("<html>", '<html lang="zh" title="a > b">'));
		const render = () => act(() => root.render(<ArtifactViewer tab={{ ...tab, updatedAt: 1 }} issueId="I42" cache={cache} fetchImpl={fetchImpl} />));
		const frame = () => container.querySelector("iframe")!;
		const readRoot = (html: string) => new DOMParser().parseFromString(html, "text/html").documentElement;
		const host = document.documentElement.dataset;
		try {
			Object.assign(host, { theme: "dark", skin: "iris" });
			render();
			await flush();
			const original = frame();
			const cached = cache.peek<string>("artifact:htmldoc:/api/deliverables/deliver%2Fboard.html/1/page")!;
			expect(readRoot(cached).dataset).toMatchObject({ theme: "dark", skin: "iris" });
			expect(original.srcdoc).toBe(cached);

			Object.assign(host, { theme: "light", skin: "estuary" });
			render();
			expect(frame()).toBe(original);
			act(() => root.render(null));
			render();
			const next = readRoot(frame().srcdoc);
			expect(next.dataset).toMatchObject({ theme: "light", skin: "estuary" });
			expect(next.title).toBe("a > b");
			expect(next.innerHTML).toBe(readRoot(cached).innerHTML);
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		} finally {
			delete host.theme;
			delete host.skin;
		}
	});

	it("reuses HTML and 404s within an issue revision and invalidates on issue, refresh or file changes", async () => {
		const store = new SyncStore(), cache = new ColdCache(), issue = makeIssue({ id: "I4988" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));
		let body = "";
		const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => body
			? new Response("<h1>" + body + "</h1>", { headers: { "content-type": "text/html" } })
			: new Response("", { status: 404 }));
		const render = async (refreshNonce?: number, fileMtime?: number) => {
			act(() => root.render(<ArtifactViewer tab={{ ...tab, refreshNonce, fileMtime }} store={store} issueId={issue.id} cache={cache} fetchImpl={fetchImpl} />));
			await flush();
		};
		const doc = () => container.querySelector("iframe")?.srcdoc;
		await render();
		expect(container.querySelector("[data-artifact-not-found]")).not.toBeNull();
		act(() => root.render(null));
		body = "Revision A";
		await render();
		expect(container.querySelector("[data-artifact-not-found]")).not.toBeNull();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		await render(1);
		expect(doc()).toContain(body);
		body = "Revision B";
		act(() => store.applyAction({ seq: 11, op: "upsert", entityType: "issue", entityId: issue.id, payload: { ...issue, updatedAt: issue.updatedAt + 1 } }));
		await flush();
		expect(doc()).toContain(body);
		act(() => root.render(null));
		body = "Revision C";
		await render(1);
		expect(doc()).toContain("Revision B");
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		await render(2);
		expect(doc()).toContain(body);
		body = "Revision D";
		await render(2, 123);
		expect(doc()).toContain(body);
		expect(fetchImpl.mock.calls.every(([, opts]) => opts?.cache === "no-cache")).toBe(true);
	});

	it("caches positive srcDoc & negative 404 in ColdCache (0 extra fetches on revisit) and retries cleanly on button click", async () => {
		const cache = new ColdCache();
		let ready = false;
		const calls: Array<{ url: string; method?: string }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), method: init?.method });
			if (!ready) return new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404, headers: { "content-type": "application/json" } });
			return new Response(RAW_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
		}) as unknown as typeof fetch;

		const missingTab: WireArtifactTab = { id: "h-404", updatedAt: 1, kind: "html", label: "update.html", path: "deliver/update.html" };
		act(() => {
			root.render(<ArtifactViewer tab={missingTab} issueId="I3569" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flush();
		expect(calls).toEqual([{ url: "/api/deliverables/deliver%2Fupdate.html/1/page", method: "GET" }]);
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

		// Remounting with same ColdCache serves negative cache synchronously with zero extra network calls
		act(() => root.unmount());
		root = createRoot(container);
		act(() => {
			root.render(<ArtifactViewer tab={missingTab} issueId="I3569" cache={cache} fetchImpl={fetchImpl} />);
		});
		expect(calls).toHaveLength(1);
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

		// Click "重新检查" once the file exists -> single GET loads & caches injected srcDoc
		ready = true;
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-artifact-not-found="file"] button')?.click();
		});
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[1]?.method).toBe("GET");
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("<h1>方案</h1>");

		// Revisit hits positive srcDoc ColdCache synchronously with zero network calls
		act(() => root.unmount());
		root = createRoot(container);
		act(() => {
			root.render(<ArtifactViewer tab={missingTab} issueId="I3569" cache={cache} fetchImpl={fetchImpl} />);
		});
		expect(calls).toHaveLength(2);
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("<h1>方案</h1>");
	});

	it("renders error/directory states on non-404 HTTP errors, evicts stale srcDoc on 404, and detects 404 on message-resolved HTML", async () => {
		// B2a: 403/500/415 render data-artifact-error with Retry instead of FrameHost src fallback; 400 NOT_REGULAR_FILE maps to directory
		for (const [status, body, rawError] of [
			[403, JSON.stringify({ code: "forbidden", error: "Permission denied" }), "Permission denied"],
			[500, JSON.stringify({ code: "INTERNAL_ERROR", error: "Gateway error" }), "Gateway error"],
			[415, JSON.stringify({ code: "UNSUPPORTED_MEDIA_TYPE", error: "Only HTML supported" }), "Only HTML supported"],
		] as const) {
			let shouldSucceed = false;
			const errFetch = vi.fn(async () =>
				shouldSucceed
					? new Response(RAW_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })
					: new Response(body, { status, headers: { "content-type": "application/json" } }),
			) as unknown as typeof fetch;
			act(() => {
				root.render(
					<ArtifactViewer
						tab={{ id: `err-${status}`, kind: "html", label: `err-${status}.html`, path: `deliver/err-${status}.html` }}
						cache={new ColdCache()}
						fetchImpl={errFetch}
					/>,
				);
			});
			await flush();
			const errEl = container.querySelector("[data-artifact-error]");
			expect(errEl).not.toBeNull();
			expect(errEl?.textContent).toContain("交付物加载失败，请稍后重试");
			expect(errEl?.textContent).not.toContain(rawError);
			expect(container.querySelector("iframe")).toBeNull();
			// Retry recovers cleanly
			shouldSucceed = true;
			act(() => {
				errEl?.querySelector<HTMLButtonElement>("button")?.click();
			});
			await flush();
			expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("<h1>方案</h1>");
		}

		// B2a: 400 NOT_REGULAR_FILE maps to directory view instead of FrameHost
		const dirFetch = vi.fn(async () =>
			new Response(JSON.stringify({ code: "NOT_REGULAR_FILE", error: "deliver/sub is not a regular file" }), {
				status: 400,
				headers: { "content-type": "application/json" },
			}),
		) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "h-dir", kind: "html", label: "sub", path: "deliver/sub" }}
					cache={new ColdCache()}
					fetchImpl={dirFetch}
				/>,
			);
		});
		await flush();
		expect(container.querySelector("[data-artifact-directory]")).not.toBeNull();
		expect(container.querySelector("iframe")).toBeNull();

		// B2b: previously cached HTML file deleted -> 404 evicts stale srcDoc so revisit never resurrects old HTML
		const cache = new ColdCache();
		const deletedTab: WireArtifactTab = { id: "h-del", kind: "html", label: "del.html", path: "deliver/del.html" };
		const delUrl = "/api/deliverables/deliver%2Fdel.html/1/page";
		let mode: "ok" | "err" | "404" = "ok";
		const delFetch = vi.fn(async () => {
			if (mode === "ok") return new Response(RAW_HTML, { status: 200, headers: { "content-type": "text/html" } });
			if (mode === "err") return new Response(JSON.stringify({ error: "transient" }), { status: 500, headers: { "content-type": "application/json" } });
			return new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404, headers: { "content-type": "application/json" } });
		}) as unknown as typeof fetch;
		act(() => {
			root.render(<ArtifactViewer tab={deletedTab} cache={cache} fetchImpl={delFetch} />);
		});
		await flush();
		expect(cache.peek<string>(`artifact:htmldoc:${delUrl}`)).toContain("<h1>方案</h1>");
		expect(cache.peek<string>(`artifact:probe:${delUrl}`)).toBe("ok");

		// Simulate file deleted + reload triggering 404 via fresh probe
		mode = "404";
		// Force a 404 reload by triggering Retry from a transient error or direct reloadNonce bump:
		// Re-render with pre-populated stale srcDoc + 404 fetch via retry from a non-cached reload
		cache.set(`artifact:htmldoc:${delUrl}`, "<html>stale</html>");
		const staleCache = new ColdCache();
		staleCache.set(`artifact:htmldoc:${delUrl}`, "<html>stale</html>");
		// Render with error first to expose Retry button, then restore stale cache entry right before Retry triggers 404
		let phase = 0;
		const evictFetch = vi.fn(async () => {
			phase += 1;
			if (phase === 1) return new Response(JSON.stringify({ error: "retry-me" }), { status: 500, headers: { "content-type": "application/json" } });
			return new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404, headers: { "content-type": "application/json" } });
		}) as unknown as typeof fetch;
		const evictCache = new ColdCache();
		act(() => {
			root.render(<ArtifactViewer tab={deletedTab} cache={evictCache} fetchImpl={evictFetch} />);
		});
		await flush();
		expect(container.querySelector("[data-artifact-error]")).not.toBeNull();
		// Plant stale srcDoc right before clicking Retry (reloadNonce=1), simulating cached HTML deleted on disk
		evictCache.set(`artifact:htmldoc:${delUrl}`, "<html>stale-doc</html>");
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-artifact-error] button")?.click();
		});
		await flush();
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();
		expect(evictCache.peek(`artifact:htmldoc:${delUrl}`)).toBeUndefined();
		expect(evictCache.peek(`artifact:probe:${delUrl}`)).toBe("not_found");
		// Remounting (tab switch back with reloadNonce === 0) must stay not_found and never resurrect stale srcDoc
		act(() => root.unmount());
		root = createRoot(container);
		act(() => {
			root.render(<ArtifactViewer tab={deletedTab} cache={evictCache} fetchImpl={evictFetch} />);
		});
		expect(container.querySelector("iframe")).toBeNull();
		await flush();
		expect(evictFetch).toHaveBeenCalledTimes(3);
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();
		expect(container.querySelector("iframe")).toBeNull();

		// B2c: HTML deliverable gets detectNotFound on /api/deliverables/.../page
		const htmlNotFoundFetch = vi.fn(async () =>
			new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404, headers: { "content-type": "application/json" } }),
		) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "html-404", kind: "html", label: "gone.html", path: "deliver/gone.html" }}
					cache={new ColdCache()}
					fetchImpl={htmlNotFoundFetch}
				/>,
			);
		});
		await flush();
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();
		expect(container.querySelector("iframe")).toBeNull();
	});

	it("switching from a 404/error Markdown tab to a valid HTML tab never flashes previous tab error/404", async () => {
		const cache = new ColdCache();
		const validHtmlTab: WireArtifactTab = { id: "tab-html-ok", updatedAt: 10, kind: "html", label: "ok.html", path: "deliver/ok.html" };
		const okUrl = "/api/deliverables/deliver%2Fok.html/1/page";
		// Pre-warm HTML cache so switching to it renders immediately on first commit
		cache.set(`artifact:htmldoc:${okUrl}`, "<!doctype html><html><body><h1>OK</h1></body></html>", undefined, validHtmlTab.updatedAt);

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("missing.md")) {
				return new Response(JSON.stringify({ code: "NOT_FOUND", error: "not found" }), {
					status: 404,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("broken.md")) {
				return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
			}
			return new Response(RAW_HTML, { status: 200, headers: { "content-type": "text/html" } });
		}) as unknown as typeof fetch;

		// 1. Render 404 Markdown tab A
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "tab-md-404", kind: "md", label: "missing.md", path: "deliver/missing.md" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

		// Switch to valid HTML tab B -> synchronously after render commit (before any extra flushes), no 404 flash!
		act(() => {
			root.render(<ArtifactViewer tab={validHtmlTab} cache={cache} fetchImpl={fetchImpl} />);
		});
		expect(container.querySelector("[data-artifact-not-found]")).toBeNull();
		expect(container.querySelector("[data-artifact-error]")).toBeNull();
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("<h1>OK</h1>");

		// 2. Render 500 error Markdown tab A -> switch to uncached pending HTML tab C -> renders loading, never error!
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "tab-md-500", kind: "md", label: "broken.md", path: "deliver/broken.md" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();
		expect(container.querySelector("[data-artifact-error]")).not.toBeNull();

		const pendingFetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "tab-html-slow", kind: "html", label: "slow.html", path: "deliver/slow.html" }}
					cache={cache}
					fetchImpl={pendingFetch}
				/>,
			);
		});
		expect(container.querySelector("[data-artifact-error]")).toBeNull();
		expect(container.querySelector("[data-artifact-loading]")).not.toBeNull();
	});

	it("keeps the frame bridge active for direct HTML URLs while surfacing retryable error state on fetch failures", async () => {
		act(() => {
			root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={htmlFetch("{}", "application/json")} />);
		});
		await flush();
		expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/api/deliverables/deliver%2Fboard.html/1/page?frame=1");
		expect(container.querySelector("iframe")?.hasAttribute("srcdoc")).toBe(false);

		let recovered = false;
		const failing = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response("", { status: 200 });
			if (!recovered) throw new TypeError("Failed to fetch");
			return new Response(RAW_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
		}) as unknown as typeof fetch;
		act(() => {
			root.render(<ArtifactViewer tab={{ ...tab, id: "h2", path: "deliver/b2.html" }} cache={new ColdCache()} fetchImpl={failing} />);
		});
		await flush();
		const netErrEl = container.querySelector("[data-artifact-error]");
		expect(netErrEl).not.toBeNull();
		expect(netErrEl?.textContent).toContain("网络连接中断，请稍后重试");
		expect(netErrEl?.textContent).toContain("重试");
		expect(container.querySelector("iframe")).toBeNull();
		recovered = true;
		act(() => {
			netErrEl?.querySelector<HTMLButtonElement>("button")?.click();
		});
		await flush();
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("<h1>方案</h1>");

		const crossOrigin = htmlFetch();
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "x", kind: "html", label: "ext.html", url: "https://elsewhere.example/ext.html" }}
					cache={new ColdCache()}
					fetchImpl={crossOrigin}
				/>,
			);
		});
		await flush();
		expect(container.querySelector("iframe")?.getAttribute("src")).toBe("https://elsewhere.example/ext.html?frame=1");
		const original = container.querySelector("iframe")!;
		act(() => container.querySelector<HTMLButtonElement>("[data-artifact-refresh]")!.click());
		expect(container.querySelector("iframe")).not.toBe(original);
		expect(container.querySelector("iframe")?.src).toBe(original.src);
		expect((crossOrigin as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
	});

	it("never inlines a same-origin fetch that redirected cross-origin or declares an oversized body", async () => {
		const redirected = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response("", { status: 200 });
			const res = new Response(RAW_HTML, { status: 200, headers: { "content-type": "text/html" } });
			Object.defineProperty(res, "url", { value: "https://evil.invalid/landing.html" });
			return res;
		}) as unknown as typeof fetch;
		act(() => {
			root.render(<ArtifactViewer tab={{ ...tab, id: "r1", path: "deliver/r1.html" }} cache={new ColdCache()} fetchImpl={redirected} />);
		});
		await flush();
		expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/api/deliverables/deliver%2Fr1.html/1/page?frame=1");
		expect(container.querySelector("iframe")?.hasAttribute("srcdoc")).toBe(false);

		const textSpy = vi.fn(async () => RAW_HTML);
		const oversized = vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "HEAD") return new Response("", { status: 200 });
			return {
				ok: true,
				status: 200,
				url: "",
				headers: new Headers({ "content-type": "text/html", "content-length": String(5 * 1024 * 1024) }),
				text: textSpy,
			} as unknown as Response;
		}) as unknown as typeof fetch;
		act(() => {
			root.render(<ArtifactViewer tab={{ ...tab, id: "r2", path: "deliver/r2.html" }} cache={new ColdCache()} fetchImpl={oversized} />);
		});
		await flush();
		expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/api/deliverables/deliver%2Fr2.html/1/page?frame=1");
		expect(textSpy).not.toHaveBeenCalled();
	});

	it.each(["md", "txt"] as const)("offers a short selection hint for an issue %s report", async (kind) => {
		const report: WireArtifactTab = { id: kind, label: `report.${kind}`, kind, path: `deliverables/I3514/report.${kind}` };
		act(() => root.render(<ArtifactViewer issueId="I3514" tab={report} cache={new ColdCache()} fetchImpl={htmlFetch("# hello", kind === "md" ? "text/markdown" : "text/plain")} onHtmlDraft={vi.fn()} />));
		await flush();
		expect(container.querySelector("[data-artifact-actions] [data-artifact-quote-hint]")?.textContent).toBe("划选正文可引用批注");
	});

	it("skips HTML guidance after prior draft use and respects preference changes from another tab", async () => {
		localStorage.setItem("leaf.hint.artifactDraft.v1", "1");
		act(() => root.render(<ArtifactViewer issueId="I3514" tab={tab} cache={new ColdCache()} fetchImpl={htmlFetch()} onHtmlDraft={vi.fn()} />));
		await flush();
		expect(container.querySelector("[data-artifact-actions]")).not.toBeNull();
		const hint = () => container.querySelector("[data-artifact-quote-hint]");
		expect(hint()).toBeNull();
		act(() => {
			localStorage.clear();
			window.dispatchEvent(new StorageEvent("storage", { key: null }));
		});
		expect(hint()).not.toBeNull();
		act(() => {
			localStorage.setItem("leaf.hint.disabled.v1", "1");
			window.dispatchEvent(new StorageEvent("storage", { key: "leaf.hint.disabled.v1", newValue: "1" }));
		});
		expect(hint()).toBeNull();
	});

	it("threads explicit artifact draft pushes ArtifactsPane -> ArtifactViewer -> FrameHost -> onHtmlDraft", async () => {
		const onHtmlDraft = vi.fn().mockReturnValue({ ok: true, status: "appended" });
		act(() => {
			root.render(
				<ArtifactsPane
					issueId="I3514"
					tabs={[tab]}
					activeTabId="h"
					cache={new ColdCache()}
					fetchImpl={htmlFetch()}
					onHtmlDraft={onHtmlDraft}
				/>,
			);
		});
		await flush();
		const hint = () => container.querySelector("[data-artifact-actions] [data-artifact-quote-hint]");
		expect(hint()?.textContent).toBe("点卡片或划选正文可引用批注");
		const iframe = container.querySelector("iframe")!;
		const frameWin = iframe.contentWindow as Window;
		const spy = vi.spyOn(frameWin, "postMessage");
		act(() => {
			iframe.dispatchEvent(new Event("load"));
		});
		const challenge = spy.mock.calls[0]?.[0] as { key: string; cap: string; theme?: string };
		expect(challenge.theme === "light" || challenge.theme === "dark").toBe(true);
		grantInFrameGesture(iframe);
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: frameWin,
					origin: "null",
					data: { leaf: "draft", key: challenge.key, cap: challenge.cap, id: "d-1", text: "选择：A", mode: "append" },
				}),
			);
		});
		await flush(2);
		expect(onHtmlDraft).toHaveBeenCalledWith(expect.objectContaining({ text: "选择：A", mode: "append", issueId: "I3514" }));
		expect(hint()).toBeNull();
		expect(spy).toHaveBeenLastCalledWith(
			expect.objectContaining({ leaf: "draftResult", id: "d-1", ok: true, status: "appended" }),
			"*",
		);
	});
	it("right-hand composer is empty by default (never auto-prefilled) and only receives text on explicit injection, preserving user typing", async () => {
		localStorage.clear();
		const issue = {
			id: "I3514",
			title: "交互草稿注入",
			state: "open",
			priority: 1,
			updatedAt: Date.UTC(2026, 11, 11),
			hasArtifacts: true,
			artifactCount: 1,
			sources: [],
		} as const;
		act(() => {
			root.render(
				<div>
					<input data-testid="other-input" />
					<ChatPane store={new SyncStore()} selectedIssue={issue} issueId="I3514" />
				</div>,
			);
		});
		await flush(2);
		const textarea = container.querySelector<HTMLTextAreaElement>("[data-chat-pane] textarea")!;
		expect(textarea.value).toBe("");
		expect(getActiveComposerDraftKey()).toBe(draftKeyForIssue("I3514"));

		act(() => {
			injectComposerDraft(getActiveComposerDraftKey()!, "选择：A");
		});
		await flush(3, 20); // focus is applied on the next animation frame
		expect(textarea.value).toBe("选择：A");
		expect(document.activeElement).toBe(textarea);

		// User keeps typing after the injected block; a re-pick replaces ONLY the injected block.
		const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		act(() => {
			setter?.call(textarea, "选择：A\n\n请今天内完成");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		// While the user is typing in another host input, injection never steals focus.
		const other = container.querySelector<HTMLInputElement>("[data-testid='other-input']")!;
		act(() => other.focus());
		act(() => {
			injectComposerDraft(getActiveComposerDraftKey()!, "选择：B");
		});
		await flush(3, 20);
		expect(textarea.value).toBe("选择：B\n\n请今天内完成");
		expect(document.activeElement).toBe(other);

		act(() => root.unmount());
		root = createRoot(container);
		expect(getActiveComposerDraftKey()).toBeNull();
		localStorage.clear();
	});
});

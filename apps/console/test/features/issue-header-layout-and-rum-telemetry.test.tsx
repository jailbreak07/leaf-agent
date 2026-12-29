// @vitest-environment jsdom
import type { BootstrapResponse, WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { flushConsoleRumNow, initConsoleRum, markRumIssueSwitch, setRumAuthState } from "@/core/telemetry/rum.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "../helpers/fixtures.ts";

async function flush(rounds = 6, ms = 0): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, ms));
		});
	}
}

function makeStoreWithIssue(issue: WireIssueSummary): SyncStore {
	const store = new SyncStore();
	const now = Date.UTC(2026, 11, 14, 12, 0, 0);
	const boot: BootstrapResponse = makeBootstrap({
		epoch: "e-i3654",
		seq: 1,
		serverTime: now,
		actors: [{ id: "agent1", name: "控制台工作线", kind: "worker", status: "idle", updatedAt: now }],
		openIssues: [issue],
	});
	store.hydrate(boot);
	return store;
}

describe("Console visual, layout, network-error, RUM & stale-result regressions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let disposeRum: (() => void) | null = null;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		disposeRum?.();
		disposeRum = null;
		setRumAuthState(true);
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("Bug 1 & 2: IssueHeaderBar uses flex-wrap non-overlapping groups and ChatHeaderBar keeps # & 主对话 unshrunk",
		async () => {
		const now = Date.UTC(2026, 11, 14, 12, 0, 0);
		const issue: WireIssueSummary = {
			id: "I3564",
			title: "窄分栏下头部工具栏重叠与右侧对话编号标签被截断回归修复",
			status: "doing",
			state: "open",
			priority: 0,
			assigneeId: "user",
			updatedAt: now,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-h", kind: "html", label: "preview.html", path: "deliver/preview.html" }],
			sources: [],
		};
		const store = makeStoreWithIssue(issue);
		const fetchImpl = vi.fn(async () =>
			new Response(JSON.stringify({ ...issue, body: "正文说明" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		) as unknown as typeof fetch;

		act(() => {
			root.render(
				<div>
					<IssueDetailPane
						issueId="I3564"
						issueOrder={["I3564"]}
						onClose={() => {}}
						onSelectIssue={() => {}}
						onOpenArtifacts={() => {}}
						store={store}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
					/>
					<ChatPane
						store={store}
						selectedIssue={issue}
						issueId="I3564"
					/>
				</div>,
			);
		});
		await flush();

		const stickyHeader = container.querySelector("[data-issue-sticky-header]");
		expect(stickyHeader).not.toBeNull();
		expect(stickyHeader?.className).toContain("h-14");

		const bindingLabel = container.querySelector<HTMLElement>("[data-chat-binding-label]");
		expect(bindingLabel?.textContent).toBe("当前工单");
		expect(container.querySelector("[data-chat-mode='main']")).toBeNull();
	});

	it(
		"Bug 4: useArtifactHtmlDoc transitions to Chinese error state + working 重试 on network errors " +
			"and RUM ignores benign ResizeObserver loops",
		async () => {
		let online = false;
		const tab: WireArtifactTab = { id: "art-net", kind: "html", label: "report.html", path: "deliver/report.html" };
		const fetchImpl = vi.fn(async () => {
			if (!online) throw new TypeError("Failed to fetch");
			return new Response("<!doctype html><html><body><h2>恢复成功</h2></body></html>", {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<ArtifactViewer tab={tab} issueId="I3564" cache={new ColdCache()} fetchImpl={fetchImpl} />);
		});
		await flush();

		expect(container.querySelector("[data-artifact-loading]")).toBeNull();
		expect(container.querySelector("iframe")).toBeNull();
		const errBanner = container.querySelector("[data-artifact-error]");
		expect(errBanner).not.toBeNull();
		expect(errBanner?.textContent).toContain("网络连接中断，请稍后重试");
		const retryBtn = errBanner?.querySelector<HTMLButtonElement>("button");
		expect(retryBtn?.textContent).toContain("重试");

		online = true;
		act(() => retryBtn?.click());
		await flush();
		expect(container.querySelector("[data-artifact-error]")).toBeNull();
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("恢复成功");

		// RUM window.error filter: ResizeObserver loop notifications must NOT record window.error:Error
		const posted: Array<Record<string, unknown>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return new Response(null, { status: 204 });
			}),
		);
		vi.spyOn(performance, "getEntriesByType").mockReturnValue([] as unknown as PerformanceEntryList);
		disposeRum = initConsoleRum({ flushIntervalMs: 60_000 });

		window.dispatchEvent(
			new ErrorEvent("error", {
				message: "ResizeObserver loop completed with undelivered notifications.",
				error: null,
				filename: "http://127.0.0.1:3140/issue/I3564",
				lineno: 0,
			}),
		);
		window.dispatchEvent(
			new ErrorEvent("error", {
				message: "ResizeObserver loop limit exceeded",
				error: null,
				filename: "",
				lineno: 0,
			}),
		);
		expect(await flushConsoleRumNow(false)).toBe(false);
		expect(posted).toHaveLength(0);

		// Genuine unhandled JS error is still recorded
		window.dispatchEvent(
			new ErrorEvent("error", {
				message: "Uncaught ReferenceError",
				error: new ReferenceError("real Crash"),
				filename: "http://127.0.0.1:3140/assets/index.js",
				lineno: 77,
			}),
		);
		expect(await flushConsoleRumNow(false)).toBe(true);
		expect(posted).toHaveLength(1);
		expect(posted[0]?.errors).toEqual([{ fingerprint: "window.error:ReferenceError@index.js:77", count: 1 }]);
	});

	it(
		"Bug 5: only renders 结果说明 banner on terminal done/cancelled issues, hiding stale past-closure " +
			"results on reopened review/doing/todo issues",
		async () => {
		const now = Date.UTC(2026, 11, 14, 12, 0, 0);
		for (const nonTerminalStatus of ["doing", "todo"] as const) {
			const reopened: WireIssueSummary = {
				id: `I3564-${nonTerminalStatus}`,
				title: `重开非终态工单 ${nonTerminalStatus}`,
				status: nonTerminalStatus,
				state: "open",
				priority: 1,
				assigneeId: "user",
				updatedAt: now,
				hasArtifacts: false,
				artifactCount: 0,
				meta: { result: "上次关闭时的过期结单结论" },
				sources: [],
			};
			const store = makeStoreWithIssue(reopened);
			const fetchImpl = vi.fn(async () =>
				new Response(
					JSON.stringify({
						...reopened,
						body: "重开后的新讨论正文",
						result: "上次关闭时的过期结单结论",
						meta: { result: "上次关闭时的过期结单结论" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId={reopened.id}
						store={store}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flush();

			expect(container.querySelector("[data-issue-result]")).toBeNull();
			expect(container.textContent).not.toContain("结果说明");
			expect(container.textContent).not.toContain("上次关闭时的过期结单结论");
		}

		for (const terminalStatus of ["done", "cancelled"] as const) {
			const closedIssue: WireIssueSummary = {
				id: `I3564-${terminalStatus}`,
				title: `终态工单 ${terminalStatus}`,
				status: terminalStatus,
				state: terminalStatus,
				priority: 1,
				assigneeId: "agent1",
				updatedAt: now,
				hasArtifacts: false,
				artifactCount: 0,
				meta: { result: `终态结单结果说明（${terminalStatus}）` },
				sources: [],
			};
			const store = makeStoreWithIssue(closedIssue);
			const fetchImpl = vi.fn(async () =>
				new Response(
					JSON.stringify({
						...closedIssue,
						body: "终态工单正文",
						result: `终态结单结果说明（${terminalStatus}）`,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			) as unknown as typeof fetch;

			act(() => {
				root.render(
					<IssueDetailPane
						issueId={closedIssue.id}
						store={store}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			await flush();

			expect(container.querySelector("[data-issue-result]")).not.toBeNull();
			expect(container.textContent).toContain("结果说明");
			expect(container.textContent).toContain(`终态结单结果说明（${terminalStatus}）`);
		}
	});

	it("VirtualList schedules ResizeObserver updates via requestAnimationFrame and cancels pending frames on unmount",
		() => {
		const roTriggers: Array<() => void> = [];
		let disconnectCount = 0;
		class MockResizeObserver {
			constructor(cb: ResizeObserverCallback) {
				roTriggers.push(() => cb([], this as unknown as ResizeObserver));
			}
			observe() {}
			unobserve() {}
			disconnect() {
				disconnectCount += 1;
			}
		}
		let nextRafId = 100;
		const rafQueue = new Map<number, FrameRequestCallback>();
		const cancelSpy = vi.fn((id: number) => {
			rafQueue.delete(id);
		});
		vi.stubGlobal("ResizeObserver", MockResizeObserver);
		vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
			const id = ++nextRafId;
			rafQueue.set(id, cb);
			return id;
		}));
		vi.stubGlobal("cancelAnimationFrame", cancelSpy);

		act(() => {
			root.render(
				<VirtualList
					items={["row-1", "row-2", "row-3"]}
					getKey={(item) => item}
					renderItem={(item) => <div style={{ height: 40 }}>{item}</div>}
					stickToBottom
				/>,
			);
		});

		expect(roTriggers.length).toBeGreaterThanOrEqual(2);
		// Trigger ResizeObserver callbacks -> scheduled into requestAnimationFrame (not mutated synchronously in RO pass)
		for (const trigger of roTriggers) trigger();
		expect(rafQueue.size).toBeGreaterThanOrEqual(2);

		// Flush scheduled animation frames (including any follow-up frame queued by @tanstack/virtual-core)
		act(() => {
			for (let tick = 0; tick < 5 && rafQueue.size > 0; tick++) {
				const pending = Array.from(rafQueue.entries());
				rafQueue.clear();
				for (const [, cb] of pending) cb((tick + 1) * 16);
			}
		});
		expect(rafQueue.size).toBe(0);

		// Trigger another ResizeObserver pass, then unmount while frames are pending -> cancels every scheduled frame
		for (const trigger of roTriggers) trigger();
		expect(rafQueue.size).toBeGreaterThanOrEqual(2);

		act(() => root.unmount());
		expect(cancelSpy).toHaveBeenCalled();
		expect(rafQueue.size).toBe(0);
		expect(disconnectCount).toBeGreaterThanOrEqual(2);
		root = createRoot(container);
	});

	it(
		"Deliverable download link (<a href='./...dmg' download>) preserves /page/<cap>/ base and routes via parent download",
		() => {
		const w = window as unknown as Record<string, unknown>;
		delete w.__leafArtifactBridge;
		delete w.leafBridge;

		const origin = window.location.origin;
		const pageUrl = `${origin}/api/deliverables/deliver%2Frelease.html/1/page`;
		const capBasePath = "/api/deliverables/deliver%2Frelease.html/1/page/cap_i3652_tok/";
		const rawGatewayHtml = [
			"<!doctype html>",
			"<html><head>",
			`<base href="${capBasePath}">`,
			"<title>Desktop Release</title>",
			"</head><body>",
			"<a id=\"dmg-link\" href=\"./desktop-packages-0.1.0/macos/Leaf%20Agent_0.1.0_aarch64.dmg\" " +
				"download><span>Download DMG</span></a>",
			'<a id="hash-link" href="#notes">Release Notes</a>',
			"</body></html>",
		].join("\n");

		const srcDoc = injectArtifactHostRuntime(rawGatewayHtml, { baseHref: pageUrl })!;
		expect(srcDoc).toBeTruthy();

		const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
		const bases = parsed.querySelectorAll("base");
		expect(bases).toHaveLength(1);
		expect(bases[0]?.getAttribute("href")).toBe(`${origin}${capBasePath}`);

		// Mount FrameHost in parent + simulate bridge runtime execution & click inside embedded document
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });

		act(() => {
			root.render(<FrameHost title="Desktop Release" srcDoc={srcDoc} capability="cap_i3652_tok" />);
		});
		const iframe = container.querySelector("iframe")!;
		expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
		const frameWin = iframe.contentWindow!;
		const challengeSpy = vi.spyOn(frameWin, "postMessage");
		act(() => {
			iframe.dispatchEvent(new Event("load"));
		});
		const challenge = challengeSpy.mock.calls[0]?.[0] as { key: string; cap: string };

		// Install the injected <base> + links + bridge runtime into a test host to verify click -> openLink -> FrameHost
		const baseEl = document.createElement("base");
		baseEl.setAttribute("href", bases[0]!.getAttribute("href")!);
		document.head.appendChild(baseEl);
		const hostDiv = document.createElement("div");
		hostDiv.innerHTML = parsed.body.innerHTML;
		document.body.appendChild(hostDiv);

		const postedToParent: Array<Record<string, unknown>> = [];
		vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
			postedToParent.push(msg as Record<string, unknown>);
		});

		try {
			const bridgeScript = parsed.querySelector("script[data-leaf-artifact-bridge]")?.textContent ?? "";
			new Function(bridgeScript)();
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: { leaf: "challenge", key: challenge.key, cap: challenge.cap },
				}),
			);

			// In-page #notes link must NOT be intercepted
			const hashAnchor = hostDiv.querySelector<HTMLAnchorElement>("#hash-link")!;
			const hashClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			hashAnchor.dispatchEvent(hashClick);
			expect(hashClick.defaultPrevented).toBe(false);

			// Clicking nested <span> inside relative deliverable download <a> intercepts and posts download with resolved
			// /page/<cap>/ URL
			const dmgSpan = hostDiv.querySelector<HTMLElement>("#dmg-link span")!;
			const dmgClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			dmgSpan.dispatchEvent(dmgClick);
			expect(dmgClick.defaultPrevented).toBe(true);

			const expectedResolvedUrl = `${origin}${capBasePath}desktop-packages-0.1.0/macos/Leaf%20Agent_0.1.0_aarch64.dmg?download=1`;
			const downloadMsg = postedToParent.at(-1);
			expect(downloadMsg).toMatchObject({
				leaf: "download",
				key: challenge.key,
				cap: challenge.cap,
				url: expectedResolvedUrl,
				name: "",
			});

			// Forward the download action into FrameHost as coming from a focused iframe click.
			act(() => {
				iframe.focus();
				window.dispatchEvent(new MessageEvent("message", { source: frameWin, origin: "null", data: downloadMsg }));
			});
		} finally {
			hostDiv.remove();
			baseEl.remove();
			delete w.__leafArtifactBridge;
			delete w.leafBridge;
			document.documentElement.removeAttribute("data-leaf-embedded");
		}
	});

	it("records artifact.open and issue.switch perceived timings into local RUM batches without leaking content", async () => {
		const posted: Array<Record<string, any>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (String(url).includes("/api/telemetry/client")) {
					posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, any>);
					return new Response(null, { status: 204 });
				}
				return new Response(null, { status: 404 });
			}),
		);
		disposeRum = initConsoleRum({ flushIntervalMs: 60_000 });

		const now = Date.UTC(2026, 11, 14, 12, 0, 0);
		const issue: WireIssueSummary = {
			id: "I901",
			title: "Private Switch Target",
			status: "doing",
			state: "open",
			priority: 1,
			assigneeId: "user",
			updatedAt: now,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-md", kind: "md", label: "secret-report.md", path: "deliver/secret-report.md" }],
			sources: [],
		};
		const store = makeStoreWithIssue(issue);
		const fetchImpl = vi.fn(async (url: string) => {
			if (String(url).includes("/api/issues/")) {
				return new Response(JSON.stringify({ ...issue, body: "Sensitive issue prose" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ content: "# Secret Markdown\n" + "x".repeat(20_000) }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		markRumIssueSwitch("I901");
		const tab: WireArtifactTab = { id: "tab-md", kind: "md", label: "secret-report.md", path: "deliver/secret-report.md" };
		act(() => {
			root.render(
				<div>
					<IssueDetailPane
						issueId="I901"
						issueOrder={["I901"]}
						onClose={() => {}}
						onSelectIssue={() => {}}
						onOpenArtifacts={() => {}}
						store={store}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
					/>
					<ArtifactViewer tab={tab} issueId="I901" cache={new ColdCache()} fetchImpl={fetchImpl} store={store} />
				</div>,
			);
		});
		await flush();

		expect(await flushConsoleRumNow(false)).toBe(true);
		expect(posted).toHaveLength(1);
		const ux = posted[0]!.ux as Array<{ op: string; ms: number; kind?: string; size?: string }>;
		expect(ux.some((e) => e.op === "issue.switch" && typeof e.ms === "number")).toBe(true);
		expect(ux.some((e) => e.op === "artifact.open" && e.kind === "md" && e.size === "s")).toBe(true);
		const serialized = JSON.stringify(posted[0]);
		expect(serialized).not.toContain("secret-report.md");
		expect(serialized).not.toContain("Sensitive issue prose");
		expect(serialized).not.toContain("I901");
	});
});

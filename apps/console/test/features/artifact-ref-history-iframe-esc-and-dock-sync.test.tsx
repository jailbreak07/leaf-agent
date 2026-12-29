// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import { artifactTargetOf, injectArtifactDraft, useArtifactTabList } from "@/app/artifact-draft.ts";
import type { BootstrapResponse, WireActor, WireArtifactTab, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { createFrameEntry, verifyFrameMessage } from "@/core/security/frame-bridge.ts";
import { formatAppLocation, HOME_LOCATION, parseAppLocation } from "@/core/state/app-route.ts";
import { draftKeyForIssue, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 16, 0, 0);

async function flush(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		state: "open",
		status: "doing",
		assigneeId: "agent1",
		updatedAt: NOW - 1_000,
		artifactTabs: [],
		...overrides,
	});
}

function makeBootstrap(issues: WireIssueSummary[], messages: WireMessage[] = [], actors: WireActor[] = [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }]): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-p2-batch",
		seq: 50,
		serverTime: NOW,
		actors,
		openIssues: issues,
		recentMessages: messages,
	});
}

describe("Console P2 state machines + ChatPane resetting", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origInnerWidth = window.innerWidth;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		localStorage.clear();
		window.history.replaceState(null, "", "/");
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		Object.defineProperty(window, "innerWidth", { value: origInnerWidth, configurable: true, writable: true });
		window.history.replaceState(null, "", "/");
	});

	it("preserves origin deliverable on unlisted refPreview Back and restores unlisted ref after page reload", async () => {
		// Codec round-trip for /artifacts?path=...&ref=...
		const urlWithRef = formatAppLocation({ ...HOME_LOCATION, tab: "artifacts", artifactPath: "deliverables/fixture-primary/primary.md", artifactRef: "docs/unlisted-appendix.md" });
		expect(urlWithRef).toBe("/artifacts?path=deliverables%2Ffixture-primary%2Fprimary.md&ref=docs%2Funlisted-appendix.md");
		expect(parseAppLocation(urlWithRef)).toEqual({
			location: { ...HOME_LOCATION, tab: "artifacts", artifactPath: "deliverables/fixture-primary/primary.md", artifactRef: "docs/unlisted-appendix.md" },
			canonical: null,
		});

		const store = new SyncStore();
		store.hydrate(makeBootstrap([makeIssue("fixture-primary", "交付物库引用返回")]));
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/artifacts")) {
				return jsonRes({
					items: [
						{ id: "a-primary", path: "deliverables/fixture-primary/primary.md", name: "primary.md", label: "主交付物", kind: "md", issueId: "fixture-primary", issueTitle: "交付物库引用返回", issueStatus: "doing", projectId: null, updatedAt: NOW - 500 },
						{ id: "a-other", path: "deliverables/fixture-primary/other.md", name: "other.md", label: "另一份交付物", kind: "md", issueId: "fixture-primary", issueTitle: "交付物库引用返回", issueStatus: "doing", projectId: null, updatedAt: NOW - 2000 },
					],
				});
			}
			if (url.includes("primary.md")) return new Response("# 主交付物正文\n\n点击未收录附录：[[docs/unlisted-appendix.md]]", { status: 200, headers: { "content-type": "text/markdown" } });
			if (url.includes("unlisted-appendix.md")) return new Response("# 未收录附录正文\n\n附录详情内容", { status: 200, headers: { "content-type": "text/markdown" } });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		function ControlledLibrary({ initialPath, initialRef }: { initialPath: string | null; initialRef: string | null }) {
			const [selPath, setSelPath] = useState<string | null>(initialPath);
			const [selRef, setSelRef] = useState<string | null>(initialRef);
			return (
				<div data-test-path={selPath ?? ""} data-test-ref={selRef ?? ""}>
					<ArtifactsLibraryPage
						selectedPath={selPath}
						selectedRef={selRef}
						onSelectPath={(p) => { setSelPath(p); setSelRef(null); }}
						onSelectRef={(r, ret) => { if (ret !== undefined) setSelPath(ret); setSelRef(r); }}
						cache={cache}
						store={store}
						fetchImpl={fetchImpl}
					/>
				</div>
			);
		}

		// 1. Start on primary.md, click unlisted ref -> URL/state keeps path=primary.md and sets ref=docs/unlisted-appendix.md
		act(() => { root.render(<ControlledLibrary initialPath="deliverables/fixture-primary/primary.md" initialRef={null} />); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("主交付物正文"));

		const refBtn = container.querySelector<HTMLButtonElement>('[data-ref="docs/unlisted-appendix.md"]')!;
		expect(refBtn).not.toBeNull();
		act(() => { refBtn.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("未收录附录正文"));

		const wrapper = container.querySelector<HTMLElement>("[data-test-path]")!;
		expect(wrapper.getAttribute("data-test-path")).toBe("deliverables/fixture-primary/primary.md");
		expect(wrapper.getAttribute("data-test-ref")).toBe("docs/unlisted-appendix.md");

		// 2. Click "← 返回" -> returns to primary.md instead of clearing selection
		act(() => { container.querySelector<HTMLButtonElement>("[data-artifacts-mobile-back]")!.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("主交付物正文"));
		expect(wrapper.getAttribute("data-test-path")).toBe("deliverables/fixture-primary/primary.md");
		expect(wrapper.getAttribute("data-test-ref")).toBe("");

		// 3. Simulate full page reload directly at ?path=primary.md&ref=docs/unlisted-appendix.md (fresh mount, no memory state)
		act(() => root.unmount());
		root = createRoot(container);
		act(() => { root.render(<ControlledLibrary initialPath="deliverables/fixture-primary/primary.md" initialRef="docs/unlisted-appendix.md" />); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("未收录附录正文"));
		expect(container.textContent).not.toContain("当前列表找不到这份交付物");

		// Clicking "← 返回" after reload still restores primary.md
		act(() => { container.querySelector<HTMLButtonElement>("[data-artifacts-mobile-back]")!.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("主交付物正文"));
	});

	it("forwards Escape from focused sandboxed HTML iframe through FrameHost to restore chat then the issue", async () => {
		// 1. Unit check: bridge runtime includes Escape keydown forwarder and frame-bridge verifies "escape" action
		const injected = injectArtifactHostRuntime("<html><body><h1>Demo</h1></body></html>", { baseHref: "http://localhost/api/deliverables/demo.html/1/page" });
		expect(injected).toContain('leaf:"escape"');
		const fakeWin = { postMessage: vi.fn() };
		const entry = createFrameEntry({ id: "f1", contentWindow: fakeWin, cap: "cap-esc" });
		expect(verifyFrameMessage(entry, fakeWin, { leaf: "escape", key: entry.expectedKey, cap: "cap-esc" }, "null")).toEqual({ ok: true, action: { kind: "escape" } });
		expect(verifyFrameMessage(entry, fakeWin, { leaf: "escape", key: "wrong", cap: "cap-esc" }, "null")).toEqual({ ok: false, reason: "key_mismatch" });

		// 2. Integration check: HTML artifact open in dominant mode inside WorkbenchShell
		const store = new SyncStore();
		const cache = new ColdCache();
		const htmlPath = "deliverables/fixture-esc/interactive.html";
		store.hydrate(makeBootstrap([makeIssue("fixture-esc", "沙箱 Esc 退出", {
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: `path:${htmlPath}`, kind: "html", label: "interactive.html", path: htmlPath, updatedAt: NOW }],
		})]));

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("interactive.html") && url.includes("/page")) {
				return new Response("<!doctype html><html><body><h1>Interactive</h1></body></html>", { status: 200, headers: { "content-type": "text/html" } });
			}
			return jsonRes({ id: "fixture-esc", body: `![[${htmlPath}]]`, replies: [] });
		}) as unknown as typeof fetch;

		let openTabsFn: ((tabs: readonly WireArtifactTab[]) => void) | null = null;
		let toggleDomFn: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					selectedIssueId="fixture-esc"
					viewportWidth={1440}
					store={store}
					artifactsHasChrome
					issueDetailPanel={(ctx) => {
						openTabsFn = ctx.openArtifacts;
						toggleDomFn = ctx.toggleDominantMode;
						return <div data-test-detail="fixture-esc" />;
					}}
					artifactsPanel={(ctx) => (
						<ArtifactsPane
							issue={ctx.selectedIssue}
							issueId="fixture-esc"
							tabs={ctx.artifactTabs}
							activeTabId={ctx.activeArtifactTab?.id ?? null}
							isDominant={ctx.paneState.mode === "dominant"}
							onToggleDominant={ctx.toggleDominantMode}
							onClose={ctx.closeAllArtifacts}
							cache={cache}
							fetchImpl={fetchImpl}
							store={store}
						/>
					)}
					chatPanel={<div />}
				/>,
			);
		});
		await flush();

		act(() => { openTabsFn!([{ id: `path:${htmlPath}`, kind: "html", label: "interactive.html", path: htmlPath, updatedAt: NOW }]); });
		await flushUntil(() => container.querySelector("iframe") !== null);
		act(() => { toggleDomFn!(); });
		await flush();

		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-chat-mode")).toBe("collapsed");

		// Simulate iframe load handshake to capture parent's issued challenge key
		const iframe = container.querySelector<HTMLIFrameElement>("iframe")!;
		const challenges: Array<{ key?: string; cap?: string }> = [];
		const mockContentWin = { postMessage: vi.fn((msg: unknown) => { if ((msg as { leaf?: string })?.leaf === "challenge") challenges.push(msg as { key?: string; cap?: string }); }) };
		Object.defineProperty(iframe, "contentWindow", { value: mockContentWin, configurable: true });
		act(() => { iframe.dispatchEvent(new Event("load")); });
		const challenge = challenges[0];
		expect(challenge?.key).toBeTruthy();

		// Unfocused iframe posting escape MUST be ignored (fail-closed)
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { source: mockContentWin as unknown as MessageEventSource, origin: "null", data: { leaf: "escape", key: challenge!.key, cap: challenge!.cap ?? "" } }));
		});
		expect(shell.getAttribute("data-chat-mode")).toBe("collapsed");

		// Focused iframe: first restore chat, then the issue.
		Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { source: mockContentWin as unknown as MessageEventSource, origin: "null", data: { leaf: "escape", key: challenge!.key, cap: challenge!.cap ?? "" } }));
		});
		expect(shell.getAttribute("data-chat-mode")).toBe("dock");

		act(() => {
			window.dispatchEvent(new MessageEvent("message", { source: mockContentWin as unknown as MessageEventSource, origin: "null", data: { leaf: "escape", key: challenge!.key, cap: challenge!.cap ?? "" } }));
		});
		expect(shell.getAttribute("data-artifacts-open")).toBe("false");
	});

	it("hides dominant toggle in /chat/:actorId below 1024px so first Escape and Return close preview immediately", async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
			if (url.includes("/api/work-file")) return new Response("# Worker Report", { status: 200, headers: { "content-type": "text/markdown" } });
			if (url.includes("/api/agents/worker-1/rounds")) {
				return jsonRes({
					rounds: [{ id: 1, at: NOW, trigger: { messages: [{ ref: "bm-1", from: "worker-1", at: NOW, text: "交付物：![[deliverables/fixture-worker-artifact/report.md]]" }] } }],
				});
			}
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: {}, models: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true, configuredRuntimeCount: 1 });
			return jsonRes({ code: "NOT_FOUND", error: `Unexpected fetch: ${url}` }, 404);
		});

		Object.defineProperty(window, "innerWidth", { value: 900, configurable: true, writable: true });
		window.history.replaceState(null, "", "/chat/worker-1");
		syncStore.setAuthState({ checked: true, authenticated: true });
		syncStore.hydrate(makeBootstrap([], [], [
			{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
			{ id: "worker-1", name: "Worker 1", kind: "worker", status: "idle", updatedAt: NOW },
		]));
		syncStore.applyAction({
			seq: 51, ts: NOW, entityType: "message", entityId: "bm-1", op: "upsert",
			payload: { id: "bm-1", seq: 51, threadId: "actor:worker-1", role: "assistant", senderId: "worker-1", senderName: "Worker 1", text: "交付物：![[deliverables/fixture-worker-artifact/report.md]]", createdAt: NOW },
		});

		act(() => { root.render(<App />); });
		await flushUntil(() => container.querySelector('[data-ref="deliverables/fixture-worker-artifact/report.md"]') !== null);

		// Open preview at 900px (< 1024px)
		act(() => { container.querySelector<HTMLButtonElement>('[data-ref="deliverables/fixture-worker-artifact/report.md"]')!.click(); });
		await flushUntil(() => container.querySelector("[data-chat-artifacts-pane]") !== null);

		// Dominant toggle button MUST NOT be exposed below 1024px
		expect(container.querySelector("[data-chat-artifacts-pane] [data-dominant-toggle]")).toBeNull();

		// The switch lives outside the hidden column. Switching preserves both panes.
		const view = container.querySelector<HTMLElement>("[data-chat-page-shell] > [data-branch-view]")!;
		const preview = container.querySelector("[data-chat-artifacts-pane]");
		const chat = container.querySelector("[data-branch-conversation]");
		expect(preview?.querySelector("textarea")).toBeNull();
		expect([...container.querySelectorAll("[data-chat-composer-bar]")]).toEqual([chat?.querySelector("[data-chat-composer-bar]")]);
		const [conversation, artifact] = view.querySelectorAll("button");
		expect(view.dataset.branchView).toBe("artifact");
		act(() => conversation!.click());
		expect(view.dataset.branchView).toBe("chat");
		expect(conversation!.getAttribute("aria-pressed")).toBe("true");
		expect(container.querySelector("[data-chat-artifacts-pane]")).toBe(preview);
		act(() => artifact!.click());
		expect(view.dataset.branchView).toBe("artifact");
		expect(container.querySelector("[data-branch-conversation]")).toBe(chat);
		act(() => conversation!.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-ref="deliverables/fixture-worker-artifact/report.md"]')!.click());
		expect(view.dataset.branchView).toBe("artifact");

		// 1st Escape MUST close preview immediately
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		await flush();
		expect(container.querySelector("[data-chat-artifacts-pane]")).toBeNull();

		expect(container.querySelector("[data-branch-view]")).toBeNull();

		// Re-open and verify 1st click on "收起预览" closes immediately
		act(() => { container.querySelector<HTMLButtonElement>('[data-ref="deliverables/fixture-worker-artifact/report.md"]')!.click(); });
		await flushUntil(() => container.querySelector("[data-chat-artifacts-pane]") !== null);
		act(() => { container.querySelector<HTMLButtonElement>("[data-chat-artifacts-pane] [data-artifacts-return-issue]")!.click(); });
		await flush();
		expect(container.querySelector("[data-chat-artifacts-pane]")).toBeNull();

		// At >= 1024px, dominant toggle IS shown, and shrinking below 1024px clears dominant so 1st Escape still closes
		Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
		act(() => { window.dispatchEvent(new Event("resize")); });
		await flush();
		act(() => { container.querySelector<HTMLButtonElement>('[data-ref="deliverables/fixture-worker-artifact/report.md"]')!.click(); });
		await flushUntil(() => container.querySelector("[data-chat-artifacts-pane] [data-dominant-toggle]") !== null);
		act(() => { container.querySelector<HTMLButtonElement>("[data-chat-artifacts-pane] [data-dominant-toggle]")!.click(); });
		await flush();
		expect(container.querySelector("[data-chat-artifacts-pane] [data-artifacts-pane]")?.getAttribute("data-dominant")).toBe("true");
		expect(container.querySelector("[data-chat-artifacts-pane] textarea")).toBeNull();
		expect(container.querySelectorAll("[data-chat-composer-bar]")).toHaveLength(1);

		Object.defineProperty(window, "innerWidth", { value: 900, configurable: true, writable: true });
		act(() => { window.dispatchEvent(new Event("resize")); });
		await flush();
		expect(container.querySelector("[data-chat-artifacts-pane] [data-dominant-toggle]")).toBeNull();
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		await flush();
		expect(container.querySelector("[data-chat-artifacts-pane]")).toBeNull();
		fetchSpy.mockRestore();
	});

	it("refreshes already-open deliverable tabs on derivedIssueTabs path sync, new SSE chat ref message, and re-clicking preview", async () => {
		const store = new SyncStore();
		const cache = new ColdCache();
		const liveLane = new LiveLaneStore();
		const shortPath = "deliverables/fixture-history/discovery-draft-zh.md";
		const canonPath = "local:~/workspace/deliverables/fixture-history/discovery-draft-zh.md";
		const htmlPath = "deliverables/fixture-history/decision.html";

		// Issue starts with NO artifactTabs (deliverable referenced only in chat message)
		store.hydrate(
			makeBootstrap(
				[makeIssue("fixture-history", "Discovery 双轨草案")],
				[{
					id: "m-4309-1",
					seq: 11,
					threadId: "issue:fixture-history",
					issueId: "fixture-history",
					role: "assistant",
					senderId: "agent1",
					senderName: "Master",
					text: `第一版草案已写好：\n\n![[${shortPath}]]\n\n![[${htmlPath}]]`,
					createdAt: NOW - 5_000,
				}],
			),
		);

		let mdRev = 1;
		let htmlRev = 1;
		let mdFetches = 0;
		let htmlFetches = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/fixture-history")) {
				return jsonRes({ id: "fixture-history", title: "Discovery 双轨草案", state: "open", status: "doing", body: "请评审", artifactTabs: [], replies: [] });
			}
			if (url.includes("/api/work-file") && url.includes("discovery-draft-zh.md")) {
				mdFetches += 1;
				return new Response(`# Discovery Draft Rev ${mdRev}`, { status: 200, headers: { "content-type": "text/markdown", etag: `"md-v${mdRev}"` } });
			}
			if (url.includes("decision.html") && url.includes("/page")) {
				htmlFetches += 1;
				return new Response(`<!doctype html><html><body><h1>Decision HTML V${htmlRev}</h1></body></html>`, { status: 200, headers: { "content-type": "text/html" } });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<WorkbenchShell
					selectedIssueId="fixture-history"
					viewportWidth={1440}
					store={store}
					artifactsHasChrome
					issueDetailPanel={(ctx) => (
						<IssueDetailPane
							issueId="fixture-history"
							store={store}
							cache={cache}
							fetchImpl={fetchImpl}
							onOpenArtifacts={ctx.openArtifacts}
							activeArtifactTarget={ctx.artifactsOpen ? artifactTargetOf(ctx.activeArtifactTab) : null}
						/>
					)}
					artifactsPanel={(ctx) => (
						<ArtifactsPane
							issue={ctx.selectedIssue}
							issueId="fixture-history"
							tabs={ctx.artifactTabs}
							activeTabId={ctx.activeArtifactTab?.id ?? null}
							onSelectTab={ctx.activateArtifactTab}
							onCloseTab={ctx.closeArtifactTab}
							onClose={ctx.closeAllArtifacts}
							onRefClick={ctx.openRef}
							cache={cache}
							fetchImpl={fetchImpl}
							liveLane={liveLane}
							store={store}
						/>
					)}
					chatPanel={(ctx) => (
						<ChatPane
							selectedIssue={ctx.selectedIssue ?? null}
							issueId="fixture-history"
							store={store}
							cache={cache}
							fetchImpl={fetchImpl}
							liveLane={liveLane}
							onRefClick={ctx.openRef}
							activeArtifactTarget={ctx.artifactsOpen ? artifactTargetOf(ctx.activeArtifactTab) : null}
						/>
					)}
				/>,
			);
		});
		await flushUntil(() => container.querySelector(`[data-ref="${shortPath}"]`) !== null);

		// 1. Open deliverable from chat message (id="path:deliverables/fixture-history/discovery-draft-zh.md", no updatedAt) -> loads Rev 1
		act(() => { container.querySelector<HTMLButtonElement>(`[data-ref="${shortPath}"]`)!.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("Discovery Draft Rev 1"));
		expect(mdFetches).toBe(1);

		// 2. Agent updates file on disk to Rev 2 AND sends a new SSE chat message re-referencing the same path (NOT in issue.artifactTabs)
		mdRev = 2;
		act(() => {
			store.applyAction({
				seq: 55, ts: NOW + 1_000, entityType: "message", entityId: "m-4309-2", op: "upsert",
				payload: {
					id: "m-4309-2", seq: 55, threadId: "issue:fixture-history", issueId: "fixture-history",
					role: "assistant", senderId: "agent1", senderName: "Master",
					text: `已按你的反馈改完第 2 版：\n\n![[${shortPath}]]`,
					createdAt: NOW + 1_000,
				},
			});
		});
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("Discovery Draft Rev 2"));
		expect(mdFetches).toBe(2);

		// 3. Server pushes derivedIssueTabs update via SSE with a DIFFERENT tab id + canonical path + newer updatedAt -> syncs & loads Rev 3
		mdRev = 3;
		act(() => {
			store.applyAction({
				seq: 56, ts: NOW + 2_000, entityType: "issue", entityId: "fixture-history", op: "upsert",
				payload: makeIssue("fixture-history", "Discovery 双轨草案", {
					updatedAt: NOW + 2_000,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "srv-tab-4309", kind: "md", label: "第 3 版终审草案", path: canonPath, updatedAt: NOW + 2_000 }],
				}),
			});
		});
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("Discovery Draft Rev 3"));
		expect(container.querySelector("[data-workspace-header] [role='tab'][aria-selected='true']")?.textContent).toContain("第 3 版终审草案");
		expect(mdFetches).toBe(3);

		// 4. Silent disk update to Rev 4 (no SSE) + user re-clicks "右侧预览" on the chat card -> bumps refreshNonce and loads Rev 4!
		mdRev = 4;
		act(() => { container.querySelector<HTMLButtonElement>(`[data-ref="${shortPath}"]`)!.click(); });
		await flushUntil(() => (container.querySelector("[data-artifact-markdown]")?.textContent ?? "").includes("Discovery Draft Rev 4"));
		expect(mdFetches).toBe(4);

		// 5. Same re-click refresh works for HTML deliverables (V1 -> V2 on disk + re-click)
		act(() => { container.querySelector<HTMLButtonElement>(`[data-ref="${htmlPath}"]`)!.click(); });
		await flushUntil(() => (container.querySelector("iframe")?.getAttribute("srcdoc") ?? "").includes("Decision HTML V1"));
		expect(htmlFetches).toBe(1);

		htmlRev = 2;
		act(() => { container.querySelector<HTMLButtonElement>(`[data-ref="${htmlPath}"]`)!.click(); });
		await flushUntil(() => (container.querySelector("iframe")?.getAttribute("srcdoc") ?? "").includes("Decision HTML V2"));
		expect(htmlFetches).toBe(2);

		// 6. useArtifactTabList (BranchChat) syncs derived sourceTabs by canonical path & bumps refreshNonce on re-click
		let listApi: ReturnType<typeof useArtifactTabList> | null = null;
		function TabListHarness({ sourceTabs }: { sourceTabs?: readonly WireArtifactTab[] }) {
			listApi = useArtifactTabList(sourceTabs);
			return <div data-tab-count={listApi.tabs.length} />;
		}
		const sub = document.createElement("div");
		document.body.appendChild(sub);
		const subRoot = createRoot(sub);
		act(() => { subRoot.render(<TabListHarness sourceTabs={[]} />); });
		act(() => { listApi!.openTabs([{ id: `path:${shortPath}`, kind: "md", label: "discovery-draft-zh.md", path: shortPath }]); });
		expect(listApi!.tabs[0]!.updatedAt).toBeUndefined();
		expect(listApi!.tabs[0]!.refreshNonce).toBeUndefined();

		act(() => { subRoot.render(<TabListHarness sourceTabs={[{ id: "srv-99", kind: "md", label: "已同步标题", path: canonPath, updatedAt: NOW + 9_000 }]} />); });
		expect(listApi!.tabs[0]!.updatedAt).toBe(NOW + 9_000);
		expect(listApi!.tabs[0]!.label).toBe("已同步标题");

		act(() => { listApi!.openTabs([{ id: `path:${shortPath}`, kind: "md", label: "discovery-draft-zh.md", path: shortPath }]); });
		expect(listApi!.tabs[0]!.refreshNonce).toBe(1);
		act(() => subRoot.unmount());
		sub.remove();
	});

	it("auto-expands collapsed desktop chat dock and surfaces visible indicator/toast on narrow overlay and mobile preview", async () => {
		const store = new SyncStore();
		const issueId = "fixture-draft";
		const key = draftKeyForIssue(issueId);
		writeDraft(key, "");
		store.hydrate(makeBootstrap([makeIssue(issueId, "隐藏对话草稿反馈")]));

		// 1. Desktop collapsed dock (1280px) -> draft injection auto-expands chat dock
		let collapseDockFn: (() => void) | undefined;
		act(() => {
			root.render(
				<>
					<WorkbenchShell
						selectedIssueId={issueId}
						viewportWidth={1280}
						store={store}
						issueDetailPanel={<div />}
						chatPanel={(ctx) => {
							collapseDockFn = ctx.onCollapseDock;
							return <div data-test-chat-mounted="true" />;
						}}
					/>
					<ToastHost />
				</>,
			);
		});
		await flush();
		act(() => { collapseDockFn?.(); });
		await flush();
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-chat-mode")).toBe("collapsed");
		expect(container.querySelector("[data-test-chat-mounted]")).toBeNull();

		act(() => {
			injectArtifactDraft({ frameId: "f-4322", sourceId: "plan.html", draftId: "d1", text: "选择方案 A", mode: "toggle", itemId: "opt-a", issueId, createdAt: NOW }, key);
		});
		await flush();
		expect(shell.getAttribute("data-chat-mode")).toBe("dock");
		expect(container.querySelector("[data-test-chat-mounted]")).not.toBeNull();
		expect(readDraft(key)).toContain("选择方案 A");

		// 2. Narrow desktop overlay (780px, chatOverlayOpen=false) -> lights up overlay toggle badge + shows Toast
		writeDraft(key, "");
		act(() => {
			root.render(
				<>
					<WorkbenchShell selectedIssueId={issueId} viewportWidth={780} store={store} issueDetailPanel={<div />} chatPanel={<div />} />
					<ToastHost />
				</>,
			);
		});
		await flush();
		const overlayToggle = container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")!;
		expect(overlayToggle).not.toBeNull();
		expect(overlayToggle.getAttribute("data-chat-draft-pending")).toBeNull();

		act(() => {
			injectArtifactDraft({ frameId: "f-4322-b", sourceId: "plan.html", draftId: "d2", text: "选择方案 B", mode: "toggle", itemId: "opt-b", issueId, createdAt: NOW }, key);
		});
		await flush();
		expect(container.querySelector("[data-chat-overlay-toggle]")?.getAttribute("data-chat-draft-pending")).toBe("true");
		expect(container.querySelector("[data-chat-draft-dot]")).not.toBeNull();
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("已加入对话草稿");

		// Opening the overlay clears the pending indicator
		act(() => { container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")!.click(); });
		await flush();
		expect(container.querySelector("[data-chat-draft-dot]")).toBeNull();

		// 3. Mobile artifacts pane (390px, compactPane="artifacts") -> shows Toast for add & remove
		writeDraft(key, "");
		act(() => {
			root.render(
				<>
					<WorkbenchShell selectedIssueId={issueId} viewportWidth={390} compactPane="artifacts" store={store} issueDetailPanel={<div />} artifactsPanel={<div />} chatPanel={<div />} />
					<ToastHost />
				</>,
			);
		});
		await flush();
		act(() => {
			injectArtifactDraft({ frameId: "f-4322-m", sourceId: "mobile.html", draftId: "d3", text: "同意上线", mode: "toggle", itemId: "opt-m", issueId, createdAt: NOW }, key);
		});
		await flush();
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("已加入对话草稿");

		act(() => {
			injectArtifactDraft({ frameId: "f-4322-m", sourceId: "mobile.html", draftId: "d4", text: "同意上线", mode: "toggle", itemId: "opt-m", issueId, createdAt: NOW }, key);
		});
		await flush();
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("已从对话草稿移除");
	});

	it("ChatPane: keeps disconnect banner visible with reconnecting copy during 'resetting' resync status", async () => {
		const store = new SyncStore();
		const liveLane = new LiveLaneStore();
		store.hydrate(makeBootstrap([]));
		store.setConnectionStatus("resetting");

		act(() => {
			root.render(<WorkbenchShell viewportWidth={1440} store={store} standaloneMainChatPanel={<ChatPane store={store} liveLane={liveLane} />} />);
		});
		await flush();

		const banner = container.querySelector<HTMLElement>("[data-offline-banner]");
		expect(container.querySelectorAll("[data-offline-banner], [data-chat-offline-banner]")).toHaveLength(1);
		expect(banner?.getAttribute("data-connection-status")).toBe("resetting");
		expect(banner?.textContent).toContain("正在后台重连");

		act(() => { store.setConnectionStatus("open"); });
		await flush();
		expect(container.querySelector("[data-offline-banner]")).toBeNull();
	});
});

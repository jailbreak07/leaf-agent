// @vitest-environment jsdom
import { readingSessions } from "@/core/state/reading-memory.ts";
import { artifactTargetOf } from "@/app/artifact-draft.ts";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 19, 15, 0, 0);
const PROTO_REL = "deliverables/I3130/mission-control-prototype.html";
const PROTO_CANON = `local:~/LeafAgent/projects/Master/${PROTO_REL}`;
const ARCH_REL = "deliverables/I3130/system1-system2-unified-architecture-zh.md";

async function flushMicrotasks(rounds = 8): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id,
		title,
		state: "open",
		status: "doing",
		priority: 2,
		assigneeId: "user",
		ownerSignal: "needs_decision",
		updatedAt: NOW - 1_000,
		hasArtifacts: true,
		artifactCount: 2,
		artifactTabs: [
			{ id: `path:${PROTO_REL}`, kind: "html", label: "mission-control-prototype.html", path: PROTO_REL },
			{ id: `path:${ARCH_REL}`, kind: "md", label: "system1-system2-unified-architecture-zh.md", path: ARCH_REL },
		],
		sources: [],
		...overrides,
	};
}

function makeBootstrap(extraMessages: WireMessage[] = []): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i4306",
		seq: 20,
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [
			makeIssue("I4303", "四条高价值主线拍板"),
			makeIssue("I4304", "另一个工单", { hasArtifacts: false, artifactCount: 0, artifactTabs: [] }),
		],
		recentMessages: [
			{
				id: "m-i4303-1",
				seq: 11,
				threadId: "issue:I4303",
				issueId: "I4303",
				role: "assistant",
				senderId: "agent1",
				senderName: "Master",
				text: `先点开原型看体感：\n\n![[${PROTO_REL}]]\n\n![[${ARCH_REL}]]`,
				createdAt: NOW - 500,
			},
			...extraMessages,
		],
	});
}

function createMockFetch(): typeof fetch {
	return vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/api/issues/I4303")) {
			return jsonRes({
				id: "I4303",
				title: "四条高价值主线拍板",
				state: "open",
				status: "doing",
				priority: 2,
				assigneeId: "user",
				updatedAt: NOW - 1_000,
				body: `请审阅交付物：\n\n![[${PROTO_REL}]]\n\n![[${ARCH_REL}]]`,
				artifactTabs: [
					{ id: `path:${PROTO_REL}`, kind: "html", label: "mission-control-prototype.html", path: PROTO_REL },
					{ id: `path:${ARCH_REL}`, kind: "md", label: "system1-system2-unified-architecture-zh.md", path: ARCH_REL },
				],
				replies: [
					{
						id: "m-i4303-1",
						seq: 11,
						senderId: "agent1",
						senderName: "Master",
						role: "assistant",
						text: `先点开原型看体感：\n\n![[${PROTO_REL}]]\n\n![[${ARCH_REL}]]`,
						createdAt: NOW - 500,
					},
				],
			});
		}
		if (url.includes("/api/issues/I4304")) {
			return jsonRes({
				id: "I4304",
				title: "另一个工单",
				state: "open",
				status: "todo",
				priority: 2,
				assigneeId: "user",
				updatedAt: NOW - 1_000,
				body: "纯文本正文",
				artifactTabs: [],
				replies: [],
			});
		}
		if (url.includes("/page") || url.includes("/raw")) {
			return new Response("<html><body><h1>Prototype</h1></body></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			});
		}
		return jsonRes({ ok: true });
	}) as unknown as typeof fetch;
}

describe("Deliverable preview button highlight & preview drawer state machine sync", () => {
	let container: HTMLDivElement;
	let root: Root;
	let origFetch: typeof fetch;

	beforeEach(() => {
		readingSessions.clear();
		origFetch = globalThis.fetch;
		globalThis.fetch = createMockFetch();
		localStorage.clear();
		sessionStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		globalThis.fetch = origFetch;
		vi.restoreAllMocks();
	});

	function renderWorkbench(opts: {
		store: SyncStore;
		cache: ColdCache;
		fetchImpl: typeof fetch;
		viewportWidth: number;
		selectedIssueId?: string | null;
		stageContent?: ReactNode;
		liveLane?: LiveLaneStore;
	}) {
		const liveLane = opts.liveLane ?? new LiveLaneStore();
		act(() => {
			root.render(
				<WorkbenchShell
					store={opts.store}
					viewportWidth={opts.viewportWidth}
					selectedIssueId={opts.selectedIssueId}
					stageContent={opts.stageContent}
					artifactsHasChrome
					issueDetailPanel={(ctx) =>
						ctx.selectedIssueId ? (
							<IssueDetailPane
								issueId={ctx.selectedIssueId}
								store={opts.store}
								cache={opts.cache}
								fetchImpl={opts.fetchImpl}
								liveLane={liveLane}
								onOpenArtifacts={ctx.openArtifacts}
								mobileMode={ctx.isMobile}
								mobileSegment={ctx.mobileSegment}
								onMobileSegmentChange={ctx.setMobileSegment}
								onMobileBack={ctx.mobileBackToInbox}
								activeArtifactTarget={ctx.artifactsOpen ? artifactTargetOf(ctx.activeArtifactTab) : null}
								headerTrailing={!ctx.artifactsOpen ? ctx.chatReopenTrigger : undefined}
							/>
						) : null
					}
					artifactsPanel={(ctx) =>
						ctx.paneState.mode !== "three_pane" ? (
							<ArtifactsPane
								issue={ctx.selectedIssue}
								issueId={ctx.selectedIssueId ?? undefined}
								tabs={ctx.artifactTabs}
								activeTabId={ctx.activeArtifactTab?.id ?? null}
								isDominant={ctx.paneState.mode === "dominant" && ctx.canToggleDominant}
								onSelectTab={ctx.activateArtifactTab}
								onCloseTab={ctx.closeArtifactTab}
								onToggleDominant={ctx.canToggleDominant ? ctx.toggleDominantMode : undefined}
								onReturnToIssue={ctx.paneState.mode === "dominant" || !ctx.canToggleDominant ? ctx.returnToIssue : undefined}
								onClose={ctx.closeAllArtifacts}
								headerTrailing={ctx.chatReopenTrigger}
								onRefClick={ctx.openRef}
								cache={opts.cache}
								fetchImpl={opts.fetchImpl}
								liveLane={liveLane}
								store={opts.store}
							/>
						) : null
					}
					chatPanel={(ctx) => (
						<ChatPane
							selectedIssue={ctx.selectedIssue ?? null}
							issueId={ctx.selectedIssueId}
							title="主对话"
							minimalHeader
							dockedTabs
							centered={ctx.chatExpanded}
							mobileMode={ctx.isMobile}
							onMobileSegmentChange={ctx.setMobileSegment}
							onMobileBack={ctx.mobileBackToInbox}
							onCollapseDock={ctx.onCollapseDock}
							onExpand={ctx.onToggleChatExpand}
							expanded={ctx.chatExpanded}
							onRefClick={ctx.openRef}
							activeArtifactTarget={ctx.artifactsOpen ? artifactTargetOf(ctx.activeArtifactTab) : null}
							store={opts.store}
							cache={opts.cache}
							fetchImpl={opts.fetchImpl}
							liveLane={liveLane}
						/>
					)}
					standaloneMainChatPanel={(ctx) => (
						<ChatPane
							selectedIssue={null}
							issueId={null}
							title="主对话"
							centered
							onRefClick={ctx.openRef}
							activeArtifactTarget={ctx.artifactsOpen ? artifactTargetOf(ctx.activeArtifactTab) : null}
							store={opts.store}
							cache={opts.cache}
							fetchImpl={opts.fetchImpl}
							liveLane={liveLane}
						/>
					)}
				/>,
			);
		});
	}

	it.each([1024, 1280, 1495])("leaves manual rail choices intact through preview and fullscreen at %ipx", async viewportWidth => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		localStorage.setItem("artifacts.rail.pinned.narrow", "1");
		renderWorkbench({ store, cache: new ColdCache(), fetchImpl: createMockFetch(), viewportWidth,
			selectedIssueId: "I4303" });
		await flushMicrotasks();
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
		const preview = (pane: string, path: string) => click(
			`[data-pane="${pane}"] [data-ref-embed-card="${path}"] [data-ref-action="open-pane"]`);
		const rail = (folded: boolean) => {
			expect(shell.dataset.railFolded).toBe(String(folded));
			expect(shell.style.gridTemplateColumns.startsWith("56px ")).toBe(folded);
		};
		rail(false);
		preview("chat", PROTO_REL);
		rail(false);
		click("[data-tab-id='issue']");
		rail(false);
		preview("main", ARCH_REL);
		rail(false);
		preview("chat", PROTO_REL);
		click(`[data-tab-id="path:${ARCH_REL}"]`);
		rail(false);
		click("[data-stage-fullscreen-toggle]");
		click("[data-stage-fullscreen-toggle]");
		rail(false);
		click("[data-tab-id='issue']");
		rail(false);
		click("[data-inbox-collapse-toggle]");
		preview("chat", PROTO_REL);
		rail(true);
		click("[data-tab-id='issue']");
		rail(true);
	});

	it.each([1000, 1440])("leaves chat docked and highlights the document selected from chat at %ipx", async viewportWidth => {
		const store = new SyncStore();
		const seed = makeBootstrap();
		store.hydrate(seed);
		renderWorkbench({ store, cache: new ColdCache(), fetchImpl: createMockFetch(), viewportWidth, selectedIssueId: seed.openIssues[0]!.id });
		await flushMicrotasks();
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const button = () => container.querySelector<HTMLButtonElement>(
			'[data-pane="chat"] [data-ref-embed-card="' + PROTO_REL + '"] [data-ref-action="open-pane"]')!;
		const expandBtn = shell.querySelector<HTMLButtonElement>("[data-chat-expand]");
		expect(expandBtn).not.toBeNull();
		act(() => button().click());
		expect(shell.dataset.chatMode).toBe("dock");
		expect(shell.querySelectorAll("[data-workspace-pane]")).toHaveLength(1);
		expect(button().dataset.refOpenState).toBe("open");
		// Expanding chat hides the stage and clears open highlight; clicking a deliverable card restores split view visibly.
		act(() => expandBtn!.click());
		expect(shell.dataset.chatMode).toBe("full");
		expect(shell.dataset.artifactsOpen).toBe("false");
		expect(button().dataset.refOpenState).toBe("closed");
		act(() => button().click());
		expect(shell.dataset.chatMode).toBe("dock");
		expect(shell.dataset.artifactsOpen).toBe("true");
		expect(button().dataset.refOpenState).toBe("open");
		act(() => shell.querySelector<HTMLButtonElement>('[data-tab-id="issue"]')!.click());
		expect(button().dataset.refOpenState).toBe("closed");
	});

	it(
		"closes narrow-desktop chat overlay when opening a deliverable from chat and clears highlight " +
			"while overlay covers preview",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const cache = new ColdCache();
		const fetchImpl = createMockFetch();

		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 780, selectedIssueId: "I4303" });
		await flushMicrotasks();

		const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const chatPane = () => container.querySelector<HTMLElement>('[data-pane="chat"]')!;
		const chatBtn = () =>
			container.querySelector<HTMLButtonElement>(
				`[data-pane="chat"] [data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`);

		// Open chat overlay drawer
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")?.click();
		});
		expect(chatPane().getAttribute("data-chat-overlay-open")).toBe("true");

		// Click deliverable card inside overlay -> overlay closes and artifact pane becomes visible
		act(() => {
			chatBtn()?.click();
		});
		expect(chatPane().getAttribute("data-chat-overlay-open")).toBe("false");
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(container.querySelector('[data-workspace-body]:not([hidden]) [data-pane="artifacts"]')).not.toBeNull();

		// Reopen chat overlay over the open artifact -> card inside overlay is not falsely shown as visible/open
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")?.click();
		});
		expect(chatPane().getAttribute("data-chat-overlay-open")).toBe("true");
		expect(shell().getAttribute("data-artifacts-open")).toBe("false");
		expect(chatBtn()?.getAttribute("data-ref-open-state")).toBe("closed");

		// Clicking the SAME card closes overlay and reveals the artifact again
		act(() => {
			chatBtn()?.click();
		});
		expect(chatPane().getAttribute("data-chat-overlay-open")).toBe("false");
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
	});

	it(
		"keeps button highlight and pane open state strictly synchronized across issue tab, Esc, " +
			"fullscreen toggle, deliverable switching, and reopening the same item",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const cache = new ColdCache();
		const fetchImpl = createMockFetch();

		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 1440, selectedIssueId: "I4303" });
		await flushMicrotasks();

		const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const detailBtn = (target: string) =>
			container.querySelector<HTMLButtonElement>(
				`[data-issue-detail-pane="I4303"] [data-ref-embed-card="${target}"] [data-ref-action="open-pane"]`);

		expect(detailBtn(PROTO_REL)?.getAttribute("data-ref-open-state")).toBe("closed");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("closed");

		// Open A -> only A is highlighted
		act(() => {
			detailBtn(PROTO_REL)?.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(detailBtn(PROTO_REL)?.getAttribute("data-ref-open-state")).toBe("open");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("closed");

		// Switch to B -> A clears, B highlights
		act(() => {
			detailBtn(ARCH_REL)?.click();
		});
		expect(detailBtn(PROTO_REL)?.getAttribute("data-ref-open-state")).toBe("closed");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("open");

		// Escape first restores chat, then selects the issue.
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")?.click();
		});
		expect(shell().getAttribute("data-chat-mode")).toBe("collapsed");
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("open");

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("false");
		expect(detailBtn(PROTO_REL)?.getAttribute("data-ref-open-state")).toBe("closed");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("closed");

		// Re-click the SAME previously selected artifact B -> MUST reopen
		act(() => {
			detailBtn(ARCH_REL)?.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("open");

		// Select the issue tab -> clears highlight, and clicking B again reopens
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-tab-id='issue']")?.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("false");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("closed");

		act(() => {
			detailBtn(ARCH_REL)?.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("open");

		// Issue documents stay available across tab switches.
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-tab-id="path:' + PROTO_REL + '"]')!.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("closed");
		expect(detailBtn(PROTO_REL)?.getAttribute("data-ref-open-state")).toBe("open");

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-tab-id="issue"]')!.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("false");
		expect(detailBtn(PROTO_REL)?.getAttribute("data-ref-open-state")).toBe("closed");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("closed");

		act(() => {
			detailBtn(ARCH_REL)?.click();
		});
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(detailBtn(ARCH_REL)?.getAttribute("data-ref-open-state")).toBe("open");
	});

	it("isolates issue previews and restores Main Chat previews after stage changes until explicitly closed", async () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap([
				{
					id: "m-main-1",
					seq: 12,
					threadId: "main",
					issueId: null,
					role: "assistant",
					senderId: "agent1",
					senderName: "Master",
					text: `主对话报告：\n\n![[${PROTO_REL}]]`,
					createdAt: NOW - 100,
				},
			]),
		);
		const cache = new ColdCache();
		const fetchImpl = createMockFetch();

		// 1. Open artifact on , switch to -> artifact pane closes cleanly
		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 1440, selectedIssueId: "I4303" });
		await flushMicrotasks();
		act(() => {
			container
				.querySelector<HTMLButtonElement>(
					`[data-issue-detail-pane="I4303"] [data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`)
				?.click();
		});
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");

		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 1440, selectedIssueId: "I4304" });
		await flushMicrotasks();
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-layout")).toBe("workspace");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("false");

		// 2. Open artifact on Main Chat (selectedIssueId=null) -> navigate to custom stage -> return to Main Chat ->
		// same pane
		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 1440, selectedIssueId: null });
		await flushMicrotasks();
		act(() => {
			container
				.querySelector<HTMLButtonElement>(
					`[data-pane="main"] [data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`)
				?.click();
		});
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");

		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 1440, selectedIssueId: null,
			stageContent: <div data-board-stage="">Board</div> });
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("false");

		const main = { store, cache, fetchImpl, viewportWidth: 1440, selectedIssueId: null };
		renderWorkbench(main);
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-layout")).toBe("four_pane");
		expect(container.querySelector(
			`[data-pane="main"] [data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`)
				?.getAttribute("data-ref-open-state")).toBe("open");
		expect(readingSessions.get("main")?.pane?.tabs[0]?.path).toContain(PROTO_REL);

		act(() => container.querySelector<HTMLButtonElement>("[data-artifacts-close]")!.click());
		window.dispatchEvent(new Event("pagehide"));
		expect(new Map<string, { pane?: unknown }>(JSON.parse(localStorage.getItem("leaf.reading.v1")!))
			.get("main")?.pane).toBeUndefined();
		renderWorkbench({ ...main, stageContent: <div /> });
		renderWorkbench(main);
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-layout")).toBe("three_pane");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("false");
		expect(
			container
				.querySelector<HTMLButtonElement>(
					`[data-pane="main"] [data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`)
				?.getAttribute("data-ref-open-state"),
		).toBe("closed");
	});

	it("keeps mobile push-stack artifact visibility and highlight synced when leaving artifacts and reopening",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const cache = new ColdCache();
		const fetchImpl = createMockFetch();

		renderWorkbench({ store, cache, fetchImpl, viewportWidth: 390, selectedIssueId: "I4303" });
		await flushMicrotasks();

		const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const detailBtn = () =>
			container.querySelector<HTMLButtonElement>(
				`[data-issue-detail-pane="I4303"] [data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`);

		act(() => {
			detailBtn()?.click();
		});
		expect(shell().getAttribute("data-compact-pane")).toBe("artifacts");
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		expect(container.querySelector('[data-pane="artifacts"]')?.getAttribute("aria-hidden")).toBe("false");

		act(() => {
			container.querySelector<HTMLButtonElement>("[data-artifacts-return-issue]")?.click();
		});
		expect(shell().getAttribute("data-compact-pane")).toBe("main");
		expect(shell().getAttribute("data-artifacts-open")).toBe("false");
		expect(container.querySelector('[data-pane="artifacts"]')?.getAttribute("aria-hidden")).toBe("true");
		expect(detailBtn()?.getAttribute("data-ref-open-state")).toBe("closed");

		// Re-click the same deliverable on mobile -> opens artifacts again
		act(() => {
			detailBtn()?.click();
		});
		expect(shell().getAttribute("data-compact-pane")).toBe("artifacts");
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
	});

	it(
		"matches Vault-relative deliverables/... embeds against canonicalized workspace artifact " +
			"targets without false positives",
		() => {
		const source = `![[${PROTO_REL}]]\n\n![[${ARCH_REL}]]`;
		act(() => {
			root.render(<MarkdownView source={source} activeArtifactTarget={PROTO_CANON} />);
		});
		const protoBtn = container.querySelector<HTMLButtonElement>(
			`[data-ref-embed-card="${PROTO_REL}"] [data-ref-action="open-pane"]`);
		const archBtn = container.querySelector<HTMLButtonElement>(
			`[data-ref-embed-card="${ARCH_REL}"] [data-ref-action="open-pane"]`);
		expect(protoBtn?.getAttribute("data-ref-open-state")).toBe("open");
		expect(protoBtn?.textContent).toBe("预览中");
		expect(archBtn?.getAttribute("data-ref-open-state")).toBe("closed");
		expect(archBtn?.textContent).toBe("预览");
	});
});

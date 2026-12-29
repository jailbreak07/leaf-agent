// @vitest-environment jsdom
import type { WireArtifactTab, WireMessage } from "@/core/protocol/types.ts";
import { App } from "@/app/App.tsx";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread } from "@/core/state/drafts.ts";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushLazy, flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const reqUrl = (input: RequestInfo | URL): string =>
	typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

function setViewport(width: number, height = 900): void {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
}

function activeTextareas(container: HTMLElement): HTMLTextAreaElement[] {
	return [...container.querySelectorAll<HTMLTextAreaElement>("textarea")].filter(
		(el) => !el.disabled && !el.closest("[inert], [aria-hidden='true'], .hidden"),
	);
}

function connectFrameBridge(iframe: HTMLIFrameElement): { source: Window; key: string; cap: string } {
	const source = iframe.contentWindow!;
	const spy = vi.spyOn(source, "postMessage");
	vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
	act(() => {
		iframe.dispatchEvent(new Event("load"));
		iframe.focus();
	});
	const initMsg = spy.mock.calls.find((call) => {
		const payload = call[0] as Record<string, unknown> | null;
		return Boolean(payload && typeof payload.key === "string" && typeof payload.cap === "string");
	})?.[0] as { key: string; cap: string } | undefined;
	if (!initMsg) throw new Error("FrameHost bridge init postMessage not captured");
	return { source, key: initMsg.key, cap: initMsg.cap };
}

function makeMainMessage(overrides: Partial<WireMessage> & { id: string; text: string }): WireMessage {
	return {
		seq: 1,
		threadId: "main",
		issueId: null,
		role: "assistant",
		senderId: "root",
		createdAt: Date.now() - 1_000,
		...overrides,
	};
}

describe("Closed-issue follow-up continuity across standalone view, chat, library, and main preview", () => {
	let dom: DomHarness;
	const touchedIssues = ["I103", "I106", "I201", "I301", "I401"];

	beforeEach(() => {
		dom = createDomHarness();
		localStorage.clear();
		sessionStorage.clear();
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		resetOwnerRailRuntime(syncStore);
		coldCache.clear();
		syncEngine.stop();
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.setAuthState({ checked: true, authenticated: true });
	});

	afterEach(() => {
		syncEngine.stop();
		dom.unmount();
		window.history.replaceState(null, "", "/");
		for (const id of touchedIssues) clearDraft(draftKeyForIssue(id));
		clearDraft(draftKeyForThread("main"));
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		resetOwnerRailRuntime(syncStore);
		coldCache.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("receives a standalone draft and only reopens done, cancelled and exited-assignee issues when the chat sends", async () => {
		vi.useFakeTimers();
		try {
			const now = Date.now();
			const cases = [
				{
					id: "I103",
					status: "done" as const,
					assigneeId: "root",
					routedTo: "root",
				},
				{
					id: "I201",
					status: "cancelled" as const,
					assigneeId: "root",
					routedTo: "root",
				},
				{
					id: "I401",
					status: "done" as const,
					assigneeId: "worker-retired",
					routedTo: "root",
				},
			];

			for (const item of cases) {
				const store = new SyncStore();
				const issue = makeIssue({
					id: item.id,
					title: `历史工单 ${item.id}`,
					state: item.status,
					status: item.status,
					assigneeId: item.assigneeId,
				});
				store.hydrate(
					makeBootstrap({
						actors: [
							{ id: "root", name: "Master", kind: "root", status: "idle", updatedAt: now },
							{ id: "worker-retired", name: "Retired Worker", kind: "worker", status: "exited", issueId: "I401", updatedAt: now - 5_000 },
						],
						openIssues: [issue],
					}),
				);
				const initialRail = makeOwnerRail({
					recent: [
						makeOwnerRailItem({
							id: item.id,
							title: issue.title,
							status: item.status,
							assigneeId: item.assigneeId,
							section: "recent",
						}),
					],
				});
				seedOwnerRail(store, { recent: initialRail.recent });

				let releaseRail!: () => void;
				const rail = new Promise<void>((resolve) => { releaseRail = resolve; });
				let sayCount = 0;
				const fetchImpl: typeof fetch = async (input) => {
					const url = reqUrl(input);
					if (url.includes(`/api/issues/${item.id}/say`)) {
						sayCount += 1;
						return jsonRes({
							ok: true,
							seq: 40 + sayCount,
							input: { seq: 10 + sayCount, issueId: item.id, targetActorId: item.routedTo },
						});
					}
					if (url.includes("/api/issues/owner-rail")) {
						// Keep the optimistic state independent of the server response.
						await rail;
						return jsonRes(
							makeOwnerRail({
								recent: [
									makeOwnerRailItem({
										id: item.id,
										title: issue.title,
										status: "doing",
										assigneeId: item.routedTo,
										section: "recent",
									}),
								],
							}),
						);
					}
					if (url.includes(`/api/issues/${item.id}`)) {
						return jsonRes({ issue: { ...issue, body: "归档结论" }, replies: [] });
					}
					return jsonRes({ ok: true });
				};

				dom.render(<ChatPane issueId={item.id} selectedIssue={issue} store={store} fetchImpl={fetchImpl} undoWindowMs={0} />);
				await flush();

				const textarea = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
				const key = draftKeyForIssue(item.id);
				const choice = "Plan A";
				act(() => {
					localStorage.setItem(key, choice);
					window.dispatchEvent(new StorageEvent("storage", { key, newValue: choice, storageArea: localStorage }));
				});
				expect(textarea.value).toBe(choice);
				expect(sayCount).toBe(0);
				expect(store.getIssueById(item.id)?.status).toBe(item.status);
				act(() => {
					textarea.focus();
					setTextareaValue(textarea, `针对 ${item.id} 补充追问`);
				});
				act(() => {
					dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
				});
				await flush();

				expect(sayCount).toBe(1);
				expect(store.getIssueById(item.id)?.status).toBe("doing");
				expect(dom.container.querySelector("[data-chat-stop]")).not.toBeNull();

				await act(async () => {
					await vi.advanceTimersByTimeAsync(1_100);
				});
				await flush();

				expect(dom.container.textContent).toContain("已发送，等待回复…");

				await act(async () => releaseRail());
				dom.unmount();
				dom = createDomHarness();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the active report anchored in list and preview when sending a follow-up under the 'closed' library filter", async () => {
		setViewport(1280, 900);
		const now = Date.now();
		const store = new SyncStore();
		const closedIssue = makeIssue({
			id: "I106",
			title: "数据库索引压测归档报告",
			state: "done",
			status: "done",
			assigneeId: "root",
		});
		store.hydrate(makeBootstrap({ openIssues: [closedIssue] }));
		seedOwnerRail(store, {
			recent: [makeOwnerRailItem({ id: "I106", title: closedIssue.title, status: "done", section: "recent" })],
		});

		const closedArtifact = {
			id: "I106:deliverables/I106/report.html",
			path: "deliverables/I106/report.html",
			name: "report.html",
			label: "压测评估报告",
			kind: "md" as const,
			issueId: "I106",
			issueTitle: closedIssue.title,
			issueStatus: "done",
			projectId: null,
			updatedAt: now - 2_000,
		};

		let reopenedOnServer = false;
		let closedFilterQueriesAfterReopen = 0;
		const fetchImpl: typeof fetch = async (input) => {
			const url = new URL(reqUrl(input), "http://localhost");
			if (url.pathname === "/api/issues/I106/say") {
				reopenedOnServer = true;
				return jsonRes({
					ok: true,
					seq: 88,
					input: { seq: 15, issueId: "I106", targetActorId: "root" },
				});
			}
			if (url.pathname === "/api/artifacts") {
				const status = url.searchParams.get("status");
				const pathParam = url.searchParams.get("path");
				if (pathParam) {
					return jsonRes({
						ok: true,
						items: [{ ...closedArtifact, issueStatus: reopenedOnServer ? "doing" : "done" }],
					});
				}
				if (status === "closed") {
					if (reopenedOnServer) closedFilterQueriesAfterReopen += 1;
					return jsonRes({ ok: true, items: reopenedOnServer ? [] : [closedArtifact] });
				}
				if (status === "open") {
					return jsonRes({
						ok: true,
						items: reopenedOnServer ? [{ ...closedArtifact, issueStatus: "doing" }] : [],
					});
				}
				return jsonRes({
					ok: true,
					items: [{ ...closedArtifact, issueStatus: reopenedOnServer ? "doing" : "done" }],
				});
			}
			if (url.pathname === "/api/work-file") {
				return jsonRes({
					path: "deliverables/I106/report.html",
					name: "report.html",
					kind: "markdown",
					text: "# 压测评估报告\n\n吞吐提升 2.4x。",
					size: 36,
				});
			}
			if (url.pathname === "/api/issues/owner-rail") {
				return jsonRes(
					makeOwnerRail({
						recent: [
							makeOwnerRailItem({
								id: "I106",
								title: closedIssue.title,
								status: reopenedOnServer ? "doing" : "done",
								section: "recent",
							}),
						],
					}),
				);
			}
			return jsonRes({ ok: true });
		};

		const reply = createDomHarness();
		dom.render(
			<ArtifactsLibraryPage
				store={store}
				fetchImpl={fetchImpl}
				onOpenIssue={issueId => {
					reply.render(<ChatPane issueId={issueId} store={store} fetchImpl={fetchImpl} />);
				}}
			/>,
		);

		await flushUntil(() => dom.container.querySelector('[data-artifact-library-item="deliverables/I106/report.html"]') !== null);
		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-artifacts-scope="closed"]')!.click();
		});
		await flushUntil(() =>
			dom.container.querySelector('[data-artifacts-scope="closed"]')?.getAttribute("aria-selected") === "true" &&
			dom.container.querySelector('[data-artifact-open-issue="I106"]') !== null,
		);
		expect(dom.container.querySelector("textarea")).toBeNull();
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-artifact-open-issue="I106"]')!.click());
		await flushUntil(() => reply.container.querySelector("textarea") !== null);
		const textarea = reply.container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			textarea.focus();
			setTextareaValue(textarea, "请补充 500 并发下的长尾延迟分布");
		});
		act(() => {
			reply.container.querySelector<HTMLButtonElement>('[data-chat-send]')!.click();
		});

		await flushUntil(() => reopenedOnServer && closedFilterQueriesAfterReopen >= 1);
		await flush();

		expect(dom.container.querySelector("[data-artifacts-library-empty]")).toBeNull();
		expect(dom.container.querySelector("[data-artifacts-preview-empty]")).toBeNull();
		const anchoredRow = dom.container.querySelector<HTMLButtonElement>('[data-artifact-library-item="deliverables/I106/report.html"]');
		expect(anchoredRow).not.toBeNull();
		expect(anchoredRow?.getAttribute("aria-selected")).toBe("true");
		expect(dom.container.querySelector('[data-artifacts-issue-group="I106"]')?.textContent).toContain("进行中");
		expect(dom.container.querySelector("[data-artifacts-library-preview]")?.textContent).toContain("压测评估报告");
		reply.unmount();

		// Once user actively switches filters to "open" and back to "closed", the reopened item is no longer pinned under "closed".
		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-artifacts-scope="open"]')!.click();
		});
		await flushUntil(() => dom.container.querySelector('[data-artifacts-scope="open"]')?.getAttribute("aria-selected") === "true");
		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-artifacts-scope="closed"]')!.click();
		});
		await flushUntil(() => dom.container.querySelector("[data-artifacts-preview-empty]") !== null);
		expect(dom.container.textContent).toContain("当前筛选条件下无交付物");
	});

	it("returns from fullscreen to send the report choice in the same main chat", async () => {
		setViewport(1440, 900);
		const closedReportIssue = makeIssue({
			id: "I301",
			title: "季度成本优化结案报告",
			state: "done",
			status: "done",
			assigneeId: "root",
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-301", kind: "html", label: "report.html", path: "deliverables/I301/report.html" }],
		});
		const mainMsg = makeMainMessage({
			id: "m-main-301",
			seq: 1,
			text: "报告已归档：\n\n![[deliverables/I301/report.html]]",
		});
		const boot = makeBootstrap({ openIssues: [closedReportIssue], recentMessages: [mainMsg] });
		syncStore.hydrate(boot);
		seedOwnerRail(syncStore, {
			recent: [makeOwnerRailItem({ id: "I301", title: closedReportIssue.title, status: "done", section: "recent" })],
		});

		const mainSent: Array<Record<string, unknown>> = [];
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail());
			if (url.includes("/api/say")) {
				mainSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonRes({ ok: true, seq: 12, inboxSeq: 6 });
			}
			if (url.includes("/page")) {
				return new Response("<html><body><button>方案甲</button></body></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				});
			}
			return jsonRes({ ok: true });
		}));

		window.history.replaceState(null, "", "/");
		dom.render(<App />);
		await flushLazy(
			() => dom.container.querySelector('[data-ref-embed-card="deliverables/I301/report.html"] [data-ref-action="open-pane"]') !== null,
			10_000,
		);

		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-ref-embed-card="deliverables/I301/report.html"] [data-ref-action="open-pane"]')!.click();
		});
		await flushLazy(() => dom.container.querySelector("[data-dominant-toggle]") !== null, 10_000);

		act(() => {
			dom.container.querySelector<HTMLButtonElement>("[data-dominant-toggle]")!.click();
		});
		await flushLazy(() => !!dom.container.querySelector("[data-artifacts-followup-chat]"));

		const returnBtn = dom.container.querySelector<HTMLButtonElement>("[data-artifacts-return-issue]")!;
		expect(returnBtn.textContent?.trim()).toBe("返回对话");
		expect(returnBtn.getAttribute("aria-label")).toBe("返回对话");
		expect(dom.container.querySelector('[data-artifact-open-issue="I301"]')?.textContent).toBe("查看工单");
		expect(activeTextareas(dom.container)).toHaveLength(0);
		expect(dom.container.querySelector("[data-artifacts-pane] textarea")).toBeNull();

		const htmlFrame = dom.container.querySelector<HTMLIFrameElement>("[data-artifact-html] iframe")!;
		const bridge = connectFrameBridge(htmlFrame);
		act(() => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: bridge.source,
					origin: "null",
					data: { leaf: "draft", key: bridge.key, cap: bridge.cap, id: "opt-1", mode: "toggle", itemId: "opt-1", text: "采用弹性缩容策略" },
				}),
			);
		});
		await flush();
		await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
		await flush();

		expect(dom.container.querySelectorAll("[data-chat-composer-bar]")).toHaveLength(1);
		act(() => returnBtn.click());
		await flushLazy(() => activeTextareas(dom.container).length === 1);
		const dominantTextarea = dom.container.querySelector<HTMLTextAreaElement>('[data-chat-pane] textarea')!;
		expect(dominantTextarea.value).toContain("采用弹性缩容策略");

		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-chat-pane] [data-chat-send]')!.click();
		});
		await flushLazy(() => mainSent.length === 1);
		expect(String(mainSent[0]?.text ?? "")).toContain("采用弹性缩容策略");
	});

	it("offers a mobile issue follow-up before any card has written a draft", async () => {
		const onReturn = vi.fn(), onOpenIssue = vi.fn();
		dom.render(<ArtifactsPane issueId="I301" draftKey={draftKeyForIssue("I301")} isNarrowMobile
			tabs={[{ id: "report", kind: "md", label: "report.md", path: "deliverables/I301/report.md" }]}
			fetchImpl={async () => jsonRes({ kind: "markdown", text: "# 摘要" })} onReturnToIssue={onReturn} onOpenIssue={onOpenIssue} />);
		await flush();
		expect(dom.container.querySelector("[data-artifacts-draft-relay]")).toBeNull();
		const followup = dom.container.querySelector<HTMLButtonElement>("[data-artifacts-followup-chat]")!;
		expect(followup.textContent).toBe("去对话补充追问…");
		act(() => followup.click());
		expect(onOpenIssue).toHaveBeenCalledWith("I301");
		expect(onReturn).not.toHaveBeenCalled();
	});

	it("renders a bottom follow-up bar alongside '返回对话' when ArtifactsPane is dominant in a conversation host without an inline composer", async () => {
		const tabs: WireArtifactTab[] = [
			{ id: "tab-301", kind: "md", label: "report.md", path: "deliverables/I301/report.md" },
		];
		const onReturn = vi.fn();
		const onOpenIssue = vi.fn();
		const fetchImpl: typeof fetch = async () =>
			jsonRes({ path: "deliverables/I301/report.md", name: "report.md", kind: "markdown", text: "# 摘要", size: 10 });

		dom.render(
			<ArtifactsPane
				tabs={tabs}
				activeTabId="tab-301"
				draftKey="leaf:draft:thread:actor:worker-1"
				isDominant
				fetchImpl={fetchImpl}
				onReturnToIssue={onReturn}
				onOpenIssue={onOpenIssue}
			/>,
		);
		await flushUntil(() => dom.container.querySelector("[data-artifacts-followup-bar]") !== null);

		expect(dom.container.querySelector("[data-artifacts-return-issue]")?.textContent?.trim()).toBe("返回对话");
		const chatBtn = dom.container.querySelector<HTMLButtonElement>("[data-artifacts-followup-chat]")!;
		const issueBtn = dom.container.querySelector<HTMLButtonElement>('[data-artifacts-followup-issue="I301"]')!;
		expect(chatBtn.textContent).toBe("去对话补充追问…");
		expect(issueBtn.textContent).toBe("去对话");

		act(() => { chatBtn.click(); });
		expect(onReturn).toHaveBeenCalledTimes(1);

		act(() => { issueBtn.click(); });
		expect(onOpenIssue).toHaveBeenCalledWith("I301");
	});
});

// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerRailProjection, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { submitIssueAction } from "@/data/issue-approval.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { flush, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);

class ImmediateIntersectionObserver {
	static instances: ImmediateIntersectionObserver[] = [];
	readonly observed = new Set<Element>();
	private readonly cb: IntersectionObserverCallback;
	constructor(cb: IntersectionObserverCallback) {
		this.cb = cb;
		ImmediateIntersectionObserver.instances.push(this);
	}
	observe(el: Element) {
		this.observed.add(el);
		this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
			this as unknown as IntersectionObserver);
	}
	unobserve(el: Element) { this.observed.delete(el); }
	disconnect() { this.observed.clear(); }
	takeRecords() { return []; }
}

function setVisible(visible: boolean) {
	Object.defineProperty(document, "hidden", { value: !visible, configurable: true });
	Object.defineProperty(document, "visibilityState", { value: visible ? "visible" : "hidden", configurable: true });
}

interface FlowHarnessProps {
	store: SyncStore;
	cache: ColdCache;
	lane: LiveLaneStore;
	fetchImpl: typeof fetch;
	initialTab: "overview" | "artifacts";
}

function FlowHarness({ store, cache, lane, fetchImpl, initialTab }: FlowHarnessProps) {
	const [tab, setTab] = useState<"overview" | "artifacts">(initialTab);
	const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
	const openIssue = (id: string | null) => {
		setTab("overview");
		setSelectedIssueId(id);
	};
	return (
		<WorkbenchShell
			store={store}
			viewportWidth={1440}
			activeNav={tab}
			selectedIssueId={selectedIssueId}
			onSelectIssue={(id) => openIssue(id)}
			onOpenArtifacts={() => { setTab("artifacts"); setSelectedIssueId(null); }}
			stageContent={tab === "artifacts" ? (
				<ArtifactsLibraryPage
					store={store}
					cache={cache}
					fetchImpl={fetchImpl}
					onOpenIssue={(id) => openIssue(id)}
				/>
			) : undefined}
			issueDetailPanel={(ctx) => ctx.selectedIssueId ? (
				<IssueDetailPane
					issueId={ctx.selectedIssueId}
					store={store}
					liveLane={lane}
					cache={cache}
					fetchImpl={fetchImpl}
					onSubmitAction={(payload) => submitIssueAction(payload, undefined, { store, fetchImpl })}
				/>
			) : null}
			chatPanel={(ctx) => (
				<ChatPane
					pendingVisit={ctx.pendingVisit}
					selectedIssue={ctx.selectedIssue ?? null}
					issueId={ctx.selectedIssueId}
					store={store}
					liveLane={lane}
					cache={cache}
					fetchImpl={fetchImpl}
					dockedTabs
				/>
			)}
		/>
	);
}

describe("reopening a closed issue in place rebuilds viewport read observer without switching tabs", () => {
	let dom: DomHarness;

	beforeEach(() => {
		localStorage.clear();
		setVisible(true);
		ImmediateIntersectionObserver.instances = [];
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	function createScenario(issueId: string, initialLastReadSeq: number, replySeq: number) {
		const closedIssue: WireIssueSummary = makeIssue({
			id: issueId,
			title: `已关工单 ${issueId}`,
			status: "done",
			state: "done",
			assigneeId: "agent1",
			ownerSignal: "quiet",
			lastReadSeq: initialLastReadSeq,
			latestUnreadSeq: initialLastReadSeq,
			updatedAt: NOW - 10_000,
			hasArtifacts: true,
			artifactCount: 1,
		});
		const initialReply: WireMessage = {
			id: `inbox:${initialLastReadSeq}`,
			seq: initialLastReadSeq,
			issueId,
			threadId: `issue:${issueId}`,
			senderId: "agent1",
			role: "assistant",
			text: "此前已交付并结单",
			createdAt: NOW - 20_000,
			seenAt: NOW - 15_000,
		};
		const rootActor: WireActor = { id: "agent1", kind: "root", name: "Leaf", status: "idle", updatedAt: NOW };
		const store = makeStore({
			actors: [rootActor],
			openIssues: [],
			recentMessages: [initialReply],
		});
		store.upsertIssue(closedIssue);
		resetOwnerRailRuntime(store);
		let railState: OwnerRailProjection = seedOwnerRail(store, { pending: [], recent: [] });

		let issueState: WireIssueSummary = closedIssue;
		const readBodies: Array<Record<string, unknown>> = [];
		const reopenCalls: string[] = [];

		const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "http://localhost");
			if (url.pathname === "/api/issues/owner-rail") return jsonRes(railState);
			if (url.pathname === "/api/issues" && url.searchParams.get("state") === "done") {
				return jsonRes({ issues: issueState.status === "done" ? [issueState] : [] });
			}
			if (url.pathname === "/api/artifacts") {
				return jsonRes({
					items: [{
						id: `${issueId}:report.md`,
						issueId,
						issueTitle: issueState.title,
						issueStatus: issueState.status,
						kind: "md",
						name: "report.md",
						label: "report.md",
						path: `deliverables/${issueId}/report.md`,
						updatedAt: NOW - 10_000,
					}],
				});
			}
			if (url.pathname === `/api/issues/${issueId}`) {
				return jsonRes({ issue: { ...issueState, body: "交付说明" }, replies: [], history: [] });
			}
			if (url.pathname === `/api/issues/${issueId}/replies`) {
				return jsonRes({ replies: [initialReply], hasMore: false });
			}
			if (url.pathname === `/api/issues/${issueId}/reopen` && init?.method === "POST") {
				reopenCalls.push(issueId);
				issueState = { ...issueState, status: "doing", state: "doing", updatedAt: NOW - 5_000 };
				railState = makeOwnerRail({
					pending: [],
					recent: [makeOwnerRailItem({
						id: issueId,
						title: issueState.title,
						status: "doing",
						latestVisibleSeq: initialLastReadSeq,
						lastReadSeq: initialLastReadSeq,
						isUnread: false,
						attentionKind: null,
						section: "recent",
					})],
				});
				return jsonRes({ ok: true, seq: initialLastReadSeq + 1, issue: issueState });
			}
			if (url.pathname === `/api/issues/${issueId}/read` && init?.method === "POST") {
				const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
				if (typeof body.lastReadSeq === "number") readBodies.push(body);
				const nextReadSeq = typeof body.lastReadSeq === "number"
					? Math.max(issueState.lastReadSeq ?? 0, body.lastReadSeq)
					: (issueState.lastReadSeq ?? initialLastReadSeq);
				const tabSeenAt = body.tabSeen && typeof body.tabSeen === "object"
					? { ...(issueState.tabSeenAt ?? {}), ...(body.tabSeen as Record<string, number>) }
					: issueState.tabSeenAt;
				issueState = { ...issueState, lastReadSeq: nextReadSeq, ...(tabSeenAt ? { tabSeenAt } : {}),
					...(typeof body.lastReadSeq === "number" ? { ownerSignal: "quiet" } : {}) };
				if (typeof body.lastReadSeq === "number") {
					railState = makeOwnerRail({
						pending: [],
						recent: [makeOwnerRailItem({
							id: issueId,
							title: issueState.title,
							status: "doing",
							latestVisibleSeq: Math.max(replySeq, nextReadSeq),
							lastReadSeq: nextReadSeq,
							isUnread: false,
							attentionKind: null,
							section: "recent",
						})],
					});
				}
				return jsonRes({ ok: true, issueId, lastReadSeq: nextReadSeq, ...(tabSeenAt ? { tabSeenAt }
					: {}), manualUnread: false, ownerSignal: issueState.ownerSignal });
			}
			if (url.pathname.startsWith("/api/files")) return new Response("# Report body");
			return jsonRes({ ok: true });
		});

		const deliverAssistantReply = () => {
			issueState = { ...issueState, status: "doing", state: "doing", ownerSignal: "notify",
				latestUnreadSeq: replySeq, updatedAt: NOW };
			railState = makeOwnerRail({
				pending: [makeOwnerRailItem({
					id: issueId,
					title: issueState.title,
					status: "doing",
					latestVisibleSeq: replySeq,
					lastReadSeq: initialLastReadSeq,
					isUnread: true,
					attentionKind: "unread",
					section: "pending",
					lastActivityAt: NOW,
				})],
				recent: [],
			});
			const newReply: WireMessage = {
				id: `inbox:${replySeq}`,
				seq: replySeq,
				issueId,
				threadId: `issue:${issueId}`,
				senderId: "agent1",
				role: "assistant",
				signal: "notify",
				text: "重新打开后的新回复",
				createdAt: NOW,
				seenAt: null,
			};
			act(() => {
				store.applyBatch([
					{ seq: replySeq, op: "upsert", entityType: "message", entityId: newReply.id, payload: newReply },
					{ seq: replySeq + 1, op: "upsert", entityType: "issue", entityId: issueId, payload: issueState },
				]);
				store.setOwnerRail(railState);
			});
		};

		return { store, cache: new ColdCache(), lane: new LiveLaneStore(), fetchImpl, readBodies,
			reopenCalls, deliverAssistantReply };
	}

	async function reopenInPlaceAndVerifyRead(
		scenario: ReturnType<typeof createScenario>,
		issueId: string,
		replySeq: number,
	) {
		await flushUntil(() => dom.container.querySelector("[data-issue-more-trigger]") !== null &&
			dom.container.querySelector("[data-message-list]") !== null);

		// Open overflow menu and click "重新打开" in place without navigating away.
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click(); });
		await flushUntil(() => dom.container.querySelector("[data-action-reopen]") !== null);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-action-reopen]")!.click(); });
		await flushUntil(() => scenario.reopenCalls.includes(issueId));
		await flush(6);

		// Switch to fake timers before assistant reply arrives so the 250ms read-settle debounce is deterministic.
		vi.useFakeTimers();
		scenario.deliverAssistantReply();
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(dom.container.querySelector(`[data-unread-seq="${replySeq}"]`)).not.toBeNull();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(400);
		});
		expect(scenario.readBodies).toEqual([expect.objectContaining({ lastReadSeq: replySeq })]);
		expect(scenario.store.getIssueById(issueId)?.lastReadSeq).toBe(replySeq);
		expect(scenario.store.getOwnerRailItemById(issueId)?.isUnread).toBe(false);
		expect(scenario.store.getOwnerRail()?.counts.pending).toBe(0);
	}

	it("clears unread via POST /read after entering a closed issue from 「已完成」 and reopening in place", async () => {
		vi.stubGlobal("IntersectionObserver", ImmediateIntersectionObserver);
		const scenario = createScenario("I5102", 10, 12);
		vi.stubGlobal("fetch", scenario.fetchImpl);

		dom.render(<FlowHarness store={scenario.store} cache={scenario.cache} lane={scenario.lane}
			fetchImpl={scenario.fetchImpl} initialTab="overview" />);
		await flushUntil(() => dom.container.querySelector('[data-inbox-tab="done"]') !== null);

		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')!.click(); });
		await flushUntil(() => dom.container.querySelector('[data-inbox-item="I5102"]') !== null);
		act(() => { dom.container.querySelector<HTMLElement>('[data-inbox-item="I5102"]')!.click(); });

		await reopenInPlaceAndVerifyRead(scenario, "I5102", 12);
	});

	it("clears unread via POST /read after entering a closed issue from 「交付物库 → 查看工单」 and reopening in place",
		async () => {
		vi.stubGlobal("IntersectionObserver", ImmediateIntersectionObserver);
		const scenario = createScenario("I5103", 20, 24);
		vi.stubGlobal("fetch", scenario.fetchImpl);

		dom.render(<FlowHarness store={scenario.store} cache={scenario.cache} lane={scenario.lane}
			fetchImpl={scenario.fetchImpl} initialTab="artifacts" />);
		await flushUntil(() => dom.container.querySelector('[data-artifact-open-issue="I5103"]') !== null);

		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-artifact-open-issue="I5103"]')!.click(); });

		await reopenInPlaceAndVerifyRead(scenario, "I5103", 24);
	});

	it(
		"rebuilds fallback scanVisible and explicit bottom-read listeners across closed -> reopened -> " +
			"closed -> reopened transitions",
		() => {
		vi.useFakeTimers();
		vi.stubGlobal("IntersectionObserver", undefined);

		const store = makeStore({ openIssues: [] });
		store.upsertIssue(makeIssue({ id: "I5104", status: "done", state: "done", lastReadSeq: 5, latestUnreadSeq: 5 }));
		const advanced: number[] = [];
		const baseMsg: WireMessage = {
			id: "inbox:5", seq: 5, issueId: "I5104", threadId: "issue:I5104",
			senderId: "agent1", role: "assistant", text: "历史消息", createdAt: NOW - 5_000, seenAt: NOW - 4_000,
		};
		const renderList = (messages: WireMessage[], open: boolean, latestUnreadSeq: number, lastReadSeq: number) => {
			dom.render(
				<MessageList
					messages={messages}
					activeIssueId="I5104"
					store={store}
					issueLastReadSeq={lastReadSeq}
					issueLatestUnreadSeq={open ? latestUnreadSeq : 0}
					onAdvanceReadSeq={open ? (seq) => { advanced.push(seq); store.patchIssueOwnerStateOptimistic(
						"I5104", { lastReadSeq: seq }); } : undefined}
					readSettleMs={100}
				/>,
			);
		};

		// Mount while closed (no IntersectionObserver, no onAdvanceReadSeq).
		renderList([baseMsg], false, 5, 5);
		const scroller = dom.container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 400 });
		scroller.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 400, width: 400,
			height: 400, x: 0, y: 0, toJSON: () => ({}) });

		// Reopen in place and receive a visible reply -> fallback scanVisible must activate and flush seq=8.
		act(() => store.upsertIssue(makeIssue({ id: "I5104", status: "doing", state: "doing",
			lastReadSeq: 5, latestUnreadSeq: 8 })));
		const reply1: WireMessage = {
			id: "inbox:8", seq: 8, issueId: "I5104", threadId: "issue:I5104",
			senderId: "agent1", role: "assistant", signal: "notify", text: "第一次重开回复", createdAt: NOW, seenAt: null,
		};
		renderList([baseMsg, reply1], true, 8, 5);
		const unread1 = dom.container.querySelector<HTMLElement>('[data-unread-seq="8"]')!;
		expect(unread1).not.toBeNull();
		unread1.getBoundingClientRect = () => ({ top: 40, bottom: 100, left: 0, right: 400, width: 400,
			height: 60, x: 0, y: 40, toJSON: () => ({}) });
		act(() => {
			scroller.dispatchEvent(new Event("scroll"));
			vi.advanceTimersByTime(150);
		});
		expect(advanced).toEqual([8]);

		// Close in place -> observer tears down; reopen again -> explicit bottom-read interaction flushes unrendered seq=11.
		act(() => store.upsertIssue(makeIssue({ id: "I5104", status: "done", state: "done", lastReadSeq: 8,
			latestUnreadSeq: 8 })));
		renderList([baseMsg, { ...reply1, seenAt: NOW + 100 }], false, 8, 8);
		act(() => store.upsertIssue(makeIssue({ id: "I5104", status: "doing", state: "doing",
			lastReadSeq: 8, latestUnreadSeq: 11 })));
		renderList([baseMsg, { ...reply1, seenAt: NOW + 100 }], true, 11, 8);
		act(() => {
			scroller.dispatchEvent(new Event("pointerdown", { bubbles: true }));
			vi.advanceTimersByTime(150);
		});
		expect(advanced).toEqual([8, 11]);
	});
});

// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import {
	buildChallengeMessage,
	createFrameEntry,
	type DraftRequest,
	normalizeArtifactSourceId,
	verifyFrameMessage,
} from "@/core/security/frame-bridge.ts";
import { readDraft, writeDraft } from "@/core/state/drafts.ts";
import { buildIssueDeps, classifyIssue } from "@/core/state/issue-classify.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { isIssueStillListed, useRecentDoneIssues } from "@/data/issue-feeds.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { BoundedMap, SCROLL_MEMORY_LIMIT, viewMemory } from "@/ui/view-memory.ts";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { injectComposerDraft, toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { makeBootstrap } from "../helpers/fixtures.ts";
import { RuntimeReauthDialog } from "@/ui/feedback/RuntimeReauthDialog.tsx";

describe("Artifact toggle stability across iframe reloads", () => {
	let seq = 0;

	const freshKey = () => `leaf:draft:test:review-${++seq}`;

	function issue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
		return {
			title: `工单 ${overrides.id}`,
			state: "todo",
			status: "todo",
			priority: 2,
			updatedAt: Date.now(),
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
			...overrides,
		};
	}

	function bootstrap(now: number, openIssues: WireIssueSummary[], actors: WireActor[] = []): BootstrapResponse {
		return {
			epoch: "ep",
			minSeq: 1,
			seq: 1,
			serverTime: now,
			build: "test",
			actors,
			openIssues,
			issueDeps: [],
			recentMessages: [],
			unreadRepliesCount: 0,
		} as unknown as BootstrapResponse;
	}

	/** A toggle click as FrameHost would forward it: `frameId` is per mount, `sourceId` the stable artifact identity. */
	function toggleReq(frameId: string, src: string, itemId: string, text: string, group?: string): DraftRequest {
		return { frameId, sourceId: normalizeArtifactSourceId(src), draftId: `d-${++seq}`, text,
			mode: "toggle", itemId, group, createdAt: Date.now() };
	}

	describe("P1-3: artifact toggles survive iframe reload / remount (stable sourceId)", () => {
		afterEach(() => localStorage.clear());

		it("normalizes reload nonces / fragments away so the same artifact keeps one identity", () => {
			expect(normalizeArtifactSourceId("/files/plan.html?reloadNonce=3&t=99#opt")).toBe("/files/plan.html");
			expect(normalizeArtifactSourceId("/files/plan.html?b=2&a=1&_=1")).toBe("/files/plan.html?a=1&b=2");
			expect(normalizeArtifactSourceId("https://cdn.example.com/x.html?v=7")).toBe("https://cdn.example.com/x.html");
			expect(normalizeArtifactSourceId("")).toBe("");
		});

		it("re-picking a tracked item after reload never duplicates it; a deselect then works from the new mount", () => {
			const key = freshKey();
			writeDraft(key, "开场白");
			expect(injectArtifactDraft(toggleReq("r1-0:/a.html", "/a.html?reloadNonce=0", "opt-a", "选 A"),
				key)).toMatchObject({ selected: true });
			expect(readDraft(key)).toBe("开场白\n\n选 A");
			// Reload: new mount id + nonce; the iframe starts unselected and the user clicks A again.
			const again = injectArtifactDraft(toggleReq("r1-1:/a.html", "/a.html?reloadNonce=1", "opt-a", "选 A"), key);
			expect(again).toMatchObject({ ok: true, status: "replaced", selected: true });
			expect(readDraft(key)).toBe("开场白\n\n选 A");
			// Now the new mount knows it is selected: a second click deselects only that block.
			expect(injectArtifactDraft(toggleReq("r1-1:/a.html", "/a.html?reloadNonce=1", "opt-a", "选 A"),
				key)).toMatchObject({ status: "removed", selected: false });
			expect(readDraft(key)).toBe("开场白");
		});

		it("a remounted single-select group replaces the sibling picked before the reload", () => {
			const key = freshKey();
			injectArtifactDraft(toggleReq("m1", "/plan.html", "plan-1", "方案：一", "plan"), key);
			writeDraft(key, `${readDraft(key)}\n\n备注`);
			// Remount (different frame / react id, same artifact src) picks a sibling.
			const swap = injectArtifactDraft(toggleReq("m2", "/plan.html?t=5", "plan-2", "方案：二", "plan"), key);
			expect(swap).toMatchObject({ status: "replaced", selected: true });
			expect(readDraft(key)).toBe("方案：二\n\n备注");
			// Old item is no longer tracked: re-picking it swaps back in place instead of stacking.
			injectArtifactDraft(toggleReq("m3", "/plan.html", "plan-1", "方案：一", "plan"), key);
			expect(readDraft(key)).toBe("方案：一\n\n备注");
		});

		it("frame bridge fails closed on an invalid group instead of degrading to multi-select (P2-3)", () => {
			const win = {};
			const e = createFrameEntry({ id: "f1", contentWindow: win, cap: "cap-1", keyGenerator: () => "key-1" });
			const base = { leaf: "draft", key: "key-1", cap: "cap-1", id: "d1", text: "选 A", mode: "toggle", itemId: "opt-a" };
			for (const group of ["", "a b", "<x>", 42, null, "x".repeat(129)]) {
				expect(verifyFrameMessage(e, win, { ...base, group }, "null")).toEqual({ ok: false, reason: "invalid_payload" });
			}
			expect(verifyFrameMessage(e, win, { ...base, group: "plan" }, "null")).toMatchObject({ ok: true,
				action: { group: "plan" } });
			expect(verifyFrameMessage(e, win, base, "null")).toMatchObject({ ok: true, action: { itemId: "opt-a" } });
		});
	});

	describe("P2: held project flags, LRU scroll memory, overview restore guard", () => {
		it("issue-level projectHeld / projectStatus classify as 项目已搁置 even before the project actor is loaded", () => {
			const map = new Map<string, WireIssueSummary>();
			const deps = buildIssueDeps(map, [], new Map());
			const base = { state: "doing" as const, status: "doing", projectId: "proj-y" };
			expect(classifyIssue(issue({ id: "I1", ...base, projectHeld: true }), deps)).toMatchObject({
				column: "parked", label: "项目已搁置" });
			expect(classifyIssue(issue({ id: "I2", ...base, projectStatus: "held" }), deps).column).toBe("parked");
			expect(classifyIssue(issue({ id: "I3", ...base, projectStatus: "running", projectHeld: false }),
				deps).column).toBe("doing");
			const heldActor = buildIssueDeps(map, [], new Map([["proj-y", { status: "held" as const }]]));
			expect(classifyIssue(issue({ id: "I4", ...base }), heldActor).column).toBe("parked");
		});

		it("scroll memory keeps at most the most recent entries (LRU)", () => {
			const m = new BoundedMap<string, number>(3);
			m.set("a", 1).set("b", 2).set("c", 3);
			m.set("a", 10);
			m.set("d", 4);
			expect([...m.keys()]).toEqual(["c", "a", "d"]);
			for (let i = 0; i < SCROLL_MEMORY_LIMIT + 20; i++) viewMemory.scroll.set(`k${i}`, i);
			expect(viewMemory.scroll.size).toBe(SCROLL_MEMORY_LIMIT);
			expect(viewMemory.scroll.has("k0")).toBe(false);
			expect(viewMemory.scroll.get(`k${SCROLL_MEMORY_LIMIT + 19}`)).toBe(SCROLL_MEMORY_LIMIT + 19);
		});

		it("a remembered overview issue is only restorable while still listed", () => {
			const store = new SyncStore();
			store.hydrate(bootstrap(Date.now(), [issue({ id: "I10" })]));
			expect(isIssueStillListed("I10", store)).toBe(true);
			expect(isIssueStillListed("I-gone", store)).toBe(false);
			expect(isIssueStillListed(null, store)).toBe(false);
		});
	});

	describe("UI: retired machine approvals never render dead bar, kanban done feed + a11y", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			for (const item of undoScheduler.getPending()) undoScheduler.cancel(item.id);
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			vi.useRealTimers();
			localStorage.clear();
		});

		it("owner-assigned issues never render ApprovalActionBar or call retired /api/approvals/:id/decide", async () => {
			const now = Date.now();
			const store = new SyncStore();
			const target = issue({ id: "I3600", state: "doing", status: "doing", assigneeId: "user" });
			store.hydrate(bootstrap(now, [target]));
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockResolvedValue(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200,
					headers: { "content-type": "application/json" } }));
			act(() => root.render(<ChatPane store={store} selectedIssue={target} issueId="I3600" />));
			expect(container.querySelector("[data-approval-bar]")).toBeNull();
			expect(container.querySelector("[data-action-approve]")).toBeNull();
			expect(container.querySelector("[data-action-reject]")).toBeNull();
			const decideCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/approvals/"));
			expect(decideCalls).toHaveLength(0);
		});

		it("P1-1: 已完成（近期） requests only done issues sorted by updated_at and keeps that order", async () => {
			const now = Date.now();
			const fetchMock = vi.fn(async (_url: string | URL | Request) =>
				new Response(
					JSON.stringify({
						issues: [
							{ id: "I93", title: "最新", state: "done", priority: 3, updatedAt: now - 100 },
							{ id: "I90", title: "次新", state: "done", priority: 0, updatedAt: now - 1000 },
							{ id: "I92", title: "更早", state: "done", priority: 1, updatedAt: now - 5000 },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			);
			vi.stubGlobal("fetch", fetchMock);
			const store = new SyncStore();
			const cache = new ColdCache();
			let seen: readonly WireIssueSummary[] = [];
			function Probe() {
				seen = useRecentDoneIssues(store, cache, 30);
				return null;
			}
			await act(async () => {
				root.render(<Probe />);
				await new Promise((r) => setTimeout(r, 0));
			});
			expect(fetchMock).toHaveBeenCalled();
			const url = new URL(String(fetchMock.mock.calls[0]![0]), "http://x");
			expect(url.pathname).toBe("/api/issues");
			expect(Object.fromEntries(url.searchParams)).toEqual({ state: "done", sort: "updated", limit: "30" });
			expect(seen.map((i) => i.id)).toEqual(["I93", "I90", "I92"]);
		});

		it("P2-6: kanban card is a real button with the worker badge as a sibling (no nested interactive controls)",
			async () => {
			vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ issues: [] }), { status: 200 })));
			const now = Date.now();
			const store = new SyncStore();
			store.hydrate(
				bootstrap(
					now,
					[issue({ id: "I50", state: "doing", status: "doing", assigneeId: "w-7" })],
					[{ id: "w-7", name: "调研 Worker", kind: "worker", status: "running", issueId: "I50", updatedAt: now } as WireActor],
				),
			);
			const onSelectIssue = vi.fn();
			const onSelectActor = vi.fn();
			await act(async () => {
				root.render(<KanbanBoard store={store} onSelectIssue={onSelectIssue} onSelectActor={onSelectActor} />);
				await new Promise((r) => setTimeout(r, 0));
			});
			const card = container.querySelector<HTMLButtonElement>("[data-kanban-card='I50']")!;
			expect(card.tagName).toBe("BUTTON");
			expect(container.querySelector("[role='button']")).toBeNull();
			const badge = container.querySelector<HTMLButtonElement>("[data-kanban-worker='w-7']")!;
			expect(card.contains(badge)).toBe(false);
			expect(card.querySelector("button, a, [role='button'], [tabindex]")).toBeNull();
			act(() => badge.click());
			expect(onSelectActor).toHaveBeenCalledWith("w-7");
			expect(onSelectIssue).not.toHaveBeenCalled();
			act(() => card.click());
			expect(onSelectIssue).toHaveBeenCalledWith("I50", expect.any(Array));
		});
	});

	afterAll(() => {
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Draft toggle deselection and user text preservation", () => {
	let seq = 0;

	const freshKey = () => `leaf:draft:test:toggle-${++seq}`;

	function issue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
		return {
			title: `工单 ${overrides.id}`,
			state: "todo",
			status: "todo",
			priority: 2,
			updatedAt: Date.now(),
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
			...overrides,
		};
	}

	describe("toggleDraftItem: click again to deselect, never clobbering user text", () => {
		afterEach(() => localStorage.clear());

		it("adds on 1st click, removes ONLY its own block on 2nd click, and keeps user-typed text 100%", () => {
			const key = freshKey();
			writeDraft(key, "我的开场白");
			const a = toggleComposerDraftItem(key, "opt-a", "选 A：先做评审", "frame-1");
			expect(a).toMatchObject({ status: "appended", selected: true });
			const b = toggleComposerDraftItem(key, "opt-b", "选 B：并行推进", "frame-1");
			expect(b.selected).toBe(true);
			expect(readDraft(key)).toBe("我的开场白\n\n选 A：先做评审\n\n选 B：并行推进");

			writeDraft(key, `${readDraft(key)}\n\n补充：周五前`);
			const offA = toggleComposerDraftItem(key, "opt-a", "选 A：先做评审", "frame-1");
			expect(offA).toMatchObject({ status: "removed", selected: false });
			expect(readDraft(key)).toBe("我的开场白\n\n选 B：并行推进\n\n补充：周五前");
			const offB = toggleComposerDraftItem(key, "opt-b", "选 B：并行推进", "frame-1");
			expect(offB.status).toBe("removed");
			expect(readDraft(key)).toBe("我的开场白\n\n补充：周五前");
		});

		it("an item block the user edited is kept verbatim on deselect (only the selection is dropped)", () => {
			const key = freshKey();
			toggleComposerDraftItem(key, "opt-a", "选 A", "frame-1");
			writeDraft(key, "选 A（但预算减半）");
			const res = toggleComposerDraftItem(key, "opt-a", "选 A", "frame-1");
			expect(res).toMatchObject({ status: "kept_user_edit", selected: false });
			expect(readDraft(key)).toBe("选 A（但预算减半）");
			// Next click selects again by appending a fresh block.
			expect(toggleComposerDraftItem(key, "opt-a", "选 A", "frame-1").selected).toBe(true);
			expect(readDraft(key)).toBe("选 A（但预算减半）\n\n选 A");
		});

		it("single-select groups swap the sibling's block in place; artifacts never touch each other's blocks", () => {
			const key = freshKey();
			toggleComposerDraftItem(key, "plan-1", "方案：一", "frame-1", "plan");
			writeDraft(key, `${readDraft(key)}\n\n备注`);
			const swap = toggleComposerDraftItem(key, "plan-2", "方案：二（推荐）", "frame-1", "plan");
			expect(swap).toMatchObject({ status: "replaced", selected: true });
			expect(readDraft(key)).toBe("方案：二（推荐）\n\n备注");
			// A different artifact frame owns its own items/blocks.
			toggleComposerDraftItem(key, "plan-1", "其他文件：一", "frame-2", "plan");
			expect(readDraft(key)).toBe("方案：二（推荐）\n\n备注\n\n其他文件：一");
			// setDraft replace blocks and toggle items coexist.
			injectComposerDraft(key, "汇总：二", "replace_block", "frame-1");
			expect(toggleComposerDraftItem(key, "plan-2", "方案：二（推荐）", "frame-1", "plan").status).toBe("removed");
			expect(readDraft(key)).toBe("备注\n\n其他文件：一\n\n汇总：二");
		});

		it("frame bridge accepts mode=toggle only with a safe itemId and forwards the optional (valid) group", () => {
			const win = {};
			const e = createFrameEntry({ id: "f1", contentWindow: win, cap: "cap-1", keyGenerator: () => "key-1" });
			const base = { leaf: "draft", key: "key-1", cap: "cap-1", id: "d1", text: "选 A", mode: "toggle" };
			expect(verifyFrameMessage(e, win, { ...base, itemId: "opt-a", group: "plan" }, "null")).toEqual({
				ok: true,
				action: { kind: "draft", id: "d1", text: "选 A", mode: "toggle", itemId: "opt-a", group: "plan" },
			});
			expect(verifyFrameMessage(e, win, { ...base, itemId: "opt-a", group: "" }, "null")).toEqual(
				{ ok: false, reason: "invalid_payload" });
			expect(verifyFrameMessage(e, win, { ...base }, "null")).toEqual({ ok: false, reason: "invalid_payload" });
			expect(verifyFrameMessage(e, win, { ...base, itemId: "a b<script>" }, "null")).toEqual({
				ok: false, reason: "invalid_payload" });
		});
	});

	describe("classification: blockers before deferral, held projects never read as 进行中", () => {
		it("active unresolved blockers classify as 等待前置 before 已搁置; resolved blockers fall back to 已搁置", () => {
			const blocker = issue({ id: "I1", state: "doing", status: "doing" });
			const deferred = issue({ id: "I2", deferUntil: Date.now() + 3_600_000, blockedBy: [
				"I1"] } as Partial<WireIssueSummary> & { id: string });
			const deps = buildIssueDeps(new Map([blocker, deferred].map((i) => [i.id, i])), []);
			expect(classifyIssue(deferred, deps)).toMatchObject({ column: "blocked", blockers: ["I1"] });
			const closedBlocker = { ...blocker, state: "done" as const, status: "done" as const };
			const deps2 = buildIssueDeps(new Map([closedBlocker, deferred].map((i) => [i.id, i])), []);
			expect(classifyIssue(deferred, deps2).column).toBe("parked");
		});

		it("issues of a held project actor land in 已搁置 instead of 进行中", () => {
			const doing = issue({ id: "I3", state: "doing", status: "doing", projectId: "proj-x" });
			const actors = new Map<string, Pick<WireActor, "status">>([["proj-x", { status: "held" }]]);
			const map = new Map([[doing.id, doing]]);
			expect(classifyIssue(doing, buildIssueDeps(map, [], actors))).toMatchObject({ column: "parked", label: "项目已搁置" });
			actors.set("proj-x", { status: "running" });
			expect(classifyIssue(doing, buildIssueDeps(map, [], actors)).column).toBe("doing");
		});
	});

	describe("UI: composer feedback, kanban 已完成 + worker badge", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
			localStorage.clear();
		});

		it("composer: fixed 「发送」, empty ⌘↵ never approves, pulse + one-time hint, single quick-fill chip only while empty",
			() => {
			const onSend = vi.fn();
			const onDraftChange = vi.fn();
			const ref = createRef<HTMLTextAreaElement>();
			const render = (draft: string) =>
				act(() =>
					root.render(
						<ChatComposer
							textareaRef={ref}
							draft={draft}
							issueTag="#I8"
							error={null}
							pulse
							draftHint
							quickFill="按推荐方案推进"
							onDraftChange={onDraftChange}
							onSend={onSend}
						/>,
					),
				);
			render("");
			expect(container.querySelector("[data-chat-send]")?.getAttribute("aria-label")).toBe("发送");
			expect(container.querySelector("[data-composer-pulse]")).not.toBeNull();
			expect(container.querySelector("[data-draft-hint]")).toBeNull();
			expect(container.querySelectorAll("[data-chat-status-slot]")).toHaveLength(1);
			expect(container.querySelectorAll("[data-quick-fill]")).toHaveLength(1);
			act(() => {
				ref.current!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
			});
			expect(onSend).not.toHaveBeenCalled();
			act(() => container.querySelector<HTMLButtonElement>("[data-quick-fill]")!.click());
			expect(onDraftChange).toHaveBeenCalledWith("按推荐方案推进");
			render("我自己写");
			expect(container.querySelector("[data-quick-fill]")).toBeNull();
			expect(container.querySelector("[data-chat-send]")?.textContent).not.toContain("按推荐");
		});

		it(
			"kanban shows 已完成（近期） (latest done & cancelled with 已取消 badge) and the running worker badge " +
				"opens the worker conversation",
			async () => {
			const now = Date.now();
			vi.stubGlobal(
				"fetch",
				vi.fn(async () =>
					new Response(
						JSON.stringify({
							issues: [
								{ id: "I90", title: "已交付的报告", state: "done", priority: 2, updatedAt: now - 1000 },
								{ id: "I91", title: "取消的工单", state: "cancelled", priority: 2, updatedAt: now - 500 },
								{ id: "I92", title: "更早交付", state: "done", priority: 2, updatedAt: now - 5000 },
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
				),
			);
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				epoch: "ep",
				seq: 2,
				serverTime: now,
				actors: [{ id: "w-7", name: "调研 Worker", kind: "worker", status: "running", issueId: "I50", updatedAt: now }],
				openIssues: [issue({ id: "I50", state: "doing", status: "doing", assigneeId: "w-7" })],
			}));
			const onSelectIssue = vi.fn();
			const onSelectActor = vi.fn();
			await act(async () => {
				root.render(<KanbanBoard store={store} onSelectIssue={onSelectIssue} onSelectActor={onSelectActor} />);
				await new Promise((r) => setTimeout(r, 0));
			});
			const done = container.querySelector("[data-kanban-column='closed']");
			expect(done?.getAttribute("aria-label")).toContain("已完成（近期）");
			expect(container.querySelector("[data-kanban-count='closed']")?.textContent).toBe("3");
			expect(container.querySelector("[data-kanban-cancelled='I91']")?.textContent).toBe("已取消");
			const badge = container.querySelector<HTMLButtonElement>("[data-kanban-worker='w-7']");
			expect(badge?.textContent).toContain("调研");
			act(() => badge!.click());
			expect(onSelectActor).toHaveBeenCalledWith("w-7");
			expect(onSelectIssue).not.toHaveBeenCalled();
		});
	});

	afterAll(() => {
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("HTTP frame challenges and clipboard fallback", () => {
	let root: Root | undefined;

	afterEach(() => {
		act(() => root?.unmount());
		root = undefined;
		document.body.replaceChildren();
		Reflect.deleteProperty(document, "execCommand");
		vi.unstubAllGlobals();
	});

	it("creates independent frame challenges without randomUUID on HTTP", () => {
		const getRandomValues = vi.fn(crypto.getRandomValues.bind(crypto));
		vi.stubGlobal("crypto", { getRandomValues });
		const opts = { id: "frame", contentWindow: {}, cap: "cap" };
		const entry = createFrameEntry(opts), next = createFrameEntry(opts);
		const challenge = buildChallengeMessage(entry);
		const ready = { leaf: "ready", key: challenge.key, cap: challenge.cap };
		expect(getRandomValues).toHaveBeenCalledTimes(2);
		expect(ready.key).toBeTruthy();
		expect(verifyFrameMessage(entry, opts.contentWindow, ready, "null")).toEqual({ ok: true, action: { kind: "ready" } });
		expect(verifyFrameMessage(next, opts.contentWindow, ready, "null")).toEqual({ ok: false, reason: "key_mismatch" });
	});

	function renderDeviceCode() {
		const host = document.body.appendChild(document.createElement("div"));
		root = createRoot(host);
		act(() => root!.render(<RuntimeReauthDialog
			activeSlot={{ slotId: "slot", cli: "codex", reauthMode: "device_auth", reauthSupported: true,
				reauthCommandHint: "" }}
			job={{ status: "running", message: "", authUrl: null, deviceCode: "TEST-1234", fallbackCommand: "" }}
			locality="remote" codeInput="" modalErr={null} submitting={false}
			onClose={vi.fn()} onRetry={vi.fn()} onSubmitCode={vi.fn()} onCodeChange={vi.fn()}
		/>));
		return host.querySelector<HTMLButtonElement>("[data-reauth-copy-code]")!;
	}

	it("copies inside the modal without navigator.clipboard and clears success on failure", async () => {
		vi.stubGlobal("navigator", { clipboard: undefined });
		const button = renderDeviceCode();
		button.focus();
		let selection: string | undefined;
		document.execCommand = vi.fn(() => {
			const field = document.querySelector<HTMLTextAreaElement>("dialog[open] textarea");
			if (field && document.activeElement === field) selection = field.value.slice(field.selectionStart,
				field.selectionEnd);
			return true;
		});
		await act(async () => button.click());
		expect(document.execCommand).toHaveBeenCalledWith("copy");
		expect(selection).toBe("TEST-1234");
		expect(document.querySelector("textarea")).toBeNull();
		expect(document.activeElement).toBe(button);
		expect(button.textContent).toContain("已复制");

		document.execCommand = () => false;
		await act(async () => button.click());
		expect(button.textContent).toContain("复制失败");
		expect(button.textContent).not.toContain("已复制");
		expect(button.querySelector(".text-ok-ink")).toBeNull();
		expect(document.querySelector("textarea")).toBeNull();
	});

	it("waits for writeText and reports a denied write without claiming success", async () => {
		let reject!: () => void;
		const writeText = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
		writeText.mockResolvedValueOnce(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		const button = renderDeviceCode();
		await act(async () => button.click());
		expect(button.textContent).toContain("已复制");
		act(() => button.click());
		expect(writeText).toHaveBeenCalledWith("TEST-1234");
		expect(button.textContent).not.toContain("已复制");
		await act(async () => reject());
		expect(button.textContent).toContain("复制失败");
	});

	afterAll(() => {
		coldCache.clear();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
